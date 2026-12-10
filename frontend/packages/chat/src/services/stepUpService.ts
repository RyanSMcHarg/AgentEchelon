/**
 * A SIGN-IN LINK SPENT BY THE SIGNED-IN PERSON (DESIGN-CONNECTOR-PERSON-MESSAGES section 7): `POST /step-up/spend` on the person
 * API (`backend/lambda/src/proposals-api.ts`, `spendStepUp`). The person is the caller the edge authorizer resolved, so nothing
 * here names whose link it is; the server spends a link only for the person it was sent to, once, before it expires.
 */
import { personUrl } from '@ae/shared';

/** The query a sign-in link carries its token in (`stepUpDeepLink`). */
export const STEP_UP_QUERY = 'stepUp';

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** What a spent link releases: the conversation, and the decision as the person sent it. */
export interface SpentStepUp {
  channelArn: string;
  decision: string;
  pending?: string;
}

/** The link's token from the page's query, or null where it names none. */
export function stepUpTokenOf(search: string): string | null {
  const token = new URLSearchParams(search).get(STEP_UP_QUERY);
  return token && TOKEN.test(token) ? token : null;
}

/** Spend one link; null where the server refused it (not this person's, expired, used) or could not answer. */
export async function spendStepUp(token: string): Promise<SpentStepUp | null> {
  const idToken = localStorage.getItem('idToken');
  if (!idToken) return null;
  try {
    const resp = await fetch(personUrl('/step-up/spend'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ token }),
    });
    if (!resp.ok) return null;
    const body = await resp.json().catch(() => ({})) as Partial<SpentStepUp>;
    if (typeof body.channelArn !== 'string' || !body.channelArn.includes('/channel/') || typeof body.decision !== 'string') return null;
    return { channelArn: body.channelArn, decision: body.decision, ...(typeof body.pending === 'string' ? { pending: body.pending } : {}) };
  } catch {
    return null;
  }
}
