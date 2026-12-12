/**
 * One conversation, live, against a stubbed Amazon Chime SDK client and socket: what it asks the service for,
 * and what the person sees from each event.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { SocketListener } from './messagingSession';
import { useConversation } from './useConversation';
import type { WidgetSession } from '../session/widgetSession';

const sendMock = vi.fn();
vi.mock('@aws-sdk/client-chime-sdk-messaging', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ChimeSDKMessagingClient: class {
    send = sendMock;
    // The refused-call retry installs itself on the stack; this client answers from sendMock alone.
    middlewareStack = { identify: () => [] as string[], add: () => undefined };
  },
}));

let listener: SocketListener | null = null;
/** Handles acquired and not yet released: the shared socket's reference count, as this conversation holds it. */
let held = 0;
vi.mock('./messagingSession', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  RECONNECT_DELAYS_MS: [5, 10, 20],
  acquireMessagingSocket: async (args: { listener: SocketListener }) => {
    listener = args.listener;
    held += 1;
    return { release: () => { held -= 1; }, isConnected: () => true };
  },
}));

const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1';
const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const ATLAS = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/atlas';
const session: WidgetSession = { kind: 'guest', userArn: ME, channelArn: CHANNEL, credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' }) };

type Cmd = { constructor: { name: string }; input: Record<string, unknown> };
const callsOf = (name: string) => sendMock.mock.calls.map((c) => c[0] as Cmd).filter((c) => c.constructor.name === name);

function history(pages: Array<{ messages: Array<{ id: string; text: string; sender?: string; name?: string; at?: string }>; next?: string }>) {
  sendMock.mockImplementation(async (cmd: Cmd) => {
    if (cmd.constructor.name === 'ListChannelMessagesCommand') {
      const page = cmd.input.NextToken ? pages[1] : pages[0];
      return {
        NextToken: page.next,
        ChannelMessages: page.messages.map((m) => ({
          MessageId: m.id,
          Content: m.text,
          Sender: { Arn: m.sender ?? ATLAS, Name: m.name ?? 'Atlas' },
          CreatedTimestamp: new Date(m.at ?? '2026-11-09T10:00:00Z'),
        })),
      };
    }
    if (cmd.constructor.name === 'ListChannelMembershipsCommand') {
      return { ChannelMemberships: [{ Member: { Arn: ME, Name: 'Me' } }, { Member: { Arn: ATLAS, Name: 'Atlas' } }] };
    }
    if (cmd.constructor.name === 'SendChannelMessageCommand') return { MessageId: 'server-1' };
    return {};
  });
}

const live = (kind: 'CREATE' | 'UPDATE', id: string, content: string, senderArn = ATLAS, metadata?: string) => ({
  kind: 'message' as const,
  channelArn: CHANNEL,
  created: kind === 'CREATE',
  message: { messageId: id, content, senderArn, senderName: 'Atlas', createdTimestamp: '2026-11-09T11:00:00Z', metadata },
});

beforeEach(() => {
  sendMock.mockReset();
  listener = null;
  held = 0;
});

async function mounted(opts: { visible?: boolean; onUnread?: () => void } = {}) {
  const hook = renderHook(() => useConversation(session, CHANNEL, opts));
  await waitFor(() => expect(hook.result.current.status).toBe('live'));
  return hook;
}

describe('history', () => {
  it('asks for the newest page, and shows it oldest first', async () => {
    history([{ messages: [{ id: 'b', text: 'newer', at: '2026-11-09T10:05:00Z' }, { id: 'a', text: 'older', at: '2026-11-09T10:00:00Z' }] }]);
    const { result } = await mounted();
    const [first] = callsOf('ListChannelMessagesCommand');
    expect(first.input.SortOrder).toBe('DESCENDING');
    expect(first.input.MaxResults).toBe(50);
    await waitFor(() => expect(result.current.messages.map((m) => m.content)).toEqual(['older', 'newer']));
  });

  it('loads the page before the newest on request, above what is on screen', async () => {
    history([
      { messages: [{ id: 'new', text: 'recent', at: '2026-11-09T10:05:00Z' }], next: 'older-page' },
      { messages: [{ id: 'old', text: 'long ago', at: '2026-11-01T10:00:00Z' }] },
    ]);
    const { result } = await mounted();
    await waitFor(() => expect(result.current.hasOlder).toBe(true));
    await act(async () => { await result.current.loadOlder(); });
    expect(callsOf('ListChannelMessagesCommand').some((c) => c.input.NextToken === 'older-page')).toBe(true);
    expect(result.current.messages.map((m) => m.content)).toEqual(['long ago', 'recent']);
    expect(result.current.hasOlder).toBe(false);
  });
});

describe('live events', () => {
  it('replaces a placeholder in place when the answer updates it, and names the assistant from its own sender', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    act(() => listener!.onEvent!(live('CREATE', 'p', 'One moment <!--corr:abc-->')));
    expect(result.current.messages[0]).toMatchObject({ id: 'p', inFlight: true, sender: { name: 'Atlas' } });
    expect(result.current.messages[0].content).toBe('One moment');
    act(() => listener!.onEvent!(live('UPDATE', 'p', 'The answer')));
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0]).toMatchObject({ id: 'p', content: 'The answer', inFlight: false });
  });

it('DENY: a control message (a meeting\'s ring) is never shown as a message, and marks nothing unread', async () => {
    history([{ messages: [] }]);
    const onUnread = vi.fn();
    const { result } = await mounted({ visible: false, onUnread });
    const ring = live('CREATE', 'ring-1', 'ae:ring:10');
    act(() => listener!.onEvent!({ ...ring, message: { ...ring.message, control: true } }));
    expect(result.current.messages).toHaveLength(0);
    expect(onUnread).not.toHaveBeenCalled();
  });

  it('ignores an event from another conversation', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    act(() => listener!.onEvent!({ ...live('CREATE', 'x', 'elsewhere'), channelArn: `${CHANNEL}-other` }));
    expect(result.current.messages).toHaveLength(0);
  });

  it('marks a conversation read when a message arrives while it is visible, and reports unread when it is not', async () => {
    history([{ messages: [] }]);
    const onUnread = vi.fn();
    const { rerender } = renderHook(({ visible }) => useConversation(session, CHANNEL, { visible, onUnread }), { initialProps: { visible: false } });
    await waitFor(() => expect(listener).not.toBeNull());
    const markers = () => callsOf('UpdateChannelReadMarkerCommand').length;
    const before = markers();
    act(() => listener!.onEvent!(live('CREATE', 'a', 'hello')));
    expect(onUnread).toHaveBeenCalledTimes(1);
    expect(markers()).toBe(before);
    rerender({ visible: true });
    await waitFor(() => expect(markers()).toBeGreaterThan(before));
    const afterOpen = markers();
    act(() => listener!.onEvent!(live('CREATE', 'b', 'again')));
    await waitFor(() => expect(markers()).toBeGreaterThan(afterOpen));
    expect(onUnread).toHaveBeenCalledTimes(1);
  });
});

describe('sending', () => {
  it('shows the message at once, sends it as written, and takes the server id', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    await act(async () => { await result.current.send('@<Sam|sam-1> hello', { mentionArns: ['arn:sam'] }); });
    const [sent] = callsOf('SendChannelMessageCommand');
    expect(sent.input.Content).toBe('@<Sam|sam-1> hello');
    expect(sent.input.Target).toBeUndefined();
    expect(sent.input.MessageAttributes).toEqual({ 'CHIME.mentions': { StringValues: ['arn:sam'] } });
    expect(result.current.messages[0]).toMatchObject({ id: 'server-1', status: 'sent', mine: true, content: '@<Sam|sam-1> hello' });
  });

  it('sets Target only for a private address', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    await act(async () => { await result.current.send('.Sam quietly', { targetArn: 'arn:sam' }); });
    expect(callsOf('SendChannelMessageCommand')[0].input.Target).toEqual([{ MemberArn: 'arn:sam' }]);
  });

  it('keeps one bubble when the echo arrives before the send returns', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    sendMock.mockImplementationOnce(async (cmd: Cmd) => {
      const temporaryId = JSON.parse(cmd.input.Metadata as string).temporaryId as string;
      act(() => listener!.onEvent!(live('CREATE', 'server-1', 'hello', ME, JSON.stringify({ temporaryId }))));
      return { MessageId: 'server-1' };
    });
    await act(async () => { await result.current.send('hello'); });
    expect(result.current.messages).toHaveLength(1);
    expect(result.current.messages[0].id).toBe('server-1');
  });

  it('marks a failed send and can retry it', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    sendMock.mockImplementationOnce(async () => { throw new Error('denied'); });
    await act(async () => { await result.current.send('hello'); });
    expect(result.current.status).toBe('sendFailed');
    expect(result.current.messages[0].status).toBe('failed');
    await act(async () => { result.current.retry(result.current.messages[0]); });
    await waitFor(() => expect(result.current.messages[0].status).toBe('sent'));
  });

  it('marks a send the service accepted and then reported failed, by the server id it took, and can retry it as first sent', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    await act(async () => { await result.current.send('.Sam quietly', { targetArn: 'arn:sam', mentionArns: ['arn:sam'] }); });
    expect(result.current.messages[0]).toMatchObject({ id: 'server-1', status: 'sent' });
    const [first] = callsOf('SendChannelMessageCommand');
    // The failure names the message by the temporary id its metadata carried; the bubble now carries the server id.
    act(() => listener!.onEvent!({ kind: 'send-failed', channelArn: CHANNEL, metadata: first.input.Metadata as string }));
    expect(result.current.messages[0]).toMatchObject({ id: 'server-1', status: 'failed' });
    await act(async () => { result.current.retry(result.current.messages[0]); });
    await waitFor(() => expect(result.current.messages[0].status).toBe('sent'));
    const again = callsOf('SendChannelMessageCommand')[1];
    expect(again.input.Content).toBe(first.input.Content);
    expect(again.input.Target).toEqual([{ MemberArn: 'arn:sam' }]);
    expect(again.input.MessageAttributes).toEqual({ 'CHIME.mentions': { StringValues: ['arn:sam'] } });
  });

  it('DENY: another member\'s message naming this person\'s temporary id replaces nothing', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    sendMock.mockImplementationOnce(async (cmd: Cmd) => {
      const temporaryId = JSON.parse(cmd.input.Metadata as string).temporaryId as string;
      // Another member posts first, naming the id the person's unsent message carries.
      act(() => listener!.onEvent!(live('CREATE', 'forged-1', 'not what you wrote', ATLAS, JSON.stringify({ temporaryId }))));
      return { MessageId: 'server-1' };
    });
    await act(async () => { await result.current.send('hello'); });
    expect(result.current.messages.map((m) => m.content).sort()).toEqual(['hello', 'not what you wrote']);
    expect(result.current.messages.find((m) => m.content === 'hello')).toMatchObject({ id: 'server-1', mine: true });
  });

  it('a retried private message stays private: the retry sends the same Target, mentions and request token as the first attempt', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    sendMock.mockImplementationOnce(async () => { throw new Error('throttled'); });
    await act(async () => { await result.current.send('.Sam the offer is 120k', { targetArn: 'arn:sam', mentionArns: ['arn:sam'] }); });
    expect(result.current.messages[0].status).toBe('failed');
    await act(async () => { result.current.retry(result.current.messages[0]); });
    await waitFor(() => expect(result.current.messages[0].status).toBe('sent'));
    const [first, again] = callsOf('SendChannelMessageCommand');
    expect(again.input.Target).toEqual([{ MemberArn: 'arn:sam' }]);
    expect(again.input.MessageAttributes).toEqual({ 'CHIME.mentions': { StringValues: ['arn:sam'] } });
    expect(first.input.ClientRequestToken).toBeTruthy();
    expect(again.input.ClientRequestToken).toBe(first.input.ClientRequestToken);
  });

  it('shows the typing indicator after a send where only an assistant can answer, and clears it on the first answer event', async () => {
    history([{ messages: [] }]);
    const { result } = await mounted();
    await act(async () => { await result.current.send('hello'); });
    expect(result.current.typing).toBe(true);
    act(() => listener!.onEvent!(live('CREATE', 'p', 'One moment <!--corr:a-->')));
    expect(result.current.typing).toBe(false);
  });
});

describe('a history read that fails', () => {
  it('lets go of the socket it acquired before retrying, so one conversation holds one handle, and none once closed', async () => {
    history([{ messages: [{ id: 'a', text: 'hello' }] }]);
    const answer = sendMock.getMockImplementation()!;
    let refusals = 2;
    sendMock.mockImplementation(async (cmd: Cmd) => {
      if (cmd.constructor.name === 'ListChannelMessagesCommand' && refusals > 0) {
        refusals -= 1;
        throw new Error('throttled');
      }
      return answer(cmd);
    });
    const hook = await mounted();
    expect(refusals).toBe(0);
    expect(held).toBe(1);
    hook.unmount();
    expect(held).toBe(0);
  });
});
