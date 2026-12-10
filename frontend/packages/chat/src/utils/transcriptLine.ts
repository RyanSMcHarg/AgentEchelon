/**
 * A MEETING'S TRANSCRIPT LINE (DESIGN-ASSISTANT-MEETINGS C.9.1), as the chat app reads one from a message, by the
 * backend's rule (`readTranscriptLine`, `backend/lambda/src/lib/meeting-transcriber.ts`):
 *  - the sender is a classification's transcriber (`ae-transcriber-<classification>`), an identity only the platform holds,
 *    so no member can send as it;
 *  - the message's metadata carries the platform's marker, `{ "transcript": { "speaker", "meetingId", "at" } }`.
 *
 * Metadata is member-writable, so a member's message carrying the marker is that member's own message and is read as one.
 * A line is shown as its speaker's only in a conversation of the transcriber's own classification (`shownTranscriptLine`).
 */
import { personIdOfArn } from './battleSideReply';

const TRANSCRIBER_ID_PREFIX = 'ae-transcriber-';
const CLASSIFICATION = /^[a-z0-9-]{1,64}$/;

/** A transcript line as a message carries it: the speaker's AppInstanceUser id and the transcriber's classification. */
export interface TranscriptLineOf { speaker: string; classification: string }

/** The transcript line a message carries, or undefined where its sender is no transcriber or the marker is absent. */
export function transcriptLineFromMetadata(metadata: Record<string, unknown>, senderArn: string | null | undefined): TranscriptLineOf | undefined {
  if (!senderArn || !senderArn.includes('/user/')) return undefined;
  const id = personIdOfArn(senderArn);
  if (!id || !id.startsWith(TRANSCRIBER_ID_PREFIX)) return undefined;
  const classification = id.slice(TRANSCRIBER_ID_PREFIX.length);
  if (!CLASSIFICATION.test(classification)) return undefined;
  const marker = metadata?.transcript as { speaker?: unknown; meetingId?: unknown; at?: unknown } | undefined;
  if (!marker || typeof marker !== 'object') return undefined;
  if (typeof marker.speaker !== 'string' || !marker.speaker || typeof marker.meetingId !== 'string' || !marker.meetingId || !Number.isFinite(Number(marker.at))) return undefined;
  return { speaker: marker.speaker, classification };
}

/**
 * How a relayed message arrived: a transport the deployment carries, by name (`email`, or a connector's own, such as `sms` or
 * `call`). Any well-formed name, in the backend relay's shape (`RELAY_VIA_SHAPE`): the marker is read only from the relay, which
 * posts only the transports the deployment declares, so the client keeps no list of them.
 */
export type RelayVia = string;
const RELAY_VIA = /^[a-z][a-z0-9-]{0,31}$/;
const PERSON_ID = /^[A-Za-z0-9_.@-]{1,100}$/;

/** A relayed message as a message carries it: the member's AppInstanceUser id, how it arrived, and the relay's classification. */
export interface RelayedLineOf { speaker: string; classification: string; via: RelayVia }

/**
 * A RELAYED MESSAGE (backend `readRelayedMessage`, `lib/relayed-message.ts`): what a member said elsewhere, posted by the
 * classification's relay (the transcriber) with `{ "relayed": { "speaker", "via" } }`. Undefined where the sender is no relay or
 * the marker is absent or malformed: a member's message carrying the marker is that member's own message.
 */
export function relayedLineFromMetadata(metadata: Record<string, unknown>, senderArn: string | null | undefined): RelayedLineOf | undefined {
  if (!senderArn || !senderArn.includes('/user/')) return undefined;
  const id = personIdOfArn(senderArn);
  if (!id || !id.startsWith(TRANSCRIBER_ID_PREFIX)) return undefined;
  const classification = id.slice(TRANSCRIBER_ID_PREFIX.length);
  if (!CLASSIFICATION.test(classification)) return undefined;
  const marker = metadata?.relayed as { speaker?: unknown; via?: unknown } | undefined;
  if (!marker || typeof marker !== 'object') return undefined;
  if (typeof marker.speaker !== 'string' || !PERSON_ID.test(marker.speaker)) return undefined;
  if (typeof marker.via !== 'string' || !RELAY_VIA.test(marker.via)) return undefined;
  return { speaker: marker.speaker, classification, via: marker.via };
}

/** The relayed message a message is shown as, where it is one of this conversation's own classification; undefined otherwise. */
export function shownRelayedLine(message: { relayedLine?: RelayedLineOf }, conversationClassification: string | undefined): RelayedLineOf | undefined {
  const line = message.relayedLine;
  return line && conversationClassification && line.classification === conversationClassification ? line : undefined;
}

/**
 * THE SPEAKER A MESSAGE IS SHOWN UNDER, where it is a transcript line of this conversation's own classification; undefined
 * for any other message, which is shown as a normal message.
 */
export function shownTranscriptLine(message: { transcriptLine?: TranscriptLineOf }, conversationClassification: string | undefined): string | undefined {
  const line = message.transcriptLine;
  return line && conversationClassification && line.classification === conversationClassification ? line.speaker : undefined;
}
