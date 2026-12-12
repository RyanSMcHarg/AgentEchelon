/**
 * A conversation call the classification boundary refused is sent once more, by the client every messaging call comes from
 * (`lambda/src/lib/chime/refused-once.ts`). Driven through a real `ChimeSDKMessagingClient`: a stub in the client's own
 * middleware stack stands where the service answers.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ChimeSDKMessagingClient, DescribeChannelMembershipCommand, ListChannelMembershipsCommand, ListChannelsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { REFUSED_ONCE_RETRY_MS, YOUNG_CONVERSATION_MS, YOUNG_FIRST_RETRY_MS, YOUNG_MAX_RETRIES, createdAtOfChannel, isARefusedConversationCall, sendARefusedConversationCallOnceMore } from '../../lambda/src/lib/chime/refused-once';
import { newConversationChannelId, newDriftChannelId, newTypedChannelId } from '../../lambda/src/lib/channel-creation';
import { sessionClient } from '../../lambda/src/lib/assistant-session';

const CHANNEL = 'arn:aws:chime:us-east-1:111111111111:app-instance/i/channel/c1';
const BEARER = 'arn:aws:chime:us-east-1:111111111111:app-instance/i/user/u1';
const refusal = () => Object.assign(new Error('User is not authorized to perform: chime:ListChannelMemberships on resource: ' + CHANNEL), { name: 'AccessDeniedException' });

/** A client whose service answers with `answers`, in order; it records each call and every wait. */
function clientAnswering(answers: Array<'refuse' | 'notfound' | 'ok'>, clock?: { t: number }) {
  const client = new ChimeSDKMessagingClient({ region: 'us-east-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
  const waits: number[] = [];
  let calls = 0;
  // The clock advances by each wait, so a young conversation ages as the retries wait.
  sendARefusedConversationCallOnceMore(client, async (ms) => { waits.push(ms); if (clock) clock.t += ms; }, clock ? () => clock.t : undefined);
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

  describe('a young conversation, whose tag may still be arriving', () => {
    const APP = 'arn:aws:chime:us-east-1:111111111111:app-instance/i/channel/';
    const CREATED = 1_796_977_120_927;
    const YOUNG = `${APP}conv-${CREATED}-333eb82470cd`;

    it('reads the creation time from every id the platform writes, and none from a named channel', () => {
      for (const id of [newConversationChannelId(), newDriftChannelId(), newTypedChannelId('field-service')]) {
        const at = createdAtOfChannel(APP + id);
        expect(at).toBeDefined();
        expect(Math.abs(Date.now() - at!)).toBeLessThan(5_000);
      }
      expect(createdAtOfChannel(YOUNG)).toBe(CREATED);
      expect(createdAtOfChannel(`${APP}team-room-ops`)).toBeUndefined();
      expect(createdAtOfChannel(`${APP}c1`)).toBeUndefined();
    });

    it('is retried with a doubling wait until the call is allowed', async () => {
      const clock = { t: CREATED + 1_000 };
      const t = clientAnswering(['refuse', 'refuse', 'refuse', 'ok'], clock);
      await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).resolves.toBeDefined();
      expect(t.calls()).toBe(4);
      expect(t.waits).toEqual([YOUNG_FIRST_RETRY_MS, YOUNG_FIRST_RETRY_MS * 2, YOUNG_FIRST_RETRY_MS * 4]);
    });

    it('DENY: a refusal still standing once the conversation is YOUNG_CONVERSATION_MS old stands, and no wait runs past it', async () => {
      const clock = { t: CREATED + 1_000 };
      const t = clientAnswering(Array(50).fill('refuse'), clock);
      await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
      expect(clock.t).toBe(CREATED + YOUNG_CONVERSATION_MS);
      expect(t.calls()).toBeLessThan(10);
    });

    it('a conversation older than the window takes the single retry', async () => {
      const clock = { t: CREATED + YOUNG_CONVERSATION_MS + 1 };
      const t = clientAnswering(['refuse', 'refuse', 'ok'], clock);
      await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
      expect(t.waits).toEqual([REFUSED_ONCE_RETRY_MS]);
    });

    it('DENY: a creation time ahead of the clock is skew, not a young conversation, and takes the single retry', async () => {
      const clock = { t: CREATED - 10 * 60_000 };
      const t = clientAnswering(['refuse', 'refuse', 'ok'], clock);
      await expect(t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
      expect(t.waits).toEqual([REFUSED_ONCE_RETRY_MS]);
    });

    it('DENY: a young conversation is sent again at most YOUNG_MAX_RETRIES times, whatever the clock does', async () => {
      const clock = { t: CREATED };
      const t = clientAnswering(Array(50).fill('refuse'), clock);
      // A clock that does not advance with the waits: the attempt cap alone ends the loop.
      const client = t.client;
      (client.middlewareStack as unknown as { remove: (n: string) => void }).remove('aeConversationCallRefusedOnce');
      const { sendARefusedConversationCallOnceMore: install } = await import('../../lambda/src/lib/chime/refused-once');
      const waits: number[] = [];
      install(client, async (ms) => { waits.push(ms); }, () => clock.t);
      await expect(client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }))).rejects.toMatchObject({ name: 'AccessDeniedException' });
      expect(waits).toHaveLength(YOUNG_MAX_RETRIES);
    });

    it('DENY: a call allowed the first time is never delayed', async () => {
      const clock = { t: CREATED };
      const t = clientAnswering(['ok'], clock);
      await t.client.send(new ListChannelMembershipsCommand({ ChannelArn: YOUNG, ChimeBearer: BEARER }));
      expect(t.waits).toEqual([]);
    });
  });

  it('sessionClient installs it on its ambient messaging client and on no other kind of client', async () => {
    const { LambdaClient } = await import('@aws-sdk/client-lambda');
    const messaging = sessionClient(ChimeSDKMessagingClient, { region: 'us-east-1' });
    expect(messaging.middlewareStack.identify().some((m) => m.startsWith('aeConversationCallRefusedOnce'))).toBe(true);
    const lambda = sessionClient(LambdaClient, { region: 'us-east-1' });
    expect(lambda.middlewareStack.identify().some((m) => m.startsWith('aeConversationCallRefusedOnce'))).toBe(false);
  });

  it('the chat app and the widget wait a refusal out on the same terms: the same window, waits and creation-time pattern', () => {
    const backend = readFileSync(join(__dirname, '../../lambda/src/lib/chime/refused-once.ts'), 'utf8');
    const browser = readFileSync(join(__dirname, '../../../frontend/packages/shared/src/services/refusedConversationCall.ts'), 'utf8');
    for (const decl of [
      `export const REFUSED_ONCE_RETRY_MS = ${REFUSED_ONCE_RETRY_MS.toLocaleString('en-US').replace(/,/g, '_')};`,
      `export const YOUNG_CONVERSATION_MS = ${YOUNG_CONVERSATION_MS.toLocaleString('en-US').replace(/,/g, '_')};`,
      `export const YOUNG_FIRST_RETRY_MS = ${YOUNG_FIRST_RETRY_MS};`,
      `export const YOUNG_MAX_RETRIES = ${YOUNG_MAX_RETRIES};`,
    ]) {
      expect(backend).toContain(decl);
      expect(browser).toContain(decl);
    }
    const pattern = (src: string) => /const m = (\/.+\/)\.exec\(channelArn\);/.exec(src)?.[1];
    expect(pattern(browser)).toBeDefined();
    expect(pattern(browser)).toBe(pattern(backend));
    expect(readFileSync(join(__dirname, '../../../frontend/packages/chat/src/services/chimeService.ts'), 'utf8'))
      .toContain('const client = sendARefusedConversationCallAgain(new ChimeSDKMessagingClient({');
    expect(readFileSync(join(__dirname, '../../../frontend/packages/widget/src/messaging/chimeApi.ts'), 'utf8'))
      .toContain('return sendARefusedConversationCallAgain(new ChimeSDKMessagingClient({ region: REGION, credentials: session.credentials }));');
  });

  it('installing it twice installs it once', () => {
    const client = new ChimeSDKMessagingClient({ region: 'us-east-1' });
    sendARefusedConversationCallOnceMore(sendARefusedConversationCallOnceMore(client));
    expect(client.middlewareStack.identify().filter((m) => m.startsWith('aeConversationCallRefusedOnce'))).toHaveLength(1);
  });

  it('every factory a messaging client comes from installs it, and the vend keeps no retry of its own', () => {
    const src = (p: string) => readFileSync(join(__dirname, '../../lambda/src', p), 'utf8');
    expect(src('lib/chime/clients.ts')).toContain('return sendARefusedConversationCallOnceMore(new ChimeSDKMessagingClient(config));');
    expect(src('lib/assistant-session.ts')).toContain('return sendARefusedConversationCallOnceMore(new ChimeSDKMessagingClient({ region: REGION, credentials: session.credentials }));');
    expect(src('lib/assistant-session.ts')).toContain("return conversation ? sendARefusedConversationCallOnceMore(client as never) as InstanceType<T> : client;");
    expect(src('connector-person-vend.ts')).not.toMatch(/MEMBERSHIP_RETRY_MS|read once more/);
  });
});
