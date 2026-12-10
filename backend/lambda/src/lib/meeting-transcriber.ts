/**
 * A MEETING'S TRANSCRIPT IS A CONVERSATION (DESIGN-ASSISTANT-MEETINGS C.9.1): each speaker's turn is one message in the
 * meeting conversation's transcript conversation, posted by the classification's TRANSCRIBER, an identity that only ever
 * posts transcript lines, and attributed to its speaker in the message's metadata.
 *
 * NOBODY POSTS AS THE SPEAKER (tenet D1). The transcriber is its own AppInstanceUser, one per classification
 * (`transcriberIdFor`); the only role that bears it holds `chime:SendChannelMessage` on that classification's transcript
 * conversations alone (`MeetingsStack`), so it reads nothing and acts as nobody.
 *
 * A READER TRUSTS A LINE ONLY FROM THE TRANSCRIBER (`readTranscriptLine`): the sender is the transcriber of the
 * conversation's own classification and the marker the platform writes is present. A member's message that carries the
 * same marker is that member's own message, read as chat.
 *
 * This module is pure: names, the marker, the merge into turns, and the strict read.
 */
import { createHash } from 'node:crypto';
import { CHIME_CONTENT_SAFE, CHIME_METADATA_MAX, splitIntoChunks } from './chime/send.js';
import { TRANSCRIBER_ID_PREFIX, appInstanceUserIdFromArn, userArnFor } from './person-arn.js';

export { TRANSCRIBER_ID_PREFIX };
import { orderedSegments, type TranscriptSegment } from './meeting-transcript.js';


const CLASSIFICATION = /^[a-z0-9-]{1,64}$/;

/** The transcriber of one classification: its AppInstanceUser id. */
export function transcriberIdFor(classification: string): string {
  if (!CLASSIFICATION.test(classification)) throw new Error(`transcriberIdFor: "${classification}" is not a classification value`);
  return `${TRANSCRIBER_ID_PREFIX}${classification}`;
}

/** The transcriber of one classification, by its ARN in the app instance. */
export const transcriberArnFor = (appInstanceArn: string, classification: string): string =>
  userArnFor(appInstanceArn, transcriberIdFor(classification));

/** The classification whose transcriber an ARN names, or null for any other principal. */
export function transcriberClassificationOf(arn: string | null | undefined): string | null {
  const id = appInstanceUserIdFromArn(arn);
  if (!id || !id.startsWith(TRANSCRIBER_ID_PREFIX)) return null;
  const classification = id.slice(TRANSCRIBER_ID_PREFIX.length);
  return CLASSIFICATION.test(classification) ? classification : null;
}

/** Whether an ARN names a classification's transcriber. */
export const isTranscriberArn = (arn: string | null | undefined): boolean => transcriberClassificationOf(arn) !== null;

/** The metadata key the transcriber writes on every line: the marker a reader requires beside the sender. */
export const TRANSCRIPT_MARKER = 'transcript';

/** What a transcript line's marker carries: the speaker's AppInstanceUser id, the meeting, and when the turn began. */
export interface TranscriptLineMarker {
  speaker: string;
  meetingId: string;
  /** When the turn's first line was spoken, epoch milliseconds, as the service times its results. */
  at: number;
}

/** One speaker's consecutive lines, merged into the text of one message. */
export interface TranscriptTurn {
  speaker: string;
  at: number;
  text: string;
  /** The service's result ids the turn holds, in the order spoken: the turn's request token is derived from them. */
  resultIds: string[];
}

/** The encoded budget a turn's text is held to: a part of a longer turn is its own message, so the medium's cap is never met. */
export const TURN_CONTENT_BUDGET = CHIME_CONTENT_SAFE;

/**
 * THE TURNS OF ONE REPORT: its lines in the order spoken, a speaker's consecutive lines merged into one turn, a new turn
 * where the speaker changes. A turn longer than one message holds is posted as consecutive turns of the same speaker, each
 * within the budget.
 */
export function mergeTurns(segments: readonly TranscriptSegment[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = [];
  for (const s of orderedSegments(segments)) {
    const last = turns[turns.length - 1];
    if (last && last.speaker === s.personId) {
      last.text = `${last.text} ${s.text}`;
      last.resultIds.push(s.resultId);
    } else {
      turns.push({ speaker: s.personId, at: s.startMs, text: s.text, resultIds: [s.resultId] });
    }
  }
  return turns.flatMap((t) => {
    const parts = splitIntoChunks(t.text, TURN_CONTENT_BUDGET);
    return parts.map((text, i) => ({ ...t, text, resultIds: i === 0 ? t.resultIds : [...t.resultIds, `part-${i}`] }));
  });
}

/** The metadata a turn is posted with: the marker alone, within the medium's metadata cap. */
export function turnMetadata(turn: TranscriptTurn, meetingId: string): string {
  const marker: TranscriptLineMarker = { speaker: turn.speaker, meetingId, at: Math.floor(turn.at) };
  const json = JSON.stringify({ [TRANSCRIPT_MARKER]: marker });
  if (encodeURIComponent(json).length > CHIME_METADATA_MAX) throw new Error('a transcript line\'s marker does not fit its metadata');
  return json;
}

/**
 * A TURN'S REQUEST TOKEN, from its meeting, speaker and result ids: a report sent twice posts each of its turns once, as the
 * Amazon Chime SDK answers a repeated `ClientRequestToken` with the message it already holds.
 */
export function turnRequestToken(meetingId: string, turn: Pick<TranscriptTurn, 'speaker' | 'resultIds'>): string {
  return `tr-${createHash('sha256').update(JSON.stringify([meetingId, turn.speaker, turn.resultIds])).digest('hex').slice(0, 60)}`;
}

/** A line as a reader takes it. */
export interface TranscriptLine extends TranscriptLineMarker {
  text: string;
}

/**
 * A MESSAGE READ AS A TRANSCRIPT LINE, or null. A line is taken only where its sender is the transcriber of `classification`
 * and its metadata carries the marker with a speaker, a meeting and a time. Anything else, a member's message carrying the
 * marker included, is not a transcript line.
 */
export function readTranscriptLine(
  message: { Sender?: { Arn?: string }; Content?: string; Metadata?: string } | null | undefined,
  classification: string,
): TranscriptLine | null {
  if (!message || transcriberClassificationOf(message.Sender?.Arn) !== classification) return null;
  let meta: unknown;
  try { meta = JSON.parse(message.Metadata ?? ''); } catch { return null; }
  const m = (meta && typeof meta === 'object' ? (meta as Record<string, unknown>)[TRANSCRIPT_MARKER] : undefined) as Record<string, unknown> | undefined;
  if (!m || typeof m !== 'object') return null;
  const at = Number(m.at);
  if (typeof m.speaker !== 'string' || !m.speaker || typeof m.meetingId !== 'string' || !m.meetingId || !Number.isFinite(at)) return null;
  let text = message.Content ?? '';
  try { text = decodeURIComponent(text); } catch { /* the raw form */ }
  return { speaker: m.speaker, meetingId: m.meetingId, at, text: text.trim() };
}

/** The lines as segments, so the one composer and the one ordering read them as they read every transcript. */
export const linesAsSegments = (lines: readonly TranscriptLine[]): TranscriptSegment[] =>
  lines.map((l, i) => ({ resultId: `line-${String(i).padStart(6, '0')}`, personId: l.speaker, startMs: l.at, endMs: l.at, text: l.text }));

/**
 * THE TRANSCRIPT CONVERSATION'S CHANNEL ID, derived from its meeting conversation's: the same every time, so two first
 * lines create or get one conversation, and a membership change finds it from the meeting conversation alone.
 */
export function transcriptChannelIdOf(meetingChannelArn: string): string {
  return `trn-${createHash('sha256').update(JSON.stringify(['trn', meetingChannelArn])).digest('hex').slice(0, 32)}`;
}

/**
 * A CALL'S TRANSCRIPT CONVERSATION'S CHANNEL ID (DESIGN-TELEPHONY section 4), derived from the conversation the call was
 * placed from and the call's id (its first leg's): the same every time, so every line, every leg and the call's end find
 * one conversation, and no call's transcript conversation shares an id with a meeting's.
 */
export function callTranscriptChannelIdOf(roomArn: string, callId: string): string {
  return `trn-${createHash('sha256').update(JSON.stringify(['trn-call', roomArn, callId])).digest('hex').slice(0, 32)}`;
}
