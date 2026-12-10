/**
 * A call's record on the router: a call leg's record of the call, the transcript asked for when it ends, its ended card,
 * and a held caller's hold as it comes due.
 */
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { defaultDirectory } from '../membership-source.js';
import { personReaches } from '../email-clearance.js';
import { conversationClosedTo, readChannelTags } from '../channel-classification.js';
import { primaryAssistantOf } from '../conversation-primary.js';
import { callTranscriptArnOf, transcriptConversationLink } from '../transcript-conversation.js';
import { type CallRecordRequest } from '../call-record-callers.js';
import { CALL_LEG_KIND, CALL_SID } from './telephony-keys.js';
import { heldCallDepsFromEnv } from './call-leg-deps.js';
import { endHeldCall, type HeldCallDeps } from './held-calls.js';
import { ROLE_ADD_ALIAS } from '../creator-callers.js';
import { refWatchKey } from '../event-workflow.js';
import { MEETING_DURATION_VALUE } from '../event-workflow.js';
import { relaysOf } from '../../../../lib/config/conversation-types';
import { getChannelContext, refWatchOf, recordMeetingFact, readChannelContext, type ChannelContext } from '../channel-context-client.js';
import { durationMinutes, endedAt } from '../meeting-lifecycle.js';
import { STATIC_CLASSIFICATION, callTranscriptLambda, chimeClient } from '../router/router-env.js';
import { roomRefusal } from '../router/channel-lookup.js';
import { contactCenterOf, startCallTask, startCallbackTask } from './call-tasks.js';
import { meetingCardMetadata } from '../router/meetings-cards.js';
import { eventWorkflowOwner } from '../router/workflow-runs.js';
import { scheduleMeetingSummary } from '../router/meetings-rooms.js';
import { cardSpeaker, endedCardFacts, postMeetingCard, meetingPeopleNames, endedCardRecorded, CALL_ENDED_CARD } from '../router/meetings-cards.js';


/**
 * A HELD CALLER'S HOLD CAME DUE (CC11, `endHeldCall`): ended with the callback line where no agent's leg joined, read from this
 * router's own records; the call's end card is posted through the call's record (`handleCallRecord`, `ended`).
 */
export async function handleCallHoldFired(firing: { channelArn: string; callId: string }, deps?: HeldCallDeps): Promise<{ ran: boolean; reason?: string }> {
  const d = deps ?? heldCallDepsFromEnv(STATIC_CLASSIFICATION, {
    closed: async (room) => roomRefusal(await readChannelTags(chimeClient, room).catch(() => null)),
    postEnd: async (room, callId) => (await handleCallRecord({ aeCall: { event: 'ended', room, callId } })).ok,
    requestCallback: async (room, caller) => !!(await startCallbackTask(room, caller)),
  });
  if (!d) return { ran: false, reason: 'this classification holds no call configuration' };
  const out = await endHeldCall(firing, d);
  if (!out.ran) console.info('[Router][call] the hold came due with nothing to end', { reason: out.reason, classification: STATIC_CLASSIFICATION });
  return out;
}


/** What a call's record reads and asks, injected so each rule is a unit test; the deployed reads by default. */
export interface CallRecordDeps {
  tags(channelArn: string): Promise<Record<string, string | undefined> | null>;
  row(channelArn: string): Promise<ChannelContext | null | undefined>;
  leg(callId: string): Promise<{ room?: string; classification?: string; member?: string; peer?: string; consentedAt?: string } | null>;
  /** Ask this classification's creator to open the call's transcript conversation, or keep its people the legs' members. */
  openTranscript(room: string, callId: string): Promise<boolean>;
  /** Post the call's ended card in the room, record it on the call's row and schedule its summary. */
  card(room: string, transcriptArn: string, callId: string, last: NonNullable<ChannelContext['lastMeeting']>): Promise<boolean>;
  /** Whether this classification declares a contact center its calls are routed by. */
  contactCenter(): boolean;
  /** Whether a person's clearance reaches this classification now, read from their issuers. */
  cleared(personArn: string): Promise<boolean>;
  /** Start a held caller's contact-center task and watch its contact (`startCallTask`); the contact id, or undefined. */
  routeCall(room: string, call: { callId: string; member: string }): Promise<string | undefined>;
}


/**
 * A CALL'S RECORD, ASKED BY THE TWILIO INGRESS through this router's `call-record` alias alone (`call-record-callers.ts`;
 * DESIGN-TELEPHONY section 4). The request names a conversation and a call and decides nothing; every fact is read here:
 *  - `started`: the conversation is this classification's and open, its type relays `call`, and the call's first leg is a
 *    watched leg of this classification naming that conversation, a member and no peer, with its member's consent recorded.
 *    Then the classification's creator opens the call's transcript conversation, which reads the legs again and keeps its
 *    people the legs' members (`aeCallTranscript`).
 *  - `ended`: the call's transcript conversation names the conversation (`transcriptOf`) and records this call
 *    (`startedVia: 'call'`). Then its ended card is posted once in the conversation, as its primary, recorded on the call's row,
 *    and its summary scheduled: the meeting's summary turn reads the call's lines and its hand-back rewrites the card.
 *  - `inbound`: everything `started` reads, and this classification declares a contact center and the caller's clearance reaches
 *    it now. Then the held caller's contact-center task is started and the conversation watches its contact (`startCallTask`).
 */
export async function handleCallRecord(req: CallRecordRequest, deps: Partial<CallRecordDeps> = {}): Promise<{ ok: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.info('[Router][call] the call\'s record is not written', { reason, classification: STATIC_CLASSIFICATION });
    return { ok: false, reason };
  };
  const d: CallRecordDeps = {
    tags: (arn) => readChannelTags(chimeClient, arn),
    row: (arn) => readChannelContext(arn, { consistent: true }),
    leg: (callId) => refWatchOf(refWatchKey(STATIC_CLASSIFICATION, CALL_LEG_KIND, callId), { strict: true }) as never,
    openTranscript: askCallTranscript,
    card: postCallEndedCard,
    contactCenter: () => !!contactCenterOf(process.env.CONTACT_CENTER),
    cleared: async (personArn) => (await personReaches(defaultDirectory(), personArn, STATIC_CLASSIFICATION)) === 'cleared',
    routeCall: (room, call) => startCallTask(room, call),
    ...deps,
  };
  const a = req?.aeCall;
  const room = typeof a?.room === 'string' ? a.room : '';
  const callId = typeof a?.callId === 'string' ? a.callId : '';
  if (!STATIC_CLASSIFICATION || !/^arn:aws[a-z-]*:chime:[^/]+:app-instance\/[^/]+\/channel\/[A-Za-z0-9-]+$/.test(room) || !CALL_SID.test(callId)) return refuse('malformed');
  if (conversationClosedTo(await d.tags(room), STATIC_CLASSIFICATION)) return refuse('the conversation is closed or another classification\'s');
  if (a.event === 'started' || a.event === 'inbound') {
    if (!relaysOf((await d.row(room))?.conversationType).includes('call')) return refuse('the conversation\'s type relays no call');
    const first = await d.leg(callId);
    if (!first || first.classification !== STATIC_CLASSIFICATION || first.room !== room || !first.member || first.peer || !first.consentedAt) {
      return refuse('the call\'s first leg is not a consented leg of this conversation');
    }
    if (a.event === 'started') return (await d.openTranscript(room, callId)) ? { ok: true } : refuse('the transcript conversation was not opened');
    // A CALL INTO SUPPORT (CC11): routed only where this classification declares a contact center, and only for a caller whose
    // clearance reaches it now; the task carries the conversation's link and id and the pending leg's id, never content.
    if (!d.contactCenter()) return refuse('no contact center routes this classification\'s calls');
    if (!(await d.cleared(first.member).catch(() => false))) return refuse('the caller is not cleared for the conversation');
    return (await d.routeCall(room, { callId, member: first.member }).catch(() => undefined)) ? { ok: true } : refuse('the contact-center task was not started');
  }
  if (a.event === 'ended') {
    const transcriptArn = callTranscriptArnOf(room, callId);
    const row = await d.row(transcriptArn);
    const last = row?.lastMeeting;
    if (row?.transcriptOf !== room || !last || last.meetingId !== callId || last.startedVia !== 'call') return refuse('no record of this call');
    if (last.endedCardMessageId) return { ok: true };
    return (await d.card(room, transcriptArn, callId, last)) ? { ok: true } : refuse('the ended card was not posted');
  }
  return refuse('malformed');
}


/** Ask this classification's creator, through the alias only this router holds, for a call's transcript conversation. */
async function askCallTranscript(room: string, callId: string): Promise<boolean> {
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) return false;
  const res = await callTranscriptLambda.send(new InvokeCommand({
    FunctionName: creator, Qualifier: ROLE_ADD_ALIAS, InvocationType: InvocationType.RequestResponse,
    Payload: Buffer.from(JSON.stringify({ aeCallTranscript: { roomArn: room, callId } })),
  }));
  if (res.FunctionError || !res.Payload) return false;
  return (JSON.parse(Buffer.from(res.Payload).toString('utf8')) as { ok?: boolean })?.ok === true;
}


/**
 * THE CALL'S ENDED CARD, once per call (its request token), in the conversation it was placed from, as that conversation's
 * OWNING ASSISTANT (`eventWorkflowOwner`), the assistant whose summary turn rewrites it, so a call's or a voicemail's summary is
 * an assistant's message and never a person's; the primary says it where the conversation has no owner. Its length from the
 * call's record, its people the transcript conversation's, and the transcript's link. Recorded on the call's row as a meeting's
 * is (`recordEndedMeetingCard`), then the summary is scheduled. A send that fails throws, so the ingress's asynchronous invoke is
 * retried.
 */
async function postCallEndedCard(room: string, transcriptArn: string, callId: string, last: NonNullable<ChannelContext['lastMeeting']>): Promise<boolean> {
  const endedAt = last.endedAt ?? new Date().toISOString();
  if (!last.endedAt) await recordMeetingFact(transcriptArn, callId, { endedAt });
  const primary = await primaryAssistantOf(room, chimeClient, '[Router][call]');
  if (primary.classification !== STATIC_CLASSIFICATION) return false;
  const roomType = (await getChannelContext(room).catch(() => null))?.conversationType;
  const owner = await eventWorkflowOwner(room, '[Router][call]', roomType ? { conversationType: roomType } : {});
  const poster = 'refused' in owner ? primary.botArn : owner.botArn;
  const speaker = await cardSpeaker(poster, room);
  const minutes = durationMinutes(last.createdAt, endedAt);
  const sent = await postMeetingCard({
    target: room, token: `call-ended-${callId}`, name: CALL_ENDED_CARD, speaker,
    values: { [MEETING_DURATION_VALUE]: String(minutes ?? ''), people_names: await meetingPeopleNames(transcriptArn), transcript_link: transcriptConversationLink(transcriptArn) },
    metadata: () => meetingCardMetadata('meeting-ended', callId, transcriptArn, endedCardFacts(minutes, last)),
  });
  if (!sent?.MessageId) throw new Error('the call\'s ended card was not posted');
  if (!(await endedCardRecorded(transcriptArn, callId, sent.MessageId, poster, room))) return false;
  if (await scheduleMeetingSummary(transcriptArn, callId) === 'failed') throw new Error('the call\'s summary could not be scheduled');
  return true;
}
