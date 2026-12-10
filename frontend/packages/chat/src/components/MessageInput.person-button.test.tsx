/**
 * MessageInput, "Get a person" (WT28): where the conversation's type declares `escalation` (the `escalation` display hint stamped
 * at creation), a button sends the declared `/person` command as the whole message, as typing it does, so the router brings in
 * the type's escalation role. Elsewhere there is no button, a shared conversation without the hint included.
 *
 * The assertion is on what reaches `sendMessage`, the boundary the command crosses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';

const sendMessage = vi.fn();
const ARN = 'arn:aws:chime:us-east-1:111:app-instance/i/channel/visit-1';
const SELF = 'arn:aws:chime:us-east-1:111:app-instance/i/user/self';
const MEMBERS = [{ userArn: SELF, name: 'Me', isBot: false }];
const state = { tier: 'shared', escalation: true as boolean | undefined };
const conversations = () => ({
  activeConversation: { id: 'visit-1', conversationArn: ARN, modelTier: state.tier, ...(state.escalation ? { escalation: true } : {}) },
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
import { escalationFromMetadata, relaysFromMetadata } from '../services/chimeService';

beforeEach(() => { sendMessage.mockReset().mockResolvedValue(undefined); });

describe('"Get a person"', () => {
  it('where the type declares escalation, sends /person as the whole message, to the conversation it was pressed in', () => {
    state.tier = 'shared';
    state.escalation = true;
    current = conversations();
    const { getByText } = render(<MessageInput />);
    fireEvent.click(getByText('conversation.getPerson'));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(sendMessage.mock.calls[0][0]).toBe('/person');
    expect(sendMessage.mock.calls[0][3]).toEqual({ id: 'visit-1', conversationArn: ARN });
  });

  it('reads the hint only as Metadata names it: escalation is true or absent', () => {
    expect(escalationFromMetadata({ escalation: true })).toEqual({ escalation: true });
    for (const v of ['true', 1, {}, undefined]) expect(escalationFromMetadata({ escalation: v })).toEqual({});
  });

  it('reads the relayed transports the creator stamped, a new transport\'s name included, and nothing malformed', () => {
    expect(relaysFromMetadata({ relays: ['email', 'call', 'carrier-pigeon'] })).toEqual({ relays: ['email', 'call', 'carrier-pigeon'] });
    expect(relaysFromMetadata({ relays: ['CALL', 7, 'a b'] })).toEqual({});
  });

  it('is not offered in a shared conversation whose type declares no escalation', () => {
    state.tier = 'shared';
    state.escalation = undefined;
    current = conversations();
    const { queryByText } = render(<MessageInput />);
    expect(queryByText('conversation.getPerson')).toBeNull();
  });

  it('is not offered in a conversation of the deployment\'s own people without the hint', () => {
    state.tier = 'premium';
    state.escalation = undefined;
    current = conversations();
    const { queryByText } = render(<MessageInput />);
    expect(queryByText('conversation.getPerson')).toBeNull();
  });
});
