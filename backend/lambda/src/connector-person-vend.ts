/**
 * THE PERSON VEND (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-PERSON-MESSAGES section 6): one function per classification,
 * the one holder of its slack connectors' signing secrets, reached two ways and no other:
 *
 *  - FROM ITS SLACK QUEUES (an SQS event source mapping, after the ingress acknowledged Slack): each message is decided by
 *    `decideQueuedDelivery` (`lib/connectors/person-vend.ts`): a message posts as its person; a verified interaction moves a task as
 *    its presser through the card-press role, or mints a link token and offers the link to the presser alone. A refusal deletes the
 *    message; only a store, a secret, STS or the post failing leaves it for its retry (`batchItemFailures`), so an unverifiable
 *    message never holds its FIFO group.
 *  - THROUGH ITS `handshake` ALIAS, which only the connector's ingress may invoke, for Slack's `url_verification`: the challenge is
 *    answered only for a request whose signature verifies (`answerHandshake`). The queue path never answers a handshake, and the
 *    unqualified function never serves one.
 *
 * It posts and never returns a session: each post is made on a session minted for that one message on
 * `connector-person-<classification>`, and each press on one minted for that one press on `connector-task-<classification>`, each
 * tagged with the person, the classification, the conversation and the via, and nothing is cached. A press of a pending vendor link's
 * card is decided on a session minted for it on `connector-vendor-link-<classification>`, tagged with the person, the classification,
 * the pending link and the via, where a connector is linkable from the app home. A private notice goes through
 * the connector's surface sender's `vend` alias, which alone holds the bot token. Every refusal is counted (`IngressRefused`, vendor `slack-vend`) with its connector and reason alone, never a body, a
 * Slack id or a person.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { DescribeChannelMembershipCommand, RedactChannelMessageCommand, UpdateChannelMessageCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { continuationMetadata, isFinalChimeRefusal, responseParts, sendChannelMessage } from './lib/chime/send.js';
import { oneActSessionPolicy, type OneActSessionPolicy } from './lib/session-policy.js';
import { createHash } from 'crypto';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { GuestRefused, countSubjectStart, laterStackParameter, readSecret, requireNotPaused } from './lib/guest-abuse.js';
import { countAccepted, countRefusal } from './lib/webhook-ingress.js';
import { SLACK_WATCH_FAMILY, SurfaceRateLimited, answerHandshake, decideQueuedDelivery, type CardView, type VendConnector, type VendDeps } from './lib/connectors/person-vend.js';
import { REMOVAL_KEY_PREFIX } from './analytics-aurora/connector-grant-read.js';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SURFACE_RETRY_AFTER_MAX_SECONDS, rateLimitOf, type SurfaceAnswer } from './lib/client-surface/surface.js';
import { holdBack } from './lib/client-surface/hold-back.js';
import { resolveParticipant } from './lib/connector-participants.js';
import { defaultDirectory } from './lib/membership-source.js';
import { appInstanceArnOf, isAssistantArn, personIdFromArn } from './lib/person-arn.js';
import { loadSurfaceRefusalTemplate, surfaceRefusalLine, surfaceRefusalTemplate } from './lib/client-surface/refusal-lines.js';
import type { ParsedTemplate } from './lib/document-template.js';
import { SURFACE_LINK_QUERY, mintSurfaceLinkToken, mintVendorOffer, vendorLinkIdOf } from './lib/vendor-account-link.js';
import { PERSON_PAGES_BASE as PAGES_BASE, SURFACE_PRESS_PATH, SURFACE_VENDOR_LINK_PATH, VENDORS, VENDOR_OFFER_PATH, VENDOR_OFFER_QUERY } from '../../lib/config/connectors';
import { templateLine } from './lib/message-lines.js';
import type { VendLinkable } from './lib/connectors/person-vend.js';
import { isExpired, surfaceIndexExpiry } from './lib/client-surface/surface.js';
import { readDirectoryEntry } from './lib/runtime-directory.js';
import { adminNotice, postAdminNotice } from './lib/admin-notice.js';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';

/** The alias the ingress invokes for Slack's handshake. */
export const HANDSHAKE_ALIAS = 'handshake';

/** One connector the vend serves, from `PERSON_VEND`. */
export interface VendConnectorConfig extends VendConnector {
  queueArn: string;
  /** The connector's signing secret's name. */
  signingSecret: string;
  /** The salt its verified-identity limits are hashed with (the connector's webhook salt). */
  saltSecret: string;
  /** The connector's kill switch, the one that pauses its ingress (`webhookIngressKillSwitchParameter`). */
  killSwitchParameter: string;
  /** The connector's surface sender (`surface-sender.ts`), reached through its `vend` alias alone. */
  surfaceSender: string;
}

export interface PersonVendConfig {
  classification: string;
  appInstanceArn: string;
  serviceAdminArn: string;
  personRoleArn: string;
  extractorFunction: string;
  grantTable: string;
  abuseTableParameter: string;
  /** The parameter naming the conversation store, whose Slack watches bind a channel to its conversation. */
  channelContextParameter: string;
  /** The card-press role (`connectorTaskRoleName`), a session of which moves one task as one person. */
  taskRoleArn: string;
  /** The parameter naming `PersonApi`'s base URL, where the surface press route is served. */
  personApiUrlParameter: string;
  /** The table a minted link token waits in (`surfaceLinkTableName`). */
  surfaceLinkTable: string;
  /** The parameter naming the person pages' base URL (`PersonPagesApi`), where a vendor link offer opens; absent, no offer is minted. */
  personPagesUrlParameter?: string;
  /** The chat app's origin, which a link offer opens; absent, no link is offered. */
  appUrl?: string;
  /** This classification's conversation creator's direct-open alias (`<name>:direct-open`), which opens a person's 1:1 with an assistant and nothing else; absent, a top-level direct message opens nothing. */
  conversationCreator?: string;
  /**
   * The SSM root of the assistant directory (`<root>/assistant-directory/<assistant>`), where an assistant's identity is found so a
   * mention of its app is said by the name that identity carries in the conversation. Absent, such a mention stays as the surface sent it.
   */
  assistantDirectoryRoot?: string;
  connectors: VendConnectorConfig[];
  /**
   * Where the classification's own wording of the refusal lines is stored (its template bucket and SSM root): the vend reads its
   * own classification's surface-refusal template there alone. Absent, the shipped lines are said.
   */
  refusalWording?: { bucket: string; ssmRoot: string };
  perWorkspaceLimit: { max: number; windowMinutes: number };
  perUserLimit: { max: number; windowMinutes: number };
  /**
   * The connectors a person linked here may link a vendor account of from the app home (`surfaceLinkableConnectors`), and the
   * vendor-link role (`connectorVendorLinkRoleName`) a confirmation is made on. Absent, the app home offers no vendor button and a
   * press naming one is refused.
   */
  linkable?: Array<{ connectorId: string; vendor: string }>;
  vendorLinkRoleArn?: string;
}

/** The configuration from the environment, or null when it is absent or malformed (then the vend posts nothing). */
export function personVendConfigFromEnv(raw: string | undefined = process.env.PERSON_VEND): PersonVendConfig | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as PersonVendConfig;
    const s = (v: unknown) => typeof v === 'string' && v.length > 0;
    const ok = s(c.classification) && s(c.appInstanceArn) && s(c.serviceAdminArn) && s(c.personRoleArn) && s(c.extractorFunction)
      && s(c.grantTable) && s(c.abuseTableParameter) && s(c.channelContextParameter) && s(c.taskRoleArn) && s(c.personApiUrlParameter) && s(c.surfaceLinkTable)
      && Array.isArray(c.connectors) && c.connectors.length > 0
      && c.connectors.every((k) => s(k.connectorId) && s(k.queueArn) && s(k.signingSecret) && s(k.saltSecret) && s(k.killSwitchParameter) && s(k.surfaceSender) && k.classification === c.classification)
      && Number.isInteger(c.perWorkspaceLimit?.max) && Number.isInteger(c.perUserLimit?.max);
    return ok ? c : null;
  } catch {
    return null;
  }
}

type Sender = { send(command: unknown): Promise<any> };

/** The effects, built from the clients, for one connector. Exported so a test can drive the real effects with fake clients. */
export function vendDeps(c: PersonVendConfig, k: VendConnectorConfig, clients: {
  ssm: Sender; secrets: Sender; doc: Sender; sts: Sender; lambda: Sender; chime: Sender;
  /** The queue client a rate-limited delivery is held back through (its own queue's visibility timeout). */
  sqs?: Sender;
  messagingWith: (credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }) => Sender;
  /** A request signed for `execute-api` with a press session's credentials, and its status and body. */
  signedPost?: (url: string, body: string, credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }, timeoutMs?: number) => Promise<{ status: number; body?: string }>;
  now?: () => number;
}, refusal: ParsedTemplate = surfaceRefusalTemplate(null)): VendDeps {
  const now = clients.now ?? Date.now;
  const step = (name: string, err: unknown) => Object.assign(err instanceof Error ? err : new Error(String(err)), { step: name });
  /** A change the Amazon Chime SDK made or refused, carrying its error as the cause, so the decision tells a refusal for good apart. */
  const changeFailed = (err: unknown) => { throw Object.assign(step('change', err), { cause: err }); };
  /** One call through the connector's sender's `vend` alias. */
  const invokeSender = async (call: unknown, teamId: string): Promise<SurfaceAnswer | null> => {
    const out = await clients.lambda.send(new InvokeCommand({ FunctionName: `${k.surfaceSender}:vend`, Payload: Buffer.from(JSON.stringify({ teamId, call })) }));
    if (out?.FunctionError) return { ok: false, error: 'sender-error' };
    return JSON.parse(Buffer.from(out?.Payload ?? []).toString('utf8') || 'null');
  };
  /**
   * A SESSION ON ONE OF THE VEND'S ROLES, minted for one act and never cached: tagged with the person, the classification, the one thing
   * the act is scoped to (`scope`: the conversation, or a pending link) and the via, which the role's trust requires. Where the act's
   * actions are named (`only`), the session is narrowed to them, on that conversation, bearing that person; a session policy only narrows.
   */
  const mintSession = async (roleArn: string, personArn: string, purpose: string, scope: { Key: 'conversation' | 'link'; Value: string }, only?: { actions: readonly string[]; channelArn: string }, stepName = 'session') => {
    const person = personIdFromArn(personArn);
    if (!person || !scope.Value) throw step(stepName, new Error('no person or scope to tag'));
    const res = await clients.sts.send(new AssumeRoleCommand({
      RoleArn: roleArn,
      RoleSessionName: `${purpose}-${person}`.slice(0, 64),
      DurationSeconds: 900,
      ...(only?.actions.length ? { Policy: JSON.stringify(personSessionPolicy(only.actions, only.channelArn, personArn)) } : {}),
      Tags: [{ Key: 'person', Value: person }, { Key: 'classification', Value: c.classification }, scope, { Key: 'via', Value: 'slack' }],
    })).catch((err) => { throw step(stepName, err); });
    const cr = res?.Credentials;
    if (!cr?.AccessKeyId || !cr.SecretAccessKey || !cr.SessionToken) throw step(stepName, new Error('STS returned no credentials'));
    return { person, credentials: { accessKeyId: cr.AccessKeyId, secretAccessKey: cr.SecretAccessKey, sessionToken: cr.SessionToken } };
  };
  /** A session on one of the vend's roles for one act in one conversation, as the person (a post, a change, a press). */
  const sessionFor = async (roleArn: string, personArn: string, channelArn: string, purpose: string, only?: readonly string[]) => {
    const conversation = channelArn.split('/').pop() ?? '';
    const s = await mintSession(roleArn, personArn, purpose, { Key: 'conversation', Value: conversation }, only?.length ? { actions: only, channelArn } : undefined);
    return { ...s, conversation };
  };
  /** A route on `PersonApi`, POSTed signed with one act's session: its status and body. Throws on a 5xx, as `stepName`. */
  const postRoute = async (path: string, body: Record<string, unknown>, credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }, stepName: string, timeoutMs = ROUTE_TIMEOUT_MS) => {
    const base = (await laterStackParameter(clients.ssm, c.personApiUrlParameter).catch((err) => { throw step(stepName, err); })).replace(/\/+$/, '');
    const res = await (clients.signedPost ?? signedExecuteApiPost)(`${base}${path}`, JSON.stringify(body), credentials, timeoutMs).catch((err) => { throw step(stepName, err); });
    if (res.status >= 500) throw step(stepName, new Error(`the route answered ${res.status}`));
    return res;
  };
  /** The press route, on a card-press session pinned to the person and the conversation: its status and body. Throws on a 5xx. */
  const pressRoute = async (who: { personArn: string; channelArn: string }, body: Record<string, unknown>, timeoutMs?: number): Promise<{ status: number; body?: string }> => {
    const s = await sessionFor(c.taskRoleArn, who.personArn, who.channelArn, 'press');
    const path = SURFACE_PRESS_PATH.replace('{classification}', c.classification).replace('{personId}', s.person).replace('{conversationId}', s.conversation);
    return postRoute(path, body, s.credentials, 'press', timeoutMs);
  };
  /** One part of a person's message, sent on their session under its own token, as private as `target` makes it: its message id. */
  const sendPart = async (messaging: Sender, p: { channelArn: string; personArn: string; text: string; token: string; target?: string; metadata: string | Record<string, unknown> }, onError: (err: unknown) => never): Promise<string> => {
    const sent = await sendChannelMessage(messaging as never, {
      ChannelArn: p.channelArn, ChimeBearer: p.personArn, Content: encodeURIComponent(p.text), ClientRequestToken: p.token,
      ...(p.target ? { Target: [{ MemberArn: p.target }] } : {}), Metadata: p.metadata,
    }).catch(onError);
    if (!sent?.MessageId) onError(new Error('a part returned no message id'));
    return sent!.MessageId as string;
  };
  /** The grant record's one update, by its key family and id (`slack#<grant key>`, `removal#<message id>`). */
  const updateGrant = (pk: string, input: Record<string, unknown>) => clients.doc.send(new UpdateCommand({ TableName: c.grantTable, Key: { pk }, ...input }));
  return {
    now,
    notice: async (teamId, call) => {
      const answer = await invokeSender(call, teamId).catch((err) => { throw step('notice', err); });
      // THE SURFACE'S RATE LIMIT is its own error, which the decision never takes for a refusal: the delivery waits and is retried, for
      // the wait the surface asked for (`rateLimitOf`, the one reading of it every caller of a sender shares).
      const wait = rateLimitOf(answer);
      if (wait !== undefined) throw new SurfaceRateLimited(Math.min(SURFACE_RETRY_AFTER_MAX_SECONDS, Math.max(1, wait)));
      if (!answer?.ok) throw step('notice', new Error((answer as { error?: string } | null)?.error ?? 'the notice was not sent'));
    },
    // THE FORM IS THE DECISION'S (data), THE WORDS THE CLASSIFICATION'S, else the shipped ones: an override changes words alone.
    noticeText: (form) => surfaceRefusalLine(form, refusal),
    accountUrl: () => {
      const origin = (c.appUrl ?? '').replace(/\/+$/, '');
      return /^https:\/\/[^\s?#]+$/.test(origin) ? `${origin}?settings=accounts` : null;
    },
    indexPost: async (messageId, at) => {
      const table = await laterStackParameter(clients.ssm, c.channelContextParameter);
      await clients.doc.send(new PutCommand({
        TableName: table,
        // FROM THE SURFACE: the mirror never posts it back, and its edits and deletes, which happen there first, are never said back.
        Item: { channelArn: `surface-ref#${k.connectorId}#${messageId}`, messageRef: at.messageTs, fromSurface: true, ...(at.grant ? { grant: at.grant } : {}), ...(at.thread ? { thread: at.thread, channel: at.channel } : {}), ttl: surfaceIndexExpiry() },
      }));
    },
    markRemovedOnSurface: async (messageIds) => {
      const table = await laterStackParameter(clients.ssm, c.channelContextParameter);
      await Promise.all(messageIds.map((messageId) => clients.doc.send(new UpdateCommand({
        TableName: table, Key: { channelArn: `surface-ref#${k.connectorId}#${messageId}` },
        UpdateExpression: 'SET removedOnSurface = :t', ConditionExpression: 'attribute_exists(channelArn) AND fromSurface = :t',
        ExpressionAttributeValues: { ':t': true }, ReturnValues: 'NONE',
      })).catch((err: { name?: string }) => { if (err?.name !== 'ConditionalCheckFailedException') throw err; })));
    },
    // A MENTION TYPED ON THE SURFACE (`sayMentions`): each assistant app's own bot user, through the sender, which alone holds its token.
    appUser: async (teamId, app) => {
      const answer = await invokeSender({ op: 'whoami', app }, teamId);
      return answer?.ok && typeof answer.self === 'string' ? answer.self : null;
    },
    // A PERSON'S DISPLAY NAME ON THE SURFACE, and whether they are an app's bot user.
    surfaceUser: async (teamId, user) => {
      const answer = await invokeSender({ op: 'user-info', user }, teamId);
      return answer?.ok && typeof answer.name === 'string' ? { name: answer.name, ...(answer.bot ? { bot: true } : {}) } : null;
    },
    // THE NAME A LINKED PERSON CARRIES AS A MEMBER OF THIS CONVERSATION, the name half of the address it resolves them by
    // (`@<Name|id>`), read from their own membership here as the vend reads its sender's.
    memberName: (channelArn, memberArn) => memberNameIn(clients.chime, c.serviceAdminArn, channelArn, memberArn),
    // A SURFACE USER THE PLATFORM CANNOT NAME, FOUND IN A BOUND CHANNEL: a security event, logged and told to the operators (always on),
    // by ids alone: never a name, never a message's words.
    unidentified: async (e) => {
      console.error('[person-vend][SecurityEvent] a member the platform cannot name was in a bound channel', { connector: e.connectorId, team: e.teamId, channel: e.channelId, user: e.user, action: e.action });
      await postAdminNotice(adminNotice({
        name: 'surface-member-unidentified', values: { connector: e.connectorId, channel: e.channelId, account: e.user, action: e.action },
      }, 'surface-member-unidentified', { connectorId: e.connectorId }));
    },
    // AN ASSISTANT'S IDENTITY AS A MEMBER OF THIS CONVERSATION, the address `@<Name|id>` resolves it by: the identity from the
    // assistant directory, which only the provisioner writes, and its name from its own membership here, read as the vend reads a
    // person's. Not a member here, or not an active assistant of this app instance: none.
    ...(c.assistantDirectoryRoot ? {
      assistantMember: async (assistant: string, channelArn: string) => {
        const botArn = await assistantBotArn(clients.ssm, c.assistantDirectoryRoot!, assistant, c.appInstanceArn);
        if (!botArn) return null;
        const name = await memberNameIn(clients.chime, c.serviceAdminArn, channelArn, botArn);
        return name ? { name, arn: botArn } : null;
      },
    } : {}),
    mintLink: async (account) => {
      const origin = (c.appUrl ?? '').replace(/\/+$/, '');
      if (!/^https:\/\/[^\s?#]+$/.test(origin)) return null;
      // THE ACCOUNT'S DISPLAY NAME, read now, so the person confirming the offer sees which account it is.
      const info = await invokeSender({ op: 'user-info', user: account.vendorUserId }, account.teamId).catch(() => null);
      const name = info?.ok ? (info as { name?: string }).name : undefined;
      const { token } = await mintSurfaceLinkToken({ connectorId: k.connectorId, ...account, ...(name ? { accountName: name } : {}) }, { doc: clients.doc, table: c.surfaceLinkTable, now })
        .catch((err) => { throw step('link', err); });
      // THE APP'S ORIGIN CARRYING THE CONNECTOR AND THE TOKEN ALONE, spent by the person's own session after they sign in.
      return `${origin}?${SURFACE_LINK_QUERY}=${encodeURIComponent(k.connectorId)}.${token}`;
    },
    ...(c.conversationCreator ? {
      openDirect: async (o: { personArn: string; assistant: string; connectorId: string; teamId: string; channelId: string; userId: string }) => {
        const out = await clients.lambda.send(new InvokeCommand({
          FunctionName: c.conversationCreator,
          Payload: Buffer.from(JSON.stringify({ kind: 'direct', classification: c.classification, userArn: o.personArn, assistant: o.assistant, surface: { connectorId: o.connectorId, teamId: o.teamId, channelId: o.channelId, userId: o.userId } })),
        })).catch((err) => { throw step('open-direct', err); });
        if (out?.FunctionError) throw step('open-direct', new Error('the creator failed'));
        const r = JSON.parse(Buffer.from(out?.Payload ?? []).toString('utf8') || 'null') as { ok?: boolean; channelArn?: string; code?: string } | null;
        // A CREATION FAILURE IS RETRIED; A REFUSAL (another classification, not the primary, a malformed name) OPENS NOTHING.
        if (r?.ok && typeof r.channelArn === 'string' && r.channelArn.startsWith(`${c.appInstanceArn}/channel/`)) return r.channelArn;
        if (r?.code === 'CONVERSATION_CREATION_FAILED' || r?.code === 'SERVER_MISCONFIG') throw step('open-direct', new Error(r.code));
        return null;
      },
    } : {}),
    // A VENDOR LINK STARTED FROM THE APP HOME: its lines from the shipped template, an offer minted for the person alone, and a
    // decision made on a session of the vendor-link role pinned to the person and the pending link.
    vendorLine: (form, values) => templateLine('surface-vendor-link', {}, { form, values }),
    ...(c.linkable?.length ? {
      mintVendorOffer: async (o: { personArn: string; connectorId: string; teamId: string; userTeam: string; userId: string }) => {
        if (!c.personPagesUrlParameter) return null;
        const base = (await laterStackParameter(clients.ssm, c.personPagesUrlParameter).catch((err) => { throw step('vendor-offer', err); })).replace(/\/+$/, '');
        if (!PAGES_BASE.test(base)) return null;
        const { token } = await mintVendorOffer({ ...o, surfaceConnectorId: k.connectorId, classification: c.classification }, { doc: clients.doc, table: c.surfaceLinkTable, now })
          .catch((err) => { throw step('vendor-offer', err); });
        // THE PERSON PAGES' OFFER PAGE CARRYING THE CONNECTOR AND THE OPAQUE TOKEN ALONE.
        return `${base}${VENDOR_OFFER_PATH.replace('{connectorId}', encodeURIComponent(o.connectorId))}?${VENDOR_OFFER_QUERY}=${token}`;
      },
    } : {}),
    ...(c.linkable?.length && c.vendorLinkRoleArn ? {
      decideVendorLink: async (d: { personArn: string; connectorId: string; pendingId: string; decision: 'confirm' | 'discard'; teamId: string; userTeam: string; userId: string }) => {
        // THE PENDING LINK'S ID AS THE ROUTE NAMES IT: the hash of the id the card carries, so no session tag holds the id itself.
        const linkId = vendorLinkIdOf(d.pendingId);
        const s = await mintSession(c.vendorLinkRoleArn!, d.personArn, 'vendor-link', { Key: 'link', Value: linkId }, undefined, 'vendor-link');
        const path = SURFACE_VENDOR_LINK_PATH.replace('{classification}', c.classification).replace('{personId}', s.person).replace('{linkId}', linkId);
        const out = await postRoute(path, {
          decision: d.decision, connectorId: d.connectorId, surfaceConnectorId: k.connectorId, teamId: d.teamId, userTeam: d.userTeam, userId: d.userId,
        }, s.credentials, 'vendor-link');
        return out.status === 200 ? { ok: true } : { ok: false, code: String(out.status) };
      },
    } : {}),
    pressTask: async (press) => {
      const res = await pressRoute(press, {
        taskId: press.taskId, state: press.state, choice: press.choice,
        ...(press.answers ? { answers: press.answers } : {}), ...(press.document ? { document: press.document, documentSha256: press.documentSha256 } : {}),
      });
      return res.status === 200 ? { ok: true } : { ok: false, code: codeOf(res) };
    },
    // WHAT A CARD SHOWS, READ AS THE PERSON: the same role, session and route as a press, which serve it only to whoever may press it.
    viewTask: async (v) => {
      const res = await pressRoute(v, { taskId: v.taskId, state: v.state, view: true }, CARD_VIEW_TIMEOUT_MS);
      if (res.status !== 200) return { ok: false, code: codeOf(res) };
      const body = parseBody(res.body) as { view?: CardView } | null;
      return body?.view && typeof body.view === 'object' ? { ok: true, view: body.view } : { ok: false, code: 'MALFORMED' };
    },
    // A MODAL OPENED BY THE SURFACE'S TRIGGER: its view id, or why it did not open (a rate limit among them, which the decision answers
    // as any modal that did not open: the presser is told to press again, since the trigger lapses in seconds).
    openModal: async (teamId, call) => {
      const answer = await invokeSender(call, teamId).catch((err) => { throw step('modal', err); });
      return answer?.ok && typeof answer.viewId === 'string' ? { viewId: answer.viewId } : { error: (answer as { error?: string } | null)?.error ?? 'not-opened' };
    },
    paused: async () => {
      try {
        await requireNotPaused(clients.ssm, k.killSwitchParameter, now());
        return false;
      } catch (err) {
        if (err instanceof GuestRefused && err.code === 'paused') return true;
        throw step('kill-switch', err);
      }
    },
    signingSecret: () => readSecret({ secretId: k.signingSecret }, { secrets: clients.secrets, now: now() }),
    underLimit: async (scope, subject) => {
      const [table, salt] = await Promise.all([
        laterStackParameter(clients.ssm, c.abuseTableParameter),
        readSecret({ secretId: k.saltSecret }, { secrets: clients.secrets, now: now() }),
      ]);
      const limit = scope === 'workspace' ? c.perWorkspaceLimit : c.perUserLimit;
      try {
        await countSubjectStart(clients.doc, { table, salt, subject, ...limit, now: now(), prefix: scope === 'workspace' ? 'vend-workspace' : 'vend-user' });
        return true;
      } catch (err) {
        if (err instanceof GuestRefused && err.code === 'rate_limited') return false;
        throw step('limit', err);
      }
    },
    person: (connectorId, slackUserId, classification) => resolveParticipant(
      { namespace: connectorId, id: connectorId }, { role: 'sender', subject: slackUserId }, classification, { directory: defaultDirectory() },
    ),
    conversationOf: async (watchKey) => {
      // THE CONVERSATION STORE, named by the parameter its stack publishes, read consistently; an unreadable store is a retry.
      if (!watchKey.startsWith(SLACK_WATCH_FAMILY)) return null;
      try {
        const table = await laterStackParameter(clients.ssm, c.channelContextParameter);
        const item = (await clients.doc.send(new GetCommand({ TableName: table, Key: { channelArn: watchKey }, ConsistentRead: true })))?.Item;
        // A WATCH PAST ITS `ttl` routes nothing, read before DynamoDB removes it.
        return item && !isExpired(item) && typeof item.room === 'string' && typeof item.classification === 'string'
          ? { room: item.room, classification: item.classification, ...(typeof item.target === 'string' && item.target.startsWith(`${c.appInstanceArn}/`) ? { target: item.target } : {}) } : null;
      } catch (err) {
        throw step('conversation', err);
      }
    },
    isMember: async (channelArn, personArn) => {
      try {
        // A REFUSAL IS SENT ONCE MORE by the client itself (`lib/chime/refused-once.ts`); a second refusal fails the step.
        await clients.chime.send(new DescribeChannelMembershipCommand({ ChannelArn: channelArn, MemberArn: personArn, ChimeBearer: c.serviceAdminArn }));
        return true;
      } catch (err) {
        if ((err as { name?: string })?.name === 'NotFoundException') return false;
        throw step('membership', err);
      }
    },
    extract: async (kind, rawBody) => {
      try {
        const out = await clients.lambda.send(new InvokeCommand({ FunctionName: c.extractorFunction, Payload: Buffer.from(JSON.stringify({ vendor: k.vendor ?? 'slack', kind, body: rawBody })) }));
        if (out.FunctionError) return null;
        const parsed = JSON.parse(Buffer.from(out.Payload ?? []).toString('utf8') || 'null') as { text?: unknown } | null;
        return parsed?.text ?? null;
      } catch (err) {
        throw step('extract', err);
      }
    },
    claimGrant: async (key, record) => {
      try {
        await updateGrant(`slack#${key}`, {
          UpdateExpression: `SET #s = :pending, connectorId = :c, via = :v, person = :p, conversation = :conv, classification = :cl, vendorSent = :vs, ingressReceived = :ir, vendStarted = :st, evidenceVerified = :ev${record.target ? ', #t = :tg' : ''}`,
          ConditionExpression: 'attribute_not_exists(pk)',
          ExpressionAttributeNames: { '#s': 'state', ...(record.target ? { '#t': 'target' } : {}) },
          ExpressionAttributeValues: {
            ':pending': 'pending', ':c': record.connectorId, ':v': record.via, ':p': record.person, ':conv': record.conversation, ':cl': record.classification,
            ':vs': record.vendorSent, ':ir': record.ingressReceived, ':st': record.vendStarted, ':ev': record.evidenceVerified,
            ...(record.target ? { ':tg': record.target } : {}),
          },
        });
        return { state: 'new' };
      } catch (err) {
        if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw step('grant', err);
      }
      const row = await clients.doc.send(new GetCommand({ TableName: c.grantTable, Key: { pk: `slack#${key}` }, ConsistentRead: true })).catch((err) => { throw step('grant', err); });
      if (row?.Item?.state === 'posted') return { state: 'posted' };
      return { state: 'pending', person: row?.Item?.person, conversation: row?.Item?.conversation };
    },
    recordPosted: async (key, messageId, postedAt, parts) => {
      await updateGrant(`slack#${key}`, {
        UpdateExpression: `SET #s = :posted, messageId = :m, posted = :t${(parts?.length ?? 0) > 1 ? ', parts = :parts' : ''}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#s': 'state' },
        ExpressionAttributeValues: { ':posted': 'posted', ':m': messageId, ':t': postedAt, ...((parts?.length ?? 0) > 1 ? { ':parts': [...parts!] } : {}) },
      }).catch((err) => { throw step('grant', err); });
    },
    takeEdit: async (key, editedAt, delivery) => {
      try {
        // NEWER THAN THE LAST TAKEN, or the same edit by the same delivery retried (its update failed and is tried again): a second app's
        // copy of the same edit, a distinct delivery, never re-applies it, and an older edit never does.
        await updateGrant(`slack#${key}`, {
          UpdateExpression: 'SET lastEdit = :e, lastEditDelivery = :d',
          ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(lastEdit) OR lastEdit < :e OR (lastEdit = :e AND lastEditDelivery = :d))',
          ExpressionAttributeValues: { ':e': editedAt, ':d': delivery },
        });
        return true;
      } catch (err) {
        if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
        throw step('grant', err);
      }
    },
    grantOf: async (key) => ((await clients.doc.send(new GetCommand({ TableName: c.grantTable, Key: { pk: `slack#${key}` }, ConsistentRead: true })).catch((err) => { throw step('grant', err); }))?.Item ?? null),
    // EVERY EDIT, IN ONE PART OR SEVERAL, on one per-edit person session narrowed to the actions this edit needs: an update of each live
    // part it keeps, a send only where the new words need more parts, a redaction only where they need fewer.
    editInParts: async (e) => {
      const words = responseParts(e.text);
      const actions = ['chime:UpdateChannelMessage', ...(words.length > e.live.length ? ['chime:SendChannelMessage'] : []), ...(words.length < e.live.length ? ['chime:RedactChannelMessage'] : [])];
      const session = await sessionFor(c.personRoleArn, e.personArn, e.channelArn, 'slack', actions);
      const messaging = clients.messagingWith(session.credentials);
      const first = e.live[0];
      const responseGroup = `rg-${e.key.slice(0, 24)}`;
      // EVERY PART NAMES THE GRANT, as a post's parts do, so archival reads each part's arrival from it.
      const extra = { via: e.via, connectorId: k.connectorId, grant: e.key, classification: e.classification };
      const live: string[] = [];
      for (let i = 0; i < words.length; i++) {
        const metadata = i === 0 ? JSON.stringify(extra) : continuationMetadata({ parentMessageId: first, responseGroup, part: i + 1, totalParts: words.length, extra });
        if (i < e.live.length) {
          await messaging.send(new UpdateChannelMessageCommand({ ChannelArn: e.channelArn, MessageId: e.live[i], ChimeBearer: e.personArn, Content: encodeURIComponent(words[i]), Metadata: metadata })).catch(changeFailed);
          live.push(e.live[i]);
          continue;
        }
        // A PART THE NEW WORDS NEED BEYOND THE LIVE ONES: a continuation of the same group, as private as the first, under a token of
        // this edit's own, so a retry of the edit posts it once.
        const id = await sendPart(messaging, {
          channelArn: e.channelArn, personArn: e.personArn, text: words[i], target: e.target, metadata,
          token: createHash('sha256').update(`${e.key}#edit#${e.editedAt}#${i + 1}`).digest('hex'),
        }, changeFailed);
        await e.onPosted(id);
        live.push(id);
      }
      // A LIVE PART THE NEW WORDS NO LONGER NEED is redacted, never deleted: the archive keeps what it said.
      for (const id of e.live.slice(words.length)) {
        await messaging.send(new RedactChannelMessageCommand({ ChannelArn: e.channelArn, MessageId: id, ChimeBearer: e.personArn })).catch(changeFailed);
      }
      return live;
    },
    addPart: async (key, messageId, live) => {
      // ONCE PER PART: a retry of the edit posts the same part under the same token, and lists it no second time.
      await updateGrant(`slack#${key}`, {
        UpdateExpression: 'SET parts = list_append(if_not_exists(parts, :none), :one), liveParts = list_append(if_not_exists(liveParts, :live), :one)',
        ConditionExpression: 'attribute_exists(pk) AND NOT contains(parts, :id)',
        ExpressionAttributeValues: { ':none': [], ':one': [messageId], ':live': [...live], ':id': messageId },
      }).catch((err: { name?: string }) => { if (err?.name !== 'ConditionalCheckFailedException') throw step('grant', err); });
    },
    recordParts: async (key, live, all) => {
      await updateGrant(`slack#${key}`, {
        UpdateExpression: 'SET liveParts = :l, parts = :a', ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: { ':l': [...live], ':a': [...all] },
      }).catch((err) => { throw step('grant', err); });
    },
    // A DELETE IS A REDACTION IN AGENTECHELON: each live part, on a session of the posting role bearing its person in its conversation.
    // IAM pins the session to this conversation and this person, never to the message (the Amazon Chime SDK has no message-level IAM
    // resource): which message is the grant record's. A member who is not the channel's moderator can redact only their own message; a
    // moderator can redact any, so for a moderator person the grant record is what names the message. No person path holds a delete.
    redactAsPerson: async (r) => {
      // REDACT ALONE: the session's one action, in this one conversation, bearing this one person.
      const session = await sessionFor(c.personRoleArn, r.personArn, r.channelArn, 'slack', ['chime:RedactChannelMessage']);
      const messaging = clients.messagingWith(session.credentials);
      // EVERY PART IS TRIED: a part refused for good (one an admin already removed) is passed over and answered, the others still go.
      const refused: string[] = [];
      for (const id of r.messageIds) {
        try {
          await messaging.send(new RedactChannelMessageCommand({ ChannelArn: r.channelArn, MessageId: id, ChimeBearer: r.personArn }));
        } catch (err) {
          if (!isFinalChimeRefusal(err)) throw Object.assign(step('redact', err), { cause: err });
          refused.push(id);
        }
      }
      return refused;
    },
    // A REMOVAL'S RECORD PER PART, BEFORE THE REDACTION (`removal#<message id>`), read by archival for the redaction's row: where and
    // how, and no actor. A record of another grant is never overwritten, and one already `redacted` never goes back to `pending`.
    // `claimedAt` is this attempt's, which archival holds a `pending` record to.
    claimRemoval: async (r) => {
      await Promise.all(r.parts.map((id) => updateGrant(`${REMOVAL_KEY_PREFIX}${id}`, {
        UpdateExpression: 'SET #g = :g, connectorId = :c, surface = :s, removedBy = :b, person = :p, conversation = :v, #st = :pending, claimedAt = :t',
        ConditionExpression: 'attribute_not_exists(pk) OR (#g = :g AND #st <> :redacted)',
        ExpressionAttributeNames: { '#g': 'grant', '#st': 'state' },
        ExpressionAttributeValues: { ':g': r.key, ':c': r.connectorId, ':s': r.surface, ':b': r.removedBy, ':p': r.person, ':v': r.conversation, ':pending': 'pending', ':redacted': 'redacted', ':t': now() },
        ReturnValuesOnConditionCheckFailure: 'ALL_OLD',
      }).catch((err: { name?: string; Item?: Record<string, unknown> }) => {
        // ALREADY REDACTED BY THIS GRANT (a delete delivered again): its record stands as it is.
        if (err?.name === 'ConditionalCheckFailedException' && stringOf(err.Item?.grant) === r.key && stringOf(err.Item?.state) === 'redacted') return;
        throw step('grant', err);
      })));
    },
    // TAKEN BACK ONLY WHILE PENDING: a record another attempt of the same delete already marked `redacted` stands.
    dropRemoval: async (r) => {
      await Promise.all(r.parts.map((id) => updateGrant(`${REMOVAL_KEY_PREFIX}${id}`, {
        UpdateExpression: 'SET #st = :d', ConditionExpression: '#g = :g AND #st = :pending',
        ExpressionAttributeNames: { '#g': 'grant', '#st': 'state' }, ExpressionAttributeValues: { ':g': r.key, ':d': 'dropped', ':pending': 'pending' },
      }).catch((err: { name?: string }) => { if (err?.name !== 'ConditionalCheckFailedException') throw err; })));
    },
    // HOW AND WHERE IT WAS REMOVED, AND NO ACTOR: the surface's delete names nobody who made it. Each redacted part's record says it was
    // (archival honors a `redacted` record however late the redaction is archived), and the grant records the redaction once.
    recordRedacted: async (r) => {
      await Promise.all(r.parts.map((id) => updateGrant(`${REMOVAL_KEY_PREFIX}${id}`, {
        UpdateExpression: 'SET #st = :r', ConditionExpression: '#g = :g',
        ExpressionAttributeNames: { '#g': 'grant', '#st': 'state' }, ExpressionAttributeValues: { ':g': r.key, ':r': 'redacted' },
      }).catch((err) => { throw step('grant', err); })));
      try {
        await updateGrant(`slack#${r.key}`, {
          UpdateExpression: 'SET redactedAt = :t, removedOn = :on, removedBy = :b', ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(redactedAt)',
          ExpressionAttributeValues: { ':t': now(), ':on': { connectorId: r.connectorId, surface: r.surface }, ':b': r.removedBy },
        });
        return true;
      } catch (err) {
        if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
        throw step('grant', err);
      }
    },
    postAsPerson: async (post) => {
      // A SESSION FOR THIS ONE MESSAGE, never cached: the four tags are what the person role's trust requires and its one grant names.
      // NARROWED TO THE SEND ALONE: the posting role also updates and redacts for a change, which a post's session never holds.
      const session = await sessionFor(c.personRoleArn, post.personArn, post.channelArn, 'slack', ['chime:SendChannelMessage']);
      const messaging = clients.messagingWith(session.credentials);
      const failed = (err: unknown): never => { throw step('post', err); };
      // A LONG MESSAGE IS ONE TURN IN ORDERED PARTS (Phase 4b step 9), each part under its own token derived from the grant key, so a
      // retry posts none of them twice.
      const parts = responseParts(post.text);
      // A DISPLAY HINT AND AN INDEX, NEVER A CLAIM: a member can rewrite their own message's Metadata, so no assurance is written here,
      // and the grant record is the record of how it arrived. The grant key and the classification are archival's index into that record
      // (`connector-grant-read.ts`), which decides. EACH PART NAMES THE GRANT, so archival reads every part's arrival from it.
      const extra = { via: post.via, connectorId: post.connectorId, grant: post.clientRequestToken, classification: post.classification };
      const responseGroup = `rg-${post.clientRequestToken.slice(0, 24)}`;
      const ids: string[] = [];
      for (let i = 0; i < parts.length; i++) {
        // THE ONE SEND (`lib/chime/send.ts`), on the person's own session: content encoded as every message in this app is.
        const id = await sendPart(messaging, {
          channelArn: post.channelArn, personArn: post.personArn, text: parts[i], target: post.target,
          token: i === 0 ? post.clientRequestToken : createHash('sha256').update(`${post.clientRequestToken}#${i + 1}`).digest('hex'),
          metadata: i === 0 ? extra : continuationMetadata({ parentMessageId: ids[0], responseGroup, part: i + 1, totalParts: parts.length, extra }),
        }, failed);
        await post.onPosted?.(id);
        ids.push(id);
      }
      return ids.length > 1 ? { messageId: ids[0], parts: ids } : ids[0];
    },
  };
}

/**
 * THE SESSION POLICY OF ONE ACT AS A PERSON (`oneActSessionPolicy`): the named actions alone, on the one conversation's channel and the
 * one person's user (the bearer), nothing else. The role's own grants and boundary still bind; this narrows them to the act (a removal
 * from the surface is a redaction alone, never a send, an update or a delete).
 */
export function personSessionPolicy(actions: readonly string[], channelArn: string, personArn: string): OneActSessionPolicy {
  return oneActSessionPolicy(actions, [channelArn, personArn]);
}

/**
 * The name a member carries in a conversation, from their own membership there, read as the service admin: null where they are not a
 * member. Throws where it cannot be read.
 */
async function memberNameIn(chime: Sender, serviceAdminArn: string, channelArn: string, memberArn: string): Promise<string | null> {
  try {
    const res = await chime.send(new DescribeChannelMembershipCommand({ ChannelArn: channelArn, MemberArn: memberArn, ChimeBearer: serviceAdminArn }));
    const name = res?.ChannelMembership?.Member?.Name;
    return typeof name === 'string' && name.trim() ? name : null;
  } catch (err) {
    if ((err as { name?: string })?.name === 'NotFoundException') return null;
    throw err;
  }
}

/** Each assistant's identity, from its directory entry, kept for the container once found: an assistant's identity never changes. */
const assistantBots = new Map<string, string>();
/** For a test: forget every assistant's identity. */
export function _resetAssistantBots(): void { assistantBots.clear(); }

/**
 * An active assistant's identity (`botArn`), read from the assistant directory (`readDirectoryEntry`), or null where it has no active
 * entry or its identity is not of this app instance. Throws where the directory cannot be read.
 */
async function assistantBotArn(ssm: Sender, root: string, assistant: string, appInstanceArn: string): Promise<string | null> {
  const kept = assistantBots.get(`${root}#${assistant}`);
  if (kept) return kept;
  const entry = await readDirectoryEntry(ssm as never, root, assistant);
  const botArn = entry?.status === 'active' && typeof entry.botArn === 'string' && isAssistantArn(entry.botArn) && appInstanceArnOf(entry.botArn) === appInstanceArn ? entry.botArn : null;
  if (botArn) assistantBots.set(`${root}#${assistant}`, botArn);
  return botArn;
}

/** A string attribute as an exception carries it: plain, or in its wire form (`{ S: ... }`). */
const stringOf = (v: unknown): unknown => (v && typeof v === 'object' && 'S' in (v as object) ? (v as { S?: unknown }).S : v);

/** A route's JSON body, or null. */
const parseBody = (text: string | undefined): unknown => {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
};
/** A refused press's code, as the route names it (`DOCUMENT_MOVED`, `STATE_MOVED`, ...), else its status. */
const codeOf = (res: { status: number; body?: string }): string => {
  const code = (parseBody(res.body) as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z_]{1,40}$/.test(code) ? code : String(res.status);
};

/** How long a route call waits: a press answers within it when its functions are warm. */
const ROUTE_TIMEOUT_MS = 5_000;
/**
 * HOW LONG A CARD VIEW WAITS: the modal is already open on the surface (Slack's three-second trigger is spent on its opening), so its
 * contents may arrive later, and a route and task service starting cold together take longer than a press's bound. Within API
 * Gateway's 29-second integration limit and the vend's own 30 seconds.
 */
export const CARD_VIEW_TIMEOUT_MS = 20_000;

/** The most of a route's answer read: a card view is at most a document's recorded text and its few fields. */
const ROUTE_ANSWER_MAX_BYTES = 400_000;

/**
 * A POST TO `PersonApi` SIGNED WITH A PRESS SESSION'S OWN CREDENTIALS, for `execute-api`: the gateway admits it only where the
 * session's role allows this route for the classification, the person and the conversation its tags name. No redirect is followed, and
 * the answer is read to a bound: a body past `ROUTE_ANSWER_MAX_BYTES` stops being read there and is answered as none.
 */
async function signedExecuteApiPost(url: string, body: string, credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }, timeoutMs = ROUTE_TIMEOUT_MS): Promise<{ status: number; body?: string }> {
  const u = new URL(url);
  if (u.protocol !== 'https:') throw new Error('the press route is https alone');
  const signer = new SignatureV4({ credentials, region: process.env.AWS_REGION || 'us-east-1', service: 'execute-api', sha256: Sha256 });
  const signed = await signer.sign({
    method: 'POST', protocol: 'https:', hostname: u.hostname, path: u.pathname, query: {},
    headers: { host: u.hostname, 'content-type': 'application/json' }, body,
  });
  const res = await fetch(url, { method: 'POST', headers: signed.headers as Record<string, string>, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  return { status: res.status, body: await boundedText(res.body, ROUTE_ANSWER_MAX_BYTES) };
}

/** A response body read up to `max` bytes, and '' where it is longer (the rest is never read) or cannot be read. */
async function boundedText(stream: ReadableStream<Uint8Array> | null, max: number): Promise<string> {
  if (!stream) return '';
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => undefined);
        return '';
      }
      chunks.push(value);
    }
  } catch {
    return '';
  }
  return Buffer.concat(chunks).toString('utf8');
}

let clients: Parameters<typeof vendDeps>[2] | null = null;
const defaultClients = (): Parameters<typeof vendDeps>[2] => (clients ??= {
  ssm: new SSMClient({}),
  secrets: new SecretsManagerClient({}),
  doc: DynamoDBDocumentClient.from(new DynamoDBClient({})),
  sts: new STSClient({}),
  lambda: new LambdaClient({}),
  chime: chimeMessagingClient(),
  messagingWith: (credentials) => chimeMessagingClient({ credentials }),
  sqs: new SQSClient({}),
});

interface SqsRecord { messageId: string; body: string; eventSourceARN?: string; receiptHandle?: string }

/** The queue path: each record decided on its own; a retry is reported, every other outcome is deleted. */
export async function handleQueue(event: { Records?: SqsRecord[] }, c: PersonVendConfig, deps?: Parameters<typeof vendDeps>[2]): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> {
  const failures: Array<{ itemIdentifier: string }> = [];
  // THE CLASSIFICATION'S OWN WORDING, read once for the batch (the store caches it for its pointer TTL); the shipped lines otherwise.
  const refusal = c.refusalWording ? await loadSurfaceRefusalTemplate(c.classification, c.refusalWording) : surfaceRefusalTemplate(null);
  // THE CONNECTORS THIS VEND DECLARES LINKABLE FROM THE APP HOME, each with its vendor's name as its button and card say it: the
  // configuration's, the same for every record of the batch.
  const linkable: VendLinkable[] = (c.linkable ?? []).flatMap((l) => {
    const name = (VENDORS as Record<string, { link?: { name?: string } }>)[l.vendor]?.link?.name;
    return name ? [{ connectorId: l.connectorId, name }] : [];
  });
  const batchClients = deps ?? defaultClients();
  // EACH CONNECTOR'S EFFECTS, built once for the batch.
  const effects = new Map(c.connectors.map((k) => [k.connectorId, vendDeps(c, k, batchClients, refusal)]));
  for (const record of event.Records ?? []) {
    const k = c.connectors.find((x) => x.queueArn === record.eventSourceARN);
    // A record from a queue this vend does not serve is not its to decide, and is deleted unread.
    if (!k) {
      countRefusal('slack-vend', 'unknown', 'events', 'unknown-queue');
      continue;
    }
    let message: unknown = null;
    try {
      message = JSON.parse(record.body);
    } catch {
      message = null;
    }
    const outcome = await decideQueuedDelivery(message, { ...k, linkable }, c.appInstanceArn, effects.get(k.connectorId)!);
    if (outcome.disposition === 'posted' || outcome.disposition === 'answered' || outcome.disposition === 'changed') countAccepted('slack-vend', k.connectorId, outcome.disposition === 'answered' ? 'interactions' : 'events');
    else if (outcome.disposition === 'refused') {
      countRefusal('slack-vend', k.connectorId, 'events', outcome.reason);
      console.log(JSON.stringify({ _auditEvent: 'person_post_refused', connectorId: k.connectorId, code: outcome.reason }));
    } else {
      console.warn('[connector-person-vend] a delivery is left for its retry', { connectorId: k.connectorId, step: outcome.step, ...(outcome.retryAfter ? { retryAfter: outcome.retryAfter } : {}), ...(outcome.error ? { error: outcome.error } : {}) });
      // RATE-LIMITED BY THE SURFACE: held back on its own queue for the wait the surface asked for, within the cap. The FIFO group
      // waits with it, so no later delivery of that channel overtakes it.
      if (outcome.retryAfter) await holdBack(batchClients.sqs, record, outcome.retryAfter, 'connector-person-vend');
      failures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures: failures };
}

/** The qualifier the function was invoked through: the alias name, or '' for the unqualified function. */
const qualifierOf = (context: unknown): string => {
  const arn = String((context as { invokedFunctionArn?: unknown })?.invokedFunctionArn ?? '');
  return arn.split(':')[7] ?? '';
};

export async function route(event: any, context: unknown, c: PersonVendConfig | null, deps?: Parameters<typeof vendDeps>[2]): Promise<unknown> {
  if (!c) throw new Error('the person vend is not configured');
  const qualifier = qualifierOf(context);
  if (qualifier === HANDSHAKE_ALIAS) {
    // THE HANDSHAKE ALONE: no Records path through this alias, and an answer only for a verified request.
    if (event?.Records) return { challenge: null };
    const k = c.connectors.find((x) => x.connectorId === event?.connectorId);
    if (!k) return { challenge: null };
    const d = deps ?? defaultClients();
    const challenge = await answerHandshake(event, k, { now: d.now ?? Date.now, signingSecret: () => readSecret({ secretId: k.signingSecret }, { secrets: d.secrets, now: Date.now() }) });
    if (!challenge) countRefusal('slack-vend', k.connectorId, 'events', 'handshake-unverified');
    return { challenge };
  }
  // THE QUEUE ALONE through the unqualified function: anything that is not an SQS batch is refused.
  if (qualifier !== '' && qualifier !== '$LATEST') throw new Error('the person vend serves its queues and its handshake alias alone');
  if (!Array.isArray(event?.Records)) throw new Error('the person vend serves its queues and its handshake alias alone');
  return handleQueue(event, c, deps);
}

export const handler = async (event: unknown, context: unknown): Promise<unknown> => {
  await loadProfileRegistry();
  return route(event, context, personVendConfigFromEnv());
};
