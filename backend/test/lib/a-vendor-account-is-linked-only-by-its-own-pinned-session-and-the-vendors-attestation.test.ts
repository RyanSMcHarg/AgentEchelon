/**
 * A VENDOR ACCOUNT IS LINKED ONLY BY ITS OWN PINNED SESSION AND THE VENDOR'S ATTESTATION (P-13; PLAN 6.2 C9, C10, C15; tenets D1, D3).
 *
 * The row `<connector id>|<vendor user id>` names a person to every connector event that names the account, so it is written only
 * for the person whose own session started AND completed the link, only for the account the vendor's own "who am I" names, and
 * never kept a person token. What this proves, against an in-memory state table, `Identities` and access log, and a fake vendor:
 *
 *  - the link writes the row for the session's person, records `vendor_account_linked`, revokes the token, and keeps none;
 *  - DENY: a state reused, expired, forged, or bound to another person or another connector; a callback under another person's
 *    session; a missing or wrong PKCE verifier; a vendor error, and a vendor answer naming no account or one of another shape;
 *    an account already linked to someone else, or offboarded; a second account for the same person;
 *  - DENY: a request with no session, a console session, an IAM principal or a person named in the body never writes a row;
 *  - DENY: an unlink removes only the caller's own row, and a row that came to name someone else is kept;
 *  - an unlinked vendor user is refused (`unresolved`) and counted by the receiver, and a linked one resolves to their person;
 *  - the stack: the routes, the state table and the bounded role exist only where a declared connector links (tenet D10); the role
 *    writes `Identities` under the linking connectors' own namespaces alone, and its boundary denies a sign-in's row; with no linking
 *    connector there is no link route, table or role, and the handler, given none, refuses every link request;
 *  - the registry refuses a `link` on a vendor with none, with a `personIssuer`, a redirect that is not https, or one with a query.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { handleLinkRoute } from '../../lambda/src/connector-link-routes';
import { LINK_STATE_TTL_SECONDS, completeLink, startLink, unlink, type VendorLinkDeps } from '../../lambda/src/lib/vendor-account-link';
import { resolveParticipants } from '../../lambda/src/lib/connector-participants';
import { connectorErrors, type RuntimeConnector } from '../../lib/config/connectors';
import { IdentityStack } from '../../lib/stacks/identity-stack';
import { edgeContext } from '../helpers/edge-context';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
process.env.APP_INSTANCE_ARN = APP;
const JANE = '0192a000-0000-7000-8000-00000000000a';
const OMAR = '0192a000-0000-7000-8000-00000000000b';
const arnOf = (id: string) => `${APP}/user/${id}`;
const pinned = (id: string) => ({ personId: id, personArn: arnOf(id), issuerId: 'deployment' });
const REDIRECT = 'https://chat.example.com/connectors/link';
const PD: RuntimeConnector = { id: 'pagerduty', vendor: 'pagerduty', capabilities: ['resolveParticipant', 'ingest'], subscribes: [], namespace: 'pagerduty', link: { redirectUri: REDIRECT, scopes: ['read'] } };
const OTHER: RuntimeConnector = { ...PD, id: 'pagerduty-eu', namespace: 'pagerduty-eu' };
const VERIFIER = 'v'.repeat(43);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');
const PD_USER = 'PJANE01';

type Call = { url: string; method: string; headers: Record<string, string>; body?: URLSearchParams };

/** An in-memory state table, Identities (with its byPerson index) and access log, and a fake vendor. */
function world(vendor: { token?: number; tokenBody?: unknown; me?: number; meBody?: unknown; unreachable?: boolean } = {}) {
  const state = new Map<string, Record<string, unknown>>();
  const ids = new Map<string, Record<string, unknown>>();
  const audit: Array<Record<string, unknown>> = [];
  const refusals: Array<Record<string, unknown>> = [];
  const calls: Call[] = [];
  let now = new Date('2026-11-24T12:00:00Z');
  const cond = (name: string) => Object.assign(new Error(name), { name });
  const doc = {
    async send(cmd: any) {
      const n = cmd.constructor.name;
      const i = cmd.input;
      const table = i.TableName === 'State' ? state : ids;
      if (n === 'PutCommand') {
        const key = table === state ? i.Item.pk : i.Item.issuerSubject;
        if (i.ConditionExpression?.startsWith('attribute_not_exists') && table.has(key)) throw cond('ConditionalCheckFailedException');
        table.set(key, { ...i.Item });
        return {};
      }
      if (n === 'DeleteCommand') {
        const key = i.Key.pk ?? i.Key.issuerSubject;
        const old = table.get(key);
        if (i.ConditionExpression === 'personArn = :me' && old?.personArn !== i.ExpressionAttributeValues[':me']) throw cond('ConditionalCheckFailedException');
        table.delete(key);
        return i.ReturnValues === 'ALL_OLD' ? { Attributes: old } : {};
      }
      if (n === 'GetCommand') return { Item: table.get(i.Key.issuerSubject) };
      if (n === 'QueryCommand') {
        // AS ITS GRANT ALLOWS: the two attributes the link compares, asked for by name, and nothing else of a row.
        if (i.Select !== 'SPECIFIC_ATTRIBUTES' || i.ProjectionExpression !== 'issuerSubject, personArn') throw cond('AccessDeniedException');
        return { Items: [...ids.values()].filter((r) => r.personArn === i.ExpressionAttributeValues[':p']).map((r) => ({ issuerSubject: r.issuerSubject, personArn: r.personArn })) };
      }
      throw new Error(`unexpected ${n}`);
    },
  };
  const json = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const deps: VendorLinkDeps = {
    doc,
    stateTable: 'State',
    identitiesTable: 'Identities',
    connectors: [PD, OTHER],
    oauthClient: async () => ({ clientId: 'client-1', clientSecret: 'secret-1' }),
    audit: async (line) => { audit.push(line); },
    refusal: async (line) => { refusals.push(line); },
    now: () => now,
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body });
      if (vendor.unreachable) throw Object.assign(new Error('timeout'), { name: 'TimeoutError' });
      if (url.endsWith('/oauth/token')) return json(vendor.token ?? 200, vendor.tokenBody ?? { access_token: 'tok-1' });
      if (url.endsWith('/users/me')) return json(vendor.me ?? 200, vendor.meBody ?? { user: { id: PD_USER, email: 'omar@example.com' } });
      if (url.endsWith('/oauth/revoke')) return json(200, {});
      throw new Error(`a call to an undeclared host: ${url}`);
    },
  };
  return { deps, state, ids, audit, refusals, calls, advance: (ms: number) => { now = new Date(now.getTime() + ms); } };
}

const stateOf = (authorizeUrl: string) => new URL(authorizeUrl).searchParams.get('state')!;
async function started(w: ReturnType<typeof world>, who = JANE, connector = 'pagerduty') {
  return stateOf((await startLink(pinned(who), connector, CHALLENGE, w.deps)).authorizeUrl);
}

describe('a person links their own account on the vendor\'s word', () => {
  it('starts at the fixed vendor host with S256, the declared redirect and a state held by its hash alone', async () => {
    const w = world();
    const { authorizeUrl, expiresAt } = await startLink(pinned(JANE), 'pagerduty', CHALLENGE, w.deps);
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe('https://identity.pagerduty.com/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      response_type: 'code', client_id: 'client-1', redirect_uri: REDIRECT, scope: 'read', code_challenge: CHALLENGE, code_challenge_method: 'S256',
    });
    const [item] = [...w.state.values()];
    expect(item).toMatchObject({ personId: JANE, connectorId: 'pagerduty', challenge: CHALLENGE });
    expect(JSON.stringify(item)).not.toContain(url.searchParams.get('state')!);
    expect(Date.parse(expiresAt) - Date.parse('2026-11-24T12:00:00Z')).toBe(LINK_STATE_TTL_SECONDS * 1000);
    expect(LINK_STATE_TTL_SECONDS).toBeLessThanOrEqual(600);
  });

  it('writes pagerduty|<the id the vendor names> for the session\'s person, records it, revokes the token, and keeps none', async () => {
    const w = world();
    const state = await started(w);
    await expect(completeLink(pinned(JANE), 'pagerduty', { code: 'code-1', state, codeVerifier: VERIFIER }, w.deps)).resolves.toEqual({ connectorId: 'pagerduty', created: true });
    expect(w.ids.get(`pagerduty|${PD_USER}`)).toMatchObject({ personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active', linkedBy: 'deployment' });
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_linked', personId: JANE, connectorId: 'pagerduty', issuer: 'pagerduty' })]);
    // FIXED HOSTS: the token exchange with the verifier and the declared redirect, "who am I" with the token, and the revocation.
    expect(w.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'POST https://identity.pagerduty.com/oauth/token', 'GET https://api.pagerduty.com/users/me', 'POST https://identity.pagerduty.com/oauth/revoke',
    ]);
    expect(Object.fromEntries(w.calls[0].body!)).toMatchObject({ grant_type: 'authorization_code', code: 'code-1', code_verifier: VERIFIER, redirect_uri: REDIRECT });
    expect(w.calls[1].headers.Authorization).toBe('Bearer tok-1');
    expect(w.calls[2].body!.get('token')).toBe('tok-1');
    // NO PERSON TOKEN, AND NO VENDOR ADDRESS, IS KEPT ANYWHERE.
    const kept = JSON.stringify([...w.ids.values(), ...w.state.values(), ...w.audit]);
    expect(kept).not.toContain('tok-1');
    expect(kept).not.toContain('omar@example.com');
    // THE STATE IS SPENT; what is left is the person's hold on the connector, which names no vendor account and lapses on its own.
    expect([...w.state.keys()].every((k) => String(k).startsWith('link-hold#pagerduty#'))).toBe(true);
    expect(JSON.stringify([...w.state.values()])).not.toMatch(/link-state#|tok-1/);
  });

  it('tells the person of a new link made through their own OAuth, as every other link path does', async () => {
    const w = world();
    const told: string[] = [];
    const deps = { ...w.deps, notifyLinked: async (p: { personId: string }, c: { id: string }) => { told.push(`${p.personId}|${c.id}`); } };
    await completeLink(pinned(JANE), 'pagerduty', { code: 'code-1', state: await started(w), codeVerifier: VERIFIER }, deps);
    expect(told).toEqual([`${JANE}|pagerduty`]);
  });

  it('a Zoom account is linked through Zoom\'s fixed hosts, its OAuth client as HTTP Basic and never in the form, and its token revoked', async () => {
    const ZOOM_USER = 'KDcuGIm1QgePTO8WbOqwIQ';
    const ZOOM: RuntimeConnector = { id: 'zoom', vendor: 'zoom', capabilities: ['resolveParticipant'], subscribes: [], namespace: 'zoom', link: { redirectUri: REDIRECT, scopes: ['user:read:user'] } };
    const w = world({ meBody: { id: ZOOM_USER, email: 'jane@example.com', first_name: 'Jane' } });
    w.deps.connectors = [ZOOM];
    const state = await started(w, JANE, 'zoom');
    await expect(completeLink(pinned(JANE), 'zoom', { code: 'code-1', state, codeVerifier: VERIFIER }, w.deps)).resolves.toEqual({ connectorId: 'zoom', created: true });
    expect(w.ids.get(`zoom|${ZOOM_USER}`)).toMatchObject({ personArn: arnOf(JANE), issuer: 'zoom', status: 'active' });
    expect(w.calls.map((c) => `${c.method} ${c.url}`)).toEqual(['POST https://zoom.us/oauth/token', 'GET https://api.zoom.us/v2/users/me', 'POST https://zoom.us/oauth/revoke']);
    const basic = `Basic ${Buffer.from('client-1:secret-1').toString('base64')}`;
    for (const c of [w.calls[0], w.calls[2]]) {
      expect(c.headers.Authorization).toBe(basic);
      expect(c.body!.has('client_secret')).toBe(false);
      expect(c.body!.has('client_id')).toBe(false);
    }
    expect(w.calls[2].body!.get('token')).toBe('tok-1');
    expect(JSON.stringify([...w.ids.values(), ...w.audit])).not.toMatch(/jane@example.com|tok-1/);
  });
});

describe('DENY: the state is single-use, short-lived, and bound to the person and the connector', () => {
  const complete = (w: ReturnType<typeof world>, who: string, state: string, connector = 'pagerduty', codeVerifier: unknown = VERIFIER) =>
    completeLink(pinned(who), connector, { code: 'code-1', state, codeVerifier }, w.deps);

  it('a reused state is refused, and the first use stands alone', async () => {
    const w = world();
    const state = await started(w);
    await complete(w, JANE, state);
    w.ids.clear();
    await expect(complete(w, JANE, state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.ids.size).toBe(0);
  });

  it('an expired state is refused, and spent', async () => {
    const w = world();
    const state = await started(w);
    w.advance(LINK_STATE_TTL_SECONDS * 1000 + 1);
    await expect(complete(w, JANE, state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.state.size).toBe(0);
    expect(w.calls).toEqual([]);
  });

  it.each([['a forged state', 'f'.repeat(43)], ['a malformed state', 'short'], ['no state', undefined]])('%s is refused before the vendor is asked', async (_l, state) => {
    const w = world();
    await started(w);
    await expect(complete(w, JANE, state as string)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.calls).toEqual([]);
  });

  it('a callback under another person\'s session is refused, recorded, and spends the state so its own person cannot be raced', async () => {
    const w = world();
    const state = await started(w, JANE);
    await expect(complete(w, OMAR, state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.refusals).toEqual([expect.objectContaining({ personId: OMAR, reason: 'state-of-another-person', code: 'LINK_STATE_REFUSED' })]);
    await expect(complete(w, JANE, state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.ids.size).toBe(0);
    expect(w.calls).toEqual([]);
  });

  it('a state started for another connector is refused', async () => {
    const w = world();
    const state = await started(w, JANE, 'pagerduty-eu');
    await expect(complete(w, JANE, state, 'pagerduty')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(w.refusals[0]).toMatchObject({ reason: 'state-of-another-connector' });
    expect(w.ids.size).toBe(0);
  });

  it.each([['a missing verifier', null], ['a wrong verifier', 'w'.repeat(43)], ['a malformed verifier', 'short']])('%s is refused before the vendor is asked', async (_l, verifier) => {
    const w = world();
    const state = await started(w);
    await expect(complete(w, JANE, state, 'pagerduty', verifier)).rejects.toMatchObject({ code: 'LINK_VERIFIER_REFUSED' });
    expect(w.calls).toEqual([]);
    expect(w.ids.size).toBe(0);
    // AND THE STATE IS SPENT: the right verifier cannot follow a wrong one.
    await expect(complete(w, JANE, state)).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
  });

  it('a start with no S256 challenge is refused', async () => {
    const w = world();
    await expect(startLink(pinned(JANE), 'pagerduty', 'plain-verifier', w.deps)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(startLink(pinned(JANE), 'pagerduty', undefined, w.deps)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(w.state.size).toBe(0);
  });
});

describe('DENY: the account is the vendor\'s answer, or nothing', () => {
  it.each([
    ['the vendor refuses the code', { token: 400 }, 'VENDOR_REFUSED'],
    ['the vendor issues no token', { tokenBody: {} }, 'VENDOR_REFUSED'],
    ['"who am I" is refused', { me: 401 }, 'VENDOR_REFUSED'],
    ['"who am I" names no account', { meBody: { user: {} } }, 'VENDOR_REFUSED'],
    ['"who am I" names an id of another shape', { meBody: { user: { id: 'jane@example.com' } } }, 'VENDOR_REFUSED'],
    ['"who am I" answers another shape', { meBody: { id: PD_USER } }, 'VENDOR_REFUSED'],
    ['the vendor cannot be reached', { unreachable: true }, 'VENDOR_UNAVAILABLE'],
  ])('%s: no row', async (_l, vendor, code) => {
    const w = world(vendor);
    const state = await started(w);
    await expect(completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps)).rejects.toMatchObject({ code });
    expect(w.ids.size).toBe(0);
    expect(w.audit).toEqual([]);
  });

  it('the refusal record says which vendor step refused, and carries no code or token', async () => {
    const w = world({ token: 400 });
    const state = await started(w);
    await completeLink(pinned(JANE), 'pagerduty', { code: 'the-auth-code', state, codeVerifier: VERIFIER }, w.deps).catch(() => null);
    expect(w.refusals.at(-1)).toMatchObject({ code: 'VENDOR_REFUSED', detail: 'the vendor refused the code (400)' });
    expect(JSON.stringify(w.refusals)).not.toContain('the-auth-code');
    expect(JSON.stringify(w.refusals)).not.toContain(VERIFIER);
  });

  it('a token that named no account is still revoked', async () => {
    const w = world({ me: 401 });
    const state = await started(w);
    await completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps).catch(() => null);
    expect(w.calls.at(-1)).toMatchObject({ url: 'https://identity.pagerduty.com/oauth/revoke' });
  });

  it('an id in the request body is never read', async () => {
    const w = world();
    const state = await started(w);
    await completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER, vendorUserId: 'PFORGED1' } as never, w.deps);
    expect([...w.ids.keys()]).toEqual([`pagerduty|${PD_USER}`]);
  });
});

describe('DENY: one account is one person', () => {
  it('an account already linked to another person is refused, and their row kept', async () => {
    const w = world();
    w.ids.set(`pagerduty|${PD_USER}`, { issuerSubject: `pagerduty|${PD_USER}`, personArn: arnOf(OMAR), issuer: 'pagerduty', status: 'active' });
    const state = await started(w);
    await expect(completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps)).rejects.toMatchObject({ code: 'ACCOUNT_ALREADY_LINKED' });
    expect(w.ids.get(`pagerduty|${PD_USER}`)?.personArn).toBe(arnOf(OMAR));
  });

  it('an offboarded account is refused', async () => {
    const w = world();
    const marker = `revoked#pagerduty#${createHash('sha256').update(PD_USER).digest('hex')}`;
    w.ids.set(marker, { issuerSubject: marker });
    const state = await started(w);
    await expect(completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps)).rejects.toMatchObject({ code: 'ACCOUNT_ALREADY_LINKED' });
  });

  it('a second account for the same person is refused until the first is unlinked', async () => {
    const w = world();
    w.ids.set('pagerduty|POLD0001', { issuerSubject: 'pagerduty|POLD0001', personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active' });
    const state = await started(w);
    await expect(completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps)).rejects.toMatchObject({ code: 'PERSON_ALREADY_LINKED' });
  });

  it('a link whose access record cannot be written is taken back and refused', async () => {
    const w = world();
    w.deps.audit = async () => { throw new Error('access log down'); };
    const state = await started(w);
    await expect(completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps)).rejects.toMatchObject({ code: 'LINK_UNAVAILABLE' });
    expect(w.ids.size).toBe(0);
  });
});

describe('DENY: only the pinned session writes, and only its own row', () => {
  const event = (method: string, path: string, ctx: Record<string, unknown>, body?: unknown, connectorId = 'pagerduty'): APIGatewayProxyEvent => ({
    httpMethod: method, resource: path, path, pathParameters: { connectorId }, headers: {}, body: body === undefined ? null : JSON.stringify(body), requestContext: ctx,
  }) as unknown as APIGatewayProxyEvent;
  const session = (id: string) => ({ authorizer: edgeContext({ claims: { sub: `subject-of-${id}`, token_use: 'id' }, personId: id }) });

  it.each([
    ['no session', {}],
    ['a console session', { identity: { userArn: `arn:aws:sts::111122223333:assumed-role/agent-echelon-admin-console/console-${JANE}` } }],
    ['an IAM principal', { identity: { userArn: 'arn:aws:iam::111122223333:role/some-service' } }],
  ])('%s is refused at every route, and nothing is written', async (_l, ctx) => {
    const w = world();
    for (const [m, p, b] of [['GET', '/connectors/links'], ['POST', '/connectors/{connectorId}/link', { codeChallenge: CHALLENGE, personId: JANE }], ['POST', '/connectors/{connectorId}/link/callback', { code: 'c', state: 'x'.repeat(43), codeVerifier: VERIFIER }], ['DELETE', '/connectors/{connectorId}/link']] as const) {
      expect((await handleLinkRoute(event(m, p, ctx, b), w.deps)).statusCode).toBe(401);
    }
    expect(w.state.size + w.ids.size + w.audit.length).toBe(0);
  });

  it('the whole flow through the routes links the session\'s person, whoever the body names', async () => {
    const w = world();
    const start = await handleLinkRoute(event('POST', '/connectors/{connectorId}/link', session(JANE), { codeChallenge: CHALLENGE, personId: OMAR }), w.deps);
    expect(start.statusCode).toBe(200);
    const state = stateOf(JSON.parse(start.body).authorizeUrl);
    // ANOTHER PERSON'S SESSION, WITH THE STOLEN STATE AND VERIFIER: refused.
    expect((await handleLinkRoute(event('POST', '/connectors/{connectorId}/link/callback', session(OMAR), { code: 'c', state, codeVerifier: VERIFIER }), w.deps)).statusCode).toBe(400);
    expect(w.ids.size).toBe(0);
    const again = stateOf(JSON.parse((await handleLinkRoute(event('POST', '/connectors/{connectorId}/link', session(JANE), { codeChallenge: CHALLENGE }), w.deps)).body).authorizeUrl);
    const done = await handleLinkRoute(event('POST', '/connectors/{connectorId}/link/callback', session(JANE), { code: 'c', state: again, codeVerifier: VERIFIER, personId: OMAR }), w.deps);
    expect(done.statusCode).toBe(200);
    expect(w.ids.get(`pagerduty|${PD_USER}`)?.personArn).toBe(arnOf(JANE));
    const links = await handleLinkRoute(event('GET', '/connectors/links', session(JANE)), w.deps);
    expect(JSON.parse(links.body)).toEqual({ connectors: [{ connectorId: 'pagerduty', vendor: 'pagerduty', linked: true }, { connectorId: 'pagerduty-eu', vendor: 'pagerduty', linked: false }] });
    expect(links.body).not.toContain(PD_USER);
  });

  it('a connector that declares no link is unknown', async () => {
    const w = world();
    w.deps.connectors = [{ ...PD, link: undefined }];
    expect((await handleLinkRoute(event('POST', '/connectors/{connectorId}/link', session(JANE), { codeChallenge: CHALLENGE }), w.deps)).statusCode).toBe(404);
    // A NAMESPACE THAT IS AN ISSUER'S: never linked into.
    w.deps.connectors = [{ ...PD, namespace: 'deployment' }];
    expect((await handleLinkRoute(event('POST', '/connectors/{connectorId}/link', session(JANE), { codeChallenge: CHALLENGE }), w.deps)).statusCode).toBe(404);
  });

  it('an unlink removes the caller\'s own row and records it; another person\'s is never touched', async () => {
    const w = world();
    w.ids.set('pagerduty|PJANE01', { issuerSubject: 'pagerduty|PJANE01', personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active' });
    w.ids.set('pagerduty|POMAR01', { issuerSubject: 'pagerduty|POMAR01', personArn: arnOf(OMAR), issuer: 'pagerduty', status: 'active' });
    w.ids.set('deployment|jane-sub', { issuerSubject: 'deployment|jane-sub', personArn: arnOf(JANE), issuer: 'deployment', status: 'active' });
    expect((await handleLinkRoute(event('DELETE', '/connectors/{connectorId}/link', session(OMAR), { personId: JANE, vendorUserId: 'PJANE01' }), w.deps)).statusCode).toBe(204);
    expect([...w.ids.keys()].sort()).toEqual(['deployment|jane-sub', 'pagerduty|PJANE01']);
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_unlinked', personId: OMAR, connectorId: 'pagerduty' })]);
    // A sign-in row is never an unlink's to remove.
    await unlink(pinned(JANE), 'pagerduty', w.deps);
    expect([...w.ids.keys()]).toEqual(['deployment|jane-sub']);
  });

  it('an unlink whose row came to name someone else between the read and the delete keeps it', async () => {
    const w = world();
    w.ids.set('pagerduty|PJANE01', { issuerSubject: 'pagerduty|PJANE01', personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active' });
    const send = w.deps.doc.send.bind(w.deps.doc);
    w.deps.doc = { send: async (cmd: any) => {
      if (cmd.constructor.name === 'DeleteCommand') w.ids.set('pagerduty|PJANE01', { ...w.ids.get('pagerduty|PJANE01'), personArn: arnOf(OMAR) });
      return send(cmd);
    } };
    expect(await unlink(pinned(JANE), 'pagerduty', w.deps)).toBe(0);
    expect(w.ids.get('pagerduty|PJANE01')?.personArn).toBe(arnOf(OMAR));
    expect(w.audit).toEqual([]);
  });
});

describe('an unlinked vendor user is refused and counted; a linked one is their person', () => {
  it('the receiver names through the rows the link writes, and counts the unresolved', async () => {
    const w = world();
    const state = await started(w);
    await completeLink(pinned(JANE), 'pagerduty', { code: 'c', state, codeVerifier: VERIFIER }, w.deps);
    const resolve = async (ns: string, subject: string) => (w.ids.get(`${ns}|${subject}`)?.personArn as string | undefined) ?? null;
    const directory = { accountState: async () => 'active' as const, clearanceOf: async () => ({ state: 'held' as const, token: 'premium', held: ['premium'], groups: [], admin: false }) };
    const out = await resolveParticipants(PD, [{ role: 'assignee', subject: PD_USER }, { role: 'assignee', subject: 'PNOBODY1' }], 'premium', { resolve, directory: directory as never });
    expect(out[0]).toMatchObject({ state: expect.not.stringMatching(/^unresolved$/), personArn: arnOf(JANE) });
    expect(out[1]).toEqual({ role: 'assignee', state: 'unresolved' });
    // THE RECEIVER'S COUNT is of exactly these outcomes, written with its record.
    const ingest = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'connector-ingest.ts'), 'utf8');
    expect(ingest).toContain("const unlinked = outcomes.filter((o) => o.state === 'unresolved').length;");
    expect(out.filter((o) => o.state === 'unresolved')).toHaveLength(1);
  });
});

// ── THE STACK AND THE REGISTRY ─────────────────────────────────────────────────────────────────

const PD_SOURCE = 'aws.partner/pagerduty.com/example-oncall';
const LINKED = { id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'standard', eventSource: PD_SOURCE, link: { redirectUri: REDIRECT } };
function synth(linking: RuntimeConnector[]) {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [] } });
  const stack = new IdentityStack(app, 'Identity', { env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, linkingConnectors: linking });
  return { stack, res: Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }> };
}
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown; Condition?: any };
const actions = (s: Statement) => [s.Action].flat();
const statementsOf = (res: Record<string, { Type: string; Properties: any }>) => {
  const roleId = Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith('VendorAccountLinkRole'))!;
  const inline = (res[roleId].Properties.Policies as any[]).flatMap((p) => p.PolicyDocument.Statement);
  const attached = Object.values(res).filter((r) => r.Type === 'AWS::IAM::Policy' && (r.Properties.Roles ?? []).some((x: any) => x?.Ref === roleId)).flatMap((r) => r.Properties.PolicyDocument.Statement);
  return { roleId, statements: [...inline, ...attached] as Statement[] };
};

describe('the link is a layer of the connectors that link: its routes, state and bounded role exist only where one is declared', () => {
  const { stack, res } = synth([PD]);
  const { roleId, statements } = statementsOf(res);
  const boundary = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::ManagedPolicy' && id.startsWith('VendorAccountLinkBoundary'))!;

  it('serves the four routes on PersonApi, and the role carries its own boundary', () => {
    expect(stack.routes.filter((r) => r.path.includes('/link')).map((r) => `${r.api} ${r.method} ${r.path}`).sort()).toEqual([
      'person DELETE /connectors/{connectorId}/link', 'person GET /connectors/links', 'person POST /connectors/{connectorId}/link', 'person POST /connectors/{connectorId}/link/callback',
    ]);
    expect(JSON.stringify(res[roleId].Properties.PermissionsBoundary)).toContain(boundary[0]);
  });

  it('the role writes Identities under the linking connectors\' own namespace alone, and nothing it writes is another key', () => {
    const writes = statements.filter((s) => JSON.stringify(s.Resource).includes('IdentitiesTable') && actions(s).some((a) => /Put|Delete|Update|Batch/.test(a)));
    expect(writes).toHaveLength(1);
    expect(actions(writes[0]).sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:PutItem']);
    expect(writes[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['pagerduty|*'] }, Null: { 'dynamodb:LeadingKeys': 'false' } });
    const reads = statements.find((s) => s.Sid === 'ReadALinkedAccountRowAndItsMarker')!;
    expect(reads.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['pagerduty|*', 'revoked#pagerduty#*']);
    expect(statements.flatMap(actions).filter((a) => a.startsWith('chime:') || a.startsWith('kms:') || a === 'events:PutEvents')).toEqual([]);
    expect(JSON.stringify(statements.find((s) => s.Sid === 'ItsConnectorsOAuthClients')!.Resource)).toContain('/connector/pagerduty/oauth-client');
  });

  it('DENY: its query of a person\'s rows by the `byPerson` index reads the row\'s key and person alone', () => {
    const query = statements.find((s) => s.Sid === 'ReadThePersonsOwnRows')!;
    expect(actions(query)).toEqual(['dynamodb:Query']);
    expect(query.Condition).toEqual({
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['issuerSubject', 'personArn'] },
    });
  });

  it('its boundary denies every write to a sign-in\'s row or a marker, a write with no key, and every secret but the connectors\'', () => {
    const b = boundary[1].Properties.PolicyDocument.Statement as Statement[];
    const sid = (s: string) => b.find((x) => x.Sid === s)!;
    const signIns = sid('BoundaryNeverWritesASignIn');
    expect(signIns.Effect).toBe('Deny');
    expect(signIns.Condition['ForAnyValue:StringLike']['dynamodb:LeadingKeys']).toEqual(expect.arrayContaining(['deployment|*', 'revoked#*']));
    expect(sid('BoundaryNoIdentitiesWriteWithoutAKey')).toMatchObject({ Effect: 'Deny', Condition: { Null: { 'dynamodb:LeadingKeys': 'true' } } });
    expect(sid('BoundaryOnlyTheConnectorsSecrets').Effect).toBe('Deny');
    expect(actions(sid('BoundaryTheServicesTheLinkUses')).filter((a) => /^(chime|kms|lambda|events):/.test(a))).toEqual([]);
  });

  it('the state table expires its items', () => {
    const table = Object.entries(res).find(([id, r]) => r.Type === 'AWS::DynamoDB::Table' && id.startsWith('VendorAccountLinkLinkStateTable'))!;
    expect(table[1].Properties.TimeToLiveSpecification).toEqual({ AttributeName: 'ttl', Enabled: true });
  });

  it('DENY: with no linking connector there is no link route, state table, function or role, and the handler refuses every link', async () => {
    const { stack: plain, res: none } = synth([]);
    expect(plain.routes.filter((r) => r.path.includes('/connectors'))).toEqual([]);
    expect(plain.vendorAccountLink).toBeUndefined();
    expect(Object.keys(none).filter((id) => id.startsWith('VendorAccountLink'))).toEqual([]);
    expect(Object.values(none).some((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties.Environment ?? {}).includes('LINK_STATE_TABLE'))).toBe(false);
    // AND AT RUNTIME, the handler given no linkable connector refuses every request but the empty list.
    const w = world();
    w.deps.connectors = [];
    const ev = (method: string, p: string, body?: unknown) => ({ httpMethod: method, resource: p, path: p, pathParameters: { connectorId: 'pagerduty' }, headers: {}, body: body === undefined ? null : JSON.stringify(body),
      requestContext: { authorizer: edgeContext({ claims: { sub: `subject-of-${JANE}`, token_use: 'id' }, personId: JANE }) } }) as unknown as APIGatewayProxyEvent;
    expect((await handleLinkRoute(ev('POST', '/connectors/{connectorId}/link', { codeChallenge: CHALLENGE }), w.deps)).statusCode).toBe(404);
    expect((await handleLinkRoute(ev('POST', '/connectors/{connectorId}/link/callback', { code: 'c', state: 'x'.repeat(43), codeVerifier: VERIFIER }), w.deps)).statusCode).toBe(404);
    expect((await handleLinkRoute(ev('DELETE', '/connectors/{connectorId}/link'), w.deps)).statusCode).toBe(404);
    expect(JSON.parse((await handleLinkRoute(ev('GET', '/connectors/links'), w.deps)).body)).toEqual({ connectors: [] });
    expect(w.state.size + w.ids.size + w.calls.length).toBe(0);
  });
});

describe('the registry refuses a link it cannot honor', () => {
  const ctx = { issuers: [{ id: 'deployment', classifications: ['standard'] }], isConversational: () => true, grantsFor: (c: string) => [c] };
  const errs = (entry: Record<string, unknown>) => connectorErrors([entry], ctx, ['connectors']);
  it.each([
    ['a vendor with no link', { id: 'crm', vendor: 'salesforce', link: { redirectUri: REDIRECT } }, /declares no link/],
    ['a personIssuer, whose sign-in already names the account', { ...LINKED, personIssuer: 'deployment' }, /takes no personIssuer/],
    ['a redirect that is not https', { ...LINKED, link: { redirectUri: 'http://chat.example.com/connectors/link' } }, /neither https/],
    ['a redirect with a query', { ...LINKED, link: { redirectUri: `${REDIRECT}?next=x` } }, /query or a fragment/],
    ['no redirect', { ...LINKED, link: {} }, /names its redirectUri/],
    ['an unknown field', { ...LINKED, link: { redirectUri: REDIRECT, authorizeUrl: 'https://evil.example.com' } }, /"link.authorizeUrl" is not a link field/],
  ])('%s', (_l, entry, why) => {
    expect(errs(entry).join('\n')).toMatch(why);
  });
  it('accepts the declared redirect', () => {
    expect(errs(LINKED)).toEqual([]);
  });
});
