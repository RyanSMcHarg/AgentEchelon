/**
 * A MEETING'S TRANSCRIPT (SPEC-ASSISTANT-MEETINGS FR28): the meeting is transcribed by Amazon Chime SDK live
 * transcription (`StartMeetingTranscription`), each attendee's app receives the transcript on the meeting's data channel
 * (`transcriptionController.subscribeToTranscriptEvent`) and sends what it heard to the meetings function
 * (`POST /meetings/transcript`), and the classification's transcriber posts each verified turn into the meeting's transcript
 * conversation (DESIGN-ASSISTANT-MEETINGS C.9.1, `meeting-transcriber.ts`).
 *
 * EACH APP REPORTS ITS OWN PERSON'S SPEECH ONLY. A segment is kept only where the service attributes it to the reporting
 * attendee, and that attendee is proven the caller's (`GetAttendee`, its `ExternalUserId` is the caller's AppInstanceUser
 * id), so every line of a transcript is attributed to the person whose app heard themself say it, and no member can put
 * words in another's mouth.
 *
 * THE TRANSCRIPT IS A CONVERSATION, the Amazon Chime SDK channel its record (tenet D7), and no line is an S3 object, so the
 * conversation store has no transcript family: no key of one is built, signed or expired.
 *
 * IT IS THE MEETING'S SPEECH AND NOTHING ELSE. A report carries speech segments only (`SEGMENT_FIELDS`), and an item that
 * carries anything else, a chat message's id or a message's target among them, is not kept. No chat message of the
 * meeting's conversation, and never a targeted one, is written to a transcript or read into its summary.
 */

const RESULT = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * THE LIVE TRANSCRIPTION SETTINGS: Amazon Transcribe, United States English, with partial results stabilized at high
 * stability so a line an app reports is the one every app saw.
 */
export const MEETING_TRANSCRIPTION_CONFIGURATION = {
  EngineTranscribeSettings: {
    LanguageCode: 'en-US',
    EnablePartialResultsStabilization: true,
    PartialResultsStability: 'high',
  },
} as const;

/** Whether this deployment transcribes its meetings from their start (`meetingTranscription` in the deploy config). */
export const meetingTranscriptionEnabled = (raw: string | undefined = process.env.MEETING_TRANSCRIPTION): boolean => raw === 'true';

/**
 * Whether a meeting transcribed from its start is in RECORDING mode (`meetingRecording`): captions, the stored transcript
 * and the summary. Recording is the default mode, so only an explicit `false` starts in captions-only mode.
 */
export const meetingRecordingByDefault = (raw: string | undefined = process.env.MEETING_RECORDING): boolean => raw !== 'false';

/** One line of a transcript: what one person said, when, by the service's result id. */
export interface TranscriptSegment {
  resultId: string;
  /** The speaker's AppInstanceUser id: the attendee's `ExternalUserId`. */
  personId: string;
  /** When it was spoken, in milliseconds, as the service times its results. */
  startMs: number;
  endMs: number;
  text: string;
}

/** The most segments one report carries, and the longest one line. */
export const MAX_SEGMENTS_PER_REPORT = 25;
export const MAX_SEGMENT_CHARS = 2000;

/** The fields a reported segment carries: one final result of the service's speech, and nothing else. */
export const SEGMENT_FIELDS: ReadonlySet<string> = new Set(['resultId', 'attendeeId', 'text', 'startMs', 'endMs']);

/** How far a line's time may sit outside its recording's window, for the service's clock and this function's. */
export const TRANSCRIPT_CLOCK_SKEW_MS = 2_000;

/**
 * THE SEGMENTS AN APP REPORTED, read strictly. Only final results the service attributed to the reporting attendee are
 * kept, each carrying the speech fields alone and spoken inside `window` (epoch milliseconds, both ends included): the
 * rest are counted as skipped. A report that is not a list, or is longer than one report carries, is refused.
 */
export function readReportedSegments(
  raw: unknown, reporter: { attendeeId: string; personId: string }, window?: { fromMs: number; untilMs: number },
): { segments: TranscriptSegment[]; skipped: number } | { refused: 'INVALID_SEGMENTS' } {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SEGMENTS_PER_REPORT) return { refused: 'INVALID_SEGMENTS' };
  const segments: TranscriptSegment[] = [];
  let skipped = 0;
  for (const item of raw) {
    const r = item && typeof item === 'object' ? item as Record<string, unknown> : {};
    const text = typeof r.text === 'string' ? r.text.replace(/\s+/g, ' ').trim() : '';
    const startMs = Number(r.startMs);
    const endMs = Number(r.endMs);
    const ok = Object.keys(r).every((k) => SEGMENT_FIELDS.has(k))
      && (!window || (startMs >= window.fromMs && startMs <= window.untilMs))
      && r.attendeeId === reporter.attendeeId
      && typeof r.resultId === 'string' && RESULT.test(r.resultId)
      && text.length > 0 && text.length <= MAX_SEGMENT_CHARS
      && Number.isFinite(startMs) && startMs >= 0 && Number.isFinite(endMs) && endMs >= startMs;
    if (!ok) { skipped++; continue; }
    segments.push({ resultId: r.resultId as string, personId: reporter.personId, startMs, endMs, text });
  }
  return { segments, skipped };
}

/** A segment as stored, read strictly; null for anything else. */
export function readStoredSegment(raw: unknown): TranscriptSegment | null {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  if (typeof r.resultId !== 'string' || typeof r.personId !== 'string' || typeof r.text !== 'string') return null;
  const startMs = Number(r.startMs);
  const endMs = Number(r.endMs);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  return { resultId: r.resultId, personId: r.personId, startMs, endMs, text: r.text };
}

/** `m:ss`, or `h:mm:ss` past an hour, from milliseconds. */
export function transcriptClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/**
 * A MEETING'S LINES IN THE ORDER SPOKEN: by when each was spoken, then the service's result id, then the speaker. A result
 * delivered twice to one speaker is one line; the same result heard from two speakers is a line for each.
 */
export function orderedSegments(segments: readonly TranscriptSegment[]): TranscriptSegment[] {
  const seen = new Set<string>();
  return [...segments].sort((a, b) => a.startMs - b.startMs || a.resultId.localeCompare(b.resultId) || a.personId.localeCompare(b.personId))
    .filter((s) => { const k = `${s.personId}\n${s.resultId}`; return seen.has(k) ? false : (seen.add(k), true); });
}

/**
 * THE TRANSCRIPT, as Markdown: one line per segment, in the order spoken, each its time from the first line, the speaker by the name the
 * room shows them under (`nameOf`), and what they said. A result the service delivered twice to one speaker is one line;
 * the same result heard from two speakers is a line for each. It carries no wording of the platform's own, so it reads
 * the same in every language the meeting was held in.
 */
export function composeTranscript(segments: readonly TranscriptSegment[], nameOf: (personId: string) => string): string {
  const ordered = orderedSegments(segments);
  const origin = ordered[0]?.startMs ?? 0;
  return ordered.map((s) => `[${transcriptClock(s.startMs - origin)}] **${nameOf(s.personId).replace(/[*_`[\]]/g, '')}**: ${s.text}`).join('\n\n') + (ordered.length ? '\n' : '');
}
