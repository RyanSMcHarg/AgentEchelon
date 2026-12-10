/**
 * A PHONE CALL'S ENDED CARD OFFERS NOTHING A MEETING'S CARD DOES (DESIGN-TELEPHONY section 4): the call's card carries the call id in
 * place of a meeting id, so it is read as a call's. It offers no recording and no transcript download (`meetingFilesOf`), and it
 * never stands for the room's meeting (`latestMeetingCard`), so it offers no join or rejoin.
 */
import { describe, expect, it } from 'vitest';
import type { Message } from '@ae/shared';
import { latestMeetingCard } from './useConversationMeeting';
import { meetingCardFromMetadata, meetingFilesOf } from '@ae/shared/meeting/services/meetingService.ts';

const ASSISTANT = 'arn:aws:chime:us-east-1:123456789012:app-instance/abc/bot/visit-desk';
const CALL = `CA${'c'.repeat(32)}`;
const MEETING = '11111111-2222-3333-4444-555555555555';
const card = (event: 'meeting-started' | 'meeting-ended', meetingId: string, hosts?: string[]) =>
  meetingCardFromMetadata({ meetingCard: { event, meetingId, ...(hosts ? { hosts } : {}) } }, ASSISTANT);
const message = (id: string, meetingCard: Message['meetingCard']): Message => ({ id, content: '', timestamp: new Date(), isBot: true, meetingCard } as unknown as Message);

describe('a phone call\'s ended card', () => {
  it('is read as a call\'s by its call id; a meeting\'s card is not', () => {
    expect(card('meeting-ended', CALL)?.call).toBe(true);
    expect(card('meeting-ended', MEETING)?.call).toBeUndefined();
  });

  it('offers no recording or transcript download, while a meeting\'s ended card offers its hosts theirs', () => {
    expect(meetingFilesOf(card('meeting-ended', CALL, ['host-1']), 'host-1')).toBeUndefined();
    expect(meetingFilesOf(card('meeting-ended', MEETING, ['host-1']), 'host-1')).toEqual({ hosts: ['host-1'], viewerId: 'host-1' });
    expect(meetingFilesOf(card('meeting-started', MEETING), 'host-1')).toBeUndefined();
  });

  it('never stands for the room\'s meeting, so it offers no join or rejoin', () => {
    const started = message('m1', card('meeting-started', MEETING));
    const callEnded = message('m2', card('meeting-ended', CALL));
    expect(latestMeetingCard([started, callEnded])).toBe(started);
    expect(latestMeetingCard([callEnded])).toBeUndefined();
  });
});
