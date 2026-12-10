/**
 * OKTA'S ADAPTER (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): an Okta System Log event read into a hint, and
 * Okta's Management API read with the deployment's own API service app.
 *
 * ── THE CREDENTIAL ───────────────────────────────────────────────────────────────────────────────
 *
 * An Okta API service app with the client credentials grant and private-key JWT client authentication (Okta, "Implement OAuth for Okta
 * with a service app"): the secret `<instance>/idp/<issuer id>/api-client` holds `{ "clientId", "privateKey" (PKCS#8 PEM, RSA),
 * "keyId"? }`. The assertion is signed here (RS256; `iss` and `sub` the client id, `aud` the org's token endpoint, five minutes, a fresh
 * `jti`), and the token asked for carries the read-only scopes `okta.users.read okta.apps.read` alone. A token is kept in memory until a
 * minute before it expires and never logged. A `DPoP` token type is refused: DPoP is **NOT BUILT**, and the setup turns it off.
 *
 * ── THE CALLS ────────────────────────────────────────────────────────────────────────────────────
 *
 * Only on the issuer's declared origin, each id checked against Okta's shape before a URL is built, no redirect followed, five seconds
 * each: `GET /api/v1/users/{user}` (its `status`), `GET /api/v1/apps/{app}/users/{user}` (its `status` and `externalId`), `GET
 * /api/v1/apps/{app}` (its `id` and `status`), `GET /api/v1/users?limit=1` (a user the API client can read, which confirms its
 * reach), and for the catch-up `GET /api/v1/apps/{app}/users`, following its `Link: rel="next"` only on the same origin and path, at
 * most `MAX_PAGES` pages. Each listed app user carries its `status` and `externalId`, which the catch-up reads as that user's
 * assignment. A page that does not parse, a next page off the listing's own origin and path, or a listing longer than `MAX_PAGES`, is
 * `IdpUnavailable`, never a shorter list.
 *
 * ── A NOT-FOUND IS NOT AN UNASSIGNMENT ───────────────────────────────────────────────────────────
 *
 * Okta answers 404 (`E0000007`) for a missing assignment, and also for a missing app (a wrong `provisionedBy.app` or a deleted one)
 * and for a user or app outside the API service app's admin role; it answers 403 for a scope or role it lacks. So a 404 on an
 * assignment is `absent` only once the app is confirmed (`GET /api/v1/apps/{app}`: 200, this id, `ACTIVE`) and the user is confirmed
 * (`GET /api/v1/users/{user}`: 200, this id), each read separately. A user's own 404 is `gone` only once the app it is read for is
 * confirmed the same way and a read that needs the same scope answers a user (`GET /api/v1/users?limit=1`: 200, a user of Okta's
 * shape, not this one), so the API client is shown to reach users and this one is not there. Anything else is `unclear` with its
 * reason (`app-not-found`, `app-inactive`, `user-not-found`, `forbidden`), on which the linker changes nothing and tells the admins.
 * A user's 404 read with no app to confirm stays `unclear`. Any other failure is `IdpUnavailable`, which the linker's retry takes.
 *
 * ── THE EVENTS ───────────────────────────────────────────────────────────────────────────────────
 *
 * `detail` is the System Log event (Okta: "The Okta System Log event is contained within the detail object"). Its `eventType` must be
 * one the registry declares, and its hint is the `target` of type `User` and, where present, `AppInstance`, each id of Okta's shape.
 * **UNVERIFIED**: the event catalog does not document the targets of these event types.
 */
import { createSign } from 'crypto';
import { IDP_PROVISIONING, type RuntimeIdpProvisioning } from '../../../../lib/config/idp-provisioning';
import { IdpUnavailable, IdpUnclear, type IdpApiDeps, type IdpAssignment, type IdpProvisioningAdapter, type IdpUserState, type ProvisioningHint } from './adapter.js';

export const OKTA_SCOPES = 'okta.users.read okta.apps.read';
const TIMEOUT_MS = 5_000;
const ASSERTION_SECONDS = 300;
const MAX_PAGES = 50;

const def = () => IDP_PROVISIONING.okta;

/** Okta user statuses (Get a user): a link needs `ACTIVE`; `SUSPENDED` and `DEPROVISIONED` unlink; any other changes nothing. */
export function oktaUserState(status: unknown): IdpUserState {
  if (status === 'ACTIVE') return 'active';
  if (status === 'SUSPENDED' || status === 'DEPROVISIONED') return 'inactive';
  return 'other';
}

/** Okta app user statuses (Get an application user): `ACTIVE` and `PROVISIONED` link; the ended ones unlink; any other changes nothing. */
export function oktaAssignmentState(status: unknown): 'active' | 'inactive' | 'other' {
  if (status === 'ACTIVE' || status === 'PROVISIONED') return 'active';
  if (['INACTIVE', 'UNASSIGNED', 'DEPROVISIONED', 'REVOKED', 'SUSPENDED'].includes(String(status))) return 'inactive';
  return 'other';
}

const b64url = (b: Buffer | string) => Buffer.from(b).toString('base64url');

/** The private-key JWT client assertion for Okta's org token endpoint. */
export function oktaClientAssertion(origin: string, secret: { clientId: string; privateKey: string; keyId?: string }, now: Date, jti: string): string {
  const iat = Math.floor(now.getTime() / 1000);
  const header = { alg: 'RS256', typ: 'JWT', ...(secret.keyId ? { kid: secret.keyId } : {}) };
  const payload = { iss: secret.clientId, sub: secret.clientId, aud: `${origin}/oauth2/v1/token`, iat, exp: iat + ASSERTION_SECONDS, jti };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(payload))}`;
  const signature = createSign('RSA-SHA256').update(input).sign(secret.privateKey);
  return `${input}.${b64url(signature)}`;
}

const tokens = new Map<string, { token: string; until: number }>();

/** Forget every held token (tests). */
export function forgetOktaTokens(): void {
  tokens.clear();
}

function secretOf(raw: unknown): { clientId: string; privateKey: string; keyId?: string } {
  const s = raw as Record<string, unknown> | null;
  if (!s || typeof s.clientId !== 'string' || !s.clientId || typeof s.privateKey !== 'string' || !s.privateKey.includes('PRIVATE KEY')) {
    throw new IdpUnavailable('the Okta API client secret is not { clientId, privateKey }');
  }
  return { clientId: s.clientId, privateKey: s.privateKey, ...(typeof s.keyId === 'string' && s.keyId ? { keyId: s.keyId } : {}) };
}

async function call(d: IdpApiDeps, url: string, init: Parameters<IdpApiDeps['fetch']>[1]) {
  try {
    return await d.fetch(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (err) {
    throw new IdpUnavailable(`Okta did not answer: ${(err as Error)?.name || 'error'}`);
  }
}

async function tokenFor(p: RuntimeIdpProvisioning, d: IdpApiDeps): Promise<string> {
  const held = tokens.get(p.issuerId);
  if (held && held.until > d.now().getTime()) return held.token;
  const secret = secretOf(await d.secret());
  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: OKTA_SCOPES,
    client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    client_assertion: oktaClientAssertion(p.apiOrigin, secret, d.now(), d.random(16).toString('hex')),
  });
  const r = await call(d, `${p.apiOrigin}/oauth2/v1/token`, { method: 'POST', headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' }, body });
  if (!r.ok) throw new IdpUnavailable(`Okta refused the token request (${r.status})`);
  const out = await r.json().catch(() => null) as { access_token?: unknown; token_type?: unknown; expires_in?: unknown } | null;
  if (typeof out?.access_token !== 'string' || !out.access_token || out.token_type !== 'Bearer') throw new IdpUnavailable('Okta answered no bearer token');
  const seconds = typeof out.expires_in === 'number' && out.expires_in > 120 ? out.expires_in : 120;
  tokens.set(p.issuerId, { token: out.access_token, until: d.now().getTime() + (seconds - 60) * 1000 });
  return out.access_token;
}

/** A 2xx body that did not parse (cut off by the timeout, or not JSON): never read as an empty answer. */
const UNREADABLE = Symbol('unreadable');

async function read(p: RuntimeIdpProvisioning, path: string, d: IdpApiDeps): Promise<{ status: number; body: unknown; next?: string }> {
  const token = await tokenFor(p, d);
  const r = await call(d, `${p.apiOrigin}${path}`, { method: 'GET', headers: { Accept: 'application/json', Authorization: `Bearer ${token}` } });
  if (r.status === 404 || r.status === 403) return { status: r.status, body: null };
  if (r.status === 401) tokens.delete(p.issuerId);
  if (!r.ok) throw new IdpUnavailable(`Okta answered ${r.status}`);
  const link = r.headers?.get('link') ?? '';
  const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1];
  const body = await r.json().catch(() => UNREADABLE);
  return { status: r.status, body, ...(next ? { next } : {}) };
}

/** An app user record (`GET /api/v1/apps/{app}/users/{user}`, or one entry of the listing) as the linker reads an assignment. */
function appUserAssignment(body: { status?: unknown } & Record<string, unknown>): IdpAssignment {
  const fields: Record<string, string> = {};
  for (const f of def().accountFields) {
    const v = body[f];
    if (typeof v === 'string' && v) fields[f] = v;
  }
  return { state: oktaAssignmentState(body.status), fields };
}

function requireId(id: string, shape: RegExp, what: string): string {
  if (!shape.test(id)) throw new Error(`an Okta ${what} id of the wrong shape is never sent`);
  return id;
}

/** Whether the app is the one asked for and active (`GET /api/v1/apps/{app}`), or why it is not confirmed. */
async function appState(p: RuntimeIdpProvisioning, appId: string, d: IdpApiDeps): Promise<'active' | 'app-not-found' | 'app-inactive' | 'forbidden'> {
  const r = await read(p, `/api/v1/apps/${requireId(appId, def().appId, 'app')}`, d);
  if (r.status === 403) return 'forbidden';
  const body = r.body as { id?: unknown; status?: unknown } | null;
  if (r.status !== 200 || body?.id !== appId) return 'app-not-found';
  return body.status === 'ACTIVE' ? 'active' : 'app-inactive';
}

/**
 * A USER'S 404, CONFIRMED: `gone` only where the app is this id and `ACTIVE`, and a read of the same scope answers another user of
 * Okta's shape, so the API client reaches users and this one is not there. Anything less is `unclear` with its reason.
 */
async function userGone(p: RuntimeIdpProvisioning, appId: string, userId: string, d: IdpApiDeps): Promise<IdpUserState> {
  const app = await appState(p, appId, d);
  if (app !== 'active') return { state: 'unclear', reason: app };
  const reach = await read(p, '/api/v1/users?limit=1', d);
  if (reach.status === 403) return { state: 'unclear', reason: 'forbidden' };
  const listed = Array.isArray(reach.body) ? (reach.body as Array<{ id?: unknown }>).map((u) => u?.id) : [];
  if (reach.status !== 200 || listed.includes(userId) || !listed.some((id) => typeof id === 'string' && def().userId.test(id))) return { state: 'unclear', reason: 'user-not-found' };
  return 'gone';
}

export const oktaAdapter: IdpProvisioningAdapter = {
  adapter: 'okta',

  hintsOf(detail: unknown): ProvisioningHint[] {
    const e = detail as { eventType?: unknown; target?: unknown } | null;
    if (!e || typeof e.eventType !== 'string' || !def().eventTypes.includes(e.eventType) || !Array.isArray(e.target)) return [];
    const targets = e.target as Array<{ type?: unknown; id?: unknown }>;
    const users = [...new Set(targets.filter((t) => t?.type === 'User' && typeof t.id === 'string' && def().userId.test(t.id)).map((t) => t.id as string))];
    const apps = [...new Set(targets.filter((t) => t?.type === 'AppInstance' && typeof t.id === 'string' && def().appId.test(t.id)).map((t) => t.id as string))];
    // ONE USER PER HINT: an event naming several users or several apps is read as each user with no app, so every declared app is read.
    if (users.length !== 1) return users.map((userId) => ({ userId }));
    return apps.length === 1 && e.eventType.startsWith('application.') ? [{ userId: users[0], appId: apps[0] }] : [{ userId: users[0] }];
  },

  async user(p, userId, d, appId) {
    const r = await read(p, `/api/v1/users/${requireId(userId, def().userId, 'user')}`, d);
    // A DELETED USER IS GONE once the app it is read for and the API client's reach over users are each confirmed.
    if (r.status === 404) return appId ? userGone(p, requireId(appId, def().appId, 'app'), userId, d) : { state: 'unclear', reason: 'user-not-found' };
    if (r.status === 403) return { state: 'unclear', reason: 'forbidden' };
    const body = r.body as { id?: unknown; status?: unknown } | null;
    // THE RECORD READ MUST BE THE ONE ASKED FOR.
    if (body?.id !== userId) throw new IdpUnavailable('Okta answered a user other than the one asked for');
    return oktaUserState(body.status);
  },

  async assignment(p, appId, userId, d): Promise<IdpAssignment> {
    const r = await read(p, `/api/v1/apps/${requireId(appId, def().appId, 'app')}/users/${requireId(userId, def().userId, 'user')}`, d);
    if (r.status === 403) return { state: 'unclear', reason: 'forbidden' };
    if (r.status === 404) {
      // ABSENT ONLY ONCE THE APP AND THE USER ARE EACH CONFIRMED: otherwise the not-found says nothing about the assignment.
      const app = await appState(p, appId, d);
      if (app !== 'active') return { state: 'unclear', reason: app };
      const user = await read(p, `/api/v1/users/${userId}`, d);
      if (user.status === 403) return { state: 'unclear', reason: 'forbidden' };
      if (user.status !== 200 || (user.body as { id?: unknown } | null)?.id !== userId) return { state: 'unclear', reason: 'user-not-found' };
      return { state: 'absent' };
    }
    const body = r.body as ({ id?: unknown; status?: unknown } & Record<string, unknown>) | null;
    if (body?.id !== userId) throw new IdpUnavailable('Okta answered an app user other than the one asked for');
    return appUserAssignment(body);
  },

  async assignments(p, appId, d) {
    const first = `/api/v1/apps/${requireId(appId, def().appId, 'app')}/users?limit=200`;
    const path = first.split('?')[0];
    const out = new Map<string, IdpAssignment>();
    let next: string | undefined = first;
    for (let page = 0; next; page++) {
      // A LISTING LONGER THAN THE PAGES FOLLOWED IS NOT A COMPLETE ONE: the catch-up marks this app failed rather than read part of it.
      if (page >= MAX_PAGES) throw new IdpUnavailable(`Okta's listing of app ${appId} runs past ${MAX_PAGES} pages`);
      const r = await read(p, next, d);
      // A LISTING THAT CANNOT BE READ IS NOT AN EMPTY ONE: the catch-up stops for this app, and the admins are told.
      if (r.status === 403) throw new IdpUnclear('forbidden');
      if (r.status === 404) {
        const app = await appState(p, appId, d);
        throw new IdpUnclear(app === 'active' ? 'app-not-found' : app);
      }
      // A PAGE THAT CANNOT BE READ IS NOT AN EMPTY ONE.
      if (!Array.isArray(r.body)) throw new IdpUnavailable(`Okta's listing of app ${appId} answered a page that could not be read`);
      for (const u of r.body as Array<({ id?: unknown; status?: unknown } & Record<string, unknown>) | null>) {
        if (u && typeof u.id === 'string' && def().userId.test(u.id) && !out.has(u.id)) out.set(u.id, appUserAssignment(u));
      }
      next = undefined;
      // THE NEXT PAGE ONLY ON THE SAME ORIGIN AND PATH. A next link anywhere else, or one that does not parse, is a listing this
      // reader cannot finish, so it is not answered as a complete one.
      if (r.next) {
        let u: URL | undefined;
        try { u = new URL(r.next); } catch { u = undefined; }
        if (!u || u.origin !== p.apiOrigin || u.pathname !== path) throw new IdpUnavailable(`Okta's listing of app ${appId} named a next page off its own origin and path`);
        next = `${u.pathname}${u.search}`;
      }
    }
    return [...out].map(([userId, assignment]) => ({ userId, assignment }));
  },
};
