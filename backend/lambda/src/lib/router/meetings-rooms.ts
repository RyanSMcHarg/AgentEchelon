/**
 * A meeting's rooms as the router reads them: the room a meeting conversation belongs to and where its run stands, the
 * people and transcript conversation a summary reads, a conversation's tags or that it is gone, and the schedules that
 * watch a running meeting and summarize an ended one.
 */
import { getTask } from '../task-store.js';
import { resolveChannelSize } from '../channel-size.js';
import { readChannelTags } from '../channel-classification.js';
import { eventRunKey, openedWorkflowOf, alongsideSteps } from '../event-workflow.js';
import { conversationDashboardLink } from './status-message.js';
import { runNaturalKey } from '../event-natural-key.js';
import { eventTaskId } from '../event-task.js';
import { createTaskDeadlineSchedule } from '../event-deadlines.js';
import { MEETING_SUMMARY_DELAY_SECONDS } from '../event-deadlines.js';
import { type ChannelContext } from '../channel-context-client.js';
import { appInstanceArnOf, personIdFromArn, userArnFor } from '../person-arn.js';
import { STATIC_CLASSIFICATION, chimeClient, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveUserName } from './channel-lookup.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { roomRefusal } from './channel-lookup.js';
import { deadlineWiringFor } from './deadlines.js';
import { deadlineScheduleFailed } from './deadlines.js';
import { standingOf } from './workflow-runs.js';
import { eventWorkflowOwner } from './workflow-runs.js';
import { alarmRefOf } from '../alarm-ref.js';


/**
 * WHERE THE RUN THAT OPENED A MEETING'S ROOM STANDS (an incident's runbook, `ops-room`), for the meeting's own card: its
 * current steps (`status`) and the steps still to come in order (`next_steps`), by their labels, from the run's own claims;
 * the person holding the task its end waits on (`lead`), what the run is about (`about`), and, where it is about a resource
 * or the room watches an alarm, the room as where its dashboard is (`dashboard_link`). Nothing where the room was opened by
 * no workflow, or its run has ended. Each item is the platform's own read: an item it cannot read is left out.
 */
export async function meetingRoomStanding(room: string, roomRecord: import('../channel-context-client.js').ChannelContext | null | undefined): Promise<Record<string, string>> {
  const type = roomRecord?.conversationType;
  if (!type) return {};
  const owner = await eventWorkflowOwner(room, '[Router][meeting]', { conversationType: type });
  if ('refused' in owner) return {};
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return {};
  const served = await servedWelcomeVersion(assistant.profile.name, room).catch(() => undefined);
  const opened = openedWorkflowOf(served?.version.eventWorkflows, type);
  const naturalKey = opened ? runNaturalKey('conversation-opened', room, {}) : undefined;
  if (!opened || !naturalKey) return {};
  const runKey = eventRunKey('conversation-opened', naturalKey, assistant.profile.name);
  const standing = await standingOf(opened.workflow, runKey, room);
  if (!standing || standing.ended || (!standing.current.length && !standing.next.length)) return {};
  // THE TASK THE RUN'S END WAITS ON: its worker leads it, and its run's values say what it is about.
  const held = alongsideSteps(opened.workflow)[0];
  const task = held ? await getTask(eventTaskId(runKey, held), room).catch(() => null) : null;
  const app = appInstanceArnOf(room);
  const lead = task?.workerType === 'user' && task.workerId && app
    ? await resolveUserName(userArnFor(app, task.workerId)).then((n) => (n === 'there' ? '' : n)).catch(() => '') : '';
  const values = task?.workflowRun?.values ?? {};
  // THE ALARM THE ROOM WATCHES, said by its name, whether the row holds its ARN or, written before the ARN, its bare name.
  const alarm = alarmRefOf(roomRecord?.watchedAlarm)?.name ?? '';
  const about = values.label || values.resource || alarm;
  // THE ROOM'S DASHBOARD VIEW, as the status message links it, where the room is about a resource or watches an alarm.
  const dashboard = values.resource || alarm ? conversationDashboardLink(room) : undefined;
  return {
    status: standing.current.join(', '), next_steps: standing.next.join(', '),
    ...(lead ? { lead } : {}), ...(about ? { about } : {}),
    ...(dashboard ? { dashboard_link: dashboard } : {}),
  };
}


/**
 * THE ROOM A MEETING'S CARDS ARE POSTED IN: the conversation the meeting's own conversation was started from, from that
 * conversation's server-side row (`meetingOf`), never from the event or a message; but only where it is this
 * classification's, by its immutable tag, and not archived. Otherwise the meeting's own conversation. Tags that cannot be
 * read throw, so the handoff is retried rather than carded where the room's members never see it.
 */
export async function meetingRoomOf(meetingArn: string, record: { meetingOf?: string } | null | undefined): Promise<string> {
  const parent = record?.meetingOf;
  if (!parent || parent === meetingArn) return meetingArn;
  const closed = roomRefusal(await readChannelTags(chimeClient, parent));
  if (closed) {
    console.warn('[Router][meeting] the room a meeting was started from is not posted to; its own conversation is', { reason: closed });
    return meetingArn;
  }
  return parent;
}


/**
 * SCHEDULE A RUNNING MEETING'S NEXT CHECK, once, on this classification's group, for the moment `at` (epoch ms), carrying
 * since when an earlier check found it unattended. Only where the Meetings stack's run and summary entries are wired. Never
 * throws: the service still ends a meeting nobody is connected to after five minutes.
 */
export async function scheduleMeetingWatch(channelArn: string, meetingId: string, at: number, aloneSince?: number): Promise<'scheduled' | 'exists' | 'not wired' | 'failed'> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring || !process.env.MEETING_RUN_FUNCTION || !process.env.MEETING_SUMMARY_FUNCTION) return 'not wired';
  // A schedule is set at least a minute ahead, as the scheduler takes one, and on a whole second, which names it.
  const when = Math.ceil(Math.max(at, Date.now() + 60_000) / 1000);
  try {
    const out = await createTaskDeadlineSchedule(wiring, {
      kind: 'meeting-watch', channelArn, meetingId, at: when, ...(aloneSince !== undefined ? { aloneSince } : {}),
    }, new Date(when * 1000));
    return out === 'created' ? 'scheduled' : 'exists';
  } catch (err) {
    console.warn('[Router][meeting] the meeting watch could not be scheduled', { errName: (err as Error)?.name });
    deadlineScheduleFailed(STATIC_CLASSIFICATION);
    return 'failed';
  }
}


/**
 * SCHEDULE A MEETING'S SUMMARY, once, on this classification's group, for when its last events are filed in both stores.
 * Only where the Meetings stack's summary entry is wired. Never throws: the ended card already says how long it ran.
 */
export async function scheduleMeetingSummary(channelArn: string, meetingId: string): Promise<'scheduled' | 'exists' | 'not wired' | 'failed'> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring || !process.env.MEETING_SUMMARY_FUNCTION) return 'not wired';
  try {
    const out = await createTaskDeadlineSchedule(wiring, { kind: 'meeting', channelArn, meetingId }, new Date(Date.now() + MEETING_SUMMARY_DELAY_SECONDS * 1000));
    return out === 'created' ? 'scheduled' : 'exists';
  } catch (err) {
    console.warn('[Router][meeting] the meeting summary could not be scheduled; the ended card keeps its length', { errName: (err as Error)?.name });
    return 'failed';
  }
}


/** A conversation the platform can no longer reach: deleted, or this assistant is no longer a member. */
export const CONVERSATION_GONE = Symbol('conversation-gone');

/** Errors Amazon Chime SDK answers for a conversation that is gone; any other failure is retried. */
const GONE_ERRORS = new Set(['ForbiddenException', 'NotFoundException']);


/**
 * A CONVERSATION'S TAGS, OR THAT IT IS GONE. Amazon Chime SDK answers Forbidden or NotFound for a deleted conversation, and
 * that answer does not change on a retry; every other failure (throttling, a service error) throws so the caller's invoke
 * is retried.
 */
export async function tagsUnlessGone(channelArn: string): Promise<Record<string, string | undefined> | typeof CONVERSATION_GONE> {
  try {
    return await readChannelTags(chimeClient, channelArn);
  } catch (err) {
    if (!GONE_ERRORS.has((err as { name?: string })?.name ?? '')) throw err;
    console.warn('[Router][meeting-summary] the conversation is gone; nothing is summarized into it', { errName: (err as { name?: string }).name, classification: STATIC_CLASSIFICATION });
    return CONVERSATION_GONE;
  }
}


/**
 * A MEETING CONVERSATION'S TRANSCRIPT CONVERSATION (DESIGN-ASSISTANT-MEETINGS C.9.1), where its last meeting was recorded:
 * the one its server-side row names, claimed by the classification's creator before the first line was posted in it. ''
 * where there is none, so no link is offered and no summary turn runs.
 */
export function transcriptConversationOf(
  record: { transcriptConversation?: string; lastMeeting?: { transcription?: { everRecorded?: boolean } } } | null | undefined,
): string {
  return record?.lastMeeting?.transcription?.everRecorded === true && typeof record.transcriptConversation === 'string' ? record.transcriptConversation : '';
}


/**
 * A RUN OR SUMMARY ENTRY'S CODE FOR A READ OR A WRITE THAT FAILED, never a fact about the meeting: the entry failed outright,
 * a store or a tag could not be read, or the call faulted. The caller throws on one, so its asynchronous invoke is retried.
 */
const TRANSIENT_ENTRY_CODES: ReadonlySet<string> = new Set(['ENTRY_FAILED', 'UNAVAILABLE', 'INTERNAL', 'CLASSIFICATION_UNREADABLE']);

export const isTransientEntryCode = (code: unknown): boolean => typeof code === 'string' && TRANSIENT_ENTRY_CODES.has(code);


/** A conversation's people, each AppInstanceUser id and the name the room shows them under, read live as `bearer`; null where unread. */
export async function conversationPeople(channelArn: string, bearer: string): Promise<Map<string, string> | null> {
  const size = await resolveChannelSize(chimeClient, channelArn, bearer).catch(() => null);
  if (!size || size.unknown || size.refused) return null;
  const out = new Map<string, string>();
  for (const m of size.members ?? []) {
    const id = m.isBot ? null : personIdFromArn(m.arn);
    if (id) out.set(id, m.name ?? '');
  }
  return out;
}
