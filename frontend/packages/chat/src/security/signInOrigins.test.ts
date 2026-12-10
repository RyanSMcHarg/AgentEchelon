/**
 * THE CONTENT-SECURITY-POLICY NAMES EACH DECLARED SIGN-IN ISSUER'S ORIGIN, AND NOTHING WIDER (`signInOrigins.ts`).
 *
 * Without the issuer's origin in `connect-src` the browser refuses the discovery fetch and the token post, and the redirect sign-in
 * reports the provider unreachable (dev, 2026-12-01, with an Okta issuer).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { SIGN_IN_ORIGINS_PLACEHOLDER, signInOrigins, withSignInOrigins } from './signInOrigins';

const OKTA = JSON.stringify([{
  id: 'okta', kind: 'oidc', displayName: { en: 'Sign in with Okta' }, admin: false,
  discoveryUrl: 'https://example.okta.com/oauth2/default/.well-known/openid-configuration',
  issuer: 'https://example.okta.com/oauth2/default', clientId: '0oaEXAMPLE',
}]);

describe('the sign-in origins in the Content-Security-Policy', () => {
  it('names each redirect issuer\'s origin once, without its path', () => {
    expect(signInOrigins(OKTA)).toEqual(['https://example.okta.com']);
  });

  it('names another Cognito pool\'s managed login domain, where the code is posted (dev, 2026-12-04: a customer pool\'s sign-in was refused)', () => {
    const pool = JSON.stringify([{
      id: 'customers', kind: 'cognito-pool', discoveryUrl: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE/.well-known/openid-configuration',
      issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_EXAMPLE', clientId: 'c', tokenOrigin: 'https://customers.auth.us-east-1.amazoncognito.com',
    }]);
    expect(signInOrigins(pool)).toEqual(['https://cognito-idp.us-east-1.amazonaws.com', 'https://customers.auth.us-east-1.amazoncognito.com']);
    expect(() => signInOrigins(JSON.stringify([{ id: 'x', tokenOrigin: 'https://*.amazoncognito.com' }]))).toThrow();
  });

  it('adds nothing where no redirect issuer is declared', () => {
    expect(signInOrigins(undefined)).toEqual([]);
    expect(signInOrigins('')).toEqual([]);
    expect(signInOrigins('[]')).toEqual([]);
  });

  it('REFUSES an issuer that is not one exact https origin: another scheme, or a wildcard host', () => {
    expect(() => signInOrigins(JSON.stringify([{ id: 'x', discoveryUrl: 'http://example.okta.com/.well-known/openid-configuration' }]))).toThrow(/not one exact https/);
    expect(() => signInOrigins(JSON.stringify([{ id: 'x', issuer: 'https://*.okta.com' }]))).toThrow();
    expect(() => signInOrigins('{"not":"a list"}')).toThrow(/not a list/);
  });

  it('the chat app\'s index.html carries the placeholder in connect-src, and the build fills it', () => {
    const html = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');
    // The policy itself, from its meta tag, not the comment above it that names the directives.
    const policyOf = (doc: string) => /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(doc)?.[1] ?? '';
    const csp = /connect-src ([^;]+);/.exec(policyOf(html))?.[1] ?? '';
    expect(csp).toContain(SIGN_IN_ORIGINS_PLACEHOLDER);
    const built = /connect-src ([^;]+);/.exec(policyOf(withSignInOrigins(html, OKTA)))?.[1] ?? '';
    expect(built).toContain('https://example.okta.com');
    expect(built).not.toContain(SIGN_IN_ORIGINS_PLACEHOLDER);
    expect(/connect-src ([^;]+);/.exec(policyOf(withSignInOrigins(html, undefined)))?.[1]).not.toContain(SIGN_IN_ORIGINS_PLACEHOLDER);
  });
});
