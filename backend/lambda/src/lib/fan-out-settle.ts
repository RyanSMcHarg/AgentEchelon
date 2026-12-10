/**
 * A FAN-OUT'S TURN LOCK IS SETTLED BY THE PATH EVERY TURN'S IS (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.1, ADR-033).
 *
 * The turn that fanned out kept its lock: the fan-out is the turn. Once the coordinator has posted the consolidated
 * reply, or recovery the fail-soft one, it asks the classification's processor to settle that lock with
 * `settleTurnLockAtExit`, the function every turn's `finally` calls, so a queued message, a follow-up triage and the
 * assistant's own pickup are handled the same way after a fan-out as after any long turn.
 *
 * ONLY A FINISHED FAN-OUT IS SETTLED. The record is read on the assistant's session and must be terminal and name the
 * same conversation and bot, so the event cannot release a lock a running fan-out holds.
 *
 * THE TASK STEP IT ANSWERED MOVES ON FIRST, as it would have had the turn answered in place (DESIGN-MULTI-AGENT-STRANDS-RUNTIME
 * section 6.5): a COMPLETED fan-out takes the step's declared move (`takeDeclaredAutoMove`, the turn's own function), and a
 * RECOVERED one takes the failed turn's path (`failTaskOfTurn`). Claimed once on the record (`claimTaskSettle`), so a settle
 * delivered twice moves the task once, and only while the task is still on the entry of the step the fan-out delegated from
 * (`FanOutTaskStep.entry`): a fan-out of an earlier entry of a step the task has since left and re-entered posts its answer and
 * neither records nor moves anything. Before the lock is settled, so the pickup that follows finds the task resting rather than ready.
 *
 * A STEP THAT REQUIRES THE FAN-OUT (`requiresTool: ['delegate_subtasks']`) HAS ITS RECORD: the turn recorded the dispatch on the
 * task when it handed off, and a COMPLETED fan-out of that entry is the same fact, so where the row does not hold it yet (the
 * handoff's write did not land) the settle records it, once per entry (`recordToolRun`), before the declared move reads it. The
 * move is then held by the step's required tools exactly as a turn's is (`takeDeclaredAutoMove`).
 */
import { readFanOut, isTerminalFanOutState, claimTaskSettle, type FanOutRecord } from './fan-out-state.js';
import { settleTurnLockAtExit } from './turn-handover.js';
import { takeDeclaredAutoMove } from './declared-move.js';
import { failTaskOfTurn } from './async-processor-core.js';
import { getTask, recordToolRun } from './task-store.js';
import { DELEGATE_SUBTASKS_TOOL_NAME } from './fan-out-delegation.js';
import { resolveTaskMachines } from './version-machines.js';
import { entrySequenceOf } from './task-state-machines.js';
import { requiredToolsNotRun } from './task-tracking.js';

type Doc = { send: (cmd: any) => Promise<any> };

export interface TaskOutcomeDeps {
  claim?: typeof claimTaskSettle;
  readTask?: typeof getTask;
  machines?: typeof resolveTaskMachines;
  move?: typeof takeDeclaredAutoMove;
  fail?: typeof failTaskOfTurn;
  record?: typeof recordToolRun;
}

export interface FanOutSettleEvent {
  fanOutSettle: { fanOutId: string };
  correlationId: string;
  channelArn: string;
  botArn: string;
}

export function isFanOutSettleEvent(e: unknown): e is FanOutSettleEvent {
  const v = e as Partial<FanOutSettleEvent> | null;
  return !!v && typeof v === 'object' && !!v.fanOutSettle && typeof v.fanOutSettle.fanOutId === 'string';
}

export async function settleFanOutTurn(
  event: FanOutSettleEvent,
  deps: { doc: Doc; table?: string; settle?: typeof settleTurnLockAtExit; task?: TaskOutcomeDeps },
): Promise<'settled' | 'refused'> {
  const table = deps.table ?? process.env.FAN_OUT_TABLE ?? '';
  const fanOutId = event.fanOutSettle.fanOutId;
  const record = table ? await readFanOut(deps.doc, table, fanOutId) : null;
  if (!record || !isTerminalFanOutState(record.state) || fanOutId !== event.correlationId
    || record.channelArn !== event.channelArn || record.botArn !== event.botArn) {
    console.error('[fan-out][SecurityEvent] a settle that names no finished fan-out of this conversation was refused', {
      fanOutId, state: record?.state, sameConversation: record?.channelArn === event.channelArn,
    });
    return 'refused';
  }
  // The log names ids only; the task's id is read out first so nothing of the task itself sits in a log call.
  const taskId = record.task?.taskId;
  await takeTaskOutcome(record, deps.doc, table, deps.task ?? {}).catch((err) => console.error('[fan-out] the task step the fan-out answered could not be moved on', {
    fanOutId, taskId, err: (err as Error)?.name,
  }));
  await (deps.settle ?? settleTurnLockAtExit)({
    admitted: true,
    redispatchedPass: false,
    channelArn: record.channelArn,
    botArn: record.botArn,
    correlationId: record.fanOutId,
    classification: record.classification,
  });
  console.log('[fan-out] the fan-out\'s turn lock was settled', { fanOutId, state: record.state });
  return 'settled';
}

/**
 * The task step's outcome for a finished fan-out: none for a plain turn, the declared move for a COMPLETED one, the failed
 * turn's path for a RECOVERED one. Returns what was taken, for the log and the tests.
 */
export async function takeTaskOutcome(
  record: FanOutRecord, doc: Doc, table: string, deps: TaskOutcomeDeps = {},
): Promise<'none' | 'moved' | 'not-moved' | 'failed' | 'already-taken' | 'step-left'> {
  const step = record.task;
  if (!step || !isTerminalFanOutState(record.state)) return 'none';
  if (!(await (deps.claim ?? claimTaskSettle)(doc, table, record.fanOutId))) return 'already-taken';
  const task = await (deps.readTask ?? getTask)(step.taskId, record.channelArn);
  // ONLY WHILE THE TASK IS STILL WHERE THE FAN-OUT LEFT IT: a person or a card that moved it since decided its next step. The same
  // entry of the step, where the record carries it: a fan-out of an earlier entry answers in the conversation and moves nothing of
  // an entry it was not dispatched from.
  if (!task || task.taskType !== step.taskType || task.taskState !== step.state) return 'step-left';
  if (step.entry !== undefined && entrySequenceOf(task.stateHistory, step.state) !== step.entry) return 'step-left';
  if (record.state === 'RECOVERED') {
    await (deps.fail ?? failTaskOfTurn)(step.taskId, record.channelArn, new Error(`the fan-out did not finish: ${record.recoveredBecause ?? 'recovered'}`));
    return 'failed';
  }
  const machines = await (deps.machines ?? resolveTaskMachines)(task, { profileName: record.assistant });
  // THE DISPATCH RECORDED IT where the row already holds it for this entry (the turn's handoff), so it is written again only where
  // that write did not land.
  const required = machines[step.taskType]?.states?.[step.state]?.requiresTool;
  if (required?.includes(DELEGATE_SUBTASKS_TOOL_NAME) && requiredToolsNotRun(task, step.state, [DELEGATE_SUBTASKS_TOOL_NAME]).length) {
    await (deps.record ?? recordToolRun)(task, step.state, DELEGATE_SUBTASKS_TOOL_NAME)
      .catch((err) => console.warn('[fan-out] the required fan-out of the step was not recorded', { fanOutId: record.fanOutId, err: (err as Error)?.name }));
  }
  const moved = await (deps.move ?? takeDeclaredAutoMove)({
    task, machines, botArn: record.botArn, answered: true, ...(step.requesterTurn ? { requesterTurn: true } : {}),
  });
  console.log('[fan-out] the task step the fan-out answered', { fanOutId: record.fanOutId, taskId: step.taskId, to: moved.to, ok: moved.ok });
  return moved.ok ? 'moved' : 'not-moved';
}
