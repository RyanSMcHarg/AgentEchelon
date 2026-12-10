/**
 * THE TRANSCRIBER OF ONE CLASSIFICATION (DESIGN-ASSISTANT-MEETINGS C.9.1): it posts a meeting's transcript lines into the
 * meeting's transcript conversation, as the classification's transcriber identity, and does nothing else.
 *
 * Invoked by the meetings function alone, once that function has verified the report: the caller's own attendee, the
 * recording window and the caller's share. Each speaker's consecutive lines are one message (`mergeTurns`), attributed in
 * metadata to the speaker's AppInstanceUser id, with a request token derived from its lines, so a report sent twice posts
 * once.
 *
 * ITS ROLE BOUNDS IT, not this code: `chime:SendChannelMessage` alone, on a channel tagged with this classification and the
 * `meeting-transcript` type, with this classification's transcriber as the only bearer (`MeetingsStack`). It holds no read,
 * no membership action and no person's bearer, so it cannot post into another conversation or another classification, and
 * cannot act as anybody.
 */
import { chimeMessagingClient } from './lib/chime/clients.js';
import { sendChannelMessage } from './lib/chime/send.js';
import { conversationChannelArn } from './lib/conversation-access.js';
import { readStoredSegment, type TranscriptSegment } from './lib/meeting-transcript.js';
import { mergeTurns, transcriberArnFor, transcriberClassificationOf, turnMetadata, turnRequestToken } from './lib/meeting-transcriber.js';
import { userArnFor } from './lib/person-arn.js';
import { loadProfileRegistry } from '../../lib/profile-registry';

const LOG = '[meeting-transcriber]';
const MEETING = /^[A-Za-z0-9-]{1,64}$/;
/** The most lines one request posts: one report's. */
export const MAX_LINES_PER_POST = 25;

let messaging: { send(command: unknown): Promise<unknown> } | null = null;
/** Tests pass their own client. */
export function __setTranscriberClient(c: { send(command: unknown): Promise<unknown> }): void { messaging = c; }

export interface PostTranscriptRequest {
  /** The transcript conversation. */
  channelArn: string;
  meetingId: string;
  /** The verified lines, each attributed to its speaker's AppInstanceUser id. */
  segments: TranscriptSegment[];
}

export type PostTranscriptAnswer = { ok: true; posted: number } | { ok: false; code: 'NOT_CONFIGURED' | 'INVALID_REQUEST' };

export async function handler(event: PostTranscriptRequest): Promise<PostTranscriptAnswer> {
  // The deployment's set, read at runtime from the rows its stacks publish, before anything that reads it.
  await loadProfileRegistry();
  const appInstanceArn = process.env.APP_INSTANCE_ARN || '';
  const classification = (process.env.TRANSCRIBER_CLASSIFICATION || '').trim();
  if (!appInstanceArn || !classification) return { ok: false, code: 'NOT_CONFIGURED' };
  const channelArn = conversationChannelArn(event?.channelArn, appInstanceArn);
  const meetingId = typeof event?.meetingId === 'string' && MEETING.test(event.meetingId) ? event.meetingId : '';
  const raw = Array.isArray(event?.segments) ? event.segments : [];
  if (!channelArn || !channelArn.startsWith('arn:') || !meetingId || raw.length === 0 || raw.length > MAX_LINES_PER_POST) return { ok: false, code: 'INVALID_REQUEST' };
  const segments = raw.map(readStoredSegment);
  // EVERY LINE NAMES A PERSON AS ITS SPEAKER: never the transcriber, never an id that is not an AppInstanceUser id.
  if (segments.some((s) => !s || !s.personId || !/^[A-Za-z0-9_.@-]{1,100}$/.test(s.personId) || transcriberClassificationOf(userArnFor(appInstanceArn, s.personId)) !== null)) {
    return { ok: false, code: 'INVALID_REQUEST' };
  }
  const bearer = transcriberArnFor(appInstanceArn, classification);
  messaging ??= chimeMessagingClient({}) as unknown as { send(command: unknown): Promise<unknown> };
  let posted = 0;
  // IN THE ORDER SPOKEN, one at a time, so the conversation reads as the meeting was held.
  for (const turn of mergeTurns(segments as TranscriptSegment[])) {
    await sendChannelMessage(messaging as never, {
      ChannelArn: channelArn,
      ChimeBearer: bearer,
      Content: encodeURIComponent(turn.text),
      Metadata: turnMetadata(turn, meetingId),
      ClientRequestToken: turnRequestToken(meetingId, turn),
    });
    posted++;
  }
  console.log(`${LOG} lines posted`, { meetingId, posted });
  return { ok: true, posted };
}
