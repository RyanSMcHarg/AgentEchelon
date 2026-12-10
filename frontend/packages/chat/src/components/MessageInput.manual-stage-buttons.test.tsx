/**
 * MessageInput, a type's manual stages: where channel Metadata names the stages the type declares (`manualStages`) and the signed-in
 * person as their role's holder (`manualStagesFor`), both display hints, a button per stage sends `/<stage>` as the whole message, as
 * typing it does. Nobody else is shown them, and an archived conversation shows none. The router's own record is the boundary. A
 * button carries the label the type's declaration gives its stage (`manualStageLabels`, a display hint beside the names), and a
 * stage with none is labeled by its command. The locale holds no stage's words: a field-service visit's Arrived and Leaving are
 * its declaration's.
 *
 * The assertion is on what reaches `sendMessage`, the boundary the command crosses.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent } from '@testing-library/react';

const sendMessage = vi.fn();
const ARN = 'arn:aws:chime:us-east-1:111:app-instance/i/channel/visit-1';
const SELF = 'arn:aws:chime:us-east-1:111:app-instance/i/user/self';
const MEMBERS = [{ userArn: SELF, name: 'Me', isBot: false }];
const state: { holders?: string[]; stages: string[]; labels?: Record<string, string>; archived: boolean } = { holders: ['self'], stages: ['arrived', 'leaving'], labels: { arrived: 'Arrived', leaving: 'Leaving' }, archived: false };
const conversations = () => ({
  activeConversation: {
    id: 'visit-1', conversationArn: ARN, modelTier: 'shared', archived: state.archived,
    ...(state.holders ? { manualStagesFor: state.holders, manualStages: state.stages, ...(state.labels ? { manualStageLabels: state.labels } : {}) } : {}),
  },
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
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (k: string, o?: { defaultValue?: string }) => o?.defaultValue ?? k }),
}));

import MessageInput from './MessageInput';
import { manualStagesFromMetadata } from '../services/chimeService';
import en from '@ae/shared/locales/en.json';

beforeEach(() => { sendMessage.mockReset().mockResolvedValue(undefined); });

describe('a type\'s manual stages', () => {
  it('the holder\'s Arrived sends /arrived, and Leaving sends /leaving, each labeled by its declaration and sent as the whole message', () => {
    state.holders = ['self'];
    state.stages = ['arrived', 'leaving'];
    state.labels = { arrived: 'Arrived', leaving: 'Leaving' };
    state.archived = false;
    current = conversations();
    const { getByText } = render(<MessageInput />);
    fireEvent.click(getByText('Arrived'));
    fireEvent.click(getByText('Leaving'));
    expect(sendMessage.mock.calls.map((c) => c[0])).toEqual(['/arrived', '/leaving']);
    expect(sendMessage.mock.calls[0][3]).toEqual({ id: 'visit-1', conversationArn: ARN });
  });

  it('a second shape: another type\'s declared stage shows its own button, labeled by its command, and sends it', () => {
    state.holders = ['self'];
    state.stages = ['picked-up'];
    state.labels = undefined;
    state.archived = false;
    current = conversations();
    const { getByText, queryByText } = render(<MessageInput />);
    expect(queryByText('Arrived')).toBeNull();
    fireEvent.click(getByText('/picked-up'));
    expect(sendMessage.mock.calls.map((c) => c[0])).toEqual(['/picked-up']);
  });

  it('DENY: someone Metadata does not name, a conversation with no hint, and an archived conversation show no button', () => {
    for (const [holders, archived] of [[['someone-else'], false], [undefined, false], [['self'], true]] as const) {
      state.holders = holders ? [...holders] : undefined;
      state.stages = ['arrived', 'leaving'];
      state.labels = { arrived: 'Arrived', leaving: 'Leaving' };
      state.archived = archived;
      current = conversations();
      const { queryByText, unmount } = render(<MessageInput />);
      expect(queryByText('Arrived')).toBeNull();
      expect(queryByText('Leaving')).toBeNull();
      unmount();
    }
  });

  it('reads the hint as stage names and ids alone: anything else in Metadata is dropped', () => {
    expect(manualStagesFromMetadata({ manualStages: ['arrived', 'Bad Stage', 3], manualStagesFor: ['tech-1', 'bad id', 7, 'arn:aws:x'] }))
      .toEqual({ manualStages: ['arrived'], manualStagesFor: ['tech-1'] });
    expect(manualStagesFromMetadata({ manualStages: ['arrived'], manualStagesFor: 'tech-1' })).toEqual({});
    expect(manualStagesFromMetadata({ manualStagesFor: ['tech-1'] })).toEqual({});
    expect(manualStagesFromMetadata({})).toEqual({});
  });

  it('reads a stage\'s label only for a listed stage, as one short line', () => {
    expect(manualStagesFromMetadata({
      manualStages: ['arrived', 'leaving'], manualStagesFor: ['tech-1'],
      manualStageLabels: { arrived: 'Arrived', leaving: 'x'.repeat(25), other: 'Other', 'bad': 3 },
    })).toEqual({ manualStages: ['arrived', 'leaving'], manualStagesFor: ['tech-1'], manualStageLabels: { arrived: 'Arrived' } });
    expect(manualStagesFromMetadata({ manualStages: ['arrived'], manualStagesFor: ['tech-1'], manualStageLabels: { arrived: 'Two\nlines' } }))
      .toEqual({ manualStages: ['arrived'], manualStagesFor: ['tech-1'] });
    expect(manualStagesFromMetadata({ manualStages: ['arrived'], manualStagesFor: ['tech-1'], manualStageLabels: ['Arrived'] }))
      .toEqual({ manualStages: ['arrived'], manualStagesFor: ['tech-1'] });
  });

  it('the locale carries no stage\'s words: a stage\'s label is its declaration\'s, else its command', () => {
    const conversation = (en as { conversation: Record<string, unknown> }).conversation;
    expect(conversation.manualStage).toBeUndefined();
    expect(conversation.manualStageHelp).toBeUndefined();
  });
});
