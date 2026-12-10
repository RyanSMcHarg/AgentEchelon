/**
 * THE `v0` WEBHOOK SIGNATURE SLACK AND ZOOM BOTH SIGN WITH: `v0=` and the hex HMAC-SHA256, under the vendor's secret, of
 * `v0:<timestamp>:<raw body>`, where the timestamp is the request's own signed timestamp header (Slack: `X-Slack-Request-Timestamp`
 * and `X-Slack-Signature`; Zoom: `x-zm-request-timestamp` and `x-zm-signature`).
 *
 * What this guarantees:
 *  - the signature is checked over the RAW bytes as they arrived, never a re-serialized body, and nothing in the body is read here;
 *  - a header that is absent or not of the signed shape is `unsigned` or `malformed`, never compared;
 *  - a timestamp outside the tolerance, past or future, is `stale` before any secret is used, so a captured request is refused once
 *    its window closes whatever its signature;
 *  - the comparison is constant-time over equal-length buffers (`timingSafeEqual`), so a forger learns nothing from the timing.
 *
 * Pure: no I/O, no clock of its own, no secret cache. A caller passes the secret it holds and the time it trusts.
 */
import { createHmac, timingSafeEqual } from 'crypto';

/** Why a request is refused, as a stable reason a metric counts by. */
export type V0Refusal = 'unsigned' | 'malformed' | 'stale' | 'bad-signature';

/** Five minutes either way, the tolerance Slack and Zoom both document for their timestamp. */
export const V0_TOLERANCE_SECONDS = 300;

const SIGNATURE = /^v0=[0-9a-f]{64}$/;
const TIMESTAMP = /^\d{9,13}$/;

/** A signed timestamp as epoch seconds: ten digits are seconds, thirteen are milliseconds. */
export function v0TimestampSeconds(timestamp: string): number | null {
  if (!TIMESTAMP.test(timestamp)) return null;
  const n = Number(timestamp);
  return timestamp.length >= 13 ? Math.floor(n / 1000) : n;
}

/** The `v0=` signature of a message under a secret. */
export function v0Signature(secret: string, timestamp: string, rawBody: string): string {
  return `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:${rawBody}`, 'utf8').digest('hex')}`;
}

/**
 * The cheap half, which needs no secret: the two headers are present and of the signed shape, and the timestamp is inside the
 * tolerance. `null` when they are.
 */
export function v0HeaderRefusal(input: { signature?: string; timestamp?: string; nowMs: number; toleranceSeconds?: number }): V0Refusal | null {
  if (!input.signature || !input.timestamp) return 'unsigned';
  if (!SIGNATURE.test(input.signature)) return 'malformed';
  const seconds = v0TimestampSeconds(input.timestamp);
  if (seconds === null) return 'malformed';
  const tolerance = input.toleranceSeconds ?? V0_TOLERANCE_SECONDS;
  return Math.abs(Math.floor(input.nowMs / 1000) - seconds) > tolerance ? 'stale' : null;
}

/** Whether `presented` is the `v0=` signature of the raw body under `secret`, compared in constant time. */
export function v0SignatureMatches(secret: string, timestamp: string, rawBody: string, presented: string): boolean {
  if (!secret) return false;
  const expected = Buffer.from(v0Signature(secret, timestamp, rawBody), 'utf8');
  const given = Buffer.from(presented, 'utf8');
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** The whole check: the headers, the timestamp and then the signature. `null` when the request is the vendor's. */
export function verifyV0(input: {
  secret: string; rawBody: string; signature?: string; timestamp?: string; nowMs: number; toleranceSeconds?: number;
}): V0Refusal | null {
  const header = v0HeaderRefusal(input);
  if (header) return header;
  return v0SignatureMatches(input.secret, input.timestamp!, input.rawBody, input.signature!) ? null : 'bad-signature';
}

/** The hex HMAC-SHA256 of a value under a secret: Zoom's `encryptedToken` for its URL validation challenge. */
export function hmacHex(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value, 'utf8').digest('hex');
}
