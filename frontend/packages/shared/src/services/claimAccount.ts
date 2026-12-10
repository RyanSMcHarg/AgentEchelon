/**
 * AN ACCOUNT FOR A PERSON WHO HAS NONE, ASKED FOR BY THEIR CLAIM LINK (`POST /upgrade/claim/account`).
 *
 * A visitor approved from the widget is emailed a link that opens their conversation once they sign in, and they may have nothing to
 * sign in with. The link's claim token is the credential here: the deployment makes the account and the pool emails a one-time password
 * to the address typed. The person signs in with it, chooses their own password, and the claim is redeemed as for any account. Nothing
 * is consumed by asking.
 */
import { personUrl } from '../platform/config';

/** `created`: a one-time password is on its way. `exists`: the address already has an account, which signs in as it is. */
export type ClaimAccountOutcome = 'created' | 'exists';

/** Why no account was made, each with a message under `auth.claim.errors`. */
export class ClaimAccountError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = 'ClaimAccountError';
    this.code = code;
  }
}

export async function requestClaimAccount(claimToken: string, email: string, fetchImpl: typeof fetch = fetch.bind(globalThis)): Promise<ClaimAccountOutcome> {
  let res: Response;
  try {
    res = await fetchImpl(personUrl('/upgrade/claim/account'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ claimToken, email }),
    });
  } catch {
    throw new ClaimAccountError('UNAVAILABLE');
  }
  const body = (await res.json().catch(() => ({}))) as { status?: string; code?: string };
  if (res.ok && (body.status === 'created' || body.status === 'exists')) return body.status;
  throw new ClaimAccountError(body.code || (res.status >= 500 ? 'UNAVAILABLE' : 'REFUSED'));
}
