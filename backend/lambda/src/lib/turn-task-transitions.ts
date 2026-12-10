/**
 * The turn's task transitions: the label a task type is shown by, the state transition a reply declares, the task
 * loop context a turn is given, a stall recorded when no transition happened, and the handoff notice, every task
 * write through `task-store.ts` (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 5).
 */
import type { NoticeKind } from './bot-message-attribution.js';
// TASKS GO THROUGH THE STORE SEAM, not the table. Same signatures; the boundary is inside.
import { getTask } from './task-store.js';
// `recordNoTransitionTurn` WRITES A TASK ROW, so it goes through the seam like every other task
// write on this path. The rest here are pure helpers over a row the caller already holds.
import { recordNoTransitionTurn } from './task-store.js';
import { resolveTaskAssignee, type Task } from './task-tracking.js';
import { type TaskLoopContext } from './task-tools.js';
import type { ParsedTemplate, TurnTemplates } from './document-template.js';
import { stateNamesOf, type TaskStateMachine } from './task-state-machines.js';
import { matchAssigneeInRoster, buildAssignmentNotice } from './task-notify.js';
import type { RosterParticipant } from './task-notify.js';
import { appInstanceArnOf, personIdFromArn, userArnFor } from './person-arn.js';
import { notifyDirective } from './notify-directive.js';
import { sendInParts } from './chime/send.js';
import { messagingClient } from './turn-identity.js';


// ============================================================
// Shared Task Utilities
// ============================================================

/**
 * Human-readable labels for task type + state combinations.
 * Used by standard and premium processors for ACTIVE_TASK metadata.
 */
const TASK_LABELS: Record<string, Record<string, string>> = {
  guided_troubleshooting: {
    collecting_symptoms: 'Collecting symptoms',
    diagnosing: 'Diagnosing issue',
    proposing_solutions: 'Proposing solutions',
    awaiting_result: 'Awaiting result',
    resolved: 'Resolved',
    escalated: 'Escalated',
  },
  data_extraction: {
    collecting_requirements: 'Collecting requirements',
    extracting: 'Extracting data',
    validating: 'Validating results',
    formatting: 'Formatting output',
    completed: 'Completed',
  },
  report_generation: {
    collecting_requirements: 'Collecting requirements',
    drafting_outline: 'Drafting outline',
    generating: 'Generating report',
    revising: 'Revising report',
    completed: 'Completed',
  },
  place_item: {
    collecting: 'Choosing where it goes',
    confirming: 'Confirming the add',
    placed: 'Added',
  },
  action_item: {
    gathering: 'Gathering details',
    options_presented: 'Reviewing options',
    awaiting_completion: 'Awaiting completion',
    completed: 'Done',
  },
};


export function getTaskLabel(
  taskType: string,
  taskState: string,
  machines?: Record<string, TaskStateMachine>,
): string {
  // 1. WHAT THE MACHINE SAYS. A task machine is per-deployment configuration, so its author is the one
  //    who can name their own states. `TASK_LABELS` below cannot: it is a hardcoded table keyed by the
  //    SHIPPED task types, so a pack-declared type or a renamed state never had a label at all - the
  //    same hardcoded-list shape the delivery gate already retired for exactly this reason.
  const declared = machines?.[taskType]?.states?.[taskState]?.label;
  if (declared?.trim()) return declared.trim();

  // 2. The shipped table, which still names the five default machines' states.
  const known = TASK_LABELS[taskType]?.[taskState];
  if (known) return known;

  // 3. DERIVED FROM THE STATE, never the bare task type. The old fallback returned `taskType`, so a
  //    state the table did not know showed the person a key: "report_generation" in the status chip
  //    (maintainer, measured in the live app). A state name is a key we chose, so reshaping it is
  //    presentation rather than a language judgement: `drafting_outline` -> "Drafting outline".
  const source = taskState?.trim() || taskType?.trim() || '';
  if (!source) return '';
  const words = source.replace(/[_-]+/g, ' ').trim();
  return words.charAt(0).toUpperCase() + words.slice(1);
}


/**
 * Detect if the LLM response indicates a state transition should happen.
 * Uses keyword heuristics per task type. The keywords list can be extended
 * by passing additional patterns.
 */
export function detectStateTransition(
  response: string,
  taskType: string,
  currentState: string,
  stateMachine: Record<string, string[]>,
): boolean {
  const states = stateMachine[taskType];
  if (!states) return false;

  const currentIndex = states.indexOf(currentState);
  if (currentIndex === -1 || currentIndex >= states.length - 1) return false;

  const lower = response.toLowerCase();

  if (taskType === 'guided_troubleshooting') {
    if (currentState === 'collecting_symptoms' && (lower.includes('based on') || lower.includes('likely cause') || lower.includes('root cause') || lower.includes('likely'))) return true;
    if (currentState === 'diagnosing' && (lower.includes('suggest') || lower.includes('recommend') || lower.includes('solution') || lower.includes('try'))) return true;
    if (currentState === 'proposing_solutions' && (lower.includes('did that work') || lower.includes('did that') || lower.includes('let me know') || lower.includes('result'))) return true;
  }

  if (taskType === 'data_extraction') {
    if (currentState === 'collecting_requirements' && lower.includes('extract')) return true;
    if (currentState === 'extracting' && (lower.includes('validat') || lower.includes('verify'))) return true;
    if (currentState === 'validating' && lower.includes('format')) return true;
  }

  if (taskType === 'report_generation') {
    if (currentState === 'collecting_requirements' && lower.includes('outline')) return true;
    if (currentState === 'drafting_outline' && (lower.includes('generat') || lower.includes('draft'))) return true;
    if (currentState === 'generating' && (lower.includes('revis') || lower.includes('feedback'))) return true;
  }

  // place_item: advance on the PROPOSAL, not prose — `collecting` →
  // `confirming` once the assistant emits the add_item proposal marker (the robust signal, not a keyword).
  if (taskType === 'place_item') {
    if (currentState === 'collecting' && response.includes('<!--proposal:')) return true;
  }

  // action_item: a tracked action item progresses by conversation.
  // Heuristic (the value is the tracked task; the persona drives quality): present options (a deep-link
  // appears) → hand off → confirm done.
  if (taskType === 'action_item') {
    if (currentState === 'gathering' && (/https?:\/\//.test(response) || lower.includes('option') || lower.includes('to complete') || lower.includes('deep-link'))) return true;
    if (currentState === 'options_presented' && (lower.includes('once you') || lower.includes('after you complete') || lower.includes('let me know'))) return true;
    if (currentState === 'awaiting_completion' && (lower.includes('completed') || lower.includes('done') || lower.includes('all set') || lower.includes('confirmed'))) return true;
  }

  return false;
}


/**
 * Build the active-task context for the Converse loop (SPEC-TASK-STATE-TRANSITIONS). Returns
 * undefined unless the turn belongs to a machine-backed task with a current state — only then are
 * the task tools registered. Captures `initialState` (the pre-turn state) for the shadow comparison.
 */
export async function buildTaskLoopContext(args: {
  taskId?: string;
  taskType?: string;
  channelArn: string;
  messageId?: string;
  /** THE TURN'S MACHINES, definite. Optional once, which is what let a consumer fall through to a
   *  different answer without saying so (ADR-047). */
  machines: Record<string, TaskStateMachine>;
  /** The bot answering this turn, as a principal id (see TaskLoopContext.assistantId). */
  assistantId?: string;
  /**
   * Every task this message might be about, when the router found more than one (ADR-024 D7).
   * Carried through unchanged: it is an allowlist the router built from this person's own partition,
   * and widening it anywhere downstream would widen what a redirect can reach.
   */
  referentCandidateIds?: string[];
  /**
   * This turn's correlation id. Compared with the one the router recorded on the task when it created
   * it (`Task.correlationId`), which is how the loop knows, structurally, that this is the turn that
   * opened the task (`TaskLoopContext.openedThisTurn`).
   */
  turnCorrelationId?: string;
  /** The only moves this turn may take on a task another person holds (`TaskLoopContext.requesterMoves`, WT114). */
  requesterMoves?: string[];
  /** The person whose message this turn answers (`TurnTaskLoopContext.turnPersonId`). */
  personId?: string;
  /** The turn's rendering of a state's guidance (`TaskLoopContext.guidanceFor`). */
  guidanceFor?: (taskType: string, state: string, details?: Record<string, unknown>) => string;
  /** The templates the task's machine declares, loaded for this turn (`TaskLoopContext.templates`). */
  templates?: TurnTemplates;
  /** What the turn's resolver holds (`TaskLoopContext.variables`). */
  variables?: import('./task-tools.js').TurnVariables;
}): Promise<TurnTaskLoopContext | undefined> {
  if (!args.taskId || !args.taskType) return undefined;
  // ── THE TURN'S SET REPLACES, IT DOES NOT MERGE (ADR-047) ─────────────────────────────────────
  //
  // This read `{ ...taskStateMachines(), ...args.machines }`. Those semantics belong to the
  // per-assistant OVERRIDE this platform no longer has - a profile supplied a subset and inherited
  // the rest - and under selection semantics they are not merely wrong, they are a no-op that looks
  // like a fix: spreading a narrowed set over the full one yields the full one back, and the corrected
  // call site reads exactly like a working one. That is how a narrowing shipped while the tool this
  // context authorizes stayed authorized over everything.
  const machines = args.machines;
  if (!machines[args.taskType]) return undefined;
  const task = await getTask(args.taskId, args.channelArn);
  if (!task || !task.taskState) return undefined;
  return {
    task, machines, messageId: args.messageId, initialState: task.taskState, transitions: [],
    ...(args.assistantId ? { assistantId: args.assistantId } : {}),
    ...(args.turnCorrelationId && task.correlationId === args.turnCorrelationId ? { openedThisTurn: true } : {}),
    ...(args.guidanceFor ? { guidanceFor: args.guidanceFor } : {}),
    ...(args.templates ? { templates: args.templates } : {}),
    ...(args.variables ? { variables: args.variables } : {}),
    ...(args.referentCandidateIds?.length ? { referentCandidateIds: args.referentCandidateIds } : {}),
    ...(args.requesterMoves?.length ? { requesterMoves: args.requesterMoves } : {}),
    ...(args.personId ? { turnPersonId: args.personId } : {}),
  };
}


/**
 * THE TASK LOOP'S CONTEXT, with the person whose message the turn answers. A redirect reads it to decide whose
 * moves the named task takes (`redirectRequesterMoves`).
 */
export type TurnTaskLoopContext = TaskLoopContext & { turnPersonId?: string };


/**
 * Shadow-mode comparison (SPEC-TASK-STATE-TRANSITIONS §8). The authoritative advance now happens via
 * the advance_task_state tool inside the loop; here the LEGACY keyword detector runs in LOG-ONLY mode
 * against the pre-turn state, emitting `keyword_would_have_advanced` so the old race rate is
 * measurable on real traffic. It NEVER mutates state. Logs only when either signal fired, to keep the
 * shadow log sparse.
 */
export function shadowKeywordTransition(response: string, ctx: TaskLoopContext, tag: string): void {
  const taskType = ctx.task.taskType;
  const from = ctx.initialState;
  if (!taskType || !from) return;
  // Detect against the RESOLVED machines this loop is running (per-assistant, 4.5), derived to the
  // state-name shape — not the deployment-default const — so the shadow measures the real graph.
  const keywordWouldAdvance = detectStateTransition(response, taskType, from, stateNamesOf(ctx.machines));
  const toolAdvanced = (ctx.transitions?.length ?? 0) > 0;
  if (keywordWouldAdvance || toolAdvanced) {
    console.log(
      '[task-state][shadow] ' +
        JSON.stringify({
          tag,
          taskType,
          from,
          keyword_would_have_advanced: keywordWouldAdvance,
          tool_advanced: toolAdvanced,
          tool_transitions: ctx.transitions ?? [],
        }),
    );
  }
}


/**
 * SPEC-TASK-STATE-TRANSITIONS §7 stall telemetry. On an active-task turn that applied NO transition,
 * bump the task's `turnsInState` (and emit `task_state_stalled` past the threshold). A no-op when the
 * tool advanced this turn — a transition resets the counter in advanceTaskStateTo. Best-effort.
 */
export async function recordStallIfNoTransition(ctx: TaskLoopContext | undefined): Promise<void> {
  // THE TURN'S OWN TASK. A tagged transition belongs to one the model redirected to (ADR-024 D7), and
  // this counter is about whether THIS task moved - so counting a redirect as movement would hide a
  // task that has been stalled for turns behind work done on another.
  if (!ctx || ctx.transitions?.some((t) => !t.taskId)) return;
  await recordNoTransitionTurn(ctx.task);
}


/**
 * Post the "you're set to handle this" hand-off notice for a work item assigned to ANOTHER participant
 * Fires e.g. when an `action_item` task enters `awaiting_completion`.
 * The assignee is recovered from the channel roster (matchAssigneeInRoster) and the bot message is
 * tagged with a `notify` directive so the channel-flow processor fans it out to their email. Skips
 * silently when the assignee is the person currently chatting (they need no email), when the assignee
 * can't be matched in the roster, or when there's no assignee. Best-effort; never throws.
 */
export async function postTaskHandoffNotice(args: {
  channelArn: string;
  botArn: string;
  task: Task;
  roster: RosterParticipant[];
  senderArn?: string;
  /** The `task-assigned` template selected for the assistant; absent says the shipped one. */
  template?: ParsedTemplate;
  /** The text its resolver-bound fields insert at this turn (`resolverValues`); the task's own values stand over it. */
  resolved?: Record<string, string>;
}): Promise<boolean> {
  const senderSub = personIdFromArn(args.senderArn) || undefined;
  const owner = resolveTaskAssignee(args.task);
  // An ASSISTANT owner is not notified, and this is now a branch rather than a fallthrough (ADR-024).
  // It used to fall out of `matchAssigneeInRoster` returning null, which also happens when the human
  // owner has LEFT the conversation — so a dropped notification and a bot owner were indistinguishable.
  if (!owner || owner.type !== 'user') return false;
  // Only notify a hand-off to SOMEONE ELSE — the owner chatting right now needs no email.
  if (owner.id === senderSub) return false;
  const assignee = matchAssigneeInRoster(owner.id, args.roster);
  const app = appInstanceArnOf(args.channelArn);
  if (!assignee || !app) return false;
  const notice = buildAssignmentNotice(args.task, args.template, args.resolved);
  try {
    // ONE NOTICE, IN AS MANY PARTS AS IT NEEDS (`sendInParts`); the first carries the email directive.
    await sendInParts(messagingClient, {
      ChannelArn: args.channelArn,
      text: notice.content,
      Type: 'STANDARD',
      Persistence: 'PERSISTENT',
      ChimeBearer: args.botArn,
      // ONE-DIRECTIONAL, AND IT SAYS SO. Nobody sent this; the platform did, because work was
      // assigned. Without `turnKind` it landed in the `answer` population and was paired like a
      // reply - to whichever message preceded it - so a notification nobody was waiting on
      // contributed a reply time to conversation figures.
      //
      // `systemAnnouncement` already described it, but nothing analytical reads that: the column the
      // exchange population is decided on is `turn_kind`.
      Metadata: JSON.stringify({
        botResponse: true,
        turnKind: 'notification' satisfies NoticeKind,
        systemAnnouncement: 'task_assignment',
        ...notifyDirective({ subject: notice.subject, targets: [userArnFor(app, assignee)] }),
      }),
    });
    return true;
  } catch (err) {
    console.warn('[postTaskHandoffNotice] failed (non-fatal):', err);
    return false;
  }
}
