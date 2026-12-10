/**
 * MessageInput, a photo asked for (a workflow send's `asks: 'photo'`, the field-service demo's still request): the composer offers
 * the camera beside the request, and what is taken is staged as this person's own attachment.
 *
 *  - offered while an assistant's request targeted to this person is the latest ask, until they post after it;
 *  - the camera input asks the device for its rear camera (`capture="environment"`), images only;
 *  - DENY: no request, a request this person has answered, or an archived conversation offers nothing;
 *  - DENY: an ask read off a member's message, or one not targeted to this person, is no ask (`photoAskFromMetadata`).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render } from '@testing-library/react';

const ARN = 'arn:aws:chime:us-east-1:111:app-instance/i/channel/ws-1';
const SELF = 'arn:aws:chime:us-east-1:111:app-instance/i/user/self';
const BOT = 'arn:aws:chime:us-east-1:111:app-instance/i/bot/field-tech';
const state = { messages: [] as Array<Record<string, unknown>>, archived: false };
const conversations = () => ({
  activeConversation: { id: 'ws-1', conversationArn: ARN, modelTier: 'field', ...(state.archived ? { archived: true } : {}) },
  messages: state.messages,
  sendMessage: vi.fn(),
  isSending: false,
  sendError: null,
  clearSendError: () => {},
  channelMembers: [],
  stickyTarget: null,
  setStickyTarget: () => {},
  battleWaitingBots: [],
  openWorkItems: [],
  refreshOpenWorkItems: () => {},
});
let current = conversations();

vi.mock('../providers/ConversationProvider.chime', () => ({ useConversations: () => current }));
vi.mock('../providers/AwsClientProvider', () => ({ useAwsClient: () => ({ userArn: SELF, isInitialized: true, error: null }) }));
vi.mock('@ae/shared', async () => ({
  useAuth: () => ({ user: { id: 'self', isAdmin: false } }), trackEvent: () => {},
  // The real principal check, so the DENY below is the one the app runs.
  isAssistantArn: (await import('../../../shared/src/utils/principalArn')).isAssistantArn,
}));
vi.mock('../services/attachmentService', () => ({ uploadFile: vi.fn() }));
vi.mock('../services/messageLatencyTracker', () => ({ markMessageSent: () => {} }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

import MessageInput from './MessageInput';
import { photoAskFromMetadata } from '@ae/shared/meeting/services/meetingService.ts';

const ask = { id: 'm1', content: 'Post a still', sender: { arn: BOT }, isBot: true, asksPhoto: true };
const mine = { id: 'm2', content: '', sender: { arn: SELF }, isBot: false };

beforeEach(() => {
  state.messages = [];
  state.archived = false;
  current = conversations();
});

describe('a photo asked for', () => {
  it('offers the rear camera, images only, while the request is the latest ask', () => {
    state.messages = [ask];
    current = conversations();
    const { getByTestId } = render(<MessageInput />);
    expect(getByTestId('composer-photo-asked')).toBeTruthy();
    const input = getByTestId('composer-camera-input') as HTMLInputElement;
    expect(input.getAttribute('capture')).toBe('environment');
    expect(input.getAttribute('accept')).toBe('image/*');
  });

  it('DENY: no request, a request answered, or an archived conversation offers no camera', () => {
    const { queryByTestId, unmount } = render(<MessageInput />);
    expect(queryByTestId('composer-photo-asked')).toBeNull();
    unmount();
    state.messages = [ask, mine];
    current = conversations();
    const answered = render(<MessageInput />);
    expect(answered.queryByTestId('composer-photo-asked')).toBeNull();
    answered.unmount();
    state.messages = [ask];
    state.archived = true;
    current = conversations();
    expect(render(<MessageInput />).queryByTestId('composer-photo-asked')).toBeNull();
  });

  it('DENY: an ask is read only from an assistant\'s message targeted to this person', () => {
    expect(photoAskFromMetadata({ asks: 'photo' }, BOT, true)).toBe(true);
    expect(photoAskFromMetadata({ asks: 'photo' }, SELF, true)).toBeUndefined();
    expect(photoAskFromMetadata({ asks: 'photo' }, BOT, false)).toBeUndefined();
    expect(photoAskFromMetadata({ asks: 'video' }, BOT, true)).toBeUndefined();
  });
});
