
import { summedStepCostUsd } from './analytics-metadata.js';
import { recordToolRun } from './task-store.js';
import { machinesOfTask } from './version-machines.js';
import { deliversDocument, entrySequenceOf } from './task-state-machines.js';
import { templateLine } from './message-lines.js';
import { adminNotice, postAdminNotice } from './admin-notice.js';
import { OPEN_NEW_REQUEST_TOOL_NAME, newRequestOf, openNewRequestToolSpec } from './new-request-tool.js';
import { OPEN_WORK_SUMMARY_TOOL_SPEC } from './open-work-summary.js';
import { advanceTaskStateTo } from './task-store.js';
import { settleDrainTask, drainStageRecorder, openInFlightQuestion, combinationCandidates, openCombinationQuestion, mergeCombinedRequests, QUEUED_COMBINATION_TASK_TYPE } from './queue-drain-task.js';
import { decideClarificationFollowUp } from './clarification-follow-up.js';
import { replyTargetAudience } from './private-command.js';
import { ListChannelMessagesCommand, GetChannelMessageCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { ConverseCommand, type ConverseCommandInput } from '@aws-sdk/client-bedrock-runtime';
import {
  parseTriageProposal,
  buildProposalMessage,
  createTasksFromProposal,
  QUEUED_CLARIFICATION_TASK_TYPE,
  spokenFromReply,
  readingToolSpec,
  READING_TOOL_NAME,
  proposalFromReadingTool,
  readingToolRefusal,
  parseAnotherPassRequest,
  mayTakeAnotherPass,
  TRIAGE_MAX_PASSES,
  describeTriageParseFailure,
  deriveTriageProposal,
  topicsForOffer,
} from './turn-triage-proposal.js';
import { triageQueuedMessages, dispatchTriageTurn, dispatchAmendedTurn } from './turn-triage.js';
import {
  wasStoppedSince, clearQueue, readTurnState, savePendingSplit, recordAmendments, clearAmendments,
  parkTurnForReading, takeFoldedOffQueue, forgetNoticeHoldingAnswer,
} from './turn-lock.js';
import { advanceQueueNotice, writeProposalIntoNotice } from './turn-queue-notice.js';
import { deliveryCorrelationId } from './correlation.js';
import { declaresFinalAnswer, RECEIPT_TURN_KIND, turnEntryOf, withTurnDeclaration, refusalsThatFit, isPlaceholderMessage } from './turn-declaration.js';
import { closeOutAttribution } from './turn-attribution.js';
import {
  privateSubjectsByRequestor,
  sendPrivateFollowUps,
  addressingPrivatelyLine,
} from './turn-private-followup.js';
import { settleQueueNotice } from './turn-queue-notice.js';
import {
  recordTriageTasks, recordDrainDepth, recordReadingRefused,
} from './turn-queue-metrics.js';
import { buildAnalyticsMetadata, pickFrontendMetadata, processRunOf, makeConverseStep, toolStepOutcome, toolCallRecord, type ToolCallRecord, type ConverseStep, type ToolStepOutcome, type ResponsePhase } from './analytics-metadata.js';
import { writeMessageAnalytics, messageAnalyticsEnabled } from './message-analytics.js';
import { inlineDeliveredDocument, type DeliveredDocumentReference, type DocumentTemplateRecord } from './delivered-document.js';
import { estimateStepCostUsd } from './model-rate-table.js';
import { speakerIdFrom, speakerKindFor, stripAttribution, type Speaker } from './transcript-attribution.js';
// Type-only: the event carries a resolved profile VERSION for a profileRef variant (SPEC-PORTABLE §6).
// Erased at compile, so it introduces no module cycle with active-profile.
import type { AssistantCopy } from './active-profile.js';
import { noticeLine } from './assistant-notice.js';
import { anyToolChangedState } from './tool-registry.js';
import { loadContextDigest, buildDigestHint } from './company-context.js';
import { CORPORATE_TRAVEL_TOOL_SPEC } from './corporate-travel-tool.js';
import { readLinkToolSpec } from './link-reading.js';
import { meetingToolSpecs } from './meeting-tools.js';
import { imageGenModelIdToKey, IMAGE_GEN_MODELS } from './image-gen-models.js';
// TASKS GO THROUGH THE STORE SEAM, not the table. Same signatures; the boundary is inside.
import { updateTaskStatus, getTask } from './task-store.js';
import { markTaskPrivate } from './task-store.js';
import { isPrivateVisibility } from './task-visibility.js';
import { trajectoryOf, type TaskTrajectory } from './task-trajectory.js';
import { shouldMarkTaskCompleted, principalIdFromArn, TASK_STATE_MACHINES, type TaskStatus, type Task, type TaskPriority } from './task-tracking.js';
import {
  ADVANCE_TASK_STATE_TOOL_NAME,
  DELIVER_DOCUMENT_TOOL_NAME,
  taskToolSpecsFor,
  handleAdvanceTaskStateTool,
  handleDeliverDocumentTool,
  advancePlaceItemOnProposal,
  declarationForReplayedAdvance,
  toolsForStep,
  toolAllowedInStep,
  toolNotInStepPayload,
  owedTransitionOf,
  owedTransitionPrompt,
  type TaskLoopContext,
} from './task-tools.js';
import { runStepActions, stepActionStep, actionsSummary } from './state-actions.js';
import { taskStateMachines } from './intent-pack.js';
import { DEFAULT_TASK_STATE_MACHINES, machineTerminalKind, requesterMovesOf, type TaskStateMachine } from './task-state-machines.js';
import { claimCorrelation, capUserMessage, readPlaceholderMapping } from './abuse-controls.js';
import { resolvePlaceholderTarget } from './placeholder-target.js';
import { planResumedChainDelivery, resumedChainReceipt, ANSWERED_PRIVATELY } from './resumed-chain-delivery.js';
import { MAX_PARKED_PARAMS_BYTES, resumeParkedTurnIfAny } from './parked-turn.js';
import { markBotWaitingForUser, getBotRow, computeActiveResponseMs } from './battle-state.js';
import { bedrockModelIdToKey } from './model-rate-table.js';
import { getModelCatalog } from '../../../lib/config/model-strategy';
import { clearBattleWaitingMarker } from './battle-waiting-marker.js';
import { personIdFromArn } from './person-arn.js';
import { relayViaOf } from './relay-vias.js';
import { stepUpMethodOf } from './relayed-step-up.js';
import { CHIME_METADATA_MAX, sendChannelMessage, splitIntoChunks } from './chime/send.js';
import { documentWrittenOnStep, stepOutputOf, type StepModelChoice } from './step-models.js';
import type { BattleContextPayload, AsyncProcessorEvent, AsyncProcessorConfig, LongResponseResult, ConversationMessage } from './turn-contract.js';
import { bedrockClient, messagingClient, actingCredentials, actingRole, companyContextScope } from './turn-identity.js';
import { loadChannelHistory } from './turn-history.js';
import { COMPANY_CONTEXT_TOOL_CONFIG, DEPLOYMENT_HEALTH_TOOL_CONFIG, MEETING_INVITES_TOOL_SPEC, PERSON_REQUEST_TOOL_SPEC, CALL_REQUEST_TOOL_SPEC, DASHBOARD_TOOL_SPECS, PLATFORM_INFO_TOOL_CONFIG, toolSpecName, filterToolSpecsByProfile, WORK_ITEM_TOOL_CONFIG, proposalMarker, turnTools } from './turn-tools.js';
import { resolveDeliveryMessageId, scanForPlaceholderMessage, buildAttachmentLede, handleLongResponse, updateMessage } from './turn-delivery.js';
import { getTaskLabel, type TurnTaskLoopContext } from './turn-task-transitions.js';
import type { GeneratedDocument } from './turn-documents.js';
import { applyOutputGuardrail, guardOutput, applyInputGuardrail } from './turn-guardrails.js';
import { buildSystemBlocks, insertIntoCacheablePrefix, consolidateConsecutiveMessages, type ConverseImageFormat, type BedrockImageInput, type BedrockDocumentInput, imageFormatFromContentType, buildConverseMessages } from './turn-prompt.js';
import { recordBattleTerminalAndFireOrchestrator, isNoRebuttal, parseBattleClarification, planBattleClarificationDelivery, battleWaitingMarker } from './turn-duel.js';
// THE TURN'S DUEL lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 11); the processor's importers keep reading it here.
export { buildRebuttalContext, buildRebuttalImageNote, buildBattleAwareness, resolveBattleVisionPlan, resolveGenerationOutPlan, resolveBattleGenerationOutPlan, resolveTurnImageGenModelId, resolveTurnImageRoute, recordBattleTerminalAndFireOrchestrator, isNoRebuttal, parseBattleClarification, planBattleClarificationDelivery, battleWaitingMarker } from './turn-duel.js';
export type { BattleVisionPlan, GenerationOutPlan, BattleGenerationOutPlan, TurnImageRoute, BattleClarification, BattleClarificationDelivery } from './turn-duel.js';
// THE TURN'S PROMPT lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 10); the processor's importers keep reading it here.
export { modelSupportsPromptCaching, buildSystemBlocks, insertIntoCacheablePrefix, replyLanguageInstruction, formatDomainContextForPrompt, firstTurnGreetingDirective, userIdentityDirective, formatUserProfileForPrompt, consolidateConsecutiveMessages, docFormatFromContentType, imageFormatFromContentType, buildConverseMessages, PROMPT_CACHE_MIN_PREFIX_CHARS } from './turn-prompt.js';
export type { ConverseImageFormat, BedrockImageInput, ConverseDocFormat, BedrockDocumentInput } from './turn-prompt.js';
// THE TURN'S GUARDRAILS live in their own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 9); the processor's importers keep reading them here.
export { summarizeGuardrailFindings, beginTurnGuardrailFindings, takeOutputGuardrailFindings, outputGuardrailVerdict, inputGuardrailVerdict, applyOutputGuardrail, GUARDRAIL_BLOCK_FALLBACK, applyInputGuardrail } from './turn-guardrails.js';
// THE TURN'S GENERATED DOCUMENTS live in their own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 8); the processor's importers keep reading them here.
export { isDocumentRequest, isDeliverableDocument, solicitsInput, generateAndUploadDocument } from './turn-documents.js';
export type { GeneratedDocument } from './turn-documents.js';
// THE TURN'S RECORD lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 7); the processor's importers keep reading it here.
export { safeMetadataString } from './turn-record.js';
// THE TURN'S TASK TRANSITIONS live in their own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 5); the processor's importers keep reading them here.
export { getTaskLabel, detectStateTransition, buildTaskLoopContext, shadowKeywordTransition, recordStallIfNoTransition, postTaskHandoffNotice } from './turn-task-transitions.js';
export type { TurnTaskLoopContext } from './turn-task-transitions.js';
// THE TURN'S DELIVERY lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 4); the processor's importers keep reading it here.
export { resolveDeliveryMessageId, scanForPlaceholderMessage, buildAttachmentLede, handleLongResponse, updateMessage } from './turn-delivery.js';
// THE TURN'S TOOLS live in their own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 3); the processor's importers keep reading them here.
export { filterToolSpecsByProfile, WORK_ITEM_OPENAI_TOOLS, proposalMarker, suggestionsMarker, extractSuggestions } from './turn-tools.js';
export type { SuggestedItem } from './turn-tools.js';
// THE TURN'S HISTORY lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 2); the processor's importers keep reading it here.
export { asItsPerson, privateReaderOf, historyMessageReaches, loadChannelHistory, resolveHistoryImageBlocks } from './turn-history.js';
export type { HistoryBound } from './turn-history.js';
// THE TURN'S IDENTITY lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 1); the processor's importers keep reading it here.
export { bedrockClient, messagingClient, actingCredentials, actingRole, companyContextScope, actAsAssistant, actingAs, releaseAssistantIdentity, endAssistantTurn } from './turn-identity.js';
// THE TURN CONTRACT lives in its own module (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 0); the processor's importers keep reading it here.
export type { BattleContextPayload, AsyncProcessorEvent, AsyncProcessorResult, AsyncProcessorConfig, LongResponseResult, ConversationMessage } from './turn-contract.js';
// The Amazon Chime SDK's caps and the one splitter live with the one message send (`chime/send.ts`).
export { CHIME_METADATA_MAX, splitIntoChunks };

// Re-export for processors
export { updateTaskStatus };
export { buildAnalyticsMetadata };

export type { StepModelChoice };

// ============================================================
// Channel History
// ============================================================

/**
 * Is this bot message a PLACEHOLDER (the "One moment..." bubble awaiting its answer) rather than a
 * real assistant turn?
 *
 * Every placeholder is posted as `${copy} <!--corr:${correlationId}-->` - router-agent-handler,
 * channel-flow-processor and battle-orchestrator all build it that way, and `getTaskPlaceholder`
 * supplies the copy - so the marker is a complete and exact discriminator. The answer arrives as an
 * UpdateChannelMessage whose Content carries no `corr` marker, so a placeholder that has been
 * answered correctly stops matching.
 *
 * This USED to be `content.includes('thinking') || content.includes('...')`, which silently deleted
 * genuine assistant turns from the model's context: every placeholder copy ends in an ellipsis, but
 * so does ordinary prose, and Haiku in particular uses them freely. The drop is invisible (the turn
 * simply is not in the array) and intermittent (it depends on whether that one reply happened to
 * contain "..."), which is exactly the shape of the reported "the assistant forgot the previous
 * turn" defect. Matching the marker instead of the punctuation costs nothing and cannot misfire on
 * prose.
 *
 * UNLESS THE TURN SAID IT WAS ALREADY FINISHED. A DIRECT answer carries a marker and posts once, as
 * the whole answer, with no update to follow; read as a placeholder it would be dropped from the
 * history handed to the model. Declared, not inferred: a message that says nothing is judged by the
 * marker alone. The rule lives in `turn-declaration.ts`, beside the declaration it reads, so the
 * running summary applies the same one (`lib/refused-message.ts`).
 */
export { isPlaceholderMessage };

/**
 * Load conversation history from Chime channel.
 */
/**
 * How much history may already exist and still count as "early in this conversation".
 *
 * A COST BOUND, NOT A CORRECTNESS GATE, and that distinction is the whole point. Two things are
 * owed once per conversation - its name and its summary anchor - and both were gated on
 * `isFirstUserTurn`, an ordinal that queueing invalidates. Each has a real guard of its own that
 * asks a FACT: the rename reads the channel's current name, and the summary seed reads
 * `conversation_summaries` and returns `already-summarised`. Neither needs an ordinal to be
 * correct; what the ordinal was really buying is not asking on every turn forever.
 *
 * So it becomes a bound on the asking. Getting it wrong now costs one DescribeChannel or one async
 * invoke that returns immediately, never the name or the anchor. Sized to `MAX_HISTORY_PAIRS * 2`,
 * the same window the history read keeps, so the questions stop being asked at exactly the point
 * the model can no longer see the conversation's opening.
 */
const EARLY_CONVERSATION_HISTORY_LIMIT = 10;

// Guards a runaway tool loop; the one bound a fan-out leaf runs under too (`turn-loop-bounds.ts`).
import { MAX_TOOL_ITERATIONS } from './turn-loop-bounds.js';
import { DELEGATE_SUBTASKS_TOOL_NAME, checkDelegateInput, delegateSubtasksToolSpec } from './fan-out-delegation.js';
// The room the owed move's continuation adds (SPEC-TASK-STATE-TRANSITIONS §7a): the move it owes, and the move of the
// step that one enters where the reply already did that step's work.
const OWED_MOVE_ITERATIONS = 2;

// Work-item tools (propose-and-confirm).
// The model CALLS one of these to PROPOSE a change to the plan's work items; the in-Lambda loop
// does NOT execute it — it captures {op,args} and emits a <!--proposal:…--> marker the widget
// renders as a confirm card. The actual write happens only when the user taps Apply (host apply
// endpoint). Item ids come from <work_items>.
export const WORK_ITEM_TOOL_NAMES = new Set([
  'add_item', 'update_item', 'remove_item', 'reorder_items', 'assign_item',
]);

function firstText(message: { content?: Array<Record<string, unknown>> } | undefined): string {
  for (const block of message?.content ?? []) {
    const text = (block as { text?: unknown }).text;
    if (typeof text === 'string' && text.length > 0) return text;
  }
  return '';
}

/**
 * THE ENTRY OF THE STEP THE TASK IS IN, as this turn holds it (`entrySequenceOf`, the sequence a step's claims are keyed by): the
 * row's log as the turn read it, which every move this turn takes on the task appends to in memory as it lands. A fan-out
 * dispatched from the step carries it, so its settle moves only that entry.
 */
export function stepEntryOfTurn(taskContext: Pick<TaskLoopContext, 'task'>): number {
  return entrySequenceOf(taskContext.task.stateHistory, taskContext.task.taskState ?? '');
}

/**
 * A STEP'S REQUIRED TOOL THAT SUCCEEDED, RECORDED ON THE TASK once per entry (ADR-064 decision 3): a tool that returned
 * success, or a fan-out dispatched (`delegate_subtasks`), in the state the task is in when it succeeded. One record, so
 * `advance_task_state` and the declared move (`takeDeclaredAutoMove`) read the same fact whichever tool it was. The step's
 * requirement is read from the machines the declared move checks it against (`machinesOfTask`: the task row's own machine, where it
 * carries one, over the turn's), so a tool the task's machine requires is recorded whatever the turn's machines say (tenet D9).
 */
export async function recordRequiredToolRun(
  taskContext: TaskLoopContext | undefined, tool: string, record: typeof recordToolRun = recordToolRun,
): Promise<void> {
  const stepState = taskContext?.task.taskState;
  const required = taskContext && stepState
    ? machinesOfTask(taskContext.task, taskContext.machines)[taskContext.task.taskType ?? '']?.states?.[stepState]?.requiresTool
    : undefined;
  if (!taskContext || !stepState || !required?.includes(tool)) return;
  await record(taskContext.task, stepState, tool)
    .catch((err) => console.warn('[AsyncProcessor] a required tool run was not recorded', { tool, err: (err as Error)?.message }));
}

/**
 * Invoke Bedrock Converse with the given system prompt and messages.
 *
 * `imageInput` (Phase-3 vision-in) attaches an image to the current turn;
 * only pass it for vision-capable models (see resolveVisionBattleAction).
 *
 * `enableCompanyContextTool` (ADR-011) exposes the
 * `load_company_context` tool and runs a self-hosted, in-Lambda tool loop
 * (reason → tool_use → observe → answer). Only normal text turns enable it;
 * vision and /battle turns leave it off. Classification isolation is enforced by the
 * caller Lambda's S3 IAM via `loadCompanyContext`.
 */
export async function invokeBedrock(
  systemPrompt: string,
  messages: ConversationMessage[],
  config: AsyncProcessorConfig,
  imageInput?: BedrockImageInput,
  enableCompanyContextTool = false,
  enableEditTools = false,
  documentInput?: BedrockDocumentInput,
  cacheableSystemPrefixLength?: number,
  taskContext?: TaskLoopContext,
): Promise<{ response: string; inputTokens: number; outputTokens: number; bedrockTime: number; modelMs: number; toolMs: number; steps: ConverseStep[]; inputGuardBlocked?: boolean; guardrailFindings?: string[]; reading?: Record<string, unknown>; toolCalls?: ToolCallRecord[]; toolsOffered?: string[]; model?: string; enteredStep?: StepModelChoice; handedOffTo?: string }> {
  const bedrockStart = Date.now();
  const convMessages = buildConverseMessages(messages, imageInput, documentInput) as Array<Record<string, unknown>>;
  // THE TOOLS THAT EXECUTE IN THE TURN, and the one way to run them, come from `turnTools`: a model's call and a
  // declared step action reach the same handler under the same session.
  const { companyContextBucket, roleContextCredentials, roleContextPrefixes, platformToolOn, companyToolOn, travelToolOn, healthToolOn, dashboardOn, runExecutableTool, actionEnv } = turnTools(config, enableCompanyContextTool);

  // ── A TASK RESTING IN A STEP THE PLATFORM RUNS IS RUN BEFORE THE MODEL ───────────────────────────
  //
  // A task created at a state that declares an action, or one whose last turn ended before its action
  // could run, has an entry nobody claimed. Running it here, before the model is called, means the model
  // writes for the state the workflow actually reached. An entry already claimed is not run again.
  // ── A REQUESTER'S TURN ON A TASK ANOTHER PERSON HOLDS (ADR-067 G8, WT114) ────────────────────────────────────────
  //
  // The person who asked for this work is writing, and someone else holds it now. The advance tool takes only the moves
  // the step declares for the requester (`handleAdvanceTaskStateTool` refuses the rest); the model is told which, so it
  // offers those and leaves the step's other work where it is.
  if (taskContext?.requesterMoves?.length) {
    systemPrompt += '\n\n## THIS TASK IS HELD BY SOMEONE ELSE\n'
      + 'The person writing asked for this work, and another person is working on it now. If they ask for one of these '
      + `changes, make it with ${ADVANCE_TASK_STATE_TOOL_NAME}: ${taskContext.requesterMoves.join(', ')}. `
      + 'Make no other move on this task; if they ask about its progress, tell them it is in progress with the person working on it. '
      + 'Answer anything else they ask as you normally would.';
  }
  const pendingActionSteps: ConverseStep[] = [];
  let actionsMovedAtStart = false;
  // A REQUESTER'S TURN ON A TASK ANOTHER PERSON HOLDS (WT114) runs none of the holder's step actions: the step is theirs.
  if (taskContext && !taskContext.requesterMoves?.length) {
    const runs = await runStepActions(taskContext, actionEnv);
    pendingActionSteps.push(...runs.map(stepActionStep));
    if (runs.some((r) => r.movedTo)) {
      actionsMovedAtStart = true;
      const now = taskContext.task.taskState ?? '';
      systemPrompt += '\n\n## THE PLATFORM RAN THIS STEP\n'
        + runs.map((r) => `- "${r.state}" ran ${r.tool}: ${r.ok ? 'succeeded' : 'failed'}${r.movedTo ? `, and the task moved to "${r.movedTo}"` : ''}.`).join('\n')
        + `\nThe task is now at "${now}". Work from that step, below, not from the one described above.`
        + (taskContext.guidanceFor ? `\n\n${taskContext.guidanceFor(taskContext.task.taskType ?? '', now, taskContext.task.details)}` : '');
    }
  }
  // A QUIET STEP'S TURN ENDS HERE (`isQuietStep`): its declared action ran, and nothing is said, so no model is called.
  if (taskContext?.quiet) {
    return { response: '', inputTokens: 0, outputTokens: 0, bedrockTime: Date.now() - bedrockStart, modelMs: 0, toolMs: 0, steps: pendingActionSteps.splice(0) };
  }
  // SPEC-TASK-STATE-TRANSITIONS §3: register advance_task_state only when a machine-backed task is
  // active (one fewer distractor tool off-task). The tool result is the ONLY thing that changes
  // task state — the loop authorizes it against the graph and persists in-loop.
  // The STATE is passed so the tool can carry the step's declared needs and require an accounting for
  // them (§4). `initialState` is the state the model saw when the turn began, which is the one whose
  // needs it was answering - `task.taskState` can already have moved if the tool ran earlier in this
  // same loop, and a tool spec that changed mid-loop would describe a step the model is no longer on.
  // The state the turn's tools are offered for: where it started, unless a step action moved it before
  // the model ran, in which case the model starts from where the action left it.
  const toolState = taskContext
    ? (actionsMovedAtStart ? taskContext.task.taskState : (taskContext.initialState ?? taskContext.task.taskState))
    : undefined;
  // ── A DELIVERING STEP ON A MODEL OF ITS OWN WRITES ITS OWN DOCUMENT (ADR-064 decision B) ─────────────────────────
  //
  // The loop moves onto the step's model once the task enters it, so the document is written there rather than on the
  // move: a move into such a step from a turn running on another model is made without the document, and the step's
  // model declares it with `deliver_document`. Where the models are the same the document rides the move. Only the
  // turn's own task: the loop follows its step, never a redirected one's.
  const writesOwnDocument = (runningModel: string) => (state: string): boolean => {
    if (!config.stepModel || !taskContext) return false;
    const type = taskContext.task.taskType;
    return documentWrittenOnStep(stepOutputOf(taskContext.machines[type ?? '']?.states?.[state]), config.stepModel(type, state), runningModel);
  };
  const taskToolSpecs = taskContext
    ? taskToolSpecsFor(
      taskContext.task.taskType,
      taskContext.machines,
      toolState,
      // So the tool can name one of them. Absent or singular ⇒ no `task_id` field at all, and the
      // ordinary single-task turn is offered exactly the tool it always was.
      taskContext.referentCandidateIds,
      config.stepModel ? writesOwnDocument(config.model) : undefined,
    ).filter((spec) => !(taskContext.requesterMoves?.length && toolSpecName(spec as never) === DELIVER_DOCUMENT_TOOL_NAME))
      // A STATE THAT DECLARES ITS AUTOMATIC MOVE (G39) IS MOVED BY THE RUNTIME ONCE ITS TURN HAS ANSWERED, so the model is not
      // offered the move: taking it mid-turn would end the turn under the next state's prompt, and lose the step's answer.
      .filter((spec) => !(toolSpecName(spec as never) === ADVANCE_TASK_STATE_TOOL_NAME && taskContext.machines[taskContext.task.taskType ?? '']?.states?.[toolState ?? '']?.auto))
    : [];
  // Combined tool surface: company-context + corporate-travel (both executed in-loop) + work-item tools
  // (intercepted as proposals, never executed here) + task tools. Each is gated by its RUNTIME availability
  // (companyToolOn / travelToolOn / enableEditTools / an active task).
  const rawToolSpecs = [
    ...(companyToolOn ? COMPANY_CONTEXT_TOOL_CONFIG.tools : []),
    ...(platformToolOn ? PLATFORM_INFO_TOOL_CONFIG.tools : []),
    ...(travelToolOn ? [CORPORATE_TRAVEL_TOOL_SPEC] : []),
    ...(enableEditTools ? WORK_ITEM_TOOL_CONFIG.tools : []),
    ...taskToolSpecs,
    // A REQUESTER'S TURN on a task another person holds takes only the requester's moves (WT114), so it opens no request.
    ...(taskContext && config.newRequest?.intents.length && !taskContext.requesterMoves?.length ? [openNewRequestToolSpec(config.newRequest.intents)] : []),
    // Read-only, from rows already in hand, so it is offered whenever the turn supplied them.
    ...(config.openWorkSummary ? [OPEN_WORK_SUMMARY_TOOL_SPEC] : []),
    // OFFERED ONLY WHEN THE TURN ACTS AS AN ASSISTANT, because the read runs under that identity and a tool the
    // model can call and never satisfy is worse than one it cannot see: it produces an answer that
    // explains a boundary to the person as though it were a fault. The profile's allowlist narrows
    // this further, so an assistant whose role has the grant still only gets the tool if its version
    // selects it, and a role the registry does not name for it (`roles`) is not offered it at all.
    ...(healthToolOn ? DEPLOYMENT_HEALTH_TOOL_CONFIG.tools : []),
    ...DASHBOARD_TOOL_SPECS.filter((s) => dashboardOn(s.toolSpec.name)),
    ...(config.meetingInvites ? [MEETING_INVITES_TOOL_SPEC] : []),
    ...(config.personRequest ? [PERSON_REQUEST_TOOL_SPEC] : []),
    ...(config.callRequest ? [CALL_REQUEST_TOOL_SPEC] : []),
    ...(config.linkReader ? [readLinkToolSpec(config.linkReader.links)] : []),
    ...(config.meetingScheduler ? meetingToolSpecs(config.meetingScheduler.offered) : []),
  ];
  // SPEC-ASSISTANT-CONFIG §4 — tools are PER-PROFILE: the active version's `tools` allowlist gates which of
  // the runtime-available tools this assistant may actually use. The allowlist INTERSECTS availability (a
  // tool the profile permits is still only offered when its precondition holds). `undefined` ⇒ all available
  // (legacy/unset), so an unconfigured profile behaves exactly as before.
  // THE READING TOOL IS NOT A CAPABILITY, SO THE PROFILE ALLOWLIST DOES NOT GATE IT.
  //
  // Every other tool here is something a deployment grants or withholds - reading company context,
  // searching travel, editing a work item. This one is the platform's own OUTPUT CONTRACT: it is how
  // a reading is recorded at all. Putting it behind the allowlist would let an assistant be configured
  // into a state where it can be asked to read a queue and has no way to answer, and the symptom would
  // be a drain silently falling to the derived floor on every turn - which is precisely the failure
  // that already happened once with the text markers, and took a deployment to notice.
  //
  // It is also side-effect free, which is what keeps it inside the read-only guard the triage surface
  // is built on: it records a decision, it does not act on one.
  // THE REWRITE DECLARATION TRAVELS WITH THE ADVANCE TOOL. `deliver_document` is the second half of
  // how a task hands over a document, so a profile that grants `advance_task_state` grants it too; a
  // profile written before it existed would otherwise filter it out and leave a delivering step with
  // no way to declare a rewrite.
  // A NEW REQUEST MID-TASK TRAVELS WITH IT TOO (WT106): it is how a task's turn hands a different request its own task.
  const turnAllowedTools = config.tools && config.tools.includes(ADVANCE_TASK_STATE_TOOL_NAME)
    ? [...new Set([...config.tools, DELIVER_DOCUMENT_TOOL_NAME, OPEN_NEW_REQUEST_TOOL_NAME])]
    : config.tools;
  // THE STEP NARROWS IT AGAIN (SPEC-TASK-STATE-TRANSITIONS FR28): a state that declares `tools` is offered
  // the intersection, never more, with the task tools kept. Absent, nothing changes.
  const allowedTools = toolsForStep(
    turnAllowedTools,
    taskContext ? taskContext.machines[taskContext.task.taskType ?? '']?.states?.[toolState ?? ''] : undefined,
  );
  // Company-context DIGEST (ADR-017): when the company-context tool is on, prepend
  // the always-present per-classification manifest (titles + one-line descriptions of the
  // documents this classification may read) so the model knows WHAT company context exists
  // and can fetch specifics, instead of guessing. Warm-cached + classification-scoped like
  // the documents themselves; empty string when no digest is present.
  //
  // INSIDE THE CACHED PREFIX. The menu depends only on the classification and the assistant's role
  // scope, so it is as stable as the persona and is placed at the end of the cacheable prefix rather
  // than in the per-turn suffix.
  //
  // ONLY WHERE THE TOOL IS OFFERED: the menu names documents the model fetches with `load_company_context`, so it is
  // placed when that tool is offered this turn (the role reads company context and the turn's allowlist, narrowed by
  // its step, includes it), and not where the model could never fetch what it names.
  const companyMenuOn = companyToolOn
    && filterToolSpecsByProfile(COMPANY_CONTEXT_TOOL_CONFIG.tools, allowedTools).length > 0;
  if (companyMenuOn) {
    try {
      const digestHint = buildDigestHint(
        await loadContextDigest(companyContextBucket, config.userType, {
          prefixes: roleContextPrefixes,
          credentials: roleContextCredentials ?? undefined,
        }),
      );
      if (digestHint) {
        ({ systemPrompt, cacheablePrefixLength: cacheableSystemPrefixLength } =
          insertIntoCacheablePrefix(systemPrompt, digestHint, cacheableSystemPrefixLength));
      }
    } catch (err) {
      console.warn('[async-core] context digest failed (non-fatal):', err);
    }
  }
  const offeredToolSpecs = [
    ...filterToolSpecsByProfile(rawToolSpecs, allowedTools),
    ...(config.readingOf?.length ? [readingToolSpec(config.readingOf)] : []),
    // THE DELEGATE TOOL IS OFFERED WHERE THE VERSION DECLARES A FAN-OUT FOR THIS INTENT, and nowhere else
    // (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 3): the declaration is the switch, so the allowlist does not gate it.
    ...(config.delegation ? [delegateSubtasksToolSpec(config.delegation.block)] : []),
  ];
  const useTools = offeredToolSpecs.length > 0;
  const toolConfig = useTools ? { tools: offeredToolSpecs } : undefined;
  // THE OFFERED SET IS THE DISPATCH ALLOWLIST. A call the model makes is dispatched only when its tool is one this
  // turn offered: the profile's allowlist, narrowed by the step, among the tools whose runtime precondition holds.
  const offeredToolNames = new Set(offeredToolSpecs.map(toolSpecName));

  // ── A RETRIED ATTEMPT REPLAYS ADVANCES THAT ARE ALREADY WRITTEN ─────────────────────────────────
  //
  // `invokeBedrockWithFallback` retries a throttle, and falls back, by calling this function again from
  // the top with the same `taskContext`. The tool loop is not resumable, so the model is shown the same
  // messages and the same tool spec (`initialState`) and asks for the same transitions again - while
  // the first attempt's writes have already landed and `taskContext.task.taskState` has moved. The
  // replayed request was then authorized against the MOVED state: refused as illegal, which told the
  // model a transition that happened had failed, or, where the moved state had an edge of that name,
  // written a second time.
  //
  // So the transitions an earlier attempt of THIS turn applied are matched, in order, against what
  // this attempt asks for. A match is answered with the result that was written, and nothing is
  // written again or acted on again (a merge is not re-run). The first request that differs ends the
  // replay, and from there every request is authorized and written as usual.
  const appliedBeforeThisAttempt = [...(taskContext?.transitions ?? [])];
  let replayCursor = 0;

  let inputTokens = 0;
  let outputTokens = 0;
  let response = '';
  // The reading this turn recorded, when it was a triage turn and the model used the tool.
  let capturedReading: Record<string, unknown> | undefined;
  /** Whether this turn already opened a new request (WT106): one message is one request. */
  let newRequestOpened = false;
  // Per-step telemetry (SPEC-MESSAGE-METADATA-CODEBOOK.md "tracking each step";
  // ADR-016): one ConverseStep per Converse iteration of the self-hosted tool loop
  // (generate / tool-use / answer). Persisted out-of-band only — never on the
  // size-capped Chime Metadata. estCostUsd is resolved by makeConverseStep.
  const steps: ConverseStep[] = [];
  // What each call asked for and got back, for the tool judge (SPEC-EVALUATION Appendix C3).
  const toolCalls: ToolCallRecord[] = [];
  // A step action run before the model is a step of this turn too, recorded as the platform's.
  steps.push(...pendingActionSteps.splice(0));

  // Input-side guardrail — engages the PROMPT_ATTACK (prompt-injection) filter and
  // the input content filters, which Bedrock evaluates ONLY on input. Runs before
  // any model call and short-circuits on a prompt attack (no tokens spent). Fails
  // OPEN on a guardrail outage. Pairs with applyOutputGuardrail below (input +
  // output = full coverage). See docs/IDENTITY-AND-ACCESS-MODEL.md §8.
  // WHAT GETS SCORED: this turn's own human input when the caller can name it, and only otherwise the
  // last user-role entry in the transcript. Those two stop being the same thing once a channel holds a
  // second assistant - see `AsyncProcessorConfig.userTurnText` and ADR-027.
  // The FALLBACK reads a consolidated entry, which since ADR-027 may carry speaker labels. Strip them
  // before scoring: a label is platform text, not something the sender submitted, and letting it reach
  // the filter would mean a participant's display name could influence whether a turn is blocked.
  const latestUserText = config.userTurnText
    ?? stripAttribution([...messages].reverse().find((m) => m.role === 'user')?.content ?? '');
  // A /battle round-2 rebuttal is orchestrator-triggered with no new user input (the prompt was already
  // guardrail-checked on round 1), so skipping the INPUT guardrail here avoids inconsistently blocking a
  // rebuttal whose prompt round-1 already allowed. The output guardrail still runs. See AsyncProcessorConfig.
  const inputGuard = config.skipInputGuardrail
    ? { blocked: false, message: '', findings: [] as string[] }
    : await applyInputGuardrail(latestUserText, config.guardrailId, config.copy);
  if (inputGuard.blocked) {
    // WHAT WAS SCORED, IN SHAPE ONLY. Three deploys have now been spent inferring why a triage turn
    // was blocked, twice wrongly, because the log said THAT it blocked and nothing about what it
    // read. Lengths and presence, never the text: the whole reason this path exists is that the text
    // belongs to a person.
    //
    // `scoredIsWholePrompt` is the one that matters. True means the caller did not name the human
    // half and the guardrail fell back to the assembled contract - which is the shape the
    // prompt-attack filter fires on, and the bug this diagnostic exists to confirm or kill.
    const fallbackText = stripAttribution(
      [...messages].reverse().find((m) => m.role === 'user')?.content ?? '',
    );
    console.warn('[AsyncProcessor] input guardrail intervened; blocking turn before model call', {
      scoredChars: latestUserText.length,
      callerNamedTheHumanHalf: typeof config.userTurnText === 'string',
      namedChars: config.userTurnText?.length ?? 0,
      scoredIsWholePrompt: latestUserText === fallbackText,
      fallbackChars: fallbackText.length,
    });
    // The STRUCTURAL fact rides the result. Flattening it into text made a blocked turn
    // indistinguishable from an answer to every consumer once the guardrail carried custom
    // blockedInputMessaging (the prefix test below only ever matched the default copy).
    return { response: inputGuard.message, inputTokens: 0, outputTokens: 0, bedrockTime: Date.now() - bedrockStart, modelMs: 0, toolMs: 0, steps, inputGuardBlocked: true, guardrailFindings: inputGuard.findings, model: config.model };
  }

  // model_ms / tool_ms split (LATENCY-TARGETS.md): iterStart->iterEnd brackets ONLY the Converse
  // model call; tool execution runs after iterEnd and is timed separately below. Their sum plus the
  // guardrails reconciles to bedrockTime (latency_ms).
  let modelMs = 0;
  let toolMs = 0;
  // The model each iteration runs on: the turn's, until an advance lands the task in a step with a model of its own.
  let loopModel = config.model;
  // The step's choice the loop moved onto, which the turn's follow-on calls and its record follow.
  let enteredStep: StepModelChoice | undefined;
  // A move left the document to the step it entered (ADR-064 decision B): writing it is one more call of this turn.
  let documentLeftToStep = false;
  // THE LAST TEXT THE MODEL WROTE BESIDE A TOOL CALL. A model that finishes the work in the same message as its
  // closing tool call (the brief written beside the advance to `completed`) and then ends on an empty message has
  // said its answer already; dropping it left the person a "that is done" with no brief (measured on dev
  // 2026-10-31). Only the last one is kept, so a lead-in such as "let me look that up" never becomes the reply
  // where a later message said more.
  let textBesideTool = '';
  // THE MOVE THE TURN OWES (SPEC-TASK-STATE-TRANSITIONS §7a): asked for at most once per turn, when the model ends its
  // answer on a step whose required tools ran and no move was taken. What it had written is kept as the reply.
  let owedAsked = false;
  // The fan-out this turn handed its placeholder to, once `delegate_subtasks` dispatched one.
  let handedOffTo: string | undefined;
  let replyBeforeOwed = '';
  let movesBeforeOwed = 0;
  for (let iter = 0; ; iter++) {
    if (iter > 0 && config.stepModel && taskContext) {
      const next = config.stepModel(taskContext.task.taskType, taskContext.task.taskState);
      if (next && next.modelId !== loopModel) {
        console.log('[AsyncProcessor] the task entered a step with a model of its own; the loop continues on it', {
          state: taskContext.task.taskState, from: loopModel, to: next.modelId, chosenBy: next.from,
        });
        loopModel = next.modelId;
        enteredStep = next;
      }
    }
    const iterStart = Date.now();
    const bedrockResponse = await bedrockClient.send(new ConverseCommand({
      modelId: loopModel,
      system: buildSystemBlocks(systemPrompt, cacheableSystemPrefixLength, loopModel) as unknown as ConverseCommandInput['system'],
      messages: convMessages as unknown as ConverseCommandInput['messages'],
      inferenceConfig: {
        maxTokens: config.maxTokens,
        temperature: config.temperature ?? 0.7,
      },
      ...(useTools
        ? { toolConfig: toolConfig as unknown as ConverseCommandInput['toolConfig'] }
        : {}),
    }));
    const iterEnd = Date.now();
    modelMs += iterEnd - iterStart; // this iteration's model-inference time (the ConverseCommand)

    const callIn = bedrockResponse.usage?.inputTokens ?? 0;
    const callOut = bedrockResponse.usage?.outputTokens ?? 0;
    const callCacheRead = bedrockResponse.usage?.cacheReadInputTokens ?? 0;
    const callCacheWrite = bedrockResponse.usage?.cacheWriteInputTokens ?? 0;
    inputTokens += callIn;
    outputTokens += callOut;
    const outMessage = bedrockResponse.output?.message as
      | { content?: Array<Record<string, unknown>> }
      | undefined;
    // Label this step by what the model did: a generation that answers vs. a
    // tool-use round. Refined below once we know which branch we take.
    const callStep = (stepLabel: string, tools?: ToolStepOutcome[]) =>
      makeConverseStep({
        stepLabel,
        modelId: loopModel,
        startedAt: new Date(iterStart).toISOString(),
        endedAt: new Date(iterEnd).toISOString(),
        tokensIn: callIn,
        tokensOut: callOut,
        ...(callCacheRead > 0 ? { cacheReadTokens: callCacheRead } : {}),
        ...(callCacheWrite > 0 ? { cacheWriteTokens: callCacheWrite } : {}),
        tools,
      });
    const pushStep = (stepLabel: string, tools?: ToolStepOutcome[]) => steps.push(callStep(stepLabel, tools));

    if (useTools && bedrockResponse.stopReason === 'tool_use' && iter < MAX_TOOL_ITERATIONS + (documentLeftToStep ? 1 : 0) + (owedAsked ? OWED_MOVE_ITERATIONS : 0)) {
      // Propose-and-confirm: if the model called a work-item tool, DO NOT execute it.
      // Capture the proposed {op,args}, emit it as a marker beside the model's text, and end the
      // turn — the user confirms in the widget, which then calls the host apply endpoint.
      let proposal: { name: string; input: Record<string, unknown> } | undefined;
      for (const block of outMessage?.content ?? []) {
        const tu = (block as { toolUse?: { name?: string; input?: Record<string, unknown> } }).toolUse;
        if (tu?.name && WORK_ITEM_TOOL_NAMES.has(tu.name) && offeredToolNames.has(tu.name)) { proposal = { name: tu.name, input: tu.input ?? {} }; break; }
      }
      if (proposal) {
        const lead = firstText(outMessage) || "Here's the change I'd make — review and apply it when you're ready.";
        response = `${lead}\n\n${proposalMarker(proposal.name, proposal.input)}`;
        // SPEC-TASK-STATE-TRANSITIONS §5: the proposal itself drives place_item collecting->confirming
        // via the authorized path (coupled to the tool success, not the marker). No-op for other tasks.
        await advancePlaceItemOnProposal(taskContext);
        pushStep(`tool-propose:${proposal.name}`);
        break;
      }
      // Otherwise: execute company-context tool(s) and let the model continue.
      // Echo the assistant turn (carries the toolUse blocks), then answer each
      // tool call with a toolResult and let the model continue.
      convMessages.push(bedrockResponse.output!.message as unknown as Record<string, unknown>);
      const toolResults: Array<Record<string, unknown>> = [];
      // P2 (SPEC-ADMIN-CONSOLE-EFFECTIVENESS): per-tool outcome for this iteration — name + success +
      // bounded error class, no payloads — so tool-error rate is queryable off the step, not greppable.
      const toolOutcomes: ToolStepOutcome[] = [];
      const toolExecStart = Date.now(); // time the tool-execution block (runs after the model call)
      for (const block of outMessage?.content ?? []) {
        const toolUse = (block as { toolUse?: { toolUseId?: string; name?: string } }).toolUse;
        if (!toolUse) continue;
        const callInput = (block as { toolUse?: { input?: Record<string, unknown> } }).toolUse?.input ?? {};
        let payload: Record<string, unknown>;
        try {
          const toolInput = (block as { toolUse?: { input?: Record<string, unknown> } }).toolUse?.input ?? {};
          // THE STEP'S TOOLS, CHECKED AGAIN AT THE CALL (SPEC-TASK-STATE-TRANSITIONS FR28). The turn was
          // offered only the step's tools, but an advance earlier in this loop can land the task in a step
          // that declares fewer, and a declared narrowing has to hold whichever step the call arrives in.
          // A refusal by the workflow's declaration, recorded as `workflow_refusal`.
          const stepNow = taskContext
            ? taskContext.machines[taskContext.task.taskType ?? '']?.states?.[taskContext.task.taskState ?? '']
            : undefined;
          let executed: Record<string, unknown> | undefined;
          // The step's own declaration answers first, so a call outside it is recorded as the workflow's refusal; any
          // other call this turn did not offer is refused before anything runs. The delegate tool is the version's own
          // switch for the intent, offered whatever the step lists (section 3 of DESIGN-MULTI-AGENT-STRANDS-RUNTIME), so a
          // step's narrowing does not refuse it: an incident's first look fans out from a step that declares its read tools.
          const delegateDeclared = toolUse.name === DELEGATE_SUBTASKS_TOOL_NAME && !!config.delegation;
          if (toolUse.name !== READING_TOOL_NAME && !delegateDeclared && !toolAllowedInStep(toolUse.name ?? '', stepNow)) {
            payload = toolNotInStepPayload(toolUse.name ?? '', taskContext?.task.taskState ?? '', stepNow);
          } else if (!offeredToolNames.has(toolUse.name ?? '')) {
            payload = { error: `tool not offered on this turn: ${toolUse.name}` };
          } else if (toolUse.name === DELEGATE_SUBTASKS_TOOL_NAME && config.delegation) {
            // A FAN-OUT: checked against the version's block (an over-limit list is refused, never truncated), then
            // recorded and handed to the coordinator, which owns the placeholder from here (section 6.1).
            const checked = checkDelegateInput(toolInput, config.delegation.block);
            if ('refusal' in checked) {
              payload = { error: checked.refusal };
            } else {
              const out = await config.delegation.dispatch({
                input: checked.input,
                systemPrompt,
                // THIS ITERATION'S TOOL TIME SO FAR, which is added to the turn's only after its tools have run.
                usage: { model: loopModel, inputTokens, outputTokens, modelMs, toolMs: toolMs + (Date.now() - toolExecStart) },
                // WHAT THE REPLY'S RECORD NAMES, which this turn's own record would have: the run, the asking step and the process the
                // task belongs to, and each model call so far with its own model and prompt cache. The coordinator writes the reply's
                // record, so a fanned-out stage is priced and attributed as a turn that answered itself is.
                attribution: taskRunAttribution(taskContext),
                // THE CALL THAT ASKED FOR THE FAN-OUT among them, with its own cache tokens: it is recorded on this turn only once the
                // loop ends, after the coordinator was handed the record.
                steps: [...steps, callStep('tool:' + DELEGATE_SUBTASKS_TOOL_NAME)],
                // THE STEP THE CALL ARRIVED IN, so the settle takes its declared move once the fan-out answered.
                ...(taskContext?.task.taskId && taskContext.task.taskType && taskContext.task.taskState
                  ? { task: {
                    taskId: taskContext.task.taskId, taskType: taskContext.task.taskType, state: taskContext.task.taskState,
                    // THE ENTRY OF THAT STEP, so the settle moves only the entry the fan-out was dispatched from.
                    entry: stepEntryOfTurn(taskContext),
                    ...(taskContext.requesterMoves?.length ? { requesterTurn: true } : {}),
                  } }
                  : {}),
              });
              if ('refusal' in out) payload = { error: out.refusal };
              else {
                handedOffTo = out.handedOff;
                payload = { handedOff: true };
                // A REQUIRED FAN-OUT IS RECORDED AS ANY REQUIRED TOOL IS, once it was dispatched from the step that requires it.
                await recordRequiredToolRun(taskContext, DELEGATE_SUBTASKS_TOOL_NAME);
              }
            }
          } else if (toolUse.name === READING_TOOL_NAME) {
            // RECORDED, NOT EXECUTED. The reading is the turn's answer, and what happens next -
            // tasks, the proposal, clearing the queue - is platform machinery the model does not
            // drive. The tool result says only that it was received, so the loop has something to
            // return and the model has nothing further to do.
            capturedReading = toolInput;
            // THE RESULT SAYS WHAT COMES NEXT, because this is where a model looks after calling.
            //
            // A bare `{recorded: true}` left it with a success and no instruction, and some turns
            // answered by calling again - reaching the three-iteration cap with a tool block and no
            // text, so the turn logged "the model returned no text; there is nothing to answer with"
            // and the person got a proposal composed from the items instead of the assistant's own
            // words. The directive already asks for the proposal; saying it again HERE is what makes
            // it the obvious next move rather than something read a while ago.
            payload = {
              recorded: true,
              next: 'Your reading is recorded. Do not call this again. Now write the proposal to the '
                + 'person, in your own voice and in the language of the conversation.',
            } as Record<string, unknown>;
          } else if ((executed = await runExecutableTool(toolUse.name ?? '', toolInput)) !== undefined) {
            payload = executed;
            // A STEP'S REQUIRED TOOL THAT SUCCEEDED is recorded on the task, once per entry (ADR-064 decision 3).
            if (!payload.error && !payload.unavailable) await recordRequiredToolRun(taskContext, toolUse.name ?? '');
          } else if (taskContext && toolUse.name === OPEN_NEW_REQUEST_TOOL_NAME && config.newRequest && !taskContext.requesterMoves?.length) {
            // A NEW REQUEST MID-TASK (WT106): opened as its own task through the turn's door; the task the turn is on does
            // not move. Held to the offered intents, once per turn.
            const asked = newRequestOf(toolInput, config.newRequest.intents);
            if ('error' in asked) {
              payload = { error: asked.error };
            } else if (newRequestOpened) {
              payload = { error: 'a new request is already open from this message' };
            } else {
              const opened = await config.newRequest.open(asked.intent, asked.request).catch((err) => {
                console.warn('[AsyncProcessor] a new request could not be opened', { err: (err as Error)?.message });
                return null;
              });
              newRequestOpened = !!opened;
              payload = opened
                ? { opened: true, intent: asked.intent, ...(opened.taskRef ? { ref: opened.taskRef } : {}), next: 'Tell the person the new request is open; the current task is unchanged.' }
                : { error: 'the new request could not be opened; tell the person and carry on with the current task' };
            }
          } else if (taskContext && toolUse.name === DELIVER_DOCUMENT_TOOL_NAME && taskContext.requesterMoves?.length) {
            // THE DELIVERABLE IS THE HOLDER'S (WT114): a requester's turn on a task another person holds declares no document.
            payload = { error: 'This task is held by someone else, so its document is theirs to hand over.' };
          } else if (taskContext && toolUse.name === DELIVER_DOCUMENT_TOOL_NAME) {
            // A REWRITE INSIDE A DELIVERING STEP, declared. The task does not move; the document is
            // recorded for the delivery gate, which packages it and only it. Always the turn's own
            // task: a redirect names work to MOVE, and this moves nothing.
            const declared = handleDeliverDocumentTool({
              task: taskContext.task, input: toolInput, machines: taskContext.machines,
              ...(taskContext.templates ? { templates: taskContext.templates } : {}),
            });
            if (declared.document) {
              taskContext.declaredDocument = declared.document;
              taskContext.declaredTemplate = declared.template;
            }
            payload = declared.payload;
          } else if (taskContext && toolUse.name === ADVANCE_TASK_STATE_TOOL_NAME) {
            // SPEC-TASK-STATE-TRANSITIONS §3: authorize + persist the requested transition. On
            // success reflect the new state so later iterations see it, and record the applied
            // transition on the shared context (for analytics + the shadow comparison). An
            // unauthorized request returns an error the model can read and recover from in-loop.
            // ── THE TASK THE MODEL NAMED, WHEN IT NAMED ONE (ADR-024 D7) ──────────────────
            //
            // `taskContext.task` is the runtime's PROPOSAL: the best-ranked of this person's open
            // work. Ranking sees the work, not the message, so when several are open the model is
            // told the candidates and may say which this message is actually about.
            //
            // CHECKED AGAINST THE ALLOWLIST even though the schema already enumerates it. The enum
            // is a constraint on a model, not a boundary: what makes this safe is that the id is
            // one the ROUTER put in the list, from this person's own partition in this
            // conversation. An id that is not on it is ignored and the proposal stands.
            const named = typeof toolInput.task_id === 'string' ? toolInput.task_id.trim() : '';
            const redirected = named && named !== taskContext.task.taskId
              && (taskContext.referentCandidateIds ?? []).includes(named)
              ? await getTask(named, taskContext.task.channelArn).catch(() => null)
              : null;
            // ── A NAME THAT DID NOT RESOLVE IS REFUSED, NOT RETARGETED (code review, 2026-09-04) ──
            //
            // This fell back to the ASSUMED task whenever the named id was outside the allowlist or
            // could not be loaded. That is the worst of the three options: the model chose `to_state`
            // for a DIFFERENT machine, and several of these machines share state names -
            // `queued_clarification.asked` and `work_still_wanted.asked` both accept `dropped` - so a
            // redirect aimed at "is this still wanted" would terminate the open clarification instead.
            //
            // Refusing returns an error the model can read and correct from, in the same loop. Silently
            // moving the wrong row cannot be corrected, because nothing downstream knows it happened.
            // ── NAMING THE TASK THE TURN IS ALREADY ON IS AGREEMENT, NOT A REDIRECT ──────────
            //
            // `redirected` is only computed when the named id DIFFERS from the assumed one, so when
            // the model named the task the turn is already on it stayed null and this refusal fired
            // on the commonest correct answer there is. The enum the model is shown is
            // `referentCandidateIds`, and the router sends that list only when it already contains
            // the assumed `taskId` (lambda/src/lib/router/workflow-runs.ts:886) - so the current task is ALWAYS
            // one of the offered values, and picking it returned `unknown_task_id`. No transition
            // was applied and every reader keyed on `taskContext.transitions` saw a turn that
            // advanced nothing.
            //
            // The condition this refusal was written for is "named something, and it did not
            // resolve to another task". Agreement is neither.
            if (named && named !== taskContext.task.taskId && !redirected) {
              console.warn('[AsyncProcessor][task] a named task did not resolve; refusing the advance', {
                assumed: taskContext.task.taskId, named,
              });
              payload = {
                error: 'unknown_task_id',
                message: 'That task id is not one of the open items in this conversation. Name one of '
                  + 'the ids you were given, or do not call this tool.',
              } as Record<string, unknown>;
            } else {
            const targetTask = redirected ?? taskContext.task;
            const requestedState = typeof toolInput.to_state === 'string' ? toolInput.to_state.trim() : '';
            const replayed = appliedBeforeThisAttempt[replayCursor];
            if (
              replayed && requestedState && replayed.to === requestedState
              && (replayed.taskId ?? taskContext.task.taskId) === targetTask.taskId
            ) {
              replayCursor++;
              const terminal = (taskContext.machines ?? DEFAULT_TASK_STATE_MACHINES)[targetTask.taskType ?? '']
                ?.states?.[replayed.to]?.terminal;
              console.log('[AsyncProcessor][task] a retried attempt replayed an advance already written; not applied again', {
                taskId: targetTask.taskId, from: replayed.from, to: replayed.to,
              });
              // The document rides the replayed call too: the first attempt's declaration may have
              // been written before the throttle, but this attempt is the one whose reply is posted.
              // AND SO DOES ITS TEMPLATE, or that one delivery would go out unchecked against the
              // template the delivering step declares (SPEC-DOCUMENT-TEMPLATES FR6).
              if (!replayed.taskId) {
                const replayedDeclaration = declarationForReplayedAdvance({
                  machine: (taskContext.machines ?? DEFAULT_TASK_STATE_MACHINES)[targetTask.taskType ?? ''],
                  from: replayed.from,
                  to: replayed.to,
                  details: targetTask.details,
                  templates: taskContext.templates,
                  ...(typeof toolInput.document === 'string' ? { document: toolInput.document } : {}),
                  writtenOnStep: writesOwnDocument(loopModel)(replayed.to),
                });
                if (replayedDeclaration.document) {
                  taskContext.declaredDocument = replayedDeclaration.document;
                  taskContext.declaredTemplate = replayedDeclaration.template;
                }
              }
              payload = { ok: true, from: replayed.from, to: replayed.to, ...(terminal ? { terminal } : {}) };
            } else {
            replayCursor = appliedBeforeThisAttempt.length;
            if (redirected) {
              console.log('[AsyncProcessor][task] the model named a different piece of open work', {
                assumed: taskContext.task.taskId, named: targetTask.taskId,
              });
            }
            // ── WAS THE STEP THIS TASK IS ON ENTERED ON THIS TURN? ─────────────────────────────
            //
            // Read from the loop's own record, never from the text. The turn's own task: entered here
            // when this turn already moved it (the last untagged transition landed on its state), or,
            // having not moved it, when this turn opened it. A redirected task: only when this turn
            // already moved that task here, since a redirect names work that existed before the turn.
            const movedHere = (taskContext.transitions ?? [])
              .filter((t) => (redirected ? t.taskId === targetTask.taskId : !t.taskId));
            const stateEnteredThisTurn = movedHere.length > 0
              ? movedHere[movedHere.length - 1].to === targetTask.taskState
              : (!redirected && Boolean(taskContext.openedThisTurn));
            const { payload: taskPayload, result, details: writtenDetails, document: declaredDocument, template: declaredTemplate } = await handleAdvanceTaskStateTool({
              task: targetTask,
              input: toolInput,
              machines: taskContext.machines,
              messageId: taskContext.messageId,
              // Who to hand the task BACK to when it stops awaiting the user: this assistant. Without
              // it, an item that the person has answered stays in their queue looking unfinished.
              assistantId: taskContext.assistantId,
              stateEnteredThisTurn,
              documentAlreadyDeclared: !redirected && Boolean(taskContext.declaredDocument),
              // The step the move enters writes its own document where its model is not the one running now.
              ...(!redirected && config.stepModel ? { documentWrittenOnStep: writesOwnDocument(loopModel) } : {}),
              ...(taskContext.guidanceFor ? { guidanceFor: taskContext.guidanceFor } : {}),
              ...(taskContext.templates ? { templates: taskContext.templates } : {}),
              ...(taskContext.variables ? { variables: taskContext.variables } : {}),
              // THE REQUESTER'S LIMIT FOLLOWS THE TASK THE MOVE LANDS ON (WT114): the turn's own task carries the
              // turn's limit, and a redirected task carries its own, read from its row and the person writing.
              ...(() => {
                const moves = redirected
                  ? redirectRequesterMoves(targetTask, taskContext.machines, (taskContext as TurnTaskLoopContext).turnPersonId)
                  : taskContext.requesterMoves;
                return moves ? { requesterMoves: moves } : {};
              })(),
            });
            // THE DECLARED DOCUMENT IS KEPT FOR THE DELIVERY GATE, and only for the turn's own task:
            // the gate packages against the active task's machine, and a redirect's document belongs
            // to a different row.
            if (declaredDocument && !redirected) {
              taskContext.declaredDocument = declaredDocument;
              // The template it follows rides with it, so the delivery gate checks and records against the
              // same version the advance resolved (SPEC-DOCUMENT-TEMPLATES FR6, FR8).
              taskContext.declaredTemplate = declaredTemplate;
            }
            // The step's model writes the document on a call of its own, which the loop's bound makes room for.
            if (taskPayload.writes_document === true) documentLeftToStep = true;
            if (result.ok) {
              // On the target, which IS `taskContext.task` unless the model redirected - so the
              // ordinary single-task turn is byte-for-byte what it was.
              targetTask.taskState = result.to;
              // A DECLARED REOPEN RETURNS A FINISHED TASK TO RUNNING. The store wrote the status with
              // the edge; the in-memory task is updated here too, because the task-service path hands
              // back only the result, and the finalize below reads this status to tell a finished task
              // that was only talked about from one that was reopened and finished again.
              if (result.reopened) targetTask.status = 'in_progress';
              // AND WHAT THE TOOL WROTE, or a later reader in THIS turn sees a snapshot taken before
              // it ran. The delivering check is such a reader: a step that collects a requirement and
              // delivers in the same turn (`data_extraction.collecting_requirements` goes straight
              // into `extracting`, which delivers) found no agreement and enforced nothing on the very
              // turn the agreement was made. Measured live before this line existed.
              if (writtenDetails) targetTask.details = writtenDetails;
              // THE IN-MEMORY LOG LEARNS THE EDGE, as a platform action's does (`runStepActions`), so a claim or a fan-out later in
              // this turn reads the entry of the step the task is on (`entrySequenceOf`). The service re-reads the row.
              targetTask.stateHistory = [...(targetTask.stateHistory ?? []), { from: result.from, to: result.to, at: new Date().toISOString(), by: 'tool' }];
              // TAGGED WHEN IT IS NOT THE TURN'S OWN TASK, so the readers below can tell. Untagged
              // keeps the ordinary case byte-identical to what it was.
              (taskContext.transitions ??= []).push({
                from: result.from,
                to: result.to,
                ...(redirected ? { taskId: targetTask.taskId } : {}),
              });

              // ── THE STEP THAT DOES SOMETHING, NOT JUST RECORDS SOMETHING ────────────────────
              //
              // `merging` is the one state in `queued_combination` that is not a record of what was
              // said: the person agreed that two requests are one, and this is where they become one.
              // Declared as a state precisely so the action has a place to be, and so a merge that
              // failed is visible as a task sitting here rather than as a success with nothing behind
              // it.
              //
              // THIS IS NOT THE INFERENCE THE WALKER MADE. Nothing here reads what the output looked
              // like: the model DECLARED this transition on a state that awaited a person, having
              // read their answer. The runtime acts on a decision somebody made, which is the one
              // case §8 allows.
              if (targetTask.taskType === QUEUED_COMBINATION_TASK_TYPE && result.to === 'merging') {
                const mergedId = await mergeCombinedRequests({
                  task: targetTask,
                  channelArn: targetTask.channelArn,
                  responderId: taskContext.assistantId || '',
                  ...(typeof toolInput.owner_id === 'string' ? { ownerId: toolInput.owner_id } : {}),
                });
                // THE MERGE IS WHAT MOVES IT ON. Advancing regardless would record work that was
                // never opened, and the whole point of the extra state is that the two cannot
                // disagree.
                if (mergedId) {
                  const done = await advanceTaskStateTo({
                    task: targetTask, toState: 'merged', by: 'system',
                    reason: 'the requests were combined into one item',
                    machines: taskContext.machines,
                  });
                  if (done.ok) targetTask.taskState = 'merged';
                }
              }

              // ── A STEP THE WORKFLOW DECLARED THE PLATFORM RUNS (SPEC-TASK-STATE-TRANSITIONS FR29) ──
              //
              // The model moved the task into a state that declares an action, so the platform runs it
              // now, with no model call, records the outcome and takes the declared edge, and keeps
              // going while the landed state declares one too, up to the turn's bound. The model is
              // told where that left the task, with that step's guidance, so its next words are about
              // the step the workflow reached rather than the one it asked for. Only on the turn's own
              // task: a redirected task's action runs when a turn starts on it.
              if (!redirected) {
                const runs = await runStepActions(taskContext, actionEnv);
                if (runs.length) {
                  pendingActionSteps.push(...runs.map(stepActionStep));
                  const now = taskContext.task.taskState ?? '';
                  const nowDef = taskContext.machines[taskContext.task.taskType ?? '']?.states?.[now];
                  const nowFinished = Boolean(nowDef && nowDef.transitions.length === 0);
                  taskPayload.platform_actions = actionsSummary(runs);
                  if (now !== result.to) {
                    taskPayload.now_at = now;
                    taskPayload.finished = nowFinished;
                    if (nowFinished && nowDef?.terminal) taskPayload.terminal = nowDef.terminal;
                    else delete taskPayload.terminal;
                    if (nowFinished) delete taskPayload.next_states;
                    else taskPayload.next_states = nowDef?.transitions ?? [];
                    if (deliversDocument(nowDef)) taskPayload.delivers = true;
                    else delete taskPayload.delivers;
                    const nowGuidance = taskContext.guidanceFor
                      ? taskContext.guidanceFor(taskContext.task.taskType ?? '', now, taskContext.task.details).trim()
                      : (nowDef?.prompt ?? '').trim();
                    if (nowGuidance) taskPayload.guidance = nowGuidance;
                    else delete taskPayload.guidance;
                  }
                  if (taskContext.declaredTemplate?.filled) taskPayload.document_filled_by_platform = true;
                }
              }
            }
            payload = taskPayload;
            }
            }
          } else {
            payload = { error: `unknown tool: ${toolUse.name}` };
          }
        } catch (err) {
          payload = { error: err instanceof Error ? err.message : 'tool execution failed' };
        }
        // Observability: which tool the model chose and what it returned (documentCount +
        // classificationsAccessible for the context tools). Tool decisions previously lived only in
        // the analytics steps; this makes them visible in the Lambda logs for diagnosis.
        console.log('[AsyncProcessor] tool call', {
          tool: toolUse.name,
          documentCount: (payload as { documentCount?: number }).documentCount,
          classificationsAccessible: (payload as { classificationsAccessible?: unknown }).classificationsAccessible,
          error: (payload as { error?: string }).error,
        });
        // A refusal by a declared workflow rule carries `refusal` on its payload and is recorded as
        // `workflow_refusal`, apart from a failure, so the tool-error rate does not count a move the
        // workflow forbade and the model then corrected.
        toolOutcomes.push(toolStepOutcome(toolUse.name ?? 'unknown', payload));
        // The reading tool records the turn's own answer, not a call a judge should score.
        if (toolUse.name !== READING_TOOL_NAME) toolCalls.push(toolCallRecord(toolUse.name ?? 'unknown', callInput, payload));
        toolResults.push({
          toolResult: { toolUseId: toolUse.toolUseId, content: [{ json: payload }] },
        });
      }
      toolMs += Date.now() - toolExecStart; // accumulate this iteration's tool-execution time
      // HANDED OFF: the loop ends here and the coordinator answers on the placeholder. Nothing below runs for this turn.
      if (handedOffTo) {
        pushStep('tool:' + DELEGATE_SUBTASKS_TOOL_NAME, toolOutcomes);
        break;
      }
      convMessages.push({ role: 'user', content: toolResults });
      const toolNames = (outMessage?.content ?? [])
        .map((b) => (b as { toolUse?: { name?: string } }).toolUse?.name)
        .filter(Boolean) as string[];
      const beside = firstText(outMessage);
      if (beside) textBesideTool = beside;
      pushStep(toolNames.length ? `tool:${toolNames.join('+')}` : 'tool-use', toolOutcomes);
      // The step actions an advance in this iteration set off, after the model step that caused them.
      steps.push(...pendingActionSteps.splice(0));
      continue;
    }

    // AN EMPTY ANSWER SAYS WHY IT IS EMPTY.
    //
    // `firstText` returning nothing means the model produced a final message with no text block at
    // all, and until now that was indistinguishable from every other cause: a stop on max tokens, a
    // guardrail intervention, or a reply carrying only a tool block on a path that does not loop.
    // `stopReason` is read exactly once in this file - to detect tool_use - and never recorded, so a
    // person got a generic sentence and the log said nothing at all. Observed live on the split
    // answer turn, where it cost a day to get this far.
    const text = firstText(outMessage) || textBesideTool;

    // ── THE ANSWER ENDED, AND THE STEP STILL OWES ITS MOVE (SPEC-TASK-STATE-TRANSITIONS §7a) ──────────────────────
    //
    // A step whose work ran is left by the model's own move, in the turn that did the work. Decided from the record alone
    // (`owedTransitionOf`): the step is the assistant's, its required tools ran since it was entered, and the turn is
    // ending in it; never from the reply's words (tenet D11). The model is asked once, in this turn, as a continuation of
    // its own loop; it takes the move, or ends without one where the step's work is not done. The reply it already wrote
    // is the reply.
    if (owedAsked) {
      const moved = (taskContext?.transitions ?? []).filter((t) => !t.taskId).length > movesBeforeOwed;
      const added = moved ? text : '';
      console.log('[AsyncProcessor][task] the owed move was asked for', {
        taskId: taskContext?.task.taskId, moved, to: taskContext?.task.taskState, added: added.length > 0,
      });
      response = added ? `${replyBeforeOwed}\n\n${added}` : replyBeforeOwed;
      pushStep('generate');
      break;
    }
    const ended = bedrockResponse.stopReason === 'end_turn' || bedrockResponse.stopReason === 'stop_sequence';
    const owed = useTools && ended && text && taskContext && !taskContext.requesterMoves?.length
      && offeredToolNames.has(ADVANCE_TASK_STATE_TOOL_NAME)
      ? owedTransitionOf(taskContext.task, taskContext.machines)
      : null;
    // EVERY TASK TURN'S DECISION IS RECORDED, with each fact it read and none of what was written, so a turn that ends
    // on a step without being asked for its move says which fact held it back.
    if (taskContext) {
      const t = taskContext.task;
      const stepDef = taskContext.machines[t.taskType ?? '']?.states?.[t.taskState ?? ''];
      console.log('[AsyncProcessor][task] owed-move check', {
        taskId: t.taskId, taskType: t.taskType, state: t.taskState, status: t.status,
        owed: !!owed, useTools, stopReason: bedrockResponse.stopReason, hasText: !!text,
        requesterTurn: !!taskContext.requesterMoves?.length,
        advanceOffered: offeredToolNames.has(ADVANCE_TASK_STATE_TOOL_NAME),
        machineHasStep: !!stepDef, requiresTool: stepDef?.requiresTool ?? [],
        actionRuns: t.actionRuns ?? [], historyEntries: t.stateHistory?.length ?? 0,
        movesThisTurn: (taskContext.transitions ?? []).filter((m) => !m.taskId).length,
      });
    }
    if (owed && taskContext) {
      owedAsked = true;
      replyBeforeOwed = text;
      movesBeforeOwed = (taskContext.transitions ?? []).filter((t) => !t.taskId).length;
      console.log('[AsyncProcessor][task] the answer ended owing a move out of its step; asking for it once', {
        taskId: taskContext.task.taskId, state: owed.state, next: owed.next,
      });
      pushStep('generate:owed-move');
      convMessages.push(bedrockResponse.output!.message as unknown as Record<string, unknown>);
      convMessages.push({ role: 'user', content: [{ text: owedTransitionPrompt(owed) }] });
      textBesideTool = '';
      continue;
    }
    if (!text) {
      console.error('[AsyncProcessor] the model returned no text; there is nothing to answer with', {
        stopReason: bedrockResponse.stopReason,
        // WHICH BLOCKS CAME BACK, by kind only - never their content, which is the person's.
        blocks: ((outMessage?.content ?? []) as Array<Record<string, unknown>>)
          .map((b) => Object.keys(b)[0] || 'unknown'),
        iteration: iter,
        model: loopModel,
        maxTokens: config.maxTokens,
        outputTokens: callOut,
      });
    }

    // WHAT IT SAYS DEPENDS ON WHETHER ANYTHING CHANGED, and it says what it CAN.
    //
    // This has now been wrong in both directions. It first said "I processed your request but got an
    // unexpected response format" - a claim that something happened when nothing had. That was
    // replaced with "nothing was changed. Please try again", which is equally false whenever a tool
    // that persists has already run. Measured on the split-answer turn: `advance_task_state` at
    // 19:59:13, this line at 19:59:15, and the split applied at 19:59:15.893. The person was told
    // nothing had changed, about a turn that changed two things, and invited to redo it.
    //
    // So the two cases are separated by a FACT the registry declares rather than by a guess here:
    //   - a tool that persists ran  -> the work was carried out, and that is all this says. No
    //     apology, no account of what it could not produce, and above all no "try again": the retry
    //     is the harm, because the work already ran.
    //   - nothing persisted        -> nothing changed, and the person needs to know to ask again.
    //
    // A proposal does not count as a change (see `changesState`): the work-item tools are
    // proposal-and-confirm, so a turn that only proposed has not altered anything yet.
    // READ FROM THE STRUCTURED OUTCOMES, not from `stepLabel`, which is for display and would put a
    // string-parse between this decision and the truth. `ok` matters as much as the name: a tool
    // that FAILED changed nothing, and saying otherwise is the over-claim in miniature.
    const toolsThatRan = steps.flatMap((s) => (s.tools ?? []).filter((t) => t.ok).map((t) => t.name));
    const changed = anyToolChangedState(toolsThatRan);
    response = text || (changed
      // IN THE ASSISTANT'S OWN VOICE where the deployment configured one (tenet D11), else the shipped
      // default in the notice catalog, which stands in until one is given.
      ? noticeLine(config.copy, 'completedWithoutSummary')
      : noticeLine(config.copy, 'nothingChanged'));
    pushStep('generate');
    break;
  }

  // A HAND-OFF ANSWERS NOTHING HERE: the coordinator posts the one reply and records the turn (section 6.1).
  if (handedOffTo) {
    return { response: '', inputTokens, outputTokens, bedrockTime: Date.now() - bedrockStart, modelMs, toolMs, steps, model: loopModel, handedOffTo,
      ...(toolCalls.length ? { toolCalls } : {}),
      ...(inputGuard.findings.length ? { guardrailFindings: inputGuard.findings } : {}) };
  }
  // Guardrail parity (ADR-011): enforce the guardrail out-of-band on
  // the final output, matching what the managed-agent path does automatically.
  response = await applyOutputGuardrail(response, config.guardrailId);
  // THE SAME OUTPUT GUARDRAIL ON THE DECLARED DOCUMENT, because it is delivered as the file. It was
  // written by the same model call as the reply and reaches the person the same way, so it is held to
  // the same check.
  if (taskContext?.declaredDocument) {
    const guardedDocument = await guardOutput(taskContext.declaredDocument, config.guardrailId);
    // A document the guardrail could not check is not delivered at all, rather than delivered as the notice.
    taskContext.declaredDocument = guardedDocument.withheld ? '' : guardedDocument.text;
  }

  const bedrockTime = Date.now() - bedrockStart;
  // THE MODEL THAT WROTE THE REPLY, and the one the turn started on where a step the task entered moved the loop.
  console.log('[AsyncProcessor] Bedrock response received', {
    model: loopModel,
    ...(loopModel !== config.model ? { startedOn: config.model } : {}),
    inputTokens,
    outputTokens,
    latencyMs: bedrockTime,
    responseLength: response.length,
    toolsEnabled: useTools,
  });

  return { response, inputTokens, outputTokens, bedrockTime, modelMs, toolMs, steps,
    model: loopModel,
    ...(enteredStep ? { enteredStep } : {}),
    ...(toolCalls.length ? { toolCalls } : {}),
    // The tools this turn was offered, by name, so "not called" is judged against what it held.
    ...(useTools ? { toolsOffered: offeredToolSpecs.map(toolSpecName).filter((n) => n && n !== READING_TOOL_NAME) } : {}),
    // THE TURN RAN, AND THE INPUT GUARDRAIL MAY STILL HAVE INTERVENED. A policy that MASKED rather
    // than blocked lets the turn proceed, so these findings exist on the path that was not stopped -
    // which is exactly the case a `blocked` boolean could never report.
    ...(inputGuard.findings.length ? { guardrailFindings: inputGuard.findings } : {}),
    ...(capturedReading ? { reading: capturedReading } : {}) };
}

/**
 * The waiting-affordance clear now lives in `battle-waiting-marker.ts` and is re-exported here.
 *
 * It moved because the RESUME stopped being its only caller: a duel that ENDS while a side is still
 * waiting has to take the affordance down too, or an ended duel goes on inviting an answer (DESIGN-BATTLE
 * 2a-i). That caller runs in an API Lambda, which cannot import this module without pulling the entire
 * generation stack along for forty lines of code.
 *
 * Re-exported rather than relocated outright so every existing importer, and the generated `.d.ts`,
 * keeps working. Imported as well as re-exported because the resume path below still calls it, and
 * `export ... from` alone creates no local binding.
 */
export { clearBattleWaitingMarker };

// ============================================================
// Error Handling
// ============================================================

/**
 * A TASK WHOSE TURN FAILED TO ANSWER is marked failed, with why. The turn that failed in place (`handleProcessingError`) and
 * the turn whose fan-out was recovered with the fail-soft reply (`fan-out-settle.ts`) take this one path.
 */
export async function failTaskOfTurn(taskId: string, channelArn: string, error: unknown): Promise<void> {
  await updateTaskStatus(taskId, channelArn, 'failed', undefined, error instanceof Error ? error.message : 'Unknown error');
}

/**
 * Handle processing errors: update placeholder with error message, mark task failed.
 */
export async function handleProcessingError(
  event: AsyncProcessorEvent,
  error: unknown,
  /** The turn's assistant's copy, when its profile was read; the line is that assistant's own. */
  copy?: AssistantCopy,
): Promise<void> {
  console.error('[AsyncProcessor] Error:', error);

  try {
    // Same resolution order as the success path: the placeholder that survived the flow's duplicate
    // guard owns the correlation, and an error notice belongs on the message the user can still see.
    // Honors an explicit /battle-resume placeholder when nothing has claimed the correlation, so an
    // error on a resumed turn lands on the reused "waiting" message rather than a new one.
    // THE BROADCAST MESSAGE WINS WHEN THERE IS ONE. It is public and, at the moment this runs,
    // still carries the bare placeholder text the broadcast posted - so it is the message a room
    // full of people is looking at. The private placeholder is a receipt; leaving the public one
    // empty to write the notice on the receipt is the wrong way round.
    const messageId = event.broadcastMessageId
      ?? await resolveDeliveryMessageId(event.correlationId, event.placeholderMessageId)
      // The SAME last resort the success path keeps: when the mapping write failed or was throttled
      // but the placeholder message exists in the channel, the mapping-only poll returns null and,
      // without this scan, the guard below skipped the update entirely - the person's "One moment..."
      // bubble sat forever with no error text, violating this function's own contract that a notice
      // lands on the message the answer would have.
      ?? await scanForPlaceholderMessage(event.channelArn, event.correlationId, event.botArn);
    if (messageId) {
      await updateMessage(
        event.channelArn,
        messageId,
        // THE ASSISTANT'S OWN LINE, never processor text (tenets P5 and D11): its profile's `turnFailed`,
        // else the shipped default in the notice catalog.
        noticeLine(copy, 'turnFailed'),
        event.botArn,
        // TERMINAL FOR THE PERSON, and deliberately not `final`. Their wait ended, but no answer was
        // produced - counting this as a completion would fold a failure's duration into the average
        // time-to-answer and make a broken turn look like a fast one.
        'error',
      );
    }
  } catch (updateError) {
    console.error('[AsyncProcessor] Failed to update with error message:', updateError);
  }

  if (event.taskId) await failTaskOfTurn(event.taskId, event.channelArn, error);

  // Surface the failure to operators (best-effort; never masks the original error).
  await sendProcessorErrorAlert(event, error);
}

/**
 * Raise a processor failure as an `ae.alert` (`lib/admin-notice.ts`). The `AdminServices` stack, when the
 * deployment declares `admin`, posts it into the admin notification channel, whose `notify` directive
 * emails the admin roster; without it the event is delivered nowhere and the log line is the record.
 *
 * Best-effort and NEVER throws: an alerting failure must not mask the original error.
 */
export async function sendProcessorErrorAlert(
  event: AsyncProcessorEvent,
  error: unknown,
): Promise<void> {
  try {
    const errorName = error instanceof Error ? error.name : 'UnknownError';
    const detail = error instanceof Error ? error.message : String(error);
    const truncated = detail.length > 200 ? `${detail.slice(0, 200)}...` : detail;
    const timestamp = new Date().toISOString();
    // THE ONE ALERT PATH (`lib/admin-notice.ts`): an alert is not something the assistant says, so it is
    // raised as a fact on the bus rather than posted by the assistant's own identity. Said from the `assistant-error`
    // template (ADR-062 decision 6); a turn with no task leaves the task line out.
    const posted = await postAdminNotice(adminNotice({
      name: 'assistant-error',
      values: {
        classification: String(event.classification), error: errorName, detail: truncated,
        ...(event.taskType ? { task: event.taskType } : {}), channel: String(event.channelArn), time: timestamp,
      },
    }, 'assistant_error', { errorType: errorName, classification: event.classification, timestamp }));
    if (!posted) return;
    console.log('[AsyncProcessor] Admin error alert sent');
  } catch (alertError) {
    console.error('[AsyncProcessor] Failed to send admin error alert:', alertError);
  }
}

// ============================================================
// Common Pipeline Steps
// ============================================================

/**
 * Shared pipeline: validate event, poll placeholder, load history, consolidate.
 * Returns the common context needed by all classification processors.
 */
export async function runSharedPipeline(
  event: AsyncProcessorEvent,
  /**
   * Set to true the moment this run wins the dedup claim, BEFORE anything that can throw. The caller
   * reads it in its `finally` to decide whether this run may settle the turn lock: a null return
   * cannot say it, because a run that throws after winning the claim returns nothing at all.
   */
  admission?: { admitted: boolean },
): Promise<{
  messageId: string | null;
  /** Admission: the dedup claim and the task-status write, before any lookup begins. */
  guardMs: number;
  /** What locating the placeholder cost: the mapping read, plus the scan when one was needed. */
  placeholderResolveMs: number;
  /** The scan only, and UNDEFINED when none ran - so a count of these is the fallback RATE. */
  pollMs?: number;
  consolidatedHistory: ConversationMessage[];
  priorAgentContext: string;
  bedrockMessages: ConversationMessage[];
  personId: string;
  /**
   * First-turn channel rename (title derivation) promise, or undefined when
   * this is not the first user turn. The classification handler MUST await this after
   * posting the reply: it's a separate chain of network calls (DescribeChannel
   * + Haiku InvokeModel + UpdateChannel), and an async Lambda freezes the
   * moment the handler resolves, so an un-awaited rename often never lands.
   */
  titleRename?: Promise<unknown>;
  /** True when this is the user's first message in the channel (drives the first-turn greeting). */
  isFirstUserTurn: boolean;
  /**
   * Whether the history read for this turn holds a message a person wrote. An event step that reads the room (the join
   * recap) with none has nothing to catch anyone up on, so it calls no model.
   */
  personSpoke: boolean;
  /**
   * Early enough that the once-per-conversation work is still worth asking about. NOT a claim that
   * this is the first turn - see `EARLY_CONVERSATION_HISTORY_LIMIT`. `isFirstUserTurn` above still
   * means what it says and still gates the first-turn greeting, which genuinely happens once.
   */
  earlyInConversation: boolean;
} | null> {
  const startTime = Date.now();
  const { channelArn, correlationId, userMessage, botArn } = event;

  if (!channelArn || !correlationId || !botArn) {
    console.error('[AsyncProcessor] Missing required fields');
    return null;
  }

  // Dedup guard (SPEC-ABUSE-CONTROLS): claim the correlationId so a duplicate at-least-once
  // delivery of the same message is processed exactly once. The losing invocation returns null
  // (no-op) rather than double-calling Bedrock and clobbering task state (completed -> failed).
  // Paired with the router keying correlationId on the stable CHIME.message.id. Fails open (unset).
  //
  // DELIVERY IDENTITY IS NOT CONVERSATION IDENTITY, and sharing one string made the re-read in
  // DESIGN 2.3.3 unable to run at all. The reasoning, and why the turn's own correlationId must NOT
  // change across passes, is on `deliveryCorrelationId`.
  // BOTH RE-ENTRIES ON ONE CORRELATION ARE DISCRIMINATED, and the fold is the one that was missing.
  // The router scopes its duplicate-fulfillment claim to `#p{pass}#f{fold}`; this side scoped to the
  // pass alone, so an amendment fold - which re-dispatches on the same correlation id by design -
  // arrived here as a duplicate of the turn it amends and was skipped, leaving the placeholder and
  // the lock held on an amendment `clearAmendments` had already discarded.
  const deliveryId = deliveryCorrelationId(correlationId, event.triage?.pass, event.amendedFold, {
    turnAttempt: event.turnAttempt,
    announceFailure: event.announceFailure,
  });
  if (!(await claimCorrelation(deliveryId))) {
    console.warn('[AsyncProcessor] Duplicate invocation, skipping correlationId:', deliveryId);
    return null;
  }
  if (admission) admission.admitted = true;

  // Update task status to in_progress if task-based
  if (event.taskId && channelArn) {
    await updateTaskStatus(event.taskId, channelArn, 'in_progress').catch(e =>
      console.error('[AsyncProcessor] Failed to update task status:', e)
    );
  }

  // Step 1: Resolve the placeholder. A /battle resume hands us the existing "waiting" message id
  // explicitly — reuse it (one clean message lifecycle, no orphan) instead of polling for a fresh one.
  //
  // THE CLAIMED OWNER WINS OVER THE HANDED ID, and that is not a detail. Two things race on a
  // duplicate delivery of the same turn, and until now nothing tied them together:
  //  - the channel flow's duplicate-placeholder guard claims `corr#<id>` for the FIRST placeholder to
  //    reach it and DENIES every other, so one placeholder survives in the channel;
  //  - `claimCorrelation` picks one processor, whichever got there first.
  // Nothing made those two the same delivery. When they diverged, this processor wrote the answer
  // over the placeholder its own dispatch created — the one the flow had already denied — and the
  // user watched the surviving "One moment..." forever while a completed answer landed on a message
  // that was no longer in the channel.
  //
  // Reading the claim makes both races resolve to the same message: whatever survived the guard IS
  // the placeholder the answer belongs on. One extra GetItem on the dispatch path, on a table this
  // turn already touches.
  //
  // A miss is normal and means only "not claimed yet" (this processor is dispatched before the
  // placeholder exists), so the handed id still stands.
  //
  // WHERE LOCATING THE PLACEHOLDER STARTS. The clock for it opens HERE and not at handler entry,
  // which is the whole correction: the span above this line is the dedup claim and the task-status
  // write, work that happens whether or not there is a placeholder to find. Timing from entry
  // charged both of them to "polling", so the figure could never reach zero however well the
  // handoff worked - and the ~100ms by which task turns exceeded the rest was updateTaskStatus
  // showing through a metric that claimed to be measuring a scan.
  // ADMISSION ENDS HERE. Everything between handler entry and this instant is the dedup claim and
  // the task-status write - work a turn pays whether or not there is a placeholder to find - and
  // charging it to the lookup is exactly what made the old poll figure unable to reach zero.
  const resolveStart = Date.now();
  const guardMs = resolveStart - startTime;

  // ── A READING HAS NOTHING TO WAIT FOR ─────────────────────────────────────
  //
  // The mapping is written by the channel flow when a bot message carrying a `<!--corr:{id}-->`
  // marker passes through it. A reading's correlation id (`arrival-<hash>-<n>`) never gets one: the
  // router opens no placeholder for it, because the notice is the only thing showing progress while a
  // queue is read. So there is no message, no marker, and no mapping - not yet, but ever.
  //
  // Waiting for it anyway cost every drain about 3.3 seconds of wall clock before inference started,
  // spent on nine DynamoDB reads of a key nobody writes, and then logged the miss as a warning as
  // though something had gone wrong. This is the tenet against polling in its plainest form: not a
  // timer racing an event, a timer waiting on an event that is never emitted.
  //
  // The handed id is still honored if a caller ever supplies one, so this narrows what is read
  // rather than what is allowed.
  const readingOwnsNoPlaceholder = !!event.triage;
  const target = resolvePlaceholderTarget(
    readingOwnsNoPlaceholder ? null : await readPlaceholderMapping(correlationId),
    event.placeholderMessageId,
  );
  if (target.overrodeHandedId) {
    console.warn('[AsyncProcessor] dispatched placeholder lost the duplicate guard; answering on the claimed one', {
      correlationId, dispatched: event.placeholderMessageId, claimed: target.messageId,
    });
  }
  // ── NOTHING WAITS FOR THE PLACEHOLDER BEFORE INFERENCE ────────────────────
  //
  // There is no longer a poll here at all. The single read above is the whole attempt: if the target
  // is known, it is used; if not, the turn proceeds and DELIVERY resolves it
  // (`resolveDeliveryMessageId`, which re-reads and only then polls).
  //
  // WHY WAITING HERE COULD NEVER PAY. The only turns that reached the wait were the ones it could
  // not help:
  //   - a FLOW-dispatched turn hands `placeholderMessageId` over from the send, so the target is
  //     already known and the branch was never taken;
  //   - a READING opens no placeholder ever, which `readingOwnsNoPlaceholder` already excluded;
  //   - which leaves the LEX path, where Amazon Chime SDK materializes the placeholder from the
  //     fulfillment return AFTER this processor was dispatched. Measured over 24 hours: 69 turns
  //     reached the wait, 48 of them found the mapping only on the second read (one 150ms sleep, the
  //     write landing just behind them), and 16 never found it at all - their correlation ids appear
  //     nowhere in the channel flow or post-processing logs, so for those turns the mapping is not
  //     late, it is never written.
  //
  // AND THE ID IS NOT NEEDED YET. Between here and delivery it is only logged and passed along;
  // delivery re-resolves when it is absent. So the wait bought, at most, one saved GetItem later -
  // and charged for it in latency the person is sitting through, BEFORE the model has been called.
  // That is tenet D6 in its plainest form, and the same shape as the reading fix above: a timer
  // waiting on an event that has not been emitted yet, in front of the work everyone is waiting for.
  //
  // `pollMs` stays UNDEFINED rather than 0 so the analytics column keeps meaning what it meant:
  // COUNT(poll_ms) is how often a poll was paid and AVG(poll_ms) what one costs, and a column of
  // zeroes would put a mean in the gap between two populations. It is now only ever written by the
  // delivery-side path.
  const messageId: string | null = target.messageId ?? null;
  const pollMs: number | undefined = undefined;
  // NOT RESOLVED YET IS NOT A FAILURE. This used to abort the turn here, which was right when the
  // only way to find a placeholder was to search for it: if 22 seconds of scanning found nothing, the
  // placeholder did not exist. The mapping changes that. It is written before the placeholder is
  // released, so a miss after ~3s means only that Chime has not created it YET - and the most common
  // reason is that this processor was dispatched by the router BEFORE the fulfillment response was
  // materialized.
  //
  // So carry on with `messageId` unresolved and let inference run. The placeholder lands during the
  // model call, and the caller resolves it once the answer is ready (`scanForPlaceholderMessage`),
  // which is both later and cheaper: `ListChannelMessages` is billed, and on the happy path it is
  // never called at all.
  //
  // A DUPLICATE DISPATCH DOES NOT REACH HERE. `claimCorrelation(correlationId)` above already
  // collapsed it, so continuing past this point is not duplicate Bedrock spend - that guard, not this
  // one, is what stops a second answer.
  if (messageId) {
    console.log('[AsyncProcessor] Found placeholder message:', messageId);
  } else if (readingOwnsNoPlaceholder) {
    // NOT A WARNING. This is the designed state for a reading, and logging it as a problem is how the
    // absence read as a fault for as long as it did.
    console.log(
      '[AsyncProcessor] a reading owns no placeholder; its proposal is posted as its own message',
      { correlationId },
    );
  } else {
    console.warn(
      '[AsyncProcessor] Placeholder unresolved at dispatch; continuing and resolving at answer time',
      { correlationId },
    );
  }
  // WHAT IT COST TO LOCATE THE PLACEHOLDER - the mapping read, plus the scan when there was one.
  // This is the number that answers "how long before the turn knew which message to answer on", and
  // it is a SUPERSET of pollMs by exactly the mapping read. Reported alongside rather than instead:
  // the resolve cost is what the turn pays, and the poll rate is the reason it ever moves.
  const placeholderResolveMs = Date.now() - resolveStart;

  // A RESUMED duel side ends its waiting affordance here (ADR-029), as early as it can: the user has
  // answered, this turn is generating, and the question message must stop rendering as "Replying to:"
  // while the answer is produced on the placeholder posted above. The question text is left in place.
  //
  // Awaited rather than fired and forgotten. It is one Chime call against a turn that runs for seconds,
  // and an async Lambda freezes its environment the moment the handler resolves, so a loose promise here
  // is a coin flip. It cannot fail the turn: the helper swallows its own errors.
  if (event.battleContext?.clearWaitingMarkerMessageId) {
    const clearedMarker = await clearBattleWaitingMarker(
      channelArn,
      event.battleContext.clearWaitingMarkerMessageId,
      event.botArn,
    );
    console.log('[AsyncProcessor][battle] resumed side: waiting marker', {
      messageId: event.battleContext.clearWaitingMarkerMessageId,
      cleared: clearedMarker,
    });
  }

  // Step 2: Load conversation history
  let conversationHistory = event.conversationHistory || [];
  if (conversationHistory.length === 0 && channelArn) {
    // BOUNDED AT THIS TURN'S OWN MESSAGE. What waits in the queue is not history: it is
    // the next work, and a turn that reads it answers it out of order while the queue still holds it.
    // A machine-written turn (a reading, a stop evaluation) has no message of its own to anchor on, so
    // it is bounded by the queue alone. The state read is a no-op when queueing is off.
    const historyState = await readTurnState({
      channelArn, responderId: principalIdFromArn(event.botArn),
    }).catch(() => ({ queued: [] as string[], amendments: [] as string[] }));
    const ownMessage = !event.triage && !event.stopEvaluation;
    conversationHistory = await loadChannelHistory(channelArn, event.botArn, userMessage, {
      ...(ownMessage && event.userMessageId ? { currentMessageId: event.userMessageId } : {}),
      ...(ownMessage && event.senderArn ? { senderArn: event.senderArn } : {}),
      ...(event.classification ? { classification: String(event.classification) } : {}),
      excludeIds: [...(historyState.queued ?? []), ...(historyState.amendments ?? [])],
      // A targeted message reaches this turn only when its reply goes to one person who already sees
      // it (`privateReaderOf`). A stop evaluation, a reading and a join recap have no message of their
      // own, so they are given nothing said privately; a resumed chain and a duel answer the room.
      ...(event.broadcastAnswer || event.battleContext ? { answeredInPublic: true } : {}),
    });
    // Role SHAPE alongside the count, because a bare count cannot diagnose a context-loss report:
    // "2" is healthy as `ua` but broken as `aa` (a welcome plus a reply, with the user's own turn
    // missing), and `aa` is promoted wholesale into priorAgentContext below, leaving the model
    // nothing but the current message. The shape distinguishes them; the message CONTENT is
    // deliberately not logged.
    console.log(
      `[AsyncProcessor] Loaded ${conversationHistory.length} messages from channel history`,
      { roles: conversationHistory.map(m => (m.role === 'assistant' ? 'a' : 'u')).join('') },
    );
  }

  // Step 2b: Title rename on the first user turn into a channel still named
  // "New conversation" (no-ops otherwise). Kicked off HERE so it runs
  // concurrently with inference, but the promise is RETURNED so the classification
  // handler can await it after the reply is posted. It must not block the
  // reply, but it must also outlive the reply: an async Lambda freezes the
  // execution environment once the handler resolves, so a purely
  // fire-and-forget rename races and is often suspended before the
  // UpdateChannel lands. See lambda/src/lib/channel-title.ts.
  //
  // ── THE RENAME'S GATE IS THE CHANNEL'S NAME, NOT THIS TURN'S ORDINAL (2026-09-09) ─────────────
  //
  // This was gated on `isFirstUserTurn`, and that ordinal is derived from CHANNEL HISTORY at the
  // moment the processor runs. That was a sound proxy while every message got its own turn. It stops
  // being one under ADR-033: a burst is queued and read together, so the FIRST user message may never
  // run as its own invocation, and by the time one does its own history already contains a user
  // message. The flag then reads false and never becomes true again - the conversation can never be
  // named, for the life of the conversation.
  //
  // Observed live 2026-09-09 on `conv-1800000000103-0000000000a3`: three messages sent in a burst,
  // two processor invocations, neither with an empty user history (`roles: 'au'` and `'auuua'`), no
  // `[channel-title]` line logged at all, and the channel still named "New conversation" afterwards.
  //
  // NOT THE SAME DEFECT AS `8d32a79`, which fixed the other half: a title typed at creation left the
  // channel ineligible forever because the rename only touches a channel still named exactly
  // "New conversation". That fix stands, and it is what makes this one visible - the channel is now
  // reliably eligible, so the only thing left that can stop the rename is this gate.
  //
  // THE REAL PRECONDITION IS A FACT, AND THE FUNCTION ALREADY CHECKS IT: is the channel still called
  // the placeholder? `maybeDeriveAndRenameChannel` reads the name and returns null otherwise, so
  // correctness does not need an ordinal here at all. What the ordinal was really buying is COST -
  // not asking on every turn of a conversation that was named long ago.
  //
  // So it stays a cost bound and stops being a correctness gate. Getting it wrong now costs one
  // DescribeChannel, not the name. The bound is loose enough to survive a queued burst (which
  // reorders by a few messages, not by dozens) and is the same size as the window the history read
  // itself keeps, so a conversation past it is one where the model has stopped seeing the opening
  // anyway.
  const isFirstUserTurn = conversationHistory.filter(m => m.role === 'user').length === 0;
  const earlyInConversation = conversationHistory.length <= EARLY_CONVERSATION_HISTORY_LIMIT;

  // ── AND NOT FROM A DUEL SIDE, WHICH IS NOT ALLOWED TO NAME ANYTHING (2026-09-09) ──────────────
  //
  // Naming the conversation is the responder's job. A duel's challenger is an alt (`alt-{role}-{classification}`),
  // which is a member of the channel but not its owner, so `UpdateChannel` comes back
  // `ForbiddenException: You do not have sufficient access to perform this action` - every time, by
  // design, on every battle turn.
  //
  // THE WIDENED BOUND ABOVE IS WHAT EXPOSED IT. While the gate was "no user message yet" a duel turn
  // never reached this line, because `/battle <prompt>` is itself a user message. Widening it to a
  // cost bound was right for the naming defect it fixed and wrong here: it let a turn that CANNOT
  // rename ask anyway. Seen on the 2026-09-09 sweep - three forbidden renames in one duel, which the
  // e2e backend-error guard reports as a failed turn because the logged error carries `Exception`.
  //
  // So the bound stays a bound and this is a separate fact: a duel side has nothing to name. Not
  // silenced, because a Forbidden anywhere else is still worth hearing about - simply not asked for.
  // The room's own side carries `namesConversation`, so a conversation a duel opens is named from its prompt.
  // AND NOT FROM AN ASSISTANT THE ROUTER SAID DOES NOT NAME THE ROOM: one that is not the room's primary, whose room the
  // primary names instead (`nameRoom`), so no derivation is spent on a rename Amazon Chime SDK would refuse.
  const rivalTurnCannotRename = (!!event.battleContext && !event.battleContext.namesConversation) || event.namesConversation === false;
  let titleRename: Promise<unknown> | undefined;
  if (earlyInConversation && !rivalTurnCannotRename) {
    titleRename = (async () => {
      try {
        const { maybeDeriveAndRenameChannel } = await import('./channel-title.js');
        await maybeDeriveAndRenameChannel(channelArn, userMessage, event.botArn);
      } catch (err) {
        console.warn('[AsyncProcessor] Title rename invocation failed:', err);
      }
    })();
  }

  // Step 3: Prepare for Bedrock
  let priorAgentContext = '';
  while (conversationHistory.length > 0 && conversationHistory[0].role === 'assistant') {
    priorAgentContext += conversationHistory.shift()!.content + '\n';
  }

  const personSpoke = (conversationHistory as ConversationMessage[]).some((m) => m.speaker?.kind === 'person');
  const consolidatedHistory = consolidateConsecutiveMessages(conversationHistory);

  if (priorAgentContext) {
    console.log('[AsyncProcessor] Promoted leading assistant messages to context');
  }

  const personId = personIdFromArn(event.senderArn) || '';

  // Consolidated INCLUDING the current turn. Consolidation exists because Bedrock requires
  // alternating roles, so appending the current user message to an ALREADY-consolidated history
  // re-introduced the exact adjacency it removes whenever the history ends on a user turn - which is
  // routine, not exotic: it is what remains once the trailing bot message is a placeholder still
  // awaiting its answer, or an assistant turn that was filtered out.
  // The CURRENT turn carries its speaker too (ADR-027 part 1). Without this the person now typing is
  // the one contribution in the transcript with no name on it, and - worse - they would not COUNT
  // toward the "more than one distinct speaker" test, so a turn from a second colleague could go
  // unattributed precisely when attribution started to matter. `senderDisplayName` is the name the
  // router already resolved from the IdP for this turn.
  const currentSpeaker: Speaker | undefined = event.senderArn
    ? {
        id: speakerIdFrom(event.senderArn),
        name: event.senderDisplayName,
        kind: speakerKindFor(event.senderArn, event.botArn || ''),
      }
    : undefined;

  const bedrockMessages = consolidateConsecutiveMessages([
    ...conversationHistory,
    // Length cap (SPEC-ABUSE-CONTROLS): clamp an over-long user turn before the model call.
    // No-op unless MAX_USER_MESSAGE_LENGTH is set.
    // The cap runs BEFORE sanitisation renders it: a forged attribution prefix must not survive by
    // sitting inside a message that was truncated after the strip.
    {
      role: 'user' as const,
      content: capUserMessage(userMessage),
      ...(currentSpeaker && { speaker: currentSpeaker }),
    },
  ]);

  return {
    messageId,
    guardMs,
    placeholderResolveMs,
    pollMs,
    consolidatedHistory,
    priorAgentContext,
    bedrockMessages,
    personId,
    titleRename,
    isFirstUserTurn,
    personSpoke,
    earlyInConversation,
  };
}

// ============================================================
// Shared Post-Processing
// ============================================================

/**
 * Finalize placeholder mode: handle long response, build analytics, update message.
 */
/**
 * THE KIND A TURN DECLARES ON ITS ANSWER, where it is not an ordinary reply to a person's message: a reading (queue work,
 * with what it read), or an idle assistant's pickup (`task_step`, with the task's type and the state it was taken up in,
 * ADR-063 decision 5). Every other field of the answer's metadata is the ordinary turn's, from the same builder.
 */
export function declaredTurnKind(event: Pick<AsyncProcessorEvent, 'triage' | 'taskPickup' | 'taskType'>): Record<string, unknown> {
  if (event.triage?.ids.length) return { turnKind: 'reading', queueRead: event.triage.ids.length, queuePass: event.triage.pass };
  if (event.taskPickup) return { turnKind: 'task_step', taskStep: { ...(event.taskType ? { taskType: event.taskType } : {}), state: event.taskPickup.state } };
  return {};
}

export async function finalizePlaceholderResponse(params: {
  event: AsyncProcessorEvent;
  response: string;
  /**
   * THE DEPLOYMENT'S OWN WORDS for the lines this function speaks itself.
   *
   * Passed rather than read off the event: the variant profile is present only on a battle or
   * experiment turn, so reading it directly meant every ordinary turn fell back to hardcoded
   * English in the notes a person actually reads (tenet D11).
   */
  copy?: AssistantCopy;
  /**
   * What the reading tool recorded this turn, when it was a triage turn and the model used it.
   *
   * Threaded rather than re-derived: it is a structured tool argument, so it cannot be recovered from
   * the response text - which is the whole point of it being a separate channel from the prose.
   */
  reading?: Record<string, unknown>;
  model: string;
  inputTokens: number;
  outputTokens: number;
  bedrockTime: number;
  messageId: string;
  guardMs: number;
  placeholderResolveMs: number;
  pollMs?: number;
  conversationHistoryLength: number;
  startTime: number;
  /**
   * This container initialized on this turn (G9, LATENCY-TARGETS.md).
   *
   * The ONE reason TTFF and worker compute are allowed to disagree: the init runs before handler
   * entry, so `total_ms` cannot contain it and `ttff_ms` - measured from the user's message on the
   * Chime clock - necessarily does. Recorded rather than inferred, so a slow TTFF beside a fast
   * worker number is a fact about the container instead of an argument about one.
   */
  coldStart?: boolean;
  /**
   * THE WORK ALREADY OPEN IN THIS CONVERSATION, for the order a triage proposal shows.
   *
   * NEW WORK IS NOT NEXT WORK. The proposal ranked the arrivals against each
   * other and listed them alone, starting at 1, so a queue read after earlier work was recorded said
   * nothing about where it fell against that work - and an order ranked only against itself reads as
   * the order that goes first.
   *
   * HANDED DOWN RATHER THAN READ HERE. The tasks table has one holder and the turn path goes through
   * the service seam; the caller already has this list from the turn's single `tasksForTurn` composite,
   * so reading it again here would be both a second invoke on a latency path and a second door onto a
   * table this module does not own.
   *
   * Absent means the caller had none or its read failed, and the proposal falls back to listing the
   * new work alone - the behavior before this existed.
   */
  openWork?: Array<{ taskType?: string; private?: true; priority?: TaskPriority; taskRef?: number }>;
  activeTaskInfo?: { type: string; status: string; label: string; taskId: string };
  /** SPEC-TASK-STATE-TRANSITIONS: the active-task context, so finalize can stamp taskState +
   *  the net transition applied this turn onto the analytics. Absent on non-task turns. */
  taskContext?: TaskLoopContext;
  attachment?: GeneratedDocument;
  /**
   * The attachment carries a DECLARED document, so `response` is the reply beside it rather than the
   * document itself. The reply then posts whole as chat. Absent, the attachment IS the reply (the
   * ad-hoc document and a duel's round 1), and the chat shows only its lede so the full text is not
   * posted twice.
   */
  replyBesideAttachment?: boolean;
  /** The INPUT guardrail blocked this turn before the model ran (structural fact, not text-shape). */
  guardrailBlocked?: boolean;
  /** Which guardrail policies intervened, input and output. See AnalyticsMetadata.guardrailFindings. */
  guardrailFindings?: string[];
  wasFallback?: boolean;
  fallbackReason?: string;
  retryCount?: number;
  /**
   * Phase-4 generation-out: images produced this step. Threaded into
   * the battlestats cost so it uses the per-image rate (Titan/Nova)
   * not the token rate. Undefined on every text/vision caller →
   * estimateStepCostUsd keeps its existing token-based behavior.
   */
  imageCount?: number;
  /**
   * /battle: this side's name from its profile (`battleSideNames`),
   * resolved once in the fan-out and passed via
   * battleContext.selfName. Rides the <!--battlestats:-->
   * marker as `name=` so the frontend scorecard + variant chip show the
   * side's profile name rather than the bot's generic Chime
   * AppInstanceBot name ("Assistant" / "Alt-premium"). Absent on the
   * clarification (WAITING_FOR_USER) path — no scorecard emitted there.
   */
  battleSelfDisplayName?: string;
  /**
   * P4 config attribution — the deployment-config fingerprint (lib/config-identity.ts) the caller
   * resolved (it holds the persona + the forwarded pack version). Stamped onto the turn's analytics
   * so quality is sliceable by config. Absent ⇒ the turn carries no config fingerprint.
   */
  configIdentity?: {
    configId: string;
    personaVersion: string;
    intentPackVersion: string;
    systemPromptHash: string;
  };
  /** Portable-profile attribution: the assistant/profile + version that served this turn (SPEC-ASSISTANT-CONFIG §4). */
  profileAttribution?: { profileName: string; profileConfigId: string; profileVersion?: number };
  /** What chose the turn's model and the work it is attributed to (ADR-064 decision 4). */
  modelChoice?: { taskType?: string; taskMachine?: string; turnStep?: string; modelKind: 'text' | 'image'; modelFrom: string; imageEgress?: { provider: string; model: string; contextSourced: boolean } };
  /**
   * THE CLASSIFICATION ASSIGNED TO THE ASSISTANT THAT SERVED THIS TURN.
   *
   * ASSIGNED, NOT SELF-DETERMINED, and the distinction is the point. An assistant does not classify
   * itself and has no say in the matter: the deployment assigns it one classification, the CDK stack
   * stamps that on the Lambda as `PROFILE_NAME`, and the running processor carries it. So this value
   * is read from the deployment's own decision - nothing is resolved at runtime, nothing is inferred,
   * and there is no code path by which an assistant could report a classification other than the one
   * it was given.
   *
   * Exactly ONE, always. An assistant serves at its assigned classification or it does not serve.
   *
   * IT HAS NOTHING TO DO WITH THE PERSON OR THE ROOM. `agentType` is never set from
   * `event.classification` (the conversation's) or `event.userClearance` (the caller's): those are
   * facts about the ROOM and the USER, not about the ASSISTANT. A person may hold
   * several classifications; the only rule tying them together is that they must never reach an
   * assistant whose classification they do not hold, which is an ACCESS constraint enforced by IAM
   * and not an identity the analytics record should borrow.
   *
   * The three coincided on most traffic, which is why it read as correct: a basic person in a basic
   * room served by the basic assistant makes all three 'basic'. They come apart the moment a
   * multi-classification user talks in a room below their clearance.
   */
  servingClassification?: string;
  /**
   * WHICH ASSISTANT ANSWERED, as its stable identifier - the `/assistant/{name}` segment, the
   * assignment record's `assistant`, the thing a profile version is stored under.
   *
   * SEPARATE FROM `servingClassification`, AND THAT SEPARATION IS THE POINT. A classification is a
   * BOUNDARY: it must not move because a persona was edited, so it is carried as itself and lands in
   * `conversation_classification`. An assistant HOLDS a role within that boundary, and it
   * is what `agent_type` is for - the responder's identity. The two coincided while a classification
   * had exactly one assistant named after it, which is the coincidence that let a fact about the room
   * stand in for the identity of the assistant.
   *
   * Absent records NOTHING. A missing assistant is discoverable; substituting the classification
   * would rebuild the conflation this replaces (DESIGN-SEPARATE-ASSISTANTS 3.0).
   */
  servingAssistant?: string;
  /** The classification of a runtime assistant serving this turn (ADR-048); see AnalyticsMetadata. */
  servingRuntimeClassification?: string;
  /**
   * WHICH ROLE the answering assistant holds - `primary` today, and a dimension analytics can
   * group by so a second role is separable the day one exists rather than after the fact.
   *
   * Not the OCCUPANCY (live vs alt): a battle alt is the alternate assistant of the same role, and the
   * classification's processor serves both, so occupancy is not knowable from this Lambda's
   * environment and is deliberately not guessed here.
   */
  servingRole?: string;
  /**
   * Per-step telemetry for this turn (one ConverseStep per Converse iteration),
   * from invokeBedrock. Persisted into the out-of-band analytics record ONLY
   * (never the size-capped Chime Metadata) — SPEC-MESSAGE-METADATA-CODEBOOK.md.
   */
  steps?: ConverseStep[];
  /**
   * EVERY TOOL CALL THE TURN MADE, with its arguments and a result excerpt, and the tools the turn was
   * offered (SPEC-EVALUATION Appendix C3). Out-of-band only, like `retrievedPassages`: the tool judge
   * reads them from the archive, under the conversation's classification.
   */
  toolCalls?: ToolCallRecord[];
  toolsOffered?: string[];
  /**
   * WHAT THE TURN WAS GIVEN TO ANSWER FROM, so groundedness can be judged later.
   *
   * A retrieval-augmented answer is normally judged on three questions, and the platform scored one
   * of them: relevance asks whether the reply addressed the request, and a fabricated reply does.
   * Groundedness asks whether its claims are supported by what was actually retrieved, and it could
   * not be asked at all, because the retrieved passages were used to build the prompt and then
   * discarded. Nothing downstream could recompute what the turn had seen.
   *
   * Persisted here rather than scored in the reply path deliberately. Tenet D5: a best-effort side
   * path never blocks a reply, and a groundedness judge is a second model call. Storing the passages
   * keeps evaluation batched, re-runnable under a new rubric, and off the turn a person is waiting
   * on.
   *
   * Out-of-band ONLY, like steps: this is far too large for the size-capped Chime Metadata.
   */
  retrievedPassages?: { sourceId: string; title: string; content: string; foundBy?: ('vector' | 'lexical')[] }[];
  /**
   * THE DOCUMENT THIS TURN DELIVERED, as a reference (`lib/delivered-document.ts`), so evaluation grades
   * the file and not only the chat reply beside it (SPEC-EVALUATION FR22). Built where the document is
   * uploaded, because that is where the task state it was delivered from is still the current one.
   * Out-of-band only, like `retrievedPassages`: archival copies the body into the archive and the
   * evaluator reads it from there.
   */
  deliveredDocument?: DeliveredDocumentReference;
  /**
   * THE DOCUMENT TEMPLATE A TASK DELIVERY WAS CHECKED AGAINST, and the result (SPEC-DOCUMENT-TEMPLATES FR8).
   * Recorded whether the document was attached or posted inline, which is why it is not only on
   * `deliveredDocument`: a document that failed its template has no attachment to carry it.
   */
  documentTemplate?: DocumentTemplateRecord;
  /** model_ms / tool_ms split from invokeBedrock (LATENCY-TARGETS.md). Out-of-band only; archival
   *  folds them onto messages.model_ms / messages.tool_ms. Absent on paths that don't run the loop. */
  modelMs?: number;
  toolMs?: number;
  // REDISPATCHED SAYS WHETHER SOMETHING IS STILL RUNNING ON THIS CORRELATION.
  //
  // Invariant A (ADR-033): the lock is held while compute runs. The "another pass" exit dispatches
  // a turn that REUSES this correlation id and then returns, and the caller, finding nothing handed
  // over, released the lock out from under it - so the next arriving message could answer alongside
  // a triage pass that was still reading. Returning void made "this turn is finished" and "this
  // turn handed off to itself" the same answer.
}): Promise<{ redispatched: boolean }> {
  // THE TURN'S WORDS, carrying its stored templates (`withMessageTemplates`). One place, so a
  // line added below cannot quietly go back to reading the event.
  const copy = params.copy;
  // THE MACHINES THE TURN RAN ITS TASK UNDER, those of the version the task started on (ADR-066 decision 5), so the
  // completion, the trajectory and the ending are read against the graph the task followed.
  const turnTaskMachines = params.taskContext?.machines ?? taskStateMachines();
  const {
    event, response, model,
    messageId, guardMs, placeholderResolveMs, pollMs, conversationHistoryLength, startTime, activeTaskInfo,
    attachment, replyBesideAttachment,
  } = params;
  // HOW THIS TURN ENTERED, as every message it writes records it: the router's declaration for a turn a
  // person's message started, `platform` for a kind no message starts (`turnEntryOf`). One value for the
  // answer, the receipt it closes out and the analytics record, so no message of the turn is left without a path.
  const turnEntry = turnEntryOf(event.entry, event.trigger);
  // AND HOW A RELAYED TURN'S MESSAGE ARRIVED, only as one of `relayVias`, recorded beside the entry.
  const relayedVia = relayViaOf(event.relayedVia);
  // AND HOW ITS ROUTE WAS STEPPED UP, only beside a transport and only as one of `STEP_UP_METHODS`.
  const relayedStepUp = relayedVia ? stepUpMethodOf(event.relayedStepUp) : undefined;
  // ── A READING'S COST INCLUDES THE PASSES THAT HANDED OFF TO IT (2026-09-14) ──────────────────────
  //
  // A pass that hands off to another pass posts nothing, so it has no message to key its telemetry to.
  // Its tokens and model time travel to the next pass (`triage.priorPasses`) and are counted on the
  // message the final pass does post, so a three-pass reading is measured as three passes of cost.
  const carriedPasses = event.triage?.priorPasses;
  const inputTokens = params.inputTokens + (carriedPasses?.inputTokens ?? 0);
  const outputTokens = params.outputTokens + (carriedPasses?.outputTokens ?? 0);
  const bedrockTime = params.bedrockTime + (carriedPasses?.bedrockMs ?? 0);

  // ============================================================
  // /battle: round-2 NO_REBUTTAL short-circuit
  // ============================================================
  // Per SPEC-BATTLE.md: when a bot opts out of round 2 by emitting the NO_REBUTTAL sentinel, RESOLVE its
  // placeholder to a clear "No rebuttal." state — an UPDATE, not a delete. Updating (via the already-held
  // chime:UpdateChannelMessage) means the opt-out is shown honestly, nothing appears-then-vanishes, and
  // there is NO dependency on chime:DeleteChannelMessage (which the processor role isn't granted — a
  // delete here failed silently and left the placeholder orphaned as a stale "waiting" bubble). The state
  // transition still records terminal status so analytics has the opt-out signal.
  if (event.battleContext?.round === 2 && isNoRebuttal(response)) {
    console.log('[AsyncProcessor][battle] Round-2 NO_REBUTTAL — resolving placeholder to a no-rebuttal state', {
      battleId: event.battleContext.battleId,
      botArn: event.botArn,
    });
    try {
      // A side declining to rebut IS its answer for round 2 - the duel is over for it, and the
      // placeholder resolves to the outcome rather than to a step on the way to one.
      await updateMessage(event.channelArn, messageId, noticeLine(copy, 'battleNoRebuttal'), event.botArn, 'final');
    } catch (err) {
      // Loud: a silently-swallowed failure here is exactly what hid the orphaned-placeholder bug.
      console.error('[AsyncProcessor][battle] Failed to resolve the NO_REBUTTAL placeholder:', err);
    }
    // Record terminal state so analytics has the opt-out signal. No
    // orchestrator fire on round-2 transitions.
    if (event.battleContext) {
      await recordBattleTerminalAndFireOrchestrator({
        battleContext: event.battleContext,
        channelArn: event.channelArn,
        selfBotArn: event.botArn,
        senderArn: event.senderArn,
        response: null, // null → recorded as opt-out (we use FAILED but only for accounting)
        round1MessageId: messageId,
        correlationId: event.correlationId,
        userMessage: event.userMessage,
        classification: event.classification,
        intent: event.intent,
      });
    }
    return { redispatched: false };
  }

  // THE INTENDED RECIPIENT, as the platform states it. `targetedSender` in the reply's Metadata names the person the
  // reply is meant for alone, and the client checks it against the message's Target (`targetIntegrity.ts`): a stamp the
  // Target does not carry is shown as an error on the message. Who can read the reply is the Target alone. The stamp is
  // derived from the placeholder's actual Target (the same Target handleLongResponse mirrors onto continuation chunks),
  // so a reply is stamped exactly when it is targeted: a 1:1 AUTO reply and an @all broadcast carry no Target and no stamp.
  // The stamp is never set independently of the Target it describes.
  let replyIsTargeted = false;
  /** Who the reply is addressed to, when it is addressed at all. Read once, used by the chunks too. */
  let placeholderTarget: { MemberArn: string }[] | undefined;
  /**
   * The queue notice was written into this turn's placeholder (`findHolderPlaceholder`), so the answer
   * does not go there. Read from the message, the one source of what it now is.
   */
  let placeholderIsNotice = false;
  try {
    // A READING OWNS NO PLACEHOLDER, so there is no message to ask about. Asking anyway sent
    // `GetChannelMessage` with an empty id on every reading turn and logged "Empty value provided for
    // input HTTP label: MessageId" as a warning each time. Its reply is posted untargeted,
    // which is what the catch below concluded after paying for the failed call.
    if (!messageId) throw Object.assign(new Error('no placeholder to read'), { noPlaceholder: true });
    const phForTarget = await messagingClient.send(new GetChannelMessageCommand({
      ChannelArn: event.channelArn,
      MessageId: messageId,
      ChimeBearer: event.botArn,
    }));
    const phTarget = phForTarget.ChannelMessage?.Target;
    // ── THE PLACEHOLDER MUST BE ADDRESSED TO THE PERSON WHOSE TURN THIS IS ────────────────────────
    //
    // This read `phTarget.length > 0` and called that "targeted", which answers "is this addressed to
    // somebody" when the question that decides who sees the answer is "is this addressed to the person
    // who ASKED". The answer then inherits whatever target the placeholder carries. A placeholder
    // naming somebody else would deliver this turn's answer to them, and the reply is the longer and
    // more revealing half of the exchange.
    //
    // THE COMPARISON IS FREE. The placeholder is already read here for its target, and the turn's own
    // sender is already in hand - so certainty on this path costs a string comparison rather than a
    // call. It is also the LESS COMMON path: an untargeted reply has no target to confirm and skips
    // this entirely, so the ordinary broadcast turn pays nothing.
    const targetArns = (Array.isArray(phTarget) ? phTarget : [])
      .map((t) => t?.MemberArn)
      .filter((a): a is string => !!a);
    // THE DECISION IS A PURE PREDICATE (`lib/private-command.ts`), not an expression inline here, so
    // it can be asserted directly. Inline, the only thing a test could observe was the log line below,
    // and a test written against that passes whether or not the comparison is made.
    const audience = replyTargetAudience(targetArns, event.senderArn);
    const addressedToAsker = audience === 'asker';
    if (audience === 'someone-else') {
      // FAIL TOWARD NOBODY, NOT TOWARD THE ROOM. Treating a mismatch as untargeted would broadcast an
      // answer to a question somebody asked privately, which is the unrecoverable direction (ADR-034).
      // The turn continues as untargeted-to-nobody: `placeholderTarget` stays undefined, so the answer
      // updates the placeholder it was promised on and no continuation chunk is addressed anywhere new.
      //
      // `UpdateChannelMessage` cannot change a message's `Target` - it is fixed at creation - so a
      // placeholder addressed to the wrong member cannot be redirected here. What this prevents is the
      // turn COMPOUNDING that: nothing further is addressed to them, and the mismatch is named.
      console.error('[AsyncProcessor][SecurityEvent] the placeholder is addressed to a member other '
        + 'than the person whose turn this is; not inheriting its target', {
        channelArn: event.channelArn,
        messageId,
        // Shapes, not identities: enough for an operator to tell a client defect from an attack.
        targetCount: targetArns.length,
        senderIsAmongTargets: false,
      });
    }
    replyIsTargeted = addressedToAsker;
    try {
      placeholderIsNotice = JSON.parse(phForTarget.ChannelMessage?.Metadata || '{}')?.respPhase === 'notice';
    } catch { /* unreadable metadata is an ordinary placeholder */ }
    // KEPT, not just counted. The same response carries who the reply is addressed TO, and the
    // continuation chunks need exactly that. Discarding it here is what made a second read necessary.
    if (replyIsTargeted) {
      placeholderTarget = (phTarget ?? [])
        .filter((t) => t.MemberArn)
        .map((t) => ({ MemberArn: t.MemberArn as string }));
    }

    // ── A TARGETED REQUEST MAKES A PRIVATE TASK (DESIGN 2.4) ──────────────────────────────
    //
    // This is the first point in the turn where targeting is KNOWN. The router opens the task
    // before it can be: the channel flow callback carries no `Target` at all, so a task opened
    // for a targeted request may be written with no visibility. Absent reads as private
    // (`task-visibility.ts`), and this records the decision on the row once it is known.
    //
    // Narrowed the moment it is knowable, and never widened. Privacy is a property of the
    // REQUEST and it belongs to everything the request produces: the row, its updates, and the
    // answer, which is already targeted below.
    // The write itself is made BELOW, outside this try. See there.
  } catch (err) {
    if (!(err as { noPlaceholder?: boolean })?.noPlaceholder) {
      console.warn('[AsyncProcessor] Could not read placeholder Target for the sticky-mention signal; treating the reply as untargeted:', err);
    }
  }

  // MOVED OUT OF THE READ'S try, because it is a different failure with a different consequence.
  //
  // Inside it, a task-store failure was caught by a handler that only knows about the placeholder
  // read: it logged "treating the reply as untargeted", which was FALSE - `replyIsTargeted` is
  // already set by then - and the turn carried on. A privacy outcome, reached through a log line
  // that said the opposite.
  //
  // A failure here is said plainly. A row with absent visibility still reads as private
  // (`task-visibility.ts`); a row the router recorded as `conversation` from a lookup that was wrong
  // stays shared until this write lands.
  if (replyIsTargeted && event.taskId) {
    await markTaskPrivate(event.taskId, event.channelArn).catch((err) => {
      console.error('[AsyncProcessor] the task could not be marked private; its label may be visible in the room', {
        taskId: event.taskId, channelArn: event.channelArn, message: (err as Error)?.message,
      });
    });
  }

  // D: when the deliverable is an attachment, do NOT chunk the full
  // report inline (duplicated wall). Inline = a bounded lede; the full
  // content lives only in the attachment chip. A DECLARED document is the
  // exception: the file is the document and `response` is the reply written
  // beside it, so the reply posts whole and nothing is duplicated.
  // KEEP the placeholder's own text above the answer when the caller asked for it (`messagePrefix` —
  // today, the welcome). Applied to the DELIVERED text only: `response` stays the model's answer alone,
  // so analytics, evals and the battle scorecard are not polluted with copy the model never produced.
  //
  // Prefixed BEFORE sizing, not after, so `handleLongResponse` chunks against what will actually be
  // sent. Prepending to an already-sized chunk would push the first message past the Chime limit.
  const deliverable = event.messagePrefix ? `${event.messagePrefix}\n\n${response}` : response;
  // ── BOTH SUPPRESSION CHECKS COME BEFORE ANYTHING IS POSTED (code review, 2026-09-09) ─────────
  //
  // These two ran AFTER the delivery block below, which posts up to two visible messages of its
  // own: the public `...` a broadcast answer lands on, and the private receipt that goes with it.
  // The stop path survived that only by accident - `handleLongResponse` writes "Stopped..." onto
  // the message it was handed. The fold path did not: it returns `{redispatched:true}` before
  // `handleLongResponse` is ever reached, so the public `...` was left in the room permanently,
  // with nothing to update it and nobody able to tell what it was for. The re-dispatched turn
  // carries no `broadcastMessageId`, so it posted a SECOND one beside it.
  //
  // Asking first makes the ordering say what both checks already claim to be: the last instant at
  // which this turn can still produce nothing. A turn that folds or is stopped now posts nothing
  // it then has to explain.

  // ── STOPPED WHILE THIS RAN? (ADR-033), ASKED BEFORE ANYTHING IS DELIVERED ──────────────────
  //
  // This used to be asked much further down, under a comment calling it "the last instant its
  // answer is still suppressible". It was not: `handleLongResponse` below has by then already sent
  // chunks 2..N as separate persistent messages, so for any answer over one Chime content budget a
  // mid-turn `/stop` rewrote the placeholder to "Stopped - I did not finish that." with the rest of
  // the answer sitting in the room underneath it. The last suppressible instant is HERE.
  //
  // Asked once and reused below, so moving it costs no extra read. A stop arriving after this
  // point cannot be honored by anybody: the words are already in the conversation.
  //
  // A COMPARISON OF TWO RECORDED INSTANTS, not a timeout: the stop knows when it happened and this
  // turn knows when it began, so a stop counts only if it arrived after the work started.
  const stopped = await wasStoppedSince(
    event.channelArn,
    startTime,
    // WHOSE turn this is. The suppression applies only to the person who asked for the work, so one
    // member cannot silence an answer another member is waiting for.
    personIdFromArn(event.senderArn) || '',
    // AND WHICH ASSISTANT'S. A stop aimed at the assistant writing a report must not also suppress
    // this one if it is halfway through an unrelated lookup, so the marker this reads is keyed by
    // responder as well as by person (ADR-033).
    principalIdFromArn(event.botArn),
  );

  // ── THE STEP RUNS AGAIN WITH WHAT THEY JUST SAID (ADR-033, "context for the running step") ──────
  //
  // The answer is ready and has not been sent. If the reading judged that something arriving since
  // AMENDS this work, delivering now would answer the question they no longer asked - and the
  // amendment has nowhere else to go, because an amendment correctly gets no task of its own.
  //
  // CHECKED HERE, at the last moment before the words are in the conversation, because that is the
  // latest point at which folding is still cheaper than correcting: after delivery the person has
  // read a report they already told us to shorten.
  //
  // NOT ON A TRIAGE TURN. A reading does not answer anything, so there is nothing for an amendment
  // to change, and folding one into it would restart the reading rather than the work.
  //
  // NOT WHEN STOPPED. A stopped turn is not delivering an answer at all, and re-running it to fold
  // in an amendment would restart work the person just asked to end.
  const AMENDMENT_FOLD_LIMIT = 2;
  if (!event.triage && !stopped) {
    const foldsTaken = event.amendedFold ?? 0;
    const responderId = principalIdFromArn(event.botArn);
    const foldState = foldsTaken < AMENDMENT_FOLD_LIMIT
      ? await readTurnState({ channelArn: event.channelArn, responderId })
      : undefined;
    const pending = foldState?.amendments ?? [];

    // ── A READING IS STILL DECIDING WHAT IS A FOLLOW-UP, SO THE ANSWER WAITS FOR IT ──
    //
    // The fold can only roll in what a reading has already recorded. When this answer is ready while
    // the reading beside it is still running, delivering now answers without follow-ups the person
    // has already sent: measured live, the answer was ready at 20:45:48.3 and the reading recorded
    // the follow-ups at 56.6. So the answer PARKS: its finalize inputs go on the record, the
    // conversation goes to the reader in the same write, and the reader resumes this turn when it has
    // recorded what it found (`lib/parked-turn.ts`). The resumed run comes back to this checkpoint and
    // folds or delivers. Parked even when some follow-ups are already recorded, so they are folded
    // together in one re-run rather than one fold per pass.
    //
    // ONCE PER RUN (`parkedOnce`), so a person who keeps typing cannot hold an answer indefinitely.
    // Not for a stop evaluation (a question about work that was stopped) or a duel side (its round is
    // coordinated by the battle, not by this queue). A reading still running is one that holds the
    // claim (`triagedBy`) over a queue that is not empty; when it has finished the park write refuses
    // and the answer is delivered as it always was.
    const reader = foldState?.triagedBy;
    if (foldState && reader && reader !== event.correlationId && foldState.queued.length
        && !event.parkedOnce && !event.stopEvaluation && !event.battleContext) {
      const stored = JSON.stringify({ ...params, event: { ...event, parkedOnce: true } });
      if (stored.length > MAX_PARKED_PARAMS_BYTES) {
        console.warn('[AsyncProcessor] the answer is too large to park for the reading; delivering it now', {
          correlationId: event.correlationId, bytes: stored.length,
        });
      } else if (await parkTurnForReading({
        channelArn: event.channelArn, responderId, correlationId: event.correlationId, reader, params: stored,
      })) {
        console.log('[AsyncProcessor] the answer is ready and a reading is still running; waiting for it', {
          correlationId: event.correlationId, reader, queued: foldState.queued.length, recorded: pending.length,
        });
        // THE PLACEHOLDER STAYS, AND THE LOCK IS THE READER'S until it resumes this turn.
        return { redispatched: true };
      }
    }
    if (pending.length) {
      // RE-READ FROM THE CHANNEL, never folded from remembered text: the same rule the another-pass
      // path follows, so a message edited before the fold is folded as edited and a deleted one
      // disappears instead of being answered.
      const reread = await triageQueuedMessages({
        channelArn: event.channelArn,
        botArn: event.botArn,
        classification: event.classification || '',
        queued: pending,
      });
      // ── A PRIVATE AMENDMENT IS NOT FOLDED INTO A PUBLIC ANSWER (code review, 2026-09-11) ──────
      //
      // The fold inlines each amendment's own words into the turn, and that turn answers onto the
      // placeholder this one already has. When the placeholder is untargeted, everyone in the room
      // reads the result - so a message its sender deliberately addressed to one assistant became
      // room-visible through a mechanism they never invoked. `TriagedMessage.targeted` exists for
      // exactly this distinction and nothing here was reading it.
      //
      // WITHHELD, NOT DISCARDED. An un-foldable amendment already has a home: it stays in the queue
      // and the next turn reads it as ordinary work, which the fold-limit branch below calls late
      // rather than lost. That path answers it in its own right, where its visibility is decided
      // properly, instead of smuggling it into an answer addressed to everybody.
      const foldable = reread.messages.filter((m) => !m.targeted || replyIsTargeted);
      const withheld = reread.messages.length - foldable.length;
      if (withheld) {
        console.warn('[AsyncProcessor] an amendment was addressed privately and this answer is not; '
          + 'leaving it queued rather than publishing it', {
          correlationId: event.correlationId, withheld,
        });
      }
      const folded = foldable.length
        ? await dispatchAmendedTurn({
          channelArn: event.channelArn,
          botArn: event.botArn,
          classification: event.classification || '',
          correlationId: event.correlationId,
          senderArn: event.senderArn || '',
          userMessage: event.userMessage,
          // THE SAME MESSAGE THIS TURN WAS ALREADY ANSWERING. A fold is a re-run of one turn, not a
          // new one, so the amended pass answers exactly what the original did and declares the same
          // target. Without this the re-run declares nothing and its exchange falls back to being
          // inferred, which is the guesswork the declaration exists to end.
          ...(event.userMessageId ? { userMessageId: event.userMessageId } : {}),
          // WHAT THE FOLDED ANSWER WILL SAY IT ADDRESSES, accumulated across folds. A turn that
          // folds twice answers both batches, and a list that started again on the second fold
          // would drop the first batch's messages from the record of having been answered.
          foldedMessageIds: [
            ...(event.foldedMessageIds ?? []),
            ...foldable.map((m) => m.messageId),
          ],
          // AND WHAT EACH OF THEM ASKED FOR, as the router classified it when it queued (ADR-064 decision B), so the
          // exchange each folded message gets is attributed to its own intent, accumulated across folds the same way.
          foldedIntents: {
            ...(event.foldedIntents ?? {}),
            ...Object.fromEntries(foldable
              .map((m) => [m.messageId, foldState?.queuedIntents?.[m.messageId]] as const)
              .filter((e): e is readonly [string, string] => typeof e[1] === 'string' && !!e[1])),
          },
          amendments: foldable,
          // Read off the placeholder above; the fold checks it again on its own side.
          replyIsTargeted,
          fold: foldsTaken + 1,
        })
        : false;
      if (folded) {
        // TAKEN OFF ONLY ONCE THE FOLD IS RUNNING. Clearing before the dispatch would lose the
        // amendment entirely if the invoke failed, which is the one outcome worse than a late fold.
        // WHAT WAS FOLDED, AND WHAT HAD NOTHING IN IT. Clearing `pending` wholesale would take a
        // withheld private amendment with it, which is the one outcome worse than a late fold: the
        // person corrected their request, nothing folded it, and nothing would ever read it again.
        await clearAmendments({
          channelArn: event.channelArn,
          responderId,
          messageIds: [...foldable.map((m) => m.messageId), ...reread.emptiedIds],
        });
        // AND THEY ARE NO LONGER WAITING. Folded means answered by this turn, so a later reading pass
        // must not record them again and the client must stop showing them as queued.
        await takeFoldedOffQueue({
          channelArn: event.channelArn,
          responderId,
          messageIds: foldable.map((m) => m.messageId),
        });
        console.log('[AsyncProcessor] an amendment arrived before this answer was sent; running it again', {
          correlationId: event.correlationId,
          amendments: pending.length,
          fold: foldsTaken + 1,
        });
        // THE PLACEHOLDER STAYS AND THE LOCK GOES WITH IT, exactly as the another-pass path does: the
        // dispatched turn runs on THIS correlation and takes no lock of its own, so releasing here
        // would open the conversation while the amended answer is being written.
        return { redispatched: true };
      }
      if (pending.length && !folded) {
        // SAID OUT LOUD, because the answer about to be delivered is the UNAMENDED one. The person
        // will read something they already corrected, and nothing else in the log would say why.
        console.warn('[AsyncProcessor] the amendment could not be folded; delivering the answer as it stands', {
          correlationId: event.correlationId,
          amendments: pending.length,
          reason: !foldable.length && withheld
            ? 'every one of them was addressed privately and this answer is not'
            : reread.messages.length ? 'the dispatch failed' : 'nothing readable was left in them',
        });
      }
    } else if (foldsTaken >= AMENDMENT_FOLD_LIMIT) {
      // The bound, said once. Anything still amending is left in the queue and read as ordinary work
      // by the next turn, which is late rather than lost.
      console.log('[AsyncProcessor] the amendment fold limit is reached; delivering what this turn has', {
        correlationId: event.correlationId, folds: foldsTaken,
      });
    }
  }

  // WHERE THE ANSWER LANDS, AND WHERE THE RECEIPT LANDS. The rule and its reasoning live in
  // `planResumedChainDelivery`; this is the half that talks to Amazon Chime SDK.
  //
  // The answer's message is posted BEFORE sizing so continuation chunks hang off the message the answer
  // is actually in, and inherit ITS target rather than the placeholder's - otherwise a long answer ends
  // up half public.
  const delivery = planResumedChainDelivery({
    resumedChain: event.broadcastAnswer,
    isDuel: !!event.battleContext,
    taskIsPrivate: !!params.taskContext?.task && isPrivateVisibility(params.taskContext.task.visibility),
    placeholderIsTargeted: replyIsTargeted,
  });
  let deliveryMessageId = messageId;
  /** The message carrying the receipt, when it is the placeholder and still owes its final copy. */
  let acknowledgementMessageId: string | undefined;

  // ── A READING OWNS NO PLACEHOLDER, SO ITS PROPOSAL IS POSTED FRESH ────────
  //
  // While a queue is being read there should be ONE thing showing progress, and it is the notice -
  // the message the person watched fill up as they typed. A reading turn used to open a second
  // "One moment..." beside it, so a burst showed two working indicators for one piece of work, which
  // is what "why so many placeholders" was about.
  //
  // The router now stays silent for a reading, so nothing is opened. The proposal is posted HERE
  // instead, as a NEW message, and that is the half that matters: it must fall at the END of the
  // conversation. Writing it onto the notice would put it at the notice's position - created when
  // the queue FORMED, before the later messages it answers - which is the defect ADR-029 exists for,
  // "the finished answer appears in the bubble from before they were asked anything, above
  // everything sent since". The notice stays where it is and says what it always said; the reading's
  // output arrives after the messages it read.
  //
  // The same shape as the broadcast branch below, deliberately: post the bare placeholder text, then
  // let the ordinary delivery path update it. One code path writes answers, and this only changes
  // which message it writes to.
  //
  // ── POSTED ONLY BY THE PASS THAT WRITES TO IT (live 2026-09-14) ──────────────────────────────────
  //
  // This ran at the top of every pass, before the pass decided whether to hand off to another. A pass
  // that handed off never wrote to its message again, so each one left a "..." in the conversation
  // that nothing resolved - two of them in one owner test, and both were read back as assistant turns
  // by the next answer's history. So it is posted on demand, by the two exits that write a proposal
  // or a question into it, and a pass that hands off posts nothing.
  const postReadingCarrier = async (): Promise<void> => {
    if (deliveryMessageId || !event.triage) return;
    try {
      const posted = await sendChannelMessage(messagingClient, {
        ChannelArn: event.channelArn,
        Content: encodeURIComponent('...'),
        Type: 'STANDARD',
        Persistence: 'PERSISTENT',
        ChimeBearer: event.botArn,
        // No Target: a reading's proposal describes the queue to everyone it concerns, and an update
        // carries no target anyway.
      });
      if (posted.MessageId) {
        deliveryMessageId = posted.MessageId;
        // So a late failure can find it, the same reason the broadcast branch records its own.
        event.broadcastMessageId = posted.MessageId;
      }
    } catch (err) {
      // Best-effort, and the turn continues: the proposal is still parsed, the tasks are still
      // created and the queue is still cleared. What is lost is the person being TOLD, which the
      // settled notice below still partly covers.
      console.warn('[AsyncProcessor][triage] could not post the message to carry the proposal', err);
    }
  };

  // ── THE PLACEHOLDER BECAME THE NOTICE, SO THE ANSWER GOES AT THE END ─────────
  //
  // Messages queued behind this turn, and the notice was written into this turn's placeholder so it
  // sits right after the question and says what is happening to them. The answer is posted as a NEW
  // message, which falls after everything it addresses, instead of replacing the notice above them.
  // The same shape as the broadcast branch below: post the bare text, then deliver into it.
  if (placeholderIsNotice && !event.triage && !delivery.broadcastTheAnswer && !delivery.targetTheAnswer) {
    try {
      const posted = await sendChannelMessage(messagingClient, {
        ChannelArn: event.channelArn,
        Content: encodeURIComponent('...'),
        Type: 'STANDARD',
        Persistence: 'PERSISTENT',
        ChimeBearer: event.botArn,
        // No Target: a notice is only ever written into a public placeholder.
      });
      if (posted.MessageId) {
        deliveryMessageId = posted.MessageId;
        event.broadcastMessageId = posted.MessageId;
        console.log('[AsyncProcessor] the placeholder holds the queue notice; posting the answer at the end', {
          correlationId: event.correlationId,
        });
      }
    } catch (err) {
      // Answering into the notice is worse than late placement but better than no answer.
      console.warn('[AsyncProcessor] could not post the answer at the end; answering in the placeholder', err);
    }
  }
  /**
   * THE ANSWER IS GOING INTO THE NOTICE, because posting it at the end failed.
   *
   * The placeholder's first update was the notice, which declared `queue_ack`, and analytics reads a
   * message's kind from its first update. Declared on the answer, a final, archival takes this update as
   * the message's partner and pairs it as the answer it now holds, and the console names it so.
   */
  const answersInTheNotice = placeholderIsNotice && !event.triage
    && !delivery.broadcastTheAnswer && !delivery.targetTheAnswer && deliveryMessageId === messageId;

  if (delivery.broadcastTheAnswer) {
    // The placeholder is private, so it IS the receipt. The answer needs a public message of its own.
    try {
      const posted = await sendChannelMessage(messagingClient, {
        ChannelArn: event.channelArn,
        Content: encodeURIComponent('...'),
        Type: 'STANDARD',
        Persistence: 'PERSISTENT',
        ChimeBearer: event.botArn,
        // No Target. That is the entire point of this branch.
      });
      if (posted.MessageId) {
        deliveryMessageId = posted.MessageId;
        // SO A LATE FAILURE CAN FIND IT. From here on the answer belongs to this message, and the
        // handler`s catch resolves by correlation - which still names the placeholder.
        event.broadcastMessageId = posted.MessageId;
        // Only once the answer HAS somewhere public to go. Re-labeling the placeholder as a receipt
        // when the post failed would replace the person's answer with a note pointing at a message
        // that was never written.
        if (!event.suppressAcknowledgement) acknowledgementMessageId = messageId;
      }
    } catch (err) {
      // Fall back to the placeholder rather than losing the answer. It stays private, which is a
      // degraded duel rather than a missing one.
      console.warn('[AsyncProcessor] could not post the broadcast answer message; answering in place:', err);
    }
  }
  // ── PRIVATE WORK FROM A PUBLIC MESSAGE: THE DETAILS GO TO THE PERSON ALONE ────
  //
  // The placeholder is public, so it cannot hold anything about a private item. The answer gets a new
  // message targeted at the person, and the placeholder is closed out saying only that they were
  // answered privately, which names nothing about the work.
  /** Who the answer is addressed to when it moved to a targeted message of its own. */
  let answerTarget: { MemberArn: string }[] | undefined;
  /** The public line the placeholder is closed out with when the answer went private. */
  let placeholderCloseOut: string | undefined;
  if (delivery.targetTheAnswer && event.senderArn) {
    try {
      const posted = await sendChannelMessage(messagingClient, {
        ChannelArn: event.channelArn,
        Content: encodeURIComponent('...'),
        Type: 'STANDARD',
        Persistence: 'PERSISTENT',
        ChimeBearer: event.botArn,
        Target: [{ MemberArn: event.senderArn }],
        Metadata: JSON.stringify({ botResponse: true, targetedSender: event.senderArn }),
      });
      if (posted.MessageId) {
        deliveryMessageId = posted.MessageId;
        event.broadcastMessageId = posted.MessageId;
        answerTarget = [{ MemberArn: event.senderArn }];
        // ── A PLACEHOLDER THAT BECAME THE QUEUE NOTICE IS NOT CLOSED OUT AS A RECEIPT ──────────────
        //
        // The notice (and the reading's fold note in it) belongs to the queue, and the handover
        // settles it with this turn's attribution once the answer is delivered. Closing it out here
        // wrote the receipt over the note as `final`, so the settle then refused it as an answer and
        // the notice never reached `settled` (e2e, 2026-10-23: `stages seen: reviewing`).
        if (!placeholderIsNotice) {
          acknowledgementMessageId = messageId;
          placeholderCloseOut = templateLine('answered-privately', { copy });
        }
      } else {
        throw new Error('the private answer message was not created');
      }
    } catch (err) {
      // NOT answered in the public placeholder instead: that would publish the private item's details.
      // Failing the turn resolves the placeholder with the ordinary failure line, which says nothing
      // about the work, and the person can ask again.
      console.warn('[AsyncProcessor] could not post the private answer; failing the turn rather than answering in public', err);
      throw new Error('the private answer could not be posted; not answering a private item in public');
    }
  } else if (delivery.targetTheAnswer) {
    // No sender to target, so nothing about the private item may be posted at all.
    throw new Error('a private item was answered from a public message with no sender to target');
  }

  /**
   * Give the person their receipt once this turn's output is known, and close out the private
   * placeholder when the output moved to a message of its own.
   *
   * ONE helper, because every exit owes it: the answer, the clarifying question that asks for more
   * before an answer exists, and the stop. The exit that forgot is how a person was left watching a
   * "..." bubble that never resolved, beside a message they were never told to look at.
   *
   * THE WORDS FOLLOW WHAT WAS POSTED. The phase the caller declares is that fact:
   * `final` is an answer, `interim` is a question, `cancelled` is the stop line. A receipt reading "my
   * answer is in the conversation" beside a question sends the person looking for an answer that does
   * not exist.
   *
   * No-op on an ordinary turn, which answers on the placeholder itself and owes no receipt.
   */
  const closeOutAcknowledgement = async (phase: ResponsePhase): Promise<void> => {
    const receipt = placeholderCloseOut
      ?? (phase === 'cancelled'
        ? templateLine('turn-stopped', { copy })
        : resumedChainReceipt(phase === 'final' ? 'answer' : 'question', copy));
    if (!acknowledgementMessageId || acknowledgementMessageId === deliveryMessageId) return;
    try {
      await updateMessage(
        event.channelArn,
        acknowledgementMessageId,
        receipt,
        event.botArn,
        phase,
        // ── THE TURN'S ATTRIBUTION RIDES THE CLOSE-OUT ───────────────────────
        //
        // The receipt says what it closed out (the message, the intent, the task), so a reader of
        // this row knows which turn it belonged to without a join through the answer.
        //
        // WHAT RIDES AND WHAT MUST NOT is decided in `turn-attribution.ts`, next to the reasoning.
        // The short version: the compute fields would land on a second `messages` row and double
        // every token and cost sum.
        //
        // ── AND IT DECLARES ITSELF A RECEIPT, SO THE ANSWER KEEPS THE PAIRING ─
        //
        // Latency is paired from whatever triggered a message to the message itself. The answer is
        // the message the turn moved delivery to, and it declares its own `answersMessageId` and
        // carries its own intent on its own update. Left undeclared, this receipt is the earlier bot
        // message and both pairers took it, so the answer counted as a turn with no exchange and no
        // kind. Declared, both pairers skip it by the one test they already apply to every kind.
        { ...(closeOutAttribution({
          ...(event.userMessageId ? { userMessageId: event.userMessageId } : {}),
          ...(event.intent ? { intent: event.intent } : {}),
          ...(event.intentConfidence ? { intentConfidence: event.intentConfidence } : {}),
          ...(event.deliveryOption ? { deliveryOption: event.deliveryOption } : {}),
          ...(event.taskId ? { taskId: event.taskId } : {}),
          ...(turnEntry ? { entry: turnEntry } : {}),
        }) ?? {}), turnKind: RECEIPT_TURN_KIND },
      );
    } catch (err) {
      console.warn('[AsyncProcessor] could not close out the private acknowledgement:', err);
    }
  };

  // ── A READING IS PARSED, NOT READ, SO IT MUST NOT BE CHUNKED (code review, 2026-09-11) ──────────
  //
  // `handleLongResponse` splits an over-long reply, updates the placeholder with the first chunk and
  // SENDS the rest to the channel as their own persistent messages. That is right for an answer a
  // person reads. A triage turn's reply is a machine-readable reading - one line per queued id, with
  // markers - and the branch below parses it.
  //
  // Chunking it did two things at once, both bad. The later chunks were PUBLISHED, putting the
  // runtime's own vocabulary into the conversation for everyone to read. And the branch was then
  // handed chunk 0 alone, so the per-id line count no longer matched `event.triage.ids` and the
  // whole reading was discarded as unparseable - a queue read, judged, and thrown away, with the
  // publication as the only visible trace.
  //
  // A reading has nothing to deliver here anyway: it owns no placeholder and posts its own message
  // when it has a proposal. So there is no message to update and no chunk that needs to go anywhere.
  const isReadingTurn = !!event.triage?.ids.length;
  const longResponseResult = isReadingTurn
    ? { content: response }
    : attachment && !replyBesideAttachment
    ? { content: buildAttachmentLede(response) }
    : await handleLongResponse(
        deliverable,
        event.channelArn,
        event.botArn,
        deliveryMessageId,
        // ALREADY READ, above, off this turn's placeholder. Passing it is what stops the second
        // GetChannelMessage.
        //
        // AND DROPPED WHEN THE ANSWER WAS DELIBERATELY BROADCAST. The comment here used to claim the
        // chunks could not disagree with the delivery decision; they could, and only in this branch.
        // `broadcastTheAnswer` moves delivery to a NEW public message precisely BECAUSE the
        // placeholder was targeted - so it is exactly the case where this value is non-empty. The
        // first chunk updated the public message and every chunk after it was sent targeted, so the
        // room read a truncated answer and the requester got the rest privately.
        delivery.broadcastTheAnswer ? undefined : (answerTarget ?? placeholderTarget),
        // Nothing beyond the placeholder goes out if the person already asked for this to stop.
        stopped,
        copy,
      );

  const totalTime = Date.now() - startTime;

  // /battle: surface the clarification measured dimension
  // (project-battle-clarification-measured-dimension) into analytics —
  // how often this bot asked vs. forged ahead, and its active response
  // time (elapsed − time blocked on the user, banked on the row by
  // resumeBotFromWaiting across separate invocations). Analytical only,
  // NOT a user scorecard axis. Best-effort: getBotRow fails open so a
  // telemetry read can never block the bot's reply.
  let battleClarificationMetrics:
    | { clarificationCount: number; activeResponseMs: number }
    | undefined;
  // WHO THIS DUEL WAITS ON when a side parks: the person who ran `/battle`, recorded on the side's row at
  // fan-out. The waiting marker carries it so the client offers the answer control to that person alone
  // and tells everyone else whom the side is waiting on. The sender is the same person on every round-1
  // turn (the fan-out's `/battle` sender, or the owner whose answer resumed the side), so it stands in
  // when the row carries no owner.
  let duelOwnerId: string | undefined;
  if (event.battleContext) {
    const selfRow = await getBotRow(event.battleContext.battleId, event.botArn);
    battleClarificationMetrics = {
      clarificationCount: selfRow?.clarificationCount ?? 0,
      activeResponseMs: computeActiveResponseMs(totalTime, selfRow?.waitedMs),
    };
    duelOwnerId = selfRow?.initiatorUserSub || personIdFromArn(event.senderArn) || undefined;
  }

  // A non-battle task turn force-completes the task at finalize (see the updateTaskStatus below),
  // but activeTaskInfo was built from the mid-turn taskState. Reflect the terminal status in the
  // stamp so the archived exchange - and the admin Tasks tab, which reads task_status - shows
  // 'completed' rather than the intermediate state. Battle tasks keep their state-machine
  // progression (the force-complete is skipped for a battle mid-chain), so they are excluded here.
  if (activeTaskInfo && event.taskId && !event.battleContext) {
    // AT6: only mark 'completed' once the MACHINE reached a terminal state (or there is no machine); a
    // machine-backed task mid-flow stays 'in_progress' so status never contradicts task_state (e.g.
    // Completed vs still-extracting). Mirrors the DB update below.
    // THE PACK-MERGED MACHINES, not the platform defaults. Omitted, the helper fell back to
    // DEFAULT_TASK_STATE_MACHINES, and a task type declared only by a deployment pack or a profile
    // resolved to no machine at all - which the helper reads as "nothing to progress" and reports
    // COMPLETE. A mid-chain turn then closed the task. The mirror case is as bad: a pack that renames
    // a terminal state leaves the task in_progress for ever.
    const done = shouldMarkTaskCompleted(
      activeTaskInfo.type, params.taskContext?.task.taskState, turnTaskMachines,
    );
    activeTaskInfo.status = done ? 'completed' : 'in_progress';
    activeTaskInfo.label = getTaskLabel(activeTaskInfo.type, activeTaskInfo.status);
  }

  // SPEC-TASK-STATE-TRANSITIONS §6: stamp the machine state after this turn + the net transition
  // (first from → last to) applied this turn, so exchanges are sliceable by state and transitions
  // are countable. Distinct from activeTask.status (the task lifecycle) — this is the machine state.
  // The ACTIVE task's edges only: this stamps the exchange record for `event.taskId`, so a redirected
  // task's transition recorded here would attribute one task's movement to another in analytics.
  const taskTx = params.taskContext?.transitions?.filter((t) => !t.taskId);
  // A task the router CREATED this turn carries the OPEN edge: `from` is empty, because nothing
  // preceded the initial state. That empty `from` is what the turn-events projection reads as
  // `task_opened` - it is a declared signal (the router set taskCreated when createTask ran), never
  // inferred here. When the model ALSO advanced the machine on its first turn, the open edge wins the
  // `from` field and the final state wins `to`: opened_at is the fact this record must not lose, and
  // the same-turn advance is still visible as taskState.
  // THE PATH SO FAR, against the machine this turn ran under (SPEC-EVALUATION Appendix C2). Read from
  // the PERSISTED row, because the in-memory task learns a platform move's edge and not a model's, and
  // a log half-updated in memory would count one kind twice and the other not at all. Stamped on the
  // turn so the archive keeps it after the row ages out on its TTL. Fails open: no stamp, no harm.
  let taskTrajectory: TaskTrajectory | undefined;
  if (event.taskId && params.taskContext?.task && !event.battleContext) {
    try {
      const persisted = await getTask(event.taskId, event.channelArn);
      if (persisted) {
        taskTrajectory = trajectoryOf({
          taskType: persisted.taskType,
          taskState: persisted.taskState,
          stateHistory: persisted.stateHistory,
          turnsInState: persisted.turnsInState,
          machines: turnTaskMachines,
        });
      }
    } catch (err) {
      console.warn('[trajectory] could not read the task row; the turn carries no trajectory', {
        taskId: event.taskId, err: (err as Error)?.message,
      });
    }
  }

  const taskAnalytics = {
    taskState: params.taskContext?.task.taskState,
    taskTransition:
      taskTx && taskTx.length
        ? { from: event.taskCreated ? '' : taskTx[0].from, to: taskTx[taskTx.length - 1].to }
        : event.taskCreated && params.taskContext?.task.taskState
          ? { from: '', to: params.taskContext.task.taskState }
          : undefined,
    // HOW THE TASK ENDED, when this turn ended it, read against the PACK-MERGED machines this runtime holds. The archive
    // serves every classification and holds no pack, so a machine only a deployment pack declares is known to the
    // ledger's ending through this declaration (`terminalKindFor`).
    taskTerminal: machineTerminalKind(
      activeTaskInfo?.type ?? event.taskType, params.taskContext?.task.taskState, turnTaskMachines,
    ) ?? undefined,
  };

  // Build analytics metadata
  const analyticsMetadata = buildAnalyticsMetadata({
    messageNumber: conversationHistoryLength + 1,
    // The conversation's classification, from the tag the dispatcher read.
    classification: event.classification,
    // Point-in-time: the clearance the router saw, not one re-derived at read time.
    ...(event.userClearance && { userClearance: event.userClearance }),
    role: 'assistant',
    // WHICH ASSISTANT ANSWERED. `agent_type` is the RESPONDER'S identity, which is what every filter
    // and grouping in the console means by "assistant".
    //
    // IT USED TO CARRY THE CLASSIFICATION, and the query layer said so in its own comment: the two
    // coincided because a classification had exactly one assistant named after it, so the filter
    // separated nothing. Ship a second assistant into a classification with that in place and every
    // metric silently averages two assistants under one label, which defeats the separate-ownership
    // case the whole design rests on. The room's classification did not lose a home -
    // it has its own column, `conversation_classification`, written from `event.classification`.
    //
    // NO FALLBACK, for the reason the previous note gave about classification and which applies here
    // unchanged: absent records NOTHING rather than something plausible. Substituting the
    // classification would rebuild the exact conflation this removes, and a wrong value that looks
    // right is not discoverable. A missing one is.
    agentType: params.servingAssistant,
    ...(params.servingRole && { assistantRole: params.servingRole }),
    ...(params.servingRuntimeClassification && { runtimeClassification: params.servingRuntimeClassification }),
    intent: event.intent,
    intentConfidence: event.intentConfidence,
    ...(event.subjectDecision && { subjectDecision: event.subjectDecision }),
    ...(event.taskResolution && { taskResolution: event.taskResolution }),
    ...(event.routedAs && { routedAs: event.routedAs }),
    ...(event.classifierMs !== undefined && { classifierMs: event.classifierMs }),
    ...(event.routerMs !== undefined && { routerMs: event.routerMs }),
    ...(event.routerSteps?.length ? { routerSteps: event.routerSteps } : {}),
    ...(event.flowReceivedAt !== undefined && { flowReceivedAt: event.flowReceivedAt }),
    deliveryOption: event.deliveryOption,
    // Forwarded, not inferred. The router declares it; the ledger records it; nothing in between
    // guesses, which is the property that makes a repaired turn distinguishable from a slow one.
    ...(event.trigger && { trigger: event.trigger }),
    ...(turnEntry && { entry: turnEntry }),
    ...(relayedVia && { relayedVia }),
    ...(relayedStepUp && { relayedStepUp }),
    // The cause instant travels with the cause, so a proactive turn is measurable rather than merely
    // labeled. Carried here and not derived: only the dispatcher knows what it was reacting to.
    ...(event.triggerAtMs !== undefined && { triggerAtMs: event.triggerAtMs }),
    bedrockResponse: {
      model,
      inputTokens,
      outputTokens,
      latencyMs: bedrockTime,
    },
    // Image (generation-out) turns: persist the image count so the Effectiveness
    // cost path can price per-image (an image model reports 0 tokens).
    ...(params.imageCount != null && { imageCount: params.imageCount }),
    totalMs: totalTime,
    guardMs,
    placeholderResolveMs,
    ...(pollMs !== undefined && { pollMs }),
    ...(activeTaskInfo && { activeTask: activeTaskInfo }),
    ...(taskAnalytics.taskState && { taskState: taskAnalytics.taskState }),
    ...taskRunAttribution(params.taskContext),
    ...(taskAnalytics.taskTransition && { taskTransition: taskAnalytics.taskTransition }),
    ...(taskTrajectory && { taskTrajectory }),
    ...(taskAnalytics.taskTerminal && { taskTerminal: taskAnalytics.taskTerminal }),
    // THE VERSION AND THE MACHINE THE TASK STARTED ON (ADR-066), so a workflow change is measured by what each task ran.
    ...(params.taskContext?.task.originConfigId && { taskOriginConfigId: params.taskContext.task.originConfigId }),
    ...(params.taskContext?.task.originMachineHash && { taskOriginMachineHash: params.taskContext.task.originMachineHash }),
    ...(params.guardrailBlocked && { guardrailBlocked: true }),
    ...(params.guardrailFindings?.length && { guardrailFindings: params.guardrailFindings }),
    ...(params.wasFallback !== undefined && { wasFallback: params.wasFallback }),
    ...(params.fallbackReason && { fallbackReason: params.fallbackReason }),
    ...(params.retryCount !== undefined && { retryCount: params.retryCount }),
    ...(event.experimentId && { experimentId: event.experimentId }),
    ...(event.variantId && { variantId: event.variantId }),
    // P4 config attribution — stamp the config fingerprint resolved by the caller.
    ...(params.configIdentity && { configIdentity: params.configIdentity }),
    ...(params.profileAttribution && { profileAttribution: params.profileAttribution }),
    ...(params.modelChoice && { modelChoice: params.modelChoice }),
    // /battle: pass the typed AnalyticsBattleContext.
    // buildAnalyticsMetadata enforces the rollup-safety invariant
    // (battleContext present ⇒ assignmentMode='battle'), so we do NOT
    // hand-set assignmentMode here. steps[] is intentionally NOT put on
    // the Metadata (≤1KB cap; the compact summary rides the Content
    // marker below; large multi-step persistence is a Phase-2 concern).
    ...(event.battleContext
      ? {
          battleContext: {
            battleId: event.battleContext.battleId,
            round: event.battleContext.round,
            selfBotArn: event.battleContext.selfBotArn,
            rivalBotArn: event.battleContext.rivalBotArn,
            ...(battleClarificationMetrics ?? {}),
          },
        }
      // A present experimentId means an active experiment assigned the model, so the turn
      // is probabilistic; otherwise the model came deterministically from classification+intent resolution.
      // Don't mislabel a deterministic turn as an experiment (there may be none on this deployment).
      : { assignmentMode: event.experimentId ? 'probabilistic' : 'deterministic' }),
  });

  // Embed active task indicator for frontend
  // THE REFUSAL NAMES WHAT IT REFUSED, so every later turn reads the conversation without it (`lib/refused-message.ts`).
  // EVERY MESSAGE FOLDED INTO THE TURN WAS SCORED WITH IT, so all are refused, as many as one bounded declaration carries.
  const refused = params.guardrailBlocked
    ? refusalsThatFit([...new Set([event.answersMessageId || event.userMessageId, ...(event.foldedMessageIds ?? [])])].filter((id): id is string => !!id))
    : [];
  let finalContent = refused.length
    ? withTurnDeclaration(longResponseResult.content, { blocks: refused })
    : longResponseResult.content;
  if (activeTaskInfo) {
    finalContent += `<!--ACTIVE_TASK:${JSON.stringify(activeTaskInfo)}-->`;
  }

  // WHETHER THIS LEG LEAVES ITS TASK RUNNING, decided once and read twice: by the waiting marker below,
  // which has to ride on this update, and by the task-status and battle blocks after delivery. Only a
  // machine's terminal state completes a task (AT6), so a chain with legs left is still running.
  // A duel side whose chain has more legs to go is BUSY, not finished (ADR-026).
  const taskStillRunning = !!event.taskId && !shouldMarkTaskCompleted(
    event.taskType ?? params.taskContext?.task.taskType, params.taskContext?.task.taskState, turnTaskMachines,
  );
  // A ROUND-1 DUEL SIDE WHOSE CHAIN HAS LEGS LEFT PARKS ON THE PERSON (ADR-026), and this message is the
  // step it parks on. It carries the same `<!--battlewaiting-->` marker a clarifying question carries,
  // so the client draws the side's answer control on the step the person is reading, and the resume and
  // the end of the duel take it down through the one clear both already use.
  if (event.battleContext?.round === 1 && taskStillRunning) {
    finalContent += battleWaitingMarker({
      battleId: event.battleContext.battleId,
      botArn: event.botArn,
      ownerId: duelOwnerId,
    });
  }

  // /battle: compact per-variant scorecard summary. Appended to the
  // Content marker (NOT the ≤1KB Chime Metadata). The placeholder's
  // <!--battle:--> marker is gone after this updateMessage; the chime
  // provider merges these summary fields into the placeholder-derived
  // battle. estCostUsd is null-honest (rate table returns null when it
  // can't estimate → marker emits an empty value → scorecard shows "—").
  if (event.battleContext) {
    const isImageGen = params.imageCount != null;
    // A SIDE'S COST IS ITS STEPS SUMMED (ADR-064 decision 7): a task-shaped side's chain runs text steps and, for an image
    // duel, the image step's action, each a step with its own cost. The single-model estimate stands where no step is priced.
    const battleCost = summedStepCostUsd(params.steps) ?? estimateStepCostUsd({
      modelId: model,
      tokensIn: inputTokens,
      tokensOut: outputTokens,
      ...(isImageGen && { imageCount: params.imageCount }),
    });
    // Transparency: thread the side's profile name + the underlying model's
    // provider + human label (e.g. Claude Sonnet 4.6, Amazon Nova Canvas)
    // + token / image counts. The frontend renders these as a subtitle
    // under the side's name (e.g. Assistant / Claude Sonnet 4.6), with
    // provider in a tooltip, so a profile name that names no model is not
    // opaque. URI-encoded for values that may carry spaces. Absent or
    // unknown is honest empty (never fabricated).
    let modelLabel = '';
    let providerLabel = '';
    if (isImageGen) {
      const k = imageGenModelIdToKey(model);
      if (k && IMAGE_GEN_MODELS[k]) {
        modelLabel = IMAGE_GEN_MODELS[k].displayName;
        providerLabel = 'amazon';
      }
    } else {
      const k = bedrockModelIdToKey(model);
      if (k) {
        const def = getModelCatalog('us-east-1', '000000000000')[k];
        modelLabel = def?.displayName ?? '';
        providerLabel = def?.provider ?? '';
      }
    }
    const namePart =
      params.battleSelfDisplayName != null && params.battleSelfDisplayName !== ''
        ? `,name=${encodeURIComponent(params.battleSelfDisplayName)}`
        : '';
    const providerPart = providerLabel ? `,provider=${providerLabel}` : '';
    const labelPart = modelLabel ? `,modelLabel=${encodeURIComponent(modelLabel)}` : '';
    const tokensInPart = isImageGen ? '' : `,tokensIn=${inputTokens ?? 0}`;
    const tokensOutPart = isImageGen ? '' : `,tokensOut=${outputTokens ?? 0}`;
    const imageCountPart = isImageGen ? `,imageCount=${params.imageCount}` : '';
    finalContent +=
      `<!--battlestats:battleId=${event.battleContext.battleId}` +
      `,round=${event.battleContext.round}` +
      `,responseMs=${bedrockTime}` +
      `,estCostUsd=${battleCost ?? ''}` +
      `,modelId=${model}` +
      `${providerPart}${labelPart}${tokensInPart}${tokensOutPart}${imageCountPart}` +
      `${namePart}-->`;
  }

  // Build final metadata with optional attachment.
  //
  // `targetedSender`: the platform's statement of the reply's intended recipient, which the client checks against the
  // message's Target (`targetIntegrity.ts`). It is stamped exactly when the message it lands on is targeted
  // (replyIsTargeted, derived above from the placeholder's real Target): a 1:1 AUTO reply and an @all broadcast are
  // untargeted and carry no stamp, since neither is meant for one member alone.
  // Out-of-band analytics (SPEC-MESSAGE-METADATA-CODEBOOK.md Phase 1; ADR-016).
  // The full analytics blob is the durable record; the Chime Metadata only needs
  // the small set the frontend renders. When the out-of-band store is
  // provisioned (Aurora mode), slim the Metadata and persist the full blob there
  // keyed by this message's id — freeing the 1024 budget and making analytics
  // robust against the cap. When it is NOT provisioned (Athena mode, which has no
  // archival consumer for these fields), keep the full Metadata exactly as before
  // (plus the Phase-0 shedding backstop in safeMetadataString). messageId here is
  // the placeholder id this finalize updates, i.e. the Chime MessageId archival
  // will key on.
  const fullAnalytics = analyticsMetadata as unknown as Record<string, unknown>;
  const messageMetadata: Record<string, unknown> = {
    ...(messageAnalyticsEnabled() ? pickFrontendMetadata(fullAnalytics) : fullAnalytics),
    ...(attachment && { attachment }),
    // THE DELIVERED DOCUMENT'S REFERENCE, INLINE, WHEN THERE IS NO OUT-OF-BAND STORE (SPEC-EVALUATION
    // FR22). With the store (Aurora mode) the reference rides the out-of-band record below and archival
    // copies the file. Without it (Athena mode) the inline Metadata is the only record that reaches the
    // archive, so a compact reference rides here for the Athena-mode runner, which makes the archive's
    // copy and grades it. Compact because the Metadata is size-capped: no requirements, and it is shed
    // under the cap before anything a person sees (METADATA_SHED_ORDER).
    ...(!messageAnalyticsEnabled() && params.deliveredDocument && attachment
      ? { deliveredDocument: inlineDeliveredDocument(params.deliveredDocument) }
      : {}),
    // AND the answer stays on the targeted message: on a broadcast resume the final moves to a NEW public message
    // (delivery.broadcastTheAnswer), which carries no Target and so no stamp. The stamp describes the message the
    // metadata lands ON, not the placeholder the turn started with, so it always agrees with that message's Target.
    ...(((replyIsTargeted && !delivery.broadcastTheAnswer) || answerTarget) && event.senderArn
      && { targetedSender: event.senderArn }),
    // THE DECLARED CAUSE, KEPT INLINE, and it is the reason the interaction breakdown exists at
    // all. It is already in `fullAnalytics`, but the line above inlines only the frontend-kept
    // fields once the out-of-band store is on - so the trigger survived only in that store, which
    // is written AFTER the model call and, on a broadcast resume, keyed to the answer rather than
    // to the placeholder. Archival reads the store when it archives, so it looked for a row that
    // did not exist yet and recorded null on every turn ever measured.
    //
    // Carried here it costs nothing: this metadata rides an update the turn already performs. It
    // lands on the UPDATE rather than the CREATE, which is why the ledger carries it through and
    // the view takes the turn's trigger from whichever row declared one (migration 038).
    ...(event.trigger && { trigger: event.trigger }),
    ...(turnEntry && { entry: turnEntry }),
    ...(relayedVia && { relayedVia }),
    ...(relayedStepUp && { relayedStepUp }),
    // ── WHAT THIS ANSWERS, DECLARED RATHER THAN RE-DERIVED ──────────────────
    //
    // The same argument as `trigger` directly above, applied to the other half of the question. An
    // exchange is "an assistant answered this message", and the turn KNOWS which message that is -
    // `userMessageId` is defined as exactly that. Archival does not use it. It reconstructs the
    // pairing instead, from a `<!--corr:` marker in the CONTENT, a one-hour bound, an absence of
    // intervening user messages, and a 24-hour lookback.
    //
    // Every one of those is a proxy, and each fails in a way the declared fact would not:
    //  - the marker lives in content, so a reply the PROCESSOR posts itself (a broadcast answer, a
    //    reading's proposal) carries none and can never pair, however plainly it is an answer;
    //  - the time bound and the intervening-message test are inference about intent;
    //  - the 24-hour lookback makes a missed pairing permanent.
    // Measured 2026-09-10: 62 unpaired bot rows carrying ordinary turn intents (`general`,
    // `financial_metric`) that no marker rule could ever have paired, and 48 that were marked and
    // still did not pair.
    //
    // It also cannot express assistant-to-assistant: a duel side answering its rival is an exchange
    // between two assistants, and "the nearest preceding USER message" is the wrong question for it.
    //
    // WHEN KNOWN, NOT AT ANY PRICE. Absent means no component has paid to resolve it, and this is not
    // the place to buy it - a channel read here sits in front of the person's answer. The heuristic
    // remains for those, so this is additive: rows that carry it can be paired deterministically,
    // rows that do not are no worse off than before.
    // THE CONTACT FORM THE TURN'S INTENT DECLARES (`IntentDef.contactForm`): data the widget draws beside this answer, kept
    // inline since the slimming above keeps only the fields it lists.
    ...(event.responseSettings?.contactForm && { contactForm: event.responseSettings.contactForm }),
    ...((event.answersMessageId || event.userMessageId) && { answersMessageId: event.answersMessageId || event.userMessageId }),
    // ── A READING IS QUEUE WORK, AND SAYS SO ────────────────────────────────
    //
    // A reading answers a BURST, not a message. There is no single id it could name, so it declares
    // its KIND instead and queue analytics owns it: drain depth, time to drain, work created. It is
    // not an exchange and must not be counted as one.
    //
    // DECLARED, NOT INFERRED FROM AN ABSENCE. It already fails to mint an exchange today, but only by
    // accident: it posts its proposal as a fresh message with no `<!--corr:` marker, and the pairing
    // rule happens to require one. That is the same coincidence that lets a broadcast answer - a real
    // reply to a real message - go unpaired, so the exclusion cannot be read as intent. Saying which
    // it is makes the two separable: this one is meant to be outside the exchange population, and the
    // other is a defect.
    //
    // The ids travel with it because the drain is what they belong to. A count of readings says
    // nothing; a reading that read four messages and created three pieces of work says what happened.
    // AN IDLE ASSISTANT'S PICKUP IS A TASK TURN NOBODY'S MESSAGE STARTED, and says so (ADR-063 decision 5).
    ...declaredTurnKind(event),
    // ── AND WHICH QUEUED MESSAGES THIS ANSWER ADDRESSES ─────────────────────
    //
    // "Queued responses are still responses. They should be tracked as responses for all messages
    // being answered in the queue but clearly labeled as messages that were in queue so they can be
    // looked at separate from exchanges that are 1 to 1."
    //
    // The reading produced one entry per queued message and this turn folded the ones it marked
    // `amends` into the answer. That is the mapping, DECLARED at the moment it became true - not
    // inferred from adjacency, which is what ADR-033's "the mapping does not exist" paragraph
    // refuses and rightly. Archival turns each id into its own exchange against this message,
    // labeled `folded`, so a queued wait is counted as the response it is and can still be read
    // apart from a 1:1 turn.
    //
    // NOT SHED. It is bounded by the queue bound (five) and it is the only record these messages
    // will ever have of being answered; a field dropped to save a step metric would lose them.
    ...(event.foldedMessageIds?.length ? { answeredQueued: event.foldedMessageIds } : {}),
    // See `answersInTheNotice`. Inline, so it survives the slimming above and reaches archival.
    ...(answersInTheNotice ? { answeredInNotice: true } : {}),
  };

  // Out-of-band analytics (Phase 1): persist the FULL analytics blob keyed by
  // this message id BEFORE the Chime update, so the row is in place before the
  // (slimmed) message can reach archival via Chime's Kinesis mirror. No-op when
  // the store is unavailable (Athena mode) — see messageMetadata above.
  // steps[] (per-Converse-iteration telemetry) lives ONLY here, never inline:
  // it would blow the 1024 Metadata cap and only archival/admin consume it.
  //
  // ABOVE THE CLARIFICATION BRANCH, AND THAT PLACEMENT IS THE POINT. That branch RETURNS, so while
  // this write sat below it a round-1 clarification produced no analytics row at all: a turn that ran
  // a full Converse loop to compose a question archived with no tokens, no cost, no steps[] and no
  // latency, and the dimension the question is measured FOR (asked vs. forged ahead) lost its cost
  // half. Every delivery branch burns the same compute, so every delivery branch records it - the
  // write belongs to the TURN, not to the shape of its delivery.
  //
  // IT CANNOT FORGE A FINISH, which is the thing to check before moving a telemetry write earlier.
  // Finality is DECLARED (`respPhase`), and the clarification update declares 'interim'; archival
  // merges this record OVER the inline metadata but adds no `respPhase` of its own, so 'interim'
  // stands and `agent_final_at` stays unset. The legacy `total_ms IS NOT NULL` fallback fires only
  // when NO phase was declared, and `clearBattleWaitingMarker` re-sends the message's existing
  // Metadata, so the later marker-clearing update re-declares 'interim' too. A turn that asked a
  // question is now measured without being mistaken for one that answered.
  const writeTurnAnalytics = () => writeMessageAnalytics({
    // The message the ANSWER is in, which on a broadcast resume is not the placeholder. Keyed on the
    // wrong id, the analytics row would describe a message carrying an acknowledgement, and the
    // archive would hold the answer with no telemetry attached to it. On the clarification branch it
    // is the message the QUESTION is in, by the same rule: this turn's output.
    messageId: deliveryMessageId,
    channelArn: event.channelArn,
    // steps + the latency split (model_ms/tool_ms) + processorEntryMs (server-clock handler entry, for
    // inbound_ms) ride the out-of-band record only, never the size-capped Chime Metadata (LATENCY-TARGETS.md).
    analytics: {
      ...fullAnalytics,
      ...(params.steps?.length ? { steps: params.steps } : {}),
      // ABSENT WHEN NOTHING WAS RETRIEVED, which is the honest shape: a turn that used no documents
      // has no groundedness to assess, and an empty array would read as "retrieved nothing" rather
      // than "did not retrieve". The evaluator distinguishes those.
      ...(params.retrievedPassages?.length ? { retrievedPassages: params.retrievedPassages } : {}),
      ...(params.toolCalls?.length ? { toolCalls: params.toolCalls } : {}),
      ...(params.toolsOffered?.length ? { toolsOffered: params.toolsOffered } : {}),
      // THE REPLY-PREFERENCE KEYS THE ANSWER WAS GIVEN, registry values and never the person's words, so a golden entry
      // nominated from this answer is answered under the same directive when a draft is run against it (ADR-065).
      ...(event.replyPreferences && Object.keys(event.replyPreferences).length ? { replyPreferences: event.replyPreferences } : {}),
      // Only on the turn whose answer carries the document. The attachment it describes rides this
      // same message, so the reference and the file land on one archived row.
      ...(params.deliveredDocument && attachment ? { deliveredDocument: params.deliveredDocument } : {}),
      ...(params.documentTemplate ? { documentTemplate: params.documentTemplate } : {}),
      ...(params.modelMs !== undefined ? { modelMs: params.modelMs } : {}),
      ...(params.toolMs !== undefined ? { toolMs: params.toolMs } : {}),
      // Only when TRUE (G9). A cold start is the rare event; writing `false` on every warm turn would
      // put a byte on every record to say nothing happened, and archival reads absence as warm.
      ...(params.coldStart ? { coldStart: true } : {}),
      processorEntryMs: startTime,
      // THE INTENT EACH FOLDED QUEUED MESSAGE WAS CLASSIFIED AS (ADR-064 decision B). Out of band only: it is read by
      // archival's queue-fold pass, never by the person's client, and it must not spend the inline Metadata's budget.
      ...(event.foldedMessageIds?.length && event.foldedIntents && Object.keys(event.foldedIntents).length
        ? { answeredQueuedIntents: event.foldedIntents }
        : {}),
    },
  });
  // A READING HAS NO MESSAGE YET: it is posted by the exit that writes into it, and that exit records
  // this turn's analytics against it (`postReadingCarrier`). Every other turn records here.
  if (!event.triage) await writeTurnAnalytics();

  // /battle round-1 clarification (SPEC-BATTLE.md "Clarification
  // Routing"). Whether a model asks a clarifying question vs. wrongly
  // forges ahead is a MEASURED battle dimension (see
  // project-battle-clarification-measured-dimension): detection is the
  // explicit NEED_CLARIFICATION sentinel, never substring inference.
  //
  // ONE message, broadcast (ADR-029): this side's public message becomes the QUESTION and stays that
  // way. The second, `Target`-ed question message is gone, and with it the case where a clarification
  // with no resolvable sender left the user with a waiting bubble and no question in it.
  //
  // A clarifying round-1 reply is NOT round-1 completion — the asking bot enters WAITING_FOR_USER so
  // the round-2 orchestrator stays suppressed until this bot later completes (we return BEFORE the
  // task-complete and terminal/orchestrator blocks). Idempotent under retry: markBotWaitingForUser is
  // conditional on state=INVOKED, so a re-delivery returns false and clarificationCount is not
  // double-counted.
  // ── A TRIAGE TURN'S REPLY IS A READING, NOT AN ANSWER (ADR-033) ─────────────────────────────────
  //
  // The model was asked to classify the queued messages, not to address them, so its raw reply is
  // machine-readable lines that must never reach the channel. What the person sees is the PROPOSAL
  // built from it: what became work, in what order, and whether the thing already in flight is still
  // wanted.
  //
  // AN UNREADABLE REPLY POSTS NOTHING AND CREATES NOTHING. `parseTriageProposal` returns null unless
  // every queued message is accounted for with values inside the closed sets, and the queue is left
  // in place for the next turn to try again. Late is recoverable; a half-applied reading is not,
  // because its remainder gets cleared with no work behind it.
  //
  // ── THE TASKS ARE CREATED HERE, BEFORE THE PROPOSAL IS POSTED ───────────────────────────────────
  //
  // The work exists as open items the moment the person is shown it, and their answer decides what
  // happens to each - which may be closing it immediately. That is why creation comes first: a
  // proposal that describes work not yet recorded anywhere would be lost entirely if this turn died
  // between posting and being answered, and the person would have been told their messages landed.
  //
  // Nothing is EXECUTED by creating them. `queued_request` starts in `proposed`, which awaits the
  // requester, so each task sits in their queue as something they must direct - the pause the ADR
  // describes, expressed in the state machine every other awaiting task already uses rather than as
  // a confirm step built beside it.
  if (event.triage?.ids.length) {
    // ── THE QUEUE MOVED UNDER THE READING, SO READ IT AGAIN (DESIGN 2.3, step 1) ──────────────────
    //
    // "Review the full queue. Every message waiting, together, not one at a time. Three messages
    // that are one request read as one request only when they are seen at once."
    //
    // A reading is dispatched ~200 to 500ms after the first message lands, so the second and third
    // of a burst routinely arrive while the model is still answering about the first. Their own
    // arrival triage correctly loses the claim to this reading - and nothing ever brought them
    // back. The drain read one of three, posted a proposal for that one, and left the rest queued
    // behind a notice it could not honestly settle. Measured live: four readings in one e2e run
    // logged `read: 1, stillWaiting: 2`, and the client showed the waiting styling until the test
    // gave up 90s later.
    //
    // THE MACHINERY WAS ALREADY HERE AND HAD ONE TRIGGER. Step 3 below takes another pass when the
    // MODEL says it cannot tell yet, and re-reads the same ids to catch edits and deletes. It was
    // never entered when the QUEUE moved, which is the other reason a reading is not ready.
    //
    // BEFORE THE PARSE, for the same reason step 3 is: a further pass REPLACES this reading rather
    // than adding to it, so one drain still produces one proposal. Checked after the clear instead,
    // the tasks and the proposal for the first batch are already posted and the drain emits a
    // second proposal for the same queue - the duplicate the arrival claim exists to prevent.
    //
    // THE WHOLE QUEUE, never just the difference. Reading only what arrived would classify the
    // burst in pieces, which is the defect this fixes rather than a cheaper version of the fix.
    //
    // BOUNDED BY THE SAME COUNT, because it is the same loop. On exhausting it the reading in hand
    // is used, the remainder stays queued and the notice stays honestly unsettled - the exit
    // section 2.3 already describes, and the warning at the settle below still names it.
    //
    // NOT WHEN STOPPED. Re-reading a queue for a turn the person just ended is work they asked to
    // stop, the same rule the amendment fold follows.
    const triageReadIds = event.triage.ids;
    const triageResponderId = principalIdFromArn(event.botArn);
    const queuedNow = await readTurnState({ channelArn: event.channelArn, responderId: triageResponderId })
      .then((r) => r.queued)
      .catch(() => triageReadIds);
    const arrivedSinceRead = queuedNow.filter((id) => !triageReadIds.includes(id));
    if (arrivedSinceRead.length && !stopped && mayTakeAnotherPass(event.triage)) {
      // ── WHAT THIS PASS FOUND IS KEPT, EVEN THOUGH ITS PROPOSAL IS NOT ─────────
      //
      // The next pass replaces this reading's PROPOSAL, so one drain still produces one. It must not
      // also discard what this pass found to be follow-ups: recording them now is what lets the
      // running answer fold them in while the next pass is still reading. Measured live: the first
      // pass finished at 20:45:42.5 and was thrown away, the answer was ready at 48.3 with nothing
      // recorded, and the second pass recorded the follow-ups at 56.6.
      //
      // Recorded only while the work they amend is still running or parked waiting for this reading.
      // `recordAmendments` takes only ids still queued and not yet recorded, so the next pass reading
      // the same messages cannot record them twice, and one the answer has already folded (and taken
      // off the queue) cannot come back.
      if (event.triage.inFlight) {
        const passReading = (params.reading
          ? proposalFromReadingTool(params.reading, event.triage.ids)
          : null) ?? parseTriageProposal(longResponseResult.content, event.triage.ids);
        const passAmends = (passReading?.items ?? [])
          .filter((item) => item.intent === 'amends')
          .map((item) => item.messageId);
        if (passAmends.length) {
          const live = await readTurnState({ channelArn: event.channelArn, responderId: triageResponderId })
            .catch(() => undefined);
          const stillRunning = !!live && !live.unreadable
            && ((live.busy && live.holder !== event.correlationId) || !!live.parkedTurn);
          if (stillRunning) {
            const recorded = await recordAmendments({
              channelArn: event.channelArn, responderId: triageResponderId, messageIds: passAmends,
            });
            console.log('[AsyncProcessor][triage] kept this pass\'s follow-ups before reading again', {
              correlationId: event.correlationId, recorded: recorded.length,
            });
          }
        }
      }
      const movedReread = await triageQueuedMessages({
        channelArn: event.channelArn,
        botArn: event.botArn,
        classification: event.classification || '',
        queued: queuedNow,
      });
      const movedRedispatched = movedReread.messages.length
        ? await dispatchTriageTurn({
          channelArn: event.channelArn,
          botArn: event.botArn,
          classification: event.classification || '',
          correlationId: event.correlationId,
          senderArn: event.senderArn || '',
          messages: movedReread.messages,
          visibility: event.triage.visibility,
          accountedIds: movedReread.emptiedIds,
          ...(event.triage.inFlight
            ? { inFlightLabel: event.triage.inFlightLabel || 'the work already in progress' }
            : {}),
          pass: event.triage.pass + 1,
          // WHAT THIS PASS AND THE ONES BEFORE IT COST, recorded on the message the final pass posts.
          priorPasses: { inputTokens, outputTokens, bedrockMs: bedrockTime },
          // THE FIRST RELEASE, carried: this pass continues the same reading, which is timed from the
          // instant the queue released its work, not from this redispatch.
          ...(event.triggerAtMs !== undefined ? { queueReleasedAtMs: event.triggerAtMs } : {}),
        })
        : false;
      if (movedRedispatched) {
        console.log('[AsyncProcessor][triage] the queue moved under the reading; reading it again', {
          correlationId: event.correlationId,
          pass: event.triage.pass + 1,
          read: triageReadIds.length,
          arrived: arrivedSinceRead.length,
        });
        // THE PLACEHOLDER, THE LOCK AND THE QUEUE ALL STAY, exactly as step 3 leaves them: the
        // dispatched pass runs on THIS correlation, takes no lock of its own, and is the pass that
        // will clear the queue it reads.
        return { redispatched: true };
      }
      // SAID OUT LOUD. The reading about to be used covers less than the queue holds, and the
      // settle below will leave the notice unsettled without explaining why it could not grow.
      console.warn('[AsyncProcessor][triage] the queue moved and the re-read could not be dispatched; '
        + 'proceeding on what was read', {
        correlationId: event.correlationId,
        read: triageReadIds.length,
        arrived: arrivedSinceRead.length,
      });
    }

    // ── STEP 3 OF THE LOOP: DOES IT NEED ANOTHER PASS BEFORE IT CAN RETURN? (DESIGN 2.3) ──────────
    //
    // The step with no analogue in the single-call version: a reading assembled from a queue the
    // assistant only partly understands is worse than a slower one, because the person corrects it by
    // hand. Checked BEFORE the proposal parse, because a reply that asked for another pass carries no
    // `TRIAGE:` lines and would otherwise read as an unusable reply and be logged as a failure.
    const anotherPass = parseAnotherPassRequest(longResponseResult.content, event.triage.ids);
    if (anotherPass.requested) {
      const affordable = mayTakeAnotherPass(event.triage);
      // RE-READ FROM THE CHANNEL rather than carrying content forward. A message edited between
      // passes is triaged as edited and one deleted disappears, which is the same rule the first
      // read follows and the reason the queue holds ids rather than words.
      const reread = affordable
        ? await triageQueuedMessages({
          channelArn: event.channelArn,
          botArn: event.botArn,
          classification: event.classification || '',
          queued: event.triage.ids,
        })
        : null;
      const redispatched = reread?.messages.length
        ? await dispatchTriageTurn({
          channelArn: event.channelArn,
          botArn: event.botArn,
          classification: event.classification || '',
          correlationId: event.correlationId,
          senderArn: event.senderArn || '',
          messages: reread.messages,
          visibility: event.triage.visibility,
          accountedIds: reread.emptiedIds,
          ...(event.triage.inFlight
            ? { inFlightLabel: event.triage.inFlightLabel || 'the work already in progress' }
            : {}),
          // THE CHAIN DEPTH IS WHAT TRAVELS, and it is now the only thing that bounds this loop.
          pass: event.triage.pass + 1,
          // WHAT THIS PASS AND THE ONES BEFORE IT COST, recorded on the message the final pass posts.
          priorPasses: { inputTokens, outputTokens, bedrockMs: bedrockTime },
          // THE FIRST RELEASE, carried: this pass continues the same reading, which is timed from the
          // instant the queue released its work, not from this redispatch.
          ...(event.triggerAtMs !== undefined ? { queueReleasedAtMs: event.triggerAtMs } : {}),
        })
        : false;

      if (redispatched) {
        console.log('[AsyncProcessor][triage] the reading is not ready; taking another pass', {
          correlationId: event.correlationId,
          pass: event.triage.pass + 1,
          reason: anotherPass.reason,
        });
        // THE PLACEHOLDER STAYS AND IS NOT RESOLVED. The next pass owns this correlation and will
        // update the same message, so resolving it here would leave the person watching a settled
        // bubble while a turn about their messages is still running. The queue is NOT cleared: the
        // pass that produces a reading is the one that clears it.
        //
        // AND THE LOCK GOES WITH IT. The dispatched pass runs on THIS correlation and takes no lock
        // of its own, so releasing here opens the conversation while it reads.
        return { redispatched: true };
      }

      // ── THE CLARIFYING EXIT ──────────────────────────────────────────────────────────────────
      //
      // The bound is spent, or the re-dispatch failed. Either way the loop stops here and ASKS
      // rather than returning the guess it just said it did not have. Late is recoverable; a
      // half-understood reading that has already created tasks is not.
      //
      // The queue is left in place, so the next notice tries again from a clean pass count.
      console.warn('[AsyncProcessor][triage] the loop is spent; asking rather than guessing', {
        correlationId: event.correlationId,
        pass: event.triage.pass,
        affordable,
        reason: anotherPass.reason,
      });
      // THE MODEL'S PROSE IS REFUSED WHEN THE BATCH WAS MIXED, exactly as `buildProposalMessage`
      // refuses it. The reading was shown every queued message INCLUDING the targeted ones, and
      // nothing in its contract tells it which of them the room may not see - so its paragraph is
      // free to narrate a private request into a message it cannot know is public. This message is
      // the untargeted placeholder the whole room reads.
      //
      // The other exit guards this and this one did not, which is the worse half of the pair: it
      // runs precisely when the model is confused, and a confused paragraph is the likeliest one to
      // quote a request back verbatim while explaining what it could not work out.
      //
      // The cost of refusing is the persona and the conversation's language at the one moment the
      // assistant is admitting confusion. That is a real loss and it is smaller than publishing
      // somebody's private request.
      const targetedInBatch = (event.triage.targetedIds ?? []).length;
      await postReadingCarrier();
      await writeTurnAnalytics();
      await updateMessage(
        event.channelArn,
        deliveryMessageId,
        (targetedInBatch ? '' : longResponseResult.content.split(/^PROPOSAL:/m)[1]?.trim())
          || noticeLine(copy, 'triageUnclear'),
        event.botArn,
        // INTERIM. A question is not an answer, and stamping an end-to-end time on a wait that is
        // still going would fold an unfinished interaction into the latency average.
        'interim',
        messageMetadata,
      );
      return { redispatched: false };
    }

    // ── THE QUEUE HAS A STATE, AND IT MOVES (DESIGN 2.4.2) ────────────────────────────────────
    //
    // A queue being worked looks exactly like a queue that is stuck. The reading has just run, so
    // this is the first moment there is anything true to say beyond 'waiting'.
    // AND THE DRAIN'S OWN TASK COMES FROM THE SAME READ, because the stage a person is shown and the
    // task's state are one fact and were being kept as two: the notice moved while `taskState` sat in
    // `waiting` for the drain's whole life, which reports every drain as never having started to the
    // operator view and to the resolution timing that read it.
    const stageState = await readTurnState({
      channelArn: event.channelArn, responderId: principalIdFromArn(event.botArn),
    }).then((r) => ({ noticeId: r.noticeId, drainTaskId: r.drainTaskId, queuedIntents: r.queuedIntents ?? {} }))
      .catch(() => ({ noticeId: undefined, drainTaskId: undefined, queuedIntents: {} as Record<string, string> }));
    const noticeForStages = stageState.noticeId;
    // One read for the drain, not one per stage: the record has already settled the ordering.
    const recordDrainStage = drainStageRecorder({
      taskId: stageState.drainTaskId ?? '', channelArn: event.channelArn,
    });
    // Captured, because the closure below loses the narrowing this branch already established.
    const stageDepth = event.triage.ids.length;
    const showStage = async (status: Parameters<typeof advanceQueueNotice>[0]['status']) => {
      if (!noticeForStages) return;
      // THE RECORD DECIDES. Its conditional advance refuses a stage that cannot legally follow the
      // stored one, which is what settles the real race between the private half and the clear. The
      // task follows that decision rather than asking the machine a second time, because two
      // independent answers to "did this stage happen" is exactly how the two records would drift.
      const advanced = await advanceQueueNotice({
        channelArn: event.channelArn,
        botArn: event.botArn,
        responderId: principalIdFromArn(event.botArn),
        noticeId: noticeForStages,
        depth: stageDepth,
        status,
        ...(copy ? { copy } : {}),
      });
      if (advanced) await recordDrainStage(status);
    };
    await showStage('reviewing');

    // ── THE RECORDED READING WINS, AND THE PROSE IS THE FALLBACK ───────────────────────────────
    //
    // The reading tool is a CHOICE FROM A SET: the intent, the priority and the message id are all
    // enums, so a value outside them is not something to detect and reject, it is something the model
    // cannot express. That is the deterministic channel, and it is preferred whenever it is there.
    //
    // The text contract stays as the fallback, not as dead weight. A provider that does not enforce -
    // or does not support - a tool schema still has a way to answer, and both channels are validated
    // by the same closed sets, so neither can accept what the other would refuse.
    //
    // And when NEITHER produced a reading, the derived floor still runs and marks every message
    // unclear. Three tiers, and the two that need no cooperation from the model are the outer ones.
    // AND THE MODEL'S OWN WORDS ARE THE PROPOSAL, with no marker to separate them.
    //
    // On the text channel `PROPOSAL:` divides the machine half from the spoken half. On this one
    // there is no machine half in the text at all, so the whole reply is the spoken proposal - and
    // taking it is what keeps the assistant's persona and the conversation's language in front of
    // the person (tenet D11). Without it the reading was recorded and the proposal was composed from
    // the items instead: correct, and in the same flat English for every deployment.
    const recordedRaw = params.reading
      ? proposalFromReadingTool(params.reading, event.triage.ids)
      : null;
    const spokenOnToolChannel = spokenFromReply(longResponseResult.content || '');
    const recorded = recordedRaw && spokenOnToolChannel
      ? { ...recordedRaw, spoken: spokenOnToolChannel }
      : recordedRaw;
    const judged = recorded ?? parseTriageProposal(longResponseResult.content, event.triage.ids);
    console.log('[AsyncProcessor][triage] how the reading arrived', {
      correlationId: event.correlationId,
      viaTool: !!recorded,
      toolCalled: !!params.reading,
      usable: !!judged,
    });

    // ── THE DRAIN IS DETERMINISTIC, THE READING IS JUDGED, AND BOTH ALWAYS RUN (ADR-033) ───────
    //
    // A refused reading used to end this branch with the queue untouched, reasoning that a queue
    // cleared with no proposal behind it is a set of requests that silently never happened. The
    // reasoning is right and the mechanism inverted it: this turn runs with the profile's persona
    // and answers in prose, so the reading is refused routinely, and the queue was never emptied at
    // all. The person's message sat in a record nothing drained.
    //
    // So the judged reading now decides WHAT the queued messages become, never WHETHER they leave.
    // When it is unusable the drain runs against a reading derived from the messages themselves.
    let proposal = judged;
    if (!proposal) {
      // Read at drain time, which is the only place the content is read: the queue holds ids.
      const reread = await triageQueuedMessages({
        channelArn: event.channelArn,
        botArn: event.botArn,
        classification: event.classification || '',
        queued: event.triage.ids,
      }).catch(() => null);
      proposal = deriveTriageProposal(reread?.messages ?? [], copy);
      const shape = describeTriageParseFailure(longResponseResult.content, event.triage.ids);

    // COUNTED, not just logged. This condition was true on every drain of every deployment for the
    // life of the feature, three separate causes deep, and nothing measured it - so the panel showed
    // tasks being created and a queue draining, which is what a healthy deployment looks like, while
    // the judged half of ADR-033 never ran. A rate an operator can see is the difference between
    // "somebody eventually read the right log group" and "this is visibly broken".
    //
    // The reason is a closed set, derived from the same shape the warning carries, so a spike says
    // WHICH way the contract broke without anyone opening a log.
      const refusedReason = !reread
        ? 'channel-unreadable'
        : shape.triageLines === 0
          ? 'no-machine-lines'
          : shape.unexpectedIds.length
            ? 'unknown-id'
            : shape.triageLines !== event.triage.ids.length
              ? 'count-mismatch'
              : 'field-rejected';
      recordReadingRefused(event.classification || '', refusedReason);
      console.warn('[AsyncProcessor][triage] the reply was not a usable reading; deriving one', {
        refusedReason,
        // Shape only - see describeTriageParseFailure. `unexpectedIds` non-empty with the right
        // COUNT of lines means the model was asked to transcribe an id and did not manage it.
        ...describeTriageParseFailure(longResponseResult.content, event.triage.ids),
        // WHY THE TOOL CALL WAS REFUSED, when there was one. The text-channel shape above says nothing
        // about it, and a refused call is the case that costs the split offer.
        ...(params.reading ? { toolRefusal: readingToolRefusal(params.reading, event.triage.ids) } : {}),
        expectedIds: event.triage.ids,
        correlationId: event.correlationId,
        queued: event.triage.ids.length,
        derivedItems: proposal?.items.length ?? 0,
      });
    }

    // WHAT THIS READING SAW, AND WHAT IT MADE OF IT.
    //
    // A split offer is a property of reading a multi-subject queue AS ONE THING, so whether one is
    // offered depends entirely on how many messages a single reading had in front of it and how
    // many subjects it named in them. Neither number was recorded anywhere, so "the reading saw one
    // message" and "the reading saw three and named one subject" were the same observation from
    // outside: no offer, no reason.
    console.log('[triage] the reading is proposing', {
      correlationId: event.correlationId,
      read: event.triage.ids.length,
      items: proposal?.items.length ?? 0,
      topics: proposal?.topics?.length ?? 0,
      topicLabels: (proposal?.topics ?? []).map((t: { label: string }) => t.label),
    });

    // ── THE AMENDMENT GOES TO THE WORK IT AMENDS (ADR-033, per-entry table) ──────────────────────
    //
    // "Task, mid-step: queue, as CONTEXT for the running step." An amends reading correctly opens no
    // task - "one task per new request, and none for an amendment" - and until now that was the ONLY
    // thing it did, so the amendment reached nothing. The person's "actually, make it one page" was
    // read, classified, described back to them, and the fifteen-paragraph report was delivered
    // unchanged. Recorded here, folded in by the turn that is still running.
    //
    // ONLY WITH SOMETHING TO AMEND. An amendment with nothing in flight is new work, and this design
    // says so explicitly; those keep their task and are not recorded here.
    // ── BUT ONLY WHILE THAT WORK IS STILL RUNNING (live 2026-09-14) ─────────────────────
    //
    // `inFlight` was captured when this reading was DISPATCHED. A reading takes seconds, and the turn
    // it was dispatched beside can deliver and hand the conversation over before it finishes -
    // measured: the answering turn delivered at 20:45:48.7 and this reading recorded two amendments
    // against it at 56.6. Nothing was left to fold them, so the handover returned them to the queue
    // and a SECOND reading proposed the same messages again, while the notice already said "caught up".
    //
    // So the question is asked again, now: is a DIFFERENT turn still holding the conversation? When
    // it is not, there is nothing in flight to amend, and ADR-033 already says what that makes them -
    // "an amendment with nothing in flight is new work". They are relabelled `new`, so they get their
    // own tasks, and the model's paragraph is not used because it was written describing work in
    // progress that has ended. A failed read keeps the dispatch-time answer, which is the old behavior.
    let workStillInFlight = !!event.triage.inFlight;
    if (workStillInFlight && proposal?.items.some((item) => item.intent === 'amends')) {
      const live = await readTurnState({
        channelArn: event.channelArn, responderId: principalIdFromArn(event.botArn),
      }).catch(() => undefined);
      // A PARKED ANSWER IS STILL IN FLIGHT: it is finished but not sent, and it is waiting for exactly
      // this reading so it can fold these in. Its lock is this reader's while it waits.
      if (live && !live.unreadable && !(live.busy && live.holder !== event.correlationId) && !live.parkedTurn) {
        workStillInFlight = false;
        console.log('[AsyncProcessor][triage] the work these amend has already finished; reading them as new work', {
          correlationId: event.correlationId,
          amends: proposal.items.filter((item) => item.intent === 'amends').length,
        });
        proposal = {
          ...proposal,
          items: proposal.items.map((item) => (item.intent === 'amends' ? { ...item, intent: 'new' as const } : item)),
          spoken: undefined,
        };
      }
    }

    const amending = (proposal?.items ?? [])
      .filter((item) => item.intent === 'amends')
      .map((item) => item.messageId);
    if (amending.length && workStillInFlight) {
      await recordAmendments({
        channelArn: event.channelArn,
        responderId: principalIdFromArn(event.botArn),
        messageIds: amending,
      });
    }

    // ── AND AN ANSWER WAITING FOR THIS READING CAN GO NOW ─────────────────────
    //
    // What is a follow-up is recorded, so the answer parked behind this reading resumes: it folds what
    // was just recorded or delivers as it stands. Here rather than at the end of the reading, so the
    // answer is not also held behind the tasks and the proposal, which it does not need.
    await resumeParkedTurnIfAny({
      channelArn: event.channelArn, botArn: event.botArn, readerCorrelationId: event.correlationId,
    });

    const { created, lost } = proposal
      ? await createTasksFromProposal({
        proposal,
        channelArn: event.channelArn,
        senderArn: event.senderArn || '',
        assistantId: event.botArn,
        visibility: event.triage.visibility,
        hasWorkInFlight: workStillInFlight,
        correlationId: event.correlationId,
        // Per message, so a targeted request keeps its own task and its own visibility instead
        // of being merged into an untargeted one (DESIGN 2.4.1).
        ...(event.triage.targetedIds ? { targetedIds: event.triage.targetedIds } : {}),
        ...(event.triage.sendersById ? { sendersById: event.triage.sendersById } : {}),
        // What each queued message was classified as when it queued, so its task is opened under it (ADR-064 decision B).
        intentsById: stageState.queuedIntents,
      })
      : { created: [], lost: [] };
    // THE REFERENCES THE NEW TASKS WERE GIVEN, carried onto the proposal so the message can show them
    // (ADR-035). The reading was written before any task existed, so only the created items have one.
    if (proposal && created.some((c) => c.taskRef)) {
      const refById = new Map(created.filter((c) => c.taskRef).map((c) => [c.messageId, c.taskRef]));
      proposal = {
        ...proposal,
        items: proposal.items.map((item) => (refById.has(item.messageId) ? { ...item, taskRef: refById.get(item.messageId) } : item)),
      };
    }

    // ── THE SUBJECTS WERE PUT TO SOMEBODY, SO THE ANSWER HAS TO BE ANSWERABLE (DESIGN 2.4.2) ──
    //
    // The proposal the assistant just wrote names the subjects and asks which of them to continue
    // elsewhere. That question is answered on a LATER turn, in ordinary words, by which point the
    // reading is gone - so what was offered is recorded here, while it is still known.
    //
    // RECORDED AGAINST THE PERSON IT WAS PUT TO. A split is the requester's decision, and an answer
    // from somebody else in the room is not an answer to it: it is a third party disposing of work
    // that may not even be visible to them.
    //
    // Nothing is created by recording it. The offer is a question until they name subjects, and the
    // function that acts on it checks the answer against THIS record rather than against anything a
    // model said afterwards.
    // Hoisted, because the private half runs AFTER the public proposal is posted and needs to know
    // which subjects were somebody's alone.
    let offerableForFollowUp: ReturnType<typeof topicsForOffer> = [];
    if (proposal?.topics?.length) {
      // ── THE OFFER IS THE CONVERSATION'S, SO IT IS PUT TO EVERYONE IT CONCERNS ──────────────────
      //
      // This was the principal id of whoever happened to trigger the drain, and a queue is not one
      // person's: it holds whatever arrived while the assistant was working, from whoever sent it.
      // Two things were dropped by naming one of them.
      //
      // The offer itself, whenever that id could not be derived - `savePendingSplit` refused an
      // offer with no `offeredTo`, so every subject belonging to everybody went with it.
      //
      // And everybody else's answer. The recorded name is the lock BYPASS, so only that person could
      // reply without queueing behind the conversation, while the paragraph they had all just read
      // said the decision was theirs. The comment directly below has said since it was written that
      // narrowing HERE would mean everybody else was never asked; the narrowing was two lines up.
      //
      // WHO IT CONCERNS is the senders of the messages it covers, plus the person whose turn made
      // it. A private subject is still answerable only by its requester and a shared one by anybody
      // - that is enforced on the topic, where the distinction lives. This is who may speak to the
      // offer at all, which is their union.
      const sendersById = event.triage.sendersById ?? {};
      const offeredTo: Record<string, true> = {};
      for (const principal of [
        ...event.triage.ids.map((id) => personIdFromArn(sendersById[id]) || ''),
        personIdFromArn(event.senderArn) || '',
      ]) {
        if (principal) offeredTo[principal] = true;
      }
      // EVERY SUBJECT THAT MAY BE ACTED ON, with whose it is recorded alongside it. A queue can hold
      // several people's messages, and the assistant deals with the shared subjects in the open and
      // then goes to each person privately about theirs - so narrowing to one person HERE would mean
      // everybody else was never asked about their own. Who may be told what is decided when the
      // offer is read, by whoever is standing in front of it.
      const offerable = offerableForFollowUp = topicsForOffer({
        topics: proposal.topics,
        ...(event.triage.targetedIds ? { targetedIds: event.triage.targetedIds } : {}),
        ...(event.triage.sendersById ? { sendersById: event.triage.sendersById } : {}),
      });
      // THE SUBJECTS ARE THE PRECONDITION, not the names. An offer nobody could be named for is
      // still a real question the person was just told about, and a shared subject is answerable by
      // anyone in the room - what is missing without a name is only the right to walk past a held
      // lock. Gating on the name discarded the question.
      if (offerable.length) {
        await savePendingSplit({
          channelArn: event.channelArn,
          responderId: principalIdFromArn(event.botArn),
          offer: {
            topics: offerable,
            offeredTo,
            // The last message of the batch: the offer is made in reply to it, so it is what a
            // spawned conversation links back to.
            originatingMessageId: event.triage.ids[event.triage.ids.length - 1] || '',
            offeredAt: Date.now(),
          },
        }).catch(() => { /* the offer stands unrecorded; the person is simply asked again later */ });
      }
    }
    // The proposal describes what LANDED and names what did not. Describing a request whose task
    // write failed would tell the person it was picked up when nothing holds it.
    // WHAT IT CAPTURED, AND HOW WELL IT READ IT. A derived reading is one piece of work per message
    // with nothing grouped and nothing prioritized, so presenting it in the same words as a
    // considered plan would overstate it. The confirmation matters more here, not less: this is
    // exactly the case where the assistant's expectation is most likely to be wrong.
    // ── AND WHETHER TO PICK UP WHAT WAS ASKED EARLIER ─────────────────────
    //
    // A clarification waits on a person, so nothing raises it again unless they think to. The queue
    // clearing is the moment the assistant has nothing more urgent, which is when it should either
    // take them up or offer to - and this message is already in front of them at that moment.
    //
    // FROM `openWork`, WHICH IS THE PRE-EXISTING WORK, so this is about questions asked EARLIER. The
    // ones raised by this very reading are already listed above under their own heading, and telling
    // somebody about them twice in one message is noise rather than diligence. No new read either:
    // this list was already gathered for the ordering the proposal shows.
    const followUp = decideClarificationFollowUp(
      (params.openWork ?? []).filter((t) => t.taskType === QUEUED_CLARIFICATION_TASK_TYPE)
        .map((t) => ({ taskId: '', ...(t.priority ? { priority: t.priority } : {}) })),
      (params.openWork ?? []).filter((t) => t.taskType !== QUEUED_CLARIFICATION_TASK_TYPE)
        .map((t) => ({ taskId: '', ...(t.priority ? { priority: t.priority } : {}) })),
    );

    const proposalText = !proposal
      // NOT a model failure, so not the derived path: nothing could be READ from the channel, so
      // there is nothing to have captured and the queue is deliberately left for the next notice.
      ? noticeLine(copy, 'triageUnreadable')
      : proposal.derived
        // WHAT IT CAPTURED, AND HOW WELL IT READ IT. A derived reading is one piece of work per
        // message with nothing grouped and nothing prioritized, so saying it in the same words as a
        // considered plan would overstate it. The confirmation matters MORE here, not less: this is
        // the case where the assistant's expectation is most likely to be wrong.
        ? `${buildProposalMessage(proposal, lost, {
          ...(event.triage.targetedIds ? { targetedIds: event.triage.targetedIds } : {}),
          // The order shown is the WHOLE order: where these fall against what is already open here,
          // rather than a fresh list starting at 1.
          ...(params.openWork?.length ? { openWork: params.openWork } : {}),
          ...(followUp.action !== 'stay-quiet' ? { followUp } : {}),
          ...(copy ? { copy } : {}),
        })}\n\n${noticeLine(copy, 'triageDerived')}`
        : buildProposalMessage(proposal, lost, {
          ...(event.triage.targetedIds ? { targetedIds: event.triage.targetedIds } : {}),
          // The order shown is the WHOLE order: where these fall against what is already open here,
          // rather than a fresh list starting at 1.
          ...(params.openWork?.length ? { openWork: params.openWork } : {}),
          ...(followUp.action !== 'stay-quiet' ? { followUp } : {}),
          ...(copy ? { copy } : {}),
        });

    // ── A NOTE THAT ONLY FOLDS FOLLOW-UPS IN GOES INTO THE NOTICE ───────────────
    //
    // When everything read was a follow-up to the answer still being written, the proposal asks the
    // person nothing: it says the follow-ups are being included. It belongs with the notice, in the
    // running answer's placeholder right after the question, and the answer itself posts at the end.
    // A proposal with new or unclear work asks something, so it still posts at the end where the reply
    // follows it. A lost write means something must be resent, which is also a question.
    const foldOnly = !!proposal && proposal.items.length > 0 && workStillInFlight && !lost.length
      && proposal.items.every((item) => item.intent === 'amends');
    const noteNotice = foldOnly
      ? (await readTurnState({ channelArn: event.channelArn, responderId: principalIdFromArn(event.botArn) })
        .catch(() => undefined))?.noticeId
      : undefined;
    const notedInNotice = !!noteNotice && await writeProposalIntoNotice({
      channelArn: event.channelArn,
      botArn: event.botArn,
      noticeId: noteNotice,
      content: proposalText,
      depth: event.triage.ids.length,
    });
    if (notedInNotice) {
      deliveryMessageId = noteNotice!;
      await writeTurnAnalytics();
      console.log('[AsyncProcessor][triage] the follow-ups are folded in; the note went into the notice', {
        correlationId: event.correlationId, noticeId: noteNotice,
      });
    } else {
    await postReadingCarrier();
    await writeTurnAnalytics();
    await updateMessage(
      event.channelArn,
      deliveryMessageId,
      proposalText,
      event.botArn,
      // INTERIM, not final. A proposal is a question: the turn has produced something the person can
      // see, and the work it describes has not started. Marking it final would close the turn on a
      // message carrying no answer, and would stamp an end-to-end time on a wait that is still going.
      'interim',
      messageMetadata,
    );
    }
    // ── ONLY WAIT ON A PERSON WHEN THE NEXT STEP IS NOT CLEAR ────────────────
    //
    // `clarifying` is the one stage that AWAITS A PARTY (`QUEUE_DRAIN_MACHINE`), and it was entered
    // on every drain that posted a proposal - including the ones with nothing to decide. The queue
    // then sat there, the notice never settled, and the conversation waited on an answer to a message
    // that had not asked a question. Measured: `stages seen: reviewing -> clarifying`, on a drain
    // whose reading was complete and whose tasks were already created.
    //
    // Most proposals are a STATEMENT: here is what I understood, here is the order, tell me if I have
    // it wrong. That invites a correction, it does not require one, and the work proceeds either way.
    // Waiting on it converts every "just so you know" into a stop.
    //
    // THREE THINGS PUT A QUESTION TO SOMEBODY, and each is one the drain cannot answer itself:
    //   - a split was OFFERED, and which subjects move is the person's decision (DESIGN 2.4.2);
    //   - the reading could not tell whether the work in flight is still wanted;
    //   - a task could not be created, so somebody has to resend something.
    //
    // Otherwise the stage is left at `reviewing` and the clear below moves it straight on -
    // `reviewing -> clearing` is an edge the machine already declares, so this needs no new state and
    // no new vocabulary, only the honesty about which drains actually asked something.
    //
    // ASKED IS NOT BLOCKED. The drain says the stage and CARRIES ON: it clears
    // the queue below on its own timescale rather than on the answerer's, because a queue that lives
    // until somebody replies lives too long, and every message in it is somebody else's wait too.
    //
    // The question is not dropped by not being held here. Each queued message that became work has a
    // `queued_request` of its own, opened in `proposed`, which awaits the requester - so the follow-up
    // is owned, visible in their list, and answered against the task it is actually about. Holding
    // the drain as well was the same wait recorded twice, and this was the copy with a queue behind
    // it.
    const putSomethingToThem = offerableForFollowUp.length > 0
      || !!proposal?.inFlightAmbiguous
      || lost.length > 0;
    if (putSomethingToThem) {
      await showStage('clarifying');
    }

    // ── AND THE ONE QUESTION NOTHING WAS HOLDING ───────────────────────────
    //
    // Of the three things above, two are already recorded somewhere durable: a split offer is written
    // to the turn record, and each queued message that became work has its own `queued_request`
    // awaiting its requester. The in-flight ambiguity had NEITHER. "Do you still want me to finish
    // what I was working on, or drop it?" existed as a stage, a sentence, and a log field - asked
    // once, held by nothing.
    //
    // That was survivable only while the drain waited at `clarifying` and was itself the holder. A
    // drain no longer waits, so without this the question is forgotten the moment the queue clears,
    // and the fate of the running work is left undecided permanently.
    // ── AND WHERE ONE SUBJECT HOLDS TWO PEOPLE'S REQUESTS ─────────────────
    //
    // The reading groups the queue by subject. A group whose messages came from DIFFERENT people is
    // the case where two requests might really be one - and merging them is not triage's call to
    // make. DESIGN 2.4.1 said so from the start and only half of it was built: the runtime refused to
    // combine, and nothing ever proposed it, so "separate" was the answer to a question nobody asked.
    //
    // ONE QUESTION PER SUBJECT, put to the sender of the earliest message in the group. It asks two
    // things at once because they are one decision: are these one request, and whose is it.
    for (const candidate of combinationCandidates(proposal?.topics, event.triage.sendersById)) {
      await openCombinationQuestion({
        event: { requestAttributes: { 'CHIME.channel.arn': event.channelArn } },
        channelArn: event.channelArn,
        responderId: principalIdFromArn(event.botArn),
        candidate,
        ...(stageState.drainTaskId ? { drainTaskId: stageState.drainTaskId } : {}),
        correlationId: event.correlationId,
        // The intent of the earliest message in the group, the one the question is put to (ADR-064 decision B).
        ...(stageState.queuedIntents[candidate.messageIds[0] ?? ''] ? { openingIntent: stageState.queuedIntents[candidate.messageIds[0]!] } : {}),
      });
    }

    if (proposal?.inFlightAmbiguous) {
      await openInFlightQuestion({
        event: { requestAttributes: { 'CHIME.channel.arn': event.channelArn, 'CHIME.sender.arn': event.senderArn || '' } },
        channelArn: event.channelArn,
        responderId: principalIdFromArn(event.botArn),
        ...(stageState.drainTaskId ? { drainTaskId: stageState.drainTaskId } : {}),
        correlationId: event.correlationId,
        // The batch's floor, as everything else on this path uses. The question names no message and
        // quotes nothing, so it discloses nothing the proposal has not already said in the room.
        visibility: event.triage.visibility,
      });
    }

    // ── SHARED IS DONE. NOW EACH PERSON, PRIVATELY (DESIGN 2.4.2) ──────────────────────────────
    //
    // The public proposal above covered what the room could see, and the work behind it is already
    // created. Private subjects were deliberately NOT in it: putting a targeted request in the
    // public paragraph would publish it in the act of confirming it.
    //
    // The order matters and is the rule rather than a convenience. Shared work does not wait on
    // anybody's private answer, because a room whose common work is blocked while one person is
    // asked about something the others cannot see is a room where nothing is visibly happening for
    // no visible reason.
    // FROM THE ITEMS, not from the subjects. A derived reading names no subjects at all - and it is
    // the reading that runs whenever the judged one is refused - so keying the private half on
    // subjects meant the commonest path told the room everything and told the sender nothing.
    // Captured, because the closures below lose the narrowing this branch established.
    const targetedForFollowUp = event.triage.targetedIds ?? [];
    const sendersForFollowUp = event.triage.sendersById ?? {};
    const privateGroups = privateSubjectsByRequestor([
      ...offerableForFollowUp,
      ...(proposal?.items ?? [])
        .filter((item) => targetedForFollowUp.includes(item.messageId))
        .map((item) => ({
          label: item.label,
          private: true as const,
          requestorId: principalIdFromArn(sendersForFollowUp[item.messageId] ?? ''),
        })),
    ]);
    if (privateGroups.length) {
      await showStage('addressing_private');
      // THE ROOM IS TOLD THAT SOMETHING IS HAPPENING, AND NOTHING ELSE. Not whose, not how many, not
      // what about. Silence reads as a stalled turn; detail defeats the point of the message being
      // private at all.
      await updateMessage(
        event.channelArn,
        deliveryMessageId,
        `${proposalText}

${addressingPrivatelyLine(copy)}`,
        event.botArn,
        'interim',
        messageMetadata,
      ).catch(() => { /* the private messages still go out; the room simply is not told */ });

      await sendPrivateFollowUps({
        chime: messagingClient,
        channelArn: event.channelArn,
        botArn: event.botArn,
        // Rebuilt into addresses at the point of sending; the record keeps principal ids.
        appInstanceArn: event.channelArn.split('/channel/')[0],
        groups: privateGroups,
        // The assistant's own words: its `private-follow-up` template, its legacy line, or the shipped one.
        copy,
      }).catch(() => [] as string[]);
    }

    // The HANDOFF count. What happens to those tasks afterwards belongs on the task surface, which
    // already refuses to mix agent time with human think time.
    recordTriageTasks(event.classification || '', created.length);
    recordDrainDepth(event.classification || '', event.triage.ids.length);

    // ── THE QUEUE IS CLEARED HERE, ALWAYS, BY THE TURN THAT READ IT ────────────────────────────
    //
    // The drain in the processor used to do this. It ran at turn completion, it is gone, and this
    // turn is now the only thing that knows the queue was read and what it became - so it is the
    // only honest place to clear it.
    //
    // UNCONDITIONALLY (ADR-033). This was once conditional on the reading parsing, to avoid clearing
    // a queue with no proposal behind it - a set of requests that silently never happened. The
    // intent was right and the effect was the opposite: the reading is refused routinely, so the
    // queue was never cleared and the requests never happened anyway, with the messages still
    // sitting in a record nothing drains. There is always a proposal now, judged or derived, and
    // every queued id has had work attempted for it before this line.
    //
    // The single remaining exception is not a model failure at all: if the channel could not be read
    // there is no reading to derive from and nothing has been captured, so clearing would lose the
    // messages outright. That leaves the queue for the next notice, which is what it is for.
    if (proposal) {
      // ADVANCED ONLY WHEN THE CLEAR WILL ACTUALLY FOLLOW (invariant B). This ran ABOVE the branch,
      // and only `clearQueue` removes `queueStatus` - so the one exception named above, a channel
      // that could not be read, left the stage on `clearing` permanently. Every later drain then
      // failed its first advance, because `reviewing` is legal only from waiting-or-absent, and
      // stage progress was silently dead in that conversation for good.
      await showStage('clearing');
      const responderId = principalIdFromArn(event.botArn);
      // READ BEFORE CLEARING. `clearQueue` removes `noticeId` along with the queue, and the settle
      // below needs that id. Reading it afterwards always found nothing, so the notice was never
      // settled: it went on claiming the assistant was still working, and because that message is
      // the event the client subscribes to, the waiting styling never cleared either - which is
      // exactly what the settle's own comment predicts, and what the person actually saw.
      // AND THE DRAIN'S TASK ID, for exactly the same reason and from the same read. `clearQueue`
      // removes it along with the queue, so a read afterwards finds nothing and the drain is never
      // closed - which is what happened: the record forgot the drain while the row stayed open to its
      // 24-hour TTL, where it was the newest task the assistant owned in this channel and masked a
      // chain that was genuinely blocked on a person.
      const beforeClear = await readTurnState({ channelArn: event.channelArn, responderId })
        .then((r) => ({ noticeId: r.noticeId, drainTaskId: r.drainTaskId }))
        .catch(() => ({ noticeId: undefined, drainTaskId: undefined }));
      const noticeBeforeClear = beforeClear.noticeId;
      // ── "CAUGHT UP" WAITS FOR THE ANSWER THE FOLLOW-UPS WENT INTO ─────────
      //
      // When this reading handed follow-ups to an answer still being written, the queue is handled but
      // the person has not seen the result: measured live, the notice read "Caught up - I have read
      // those 4 messages" twenty seconds before the answer containing them arrived. So the notice is
      // left in place, and the answering turn settles it at its own exit, once the answer is delivered
      // (`settleNoticeAfterAnswer` in turn-handover). The drain and the queue still close here.
      const answerStillComing = workStillInFlight && amending.length > 0;
      const cleared = await clearQueue({
        channelArn: event.channelArn,
        responderId,
        // THE DRAIN CLAIM THIS READING RUNS UNDER. Every producer of a triage turn dispatches it under
        // the id it claimed: arrival triage and the handover both pass `correlationId: claim`, and a
        // further pass re-dispatches under this same `event.correlationId`. So a reading displaced as
        // stale finds another id in `triagedBy` and cannot strip `noticeId` or `drainTaskId` from the
        // reading that replaced it - the guard both dispatcher-side clears already have.
        claimedBy: event.correlationId,
        ...(answerStillComing ? { keepNotice: true } : {}),
        // What this turn actually read. A message that arrived since is not in it, so the clear
        // fails its condition and that newcomer stays queued for the next notice.
        //
        // AND THE IDS WITH NOTHING LEFT IN THEM. A redacted or marker-only message is accounted
        // for - no work to create and none lost - but it was dropped from the reading silently,
        // so no id named it here and it sat in `queued` forever: the notice never settled, the
        // client kept showing the wait, and every later notice re-entered triage to produce
        // nothing. They are cleared with the rest, never triaged, because there is nothing in
        // them to classify.
        triagedIds: [...event.triage.ids, ...(event.triage.accountedIds ?? [])],
      }).catch(() => false);
      // LOGGED, because a clear that fails leaves the person's message in a queue and the old code
      // swallowed exactly this into an empty catch for the entire life of the feature.
      if (!cleared) {
        console.warn('[AsyncProcessor][triage] the queue was not cleared; it moved under the reading', {
          correlationId: event.correlationId,
          expected: event.triage.ids.length,
        });
      }

      // SETTLE THE NOTICE, which is both an honesty fix and the event the client watches. Left
      // alone it keeps claiming the assistant is still working, and because it is the message the
      // client subscribes to, the queued styling would never clear either.
      //
      // AND ONLY WHEN NOTHING IS STILL WAITING. Settling is a claim that the queue was handled, and
      // it was made unconditionally - so a drain that read two of three messages told the person
      // their queue was done while the third sat in `queued`, still rendered as waiting by the
      // client. The person was left with a settled notice, a message visibly waiting forever, and an
      // assistant that looked idle: the two halves of the interface contradicting each other, with
      // the honest half the one that never resolved.
      //
      // This is the defect the person reported, and it is separate from whatever failed to read the
      // remainder: even once something does come back for it, claiming completion before it has is
      // a lie the interface tells on its own.
      // ── "I COULD NOT LOOK" IS NOT "NOTHING IS WAITING" (code review, 2026-09-11) ─────────────
      //
      // `readTurnState` returns `unreadable: true` when the read FAILED, as opposed to finding
      // nothing - the flag exists for precisely this distinction, and this call discarded it by
      // taking `.queued.length` and catching to 0.
      //
      // Both things gated below act on "nothing is waiting": the notice settles, telling the person
      // their queue is handled, and the drain task closes, telling the system the same. A throttled
      // read made both fire over a queue that still had messages in it - and the drain closing is
      // what removes the thing that would have come back for them. The queue is then stranded with
      // an interface saying it is done.
      //
      // FAILING TOWARD "SOMETHING IS STILL WAITING" is the cheap direction. Being wrong that way
      // leaves a notice unsettled until the next change, which is untidy and self-correcting. Being
      // wrong the other way strands a person's message with nothing left to read it.
      const queueNow = await readTurnState({ channelArn: event.channelArn, responderId })
        .catch(() => ({ queued: [], unreadable: true as const }));
      // AMENDMENTS COUNT WHEN NOTHING WILL FOLD THEM. An amendment held for a turn that is
      // still running is on its way into that turn. One held with no other turn running is waiting,
      // exactly like a queued message: the handover returns it to the queue moments later, and a
      // notice already settled to "caught up" is then false with nothing left to correct it.
      const orphanedAmendments = !queueNow.unreadable
        && !('busy' in queueNow && queueNow.busy && queueNow.holder !== event.correlationId)
        ? ('amendments' in queueNow ? queueNow.amendments?.length ?? 0 : 0)
        : 0;
      const stillWaiting = queueNow.unreadable ? 1 : queueNow.queued.length + orphanedAmendments;
      if (queueNow.unreadable) {
        console.warn('[AsyncProcessor][triage] the queue could not be read after clearing, so the '
          + 'notice is left unsettled and the drain stays open rather than claiming a completion '
          + 'this turn cannot see', { correlationId: event.correlationId });
      }
      if (noticeBeforeClear && stillWaiting) {
        console.warn('[AsyncProcessor][triage] part of the queue was not read; the notice is NOT settled', {
          correlationId: event.correlationId, read: event.triage.ids.length, stillWaiting,
        });
      }
      if (noticeBeforeClear && !stillWaiting && answerStillComing) {
        console.log('[AsyncProcessor][triage] follow-ups went into the answer still being written; it settles the notice', {
          correlationId: event.correlationId,
        });
      }
      if (noticeBeforeClear && !stillWaiting && !answerStillComing) {
        await settleQueueNotice({
          channelArn: event.channelArn,
          botArn: event.botArn,
          noticeId: noticeBeforeClear,
          triaged: event.triage.ids.length,
          // `followUp` IS NOT PASSED, because `settleQueueNotice` has no such parameter and never
          // read one. A conditional spread is invisible to the excess-property check that would have
          // caught a plain `followUp,` here, so this compiled and was dropped on the floor - the
          // notice settled with no idea what the turn decided to do next, which is what it looked
          // like somebody intended it to say. Wiring it through is a change to that function's
          // contract and its wording, not something to leave implied by a spread that does nothing.
          ...(copy ? { copy } : {}),
        }).catch(() => { /* it reads as stale until the next change */ });
      }
      // AND THE DRAIN CLOSES ON THE SAME CONDITION AS THE NOTICE, which is the point: the notice
      // settling says "nothing is waiting" to the person and the drain closing says it to the system,
      // so they are gated on one fact rather than two. `stillWaiting` is that fact - a remainder is
      // the same queue on its next pass, and its drain is not over.
      if (beforeClear.drainTaskId && !stillWaiting) {
        await settleDrainTask({
          taskId: beforeClear.drainTaskId,
          channelArn: event.channelArn,
          correlationId: event.correlationId,
        });
      }
    }
    await closeOutAcknowledgement('interim');
    console.log('[AsyncProcessor][triage] proposal posted', {
      correlationId: event.correlationId,
      items: proposal?.items.length ?? 0,
      // Counted separately from `items` because they differ by design: an amendment changes work
      // that already exists and gets no task of its own.
      tasksCreated: created.length,
      // Non-zero means somebody was told to resend. Worth an alarm, not just a line.
      tasksLost: lost.length,
      visibility: event.triage.visibility,
      inFlightAmbiguous: proposal?.inFlightAmbiguous ?? false,
    });
    return { redispatched: false };
  }

  if (event.battleContext?.round === 1) {
    const clarification = parseBattleClarification(longResponseResult.content);
    if (clarification.needsClarification) {
      const clarificationDelivery = planBattleClarificationDelivery({
        battleId: event.battleContext.battleId,
        botArn: event.botArn,
        question: clarification.question,
        ownerId: duelOwnerId,
      });
      // No battlestats scorecard on this branch: the bot has not completed round 1, so `finalContent`
      // above is intentionally unused.
      //
      // THE QUESTION GOES WHERE THE ANSWER WOULD HAVE GONE (`deliveryMessageId`), which on a resumed
      // chain is the public message posted above and on every other turn is the placeholder itself.
      // A question is this turn's output, so it lands on the turn's output message - the same rule
      // ADR-029 states for a first clarification, applied to a resumed side that asks again. Sending it
      // to the placeholder instead left two things wrong at once on a resumed chain: the public "..."
      // was never resolved, and the question was buried in a private message the rival cannot read,
      // which is the concealment ADR-029 reverses.
      await updateMessage(
        event.channelArn,
        deliveryMessageId,
        clarificationDelivery.waitingPlaceholderContent,
        event.botArn,
        // THE UPDATE THAT MOTIVATES THIS WHOLE CHANGE. A side asking the person a clarifying question
        // posts a real, visible update - and it carries worker telemetry, so the old
        // `total_ms IS NOT NULL` proxy read it as the final answer and froze `e2e_ms` at a moment the
        // duel had not finished. The turn continues after this; the person has not been answered.
        'interim',
        messageMetadata,
      );
      // `interim` for the receipt too, and deliberately not `final`: the person's message was picked
      // up and answered with a question, so the turn is a step on the way to an answer rather than the
      // answer. Stamping it `final` here would close the turn on a message carrying no answer.
      await closeOutAcknowledgement('interim');
      const marked = await markBotWaitingForUser({
        battleId: event.battleContext.battleId,
        botArn: event.botArn,
        question: clarification.question,
        correlationId: event.correlationId,
        // The message now HOLDING THE QUESTION. The resume does not answer onto it - it posts its own
        // placeholder (ADR-029) - it only clears this message's `<!--battlewaiting-->` marker so the
        // frontend's waiting affordance ends while the question text stays in the transcript.
        waitingMessageId: deliveryMessageId,
      });
      console.log(
        '[AsyncProcessor][battle] Round-1 clarification — WAITING_FOR_USER (question posted, orchestrator suppressed)',
        {
          battleId: event.battleContext.battleId,
          botArn: event.botArn,
          transitioned: marked,
        },
      );
      return { redispatched: false };
    }
  }

  // ── STOPPED WHILE THIS RAN? (ADR-033) ────────────────────────────────────────────────────────
  //
  // `/stop` cancels the task records, but this Lambda was already mid-answer when it arrived, so
  // without this check the answer lands anyway and the escape hatch did not work from the person's
  // side. A running Lambda cannot be signaled, so the turn asks - once, here, at the last instant
  // its answer is still suppressible.
  //
  // A COMPARISON OF TWO RECORDED INSTANTS, not a timeout: the stop knows when it happened and this
  // turn knows when it began, so a stop counts only if it arrived after the work started. An earlier
  // stop belongs to an earlier turn and must not swallow this one.
  //
  // THE PLACEHOLDER IS STILL RESOLVED, and that is why this is not simply a `return`. It is sitting
  // in the conversation saying "one moment"; leaving it there would trade an unwanted answer for a
  // permanent waiting bubble, which is the worse of the two.
  // ALREADY ASKED, above, before delivery. Re-asking here would only find stops that arrived too
  // late to act on, and would pay a second read on every turn to do it.
  if (stopped) {
    console.log('[AsyncProcessor] the work was stopped while this turn ran; suppressing the answer', {
      correlationId: event.correlationId, channelArn: event.channelArn,
    });
    await updateMessage(
      event.channelArn,
      deliveryMessageId,
      // The assistant's own wording when the deployment configured any. Fixed English here meant a
      // configured persona never reached the one line posted at the moment somebody asked things to
      // stop, and a conversation held in another language got English at exactly that moment.
      templateLine('turn-stopped', { copy }),
      event.botArn,
      // NOT `final`. The turn resolved, but nobody was served by the answer it produced, and calling
      // it a completion would fold a discarded wait into the latency average as though it had been.
      'cancelled',
      messageMetadata,
    );
    await closeOutAcknowledgement('cancelled');
    return { redispatched: false };
  }

  // Update the message the answer lands in (non-clarification path). On a broadcast resume that is the
  // new untargeted message, and the private placeholder is then closed out with a one-line
  // acknowledgement - leaving it saying "one moment" forever, next to an answer it never received,
  // is how a person concludes their reply went nowhere.
  // A STOP-EVALUATION REPLY IS A QUESTION, NOT AN ANSWER, so it is `interim` - the same phase the
  // triage proposal takes and for the same reason: stamping it `final` would close the turn on a
  // message asking what to do next, and would land a `final` in the window the turn-queue e2e
  // asserts stays clear after a stop.
  const closingPhase = event.stopEvaluation ? 'interim' : 'final';
  await updateMessage(event.channelArn, deliveryMessageId, finalContent, event.botArn, closingPhase, messageMetadata);
  // THE REST OF A LONG ANSWER, NOW THAT ITS FIRST PART IS IN ITS MESSAGE (`handleLongResponse`), so the parts arrive in
  // the order they read. The message carrying the turn's record is the one just written; the parts carry only grouping.
  if ('postContinuations' in longResponseResult) await longResponseResult.postContinuations?.();
  // THE NOTICE IS NOW THE ANSWER, so the queue record stops pointing at it. Every later notice write (a
  // stage, another queued message's count, a reading's note, the settle) reads its target from that
  // pointer, and any of them would put notice text over the person's answer. The next queued message
  // posts a fresh notice. The notice writers also refuse a message that declares itself final, for the
  // write already in flight when this lands.
  if (answersInTheNotice) {
    await forgetNoticeHoldingAnswer({
      channelArn: event.channelArn, responderId: principalIdFromArn(event.botArn), noticeId: messageId,
    }).catch(() => false);
  }
  // `final` FOR THIS MESSAGE, though the answer is in the other one. This closes the placeholder the
  // person has been watching, at the moment their wait actually ended - which is what its `e2e_ms`
  // should say. Calling it a notice would leave that placeholder measured as never resolved, reporting
  // a measurement gap on a turn that answered correctly.
  await closeOutAcknowledgement(closingPhase);

  console.log('[AsyncProcessor] Message updated successfully', {
    placeholderResolveMs,
    pollMs,
    bedrockTime,
    totalTime,
  });

  // Update task status if task-based — but NEVER force-complete a machine-backed task mid-flow (AT6):
  // a task only becomes 'completed' once its state machine reaches a TERMINAL state; before that it
  // stays 'in_progress' so the lifecycle status never contradicts the machine state.
  //
  // NO BATTLE GATE HERE ANY MORE (ADR-023, DESIGN-BATTLE §2a). A battle is not a task: whether a duel
  // side has finished its ROUND is a battle question, and whether a task has reached a terminal state
  // is a task question. This used to skip the update entirely mid-chain on a battle turn, which meant
  // a duel's task progressed differently from an identical non-duel task. `shouldMarkTaskCompleted`
  // already refuses to force-complete a machine-backed task, so the ordinary rule is sufficient and
  // the battle-specific one only made the two paths diverge.
  // `taskStillRunning` is decided above, before delivery, so the waiting marker, this status and the
  // battle block below cannot disagree.
  if (event.taskId) {
    const taskComplete = !taskStillRunning;
    const status: TaskStatus = taskComplete ? 'completed' : 'in_progress';
    // A FINISHED TASK THAT THIS TURN ONLY TALKED ABOUT IS NOT ENDED AGAIN. A follow-up on a recently
    // delivered report ("where is the file?") runs against the completed task without reopening it,
    // and writing `completed` again would append a second ending to its log, moving the moment it
    // ended and the window it keeps answering for. Reopened and finished again in this turn, the task
    // reads `in_progress` here, so its new ending is recorded.
    const alreadyEnded = taskComplete && params.taskContext?.task.status === 'completed';
    if (!alreadyEnded) {
      await updateTaskStatus(event.taskId, event.channelArn, status, response.substring(0, 500));
    }
  }

  // /battle: record the per-bot terminal state row. On the LAST writer's
  // round-1 transition this also fires round 2. Round-2 transitions are
  // recorded but never refire round-2 (guarded inside the helper).
  //
  // A SIDE'S ROUND IS DONE WHEN IT HAS PRODUCED ITS RESPONSE (ADR-023), and a side still working WITH
  // THE USER has not produced it yet (ADR-026).
  //
  // Those are the same rule, not two. The separation ADR-023 made was that battle completion is never
  // DEFINED BY task terminality - `isBattleRound1Complete` asked a task question to answer a battle one,
  // which gave a task-shaped duel a different completion rule from any other. That stands: there is no
  // such predicate here and a guard test keeps it that way.
  //
  // What a task-shaped side needs is not a different completion rule but the RIGHT STATE between legs.
  // `WAITING_FOR_USER` is already non-terminal and `allBotsTerminal` already ignores it, so the machinery
  // that suspends round 2 for a clarifying question suspends it for a task step too. A side mid-chain is
  // BUSY, not incomplete, and the state machine already had a word for that.
  //
  // Why it matters: a rebuttal of a half-collected report is not a rebuttal. Round 2 firing while one
  // side sat at `collecting_requirements` compared a finished answer against an unfinished one and called
  // it a duel.
  if (event.battleContext) {
    if (event.battleContext.round === 1 && taskStillRunning) {
      const marked = await markBotWaitingForUser({
        battleId: event.battleContext.battleId,
        botArn: event.botArn,
        correlationId: event.correlationId,
        // NOT a clarification: the side did not choose to ask, its state machine needs the next input.
        // Counting these would inflate the measured clarification rate by the task's step count.
        reason: 'task-step',
        // The message holding this step and its `<!--battlewaiting-->` marker. The resume names it to
        // clear (`clearWaitingMarkerMessageId`) and the end of a duel clears it too; neither writes over
        // it, so the step stays in the transcript and the next leg answers on a message of its own.
        waitingMessageId: deliveryMessageId,
      });
      console.log('[AsyncProcessor][battle] round-1 task leg done, chain still running — WAITING_FOR_USER', {
        battleId: event.battleContext.battleId,
        botArn: event.botArn,
        taskId: event.taskId,
        taskState: params.taskContext?.task.taskState,
        transitioned: marked,
      });
      return { redispatched: false };
    }
    const fired = await recordBattleTerminalAndFireOrchestrator({
      battleContext: event.battleContext,
      channelArn: event.channelArn,
      selfBotArn: event.botArn,
      senderArn: event.senderArn,
      response: longResponseResult.content,
      round1MessageId: messageId,
      correlationId: event.correlationId,
      userMessage: event.userMessage,
      classification: event.classification,
      intent: event.intent,
    });
    if (fired) {
      console.log('[AsyncProcessor][battle] Fired orchestrator for round 2', {
        battleId: event.battleContext.battleId,
      });
    }
  }

  // The ordinary end: this turn finished its own work and nothing runs on this correlation, so the
  // caller is free to hand over or release.
  return { redispatched: false };
}

/**
 * THE MOVES A REDIRECTED TURN MAY TAKE ON THE TASK IT NAMED (ADR-067 G8, WT114), read from the task's row and the
 * person writing.
 *
 * `undefined`: the step's own moves apply, because an assistant holds the task or the person writing holds it.
 * A list: the person writing asked for the task and another person holds it, so only the moves its step declares
 * for the requester. Empty: every move is refused, because the person writing neither holds nor asked for the
 * task, or the turn cannot say who is writing and the task's holder is not its requester.
 */
export function redirectRequesterMoves(
  task: Task,
  machines: Record<string, TaskStateMachine>,
  personId: string | undefined,
): string[] | undefined {
  if (task.assigneeType === 'assistant') return undefined;
  const holder = task.assigneeId || '';
  const requester = personIdFromArn(task.userArn) || '';
  if (!personId) return holder && holder === requester ? undefined : [];
  if (holder === personId) return undefined;
  if (requester === personId) return requesterMovesOf(machines[task.taskType ?? ''], task.taskState);
  return [];
}

// ============================================================
// Utilities
// ============================================================



/**
 * THE RUN, THE ASKING STEP AND THE PROCESS A TASK TURN IS COUNTED UNDER (ADR-067 WT60, SPEC-PROCESSES P2, P8, P9), on its out-of-band
 * analytics record and never the message's Metadata: the run the task belongs to, with its edition; the process step that asked for
 * the task, where a request to another assistant's role (WT118) is worked under that assistant's own run; and the run's process. One
 * function, so a turn's own record and a fan-out's reply, which the coordinator writes for it, name the same three.
 */
export function taskRunAttribution(taskContext: { task: { workflowRun?: any; askedBy?: any } } | undefined | null): Record<string, unknown> {
  const run = taskContext?.task.workflowRun;
  const asked = taskContext?.task.askedBy;
  return {
    ...(run ? { workflowRun: {
      workflow: run.workflow, step: run.step, runKey: run.runKey,
      ...(run.origin ? { originConfigId: run.origin.configId } : {}),
      ...(run.workflowHash ? { workflowHash: run.workflowHash } : {}),
      ...(run.trigger ? { trigger: run.trigger } : {}),
    } } : {}),
    ...(asked?.process ? { askedStep: { runKey: asked.runKey, step: asked.step } } : {}),
    ...(run?.process && messageAnalyticsEnabled() ? { processRun: processRunOf(run.process) } : {}),
  };
}
