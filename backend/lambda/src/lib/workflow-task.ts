/**
 * THE DECISIONS ABOUT A TASK A WORKFLOW ASSIGNED, AND ABOUT WORK AN IDLE ASSISTANT TAKES UP (ADR-063).
 *
 * Pure: every function here reads a task row and the machines and decides, and nothing here reads or writes a table. The
 * task service makes the writes (`task-service.ts`), the router acts on what it names (`router-agent-handler.ts`), and
 * the turn's exit asks which work is next (`turn-handover.ts`), each through these functions, so the rules live once.
 *
 * What it guarantees:
 *  - HOW A TASK ENDED IS READ FROM ITS ROW (`settlementOutcome`): its terminal state and that state's declared kind, or a
 *    deadline's cancel, never anything anybody wrote.
 *  - A CARD PRESS MOVES ONLY WHAT IT WAS DRAWN FOR (`assigneeAdvanceRefusal`): the caller is the task's current assignee,
 *    the task is still live and still in the state the card showed, and the choice is one that state declares.
 *  - READY, BLOCKED AND WAITING ARE DATA (`pickupReadiness`, decision 5): the state's declarations (`awaits`, `rests`,
 *    `action`, `transitions`) and the row's lifecycle, claims and turn count. No phrase is recognized (tenet D11).
 *  - ONE TOTAL ORDER (`orderForPickup`): priority, then age, then id.
 */
import { createHash } from 'crypto';
import { documentsOf } from './task-documents.js';
import { actionRunKey, awaitedPartyOf, entrySequenceOf, terminalKindOf, type TaskStateMachine } from './task-state-machines.js';
import type { Task, TaskPriority } from './task-tracking.js';
import { isPrivateVisibility } from './task-visibility.js';

/** The `error` a task's deadline writes when it cancels the task (decision 4), which the settlement reads back. */
export const TASK_DEADLINE_ENDING = 'deadline';
/** The `error` archiving a conversation writes when it settles the conversation's open workflow tasks (ADR-017). */
export const TASK_ARCHIVE_ENDING = 'archived';
/** The `error` a run's end writes on the open tasks it cancels, where a task's settlement ended the run mid-way (`endsRun`). */
export const TASK_RUN_ENDED_ENDING = 'run-ended';

/** The lifecycle statuses an ended task carries. */
const ENDED_STATUSES = new Set(['completed', 'failed', 'cancelled']);
/** The lifecycle statuses a task an assistant may take up carries. */
const LIVE_STATUSES = new Set(['pending', 'in_progress']);

/**
 * HOW A TASK ENDED, as the outcome its run continues on (decision 3), or undefined while it is still open. A deadline's
 * cancel is `task:deadline`; a terminal state is `task:<its kind>:<its name>`; any other ending (an operator's cancel, a
 * stop, a failure) is `task:failure:<the state it rested in>`.
 */
export function settlementOutcome(task: Pick<Task, 'taskType' | 'taskState' | 'status' | 'error'>, machines: Record<string, TaskStateMachine>): string | undefined {
  if (!task.taskType || !task.taskState) return undefined;
  if (task.status === 'cancelled' && task.error === TASK_DEADLINE_ENDING) return 'task:deadline';
  const kind = terminalKindOf(task.taskType, task.taskState, machines);
  if (kind) return `task:${kind}:${task.taskState}`;
  return ENDED_STATUSES.has(task.status) ? `task:failure:${task.taskState}` : undefined;
}

/**
 * THE PRESS A `task-pressed` WORKFLOW RUNS ON, or undefined: the task's last entry is the move into the state it is in now, and it
 * names the person who pressed it (`pressedBy`, which the task service's press path alone writes) and no connector fact. A fact's
 * move, a deadline's, an assistant's or the runtime's is no press, so what a vendor already did is never sent back to it. The press is
 * the machine and state it entered (`<machine>:<state>`, how a workflow names it), and which entry of that state it is.
 */
export function pressOf(task: Pick<Task, 'taskId' | 'taskType' | 'taskState' | 'stateHistory'>): { presses: string; taskId: string; n: number; by: string } | undefined {
  const state = task.taskState;
  if (!state || !task.taskType) return undefined;
  const history = task.stateHistory ?? [];
  const last = history[history.length - 1];
  if (!last || last.to !== state || last.fact !== undefined || typeof last.pressedBy !== 'string' || !last.pressedBy) return undefined;
  return { presses: `${task.taskType}:${state}`, taskId: task.taskId, n: entrySequenceOf(history, state), by: last.pressedBy };
}

/**
 * WHETHER A PRESS'S RUN IS PRIVATE: as its task is (ADR-067 decision 8), except a PINNED task, which is decided in the band at the top
 * of its conversation that everyone in it sees (an incident's owner card), so what its press starts is the room's, and a send to the
 * vendor it declares is not withheld as a private request's would be.
 */
export function pressIsPrivate(task: Pick<Task, 'visibility' | 'workflowRun'>): boolean {
  return isPrivateVisibility(task.visibility) && !task.workflowRun?.pinned;
}

/** What a task card carries on a message's Metadata (decision 2): ids and declared names only, never words. */
export interface TaskCard {
  id: string;
  state: string;
  choices: string[];
  /** A form's fields (WT50), shown on the card and answered with its success choice. */
  fields?: import('./task-step.js').FormField[];
  /** Epoch seconds: the card offers nothing after it. */
  expiresAt?: number;
  /** It approves a document with versions: the card reads them, offers to attach an edited one, and names the one it approves. */
  documents?: true;
  /** Its choices are offered at the top of the conversation, not on its message. */
  pinned?: true;
}

/** The card for a task whose current state declares choices, or undefined. */
export function taskCardOf(task: Pick<Task, 'taskId' | 'taskType' | 'taskState' | 'workflowRun'>, machines: Record<string, TaskStateMachine>): TaskCard | undefined {
  const def = task.taskType && task.taskState ? machines[task.taskType]?.states[task.taskState] : undefined;
  if (!def?.choices?.length || !task.taskState) return undefined;
  return {
    id: task.taskId, state: task.taskState, choices: [...def.choices],
    ...(task.workflowRun?.fields?.length ? { fields: task.workflowRun.fields } : {}),
    ...(typeof task.workflowRun?.deadlineAt === 'number' ? { expiresAt: task.workflowRun.deadlineAt } : {}),
    ...(documentsOf(task).length ? { documents: true as const } : {}),
    ...(task.workflowRun?.pinned ? { pinned: true as const } : {}),
  };
}

/** Why a card press is refused, as the route answers it, or undefined when it may be taken. */
export type AssigneeAdvanceRefusal = 'NOT_FOUND' | 'NOT_ASSIGNEE' | 'SETTLED' | 'STATE_MOVED' | 'NOT_A_CHOICE' | 'DOCUMENT_MOVED' | 'DOCUMENT_REQUIRED';

/**
 * WHETHER THE CALLER MAY TAKE A CHOICE ON THIS TASK'S CARD (decision 2, the FR17 submission advance). Only the task's
 * current assignee, and only a person (an assistant advances through its own turn); only a live task still in the state
 * the card was drawn for; only a choice that state declares. The edge's own conditions are then checked by the advance
 * itself (`authorizeTransition`).
 */
export function assigneeAdvanceRefusal(
  task: Pick<Task, 'taskType' | 'taskState' | 'status' | 'assigneeId' | 'assigneeType' | 'workflowRun'> | null,
  machines: Record<string, TaskStateMachine>,
  press: {
    callerPersonId: string; state: string; choice: string;
    /** The participant roles the caller holds in the task's conversation, read from its record by the caller's route. */
    callerRoles?: readonly string[];
  },
): AssigneeAdvanceRefusal | undefined {
  if (!task?.taskType || !task.taskState) return 'NOT_FOUND';
  // A DECIDER (`decidedBy` on the step) holds a role the step names, by the conversation's record of who holds it.
  const decider = !!press.callerPersonId && (task.workflowRun?.decidedBy ?? []).some((r) => (press.callerRoles ?? []).includes(r));
  // A FINISHED TASK IS REOPENED ONLY BY A DECIDER, into a state its ending declares (`reopens`), from the state the card showed.
  const ending = machines[task.taskType]?.states[task.taskState];
  if (ending && !ending.transitions.length && (ending.reopens ?? []).includes(press.choice) && task.workflowRun?.decidedBy?.length) {
    if (!decider) return 'NOT_ASSIGNEE';
    return task.taskState === press.state ? undefined : 'STATE_MOVED';
  }
  // A SETTLED TASK IS SAID TO BE SETTLED, whoever presses: once it ends it is handed back to its assistant, so the person
  // who pressed a second time is no longer its assignee, and "not yours" would be the wrong reason.
  if (!LIVE_STATUSES.has(task.status) || !machines[task.taskType]?.states[task.taskState]?.transitions.length) return 'SETTLED';
  const assignee = !!press.callerPersonId && task.assigneeType === 'user' && task.assigneeId === press.callerPersonId;
  if (!assignee && !decider) return 'NOT_ASSIGNEE';
  if (task.taskState !== press.state) return 'STATE_MOVED';
  const choices = machines[task.taskType]?.states[task.taskState]?.choices ?? [];
  return choices.includes(press.choice) ? undefined : 'NOT_A_CHOICE';
}

/** Why an assistant does not take a task up now (decision 5): the task is blocked, or its state requires waiting. */
export type PickupHold =
  | 'not-assigned' | 'not-live' | 'no-machine'
  // Requires waiting.
  | 'terminal' | 'awaits-another' | 'rests'
  // Blocked.
  | 'runs-an-action' | 'taken-up' | 'worked-this-entry' | 'delivered-this-entry';

/** The claim a pickup takes on the task row, once per entry into a state: `pickup:<state>`, keyed further by entry. */
export const pickupClaimState = (state: string): string => `pickup:${state}`;

/**
 * WHETHER AN ASSISTANT TAKES THIS TASK UP NOW (decision 5), read from the machine and the row alone. Ready when the
 * assistant is the assignee and nothing holds it: its state is not terminal, awaits nobody (or the worker, who is this
 * assistant), does not rest and runs no declared action; its lifecycle is live; and this entry of the state was neither
 * taken up already, nor worked by a turn that did not move it, nor delivered from: a document handed over from this
 * entry, whether attached or posted inline, is the step's work done, so no turn writes it again (ADR-064 decision B).
 */
export function pickupReadiness(
  task: Pick<Task, 'taskType' | 'taskState' | 'status' | 'assigneeId' | 'assigneeType' | 'workerId' | 'workerType' | 'actionRuns' | 'stateHistory' | 'turnsInState' | 'deliveries'>,
  machines: Record<string, TaskStateMachine>,
  assistantId: string,
): { ready: true } | { ready: false; hold: PickupHold } {
  const hold = (h: PickupHold) => ({ ready: false as const, hold: h });
  if (!assistantId || task.assigneeType !== 'assistant' || task.assigneeId !== assistantId) return hold('not-assigned');
  if (!LIVE_STATUSES.has(task.status)) return hold('not-live');
  const def = task.taskType && task.taskState ? machines[task.taskType]?.states[task.taskState] : undefined;
  if (!def || !task.taskState) return hold('no-machine');
  if (!def.transitions.length) return hold('terminal');
  const awaited = awaitedPartyOf(def);
  if (awaited && !(awaited.party === 'worker' && task.workerType === 'assistant' && task.workerId === assistantId)) return hold('awaits-another');
  if (def.rests) return hold('rests');
  const entry = entrySequenceOf(task.stateHistory, task.taskState);
  // A STATE THE PLATFORM RUNS IS TAKEN UP ONLY TO RUN IT (FR29): a task opened in such a state (a workflow's required refresh)
  // has had no turn to run it, so the pickup's turn does, first, under its own once-per-entry claim. Once its action has
  // run for this entry, the state is the platform's, and nobody takes it up again.
  if (def.action && (task.actionRuns ?? []).includes(actionRunKey(task.taskState, entry))) return hold('runs-an-action');
  if ((task.actionRuns ?? []).includes(`${pickupClaimState(task.taskState)}#${entry}`)) return hold('taken-up');
  if ((task.turnsInState ?? 0) > 0) return hold('worked-this-entry');
  if (deliveredThisEntry(task, task.taskState)) return hold('delivered-this-entry');
  return { ready: true };
}

/**
 * WHETHER A DOCUMENT WAS HANDED OVER FROM THE CURRENT ENTRY OF A STATE: a delivery recorded from the state at or after
 * the task last entered it (`stateHistory`), or any from it when the task was opened there and never re-entered it.
 */
export function deliveredThisEntry(task: Pick<Task, 'stateHistory' | 'deliveries'>, state: string): boolean {
  const entries = (task.stateHistory ?? []).filter((e) => e && e.to === state);
  const enteredAt = entries.length ? String(entries[entries.length - 1].at ?? '') : '';
  return (task.deliveries ?? []).some((d) => d.fromState === state && String(d.at ?? '') >= enteredAt);
}

const PRIORITY_RANK: Record<TaskPriority, number> = { high: 0, normal: 1, low: 2 };

/** The order an idle assistant takes its ready tasks in (decision 5): high, normal, low; then the oldest; then by id. */
export function orderForPickup<T extends Pick<Task, 'priority' | 'createdAt' | 'taskId'>>(tasks: readonly T[]): T[] {
  return [...tasks].sort((a, b) => (PRIORITY_RANK[a.priority ?? 'normal'] - PRIORITY_RANK[b.priority ?? 'normal'])
    || String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? ''))
    || a.taskId.localeCompare(b.taskId));
}

/** Whose budget a pickup turn spends (decision I3): the owner's for a queued request they asked for, the global budget otherwise. */
export function pickupBudget(task: Pick<Task, 'taskType' | 'ownerPersonId'>): { owner: string } | 'machineWritten' {
  return task.taskType === 'queued_request' && task.ownerPersonId ? { owner: task.ownerPersonId } : 'machineWritten';
}

/**
 * THE CORRELATION A PICKUP TURN RUNS UNDER: one per task, state and entry, so two namings of the same ready step collapse
 * into one turn at the processor's dedup claim, and the lock handed to it names exactly that turn.
 */
export function pickupCorrelationId(task: Pick<Task, 'taskId' | 'taskState' | 'stateHistory'>): string {
  const entry = entrySequenceOf(task.stateHistory, task.taskState ?? '');
  return `pickup-${createHash('sha256').update(`${task.taskId}#${task.taskState ?? ''}#${entry}`).digest('hex').slice(0, 32)}`;
}

/** What the processor's exit hands the router when it gives the lock to a pickup turn (decision 5). Ids only. */
export interface TaskPickupRequest { channelArn: string; botArn: string; taskId: string; correlationId: string }

/**
 * WHETHER A TASK IS A REQUEST AWAITING ITS INTENT'S RUN: it holds the person's message and the intent it was classified
 * with, has no run, and is either a queued request its sender accepted (G9) or a request a task's turn opened mid-task
 * under that intent (G15).
 */
export function requestAwaitingRun(task: Pick<Task, 'taskType' | 'taskState' | 'openingIntent' | 'userMessageId' | 'workflowRun' | 'awaitsIntentRun'>): boolean {
  if (!task.openingIntent || !task.userMessageId || task.workflowRun) return false;
  // ONLY ONE ITS SENDER ACCEPTED: a request they dropped, or one still proposed, starts nothing.
  if (task.taskType === 'queued_request') return task.taskState === 'accepted';
  return task.awaitsIntentRun === true && task.taskType === task.openingIntent;
}

/**
 * WHERE A TASK STATE'S NOTICE IS SAID (ADR-067 WT23; SPEC-PROCESSES P8): a task that belongs to a run is told under that run,
 * its workflow, its run key, the step that opened the task, the run's edition and its process, so every message a process's run says is
 * a message of a run that ends. The notice's claim, once per entry of the state, is kept on a key of its own (`claimKey`),
 * which is never a run. A task with no run is told under its own type and its claim key, and carries no process.
 */
export function stateNoticeRun(task: Pick<Task, 'taskId' | 'taskType' | 'workflowRun'>, state: string): {
  claimKey: string; workflow: string; runKey: string; step: string; process?: NonNullable<Task['workflowRun']>['process'];
  edition?: { originConfigId?: string; workflowHash?: string; trigger?: NonNullable<Task['workflowRun']>['trigger'] };
} {
  const claimKey = `notice#${task.taskId}`;
  const run = task.workflowRun;
  if (!run) return { claimKey, workflow: task.taskType ?? '', runKey: claimKey, step: `notice:${state}` };
  const edition = {
    ...(run.origin ? { originConfigId: run.origin.configId } : {}), ...(run.workflowHash ? { workflowHash: run.workflowHash } : {}), ...(run.trigger ? { trigger: run.trigger } : {}),
  };
  return {
    claimKey, workflow: run.workflow, runKey: run.runKey, step: run.step,
    ...(run.process ? { process: run.process } : {}), ...(Object.keys(edition).length ? { edition } : {}),
  };
}
