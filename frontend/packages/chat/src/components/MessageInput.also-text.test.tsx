/**
 * MessageInput, "Also text" (DESIGN-TELEPHONY): where the conversation's type relays texts, the person may ask for one message
 * to be texted to the members it mentions. The request is `notifySms` on the send, which the provider writes as `notify.sms` on
 * the message's Metadata; the notification bridge checks membership and each recipient's consent before anything is texted.
 *
 *  - offered only where the type relays `sms`, and never in an archived conversation;
 *  - asks for a text only on a message that mentions someone, and only for that one message: it resets on send;
 *  - DENY: a message that mentions nobody asks for nothing, even with the control on.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, waitFor } from '@testing-library/react';

const sendMessage = vi.fn();
const ARN = 'arn:aws:chime:us-east-1:111:app-instance/i/channel/visit-1';
const SELF = 'arn:aws:chime:us-east-1:111:app-instance/i/user/self';
const TECH = 'arn:aws:chime:us-east-1:111:app-instance/i/user/tech';
const MEMBERS = [
  { userArn: TECH, name: 'Tech', isBot: false },
  { userArn: SELF, name: 'Me', isBot: false },
];
const state = { relays: ['sms', 'call'] as string[] | undefined, archived: false };
const conversations = () => ({
  activeConversation: { id: 'visit-1', conversationArn: ARN, modelTier: 'shared', ...(state.relays ? { relays: state.relays } : {}), ...(state.archived ? { archived: true } : {}) },
  sendMessage: (...a: unknown[]) => sendMessage(...a),
  isSending: false,
  sendError: null,
  clearSendError: () => {},
  channelMembers: MEMBERS,
  stickyTarget: null,
  setStickyTarget: () => {},
  battleWaitingBots: [],
  openWorkItems: [],
  refreshOpenWorkItems: () => {},
});
let current = conversations();

vi.mock('../providers/ConversationProvider.chime', () => ({ useConversations: () => current }));
vi.mock('../providers/AwsClientProvider', () => ({ useAwsClient: () => ({ userArn: SELF, isInitialized: true, error: null }) }));
vi.mock('@ae/shared', () => ({ useAuth: () => ({ user: { id: 'self', isAdmin: false } }), trackEvent: () => {} }));
vi.mock('@ae/shared/config/classifications.ts', async (orig) => ({
  ...(await orig() as object),
  classificationAudience: (tier: string) => (tier === 'shared' ? 'shared' : 'members'),
}));
vi.mock('../services/attachmentService', () => ({ uploadFile: vi.fn() }));
vi.mock('../services/messageLatencyTracker', () => ({ markMessageSent: () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import MessageInput from './MessageInput';

const textarea = () => document.querySelector('.message-textarea') as HTMLTextAreaElement;
const type = (text: string) => fireEvent.change(textarea(), { target: { value: text } });
const enter = () => fireEvent.keyDown(textarea(), { key: 'Enter', code: 'Enter' });
const optionsOf = (call: number) => sendMessage.mock.calls[call][2] as { notifySms?: boolean; mentionArns?: string[] } | undefined;

beforeEach(() => {
  sendMessage.mockReset().mockResolvedValue(undefined);
  state.relays = ['sms', 'call'];
  state.archived = false;
  current = conversations();
});

describe('"Also text"', () => {
  it('asks for a text to the member the message mentions, for that message alone', async () => {
    const { getByTestId } = render(<MessageInput />);
    fireEvent.click(getByTestId('composer-text-them'));
    expect(getByTestId('composer-text-them').getAttribute('aria-pressed')).toBe('true');
    type('@Tech running ten minutes late');
    enter();
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(optionsOf(0)).toMatchObject({ notifySms: true, mentionArns: [TECH] });
    expect(getByTestId('composer-text-them').getAttribute('aria-pressed')).toBe('false');
    type('@Tech see you soon');
    enter();
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(2));
    expect(optionsOf(1)?.notifySms).toBeUndefined();
  });

  it('DENY: a message that mentions nobody asks for no text', async () => {
    const { getByTestId } = render(<MessageInput />);
    fireEvent.click(getByTestId('composer-text-them'));
    type('running ten minutes late');
    enter();
    await waitFor(() => expect(sendMessage).toHaveBeenCalledTimes(1));
    expect(optionsOf(0)?.notifySms).toBeUndefined();
  });

  it('is not offered where the type relays no texts, or in an archived conversation', () => {
    state.relays = ['call'];
    current = conversations();
    const { queryByTestId, unmount } = render(<MessageInput />);
    expect(queryByTestId('composer-text-them')).toBeNull();
    unmount();
    state.relays = ['sms'];
    state.archived = true;
    current = conversations();
    expect(render(<MessageInput />).queryByTestId('composer-text-them')).toBeNull();
  });
});
