/**
 * A MEETING'S TRANSCRIPT, READ FROM ITS TRANSCRIPT CONVERSATION (DESIGN-ASSISTANT-MEETINGS C.9.1). The Amazon Chime SDK
 * channel is the record: every reader of a meeting's lines (the summary turn, the room's read of its meetings, the console)
 * reads the transcript conversation's messages and takes a line only through `readTranscriptLine`, so a line is one the
 * classification's transcriber posted with the platform's marker, and a member's message is never read as a line.
 *
 * A live read bears the reader's own identity: a reader who is not a member of the transcript conversation is refused by
 * the service, and that refusal is the answer.
 */
import { newestChannelMessages } from './chime/history.js';
import { FINAL_CHIME_REFUSALS } from './chime/send.js';
import { callTranscriptChannelIdOf, linesAsSegments, readTranscriptLine, transcriptChannelIdOf, type TranscriptLine } from './meeting-transcriber.js';
import { composeTranscript } from './meeting-transcript.js';
import { conversationRef } from './notify-directive.js';

/** The most lines one read keeps: the latest, where a meeting's decisions are. */
export const MAX_TRANSCRIPT_LINES = 3000;
/** The most pages of fifty one read lists. */
const MAX_LINE_PAGES = 100;

/** The Amazon Chime SDK messaging calls a read makes, structurally, so a test passes its own. */
export interface TranscriptMessagesClient { send(command: unknown): Promise<unknown> }

/** A meeting conversation's transcript conversation, by its ARN: the id derived from the meeting conversation's. */
export function transcriptConversationArnOf(meetingChannelArn: string): string {
  const appInstance = meetingChannelArn.split('/channel/')[0];
  return `${appInstance}/channel/${transcriptChannelIdOf(meetingChannelArn)}`;
}

/**
 * THE ENDED CARD'S LINK TO A MEETING'S TRANSCRIPT (FR55): the transcript conversation, opened in the chat app as any
 * conversation is (`?conversation=<id>`), so the service's membership decides who reads it.
 */
export const transcriptConversationLink = (transcriptArn: string): string => `?${conversationRef(transcriptArn.split('/channel/')[1] ?? '')}`;

/** One message as the service lists it, or as the archive keeps it: what `readTranscriptLine` reads. */
export interface TranscriptMessage { Sender?: { Arn?: string }; Content?: string; Metadata?: string }

/**
 * THE LINES OF ONE MEETING among messages listed newest first: each taken only through `readTranscriptLine`, at most
 * `max`, in the order spoken. Where `meetingId` is given, only that meeting's lines are kept.
 */
export function linesOfMessages(newestFirst: Iterable<TranscriptMessage>, classification: string, meetingId?: string, max = MAX_TRANSCRIPT_LINES): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  for (const m of newestFirst) {
    const line = readTranscriptLine(m, classification);
    if (!line || (meetingId && line.meetingId !== meetingId)) continue;
    out.push(line);
    if (out.length >= max) break;
  }
  return out.reverse();
}

/**
 * THE TRANSCRIPT CONVERSATION'S LINES, read live as `bearerArn`: newest first, page by page, at most `MAX_TRANSCRIPT_LINES`
 * of one meeting where `meetingId` is given, returned in the order spoken. A read the service refuses throws, so the caller
 * decides what a refusal means.
 */
export async function readTranscriptLines(
  client: TranscriptMessagesClient,
  where: { transcriptArn: string; bearerArn: string; classification: string; meetingId?: string },
): Promise<TranscriptLine[]> {
  // THE ONE HISTORY LISTING (`lib/chime/history.ts`), read no further than the lines this read keeps. Each message is read as a
  // line once, as its page arrives, and the count carried from page to page.
  let counted = 0;
  let lines = 0;
  const messages = await newestChannelMessages(client as never, where.transcriptArn, where.bearerArn, {
    maxPages: MAX_LINE_PAGES,
    enough: (read) => {
      for (; counted < read.length; counted++) {
        const line = readTranscriptLine(read[counted] as TranscriptMessage, where.classification);
        if (line && (!where.meetingId || line.meetingId === where.meetingId)) lines++;
      }
      return lines >= MAX_TRANSCRIPT_LINES;
    },
  }) as TranscriptMessage[];
  return linesOfMessages(messages, where.classification, where.meetingId);
}

/**
 * THE TRANSCRIPT'S TEXT, each line under the name its speaker is shown by (`nameOf`), in the one composition every reader
 * uses (`composeTranscript`), or null where it holds no line.
 */
export function transcriptTextOf(lines: readonly TranscriptLine[], nameOf: (personId: string) => string): string | null {
  return lines.length ? composeTranscript(linesAsSegments(lines), nameOf) : null;
}

/** The most of a transcript one turn reads as grounding: its end, where a meeting's decisions are. */
export const TRANSCRIPT_CONTEXT_CHARS = 24_000;

/**
 * THE LATEST MEETING'S TRANSCRIPT OF A MEETING CONVERSATION, as grounding for a turn that may read that conversation (a
 * room's `thread` child, DESIGN-WORKFLOWS-AND-TASKS section 6, rule 5, checked by the caller): its transcript conversation's
 * lines of the newest meeting held in it, read live as the turn's assistant, each under the name its speaker is shown by,
 * the last `TRANSCRIPT_CONTEXT_CHARS`. Null where it holds no line, or where the assistant may not read it. Never throws.
 */
export async function latestTranscriptOf(
  client: TranscriptMessagesClient,
  where: { meetingChannelArn: string; bearerArn: string; classification: string },
  namesOf: (transcriptArn: string) => Promise<ReadonlyMap<string, string>>,
): Promise<string | null> {
  const transcriptArn = transcriptConversationArnOf(where.meetingChannelArn);
  try {
    const lines = await readTranscriptLines(client, { transcriptArn, bearerArn: where.bearerArn, classification: where.classification });
    const newest = lines[lines.length - 1]?.meetingId;
    if (!newest) return null;
    const names = await namesOf(transcriptArn).catch(() => new Map<string, string>());
    const text = transcriptTextOf(lines.filter((l) => l.meetingId === newest), (id) => names.get(id) ?? 'a participant')?.trim() ?? '';
    return text ? text.slice(-TRANSCRIPT_CONTEXT_CHARS) : null;
  } catch (err) {
    // A REFUSAL IS THE ANSWER, NOT A FAULT: a thread that never held a meeting has no transcript conversation, and one the
    // assistant is not a member of is refused, so both read as none. Only another failure is worth an operator's look.
    if (!FINAL_CHIME_REFUSALS.includes((err as Error).name)) {
      console.warn('[transcript-conversation] a transcript could not be read as grounding', { err: (err as Error).name });
    }
    return null;
  }
}

/** A call's transcript conversation, by its ARN: the id derived from the conversation it was placed from and the call's id. */
export function callTranscriptArnOf(roomArn: string, callId: string): string {
  return `${roomArn.split('/channel/')[0]}/channel/${callTranscriptChannelIdOf(roomArn, callId)}`;
}
