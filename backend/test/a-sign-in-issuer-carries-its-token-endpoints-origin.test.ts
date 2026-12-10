/**
 * A SIGN-IN ISSUER CARRIES ITS TOKEN ENDPOINT'S ORIGIN (`withTokenOrigins`), read from its discovery document when the chat
 * app's env is written, so the page's policy names where the browser posts the code. Another Cognito pool's token endpoint is
 * its managed login domain, which neither its discovery URL nor its issuer names; without it a customer pool's sign-in was
 * refused by the page on its way back (dev, 2026-12-04).
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { withTokenOrigins } = require('../scripts/lib/sign-in-issuers.cjs');

const POOL = { id: 'customers', kind: 'cognito-pool', discoveryUrl: 'https://cognito-idp.us-east-1.amazonaws.com/p/.well-known/openid-configuration' };

describe('a sign-in issuer carries its token endpoint\'s origin', () => {
  it('records the origin of the discovery document\'s token endpoint', async () => {
    const out = await withTokenOrigins([POOL], async () => ({ token_endpoint: 'https://customers.auth.us-east-1.amazoncognito.com/oauth2/token' }));
    expect(out).toEqual([{ ...POOL, tokenOrigin: 'https://customers.auth.us-east-1.amazoncognito.com' }]);
  });

  it('DENY: a document that cannot be read, or names no https token endpoint, adds nothing and says why', async () => {
    const missing: string[] = [];
    const out = await withTokenOrigins(
      [POOL, { ...POOL, id: 'plain' }],
      async (url: string) => { if (url) throw new Error('HTTP 404'); },
      (id: string) => missing.push(id),
    );
    expect(out.every((e: Record<string, unknown>) => e.tokenOrigin === undefined)).toBe(true);
    expect(missing).toEqual(['customers', 'plain']);
    const http = await withTokenOrigins([POOL], async () => ({ token_endpoint: 'http://x.example.com/token' }));
    expect(http[0].tokenOrigin).toBeUndefined();
  });
});
