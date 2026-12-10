/**
 * A CONNECTOR'S SENDER (SPEC-CONNECTORS FR14; ADR-069 decisions 6, 7 and 12): the one function that holds a sending connector's
 * service secret, and the only way a workflow changes anything at the vendor. One per sending connector, in the Connectors stack.
 *
 * Invoked only through its `router` alias (`SENDER_ROUTER_ALIAS`), by the router of the connector's classification, the one role granted
 * `lambda:InvokeFunction` on that qualified ARN; the handler refuses an invoke through anything else. It
 * has no route and no event source. What it does with a request, in this order:
 *
 *  1. Refuses anything but one event the connector `sends`, with values exactly of their declared types (`checkOutboundValues`):
 *     no free text, no URL, no host, no header. Every refusal before step 4 reads no secret.
 *  2. Refuses while its kill switch is paused, or when the switch cannot be read; and, after step 3, past the connector's send rate
 *     (`SEND_RATE`) or where it cannot be counted (each fail closed).
 *  3. Refuses a record id that no conversation of its classification watches under this connector's kind, or that another
 *     conversation than the one asking watches. The router reads the id from the conversation's watched key; this is the second check.
 *     An event that CREATES a record (`creates`, Zoom's `create_meeting`) names the asking conversation itself, which step 1 already
 *     holds to the conversation the router asks for, so no watched key is read for it.
 *  4. Writes the send record before the call (`#send#…`, FR8), under a send id derived from the run, the step and the event (and the
 *     record, for an `each` event), so a retried step finds it, before any send rate is taken, and the vendor is called once; and
 *     counts the expected echo (`#echo#…`, decision 7). A create's record keeps the id and link of what it made, so a retry answers
 *     the same record.
 *  5. Reads the connector's own secret and calls the vendor's one fixed origin, with a path built from the typed values and no
 *     redirect followed. The outcome is written on the send record; a refused call gives the echo count back. A Zoom secret is a
 *     Server-to-Server OAuth app's credentials, exchanged first for an access token at Zoom's one fixed token endpoint, with no
 *     redirect followed; the token is used for this one call and never kept.
 *  6. For a creating event, answers the record the vendor made (`created`: its id and link), only where both are of the vendor's
 *     shape (`outboundCreated`); otherwise the send is a failure.
 *
 * The secret and the token are never logged or returned. An answer is `{ ok, sendId?, status, refused?, created? }`.
 */
import { randomBytes } from 'crypto';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { CLASSIFICATION_TAG, readChannelTags } from './lib/channel-classification.js';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { readSecret, requireNotPaused } from './lib/guest-abuse.js';
import {
  CHANNEL_ID, OUTBOUND_FROM, VENDOR_OUTBOUND, ZOOM_USER_ID, checkOutboundValues, outboundAuthorization, outboundChangeId, outboundCreated, outboundEventOf, outboundHeaders, outboundRequest,
  zoomAccessTokenOf, zoomTokenRequest, isZoomJoinAuth, type OutboundCreated, type ZoomJoinAuth,
} from './lib/connectors/outbound.js';
import { zoomMeetingTopic } from './lib/connectors/zoom-topic.js';
import { SENDER_ROUTER_ALIAS, SEND_RATE, SEND_RECORD_TTL_SECONDS, echoIndexKey, sendIdOf, sendRateKey, sendRecordKey } from './lib/connectors/send-record.js';
import { refWatchKey } from './lib/event-workflow.js';
import { invokedAliasOf } from './lib/profile-direct-callers.js';
import { loadProfileRegistry } from '../../lib/profile-registry';

/** The sender's settings, from `CONNECTOR_SENDER` (written by the Connectors stack, one sender per sending connector). */
export interface ConnectorSenderConfig {
  connectorId: string;
  vendor: string;
  /** The classification of the conversations it sends for: the key family a record id is watched under. */
  classification: string;
  appInstanceArn: string;
  events: string[];
  from?: string;
  /** A zoom connector's declared meeting host, a Zoom user id. */
  hostUserId?: string;
  /** A zoom connector's declared join restriction: the account's authentication option and its domains. */
  joinAuth?: ZoomJoinAuth;
  secretName: string;
  /** The connector receiver's table, which holds the send records beside the receiver's own. */
  table: string;
  killSwitchParameter: string;
}

/** One request, as the router makes it. */
export interface SendRequest {
  event: string;
  values: Record<string, unknown>;
  /** The conversation that asks: its watched key of this connector's kind must be the record the values name. */
  channelArn: string;
  runKey: string;
  step: string;
  /** The person whose decision the send follows, where the event needs one; recorded, never presented to the vendor. */
  decidedBy?: string;
}

export interface SendAnswer { ok: boolean; sendId?: string; status: number; refused?: string; repeated?: boolean; created?: OutboundCreated }

export interface SenderStore {
  /** The send record with this key, read consistently, or null where none was written. */
  peek(key: string): Promise<Record<string, unknown> | null>;
  /** Write the send record if none has this key; otherwise answer the one that exists. */
  claim(item: Record<string, unknown>): Promise<'claimed' | Record<string, unknown>>;
  /** Record a send's outcome; for a create, the link of the record it made beside its id (`changeId`). */
  settle(key: string, outcome: { state: 'sent' | 'failed'; status: number; changeId?: string; createdLink?: string; settledAt: string }): Promise<void>;
  /** Add `delta` to the sends of this change to this record awaiting their echo. */
  countEcho(key: string, delta: 1 | -1, sendId: string, nowSeconds: number): Promise<void>;
  /** Take one send from the connector's window; false once the window holds `SEND_RATE.max`. Throws when it cannot be counted. */
  takeRate(connectorId: string, nowSeconds: number): Promise<boolean>;
}

export interface SenderDeps {
  config: ConnectorSenderConfig;
  /** Throws while the kill switch is paused or unreadable. */
  notPaused(): Promise<void>;
  /** The conversation a watched key names, or null. */
  watcher(key: string): Promise<string | null>;
  /** The classification the asking conversation's own row records, or null; read for a creating event. */
  conversationClassification?(channelArn: string): Promise<string | null>;
  store: SenderStore;
  secret(): Promise<string>;
  fetch: typeof fetch;
  now?: () => number;
}

const REFUSED = (refused: string): SendAnswer => ({ ok: false, status: 0, refused });
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const RUN_KEY = /^[A-Za-z0-9#:._@/-]{1,512}$/;
const STEP = /^[a-z0-9][a-z0-9-]{0,62}$/;
const PERSON = /^[A-Za-z0-9._:@/-]{1,256}$/;
/** How long the vendor is given to answer. */
export const SEND_TIMEOUT_MS = 8_000;

/** Answer one request. Every check that refuses runs before the secret is read. */
export async function answerSendRequest(event: unknown, d: SenderDeps): Promise<SendAnswer> {
  const c = d.config;
  const outbound = VENDOR_OUTBOUND[c.vendor];
  if (!outbound || !isObject(event)) return REFUSED('not a request');
  const r = event as Partial<SendRequest>;
  const decl = typeof r.event === 'string' && c.events.includes(r.event) ? outboundEventOf(c.vendor, r.event) : undefined;
  if (!decl || typeof r.event !== 'string') return REFUSED('not an event this connector sends');
  const checked = checkOutboundValues(c.vendor, r.event, r.values);
  if ('refused' in checked) return REFUSED(checked.refused);
  const prefix = `${c.appInstanceArn}/channel/`;
  const channelId = typeof r.channelArn === 'string' && r.channelArn.startsWith(prefix) ? r.channelArn.slice(prefix.length) : '';
  if (!CHANNEL_ID.test(channelId)) return REFUSED('not a conversation of this app instance');
  if (checked.values.conversation !== undefined && checked.values.conversation !== channelId) return REFUSED('the conversation value is not the asking conversation');
  if (typeof r.runKey !== 'string' || !RUN_KEY.test(r.runKey) || typeof r.step !== 'string' || !STEP.test(r.step)) return REFUSED('no run step');
  if (r.decidedBy !== undefined && (typeof r.decidedBy !== 'string' || !PERSON.test(r.decidedBy))) return REFUSED('not a person');
  if (decl.confirmed && !r.decidedBy) return REFUSED('the event needs a person\'s decision');
  const headers = outboundHeaders(c.vendor, c.from);
  // A PASSCODE FOR THIS ONE MEETING, from a cryptographic source, never kept here: Zoom holds it, and the join link carries it.
  const passcode = Array.from(randomBytes(10), (b) => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789'[b % 56]).join('');
  // THE MEETING'S TOPIC, an opaque token for the asking conversation (`zoomMeetingTopic`), which the request checks by its shape.
  const conversation = typeof checked.values.conversation === 'string' ? checked.values.conversation : '';
  const topic = c.vendor === 'zoom' && conversation ? zoomMeetingTopic(c.connectorId, conversation) : undefined;
  const request = outboundRequest(c.vendor, r.event, checked.values, { hostUserId: c.hostUserId, connectorId: c.connectorId, passcode, ...(topic ? { topic } : {}), ...(c.joinAuth ? { joinAuth: c.joinAuth } : {}) });
  if (!headers || !request) return REFUSED('no request is built for it');
  const url = new URL(`${outbound.origin}${request.path}`);
  if (url.origin !== outbound.origin || url.search || url.hash) return REFUSED('not the vendor\'s fixed origin');

  try {
    await d.notPaused();
  } catch {
    return REFUSED('paused');
  }
  // THE RECORD IS THE CONVERSATION'S WATCHED KEY: watched at this classification under this connector's kind, by the asker alone.
  // A CREATING EVENT'S RECORD IS THE ASKING CONVERSATION ITSELF, held to it above: nothing is watched yet.
  const recordId = String(checked.values[decl.record]);
  if (decl.creates) {
    if (recordId !== channelId) return REFUSED('a creating event names the asking conversation');
    // THE ASKING CONVERSATION IS OF THIS SENDER'S CLASSIFICATION, by its own row: a second check beside its one invoker's IAM.
    const cls = d.conversationClassification ? await d.conversationClassification(r.channelArn as string).catch(() => null) : null;
    if (cls !== c.classification) return REFUSED('the asking conversation is not of this connector\'s classification');
  } else {
    const watcher = await d.watcher(refWatchKey(c.classification, c.connectorId, recordId)).catch(() => null);
    if (watcher !== r.channelArn) return REFUSED('the record is not the asking conversation\'s watched key');
  }

  const now = (d.now ?? Date.now)();
  // AN EVENT SENT FOR EACH WATCHED RECORD is one send per record: the router asks once for every record the conversation watches.
  const sendId = sendIdOf(c.connectorId, r.runKey, r.step, r.event, decl.each ? recordId : undefined);
  const key = sendRecordKey(c.connectorId, sendId);
  // A RETRIED STEP: the vendor was asked once already, and its answer stands. It is found before the send rate is taken, so a retry
  // calls nothing and spends no send.
  const found = await d.store.peek(key).catch(() => null);
  if (found) return repeatAnswer(found, sendId, decl.creates === true, r.channelArn as string, d);
  // THE CONNECTOR'S SEND RATE, every conversation together: past it, or where it cannot be counted, nothing is sent.
  const withinRate = await d.store.takeRate(c.connectorId, Math.floor(now / 1000)).catch(() => false);
  if (!withinRate) return REFUSED('rate');
  const claimed = await d.store.claim({
    pk: key, kind: 'send', sendId, connectorId: c.connectorId, vendor: c.vendor, event: r.event, recordId, echo: decl.echo,
    channelArn: r.channelArn, runKey: r.runKey, step: r.step, ...(r.decidedBy ? { decidedBy: r.decidedBy } : {}),
    state: 'pending', at: new Date(now).toISOString(), ttl: Math.floor(now / 1000) + SEND_RECORD_TTL_SECONDS,
  });
  if (claimed !== 'claimed') return repeatAnswer(claimed, sendId, decl.creates === true, r.channelArn as string, d);
  // AN ECHO IS COUNTED ONLY FOR A CHANGE TO A WATCHED RECORD: a created record is not known before the call, and its echo is not read.
  const echoKey = decl.creates ? undefined : echoIndexKey(c.connectorId, recordId, decl.echo);
  if (echoKey) await d.store.countEcho(echoKey, 1, sendId, Math.floor(now / 1000));

  let status = 0;
  let changeId: string | undefined;
  let created: OutboundCreated | undefined;
  try {
    const secret = await d.secret();
    const authorization = outboundAuthorization(c.vendor, await credentialOf(c.vendor, secret, d.fetch));
    if (!authorization) throw new Error('no credential');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    try {
      const res = await d.fetch(url.toString(), {
        method: request.method, headers: { ...headers, Authorization: authorization }, body: JSON.stringify(request.body),
        redirect: 'error', signal: controller.signal,
      });
      status = res.status;
      if (res.ok) {
        const answer = await res.json().catch(() => undefined);
        changeId = outboundChangeId(c.vendor, r.event, answer);
        if (decl.creates) {
          // WHAT ZOOM MADE, only of its shape and only the meeting asked for: a meeting number and a join link on a Zoom host for that
          // number, with the passcode, the sign-in to join and the declared domains' option it was asked to carry.
          created = outboundCreated(c.vendor, r.event, answer, { passcode, authenticated: true, ...(c.joinAuth ? { joinAuth: c.joinAuth } : {}) });
          // A MEETING NUMBER ANOTHER CONVERSATION'S WATCH HOLDS is not this create's: the send failed, and nothing is said.
          if (created && (await d.watcher(refWatchKey(c.classification, c.connectorId, created.id)).catch(() => 'unreadable')) !== null) created = undefined;
          if (created) changeId = created.id;
          else status = 0;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    console.error('[connector-sender] the vendor call failed', { connector: c.connectorId, event: r.event, err: (err as Error)?.name || 'error' });
  }
  const sent = status >= 200 && status < 300;
  if (!sent && echoKey) await d.store.countEcho(echoKey, -1, sendId, Math.floor(now / 1000)).catch(() => undefined);
  // A CREATE'S RECORD KEEPS WHAT IT MADE, its id and its link, so a retried step answers the same record and no second one is made.
  await d.store.settle(key, {
    state: sent ? 'sent' : 'failed', status, ...(changeId ? { changeId } : {}), ...(sent && created ? { createdLink: created.link } : {}),
    settledAt: new Date((d.now ?? Date.now)()).toISOString(),
  }).catch((err) => console.error('[connector-sender] the send record could not be settled', { connector: c.connectorId, err: (err as Error)?.name }));
  console.log('[connector-sender] sent', { connector: c.connectorId, event: r.event, sendId, status, ok: sent });
  return { ok: sent, sendId, status, ...(sent && created ? { created } : {}) };
}

/**
 * THE ANSWER TO A RETRIED STEP, from the send record the first attempt wrote: its outcome and status. A create answers the record it
 * made, read back from the send record and taken only of the vendor's shape, and only while no other conversation watches it; a
 * create whose record cannot be answered so is not a sent one, so nothing is said of a meeting the router cannot record.
 */
async function repeatAnswer(record: Record<string, unknown>, sendId: string, creates: boolean, channelArn: string, d: SenderDeps): Promise<SendAnswer> {
  const c = d.config;
  const status = typeof record.status === 'number' ? record.status : 0;
  if (record.state !== 'sent') return { ok: false, sendId, status, repeated: true };
  if (!creates) return { ok: true, sendId, status, repeated: true };
  const event = typeof record.event === 'string' ? record.event : '';
  const created = outboundCreated(c.vendor, event, { id: record.changeId, join_url: record.createdLink });
  const watcher = created ? await d.watcher(refWatchKey(c.classification, c.connectorId, created.id)).catch(() => 'unreadable') : 'unreadable';
  if (!created || (watcher !== null && watcher !== channelArn)) return { ok: false, sendId, status, repeated: true };
  return { ok: true, sendId, status, repeated: true, created };
}

/**
 * THE CREDENTIAL ONE CALL PRESENTS: PagerDuty's REST API key as stored; for Zoom, an access token asked for with the stored
 * Server-to-Server OAuth credentials at Zoom's one fixed token endpoint (`zoomTokenRequest`), with no redirect followed and the
 * sender's timeout. Empty where none can be had, so nothing is sent.
 */
async function credentialOf(vendor: string, secret: string, fetchFn: typeof fetch): Promise<string> {
  if (vendor !== 'zoom') return secret;
  const ask = zoomTokenRequest(secret);
  if (!ask) return '';
  const res = await fetchFn(ask.url, { ...ask.init, redirect: 'error', signal: AbortSignal.timeout(SEND_TIMEOUT_MS) });
  if (!res.ok) return '';
  return zoomAccessTokenOf(await res.json().catch(() => undefined)) ?? '';
}

export function senderConfigFromEnv(raw: string | undefined = process.env.CONNECTOR_SENDER): ConnectorSenderConfig | null {
  try {
    const c = JSON.parse(raw || '') as ConnectorSenderConfig;
    const outbound = VENDOR_OUTBOUND[c.vendor];
    const ok = !!outbound && /^[a-z][a-z0-9-]{0,31}$/.test(c.connectorId) && typeof c.classification === 'string' && !!c.classification
      && typeof c.appInstanceArn === 'string' && c.appInstanceArn.startsWith('arn:') && Array.isArray(c.events) && c.events.length > 0
      && c.events.every((e) => !!outboundEventOf(c.vendor, e)) && typeof c.secretName === 'string' && !!c.secretName && typeof c.table === 'string' && !!c.table
      && typeof c.killSwitchParameter === 'string' && !!c.killSwitchParameter
      && (outbound.from === 'required' ? typeof c.from === 'string' && OUTBOUND_FROM.test(c.from) : c.from === undefined)
      && (c.vendor === 'zoom' ? typeof c.hostUserId === 'string' && ZOOM_USER_ID.test(c.hostUserId) : c.hostUserId === undefined)
      && (c.joinAuth === undefined || (c.vendor === 'zoom' && isZoomJoinAuth(c.joinAuth)));
    return ok ? c : null;
  } catch {
    return null;
  }
}

/** The send records, in the receiver's table. */
export function dynamoSenderStore(table: string, doc: DynamoDBDocumentClient): SenderStore {
  return {
    peek: async (key) => (await doc.send(new GetCommand({ TableName: table, Key: { pk: key }, ConsistentRead: true }))).Item ?? null,
    claim: async (item) => {
      try {
        await doc.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
        return 'claimed';
      } catch (err) {
        if ((err as Error).name !== 'ConditionalCheckFailedException') throw err;
        return (await doc.send(new GetCommand({ TableName: table, Key: { pk: item.pk }, ConsistentRead: true }))).Item ?? { state: 'pending' };
      }
    },
    settle: async (key, o) => {
      await doc.send(new UpdateCommand({
        TableName: table, Key: { pk: key },
        UpdateExpression: `SET #state = :state, #status = :status, settledAt = :settledAt${o.changeId ? ', changeId = :changeId' : ''}${o.createdLink ? ', createdLink = :createdLink' : ''}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeNames: { '#state': 'state', '#status': 'status' },
        ExpressionAttributeValues: {
          ':state': o.state, ':status': o.status, ':settledAt': o.settledAt,
          ...(o.changeId ? { ':changeId': o.changeId } : {}), ...(o.createdLink ? { ':createdLink': o.createdLink } : {}),
        },
      }));
    },
    countEcho: async (key, delta, sendId, nowSeconds) => {
      await doc.send(new UpdateCommand({
        TableName: table, Key: { pk: key },
        UpdateExpression: delta > 0 ? 'ADD pending :d SET lastSendId = :send, sentAt = :at, #ttl = :ttl' : 'ADD pending :d',
        ...(delta < 0 ? { ConditionExpression: 'pending > :zero' } : {}),
        ...(delta > 0 ? { ExpressionAttributeNames: { '#ttl': 'ttl' } } : {}),
        ExpressionAttributeValues: {
          ':d': delta, ...(delta > 0 ? { ':send': sendId, ':at': nowSeconds, ':ttl': nowSeconds + SEND_RECORD_TTL_SECONDS } : { ':zero': 0 }),
        },
      }));
    },
    takeRate: async (connectorId, nowSeconds) => {
      const start = nowSeconds - (nowSeconds % SEND_RATE.windowSeconds);
      try {
        await doc.send(new UpdateCommand({
          TableName: table, Key: { pk: sendRateKey(connectorId, start) },
          UpdateExpression: 'ADD sends :one SET #ttl = if_not_exists(#ttl, :ttl)',
          ConditionExpression: 'attribute_not_exists(sends) OR sends < :max',
          ExpressionAttributeNames: { '#ttl': 'ttl' },
          ExpressionAttributeValues: { ':one': 1, ':max': SEND_RATE.max, ':ttl': start + 2 * SEND_RATE.windowSeconds },
        }));
        return true;
      } catch (err) {
        if ((err as Error).name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
  };
}

let deps: SenderDeps | null | undefined;
let storeName: Promise<string | undefined> | undefined;

/**
 * THE ASKING CONVERSATION'S CLASSIFICATION, AS DEPLOYED: its immutable tag's value, or null where it has none. Read as the sender's own
 * role, resolved through no registry: the sender compares it with its connector's classification as written.
 */
export async function conversationClassificationTag(client: { send(command: unknown): Promise<unknown> }, channelArn: string): Promise<string | null> {
  const tag = (await readChannelTags(client as never, channelArn))[CLASSIFICATION_TAG];
  return typeof tag === 'string' && tag ? tag : null;
}

function deployedDeps(): SenderDeps | null {
  const config = senderConfigFromEnv();
  if (!config) return null;
  const secrets = new SecretsManagerClient({});
  const ssm = new SSMClient({});
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const chime = chimeMessagingClient();
  return {
    config,
    notPaused: () => requireNotPaused(ssm, config.killSwitchParameter),
    watcher: async (key) => {
      // THE CONVERSATION STORE'S NAME, read once from the parameter its stack publishes.
      storeName ??= ssm.send(new GetParameterCommand({ Name: process.env.CHANNEL_CONTEXT_PARAMETER || '' }))
        .then((r) => r.Parameter?.Value || undefined, () => { storeName = undefined; return undefined; });
      const table = await storeName;
      if (!table) return null;
      const item = (await doc.send(new GetCommand({ TableName: table, Key: { channelArn: key }, ConsistentRead: true }))).Item;
      return item && typeof item.room === 'string' && item.classification === config.classification ? item.room : null;
    },
    // THE ASKING CONVERSATION'S CLASSIFICATION BY ITS IMMUTABLE TAG, the platform's one source for it (a conversation's row records
    // none), read as this sender's own role, which may read the tags of this app instance's conversations alone. The tag's value is
    // compared with the connector's own classification as written; the sender resolves no tag through the registry, so a tag it does not name is refused.
    conversationClassification: (channelArn) => conversationClassificationTag(chime, channelArn),
    store: dynamoSenderStore(config.table, doc),
    secret: () => readSecret({ secretId: config.secretName }, { secrets, now: Date.now() }),
    fetch: globalThis.fetch,
  };
}

/**
 * Whether this invoke came through the one alias that serves a send: the router's. IAM grants the router's role that qualified ARN
 * alone; an unqualified invoke, or one through any other alias, is refused before anything is read.
 */
export function viaRouterAlias(invokedFunctionArn: string | undefined): boolean {
  return invokedAliasOf(invokedFunctionArn) === SENDER_ROUTER_ALIAS;
}

export const handler = async (event: unknown, context?: { invokedFunctionArn?: string }): Promise<SendAnswer> => {
  await loadProfileRegistry();
  if (!viaRouterAlias(context?.invokedFunctionArn)) {
    console.error('[connector-sender] invoked other than through the router alias; refusing');
    return REFUSED('not the router');
  }
  if (deps === undefined) deps = deployedDeps();
  if (!deps) {
    console.error('[connector-sender] CONNECTOR_SENDER is not configured; refusing');
    return REFUSED('not configured');
  }
  return answerSendRequest(event, deps);
};
