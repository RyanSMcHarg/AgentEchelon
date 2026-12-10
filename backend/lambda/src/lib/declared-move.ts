/**
 * A STEP'S DECLARED MOVE AFTER ITS TURN ANSWERED (ADR-067 decision 2, G39): a task turn of a state that declares `auto` has
 * answered, and the task is still in that state, so the runtime takes the declared edge, once per entry (the move ends the
 * entry). One function, so the turn that answered in place (`assistant-async-processor.ts`) and the turn whose answer a
 * fan-out posted (`fan-out-settle.ts`) take the same move by the same rule.
 *
 * THE STEP'S REQUIRED TOOLS HOLD THE MOVE as they hold the model's own (ADR-064 decision 3): the declared edge is taken only
 * once every tool the state requires (`requiresTool`) returned success since the task entered it, read from the task's
 * record by the function `advance_task_state` reads (`requiredToolsNotRun`). Otherwise the task stays in the step and the
 * result names the refusal and the tools, for the turn to record and say.
 *
 * The write is the task store's own transition, conditional on the state it leaves, so a move already taken, by this
 * function or by the turn's own `advance_task_state`, is never taken twice.
 */
import { advanceTaskStateTo } from './task-store.js';
import { principalIdFromArn, requiredToolsNotRun, type Task } from './task-tracking.js';
import type { Machines } from './version-machines.js';

/** The edge the task's current state declares as its automatic move, if any. */
export function declaredAutoMoveOf(task: Pick<Task, 'taskType' | 'taskState'> | undefined, machines: Readonly<Machines> | undefined): string | undefined {
  return task?.taskType && task.taskState ? machines?.[task.taskType]?.states?.[task.taskState]?.auto : undefined;
}

/** What the declared move did: taken, not taken, or held by the step's required tools (`notRun` names them). */
export interface DeclaredMoveResult {
  to?: string;
  ok: boolean;
  refusal?: 'required_tool_not_run';
  state?: string;
  notRun?: string[];
}

/**
 * Take the state's declared move once its turn answered. Nothing is taken when the turn wrote no answer, on a duel side,
 * or on a requester's turn on a task another person holds, which takes only the requester's moves (WT114). A state whose
 * required tools have not all run since it was entered keeps the task, and says so (`refusal`).
 */
export async function takeDeclaredAutoMove(args: {
  task: Task | undefined;
  machines: Machines | undefined;
  botArn: string;
  answered: boolean;
  battle?: boolean;
  requesterTurn?: boolean;
}): Promise<DeclaredMoveResult> {
  const { task, machines } = args;
  const autoTo = declaredAutoMoveOf(task, machines);
  if (!task || !autoTo || !args.answered || args.battle || args.requesterTurn) return { ok: false };
  const state = task.taskState ?? '';
  const notRun = requiredToolsNotRun(task, state, machines?.[task.taskType ?? '']?.states?.[state]?.requiresTool);
  if (notRun.length) {
    console.log('[declared-move] the declared move is held: the step requires tools that have not run since it was entered', {
      taskId: task.taskId, state, to: autoTo, notRun,
    });
    return { to: autoTo, ok: false, refusal: 'required_tool_not_run', state, notRun };
  }
  const moved = await advanceTaskStateTo({
    task, toState: autoTo, by: 'system', reason: 'the state\'s declared automatic move, after its turn answered',
    machines, assistantId: principalIdFromArn(args.botArn),
  }).catch(() => ({ ok: false as const }));
  console.log('[declared-move] declared automatic move', { taskId: task.taskId, to: autoTo, ok: moved.ok });
  if (moved.ok) task.taskState = autoTo;
  return { to: autoTo, ok: moved.ok };
}
