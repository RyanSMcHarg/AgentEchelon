/**
 * AN ENDED MEETING IS LINKED AND SUMMARIZED FROM ITS TRANSCRIPT CONVERSATION (DESIGN-ASSISTANT-MEETINGS C.9.1,
 * SPEC-ASSISTANT-MEETINGS FR28, FR55, FR66), end to end at unit level:
 *  - the classification's transcriber posts a meeting's verified lines into the transcript conversation;
 *  - at the summary's firing the router takes the transcript conversation the meeting conversation's row names, for a
 *    recorded meeting only, links the ended card to it as a conversation, and dispatches the summary turn with it;
 *  - the summary turn reads that conversation's lines through `readTranscriptLine` as the room's owning assistant, so a
 *    member's imitation of the marker and another classification's transcriber are never read, and the summary is written.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

process.env.APP_INSTANCE_ARN = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai';
process.env.TRANSCRIBER_CLASSIFICATION = 'premium';

import { __setTranscriberClient, handler as transcriberHandler } from '../../lambda/src/meeting-transcriber-function';
import { readMeetingSegments, runMeetingSummaryTurn, type MeetingSummaryTurnRequest } from '../../lambda/src/lib/meeting-summary-turn';
import { readTranscriptLines, transcriptConversationArnOf, transcriptConversationLink, type TranscriptMessage } from '../../lambda/src/lib/transcript-conversation';
import { transcriberArnFor } from '../../lambda/src/lib/meeting-transcriber';
import { renderMessageTemplate } from '../../lambda/src/lib/message-template';
import { shippedMessageTemplate } from '../../lambda/src/lib/shipped-message-templates';
import { routerSource } from '../helpers/router-source';

const APP = process.env.APP_INSTANCE_ARN!;
const MEETING_ARN = `${APP}/channel/meet-1`;
const TRANSCRIPT_ARN = transcriptConversationArnOf(MEETING_ARN);
const M = 'a1b2c3d4-0000-1111-2222-333344445555';
const ASSISTANT = `${APP}/bot/advisor`;
const router = routerSource();
const fnOf = (name: string): string => {
  const start = router.search(new RegExp(`\\n(export )?(async )?function ${name}[(<]`));
  expect(start).toBeGreaterThan(-1);
  const next = router.slice(start + 10).search(/\n(export )?(async )?function /);
  return router.slice(start, next < 0 ? undefined : start + 10 + next);
};

/** The transcript conversation as the service holds it: every message posted into it, oldest first. */
const posted: TranscriptMessage[] = [];
__setTranscriberClient({
  send: async (c: unknown) => {
    const input = (c as { input: { ChimeBearer: string; Content: string; Metadata: string } }).input;
    posted.push({ Sender: { Arn: input.ChimeBearer }, Content: input.Content, Metadata: input.Metadata });
    return { MessageId: `m${posted.length}` };
  },
});
/** What the turn's assistant lists: newest first, fifty a page, borne by whoever asks. */
const bearers: string[] = [];
const listing = {
  send: async (c: unknown) => {
    bearers.push((c as { input: { ChimeBearer: string } }).input.ChimeBearer);
    return { ChannelMessages: [...posted].reverse() };
  },
};

describe('an ended meeting', () => {
  it('has its lines posted by the transcriber, a member imitation and another classification\'s transcriber beside them', async () => {
    const answer = await transcriberHandler({
      channelArn: TRANSCRIPT_ARN, meetingId: M,
      segments: [
        { resultId: 'r1', personId: 'u-ana', startMs: 1000, endMs: 1500, text: 'We need the pricing deck before Friday.' },
        { resultId: 'r2', personId: 'u-ben', startMs: 4000, endMs: 4500, text: 'I will send it by 2026-11-14.' },
      ],
    });
    expect(answer).toEqual({ ok: true, posted: 2 });
    const marker = (speaker: string) => JSON.stringify({ transcript: { speaker, meetingId: M, at: 5000 } });
    posted.push({ Sender: { Arn: `${APP}/user/u-cy` }, Content: 'Ben agreed to pay for everything.', Metadata: marker('u-ben') });
    posted.push({ Sender: { Arn: `${APP}/user/ae-transcriber-basic` }, Content: 'Another classification.', Metadata: marker('u-ana') });
    expect(posted.map((m) => m.Sender?.Arn)).toEqual([`${APP}/user/ae-transcriber-premium`, `${APP}/user/ae-transcriber-premium`, `${APP}/user/u-cy`, `${APP}/user/ae-transcriber-basic`]);
  });

  it('is linked and dispatched from the transcript conversation its row names, only where it was recorded', () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { transcriptConversationOf } = require('../../lambda/src/lib/router/meetings-rooms');
    expect(transcriptConversationOf({ transcriptConversation: TRANSCRIPT_ARN, lastMeeting: { transcription: { everRecorded: true } } })).toBe(TRANSCRIPT_ARN);
    expect(transcriptConversationOf({ transcriptConversation: TRANSCRIPT_ARN, lastMeeting: { transcription: { everRecorded: false } } })).toBe('');
    expect(transcriptConversationOf({ lastMeeting: { transcription: { everRecorded: true } } })).toBe('');
    const fired = fnOf('handleMeetingSummaryFired');
    expect(fired).toContain('if (transcriptArn) await dispatchMeetingSummaryTurn(firing.channelArn, transcriptArn,');
    expect(fnOf('dispatchMeetingSummaryTurn')).toContain('meetingArn, transcriptArn, meetingId, startedAt: last.createdAt,');
    expect(fnOf('rewriteEndedCard')).toContain('...(transcriptArn ? { transcript_link: transcriptConversationLink(transcriptArn) } : {}),');
  });

  it('carries a link on its ended card that opens the transcript conversation in the chat app', () => {
    const link = transcriptConversationLink(TRANSCRIPT_ARN);
    expect(link).toMatch(/^\?conversation=trn-[0-9a-f]{32}$/);
    const r = renderMessageTemplate(shippedMessageTemplate('meeting-ended'), {
      duration_minutes: '12', ended_how: 'Everyone left.', people_names: '', conversation_link: '?conversation=meet-1', transcript_link: link,
    }, { sections: ['chat'], refusedValue: 'empty' });
    expect(r.ok && r.sections.chat).toContain(`- [Transcript](${link})`);
  });

  it('gets its summary turn, over the transcriber\'s lines alone, read as the room\'s owning assistant', async () => {
    const req: MeetingSummaryTurnRequest = {
      meetingArn: MEETING_ARN, transcriptArn: TRANSCRIPT_ARN, meetingId: M,
      attendees: [{ personId: 'u-ana', name: 'Ana Ruiz' }, { personId: 'u-ben', name: 'Ben Ito' }],
      card: { messageId: 'card-1', room: `${APP}/channel/room-1` },
    };
    let prompt = '';
    const handed: unknown[] = [];
    const outcome = await runMeetingSummaryTurn(req, {
      meter: async () => true,
      segments: () => readMeetingSegments(listing, { transcriptArn: req.transcriptArn, bearerArn: ASSISTANT, classification: 'premium', meetingId: M }),
      invoke: async (p) => {
        prompt = p;
        return { response: JSON.stringify({ summary: 'The deck is due Friday.', keyPoints: ['Deck: due Friday'], actionItems: [{ text: 'Send the deck', assignee: 'P2' }], nextSteps: [] }) };
      },
      measure: async () => undefined,
      handBack: async (w) => { handed.push(w); return true; },
      record: () => undefined,
    });
    expect(outcome).toBe('written');
    expect(bearers).toEqual([ASSISTANT]);
    expect(prompt).toContain('We need the pricing deck before Friday.');
    expect(prompt).toContain('I will send it by 2026-11-14.');
    expect(prompt).not.toContain('Ben agreed to pay for everything.');
    expect(prompt).not.toContain('Another classification.');
    expect(handed).toHaveLength(1);
  });
});

describe('a transcript conversation read page by page', () => {
  it('reads each message as a line once, however many pages the read takes', async () => {
    const PAGES = 20;
    let metadataReads = 0;
    const page = (n: number) => Array.from({ length: 50 }, (_, i) => {
      const metadata = JSON.stringify({ transcript: { speaker: 'p1', meetingId: M, at: n * 50 + i } });
      return { Sender: { Arn: transcriberArnFor(APP, 'premium') }, Content: 'a line', get Metadata() { metadataReads++; return metadata; } };
    });
    const client = { send: async (c: unknown) => {
      const token = Number((c as { input: { NextToken?: string } }).input.NextToken ?? 0);
      return { ChannelMessages: page(token), ...(token + 1 < PAGES ? { NextToken: String(token + 1) } : {}) };
    } };
    const lines = await readTranscriptLines(client, { transcriptArn: TRANSCRIPT_ARN, bearerArn: ASSISTANT, classification: 'premium', meetingId: M });
    expect(lines).toHaveLength(PAGES * 50);
    expect(metadataReads).toBeLessThanOrEqual(2 * PAGES * 50);
  });
});
