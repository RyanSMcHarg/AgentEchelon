/**
 * The router's deadlines: where this classification's schedules live, and what a schedule does when it fires.
 *
 * A deadline is an Amazon EventBridge Scheduler schedule in the classification's own group that invokes this
 * router; where the stack declares no group, no deadline is scheduled.
 */
import { DEADLINE_METRIC_NAMESPACE, DEADLINE_SCHEDULE_FAILED_METRIC, createDeadlineSchedule, createTaskDeadlineSchedule, deadlineAt, deadlineWiringFromEnv, deleteTaskDeadlineSchedule, type DeadlineWiring } from '../event-deadlines.js';
import { declaredWorkflowOn, type EventWorkflow } from '../event-workflow.js';
import { type InvitationRecord } from '../invitations.js';
import { emitEmfMetric } from '../emf-metrics.js';
import { STATIC_CLASSIFICATION } from './router-env.js';
import { machinesForTask } from '../version-machines.js';
import { getTask } from '../task-store.js';
import { readChannelTags } from '../channel-classification.js';
import { type WorkflowEvent } from '../event-workflow.js';
import { childEndedOutcome, inertMention as workflowMention, WAIT_CAME } from '../event-workflow.js';
import { type TaskDeadlineFiring } from '../event-deadlines.js';
import { cancelForDeadline, readRunWait } from '../task-store.js';
import { settlementOutcome } from '../workflow-task.js';
import { claimEventStep } from '../task-store.js';
import type { EventContinuation } from '../say-through-router.js';
import { type RunWaitFiring, type TaskReminderFiring } from '../event-deadlines.js';
import { appInstanceArnOf, userArnFor } from '../person-arn.js';
import { CHILD_WAIT_PREFIX, FACT_WAIT_PREFIX, OPEN_WAIT_PREFIX } from '../held-run.js';
import { chimeClient, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveUserName } from './channel-lookup.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { roomRefusal } from './channel-lookup.js';
import { sayWorkflowSend } from './workflow-sends.js';
import { handleTaskNaming, handleEventContinuation } from './workflow-engine.js';
import { resolveChannelSize } from '../channel-size.js';
import { callHoldingFiringOf } from '../call-holdings.js';
import { verifiedJoiners } from '../event-workflow.js';
import { taskDeadlineFiringOf } from '../event-deadlines.js';
import { workflowTaskIds as workflowTasksOf, settleArchivedTasks } from '../task-store.js';
import { everyInvitation } from '../invitations.js';
import { deadlineCancelOf, deadlineFiringOf, deleteDeadlineSchedule, callHoldFiringOf, runWaitFiringOf, taskReminderFiringOf, meetingSummaryFiringOf, meetingRequestFiringOf, meetingWatchFiringOf, type DeadlineCancel, type DeadlineFiring } from '../event-deadlines.js';
import { handleMeetingRequestDue } from './meeting-answers.js';
import { INVITATIONS_TABLE } from './router-env.js';
import { invitationsDocOf, verifyInvitationEvent, invitationHeld } from './invitations.js';
import { askCallRevoke } from '../telephony/call-holding-requests.js';
import { runnerOf } from './workflow-runs.js';
import { runWorkflowFor } from './workflow-engine.js';
import { eventWorkflowOwner } from './workflow-runs.js';
import { handleCallHoldFired } from '../telephony/call-records.js';
import { handleMeetingWatchFired, handleMeetingSummaryFired } from './meetings.js';


/**
 * WHERE THIS CLASSIFICATION'S DEADLINE SCHEDULES LIVE (ADR-061 decision 1): its schedule group and scheduler role, from
 * the environment its stack sets, and the router's workflows function as the target (DESIGN-ROUTER-DECOMPOSITION section 5),
 * its ARN read from the conversation's own account and the function's name and region: the name the turn function is given
 * (`ROUTER_WORKFLOWS_FUNCTION`), else this function's own, since the workflows role alone may create a schedule. Null where
 * the stack declares none, and then no deadline is scheduled.
 */
export function deadlineWiringFor(channelArn: string): DeadlineWiring | null {
  const account = channelArn.split(':')[4] || '';
  const region = process.env.AWS_REGION || '';
  const name = (process.env.ROUTER_WORKFLOWS_FUNCTION || process.env.AWS_LAMBDA_FUNCTION_NAME || '').trim();
  return deadlineWiringFromEnv(account && region && name ? `arn:aws:lambda:${region}:${account}:function:${name}` : undefined);
}


/** How many times a deadline's create is tried in one call, and the first wait between tries (then four times longer). */
export const DEADLINE_CREATE_ATTEMPTS = 3;

export const DEADLINE_CREATE_BACKOFF_MS = 200;


/**
 * A DEADLINE THAT COULD NOT BE SCHEDULED, COUNTED (decision 1): an EMF line CloudWatch extracts with no call, the one
 * metric the classification's `EventDeadlineUnscheduledAlarm` watches. Nothing else records this failure: the schedule
 * that would have been the record does not exist.
 */
export function deadlineScheduleFailed(classification: string): void {
  emitEmfMetric({
    namespace: DEADLINE_METRIC_NAMESPACE,
    metrics: [{ name: DEADLINE_SCHEDULE_FAILED_METRIC, unit: 'Count' }],
    dimensionSets: [['Classification']],
    properties: { Classification: classification, [DEADLINE_SCHEDULE_FAILED_METRIC]: 1 },
  });
}


/**
 * SCHEDULE `invitation-unredeemed` FOR ONE INVITATION (decision 1): once, when the router handles its `invitation-sent`,
 * and only when the primary's served version declares a workflow on the deadline event for the invitation's type. The
 * deadline is the workflow's, brought forward to before the invitation expires. Never throws.
 *
 * A CREATE THAT FAILS IS RETRIED, then raised (decision 1, decided): up to `DEADLINE_CREATE_ATTEMPTS` attempts in this
 * same call, backing off between them, and where every one fails the router emits `DeadlineScheduleFailed`, which the
 * classification's alarm watches (`EventDeadlineUnscheduledAlarm`), so an operator learns that an invitation will not
 * be chased. Nothing sweeps for it and nothing polls.
 */
export async function scheduleInvitationDeadline(
  record: InvitationRecord,
  own: Record<string, EventWorkflow> | null | undefined,
  deps: {
    wiring?: DeadlineWiring | null; create?: typeof createDeadlineSchedule; now?: () => number;
    sleep?: (ms: number) => Promise<void>; metric?: (classification: string) => void;
  } = {},
): Promise<'scheduled' | 'exists' | 'no workflow' | 'no deadline' | 'not wired' | 'failed'> {
  const declared = declaredWorkflowOn(own, 'invitation-unredeemed');
  if (!declared || (declared.workflow.types?.length && !declared.workflow.types.includes(record.conversationType))) return 'no workflow';
  const after = declared.workflow.deadline?.afterMinutes;
  const at = typeof after === 'number' ? deadlineAt((deps.now ?? Date.now)(), after, record.expiresAt) : undefined;
  if (!at) return 'no deadline';
  const wiring = deps.wiring === undefined ? deadlineWiringFor(record.channelArn) : deps.wiring;
  if (!wiring) {
    console.warn('[Router][deadline] a workflow declares invitation-unredeemed and this classification has no schedule group; not scheduled', { classification: STATIC_CLASSIFICATION });
    return 'not wired';
  }
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError = '';
  let lastMessage = '';
  for (let attempt = 0; attempt < DEADLINE_CREATE_ATTEMPTS; attempt++) {
    if (attempt) await sleep(DEADLINE_CREATE_BACKOFF_MS * 4 ** (attempt - 1));
    try {
      const out = await (deps.create ?? createDeadlineSchedule)(wiring, { event: 'invitation-unredeemed', channelArn: record.channelArn, invitationId: record.invitationId }, at);
      console.log('[Router][deadline] invitation-unredeemed', { outcome: out, workflow: declared.name, channelArn: record.channelArn, attempts: attempt + 1 });
      return out === 'created' ? 'scheduled' : 'exists';
    } catch (err) {
      lastError = (err as Error)?.name || 'error';
      // The service's own reason (a role it cannot assume, a malformed expression), which names no person.
      lastMessage = String((err as Error)?.message ?? '').slice(0, 300);
    }
  }
  console.error('[Router][deadline] the invitation-unredeemed schedule could not be created; raised to the alarm', { channelArn: record.channelArn, err: lastError, reason: lastMessage, attempts: DEADLINE_CREATE_ATTEMPTS });
  (deps.metric ?? deadlineScheduleFailed)(STATIC_CLASSIFICATION);
  return 'failed';
}


/**
 * A DEADLINE FIRED (ADR-061 decision 1, "on fire, before any model call"). The schedule carries ids alone, and nothing
 * runs until the record that answers whether the deadline still matters says it does:
 *  - the conversation carries this router's classification and is not archived (an unreadable or deleted one refuses);
 *  - the invitation is one of this conversation's, at this classification, and still pending: unredeemed, unrevoked,
 *    unexpired (`pendingInvitation`);
 *  - the people it names are still members: the inviter, and the invitee the invitation added, read live as the room's
 *    primary;
 *  - the primary's served version still declares a workflow on the event, for the invitation's type.
 * A redeemed invitation, a revoked one, an archived room or an inviter who left produces nothing, and is logged by
 * reason and conversation, never by person.
 */
/**
 * SCHEDULE A TASK STEP'S DEADLINE (ADR-063 decision 4) on this classification's group, as an invitation's is, retried and
 * raised to the same alarm when every attempt fails. Never throws.
 */
export async function scheduleTaskDeadline(channelArn: string, taskId: string, deadlineAtSeconds: number): Promise<'scheduled' | 'exists' | 'not wired' | 'failed'> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring) {
    console.warn('[Router][deadline] a task step has a deadline and this classification has no schedule group; not scheduled', { classification: STATIC_CLASSIFICATION });
    return 'not wired';
  }
  for (let attempt = 0; attempt < DEADLINE_CREATE_ATTEMPTS; attempt++) {
    if (attempt) await new Promise<void>((r) => setTimeout(r, DEADLINE_CREATE_BACKOFF_MS * 4 ** (attempt - 1)));
    try {
      const out = await createTaskDeadlineSchedule(wiring, { kind: 'task', channelArn, taskId }, new Date(deadlineAtSeconds * 1000));
      return out === 'created' ? 'scheduled' : 'exists';
    } catch { /* tried again below, then raised */ }
  }
  console.error('[Router][deadline] a task step\'s deadline could not be scheduled; raised to the alarm', { channelArn });
  deadlineScheduleFailed(STATIC_CLASSIFICATION);
  return 'failed';
}


/** SCHEDULE A TASK'S nth REMINDER (WT21). A schedule that cannot be made is logged; the task keeps its row and its holder. */
export async function scheduleTaskReminder(channelArn: string, taskId: string, n: number, atSeconds: number): Promise<void> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring) return;
  await createTaskDeadlineSchedule(wiring, { kind: 'remind', channelArn, taskId, n }, new Date(atSeconds * 1000)).catch((err) => {
    console.warn('[Router][deadline] a task reminder could not be scheduled', { n, errName: (err as Error)?.name });
  });
}


/** DELETE A TASK'S DEADLINE SCHEDULE once the task settled (decision 4). A failure leaves its check on fire. Never throws. */
export async function deleteTaskDeadline(channelArn: string, taskId: string): Promise<void> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring) return;
  await deleteTaskDeadlineSchedule(wiring, channelArn, taskId).catch((err) => {
    console.warn('[Router][deadline] a task deadline could not be deleted; its check on fire still holds', { err: (err as Error)?.name });
  });
}

/**
 * A TASK'S REMINDER CAME DUE (ADR-067 WT21). Nothing is said unless the records say it still matters: the conversation is
 * this classification's and not archived, the task is open and still names its run and its reminders, and a person holds
 * it. Then they are told, privately, and emailed as a `task` notice, once per reminder (claimed), and the next reminder is
 * scheduled while the step's cap allows. It moves nothing.
 */
export async function handleTaskReminderFired(firing: TaskReminderFiring): Promise<{ ran: boolean; reason?: string }> {
  const closed = roomRefusal(await readChannelTags(chimeClient, firing.channelArn).catch(() => null));
  if (closed) return { ran: false, reason: closed };
  const task = await getTask(firing.taskId, firing.channelArn);
  const remind = task?.workflowRun?.remind;
  if (!task || !remind || settlementOutcome(task, machinesForTask(task))) return { ran: false, reason: 'the task is settled or names no reminders' };
  if (firing.n > remind.times) return { ran: false, reason: 'past the cap' };
  if (task.assigneeType !== 'user' || !task.assigneeId) return { ran: false, reason: 'no person holds it' };
  const app = appInstanceArnOf(task.channelArn) || '';
  const holder = userArnFor(app, task.assigneeId);
  const botArn = task.workflowRun!.botArn;
  // THE NEXT REMINDER IS KEPT whatever this one does, so one that cannot be said never ends the chain.
  const scheduleNext = async () => {
    if (firing.n < remind.times) await scheduleTaskReminder(task.channelArn, task.taskId, firing.n + 1, Math.floor(Date.now() / 1000) + remind.everyMinutes * 60);
  };
  // THE ASSISTANT IS RESOLVED BEFORE THE CLAIM, so one that may not say it here spends no reminder.
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') { await scheduleNext(); return { ran: false, reason: assistant.reason }; }
  if (!(await claimEventStep({ runKey: `remind#${task.taskId}`, channelArn: task.channelArn, step: String(firing.n), outcome: 'posted' }).catch(() => false))) {
    return { ran: false, reason: 'already said' };
  }
  const served = await servedWelcomeVersion(assistant.profile.name, task.channelArn).catch(() => undefined);
  const name = await resolveUserName(holder).then((x) => (x === 'there' ? '' : x)).catch(() => '');
  const said = await sayWorkflowSend({
    channelArn: task.channelArn, botArn, assistant: assistant.profile.name, workflow: task.workflowRun!.workflow,
    event: task.workflowRun!.event as WorkflowEvent, step: `${task.workflowRun!.step}:remind`, template: 'workflow-task-reminder',
    values: name ? { name: workflowMention(name) } : {}, to: [holder], runKey: task.workflowRun!.runKey, transitions: [],
    mentions: ['name'], variables: served?.version.variables, emailKind: 'task', process: task.workflowRun!.process,
  });
  await scheduleNext();
  return { ran: said };
}


/**
 * A RUN'S WAIT CAME DUE (ADR-067 WT20). Nothing runs until the records say it still matters: the conversation is this
 * classification's and not archived, and the wait's record, read through the task service, holds a continuation. The run
 * then goes on as `waited` through the continuation path every run takes, which checks its run key and claims the step's
 * continuation, so a redelivered firing continues nothing twice.
 */
export async function handleRunWaitFired(firing: RunWaitFiring): Promise<{ ran: boolean; reason?: string }> {
  const closed = roomRefusal(await readChannelTags(chimeClient, firing.channelArn).catch(() => null));
  if (closed) return { ran: false, reason: closed };
  const held = await readRunWait({ waitId: firing.taskId, channelArn: firing.channelArn });
  if (!held || held.channelArn !== firing.channelArn) return { ran: false, reason: 'the wait holds nothing' };
  // A WAIT ON THE OPENED CONVERSATION'S END THAT IS STILL HELD at its backstop was never told how that run ended: the opened
  // conversation has expired, so it goes on as timed out. One that was told continued under the step's claim already.
  const backstop = firing.taskId.startsWith(CHILD_WAIT_PREFIX);
  // AN OPEN STEP'S BACKSTOP (DESIGN-PROCESSES section 10) goes on as `timed-out`, its failure edge, where the creator never handed it back.
  // A JOIN'S DEADLINE goes on as `waited` naming no part, which the join reads as its deadline (`continueAfter`).
  // A WAIT ON A CONNECTOR FACT whose deadline came first goes on as `timed-out`, its failure edge; a fact that came first took the step's claim.
  if (firing.taskId.startsWith(OPEN_WAIT_PREFIX) || firing.taskId.startsWith(FACT_WAIT_PREFIX)) return handleEventContinuation({ ...(held as unknown as EventContinuation), outcome: 'timed-out' });
  return handleEventContinuation({ ...(held as unknown as EventContinuation), outcome: backstop ? childEndedOutcome('timed-out') : WAIT_CAME });
}


/**
 * A TASK STEP'S DEADLINE FIRED (ADR-063 decision 4). Nothing runs until the records say it still matters: the conversation
 * is this classification's and not archived, and the task, read through the task service, is still open and still names
 * a run. Then the task service cancels it with the deadline's ending and names the settlement, and the run continues on
 * `onDeadline`, else `onFailure`, when that naming arrives.
 */
export async function handleTaskDeadlineFired(firing: TaskDeadlineFiring): Promise<{ ran: boolean; reason?: string }> {
  const closed = roomRefusal(await readChannelTags(chimeClient, firing.channelArn).catch(() => null));
  if (closed) return { ran: false, reason: closed };
  const task = await getTask(firing.taskId, firing.channelArn);
  if (!task?.workflowRun) return { ran: false, reason: 'the task names no run' };
  // A TASK THAT SETTLED AND STILL HAS ITS DEADLINE LOST ITS NAMING (ADR-067 OPEN 10, WT15): the naming deletes the schedule
  // when it continues the run, so a schedule that fires on a settled task is the one record of a run that never went on.
  // It goes on now, as the naming would have taken it; the step's continuation claim takes it once, so a naming that did
  // arrive (and whose schedule delete failed) continues nothing twice. No sweep reads the table: the step's own one-shot
  // deadline is the reconciliation (tenet D6).
  if (settlementOutcome(task, machinesForTask(task))) {
    console.info('[Router][deadline] the task settled before its deadline; its run goes on if its naming was lost', { classification: STATIC_CLASSIFICATION });
    const reconciled = await handleTaskNaming({ kind: 'settled', channelArn: firing.channelArn, taskId: firing.taskId });
    return { ran: reconciled.ran, reason: reconciled.ran ? 'a lost naming was reconciled' : 'the task is settled' };
  }
  const { cancelled } = await cancelForDeadline({ taskId: firing.taskId, channelArn: firing.channelArn });
  return { ran: cancelled, ...(cancelled ? {} : { reason: 'the task service did not cancel it' }) };
}

export async function handleDeadlineFired(raw: unknown): Promise<{ ran: boolean; reason?: string }> {
  // A TASK STEP'S DEADLINE (ADR-063 decision 4) shares the router entry and the schedule group, by its own firing shape.
  const taskFiring = taskDeadlineFiringOf(raw);
  if (taskFiring) return handleTaskDeadlineFired(taskFiring);
  // A RUN'S WAIT CAME DUE (WT20): the run goes on from the continuation its wait holds, once under the step's claim.
  const waitFiring = runWaitFiringOf(raw);
  if (waitFiring) return handleRunWaitFired(waitFiring);
  // A TASK'S REMINDER (WT21), which moves nothing.
  const reminder = taskReminderFiringOf(raw);
  if (reminder) return handleTaskReminderFired(reminder);
  // A MEETING'S SUMMARY CAME DUE: its ended card is rewritten with its figures.
  const summary = meetingSummaryFiringOf(raw);
  if (summary) return handleMeetingSummaryFired(summary);
  // A RUNNING MEETING'S WATCH: it ends an unattended meeting, or one past its limit, and otherwise checks again.
  const watch = meetingWatchFiringOf(raw);
  if (watch) return handleMeetingWatchFired(watch);
  // AN ACCEPTED MEETING REQUEST'S TIME: the meeting opens in the conversation (`meeting-answers.ts`).
  const meetingRequest = meetingRequestFiringOf(raw);
  if (meetingRequest) return handleMeetingRequestDue(meetingRequest);
  // A CALL HOLDING'S BACKSTOP: the call's holdings end now, whether or not its end was seen.
  const hold = callHoldingFiringOf(raw);
  if (hold) {
    await askCallRevoke(hold.channelArn, hold.meetingId, 'deadline');
    return { ran: true };
  }
  // A CALLER HELD FOR AN AGENT: ended with the callback line where no agent's leg joined in time.
  const held = callHoldFiringOf(raw);
  if (held) return handleCallHoldFired(held);
  const refuse = (reason: string, expected = false) => {
    // AN INVITATION REDEEMED, REVOKED, EXPIRED OR GONE IS THE EXPECTED END OF A SCHEDULE: redemption and offboarding never
    // delete one, so it fires, finds nothing pending and deletes itself. That is logged at info; anything else at warn.
    (expected ? console.info : console.warn)('[Router][deadline] the deadline names nothing that still matters; nothing runs', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const firing: DeadlineFiring | null = deadlineFiringOf(raw);
  if (!firing) return refuse('malformed');
  const { channelArn, invitationId } = firing;
  const closed = roomRefusal(await readChannelTags(chimeClient, channelArn).catch(() => null));
  if (closed) return refuse(closed);
  const invitation = await verifyInvitationEvent(channelArn, invitationId);
  if ('refused' in invitation) return refuse(`the invitation is ${invitation.refused}`, !invitation.refused.startsWith('unreadable'));
  const { record } = invitation;
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][deadline]', { conversationType: record.conversationType });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn).catch(() => undefined);
  const declared = declaredWorkflowOn(served?.version.eventWorkflows, firing.event);
  if (!declared) return refuse('no workflow');
  const { name, workflow: wf } = declared;
  if (wf.types?.length && !wf.types.includes(record.conversationType)) return refuse('no workflow for this type');
  // THE PEOPLE IT NAMES ARE STILL MEMBERS, read live as the room's primary: an inviter who left is chased for nobody.
  const size = await resolveChannelSize(chimeClient, channelArn, owner.botArn);
  if (size.refused || size.unknown) return refuse('the conversation\'s members could not be read');
  const roster = (size.members ?? []).map((m) => ({ arn: m.arn, name: m.name, isBot: m.isBot }));
  if (verifiedJoiners([record.inviterArn, record.personArn], roster).length < 2) return refuse('a person it names is no longer a member');
  return runWorkflowFor(name, wf, {
    event: firing.event, channelArn, eventPerson: record.personArn, invitationId: record.invitationId, inviter: record.inviterArn, values: {},
  }, runnerOf(owner.botArn, assistant.profile.name, served),
  { ...invitationHeld(record), members: roster });
}


/**
 * DELETE THE DEADLINE SCHEDULES A RESOLVED THING NO LONGER NEEDS (ADR-061 decision 1, tenet D15): one invitation's, when
 * it is revoked, or every invitation's of a conversation, when it is archived. Redeeming an invitation and offboarding a
 * person name nothing here, by decision: their schedule fires, finds the invitation redeemed or gone, starts nothing, and
 * deletes itself (`handleDeadlineFired`).
 * Each is deleted by the name its ids derive, in this classification's own group, which is all its grant reaches. For a
 * whole conversation the invitations are read from the token store's sparse index, the one read this router holds
 * there, and only those at this classification are named. A schedule already gone is not an error.
 *
 * AN ARCHIVE IS SETTLED WHATEVER ELSE FAILS, and anything of it that failed throws once the rest is done, so the asynchronous
 * invoke is tried again: settling and deleting are each safe to repeat, and an open task is never left for its deadline.
 * One invitation's cancel never throws.
 */
export async function handleDeadlineCancel(
  raw: unknown,
  deps: {
    wiring?: DeadlineWiring | null; del?: typeof deleteDeadlineSchedule; list?: (channelArn: string) => Promise<InvitationRecord[]>;
    settle?: (channelArn: string) => Promise<string[] | null>;
  } = {},
): Promise<{ deleted: number; reason?: string }> {
  const cancel: DeadlineCancel | null = deadlineCancelOf(raw);
  if (!cancel) return { deleted: 0, reason: 'malformed' };
  const wiring = deps.wiring === undefined ? deadlineWiringFor(cancel.channelArn) : deps.wiring;
  if (!wiring) return { deleted: 0, reason: 'not wired' };
  let ids: string[];
  const unsettled: string[] = [];
  if (cancel.invitationId) ids = [cancel.invitationId];
  else {
    const list = deps.list ?? (async (channelArn: string) => {
      if (!INVITATIONS_TABLE) throw new Error('no token store is named');
      return everyInvitation(invitationsDocOf(), INVITATIONS_TABLE, channelArn);
    });
    const listed = await list(cancel.channelArn).catch(() => null);
    if (!listed) unsettled.push('the conversation\'s invitations could not be read');
    ids = (listed ?? []).filter((r) => r.classification === STATIC_CLASSIFICATION).map((r) => r.invitationId);
  }
  let deleted = 0;
  for (const id of ids) {
    const out = await (deps.del ?? deleteDeadlineSchedule)(wiring, 'invitation-unredeemed', cancel.channelArn, id).catch((err) => {
      console.warn('[Router][deadline] a schedule could not be deleted; its check on fire still holds', { err: (err as Error)?.name });
      return 'failed' as const;
    });
    if (out === 'deleted') deleted++;
  }
  // AN ARCHIVED CONVERSATION'S OPEN WORKFLOW TASKS ARE SETTLED (ADR-017): the task service cancels each, its ending the
  // archive's, and names the settlement, so the run waiting on it goes on as its failure would take it and deletes its
  // deadline as it does (`handleTaskNaming`). An incident's run ends, and the conversation that opened it is told. The service
  // reads the archive tag again before it settles anything; one it could not settle loses its deadline here, by name.
  if (!cancel.invitationId && (!deps.list || deps.settle)) {
    const settled = await (deps.settle ?? settleArchivedTasks)(cancel.channelArn).catch(() => null);
    if (!settled) {
      console.warn('[Router][deadline] the open workflow tasks of an archived conversation could not be settled; their deadlines are deleted, and the archive is tried again');
      unsettled.push('the archived conversation\'s open workflow tasks could not be settled');
      const open = await workflowTasksOf(cancel.channelArn).catch(() => []);
      for (const taskId of open) {
        const out = await deleteTaskDeadlineSchedule(wiring, cancel.channelArn, taskId).catch(() => 'failed' as const);
        if (out === 'deleted') deleted++;
      }
    }
  }
  console.log('[Router][deadline] cancelled', { deleted, named: ids.length, channelArn: cancel.channelArn });
  if (unsettled.length) throw new Error(unsettled.join('; '));
  return { deleted };
}
