/**
 * THE WORKFLOWS FUNCTION'S SIDE OF A TURN'S HAND-OFF (DESIGN-ROUTER-DECOMPOSITION section 5): each kind a turn hands over, run
 * on the workflows function's role, exactly as the turn ran it in its own process before the split.
 *
 * EVERY HAND-OFF IS VERIFIED BEFORE IT STARTS ANYTHING (ADR-061): it names this classification, an assistant this
 * classification serves, and a conversation of this instance, and what it starts is read from this function's own records
 * (the version by its origin, the welcome the room's type selects, the room's escalation role), never taken from the hand-off.
 * A hand-off that fails a check is refused by name and starts nothing.
 */
import { CONVERSATION_TYPES as PATTERN_TYPES } from '../../../../lib/config/conversation-types';
import { getChannelContext } from '../channel-context-client.js';
import { sendManualStage } from '../manual-stage.js';
import { createTask } from '../task-store.js';
import type { OfferAnswered, SubjectChangeRaised } from '../live-drift-flow.js';
import type { Task } from '../task-tracking.js';
import { assistantOfBot } from './assistant-index.js';
import { STATIC_CLASSIFICATION, getBotArn } from './router-env.js';
import { askForAPerson } from './turn-exits.js';
import { appInstanceArnOf } from '../person-arn.js';
import { manualStageDeps } from './watch-events.js';
import { raiseSubjectChanged, moveOfferedSubject } from './subject-offers.js';
import { runWorkflowFor, startIntentRun } from './workflow-engine.js';
import { runOriginVersion, runnerOf } from './workflow-runs.js';
import { loadWelcomeFor } from './welcome-load.js';
import { principalIdFromArn } from '../task-tracking.js';
import {
  requestTaskOptions, type TurnHandOffs, type TurnHandOffAnswers,
} from './turn-handoff.js';

/** Why a hand-off was refused, logged by name. */
type Refusal = 'classification' | 'assistant' | 'conversation';

/** A conversation of the instance this router's assistants belong to. */
function sameInstance(channelArn: unknown, botArn: unknown): boolean {
  if (typeof channelArn !== 'string' || typeof botArn !== 'string') return false;
  const instance = appInstanceArnOf(botArn);
  return !!instance && channelArn.startsWith(`${instance}/channel/`);
}

/**
 * THE CHECKS EVERY HAND-OFF PASSES: it names this classification, the bot is an assistant this classification serves (the
 * assistant index, as a turn's own check reads it), and the conversation is of that assistant's instance. The assistant's name
 * is the index's, never the hand-off's.
 */
async function verified(h: { classification?: unknown; botArn?: unknown; channelArn?: unknown }): Promise<{ assistant: string } | Refusal> {
  if (h.classification !== STATIC_CLASSIFICATION) return 'classification';
  if (typeof h.botArn !== 'string' || !h.botArn.includes('/bot/')) return 'assistant';
  const assistant = await assistantOfBot(h.botArn, STATIC_CLASSIFICATION, await getBotArn()).catch(() => null);
  if (!assistant || assistant.decision === 'decline') return 'assistant';
  if (!sameInstance(h.channelArn, h.botArn)) return 'conversation';
  return { assistant: assistant.profile.name };
}

function refused(kind: string, why: Refusal): void {
  console.error('[Router][SecurityEvent] a turn hand-off was refused; nothing started', { kind, why });
}

/** The welcome's run: the welcome the room's type selects, loaded here, run with the opening the turn composed. */
export async function handleTurnWelcome(h: TurnHandOffs['aeTurnWelcome'] & { classification?: string }): Promise<{ ran: boolean }> {
  const ok = await verified(h);
  if (typeof ok === 'string') { refused('aeTurnWelcome', ok); return { ran: false }; }
  const loaded = await loadWelcomeFor(ok.assistant, STATIC_CLASSIFICATION, h.conversationType, h.channelArn);
  if (!loaded.plan.runs) return { ran: false };
  const out = await runWorkflowFor(loaded.welcome.name, loaded.welcome.workflow, {
    event: 'assistant-joined',
    channelArn: h.channelArn,
    ...(typeof h.subject === 'string' && h.subject.includes('/user/') ? { subject: h.subject } : {}),
    values: h.values && typeof h.values === 'object' ? h.values : {},
  }, {
    ...runnerOf(h.botArn, ok.assistant, loaded.served),
    welcome: { opening: String(h.welcome?.opening ?? ''), promptValues: h.welcome?.promptValues ?? {} },
  }, { ...(h.conversationType ? { conversationType: h.conversationType } : {}), participants: h.participants });
  return { ran: out.ran };
}

/**
 * An intent's run, on the version the turn served (read back by its origin). A multi-step intent's own task step opens the
 * request's task with the options the turn built (`requestTaskOptions`), under the request's id; a single-turn intent opens none.
 */
export async function handleTurnIntent(h: TurnHandOffs['aeTurnIntent'] & { classification?: string }): Promise<TurnHandOffAnswers['aeTurnIntent']> {
  const ok = await verified(h);
  if (typeof ok === 'string') { refused('aeTurnIntent', ok); return { task: null }; }
  const served = await runOriginVersion(ok.assistant, h.channelArn, h.origin);
  const opening = h.task;
  const task = await startIntentRun({
    intent: h.intent, channelArn: h.channelArn, botArn: h.botArn, assistant: ok.assistant, version: served?.version,
    ...(served ? { served } : {}),
    requesterArn: h.requesterArn, correlationId: h.correlationId, privateRun: h.privateRun === true,
    open: opening
      // WHOSE WORK, WHICH INTENT AND WHICH REQUEST are the hand-off's verified fields, never the opening's own: the assistant is the
      // verified bot's, so a hand-off cannot open a task as another assistant's work.
      ? async (run, extra) => createTask(opening.event, opening.deliveryOption, h.intent, h.correlationId, {
        ...requestTaskOptions(opening.opts, run, extra), assistantId: principalIdFromArn(h.botArn),
      } as never)
      : async () => { throw new Error('a single-turn intent opens no task of its own'); },
  }).catch((err: unknown) => {
    console.warn('[Router][hand-off] an intent\'s run did not start; the turn opens its task itself', { errName: (err as Error)?.name });
    return undefined;
  });
  return { task: task ? { taskId: task.taskId, taskState: (task as Task).taskState } : null };
}

/** `/person`: the role asked for is the room's type's escalation role, read here, never the hand-off's alone. */
export async function handleTurnPerson(h: TurnHandOffs['aeTurnPerson'] & { classification?: string }): Promise<TurnHandOffAnswers['aeTurnPerson']> {
  const ok = await verified(h);
  if (typeof ok === 'string') { refused('aeTurnPerson', ok); return { asked: false }; }
  const typeKey = (await getChannelContext(h.channelArn, { consistent: true }).catch(() => null))?.conversationType;
  const role = typeKey ? PATTERN_TYPES[typeKey]?.escalation?.role : undefined;
  if (!role || role !== h.role) { refused('aeTurnPerson', 'conversation'); return { asked: false }; }
  return { asked: await askForAPerson({ channelArn: h.channelArn, role, botArn: h.botArn }) };
}

/** A manual stage, checked by `sendManualStage` against the room, its watched subject and the sender's role, as before. */
export async function handleTurnStage(h: TurnHandOffs['aeTurnStage'] & { classification?: string }): Promise<TurnHandOffAnswers['aeTurnStage']> {
  if (h.classification !== STATIC_CLASSIFICATION) { refused('aeTurnStage', 'classification'); return { sent: false, reason: 'refused' }; }
  const out = await sendManualStage({ room: h.room, senderArn: h.senderArn, stage: h.stage }, manualStageDeps());
  return out.sent ? { sent: true } : { sent: false, reason: out.reason };
}

/** `subject-changed`, raised as the room's assistant. */
export async function handleTurnSubject(h: TurnHandOffs['aeTurnSubject'] & { classification?: string }): Promise<{ raised: SubjectChangeRaised }> {
  const ok = await verified(h);
  if (typeof ok === 'string') { refused('aeTurnSubject', ok); return { raised: 'none' }; }
  return { raised: await raiseSubjectChanged({ ...h, assistant: ok.assistant }) };
}

/** A person's yes to their offer, whose task the task service already took and left to the caller to continue. */
export async function handleTurnOfferMove(h: TurnHandOffs['aeTurnOfferMove'] & { classification?: string }): Promise<{ moved: OfferAnswered }> {
  if (h.classification !== STATIC_CLASSIFICATION || typeof h.channelArn !== 'string' || typeof h.taskId !== 'string') {
    refused('aeTurnOfferMove', 'classification');
    return { moved: 'not-moved' };
  }
  return { moved: await moveOfferedSubject({ channelArn: h.channelArn, taskId: h.taskId }) };
}
