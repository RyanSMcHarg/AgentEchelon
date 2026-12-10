/**
 * SIGN IN WITH SLACK (integrated edition PLAN, Phase 4a item 3): the Slack account a link
 * binds is the one Slack itself says signed in, in a verified OpenID Connect `id_token`, never the one a link offer names.
 *
 * The flow runs on the person's own pinned session: `state` (single use, bound to that person, the connector and the offer), a
 * `nonce` echoed in the `id_token`, and PKCE S256. The code is exchanged at Slack's fixed token endpoint with the connector's own
 * OAuth client (its one holder is the link routes' role), and the `id_token` is verified here: RS256 by a key Slack publishes at its
 * fixed JWKS endpoint, `iss` Slack, `aud` the connector's client id, unexpired, and its `nonce` the one the flow started with. Its
 * `https://slack.com/user_id` and `https://slack.com/team_id` claims are the account. Slack's PKCE support on this endpoint is
 * UNVERIFIED at build: the verifier is sent, and the binding does not rest on it.
 */
import { createPublicKey, verify as verifySignature, type JsonWebKey } from 'crypto';

/** Slack's fixed OpenID Connect endpoints and issuer. */
export const SLACK_OIDC = {
  authorizeUrl: 'https://slack.com/openid/connect/authorize',
  tokenUrl: 'https://slack.com/api/openid.connect.token',
  jwksUrl: 'https://slack.com/openid/connect/keys',
  issuer: 'https://slack.com',
} as const;

const SLACK_ID = /^[A-Z0-9]{2,32}$/;

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: URLSearchParams; redirect: 'error'; signal?: AbortSignal }) =>
  Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The authorize URL a link's sign-in opens: openid alone, the offer's workspace named, state, nonce and PKCE. */
export function slackAuthorizeUrl(a: { clientId: string; redirectUri: string; state: string; nonce: string; codeChallenge: string; teamId: string }): string {
  const url = new URL(SLACK_OIDC.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: 'code', scope: 'openid', client_id: a.clientId, redirect_uri: a.redirectUri, state: a.state, nonce: a.nonce,
    team: a.teamId, code_challenge: a.codeChallenge, code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

export class SlackSignInRefused extends Error {
  constructor(readonly reason: string) {
    super(`Sign in with Slack refused: ${reason}`);
    this.name = 'SlackSignInRefused';
  }
}

const b64urlJson = (part: string): Record<string, unknown> => {
  try {
    return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/**
 * VERIFY AN `id_token` and answer the Slack account it names. Throws `SlackSignInRefused` for anything else: another algorithm, an
 * unknown key, a bad signature, another issuer or audience, an expired token, or a nonce that is not this flow's.
 */
export function verifySlackIdToken(idToken: string, expect: { clientId: string; nonce: string; nowMs: number }, keys: readonly JsonWebKey[]): { teamId: string; userId: string } {
  const parts = String(idToken ?? '').split('.');
  if (parts.length !== 3) throw new SlackSignInRefused('malformed');
  const header = b64urlJson(parts[0]);
  const claims = b64urlJson(parts[1]);
  if (header.alg !== 'RS256') throw new SlackSignInRefused('algorithm');
  const jwk = keys.find((k) => (k as { kid?: unknown }).kid === header.kid && k.kty === 'RSA');
  if (!jwk) throw new SlackSignInRefused('unknown-key');
  let good = false;
  try {
    good = verifySignature('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: jwk, format: 'jwk' }), Buffer.from(parts[2], 'base64url'));
  } catch {
    good = false;
  }
  if (!good) throw new SlackSignInRefused('signature');
  if (claims.iss !== SLACK_OIDC.issuer) throw new SlackSignInRefused('issuer');
  const aud = claims.aud;
  if (!(aud === expect.clientId || (Array.isArray(aud) && aud.includes(expect.clientId)))) throw new SlackSignInRefused('audience');
  if (!(typeof claims.exp === 'number' && claims.exp * 1000 > expect.nowMs)) throw new SlackSignInRefused('expired');
  if (typeof claims.nonce !== 'string' || claims.nonce !== expect.nonce) throw new SlackSignInRefused('nonce');
  const userId = claims['https://slack.com/user_id'];
  const teamId = claims['https://slack.com/team_id'];
  if (typeof userId !== 'string' || !SLACK_ID.test(userId) || typeof teamId !== 'string' || !SLACK_ID.test(teamId)) throw new SlackSignInRefused('no-account');
  return { teamId, userId };
}

/** How long Slack's published keys are kept in a warm container before they are read again. */
export const SLACK_KEYS_TTL_MS = 60 * 60 * 1000;
/** Slack's published keys as last read, per fetch function (the container's own; a test's own), with when they were read. */
const keysRead = new WeakMap<FetchLike, { keys: JsonWebKey[]; at: number }>();
/** The key id an `id_token` names in its header, or '' for none. */
const kidOf = (idToken: string): string => {
  try {
    const kid = (JSON.parse(Buffer.from(idToken.split('.')[0] ?? '', 'base64url').toString('utf8')) as { kid?: unknown }).kid;
    return typeof kid === 'string' ? kid : '';
  } catch {
    return '';
  }
};

/**
 * Exchange a code for its `id_token` at Slack's fixed endpoint, and Slack's published keys: kept for `SLACK_KEYS_TTL_MS`, and read again
 * sooner only where the token names a key they do not hold (a rotation). No redirect is followed.
 */
export async function slackIdTokenFor(
  a: { code: string; codeVerifier: string; redirectUri: string; clientId: string; clientSecret: string },
  fetch: FetchLike,
): Promise<{ idToken: string; keys: JsonWebKey[] }> {
  const call = (url: string, init: Omit<Parameters<FetchLike>[1], 'redirect'>) => fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(5_000) });
  const res = await call(SLACK_OIDC.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: a.code, redirect_uri: a.redirectUri, code_verifier: a.codeVerifier,
      client_id: a.clientId, client_secret: a.clientSecret,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as { ok?: unknown; id_token?: unknown };
  if (!res.ok || body.ok !== true || typeof body.id_token !== 'string') throw new SlackSignInRefused('code-refused');
  const kept = keysRead.get(fetch);
  const kid = kidOf(body.id_token);
  if (kept && Date.now() - kept.at < SLACK_KEYS_TTL_MS && kept.keys.some((k) => (k as { kid?: unknown }).kid === kid)) return { idToken: body.id_token, keys: kept.keys };
  const jwks = await call(SLACK_OIDC.jwksUrl, { method: 'GET', headers: { Accept: 'application/json' } });
  const keys = (await jwks.json().catch(() => ({})) as { keys?: unknown }).keys;
  if (!jwks.ok || !Array.isArray(keys)) throw new SlackSignInRefused('no-keys');
  keysRead.set(fetch, { keys: keys as JsonWebKey[], at: Date.now() });
  return { idToken: body.id_token, keys: keys as JsonWebKey[] };
}
