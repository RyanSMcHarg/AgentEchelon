/**
 * THE OWNER'S ANSWER, IN THE CUSTOMER'S CONVERSATION (DESIGN-MEETING-REQUESTS 3).
 *
 * The meeting scheduler hands the router a request id and nothing else (`aeMeetingAnswer`). The router reads the request back from
 * the requests table on its own role, so a caller that may invoke the router cannot make it say an answer the owner did not give:
 *  - the person who asked is told, as the assistant whose turn asked, in the owner's time zone (`meetingAccepted`, `meetingDeclined`);
 *  - the person's open task in that conversation moves to the declared state (`taskStates`), where its current state lists the move;
 *  - an accepted request's meeting is opened in the conversation shortly before its start, by a one-time schedule on this
 *    classification's group (`meeting-request` firing), never a poll: the meeting starts there and its card, with the join link,
 *    is posted and emailed to the conversation's people, as a person's start is;
 *  - two more one-time schedules beside it (section 4): the reminder before the start, said to the person in the conversation and
 *    emailed to them, and raised to the owner as `meeting-reminder`; and the no-show check after it, which raises `meeting-no-show`
 *    where the meeting's own record holds no attendee of the person who asked.
 *
 * Each step reads the request again, so a redelivery acts on what the table says now, and the card's request token makes a
 * repeated open the same message. Each timer carries the start it was set for, and does nothing for a request no longer at it.
 */
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { STATIC_CLASSIFICATION, chimeClient, routingDdb } from './router-env.js';
import { resolveChannelClassificationTag, roomRefusal } from './channel-lookup.js';
import { readChannelTags } from '../channel-classification.js';
import { sayNotice } from './router-notices.js';
import { getAssigneeChannelTasks, getTask, advanceTaskStateTo } from '../task-store.js';
import { machinesForTask } from '../version-machines.js';
import { deadlineWiringFor } from './deadlines.js';
import { createTaskDeadlineSchedule, type MeetingRequestFiring } from '../event-deadlines.js';
import { startConversationMeeting } from '../meeting-run.js';
import { cardSpeaker, postMeetingCard, meetingStartedCard, meetingCardMetadata } from './meetings-cards.js';
import { getChannelContext, type ChannelContext } from '../channel-context-client.js';
import { postAdminNotice } from '../admin-notice.js';
import { meetingNoShowNoticeOf, meetingReminderNoticeOf } from '../meeting-request-notice.js';
import { DEFAULT_NO_SHOW_MINUTES_AFTER, DEFAULT_REMINDER_MINUTES_BEFORE, DEFAULT_TASK_STATES } from '../../../../lib/config/meeting-requests';
import { notifyDirective } from '../notify-directive.js';
import { conversationKey } from '../event-workflow.js';
import { appInstanceArnOf, botIdFromArn, userArnFor } from '../person-arn.js';
import { isMeetingId } from '../meeting-lifecycle.js';
import { ownerTime } from '../meeting-request-notice.js';
import type { MeetingRequest } from '../meeting-scheduler.js';

const MINUTE = 60_000;
const ID = /^[0-9a-f-]{36}$/i;
/** A meeting opened this long after its start is still opened; later, the schedule finds it past and does nothing. */
const OPEN_GRACE_MINUTES = 15;

let doc: DynamoDBDocumentClient | null = null;
type Reader = (requestId: string) => Promise<MeetingRequest | null>;

const defaultReader: Reader = async (requestId) => {
  const table = process.env.MEETING_REQUESTS_TABLE || '';
  if (!table) return null;
  doc ??= DynamoDBDocumentClient.from(routingDdb);
  const r = await doc.send(new GetCommand({ TableName: table, Key: { pk: `request#${requestId}` }, ConsistentRead: true }));
  const item = r?.Item as (MeetingRequest & { pk?: string }) | undefined;
  return item && item.requestId === requestId ? item : null;
};

export interface MeetingAnswerDeps {
  read?: Reader;
  say?: typeof sayNotice;
  now?: () => number;
  raise?: typeof postAdminNotice;
  /** A conversation's record, read strongly consistent; null where it cannot be read. */
  context?: (channelArn: string) => Promise<Pick<ChannelContext, 'lastMeeting' | 'meetingConversation'> | null>;
}

/** The request, where it is this classification's, in a conversation still open. A refusal names why, never a value. */
async function requestHere(requestId: unknown, read: Reader): Promise<MeetingRequest | { refused: string }> {
  if (typeof requestId !== 'string' || !ID.test(requestId)) return { refused: 'malformed' };
  const r = await read(requestId);
  if (!r) return { refused: 'no such request' };
  if (r.classification !== STATIC_CLASSIFICATION) return { refused: 'not this classification' };
  if ((await resolveChannelClassificationTag(r.channelArn)) !== STATIC_CLASSIFICATION) return { refused: 'the conversation is not this classification' };
  const closed = roomRefusal(await readChannelTags(chimeClient, r.channelArn).catch(() => null));
  if (closed) return { refused: closed };
  return r;
}

/** Moves the person's open task in the conversation to the declared state, where its current state lists the move. */
async function moveTheirTask(r: MeetingRequest, toState: string): Promise<string[]> {
  const moved: string[] = [];
  const { live } = await getAssigneeChannelTasks(r.personId, r.channelArn);
  for (const held of live ?? []) {
    const task = await getTask(held.taskId, r.channelArn, { consistent: true });
    if (!task?.taskType || !task.taskState) continue;
    const machines = machinesForTask(task);
    const state = machines[task.taskType]?.states?.[task.taskState];
    if (!state?.transitions?.includes(toState)) continue;
    const out = await advanceTaskStateTo({ task, toState, by: 'system', reason: `meeting request ${r.status}`, machines, details: { meetingRequest: r.requestId } });
    if (out.ok) moved.push(task.taskId);
    else console.warn('[Router][meeting-request] the task did not move', { taskId: task.taskId, toState, error: out.error });
  }
  return moved;
}

/**
 * The owner answered, or the request was cancelled or withdrawn: the person is told, their task moves, and an accepted meeting's
 * timers are set. A cancelled meeting's timers are left to fire and find it cancelled.
 */
export async function handleMeetingAnswer(raw: unknown, deps: MeetingAnswerDeps = {}): Promise<{ ran: boolean; reason?: string }> {
  const read = deps.read ?? defaultReader;
  const r = await requestHere((raw as { requestId?: unknown } | null)?.requestId, read);
  if ('refused' in r) {
    console.warn('[Router][meeting-request] the answer is not said', { reason: r.refused, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason: r.refused };
  }
  if (r.status === 'waiting') return { ran: false, reason: 'not answered' };
  const app = appInstanceArnOf(r.channelArn) || '';
  const when = ownerTime(new Date(r.start), r.timeZone);
  const to = [userArnFor(app, r.personId)];
  // A MOVE IS SAID AS ONE: accepted, the meeting is at its new time; declined or withdrawn, it stays at the time it had, read from
  // its own request, and the task stays where the standing meeting holds it.
  const moved = r.replaces ? await read(r.replaces) : null;
  const was = moved && moved.personId === r.personId && moved.channelArn === r.channelArn && moved.status === 'accepted'
    ? ownerTime(new Date(moved.start), r.timeZone) : null;
  const moveRefused = !!was && (r.status === 'declined' || r.status === 'withdrawn');
  const said = await (deps.say ?? sayNotice)(r.status === 'accepted'
    ? { kind: r.replaces ? 'meetingMoved' : 'meetingAccepted', channelArn: r.channelArn, botArn: r.assistantArn, to, vars: { when, length: String(r.length) } }
    : moveRefused
      ? { kind: r.status === 'declined' ? 'meetingMoveDeclined' : 'meetingMoveWithdrawn', channelArn: r.channelArn, botArn: r.assistantArn, to, vars: { when, was: was! } }
      : { kind: r.status === 'declined' ? 'meetingDeclined' : r.status === 'withdrawn' ? 'meetingWithdrawn' : 'meetingCancelled', channelArn: r.channelArn, botArn: r.assistantArn, to, vars: { when } });
  // A NOTICE THAT WAS NOT SAID IS RETRIED: the asynchronous invoke is delivered again, and the task moves once (its transition check).
  if (!said.posted) throw new Error(`the meeting answer was not said (${said.reason ?? 'unknown'})`);
  const movedTasks = moveRefused ? [] : await moveTheirTask(r, r.status === 'accepted' ? r.taskStates.accepted : r.status === 'declined' ? r.taskStates.declined
    : r.taskStates.cancelled ?? DEFAULT_TASK_STATES.cancelled);
  if (r.status === 'accepted') {
    const wiring = deadlineWiringFor(r.channelArn);
    if (!wiring) console.warn('[Router][meeting-request] this classification has no schedule group; the meeting is not opened at its time', { requestId: r.requestId });
    else for (const [firing, at] of meetingTimers(r, (deps.now ?? Date.now)())) await createTaskDeadlineSchedule(wiring, firing, at);
  }
  console.log(JSON.stringify({ _event: 'meeting_request_answer_said', requestId: r.requestId, status: r.status, moved: movedTasks }));
  return { ran: true };
}

/**
 * AN ACCEPTED REQUEST'S TIMERS, each with the time it fires: the opening and the no-show check where meetings are served, and the
 * reminder where the request asks for one and its time is still ahead. Each names the start it was set for.
 */
export function meetingTimers(r: MeetingRequest, now: number): Array<[MeetingRequestFiring, Date]> {
  const start = Date.parse(r.start);
  const base = { kind: 'meeting-request' as const, channelArn: r.channelArn, requestId: r.requestId, at: r.start };
  const out: Array<[MeetingRequestFiring, Date]> = [];
  const remind = r.reminderMinutesBefore ?? DEFAULT_REMINDER_MINUTES_BEFORE;
  if (remind > 0 && start - remind * MINUTE > now + MINUTE) out.push([{ ...base, timer: 'reminder' }, new Date(start - remind * MINUTE)]);
  if (process.env.MEETING_RUN_FUNCTION) {
    out.push([base, new Date(Math.max(start - r.openMinutesBefore * MINUTE, now + MINUTE))]);
    out.push([{ ...base, timer: 'no-show' }, new Date(Math.max(start + (r.noShowMinutesAfter ?? DEFAULT_NO_SHOW_MINUTES_AFTER) * MINUTE, now + MINUTE))]);
  }
  return out;
}

/** The owner's console origin, for the link a notice carries to the request. */
const consoleOrigin = (): string => process.env.MEETING_CONSOLE_ORIGIN || '';

/** The reminder's time came: the person is told in their conversation and by email, and the owner by an admin notice. */
async function remind(r: MeetingRequest, deps: MeetingAnswerDeps): Promise<{ ran: boolean; reason?: string }> {
  const start = Date.parse(r.start);
  const now = (deps.now ?? Date.now)();
  if (now >= start) return { ran: false, reason: 'past' };
  const minutes = Math.max(1, Math.round((start - now) / MINUTE));
  const person = userArnFor(appInstanceArnOf(r.channelArn) || '', r.personId);
  const said = await (deps.say ?? sayNotice)({
    kind: 'meetingReminder', channelArn: r.channelArn, botArn: r.assistantArn, to: [person],
    vars: { when: ownerTime(new Date(start), r.timeZone), length: String(r.length), minutes: String(minutes), notifyPerson: person },
  });
  // A REMINDER THAT WAS NOT SAID IS RETRIED by the schedule's own retry; the owner's is raised once the person's is said.
  if (!said.posted) throw new Error(`the meeting reminder was not said (${said.reason ?? 'unknown'})`);
  const raised = await (deps.raise ?? postAdminNotice)(meetingReminderNoticeOf({ requestId: r.requestId, start: new Date(start), length: r.length }, minutes, r.timeZone, consoleOrigin()));
  if (!raised) console.error(JSON.stringify({ _event: 'meeting_reminder_unraised', requestId: r.requestId }));
  console.log(JSON.stringify({ _auditEvent: 'meeting_reminded', requestId: r.requestId, start: r.start, minutes }));
  return { ran: true };
}

/**
 * WHETHER THE PERSON WHO ASKED JOINED the meeting opened for the request: the conversation's own meeting conversation, whose last
 * meeting was running at the start (`createdAt` before the check, not ended before the opening), holds an attendee of theirs
 * (`attendeeKeys`, written as the meetings function creates each). No meeting is no attendee.
 */
export function personAttended(r: MeetingRequest, meetingRecord: Pick<ChannelContext, 'lastMeeting'> | null, now: number): boolean {
  const last = meetingRecord?.lastMeeting;
  if (!last) return false;
  const opened = Date.parse(r.start) - (r.openMinutesBefore + 1) * MINUTE;
  if (Date.parse(last.createdAt) > now || (last.endedAt && Date.parse(last.endedAt) < opened)) return false;
  const keys = last.attendeeKeys instanceof Set ? [...last.attendeeKeys] : Array.isArray(last.attendeeKeys) ? last.attendeeKeys : [];
  return keys.some((k) => k.startsWith(`${r.personId} `));
}

/** The no-show check's time came: the owner is told, once, where the person who asked never joined. */
async function checkNoShow(r: MeetingRequest, deps: MeetingAnswerDeps): Promise<{ ran: boolean; reason?: string }> {
  const now = (deps.now ?? Date.now)();
  const read = deps.context ?? ((arn: string) => getChannelContext(arn, { consistent: true }).catch(() => null));
  const room = await read(r.channelArn);
  const meetingArn = room?.meetingConversation?.channelArn;
  const record = meetingArn ? await read(meetingArn) : null;
  if (personAttended(r, record, now)) {
    console.log(JSON.stringify({ _event: 'meeting_attended', requestId: r.requestId }));
    return { ran: false, reason: 'attended' };
  }
  const raised = await (deps.raise ?? postAdminNotice)(meetingNoShowNoticeOf({ requestId: r.requestId, start: new Date(r.start) }, r.timeZone, consoleOrigin()));
  if (!raised) throw new Error('the no-show notice was not raised');
  console.log(JSON.stringify({ _auditEvent: 'meeting_no_show', requestId: r.requestId, start: r.start }));
  return { ran: true };
}

/** An accepted meeting's timer came: the reminder, the no-show check, or its time, when it starts in the conversation. */
export async function handleMeetingRequestDue(firing: MeetingRequestFiring, deps: MeetingAnswerDeps = {}): Promise<{ ran: boolean; reason?: string }> {
  const r = await requestHere(firing.requestId, deps.read ?? defaultReader);
  if ('refused' in r) return { ran: false, reason: r.refused };
  if (r.channelArn !== firing.channelArn) return { ran: false, reason: 'another conversation' };
  if (r.status !== 'accepted') return { ran: false, reason: 'not accepted' };
  // SET FOR ANOTHER START: the request moved since, and this timer is one its move left behind.
  if (firing.at !== undefined && Date.parse(firing.at) !== Date.parse(r.start)) return { ran: false, reason: 'moved' };
  if (firing.timer === 'reminder') return remind(r, deps);
  if (firing.timer === 'no-show') return checkNoShow(r, deps);
  if ((deps.now ?? Date.now)() > Date.parse(r.start) + OPEN_GRACE_MINUTES * MINUTE) return { ran: false, reason: 'past' };
  const fn = process.env.MEETING_RUN_FUNCTION;
  if (!fn) return { ran: false, reason: 'meetings are not served' };
  const started = await startConversationMeeting(fn, r.channelArn, botIdFromArn(r.assistantArn));
  if (!started.ok || !isMeetingId(started.meetingId)) throw new Error(`the meeting was not started (${started.code ?? 'unknown'})`);
  const meetingArn = started.meetingConversationArn || r.channelArn;
  const record = await getChannelContext(r.channelArn, { consistent: true }).catch(() => null);
  const card = await meetingStartedCard(meetingArn, record);
  const speaker = await cardSpeaker(r.assistantArn, r.channelArn);
  // THE CARD A PERSON'S START POSTS, once for this request (its token), addressed to the conversation's people and emailed to them.
  const sent = await postMeetingCard({
    target: r.channelArn, token: `meeting-request-${r.requestId}`, name: card.template, speaker, values: card.values, email: true,
    content: (chat) => `@humans ${chat}`,
    metadata: (s) => ({
      ...meetingCardMetadata('meeting-started', started.meetingId as string, meetingArn),
      ...notifyDirective({ ...(s.subject ? { subject: s.subject } : {}), ...(s.body ? { body: s.body } : {}), conversationId: conversationKey(r.channelArn), link: 'meeting' }),
    }),
  });
  if (!sent) throw new Error('the meeting card was not posted');
  return { ran: true };
}
