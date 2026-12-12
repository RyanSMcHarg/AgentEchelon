/**
 * ADR-073: a person holds the classifications their groups clear, and each session acts in one.
 *
 * Each case is a refusal the record lists under Proof, at the layer that decides it here: resolution and the vend's choice of
 * classification. IAM's own refusal of a session in a conversation its role does not grant is the deployed half, proven by the
 * credential exchange's existing refusal tests and end to end.
 */
import { ProfileRegistry } from '../lib/profile-registry';
import { DEFAULT_PROFILES_CONFIG, validateProfilesConfig, type ProfilesConfig } from '../lib/config/profiles';

const base = DEFAULT_PROFILES_CONFIG;
const withInteraction = (groupClearance: ProfilesConfig['groupClearance']): ProfilesConfig => ({
  ...base,
  classifications: [
    ...base.classifications.map((c) => (c.value === 'customer' ? { ...c, grants: ['customer', 'customer-interaction'] } : c)),
    { value: 'customer-interaction', profile: 'advisor', grants: ['customer-interaction'], audience: 'shared' },
  ],
  groupClearance: { ...base.groupClearance, ...groupClearance },
} as ProfilesConfig);

describe('a person holds the classifications their groups clear (ADR-073)', () => {
  const reg = new ProfileRegistry(withInteraction({ 'account-team': ['premium', 'customer-interaction'] }));

  it('a group mapped to a list clears for each listed classification', () => {
    expect(reg.clearancesForGroups(['account-team'])).toEqual(['premium', 'customer-interaction']);
    expect(reg.groupClearanceLists()).toEqual({ 'account-team': ['premium', 'customer-interaction'] });
    // A LIST GROUP IS NOT A SINGLE-CLASSIFICATION GROUP: no classification stack builds it.
    expect(reg.groupClearance['account-team']).toBeUndefined();
  });

  it('an account team member reaches premium and the shared classification, and never the outside one', () => {
    const holder = reg.holderForGroups(['account-team']);
    expect(holder.token).toBe('premium');
    expect(reg.holderReaches(holder, 'premium')).toBe(true);
    expect(reg.holderReaches(holder, 'customer-interaction')).toBe(true);
    expect(reg.holderReaches(holder, 'customer')).toBe(false);
    expect(reg.vendTokenFor(holder, 'customer')).toBeUndefined();
  });

  it('a conversation of the shared classification is acted in through its own session, not the premium one', () => {
    const holder = reg.holderForGroups(['account-team']);
    // premium's grants exclude customer-interaction, so the premium role cannot act there: the vend picks the held one that can.
    expect(reg.grantsFor('premium')).not.toContain('customer-interaction');
    expect(reg.vendTokenFor(holder, 'customer-interaction')).toBe('customer-interaction');
    expect(reg.vendTokenFor(holder, 'standard')).toBe('premium');
  });

  it('holding only the shared classification reaches nothing internal', () => {
    const only = new ProfileRegistry(withInteraction({ 'interaction-only': 'customer-interaction' }));
    const holder = only.holderForGroups(['interaction-only']);
    expect(only.holderReaches(holder, 'premium')).toBe(false);
    expect(only.vendTokenFor(holder, 'premium')).toBeUndefined();
  });

  it('among several held classifications that reach a conversation, the vend takes the least reach that does the job', () => {
    const peers = new ProfileRegistry(withInteraction({}));
    const holder = peers.holderOf(['standard', 'premium']);
    // The default is premium (its grants are the union). A basic conversation is reached by the default, so the default is kept.
    expect(holder.token).toBe('premium');
    expect(peers.vendTokenFor(holder, 'basic')).toBe('premium');
    // Held without the union token: standard and customer-interaction. Basic is reached by standard alone.
    const mixed = peers.holderOf(['customer-interaction', 'standard']);
    expect(mixed.token).toBe('standard');
    expect(peers.vendTokenFor(mixed, 'customer-interaction')).toBe('customer-interaction');
  });
});

describe('a group list is refused when it names what no group may clear', () => {
  const refuses = (groupClearance: ProfilesConfig['groupClearance']) => () => validateProfilesConfig(withInteraction(groupClearance));

  it('an outside classification', () => {
    expect(refuses({ 'mixed': ['premium', 'customer'] })).toThrow(/outside classification 'customer'/);
  });

  it('an unknown classification', () => {
    expect(refuses({ 'mixed': ['premium', 'nonesuch'] })).toThrow(/unknown classification 'nonesuch'/);
  });

  it('the admin plane', () => {
    const plane = base.classifications.find((c) => c.adminPlane)!.value;
    expect(refuses({ 'mixed': ['premium', plane] })).toThrow(/admin plane/);
  });

  it('an empty list', () => {
    expect(refuses({ 'empty': [] })).toThrow(/empty list/);
  });

  it('accepts a list of member and shared classifications', () => {
    expect(refuses({ 'account-team': ['premium', 'customer-interaction'] })).not.toThrow();
  });
});
