/**
 * INGRESSAPI'S TWILIO ROUTES (SPEC-TELEPHONY FR2, FR11; ADR-056 decision 3; DESIGN-TELEPHONY section 2): the one place a Twilio
 * webhook enters the platform. `POST /twilio/{connectorId}/{kind}`, with no authorizer: the request's own signature is its
 * authentication, and nothing in it is read or acted on before that signature is verified.
 *
 * EVERY CONTROL RUNS FIRST, AND EACH FAILS CLOSED (ADR-056):
 *  1. the kill switch (`paused`, 503);
 *  2. the size: a body over `maxBodyBytes`, or any query string, is refused (413, 400), since the URLs Twilio is given carry none;
 *  3. the SIGNATURE: `X-Twilio-Signature` over the full URL called and the sorted form parameters, with the connector's auth
 *     token from Secrets Manager (403 when absent or wrong);
 *  4. the per-IP limit on UNSIGNED requests (`rate_limited`, 429), counted under the salted hash of the source address. A signed
 *     delivery is never counted by address: Twilio sends every delivery of every call from its own shared addresses, so a count
 *     of signed deliveries by address would refuse the deployment's own call traffic (DESIGN-TELEPHONY section 2);
 *  5. the replay refusal: a delivery is taken once by what Twilio signed (`onceOf`, `DeliveryTaken`, 409): an inbound text by its
 *     `MessageSid`, remembered for `RESOURCE_CLAIM_SECONDS`, so a captured text replayed long after is still refused; a call's
 *     deliveries, several to one `CallSid`, by the call and the signature over every parameter, for the connector's replay window. Both outlast Twilio's own retries, which all fall within
 *     15 seconds of the first attempt (Twilio, "Webhooks Connection Overrides": at most 5 retries, and `tt`, the total time for all
 *     timeouts including retries, at most 15,000 ms). The unsigned `I-Twilio-Idempotency-Token` header is not a key: a retry carries
 *     the same signed parameters and so the same key already, and a header a sender may change cannot name a delivery. A take
 *     whose delivery was not processed (refused by the limit below, no receiver, or a receiver that failed) is given back
 *     (`releaseTaken`), so Twilio's retry of it is processed; a processed delivery stays taken and its replay is refused;
 *  6. the per-caller limit (429), under the salted hash of the outside party's number: the sender of an inbound text, or the
 *     caller of a call the carrier delivered inbound (`callerOf`). A delivery about a call the platform placed or answered (a
 *     leg it dialed, a status, a transcription, a recording) names no outside party and is counted by no caller.
 * A store that cannot answer, or a secret that cannot be read, refuses (`unavailable`, 503) rather than letting the request
 * through. Only then is the delivery handed to its kind's receiver (`TwilioReceivers`), which resolves it to a conversation
 * through a watched key and posts through the one send. This file writes nothing itself.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { createHash } from 'crypto';
import { loadProfileRegistry } from '../../lib/profile-registry';
import {
  DeliveryTaken, GuestRefused, REFUSAL_STATUS, countAddressStart, countSubjectStart, laterStackParameter, readSecret, releaseTaken, requireNotPaused, takeOnce,
} from './lib/guest-abuse.js';
import { parseFormBody, single, verifyTwilioSignature, type FormParams } from './lib/telephony/twilio-signature.js';
import { answer, headerOf, pathOf, sourceIpOf, type IngressResult } from './lib/webhook-ingress.js';

type Sender = { send(command: unknown): Promise<any> };

/** The kinds of delivery the routes take, each a path segment: a text, a call's events, and a call's transcript. */
export const TWILIO_DELIVERY_KINDS = ['sms', 'voice', 'status', 'transcription', 'voicemail'] as const;
export type TwilioDeliveryKind = typeof TWILIO_DELIVERY_KINDS[number];

/** The routes' configuration, from `TWILIO_INGRESS` (the Connectors stack writes it). */
export interface TwilioIngressConfig {
  connectorId: string;
  /** The name or ARN of the connector's one secret, its auth token (SPEC-TELEPHONY FR12). */
  authTokenSecret: string;
  killSwitchParameter: string;
  /** The SSM parameter that names the abuse-controls table. */
  abuseTableParameter: string;
  /** The salt a source address, a caller's number and a replay key are hashed with. */
  saltSecret: string;
  perIpLimit: { max: number; windowMinutes: number };
  perCallerLimit: { max: number; windowMinutes: number };
  maxBodyBytes: number;
  /** How long a taken delivery is remembered, so its replay is refused. */
  replayWindowSeconds: number;
}

/** A verified delivery, handed to its kind's receiver. */
export interface VerifiedDelivery {
  connectorId: string;
  kind: TwilioDeliveryKind;
  params: FormParams;
  /** The full URL Twilio called, as its signature covered it: a receiver names this connector's other routes from it. */
  url?: string;
}

/** What a receiver answers Twilio with: TwiML, or nothing. */
export interface ReceiverAnswer { twiml?: string }

/** The receiver of each kind. A kind with none is refused after verification (404) and changes nothing. */
export type TwilioReceivers = Partial<Record<TwilioDeliveryKind, (d: VerifiedDelivery) => Promise<ReceiverAnswer>>>;

export interface IngressDeps {
  config?: TwilioIngressConfig | null;
  ssm?: Sender;
  secrets?: Sender;
  doc?: Sender;
  now?: () => number;
  receivers?: TwilioReceivers;
}

export type { IngressResult };

const EMPTY_TWIML = '<?xml version="1.0" encoding="UTF-8"?><Response/>';

let defaultSsm: SSMClient | undefined;
let defaultSecrets: SecretsManagerClient | undefined;
let defaultDoc: DynamoDBDocumentClient | undefined;

/** The configuration from the environment, or null when it is absent or malformed. */
export function twilioIngressConfigFromEnv(raw: string | undefined = process.env.TWILIO_INGRESS): TwilioIngressConfig | null {
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as TwilioIngressConfig;
    const ok = typeof c.connectorId === 'string' && typeof c.authTokenSecret === 'string' && typeof c.killSwitchParameter === 'string'
      && typeof c.abuseTableParameter === 'string' && typeof c.saltSecret === 'string'
      && Number.isInteger(c.perIpLimit?.max) && Number.isInteger(c.perIpLimit?.windowMinutes)
      && Number.isInteger(c.perCallerLimit?.max) && Number.isInteger(c.perCallerLimit?.windowMinutes)
      && Number.isInteger(c.maxBodyBytes) && c.maxBodyBytes > 0 && Number.isInteger(c.replayWindowSeconds) && c.replayWindowSeconds > 0;
    return ok ? c : null;
  } catch {
    return null;
  }
}


/** The route's connector and kind, from the path alone: `/twilio/<connectorId>/<kind>`. */
export function routeOf(path: string): { connectorId: string; kind: TwilioDeliveryKind } | null {
  const m = /^\/twilio\/([a-z][a-z0-9-]{0,31})\/([a-z]+)$/.exec(path);
  if (!m || !(TWILIO_DELIVERY_KINDS as readonly string[]).includes(m[2])) return null;
  return { connectorId: m[1], kind: m[2] as TwilioDeliveryKind };
}

/**
 * THE OUTSIDE PARTY A DELIVERY IS COUNTED BY: the sender of an inbound text, or the caller of a call the carrier delivered inbound
 * (`Direction` `inbound`), each by the `From` Twilio signed. `null` for every other delivery: a leg the platform dialed
 * carries the deployment's own pool number as `From`, and a status, transcription or recording callback is about a call already
 * placed or answered (Twilio sends a transcription's and a recording's callbacks with no `From` at all). An empty string is a
 * delivery that must name its party and names none, which the limit refuses.
 */
export function callerOf(kind: TwilioDeliveryKind, params: FormParams): string | null {
  if (kind === 'sms') return single(params, 'From') ?? '';
  if (kind === 'voice' && single(params, 'Direction') === 'inbound') return single(params, 'From') ?? '';
  return null;
}

/** How long a delivery taken by its resource's own id is remembered: more than a year, so its replay is refused long after. */
export const RESOURCE_CLAIM_SECONDS = 400 * 24 * 60 * 60;

/** The one signed parameter that names the resource a delivery of this kind is about, where each such resource is delivered once. */
const RESOURCE_OF: Partial<Record<TwilioDeliveryKind, { param: string; shape: RegExp }>> = {
  sms: { param: 'MessageSid', shape: /^(SM|MM)[0-9a-fA-F]{32}$/ },
};

/**
 * WHAT A DELIVERY IS TAKEN ONCE BY, from what Twilio signed alone, and for how long. An inbound text is one delivery of one message,
 * so it is keyed by its `MessageSid` and remembered for `RESOURCE_CLAIM_SECONDS`. A call's deliveries are several to one call (its voice
 * webhooks, its status callbacks, its real-time transcription events and its recording's status callbacks, none of which names one
 * resource delivered once), so each is keyed by the call and the signature, which covers the full URL and every parameter Twilio
 * sent, for the replay window. Every value keyed on is signed, so the same delivery sent
 * again is refused whatever unsigned header rides with it, and Twilio's own retry of a delivery that was processed is refused too.
 */
export function onceOf(kind: TwilioDeliveryKind, params: FormParams, signature: string, replayWindowSeconds: number): { once: string; ttlSeconds: number } {
  const resource = RESOURCE_OF[kind];
  const id = resource ? single(params, resource.param) : undefined;
  if (resource && id && resource.shape.test(id)) {
    return { once: createHash('sha256').update(`${kind}\n${resource.param}\n${id}`).digest('hex'), ttlSeconds: RESOURCE_CLAIM_SECONDS };
  }
  const call = single(params, 'CallSid') ?? '';
  return { once: createHash('sha256').update(`${kind}\n${call}\n${signature}`).digest('hex'), ttlSeconds: replayWindowSeconds };
}

export async function handleTwilioWebhook(event: any, d: IngressDeps = {}): Promise<IngressResult> {
  const c = d.config === undefined ? twilioIngressConfigFromEnv() : d.config;
  if (!c) return answer(404);
  const ssm = d.ssm ?? (defaultSsm ??= new SSMClient({}));
  const secrets = d.secrets ?? (defaultSecrets ??= new SecretsManagerClient({}));
  const doc = d.doc ?? (defaultDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({})));
  const nowMs = (d.now ?? Date.now)();

  if (String(event?.httpMethod ?? event?.requestContext?.http?.method ?? '').toUpperCase() !== 'POST') return answer(405);
  const route = routeOf(pathOf(event));
  if (!route || route.connectorId !== c.connectorId) return answer(404);

  try {
    // 1. The kill switch.
    await requireNotPaused(ssm, c.killSwitchParameter, nowMs);
    // 2. The size, and no query string: the URLs Twilio is given carry none.
    const raw = typeof event?.body === 'string' ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '';
    if (Buffer.byteLength(raw, 'utf8') > c.maxBodyBytes) return answer(413);
    const query = event?.queryStringParameters ?? event?.rawQueryString;
    if (query && (typeof query === 'string' ? query.length > 0 : Object.keys(query).length > 0)) return answer(400);
    const [table, salt] = await Promise.all([
      laterStackParameter(ssm, c.abuseTableParameter),
      readSecret({ secretId: c.saltSecret }, { secrets, now: nowMs }),
    ]);
    // 3. The signature, over the full URL Twilio called and every form parameter, before any parameter is read.
    const host = String(event?.requestContext?.domainName ?? headerOf(event, 'host') ?? '');
    const url = `https://${host}${pathOf(event)}`;
    const params = parseFormBody(raw);
    const signature = headerOf(event, 'x-twilio-signature');
    const token = await readSecret({ secretId: c.authTokenSecret }, { secrets, now: nowMs });
    if (!host || !verifyTwilioSignature(token, url, params, signature)) {
      console.log(JSON.stringify({ _securityEvent: 'twilio_webhook_unsigned', connectorId: c.connectorId, kind: route.kind, signed: !!signature }));
      // 4. The per-IP limit, on unsigned requests alone: an address over it is answered 429, and every unsigned request is refused.
      await countAddressStart(doc, {
        table, salt, ip: sourceIpOf(event), max: c.perIpLimit.max, windowMinutes: c.perIpLimit.windowMinutes, now: nowMs, prefix: 'ingress-ip',
      });
      return answer(403);
    }
    // 5. A signed delivery is taken once, and the take stands only for a delivery that was processed.
    const taken = await takeOnce(doc, { table, salt, ...onceOf(route.kind, params, signature!, c.replayWindowSeconds), now: nowMs });
    let processed = false;
    try {
      // 6. The per-caller limit, for a delivery that names an outside party.
      const caller = callerOf(route.kind, params);
      if (caller !== null) {
        await countSubjectStart(doc, {
          table, salt, subject: caller, max: c.perCallerLimit.max, windowMinutes: c.perCallerLimit.windowMinutes, now: nowMs, prefix: 'ingress-caller',
        });
      }
      const receiver = d.receivers?.[route.kind];
      if (!receiver) return answer(404);
      const out = await receiver({ connectorId: c.connectorId, kind: route.kind, params, url });
      processed = true;
      return answer(200, out.twiml ?? EMPTY_TWIML, 'text/xml');
    } finally {
      if (!processed && !(await releaseTaken(doc, taken))) console.warn('[twilio-ingress] an unprocessed delivery could not be given back; its retry is refused');
    }
  } catch (err) {
    if (err instanceof DeliveryTaken) {
      console.log(JSON.stringify({ _auditEvent: 'twilio_webhook_refused', connectorId: c.connectorId, kind: route.kind, code: 'duplicate' }));
      return answer(409);
    }
    if (err instanceof GuestRefused) {
      console.log(JSON.stringify({ _auditEvent: 'twilio_webhook_refused', connectorId: c.connectorId, kind: route.kind, code: err.code }));
      const res = answer(REFUSAL_STATUS[err.code]);
      if (err.retryAfterSeconds) res.headers['Retry-After'] = String(err.retryAfterSeconds);
      return res;
    }
    console.error('[twilio-ingress] delivery failed:', (err as Error)?.name || 'error');
    return answer(500);
  }
}

/** The Lambda entry: the receivers each kind has in this build (`twilio-receivers.ts`). */
export const handler = async (event: unknown): Promise<IngressResult> => {
  // The deployment's set, read at runtime from the rows its stacks publish, before a receiver reads it.
  await loadProfileRegistry();
  const { twilioReceivers } = await import('./lib/telephony/twilio-receivers.js');
  const { smsReceiverDepsFromEnv } = await import('./lib/telephony/sms-receiver-deps.js');
  const { callLegDepsFromEnv } = await import('./lib/telephony/call-leg-deps.js');
  return handleTwilioWebhook(event, { receivers: twilioReceivers(smsReceiverDepsFromEnv(), callLegDepsFromEnv()) });
};
