/**
 * A CLIENT SURFACE ACCOUNT LINKED BY ITS LINK OFFER (integrated edition PLAN, Phase 4a item 3, "Slack OAuth
 * identity"), on the person API (`backend/lambda/src/connector-link-routes.ts`). The person is the caller the edge authorizer
 * resolved, so nothing here names whose account it is.
 *
 *  - OPENING AN OFFER SPENDS NOTHING: the page reads what it is for (`peekSurfaceLink`) and asks the person to confirm it.
 *  - "THIS ISN'T ME" discards it (`discardSurfaceLink`).
 *  - CONFIRMING starts Sign in with Slack (`startSurfaceSignIn`): the account written is the one Slack itself says signed in, and
 *    only where it is the one the offer was made for. Slack returns to the vendor link callback (`vendorLinkService`), which
 *    completes it with the PKCE verifier this tab kept.
 */
import { personUrl } from '@ae/shared';
import { pkcePair, VendorLinkError } from './vendorLinkService';

/** The query a link offer carries its connector and token in (`SURFACE_LINK_QUERY`): `?linkAccount=<connector id>.<token>`. */
export const SURFACE_LINK_QUERY = 'linkAccount';
const PENDING = 'ae.vendorLink.';

const CONNECTOR = /^[a-z0-9][a-z0-9-]{0,47}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export interface SurfaceLink { connectorId: string; token: string }

/** The connector and the token from the page's query, or null where it names none. */
export function surfaceLinkOf(search: string): SurfaceLink | null {
  const raw = new URLSearchParams(search).get(SURFACE_LINK_QUERY) ?? '';
  const dot = raw.indexOf('.');
  const connectorId = raw.slice(0, dot);
  const token = raw.slice(dot + 1);
  return dot > 0 && CONNECTOR.test(connectorId) && TOKEN.test(token) ? { connectorId, token } : null;
}

async function post<T>(link: SurfaceLink, step: 'peek' | 'start' | 'discard', extra: Record<string, unknown> = {}): Promise<T> {
  const idToken = localStorage.getItem('idToken');
  if (!idToken) throw new VendorLinkError('UNAUTHENTICATED', 'Not authenticated');
  const resp = await fetch(personUrl(`/connectors/${encodeURIComponent(link.connectorId)}/link/token/${step}`), {
    method: 'POST',
    // NO REFERRER: the token travels in the body alone.
    referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify({ token: link.token, ...extra }),
  });
  if (resp.status === 204) return undefined as T;
  const body = await resp.json().catch(() => ({})) as T & { code?: string; error?: string };
  if (!resp.ok) throw new VendorLinkError(body.code || `HTTP_${resp.status}`, body.error || resp.statusText);
  return body;
}

/** What an offer is for: the workspace and the account its vendor attested, without spending it. */
export function peekSurfaceLink(link: SurfaceLink): Promise<{ teamId: string; accountName?: string; expiresAt: string }> {
  return post(link, 'peek');
}

/** "This isn't me": the offer is spent, and nothing is linked. */
export function discardSurfaceLink(link: SurfaceLink): Promise<void> {
  return post(link, 'discard');
}

/** Confirmed: answers Slack's sign-in URL to send the browser to; the PKCE verifier is kept under its state, in this tab alone. */
export async function startSurfaceSignIn(link: SurfaceLink, deps: { pkce?: typeof pkcePair } = {}): Promise<string> {
  const { verifier, challenge } = await (deps.pkce ?? pkcePair)();
  const body = await post<{ authorizeUrl?: string }>(link, 'start', { codeChallenge: challenge });
  const state = body?.authorizeUrl ? new URL(body.authorizeUrl).searchParams.get('state') : null;
  if (!body?.authorizeUrl || !state || new URL(body.authorizeUrl).origin !== 'https://slack.com') throw new VendorLinkError('BAD_ANSWER', 'the server answered no Slack sign-in URL');
  sessionStorage.setItem(PENDING + state, JSON.stringify({ connectorId: link.connectorId, verifier }));
  return body.authorizeUrl;
}
