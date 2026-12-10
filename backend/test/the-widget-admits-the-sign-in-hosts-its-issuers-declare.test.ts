/**
 * THE ORIGINS THAT MAY POST A SIGNED-IN PERSON'S TOKEN INTO THE WIDGET COME FROM THE REGISTRY.
 *
 * Each is an `allowedOrigins` of an issuer whose people sign in. A guest or host-assertion issuer's hosts hold
 * no sign-in token, so they are never among them, and a deployment that declares none admits none.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { widgetSignInHosts } = require('../scripts/lib/sign-in-issuers.cjs');

const SITE = 'https://www.example.com';
const POOL = { id: 'deployment', kind: 'cognito-pool', pool: 'self' };

describe('the origins that may post a sign-in token into the widget', () => {
  it('are the declared origins of an issuer whose people sign in, each once', () => {
    expect(widgetSignInHosts([{ ...POOL, allowedOrigins: [SITE] }, { id: 'idp', kind: 'oidc', allowedOrigins: [SITE] }])).toEqual([SITE]);
  });

  it('never include the hosts of a guest or host-assertion issuer', () => {
    const guest = { id: 'guest', kind: 'guest', allowedOrigins: [SITE] };
    const assertion = { id: 'org', kind: 'host-assertion', allowedOrigins: ['https://org.example.com'] };
    expect(widgetSignInHosts([POOL, guest, assertion])).toEqual([]);
  });

  it('are empty when the deployment declares no issuers', () => {
    expect(widgetSignInHosts(undefined)).toEqual([]);
  });
});
