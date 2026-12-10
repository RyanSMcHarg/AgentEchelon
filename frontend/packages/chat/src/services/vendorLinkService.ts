/**
 * A person's own vendor accounts (P-13): `GET /connectors/links`, `POST /connectors/{connectorId}/link`,
 * `POST /connectors/{connectorId}/link/callback` and `DELETE /connectors/{connectorId}/link` on the person API
 * (`backend/lambda/src/connector-link-routes.ts`). The person is the caller the edge authorizer resolved from this
 * session, so no request names whose account it is, and the account itself is never sent: the vendor names it.
 *
 * PKCE: the verifier is made here, kept in this tab's `sessionStorage` under the state the server answered, and sent
 * only to complete that one link. Only its S256 challenge leaves the tab before then.
 *
 * Core: served in every deployment. Only a declared connector that declares `link` is listed; with none, the list is empty.
 *
 * A PERSON'S OWN GRANT (K3) is listed beside them (`kind: 'grant'`): a connector that acts for the person through their own OAuth
 * grant, such as a calendar read as free and busy (`GET /connectors/grants`). Starting one answers the vendor's authorize URL for a
 * state made here; the vendor returns to `/connectors/grant`, and the code is exchanged on this session (`POST /connectors/{id}/grant`).
 */
import { personApiServes, personUrl } from '@ae/shared';

export interface LinkableConnector {
  connectorId: string;
  vendor: string;
  linked: boolean;
  /** `grant`: the person's own grant, which this platform keeps sealed and acts through. Absent: an account link. */
  kind?: 'grant';
}

/** A refusal the server named, shown in the client's own words (tenet D11). */
export class VendorLinkError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'VendorLinkError';
    this.code = code;
  }
}

/** The path the vendor returns the person to: the `redirectUri` a linking connector declares ends with it. */
export const LINK_CALLBACK_PATH = '/connectors/link';
/** The path the vendor returns the person to from a grant: the `redirectUri` a granting connector declares ends with it. */
export const GRANT_CALLBACK_PATH = '/connectors/grant';
const PENDING = 'ae.vendorLink.';

/** Whether this deployment may serve the link routes. */
export function isVendorLinkingConfigured(): boolean {
  return personApiServes('core');
}

async function call<T>(path: string, init: RequestInit): Promise<T> {
  const token = localStorage.getItem('idToken');
  if (!token) throw new VendorLinkError('UNAUTHENTICATED', 'Not authenticated');
  const resp = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
  });
  if (resp.status === 204) return undefined as T;
  const body = await resp.json().catch(() => ({})) as T & { code?: string; error?: string };
  if (!resp.ok) throw new VendorLinkError(body.code || `HTTP_${resp.status}`, body.error || resp.statusText);
  return body;
}

const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/** A fresh PKCE verifier (43 characters from 32 random bytes) and its S256 challenge. */
export async function pkcePair(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge: b64url(digest) };
}

/** Each connector this person may link an account of, and whether they have, then each grant they may give, and whether they have. */
export async function fetchLinks(): Promise<LinkableConnector[]> {
  const [links, grants] = await Promise.all([
    call<{ connectors?: LinkableConnector[] }>(personUrl('/connectors/links'), { method: 'GET' }),
    // A DEPLOYMENT WITH NO GRANTING CONNECTOR SERVES NO GRANTS ROUTE: that is no grant to offer, not a failure.
    call<{ grants?: Array<{ connectorId: string; vendor: string; granted: boolean }> }>(personUrl('/connectors/grants'), { method: 'GET' })
      .catch((err: unknown) => {
        if (err instanceof VendorLinkError && ['HTTP_404', 'HTTP_403'].includes(err.code)) return { grants: [] };
        throw err;
      }),
  ]);
  const linkable = Array.isArray(links?.connectors) ? links.connectors.filter((c) => c && typeof c.connectorId === 'string') : [];
  const grantable = (Array.isArray(grants?.grants) ? grants.grants : [])
    .filter((g) => g && typeof g.connectorId === 'string')
    .map((g): LinkableConnector => ({ connectorId: g.connectorId, vendor: g.vendor, linked: g.granted === true, kind: 'grant' }));
  return [...linkable, ...grantable];
}

/** Start a grant: the vendor's authorize URL, for a state and a verifier kept in this tab under that state. */
async function startGrant(connectorId: string, pkce: typeof pkcePair): Promise<string> {
  const { verifier, challenge } = await pkce();
  const state = b64url(crypto.getRandomValues(new Uint8Array(24)));
  const redirectUri = `${window.location.origin}${GRANT_CALLBACK_PATH}`;
  const body = await call<{ authorizeUrl?: string }>(personUrl(`/connectors/${encodeURIComponent(connectorId)}/grant/start`), {
    method: 'POST',
    body: JSON.stringify({ codeChallenge: challenge, state, redirectUri }),
  });
  if (!body?.authorizeUrl || new URL(body.authorizeUrl).searchParams.get('state') !== state) throw new VendorLinkError('BAD_ANSWER', 'the server answered no authorize URL');
  sessionStorage.setItem(PENDING + state, JSON.stringify({ connectorId, verifier, kind: 'grant', redirectUri }));
  return body.authorizeUrl;
}

/**
 * Start a link: answers the vendor's authorize URL to send the browser to. The verifier is kept under the state the
 * URL carries, so only the tab that started the link can complete it.
 */
export async function startLink(connectorId: string, deps: { pkce?: typeof pkcePair; kind?: 'grant' } = {}): Promise<string> {
  if (deps.kind === 'grant') return startGrant(connectorId, deps.pkce ?? pkcePair);
  const { verifier, challenge } = await (deps.pkce ?? pkcePair)();
  const body = await call<{ authorizeUrl?: string }>(personUrl(`/connectors/${encodeURIComponent(connectorId)}/link`), {
    method: 'POST',
    body: JSON.stringify({ codeChallenge: challenge }),
  });
  const state = body?.authorizeUrl ? new URL(body.authorizeUrl).searchParams.get('state') : null;
  if (!body?.authorizeUrl || !state) throw new VendorLinkError('BAD_ANSWER', 'the server answered no authorize URL');
  sessionStorage.setItem(PENDING + state, JSON.stringify({ connectorId, verifier }));
  return body.authorizeUrl;
}

/** The vendor's return to this page: its code and state, when the URL is the link callback. */
export function linkReturnOf(location: Pick<Location, 'pathname' | 'search'>): { code: string; state: string } | { error: string } | null {
  if (![LINK_CALLBACK_PATH, GRANT_CALLBACK_PATH].includes(location.pathname.replace(/\/$/, ''))) return null;
  const params = new URLSearchParams(location.search);
  const code = params.get('code');
  const state = params.get('state');
  if (code && state) return { code, state };
  return { error: params.get('error') || 'MISSING_CODE' };
}

/** Complete the link this tab started. The pending verifier is taken once, whatever the answer. */
export async function completeLink(code: string, state: string): Promise<{ connectorId: string }> {
  const raw = sessionStorage.getItem(PENDING + state);
  sessionStorage.removeItem(PENDING + state);
  const pending = raw ? (JSON.parse(raw) as { connectorId?: string; verifier?: string; kind?: string; redirectUri?: string }) : null;
  if (!pending?.connectorId || !pending.verifier) throw new VendorLinkError('LINK_STATE_REFUSED', 'this tab started no such link');
  if (pending.kind === 'grant') {
    await call(personUrl(`/connectors/${encodeURIComponent(pending.connectorId)}/grant`), {
      method: 'POST',
      body: JSON.stringify({ code, redirectUri: pending.redirectUri, codeVerifier: pending.verifier }),
    });
    return { connectorId: pending.connectorId };
  }
  await call(personUrl(`/connectors/${encodeURIComponent(pending.connectorId)}/link/callback`), {
    method: 'POST',
    body: JSON.stringify({ code, state, codeVerifier: pending.verifier }),
  });
  return { connectorId: pending.connectorId };
}

/** Remove this person's linked account of a connector, or revoke their grant of it. */
export async function unlinkAccount(connectorId: string, kind?: 'grant'): Promise<void> {
  await call(personUrl(`/connectors/${encodeURIComponent(connectorId)}/${kind === 'grant' ? 'grant' : 'link'}`), { method: 'DELETE' });
}
