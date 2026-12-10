/**
 * A SCIM ISSUER'S DIRECTORY ANSWERS OFFLINE (ADR-070 decision 0): who is in an AgentEchelon group, and what a person is cleared for, from
 * what the provider pushed, translated by the issuer's map. Without it an Okta team could not be listed and its people's clearance was
 * undetermined outside a sign-in (dev, 2026-12-01).
 */
import { scimAdapter, scimClearanceSource, providerGroupsFor, translatedGroups } from '../../lambda/src/lib/issuer-seams';
import type { ScimGroupRow, ScimStore, ScimUserRow } from '../../lambda/src/lib/scim/receiver';
import type { TrustedIssuer } from '../../lib/config/issuers';

const JORDAN = '00u1aaaaaaaaaaaaaaaa';
const PRIYA = '00u2bbbbbbbbbbbbbbbb';
const GONE = '00u3cccccccccccccccc';

const okta = {
  id: 'okta', kind: 'oidc', directory: 'scim', provisioning: 'scim',
  clearance: {
    groups: { map: { 'Stratum-Checkout': ['premium', 'checkout'], 'Stratum-Checkout-OnCall': ['premium', 'checkout', 'checkout-on-call'], 'Stratum-AccountTeam': 'premium' } },
    classifications: ['basic', 'standard', 'premium'],
  },
} as unknown as TrustedIssuer;

function store(users: ScimUserRow[], groups: ScimGroupRow[]): ScimStore {
  return {
    getUser: async (s) => users.find((u) => u.subject === s) ?? null,
    putUser: async () => undefined,
    deleteUser: async () => undefined,
    listUsers: async () => users,
    getGroup: async (id) => groups.find((g) => g.id === id) ?? null,
    putGroup: async () => undefined,
    deleteGroup: async () => undefined,
    listGroups: async () => groups,
  };
}

const users: ScimUserRow[] = [
  { subject: JORDAN, userName: 'demo-oncall@example.com', active: true, givenName: 'Jordan', familyName: 'Reyes', email: 'demo-oncall@example.com' },
  { subject: PRIYA, userName: 'demo-priya@example.com', active: true, givenName: 'Priya', familyName: 'Raman' },
  { subject: GONE, userName: 'gone@example.com', active: false },
];
const groups: ScimGroupRow[] = [
  { id: 'g-1', displayName: 'Stratum-Checkout-OnCall', members: [JORDAN] },
  { id: 'g-2', displayName: 'Stratum-Checkout', members: [PRIYA, GONE] },
  { id: 'g-3', displayName: 'Everyone', members: [] },
];

describe('the clearance map, both ways', () => {
  it('names the provider groups behind an AgentEchelon group, and the groups a person\'s provider groups translate to', () => {
    expect(providerGroupsFor(okta, 'checkout-on-call')).toEqual(['Stratum-Checkout-OnCall']);
    expect(providerGroupsFor(okta, 'checkout').sort()).toEqual(['Stratum-Checkout', 'Stratum-Checkout-OnCall']);
    expect(providerGroupsFor(okta, 'admins')).toEqual([]);
    expect(translatedGroups(okta, ['Stratum-Checkout-OnCall']).sort()).toEqual(['checkout', 'checkout-on-call', 'premium']);
    expect(translatedGroups(okta, ['Everyone'])).toEqual([]);
  });
});

describe('a SCIM directory lists a team', () => {
  const dir = scimAdapter(okta, store(users, groups));

  it('lists the members of every provider group behind the AgentEchelon group, a deactivated one as disabled', async () => {
    expect(dir.translates).toBe(true);
    expect((await dir.usersInGroup!('checkout-on-call')).map((r) => [r.subject, r.enabled])).toEqual([[JORDAN, true]]);
    expect((await dir.usersInGroup!('checkout')).map((r) => [r.subject, r.enabled]).sort()).toEqual([[JORDAN, true], [PRIYA, true], [GONE, false]].sort());
  });

  it('lists nobody for a group its map does not name', async () => {
    expect(await dir.usersInGroup!('admins')).toEqual([]);
  });

  it('records a person\'s state and name, and gives no contact for a deactivated one or one never pushed', async () => {
    expect(await dir.record!(JORDAN)).toEqual({ subject: JORDAN, enabled: true, email: 'demo-oncall@example.com', name: 'Jordan Reyes' });
    expect((await dir.record!(GONE))!.enabled).toBe(false);
    expect(await dir.record!('00u9zzzzzzzzzzzzzzzz')).toBeNull();
    expect(await dir.contactOf!(GONE, 'arn')).toBeNull();
    expect(await dir.contactOf!(JORDAN, 'arn')).toEqual({ email: 'demo-oncall@example.com', name: 'Jordan Reyes' });
  });
});

describe('a SCIM issuer\'s clearance is determined offline', () => {
  const clearance = scimClearanceSource(okta, store(users, groups));

  it('is the person\'s pushed groups, translated', async () => {
    expect(((await clearance.heldFor(JORDAN)) as { groups: string[] }).groups.sort()).toEqual(['checkout', 'checkout-on-call', 'premium']);
  });

  it('DENY: a deactivated person, or one the provider never pushed, holds no group', async () => {
    expect(await clearance.heldFor(GONE)).toEqual({ groups: [] });
    expect(await clearance.heldFor('00u9zzzzzzzzzzzzzzzz')).toEqual({ groups: [] });
  });

  it('a store that cannot be read throws, so its reader takes the clearance as undetermined, never a grant', async () => {
    const broken = scimClearanceSource(okta, { ...store(users, groups), getUser: async () => { throw new Error('unavailable'); } });
    await expect(broken.heldFor(JORDAN)).rejects.toThrow('unavailable');
  });
});
