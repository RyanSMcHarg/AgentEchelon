/**
 * A DENIED MEMBERSHIP READ IS READ AGAIN BEFORE IT REFUSES, WHERE THE GRANT IS THE CONVERSATION'S CLASSIFICATION TAG
 * (`lib/conversation-access.ts`, the turn-state route's `membershipGrantCoversClassifiedOnly`).
 *
 * The turn-state role reads a membership only on a conversation that carries a `classification` tag, so a denial there
 * means the conversation carries none. On dev the service denied that read for a member of a tagged conversation, between
 * reads of the same channel that succeeded, and the chat app was told the person was not a member. One denial is therefore
 * read again; a conversation that truly carries no classification is refused by the second read as by the first.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
const CHANNEL = `${APP}/channel/conv-1`;
const PERSON = 'person-1';

jest.mock('../../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../../lambda/src/lib/auth'),
  callerPerson: async () => ({ personId: PERSON, personArn: `${APP}/user/${PERSON}`, source: 'edge', issuer: null }),
  callerHolderToken: () => 'premium',
}));

import { callerReachesConversation, MEMBERSHIP_DENIAL_RECHECK_MS } from '../../lambda/src/lib/conversation-access';

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };
const denied = () => Object.assign(new Error('no identity-based policy allows'), { name: 'AccessDeniedException' });

/** A client whose membership reads answer from `answers` in order, then succeed; every other read answers a premium tag. */
function clientAnswering(answers: Array<'denied' | 'ok' | 'throttled'>) {
  const reads: string[] = [];
  return {
    reads,
    send: async (cmd: Cmd) => {
      if (cmd.constructor.name === 'DescribeChannelMembershipCommand') {
        const a = answers.shift() ?? 'ok';
        reads.push(a);
        if (a === 'denied') throw denied();
        if (a === 'throttled') throw Object.assign(new Error('slow down'), { name: 'ThrottledClientException' });
        return {};
      }
      if (cmd.constructor.name === 'ListTagsForResourceCommand') return { Tags: [{ Key: 'classification', Value: 'premium' }] };
      return {};
    },
  };
}

const EVENT = { requestContext: {} } as unknown as APIGatewayProxyEvent;
const opts = (client: { send: (c: Cmd) => Promise<unknown> }, classifiedOnly = true) => ({
  appInstanceArn: APP, client: client as never, membershipBearerArn: `${APP}/user/service-admin`,
  membershipGrantCoversClassifiedOnly: classifiedOnly, liveTags: true,
});

describe('a denied membership read', () => {
  it('is read again, and a member of a tagged conversation is admitted when the second read answers', async () => {
    const client = clientAnswering(['denied', 'ok']);
    const access = await callerReachesConversation(EVENT, CHANNEL, opts(client));
    expect(client.reads).toEqual(['denied', 'ok']);
    expect(access).toMatchObject({ ok: true, channelArn: CHANNEL, classification: 'premium' });
  });

  it('DENY: a conversation denied twice is refused as carrying no classification the role may read', async () => {
    const client = clientAnswering(['denied', 'denied']);
    const access = await callerReachesConversation(EVENT, CHANNEL, opts(client));
    expect(client.reads).toEqual(['denied', 'denied']);
    expect(access).toMatchObject({ ok: false, status: 403, code: 'NOT_A_MEMBER' });
  });

  it('is read once where the grant is not the tag: a denial there is a missing grant, an outage', async () => {
    const client = clientAnswering(['denied']);
    const access = await callerReachesConversation(EVENT, CHANNEL, opts(client, false));
    expect(client.reads).toEqual(['denied']);
    expect(access).toMatchObject({ ok: false, status: 503, code: 'UNAVAILABLE' });
  });

  it('a throttle is not read again here: it is an outage, answered as one', async () => {
    const client = clientAnswering(['throttled']);
    const access = await callerReachesConversation(EVENT, CHANNEL, opts(client));
    expect(client.reads).toEqual(['throttled']);
    expect(access).toMatchObject({ ok: false, status: 503, code: 'UNAVAILABLE' });
  });

  it('waits a moment, not a request\'s worth, before the second read', () => {
    expect(MEMBERSHIP_DENIAL_RECHECK_MS).toBeGreaterThan(0);
    expect(MEMBERSHIP_DENIAL_RECHECK_MS).toBeLessThanOrEqual(1000);
  });
});
