/**
 * A pickup turn a turn's exit handed the lock to, checked against its task before it is dispatched.
 */
import { resolveTaskMachines } from '../version-machines.js';
import { getTask } from '../task-store.js';
import { principalIdFromArn } from '../task-tracking.js';
import { releaseLock } from '../turn-lock.js';
import { pickupCorrelationId, pickupReadiness, type TaskPickupRequest } from '../workflow-task.js';
import { STATIC_CLASSIFICATION, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';
import { quietPickup, dispatchTaskPickup } from './pickup-dispatch.js';


/**
 * A TURN'S EXIT GAVE THE LOCK TO A PICKUP TURN (ADR-063 decision 5, the first event): the processor handed the lock over
 * in one conditional write and names the task here, because this router alone dispatches its classification's turns.
 * The task is read again and must still be ready for that assistant, and the lock must name the pickup; otherwise the
 * lock is released, so the conversation is never left held by a turn that will not run.
 */
export async function handleTaskPickup(raw: unknown): Promise<{ ran: boolean; reason?: string }> {
  const r = raw as Partial<TaskPickupRequest> | null;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const channelArn = str(r?.channelArn); const botArn = str(r?.botArn); const correlationId = str(r?.correlationId);
  if (!channelArn.includes('/channel/') || !botArn.includes('/bot/') || !correlationId.startsWith('pickup-') || !str(r?.taskId)) return { ran: false, reason: 'malformed' };
  const responderId = principalIdFromArn(botArn);
  const release = () => releaseLock({ channelArn, responderId, correlationId }).catch(() => undefined);
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return { ran: false, reason: 'not this classification' };
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') { await release(); return { ran: false, reason: assistant.reason }; }
  const task = await getTask(str(r?.taskId), channelArn);
  const machines = task ? await resolveTaskMachines(task, { profileName: assistant.profile.name }) : {};
  if (!task || !pickupReadiness(task, machines, responderId).ready || pickupCorrelationId(task) !== correlationId) {
    await release();
    return { ran: false, reason: 'the task is no longer ready for this assistant' };
  }
  // A QUIET STEP HOLDS NO TURN LOCK: the one handed to it is given back, and the step is run without it.
  if (quietPickup(task, machines)) {
    await release();
    return dispatchTaskPickup(task, botArn, assistant.profile, correlationId, { quiet: true });
  }
  const out = await dispatchTaskPickup(task, botArn, assistant.profile, correlationId);
  if (!out.ran) await release();
  return out;
}
