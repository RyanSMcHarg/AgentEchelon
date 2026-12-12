/**
 * A SHARED CLASSIFICATION HOLDS THE DEPLOYMENT'S OWN PEOPLE AND PEOPLE FROM OUTSIDE IT, AND REACHES NOTHING ITSELF
 * (SPEC-CONVERSATION-SECURITY, "The shared audience").
 *
 * The set here is the field-service shape in generic names: `customer-side` is a shared classification, `crew` a member
 * classification granting it, `desk` a member classification granting the internal set, the shared one and `crew`, and
 * the shipped `customer` an outside one. Each claim is a synth refusal, a reach the registry answers, or the IAM layer:
 *
 *   - a customer, holding the shared classification alone, reaches it and nothing else;
 *   - a crew member reaches the shared one and their own, never the internal set;
 *   - a desk employee reaches the internal set, the shared one and the crew's;
 *   - an employee with neither the desk group nor the crew group reaches neither the crew's nor the shared one;
 *   - synth refuses a shared classification granting anything but itself, a shared one declaring Battle Mode or the
 *     briefing, a member classification granting an outside one, and an issuer reaching an outside classification beside
 *     a member one;
 *   - an issuer whose people reach only shared classifications is for outside people, so `admin: true` is refused;
 *   - content whose classification cannot be established is never stamped at a shared classification;
 *   - the roles that serve every conversation are denied on a shared one, as on an outside one.
 */
import * as cdk from 'aws-cdk-lib';
import { DEFAULT_PROFILES_CONFIG, validateProfilesConfig, type ProfilesConfig, type DeploymentClassification } from '../lib/config/profiles';
import { ProfileRegistry } from '../lib/profile-registry';
import { issuerErrors, issuerClassificationsOf } from '../lib/config/issuers';
import { EVERY_CLASSIFICATION, membershipAsAssistantStatements, neverAnOutsideConversation } from '../lib/stacks/agent-classification-common';

const shipped = (v: string) => DEFAULT_PROFILES_CONFIG.classifications.find((c) => c.value === v)!;
const TOPOLOGY = shipped('customer').topology!;
const small = (c: Partial<DeploymentClassification> & Pick<DeploymentClassification, 'value' | 'profile' | 'grants'>): DeploymentClassification => ({
  models: { selected: ['haiku'], default: 'haiku' }, topology: TOPOLOGY, ...c,
});

function config(over: (c: DeploymentClassification[]) => DeploymentClassification[] = (c) => c): ProfilesConfig {
  const classifications = over([
    shipped('basic'), shipped('standard'), { ...shipped('premium'), roles: undefined, roleContext: undefined },
    small({ value: 'customer-side', profile: 'side-desk', audience: 'shared', grants: ['customer-side'] }),
    small({ value: 'crew', profile: 'crew-assist', grants: ['customer-side', 'crew'] }),
    small({ value: 'desk', profile: 'desk-assist', grants: ['basic', 'standard', 'premium', 'customer-side', 'crew', 'desk'] }),
    { ...shipped('customer'), grants: ['customer', 'customer-side'] },
    shipped('admin'),
  ]);
  const profile = (name: string) => DEFAULT_PROFILES_CONFIG.profiles.find((p) => p.name === name)!;
  const own = (name: string) => ({ name, displayName: name, modelKey: 'haiku', classifierMode: 'llm' as const, timeoutSeconds: 30, contextScope: 'granted' as const });
  return {
    classifications,
    profiles: [profile('concierge'), profile('analyst'), profile('advisor'), profile('liaison'), profile('admin-agent'), own('side-desk'), own('crew-assist'), own('desk-assist')],
    groupClearance: { basic: 'basic', standard: 'standard', premium: 'premium', admins: 'admin', crew: 'crew', desk: 'desk' },
  };
}

describe('who reaches what', () => {
  const registry = new ProfileRegistry(config());
  const reach = (groups: string[]) => registry.reachOf(registry.holderForGroups(groups));

  it('validates, and the shared audience is read from the declaration', () => {
    expect(() => validateProfilesConfig(config())).not.toThrow();
    expect(registry.sharedClassificationValues()).toEqual(['customer-side']);
    expect(registry.audienceOf('customer-side')).toBe('shared');
    expect(registry.memberClassificationValues()).toContain('customer-side');
    expect(registry.outsideClassificationValues()).toEqual(['customer']);
  });

  it('a customer holding the shared classification alone is that classification, and reaches nothing else', () => {
    expect(registry.tokenForHeldClassifications(['customer-side'])).toBe('customer-side');
    const holder = registry.holderOf(['customer-side']);
    expect(registry.reachOf(holder)).toEqual(['customer-side']);
    // DENY: a customer reaches no crew conversation and no internal one.
    expect(registry.holderReaches(holder, 'crew')).toBe(false);
    expect(registry.holderReaches(holder, 'basic')).toBe(false);
  });

  it('a crew member reaches the shared classification and their own, and no internal one', () => {
    expect(reach(['crew'])).toEqual(['customer-side', 'crew']);
    expect(reach(['crew'])).not.toContain('basic');
  });

  it('a desk employee reaches the internal set, a shared conversation and a crew conversation', () => {
    expect(registry.holderForGroups(['premium', 'desk']).token).toBe('desk');
    expect(reach(['premium', 'desk'])).toEqual(expect.arrayContaining(['basic', 'standard', 'premium', 'customer-side', 'crew']));
    // AN EMPLOYEE IN PREMIUM AND THE CREW holds both (ADR-073): no declared classification has to equal the union. They sign in
    // at premium, and a crew conversation is acted in through a crew session, never the premium one.
    const both = registry.holderForGroups(['premium', 'crew']);
    expect(both.token).toBe('premium');
    expect(registry.vendTokenFor(both, 'crew')).toBe('crew');
    expect(registry.reachOf(both)).toEqual(expect.arrayContaining(['premium', 'crew', 'customer-side']));
  });

  it('DENY: an employee with neither the desk group nor the crew group reaches no crew conversation and no shared one', () => {
    for (const groups of [['basic'], ['standard'], ['premium'], ['basic', 'standard', 'premium']]) {
      expect(reach(groups)).not.toContain('crew');
      expect(reach(groups)).not.toContain('customer-side');
    }
  });

  it('content that cannot be classified is never stamped at a shared or an outside classification', () => {
    expect(registry.failClosedContentValue).not.toBe('customer-side');
    expect(registry.failClosedContentValue).not.toBe('customer');
    // Even where the shared classification is the one the fewest holders reach.
    const only = new ProfileRegistry(config((c) => c.map((x) => (x.value === 'desk' ? { ...x, grants: ['basic', 'standard', 'premium', 'crew', 'desk'] } : x))));
    expect(only.failClosedContentValue).not.toBe('customer-side');
  });
});

describe('synth refuses the shapes that would weaken the rule', () => {
  const refused = (over: (c: DeploymentClassification[]) => DeploymentClassification[], pattern: RegExp) =>
    expect(() => validateProfilesConfig(config(over))).toThrow(pattern);

  it('a shared classification granting anything but itself', () => {
    refused((c) => c.map((x) => (x.value === 'customer-side' ? { ...x, grants: ['customer-side', 'basic'] } : x)), /shared classification 'customer-side' grants only itself/);
  });

  it('a shared classification declaring Battle Mode, or holding the briefing', () => {
    refused((c) => c.map((x) => (x.value === 'customer-side' ? { ...x, battleCapable: true } : x)), /declares battleCapable/);
    refused((c) => c.map((x) => (x.value === 'customer-side' ? { ...x, holdsBriefing: true } : x.value === 'standard' ? { ...x, holdsBriefing: false } : x)), /is a shared classification; a briefing/);
  });

  it('a member classification granting the outside customer classification', () => {
    refused((c) => c.map((x) => (x.value === 'desk' ? { ...x, grants: [...x.grants, 'customer'] } : x)), /grants the outside classification 'customer'/);
  });

  it('an outside classification granting a member one', () => {
    refused((c) => c.map((x) => (x.value === 'customer' ? { ...x, grants: ['customer', 'basic'] } : x)), /grants itself and shared classifications only/);
  });

  it('an audience that is not members, outside or shared', () => {
    refused((c) => c.map((x) => (x.value === 'customer-side' ? { ...x, audience: 'both' as never } : x)), /audience must be 'members', 'outside' or 'shared'/);
  });
});

describe('an issuer for outside people', () => {
  const registry = new ProfileRegistry(config());
  const errors = (entry: Record<string, unknown>) => issuerErrors([
    { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true }, admin: true },
    entry,
  ], registry, { capabilities: [] });
  const customerPool = (clearance: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    id: 'customers', kind: 'cognito-pool', pool: 'us-east-1_Customers', audience: ['customer-client'], clearance, outsidePeople: true, ...extra,
  });

  it('reaches the shared classification alone, or beside the outside one', () => {
    expect(errors(customerPool({ fixed: ['customer-side'], classifications: ['customer-side'] }))).toEqual([]);
    expect(errors(customerPool({ fixed: ['customer'], classifications: ['customer', 'customer-side'] }))).toEqual([]);
  });

  it('DENY: never reaches a member classification, marked or not', () => {
    expect(errors(customerPool({ fixed: ['customer'], classifications: ['customer', 'basic'] })).join('\n'))
      .toMatch(/classifications name "basic", one of the deployment's own; an issuer for outside people/);
    // A customer pool mis-declared with a member classification beside the shared one is refused, not read as staff.
    expect(errors(customerPool({ fixed: ['customer-side'], classifications: ['customer-side', 'premium'] })).join('\n'))
      .toMatch(/classifications name "premium", one of the deployment's own/);
    expect(errors(customerPool({ fixed: ['customer'], classifications: ['customer', 'basic'] }, { outsidePeople: undefined })).join('\n'))
      .toMatch(/outside classification "customer" beside the deployment's own \("basic"\); an issuer for outside people declares outsidePeople: true/);
  });

  it('DENY: an entry that reaches an outside classification declares outsidePeople', () => {
    expect(errors(customerPool({ fixed: ['customer'], classifications: ['customer'] }, { outsidePeople: undefined })).join('\n'))
      .toMatch(/declares outsidePeople: true/);
  });

  it('DENY: an unmarked entry reaching only a shared classification is refused, and a marked one lists its classifications', () => {
    expect(errors(customerPool({ fixed: ['customer-side'], classifications: ['customer-side'] }, { outsidePeople: undefined })).join('\n'))
      .toMatch(/name the shared classification "customer-side" and no classification of the deployment's own/);
    expect(errors({ id: 'customers', kind: 'cognito-federated', pool: 'us-east-1_Customers', providerName: 'X', clearance: { groups: { map: { A: 'crew' }, emptyGroupsSent: true } }, outsidePeople: true }).join('\n'))
      .toMatch(/an issuer for outside people lists its classifications/);
  });

  it('an entry for the deployment\'s own people reaches a shared classification only by listing it beside a member one', () => {
    expect(errors({ id: 'staff', kind: 'cognito-pool', pool: 'us-east-1_Staff', audience: ['staff'], clearance: { groups: true, classifications: ['customer-side', 'crew'] } })).toEqual([]);
    // With no list, a groups source reaches every member classification but the shared ones.
    expect(issuerClassificationsOf({ clearance: { groups: true } }, registry)).not.toContain('customer-side');
  });

  it('DENY: an issuer whose people reach only shared conversations never declares admin: true', () => {
    expect(errors(customerPool({ fixed: ['customer-side'], classifications: ['customer-side'] }, { admin: true })).join('\n'))
      .toMatch(/an issuer for outside people cannot declare admin: true/);
  });
});

describe('the roles that serve every conversation are denied on a shared one', () => {
  const stack = new cdk.Stack(new cdk.App(), 'S');
  const appInstance = `arn:aws:chime:us-east-1:${stack.account}:app-instance/x`;

  it('carries a denial for the shared audience beside the outside one and the absent one', () => {
    const denied = neverAnOutsideConversation('S', appInstance, ['chime:CreateChannelMembership']).map((s) => s.toStatementJson());
    expect(denied.map((s) => [s.Sid, s.Effect, s.Condition])).toEqual([
      ['SNeverAnOutsideConversation', 'Deny', { StringEquals: { 'aws:ResourceTag/audience': 'outside' } }],
      ['SNeverASharedConversation', 'Deny', { StringEquals: { 'aws:ResourceTag/audience': 'shared' } }],
      ['SNeverAConversationWithNoAudience', 'Deny', { Null: { 'aws:ResourceTag/audience': 'true' } }],
    ]);
    const shared = membershipAsAssistantStatements('S', appInstance, EVERY_CLASSIFICATION).map((s) => s.toStatementJson());
    expect(shared.some((s) => s.Effect === 'Deny' && s.Condition?.StringEquals?.['aws:ResourceTag/audience'] === 'shared')).toBe(true);
  });
});
