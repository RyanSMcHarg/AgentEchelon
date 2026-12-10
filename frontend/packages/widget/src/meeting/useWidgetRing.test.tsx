/**
 * A meeting ringing for the person in the widget, under the chat app's rules: only an assistant's control message rings,
 * a ring-off stops it and anything of that meeting after it, it stops on its own when its time is up, and its outcome is
 * reported once.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { SocketEvent, SocketListener } from '../messaging/messagingSession';
import type { WidgetSession } from '../session/widgetSession';

let listener: SocketListener | null = null;
const acquire = vi.fn();
vi.mock('../messaging/messagingSession', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  acquireMessagingSocket: async (args: { listener: SocketListener }) => {
    acquire(args);
    listener = args.listener;
    return { release: () => { listener = null; }, isConnected: () => true };
  },
}));
const reportEvents = vi.fn(async () => undefined);
const setMeetingBearer = vi.fn();
vi.mock('@ae/shared/meeting/services/meetingService.ts', () => ({
  meetingService: { reportEvents: (...a: unknown[]) => reportEvents(...(a as [])) },
  setMeetingBearer: (b: unknown) => setMeetingBearer(b),
}));

const { useWidgetRing } = await import('./useWidgetRing');

const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const ASSISTANT = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/ops';
const MEMBER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/someone';
const MEETING = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/meeting-1';
const bearer = async () => 'widget-bearer';
const session: WidgetSession = { kind: 'signed-in', userArn: ME, credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' }), bearer };

let n = 0;
function control(content: string, senderArn = ASSISTANT, opts: { control?: boolean; channelArn?: string } = {}): SocketEvent {
  return {
    kind: 'message',
    channelArn: opts.channelArn ?? MEETING,
    created: true,
    message: { messageId: `m${++n}`, content, senderArn, createdTimestamp: new Date().toISOString(), ...(opts.control === false ? {} : { control: true }) },
  };
}
async function ringing(enabled = true) {
  const hook = renderHook(() => useWidgetRing(session, enabled));
  if (enabled) await waitFor(() => expect(listener).not.toBeNull());
  return hook;
}

beforeEach(() => {
  listener = null;
  acquire.mockClear();
  reportEvents.mockClear();
  setMeetingBearer.mockClear();
});
afterEach(() => vi.useRealTimers());

describe('a ring', () => {
  it('an assistant\'s ring rings for what is left of its length, reported as the session\'s person', async () => {
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:10')));
    expect(result.current.ring).toMatchObject({ channelArn: MEETING });
    expect(result.current.ring!.endsAt - Date.now()).toBeGreaterThan(8_000);
    expect(result.current.ring!.endsAt - Date.now()).toBeLessThanOrEqual(10_000);
    expect(setMeetingBearer).toHaveBeenCalledWith(bearer);
  });

  it('DENY: a member\'s control message rings nobody', async () => {
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:10', MEMBER)));
    expect(result.current.ring).toBeNull();
  });

  it('DENY: an ordinary message that reads like a ring rings nobody, even an assistant\'s', async () => {
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:10', ASSISTANT, { control: false })));
    expect(result.current.ring).toBeNull();
  });

  it('DENY: a session that may hold no meeting does not listen', async () => {
    const { result } = await ringing(false);
    expect(acquire).not.toHaveBeenCalled();
    expect(result.current.ring).toBeNull();
  });
});

describe('how a ring ends', () => {
  it('a ring-off stops it, and a ring of that meeting arriving after it sounds nowhere', async () => {
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:10')));
    act(() => listener!.onEvent!(control('ae:ring:off')));
    expect(result.current.ring).toBeNull();
    act(() => listener!.onEvent!(control('ae:ring:10')));
    expect(result.current.ring).toBeNull();
  });

  it('DENY: a member\'s ring-off stops nothing', async () => {
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:10')));
    act(() => listener!.onEvent!(control('ae:ring:off', MEMBER)));
    expect(result.current.ring).not.toBeNull();
  });

  it('answered or dismissed, its outcome is reported once, and it stops', async () => {
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:10')));
    act(() => result.current.answer('ringDismissed'));
    expect(result.current.ring).toBeNull();
    await waitFor(() => expect(reportEvents).toHaveBeenCalledTimes(1));
    expect(reportEvents).toHaveBeenCalledWith(MEETING, null, [expect.objectContaining({ name: 'ringDismissed' })]);
  });

  it('it stops on its own when its time is up, reported as timed out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { result } = await ringing();
    act(() => listener!.onEvent!(control('ae:ring:5', ASSISTANT, { channelArn: `${MEETING}-2` })));
    expect(result.current.ring).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(6_000); });
    expect(result.current.ring).toBeNull();
    expect(reportEvents).toHaveBeenCalledWith(`${MEETING}-2`, null, [expect.objectContaining({ name: 'ringTimedOut' })]);
  });
});
