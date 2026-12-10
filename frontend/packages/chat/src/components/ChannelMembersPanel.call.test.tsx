/**
 * ChannelMembersPanel: the call button beside a member (SPEC-TELEPHONY FR1, FR9).
 *
 * The button is shown only where the conversation's type relays `call` (a display hint from channel Metadata), beside another
 * person, never beside the viewer or an assistant. Pressing it sends the person's own message mentioning that member, with the
 * call directive; the notification bridge places the call after its own checks.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

const APP = 'arn:aws:chime:us-east-1:111:app-instance/i';
const ARN = `${APP}/channel/c1`;
const SELF = `${APP}/user/self`;
const CUSTOMER = `${APP}/user/cust`;
const BOT = `${APP}/bot/assist`;
const sendMessage = vi.fn();

const MEMBERS = [
  { userArn: SELF, name: 'Tech', isBot: false },
  { userArn: CUSTOMER, name: 'Casey', isBot: false },
  { userArn: BOT, name: 'Assistant', isBot: true },
];
let conversations: Record<string, unknown> = {};

vi.mock('../providers/ConversationProvider.chime', () => ({ useConversations: () => conversations }));
vi.mock('../providers/AwsClientProvider', () => ({ useAwsClient: () => ({ userArn: SELF }) }));
vi.mock('../services/chimeService', () => ({ chimeService: { listModerators: () => Promise.resolve(new Set<string>()) } }));
vi.mock('../services/conversationManagementService', () => ({ removeConversationMember: vi.fn() }));
vi.mock('../services/channelBattleService', () => ({ enableBattle: vi.fn(), disableBattle: vi.fn(), getBattleConfig: vi.fn() }));
vi.mock('@ae/shared', async () => ({
  useAuth: () => ({ user: { isAdmin: false } }),
  listExperiments: () => Promise.resolve([]),
  personApiServes: () => false,
  // The real reader of a person's id from their ARN, from its own module (the barrel is not loaded under jsdom).
  personIdFromArn: (await import('../../../shared/src/utils/principalArn')).personIdFromArn,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { mention?: string; name?: string }) => (o?.mention ? `Calling ${o.mention}` : o?.name ? `${k}:${o.name}` : k) }),
}));

import ChannelMembersPanel from './ChannelMembersPanel';

const conversationWith = (extra: Record<string, unknown>) => {
  const active = { id: 'c1', conversationArn: ARN, modelTier: 'standard', ...extra };
  conversations = { activeConversation: active, channelMembers: MEMBERS, sendMessage };
};

beforeEach(() => { sendMessage.mockReset().mockResolvedValue(undefined); });

describe('the call button beside a member', () => {
  it('is shown beside another person where the type relays calls, and sends the person\'s own message with the call directive', async () => {
    conversationWith({ relays: ['email', 'sms', 'call'] });
    render(<ChannelMembersPanel isOpen onClose={() => undefined} />);
    const buttons = screen.getAllByRole('button', { name: /membersPanel\.call\.label/ });
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveAccessibleName('membersPanel.call.label:Casey');
    fireEvent.click(buttons[0]);
    expect(sendMessage).toHaveBeenCalledWith('Calling @<Casey|cust>', undefined, { notifyCall: true }, { id: 'c1', conversationArn: ARN });
  });

  it('DENY: no button where the type relays no call, or in an archived conversation', () => {
    for (const extra of [{ relays: ['email'] }, {}, { relays: ['call'], archived: true }]) {
      conversationWith(extra);
      const { unmount } = render(<ChannelMembersPanel isOpen onClose={() => undefined} />);
      expect(screen.queryAllByRole('button', { name: /membersPanel\.call\.label/ })).toHaveLength(0);
      unmount();
    }
    expect(sendMessage).not.toHaveBeenCalled();
  });
});
