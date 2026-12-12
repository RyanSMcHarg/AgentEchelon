import { describe, it, expect } from 'vitest';
import { ChimeSDKMessagingClient, ListChannelMembershipsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { REFUSED_ONCE_RETRY_MS, YOUNG_CONVERSATION_MS, YOUNG_FIRST_RETRY_MS, sendARefusedConversationCallAgain } from './refusedConversationCall';

const CREATED = 1_796_977_120_927;
const YOUNG = `arn:aws:chime:us-east-1:111111111111:app-instance/i/channel/conv-${CREATED}-333eb82470cd`;
const BEARER = 'arn:aws:chime:us-east-1:111111111111:app-instance/i/user/u1';

function clientAnswering(answers: Array<'refuse' | 'ok'>, clock: { t: number }) {
  const client = new ChimeSDKMessagingClient({ region: 'us-east-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
  const waits: number[] = [];
  let calls = 0;
  sendARefusedConversationCallAgain(client, async (ms) => { waits.push(ms); clock.t += ms; }, () => clock.t);
  client.middlewareStack.add(() => async () => {
    if ((answers[calls++] ?? 'ok') === 'refuse') throw Object.assign(new Error('refused'), { name: 'AccessDeniedException' });
    return { output: { $metadata: {} } as never, response: {} };
  }, { step: 'build', name: 'stubService' });
  return { client, waits, calls: () => calls };
}

describe('a refused conversation call in the chat app', () => {
  it('a young conversation is waited out with a doubling wait', async () => {
    const t = clientAnswering(['refuse', 'refuse', 'ok'], { t: CREATED + 1_000 });
    await t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }));
    expect(t.waits).toEqual([YOUNG_FIRST_RETRY_MS, YOUNG_FIRST_RETRY_MS * 2]);
  });

  it('DENY: a refusal standing when the conversation is no longer young stands', async () => {
    const clock = { t: CREATED + 1_000 };
    const t = clientAnswering(Array(50).fill('refuse'), clock);
    await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
    expect(clock.t).toBe(CREATED + YOUNG_CONVERSATION_MS);
  });

  it('a browser clock behind the server takes the single retry, never a long wait', async () => {
    const t = clientAnswering(['refuse', 'refuse'], { t: CREATED - 10 * 60_000 });
    await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toBeDefined();
    expect(t.waits).toEqual([REFUSED_ONCE_RETRY_MS]);
  });

  it('an older conversation is sent once more, and a call allowed first is never delayed', async () => {
    const old = clientAnswering(['refuse', 'refuse'], { t: CREATED + YOUNG_CONVERSATION_MS });
    await expect(old.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toBeDefined();
    expect(old.waits).toEqual([REFUSED_ONCE_RETRY_MS]);
    const ok = clientAnswering(['ok'], { t: CREATED });
    await ok.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }));
    expect(ok.waits).toEqual([]);
  });
});
