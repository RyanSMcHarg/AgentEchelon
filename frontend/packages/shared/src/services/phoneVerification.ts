/**
 * THE REGISTERED NUMBER, VERIFIED BY A CODE (GUEST-ISSUER, "The registered number").
 *
 * After a claim whose registration holds a number, the account asks for a call (`POST /upgrade/phone/call`), which says a
 * one-time code to that number, or, where the deployment texts, a text (`POST /upgrade/phone/text`), each from a number that
 * carries no conversation, and enters the code
 * (`POST /upgrade/phone/confirm`); the right one keeps the number on the account, verified. Both name the visit the number was
 * registered in, never the number. Each answers `ok`, or the server's refusal code, or `unreachable` when no answer came.
 */
import { personUrl } from '../platform/config';

export type VerificationAnswer = { ok: true } | { ok: false; code: string };

async function post(url: string, idToken: string, body: Record<string, string>, fetchImpl: typeof fetch): Promise<VerificationAnswer> {
  let resp: Response;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${idToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, code: 'unreachable' };
  }
  if (resp.ok) return { ok: true };
  const answer = (await resp.json().catch(() => ({}))) as { code?: unknown };
  return { ok: false, code: typeof answer.code === 'string' ? answer.code : 'unknown' };
}

/** Ask for the call that says a code to the number registered in this visit. */
export function requestVerificationCall(idToken: string, visit: string, fetchImpl: typeof fetch = fetch): Promise<VerificationAnswer> {
  return post(personUrl('/upgrade/phone/call'), idToken, { visit }, fetchImpl);
}

/** Ask for the text that carries a code to the number registered in this visit. */
export function requestVerificationText(idToken: string, visit: string, fetchImpl: typeof fetch = fetch): Promise<VerificationAnswer> {
  return post(personUrl('/upgrade/phone/text'), idToken, { visit }, fetchImpl);
}

/** Enter the code the text or the call gave; the right one keeps the number on the account, verified. */
export function confirmVerificationCode(idToken: string, visit: string, code: string, fetchImpl: typeof fetch = fetch): Promise<VerificationAnswer> {
  return post(personUrl('/upgrade/phone/confirm'), idToken, { visit, code }, fetchImpl);
}
