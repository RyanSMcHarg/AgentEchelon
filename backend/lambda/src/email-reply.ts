/**
 * A REPLY BY EMAIL, POSTED INTO ITS CONVERSATION ATTRIBUTED TO THE PERSON WHO SENT IT (M-8, B10).
 *
 * SES receives mail for the reply subdomain through a receipt rule in the account's active rule set
 * (`notification-stack.ts`): the rule stores the message in the inbound bucket, then invokes this
 * function with SES's verdicts. Whether anything is posted is `decideReply` (`lib/reply-tokens.ts`):
 * a valid `reply` token in the recipient address, DMARC passing with alignment to the From domain, and a
 * From that is the address the person's issuer holds for them now. Anything else posts nothing.
 *
 * ── ATTRIBUTED TO THE PERSON, POSTED BY THE RELAY (tenet D1) ─────────────────────────────────────────
 *
 * An accepted reply is posted by the conversation's classification's relay (the transcriber, `lib/relayed-message.ts`), with
 * `relayed: { speaker: <personId>, via: 'email' }` in its metadata, the way a text or a call's line is. This function holds no
 * credential that can bear a person, and its own role sends nothing: each reply is posted on a session of the reply poster of the
 * conversation's classification alone (`RELAY_POSTER_ROLES`, one role per classification, `notification-stack.ts`), whose session
 * policy names the one conversation the verified token names. The person is the one the verified reply token names, never anyone
 * the From header names. Five layers decide where it lands:
 *  - this function: the person's current clearance reaches the conversation's classification, read from its immutable tag
 *    (`lib/email-clearance.ts`), or nothing is posted and the refusal is counted by reason;
 *  - this function: the person is a member of the conversation now, read bearing the relay (`relayMembership`), or nothing is
 *    posted (`Refused_not-a-member`); a conversation whose type carries no relay posts nothing (`Refused_relay-absent`);
 *  - IAM, the role: the session's role sends only into a conversation tagged with its own classification, bearing that
 *    classification's relay alone, so a reply can never cross into another classification whatever this code decides;
 *  - IAM, the session: the session policy names the token's one conversation, so the post can land nowhere else;
 *  - the Amazon Chime SDK: the relay must be a member of the conversation, which only a type declaring `relays` makes it.
 * The chat app shows the message under the person's name with a "via email" mark, only from the relay with the marker.
 *
 * ── THE CONTRACT ─────────────────────────────────────────────────────────────────────────────────
 *
 * It never throws for a refusal, and never answers the sender: a bounce for a forged reply would make this
 * deployment a source of backscatter. Each outcome is counted (`AgentEchelon/EmailReplies`, one metric
 * per outcome) and logged by reason, with no address in the log. The stored message is deleted once read.
 */
import { createHash } from 'crypto';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { S3Client, GetObjectCommand, DeleteObjectCommand } from '@aws-sdk/client-s3';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { postRelayed, relayArnFor, relayMembership, type RelayMembership } from './lib/relayed-message.js';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { presentBoundedToken } from './lib/tokens.js';
import { decideReply, replyTextOf, type ReceivedMail, type ReplyDecision } from './lib/reply-tokens.js';
import { defaultDirectory, type Directory } from './lib/membership-source.js';
import { personClearedForConversation } from './lib/email-clearance.js';
import type { TagReader } from './lib/channel-classification.js';
import { appInstanceArnOf, personIdFromArn } from './lib/person-arn.js';
import { emitEmfMetric } from './lib/emf-metrics.js';
import { oneActSessionPolicy } from './lib/session-policy.js';
import { loadProfileRegistry } from '../../lib/profile-registry';

type Sender = { send(command: unknown): Promise<any> };

const REGION = process.env.AWS_REGION || 'us-east-1';

/** The SES receipt event this function is invoked with (Lambda action, `Event` invocation). */
export interface SesReceiptEvent {
  Records?: Array<{
    ses?: {
      mail?: { messageId?: string; commonHeaders?: { from?: string[] } };
      receipt?: {
        recipients?: string[];
        spfVerdict?: { status?: string };
        dkimVerdict?: { status?: string };
        dmarcVerdict?: { status?: string };
        spamVerdict?: { status?: string };
        virusVerdict?: { status?: string };
      };
    };
  }>;
}

export interface EmailReplyDeps {
  replyDomain: string;
  tokensTable: string;
  inboundBucket: string;
  inboundPrefix: string;
  doc: Sender;
  s3: Sender;
  directory: Directory;
  /** Reads the conversation's tags as this function's own role, for its classification. */
  tags: TagReader;
  /** Whether the person is a member of the conversation now, read bearing the classification's relay. */
  membership(args: { personArn: string; channelArn: string; classification: string }): Promise<RelayMembership>;
  /** Post the reply by the classification's relay, attributed to the person. Returns the message id. */
  postRelayed(args: { personArn: string; channelArn: string; classification: string; text: string; idempotencyKey: string }): Promise<string | undefined>;
  now(): number;
}

/** The received mail as `decideReply` reads it. */
export function receivedMailOf(record: NonNullable<SesReceiptEvent['Records']>[number]): ReceivedMail | null {
  const mail = record?.ses?.mail;
  const receipt = record?.ses?.receipt;
  if (!mail?.messageId || !receipt) return null;
  return {
    messageId: mail.messageId,
    recipients: receipt.recipients || [],
    from: (mail.commonHeaders?.from || [])[0] || '',
    verdicts: {
      spf: receipt.spfVerdict?.status,
      dkim: receipt.dkimVerdict?.status,
      dmarc: receipt.dmarcVerdict?.status,
      spam: receipt.spamVerdict?.status,
      virus: receipt.virusVerdict?.status,
    },
  };
}

/** One reply outcome, counted as an EMF line. Exported for the EMF contract test. */
export function countReplyOutcome(outcome: string): void {
  try {
    emitEmfMetric({
      namespace: 'AgentEchelon/EmailReplies',
      metrics: [{ name: outcome, unit: 'Count' }],
      dimensionSets: [[]],
      properties: { [outcome]: 1 },
    });
  } catch {
    // Measurement never costs the reply.
  }
}

async function readStored(deps: EmailReplyDeps, messageId: string): Promise<string> {
  const r = await deps.s3.send(new GetObjectCommand({ Bucket: deps.inboundBucket, Key: `${deps.inboundPrefix}${messageId}` }));
  return r?.Body ? await r.Body.transformToString('utf-8') : '';
}

/** One received message: decided, posted or refused, and its stored copy deleted. */
export async function handleReceived(mail: ReceivedMail, deps: EmailReplyDeps): Promise<ReplyDecision> {
  let decision: ReplyDecision;
  try {
    decision = await decideReply(mail, {
      replyDomain: deps.replyDomain,
      now: Math.floor(deps.now() / 1000),
      token: async (token) => {
        const r = await presentBoundedToken(deps.doc, deps.tokensTable, 'reply', token, Math.floor(deps.now() / 1000));
        if (!r.ok) return { ok: false, reason: r.reason };
        return { ok: true, record: { channelArn: String(r.record.channelArn), personArn: String(r.record.personArn), expiresAt: r.record.expiresAt, ...(r.record.noticeId ? { noticeId: String(r.record.noticeId) } : {}) } };
      },
      contactOf: async (personArn) => (await deps.directory.contactFor(personArn, 'email'))?.address ?? null,
      cleared: (personArn, channelArn) => personClearedForConversation({
        tags: deps.tags, directory: deps.directory, channelArn, personArn, logPrefix: '[email-reply]',
      }),
      text: async () => replyTextOf(await readStored(deps, mail.messageId)),
    });
  } catch (err) {
    console.error('[email-reply] a reply could not be decided; nothing was posted', { err: (err as Error)?.name || String(err) });
    countReplyOutcome('Errored');
    return { post: false, reason: 'token-unknown' };
  }

  if (!decision.post) {
    console.log('[email-reply] refused; nothing was posted', { reason: decision.reason });
    countReplyOutcome(`Refused_${decision.reason}`);
  } else {
    try {
      // The person the token names must be a member now: membership is read bearing the relay, never assumed from the token.
      const membership = await deps.membership({ personArn: decision.personArn, channelArn: decision.channelArn, classification: decision.classification });
      if (membership !== 'member') {
        console.log('[email-reply] refused; nothing was posted', { reason: membership });
        countReplyOutcome(`Refused_${membership}`);
      } else {
        // One post per received message, whatever SES retries: the key is the message's own id.
        const idempotencyKey = createHash('sha256').update(mail.messageId).digest('hex').slice(0, 64);
        await deps.postRelayed({
          personArn: decision.personArn, channelArn: decision.channelArn, classification: decision.classification, text: decision.text, idempotencyKey,
        });
        console.log('[email-reply] posted by the relay, attributed to the person', { channelArn: decision.channelArn, personId: personIdFromArn(decision.personArn) });
        countReplyOutcome('Posted');
      }
    } catch (err) {
      console.warn('[email-reply] the reply was accepted and could not be posted', { err: (err as Error)?.name || String(err) });
      countReplyOutcome('PostFailed');
    }
  }
  try {
    await deps.s3.send(new DeleteObjectCommand({ Bucket: deps.inboundBucket, Key: `${deps.inboundPrefix}${mail.messageId}` }));
  } catch (err) {
    // The bucket's lifecycle expires what this leaves.
    console.warn('[email-reply] the stored message could not be deleted', { err: (err as Error)?.name });
  }
  return decision;
}

/**
 * THE SESSION A REPLY IS POSTED ON: the reply poster role of the conversation's classification alone, from `RELAY_POSTER_ROLES`, with a
 * session policy that names the token's one conversation and that classification's relay. A classification with no poster role
 * posts nothing. The session's credentials live for this one reply.
 */
export type RelaySession = (a: { classification: string; channelArn: string; personArn: string }) => Promise<Sender>;

/** The session policy of one reply: the membership read and the send, on the one conversation, bearing its classification's relay. */
export function replySessionPolicy(appInstanceArn: string, a: { classification: string; channelArn: string }): string {
  return JSON.stringify(oneActSessionPolicy(['chime:SendChannelMessage', 'chime:DescribeChannelMembership'], [a.channelArn, relayArnFor(appInstanceArn, a.classification)]));
}

export function assumedRelaySession(
  env: NodeJS.ProcessEnv = process.env,
  sts: { send(command: AssumeRoleCommand): Promise<{ Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string } }> } = new STSClient({ region: REGION }),
): RelaySession {
  let roles: Record<string, string> = {};
  try { roles = JSON.parse(env.RELAY_POSTER_ROLES || '{}'); } catch { roles = {}; }
  return async (a) => {
    const roleArn = roles[a.classification];
    const app = appInstanceArnOf(a.channelArn);
    if (!roleArn || !app) throw Object.assign(new Error('no reply poster for this classification'), { name: 'RelayPosterAbsent' });
    const out = await sts.send(new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: `email-reply-${personIdFromArn(a.personArn) ?? 'person'}`.replace(/[^\w+=,.@-]/g, '').slice(0, 64),
      Policy: replySessionPolicy(app, a),
      DurationSeconds: 900,
    }));
    const c = out.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw Object.assign(new Error('no session'), { name: 'RelayPosterAbsent' });
    return chimeMessagingClient({
      region: REGION,
      credentials: { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken },
    }) as unknown as Sender;
  };
}

/** The deployed relay: the membership read and the post, both bearing the conversation's classification's relay, on its session. */
export function relayPoster(session: RelaySession = assumedRelaySession()): Pick<EmailReplyDeps, 'membership' | 'postRelayed'> {
  return {
    membership: async (a) => relayMembership(await session(a), { channelArn: a.channelArn, classification: a.classification, memberArn: a.personArn }),
    postRelayed: async (a) => postRelayed(await session(a), {
      channelArn: a.channelArn, classification: a.classification, memberArn: a.personArn, via: 'email', text: a.text, requestToken: `email-${a.idempotencyKey}`.slice(0, 64),
    }),
  };
}

let defaults: EmailReplyDeps | null = null;
function defaultDeps(): EmailReplyDeps {
  if (defaults) return defaults;
  defaults = {
    replyDomain: process.env.REPLY_DOMAIN || '',
    tokensTable: process.env.TOKENS_TABLE || '',
    inboundBucket: process.env.INBOUND_BUCKET || '',
    inboundPrefix: process.env.INBOUND_PREFIX || '',
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION })),
    s3: new S3Client({ region: REGION }),
    directory: defaultDirectory(),
    tags: chimeMessagingClient({ region: REGION }),
    ...relayPoster(),
    now: () => Date.now(),
  };
  return defaults;
}

/** Test seam. `null` restores the deployment's wiring. */
export function __setEmailReplyDepsForTests(d: EmailReplyDeps | null): void {
  defaults = d;
}

export const handler = async (event: SesReceiptEvent): Promise<void> => {
  // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
  await loadProfileRegistry();
  const deps = defaultDeps();
  for (const record of event?.Records || []) {
    const mail = receivedMailOf(record);
    if (!mail) {
      countReplyOutcome('Unreadable');
      continue;
    }
    await handleReceived(mail, deps);
  }
};
