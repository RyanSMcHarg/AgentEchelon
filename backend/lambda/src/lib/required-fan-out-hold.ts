/**
 * A STEP HELD BY A FAN-OUT IT REQUIRES, AND WHY (ADR-064 decision 3, DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5).
 *
 * A step that requires `delegate_subtasks` is left only once a fan-out was dispatched from it. Two things can hold it, and the
 * person and the operators are told which:
 *
 *  - THIS TURN: the version declares the intent's `delegation`, and this turn did not fan out (a private exchange, or a model that
 *    answered without it). Asking again can finish the step, and the answer says so (`stepRequirementNotMet`).
 *  - CONFIGURATION: the assistant's active version declares no `delegation` for the intent, so no turn is offered the delegate tool
 *    and no ask can finish the step. Validate and activate refuse such a version (`required_fan_out_not_delegated`), so this is a
 *    version that was active before its machine required the fan-out, or a rollback to one. The answer says the step waits on the
 *    assistant's setup (`stepRequirementUnconfigured`), and the operators are told once per version
 *    (`required-fan-out-undeclared`, an operational admin notice), naming the version and the fix.
 *
 * The hold itself is the same either way: the task stays in the step (`takeDeclaredAutoMove`), so nothing passes in silence.
 */
import { claimNoticeOnce } from './abuse-controls.js';
import { adminNotice, postAdminNotice } from './admin-notice.js';
import type { DeclaredMoveResult } from './declared-move.js';
import { DELEGATE_SUBTASKS_TOOL_NAME } from './fan-out-delegation.js';

/** What holds a step: this turn, which another ask can change, or the version's configuration, which no ask can. */
export type StepHeldBy = 'turn' | 'configuration';

/** How long one version's notice is told once for: a version left active past it is told again. */
export const REQUIRED_FAN_OUT_NOTICE_SECONDS = 30 * 24 * 3600;

/**
 * WHAT HOLDS A STEP WHOSE DECLARED MOVE WAS HELD: the configuration where a fan-out it requires did not run and the active
 * version declares no delegation for the step's intent (`delegationDeclared`), else this turn. Undefined for a move not held.
 */
export function stepHeldBy(held: DeclaredMoveResult, delegationDeclared: boolean): StepHeldBy | undefined {
  if (held.refusal !== 'required_tool_not_run') return undefined;
  return held.notRun?.includes(DELEGATE_SUBTASKS_TOOL_NAME) && !delegationDeclared ? 'configuration' : 'turn';
}

/**
 * TELL THE OPERATORS, ONCE PER VERSION, that a version holds a workflow's step on a fan-out it declares no delegation for: the
 * `required-fan-out-undeclared` notice, naming the assistant, the version, the workflow and the step, and the fix. Claimed once per
 * assistant and version for `REQUIRED_FAN_OUT_NOTICE_SECONDS`, so every held first look does not raise its own. Never throws:
 * the turn's answer is already written, and telling the operators is beside it (tenet D5). Answers whether it was told now.
 */
export async function tellRequiredFanOutUndeclared(
  input: { assistant: string; configId?: string; version?: number | string; classification: string; workflow: string; step: string },
  deps: { claim?: typeof claimNoticeOnce; post?: typeof postAdminNotice } = {},
): Promise<boolean> {
  try {
    const version = input.version !== undefined ? String(input.version) : (input.configId ?? 'unknown');
    const once = `required-fan-out#${input.assistant}#${input.configId ?? version}#${input.workflow}#${input.step}`;
    if (!(await (deps.claim ?? claimNoticeOnce)(once, REQUIRED_FAN_OUT_NOTICE_SECONDS))) return false;
    console.warn('[required-fan-out] a version holds a step on a fan-out it declares no delegation for; the operators are told', {
      assistant: input.assistant, configId: input.configId, workflow: input.workflow, step: input.step,
    });
    return await (deps.post ?? postAdminNotice)(adminNotice({
      name: 'required-fan-out-undeclared',
      values: { assistant: input.assistant, version, workflow: input.workflow, step: input.step, classification: input.classification },
    }, 'required-fan-out-undeclared', { assistant: input.assistant, configId: input.configId, workflow: input.workflow, step: input.step }));
  } catch (err) {
    console.error('[required-fan-out] the operators could not be told', { err: (err as Error)?.name });
    return false;
  }
}
