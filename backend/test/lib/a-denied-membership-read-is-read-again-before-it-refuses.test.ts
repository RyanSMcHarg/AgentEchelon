/**
 * A DENIED MEMBERSHIP READ IS READ AGAIN BEFORE IT REFUSES, BY THE CLIENT (`lib/chime/refused-once.ts`), WHERE THE GRANT IS THE
 * CONVERSATION'S CLASSIFICATION TAG (`lib/conversation-access.ts`, the turn-state route's `membershipGrantCoversClassifiedOnly`).
 *
 * The turn-state role reads a membership only on a conversation that carries a `classification` tag, so a denial there means
 * the conversation carries none. The service has denied that read for a member of a tagged conversation between reads that
 * succeeded, so the read is retried; the retry is the client's, and a denial that reaches `callerReachesConversation` is its
 * answer, never retried a second time on top.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
const CHANNEL = `${APP}/channel/conv-1`;
const PERSON = 'person-1';

jest.mock('../../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../../lambda/src/lib/auth'),
  callerPerson: async () => ({ personId: PERSON, personArn: `${APP}/user/${PERSON}`, source: 'edge', issuer: null }),
  callerHolderToken: () => 'premium',
  callerHolder: () => { const t = ('premium') as string | undefined; return { token: t, adminPlane: false, held: t ? [t] : [] }; },
}));

import { readFileSync } from 'fs';
import { join } from 'path';
import { callerReachesConversation } from '../../lambda/src/lib/conversation-access';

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
  it('DENY: a denial that reaches it is the answer, read once, and the conversation is refused as carrying no classification', async () => {
    const client = clientAnswering(['denied', 'ok']);
    const access = await callerReachesConversation(EVENT, CHANNEL, opts(client));
    expect(client.reads).toEqual(['denied']);
    expect(access).toMatchObject({ ok: false, status: 403, code: 'NOT_A_MEMBER' });
  });

  it('a member of a tagged conversation whose read answers is admitted', async () => {
    const client = clientAnswering(['ok']);
    const access = await callerReachesConversation(EVENT, CHANNEL, opts(client));
    expect(access).toMatchObject({ ok: true, channelArn: CHANNEL, classification: 'premium' });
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

  it('the retry is the client\'s: the route and the module build theirs where it is installed', () => {
    const src = (f: string) => readFileSync(join(__dirname, '../../lambda/src', f), 'utf8');
    expect(src('turn-state-api.ts')).toContain('const chime = chimeMessagingClient(');
    expect(src('lib/conversation-access.ts')).toContain('(client ??= chimeMessagingClient())');
  });
});
