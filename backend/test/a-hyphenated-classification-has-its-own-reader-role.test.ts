/**
 * A classification value may contain a hyphen (`customer-interaction`), and it still names its own Aurora reader role: the
 * hyphen becomes an underscore there. Two values that would share a role are refused at synth, so the mapping never merges two
 * classifications' row-level policies.
 */
import { readerRoleFor, sqlIdentifierOf } from '../lambda/src/analytics-aurora/classification-boundary-sql';
import { ProfileRegistry } from '../lib/profile-registry';
import { DEFAULT_PROFILES_CONFIG, validateProfilesConfig, type ProfilesConfig } from '../lib/config/profiles';

const withShared = (...values: string[]): ProfilesConfig => ({
  ...DEFAULT_PROFILES_CONFIG,
  classifications: [
    ...DEFAULT_PROFILES_CONFIG.classifications,
    ...values.map((value) => ({ value, profile: 'advisor', grants: [value], audience: 'shared' as const })),
  ],
} as ProfilesConfig);

describe('a hyphenated classification has its own reader role', () => {
  it('maps the hyphen to an underscore', () => {
    expect(sqlIdentifierOf('customer-interaction')).toBe('customer_interaction');
    expect(sqlIdentifierOf('premium')).toBe('premium');
  });

  it('builds the reader role from a declared hyphenated value', () => {
    const registry = new ProfileRegistry(withShared('customer-interaction'));
    expect(readerRoleFor('customer-interaction', registry)).toBe('ae_reader_customer_interaction');
  });

  it('refuses two values that would share one role', () => {
    expect(() => validateProfilesConfig(withShared('customer-interaction', 'customer_interaction'))).toThrow(/same database role/);
  });

  it('refuses a value no SQL identifier can carry', () => {
    expect(() => validateProfilesConfig(withShared('Customer'))).toThrow(/must be lowercase/);
  });
});
