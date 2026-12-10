/**
 * WHAT IS HISTORY AND WHAT IS LIVE in one conversation: a redirect the assistant announces moves the person only when
 * it arrives live, and the history is fixed once, when the first read answers, also when that read is empty.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { act } from '@testing-library/react';
import { renderWidget } from '../test/render';
import type { WidgetSession } from '../session/widgetSession';
import type { WidgetMessage } from '../messaging/messageFormat';

const state = vi.hoisted(() => ({ loaded: false, messages: [] as unknown[] }));
vi.mock('../messaging/useConversation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../messaging/useConversation')>()),
  useConversation: () => ({
    messages: state.messages, status: 'live', members: [], loaded: state.loaded, hasOlder: false, loadingOlder: false,
    loadOlder: async () => undefined, typing: false, send: async () => undefined, retry: () => undefined,
    edit: async () => true, remove: async () => true,
  }),
}));

const { ConversationView, NAVIGATE_AFTER_MS } = await import('./ConversationView');

const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1';
const ELSEWHERE = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c2';
const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const session: WidgetSession = { kind: 'signed-in', userArn: ME, credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' }) };

const redirect = (id: string): WidgetMessage => ({
  id,
  content: 'Moving you to Billing',
  sender: { arn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/assistant', name: 'Assistant' },
  timestamp: new Date('2026-11-09T10:00:00Z'),
  isBot: true,
  mine: false,
  inFlight: false,
  targeted: false,
  status: 'sent',
  navigateChannel: { channelArn: ELSEWHERE, channelName: 'Billing' },
});

beforeEach(() => {
  vi.useFakeTimers();
  state.loaded = false;
  state.messages = [];
});
afterEach(() => vi.useRealTimers());

describe('a redirect the assistant announces', () => {
  it('moves the person when it is the first message of a conversation that was empty when opened', () => {
    const onNavigate = vi.fn();
    const view = renderWidget(<ConversationView session={session} conversationArn={CHANNEL} onNavigate={onNavigate} />);
    state.loaded = true;
    view.rerenderWidget(<ConversationView session={session} conversationArn={CHANNEL} onNavigate={onNavigate} />);
    state.messages = [redirect('m1')];
    view.rerenderWidget(<ConversationView session={session} conversationArn={CHANNEL} onNavigate={onNavigate} />);
    act(() => { vi.advanceTimersByTime(NAVIGATE_AFTER_MS); });
    expect(onNavigate).toHaveBeenCalledWith(ELSEWHERE, 'Billing');
  });

  it('DENY: one already in the history when the conversation opens moves nobody', () => {
    const onNavigate = vi.fn();
    state.loaded = true;
    state.messages = [redirect('m1')];
    renderWidget(<ConversationView session={session} conversationArn={CHANNEL} onNavigate={onNavigate} />);
    act(() => { vi.advanceTimersByTime(NAVIGATE_AFTER_MS); });
    expect(onNavigate).not.toHaveBeenCalled();
  });
});
