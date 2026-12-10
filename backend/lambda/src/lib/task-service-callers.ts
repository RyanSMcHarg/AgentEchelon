/**
 * WHO MAY ASK A CLASSIFICATION'S TASK SERVICE FOR WHAT, BY THE QUALIFIER IT IS GRANTED (tenet P4, D3).
 *
 * The task service takes `{ op, input }` from four kinds of caller, and Lambda names the qualifier an invoke came through in
 * `context.invokedFunctionArn`, so the qualifier is how the service knows which kind asked:
 *
 *  - the classification's ROUTER, through the `router` alias, which only the router's handler role is granted by its qualified
 *    ARN. The router runs every workflow, so the ops that write a run's state and its archive facts are served through this
 *    alias alone (`ROUTER_ONLY_TASK_OPS`), and the router may ask every turn op through it.
 *  - the OPERATOR PLANE (`admin-tasks.ts`), through the `operator` alias, granted to the admin tasks route alone. It serves the
 *    operator's reads and cancels (`OPERATOR_TASK_OPS`) and nothing else, and those writes are served through no other qualifier.
 *  - the turn's PROCESSOR and the fan-out runtime on the assistant's acting session, the person routes (`user-tasks-api.ts`) and
 *    the channel flow's task answers, through the unqualified function. They are served every other op.
 *  - any other qualifier serves nothing.
 *
 * A run's end is the one archive fact two kinds write: the router ends every run, and the processor ends the run an asked turn
 * is (WT118). Through the unqualified function a run's end is served for an intent run's key alone (`intent#…`), the only run
 * a turn ends; a workflow run's end is the router's.
 *
 * Shared by the stack, which creates the aliases and grants them, by the callers, which invoke them, and by the service, which
 * reads them. The same mechanism as `call-record-callers.ts` and `creator-callers.ts`.
 */
import { invokedAliasOf } from './profile-direct-callers.js';

/** The task service's alias the router asks through, and the only one that serves a run's state and its start fact. */
export const TASK_SERVICE_ROUTER_ALIAS = 'router';

/** The task service's alias the operator plane asks through, and the only one that serves an operator's cancel or reassignment. */
export const TASK_SERVICE_OPERATOR_ALIAS = 'operator';

/** Every alias the task service carries, each denied to a principal granted the service by a name pattern. */
export const TASK_SERVICE_ALIASES: readonly string[] = [TASK_SERVICE_ROUTER_ALIAS, TASK_SERVICE_OPERATOR_ALIAS];

/**
 * The ops only the router asks: a workflow run's claims, waits, greetings and start fact, the tasks a run opens, reopens, hands
 * on or ends, and the person's own work the router reads before it routes. Each is served through the `router` alias alone.
 */
export const ROUTER_ONLY_TASK_OPS: readonly string[] = [
  'ownerChannelTasks', 'activeTaskByType', 'stoppableTasks', 'applyUserResponse', 'cancelStoppedTasks', 'endDuelTasks',
  'claimEventRun', 'recordEventGreeting', 'openWorkflowTask', 'cancelForDeadline', 'takeReopenedTask', 'attachRequestRun',
  'requesterMovableTask', 'holdRunWait', 'arriveAtStages', 'readRunWait', 'releaseFactWait', 'recordRunStarted', 'claimPickup',
  'openTasksOpenedFrom', 'settleArchivedTasks', 'endRunTasks', 'advanceByFact', 'handRoleTasks', 'readEventSteps',
  'releaseApproval', 'adminListTasks',
];

/**
 * The ops the operator plane asks. The writes among them (a cancel, a run's cancel, an owner's reassignment) and the reads that
 * span a person's work across conversations are served through the `operator` alias alone; `adminListTasks`, one conversation's
 * tasks, is the router's too.
 */
export const OPERATOR_TASK_OPS: readonly string[] = [
  'adminListTasks', 'adminListTasksOwnedBy', 'adminListAssigneeTasks', 'reassignTaskOwner', 'adminCancelTask', 'adminCancelRun',
];

/** The key an intent run carries (`intentRunKey`), the one run whose end a turn records. */
const INTENT_RUN_KEY = /^intent#/;

export type TaskServiceRefusal = 'ROUTER_ONLY' | 'OPERATOR_ONLY' | 'NOT_SERVED_HERE' | 'INTENT_RUN_END_ONLY';

/**
 * Why the service refuses this op on account of the qualifier it came through, or undefined when it may serve it. The input is
 * read for a run's end alone, whose key decides whether the unqualified function serves it.
 */
export function taskServiceAliasRefusal(op: unknown, input: unknown, invokedFunctionArn: string | undefined): TaskServiceRefusal | undefined {
  const name = String(op ?? '');
  const qualifier = invokedAliasOf(invokedFunctionArn);
  if (qualifier === TASK_SERVICE_OPERATOR_ALIAS) return OPERATOR_TASK_OPS.includes(name) ? undefined : 'NOT_SERVED_HERE';
  const operatorOnly = OPERATOR_TASK_OPS.includes(name) && !ROUTER_ONLY_TASK_OPS.includes(name);
  if (qualifier === TASK_SERVICE_ROUTER_ALIAS) return operatorOnly ? 'OPERATOR_ONLY' : undefined;
  if (qualifier !== '' && qualifier !== '$LATEST') return 'NOT_SERVED_HERE';
  if (operatorOnly) return 'OPERATOR_ONLY';
  if (ROUTER_ONLY_TASK_OPS.includes(name)) return 'ROUTER_ONLY';
  if (name === 'recordRunEnded') {
    const runKey = (input as { runKey?: unknown } | undefined)?.runKey;
    return typeof runKey === 'string' && INTENT_RUN_KEY.test(runKey) ? undefined : 'INTENT_RUN_END_ONLY';
  }
  return undefined;
}

/** A task service's ARN qualified by an alias, for a caller that resolved the unqualified ARN by name. */
export const qualifiedTaskService = (arn: string, alias: string): string => `${arn.replace(/:(router|operator)$/, '')}:${alias}`;
