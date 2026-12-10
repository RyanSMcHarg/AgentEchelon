/**
 * ANOTHER POOL'S PEOPLE SIGN IN BY THE WAY THEY SIGNED UP (`signIn` on a `cognito-pool` entry, `lib/config/issuers.ts`), never by
 * picking a pool they have never heard of.
 *
 *  - The declaration reaches the sign-in screen (`scripts/lib/sign-in-issuers.cjs`): its providers by name and display name, and
 *    whether the email form signs its people in.
 *  - Its providers reach every function that keys a person, so a token from a sign-in through one of them is this entry's
 *    (`issuerForClaims`), and a provider it does not declare reaches nothing.
 *  - DENY: it is another pool's alone, and each of its parts is what it says.
 */
import { compactIssuers, expandIssuer, issuerErrors, issuerForClaims, issuerRegistry, runtimeIssuers } from '../lib/config/issuers';
import { defaultProfileRegistry } from '../lib/profile-registry';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { signInIssuers } = require('../scripts/lib/sign-in-issuers.cjs');

const self = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true }, admin: true };
const site = (signIn?: unknown) => ({
  id: 'site-pool', kind: 'cognito-pool', pool: 'us-east-1_site', audience: ['site-client'],
  clearance: { fixed: ['customer'] }, ...(signIn !== undefined ? { signIn } : {}),
});
const check = (entries: unknown[]) => issuerErrors(entries, defaultProfileRegistry as never).filter((e) => e.includes('signIn'));

describe('another pool\'s sign-in', () => {
  it('reaches the sign-in screen as its providers and whether the email form signs its people in', () => {
    const declared = site({ providers: [{ name: 'LinkedIn', displayName: { en: 'LinkedIn' } }, { name: 'Google' }], password: true });
    expect(check([self, declared])).toEqual([]);
    const [entry] = signInIssuers([declared], { selfPoolId: 'us-east-1_self', region: 'us-east-1' }).entries;
    expect(entry).toMatchObject({
      id: 'site-pool',
      clientId: 'site-client',
      providers: [{ name: 'LinkedIn', displayName: { en: 'LinkedIn' } }, { name: 'Google', displayName: { en: 'Google' } }],
      password: true,
    });
    // Undeclared, one button for the pool, as before.
    const [plain] = signInIssuers([site()], { selfPoolId: 'us-east-1_self', region: 'us-east-1' }).entries;
    expect(plain).not.toHaveProperty('providers');
    expect(plain).not.toHaveProperty('password');
  });

  it('admits a sign-in through a provider it declares, as the deployed registry travels, and no other provider', () => {
    const scoped = (signIn?: unknown) => ({ ...site(signIn), clearance: { fixed: ['basic'], classifications: ['basic'] } });
    const declared = scoped({ providers: [{ name: 'LinkedIn', displayName: { en: 'LinkedIn' } }], password: true });
    const registry = issuerRegistry([self, declared], defaultProfileRegistry as never);
    const travelled = compactIssuers(runtimeIssuers(registry, 'us-east-1_self', 'us-east-1')).map((t) => expandIssuer(t)!);
    const iss = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_site';
    expect(issuerForClaims(travelled, { iss, sub: 's', identities: JSON.stringify([{ providerName: 'LinkedIn', userId: 'x' }]) })?.id).toBe('site-pool');
    expect(issuerForClaims(travelled, { iss, sub: 's' })?.id).toBe('site-pool');
    expect(issuerForClaims(travelled, { iss, sub: 's', identities: [{ providerName: 'Google' }] })).toBeNull();
    // Declaring no providers admits none: the pool's own accounts alone.
    const plain = compactIssuers(runtimeIssuers(issuerRegistry([self, scoped()], defaultProfileRegistry as never), 'us-east-1_self', 'us-east-1')).map((t) => expandIssuer(t)!);
    expect(issuerForClaims(plain, { iss, sub: 's', identities: [{ providerName: 'LinkedIn' }] })).toBeNull();
  });

  it('DENY: is another pool\'s alone, and each part is what it says', () => {
    expect(check([{ ...self, signIn: { password: true } }]).join('\n')).toContain('signIn is declared by another pool\'s cognito-pool entry');
    expect(check([self, site({ password: 'yes' })]).join('\n')).toContain('signIn.password is true or false');
    expect(check([self, site({ providers: [] })]).join('\n')).toContain('signIn.providers lists the providers configured on the pool');
    expect(check([self, site({ providers: [{ name: 'Linked In!' }] })]).join('\n')).toContain('signIn.providers[0].name is the provider\'s name on the pool');
    expect(check([self, site({ providers: [{ name: 'LinkedIn', displayName: 'LinkedIn' }] })]).join('\n')).toContain('signIn.providers[0].displayName maps a locale');
    expect(check([self, site({ signUp: true })]).join('\n')).toContain('signIn.signUp is not a sign-in setting');
  });
});
