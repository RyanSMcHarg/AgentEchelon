/**
 * A meeting on the router: its start and end in its room (the ring, the cards, the archive), its watch while it runs,
 * its summary once its last events are filed, and the place its link is read for.
 */
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { sendChannelMessage } from '../chime/send.js';
import { notifyDirective } from '../notify-directive.js';
import { conversationClosedTo, readChannelTags } from '../channel-classification.js';
import { primaryAssistantOf } from '../conversation-primary.js';
import { hasCallHoldingFor } from '../call-holdings.js';
import { conversationKey, declaredWorkflowOn, type EventRunContext } from '../event-workflow.js';
import { eventTaskId } from '../event-task.js';
import { MEETING_ACTION_ITEM_MACHINE, MEETING_SUMMARY_RUN, actionItemHolder, actionItemStep, dueAtOf, meetingSummaryCorrelationId, meetingSummaryRunKey, planActionItems, readMeetingSummaryWritten, type StoredMeetingSummary } from '../meeting-summary-turn.js';
import { MEETING_DURATION_VALUE } from '../event-workflow.js';
import { ringLeft, ringUntilOf, RING_OFF } from '../meeting-ring.js';
import { endConversationMeeting, meetingRunsNow, releaseConversationMeeting, storeConversationMeetingSummary, summarizeConversationMeeting } from '../meeting-run.js';
import { MEETING_WATCH_MINUTES, meetingMaxMinutes, meetingWatchDecision } from '../meeting-watch.js';
import { type MeetingSummaryFiring, type MeetingWatchFiring } from '../event-deadlines.js';
import { randomUUID } from 'crypto';
import { getChannelContext, readChannelContext } from '../channel-context-client.js';
import { durationMinutes, endedAt, readLifecycleHandoff } from '../meeting-lifecycle.js';
import { appInstanceArnOf, botIdFromArn, userArnFor } from '../person-arn.js';
import { STATIC_CLASSIFICATION, lambdaClient, chimeClient } from './router-env.js';
import { resolveAsyncProcessorArn } from './assistant-index.js';
import { classificationTagOf } from './channel-lookup.js';
import { speakingAs } from './router-notices.js';
import { roomRefusal, closedRefusal } from './channel-lookup.js';
import { invokeAsync } from './dispatch.js';
import { meetingStartedCard, meetingCardMetadata } from './meetings-cards.js';
import { askCallRevoke } from '../telephony/call-holding-requests.js';
import { meetingArchiveAlias } from '../meeting-archive-callers.js';
import { runnerOf, runEdition, roomGroundingFields } from './workflow-runs.js';
import { runWorkflowFor, openWorkflowTaskStep } from './workflow-engine.js';
import { eventWorkflowOwner } from './workflow-runs.js';
import { meetingRoomOf, scheduleMeetingWatch, scheduleMeetingSummary, CONVERSATION_GONE, tagsUnlessGone, transcriptConversationOf, isTransientEntryCode, conversationPeople } from './meetings-rooms.js';
import { meetingStartedFromCard, cardSpeaker, cardWording, endedCardFacts, postMeetingCard, endedCardValues, transcriptionNoticeOf, sayTranscriptionNotice, endedCardRecorded, EndedCardFigures, rewriteEndedCard } from './meetings-cards.js';


import { handleMeetingPlaceRead } from './meeting-place.js';
export { handleMeetingPlaceRead };
/**
 * AN ENDED MEETING'S CONVERSATION IS ARCHIVED (ADR-017) through the platform's one archive sequence, the conversation
 * management function's (`conversation-management.ts`), which checks the conversation's own record again and archives it
 * read-only. Asked through this classification's own `meeting-archive-<classification>` alias, the one qualified ARN this
 * router is granted (`meeting-archive-callers.ts`). Asynchronous; a failed invoke is logged and the conversation stays open.
 */
async function archiveEndedMeeting(meetingArn: string, meetingId: string): Promise<boolean> {
  const fn = process.env.CONVERSATION_MANAGEMENT_FUNCTION;
  if (!fn || !STATIC_CLASSIFICATION) return false;
  try {
    await lambdaClient.send(new InvokeCommand({
      FunctionName: fn, Qualifier: meetingArchiveAlias(STATIC_CLASSIFICATION), InvocationType: InvocationType.Event,
      Payload: Buffer.from(JSON.stringify({ aeMeetingArchive: { channelArn: meetingArn, meetingId } })),
    }));
    return true;
  } catch (err) {
    console.warn('[Router][meeting] the ended meeting\'s conversation could not be archived', { errName: (err as Error)?.name });
    return false;
  }
}


/**
 * Ring a meeting's conversation, or stop its ring, as `botArn`: one CONTROL message, never stored, to everyone in it, or
 * to one person (`to`, an AppInstanceUser ARN) alone. Best effort: a ring ends on its own.
 */
async function ringTheRoom(room: string, botArn: string, ring: string, to?: string): Promise<boolean> {
  try {
    await speakingAs({ botArn, channelArn: room, purpose: 'call-card' }, () => sendChannelMessage(chimeClient, {
      ChannelArn: room,
      Content: ring,
      Type: ChannelMessageType.CONTROL,
      Persistence: ChannelMessagePersistenceType.NON_PERSISTENT,
      ChimeBearer: botArn,
      ClientRequestToken: randomUUID(),
      ...(to ? { Target: [{ MemberArn: to }] } : {}),
    }));
    return true;
  } catch (err) {
    console.warn('[Router][meeting] the room\'s ring could not be sent', { ring, errName: (err as Error)?.name });
    return false;
  }
}


/**
 * A CONVERSATION'S MEETING STARTED OR ENDED (`meeting-started`, `meeting-ended`, the `meetings` capability), handed here by
 * this classification's rule on the Meetings stack's lifecycle event (`meeting-lifecycle.ts`). The handoff says where to
 * look and decides nothing. Before anything runs:
 *  - the conversation is this classification's, by its immutable tag, and not archived;
 *  - the meeting is the conversation's own, by its record: the running one for a start, the last one for an end, so an
 *    event naming any other meeting starts nothing;
 *  - an end is one Amazon Chime SDK confirms: the service no longer holds the meeting (`meetingRunsNow`), and the length
 *    the card words is held between the meeting's recorded start and now (`endedAt`).
 * A READ THAT FAILS IS NEVER AN ANSWER: it throws, so the asynchronous invoke is retried, and only what the records say refuses.
 * Then, once per meeting per event (the card's request token, and the run's natural key):
 *  - the platform's card: for a start a person made, the room is told it is running and where to join, and its members
 *    other than the person who started it are emailed (a workflow's start told the room itself); for every end, how long
 *    it ran, recorded so a summary updates that card in place;
 *  - the workflow the room's primary assistant's served version declares on the event, where it runs in the room's type,
 *    with the run values the shipped meeting templates read (`MEETING_EVENT_VALUES`).
 * THE ROOM IS THE CONVERSATION THE MEETING WAS STARTED FROM. The meeting is held in its own conversation (FR27), whose
 * row names that room (`meetingOf`); the cards are posted there and link to the meeting's conversation, and the room's
 * workflows run. A room at another classification, or archived, is not posted to: the meeting's own conversation is.
 * A refusal is logged by reason.
 */
export async function handleMeetingLifecycle(raw: unknown): Promise<{ ran: boolean; carded: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][meeting] the meeting event starts nothing here', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, carded: false, reason };
  };
  const h = readLifecycleHandoff(raw);
  if (!h) return refuse('malformed');
  // A RECORDING'S PART SETTLES AFTER ITS MEETING ENDED, and often after the meeting's conversation was archived: the card it
  // completes is in the room, which `rewriteEndedCard` checks itself, so an archived meeting conversation still has its
  // card finished. The archive does not wait on the media pipeline, whose parts settle in their own time.
  const settlesARecording = h.event === 'recording-ready' || h.event === 'recording-failed';
  const closed = conversationClosedTo(await readChannelTags(chimeClient, h.channelArn), STATIC_CLASSIFICATION);
  if (closed && !(settlesARecording && closed === 'archived')) return refuse(closedRefusal(closed) ?? 'closed');
  const record = await readChannelContext(h.channelArn, { consistent: true });
  const last = record?.lastMeeting;
  if (!last || last.meetingId !== h.meetingId) return refuse('not a meeting of this conversation');
  // A PART OF ITS AUDIO AND VIDEO RECORDING IS READY OR FAILED: the ended card is rewritten in place with what the record
  // holds now (`meeting-recording-events.ts`), and no workflow runs.
  if (h.event === 'recording-ready' || h.event === 'recording-failed') {
    return { ran: false, carded: await rewriteEndedCard(h.channelArn, h.meetingId) };
  }
  // ITS TRANSCRIPTION STARTED OR STOPPED: the people in it are told in its own chat, and no workflow runs.
  if (h.event === 'transcription-started' || h.event === 'transcription-stopped' || h.event === 'recording-started' || h.event === 'recording-stopped') {
    return { ran: false, carded: await sayTranscriptionNotice(h.channelArn, h.meetingId, transcriptionNoticeOf(h.event, last.transcription?.recording === true), h.at) };
  }
  // A PERSON LEFT THE RUNNING MEETING: it is checked once the watch's window has passed since, the moment one left alone in
  // it may be due to end (`meeting-watch.ts`). Nothing is said and no workflow runs.
  if (h.event === 'person-left') {
    if (record?.activeMeeting?.meetingId !== h.meetingId) return refuse('the meeting is no longer running');
    const leftAt = Math.min(Date.parse(h.at) || Date.now(), Date.now());
    const scheduled = await scheduleMeetingWatch(h.channelArn, h.meetingId, leftAt + MEETING_WATCH_MINUTES * 60_000);
    if (scheduled === 'failed') throw new Error('the meeting\'s check after a leave could not be scheduled');
    return { ran: false, carded: false, reason: `checked after the leave: ${scheduled}` };
  }
  if (h.event === 'meeting-started' && record?.activeMeeting?.meetingId !== h.meetingId) return refuse('the meeting is no longer running');
  if (h.event === 'meeting-ended') {
    if (await meetingRunsNow(h.meetingId)) return refuse('the meeting is still running');
    // THE CONVERSATION IS FREE FOR ITS NEXT MEETING: its record of this one is released, only while it still names this one,
    // and when the SERVICE ended it is recorded in the same write, which the ended card's length, the transcript's last
    // lines and an app's last report batch are held to. Where a reader already released it on finding it gone, the time
    // that reader recorded is replaced by the service's own (only while the record's last meeting is still this one).
    // WRITTEN BY THE MEETINGS FUNCTION'S RUN ENTRY, which holds the record; the router asks and holds no write of it.
    const serviceEnd = endedAt(h.at, last.createdAt);
    const runFn = process.env.MEETING_RUN_FUNCTION;
    if (!runFn) return refuse('meetings are not run here');
    const released = await releaseConversationMeeting(runFn, h.channelArn, h.meetingId, serviceEnd);
    if (!released.ok) throw new Error(`the meeting's record could not be released (${released.code ?? 'no answer'})`);
  }
  // A PERSON TOOK THE RUNNING MEETING (`person-attended`): a ring-off addressed to them alone, in the meeting's own
  // conversation, so their other tabs and devices stop ringing for it. Nothing else is said and no workflow runs.
  if (h.event === 'person-attended') {
    if (record?.activeMeeting?.meetingId !== h.meetingId || !h.personId) return refuse('the meeting is no longer running');
    const speaker = await primaryAssistantOf(h.channelArn, chimeClient, '[Router][meeting]');
    if (speaker.classification !== STATIC_CLASSIFICATION) return refuse('primary is another classification');
    const app = appInstanceArnOf(h.channelArn);
    if (!app) return refuse('malformed');
    return { ran: false, carded: await ringTheRoom(h.channelArn, speaker.botArn, RING_OFF, userArnFor(app, h.personId)) };
  }
  // A MEETING THAT STARTED IS WATCHED from its start, so it ends in bounded time whoever is or is not in it (`meeting-watch.ts`).
  if (h.event === 'meeting-started') {
    const startedAt = Date.parse(record?.activeMeeting?.createdAt ?? '') || Date.now();
    await scheduleMeetingWatch(h.channelArn, h.meetingId, startedAt + MEETING_WATCH_MINUTES * 60_000);
  }
  // THE ROOM: the conversation the meeting was started from, from the meeting conversation's own server-side row.
  const room = await meetingRoomOf(h.channelArn, record);
  const roomRecord = room === h.channelArn ? record : await readChannelContext(room, { consistent: true });
  // A PERSON BROUGHT IN FOR THIS CALL ALONE LEAVES WITH IT (`call-holdings.ts`): the room's holdings for the meeting are revoked.
  if (h.event === 'meeting-ended' && hasCallHoldingFor(roomRecord?.participantRoles, h.meetingId)) await askCallRevoke(room, h.meetingId, 'ended');
  const primary = await primaryAssistantOf(room, chimeClient, '[Router][meeting]');
  if (primary.classification !== STATIC_CLASSIFICATION) return refuse('primary is another classification');

  // The primary assistant and its served version, whose wording the card is said in.
  const speaker = await cardSpeaker(primary.botArn, room);

  // THE PLATFORM'S CARD, once per meeting per event: the request token makes a redelivery the same message.
  let carded = false;
  const started = h.event === 'meeting-started';
  const startCard = started ? await meetingStartedCard(h.channelArn, roomRecord) : null;
  const values: Record<string, string> = startCard
    ? startCard.values
    : { [MEETING_DURATION_VALUE]: String(durationMinutes(last.createdAt, endedAt(h.at, last.createdAt)) ?? '') };
  // THE ENDED CARD'S ITEMS beyond its length: how it ended, its people, and its conversation (`endedCardValues`).
  const cardValues = started ? values : { ...values, ...await endedCardValues(h.channelArn, room, last, cardWording(speaker)) };
  // THE ENDED CARD CARRIES ITS LENGTH AND HOSTS, so a later rewrite says the same length (`rewriteEndedCard`); a person's started
  // card carries when the ring it sends stops (`ringUntil`), so a person of the room the ring did not reach hears it from that card.
  const ringUntil = started && last.startedVia !== 'workflow' && record?.activeMeeting?.meetingId === h.meetingId ? ringUntilOf(record.activeMeeting) : undefined;
  const ended = started ? (ringUntil ? { ringUntil } : {}) : endedCardFacts(Number(values[MEETING_DURATION_VALUE]), last);
  const cardName = startCard ? startCard.template : 'meeting-ended';
  const cardEvent = started ? 'meeting-started' : 'meeting-ended';
  // THE PERSON WHO STARTED IT IS IN IT, so the started card's email reaches the room's other members.
  const starter = started && last.startedVia !== 'workflow' && last.createdBy ? [last.createdBy] : [];
  // EVERY CARD IS SENT ONCE PER MEETING PER EVENT (its request token), so a send that fails throws and the redelivered event
  // posts the same message. The ended card is what the summary, the transcript and the archive hang on.
  if (!started || last.startedVia !== 'workflow') {
    // A PERSON'S START EMAILS THE ROOM, as a workflow's start does with `email`: the card addresses `@humans`, and the
    // notification bridge emails the members, its button opening the meeting window.
    const sent = await postMeetingCard({
      target: room, token: `${h.event}-${h.meetingId}`, name: cardName, speaker, values: cardValues, email: started,
      content: (chat) => (started ? `@humans ${chat}` : chat),
      metadata: (said) => ({
        ...meetingCardMetadata(cardEvent, h.meetingId, h.channelArn, ended),
        ...(started ? notifyDirective({
          ...(said.subject ? { subject: said.subject } : {}), ...(said.body ? { body: said.body } : {}),
          conversationId: conversationKey(h.channelArn), link: 'meeting', exclude: starter,
        }) : {}),
      }),
    });
    carded = !!sent;
    if (h.event === 'meeting-ended') {
      if (!sent?.MessageId) throw new Error('the ended card was not posted');
      if (await endedCardRecorded(h.channelArn, h.meetingId, sent.MessageId, primary.botArn, room)) {
        if (await scheduleMeetingSummary(h.channelArn, h.meetingId) === 'failed') throw new Error('the meeting\'s summary could not be scheduled');
      }
    }
  }
  // THE MEETING'S OWN CONVERSATION HEARS IT TOO, where everyone in the parent conversation is a member from the moment it opens and a
  // person added to the meeting alone is one: the platform's started and ended cards are what tell each app the meeting
  // runs or ended, over the messaging connection. No `@humans` address and no email: the parent conversation's card carries those.
  if (room !== h.channelArn) {
    // THE MEETING'S OWN CONVERSATION IS NOT THE CONVERSATION IT WAS STARTED FROM: its started card names that one and links to it,
    // with where that conversation's run stands, so the meeting stands on its own for a person in it alone; its ended card
    // carries no link to itself.
    const own = started ? await meetingStartedFromCard(room, roomRecord, primary.botArn) : null;
    const said = await postMeetingCard({
      target: h.channelArn, token: `${h.event}-m-${h.meetingId}`, name: own ? own.template : cardName, speaker,
      values: own ? own.values : { ...cardValues, conversation_link: '' },
      metadata: () => meetingCardMetadata(cardEvent, h.meetingId, h.channelArn, { roomConversationId: conversationKey(room), ...ended }),
    });
    carded = carded || !!said;
  }
  // ITS CONVERSATION RINGS FOR A PERSON'S START, for what is left of the meeting's ring (a workflow's start rang in its
  // step), and every end stops a ring still sounding: one ring key, the meeting, whose conversation the parent conversation's people are
  // members of. Each is said by the parent conversation's primary, the one sender an app takes a ring from.
  const ring = started
    ? (last.startedVia !== 'workflow' && record?.activeMeeting?.meetingId === h.meetingId ? ringLeft(record.activeMeeting) : null)
    : RING_OFF;
  if (ring) await ringTheRoom(h.channelArn, primary.botArn, ring);

  // THE ROOM'S WORKFLOW ON THE EVENT IS ITS OWNER'S (ADR-061 decision 2): the card above is the primary's notice, and the run
  // is the owning assistant's, from its version and in its voice.
  const roomType = roomRecord?.conversationType;
  const owner = await eventWorkflowOwner(room, '[Router][meeting]', roomType ? { conversationType: roomType } : {});
  if ('refused' in owner) return { ran: false, carded, reason: owner.refused };
  // The owning assistant and the version it serves here, read as a card's speaker is (`cardSpeaker`).
  const runnerSpeaker = owner.botArn === primary.botArn ? speaker : await cardSpeaker(owner.botArn, room);
  const runner = runnerSpeaker.decision;
  if (runner.decision === 'decline') return { ran: false, carded, reason: runner.reason };
  const runnerServed = runnerSpeaker.served;
  const declared = declaredWorkflowOn(runnerServed?.version.eventWorkflows, h.event);
  if (!declared) return { ran: false, carded, reason: 'no workflow' };
  // A WORKFLOW THAT NAMES ITS TYPES RUNS IN THOSE ROOMS ONLY, as every event's does.
  if (declared.workflow.types?.length && !(roomType && declared.workflow.types.includes(roomType))) return { ran: false, carded, reason: 'no workflow for this type' };
  const run = await runWorkflowFor(declared.name, declared.workflow, {
    event: h.event, channelArn: room, meeting: { meetingId: h.meetingId }, values,
  }, runnerOf(owner.botArn, runner.profile.name, runnerServed), { ...(roomType ? { conversationType: roomType } : {}) });
  return { ran: run.ran, carded };
}


/**
 * A RUNNING MEETING'S WATCH CAME DUE (`meeting-watch.ts`). A meeting that has ended (its conversation no longer holds it,
 * or the service no longer runs it) is left alone, and nothing is scheduled. Otherwise its people are read from its events
 * (the summary entry's `present` and `people`), and the check decides:
 *  - unattended, or past the deployment's limit: the meeting is ended, with its reason recorded for the ended card,
 *    for everyone through the meetings function's one end (`endConversationMeeting`, `endMeeting`); the service's own end
 *    event then posts the ended card and releases the record;
 *  - otherwise: the next check is scheduled.
 * People that cannot be read leave the meeting running and check again.
 */
export async function handleMeetingWatchFired(firing: MeetingWatchFiring): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.info('[Router][meeting] the meeting watch ends nothing', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const runFn = process.env.MEETING_RUN_FUNCTION;
  const summaryFn = process.env.MEETING_SUMMARY_FUNCTION;
  if (!runFn || !summaryFn) return refuse('not wired');
  // A READ THAT FAILS IS NEVER AN ANSWER: the meeting is checked again, so a passing fault never ends its watch.
  const again = async (what: string) => {
    await scheduleMeetingWatch(firing.channelArn, firing.meetingId, Date.now() + 60_000, firing.aloneSince);
    return refuse(`${what} could not be read; it is checked again`);
  };
  const tags = await readChannelTags(chimeClient, firing.channelArn).catch(() => undefined);
  if (tags === undefined) return again('the conversation');
  const closed = roomRefusal(tags);
  if (closed) return refuse(closed);
  let record: Awaited<ReturnType<typeof readChannelContext>>;
  try {
    record = await readChannelContext(firing.channelArn, { consistent: true });
  } catch {
    return again('the meeting\'s record');
  }
  const active = record?.activeMeeting;
  if (!active || active.meetingId !== firing.meetingId) return refuse('the meeting has ended');
  if (!(await meetingRunsNow(firing.meetingId).catch(() => true))) return refuse('the meeting has ended');

  // THE CHECK IS DECIDED AT THE MOMENT IT WAS DUE, not the moment it ran, so a firing delivered twice decides the same and
  // schedules the same next check, whose name (its moment) the second one finds already there: one chain per meeting.
  const now = Number.isFinite(firing.at) && firing.at > 0 ? firing.at * 1000 : Date.now();
  const startedAt = Date.parse(active.createdAt) || now;
  const maxMinutes = meetingMaxMinutes();
  let present = 0;
  let people = 0;
  if (now < startedAt + maxMinutes * 60_000) {
    const s = await summarizeConversationMeeting(summaryFn, firing.channelArn, firing.meetingId).catch(() => null);
    if (!s?.ok || typeof s.present !== 'number' || typeof s.people !== 'number') {
      await scheduleMeetingWatch(firing.channelArn, firing.meetingId, now + MEETING_WATCH_MINUTES * 60_000, firing.aloneSince);
      return refuse('its people could not be read; it is checked again');
    }
    present = s.present;
    people = s.people;
  }
  const decision = meetingWatchDecision({
    now, startedAt, maxMinutes, present, people, ...(firing.aloneSince !== undefined ? { aloneSince: firing.aloneSince } : {}),
    ...(Number.isFinite(Date.parse(active.lastJoinAt ?? '')) ? { lastJoinAt: Date.parse(active.lastJoinAt!) } : {}),
  });
  if ('next' in decision) {
    await scheduleMeetingWatch(firing.channelArn, firing.meetingId, decision.next, decision.aloneSince);
    return refuse('the meeting is not due to end; it is checked again');
  }

  // WHY IT ENDS is recorded with the end (`endConversationMeeting`), and the ended card the service's end raises says it.
  let ended: Awaited<ReturnType<typeof endConversationMeeting>>;
  try {
    ended = await endConversationMeeting(runFn, firing.channelArn, firing.meetingId, decision.end);
  } catch (err) {
    console.warn('[Router][meeting] the meeting could not be ended; it is checked again', { errName: (err as Error)?.name });
    await scheduleMeetingWatch(firing.channelArn, firing.meetingId, now + 60_000, firing.aloneSince);
    return refuse('the end could not be reached');
  }
  if (!ended.ok) {
    if (ended.code !== 'NOT_RUNNING') await scheduleMeetingWatch(firing.channelArn, firing.meetingId, now + 60_000, firing.aloneSince);
    return refuse(`the end was refused: ${ended.code ?? 'unknown'}`);
  }
  console.log('[Router][meeting] a meeting ended on its own', { reason: decision.end, classification: STATIC_CLASSIFICATION });
  return { ran: true, reason: decision.end };
}


/**
 * A MEETING'S SUMMARY CAME DUE, once its last events are filed. Before anything is read:
 *  - the meeting's conversation, and the room its ended card is in, are this classification's, by their immutable tags,
 *    and not archived;
 *  - the meeting is the conversation's last one, and its ended card is recorded with the assistant that posted it.
 * Then, in order:
 *  1. Its transcript is written where it was transcribed (the run entry's `transcript`, `meeting-api.ts`).
 *  2. The Meetings stack's summary entry reads the meeting's figures from its events.
 *  3. The ended card is rewritten in place by the assistant that posted it (`sayMeetingCard`): with its figures where the
 *     meeting has ended in its events and someone joined, so a figure always has its people, and with the transcript's
 *     link where one was written.
 *  4. The meeting's conversation is archived read-only (`archiveEndedMeeting`), whatever the card did, once the service no
 *     longer runs the meeting.
 */
export async function handleMeetingSummaryFired(firing: MeetingSummaryFiring): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.info('[Router][meeting] the meeting summary changes nothing', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const fn = process.env.MEETING_SUMMARY_FUNCTION;
  if (!fn) return refuse('not wired');
  // A READ THAT FAILS IS NEVER AN ANSWER: it throws, so the schedule's asynchronous invoke is retried. A conversation that is
  // gone (deleted, or no longer reachable by this assistant) is an answer: there is nothing to summarize into, so the
  // summary ends here rather than retrying for as long as the schedule lives.
  const meetingTags = await tagsUnlessGone(firing.channelArn);
  if (meetingTags === CONVERSATION_GONE) return refuse('the meeting conversation is gone');
  const closed = roomRefusal(meetingTags);
  if (closed) return refuse(closed);
  const record = await readChannelContext(firing.channelArn, { consistent: true });
  const last = record?.lastMeeting;
  if (!last || last.meetingId !== firing.meetingId) return refuse('not the last meeting of this conversation');
  // AN ENDED MEETING'S CONVERSATION IS ARCHIVED whatever its card does, once nothing runs in it any more.
  const isCall = last?.startedVia === 'call';
  const archive = async (outcome: { ran: boolean; reason?: string }) => {
    // A CALL'S RECORD IS ITS TRANSCRIPT CONVERSATION, which stays as the conversation the call's card links to.
    if (isCall) return outcome;
    if (record?.activeMeeting?.meetingId !== firing.meetingId && !(await meetingRunsNow(firing.meetingId).catch(() => true))) {
      await archiveEndedMeeting(firing.channelArn, firing.meetingId);
    }
    return outcome;
  };
  if (!last.endedCardMessageId || !last.endedCardBy) return archive(refuse('no ended card'));
  // THE CARD IS IN THE ROOM the meeting was started from, as recorded when it was posted.
  const cardIn = last.endedCardIn || firing.channelArn;
  if (cardIn !== firing.channelArn) {
    const roomTags = await tagsUnlessGone(cardIn);
    if (roomTags === CONVERSATION_GONE) return archive(refuse('the conversation the meeting was started from is gone'));
    const roomClosed = roomRefusal(roomTags, 'room');
    if (roomClosed) return archive(refuse(roomClosed));
  }
  // 1. THE TRANSCRIPT CONVERSATION (C.9.1), where the meeting was recorded and a line was kept: the one the meeting
  // conversation's own row names. Its lines are the channel's, so nothing is written here.
  const transcriptArn = transcriptConversationOf(record);
  // 2. THE FIGURES, where the events can be read whole. A call that fails throws, so the whole summary is retried.
  // A CALL HAS NO MEETING EVENTS: its card says its length and its people, and its summary reads its lines.
  const s = isCall ? null : await summarizeConversationMeeting(fn, firing.channelArn, firing.meetingId);
  // AN ENTRY THAT COULD NOT ANSWER IS NO ANSWER: a transient code throws, so the figures are tried again.
  if (s && !s.ok && isTransientEntryCode(s.code)) throw new Error(`the meeting's figures could not be read: ${s.code}`);
  const figures: EndedCardFigures | null = s?.ok && s.ended && s.people
    ? { people: s.people, connectedMinutes: s.connectedMinutes, drops: s.drops, durationMinutes: s.durationMinutes } : null;
  if (!figures && !transcriptArn) {
    return archive(refuse(isCall ? 'the call kept no transcript' : !s ? 'the summary could not be read' : !s.ok ? `the summary was not read: ${s.code ?? 'unknown'}` : !s.ended ? 'the meeting has not ended in its events' : 'nobody joined'));
  }
  // 3. THE CARD, rewritten in place by the one rewrite, with what this run established. A rewrite that fails throws before
  // the summary is dispatched or the conversation archived, so the firing is retried whole.
  if (!(await rewriteEndedCard(firing.channelArn, firing.meetingId, { figures }))) return archive(refuse('the summary could not be rendered'));
  // 4. THE MEETING'S SUMMARY, where it has a transcript conversation: the room's owning assistant's turn, which reads its
  // lines and hands the summary back to `handleMeetingSummaryWritten`. The transcript conversation is not the one archived
  // below, so the archive does not wait on it.
  const duration = figures?.durationMinutes ?? (last.endedAt ? durationMinutes(last.createdAt, last.endedAt) : null);
  if (transcriptArn) await dispatchMeetingSummaryTurn(firing.channelArn, transcriptArn, firing.meetingId, last, cardIn, last.endedCardMessageId, duration ?? undefined);
  // 5. THE MEETING'S CONVERSATION, archived.
  return archive({ ran: true });
}


/**
 * DISPATCH A RECORDED MEETING'S SUMMARY TURN (FR66) to the room's owning assistant (`eventWorkflowOwner`: the role the room's
 * type names, else its primary), as one of its turns on its own vended session: ids, the meeting's people as its
 * conversation lists them, and the card the turn is recorded against. Never throws: the card keeps its figures and links.
 */
async function dispatchMeetingSummaryTurn(
  meetingArn: string, transcriptArn: string, meetingId: string, last: { createdAt: string }, cardIn: string, cardMessageId: string, minutes: number | undefined,
): Promise<boolean> {
  try {
    const roomRecord = await getChannelContext(cardIn).catch(() => null);
    const owner = await eventWorkflowOwner(cardIn, '[Router][meeting]', roomRecord?.conversationType ? { conversationType: roomRecord.conversationType } : {});
    if ('refused' in owner) {
      console.info('[Router][meeting] the meeting summary has no assistant to write it', { reason: owner.refused });
      return false;
    }
    const processorArn = await resolveAsyncProcessorArn(STATIC_CLASSIFICATION);
    if (!processorArn) return false;
    const primary = await primaryAssistantOf(meetingArn, chimeClient, '[Router][meeting]');
    const people = await conversationPeople(meetingArn, primary.botArn);
    return await invokeAsync(processorArn, {
      channelArn: cardIn,
      ...await roomGroundingFields(cardIn),
      correlationId: meetingSummaryCorrelationId(meetingId),
      userMessage: '',
      userContent: '',
      classification: STATIC_CLASSIFICATION,
      botArn: owner.botArn,
      trigger: 'meeting_summary',
      triggerAtMs: Date.now(),
      meetingSummary: {
        meetingArn, transcriptArn, meetingId, startedAt: last.createdAt, ...(minutes !== undefined ? { durationMinutes: minutes } : {}),
        attendees: [...(people ?? new Map<string, string>())].map(([personId, name]) => ({ personId, name })),
        card: { messageId: cardMessageId, room: cardIn },
      },
    });
  } catch (err) {
    console.warn('[Router][meeting] the meeting summary turn could not be dispatched', { errName: (err as Error)?.name });
    return false;
  }
}


/**
 * A RECORDED MEETING'S SUMMARY, HANDED BACK BY ITS TURN (FR66, FR67). Before anything is written, from this router's own reads:
 *  - the meeting conversation and the room are this classification's, by their immutable tags, and the room is not archived;
 *  - the meeting is the conversation's last, its ended card is recorded, and no summary is stored for it yet;
 *  - the assistant whose turn wrote it is the room's owning assistant now.
 * Then each action item opens its task in the room through the workflow-task seam (`openWorkflowTaskStep`): assigned to
 * the person the model's reference stands for only where they are a member of both the meeting's conversation and the
 * room (`planActionItems`), else held by a host; the summary is stored on the meeting conversation's row; and the ended
 * card is rewritten with it (`rewriteEndedCard`).
 */


export async function handleMeetingSummaryWritten(raw: unknown): Promise<{ ran: boolean; reason?: string; tasks?: number }> {
  const refuse = (reason: string) => {
    console.info('[Router][meeting] the meeting summary is not written', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const w = readMeetingSummaryWritten(raw);
  if (!w) return refuse('malformed');
  // A READ THAT FAILS IS NEVER AN ANSWER: it throws, so the hand-back's asynchronous invoke is retried.
  if ((await classificationTagOf(w.meetingArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  const record = await readChannelContext(w.meetingArn, { consistent: true });
  const last = record?.lastMeeting;
  if (!last || last.meetingId !== w.meetingId) return refuse('not the last meeting of this conversation');
  // ALREADY WRITTEN: a hand-back delivered again (the retry of one whose card edit failed) only rewrites the card.
  if (last.summary) {
    await rewriteEndedCard(w.meetingArn, w.meetingId);
    return refuse('already written');
  }
  if (!last.endedCardMessageId || !last.endedCardBy) return refuse('no ended card');
  const room = last.endedCardIn || w.meetingArn;
  if (room !== w.meetingArn) {
    const closed = roomRefusal(await readChannelTags(chimeClient, room), 'room');
    if (closed) return refuse(closed);
  }
  if ((await classificationTagOf(room)) !== STATIC_CLASSIFICATION) return refuse('the room is another classification');
  const roomRecord = room === w.meetingArn ? record : await readChannelContext(room);
  const owner = await eventWorkflowOwner(room, '[Router][meeting]', roomRecord?.conversationType ? { conversationType: roomRecord.conversationType } : {});
  if ('refused' in owner) return refuse(owner.refused);
  if (owner.botArn !== w.botArn) return refuse('not the room\'s owning assistant');
  // The owning assistant and the version it serves in the room, read as the card it rewrites is (`cardSpeaker`).
  const runnerSpeaker = await cardSpeaker(owner.botArn, room);
  const runner = runnerSpeaker.decision;
  if (runner.decision === 'decline') return refuse(runner.reason);
  const served = runnerSpeaker.served;
  // WHO MAY BE GIVEN AN ITEM: the people of the meeting's conversation and of the room, each read live.
  const primary = await primaryAssistantOf(w.meetingArn, chimeClient, '[Router][meeting]');
  const [meetingPeople, roomPeople] = await Promise.all([conversationPeople(w.meetingArn, primary.botArn), conversationPeople(room, owner.botArn)]);
  if (!meetingPeople || !roomPeople) throw new Error('the people of the meeting or the room could not be read');
  const members = { meeting: new Set(meetingPeople.keys()), room: new Set(roomPeople.keys()) };
  const plan = planActionItems(w.content.actionItems, members, actionItemHolder(last, members.room));
  const app = appInstanceArnOf(room);
  const who = runnerOf(owner.botArn, runner.profile.name, served);
  const runKey = meetingSummaryRunKey(w.meetingId);
  const items: StoredMeetingSummary['actionItems'] = [];
  // One run, one edition: every action item's task steps belong to the summary run, so its edition is computed once.
  const edition = runEdition(who, { event: 'meeting-ended', channelArn: room, meeting: { meetingId: w.meetingId }, values: {} } as EventRunContext, MEETING_SUMMARY_RUN);
  for (const p of plan) {
    const base = { text: p.item.text, ...(p.item.due ? { due: p.item.due } : {}) };
    if (!p.worker || !app) { items.push(base); continue; }
    const step = actionItemStep(p.index);
    const ctx: EventRunContext = {
      event: 'meeting-ended', channelArn: room, eventPerson: userArnFor(app, p.worker), meeting: { meetingId: w.meetingId },
      values: { item: p.item.text, ...(p.item.due ? { due: dueAtOf(p.item.due) } : {}) },
    };
    const opened = await openWorkflowTaskStep({
      name: MEETING_SUMMARY_RUN, step, ctx, who, runKey, transitions: [], edition,
      def: {
        machine: MEETING_ACTION_ITEM_MACHINE, by: { people: 'event:person' }, visibility: 'conversation',
        ...(p.item.due ? { deadline: { kind: 'due' as const, at: 'due' } } : {}),
      },
    });
    items.push({
      ...base,
      ...(opened === 'opened' ? { taskId: eventTaskId(runKey, step) } : {}),
      ...(p.assignee ? { assignee: p.assignee } : {}), ...(p.heldBy ? { heldBy: p.heldBy } : {}),
    });
  }
  const stored: StoredMeetingSummary = {
    summary: w.content.summary, keyPoints: w.content.keyPoints, nextSteps: w.content.nextSteps, topics: w.content.topics,
    actionItems: items, writtenBy: botIdFromArn(owner.botArn) ?? '', writtenAt: new Date().toISOString(), ...(w.turn.model ? { model: w.turn.model } : {}),
  };
  // THE SUMMARY IS STORED OR THE HAND-BACK IS RETRIED: its tasks open again as the same tasks (`eventTaskId`), so a retry
  // names them once more and the summary that names them is kept. Refused only where the meeting is no longer the last.
  const runFn = process.env.MEETING_RUN_FUNCTION;
  if (!runFn) return refuse('meetings are not run here');
  const storedAnswer = await storeConversationMeetingSummary(runFn, w.meetingArn, w.meetingId, stored);
  if (storedAnswer.code === 'ENTRY_FAILED' || storedAnswer.code === 'UNAVAILABLE' || storedAnswer.code === 'INTERNAL') throw new Error('the meeting summary could not be stored');
  if (!storedAnswer.ok) {
    const now = (await readChannelContext(w.meetingArn, { consistent: true }))?.lastMeeting;
    if (now?.meetingId === w.meetingId && !now.summary) throw new Error('the meeting summary could not be stored');
    return refuse('the summary could not be stored');
  }
  await rewriteEndedCard(w.meetingArn, w.meetingId);
  return { ran: true, tasks: items.filter((i) => i.taskId).length };
}
