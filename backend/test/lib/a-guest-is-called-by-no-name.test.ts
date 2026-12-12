/**
 * A guest is called by no name. A visitor gives none, and the name their AppInstanceUser carries is the placeholder the service
 * requires (`guest-session.ts` mints it), so the directory names them nobody and no prompt, welcome or reply calls them by it.
 * A person who signs in keeps the name their AppInstanceUser carries from their token.
 */
import { oidcIssuer, testDirectory } from '../helpers/directory';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const GUEST = `${APP}/user/guest_0a1b2c`;
const MEMBER = `${APP}/user/0192f0e0-0000-7000-8000-00000000a11c`;

function build() {
  const asked: string[] = [];
  const directory = testDirectory({
    appInstanceArn: APP,
    issuers: [
      { issuer: oidcIssuer('guest', { fixed: ['guest'], classifications: ['guest'] } as never, { kind: 'guest' } as never) },
      { issuer: oidcIssuer('okta', { fixed: ['customer'], classifications: ['customer'] } as never) },
    ],
    identities: {
      subjectsOf: async (arn) => (arn === GUEST ? [{ issuer: 'guest', subject: 'v-1' }] : arn === MEMBER ? [{ issuer: 'okta', subject: 'u-1' }] : []) as never,
      resolve: async () => null,
    },
    appInstanceUserName: async (arn) => { asked.push(arn); return arn === GUEST ? 'Visitor' : 'Maria Lopez'; },
  });
  return { directory, asked };
}

describe('a guest is called by no name', () => {
  it('DENY: the placeholder a guest\'s AppInstanceUser carries is never their name, and is not even read', async () => {
    const { directory, asked } = build();
    expect(await directory.displayNameFor(GUEST)).toBeNull();
    expect(asked).not.toContain(GUEST);
  });

  it('a person who signs in is named by their AppInstanceUser, as before', async () => {
    const { directory } = build();
    expect(await directory.displayNameFor(MEMBER)).toBe('Maria Lopez');
  });
});
