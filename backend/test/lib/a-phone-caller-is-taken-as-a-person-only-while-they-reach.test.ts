/**
 * A phone caller is taken as a person only while that person reaches their own conversation now (DESIGN-ASSISTANT-MEETINGS
 * C.2.1, "Live check"): a member of it, read bearing the classification's relay, and cleared for its classification through
 * the directory. Nothing that cannot be read admits.
 */
import { personReachesOwnConversation } from '../../lambda/src/pstn-audio-call';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
const OWN = `${APP}/channel/own-maria`;

describe('the live check of a caller\'s person', () => {
  const before = process.env.APP_INSTANCE_ARN;
  beforeAll(() => { process.env.APP_INSTANCE_ARN = APP; });
  afterAll(() => { process.env.APP_INSTANCE_ARN = before; });

  it('reaches only a member who is cleared, asked about the person\'s own AppInstanceUser in the classification', async () => {
    const asked: unknown[] = [];
    const answer = await personReachesOwnConversation('maria', OWN, 'customer', {
      membership: async (_c, a) => { asked.push(a); return 'member'; },
      cleared: async (arn) => { asked.push(arn); return 'cleared'; },
    });
    expect(answer).toBe('reaches');
    expect(asked).toEqual([{ channelArn: OWN, classification: 'customer', memberArn: `${APP}/user/maria` }, `${APP}/user/maria`]);
  });

  it('DENY: a person removed from their conversation is not a member, and their clearance is not even read', async () => {
    let read = false;
    const answer = await personReachesOwnConversation('maria', OWN, 'customer', {
      membership: async () => 'not-a-member', cleared: async () => { read = true; return 'cleared'; },
    });
    expect(answer).toBe('not-a-member');
    expect(read).toBe(false);
  });

  it('DENY: a member whose clearance no longer reaches the classification is not cleared', async () => {
    expect(await personReachesOwnConversation('maria', OWN, 'customer', { membership: async () => 'member', cleared: async () => 'not-cleared' })).toBe('not-cleared');
  });

  it.each([
    ['a membership read that throws', { membership: async () => { throw new Error('throttled'); }, cleared: async () => 'cleared' }],
    ['a classification with no relay', { membership: async () => 'relay-absent' as const, cleared: async () => 'cleared' }],
    ['a clearance that cannot be resolved', { membership: async () => 'member' as const, cleared: async () => 'clearance-unresolved' }],
    ['a clearance read that throws', { membership: async () => 'member' as const, cleared: async () => { throw new Error('directory down'); } }],
  ])('DENY: %s is unread, never reaches', async (_name, io) => {
    expect(await personReachesOwnConversation('maria', OWN, 'customer', io as never)).toBe('unread');
  });
});
