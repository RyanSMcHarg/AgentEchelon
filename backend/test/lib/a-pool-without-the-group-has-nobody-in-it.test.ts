/**
 * A POOL WITHOUT THE GROUP HAS NOBODY IN IT. A deployment that trusts several Cognito pools (its own, a site's, a customers' pool)
 * asks each of them for a conversation type's group, and only some of them hold it. The pool that does not answers no members, as
 * a SCIM store without the group does, so the type's people are read from the pools that hold it and the conversation opens.
 * Any other failure of the read still throws, so a pool that could not be read never reads as an empty group.
 */
import { cognitoPoolDirectory } from '../../lambda/src/lib/cognito-pool-directory';

const notFound = Object.assign(new Error('Group not found.'), { name: 'ResourceNotFoundException' });
const throttled = Object.assign(new Error('Rate exceeded'), { name: 'TooManyRequestsException' });

const user = (sub: string) => ({ Username: sub, Enabled: true, Attributes: [{ Name: 'sub', Value: sub }] });

describe('a pool asked for a group', () => {
  it('without that group, answers nobody', async () => {
    const dir = cognitoPoolDirectory('us-east-1_site', { send: async () => { throw notFound; } });
    await expect(dir.usersInGroup!('checkout')).resolves.toEqual([]);
  });

  it('with that group, answers its members', async () => {
    const dir = cognitoPoolDirectory('us-east-1_dep', { send: async () => ({ Users: [user('a'), user('b')] }) });
    const members = await dir.usersInGroup!('checkout');
    expect(members.map((m) => m.subject)).toEqual(['a', 'b']);
  });

  it('DENY: a read that failed for any other reason throws, never an empty group', async () => {
    const dir = cognitoPoolDirectory('us-east-1_dep', { send: async () => { throw throttled; } });
    await expect(dir.usersInGroup!('checkout')).rejects.toThrow('Rate exceeded');
  });

  it('DENY: a group that vanishes between pages throws, never a partial group', async () => {
    let call = 0;
    const dir = cognitoPoolDirectory('us-east-1_dep', {
      send: async () => {
        call += 1;
        if (call === 1) return { Users: [user('a')], NextToken: 'next' };
        throw notFound;
      },
    });
    await expect(dir.usersInGroup!('checkout')).rejects.toThrow('Group not found.');
  });
});
