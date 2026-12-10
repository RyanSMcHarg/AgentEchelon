/**
 * AN IDENTITY PROVIDER IS ADDED BY ONE ADAPTER AND ONE REGISTRY ENTRY (SPEC-CONNECTORS, "Linking from the identity provider's
 * assignment"; the second shape that proves the linker is provider-neutral).
 *
 * `keyring` is a minimal test identity provider: its own event shape, its own ids, its own API on its own origin with a static key,
 * and its own field for the vendor account. It is added here by its adapter and one registry entry beside Okta's, and nothing else
 * changes: the same linker links an assignment, unlinks an unassignment, refuses a forged event and a conflict, and its declarations
 * pass the same synth checks. The linker names no provider.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { handleLinkerInput, IDP_VIA, type LinkerDeps } from '../../lambda/src/lib/idp-account-linker';
import { IDP_ADAPTERS } from '../../lambda/src/lib/idp-provisioning/registry';
import { IdpUnavailable, type IdpProvisioningAdapter, type IdpAssignment } from '../../lambda/src/lib/idp-provisioning/adapter';
import { IDP_PROVISIONING, accountProvisioningErrors, provisionedByErrors, runtimeIdpProvisioning, idpProvisioningEventPattern, type IdpProvisioningDefinition } from '../../lib/config/idp-provisioning';
import type { RuntimeConnector } from '../../lib/config/connectors';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const JANE = '0192a000-0000-7000-8000-00000000000a';
const OMAR = '0192a000-0000-7000-8000-00000000000b';
const arnOf = (id: string) => `${APP}/user/${id}`;
const KR_ORIGIN = 'https://acme.keyring.example';
const KR_SOURCE = 'aws.partner/keyring.example/acme';
const KR_ID = /^kr-[0-9]{3,8}$/;
const TOOL = /^tl-[0-9]{1,4}$/;

// ── THE SECOND SHAPE: keyring, a test identity provider, by one registry entry and one adapter ──────────────────────────────
const KEYRING: IdpProvisioningDefinition = {
  kinds: ['oidc'],
  eventSource: { pattern: /^aws\.partner\/keyring\.example\/[a-z]+$/, shape: 'aws.partner/keyring.example/<org>', detailType: 'Keyring Change' },
  eventTypes: ['grant.added', 'grant.removed', 'member.disabled'],
  apiOrigin: { pattern: /^https:\/\/[a-z]+\.keyring\.example$/, shape: 'https://<org>.keyring.example' },
  accountFields: ['toolAccount'],
  appId: TOOL,
  userId: KR_ID,
};

type Grant = { live: boolean; toolAccount?: string };
function keyringAdapter(state: { members: Map<string, boolean>; grants: Map<string, Grant> }, calls: string[]): IdpProvisioningAdapter {
  const get = (url: string, key: unknown) => {
    if (!url.startsWith(`${KR_ORIGIN}/`)) throw new Error('another host');
    if (key !== 'static-key') throw new IdpUnavailable('refused');
    calls.push(url);
  };
  return {
    adapter: 'keyring',
    hintsOf: (detail) => {
      const d = detail as { kind?: unknown; member?: unknown; tool?: unknown } | null;
      if (!d || !KEYRING.eventTypes.includes(String(d.kind)) || typeof d.member !== 'string' || !KR_ID.test(d.member)) return [];
      return typeof d.tool === 'string' && TOOL.test(d.tool) ? [{ userId: d.member, appId: d.tool }] : [{ userId: d.member }];
    },
    user: async (_p, userId, d) => {
      get(`${KR_ORIGIN}/members/${userId}`, await d.secret());
      return !state.members.has(userId) ? 'gone' : state.members.get(userId) ? 'active' : 'inactive';
    },
    assignment: async (_p, appId, userId, d): Promise<IdpAssignment> => {
      get(`${KR_ORIGIN}/tools/${appId}/grants/${userId}`, await d.secret());
      const g = state.grants.get(`${appId}#${userId}`);
      if (!g) return { state: 'absent' };
      return { state: g.live ? 'active' : 'inactive', fields: g.toolAccount ? { toolAccount: g.toolAccount } : {} as Record<string, string> };
    },
    assignments: async (_p, appId, d) => {
      get(`${KR_ORIGIN}/tools/${appId}/grants`, await d.secret());
      return [...state.grants.entries()].filter(([k]) => k.startsWith(`${appId}#`)).map(([k, g]) => ({
        userId: k.split('#')[1], assignment: { state: g.live ? 'active' : 'inactive', fields: g.toolAccount ? { toolAccount: g.toolAccount } : {} } as IdpAssignment,
      }));
    },
  };
}

const PD: RuntimeConnector = { id: 'pagerduty', vendor: 'pagerduty', capabilities: [], subscribes: [], namespace: 'pagerduty', provisionedBy: { issuer: 'corp', app: 'tl-7', field: 'toolAccount' } };

function world() {
  const ids = new Map<string, Record<string, unknown>>();
  const audit: Array<Record<string, unknown>> = [];
  const notices: string[] = [];
  const calls: string[] = [];
  const state = { members: new Map([['kr-100', true], ['kr-200', true]]), grants: new Map<string, Grant>() };
  ids.set('corp|kr-100', { issuerSubject: 'corp|kr-100', personArn: arnOf(JANE), issuer: 'corp', status: 'active' });
  ids.set('corp|kr-200', { issuerSubject: 'corp|kr-200', personArn: arnOf(OMAR), issuer: 'corp', status: 'active' });
  const cond = (name: string) => Object.assign(new Error(name), { name });
  const doc = {
    async send(cmd: any) {
      const n = cmd.constructor.name;
      const i = cmd.input;
      if (n === 'GetCommand') return { Item: ids.get(i.Key.issuerSubject) };
      if (n === 'PutCommand') {
        if (ids.has(i.Item.issuerSubject)) throw cond('ConditionalCheckFailedException');
        ids.set(i.Item.issuerSubject, { ...i.Item });
        return {};
      }
      if (n === 'DeleteCommand') {
        if (ids.get(i.Key.issuerSubject)?.personArn !== i.ExpressionAttributeValues[':me']) throw cond('ConditionalCheckFailedException');
        ids.delete(i.Key.issuerSubject);
        return {};
      }
      // A PERSON'S ROWS BY `byPerson` (`:p`), A NAMESPACE'S BY `byIssuer` (`:ns`), as the linker's two Queries ask; no Scan.
      if (n === 'QueryCommand' && i.IndexName === 'byPerson') return { Items: [...ids.values()].filter((r) => r.personArn === i.ExpressionAttributeValues[':p']).map((r) => ({ issuerSubject: r.issuerSubject, personArn: r.personArn })) };
      if (n === 'QueryCommand' && i.IndexName === 'byIssuer') return { Items: [...ids.values()].filter((r) => r.issuer === i.ExpressionAttributeValues[':ns']).map((r) => ({ issuerSubject: r.issuerSubject, personArn: r.personArn })) };
      throw new Error(`unexpected ${n}`);
    },
  };
  const deps: LinkerDeps = {
    doc,
    identitiesTable: 'Identities',
    provisioning: runtimeIdpProvisioning([{ id: 'corp', accountProvisioning: { adapter: 'keyring', eventSource: KR_SOURCE, apiOrigin: KR_ORIGIN } }], [PD]),
    connectors: [PD],
    adapters: IDP_ADAPTERS,
    api: () => ({ fetch: (async () => { throw new Error('keyring calls no fetch here'); }) as never, secret: async () => 'static-key', now: () => new Date('2026-11-25T12:00:00Z'), random: (n) => Buffer.alloc(n) }),
    audit: async (line) => { audit.push(line); },
    refusal: async () => undefined,
    notice: async (n) => { notices.push(n.messageType); return true; },
  };
  return { deps, ids, audit, notices, calls, state };
}

const ev = (kind: string, member: string, tool?: string) => ({ source: KR_SOURCE, 'detail-type': 'Keyring Change', detail: { kind, member, ...(tool ? { tool } : {}) } });

describe('keyring is added by its adapter and one registry entry, and the linker does not change', () => {
  let w: ReturnType<typeof world>;
  beforeAll(() => {
    (IDP_PROVISIONING as Record<string, IdpProvisioningDefinition>).keyring = KEYRING;
  });
  afterAll(() => {
    delete (IDP_PROVISIONING as Record<string, IdpProvisioningDefinition>).keyring;
    delete IDP_ADAPTERS.keyring;
  });
  beforeEach(() => {
    w = world();
    IDP_ADAPTERS.keyring = keyringAdapter(w.state, w.calls);
  });

  it('its declarations pass the same synth checks, and its rule takes its own shapes', () => {
    expect(accountProvisioningErrors({ kind: 'oidc', accountProvisioning: { adapter: 'keyring', eventSource: KR_SOURCE, apiOrigin: KR_ORIGIN } }, 'corp')).toEqual([]);
    expect(provisionedByErrors({ id: 'pagerduty', vendor: 'pagerduty', provisionedBy: { issuer: 'corp', app: 'tl-7', field: 'toolAccount' } }, 'c', [{ id: 'corp', accountProvisioning: { adapter: 'keyring' } }], new Map())).toEqual([]);
    expect(provisionedByErrors({ id: 'pagerduty', vendor: 'pagerduty', provisionedBy: { issuer: 'corp', app: 'tl-7', field: 'externalId' } }, 'c', [{ id: 'corp', accountProvisioning: { adapter: 'keyring' } }], new Map()).join('')).toMatch(/field is one of toolAccount/);
    expect(idpProvisioningEventPattern({ adapter: 'keyring', eventSource: KR_SOURCE })).toEqual({ source: [KR_SOURCE], 'detail-type': ['Keyring Change'], detail: { eventType: KEYRING.eventTypes } });
  });

  it('a grant links its declared field\'s account, through the same writeLink, and its removal unlinks', async () => {
    w.state.grants.set('tl-7#kr-100', { live: true, toolAccount: 'PJANE01' });
    expect((await handleLinkerInput(ev('grant.added', 'kr-100', 'tl-7'), w.deps)).map((o) => o.result)).toEqual(['linked']);
    expect(w.ids.get('pagerduty|PJANE01')).toMatchObject({ personArn: arnOf(JANE), via: IDP_VIA, provisionedFrom: 'corp#tl-7' });
    w.state.grants.delete('tl-7#kr-100');
    expect((await handleLinkerInput(ev('grant.removed', 'kr-100', 'tl-7'), w.deps)).map((o) => o.result)).toEqual(['unlinked']);
    w.state.grants.set('tl-7#kr-100', { live: true, toolAccount: 'PJANE01' });
    await handleLinkerInput(ev('grant.added', 'kr-100', 'tl-7'), w.deps);
    w.state.members.set('kr-100', false);
    expect((await handleLinkerInput(ev('member.disabled', 'kr-100'), w.deps)).map((o) => o.result)).toEqual(['unlinked']);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
  });

  it('DENY: a forged grant links nothing, a conflict is refused and told, an undeclared tool is never read', async () => {
    expect((await handleLinkerInput(ev('grant.added', 'kr-100', 'tl-7'), w.deps)).map((o) => o.result)).toEqual(['unchanged']);
    w.ids.set('pagerduty|PSHARED1', { issuerSubject: 'pagerduty|PSHARED1', personArn: arnOf(OMAR), issuer: 'pagerduty', status: 'active' });
    w.state.grants.set('tl-7#kr-100', { live: true, toolAccount: 'PSHARED1' });
    expect((await handleLinkerInput(ev('grant.added', 'kr-100', 'tl-7'), w.deps)).map((o) => o.result)).toEqual(['conflict']);
    expect(w.notices).toEqual(['idp-link-conflict']);
    const before = w.calls.length;
    expect((await handleLinkerInput(ev('grant.added', 'kr-100', 'tl-9'), w.deps)).map((o) => o.result)).toEqual(['undeclared-app']);
    expect(w.calls.length).toBe(before);
  });

  it('the operator\'s catch-up runs on keyring unchanged: its removals by the connector\'s rows, then each current grant', async () => {
    w.state.grants.set('tl-7#kr-200', { live: true, toolAccount: 'POMAR01' });
    // JANE'S GRANT WENT WITH NO EVENT: her row is found by the connector's namespace and removed.
    w.ids.set('pagerduty|PJANE01', { issuerSubject: 'pagerduty|PJANE01', personArn: arnOf(JANE), issuer: 'pagerduty', status: 'active' });
    const out = await handleLinkerInput({ op: 'reconcile', issuer: 'corp' }, w.deps);
    expect(out.map((o) => [o.userId, o.result])).toEqual([['kr-100', 'unlinked'], ['kr-200', 'linked']]);
    expect(w.ids.has('pagerduty|PJANE01')).toBe(false);
  });

  it('the linker names no provider: every provider branch is in an adapter', () => {
    const linker = readFileSync(join(__dirname, '../../lambda/src/lib/idp-account-linker.ts'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(linker).not.toMatch(/okta|keyring/i);
  });
});
