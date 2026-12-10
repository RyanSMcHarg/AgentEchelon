/**
 * INGRESSAPI'S ZOOM ROUTE (integrated edition PLAN, Phase 3; DESIGN-CONNECTOR-PERSON-MESSAGES section 5; ADR-056):
 * `POST /zoom/{connectorId}/events`, with no authorizer. Zoom's events are machine events (a meeting started or ended, a
 * participant joined or left, a transcript ready), so they stay on the relay and this function verifies them itself.
 *
 * It holds the connector's webhook secret token, and it is the only function that does (`ZoomIngressRole-<id>`, under a boundary
 * of its own). In this order, each failing closed:
 *  1. the kill switch (`paused`, 503);
 *  2. the size: a body over `maxBodyBytes` (413) or any query string (400);
 *  3. the SIGNATURE, before anything in the body is read: `x-zm-signature` is `v0=` and the hex HMAC-SHA256, under the webhook
 *     secret token, of `v0:<x-zm-request-timestamp>:<raw body>`, compared in constant time, with the timestamp within five
 *     minutes (403). An unsigned or wrongly signed request is counted against its source address (`ingress-ip`, 429 over it);
 *  4. the body, now Zoom's, is read as JSON (400 when it is not);
 *  5. the claim: a signed delivery is taken once, by the hash of its raw bytes (`ingress-once`, 409), so a replay inside the window
 *     and Zoom's own retry of a delivery already taken are refused;
 *  6. `endpoint.url_validation` is answered, for a signed request alone, with its `plainToken` and that token's HMAC-SHA256 under
 *     the secret (`encryptedToken`);
 *  7. any other event must name an account (`payload.account_id`) the connector declares (403), and is then relayed into the
 *     conversation that watches its meeting (`relayZoomEvent`, `lib/connectors/zoom-events.ts`, Phase 5): a meeting started or ended,
 *     a participant joined or left (attributed only through the participant's linked account, never a name or an email address),
 *     and a transcript fetched only from Zoom. A relay that fails for a moment gives the claim back and answers 500, so Zoom's retry
 *     posts it; a line posted already is not posted twice (its request token is the claim's).
 *
 * Every refusal is counted (`IngressRefused`, by reason) and logged with its connector and reason alone: never the secret, a
 * header value, a body or an address.
 */
import { createHash, timingSafeEqual } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import {
  DeliveryTaken, GuestRefused, REFUSAL_STATUS, countAddressStart, laterStackParameter, readSecret, releaseTaken, requireNotPaused, takeOnce,
} from './lib/guest-abuse.js';
import { answer, countAccepted, countRefusal, hasQuery, headerOf, methodOf, pathOf, rawBodyOf, sourceIpOf, type IngressResult } from './lib/webhook-ingress.js';
import { hmacHex, verifyV0 } from './lib/connectors/v0-signature.js';
import { DeleteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { zoomMeetingTopic } from './lib/connectors/zoom-topic.js';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { S3Client } from '@aws-sdk/client-s3';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { FINAL_CHIME_REFUSALS, sendChannelMessage } from './lib/chime/send.js';
import { postRelayed, relayArnFor, relayMembership } from './lib/relayed-message.js';
import { appInstanceUserIdFromArn } from './lib/person-arn.js';
import { resolvePerson } from './lib/person-identity.js';
import { admitPerson } from './lib/connector-participants.js';
import { defaultDirectory } from './lib/membership-source.js';
import { putPersonFile } from './lib/conversation-files.js';
import { relayFileKey } from './lib/relay-file-read.js';
import { refWatchKey } from './lib/event-workflow.js';
import { templateLine } from './lib/message-lines.js';
import { fetchFromZoom, relayZoomEvent, type ZoomLineForm, type ZoomRelayDeps } from './lib/connectors/zoom-events.js';

type Sender = { send(command: unknown): Promise<any> };

/** The one kind of Zoom delivery, a route segment: an event subscription's webhook. */
export const ZOOM_DELIVERY_KINDS = ['events'] as const;

/** The route's configuration, from `ZOOM_INGRESS` (the Connectors stack writes it). */
export interface ZoomIngressConfig {
  connectorId: string;
  /** The Zoom accounts (`payload.account_id`) the connector declares; an event naming any other is refused. */
  accountIds: string[];
  /** The name of the connector's webhook secret token in Secrets Manager. */
  webhookSecret: string;
  killSwitchParameter: string;
  abuseTableParameter: string;
  saltSecret: string;
  perIpLimit: { max: number; windowMinutes: number };
  maxBodyBytes: number;
  replayWindowSeconds: number;
  /** Where a claimed event is relayed (Phase 5): the connector's one classification and the stores it reads and writes. */
  relay?: ZoomRelayConfig;
}

/** The relay's settings: the classification, the app instance, the conversation store's name parameter, and the attachments bucket. */
export interface ZoomRelayConfig {
  classification: string;
  appInstanceArn: string;
  channelContextParameter: string;
  attachmentsBucketArn: string;
  /** This function's own name, which a transcript's own step is handed to (`deferTranscript`). */
  selfFunction?: string;
}

export interface ZoomIngressDeps {
  config?: ZoomIngressConfig | null;
  ssm?: Sender;
  secrets?: Sender;
  doc?: Sender;
  now?: () => number;
  /** What a claimed event is relayed through; absent, built from the configuration (null: nothing is relayed). */
  relay?: ZoomRelayDeps | null;
}

let defaultSsm: SSMClient | undefined;
let defaultSecrets: SecretsManagerClient | undefined;
let defaultDoc: DynamoDBDocumentClient | undefined;

/** The configuration from the environment, or null when it is absent or malformed (the route then answers 404). */
export function zoomIngressConfigFromEnv(raw: string | undefined = process.env.ZOOM_INGRESS): ZoomIngressConfig | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as ZoomIngressConfig;
    const ok = typeof c.connectorId === 'string' && Array.isArray(c.accountIds) && c.accountIds.length > 0 && c.accountIds.every((a) => typeof a === 'string' && !!a)
      && typeof c.webhookSecret === 'string' && !!c.webhookSecret && typeof c.killSwitchParameter === 'string'
      && typeof c.abuseTableParameter === 'string' && typeof c.saltSecret === 'string'
      && Number.isInteger(c.perIpLimit?.max) && c.perIpLimit.max > 0 && Number.isInteger(c.perIpLimit?.windowMinutes) && c.perIpLimit.windowMinutes > 0
      && Number.isInteger(c.maxBodyBytes) && c.maxBodyBytes > 0 && Number.isInteger(c.replayWindowSeconds) && c.replayWindowSeconds > 0;
    return ok ? c : null;
  } catch {
    return null;
  }
}

/** The route's connector, from the path alone: `/zoom/<connectorId>/events`. */
export function zoomRouteOf(path: string): { connectorId: string; kind: 'events' } | null {
  const m = /^\/zoom\/([a-z][a-z0-9-]{0,31})\/events$/.exec(path);
  return m ? { connectorId: m[1], kind: 'events' } : null;
}

/** Zoom's `plainToken` is an opaque token of letters, digits and a little punctuation; anything else is not answered. */
const PLAIN_TOKEN = /^[A-Za-z0-9_\-]{1,128}$/;

export async function handleZoomWebhook(event: any, d: ZoomIngressDeps = {}): Promise<IngressResult> {
  const c = d.config === undefined ? zoomIngressConfigFromEnv() : d.config;
  if (!c) return answer(404);
  if (methodOf(event) !== 'POST') return answer(405);
  const route = zoomRouteOf(pathOf(event));
  if (!route || route.connectorId !== c.connectorId) return answer(404);
  const ssm = d.ssm ?? (defaultSsm ??= new SSMClient({}));
  const secrets = d.secrets ?? (defaultSecrets ??= new SecretsManagerClient({}));
  const doc = d.doc ?? (defaultDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({})));
  const nowMs = (d.now ?? Date.now)();
  const refuse = (status: number, reason: string, retryAfter?: number): IngressResult => {
    countRefusal('zoom', c.connectorId, route.kind, reason);
    console.log(JSON.stringify({ _auditEvent: 'zoom_event_refused', connectorId: c.connectorId, code: reason }));
    const res = answer(status);
    if (retryAfter) res.headers['Retry-After'] = String(retryAfter);
    return res;
  };

  try {
    // 1. The kill switch.
    await requireNotPaused(ssm, c.killSwitchParameter, nowMs);
    // 2. The size, and no query string.
    const raw = rawBodyOf(event);
    if (Buffer.byteLength(raw, 'utf8') > c.maxBodyBytes) return refuse(413, 'oversize');
    if (hasQuery(event)) return refuse(400, 'query');
    const [table, salt, secret] = await Promise.all([
      laterStackParameter(ssm, c.abuseTableParameter),
      readSecret({ secretId: c.saltSecret }, { secrets, now: nowMs }),
      readSecret({ secretId: c.webhookSecret }, { secrets, now: nowMs }),
    ]);
    // 3. The signature and its timestamp, over the raw bytes, before the body is read.
    const refusal = verifyV0({ secret, rawBody: raw, signature: headerOf(event, 'x-zm-signature'), timestamp: headerOf(event, 'x-zm-request-timestamp'), nowMs });
    if (refusal) {
      await countAddressStart(doc, { table, salt, ip: sourceIpOf(event), ...c.perIpLimit, now: nowMs, prefix: 'ingress-ip' });
      return refuse(403, refusal);
    }
    // 4. The body, now Zoom's.
    let body: Record<string, any>;
    try {
      body = JSON.parse(raw);
      if (!body || typeof body !== 'object' || Array.isArray(body) || typeof body.event !== 'string') return refuse(400, 'unreadable');
    } catch {
      return refuse(400, 'unreadable');
    }
    // 7 (before the claim). An event that is not the handshake names a declared account, or it is refused and claims nothing.
    const validation = body.event === 'endpoint.url_validation';
    if (!validation && !c.accountIds.includes(String(body.payload?.account_id ?? ''))) return refuse(403, 'undeclared-account');
    const plainToken = validation ? body.payload?.plainToken : undefined;
    if (validation && (typeof plainToken !== 'string' || !PLAIN_TOKEN.test(plainToken))) return refuse(400, 'unreadable');
    // 5. The claim, by the hash of the signed bytes.
    const once = createHash('sha256').update(raw, 'utf8').digest('hex');
    const taken = await takeOnce(doc, { table, salt, once: `zoom:${once}`, ttlSeconds: c.replayWindowSeconds, now: nowMs });
    let answered = false;
    try {
      // 6. The handshake, for a signed request alone.
      const res = validation
        ? answer(200, JSON.stringify({ plainToken, encryptedToken: hmacHex(secret, plainToken) }), 'application/json')
        : answer(200);
      if (!validation) {
        console.log(JSON.stringify({ _auditEvent: 'zoom_event_claimed', connectorId: c.connectorId, event: body.event.slice(0, 64) }));
        // RELAYED INTO THE CONVERSATION THAT WATCHES ITS MEETING. A failure here gives the claim back (below), so Zoom's retry relays it.
        const relay = d.relay === undefined ? deployedRelay(c, ssm, doc, { body, once, mac: zoomJobMac(secret, body, once) }) : d.relay;
        if (relay) {
          const out = await relayZoomEvent(body, once, relay);
          console.log(JSON.stringify({ _auditEvent: 'zoom_event_relayed', connectorId: c.connectorId, outcome: out.outcome, ...('form' in out ? { form: out.form, attributed: out.attributed } : {}) }));
        }
      }
      countAccepted('zoom', c.connectorId, validation ? 'url-validation' : route.kind);
      answered = true;
      return res;
    } finally {
      if (!answered && !(await releaseTaken(doc, taken))) console.warn('[zoom-ingress] an unanswered delivery could not be given back; its retry is refused');
    }
  } catch (err) {
    if (err instanceof DeliveryTaken) return refuse(409, 'replay');
    if (err instanceof GuestRefused) return refuse(REFUSAL_STATUS[err.code], err.code, err.retryAfterSeconds);
    console.error('[zoom-ingress] delivery failed:', (err as Error)?.name || 'error');
    return refuse(500, 'error');
  }
}

/**
 * A TRANSCRIPT'S OWN STEP: the event the route verified and claimed, handed to this same function asynchronously (`deferTranscript`),
 * so the fetch runs off Zoom's deadline. Only this function's own role may invoke it, and a request through the API arrives as a proxy
 * event whose body is a string, so it never carries this shape. A step that fails is retried by Lambda; each line is posted once.
 */
export interface ZoomTranscriptJob { zoomTranscriptJob: { body: Record<string, unknown>; once: string; mac: string } }

/** The job's MAC: an HMAC-SHA256, under the connector's webhook secret token, of the claimed delivery's hash and its verified body. */
export const zoomJobMac = (secret: string, body: Record<string, unknown>, once: string): string => hmacHex(secret, `zoom-transcript-job#${once}#${JSON.stringify(body)}`);

/**
 * A TRANSCRIPT'S OWN STEP, refused unless every check holds: the connector is not paused; the job carries the MAC this function made
 * under the webhook secret token when the webhook verified the delivery (compared in constant time); the event is a transcript's; and
 * its account is a declared one.
 */
export async function handleZoomTranscriptJob(job: ZoomTranscriptJob, d: ZoomIngressDeps = {}): Promise<{ outcome: string }> {
  const c = d.config === undefined ? zoomIngressConfigFromEnv() : d.config;
  if (!c) return { outcome: 'not-configured' };
  const ssm = d.ssm ?? (defaultSsm ??= new SSMClient({}));
  const secrets = d.secrets ?? (defaultSecrets ??= new SecretsManagerClient({}));
  const doc = d.doc ?? (defaultDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({})));
  const nowMs = (d.now ?? Date.now)();
  const { body, once, mac } = job.zoomTranscriptJob ?? ({} as ZoomTranscriptJob['zoomTranscriptJob']);
  const refused = (code: string) => { console.warn(JSON.stringify({ _auditEvent: 'zoom_transcript_job_refused', connectorId: c.connectorId, code })); return { outcome: 'refused' }; };
  try {
    await requireNotPaused(ssm, c.killSwitchParameter, nowMs);
  } catch {
    return refused('paused');
  }
  if (!body || typeof body !== 'object' || typeof once !== 'string' || !/^[0-9a-f]{64}$/.test(once) || typeof mac !== 'string' || !/^[0-9a-f]{64}$/.test(mac)) return refused('malformed');
  // A SECRET THAT COULD NOT BE READ is a fault, never a refusal: the step throws, so it is retried and then dead-lettered (alarmed).
  const secret = await readSecret({ secretId: c.webhookSecret }, { secrets, now: nowMs });
  if (!secret) return refused('secret');
  const expected = Buffer.from(zoomJobMac(secret, body, once), 'hex');
  if (!timingSafeEqual(expected, Buffer.from(mac, 'hex'))) return refused('mac');
  if (body.event !== 'recording.transcript_completed') return refused('not-a-transcript');
  if (!c.accountIds.includes(String((body.payload as { account_id?: unknown } | undefined)?.account_id ?? ''))) return refused('undeclared-account');
  const relay = d.relay === undefined ? deployedRelay(c, ssm, doc) : d.relay;
  if (!relay) return refused('no-relay');
  const out = await relayZoomEvent(body, once, relay, { transcriptNow: true });
  console.log(JSON.stringify({ _auditEvent: 'zoom_transcript_relayed', connectorId: c.connectorId, outcome: out.outcome }));
  return { outcome: out.outcome };
}

export const handler = async (event: unknown): Promise<IngressResult | { outcome: string }> => {
  // Admitting a participant reads the classification its conversation reaches, from the deployment's registry.
  await loadProfileRegistry();
  return event && typeof event === 'object' && 'zoomTranscriptJob' in event ? handleZoomTranscriptJob(event as ZoomTranscriptJob) : handleZoomWebhook(event);
};

let relayMessaging: ReturnType<typeof chimeMessagingClient> | undefined;
let relayS3: S3Client | undefined;
let relayStoreName: Promise<string> | undefined;
let relayLambda: LambdaClient | undefined;

/**
 * THE RELAY AS DEPLOYED, from `ZOOM_INGRESS.relay`, or null where it is absent: a meeting's watched key read from the conversation
 * store by its key alone (its classification checked on the item); a participant's person through the connector's own `Identities`
 * row (`resolvePerson`, under the connector's id); their membership read as the relay; each line posted as the classification's relay;
 * a transcript fetched only from Zoom and kept under the relay's own segment of the conversation's attachment prefix.
 */
function deployedRelay(c: ZoomIngressConfig, ssm: Sender, doc: Sender, deferred?: ZoomTranscriptJob['zoomTranscriptJob']): ZoomRelayDeps | null {
  const r = c.relay;
  if (!r) return null;
  const watchTable = async (): Promise<string> => {
    relayStoreName ??= laterStackParameter(ssm, r.channelContextParameter).catch((err) => { relayStoreName = undefined; throw err; });
    return relayStoreName as Promise<string>;
  };
  const messaging = (relayMessaging ??= chimeMessagingClient());
  const bucket = r.attachmentsBucketArn.replace(/^arn:aws[a-z-]*:s3:::/, '');
  const relayId = appInstanceUserIdFromArn(relayArnFor(r.appInstanceArn, r.classification)) ?? '';
  return {
    room: async (meetingId) => {
      const table = await watchTable();
      const item = (await doc.send(new GetCommand({ TableName: table, Key: { channelArn: refWatchKey(r.classification, c.connectorId, meetingId) }, ConsistentRead: true })))?.Item;
      return item && typeof item.room === 'string' && item.classification === r.classification && item.room.startsWith(`${r.appInstanceArn}/channel/`) ? item.room : null;
    },
    personOf: (zoomUserId) => resolvePerson(c.connectorId, zoomUserId),
    isMember: async (room, personArn) => (await relayMembership(messaging, { channelArn: room, classification: r.classification, memberArn: personArn })) === 'member',
    admits: (personArn) => admitPerson(personArn, r.classification, { directory: defaultDirectory() }),
    line: (form: ZoomLineForm) => templateLine('zoom-meeting', {}, { form }),
    topicFor: (room) => zoomMeetingTopic(c.connectorId, room.split('/channel/')[1] ?? ''),
    release: async (meetingId, room) => {
      await doc.send(new DeleteCommand({
        TableName: await watchTable(), Key: { channelArn: refWatchKey(r.classification, c.connectorId, meetingId) },
        ConditionExpression: '#room = :room', ExpressionAttributeNames: { '#room': 'room' }, ExpressionAttributeValues: { ':room': room },
      })).catch((err: { name?: string }) => { if (err?.name !== 'ConditionalCheckFailedException') throw err; });
    },
    ...(deferred && r.selfFunction ? {
      deferTranscript: async () => {
        await (relayLambda ??= new LambdaClient({})).send(new InvokeCommand({
          FunctionName: r.selfFunction, InvocationType: 'Event', Payload: Buffer.from(JSON.stringify({ zoomTranscriptJob: deferred })),
        }));
      },
    } : {}),
    post: async (a) => {
      try {
        if (a.speakerArn) {
          await postRelayed(messaging, { channelArn: a.room, classification: r.classification, memberArn: a.speakerArn, via: 'zoom', text: a.text, requestToken: a.requestToken });
        } else {
          // A LINE THAT NAMES NOBODY: the relay's, with no relayed marker, so no reader attributes it to anyone.
          await sendChannelMessage(messaging as never, {
            ChannelArn: a.room, ChimeBearer: relayArnFor(r.appInstanceArn, r.classification), Content: encodeURIComponent(a.text),
            ClientRequestToken: a.requestToken, ...(a.attachment ? { Metadata: JSON.stringify({ attachment: a.attachment }) } : {}),
          });
        }
      } catch (err) {
        const name = (err as Error)?.name;
        // REFUSED FOR GOOD (an archived or gone conversation, a relay not a member): logged, never retried.
        if (!FINAL_CHIME_REFUSALS.includes(String(name))) throw err;
        console.warn(JSON.stringify({ _auditEvent: 'zoom_line_refused', connectorId: c.connectorId, code: name }));
      }
    },
    fetchTranscript: (url, token) => fetchFromZoom(url, token, globalThis.fetch as never),
    // THE RELAY'S OWN SEGMENT OF THE CONVERSATION'S UPLOADS, keyed by its classification: never a member's id (tenet D15).
    store: async (room, fileName, bytes) => {
      if (!bucket || bucket.includes('/') || !relayId) return null;
      const conversationId = room.split('/channel/')[1] ?? '';
      const fileKey = await putPersonFile((relayS3 ??= new S3Client({})), {
        bucket, classification: r.classification, conversationId, personId: relayId, fileName, body: bytes, contentType: 'text/vtt',
      });
      if (!fileKey) return null;
      // ITS LATEST COPY at the one key a review step names (`relayFile: 'zoom-transcript'`, `relay-file-read.ts`), in the same family.
      const latest = relayFileKey(r.classification, conversationId, 'zoom-transcript');
      if (latest) {
        await putPersonFile(relayS3, {
          bucket, classification: r.classification, conversationId, personId: relayId, fileName: latest.split('/').pop()!, body: bytes, contentType: 'text/plain',
        });
      }
      return { fileKey, name: fileName, size: bytes.byteLength, type: 'text/vtt' };
    },
  };
}
