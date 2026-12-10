/**
 * A SLACK DELIVERY, BETWEEN THE INGRESS THAT QUEUES IT AND THE PERSON VEND THAT VERIFIES IT (DESIGN-CONNECTOR-PERSON-MESSAGES
 * sections 4 and 6.1; integrated edition PLAN, Phase 3).
 *
 * The ingress holds no Slack secret. It reads a few identifier fields from the bytes it was handed, as UNVERIFIED hints for its
 * cheap refusals (an undeclared workspace or app, a replay, a rate), and queues the raw bytes with the two signed headers as they
 * arrived (`SlackQueuedDelivery`). Nothing it read decides who a message is from or where it posts.
 *
 * The vend, which alone holds the connector's signing secret, verifies first (`verifySlackDelivery`): the `v0` HMAC-SHA256 over the
 * raw bytes, with its timestamp tolerance, compared in constant time, before a byte of the body is parsed. Only a verified
 * delivery is parsed, and only then is Slack's `url_verification` challenge answered.
 */
import { verifyV0, type V0Refusal } from './v0-signature.js';

/** The kinds of Slack delivery, each a route segment: the Events API, interactivity (buttons, shortcuts) and slash commands. */
export const SLACK_DELIVERY_KINDS = ['events', 'interactions', 'commands'] as const;
export type SlackDeliveryKind = typeof SLACK_DELIVERY_KINDS[number];

/** What the ingress queues: the raw bytes and the signed headers, exactly as they arrived, and nothing it concluded. */
export interface SlackQueuedDelivery {
  v: 1;
  connectorId: string;
  kind: SlackDeliveryKind;
  /** The request body, base64, byte for byte. */
  body: string;
  /** `X-Slack-Signature`. */
  signature: string;
  /** `X-Slack-Request-Timestamp`. */
  timestamp: string;
  /** When the ingress received it (epoch milliseconds), the `ingress_received` instant. */
  receivedAt: number;
}

/** The identifier fields the ingress reads, unverified, from a delivery's bytes. */
export interface SlackHints {
  teamId?: string;
  appId?: string;
  /** The replay key Slack gives the delivery: an event's `event_id`, a press's action timestamp and `trigger_id`, a command's `trigger_id`. */
  replayKey?: string;
  /** The Slack channel the delivery is about, where it names one. */
  channelId?: string;
  userId?: string;
  /** The Events API's handshake, which only the vend answers. */
  urlVerification?: boolean;
}

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const EVENT_ID = /^Ev[A-Z0-9]{4,40}$/;
const TRIGGER_ID = /^[0-9]{1,20}\.[0-9]{1,20}\.[0-9a-f]{8,64}$/;
const ACTION_TS = /^[0-9]{1,12}\.[0-9]{1,12}$/;

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const id = (v: unknown, shape: RegExp = SLACK_ID): string | undefined => (typeof v === 'string' && shape.test(v) ? v : undefined);

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * THE HINTS, read from unverified bytes and trusted for nothing but a cheap refusal. Each field is kept only where it has Slack's
 * shape, so a value the ingress counts or keys by is never an arbitrary string. `null` for a body that is not a Slack delivery of
 * its kind at all.
 */
export function slackHints(kind: SlackDeliveryKind, rawBody: string): SlackHints | null {
  if (kind === 'events') {
    const body = parseJson(rawBody);
    if (!body) return null;
    if (body.type === 'url_verification') return { urlVerification: true };
    const event = obj(body.event);
    const eventId = id(body.event_id, EVENT_ID);
    return {
      teamId: id(body.team_id), appId: id(body.api_app_id),
      ...(eventId ? { replayKey: eventId } : {}),
      channelId: id(event.channel) ?? id(obj(event.item).channel), userId: id(event.user),
    };
  }
  const form = new URLSearchParams(rawBody);
  if (kind === 'commands') {
    const trigger = id(form.get('trigger_id'), TRIGGER_ID);
    return {
      teamId: id(form.get('team_id')), appId: id(form.get('api_app_id')),
      ...(trigger ? { replayKey: trigger } : {}),
      channelId: id(form.get('channel_id')), userId: id(form.get('user_id')),
    };
  }
  const payload = parseJson(form.get('payload') ?? '');
  if (!payload) return null;
  const trigger = id(payload.trigger_id, TRIGGER_ID);
  const actions = Array.isArray(payload.actions) ? payload.actions : [];
  const actionTs = id(obj(actions[0]).action_ts, ACTION_TS) ?? id(payload.action_ts, ACTION_TS);
  return {
    teamId: id(obj(payload.team).id), appId: id(payload.api_app_id),
    ...(trigger ? { replayKey: `${actionTs ?? '-'}:${trigger}` } : {}),
    channelId: id(obj(payload.channel).id), userId: id(obj(payload.user).id),
  };
}

/**
 * EACH DECLARED SLACK APP'S SIGNING SECRET, from the connector's one secret: a JSON map of app id to that app's signing secret, every key a
 * declared app. A plain string is one app's secret, taken only where the connector declares exactly one app. Anything else is null, and
 * nothing verifies.
 */
export function appSecretsOf(raw: string, appIds: readonly string[]): Record<string, string> | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return appIds.length === 1 && trimmed ? { [appIds[0]]: trimmed } : null;
  const parsed = parseJson(trimmed);
  if (!parsed) return null;
  const out: Record<string, string> = {};
  for (const [app, secret] of Object.entries(parsed)) {
    if (!appIds.includes(app) || typeof secret !== 'string' || !secret) return null;
    out[app] = secret;
  }
  return Object.keys(out).length ? out : null;
}

/**
 * WHETHER TWO DECLARED APPS HOLD THE SAME SIGNING SECRET: a configuration fault (Slack issues each app its own), under which no delivery
 * can be told apart by the app that signed it, so none verifies, and the refusal says why.
 */
export function sharesASecret(secrets: Record<string, string>): boolean {
  const values = Object.values(secrets);
  return new Set(values).size !== values.length;
}

/**
 * VERIFIED AS ONE DECLARED APP'S: the signature is checked against every declared app's secret, every one of them, each in constant time,
 * with no exit on the first match; exactly one must verify, and that app is the delivery's. Where none or several verify, the reason is
 * the first refusal's (or `bad-signature`), and which secrets were tried is not told.
 */
export function verifyAsOneApp<V extends { verified: boolean; reason?: string }>(secrets: Record<string, string>, verify: (secret: string) => V): { app: string; result: V } | { refused: string } {
  const results = Object.entries(secrets).map(([app, secret]) => ({ app, result: verify(secret) }));
  const matched = results.filter((r) => r.result.verified);
  if (matched.length === 1) return matched[0];
  return { refused: (matched.length ? undefined : results.find((r) => r.result.reason)?.result.reason) ?? 'bad-signature' };
}

/** What the vend concludes of a queued delivery. */
export type SlackVerification =
  | { verified: true; challenge?: string }
  | { verified: false; reason: V0Refusal | 'undecodable' };

/** Slack's challenge is an opaque token of letters, digits and a little punctuation; anything else is not answered. */
const CHALLENGE = /^[A-Za-z0-9_\-.]{1,128}$/;

/**
 * THE VEND'S VERIFIER. Signature first, over the raw bytes as queued, with the timestamp tolerance, in constant time; nothing is
 * parsed before it holds. A verified Events API `url_verification` answers its challenge; nothing unverified ever does.
 */
export function verifySlackDelivery(d: Pick<SlackQueuedDelivery, 'kind' | 'body' | 'signature' | 'timestamp'>, signingSecret: string, nowMs: number,
  toleranceSeconds?: number): SlackVerification {
  let raw: string;
  try {
    raw = Buffer.from(d.body, 'base64').toString('utf8');
  } catch {
    return { verified: false, reason: 'undecodable' };
  }
  const refusal = verifyV0({ secret: signingSecret, rawBody: raw, signature: d.signature, timestamp: d.timestamp, nowMs, toleranceSeconds });
  if (refusal) return { verified: false, reason: refusal };
  if (d.kind !== 'events') return { verified: true };
  const body = parseJson(raw);
  if (body?.type === 'url_verification' && typeof body.challenge === 'string' && CHALLENGE.test(body.challenge)) return { verified: true, challenge: body.challenge };
  return { verified: true };
}
