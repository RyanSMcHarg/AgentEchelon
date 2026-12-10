/**
 * INGRESSAPI'S SLACK ROUTES (integrated edition PLAN, Phase 3; DESIGN-CONNECTOR-PERSON-MESSAGES sections 4 and 6.1; ADR-056):
 * `POST /slack/{connectorId}/{events|interactions|commands}`, with no authorizer.
 *
 * THIS FUNCTION HOLDS NO SLACK SECRET. Slack's signing secret is held by the person vend alone (Phase 4a), so a compromise of this
 * public function forges nothing. What it does is cheap, bounded and fails closed, in this order:
 *  1. the kill switch (`paused`, 503);
 *  2. the size: a body over `maxBodyBytes` (413) or any query string (400);
 *  3. the signed headers' shape and the timestamp's tolerance: an absent or malformed `X-Slack-Signature` or
 *     `X-Slack-Request-Timestamp`, or a timestamp more than five minutes off, is refused (403) before anything is queued;
 *  4. the hints (`slackHints`): a body that is not a Slack delivery of its kind (400); a workspace (`team_id`) or an app
 *     (`api_app_id`) the connector does not declare (403); a delivery with no replay key (400). Slack's `url_verification`
 *     handshake is answered only with the challenge the classification's person vend returns through its `handshake` alias, once its
 *     signature check proves the request is Slack's (403 otherwise); this function never reads a challenge from the body;
 *  5. every refusal so far is counted against its source address (`ingress-ip`), and an address over its limit is answered 429;
 *  6. every request that passes is counted against its source address too, under a higher limit of its own
 *     (`ingress-accepted`, 429), since Slack sends from many addresses. NO LIMIT IS KEYED ON A WORKSPACE OR A SLACK USER HERE: the
 *     body is unverified, so a limit keyed on its ids would let a forger spend a chosen person's or workspace's budget and lock them
 *     out. Limits on a verified workspace and person are the vend's, after its signature check (Phase 4a);
 *  7. the replay claim (`ingress-once`, 409), keyed by the kind, Slack's replay key and the presented signature together, so an
 *     unsigned sender who guesses a real event's id cannot occupy its claim;
 *  8. the raw bytes and the two signed headers are queued to the connector's FIFO queue (`SlackQueuedDelivery`), grouped by the
 *     connector and the Slack channel the delivery names and deduplicated by the same key as the claim, and Slack is answered 200
 *     inside its 3 seconds. A queue that cannot take it gives the claim back and answers 503, so Slack's retry is queued.
 *
 * Every refusal is counted (`IngressRefused`, by reason) and logged with its connector, kind and reason alone: never a header
 * value, a body, an address or a Slack id. Nothing read here names a person or a conversation: the vend resolves both from what
 * the signature covers.
 */
import { createHash } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient, SendMessageCommand } from '@aws-sdk/client-sqs';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import {
  DeliveryTaken, GuestRefused, REFUSAL_STATUS, countAddressStart, laterStackParameter, readSecret, releaseTaken, requireNotPaused, takeOnce,
} from './lib/guest-abuse.js';
import { answer, countAccepted, countRefusal, hasQuery, headerOf, methodOf, pathOf, rawBodyOf, sourceIpOf, type IngressResult } from './lib/webhook-ingress.js';
import { v0HeaderRefusal } from './lib/connectors/v0-signature.js';
import { SLACK_DELIVERY_KINDS, slackHints, type SlackDeliveryKind, type SlackQueuedDelivery } from './lib/connectors/slack-delivery.js';

type Sender = { send(command: unknown): Promise<any> };

/** The routes' configuration, from `SLACK_INGRESS` (the Connectors stack writes it). */
export interface SlackIngressConfig {
  connectorId: string;
  /** The workspaces (`team_id`) and the apps (`api_app_id`) the connector declares; a delivery naming any other is refused. */
  teamIds: string[];
  appIds: string[];
  killSwitchParameter: string;
  abuseTableParameter: string;
  /** The salt an address and a replay key are hashed with. */
  saltSecret: string;
  /** The connector's FIFO queue, which the person vend consumes. */
  queueUrl: string;
  /**
   * The classification's person vend, through its `handshake` alias: the one place Slack's `url_verification` is answered, by the
   * holder of the signing secret, after its signature check. This function forwards the bytes and the signed headers and answers
   * only the challenge the vend returns.
   */
  handshakeFunction: string;
  /** Refusals per address. */
  perIpLimit: { max: number; windowMinutes: number };
  /** Requests that pass the cheap checks, per address. */
  perIpAcceptedLimit: { max: number; windowMinutes: number };
  maxBodyBytes: number;
  replayWindowSeconds: number;
}

export interface SlackIngressDeps {
  config?: SlackIngressConfig | null;
  lambda?: Sender;
  ssm?: Sender;
  secrets?: Sender;
  doc?: Sender;
  sqs?: Sender;
  now?: () => number;
}

let defaultSsm: SSMClient | undefined;
let defaultSecrets: SecretsManagerClient | undefined;
let defaultDoc: DynamoDBDocumentClient | undefined;
let defaultSqs: SQSClient | undefined;
let defaultLambda: LambdaClient | undefined;

const limit = (v: any) => Number.isInteger(v?.max) && v.max > 0 && Number.isInteger(v?.windowMinutes) && v.windowMinutes > 0;
const ids = (v: unknown) => Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'string' && x.length > 0);

/** The configuration from the environment, or null when it is absent or malformed (every route then answers 404). */
export function slackIngressConfigFromEnv(raw: string | undefined = process.env.SLACK_INGRESS): SlackIngressConfig | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as SlackIngressConfig;
    const ok = typeof c.connectorId === 'string' && ids(c.teamIds) && ids(c.appIds) && typeof c.killSwitchParameter === 'string'
      && typeof c.abuseTableParameter === 'string' && typeof c.saltSecret === 'string' && typeof c.queueUrl === 'string' && !!c.queueUrl && typeof c.handshakeFunction === 'string' && !!c.handshakeFunction
      && limit(c.perIpLimit) && limit(c.perIpAcceptedLimit)
      && Number.isInteger(c.maxBodyBytes) && c.maxBodyBytes > 0 && Number.isInteger(c.replayWindowSeconds) && c.replayWindowSeconds > 0;
    return ok ? c : null;
  } catch {
    return null;
  }
}

/** The route's connector and kind, from the path alone: `/slack/<connectorId>/<kind>`. */
export function slackRouteOf(path: string): { connectorId: string; kind: SlackDeliveryKind } | null {
  const m = /^\/slack\/([a-z][a-z0-9-]{0,31})\/([a-z]+)$/.exec(path);
  if (!m || !(SLACK_DELIVERY_KINDS as readonly string[]).includes(m[2])) return null;
  return { connectorId: m[1], kind: m[2] as SlackDeliveryKind };
}

/**
 * THE KEY A DELIVERY IS CLAIMED AND DEDUPLICATED BY: its kind, Slack's replay key and the signature it presented. The ingress
 * cannot verify the signature, so a key of Slack's id alone would let an unsigned sender who learns or guesses a real event's id
 * take its claim and its FIFO deduplication id first. With the signature in the key, an exact replay is refused and a forgery
 * occupies only its own key; the vend's grant record, keyed by Slack's id once the signature verifies, is the permanent guard.
 */
export const slackOnceOf = (kind: string, replayKey: string, signature: string): string =>
  createHash('sha256').update(`${kind}\n${replayKey}\n${signature}`).digest('hex');

/**
 * THE FIFO GROUP: the connector and the Slack channel the delivery names, or the connector alone for one that names none. The
 * group orders one channel's deliveries and runs different channels in parallel; it decides nothing about where a message posts,
 * which the vend resolves from the verified delivery. A forged channel id can only share a group with real deliveries, which the
 * vend drops at its signature check.
 */
export const slackGroupOf = (connectorId: string, channelId?: string): string => `${connectorId}.${channelId ?? 'none'}`;

/** A refusal decided here, answered with its status and counted with its reason. */
class Refused extends Error {
  constructor(readonly status: number, readonly reason: string) {
    super(reason);
    this.name = 'Refused';
  }
}

export async function handleSlackWebhook(event: any, d: SlackIngressDeps = {}): Promise<IngressResult> {
  const c = d.config === undefined ? slackIngressConfigFromEnv() : d.config;
  if (!c) return answer(404);
  if (methodOf(event) !== 'POST') return answer(405);
  const route = slackRouteOf(pathOf(event));
  if (!route || route.connectorId !== c.connectorId) return answer(404);
  const ssm = d.ssm ?? (defaultSsm ??= new SSMClient({}));
  const secrets = d.secrets ?? (defaultSecrets ??= new SecretsManagerClient({}));
  const doc = d.doc ?? (defaultDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({})));
  const sqs = d.sqs ?? (defaultSqs ??= new SQSClient({}));
  const nowMs = (d.now ?? Date.now)();
  const refuse = (status: number, reason: string, retryAfter?: number): IngressResult => {
    countRefusal('slack', c.connectorId, route.kind, reason);
    console.log(JSON.stringify({ _auditEvent: 'slack_delivery_refused', connectorId: c.connectorId, kind: route.kind, code: reason }));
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
    const [table, salt] = await Promise.all([laterStackParameter(ssm, c.abuseTableParameter), readSecret({ secretId: c.saltSecret }, { secrets, now: nowMs })]);
    const signature = headerOf(event, 'x-slack-signature');
    const timestamp = headerOf(event, 'x-slack-request-timestamp');
    try {
      // 3. The signed headers and the timestamp, which need no secret.
      const header = v0HeaderRefusal({ signature, timestamp, nowMs });
      if (header) throw new Refused(403, header);
      // 4. The hints: a Slack delivery of its kind, from a declared workspace and app, with a replay key.
      const hints = slackHints(route.kind, raw);
      if (!hints) throw new Refused(400, 'unreadable');
      if (hints.urlVerification) {
        // THE HANDSHAKE: counted against its address as any request that passes, then answered only with the challenge the vend
        // returns once the signature verifies. Nothing here reads the challenge from the unverified body.
        await countAddressStart(doc, { table, salt, ip: sourceIpOf(event), ...c.perIpAcceptedLimit, now: nowMs, prefix: 'ingress-accepted' });
        const lambda = d.lambda ?? (defaultLambda ??= new LambdaClient({}));
        let challenge: unknown = null;
        try {
          const out = await lambda.send(new InvokeCommand({
            FunctionName: c.handshakeFunction,
            Payload: Buffer.from(JSON.stringify({ connectorId: c.connectorId, body: Buffer.from(raw, 'utf8').toString('base64'), signature, timestamp })),
          }));
          challenge = out?.FunctionError ? null : (JSON.parse(Buffer.from(out?.Payload ?? []).toString('utf8') || 'null') as { challenge?: unknown } | null)?.challenge ?? null;
        } catch (err) {
          console.error('[slack-ingress] the handshake could not be asked:', (err as Error)?.name || 'error');
          return refuse(503, 'handshake-unavailable');
        }
        if (typeof challenge !== 'string' || !/^[A-Za-z0-9_\-.]{1,128}$/.test(challenge)) return refuse(403, 'handshake-unverified');
        countAccepted('slack', c.connectorId, 'handshake');
        return answer(200, JSON.stringify({ challenge }), 'application/json');
      }
      if (!hints.teamId || !c.teamIds.includes(hints.teamId)) throw new Refused(403, 'undeclared-workspace');
      if (!hints.appId || !c.appIds.includes(hints.appId)) throw new Refused(403, 'undeclared-app');
      if (!hints.replayKey) throw new Refused(400, 'no-replay-key');

      // 6. Every request that passes is counted against its address, under its own limit; nothing is keyed on an unverified id.
      await countAddressStart(doc, { table, salt, ip: sourceIpOf(event), ...c.perIpAcceptedLimit, now: nowMs, prefix: 'ingress-accepted' });

      // 7. The replay claim, and 8. the queue. The claim stands only for a delivery the queue took.
      const once = slackOnceOf(route.kind, hints.replayKey, signature!);
      const taken = await takeOnce(doc, { table, salt, once: `slack:${once}`, ttlSeconds: c.replayWindowSeconds, now: nowMs });
      let queued = false;
      try {
        const message: SlackQueuedDelivery = {
          v: 1, connectorId: c.connectorId, kind: route.kind, body: Buffer.from(raw, 'utf8').toString('base64'),
          signature: signature!, timestamp: timestamp!, receivedAt: nowMs,
        };
        await sqs.send(new SendMessageCommand({
          QueueUrl: c.queueUrl,
          MessageBody: JSON.stringify(message),
          MessageGroupId: slackGroupOf(c.connectorId, hints.channelId),
          MessageDeduplicationId: once,
        }));
        queued = true;
      } catch (err) {
        console.error('[slack-ingress] the delivery could not be queued:', (err as Error)?.name || 'error');
        return refuse(503, 'queue-unavailable');
      } finally {
        if (!queued && !(await releaseTaken(doc, taken))) console.warn('[slack-ingress] an unqueued delivery could not be given back; its retry is refused');
      }
      countAccepted('slack', c.connectorId, route.kind);
      return answer(200);
    } catch (err) {
      if (!(err instanceof Refused)) throw err;
      // 5. Every request refused above is counted against its address; an address over its limit is answered 429.
      await countAddressStart(doc, { table, salt, ip: sourceIpOf(event), ...c.perIpLimit, now: nowMs, prefix: 'ingress-ip' });
      return refuse(err.status, err.reason);
    }
  } catch (err) {
    if (err instanceof DeliveryTaken) return refuse(409, 'replay');
    if (err instanceof GuestRefused) return refuse(REFUSAL_STATUS[err.code], err.code, err.retryAfterSeconds);
    console.error('[slack-ingress] delivery failed:', (err as Error)?.name || 'error');
    return refuse(500, 'error');
  }
}

export const handler = async (event: unknown): Promise<IngressResult> => handleSlackWebhook(event);
