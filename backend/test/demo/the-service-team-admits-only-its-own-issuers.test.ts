/**
 * EACH EDITION'S SERVICE TEAM ADMITS ONLY ITS OWN ISSUER (T1, FR23; integrated/PLAN.md section 5.2). A company signs its people in one
 * way, so each edition's cast signs in one way: the client edition's through the deployment's own pool, the integrated edition's
 * through Okta. Each edition has its own conversation types and its own groups, sharing no name with the other's, and each type names
 * its one issuer by its registry id. A group is read from every issuer that holds groups, so a same-named group's member from any other
 * issuer is refused even where the classification clears them, and a person in both editions' groups is a candidate in one edition's
 * conversations alone: the one-holder on-call has one holder in each edition, never two.
 */
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { resolveAllowedSet, type Directory } from '../../lambda/src/lib/membership-source';
import { INTEGRATED_SERVICE_TEAM, SERVICE_TEAM, serviceTeamDeployFragment, serviceTeamOf } from '../../../demo/portable-assistants/service-team';
import { INTEGRATED_OKTA_ISSUER, integratedDeployFragment } from '../../../demo/portable-assistants/integrated/deployment-config';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const person = (id: string) => `${APP}/user/${id}`;
const TYPES = CONVERSATION_TYPES as Record<string, unknown>;

async function withTypes<T>(types: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const prior = Object.fromEntries(Object.keys(types).map((k) => [k, TYPES[k]]));
  Object.assign(TYPES, types);
  try { return await run(); } finally {
    for (const [k, v] of Object.entries(prior)) if (v) TYPES[k] = v; else delete TYPES[k];
  }
}

/** Each person's groups and the issuers they sign in through, each cleared for premium. */
type Cast = Record<string, { groups: string[]; issuers: string[] }>;
const directoryOf = (cast: Cast): Directory => ({
  personsInGroup: async (group: string) => ({ persons: Object.keys(cast).filter((p) => cast[p].groups.includes(group)).map(person), unminted: [] }),
  personOf: async () => null,
  admins: async () => ({ persons: [], unminted: [] }),
  clearanceOf: async (arn: string) => ({
    state: 'held' as const, token: 'premium', held: ['premium'], groups: [], admin: false, issuers: cast[arn.split('/').pop() || '']?.issuers ?? [],
  }),
  listGroups: async () => [],
  groupsFor: async () => [],
  clearedByGroups: async () => null,
  displayNameFor: async () => null,
  findByAddress: async () => null,
  accountState: async () => 'active' as const,
  contactFor: async () => null,
});

const C = SERVICE_TEAM;
const I = INTEGRATED_SERVICE_TEAM;

/** Jordan Reyes in each edition, the same person to the audience, two people to the deployment: each signed in one way. */
const CAST: Cast = {
  poolJordan: { groups: [C.group, C.onCallGroup], issuers: ['deployment'] },
  oktaJordan: { groups: [I.group, I.onCallGroup], issuers: [INTEGRATED_OKTA_ISSUER.id] },
  // An Okta person left in the client edition's groups, as Okta's groups were translated before each edition had its own: refused there.
  stray: { groups: [C.group, C.onCallGroup], issuers: [INTEGRATED_OKTA_ISSUER.id] },
  customer: { groups: [C.group, I.group], issuers: ['customers'] },
  partner: { groups: [C.group, I.group], issuers: ['okta-partners'] },
};

describe('each edition declares its own types and groups, and one issuer', () => {
  it('the client edition admits the deployment\'s own pool alone, the integrated edition its Okta alone, on every type', () => {
    const client = serviceTeamDeployFragment().conversationTypes;
    const integrated = integratedDeployFragment().conversationTypes;
    expect(integratedDeployFragment().issuers.map((i) => i.id)).toEqual([INTEGRATED_OKTA_ISSUER.id]);
    expect(Object.keys(client).sort()).toEqual([C.incidentType, C.teamType].sort());
    expect(Object.keys(integrated).sort()).toEqual([I.incidentType, I.messagingType, I.teamType].sort());
    for (const t of Object.values(client)) expect(t.admitsIssuers).toEqual(['deployment']);
    for (const t of Object.values(integrated)) expect(t.admitsIssuers).toEqual([INTEGRATED_OKTA_ISSUER.id]);
  });

  it('the two editions share no type and no group, and the Okta entry translates Okta\'s groups to the integrated edition\'s alone', () => {
    const names = (t: typeof C | typeof I) => [t.teamType, t.incidentType, t.messagingType, t.group, t.onCallGroup, t.accountGroup, t.accountLeadGroup];
    expect(names(C).filter((n) => names(I).includes(n))).toEqual([]);
    const translated = Object.values(INTEGRATED_OKTA_ISSUER.clearance.groups.map).flat();
    for (const g of [C.group, C.onCallGroup, C.accountGroup, C.accountLeadGroup]) expect(translated).not.toContain(g);
    for (const g of [I.group, I.onCallGroup, I.accountGroup, I.accountLeadGroup]) expect(translated).toContain(g);
  });

  it('the integrated customer messaging is the platform\'s, with the edition\'s account groups and issuer', () => {
    const { membershipSource, participants, admitsIssuers, ...rest } = integratedDeployFragment().conversationTypes[I.messagingType];
    const { membershipSource: _m, participants: platformParticipants, ...platformRest } = CONVERSATION_TYPES['customer-messaging' as keyof typeof CONVERSATION_TYPES];
    expect(rest).toEqual(platformRest);
    expect(membershipSource).toEqual({ group: I.accountGroup });
    expect(admitsIssuers).toEqual([INTEGRATED_OKTA_ISSUER.id]);
    expect(participants?.participantRoles?.['lead:accounts']).toEqual({ ...platformParticipants?.participantRoles?.['lead:accounts'], from: [{ group: I.accountLeadGroup }] });
  });

  it('an operator names their own issuer, and naming none is refused rather than admitting nobody', () => {
    expect(serviceTeamDeployFragment(['okta-eu'], I).conversationTypes[I.incidentType].admitsIssuers).toEqual(['okta-eu']);
    expect(() => serviceTeamDeployFragment([' '])).toThrow('at least one issuer');
    expect(() => serviceTeamOf('other')).toThrow('neither');
  });
});

describe('a person is a candidate in their own edition\'s conversations alone', () => {
  it('DENY: each edition\'s on-call has one holder, its own Jordan Reyes, though an Okta person sits in the client edition\'s on-call group', async () => {
    const types = { ...serviceTeamDeployFragment().conversationTypes, ...integratedDeployFragment().conversationTypes };
    await withTypes(types, async () => {
      const client = await resolveAllowedSet({ group: C.onCallGroup }, C.classification, APP, directoryOf(CAST), C.incidentType);
      const integrated = await resolveAllowedSet({ group: I.onCallGroup }, I.classification, APP, directoryOf(CAST), I.incidentType);
      expect([...client.admitted]).toEqual([person('poolJordan')]);
      expect(client.refused).toEqual([person('stray')]);
      expect([...integrated.admitted]).toEqual([person('oktaJordan')]);
    });
  });

  it('DENY: a same-named group in a customers\' pool or another Okta admits nobody in either edition', async () => {
    const types = { ...serviceTeamDeployFragment().conversationTypes, ...integratedDeployFragment().conversationTypes };
    await withTypes(types, async () => {
      for (const [team, admitted] of [[C, ['poolJordan']], [I, ['oktaJordan']]] as const) {
        const set = await resolveAllowedSet({ group: team.group }, team.classification, APP, directoryOf(CAST), team.teamType);
        expect([...set.admitted].sort()).toEqual(admitted.map(person).sort());
        expect(set.refused).toEqual(expect.arrayContaining([person('customer'), person('partner')]));
      }
    });
  });
});
