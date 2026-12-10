/**
 * THE SURFACE MIRROR, A SELECTOR ON THE NOTIFICATION FAN-OUT (integrated edition PLAN, Phase 4a item 4), as the SMS selector is:
 * the message stream carries each stored message, and each one of a conversation bound to a client surface's channel is mirrored
 * there (`mirrorMessage`, `surface.ts`), with membership read live (tenet D7), hidden markers stripped, and every vendor call made by
 * the connector's own sender (`surface-sender.ts`, its `mirror` alias), which alone holds the connector's credential.
 *
 * A CONVERSATION'S SURFACE CHANNELS are the entries of its own row's `surfaces` list (`<connector id>#<team id>#<channel id>`), each
 * kept only where the channel's own Slack watch binds it back to this conversation at the connector's classification: a list entry
 * with no agreeing watch mirrors nothing. The surface message a conversation message became is an index key holding ids alone
 * (`surface-ref#`, `surface-group#`), never content. A message a person vend posted from a surface is not mirrored back to it; that
 * is decided from the vend's grant record (`connectorFieldsOf`), never from the message's own Metadata.
 *
 * BINDING (PLAN Phase 4b step 4): a conversation whose type a connector of its classification declares is bound on its first stored
 * message: claimed once (`surface-bind#`, which records the channel its holder created), its channel created or taken as declared,
 * then its channel's watch (`watch#slack#`, written only where the channel is unbound or already this conversation's) and its row's
 * `surfaces` entry written. A member's private thread is bound by a watch of its own (`<direct channel>:<thread>`), whose replies the
 * vend posts as targeted messages back.
 *
 * It never throws: a stream consumer that throws stalls its shard for every message behind it.
 */
import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { adminNotice, postAdminNotice } from '../admin-notice.js';
import { SURFACE_COPY_UNKNOWN, SURFACE_DELETE_NOT_QUEUED, SURFACE_RETRY_LOST, SURFACE_RETRY_NOT_QUEUED, SURFACE_SCOPE_MISSING } from './surface-audit.js';
import { DynamoDBDocumentClient, GetCommand, PutCommand, QueryCommand, UpdateCommand, DeleteCommand } from '@aws-sdk/lib-dynamodb';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { SSMClient } from '@aws-sdk/client-ssm';
import { GetChannelMessageCommand, ListChannelMembershipsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { chimeIdentityClient, chimeMessagingClient, serviceAdminArn } from '../chime/clients.js';
import { ListTagsForResourceCommand as IdentityListTagsForResourceCommand } from '@aws-sdk/client-chime-sdk-identity';
import { decodeContent } from '../chime/history.js';
import { conversationRef } from '../notify-directive.js';
import { vendorJoinLink } from '../connectors/vendors.js';
import { stripRoomAddress } from '../flow-bypass.js';
import { laterStackParameter } from '../guest-abuse.js';
import { IDENTITIES_BY_PERSON, issuerSubjectKey, parseIssuerSubjectKey } from '../person-identity.js';
import { connectorFieldsOf, type GrantRow } from '../../analytics-aurora/connector-grant-read.js';
import { appInstanceArnOf, isPersonArn, isPersonOf } from '../person-arn.js';
import { surfaceWatchKey } from '../connectors/slack-keys.js';
import { readChannelTags } from '../channel-classification.js';
import { admitPerson } from '../connector-participants.js';
import { defaultDirectory } from '../membership-source.js';
import { templateLine } from '../message-lines.js';
import { parentConversationOf } from '../held-run.js';
import type { MessageStreamEvent } from '../message-stream-event.js';
import { CLIENT_SURFACES } from './registry.js';
import { STATUS_MESSAGE_HINT, STATUS_RECORD_NUMBER, conversationDashboardLink, statusLinks } from '../router/status-message.js';
import { MEETING_LINK_VALUE, RECORD_LINK_VALUE, RECORD_NUMBER_VALUE } from '../event-workflow.js';
import { holdBack } from './hold-back.js';
import { alarmRefOf } from '../alarm-ref.js';
import {
  SURFACE_CLAIM_STALE_MS, SURFACE_INDEX_ROW_ATTRIBUTES, SURFACE_RATE_LIMITED, SURFACE_RETRY_AFTER_MAX_SECONDS, bindingLabel, isExpired, isMessageIndexKey, markKey, mirrorMessage, rateLimitOf,
  surfaceIndexExpiry, SURFACE_DIRECT_PERSON_TAG, SURFACE_DIRECT_TAG,
  type DeclaredBinding, type MirrorDeps, type MirroredMessage, type SurfaceAnswer, type SurfaceBinding, type SurfaceCall, type SurfaceRef, type SurfaceSelf,
} from './surface.js';

/** One surface connector the mirror serves, from `SURFACE_MIRROR`. */
export interface MirrorConnector {
  connectorId: string;
  vendor: string;
  classification: string;
  teamIds: string[];
  /** Its sender's function name, invoked through the `mirror` alias alone. */
  sender: string;
  /** Its durable delete queue, which its sender's `deletes` alias consumes. */
  deletesQueueUrl?: string;
  /** Each assistant's app, and the platform's (`SlackSettings.assistants`, `platformAppId`). */
  assistants?: Record<string, string>;
  platformAppId?: string;
  /** The conversation types it binds to a channel (`SlackSettings.channels`). */
  channels?: Array<{ conversationType: string; teamId: string; channelId?: string; create?: { prefix: string } }>;
}

export interface SurfaceMirrorConfig {
  channelContextParameter: string;
  identitiesTable: string;
  grantsTablePrefix: string;
  connectors: MirrorConnector[];
  /**
   * The mirror's retry queue (surfaceMirrorRetryQueueName): a message the surface rate-limited waits there for the delay it asked
   * for, and is mirrored again for the bindings it was limited on alone.
   */
  retryQueueUrl?: string;
  /** The retry queue of a targeted message, whose body carries its words: encrypted under a key the bridge alone may use. */
  targetedRetryQueueUrl?: string;
}

export function surfaceMirrorConfigFromEnv(raw = process.env.SURFACE_MIRROR): SurfaceMirrorConfig | null {
  try {
    const c = JSON.parse(raw || '') as SurfaceMirrorConfig;
    return c?.channelContextParameter && c.identitiesTable && c.grantsTablePrefix && Array.isArray(c.connectors) && c.connectors.length ? c : null;
  } catch {
    return null;
  }
}

const MIRRORED_EVENTS = new Set(['CREATE_CHANNEL_MESSAGE', 'UPDATE_CHANNEL_MESSAGE', 'DELETE_CHANNEL_MESSAGE', 'REDACT_CHANNEL_MESSAGE']);
const MEMBERSHIP_EVENTS = new Set(['CREATE_CHANNEL_MEMBERSHIP', 'DELETE_CHANNEL_MEMBERSHIP']);
const TASK_ID = /^[A-Za-z0-9_.:#-]{1,128}$/;
const TOKEN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

type Mirrored = MirroredMessage & { metadata: unknown };
/** An event that carries no words: a membership change, a deletion or a redaction, by its kind, its conversation and its message. */
const wordless = (event: MirroredMessage['event'], channelArn: string, messageId = ''): Mirrored =>
  ({ event, channelArn, messageId, senderArn: '', text: '', targets: [], metadata: {} });
/** The members a stored message is addressed to (ADR-034), from either field the stream names them in. */
const targetsOf = (p: NonNullable<MessageStreamEvent['Payload']>): string[] =>
  [...(p.Target ?? []), ...(p.Targets ?? [])].map((t) => t?.MemberArn).filter((a): a is string => typeof a === 'string');

/** The stream record as the layer reads it, or null for anything it does not mirror. */
export function mirroredMessageOf(event: MessageStreamEvent): Mirrored | null {
  const p = event.Payload ?? {};
  // A CHANGE OF THE CONVERSATION'S MEMBERSHIP: the channel is reconciled, and nothing is said.
  if (MEMBERSHIP_EVENTS.has(String(event.EventType)) && p.ChannelArn) return wordless(event.EventType as MirroredMessage['event'], p.ChannelArn);
  if (!MIRRORED_EVENTS.has(String(event.EventType)) || !p.ChannelArn || !p.MessageId || !p.Sender?.Arn) return null;
  // A CONTROL OR NON-PERSISTENT MESSAGE (a placeholder, a typing hint) is not part of the record, and is not mirrored.
  if ((p.Type && p.Type !== 'STANDARD') || (p.Persistence && p.Persistence !== 'PERSISTENT')) return null;
  // METADATA ANY MEMBER WROTE is read as an object or not at all: `null`, a list, a string or a number is no Metadata.
  let metadata: Record<string, unknown> = {};
  try {
    const parsed = p.Metadata ? JSON.parse(p.Metadata) as unknown : {};
    metadata = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    metadata = {};
  }
  const join = joinOfMetadata(metadata, p.Sender.Arn);
  // A CALL'S START IS ADDRESSED TO THE ROOM (`@humans`) so its people are emailed; on a surface its card and its ring reach them, and
  // the address is not said.
  const decoded = decodeContent(p.Content ?? '');
  return {
    event: event.EventType as MirroredMessage['event'],
    channelArn: p.ChannelArn,
    messageId: p.MessageId,
    senderArn: p.Sender.Arn,
    ...(typeof p.Sender.Name === 'string' && p.Sender.Name ? { senderName: p.Sender.Name } : {}),
    text: withFileLink(withDashboardLink(join ? stripRoomAddress(decoded) : decoded, p.ChannelArn, p.Sender.Arn, metadata), p.ChannelArn, p.MessageId, p.Sender.Arn, metadata),
    targets: targetsOf(p),
    ...(editedAtOf(p.LastEditedTimestamp) ? { editedAt: editedAtOf(p.LastEditedTimestamp) } : {}),
    ...(typeof metadata.responseGroup === 'string' ? { responseGroup: metadata.responseGroup } : {}),
    ...(typeof metadata.part === 'number' ? { part: metadata.part } : {}),
    ...(typeof metadata.parentMessageId === 'string' && metadata.continuation === true ? { parentMessageId: metadata.parentMessageId } : {}),
    ...cardOfMetadata(metadata),
    ...(join ? { join } : {}),
    // A HINT ALONE, which the mirror confirms against the conversation's own row before it pins anything.
    ...(metadata[STATUS_MESSAGE_HINT] === true && p.Sender.Arn.includes('/bot/') ? { statusHint: true } : {}),
    metadata,
  };
}

/**
 * A CALL'S JOIN LINK AN ASSISTANT'S MESSAGE CARRIES (`join`, written by the router's send that starts a call): read only from an
 * assistant's message and only of a vendor's join-link shape (`vendorJoinLink`), with `ring` where the app rings its members. Metadata any
 * member wrote, or a link of any other shape, carries none.
 */
export function joinOfMetadata(metadata: Record<string, unknown>, senderArn: string): MirroredMessage['join'] | undefined {
  const j = metadata.join as { url?: unknown; ring?: unknown } | undefined;
  if (!senderArn.includes('/bot/') || !j || typeof j !== 'object' || !vendorJoinLink(j.url)) return undefined;
  return { url: j.url as string, ...(j.ring === true ? { ring: true as const } : {}) };
}

/** The query a link to a conversation's dashboard in the chat app carries beside the conversation. */

/**
 * A CONVERSATION'S DASHBOARD MESSAGE, AS A SURFACE SAYS IT: its words, then a link to the dashboard in the chat app
 * (`?conversation=<id>&view=dashboard`, which the surface says under the deployment's app origin), where the conversation opens with
 * its dashboard pinned at its top. Only an assistant's message whose dashboard is this conversation's carries it: Metadata any member
 * wrote links nothing elsewhere. The chat app shows the dashboard itself on that message, so the link is a surface's alone.
 */
export function withDashboardLink(text: string, channelArn: string, senderArn: string, metadata: Record<string, unknown>): string {
  const d = metadata.dashboard as { conversationId?: unknown } | undefined;
  const conversationId = channelArn.split('/channel/')[1] ?? '';
  if (!senderArn.includes('/bot/') || !d || typeof d !== 'object' || d.conversationId !== conversationId || !/^[A-Za-z0-9._:-]{1,200}$/.test(conversationId)) return text;
  const label = templateLine('surface-mirror', {}, { section: 'label.openDashboard' }).replace(/[[\]()\n]/g, ' ').trim();
  const link = conversationDashboardLink(channelArn);
  return label && link ? `${text}\n[${label}](${link})` : text;
}

/**
 * AN ASSISTANT'S FILE MESSAGE, AS A SURFACE SAYS IT: its words, then a link to the message in the chat app
 * (`?conversation=<id>#message=<message id>`), where the file opens. A surface carries the message's words and never the file, so the
 * link is where it is read. Only an assistant's message carrying a file of its own conversation (`generated-docs/<classification>/<id>/`).
 */
export function withFileLink(text: string, channelArn: string, messageId: string, senderArn: string, metadata: Record<string, unknown>): string {
  const a = metadata.attachment as { fileKey?: unknown } | undefined;
  const conversationId = channelArn.split('/channel/')[1] ?? '';
  const ofThisConversation = typeof a?.fileKey === 'string' && a.fileKey.split('/')[2] === conversationId && a.fileKey.startsWith('generated-docs/');
  if (!senderArn.includes('/bot/') || !ofThisConversation || !/^[A-Za-z0-9._:-]{1,200}$/.test(conversationId) || !/^[A-Za-z0-9._:-]{1,200}$/.test(messageId)) return text;
  const label = templateLine('surface-mirror', {}, { section: 'label.openFile' }).replace(/[[\]()\n]/g, ' ').trim();
  return label ? `${text}\n[${label}](?${conversationRef(conversationId)}#message=${encodeURIComponent(messageId)})` : text;
}

/** An edit's instant as an ISO string, from the stream's string or the read's Date, or undefined where it names none. */
function editedAtOf(at: unknown): string | undefined {
  if (at === undefined || at === null || at === '') return undefined;
  const ms = at instanceof Date ? at.getTime() : new Date(String(at)).getTime();
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** How often, and how far apart, the row is read for a status message it does not name yet: the router records it just after posting. */
export const STATUS_ROW_READS = 3;
export const STATUS_ROW_WAIT_MS = 700;

/**
 * THE TASK CARD A MESSAGE CARRIES (`task`, as the chat app reads it), where a surface can press it: its id, state and choices. A card
 * with form fields or document versions to read first `opens`: the surface shows one button that opens a modal, whose words come from
 * the task's own record (`taskCardView`), never from this Metadata, which says only that there is something to open.
 *
 * A PINNED CARD (`pinned`: an incident's owner card, decided in the chat app's band at the top of the conversation) is a card here too:
 * a surface has no band, so its own message is where its choices are pressed, through the same press and the same checks.
 */
function cardOfMetadata(metadata: Record<string, unknown>): { card?: MirroredMessage['card'] } {
  const t = metadata.task as Record<string, unknown> | undefined;
  if (!t || typeof t !== 'object') return {};
  const opens = (Array.isArray(t.fields) && t.fields.length > 0) || t.documents === true;
  const choices = Array.isArray(t.choices) ? t.choices.filter((c): c is string => typeof c === 'string' && TOKEN.test(c)) : [];
  return typeof t.id === 'string' && TASK_ID.test(t.id) && typeof t.state === 'string' && TOKEN.test(t.state) && choices.length
    ? { card: { taskId: t.id, state: t.state, choices, ...(opens ? { opens: true as const } : {}), ...(Number.isInteger(t.expiresAt) && (t.expiresAt as number) > 0 ? { expiresAt: t.expiresAt as number } : {}) } } : {};
}

type Sender = { send(command: unknown): Promise<any> };

/** The app's own user id per connector and workspace, learned from the surface once per function instance. */
const selves = new Map<string, string>();
/** A bot's own `assistant` tag, kept once it was read: a read that failed is not kept, so the next message reads it again. */
const botAssistants = new Map<string, string | undefined>();
/** Each member the platform cannot name that was told to the operators, so one is told once per container. */
const unidentifiedTold = new Set<string>();
/** For a test: forget which unnamed members were told. */
export function _resetUnidentifiedTold(): void { unidentifiedTold.clear(); }

/**
 * THE TIME ONE SENDER CALL MAY TAKE, and a margin: its function's own timeout (10 s) and two seconds. A call this function could not
 * see answered before its own timeout is not made: it is retried with the message, as a rate limit is, so the bridge never stops
 * while a sender is posting a copy that no index row would then name.
 */
export const SENDER_CALL_BUDGET_MS = 12_000;
/** The wait before a message whose calls ran out of time is mirrored again. */
const OUT_OF_TIME_RETRY_SECONDS = 5;
/** The calls that may leave a copy on the surface: one whose answer is lost leaves a copy no index row names. */
const LEAVES_A_COPY = new Set<SurfaceCall['op']>(['post', 'private-thread', 'card']);

/** The effects, built from the clients. Exported so a test drives them with fake clients. */
export function mirrorDeps(
  c: SurfaceMirrorConfig, clients: MirrorClients, metadataOf: (m: MirroredMessage) => unknown,
  /**
   * Told of each binding a call the surface rate-limited was for, with the wait it asked for, so the message is retried there; and
   * the time this invocation has left, so no sender call is started that it could not see answered.
   */
  hooks: { limited?: (binding: Pick<SurfaceBinding, 'connectorId' | 'channelId'>, seconds: number) => void; remainingMs?: () => number } = {},
): MirrorDeps {
  const table = () => laterStackParameter(clients.ssm, c.channelContextParameter);
  const connectorOf = (id: string) => c.connectors.find((k) => k.connectorId === id);
  const invoke = async (k: MirrorConnector, teamId: string, call: unknown): Promise<SurfaceAnswer> => {
    if (hooks.remainingMs && hooks.remainingMs() < SENDER_CALL_BUDGET_MS) return { ok: false, error: SURFACE_RATE_LIMITED, retryAfter: OUT_OF_TIME_RETRY_SECONDS };
    const out = await clients.lambda.send(new InvokeCommand({ FunctionName: `${k.sender}:mirror`, Payload: Buffer.from(JSON.stringify({ teamId, call })) }));
    // A SENDER THAT STOPPED (its own timeout, a crash) may have made the call before it stopped.
    if (out?.FunctionError) return { ok: false, error: 'sender-error', outcomeUnknown: true };
    return (JSON.parse(Buffer.from(out?.Payload ?? []).toString('utf8') || 'null') ?? { ok: false, error: 'no-answer' }) as SurfaceAnswer;
  };
  /** Every one of the connector's apps' own users in the workspace (each assistant's app and the platform's, or its one app). */
  const selvesOf = async (k: MirrorConnector, teamId: string, onLimited?: (seconds: number) => void): Promise<string[]> => {
    const apps = [...new Set([...Object.values(k.assistants ?? {}), ...(k.platformAppId ? [k.platformAppId] : [])])];
    const out: string[] = [];
    for (const app of apps.length ? apps : [undefined]) {
      const key = `${k.connectorId}#${teamId}#${app ?? ''}`;
      if (!selves.has(key)) {
        const who = await invoke(k, teamId, { op: 'whoami', ...(app ? { app } : {}) });
        const wait = rateLimitOf(who);
        if (wait !== undefined) onLimited?.(wait);
        if (who.ok && who.self) selves.set(key, who.self);
      }
      const self = selves.get(key);
      if (self) out.push(self);
    }
    return out;
  };
  /** The assistant a bot is, by its own `assistant` tag, read through the identity client and kept once read. Throws where it cannot be read. */
  const assistantOfBot = async (botArn: string): Promise<string | undefined> => {
    if (!botAssistants.has(botArn)) {
      if (!clients.identity) throw new Error('no identity client to read a bot\'s assistant tag');
      const tags = (await clients.identity.send(new IdentityListTagsForResourceCommand({ ResourceARN: botArn })))?.Tags as Array<{ Key?: string; Value?: string }> | undefined;
      botAssistants.set(botArn, (tags ?? []).find((t) => t.Key === 'assistant')?.Value);
    }
    return botAssistants.get(botArn);
  };
  const item = async (key: string) => (await clients.doc.send(new GetCommand({ TableName: await table(), Key: { channelArn: key }, ConsistentRead: true })))?.Item as Record<string, unknown> | undefined;
  const bindKey = (d: Pick<DeclaredBinding, 'connectorId'>, channelArn: string) => `surface-bind#${d.connectorId}#${channelArn.split('/').pop()}`;
  /** A conditional write's refusal is an answer (false), and anything else a failure. */
  const conditional = async (write: () => Promise<unknown>): Promise<boolean> => {
    try {
      await write();
      return true;
    } catch (err) {
      if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
      throw err;
    }
  };
  return {
    bindingsOf: async (channelArn) => {
      const row = await item(channelArn);
      const listed = Array.isArray(row?.surfaces) ? row!.surfaces as unknown[] : [];
      const out: Array<SurfaceBinding & SurfaceSelf> = [];
      for (const entry of listed) {
        const [connectorId, teamId, channelId] = String(entry).split('#');
        const k = connectorOf(connectorId);
        if (!k || !k.teamIds.includes(teamId) || !channelId) continue;
        // THE CHANNEL'S OWN WATCH MUST BIND IT BACK TO THIS CONVERSATION at the connector's classification.
        const watch = await item(surfaceWatchKey(k.vendor, k.classification, k.connectorId, teamId, channelId));
        const room = String(watch?.room ?? '');
        if (watch?.classification !== k.classification || (room !== channelArn && !channelArn.endsWith(`/channel/${room}`))) continue;
        // THE APP'S OWN USER, from the surface itself (`whoami`, cached per workspace), never from a stored row. A binding whose app
        // user cannot be read is kept, with none: a delete needs none, and anything that would say something is refused without it.
        // A READ THE SURFACE RATE-LIMITED leaves the binding without its app user for now, and the message is retried there.
        const selfUserIds = await selvesOf(k, teamId, (s) => hooks.limited?.({ connectorId, channelId }, s)).catch(() => [] as string[]);
        out.push({ connectorId, vendor: k.vendor, teamId, channelId, selfUserIds, ...(typeof watch?.user === 'string' ? { user: watch.user } : {}), ...(watch?.ended ? { ended: true } : {}) });
      }
      return out;
    },
    // THE SUBJECT THE PLATFORM SET AT CREATION, from the conversation's server-only context row alone (`recordName`, else `watchedAlarm`),
    // never its name in the Amazon Chime SDK, which a member may rename: what a channel created for it is named from (`createdChannelName`).
    createdChannelSubject: async (channelArn) => {
      const row = await item(channelArn);
      const recorded = typeof row?.recordName === 'string' ? row.recordName : '';
      // THE ALARM BY ITS NAME, whether the row holds its ARN or, written before the ARN, its bare name (ADR-069 decision 13).
      const alarm = alarmRefOf(row?.watchedAlarm)?.name ?? '';
      return recorded || alarm || undefined;
    },
    conversationMembers: async (channelArn) => {
      const people: string[] = [];
      let NextToken: string | undefined;
      for (let page = 0; page < 20; page++) {
        const r = await clients.chime.send(new ListChannelMembershipsCommand({ ChannelArn: channelArn, ChimeBearer: serviceAdminArn(), MaxResults: 50, ...(NextToken ? { NextToken } : {}) }));
        for (const m of r?.ChannelMemberships ?? []) if (typeof m?.Member?.Arn === 'string' && m.Member.Arn.includes('/user/')) people.push(m.Member.Arn);
        NextToken = r?.NextToken;
        if (!NextToken) return people;
      }
      // A ROSTER LONGER THAN IT READS IS NOT KNOWN: the membership rule decides nothing on part of it.
      throw new Error('the roster could not be read whole');
    },
    personOf: async (b, userId) => {
      const adapter = CLIENT_SURFACES[b.vendor];
      if (!adapter) return null;
      const row = (await clients.doc.send(new GetCommand({ TableName: c.identitiesTable, Key: { issuerSubject: issuerSubjectKey(b.connectorId, adapter.subjectOf(b.teamId, userId)) } })))?.Item;
      return row?.status === 'active' && typeof row.personArn === 'string' ? row.personArn : null;
    },
    // THE VEND'S JOINER RULE, read through the directory now: an active account and a clearance reaching the connector's classification.
    admits: async (b, personArn) => {
      const k = connectorOf(b.connectorId);
      if (!k) return 'refused';
      return clients.admit ? clients.admit(personArn, k.classification) : admitPerson(personArn, k.classification, { directory: defaultDirectory() });
    },
    accountOf: async (b, personArn) => {
      const k = connectorOf(b.connectorId);
      const r = await clients.doc.send(new QueryCommand({
        TableName: c.identitiesTable, IndexName: IDENTITIES_BY_PERSON, KeyConditionExpression: 'personArn = :p',
        Select: 'SPECIFIC_ATTRIBUTES', ProjectionExpression: 'issuerSubject, personArn', ExpressionAttributeValues: { ':p': personArn },
      }));
      for (const row of (r?.Items ?? []) as Array<{ issuerSubject?: string }>) {
        const parsed = parseIssuerSubjectKey(row.issuerSubject);
        if (parsed?.issuer !== b.connectorId) continue;
        const [team, user] = parsed.subject.split(':');
        if (k?.teamIds.includes(team) && user) return user;
      }
      return null;
    },
    call: async (b, call, opts) => {
      const k = connectorOf(b.connectorId);
      if (!k) return { ok: false, error: 'undeclared-connector' };
      // A COPY WHOSE ANSWER WAS LOST may stand on the surface with no index row naming it, so a later redaction could not find it:
      // counted, and alarmed, as a delete not queued is.
      // A PART SAID IN PLACE (`append`) where the copy has no continuation recorded may have opened one.
      const unaccounted = () => {
        if ((LEAVES_A_COPY.has(call.op) && !(call.op === 'card' && call.messageRef)) || (call.op === 'append' && !call.spill)) {
          console.log(JSON.stringify({ _auditEvent: SURFACE_COPY_UNKNOWN, binding: bindingLabel(b), op: call.op }));
        }
      };
      let a: SurfaceAnswer;
      try {
        a = await invoke(k, b.teamId, call);
      } catch (err) {
        unaccounted();
        throw err;
      }
      if (!a.ok && a.outcomeUnknown) unaccounted();
      // THE SURFACE'S RATE LIMIT: the binding is retried after the wait it asked for, never taken as refused for good. A best-effort
      // call's limit asks for nothing: what it adds is tried with the message's next change.
      const wait = rateLimitOf(a);
      if (wait !== undefined && !opts?.bestEffort) hooks.limited?.(b, wait);
      return a;
    },
    later: (b, seconds) => hooks.limited?.(b, seconds),
    refs: {
      get: async (key) => {
        const row = await item(key);
        if (!row) return null;
        const { channelArn: _k, ...ref } = row;
        return ref as SurfaceRef;
      },
      put: async (key, value) => {
        // A MESSAGE'S INDEX ROW EXPIRES a day after the live window that lets its message change (`surfaceIndexExpiry`).
        await clients.doc.send(new PutCommand({ TableName: await table(), Item: { channelArn: key, ...value, ...(isMessageIndexKey(key) ? { ttl: surfaceIndexExpiry() } : {}) } }));
      },
      // THESE FIELDS ALONE, by an update of each one: the row's other fields (an edit's instant, a pin) stand as they are.
      set: async (key, fields) => {
        const unnamed = Object.keys(fields).filter((f) => !(SURFACE_INDEX_ROW_ATTRIBUTES as readonly string[]).includes(f));
        if (unnamed.length) throw new Error(`a field the index row is not written by: ${unnamed.join(', ')}`);
        const entries = Object.entries({ ...fields, ...(isMessageIndexKey(key) ? { ttl: surfaceIndexExpiry() } : {}) }).filter(([, v]) => v !== undefined);
        if (!entries.length) return;
        await clients.doc.send(new UpdateCommand({
          TableName: await table(), Key: { channelArn: key },
          UpdateExpression: `SET ${entries.map((_, i) => `#f${i} = :v${i}`).join(', ')}${fields.messageRef ? ' REMOVE #claimed' : ''}`,
          ExpressionAttributeNames: { ...Object.fromEntries(entries.map(([k], i) => [`#f${i}`, k])), ...(fields.messageRef ? { '#claimed': 'claimedAt' } : {}) },
          ExpressionAttributeValues: Object.fromEntries(entries.map(([, v], i) => [`:v${i}`, v])),
          ReturnValues: 'NONE',
        }));
      },
      // AN EDIT'S INSTANT MOVES ONLY FORWARD, by a conditional update of that one attribute: a retried older edit that posts after a
      // newer one never rolls the row back.
      edited: async (key, editedAt) => conditional(async () => clients.doc.send(new UpdateCommand({
        TableName: await table(), Key: { channelArn: key }, UpdateExpression: 'SET editedAt = :e',
        ConditionExpression: 'attribute_exists(messageRef) AND (attribute_not_exists(editedAt) OR editedAt < :e)',
        ExpressionAttributeValues: { ':e': editedAt }, ReturnValues: 'NONE',
      }))),
      // ONE DELIVERY POSTS A MESSAGE: its row is claimed while it names no copy, unless a claim no post recorded is stale.
      claim: async (key) => conditional(async () => clients.doc.send(new PutCommand({
        TableName: await table(), Item: { channelArn: key, claimedAt: Date.now(), ttl: surfaceIndexExpiry() },
        ConditionExpression: 'attribute_not_exists(channelArn) OR (attribute_not_exists(messageRef) AND claimedAt < :stale)',
        ExpressionAttributeValues: { ':stale': Date.now() - SURFACE_CLAIM_STALE_MS },
      }))),
      // GIVEN BACK BY MAKING IT STALE, while it still names no copy, so the next delivery claims it at once.
      release: async (key) => { await conditional(async () => clients.doc.send(new PutCommand({
        TableName: await table(), Item: { channelArn: key, claimedAt: 0, ttl: surfaceIndexExpiry() }, ConditionExpression: 'attribute_not_exists(messageRef)',
      }))); },
    },
    declaredBindings: async (channelArn) => {
      const tags = await readChannelTags(clients.chime as never, channelArn);
      // A PERSON'S 1:1, bound to the surface conversation its creator's tags name, at its own classification and declared workspace.
      const direct = String(tags[SURFACE_DIRECT_TAG] ?? '').split('/');
      if (direct.length === 4 && tags[SURFACE_DIRECT_PERSON_TAG]) {
        const [connectorId, teamId, channelId, user] = direct;
        const k = connectorOf(connectorId);
        if (!k || k.classification !== tags.classification || !k.teamIds.includes(teamId) || !/^D[A-Z0-9]{2,31}$/.test(channelId)) return [];
        return [{ connectorId, vendor: k.vendor, teamId, channelId, direct: { user, person: String(tags[SURFACE_DIRECT_PERSON_TAG]) } }];
      }
      const row = await item(channelArn);
      const type = typeof row?.conversationType === 'string' ? row.conversationType : '';
      if (!type) return [];
      const out: DeclaredBinding[] = [];
      for (const k of c.connectors) {
        // A CONNECTOR BINDS ONLY A CONVERSATION OF ITS OWN CLASSIFICATION, read from the conversation's immutable tag.
        if (tags.classification !== k.classification) continue;
        const d = k.channels?.find((x) => x.conversationType === type);
        if (d) out.push({ connectorId: k.connectorId, vendor: k.vendor, teamId: d.teamId, ...(d.channelId ? { channelId: d.channelId } : {}), ...(d.create ? { create: d.create } : {}) });
      }
      return out;
    },
    // ONCE PER CONNECTOR AND CONVERSATION, unless a claim that recorded no channel is stale (its delivery stopped mid-bind).
    claimBinding: async (d, channelArn) => conditional(async () => clients.doc.send(new PutCommand({
      TableName: await table(), Item: { channelArn: bindKey(d, channelArn), at: new Date().toISOString(), claimedAt: Date.now() },
      ConditionExpression: 'attribute_not_exists(channelArn) OR (attribute_not_exists(channelId) AND claimedAt < :stale)',
      ExpressionAttributeValues: { ':stale': Date.now() - SURFACE_CLAIM_STALE_MS },
    }))),
    claimedChannel: async (d, channelArn) => {
      const claim = await item(bindKey(d, channelArn));
      return typeof claim?.channelId === 'string' ? claim.channelId : null;
    },
    recordClaimedChannel: async (d, channelArn, channelId) => {
      await clients.doc.send(new PutCommand({
        TableName: await table(), Item: { channelArn: bindKey(d, channelArn), at: new Date().toISOString(), claimedAt: Date.now(), channelId },
      }));
    },
    releaseClaim: async (d, channelArn) => {
      await conditional(async () => clients.doc.send(new DeleteCommand({ TableName: await table(), Key: { channelArn: bindKey(d, channelArn) }, ConditionExpression: 'attribute_not_exists(channelId)' })));
    },
    writeBinding: async (b, channelArn) => {
      const k = connectorOf(b.connectorId);
      if (!k) return false;
      const TableName = await table();
      // THE CHANNEL'S WATCH, only where the channel is unbound or already this conversation's.
      const watched = await conditional(() => clients.doc.send(new PutCommand({
        TableName, Item: { channelArn: surfaceWatchKey(k.vendor, k.classification, k.connectorId, b.teamId, b.channelId), room: channelArn, classification: k.classification, ...(b.user ? { user: b.user } : {}) },
        ConditionExpression: 'attribute_not_exists(channelArn) OR room = :room', ExpressionAttributeValues: { ':room': channelArn },
      })));
      if (!watched) return false;
      const entry = `${b.connectorId}#${b.teamId}#${b.channelId}`;
      // AND THE CONVERSATION'S OWN LIST, by that one attribute.
      await conditional(() => clients.doc.send(new UpdateCommand({
        TableName, Key: { channelArn },
        UpdateExpression: 'SET surfaces = list_append(if_not_exists(surfaces, :none), :entry)',
        ConditionExpression: 'attribute_not_exists(surfaces) OR NOT contains(surfaces, :one)',
        ExpressionAttributeValues: { ':none': [], ':entry': [entry], ':one': entry },
        ReturnValues: 'NONE',
      })));
      return true;
    },
    originalRemains: async (b, channelArn, ref) => {
      // ONCE PER SURFACE MESSAGE: every part of a message in parts names one grant, and a message claims its notice by it.
      const once = `surface-remains#${b.connectorId}#${ref.grant ?? ref.messageRef ?? ''}`;
      const claimed = await conditional(async () => clients.doc.send(new PutCommand({
        TableName: await table(), Item: { channelArn: once, at: new Date().toISOString(), ttl: Math.floor(Date.now() / 1000) + 30 * 86_400 },
        ConditionExpression: 'attribute_not_exists(channelArn)',
      })));
      if (!claimed) return;
      await postAdminNotice(adminNotice({ name: 'surface-original-remains', values: { connector: b.connectorId, conversation: channelArn.split('/').pop() ?? '' } }, 'surface-original-remains', { connectorId: b.connectorId }));
    },
    unbind: async (b, channelArn) => {
      const k = connectorOf(b.connectorId);
      if (!k) return;
      const TableName = await table();
      if (/^D[A-Z0-9]{2,31}$/.test(b.channelId)) {
        // A DIRECT BINDING ENDS BY A MARK on its watch, while the watch names this conversation: its copies stay reachable by a delete,
        // and it holds again once its account and its person do.
        await conditional(() => clients.doc.send(new UpdateCommand({
          TableName, Key: { channelArn: surfaceWatchKey(k.vendor, k.classification, k.connectorId, b.teamId, b.channelId) },
          UpdateExpression: 'SET ended = :at', ConditionExpression: 'room = :room', ExpressionAttributeValues: { ':room': channelArn, ':at': new Date().toISOString() },
          ReturnValues: 'NONE',
        })));
        console.log(JSON.stringify({ _auditEvent: 'surface_binding_ended', connectorId: b.connectorId, channelId: b.channelId }));
        return;
      }
      // THE WATCH, while it names this conversation; then the conversation's own entry, by its place in the list.
      await conditional(() => clients.doc.send(new DeleteCommand({
        TableName, Key: { channelArn: surfaceWatchKey(k.vendor, k.classification, k.connectorId, b.teamId, b.channelId) },
        ConditionExpression: 'room = :room', ExpressionAttributeValues: { ':room': channelArn },
      })));
      const entry = `${b.connectorId}#${b.teamId}#${b.channelId}`;
      const listed = (await item(channelArn))?.surfaces;
      const at = Array.isArray(listed) ? listed.indexOf(entry) : -1;
      if (at < 0) return;
      await conditional(() => clients.doc.send(new UpdateCommand({
        TableName, Key: { channelArn }, UpdateExpression: `REMOVE surfaces[${at}]`,
        ConditionExpression: `surfaces[${at}] = :entry`, ExpressionAttributeValues: { ':entry': entry }, ReturnValues: 'NONE',
      })));
      // ITS BIND CLAIM IS GIVEN BACK, so the conversation can be bound anew.
      await clients.doc.send(new DeleteCommand({ TableName, Key: { channelArn: bindKey(b, channelArn) } }));
      console.log(JSON.stringify({ _auditEvent: 'surface_binding_ended', connectorId: b.connectorId, channelId: b.channelId }));
    },
    bindThread: async (b, directChannel, threadRef, channelArn, user, target) => {
      const k = connectorOf(b.connectorId);
      if (!k) return;
      const key = surfaceWatchKey(k.vendor, k.classification, k.connectorId, b.teamId, `${directChannel}:${threadRef}`);
      // A PERSON'S MESSAGE KEEPS THE REPLY TARGET an assistant's message named here, while the watch is this conversation's.
      const before = target ? undefined : await item(key);
      const kept = target ?? (before?.room === channelArn && typeof before?.target === 'string' ? before.target : undefined);
      // WRITTEN WHOLE, so an earlier `ended` mark goes: a targeted send reaches here only for a linked member (`mirrorTargeted`).
      // IT EXPIRES as the message index does, counted from the thread's latest message: it serves only changes to messages the live
      // window still holds (`surfaceIndexExpiry`).
      await clients.doc.send(new PutCommand({
        TableName: await table(),
        Item: { channelArn: key, room: channelArn, classification: k.classification, user, ...(kept ? { target: kept } : {}), ttl: surfaceIndexExpiry() },
      }));
    },
    threadUser: async (b, directChannel, threadRef, channelArn) => {
      const k = connectorOf(b.connectorId);
      if (!k) return null;
      // THE THREAD'S OWN WATCH, while it binds this conversation at the connector's classification: the one record of its member.
      const w = await item(surfaceWatchKey(k.vendor, k.classification, k.connectorId, b.teamId, `${directChannel}:${threadRef}`));
      return w && !isExpired(w) && w.room === channelArn && w.classification === k.classification && typeof w.user === 'string' ? w.user : null;
    },
    endThread: async (b, directChannel, threadRef, channelArn) => {
      const k = connectorOf(b.connectorId);
      if (!k) return;
      // ENDED BY A MARK, while the watch names this conversation: a delete still reaches what was said there.
      await conditional(async () => clients.doc.send(new UpdateCommand({
        TableName: await table(), Key: { channelArn: surfaceWatchKey(k.vendor, k.classification, k.connectorId, b.teamId, `${directChannel}:${threadRef}`) },
        UpdateExpression: 'SET ended = :at', ConditionExpression: 'room = :room', ExpressionAttributeValues: { ':room': channelArn, ':at': new Date().toISOString() },
        ReturnValues: 'NONE',
      })));
      console.log(JSON.stringify({ _auditEvent: 'surface_binding_ended', connectorId: b.connectorId, channelId: directChannel }));
    },
    lineOf: (form) => templateLine(form === 'directEnded' ? 'surface-refusal' : 'surface-mirror', {}, { form }),
    choiceLabelOf: (choice) => (/^[a-z0-9_]{1,64}$/.test(choice) ? templateLine('surface-mirror', {}, { section: `label.choice.${choice}` }) : ''),
    parentOf: async (channelArn) => {
      const row = await item(channelArn);
      return parentConversationOf(typeof row?.parentRef === 'string' ? row.parentRef : undefined, channelArn);
    },
    // THE CONVERSATION'S OWN ROW NAMES ITS STATUS MESSAGE; a row that names none yet is read again, a few times, for a moment.
    isStatusMessage: async (channelArn, messageId) => {
      for (let i = 0; i < STATUS_ROW_READS; i++) {
        const named = ((await item(channelArn))?.statusMessage as { messageId?: unknown } | undefined)?.messageId;
        if (typeof named === 'string') return named === messageId;
        if (i < STATUS_ROW_READS - 1) await new Promise((r) => setTimeout(r, STATUS_ROW_WAIT_MS));
      }
      return false;
    },
    // THE STATUS RECORD'S LINKS, while the conversation's own row names this message: its dashboard, from its own id, and the record's
    // link and number and the call's join link, each of the shape the status keeps (`statusLinks`). The row is read, never written.
    statusLinksOf: async (channelArn, messageId) => {
      const s = (await item(channelArn))?.statusMessage as { messageId?: unknown; values?: Record<string, unknown> } | undefined;
      if (typeof s?.messageId !== 'string' || s.messageId !== messageId) return null;
      const v = statusLinks(s.values);
      const dashboard = conversationDashboardLink(channelArn);
      return {
        ...(dashboard ? { dashboard } : {}), ...(v[RECORD_LINK_VALUE] ? { record: v[RECORD_LINK_VALUE] } : {}),
        ...(v[RECORD_NUMBER_VALUE] ? { recordNumber: v[RECORD_NUMBER_VALUE] } : {}), ...(vendorJoinLink(v[MEETING_LINK_VALUE]) ? { call: v[MEETING_LINK_VALUE] } : {}),
      };
    },
    // A BOOKMARK'S TITLE, from the mirror's template alone: a record with no number held takes its unnumbered form.
    bookmarkTitleOf: (kind, vendor, number) => {
      const token = /^[a-z0-9-]{1,40}$/;
      if (kind === 'dashboard') return templateLine('surface-mirror', {}, { section: 'label.bookmark.dashboard' });
      if (!vendor || !token.test(vendor)) return '';
      if (kind === 'call') return templateLine('surface-mirror', {}, { section: `label.bookmark.call.${vendor}` });
      return number && STATUS_RECORD_NUMBER.test(number)
        ? templateLine('surface-mirror', {}, { section: `label.bookmark.record.${vendor}`, values: { number } })
        : templateLine('surface-mirror', {}, { section: `label.bookmark.record.${vendor}.unnumbered` });
    },
    // A CHANNEL'S BOOKMARKS ROW, by its own fields (`bookmarks`, `claimedAt`, `claimedBy`, `ttl`), each write conditional or naming the
    // row's own key: one delivery holds it at a time, by a holder token of its own (`claimedBy`, as a take's `takenBy` is,
    // `guest-abuse.ts`), and a claim its delivery left behind is taken over once stale. A release removes only the claim its own token
    // holds, so a claim another delivery took over meanwhile stands.
    bookmarkRow: {
      claim: async (key) => {
        const holder = randomUUID();
        const taken = await conditional(async () => clients.doc.send(new UpdateCommand({
          TableName: await table(), Key: { channelArn: key }, UpdateExpression: 'SET claimedAt = :now, claimedBy = :by, #ttl = :ttl',
          ConditionExpression: 'attribute_not_exists(claimedAt) OR claimedAt < :stale', ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':now': Date.now(), ':by': holder, ':stale': Date.now() - SURFACE_CLAIM_STALE_MS, ':ttl': surfaceIndexExpiry() }, ReturnValues: 'NONE',
        })));
        return taken ? holder : null;
      },
      record: async (key, bookmarks) => {
        await clients.doc.send(new UpdateCommand({
          TableName: await table(), Key: { channelArn: key }, UpdateExpression: 'SET bookmarks = :b, #ttl = :ttl', ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':b': bookmarks, ':ttl': surfaceIndexExpiry() }, ReturnValues: 'NONE',
        }));
      },
      release: async (key, holder) => {
        await conditional(async () => clients.doc.send(new UpdateCommand({
          TableName: await table(), Key: { channelArn: key }, UpdateExpression: 'REMOVE claimedAt, claimedBy',
          ConditionExpression: 'claimedBy = :by', ExpressionAttributeValues: { ':by': holder }, ReturnValues: 'NONE',
        })));
      },
    },
    // A SCOPE THE APP WAS NOT GRANTED, told to the operators in the log once per recheck window: the surface said nothing in the channel.
    scopeMissing: (b, op) => {
      console.warn(JSON.stringify({ _auditEvent: SURFACE_SCOPE_MISSING, binding: bindingLabel(b), op, error: 'missing_scope' }));
    },
    appFor: async (b, senderArn) => {
      const k = connectorOf(b.connectorId);
      if (!k?.assistants && !k?.platformAppId) return undefined;
      // AN ASSISTANT'S MESSAGE posts from its own app, read from the bot's own tag; anything else from the platform's. A bot is an
      // Amazon Chime SDK identity resource, so its tags are read through the identity client. A read that fails throws, so the
      // message is delivered again rather than said as the platform's app, which cannot reach an assistant's own direct message.
      if (senderArn.includes('/bot/')) {
        const assistant = await assistantOfBot(senderArn);
        if (assistant && k.assistants?.[assistant]) return k.assistants[assistant];
      }
      return k.platformAppId;
    },
    // A MENTION OF AN ASSISTANT is said as its own app's user: the app its bot's own tag maps it to on this connector, and that app's
    // user as the surface answers `whoami` (cached per workspace). Any other bot, or one whose app's user cannot be read: none.
    assistantUserOf: async (b, botArn) => {
      const k = connectorOf(b.connectorId);
      if (!k?.assistants || !botArn.includes('/bot/')) return null;
      const assistant = await assistantOfBot(botArn);
      const app = assistant ? k.assistants[assistant] : undefined;
      if (!app) return null;
      const key = `${k.connectorId}#${b.teamId}#${app}`;
      if (!selves.has(key)) {
        const who = await invoke(k, b.teamId, { op: 'whoami', app });
        if (who.ok && who.self) selves.set(key, who.self);
      }
      return selves.get(key) ?? null;
    },
    // A MEMBER THE PLATFORM CANNOT NAME: a security event, logged and told to the operators (always on), once per connector, channel and
    // member for the container. The notice names ids alone: never a name, never a message's words.
    unidentified: async (b, channelArn, who) => {
      const key = `${b.connectorId}#${b.channelId}#${who.user ?? ''}#${who.member ?? ''}#${who.action}`;
      if (unidentifiedTold.has(key)) return;
      unidentifiedTold.add(key);
      console.error('[surface-mirror][SecurityEvent] a member the platform cannot name', {
        connector: b.connectorId, channel: b.channelId, conversation: channelArn.split('/').pop() ?? '', ...(who.user ? { user: who.user } : {}), ...(who.member ? { member: who.member } : {}), action: who.action,
      });
      await postAdminNotice(adminNotice({
        name: 'surface-member-unidentified', ...(who.member ? { form: 'member' } : {}),
        values: { connector: b.connectorId, channel: b.channelId, account: who.user ?? who.member ?? '', action: who.action },
      }, 'surface-member-unidentified', { connectorId: b.connectorId })).catch(() => false);
    },
    // A DELETE THAT MUST LAND: queued for the connector's sender, which retries it until Slack confirms it.
    durable: async (b, call) => {
      const k = connectorOf(b.connectorId);
      if (!k?.deletesQueueUrl || !clients.sqs) {
        const a = k ? await invoke(k, b.teamId, call) : { ok: false as const, error: 'undeclared-connector' };
        if (!a.ok) throw new Error(`the delete was not confirmed: ${a.error}`);
        return;
      }
      await clients.sqs.send(new SendMessageCommand({ QueueUrl: k.deletesQueueUrl, MessageBody: JSON.stringify({ teamId: b.teamId, call }) }));
    },
    // AS THE SERVICE ADMIN alone: a targeted response's parts are never read back here (`append`).
    textOf: async (channelArn, messageId) => {
      const r = await clients.chime.send(new GetChannelMessageCommand({ ChannelArn: channelArn, MessageId: messageId, ChimeBearer: serviceAdminArn() }));
      return typeof r?.ChannelMessage?.Content === 'string' ? decodeContent(r.ChannelMessage.Content) : null;
    },
    cameFromSurface: async (m, b) => {
      const k = connectorOf(b.connectorId);
      if (!k) return false;
      const read = async (classification: string, key: string): Promise<GrantRow | null> =>
        ((await clients.doc.send(new GetCommand({ TableName: `${c.grantsTablePrefix}${classification}`, Key: { pk: `slack#${key}` }, ConsistentRead: true })))?.Item as GrantRow | undefined) ?? null;
      const fields = await connectorFieldsOf({
        is_bot: false, event_type: 'CREATE_CHANNEL_MESSAGE', message_id: m.messageId, sender_arn: m.senderArn, channel_arn: m.channelArn,
        conversation_classification: k.classification, metadata: metadataOf(m),
      }, read);
      return fields.connector_id === b.connectorId;
    },
  };
}


type MirrorClients = {
  doc: Sender; ssm: Sender; lambda: Sender; chime: Sender; identity?: Sender; sqs?: Sender;
  /** A member's admission at a classification (`admitPerson`), where a test gives one; the deployment's directory otherwise. */
  admit?: (personArn: string, classification: string) => Promise<'admitted' | 'refused' | 'undetermined'>;
};
let clients: MirrorClients | null = null;
/** The clients a call uses: the ones a test injects, else the function instance's own, made once. */
const clientsOf = (injected?: MirrorClients): MirrorClients =>
  injected ?? (clients ??= { doc: DynamoDBDocumentClient.from(new DynamoDBClient({})), ssm: new SSMClient({}), lambda: new LambdaClient({}), chime: chimeMessagingClient(), identity: chimeIdentityClient(), sqs: new SQSClient({}) });

/** What a mirror run is told of its invocation: the time it has left (`context.getRemainingTimeInMillis`). */
export interface MirrorRunOptions {
  remainingMs?: () => number;
}

export { SURFACE_DELETE_NOT_QUEUED, SURFACE_RETRY_NOT_QUEUED };
const narrowing = (m: { event: string }): boolean => m.event === 'DELETE_CHANNEL_MESSAGE' || m.event === 'REDACT_CHANNEL_MESSAGE';

/** How many bindings one retry may name: a conversation's surface channels are few. */
const RETRY_BINDINGS_MAX = 20;
/** How many members one targeted message's retry may name. */
const RETRY_TARGETS_MAX = 50;
const BINDING_LABEL = /^[a-z0-9][a-z0-9-]{0,62}\/[A-Za-z0-9:._-]{1,128}$/;
const CHANNEL_ARN = /^arn:aws[a-z-]*:chime:[a-z0-9-]+:\d{12}:app-instance\/[A-Za-z0-9-]{1,64}\/channel\/[A-Za-z0-9_-]{1,128}$/;
const MESSAGE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

/**
 * Mirror one stored event, for every binding or for the ones a retry names, and answer each binding the surface rate-limited with the
 * wait it asked for (the longest, where several calls were limited). Only a binding this message was mirrored at, or was being bound
 * at, is answered: a limit on another conversation's binding (a link's target) or on a binding the retry does not name asks for no
 * retry of this message. Never throws.
 */
async function mirrorOnce(m: Mirrored | null, c: SurfaceMirrorConfig, cl: MirrorClients, only?: readonly string[], o: MirrorRunOptions = {}): Promise<Map<string, number>> {
  const limited = new Map<string, number>();
  if (!m) return limited;
  try {
    const deps = mirrorDeps(c, cl, () => m.metadata, {
      limited: (b, seconds) => {
        const key = bindingLabel(b);
        limited.set(key, Math.max(limited.get(key) ?? 0, seconds));
      },
      ...(o.remainingMs ? { remainingMs: o.remainingMs } : {}),
    });
    const outcomes = await mirrorMessage(m, CLIENT_SURFACES, deps, only ? { only } : {});
    const mirroredAt = new Set(outcomes.map((x) => x.binding));
    for (const key of [...limited.keys()]) if (!mirroredAt.has(key)) limited.delete(key);
    for (const x of outcomes) if (x.mirrored === 'refused') console.log(JSON.stringify({ _auditEvent: 'surface_mirror_refused', binding: x.binding, reason: x.reason, ...(limited.has(x.binding) ? { retryAfter: limited.get(x.binding) } : {}) }));
    // A DELETE OR A REDACTION NOT QUEUED leaves a surface copy: its own event, which the bridge's alarm counts.
    if (narrowing(m) && outcomes.some((x) => x.mirrored === 'refused')) console.log(JSON.stringify({ _auditEvent: SURFACE_DELETE_NOT_QUEUED, messageId: m.messageId }));
  } catch (err) {
    console.warn('[surface-mirror] a message could not be mirrored (non-fatal):', (err as Error)?.name);
    if (narrowing(m)) console.log(JSON.stringify({ _auditEvent: SURFACE_DELETE_NOT_QUEUED, messageId: m.messageId }));
  }
  return limited;
}

/** How long one conversation's surface channels are kept for the notice emails of one notification: its recipients read them once. */
const SURFACE_LINK_BINDINGS_MS = 10_000;

/**
 * A PERSON'S LINK TO A CONVERSATION'S SURFACE CHANNEL, for the notice emails (`SurfaceLinkFor`, `lib/channel-notify.ts`): the
 * conversation's binding, read from its own row and confirmed by its channel's watch at the connector's classification
 * (`bindingsOf`, read once for a notification's recipients), and the person's own linked account at that connector, read live
 * (`accountOf`). The link is the adapter's own, of its own shape (`ids.channelLink`). Null where the conversation is not bound, it is a
 * direct conversation, or the person has no linked account there: they are sent the chat app's link.
 */
export function surfaceLinkFor(c: SurfaceMirrorConfig | null = surfaceMirrorConfigFromEnv()): ((personArn: string, conversationId: string) => Promise<{ url: string; surface: string } | null>) | undefined {
  if (!c) return undefined;
  let deps: MirrorDeps | undefined;
  const bindings = new Map<string, { at: number; read: Promise<Array<SurfaceBinding & SurfaceSelf>> }>();
  const bindingsOf = (channelArn: string) => {
    const now = Date.now();
    for (const [k, v] of bindings) if (now - v.at > SURFACE_LINK_BINDINGS_MS) bindings.delete(k);
    const hit = bindings.get(channelArn);
    if (hit) return hit.read;
    const read = deps!.bindingsOf(channelArn);
    // A READ THAT FAILED IS NOT KEPT: the next recipient reads again.
    read.catch(() => bindings.delete(channelArn));
    bindings.set(channelArn, { at: now, read });
    return read;
  };
  return async (personArn, conversationId) => {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(conversationId)) return null;
    const app = isPersonArn(personArn) ? appInstanceArnOf(personArn) : null;
    if (!app?.startsWith('arn:aws:chime:')) return null;
    deps ??= mirrorDeps(c, clientsOf(), () => ({}));
    for (const b of await bindingsOf(`${app}/channel/${conversationId}`)) {
      const adapter = CLIENT_SURFACES[b.vendor];
      if (!adapter?.channelLink || !adapter.ids.channel.test(b.channelId) || adapter.isDirect(b.channelId)) continue;
      if (!(await deps.accountOf(b, personArn))) continue;
      const url = adapter.channelLink(b.teamId, b.channelId);
      if (!adapter.ids.channelLink?.test(url)) continue;
      return { url, surface: adapter.displayName ?? b.vendor };
    }
    return null;
  };
}

/** The wait a retry is held back for: the longest any of its bindings asked for, within the cap. */
const waitOf = (limited: Map<string, number>): number => Math.min(SURFACE_RETRY_AFTER_MAX_SECONDS, Math.max(1, ...limited.values()));

/**
 * WHAT A RETRY CARRIES: ids alone for a message the service admin can read again. The event's kind, the conversation, the message and
 * the bindings it was limited on; the words are read again from the Amazon Chime SDK when the retry runs (tenet D7), so what was
 * redacted, deleted or edited while it waited is what the retry sees.
 *
 * A TARGETED MESSAGE'S RETRY CARRIES ITS WORDS (`event`, the stored event as the stream carried it, and the members it is addressed to),
 * since the service admin is refused a message addressed to others (ADR-023, measured). It goes to a queue of its own, encrypted under a
 * key only the bridge's role may use and kept two hours, and before and after it says the words it reads the message's mark
 * (`markKey`), which the mirror writes for every removal and edit whether or not a copy was said: a removed message says nothing, and
 * one removed while it was said is removed at once; an edited one says nothing, the edit being said to every member who has no copy.
 */
export interface SurfaceMirrorRetry {
  v: 2;
  kind: MirroredMessage['event'];
  channelArn: string;
  messageId?: string;
  only: string[];
  targets?: string[];
  /** A targeted message's stored event, its words included. */
  event?: MessageStreamEvent;
}

/** A retry's body from a stored event: its ids alone, and a targeted message's event. */
export function retryBodyOf(event: MessageStreamEvent, only: readonly string[]): SurfaceMirrorRetry {
  const p = event.Payload ?? {};
  const targets = targetsOf(p);
  const worded = targets.length && (event.EventType === 'CREATE_CHANNEL_MESSAGE' || event.EventType === 'UPDATE_CHANNEL_MESSAGE');
  return {
    v: 2, kind: event.EventType as MirroredMessage['event'], channelArn: String(p.ChannelArn ?? ''),
    ...(p.MessageId ? { messageId: p.MessageId } : {}), only: only.slice(0, RETRY_BINDINGS_MAX),
    ...(targets.length ? { targets: targets.slice(0, RETRY_TARGETS_MAX) } : {}),
    ...(worded ? { event } : {}),
  };
}

/** The ids a queued retry names, read and checked, and a targeted message's event, or null for a body of another shape. */
function retryIdsOf(raw: unknown): SurfaceMirrorRetry | null {
  const body = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const { kind, channelArn, messageId } = body;
  const targets: unknown = body.targets ?? [];
  const only = Array.isArray(body.only) ? body.only.filter((x: unknown): x is string => typeof x === 'string' && BINDING_LABEL.test(x)).slice(0, RETRY_BINDINGS_MAX) : [];
  if (body.v !== 2 || !only.length || typeof channelArn !== 'string' || !CHANNEL_ARN.test(channelArn)) return null;
  const membership = MEMBERSHIP_EVENTS.has(String(kind));
  if (!membership && (!MIRRORED_EVENTS.has(String(kind)) || typeof messageId !== 'string' || !MESSAGE_ID.test(messageId))) return null;
  // A TARGET IS A PERSON OF THIS CONVERSATION'S OWN APP INSTANCE, or the retry is refused whole.
  const app = appInstanceArnOf(channelArn);
  if (!Array.isArray(targets) || targets.length > RETRY_TARGETS_MAX || targets.some((t) => typeof t !== 'string' || !isPersonOf(t, app))) return null;
  // A TARGETED MESSAGE'S EVENT names this retry's kind, conversation and message, and is addressed to these members alone.
  let event: MessageStreamEvent | undefined;
  if (body.event !== undefined) {
    const e = body.event as MessageStreamEvent;
    const p = e && typeof e === 'object' ? e.Payload : undefined;
    if (!targets.length || (kind !== 'CREATE_CHANNEL_MESSAGE' && kind !== 'UPDATE_CHANNEL_MESSAGE') || e.EventType !== kind || p?.ChannelArn !== channelArn || p?.MessageId !== messageId) return null;
    event = { ...e, Payload: { ...p, Target: (targets as string[]).map((MemberArn) => ({ MemberArn })), Targets: undefined } };
  }
  return {
    v: 2, kind: kind as SurfaceMirrorRetry['kind'], channelArn, ...(membership ? {} : { messageId: messageId as string }), only,
    ...(targets.length ? { targets: targets as string[] } : {}), ...(event ? { event } : {}),
  };
}

/** The message as it stands now in the Amazon Chime SDK, read as the service admin: gone, withheld, unread, or standing. */
type Current = { state: 'gone' } | { state: 'withheld'; why: string } | { state: 'unread'; why: string } | { state: 'stands'; message: Mirrored };

/** Whether the message was deleted or redacted, so its removal follows on the surface. */
const removedNow = (x: Current): boolean => x.state === 'gone' || (x.state === 'withheld' && x.why === 'redacted');
/** The removal a retry follows: the message's deletion or its redaction, which carries no words. */
const removalOf = (r: SurfaceMirrorRetry, x: Current): Mirrored => wordless(x.state === 'gone' ? 'DELETE_CHANNEL_MESSAGE' : 'REDACT_CHANNEL_MESSAGE', r.channelArn, r.messageId!);

async function currentOf(r: SurfaceMirrorRetry, chime: Sender): Promise<Current> {
  let read: Record<string, any> | undefined;
  try {
    read = (await chime.send(new GetChannelMessageCommand({ ChannelArn: r.channelArn, MessageId: r.messageId!, ChimeBearer: serviceAdminArn() })))?.ChannelMessage;
  } catch (err) {
    const name = (err as Error)?.name || 'error';
    return name === 'NotFoundException' ? { state: 'gone' } : { state: 'unread', why: name };
  }
  if (!read) return { state: 'gone' };
  if (read.Redacted === true) return { state: 'withheld', why: 'redacted' };
  // A MESSAGE A CHANNEL FLOW HELD OR DENIED is not part of the record.
  if (read.Status?.Value && read.Status.Value !== 'SENT') return { state: 'withheld', why: 'not-sent' };
  const message = mirroredMessageOf({
    EventType: r.kind,
    Payload: {
      ChannelArn: r.channelArn, MessageId: r.messageId, Content: read.Content, Metadata: read.Metadata, Type: read.Type, Persistence: read.Persistence,
      Sender: { Arn: read.Sender?.Arn, Name: read.Sender?.Name }, Target: (r.targets ?? []).map((MemberArn) => ({ MemberArn })),
      LastEditedTimestamp: editedAtOf(read.LastEditedTimestamp),
    },
  });
  return message ? { state: 'stands', message } : { state: 'withheld', why: 'not-mirrored' };
}

// ── A MESSAGE'S MARK (`markKey`) ─────────────────────────────────────────────────────────────────────────────────────────────

/** How long a mark is kept: well past a targeted retry's two hours on its queue and six in its dead-letter queue. */
const MARK_TTL_SECONDS = 86_400;
type Mark = { removed?: string; editedAt?: string; targets?: string[] };

/**
 * A mark's fields, set by an update of those alone (`SURFACE_MARK_ATTRIBUTES`), under a condition where one is given, with any value the
 * condition names beside the fields. False where the condition did not hold.
 */
async function writeMark(c: SurfaceMirrorConfig, cl: MirrorClients, key: string, fields: Mark, condition?: string, conditionValues: Record<string, string> = {}): Promise<boolean> {
  const entries = Object.entries({ ...fields, ttl: Math.floor(Date.now() / 1000) + MARK_TTL_SECONDS });
  try {
    await cl.doc.send(new UpdateCommand({
      TableName: await laterStackParameter(cl.ssm, c.channelContextParameter), Key: { channelArn: key },
      UpdateExpression: `SET ${entries.map(([k]) => `#${k} = :${k}`).join(', ')}`,
      // ONLY THE NAMES THE REQUEST USES: DynamoDB refuses a request that declares a name its expressions never read.
      ExpressionAttributeNames: Object.fromEntries([
        ...entries.map(([k]) => [`#${k}`, k]),
        ...(['removed', 'editedAt'] as const).filter((k) => condition?.includes(`#${k}`)).map((k) => [`#${k}`, k]),
      ]),
      ExpressionAttributeValues: { ...Object.fromEntries(entries.map(([k, v]) => [`:${k}`, v])), ...(condition ? conditionValues : {}) },
      ...(condition ? { ConditionExpression: condition } : {}), ReturnValues: 'NONE',
    }));
    return true;
  } catch (err) {
    if ((err as Error)?.name !== 'ConditionalCheckFailedException') throw err;
    return false;
  }
}

/** A message's mark, read consistently, or null where none is. Throws where it cannot be read, so a retry is retried. */
async function readMark(c: SurfaceMirrorConfig, cl: MirrorClients, channelArn: string, messageId: string): Promise<Mark | null> {
  const item = (await cl.doc.send(new GetCommand({
    TableName: await laterStackParameter(cl.ssm, c.channelContextParameter), Key: { channelArn: markKey(channelArn, messageId) }, ConsistentRead: true,
  })))?.Item as (Mark & { ttl?: number }) | undefined;
  return item && !isExpired(item) ? item : null;
}

/**
 * MARK WHAT THE MIRROR IS TOLD OF A MESSAGE, before anything is said: a deletion or a redaction marks it removed, and an edit records its
 * instant, only forward and never over a removal. A mark that cannot be written refuses nothing on the live path: the removal itself
 * lands by its own event, and a targeted retry that reads no mark reads again after it says its words.
 */
async function markMessage(c: SurfaceMirrorConfig, cl: MirrorClients, m: Mirrored): Promise<void> {
  if (!m.messageId) return;
  const key = markKey(m.channelArn, m.messageId);
  if (narrowing(m)) await writeMark(c, cl, key, { removed: m.event === 'DELETE_CHANNEL_MESSAGE' ? 'deleted' : 'redacted' });
  else if (m.event === 'UPDATE_CHANNEL_MESSAGE') {
    const editedAt = m.editedAt ?? new Date().toISOString();
    await writeMark(c, cl, key, { editedAt }, 'attribute_not_exists(#removed) AND (attribute_not_exists(#editedAt) OR #editedAt < :editedAt)');
  }
}

/**
 * Mirror one stream record. Never throws. A binding the surface rate-limited is retried after the wait it asked for, through the
 * mirror's retry queue (its DelaySeconds), for that binding alone; a targeted message through its own encrypted queue, with its words.
 * A retry that cannot be queued is counted and alarmed. An edit of a targeted message is said to the members a queued retry of it names
 * (its mark's `targets`), where the edit's own event does not name them.
 *
 * AN EDIT AND A TARGETED RETRY'S MEMBERS NEVER MISS EACH OTHER: an edit marks its instant before it reads the members, and the members
 * are marked only while no newer edit is. So either the members were marked first, and the edit reads them and is said to them (the
 * retry, finding the edit newer, then says nothing), or the edit was marked first and was said to nobody without a copy, and the retry,
 * whose words are older, is counted lost and alarmed rather than queued.
 */
export async function surfaceMirrorOnDelivery(event: MessageStreamEvent, c: SurfaceMirrorConfig | null = surfaceMirrorConfigFromEnv(), injected?: MirrorClients, o: MirrorRunOptions = {}): Promise<void> {
  if (!c) return;
  try {
    const cl = clientsOf(injected);
    let m = mirroredMessageOf(event);
    let stored = event;
    if (m && m.event !== 'CREATE_CHANNEL_MESSAGE' && !MEMBERSHIP_EVENTS.has(m.event)) {
      // MARKED FIRST, then the members read: a targeted retry marks its members only while no newer edit is marked.
      await markMessage(c, cl, m).catch((err) => console.warn('[surface-mirror] a message\'s mark could not be written', { err: (err as Error)?.name }));
      if (m.event === 'UPDATE_CHANNEL_MESSAGE' && !m.targets.length) {
        const pending = (await readMark(c, cl, m.channelArn, m.messageId).catch(() => null))?.targets;
        if (pending?.length) {
          m = { ...m, targets: pending };
          stored = { ...event, Payload: { ...event.Payload, Target: pending.map((MemberArn) => ({ MemberArn })) } };
        }
      }
    }
    const limited = await mirrorOnce(m, c, cl, undefined, o);
    if (!limited.size) return;
    const body = retryBodyOf(stored, [...limited.keys()]);
    // THE MEMBERS A TARGETED RETRY IS FOR, on the message's mark, so an edit made while it waits is said to them: marked only while no
    // newer edit is. Where one is, that edit was marked before the members were and was not said to them, and these words are older
    // than it, so a member is left without the latest copy: counted lost, which alarms, and not queued.
    if (body.event && body.messageId && body.targets) {
      const at = m?.editedAt;
      const condition = at ? 'attribute_not_exists(#editedAt) OR #editedAt <= :carriedAt' : m?.event === 'CREATE_CHANNEL_MESSAGE' ? 'attribute_not_exists(#editedAt)' : undefined;
      // A MARK THAT COULD NOT BE WRITTEN still queues the retry, so the member gets these words; an edit while it waits may then go
      // unsaid, so it is counted where the alarm reads it rather than passed over.
      const marked = await writeMark(c, cl, markKey(body.channelArn, body.messageId), { targets: body.targets }, condition, at ? { ':carriedAt': at } : {})
        .catch((err) => {
          console.log(JSON.stringify({ _auditEvent: SURFACE_RETRY_LOST, messageId: body.messageId, reason: 'mark-unwritten', error: (err as Error)?.name }));
          return true;
        });
      if (!marked) {
        console.log(JSON.stringify({ _auditEvent: SURFACE_RETRY_LOST, messageId: body.messageId, reason: 'edited-before-its-members-were-marked' }));
        return;
      }
    }
    await queueRetry(c, cl, body, limited);
  } catch (err) {
    console.warn('[surface-mirror] a stream record could not be mirrored (non-fatal):', (err as Error)?.name);
  }
}

/**
 * Queue a retry, held back for the wait its bindings asked for: a targeted message's, which carries its words, on the encrypted queue
 * alone. One that cannot be queued is counted and alarmed.
 */
async function queueRetry(c: SurfaceMirrorConfig, cl: MirrorClients, body: SurfaceMirrorRetry, limited: Map<string, number>): Promise<void> {
  try {
    const url = body.event ? c.targetedRetryQueueUrl : c.retryQueueUrl;
    if (!url || !cl.sqs) throw new Error('no retry queue');
    await cl.sqs.send(new SendMessageCommand({ QueueUrl: url, DelaySeconds: waitOf(limited), MessageBody: JSON.stringify(body) }));
  } catch (err) {
    console.log(JSON.stringify({ _auditEvent: SURFACE_RETRY_NOT_QUEUED, messageId: body.messageId ?? '', err: (err as Error)?.name }));
  }
}

/**
 * THE MIRROR'S RETRIES (its retry queues, which the bridge alone sends to and consumes): each message mirrored again for the bindings
 * it names alone, from what the message is NOW. A new or edited message is read again from the Amazon Chime SDK as the service admin:
 * one deleted, redacted or held back while it waited says nothing, and an edit says the latest words. Once it is said, the message is
 * read once more, and where it was removed in the meantime its removal follows at once, so a redaction that raced the post still lands;
 * where it was edited again in the meantime, the newer words follow at once as an edit wherever a copy now stands, so an older retry
 * never leaves them overwritten. A deletion or a redaction, and a membership change, is retried as it is: it carries no words.
 *
 * A TARGETED MESSAGE, which the service admin cannot read, is said from the words its retry carries, held to its mark: removed, it says
 * nothing (and any copy said before goes); edited since, it says nothing, the edit having been said to every member with no copy; and
 * where a removal is marked once the words are said, the copy is removed at once. One the surface rate-limits again is held back on its
 * queue for the new wait; one whose message or mark cannot be read is retried; after the queue's receive limit it goes to its
 * dead-letter queue, which alarms. A body of another shape is dropped and counted.
 */
export async function surfaceMirrorRetries(
  event: { Records?: Array<{ messageId: string; body: string; receiptHandle?: string; eventSourceARN?: string }> },
  c: SurfaceMirrorConfig | null = surfaceMirrorConfigFromEnv(),
  injected?: MirrorClients,
  o: MirrorRunOptions = {},
): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> {
  const failures: Array<{ itemIdentifier: string }> = [];
  if (!c) return { batchItemFailures: failures };
  const cl = clientsOf(injected);
  for (const rec of event.Records ?? []) {
    let raw: unknown;
    try { raw = JSON.parse(rec.body); } catch { raw = null; }
    const r = retryIdsOf(raw);
    if (!r) {
      console.log(JSON.stringify({ _auditEvent: 'surface_retry_malformed' }));
      continue;
    }
    let limited: Map<string, number>;
    if (MEMBERSHIP_EVENTS.has(r.kind) || narrowing({ event: r.kind })) {
      limited = await mirrorOnce(wordless(r.kind, r.channelArn, r.messageId), c, cl, r.only, o);
    } else if (r.targets?.length) {
      const carried = r.event ? mirroredMessageOf(r.event) : null;
      if (!carried) {
        // A TARGETED RETRY WITH NO WORDS cannot be said: the service admin cannot read the message again.
        console.log(JSON.stringify({ _auditEvent: SURFACE_RETRY_LOST, messageId: r.messageId, reason: 'targeted-unreadable' }));
        continue;
      }
      let before: Mark | null;
      try { before = await readMark(c, cl, r.channelArn, r.messageId!); } catch (err) {
        console.log(JSON.stringify({ _auditEvent: 'surface_retry_unread', messageId: r.messageId, err: (err as Error)?.name }));
        failures.push({ itemIdentifier: rec.messageId });
        continue;
      }
      if (before?.removed) {
        console.log(JSON.stringify({ _auditEvent: 'surface_retry_dropped', messageId: r.messageId, reason: before.removed }));
        await mirrorOnce(wordless(before.removed === 'deleted' ? 'DELETE_CHANNEL_MESSAGE' : 'REDACT_CHANNEL_MESSAGE', r.channelArn, r.messageId!), c, cl, r.only, o);
        continue;
      }
      if (before?.editedAt && (!carried.editedAt || carried.editedAt < before.editedAt)) {
        console.log(JSON.stringify({ _auditEvent: 'surface_retry_dropped', messageId: r.messageId, reason: 'edited-since' }));
        continue;
      }
      limited = await mirrorOnce(carried, c, cl, r.only, o);
      // READ THE MARK ONCE MORE: a removal that raced the words found no copy to remove, so it is followed here, at once.
      const after = await readMark(c, cl, r.channelArn, r.messageId!).catch(() => null);
      if (after?.removed) await mirrorOnce(wordless(after.removed === 'deleted' ? 'DELETE_CHANNEL_MESSAGE' : 'REDACT_CHANNEL_MESSAGE', r.channelArn, r.messageId!), c, cl, r.only, o);
    } else {
      const now = await currentOf(r, cl.chime);
      if (now.state === 'unread') {
        console.log(JSON.stringify({ _auditEvent: 'surface_retry_unread', messageId: r.messageId, err: now.why }));
        failures.push({ itemIdentifier: rec.messageId });
        continue;
      }
      if (now.state !== 'stands') {
        console.log(JSON.stringify({ _auditEvent: 'surface_retry_dropped', messageId: r.messageId, reason: now.state === 'gone' ? 'gone' : now.why }));
        // ITS REMOVAL IS FOLLOWED on these bindings, so a copy an earlier attempt said, which the removal raced, goes too.
        if (removedNow(now)) await mirrorOnce(removalOf(r, now), c, cl, r.only, o);
        continue;
      }
      limited = await mirrorOnce(now.message, c, cl, r.only, o);
      // READ ONCE MORE: a removal that raced the post found no copy to remove, so it is followed here.
      const after = await currentOf(r, cl.chime);
      if (removedNow(after)) await mirrorOnce(removalOf(r, after), c, cl, r.only, o);
      else if (after.state === 'stands' && after.message.editedAt !== now.message.editedAt) {
        // A NEWER EDIT LANDED WHILE THIS ONE WAS SAID: its words follow at once as an edit, on every binding the retry names. Where no
        // copy stands yet (its post was limited again), the edit finds none and says nothing, and the post's own retry reads the newer
        // words. The index's instant moves only forward, so the older words never measure a later edit.
        const newer = await mirrorOnce({ ...after.message, event: 'UPDATE_CHANNEL_MESSAGE' }, c, cl, r.only, o);
        if (newer.size) {
          await queueRetry(c, cl, { v: 2, kind: 'UPDATE_CHANNEL_MESSAGE', channelArn: r.channelArn, messageId: r.messageId, only: [...newer.keys()] }, newer);
        }
      } else if (after.state === 'unread' && !limited.size) {
        // UNREAD AFTER THE POST: retried, and the retry, finding its copy said, says nothing more and reads again.
        failures.push({ itemIdentifier: rec.messageId });
        continue;
      }
    }
    if (!limited.size) continue;
    await holdBack(cl.sqs, rec, waitOf(limited), 'surface-mirror');
    failures.push({ itemIdentifier: rec.messageId });
  }
  return { batchItemFailures: failures };
}
