/**
 * A VENDOR ACCOUNT IS LINKED BY THE IDENTITY PROVIDER'S ASSIGNMENT ALONE (SPEC-CONNECTORS, "Linking from the identity provider's
 * assignment"; tenets D1, D3, D6, D14).
 *
 * Against an in-memory `Identities` (with its `byPerson` index), access log and admin notices, and a fake Okta org reached through the
 * real Okta adapter, signed with a real private key:
 *
 *  - an assignment links the account its declared field names to the person the issuer's own row names, through `writeLink`, with
 *    `via: idp-provisioning`, its access record and the `account-linked` email; a repeat writes nothing and tells nobody again;
 *  - an unassignment, and a user deactivated, suspended or deleted, remove every row the person holds at that connector, proof-made
 *    ones included, each recorded; a state that is neither changes nothing;
 *  - DENY: a forged event (its payload names a user or an app the API does not confirm, or carries an account id of its own) links
 *    nothing; an event of another source or `detail-type` changes nothing; an API answer about another user is refused;
 *  - DENY: an account linked to another person, by proof or by the provider, and a person holding another account by proof, are a
 *    conflict: nothing written, recorded, and an `idp-link-conflict` notice; only the operator's override lets the provider win;
 *  - DENY: an undeclared app is never read; a connector that does not declare the app is not provisioned; an unlinked user (no row, a
 *    `pending` row) is skipped with nothing written and the provider never asked; an offboarded account is refused;
 *  - the operator's catch-up reads the current assignments and removes a link whose assignment went with no event;
 *  - the Okta adapter's credential is a private-key JWT for the read-only scopes, its ids are checked before a URL is built, and it
 *    follows a next page on its own origin alone;
 *  - synth refuses each malformed declaration, and composing two fragments keeps one issuer's provisioning.
 */
import { createVerify, generateKeyPairSync } from 'crypto';
import { callerArnFromSts, callerProofHeaders, handleLinkerInput, IDP_VIA, MAX_OVERRIDES, OVERRIDE_DIGEST_HEADER, overrideDigest, spendCallerProof, SPENT_PROOF_FAMILY, UNCLEAR_PERSON_NOTICES, unlinkDigest, type LinkerDeps } from '../../lambda/src/lib/idp-account-linker';
import { shippedAdminNoticeText } from '../../lambda/src/lib/admin-notice-templates';
import { readFileSync } from 'fs';
import { join } from 'path';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';
import { createHash } from 'crypto';
import { oktaAdapter, forgetOktaTokens, OKTA_SCOPES } from '../../lambda/src/lib/idp-provisioning/okta';
import { IDP_ADAPTERS } from '../../lambda/src/lib/idp-provisioning/registry';
import { revokedMarkerKey } from '../../lambda/src/lib/person-identity';
import { accountProvisioningErrors, provisionedByErrors, runtimeIdpProvisioning, idpProvisioningEventPattern, type RuntimeIdpProvisioning } from '../../lib/config/idp-provisioning';
import { connectorErrors, type RuntimeConnector } from '../../lib/config/connectors';
import { issuerErrors } from '../../lib/config/issuers';
import { defaultProfileRegistry } from '../../lib/profile-registry';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { composeDeployConfig } = require('../../scripts/lib/deploy-config-compose.cjs');

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const JANE = '0192a000-0000-7000-8000-00000000000a';
const OMAR = '0192a000-0000-7000-8000-00000000000b';
const arnOf = (id: string) => `${APP}/user/${id}`;
const ORIGIN = 'https://example.okta.com';
const SOURCE = 'aws.partner/okta.com/example/ae-account-provisioning';
const JANE_OKTA = '00uJANE0000000000a';
const OMAR_OKTA = '00uOMAR0000000000b';
const NEW_OKTA = '00uNEW00000000000c';
const PD_APP = '0oaPAGERDUTY00000001';
const ZOOM_APP = '0oaZOOM000000000001';
const SLACK_APP = '0oaSLACK00000000001';
const UNDECLARED_APP = '0oaOTHER00000000001';

const PD: RuntimeConnector = { id: 'pagerduty', vendor: 'pagerduty', capabilities: ['resolveParticipant'], subscribes: [], namespace: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP } };
const ZOOM: RuntimeConnector = { id: 'zoom', vendor: 'zoom', capabilities: ['resolveParticipant'], subscribes: [], namespace: 'zoom', provisionedBy: { issuer: 'okta', app: ZOOM_APP } };
const SLACK: RuntimeConnector = {
  id: 'slack', vendor: 'slack', capabilities: [], subscribes: [], namespace: 'slack',
  slack: { classification: 'premium', teamIds: ['T0WORK'], appIds: ['A0OPS'] }, provisionedBy: { issuer: 'okta', app: SLACK_APP, teamId: 'T0WORK' },
};
const PROVISIONING: RuntimeIdpProvisioning[] = runtimeIdpProvisioning(
  [{ id: 'okta', accountProvisioning: { adapter: 'okta', eventSource: SOURCE, apiOrigin: ORIGIN } }, { id: 'deployment' }],
  [PD, ZOOM, SLACK],
);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PRIVATE_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

type OktaUser = { status: string };
type OktaAppUser = { status: string; externalId?: string };

/** An in-memory deployment and a fake Okta org, reached only through the Okta adapter. */
function world(opts: { tokenType?: string } = {}) {
  forgetOktaTokens();
  const ids = new Map<string, Record<string, unknown>>();
  const audit: Array<Record<string, unknown>> = [];
  const refusals: Array<Record<string, unknown>> = [];
  const notices: Array<{ messageType: string; words?: { values: Record<string, unknown> } }> = [];
  const mails: string[] = [];
  const unlinkedSurface: string[] = [];
  const calls: Array<{ url: string; method: string; body?: URLSearchParams; headers: Record<string, string> }> = [];
  const users = new Map<string, OktaUser>([[JANE_OKTA, { status: 'ACTIVE' }], [OMAR_OKTA, { status: 'ACTIVE' }], [NEW_OKTA, { status: 'ACTIVE' }]]);
  const assigned = new Map<string, Map<string, OktaAppUser>>([[PD_APP, new Map()], [ZOOM_APP, new Map()], [SLACK_APP, new Map()]]);
  const pages: { next?: string } = {};
  // THE ORG'S APPS, by id and status, and a switch that answers every API read 403 (a scope or role the API client lacks).
  const apps = new Map<string, string>([[PD_APP, 'ACTIVE'], [ZOOM_APP, 'ACTIVE'], [SLACK_APP, 'ACTIVE']]);
  const forbid = { on: false };
  // THE API CLIENT'S REACH OVER USERS, as `GET /api/v1/users?limit=1` shows it: refused, or listing these users (default: the first).
  const reach: { forbid: boolean; listed?: string[] } = { forbid: false };
  const cond = (name: string) => Object.assign(new Error(name), { name });
  const namespacesQueried: string[] = [];
  const spent = new Set<string>();
  const holds = new Map<string, number>();
  // THE `byPerson` INDEX MAY LAG: with `stale` on, a row deleted from the table is still listed there.
  const index = { stale: false, ghosts: new Map<string, Record<string, unknown>>() };
  // AN APP WHOSE LISTING IS REFUSED (403) WHILE EACH USER'S OWN RECORD IS STILL READABLE; A USER WHOSE READS FAIL (Okta 500); A LISTING
  // PAGE THAT DOES NOT PARSE.
  const faults = { listingForbidden: new Set<string>(), failingUsers: new Set<string>(), brokenPage: false };
  const doc = {
    async send(cmd: any) {
      const n = cmd.constructor.name;
      const i = cmd.input;
      // THE LINK STATE TABLE'S HOLDS, as `claimLinkHold` writes them: a put while none stands, or one that expired.
      if (i.TableName === 'LinkState') {
        if (n !== 'PutCommand' || !String(i.Item.pk).startsWith('link-hold#')) throw new Error(`unexpected ${n} on the link state`);
        const held = holds.get(i.Item.pk);
        if (held !== undefined && held > i.ExpressionAttributeValues[':now']) throw cond('ConditionalCheckFailedException');
        holds.set(i.Item.pk, i.Item.expiresAt);
        return {};
      }
      if (i.TableName !== 'Identities') throw new Error(`unexpected table ${i.TableName}`);
      if (n === 'GetCommand') return { Item: ids.get(i.Key.issuerSubject) };
      if (n === 'PutCommand') {
        if (i.ConditionExpression?.startsWith('attribute_not_exists') && ids.has(i.Item.issuerSubject)) throw cond('ConditionalCheckFailedException');
        ids.set(i.Item.issuerSubject, { ...i.Item });
        return {};
      }
      if (n === 'DeleteCommand') {
        if (i.ConditionExpression === 'personArn = :me' && ids.get(i.Key.issuerSubject)?.personArn !== i.ExpressionAttributeValues[':me']) throw cond('ConditionalCheckFailedException');
        if (index.stale) index.ghosts.set(i.Key.issuerSubject, ids.get(i.Key.issuerSubject)!);
        ids.delete(i.Key.issuerSubject);
        return {};
      }
      // AS THE ROLE'S GRANT ALLOWS: a Query of `byPerson`, or of `byIssuer` for a provisioned connector's namespace, the key and the
      // person alone, asked for by name. A Scan is refused, as the boundary refuses it.
      if (n === 'ScanCommand') throw cond('AccessDeniedException');
      if (n === 'QueryCommand') {
        if (i.Select !== 'SPECIFIC_ATTRIBUTES' || i.ProjectionExpression !== 'issuerSubject, personArn') throw cond('AccessDeniedException');
        if (i.IndexName === 'byIssuer') {
          namespacesQueried.push(i.ExpressionAttributeValues[':ns']);
          if (i.KeyConditionExpression !== 'issuer = :ns' || !['pagerduty', 'slack', 'zoom'].includes(i.ExpressionAttributeValues[':ns'])) throw cond('AccessDeniedException');
        } else if (i.IndexName !== 'byPerson') throw cond('AccessDeniedException');
        const listed = i.IndexName === 'byPerson' ? [...ids.values(), ...index.ghosts.values()] : [...ids.values()];
        const rows = listed.filter((r) => (i.IndexName === 'byPerson' ? r.personArn === i.ExpressionAttributeValues[':p'] : r.issuer === i.ExpressionAttributeValues[':ns']));
        return { Items: rows.map((r) => ({ issuerSubject: r.issuerSubject, personArn: r.personArn })) };
      }
      throw new Error(`unexpected ${n}`);
    },
  };
  const json = (status: number, body: unknown, link?: string) => ({ ok: status >= 200 && status < 300, status, json: async () => body, headers: { get: (h: string) => (h === 'link' ? link ?? null : null) } });
  const fetch = async (url: string, init: { method: string; body?: URLSearchParams; headers: Record<string, string>; redirect?: string }) => {
    calls.push({ url, method: init.method, body: init.body, headers: init.headers });
    if (init.redirect !== 'error') throw new Error('a redirect would be followed');
    const u = new URL(url);
    if (u.origin !== ORIGIN) throw new Error(`a call to an undeclared host: ${url}`);
    if (u.pathname === '/oauth2/v1/token') return json(200, { access_token: 'okta-token', token_type: opts.tokenType ?? 'Bearer', expires_in: 3600 });
    if (init.headers.Authorization !== 'Bearer okta-token') return json(401, {});
    if (forbid.on) return json(403, { errorCode: 'E0000006' });
    if ([...faults.failingUsers].some((id) => u.pathname.endsWith(`/users/${id}`))) return json(500, {});
    if (u.pathname === '/api/v1/users') return reach.forbid ? json(403, { errorCode: 'E0000006' }) : json(200, (reach.listed ?? [...users.keys()].slice(0, 1)).map((id) => ({ id })));
    let m = /^\/api\/v1\/apps\/([^/]+)$/.exec(u.pathname);
    if (m) return apps.has(m[1]) ? json(200, { id: m[1], status: apps.get(m[1]) }) : json(404, { errorCode: 'E0000007' });
    m = /^\/api\/v1\/users\/([^/]+)$/.exec(u.pathname);
    if (m) return users.has(m[1]) ? json(200, { id: m[1], ...users.get(m[1]) }) : json(404, {});
    m = /^\/api\/v1\/apps\/([^/]+)\/users\/([^/]+)$/.exec(u.pathname);
    if (m) {
      const a = apps.has(m[1]) ? assigned.get(m[1])?.get(m[2]) : undefined;
      return a ? json(200, { id: m[2], ...a }) : json(404, { errorCode: 'E0000007' });
    }
    m = /^\/api\/v1\/apps\/([^/]+)\/users$/.exec(u.pathname);
    if (m) {
      if (!apps.has(m[1])) return json(404, { errorCode: 'E0000007' });
      if (faults.listingForbidden.has(m[1])) return json(403, { errorCode: 'E0000006' });
      // EACH LISTED APP USER CARRIES ITS STATUS AND EXTERNAL ID, as Okta's listing does.
      const all = [...(assigned.get(m[1]) ?? new Map()).entries()].map(([id, a]) => ({ id, ...a }));
      if (!u.searchParams.get('after')) {
        const first = json(200, all.slice(0, 1), all.length > 1 ? `<${pages.next ?? `${ORIGIN}/api/v1/apps/${m[1]}/users?after=1&limit=200`}>; rel="next"` : undefined);
        return faults.brokenPage ? { ...first, json: async () => { throw new SyntaxError('Unexpected end of JSON input'); } } : first;
      }
      return json(200, all.slice(1));
    }
    throw new Error(`an unexpected Okta call: ${url}`);
  };
  const deps: LinkerDeps = {
    doc,
    identitiesTable: 'Identities',
    provisioning: PROVISIONING,
    connectors: [PD, ZOOM, SLACK],
    adapters: IDP_ADAPTERS,
    api: () => ({
      fetch: fetch as never,
      secret: async () => ({ clientId: '0oaSERVICEAPP0000001', privateKey: PRIVATE_PEM, keyId: 'kid-1' }),
      now: () => new Date('2026-11-25T12:00:00Z'),
      random: (n) => Buffer.alloc(n, 7),
    }),
    audit: async (line) => { audit.push(line); },
    refusal: async (line) => { refusals.push(line); },
    notice: async (n) => { notices.push(n as never); return true; },
    // STS, AS THE TEST STANDS IT IN: a proof names who signed it and the digest it was signed over; STS answers that signer for that digest.
    callerArn: async (proof, digest) => {
      const p = proof as { signedBy?: string; digest?: string } | undefined;
      return p?.signedBy && p.digest === digest ? p.signedBy : null;
    },
    // EACH PROOF SPENT ONCE, as the access log's conditional put spends it.
    spendProof: async (proof) => {
      const k = JSON.stringify(proof);
      if (spent.has(k)) return false;
      spent.add(k);
      return true;
    },
    appInstanceArn: APP,
    notifyLinked: async (person, connector) => { mails.push(`${person.personId}:${connector.id}`); },
    onUnlinked: async (_person, connector, subject) => { unlinkedSurface.push(`${connector.id}:${subject}`); },
    now: () => new Date('2026-11-25T12:00:00Z'),
  };
  const person = (oktaId: string, personId: string, status = 'active') => ids.set(`okta|${oktaId}`, { issuerSubject: `okta|${oktaId}`, personArn: arnOf(personId), issuer: 'okta', status, createdAt: 'x' });
  person(JANE_OKTA, JANE);
  person(OMAR_OKTA, OMAR);
  const proofLink = (connector: string, account: string, personId: string) => ids.set(`${connector}|${account}`, { issuerSubject: `${connector}|${account}`, personArn: arnOf(personId), issuer: connector, status: 'active', createdAt: 'x', linkedBy: 'okta' });
  return { deps, holds, apps, forbid, reach, ids, index, faults, namespacesQueried, audit, refusals, notices, mails, unlinkedSurface, calls, users, assigned, pages, person, proofLink };
}

const event = (eventType: string, targets: Array<{ type: string; id: string }>, extra: Record<string, unknown> = {}) => ({
  version: '0', id: 'e-1', source: SOURCE, 'detail-type': 'SystemLog', account: '111122223333', region: 'us-east-1',
  detail: { uuid: 'u-1', published: '2026-11-25T12:00:00Z', eventType, actor: { id: '00uADMIN0000000001', type: 'User' }, target: targets, outcome: { result: 'SUCCESS' }, ...extra },
});
const assign = (user: string, app: string) => event('application.user_membership.add', [{ type: 'User', id: user }, { type: 'AppInstance', id: app }]);
const unassign = (user: string, app: string) => event('application.user_membership.remove', [{ type: 'User', id: user }, { type: 'AppInstance', id: app }]);
const lifecycle = (type: string, user: string) => event(type, [{ type: 'User', id: user }]);
const apiCalls = (w: ReturnType<typeof world>) => w.calls.filter((c) => c.url.includes('/api/v1/'));

describe('an assignment links the account to the person the issuer names, and nothing else does', () => {
  it('links the declared field\'s account through writeLink, recorded and told, and a repeat writes nothing', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    const out = await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps);
    expect(out.map((o) => o.result)).toEqual(['linked']);
    expect(w.ids.get('pagerduty|PJANE01')).toMatchObject({ personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active', via: IDP_VIA, provisionedFrom: `okta#${PD_APP}`, linkedBy: 'okta' });
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_linked', personId: JANE, connectorId: 'pagerduty', via: IDP_VIA, actorArn: 'idp:okta', idpApp: PD_APP })]);
    expect(w.mails).toEqual([`${JANE}:pagerduty`]);
    // THE PROVIDER'S OWN RECORD WAS READ, the user and the assignment, on the declared origin.
    expect(apiCalls(w).map((c) => new URL(c.url).pathname)).toEqual([`/api/v1/users/${JANE_OKTA}`, `/api/v1/apps/${PD_APP}/users/${JANE_OKTA}`]);
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['already-linked']);
    expect(w.audit).toHaveLength(1);
    expect(w.mails).toHaveLength(1);
  });

  it('writes a Slack account under its declared workspace, and its removal takes it out of the bound channels', async () => {
    const w = world();
    w.assigned.get(SLACK_APP)!.set(JANE_OKTA, { status: 'PROVISIONED', externalId: 'U0JANE' });
    expect((await handleLinkerInput(assign(JANE_OKTA, SLACK_APP), w.deps)).map((o) => o.result)).toEqual(['linked']);
    expect(w.ids.get('slack|T0WORK:U0JANE')?.personArn).toBe(arnOf(JANE));
    w.assigned.get(SLACK_APP)!.delete(JANE_OKTA);
    expect((await handleLinkerInput(unassign(JANE_OKTA, SLACK_APP), w.deps)).map((o) => o.result)).toEqual(['unlinked']);
    expect(w.ids.has('slack|T0WORK:U0JANE')).toBe(false);
    expect(w.unlinkedSurface).toEqual(['slack:T0WORK:U0JANE']);
  });

  it('changes nothing while the account is not yet provisioned at the vendor, or its id is not of the vendor\'s shape', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['no-account-id']);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'jane@example.com' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['no-account-id']);
    expect([...w.ids.keys()].filter((k) => k.startsWith('pagerduty|'))).toEqual([]);
  });
});

describe('an unassignment, a deactivation, a suspension and a deletion remove the links', () => {
  it('an unassignment removes every row the person holds at that connector, a proof-made one included, each recorded', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    const out = await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps);
    expect(out).toEqual([expect.objectContaining({ result: 'unlinked', removed: 1, reason: 'assignment-absent' })]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_unlinked', personId: JANE, connectorId: 'pagerduty', via: IDP_VIA })]);
  });

  it.each([
    ['user.lifecycle.deactivate', 'DEPROVISIONED', 'user-inactive'],
    ['user.lifecycle.suspend', 'SUSPENDED', 'user-inactive'],
  ])('%s removes the person\'s rows at every connector the issuer provisions', async (type, status, reason) => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.proofLink('zoom', 'zoomJane00000000001', JANE);
    w.proofLink('pagerduty', 'POMAR01', OMAR);
    if (status) w.users.set(JANE_OKTA, { status }); else w.users.delete(JANE_OKTA);
    const out = await handleLinkerInput(lifecycle(type, JANE_OKTA), w.deps);
    expect(out.filter((o) => o.result === 'unlinked').map((o) => [o.connectorId, o.reason])).toEqual([['pagerduty', reason], ['zoom', reason]]);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual(['pagerduty|POMAR01']);
  });

  it('an unassignment is confirmed before it unlinks: the app and the user are each read, then the assignment\'s not-found stands', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps);
    expect(apiCalls(w).map((c) => new URL(c.url).pathname)).toEqual([
      `/api/v1/users/${JANE_OKTA}`, `/api/v1/apps/${PD_APP}/users/${JANE_OKTA}`, `/api/v1/apps/${PD_APP}`, `/api/v1/users/${JANE_OKTA}`,
    ]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
  });

  it.each([
    ['a wrong app id (Okta has no such app)', (w: ReturnType<typeof world>) => { w.apps.delete(PD_APP); }, 'app-not-found'],
    ['a deleted app', (w: ReturnType<typeof world>) => { w.apps.delete(PD_APP); w.assigned.get(PD_APP)!.clear(); }, 'app-not-found'],
    ['a deactivated app', (w: ReturnType<typeof world>) => { w.apps.set(PD_APP, 'INACTIVE'); }, 'app-inactive'],
    ['an API client whose scope or role is too narrow (403)', (w: ReturnType<typeof world>) => { w.forbid.on = true; }, 'forbidden'],
    ['a user outside the API client\'s reach (404 on the user, and the reach not confirmed)', (w: ReturnType<typeof world>) => { w.users.delete(JANE_OKTA); w.reach.listed = []; }, 'user-not-found'],
  ])('DENY: %s unlinks nothing, a proof-made link included, and the admins are told', async (label, set, reason) => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    set(w);
    expect(await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps)).toEqual([expect.objectContaining({ connectorId: 'pagerduty', result: 'unchanged', reason: `unclear-${reason}` })]);
    expect(w.ids.get('pagerduty|PJANE01')?.personArn).toBe(arnOf(JANE));
    expect(w.audit.filter((a) => a._auditEvent === 'vendor_account_unlinked')).toEqual([]);
    // WHERE IT IS THE USER THAT COULD NOT BE READ CLEARLY, the person is named by id, with the command that unlinks them.
    const userOrigin = reason === 'forbidden' || label.startsWith('a user');
    expect(w.notices).toEqual([expect.objectContaining({
      messageType: 'idp-answer-unclear',
      words: userOrigin ? { name: 'idp-answer-unclear', values: { issuer: 'okta', connector: 'pagerduty', reason, person: JANE }, form: 'person' } : { name: 'idp-answer-unclear', values: { issuer: 'okta', connector: 'pagerduty', reason } },
    })]);
  });

  it('a user deleted at the provider is gone once the app and the API client\'s reach over users are confirmed: unlinked at every provisioned connector, each recorded', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.proofLink('zoom', 'zoomJane00000000001', JANE);
    w.proofLink('pagerduty', 'POMAR01', OMAR);
    w.users.delete(JANE_OKTA);
    const out = await handleLinkerInput(lifecycle('user.lifecycle.delete.completed', JANE_OKTA), w.deps);
    expect(out.filter((o) => o.result === 'unlinked').map((o) => [o.connectorId, o.reason])).toEqual([['pagerduty', 'user-gone'], ['zoom', 'user-gone']]);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual(['pagerduty|POMAR01']);
    expect(w.audit.filter((a) => a._auditEvent === 'vendor_account_unlinked').map((a) => [a.connectorId, a.via, a.reason])).toEqual([['pagerduty', IDP_VIA, 'user-gone'], ['zoom', IDP_VIA, 'user-gone']]);
    // EACH CONFIRMATION READ SEPARATELY: the user's 404, the app it is read for, and a read of the same scope that answers a user.
    expect(apiCalls(w).slice(0, 3).map((c) => `${new URL(c.url).pathname}${new URL(c.url).search}`)).toEqual([`/api/v1/users/${JANE_OKTA}`, `/api/v1/apps/${PD_APP}`, '/api/v1/users?limit=1']);
    expect(w.notices).toEqual([]);
  });

  it.each([
    ['deleted', (w: ReturnType<typeof world>) => { w.users.delete(JANE_OKTA); }, 'user-gone'],
    ['deactivated', (w: ReturnType<typeof world>) => { w.users.set(JANE_OKTA, { status: 'DEPROVISIONED' }); }, 'user-inactive'],
  ])('a user %s at the provider, found by one app\'s unassignment, is unlinked at every provisioned connector', async (_label, set, reason) => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.proofLink('zoom', 'zoomJane00000000001', JANE);
    w.proofLink('pagerduty', 'POMAR01', OMAR);
    set(w);
    const out = await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps);
    expect(out.filter((o) => o.result === 'unlinked').map((o) => [o.connectorId, o.reason])).toEqual([['pagerduty', reason], ['zoom', reason]]);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual(['pagerduty|POMAR01']);
  });

  it('user.lifecycle.delete.initiated reads the user DEPROVISIONED, and unlinks as a deactivation does', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.users.set(JANE_OKTA, { status: 'DEPROVISIONED' });
    const out = await handleLinkerInput(lifecycle('user.lifecycle.delete.initiated', JANE_OKTA), w.deps);
    expect(out.find((o) => o.connectorId === 'pagerduty')).toMatchObject({ result: 'unlinked', reason: 'user-inactive' });
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
  });

  it.each([
    ['the API client\'s reach over users is refused (403)', (w: ReturnType<typeof world>) => { w.reach.forbid = true; }, 'forbidden'],
    ['the reach read lists no user', (w: ReturnType<typeof world>) => { w.reach.listed = []; }, 'user-not-found'],
    ['the reach read lists the very user that read 404', (w: ReturnType<typeof world>) => { w.reach.listed = [JANE_OKTA]; }, 'user-not-found'],
    ['the app the user is read for is deactivated', (w: ReturnType<typeof world>) => { w.apps.set(PD_APP, 'INACTIVE'); }, 'app-inactive'],
    ['the app the user is read for is not found', (w: ReturnType<typeof world>) => { w.apps.delete(PD_APP); }, 'app-not-found'],
  ])('DENY: a deleted user whose removal is not confirmed (%s) keeps the link, and the notice names the person by id and the connector, with the unlink', async (_label, set, reason) => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.users.delete(JANE_OKTA);
    set(w);
    const out = await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps);
    expect(out).toEqual([expect.objectContaining({ connectorId: 'pagerduty', result: 'unchanged', reason: `unclear-${reason}` })]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(true);
    expect(w.notices).toHaveLength(1);
    const n = w.notices[0] as unknown as { content: string; words: { values: Record<string, unknown>; form?: string } };
    expect(n.words).toEqual({ name: 'idp-answer-unclear', values: { issuer: 'okta', connector: 'pagerduty', reason, person: JANE }, form: 'person' });
    expect(n.content).toContain(`npm run idp-links -- unlink --issuer okta --person ${JANE}`);
    expect(n.content).toContain('**pagerduty**');
    // NEVER AN EMAIL, NOR THE PROVIDER'S OWN USER ID.
    expect(JSON.stringify(n)).not.toMatch(/@|00uJANE/);
  });

  it('DENY: the notices of one run name at most UNCLEAR_PERSON_NOTICES persons, then the connector and reason once, and a repeat is told once', async () => {
    const w = world();
    w.reach.listed = [];
    const n = UNCLEAR_PERSON_NOTICES + 5;
    for (let i = 0; i < n; i++) {
      const okta = `00uGONE${String(i).padStart(11, '0')}`;
      const person = `0192a000-0000-7000-8000-0000000002${String(i).padStart(2, '0')}`;
      w.person(okta, person);
      w.proofLink('pagerduty', `PGONE${String(i).padStart(3, '0')}`, person);
    }
    await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    const told = w.notices.filter((x) => x.messageType === 'idp-answer-unclear') as unknown as Array<{ words: { values: Record<string, unknown>; form?: string } }>;
    expect(told.filter((x) => x.words.form === 'person')).toHaveLength(UNCLEAR_PERSON_NOTICES);
    expect(told.filter((x) => !x.words.form)).toEqual([expect.objectContaining({ words: { name: 'idp-answer-unclear', values: { issuer: 'okta', connector: 'pagerduty', reason: 'user-not-found' } } })]);
    expect(new Set(told.map((x) => x.words.values.person)).size).toBe(told.length);
    expect([...w.ids.keys()].filter((k) => k.startsWith('pagerduty|'))).toHaveLength(n);
  });

  it('DENY: a notice the admins could not be told marks its outcome untold, so the handler fails the invocation', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.users.delete(JANE_OKTA);
    w.reach.listed = [];
    w.deps.notice = async () => false;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps);
    jest.restoreAllMocks();
    expect(out).toEqual([expect.objectContaining({ result: 'unchanged', reason: 'unclear-user-not-found', untold: true })]);
  });

  it('DENY: a catch-up whose app listing is not found removes nothing at that connector, and tells the admins once', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.proofLink('pagerduty', 'POMAR01', OMAR);
    w.apps.delete(PD_APP);
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    // THE APP IS RECONCILED NOT AT ALL: its one outcome is the unclear listing, told once.
    expect(out.filter((o) => o.connectorId === 'pagerduty').map((o) => o.result)).toEqual(['unchanged']);
    expect(w.ids.has('pagerduty|PJANE01') && w.ids.has('pagerduty|POMAR01')).toBe(true);
    expect(w.notices.filter((n) => n.messageType === 'idp-answer-unclear')).toHaveLength(1);
  });

  it('DENY: a catch-up whose app listing is refused, while each user is still readable, unlinks no one there: the run said nothing changed', async () => {
    const w = world();
    // JANE IS LINKED AT PAGERDUTY, AND OKTA'S PER-USER READ SAYS SHE IS NOT ASSIGNED (404 with the app ACTIVE and the user readable).
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.faults.listingForbidden.add(PD_APP);
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(true);
    expect(out.filter((o) => o.connectorId === 'pagerduty')).toEqual([expect.objectContaining({ result: 'unchanged', reason: 'unclear-forbidden' })]);
    expect(w.calls.filter((c) => c.url.includes(`/apps/${PD_APP}/users/`))).toEqual([]);
  });

  it('DENY: a listing page that does not parse, or more pages than are followed, is not a shorter listing: that app is marked failed and nothing of it changes', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    w.assigned.get(PD_APP)!.set(NEW_OKTA, { status: 'ACTIVE', externalId: 'PNEW001' });
    w.faults.brokenPage = true;
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(out.filter((o) => o.connectorId === 'pagerduty')).toEqual([expect.objectContaining({ result: 'unchanged', reason: 'listing-unavailable', failed: true })]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(true);
    expect(w.ids.has('pagerduty|POMAR01')).toBe(false);
    // A LISTING THAT NEVER ENDS: every page names a next one on the same path.
    const endless = world();
    endless.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    endless.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    endless.pages.next = `${ORIGIN}/api/v1/apps/${PD_APP}/users?limit=200`;
    const looped = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, endless.deps);
    expect(looped.filter((o) => o.connectorId === 'pagerduty')).toEqual([expect.objectContaining({ reason: 'listing-unavailable', failed: true })]);
    expect([...endless.ids.keys()].filter((k) => k.startsWith('pagerduty|'))).toEqual([]);
  });

  it('one user the provider cannot answer is marked failed and the run goes on: the others are reconciled and the removals still run', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    w.faults.failingUsers.add(JANE_OKTA);
    // ZOOM: OMAR WAS UNASSIGNED WHILE THE EVENT WAS LOST.
    w.proofLink('zoom', 'zoomOmar00000000001', OMAR);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    jest.restoreAllMocks();
    expect(out.find((o) => o.userId === JANE_OKTA && o.connectorId === 'pagerduty')).toMatchObject({ result: 'unchanged', reason: 'unavailable', failed: true });
    expect(out.find((o) => o.userId === OMAR_OKTA && o.connectorId === 'pagerduty')?.result).toBe('linked');
    expect(w.ids.has('zoom|zoomOmar00000000001')).toBe(false);
  });

  it('a catch-up that reaches its deadline stops with an outcome that says so, its removals done first', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    w.proofLink('zoom', 'zoomOmar00000000001', OMAR);
    // THE DEADLINE IS ALREADY WITHIN THE MARGIN: nothing more is taken on.
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps, { deadline: Date.now() });
    expect(out).toEqual([expect.objectContaining({ result: 'unchanged', reason: 'stopped-at-deadline', failed: true })]);
    // WITH TIME FOR ONE USER: the lost unassignment is removed before any new link is made.
    const order: string[] = [];
    const audit = w.deps.audit;
    w.deps.audit = async (line) => { order.push(String(line._auditEvent)); return audit(line); };
    await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(order.indexOf('vendor_account_unlinked')).toBeLessThan(order.indexOf('vendor_account_linked'));
  });

  it('a user in any other state who is still assigned, and an assignment in any other state, change nothing', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.users.set(JANE_OKTA, { status: 'LOCKED_OUT' });
    // Still assigned, with another account: nothing is linked while the user is not active, and nothing they hold is removed.
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE02' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['unchanged']);
    w.users.set(JANE_OKTA, { status: 'ACTIVE' });
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'STAGED', externalId: 'PJANE02' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['unchanged']);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(true);
    expect(w.ids.has('pagerduty|PJANE02')).toBe(false);
  });

  it.each(['LOCKED_OUT', 'PASSWORD_EXPIRED', 'RECOVERY'])('DENY: an unassignment of a user %s is followed: the link is removed whatever state the user is in', async (status) => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.users.set(JANE_OKTA, { status });
    w.assigned.get(PD_APP)!.delete(JANE_OKTA);
    const out = await handleLinkerInput(unassign(JANE_OKTA, PD_APP), w.deps);
    expect(out).toEqual([expect.objectContaining({ result: 'unlinked', reason: 'assignment-absent' })]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
  });
});

describe('DENY: an event is a hint, never a fact', () => {
  it('a forged assignment naming a user the API does not confirm links nothing, and an account id in the payload is never read', async () => {
    const w = world();
    // THE PAYLOAD SAYS JANE HOLDS OMAR'S ACCOUNT; OKTA SAYS JANE HOLDS NOTHING.
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    const forged = event('application.user_membership.add', [{ type: 'User', id: JANE_OKTA }, { type: 'AppInstance', id: PD_APP }, { type: 'AppUser', id: 'POMAR01' }], { externalId: 'POMAR01' });
    expect((await handleLinkerInput(forged, w.deps)).map((o) => o.result)).toEqual(['unchanged']);
    expect([...w.ids.keys()].filter((k) => k.startsWith('pagerduty|'))).toEqual([]);
    expect(w.audit).toEqual([]);
  });

  it('a forged assignment naming an app the user is not assigned to links nothing there', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    expect((await handleLinkerInput(assign(JANE_OKTA, ZOOM_APP), w.deps)).map((o) => o.result)).toEqual(['unchanged']);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual([]);
  });

  it('an API answer about another user than the one asked for is refused before anything is written', async () => {
    const w = world();
    w.deps.api = () => ({
      fetch: (async (url: string) => (url.endsWith('/oauth2/v1/token')
        ? { ok: true, status: 200, json: async () => ({ access_token: 't', token_type: 'Bearer', expires_in: 3600 }) }
        : { ok: true, status: 200, json: async () => ({ id: OMAR_OKTA, status: 'ACTIVE', externalId: 'POMAR01' }) })) as never,
      secret: async () => ({ clientId: '0oaSERVICEAPP0000001', privateKey: PRIVATE_PEM }),
      now: () => new Date('2026-11-25T12:00:00Z'),
      random: (n) => Buffer.alloc(n, 1),
    });
    await expect(handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).rejects.toThrow(/other than the one asked for/);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual([]);
  });

  it.each([
    ['another source', { ...assign(JANE_OKTA, PD_APP), source: 'aws.partner/okta.com/evil/stream' }],
    ['another detail-type', { ...assign(JANE_OKTA, PD_APP), 'detail-type': 'Okta Log Event' }],
    ['an undeclared event type', event('user.session.start', [{ type: 'User', id: JANE_OKTA }])],
    ['a user id of another shape', event('application.user_membership.add', [{ type: 'User', id: 'jane@example.com' }, { type: 'AppInstance', id: PD_APP }])],
    ['an operator call of another shape', { op: 'link', issuer: 'okta', user: JANE_OKTA, account: 'PJANE01' }],
    ['a JSON string', 'x'],
    ['a JSON number', 7],
    ['an array', [assign(JANE_OKTA, PD_APP)]],
  ] as Array<[string, unknown]>)('%s changes nothing and asks the provider nothing', async (_label, input) => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    expect(await handleLinkerInput(input, w.deps)).toEqual([]);
    expect(w.calls).toEqual([]);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual([]);
  });
});

describe('one link of a connector at a time per person', () => {
  it("the linker claims the same hold the person's own link claims: while it stands nothing is linked and the event is tried again", async () => {
    const w = world();
    w.deps.stateTable = 'LinkState';
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    // JANE IS LINKING ANOTHER PAGERDUTY ACCOUNT HERSELF AT THIS MOMENT: her link holds the hold.
    w.holds.set(`link-hold#pagerduty#${JANE}`, Date.parse('2026-11-25T12:00:30Z'));
    await expect(handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).rejects.toThrow(/another link of this connector/);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
    // ONCE IT EXPIRES, the linker claims it and links.
    w.holds.set(`link-hold#pagerduty#${JANE}`, Date.parse('2026-11-25T11:59:00Z'));
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['linked']);
    expect(w.holds.get(`link-hold#pagerduty#${JANE}`)).toBeGreaterThan(Date.parse('2026-11-25T12:00:00Z'));
  });
});

describe('DENY: one event source feeds one issuer', () => {
  it('synth refuses two issuers declaring the same provisioning source, and the linker refuses an event two issuers would claim', async () => {
    const entry = (id: string) => ({
      id, kind: 'oidc', issuer: `https://example.okta.com/oauth2/${id}`, discoveryUrl: `https://example.okta.com/oauth2/${id}/.well-known/openid-configuration`,
      audience: 'spa', directory: 'claims', clearance: { groups: { map: { 'AE-Premium': 'premium' } }, classifications: ['premium'] },
      accountProvisioning: { adapter: 'okta', eventSource: SOURCE, apiOrigin: ORIGIN },
    });
    expect(issuerErrors([entry('okta-staff'), entry('okta-contractors')], defaultProfileRegistry).join('\n')).toMatch(/both declare accountProvisioning\.eventSource/);
    expect(issuerErrors([entry('okta-staff')], defaultProfileRegistry).join('\n')).not.toMatch(/eventSource/);
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    w.deps.provisioning = [...PROVISIONING, { ...PROVISIONING[0], issuerId: 'okta-contractors' }];
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).toEqual([]);
    jest.restoreAllMocks();
    expect(w.calls).toEqual([]);
  });
});

describe('each read of the provider is made once', () => {
  it('a user\'s lifecycle event reads the person\'s row and the user\'s record once for all of the issuer\'s apps', async () => {
    const w = world();
    w.users.set(JANE_OKTA, { status: 'SUSPENDED' });
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.proofLink('zoom', 'zoomJane00000000001', JANE);
    const gets: string[] = [];
    const send = w.deps.doc.send.bind(w.deps.doc);
    w.deps.doc = { send: async (cmd: any) => { if (cmd.constructor.name === 'GetCommand') gets.push(cmd.input.Key.issuerSubject); return send(cmd); } };
    const out = await handleLinkerInput(lifecycle('user.lifecycle.suspend', JANE_OKTA), w.deps);
    expect(out.map((o) => [o.connectorId, o.result])).toEqual([['pagerduty', 'unlinked'], ['zoom', 'unlinked'], ['slack', 'unchanged']]);
    expect(gets.filter((k) => k === `okta|${JANE_OKTA}`)).toHaveLength(1);
    expect(w.calls.filter((c) => c.url.endsWith(`/api/v1/users/${JANE_OKTA}`))).toHaveLength(1);
  });

  it('the catch-up reads each listed user\'s assignment from the listing itself, never again one by one', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(out.filter((o) => o.result === 'linked').map((o) => o.userId).sort()).toEqual([JANE_OKTA, OMAR_OKTA].sort());
    expect(w.calls.filter((c) => new RegExp(`/apps/${PD_APP}/users/`).test(c.url))).toEqual([]);
  });
});

describe('DENY: a conflict is refused, recorded and told; only the operator lets the provider win', () => {
  it('an account linked to another person by proof is not taken: nothing written, a conflict record and an always-on notice', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps))).toEqual([expect.objectContaining({ result: 'conflict', reason: 'account-of-another-person' })]);
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
    expect(w.audit).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_link_conflict', personId: JANE, connectorId: 'pagerduty', account: 'PSHARED1', reason: 'account-of-another-person', via: IDP_VIA })]);
    expect(w.notices).toEqual([expect.objectContaining({ messageType: 'idp-link-conflict', words: expect.objectContaining({ values: { issuer: 'okta', connector: 'pagerduty', account: 'PSHARED1', reason: 'account-of-another-person', person: JANE } }) })]);
    expect(w.mails).toEqual([]);
  });

  it('a person holding another account of the connector by proof is a conflict, not a silent second link', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE02', JANE);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps))).toEqual([expect.objectContaining({ result: 'conflict', reason: 'person-has-another-account' })]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
    expect(w.ids.has('pagerduty|PJANE02')).toBe(true);
    // ITS OWN REMEDY: the person to unlink, never an override, which only moves an account another person holds.
    const told = w.notices.find((n: any) => n.messageType === 'idp-link-conflict') as any;
    expect(told.words).toMatchObject({ form: 'personHasAnother', values: { reason: 'person-has-another-account', person: JANE } });
    const said = shippedAdminNoticeText(told.words).content;
    expect(said).toContain(`npm run idp-links -- unlink --issuer okta --person ${JANE}`);
    expect(said).not.toContain('--prefer-idp');
  });

  it('another account this same issuer and app provisioned for the person is replaced: the provider changed it', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE09' });
    expect((await handleLinkerInput(event('application.user_membership.update', [{ type: 'User', id: JANE_OKTA }, { type: 'AppInstance', id: PD_APP }]), w.deps)).map((o) => o.result)).toEqual(['replaced']);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
    expect(w.ids.get('pagerduty|PJANE09')?.personArn).toBe(arnOf(JANE));
  });

  it('a replaced account is not refused by an index that still lists the row just removed', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps);
    // THE `byPerson` INDEX LAGS: PJANE01's row, deleted a moment ago, is still listed there.
    w.index.stale = true;
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE09' });
    expect((await handleLinkerInput(event('application.user_membership.update', [{ type: 'User', id: JANE_OKTA }, { type: 'AppInstance', id: PD_APP }]), w.deps)).map((o) => o.result)).toEqual(['replaced']);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
    expect(w.ids.get('pagerduty|PJANE09')?.personArn).toBe(arnOf(JANE));
    expect(w.notices.filter((n) => n.messageType === 'idp-link-conflict')).toEqual([]);
  });

  it('DENY: an override whose person holds another account by proof is a conflict before anything is removed: the other person keeps the account', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    // THE PROVIDER CONTRADICTS ITSELF, ASSIGNING THE ONE ACCOUNT TO BOTH: what an override settles.
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    w.proofLink('pagerduty', 'PJANE02', JANE);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    const ALEX = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta', preferIdp: ['pagerduty:PSHARED1'], callerProof: { signedBy: ALEX, digest: overrideDigest('okta', ['pagerduty:PSHARED1']) } }, w.deps);
    expect(out.find((o) => o.userId === JANE_OKTA && o.connectorId === 'pagerduty')).toMatchObject({ result: 'conflict', reason: 'person-has-another-account' });
    // NOTHING WAS CHANGED, as the notice says: Omar keeps PSHARED1, Jane keeps PJANE02.
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
    expect(w.ids.get('pagerduty|PJANE02')?.personArn).toBe(arnOf(JANE));
    expect(w.audit.filter((a) => a._auditEvent === 'vendor_account_unlinked')).toEqual([]);
  });

  it('DENY: an override for an offboarded account is refused before the other person\'s row is removed', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    // THE PROVIDER CONTRADICTS ITSELF, ASSIGNING THE ONE ACCOUNT TO BOTH: what an override settles.
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    w.ids.set(revokedMarkerKey('pagerduty', 'PSHARED1'), { issuerSubject: revokedMarkerKey('pagerduty', 'PSHARED1') });
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    const ALEX = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta', preferIdp: ['pagerduty:PSHARED1'], callerProof: { signedBy: ALEX, digest: overrideDigest('okta', ['pagerduty:PSHARED1']) } }, w.deps);
    expect(out.find((o) => o.userId === JANE_OKTA && o.connectorId === 'pagerduty')?.result).toBe('account-offboarded');
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
  });

  it('the operator\'s override removes the other person\'s row for that account alone, recorded with the operator, then links', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    // THE PROVIDER CONTRADICTS ITSELF, ASSIGNING THE ONE ACCOUNT TO BOTH: what an override settles.
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    w.proofLink('zoom', 'zoomOmar00000000001', OMAR);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    w.assigned.get(ZOOM_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'zoomOmar00000000001' });
    const preferIdp = ['pagerduty:PSHARED1', 'not an account'];
    const ALEX = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
    // THE PAYLOAD'S OWN `actor` IS NEVER READ: the operator recorded is the one STS proved signed this override.
    const out = await handleLinkerInput({
      op: 'reconcile', issuer: 'okta', preferIdp, actor: 'arn:aws:sts::111122223333:assumed-role/ops/someone-else',
      callerProof: { signedBy: ALEX, digest: overrideDigest('okta', preferIdp) },
    }, w.deps);
    expect(out.find((o) => o.userId === JANE_OKTA && o.connectorId === 'pagerduty')?.result).toBe('linked');
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(JANE));
    expect(w.ids.get('zoom|zoomOmar00000000001')?.personArn).toBe(arnOf(OMAR));
    expect(w.audit.find((a) => a._auditEvent === 'vendor_account_unlinked')).toMatchObject({ personId: OMAR, via: 'idp-provisioning-override', actorArn: ALEX, actorProvenBy: 'sts:GetCallerIdentity' });
    expect(JSON.stringify(w.audit)).not.toContain('someone-else');
  });

  it('DENY: an override with no proof, or a proof signed for another override, is refused whole and moves nothing', async () => {
    for (const callerProof of [undefined, { signedBy: 'arn:aws:sts::111122223333:assumed-role/ops/alex', digest: overrideDigest('okta', ['pagerduty:POTHER01']) }]) {
      const w = world();
      w.proofLink('pagerduty', 'PSHARED1', OMAR);
      w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
      const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta', preferIdp: ['pagerduty:PSHARED1'], actor: 'arn:aws:sts::111122223333:assumed-role/ops/alex', ...(callerProof ? { callerProof } : {}) }, w.deps);
      expect(out).toEqual([{ issuerId: 'okta', userId: '', result: 'unchanged', reason: 'override-caller-unproven' }]);
      expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
      expect(w.audit.filter((a) => a._auditEvent === 'vendor_account_unlinked')).toEqual([]);
      expect(w.refusals).toEqual([expect.objectContaining({ reason: 'override-caller-unproven', via: 'idp-provisioning-override' })]);
    }
  });

  it('DENY: a replayed override proof is refused and recorded, and moves nothing more', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    const ALEX = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
    const call = { op: 'reconcile', issuer: 'okta', preferIdp: ['pagerduty:PSHARED1'], callerProof: { signedBy: ALEX, digest: overrideDigest('okta', ['pagerduty:PSHARED1']) } };
    expect((await handleLinkerInput(call, w.deps)).find((o) => o.userId === JANE_OKTA)?.result).toBe('linked');
    // THE SAME SIGNED REQUEST AGAIN, after the account went back to Omar: refused whole.
    w.ids.delete('pagerduty|PSHARED1');
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    expect(await handleLinkerInput(call, w.deps)).toEqual([{ issuerId: 'okta', userId: '', result: 'unchanged', reason: 'override-proof-spent' }]);
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
    expect(w.refusals).toEqual([expect.objectContaining({ reason: 'override-proof-spent', via: 'idp-provisioning-override' })]);
  });

  it('the operator\'s unlink removes every link a person the issuer knows holds at its provisioned connectors, recorded with the operator STS proved', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    w.proofLink('zoom', 'zoomJane00000000001', JANE);
    w.proofLink('pagerduty', 'POMAR01', OMAR);
    const ALEX = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
    const out = await handleLinkerInput({ op: 'unlink', issuer: 'okta', person: JANE, actor: 'someone-else', callerProof: { signedBy: ALEX, digest: unlinkDigest('okta', JANE) } }, w.deps);
    expect(out.map((o) => [o.connectorId, o.result, o.removed])).toEqual([['pagerduty', 'unlinked', 1], ['zoom', 'unlinked', 1], ['slack', 'unchanged', 0]]);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual(['pagerduty|POMAR01']);
    expect(w.audit.filter((a) => a._auditEvent === 'vendor_account_unlinked')).toEqual([
      expect.objectContaining({ personId: JANE, connectorId: 'pagerduty', via: 'idp-provisioning-operator', actorArn: ALEX, actorProvenBy: 'sts:GetCallerIdentity' }),
      expect.objectContaining({ personId: JANE, connectorId: 'zoom', via: 'idp-provisioning-operator', actorArn: ALEX }),
    ]);
    expect(JSON.stringify(w.audit)).not.toContain('someone-else');
    expect(apiCalls(w)).toEqual([]);
  });

  it('DENY: an unlink with no proof, a proof for another person or an override, a replayed proof, a person the issuer does not know, or a person id of another shape moves nothing', async () => {
    const ALEX = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
    const cases: Array<[Record<string, unknown>, string]> = [
      [{ person: JANE }, 'override-caller-unproven'],
      [{ person: JANE, callerProof: { signedBy: ALEX, digest: unlinkDigest('okta', OMAR) } }, 'override-caller-unproven'],
      [{ person: JANE, callerProof: { signedBy: ALEX, digest: overrideDigest('okta', [JANE]) } }, 'override-caller-unproven'],
      [{ person: '0192a000-0000-7000-8000-0000000000ff', callerProof: { signedBy: ALEX, digest: unlinkDigest('okta', '0192a000-0000-7000-8000-0000000000ff') } }, 'not-the-issuers-person'],
      [{ person: '../x', callerProof: { signedBy: ALEX, digest: unlinkDigest('okta', '../x') } }, 'unlink-person-unreadable'],
    ];
    for (const [call, reason] of cases) {
      const w = world();
      w.proofLink('pagerduty', 'PJANE01', JANE);
      const out = await handleLinkerInput({ op: 'unlink', issuer: 'okta', ...call }, w.deps);
      expect(out).toEqual([expect.objectContaining({ result: expect.stringMatching(/unchanged|no-person/), reason })]);
      expect(w.ids.has('pagerduty|PJANE01')).toBe(true);
    }
    const w = world();
    w.proofLink('pagerduty', 'PJANE01', JANE);
    const call = { op: 'unlink', issuer: 'okta', person: JANE, callerProof: { signedBy: ALEX, digest: unlinkDigest('okta', JANE) } };
    await handleLinkerInput(call, w.deps);
    w.proofLink('pagerduty', 'PJANE01', JANE);
    expect(await handleLinkerInput(call, w.deps)).toEqual([expect.objectContaining({ result: 'unchanged', reason: 'override-proof-spent' })]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(true);
  });

  it('the remedy an unclear notice names is an action that exists: the script sends the unlink the linker takes, bound to the same digest', () => {
    const said = shippedAdminNoticeText({ name: 'idp-answer-unclear', values: { issuer: 'okta', connector: 'pagerduty', reason: 'user-not-found', person: JANE }, form: 'person' });
    expect(said.content).toContain(`npm run idp-links -- unlink --issuer okta --person ${JANE}`);
    const script = readFileSync(join(__dirname, '../../scripts/idp-links.mjs'), 'utf8');
    expect(script).toMatch(/args\[0\] === 'unlink'/);
    expect(script).toContain("flag('person')");
    expect(script).toContain("{ op: 'unlink', issuer, person, callerProof: await callerProof(unlinkDigest(issuer, person)) }");
    expect(unlinkDigest('okta', JANE)).toBe(createHash('sha256').update(JSON.stringify({ op: 'unlink', issuer: 'okta', person: JANE })).digest('hex'));
    // THE SCRIPT SIGNS WITH THE LINKER'S OWN DIGESTS, HEADER, BODY, LIMIT AND FUNCTION NAME, never copies of them, and builds them first.
    expect(script).toContain("require('../lambda/src/lib/idp-account-linker.js')");
    expect(script).toContain('callerProof(overrideDigest(issuer, preferIdp))');
    expect(script).toContain('idpAccountLinkerFunctionName(resolveInstanceName(process.env))');
    expect(script).not.toMatch(/createHash|createHmac|Action=GetCallerIdentity|'x-ae-override-digest'|\$\{resolveInstanceName\(process\.env\)\}-idp-account-linker/);
    expect(JSON.parse(readFileSync(join(__dirname, '../../package.json'), 'utf8')).scripts['idp-links']).toMatch(/^tsc && node scripts\/idp-links\.mjs$/);
  });

  it(`DENY: an override naming more than MAX_OVERRIDES accounts is refused whole, before its proof is read`, async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    const preferIdp = ['pagerduty:PSHARED1', ...Array.from({ length: MAX_OVERRIDES }, (_, i) => `pagerduty:PX${i}`)];
    let asked = 0;
    w.deps.callerArn = async () => { asked++; return 'arn:aws:sts::111122223333:assumed-role/ops/alex'; };
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta', preferIdp, callerProof: { signedBy: 'x', digest: overrideDigest('okta', preferIdp) } }, w.deps);
    expect(out).toEqual([{ issuerId: 'okta', userId: '', result: 'unchanged', reason: 'override-too-many' }]);
    expect(asked).toBe(0);
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
  });

  it('without the override the same catch-up refuses, and an event never overrides', async () => {
    const w = world();
    w.proofLink('pagerduty', 'PSHARED1', OMAR);
    // THE PROVIDER CONTRADICTS ITSELF: it assigns the one account to both. Nothing moves until an operator chooses.
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PSHARED1' });
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(out.find((o) => o.userId === JANE_OKTA)?.result).toBe('conflict');
    expect((await handleLinkerInput({ ...assign(JANE_OKTA, PD_APP), preferIdp: ['pagerduty:PSHARED1'] }, w.deps)).map((o) => o.result)).toEqual(['conflict']);
    expect(w.ids.get('pagerduty|PSHARED1')?.personArn).toBe(arnOf(OMAR));
  });
});

describe('DENY: what is not declared, and who is not a person yet, are never linked', () => {
  it('an app no connector declares is skipped before the provider is asked anything', async () => {
    const w = world();
    expect((await handleLinkerInput(assign(JANE_OKTA, UNDECLARED_APP), w.deps)).map((o) => o.result)).toEqual(['undeclared-app']);
    expect(w.calls).toEqual([]);
  });

  it('a connector that does not declare the app is not provisioned, whatever the issuer\'s runtime form says', async () => {
    const w = world();
    w.deps.connectors = [{ ...PD, provisionedBy: undefined }, ZOOM, SLACK];
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['not-provisioned']);
    w.deps.connectors = [{ ...PD, namespace: 'okta' }, ZOOM, SLACK];
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['not-provisioned']);
    expect(w.calls).toEqual([]);
    expect([...w.ids.keys()].filter((k) => !k.startsWith('okta|'))).toEqual([]);
  });

  it.each([['no row', null], ['a pending row', 'pending']])('a user with %s is skipped: nothing written, a refusal recorded, the provider never asked', async (_label, status) => {
    const w = world();
    if (status) w.person(NEW_OKTA, '0192a000-0000-7000-8000-00000000000c', status);
    w.assigned.get(PD_APP)!.set(NEW_OKTA, { status: 'ACTIVE', externalId: 'PNEW001' });
    expect((await handleLinkerInput(assign(NEW_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['no-person']);
    expect(w.ids.has('pagerduty|PNEW001')).toBe(false);
    expect(w.refusals).toEqual([expect.objectContaining({ _auditEvent: 'vendor_account_link_refused', reason: 'no-person', connectorId: 'pagerduty' })]);
    expect(apiCalls(w)).toEqual([]);
  });

  it('an offboarded account is refused, and recorded', async () => {
    const w = world();
    w.ids.set(revokedMarkerKey('pagerduty', 'PGONE01'), { issuerSubject: revokedMarkerKey('pagerduty', 'PGONE01') });
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PGONE01' });
    expect((await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).map((o) => o.result)).toEqual(['account-offboarded']);
    expect(w.ids.has('pagerduty|PGONE01')).toBe(false);
    expect(w.refusals).toEqual([expect.objectContaining({ reason: 'account-offboarded' })]);
  });
});

describe('the operator\'s catch-up, on demand', () => {
  it('links each current assignment, across pages, and removes a link whose assignment went with no event', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    // ZOOM: OMAR WAS UNASSIGNED WHILE THE EVENT WAS LOST.
    w.proofLink('zoom', 'zoomOmar00000000001', OMAR);
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(out.filter((o) => o.result === 'linked').map((o) => o.userId).sort()).toEqual([JANE_OKTA, OMAR_OKTA].sort());
    expect(out.find((o) => o.connectorId === 'zoom' && o.userId === OMAR_OKTA)?.result).toBe('unlinked');
    expect(w.ids.has('zoom|zoomOmar00000000001')).toBe(false);
  });

  it('DENY: lists the rows of a connector by its own namespace on the byIssuer index alone, never by a Scan', async () => {
    const w = world();
    w.proofLink('zoom', 'zoomOmar00000000001', OMAR);
    await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    // EACH PROVISIONED CONNECTOR'S OWN NAMESPACE, and no other: never the issuer's sign-in rows.
    expect([...new Set(w.namespacesQueried)].sort()).toEqual(['pagerduty', 'slack', 'zoom']);
    expect(w.namespacesQueried).not.toContain('okta');
  });

  it.each([
    ['another origin', 'https://evil.example.com/api/v1/apps/x/users?after=1'],
    ['another path', `${ORIGIN}/api/v1/apps/x/users?after=1`],
    ['no URL at all', 'not a url'],
  ])('DENY: a next page on %s is never followed, and the listing is not taken as complete: that app is marked failed', async (_where, next) => {
    const w = world();
    w.proofLink('pagerduty', 'POMAR01', OMAR);
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    w.assigned.get(PD_APP)!.set(OMAR_OKTA, { status: 'ACTIVE', externalId: 'POMAR01' });
    w.pages.next = next;
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'okta' }, w.deps);
    expect(w.calls.every((c) => c.url.startsWith(ORIGIN))).toBe(true);
    // NOTHING OF THE APP CHANGES ON A PART OF ITS LISTING: OMAR, past the first page, keeps his link, and JANE is not linked from it.
    expect(out.filter((o) => o.connectorId === 'pagerduty')).toEqual([expect.objectContaining({ result: 'unchanged', reason: 'listing-unavailable', failed: true })]);
    expect(w.ids.has('pagerduty|POMAR01')).toBe(true);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
  });

  it('DENY: an undeclared issuer reconciles nothing', async () => {
    const w = world();
    expect(await handleLinkerInput({ op: 'reconcile', issuer: 'deployment' }, w.deps)).toEqual([]);
  });
});

describe('the Okta adapter', () => {
  it('asks for the read-only scopes alone with a private-key JWT for the org token endpoint, never a shared secret', async () => {
    const w = world();
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    await handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps);
    const token = w.calls.filter((c) => c.url === `${ORIGIN}/oauth2/v1/token`);
    expect(token).toHaveLength(1);
    const body = token[0].body!;
    expect(body.get('grant_type')).toBe('client_credentials');
    expect(body.get('scope')).toBe(OKTA_SCOPES);
    expect(OKTA_SCOPES.split(' ').every((s) => s.endsWith('.read'))).toBe(true);
    expect(body.get('client_secret')).toBeNull();
    expect(body.get('client_assertion_type')).toBe('urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
    const [h, p, s] = body.get('client_assertion')!.split('.');
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(s, 'base64url'))).toBe(true);
    expect(JSON.parse(Buffer.from(h, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kid-1' });
    const claims = JSON.parse(Buffer.from(p, 'base64url').toString());
    expect(claims).toMatchObject({ iss: '0oaSERVICEAPP0000001', sub: '0oaSERVICEAPP0000001', aud: `${ORIGIN}/oauth2/v1/token` });
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(3600);
  });

  it('DENY: a DPoP token type is refused, and an id of the wrong shape is never sent', async () => {
    const w = world({ tokenType: 'DPoP' });
    w.assigned.get(PD_APP)!.set(JANE_OKTA, { status: 'ACTIVE', externalId: 'PJANE01' });
    await expect(handleLinkerInput(assign(JANE_OKTA, PD_APP), w.deps)).rejects.toThrow(/no bearer token/);
    await expect(oktaAdapter.assignment(PROVISIONING[0], '../../users', JANE_OKTA, w.deps.api('okta'))).rejects.toThrow(/wrong shape/);
    await expect(oktaAdapter.user(PROVISIONING[0], `${JANE_OKTA}/../x`, w.deps.api('okta'))).rejects.toThrow(/wrong shape/);
  });

  it('reads one user and one app from an event, and every declared app for a user\'s lifecycle event', () => {
    expect(oktaAdapter.hintsOf(assign(JANE_OKTA, PD_APP).detail)).toEqual([{ userId: JANE_OKTA, appId: PD_APP }]);
    expect(oktaAdapter.hintsOf(lifecycle('user.lifecycle.deactivate', JANE_OKTA).detail)).toEqual([{ userId: JANE_OKTA }]);
    expect(oktaAdapter.hintsOf(event('application.user_membership.add', [{ type: 'User', id: JANE_OKTA }, { type: 'AppInstance', id: PD_APP }, { type: 'AppInstance', id: ZOOM_APP }]).detail)).toEqual([{ userId: JANE_OKTA }]);
    expect(oktaAdapter.hintsOf({ eventType: 'user.session.start', target: [{ type: 'User', id: JANE_OKTA }] })).toEqual([]);
    expect(oktaAdapter.hintsOf(null)).toEqual([]);
  });

  it('the rule matches the declared source, SystemLog and the adapter\'s event types alone', () => {
    const pattern = idpProvisioningEventPattern(PROVISIONING[0]);
    expect(pattern.source).toEqual([SOURCE]);
    expect(pattern['detail-type']).toEqual(['SystemLog']);
    expect(pattern.detail.eventType).toEqual(expect.arrayContaining(['application.user_membership.add', 'application.user_membership.remove', 'user.lifecycle.deactivate', 'user.lifecycle.suspend', 'user.lifecycle.delete.completed']));
  });
});

describe('synth refuses each malformed declaration', () => {
  const okta = { id: 'okta', kind: 'oidc', accountProvisioning: { adapter: 'okta', eventSource: SOURCE, apiOrigin: ORIGIN } };
  it.each([
    ['an unknown adapter', { ...okta, accountProvisioning: { ...okta.accountProvisioning, adapter: 'ldap' } }, /adapter is one of okta/],
    ['a kind the adapter does not serve', { ...okta, kind: 'cognito-pool' }, /oidc entry/],
    ['a subject other than sub', { ...okta, subject: ['email'] }, /subject is the default/],
    ['an event source of another vendor', { ...okta, accountProvisioning: { ...okta.accountProvisioning, eventSource: 'aws.partner/pagerduty.com/x' } }, /eventSource is aws\.partner\/okta\.com/],
    ['an origin with a path', { ...okta, accountProvisioning: { ...okta.accountProvisioning, apiOrigin: `${ORIGIN}/oauth2/default` } }, /apiOrigin/],
    ['an origin that is not https', { ...okta, accountProvisioning: { ...okta.accountProvisioning, apiOrigin: 'http://example.okta.com' } }, /apiOrigin/],
    ['an unknown field', { ...okta, accountProvisioning: { ...okta.accountProvisioning, scopes: ['okta.users.manage'] } }, /not an accountProvisioning field/],
  ])('accountProvisioning: %s', (_label, entry, why) => {
    expect(accountProvisioningErrors(entry, 'issuer "okta"').join('\n')).toMatch(why);
  });

  it('accepts the declared shape, and the registry carries it through issuerErrors', () => {
    expect(accountProvisioningErrors(okta, 'issuer "okta"')).toEqual([]);
    const errors = issuerErrors([{ ...okta, issuer: 'https://example.okta.com/oauth2/default', discoveryUrl: 'https://example.okta.com/oauth2/default/.well-known/openid-configuration', audience: 'spa', directory: 'claims', clearance: { groups: { map: { 'AE-Premium': 'premium' } }, classifications: ['premium'] }, accountProvisioning: { ...okta.accountProvisioning, apiOrigin: 'ftp://x' } }], defaultProfileRegistry);
    expect(errors.join('\n')).toMatch(/apiOrigin/);
  });

  const issuers = [{ id: 'okta', accountProvisioning: okta.accountProvisioning }, { id: 'deployment' }];
  it.each([
    ['an undeclared issuer', { id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'auth0', app: PD_APP } }, /not a declared issuer/],
    ['an issuer with no provisioning', { id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'deployment', app: PD_APP } }, /declares no accountProvisioning/],
    ['an app of another shape', { id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: 'pagerduty' } }, /app instance id/],
    ['a field the adapter does not read', { id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP, field: 'email' } }, /field is one of externalId/],
    ['a vendor with no user-id shape', { id: 'sf', vendor: 'salesforce', provisionedBy: { issuer: 'okta', app: PD_APP } }, /not provisioned by an identity provider/],
    ['a connector whose rows are an issuer\'s', { id: 'pd', vendor: 'pagerduty', personIssuer: 'okta', provisionedBy: { issuer: 'okta', app: PD_APP } }, /names no personIssuer/],
    ['a slack connector with no workspace of its own', { id: 'sl', vendor: 'slack', slack: { teamIds: ['T0WORK'] }, provisionedBy: { issuer: 'okta', app: SLACK_APP, teamId: 'T0OTHER' } }, /teamId is the workspace/],
    ['a workspace on another vendor', { id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP, teamId: 'T0WORK' } }, /read only for a slack connector/],
    ['an unknown field', { id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP, scopes: ['x'] } }, /not a provisionedBy field/],
  ])('provisionedBy: %s', (_label, entry, why) => {
    expect(provisionedByErrors(entry, 'connectors[0]', issuers, new Map()).join('\n')).toMatch(why);
  });

  it('one app provisions one connector, and the connector registry carries the check', () => {
    const seen = new Map<string, string>();
    expect(provisionedByErrors({ id: 'pd', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP } }, 'a', issuers, seen)).toEqual([]);
    expect(provisionedByErrors({ id: 'pd2', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP } }, 'b', issuers, seen).join('')).toMatch(/also connector "pd"'s/);
    const ctx = { issuers: [{ id: 'okta', classifications: ['premium'] }], isConversational: () => true, grantsFor: () => ['premium'] };
    expect(connectorErrors([{ id: 'pagerduty', vendor: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP } }], ctx, ['connectors']).join('\n')).toMatch(/declares no accountProvisioning/);
  });

  it('builds nothing for an issuer no connector names', () => {
    expect(runtimeIdpProvisioning([{ id: 'okta', accountProvisioning: okta.accountProvisioning }], [{ id: 'pagerduty', vendor: 'pagerduty' }])).toEqual([]);
    expect(PROVISIONING.map((p) => [p.issuerId, p.apps.map((a) => `${a.connectorId}:${a.field}${a.teamId ? `:${a.teamId}` : ''}`)])).toEqual([['okta', ['pagerduty:externalId', 'zoom:externalId', 'slack:externalId:T0WORK']]]);
  });

  it('composing two fragments keeps the one issuer\'s provisioning, and refuses two different ones', () => {
    const base = { id: 'okta', kind: 'oidc', issuer: 'https://example.okta.com/oauth2/default', clearance: { groups: { map: { A: 'premium' } }, classifications: ['premium'] } };
    const withIt = { ...base, accountProvisioning: okta.accountProvisioning };
    const composed = composeDeployConfig({ issuers: [base] }, { issuers: [{ ...withIt, clearance: { groups: { map: { B: 'premium' } }, classifications: ['premium'] } }] });
    expect(composed.issuers[0].accountProvisioning).toEqual(okta.accountProvisioning);
    expect(() => composeDeployConfig({ issuers: [withIt] }, { issuers: [{ ...withIt, accountProvisioning: { ...okta.accountProvisioning, apiOrigin: 'https://other.okta.com' } }] })).toThrow(/two different accountProvisioning/);
  });
});

/**
 * AN OVERRIDE'S CALLER IS PROVEN BY STS: a GetCallerIdentity request signed with the operator's credentials, the override's digest in a
 * signed header, as `scripts/idp-links.mjs` signs it. The linker checks its shape and sends it to its own region's STS endpoint alone.
 */
describe("an override's proof of its caller", () => {
  const BODY = 'Action=GetCallerIdentity&Version=2011-06-15';
  const NOW = Date.parse('2026-11-25T12:00:00Z');
  const sign = async (digest: string, over: { region?: string; at?: number; signDigest?: boolean } = {}) => {
    const region = over.region ?? 'us-east-1';
    const signer = new SignatureV4({ service: 'sts', region, credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret', sessionToken: 'token' }, sha256: Sha256 as never });
    const host = `sts.${region}.amazonaws.com`;
    const signed = await signer.sign(
      { method: 'POST', protocol: 'https:', hostname: host, path: '/', body: BODY, headers: { host, 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', [OVERRIDE_DIGEST_HEADER]: digest } } as never,
      { signingDate: new Date(over.at ?? NOW), ...(over.signDigest === false ? { unsignableHeaders: new Set([OVERRIDE_DIGEST_HEADER]) } : {}) },
    );
    return { headers: (signed as unknown as { headers: Record<string, string> }).headers, body: BODY };
  };
  const D = overrideDigest('okta', ['pagerduty:PSHARED1']);

  it('a request the script signs is accepted, for its own digest and region', async () => {
    expect(callerProofHeaders(await sign(D), 'us-east-1', D, NOW)).toMatchObject({ host: 'sts.us-east-1.amazonaws.com', [OVERRIDE_DIGEST_HEADER]: D });
  });

  it('DENY: another override, another region, an unsigned digest, an old signature, another body or an extra header is refused', async () => {
    expect(callerProofHeaders(await sign(D), 'us-east-1', overrideDigest('okta', ['pagerduty:POTHER01']), NOW)).toBeNull();
    expect(callerProofHeaders(await sign(D, { region: 'eu-west-1' }), 'us-east-1', D, NOW)).toBeNull();
    expect(callerProofHeaders(await sign(D, { signDigest: false }), 'us-east-1', D, NOW)).toBeNull();
    expect(callerProofHeaders(await sign(D, { at: NOW - 6 * 60_000 }), 'us-east-1', D, NOW)).toBeNull();
    const good = await sign(D);
    expect(callerProofHeaders({ ...good, body: 'Action=AssumeRole&Version=2011-06-15' }, 'us-east-1', D, NOW)).toBeNull();
    expect(callerProofHeaders({ ...good, headers: { ...good.headers, 'x-forwarded-host': 'evil.example.com' } }, 'us-east-1', D, NOW)).toBeNull();
    expect(callerProofHeaders(undefined, 'us-east-1', D, NOW)).toBeNull();
  });

  it("DENY: it is sent to the region's own STS endpoint alone, and only STS's 200 answer names the caller", async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const sent: string[] = [];
      const proof = { ...(await sign(D)), url: 'https://evil.example.com/' };
      const sts = (status: number, text: string) => async (url: string) => { sent.push(url); return { status, text: async () => text }; };
      const ARN = 'arn:aws:sts::111122223333:assumed-role/ops/alex';
      const ACCOUNT = '111122223333';
      expect(await callerArnFromSts(proof, D, 'us-east-1', sts(200, `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${ARN}</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>`), ACCOUNT)).toBe(ARN);
      expect(sent).toEqual(['https://sts.us-east-1.amazonaws.com/']);
      expect(await callerArnFromSts(proof, D, 'us-east-1', sts(403, '<ErrorResponse/>'), ACCOUNT)).toBeNull();
      expect(await callerArnFromSts(proof, D, 'us-east-1', sts(200, '<Arn>not-an-arn</Arn>'), ACCOUNT)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it("DENY: a proof STS answers with another account's principal is refused, and so is any proof where the linker's account is unknown", async () => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
    try {
      const proof = await sign(D);
      const answer = (arn: string) => async () => ({ status: 200, text: async () => `<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>${arn}</Arn></GetCallerIdentityResult></GetCallerIdentityResponse>` });
      expect(await callerArnFromSts(proof, D, 'us-east-1', answer('arn:aws:sts::222233334444:assumed-role/ops/mallory'), '111122223333')).toBeNull();
      expect(await callerArnFromSts(proof, D, 'us-east-1', answer('arn:aws:iam::222233334444:user/mallory'), '111122223333')).toBeNull();
      expect(await callerArnFromSts(proof, D, 'us-east-1', answer('arn:aws:sts::111122223333:assumed-role/ops/alex'), '')).toBeNull();
      expect(await callerArnFromSts(proof, D, 'us-east-1', answer('arn:aws:sts::111122223333:assumed-role/ops/alex'), '111122223333')).toBe('arn:aws:sts::111122223333:assumed-role/ops/alex');
    } finally {
      jest.useRealTimers();
    }
  });

  it('a proof is spent once in the access log, by its signature\'s hash, kept a minute past its window; a replay, or a proof with no signature, is refused', async () => {
    const puts: any[] = [];
    const rows = new Set<string>();
    const doc = {
      send: async (cmd: any) => {
        const i = cmd.input;
        puts.push(i);
        if (i.ConditionExpression !== 'attribute_not_exists(pk)') throw new Error('an unconditioned spend');
        if (rows.has(i.Item.pk)) throw Object.assign(new Error('spent'), { name: 'ConditionalCheckFailedException' });
        rows.add(i.Item.pk);
        return {};
      },
    };
    const now = () => new Date(NOW);
    const proof = await sign(D);
    const signature = /Signature=([0-9a-f]{64})$/.exec(proof.headers.authorization)![1];
    expect(await spendCallerProof(proof, { doc, table: 'AccessLog', now })).toBe(true);
    expect(await spendCallerProof(proof, { doc, table: 'AccessLog', now })).toBe(false);
    expect(puts[0]).toMatchObject({ TableName: 'AccessLog', Item: { pk: `${SPENT_PROOF_FAMILY}${createHash('sha256').update(signature).digest('hex')}`, sk: 'spent', expiresAt: NOW / 1000 + 360 } });
    expect(JSON.stringify(puts)).not.toContain(signature);
    // ANOTHER PROOF IS ANOTHER SPEND; one with no signature, or a spend that cannot be written, is refused.
    expect(await spendCallerProof(await sign(D, { at: NOW + 1_000 }), { doc, table: 'AccessLog', now })).toBe(true);
    expect(await spendCallerProof({ headers: {}, body: BODY }, { doc, table: 'AccessLog', now })).toBe(false);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await spendCallerProof(await sign(D, { at: NOW + 2_000 }), { doc: { send: async () => { throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); } }, table: 'AccessLog', now })).toBe(false);
    jest.restoreAllMocks();
  });

  it('DENY: a second header of the same name in any case is refused, by STS\'s check and by the spend alike, so a decoy never buys a replay', async () => {
    const proof = await sign(D);
    const decoy = { ...proof, headers: { Authorization: `${proof.headers.authorization.replace(/Signature=[0-9a-f]{64}$/, `Signature=${'a'.repeat(64)}`)}`, ...proof.headers } };
    expect(callerProofHeaders(decoy, 'us-east-1', D, NOW)).toBeNull();
    const puts: unknown[] = [];
    const doc = { send: async (cmd: any) => { puts.push(cmd.input); return {}; } };
    expect(await spendCallerProof(decoy, { doc, table: 'AccessLog', now: () => new Date(NOW) })).toBe(false);
    expect(puts).toEqual([]);
    // EVERY OTHER HEADER TOO: a second host or digest of another case is refused.
    expect(callerProofHeaders({ ...proof, headers: { ...proof.headers, Host: 'sts.us-east-1.amazonaws.com' } }, 'us-east-1', D, NOW)).toBeNull();
    expect(callerProofHeaders({ ...proof, headers: { ...proof.headers, 'X-Ae-Override-Digest': D } }, 'us-east-1', D, NOW)).toBeNull();
    // THE SPENT SIGNATURE IS THE ONE THE CHECKED HEADERS CARRY, whatever case the request names it in.
    const upper = { ...proof, headers: Object.fromEntries(Object.entries(proof.headers).map(([k, v]) => [k === 'authorization' ? 'Authorization' : k, v])) };
    expect(callerProofHeaders(upper, 'us-east-1', D, NOW)).not.toBeNull();
    const rows = new Set<string>();
    const spendDoc = { send: async (cmd: any) => { if (rows.has(cmd.input.Item.pk)) throw Object.assign(new Error('spent'), { name: 'ConditionalCheckFailedException' }); rows.add(cmd.input.Item.pk); return {}; } };
    expect(await spendCallerProof(proof, { doc: spendDoc, table: 'AccessLog', now: () => new Date(NOW) })).toBe(true);
    expect(await spendCallerProof(upper, { doc: spendDoc, table: 'AccessLog', now: () => new Date(NOW) })).toBe(false);
  });

  it('a proof signed ahead of the clock stays spent for as long as it is accepted: its marker outlives its own window', async () => {
    const puts: any[] = [];
    const doc = { send: async (cmd: any) => { puts.push(cmd.input); return {}; } };
    const ahead = NOW + 4 * 60_000;
    expect(await spendCallerProof(await sign(D, { at: ahead }), { doc, table: 'AccessLog', now: () => new Date(NOW) })).toBe(true);
    // ACCEPTED UNTIL FIVE MINUTES AFTER IT WAS SIGNED; KEPT A MINUTE PAST THAT.
    expect(puts[0].Item.expiresAt).toBe(Math.floor(ahead / 1000) + 300 + 60);
    expect(callerProofHeaders(await sign(D, { at: ahead }), 'us-east-1', D, ahead + 5 * 60_000)).not.toBeNull();
    expect(puts[0].Item.expiresAt * 1000).toBeGreaterThan(ahead + 5 * 60_000);
  });
});
