/**
 * A RELAYED MESSAGE: WHAT A PERSON SAID ELSEWHERE, POSTED INTO THEIR CONVERSATION BY THE CLASSIFICATION'S RELAY (tenet D1).
 *
 * A text from a phone, a line of a call, and a reply by email each reach the conversation as a channel message posted by the
 * classification's transcriber (`meeting-transcriber.ts`), the one identity per classification that only ever posts what a person
 * said somewhere other than the chat app, attributed to them in the message's metadata. No function holds a credential that can
 * bear a person, so nothing here posts AS the member.
 *
 * THE RELAY IS THE TRANSCRIBER, by its existing AppInstanceUser (`ae-transcriber-<classification>`). A meeting's speech, a text, a
 * call and an email reply are the same act: words a person said elsewhere, put into the record and attributed to them. One
 * identity per classification keeps every reader's trust rule one rule (the sender is the conversation's own classification's
 * relay, and the platform's marker is present), and keeps the identity's AppInstanceUser id, which channel memberships hold.
 *
 * WHO IS ATTRIBUTED comes from what the platform verified (a route's or a leg's watch item, a reply token), never from a phone
 * number or a From header. The member must be a member of the conversation now (`relayMembership`), and the relay must be one too:
 * a conversation type that carries relayed messages declares `relays`, and its creator adds the relay (`channel-creation.ts`).
 *
 * A READER TRUSTS THE MARKER ONLY FROM THE RELAY (`readRelayedMessage`): a member's own message carrying the same metadata is that
 * member's message, read as chat.
 */
import { DescribeChannelMembershipCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { CHIME_CONTENT_SAFE, sendChannelMessage } from './chime/send.js';
import { appInstanceArnOf, personIdFromArn, userArnFor } from './person-arn.js';
import { readTranscriptLine, transcriberArnFor, transcriberClassificationOf } from './meeting-transcriber.js';
import { isTurnVia, relayViaOf, type RelayVia } from './relay-vias.js';
import { stepUpMethodOf, type StepUpMethod } from './relayed-step-up.js';

/** The metadata key a relayed message carries: the platform wrote it, so a reader trusts it only from the relay. */
export const RELAYED_MARKER = 'relayed';

export { type RelayVia };

const PERSON_ID = /^[A-Za-z0-9_.@-]{1,100}$/;

/**
 * The metadata a relayed message is posted with: the member it is attributed to, how it arrived, and `assurance: 'stepped-up'`
 * with its `method` (`code` or `link`) where its route was stepped up when it was posted (`relayed-step-up.ts`), read by the relay
 * from the step-up's own record. A reader trusts it only from the relay, as it trusts the marker.
 */
export function relayedMetadata(memberId: string, via: RelayVia, assurance?: 'stepped-up', method?: StepUpMethod): string {
  if (!PERSON_ID.test(memberId)) throw new Error('relayedMetadata: not an AppInstanceUser id');
  if (!relayViaOf(via)) throw new Error('relayedMetadata: not a transport this deployment carries');
  const stepped = assurance === 'stepped-up' ? { assurance, method: stepUpMethodOf(method) ?? 'code' } : {};
  return JSON.stringify({ [RELAYED_MARKER]: { speaker: memberId, via, ...stepped } });
}

/** The classification's relay, by its ARN in the app instance. */
export const relayArnFor = (appInstanceArn: string, classification: string): string => transcriberArnFor(appInstanceArn, classification);

/**
 * A relayed message as a reader takes it. `assurance` is `stepped-up` with its `method` where the relay posted it on a stepped-up
 * route, and `relayed` otherwise.
 */
export interface RelayedMessage { speaker: string; via: RelayVia; text: string; assurance: 'relayed' | 'stepped-up'; method?: StepUpMethod }

/**
 * A MESSAGE READ AS A RELAYED MESSAGE, or null. Taken only where the sender is the relay of `classification` and the metadata
 * carries the marker with a speaker and a known transport. Anything else, a member's message carrying the marker included, is not.
 */
export function readRelayedMessage(
  message: { Sender?: { Arn?: string }; Content?: string; Metadata?: string } | null | undefined,
  classification: string,
): RelayedMessage | null {
  if (!message || !classification || transcriberClassificationOf(message.Sender?.Arn) !== classification) return null;
  let meta: unknown;
  try { meta = JSON.parse(message.Metadata ?? ''); } catch { return null; }
  const m = (meta && typeof meta === 'object' ? (meta as Record<string, unknown>)[RELAYED_MARKER] : undefined) as Record<string, unknown> | undefined;
  if (!m || typeof m !== 'object' || typeof m.speaker !== 'string' || !PERSON_ID.test(m.speaker)) return null;
  const via = relayViaOf(m.via);
  if (!via) return null;
  let text = message.Content ?? '';
  try { text = decodeURIComponent(text); } catch { /* the raw form */ }
  const stepped = m.assurance === 'stepped-up';
  return { speaker: m.speaker, via, text, assurance: stepped ? 'stepped-up' : 'relayed', ...(stepped ? { method: stepUpMethodOf(m.method) ?? 'code' } : {}) };
}

/**
 * THE PERSON A RELAYED MESSAGE OR A TRANSCRIPT LINE IS ATTRIBUTED TO (their AppInstanceUser id), or null: taken only where the
 * strict readers accept the message (`readRelayedMessage`, `readTranscriptLine`), so only the classification's relay attributes a
 * line to a person, and a member's own message carrying an imitated marker is attributed to nobody but its sender. Read against
 * the relay's own classification where the caller names none: the relay posts only into its own classification's conversations.
 */
export function attributedPersonOf(
  message: { Sender?: { Arn?: string }; Content?: string; Metadata?: string } | null | undefined,
  classification?: string | null,
): string | null {
  const cls = classification || transcriberClassificationOf(message?.Sender?.Arn);
  if (!message || !cls) return null;
  return readRelayedMessage(message, cls)?.speaker ?? readTranscriptLine(message, cls)?.speaker ?? null;
}

/**
 * WHETHER A MESSAGE IS ONE OF THESE PEOPLE'S (by their AppInstanceUser ARNs): one they sent, or a relayed message or transcript line
 * the strict readers attribute to one of them. Offboarding erases, and a person's export lists, exactly these.
 */
export function isMessageOfPeople(
  message: { Sender?: { Arn?: string }; Content?: string; Metadata?: string },
  personArns: ReadonlySet<string>,
): boolean {
  if (personArns.has(message.Sender?.Arn ?? '')) return true;
  const attributed = attributedPersonOf(message);
  return !!attributed && [...personArns].some((arn) => personIdFromArn(arn) === attributed);
}

type Sender = { send(command: unknown): Promise<any> };

/** A relayed text over the medium's content budget: refused whole, so a person's words are never cut. */
export class RelayedTooLong extends Error {
  constructor() { super('a relayed message is over the content budget'); this.name = 'RelayedTooLong'; }
}

/** Whether the member is a member of the conversation now, read as the relay; `relay-absent` where the relay is not one. */
export type RelayMembership = 'member' | 'not-a-member' | 'relay-absent';

/**
 * THE MEMBER'S MEMBERSHIP NOW, read bearing the conversation's classification's relay. The Amazon Chime SDK answers a member it
 * does not hold with `NotFoundException`, and a bearer that is not a member with `ForbiddenException`. Any other failure throws,
 * so an unanswered read posts nothing.
 */
export async function relayMembership(client: Sender, a: { channelArn: string; classification: string; memberArn: string }): Promise<RelayMembership> {
  const app = appInstanceArnOf(a.channelArn);
  if (!app || appInstanceArnOf(a.memberArn) !== app || !personIdFromArn(a.memberArn)) return 'not-a-member';
  try {
    await client.send(new DescribeChannelMembershipCommand({ ChannelArn: a.channelArn, MemberArn: a.memberArn, ChimeBearer: relayArnFor(app, a.classification) }));
    return 'member';
  } catch (err) {
    const name = (err as Error)?.name;
    if (name === 'NotFoundException') return 'not-a-member';
    if (name === 'ForbiddenException') return 'relay-absent';
    throw err;
  }
}

/**
 * POST WHAT THE MEMBER SAID ELSEWHERE, as the relay of the conversation's classification, attributed to the member in metadata, with
 * a request token the caller derives from the delivery's own id, so a delivery taken twice posts once. The text is the person's ONE
 * message, posted whole: never cut and never split into several turns. A text over the medium's content budget is refused
 * (`RelayedTooLong`) and posts nothing.
 */
export async function postRelayed(client: Sender, a: {
  channelArn: string; classification: string; memberArn: string; via: RelayVia; text: string; requestToken: string;
  /** A file of the conversation the line carries (a voicemail's recording), keyed under the member it is attributed to. */
  attachment?: { fileKey: string; name: string; size: number; type: string };
  /** The route was stepped up when this was posted, and how (`code` by default). */
  assurance?: 'stepped-up';
  method?: StepUpMethod;
}): Promise<string | undefined> {
  const app = appInstanceArnOf(a.channelArn);
  const memberId = personIdFromArn(a.memberArn);
  if (!app || !memberId || appInstanceArnOf(a.memberArn) !== app) throw new Error('a relayed message names no member and conversation of one app instance');
  if (!a.classification) throw new Error('a relayed message names no classification for its conversation');
  const content = encodeURIComponent(a.text);
  if (content.length > CHIME_CONTENT_SAFE) throw new RelayedTooLong();
  const r = await sendChannelMessage(client as never, {
    ChannelArn: a.channelArn,
    ChimeBearer: relayArnFor(app, a.classification),
    Content: content,
    Metadata: a.attachment
      ? JSON.stringify({ ...JSON.parse(relayedMetadata(memberId, a.via, a.assurance, a.method)), attachment: a.attachment })
      : relayedMetadata(memberId, a.via, a.assurance, a.method),
    ClientRequestToken: a.requestToken,
  });
  return r?.MessageId;
}

/**
 * WHETHER A TRANSPORT'S RELAYED MESSAGE IS A TURN OF ITS PERSON: each transport declares it (`isTurnVia`), an email reply and a
 * text as turns. A call's line, like a meeting's, is record-only unless the conversation's type declares call turns.
 */
export { isTurnVia };

/** What a relayed message's person turn needs read now: their membership, and their clearance for the classification. */
export interface RelayedTurnChecks {
  isMember(personArn: string): Promise<boolean>;
  isCleared(personArn: string, classification: string): Promise<boolean>;
}

/**
 * A RELAYED MESSAGE READ AS ITS PERSON'S FULL TURN, or null. Every step refuses alone:
 *  1. the strict reader (`readRelayedMessage`): the sender is the relay of THIS conversation's classification and the marker is
 *     the platform's; a member's message carrying the marker, or another classification's relay, is not one;
 *  2. the transport is a turn transport (`isTurnVia`, or `call` where the type declares call turns);
 *  3. the person is a user of the conversation's own app instance, and never a relay;
 *  4. the person is a member now, and cleared for the classification now, each re-read; an unanswered read refuses.
 * The caller then treats the message exactly as that person's own: addressing, the turn lock and intake apply unchanged.
 */
export async function relayedTurnOf(
  message: { Sender?: { Arn?: string }; Content?: string; Metadata?: string } | null | undefined,
  a: { channelArn: string; classification: string; callTurns?: boolean },
  checks: RelayedTurnChecks,
): Promise<{ personArn: string; via: RelayVia; text: string; assurance: 'relayed' | 'stepped-up'; method?: StepUpMethod } | null> {
  const relayed = readRelayedMessage(message, a.classification);
  if (!relayed) return null;
  if (!isTurnVia(relayed.via) && !(relayed.via === 'call' && a.callTurns === true)) return null;
  const app = appInstanceArnOf(a.channelArn);
  if (!app || appInstanceArnOf(message?.Sender?.Arn ?? '') !== app) return null;
  const personArn = userArnFor(app, relayed.speaker);
  if (transcriberClassificationOf(personArn) !== null) return null;
  try {
    if (!(await checks.isMember(personArn))) return null;
    if (!(await checks.isCleared(personArn, a.classification))) return null;
  } catch {
    return null;
  }
  return { personArn, via: relayed.via, text: relayed.text, assurance: relayed.assurance, ...(relayed.method ? { method: relayed.method } : {}) };
}
