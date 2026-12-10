/**
 * A PERSON THE DEPLOYMENT'S OWN APP MAKES KNOWN IS NEW UNTIL THEIR FIRST SIGN-IN (DESIGN-EVENT-TARGETS section 14.5, ADR-070 decision 0).
 *
 * The apps provisioner writes a subject of an issuer that mints at first sign-in exactly as that sign-in would (`admitBeforeSignIn`):
 * an `active` row and its AppInstanceUser, marked `awaitingFirstSignIn`. This suite proves:
 *
 *  - only the apps caller does it, only for its own issuers, never a `provisioned-only` one, and never naming an existing person;
 *  - a subject that already has a row is resolved and left as it is, and a revoked one is refused;
 *  - the first sign-in resolves to that same person and is the first (`firstSignIn`), once, even when two race; a later one is not;
 *  - until then the edge treats the subject as one with no row, so its token reaches the exchange alone.
 */
import { handleProvision } from '../lambda/src/provision-subject';
import { admitBeforeSignIn, identityStateOf, mintOrResolvePerson, PersonNotActive, revokedMarkerKey } from '../lambda/src/lib/person-identity';
import { compactIssuers, issuerRegistry, runtimeIssuers } from '../lib/config/issuers';
import { defaultProfileRegistry as profiles } from '../lib/profile-registry';
import { __resetTrustedIssuersForTests } from '../lambda/src/lib/trusted-issuers';
import { generateKeyPairSync } from 'crypto';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const TABLE = 'identities';
const SUBJECT = '7d3a1f80-1111-4222-8333-444455556666';
const KEY = (generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
const REGISTRY = [
  { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true },
  { id: 'site-pool', kind: 'cognito-pool', pool: 'us-east-1_site', audience: ['siteclient'], clearance: { fixed: ['basic'], classifications: ['basic'] } },
  {
    id: 'salesforce-org', kind: 'host-assertion', issuer: 'https://example.my.salesforce.com', allowedOrigins: ['https://example.lightning.force.com'],
    hostAssertion: { publicKeys: { k1: KEY } }, clearance: { mapping: { claim: 'permsets', values: { AE_Sales: 'standard' } }, classifications: ['basic', 'standard'] },
  },
];

type Row = Record<string, any>;
function table() {
  const rows = new Map<string, Row>();
  const writes: string[] = [];
  const doc = {
    send: jest.fn(async (cmd: any) => {
      const name = cmd.constructor?.name as string;
      const input = cmd.input;
      if (name === 'GetCommand') return { Item: rows.get(input.Key.issuerSubject) };
      if (name === 'PutCommand') {
        if (rows.has(input.Item.issuerSubject)) throw Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' });
        rows.set(input.Item.issuerSubject, input.Item);
        writes.push(`put ${input.Item.issuerSubject}`);
        return {};
      }
      if (name === 'UpdateCommand') {
        // The one update here: REMOVE awaitingFirstSignIn, only while it is set.
        expect(input.UpdateExpression).toBe('REMOVE awaitingFirstSignIn');
        const row = rows.get(input.Key.issuerSubject);
        if (!row || row.awaitingFirstSignIn !== true) throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
        const { awaitingFirstSignIn: _cleared, ...rest } = row;
        rows.set(input.Key.issuerSubject, rest);
        writes.push(`first ${input.Key.issuerSubject}`);
        return {};
      }
      throw new Error(`unexpected ${name}`);
    }),
  };
  const created: string[] = [];
  const chime = {
    send: jest.fn(async (cmd: any) => {
      if (cmd.constructor?.name === 'CreateAppInstanceUserCommand') {
        if (created.includes(cmd.input.AppInstanceUserId)) throw Object.assign(new Error('exists'), { name: 'ConflictException' });
        created.push(cmd.input.AppInstanceUserId);
      }
      return {};
    }),
  };
  const deps = { doc, chime, table: TABLE, appInstanceArn: APP, audit: jest.fn(async () => undefined) };
  return { rows, writes, deps, created };
}

beforeAll(() => {
  process.env.TRUSTED_ISSUERS = JSON.stringify(compactIssuers(runtimeIssuers(issuerRegistry(REGISTRY, profiles), 'us-east-1_pool', 'us-east-1', 'test-instance')));
  __resetTrustedIssuersForTests();
});
afterAll(() => {
  delete process.env.TRUSTED_ISSUERS;
  __resetTrustedIssuersForTests();
});

const KEY_OF = `site-pool|${SUBJECT}`;
const request = (over: Record<string, unknown> = {}) => ({ op: 'admitBeforeSignIn', issuer: 'site-pool', subject: SUBJECT, actor: 'site', ...over });
const apps = (t: ReturnType<typeof table>, issuers = ['site-pool']) => (raw: unknown) => handleProvision(raw, { caller: 'apps', issuers, appInstanceArn: APP, identity: t.deps });

describe('the apps provisioner makes its own issuers\' people known, and nothing else', () => {
  it('writes the person as their first sign-in would, marked as awaiting it, and creates them', async () => {
    const t = table();
    const answer = await apps(t)(request());
    expect(answer).toMatchObject({ ok: true, state: 'admitted', created: true });
    const row = t.rows.get(KEY_OF)!;
    expect(row).toMatchObject({ status: 'active', issuer: 'site-pool', awaitingFirstSignIn: true });
    expect(row.personArn).toBe((answer as { personArn: string }).personArn);
    expect(t.created).toHaveLength(1);
    expect(row.personArn).toBe(`${APP}/user/${t.created[0]}`);
  });

  it('refuses a provisioned-only issuer, an issuer not its own, an existing person, and any other operation', async () => {
    const t = table();
    expect(await apps(t, ['site-pool', 'salesforce-org'])(request({ issuer: 'salesforce-org' }))).toMatchObject({ ok: false, code: 'ISSUER_NOT_PROVISIONABLE' });
    expect(await apps(t, [])(request())).toMatchObject({ ok: false, code: 'ISSUER_NOT_PROVISIONABLE' });
    expect(await apps(t)(request({ appInstanceUserArn: `${APP}/user/0190a000-0000-7000-8000-000000000001` }))).toMatchObject({ ok: false, code: 'NOT_THIS_CALLER' });
    expect(await apps(t)(request({ op: 'provisionSubject' }))).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    for (const bad of [request({ subject: '' }), request({ subject: 'a|b' }), request({ actor: '' }), null]) {
      expect(await apps(t)(bad)).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    }
    expect(t.writes).toEqual([]);
    expect(t.created).toEqual([]);
  });

  it('never gives another caller the operation', async () => {
    const t = table();
    for (const caller of ['admin', 'connectors'] as const) {
      expect(await handleProvision(request(), { caller, issuers: ['site-pool'], appInstanceArn: APP, identity: t.deps })).toMatchObject({ ok: false });
    }
    expect(t.writes).toEqual([]);
  });

  it('leaves a subject who already signed in as they are, and refuses a revoked one', async () => {
    const t = table();
    const signedIn = await mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    const answer = await apps(t)(request());
    expect(answer).toMatchObject({ ok: true, state: 'admitted', personArn: signedIn.personArn, created: false });
    expect(t.rows.get(KEY_OF)!.awaitingFirstSignIn).toBeUndefined();

    const r = table();
    r.rows.set(revokedMarkerKey('site-pool', 'gone'), { issuerSubject: revokedMarkerKey('site-pool', 'gone') });
    expect(await apps(r)(request({ subject: 'gone' }))).toMatchObject({ ok: true, state: 'exists', status: 'revoked' });
    await expect(admitBeforeSignIn({ issuer: 'site-pool', subject: 'gone' }, r.deps)).rejects.toBeInstanceOf(PersonNotActive);
    expect(r.created).toEqual([]);
  });
});

describe('the first sign-in is the person\'s first, once', () => {
  it('resolves to the person made known, clears the mark, and is the first sign-in; the next one is not', async () => {
    const t = table();
    const early = await admitBeforeSignIn({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    expect(early.firstSignIn).toBe(false);
    const first = await mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT, name: 'Ada' }, t.deps);
    expect(first).toMatchObject({ personArn: early.personArn, created: false, firstSignIn: true });
    expect(t.rows.get(KEY_OF)!.awaitingFirstSignIn).toBeUndefined();
    const again = await mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    expect(again).toMatchObject({ personArn: early.personArn, firstSignIn: false });
  });

  it('is the first for one of two racing sign-ins alone', async () => {
    const t = table();
    await admitBeforeSignIn({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    const [a, b] = await Promise.all([
      mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT }, t.deps),
      mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT }, t.deps),
    ]);
    expect([a.firstSignIn, b.firstSignIn].filter(Boolean)).toHaveLength(1);
    expect(a.personArn).toBe(b.personArn);
  });

  it('is the first for a subject minted at sign-in too, and making them known later changes nothing', async () => {
    const t = table();
    const minted = await mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    expect(minted).toMatchObject({ created: true, firstSignIn: true });
    await admitBeforeSignIn({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    expect(t.rows.get(KEY_OF)!.awaitingFirstSignIn).toBeUndefined();
  });

  it('is a subject with no row to the edge until then, and the person after', async () => {
    const t = table();
    const early = await admitBeforeSignIn({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    expect(await identityStateOf('site-pool', SUBJECT, t.deps)).toEqual({ state: 'active', personArn: early.personArn, awaitingFirstSignIn: true });
    await mintOrResolvePerson({ issuer: 'site-pool', subject: SUBJECT }, t.deps);
    expect(await identityStateOf('site-pool', SUBJECT, t.deps)).toEqual({ state: 'active', personArn: early.personArn });
  });
});
