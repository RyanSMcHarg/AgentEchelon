/**
 * A conversation call the classification boundary refused is sent once more, by the client every messaging call comes from
 * (`lambda/src/lib/chime/refused-once.ts`). Driven through a real `ChimeSDKMessagingClient`: a stub in the client's own
 * middleware stack stands where the service answers.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ChimeSDKMessagingClient, DescribeChannelMembershipCommand, ListChannelMembershipsCommand, ListChannelsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { REFUSED_ONCE_RETRY_MS, isARefusedConversationCall, sendARefusedConversationCallOnceMore } from '../../lambda/src/lib/chime/refused-once';

const CHANNEL = 'arn:aws:chime:us-east-1:111111111111:app-instance/i/channel/c1';
const BEARER = 'arn:aws:chime:us-east-1:111111111111:app-instance/i/user/u1';
const refusal = () => Object.assign(new Error('User is not authorized to perform: chime:ListChannelMemberships on resource: ' + CHANNEL), { name: 'AccessDeniedException' });

/** A client whose service answers with `answers`, in order; it records each call and every wait. */
function clientAnswering(answers: Array<'refuse' | 'notfound' | 'ok'>) {
  const client = new ChimeSDKMessagingClient({ region: 'us-east-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
  const waits: number[] = [];
  let calls = 0;
  sendARefusedConversationCallOnceMore(client, async (ms) => { waits.push(ms); });
  client.middlewareStack.add(() => async () => {
    const a = answers[calls++] ?? 'ok';
    if (a === 'refuse') throw refusal();
    if (a === 'notfound') throw Object.assign(new Error('no such member'), { name: 'NotFoundException' });
    return { output: { $metadata: {} } as never, response: {} };
  }, { step: 'build', name: 'stubService' });
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  return { client, waits, calls: () => calls };
}

afterEach(() => jest.restoreAllMocks());

describe('a refused conversation call is sent once more', () => {
  it('a refusal followed by an allow succeeds, after one wait of REFUSED_ONCE_RETRY_MS', async () => {
    const t = clientAnswering(['refuse', 'ok']);
    await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: CHANNEL, ChimeBearer: BEARER }))).resolves.toBeDefined();
    expect(t.calls()).toBe(2);
    expect(t.waits).toEqual([REFUSED_ONCE_RETRY_MS]);
    expect(REFUSED_ONCE_RETRY_MS).toBe(1_500);
  });

  it('DENY: a second refusal stands, and the call is not sent a third time', async () => {
    const t = clientAnswering(['refuse', 'refuse', 'ok']);
    await expect(t.client.send(new DescribeChannelMembershipCommand({ ChannelArn: CHANNEL, MemberArn: BEARER, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
    expect(t.calls()).toBe(2);
  });

  it('DENY: any other failure is not sent again, and not-a-member is still an answer', async () => {
    const t = clientAnswering(['notfound', 'ok']);
    await expect(t.client.send(new DescribeChannelMembershipCommand({ ChannelArn: CHANNEL, MemberArn: BEARER, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'NotFoundException' });
    expect(t.calls()).toBe(1);
    expect(t.waits).toEqual([]);
  });

  it('DENY: a refused call that names no channel is not sent again', async () => {
    const t = clientAnswering(['refuse', 'ok']);
    await expect(t.client.send(new ListChannelsCommand({ AppInstanceArn: 'arn:aws:chime:us-east-1:111111111111:app-instance/i', ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
    expect(t.calls()).toBe(1);
    expect(isARefusedConversationCall({ ChannelArn: 'not-a-channel' }, refusal())).toBe(false);
  });

  it('installing it twice installs it once', () => {
    const client = new ChimeSDKMessagingClient({ region: 'us-east-1' });
    sendARefusedConversationCallOnceMore(sendARefusedConversationCallOnceMore(client));
    expect(client.middlewareStack.identify().filter((m) => m.startsWith('aeConversationCallRefusedOnce'))).toHaveLength(1);
  });

  it('both factories every messaging client comes from install it, and the vend keeps no retry of its own', () => {
    const src = (p: string) => readFileSync(join(__dirname, '../../lambda/src', p), 'utf8');
    expect(src('lib/chime/clients.ts')).toContain('return sendARefusedConversationCallOnceMore(new ChimeSDKMessagingClient(config));');
    expect(src('lib/assistant-session.ts')).toContain('return sendARefusedConversationCallOnceMore(new ChimeSDKMessagingClient({ region: REGION, credentials: session.credentials }));');
    expect(src('connector-person-vend.ts')).not.toMatch(/MEMBERSHIP_RETRY_MS|read once more/);
  });
});
