/**
 * A SIGN-IN LINK FOR A DECISION AN EMAIL REPLY TRIED (DESIGN-CONNECTOR-PERSON-MESSAGES section 7), sent by the notification bridge.
 *
 * An email reply reaches its conversation as a relayed message (`email-reply.ts`), and the router applies no decision it tries
 * (`relayedDecisionRefusal`). An email never gets a code, since a forwarded mail carries it, so its step-up is a sign-in link alone,
 * and the bridge sends it from the same stream record:
 *  1. the record is a new message posted by the relay of its sender's classification with the platform's marker
 *     (`readRelayedMessage`): a member's message imitating the marker is not one;
 *  2. it arrived by email, and its text is a decision, a whole-message command and never a phrase (`decisionOfText`);
 *  3. the record is taken once (`notify-once#`), so a redelivered record mails nothing again;
 *  4. a single-use token is minted, bound to the decision, the conversation and the person the relay attributed it to
 *     (`mintStepUpDeepLink`), and the link is mailed to that person's own address on record, read from their issuer now
 *     (`emailPeople`, kind `step-up`), never to any address the reply named.
 * The link names only its token. Spending it needs the person's own sign-in (`step-up-api.ts`); the decision is then made in the
 * app, on their own session.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { readRelayedMessage } from './relayed-message.js';
import { transcriberClassificationOf } from './meeting-transcriber.js';
import { appInstanceArnOf, userArnFor } from './person-arn.js';
import { abuseTableStepUpStore, decisionOfText, mintStepUpDeepLink, type StepUpStore } from './relayed-step-up.js';
import { DeliveryTaken, takeOnce } from './guest-abuse.js';
import { templateLine } from './message-lines.js';
import type { MessageStreamEvent } from './message-stream-event.js';

/** How long a record's link stays taken: past the stream's 24-hour retention. */
const ONCE_TTL_SECONDS = 26 * 3600;

export interface StepUpLinkDeps {
  store: StepUpStore;
  appUrl: string;
  /** Take the record once; false where it was taken. Throws where the store cannot answer. */
  once(messageId: string): Promise<boolean>;
  /** Mail one person at their address on record; true where it was sent. */
  mail(a: { personArn: string; subject: string; body: string }): Promise<boolean>;
}

export type StepUpLinkOutcome = 'not-relayed' | 'not-email' | 'not-a-decision' | 'taken' | 'no-link' | 'mailed' | 'not-mailed';

/** SEND THE SIGN-IN LINK FOR ONE STREAM RECORD, where it is an email reply that tried a decision. Never throws. */
export async function stepUpLinkOnDelivery(event: MessageStreamEvent | undefined, deps: StepUpLinkDeps | null, now: number = Date.now()): Promise<StepUpLinkOutcome> {
  try {
    const m = event?.Payload;
    if (!deps || event?.EventType !== 'CREATE_CHANNEL_MESSAGE' || !m?.ChannelArn || !m.MessageId) return 'not-relayed';
    const classification = transcriberClassificationOf(m.Sender?.Arn);
    const relayed = classification ? readRelayedMessage(m, classification) : null;
    if (!relayed) return 'not-relayed';
    if (relayed.via !== 'email') return 'not-email';
    const decision = decisionOfText(relayed.text);
    if (!decision) return 'not-a-decision';
    const app = appInstanceArnOf(m.ChannelArn);
    if (!app) return 'not-relayed';
    if (!(await deps.once(m.MessageId))) return 'taken';
    const person = userArnFor(app, relayed.speaker);
    const link = await mintStepUpDeepLink(deps.store, { room: m.ChannelArn, person, decision, via: 'email', pending: relayed.text, appUrl: deps.appUrl }, now);
    if (!link) return 'no-link';
    const mailed = await deps.mail({
      personArn: person,
      subject: templateLine('relayed-decision-step-up', {}, { section: 'email.subject' }),
      body: templateLine('relayed-decision-step-up', {}, { section: 'email.signIn', values: { link } }),
    });
    console.log(JSON.stringify({ _auditEvent: 'step_up_link_sent', via: 'email', decision, mailed }));
    return mailed ? 'mailed' : 'not-mailed';
  } catch (err) {
    console.warn('[step-up-link] a sign-in link was not sent', { errName: (err as Error)?.name });
    return 'not-mailed';
  }
}

/**
 * THE BRIDGE'S DEPLOYED DEPENDENCIES, from `STEP_UP_TABLE` (the abuse-controls table) and `APP_URL`: absent either, nothing is sent.
 * The mail goes through the bridge's own fan-out (`emailPeople`), a `step-up` notice, which no mute stops.
 */
export function stepUpLinkDepsFromEnv(
  mail: StepUpLinkDeps['mail'],
  env: NodeJS.ProcessEnv = process.env,
): StepUpLinkDeps | null {
  const table = env.STEP_UP_TABLE || '';
  const appUrl = env.APP_URL || '';
  if (!table || !appUrl) return null;
  let doc: DynamoDBDocumentClient | undefined;
  return {
    store: abuseTableStepUpStore(table),
    appUrl,
    once: async (messageId) => {
      try {
        await takeOnce((doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}))), {
          table, salt: 'step-up-link', once: `step-up-link:${messageId}`, ttlSeconds: ONCE_TTL_SECONDS, now: Date.now(), prefix: 'notify-once',
        });
        return true;
      } catch (err) {
        if (err instanceof DeliveryTaken) return false;
        throw err;
      }
    },
    mail,
  };
}
