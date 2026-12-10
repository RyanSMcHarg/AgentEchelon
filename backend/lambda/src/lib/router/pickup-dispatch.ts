/**
 * A PICKUP TURN'S DISPATCH (ADR-063 decision 5): whether a task's step is taken up quietly, the arm a pickup turn serves, and
 * the turn itself handed to the processor. Its own module so the turn function, which takes a task up, reaches no workflow
 * engine (DESIGN-ROUTER-DECOMPOSITION section 6); the workflows function's ready-task naming calls the same dispatch.
 */
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { getIntentPack, knownIntentKeys } from '../intent-pack.js';
import { resolveTaskMachines } from '../version-machines.js';
import type { TaskStateMachine } from '../task-state-machines.js';
import { DeliveryOption, getTaskPlaceholder } from '../delivery-options.js';
import { isPrivateVisibility } from '../task-visibility.js';
import { sendChannelMessage } from '../chime/send.js';
import { evaluateAbuseGate, claimPlaceholderMapping } from '../abuse-controls.js';
import { countsTowardExperiment, experimentArmOf, resolveTaskArm } from '../experiment-manager.js';
import { taskIntentOf } from '../step-models.js';
import { imagePrimaryForIntent } from '../image-route.js';
import { withTurnDeclaration } from '../turn-declaration.js';
import { getModelCatalog } from '../../../../lib/config/model-strategy';
import { botMessageMetadata } from '../bot-message-attribution.js';
import { pickupBudget } from '../workflow-task.js';
import { claimPickup } from '../task-store.js';
import { renderPromptTemplate } from '../message-template.js';
import type { Task } from '../task-tracking.js';
import { isQuietStep } from '../task-state-machines.js';
import { loadNamedTemplate } from '../message-template-selection.js';
import { variantGrantOf } from '../assistant-grant.js';
import { appInstanceArnOf, userArnFor } from '../person-arn.js';
import { AWS_REGION, STATIC_CLASSIFICATION, chimeClient } from './router-env.js';
import { resolveAsyncProcessorArn } from './assistant-index.js';
import { speakingAs } from './router-notices.js';
import { invokeAsync } from './dispatch.js';
import { wordsOf } from './run-runner.js';
import { roomGroundingFields } from './room-grounding.js';

/** Whether the task rests in a quiet step (`isQuietStep`): taken up with nothing posted and no turn lock held. */
export function quietPickup(task: Pick<Task, 'taskType' | 'taskState'>, machines: Record<string, TaskStateMachine>): boolean {
  return isQuietStep(machines[task.taskType ?? '']?.states?.[task.taskState ?? '']);
}


/**
 * A PICKUP TURN SERVES THE ARM ITS TASK WAS OPENED UNDER, while the experiment holds it (ADR-064 decision J): the version
 * whose routes chose the task's models in the turns before, so the step it takes up (a delivering step writing its own
 * document, ADR-064 decision B) runs on that version's model rather than the live one's. Resolved through `resolveTaskArm`,
 * as an ordinary turn of the task resolves it; once the experiment stops nothing is added and the live version serves the
 * turn. The routing record carries what the version reaches (`routedVariant`), so the vend narrows the turn's session to
 * it, and the turn is attributed to the experiment where the experiment counts the task's work.
 */
export async function pickupArmFields(task: Pick<Task, 'experimentArm' | 'createdAt' | 'channelArn' | 'taskType' | 'openingIntent'>): Promise<Record<string, unknown>> {
  const arm = experimentArmOf(task);
  if (!arm || !task.channelArn) return {};
  const served = await resolveTaskArm(arm, task.createdAt, STATIC_CLASSIFICATION, task.channelArn,
    getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || '')).catch((err: unknown) => {
    console.warn("[Router][pickup] the task's experiment arm could not be resolved; the live version serves the turn", { err: (err as Error)?.message });
    return null;
  });
  if (!served) return {};
  const taskIntent = taskIntentOf(task.taskType, knownIntentKeys(getIntentPack()), task.openingIntent, undefined);
  const imageModelKey = served.variantProfile ? imagePrimaryForIntent(served.variantProfile.models, taskIntent ?? '') : served.imageGenModelKey;
  const routedVariant = variantGrantOf({ modelKey: served.modelKey, imageModelKey, profile: served.variantProfile });
  return {
    ...(served.variantProfile
      ? { variantProfile: served.variantProfile, ...(served.variantVersion !== undefined ? { variantVersion: served.variantVersion } : {}) }
      : { ...(served.bedrockModelId ? { resolvedModel: served.bedrockModelId } : {}), ...(imageModelKey ? { resolvedImageModelKey: imageModelKey } : {}) }),
    ...(routedVariant ? { routedVariant } : {}),
    ...(countsTowardExperiment(served, '', false, taskIntent) ? { experimentId: served.experimentId, variantId: served.variantId } : {}),
  };
}


/**
 * HAND A PICKUP TURN TO THE PROCESSOR AS AN ORDINARY TASK TURN (ADR-063 decision 5). It is metered first by whose work it
 * is (decision I3), and the entry of the task's state is claimed once (`claimPickup`) before anything is posted. Then it is
 * the turn every task turn is: an acknowledgment posted as the assistant carrying the turn's `<!--corr:-->` marker, its
 * mapping recorded as `postAsAssistant` records it, and the dispatch the task-continuation path sends (`taskId`,
 * `taskType`, `isTaskContinuation`, `deliveryOption`), so the processor runs its ordinary pipeline: the task's step in the
 * system prompt, the task tools, a declared step action on entry, a delivering step's document, long replies split, and
 * the turn's attribution, declared `task_step` (`declaredTurnKind`). The line that starts the turn is the assistant's
 * `task-pickup` prompt template, and nobody's message is answered. A private task's acknowledgment and answer are its
 * owner's alone.
 *
 * A QUIET STEP (`quiet`, `isQuietStep`) is taken up the same way with nothing posted: it answers nobody, so it has no
 * acknowledgment and no audience, and the processor runs its declared action and ends the turn there.
 */
export async function dispatchTaskPickup(task: Task, botArn: string, profile: { name: string; rateLimitPerHour?: number }, correlationId: string, opts: { quiet?: boolean } = {}): Promise<{ ran: boolean; reason?: string }> {
  const budget = pickupBudget(task);
  const gate = await evaluateAbuseGate({
    personId: budget === 'machineWritten' ? '' : budget.owner,
    rateLimit: budget === 'machineWritten' ? 0 : profile.rateLimitPerHour ?? 0,
    isAdmin: false,
    ...(budget === 'machineWritten' ? { machineWritten: true } : {}),
  }).catch(() => ({ allowed: false }));
  if (!gate.allowed) {
    console.warn('[Router][pickup] the budget refused a pickup turn; the task waits', { classification: STATIC_CLASSIFICATION });
    return { ran: false, reason: 'budget' };
  }
  const processorArn = await resolveAsyncProcessorArn(STATIC_CLASSIFICATION);
  if (!processorArn || !task.taskType || !task.taskState) return { ran: false, reason: 'no processor' };
  const prompt = await loadNamedTemplate({ classification: STATIC_CLASSIFICATION, assistant: profile.name, name: 'task-pickup' }, 'prompt').catch(() => undefined);
  const startLine = prompt ? renderPromptTemplate(prompt, {}) : undefined;
  if (!startLine?.ok) return { ran: false, reason: 'the task-pickup prompt could not be read' };
  // ONCE PER ENTRY, before anything is posted, so a second naming of the same ready step posts nothing.
  const claim = await claimPickup({ taskId: task.taskId, channelArn: task.channelArn, state: task.taskState });
  if (!claim.claimed) return { ran: false, reason: `not taken up (${claim.reason})` };
  const instance = appInstanceArnOf(task.channelArn);
  const ownerArn = instance && task.ownerPersonId ? userArnFor(instance, task.ownerPersonId) : '';
  const privately = !opts.quiet && isPrivateVisibility(task.visibility);
  if (privately && !ownerArn) return { ran: false, reason: 'a private task with no owner has nobody to answer' };
  let placeholderMessageId = '';
  if (!opts.quiet) {
    const machines = await resolveTaskMachines(task, { profileName: profile.name });
    const placeholder = getTaskPlaceholder(DeliveryOption.TASK_MULTI_STEP, task.taskType, task.taskState, {
      words: await wordsOf(profile.name, { channelArn: task.channelArn }), declared: machines[task.taskType]?.states?.[task.taskState]?.placeholder,
    });
    try {
      // ONE MESSAGE BY CONSTRUCTION: a placeholder, short platform text the answer later replaces in place.
      const sent = await speakingAs({ botArn, channelArn: task.channelArn, purpose: 'pickup' }, () => sendChannelMessage(chimeClient, {
        ChannelArn: task.channelArn,
        // DECLARED A TASK STEP from its first message, as a join recap declares itself, so it pairs with nothing.
        Content: withTurnDeclaration(`${placeholder} <!--corr:${correlationId}-->`, { kind: 'task_step' }),
        Type: ChannelMessageType.STANDARD,
        Persistence: ChannelMessagePersistenceType.PERSISTENT,
        ChimeBearer: botArn,
        Metadata: botMessageMetadata({ agentType: profile.name, classification: STATIC_CLASSIFICATION }, privately ? { targetedSender: ownerArn } : undefined),
        ...(privately ? { Target: [{ MemberArn: ownerArn }] } : {}),
      }));
      placeholderMessageId = sent.MessageId ?? '';
      if (placeholderMessageId) await claimPlaceholderMapping(correlationId, placeholderMessageId).catch(() => undefined);
    } catch (err) {
      console.warn('[Router][pickup] the acknowledgment could not be posted; the step is not taken up', { errName: (err as Error)?.name });
      return { ran: false, reason: 'acknowledgment' };
    }
  }
  const handed = await invokeAsync(processorArn, {
    channelArn: task.channelArn,
    ...await roomGroundingFields(task.channelArn),
    correlationId,
    userMessage: startLine.prompt,
    // THE INSTRUCTION IS THE PLATFORM'S OWN, not a person's words, so the input guardrail screens nothing.
    userContent: '',
    classification: STATIC_CLASSIFICATION,
    botArn,
    taskId: task.taskId,
    taskType: task.taskType,
    // THE TASK'S INTENT, as a person's message the classifier places in the task carries it (`continued.taskType`,
    // intent-classifier.ts): the turn answers by that intent's instructions and tools, and fans out where its version
    // declares a delegation block for it (an incident's first look).
    intent: task.taskType,
    taskCreated: false,
    isTaskContinuation: true,
    deliveryOption: DeliveryOption.TASK_MULTI_STEP,
    // A PRIVATE TASK IS ITS OWNER'S, and its turn answers them; a conversation task's turn speaks for nobody's message.
    ...(privately ? { senderArn: ownerArn } : {}),
    placeholderMessageId,
    trigger: 'task_step',
    triggerAtMs: Date.now(),
    taskPickup: { taskId: task.taskId, state: task.taskState },
    ...await pickupArmFields(task),
  });
  console.log('[Router][pickup] a ready task is taken up as an ordinary task turn', { handed, taskType: task.taskType, state: task.taskState });
  return { ran: handed };
}
