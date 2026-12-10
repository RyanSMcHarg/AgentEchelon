/**
 * A TWILIO WEBHOOK'S SIGNATURE (SPEC-TELEPHONY FR2, DESIGN-TELEPHONY section 2): Twilio signs every webhook it sends with the
 * account's auth token, as `X-Twilio-Signature`: the Base64 of the HMAC-SHA1 of the full URL it called, followed by each POST
 * parameter's name and value, the names in sorted order (and a name's several values in sorted order). A request is read only
 * once its signature is the one this computes; nothing in it is trusted before then.
 *
 * Pure: the auth token comes from the caller, which reads it from the connector's one secret (SPEC-TELEPHONY FR12).
 */
import { createHmac, timingSafeEqual } from 'crypto';

/** A form body's parameters, each name with every value it carried, in the order they arrived. */
export type FormParams = ReadonlyMap<string, readonly string[]>;

/** The parameters of an `application/x-www-form-urlencoded` body, every value of every name kept. */
export function parseFormBody(body: string): FormParams {
  const out = new Map<string, string[]>();
  for (const [k, v] of new URLSearchParams(body)) out.set(k, [...(out.get(k) ?? []), v]);
  return out;
}

/** The one value a parameter carries, or undefined when it carries none or several. */
export function single(params: FormParams, name: string): string | undefined {
  const v = params.get(name);
  return v && v.length === 1 ? v[0] : undefined;
}

/** The signature Twilio computes for a request to `url` carrying `params`, with the account's auth token. */
export function twilioSignature(authToken: string, url: string, params: FormParams): string {
  let data = url;
  for (const name of [...params.keys()].sort()) {
    for (const value of [...(params.get(name) ?? [])].sort()) data += name + value;
  }
  return createHmac('sha1', authToken).update(data, 'utf8').digest('base64');
}

/**
 * Whether `header` is the signature of this request. Compared in constant time; an absent, empty or differently sized header
 * is refused, and so is an empty auth token, so an unconfigured secret verifies nothing.
 */
export function verifyTwilioSignature(authToken: string, url: string, params: FormParams, header: string | undefined): boolean {
  if (!authToken || !header) return false;
  const want = Buffer.from(twilioSignature(authToken, url, params), 'utf8');
  const got = Buffer.from(header, 'utf8');
  return want.length === got.length && timingSafeEqual(want, got);
}
