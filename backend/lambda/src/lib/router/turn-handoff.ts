/**
 * A TURN HANDS THE WORKFLOW WORK IT STARTS TO ITS CLASSIFICATION'S WORKFLOWS FUNCTION (DESIGN-ROUTER-DECOMPOSITION section 5).
 *
 * The turn function runs model turns and holds only what a turn needs; every workflow run, the ones a turn starts included,
 * runs on the workflows function, on that function's role. A turn names the work by a hand-off kind and the records it
 * concerns, never the workflow itself: the workflows function reads the version, the welcome or the declared workflow from
 * its own records and verifies what the hand-off names before it starts anything (ADR-061), as every workflow entry does.
 *
 * ASYNCHRONOUS where the turn waits on nothing (the welcome's run, a single-turn intent's run), SYNCHRONOUS where the turn
 * says the answer (a multi-step intent's task, `/person`, a manual stage, a subject change and an offer's move). Each
 * carries the turn's correlation id where the run it starts is keyed by it, so a retried hand-off starts one run.
 *
 * THIS MODULE IMPORTS NO WORKFLOW CODE: the turn function's import graph reaching the workflow engine is what the split
 * removes, and `each-router-function-reaches-only-its-own-modules.test.ts` holds it.
 */
import { InvokeCommand } from '@aws-sdk/client-lambda';
import type { Task, RunOrigin } from '../task-tracking.js';
import type { LexEvent } from '../lex-envelope.js';
import type { SubjectChange, SubjectChangeRaised, OfferAnswered } from '../live-drift-flow.js';
import type { DeliveryOption } from '../delivery-options.js';
import type { ParticipantContext } from '../participant-shape.js';
import { STATIC_CLASSIFICATION, lambdaClient } from './router-env.js';

/** The welcome's run (ADR-061 decision 9): the room's type selected a welcome that runs, so its steps post and the turn posts nothing. */
export interface TurnWelcomeHandOff {
  channelArn: string;
  botArn: string;
  assistant: string;
  conversationType?: string;
  /** The person the welcome addresses, where one joined and no `person-joined` run owns their welcome. */
  subject?: string;
  values: Record<string, string>;
  /** The opening the turn composed for this room, said by the welcome's `opening` step, and its prompt step's values. */
  welcome: { opening: string; promptValues: Record<string, string> };
  participants: ParticipantContext;
}

/** The fields the turn opens a request's task with, sent so the workflows function opens the same row under the same id. */
export interface RequestTaskOpening {
  event: LexEvent;
  deliveryOption: DeliveryOption;
  taskType: string;
  correlationId: string;
  opts: Record<string, unknown>;
}

/**
 * THE OPTIONS A REQUEST'S TASK IS OPENED WITH, whoever opens it: the turn, where no run takes the request, or the run's own task
 * step on the workflows function. One builder, so both write the same row under the same id.
 */
export function requestTaskOptions(
  base: Record<string, unknown>,
  run: import('../task-tracking.js').WorkflowRunRef | undefined,
  extra: { dueBy?: string; ttlSeconds?: number } | undefined,
): Record<string, unknown> {
  const baseTtl = typeof base.ttlSeconds === 'number' ? base.ttlSeconds : 0;
  return {
    ...base,
    // A RUN WAITS ON THIS ROW, so a row that did not land is raised rather than handed back as if it had.
    ...(run ? { throwOnTaskWriteFailure: true } : {}),
    ...(extra?.dueBy ? { dueBy: extra.dueBy } : {}),
    // THE LONGER LIFETIME WINS: a plan task's row lives to the plan's end, whatever its step's deadline.
    ...(extra?.ttlSeconds ? { ttlSeconds: Math.max(extra.ttlSeconds, baseTtl) } : {}),
    // THE RUN OF THE REQUEST'S WORKFLOW (ADR-067 stage 3), where one started: the task is its own step's.
    ...(run ? { workflowRun: run } : {}),
  };
}

/** An intent's workflow (ADR-067):a single-turn intent's run beside its answer, or a multi-step intent's run, whose task step opens the request's task. */
export interface TurnIntentHandOff {
  intent: string;
  channelArn: string;
  botArn: string;
  assistant: string;
  /** The version the turn served, which the run is on: read back by the workflows function from its records. */
  origin?: RunOrigin;
  requesterArn?: string;
  correlationId: string;
  privateRun: boolean;
  /** Present for a multi-step intent: the request's task, which the run's own task step opens. */
  task?: RequestTaskOpening;
}

/** `/person` (WT28): the conversation type's escalation role, asked for in this conversation. */
export interface TurnPersonHandOff { channelArn: string; role: string; botArn: string }

/** A manual stage (`manualStages` on the conversation's type), put on the declared own bus for the holder of its role. */
export interface TurnStageHandOff { room: string; senderArn: string; stage: string }

/** `subject-changed` (WT88), raised as the room's assistant for the person whose message changed the subject. */
export interface TurnSubjectHandOff {
  channelArn: string; botArn: string; assistant: string; senderArn: string; change: SubjectChange; privateMessage: boolean;
  conversationType?: string;
}

/** A person's yes to their subject offer (WT89), taken by the task service: the move goes on in the turn, on the workflows function. */
export interface TurnOfferMoveHandOff { channelArn: string; taskId: string }

/** Every hand-off, by the kind the workflows function accepts. */
export interface TurnHandOffs {
  aeTurnWelcome: TurnWelcomeHandOff;
  aeTurnIntent: TurnIntentHandOff;
  aeTurnPerson: TurnPersonHandOff;
  aeTurnStage: TurnStageHandOff;
  aeTurnSubject: TurnSubjectHandOff;
  aeTurnOfferMove: TurnOfferMoveHandOff;
}

/** What each synchronous hand-off answers. */
export interface TurnHandOffAnswers {
  aeTurnIntent: { task?: Pick<Task, 'taskId' | 'taskState'> | null };
  aeTurnPerson: { asked: boolean };
  aeTurnStage: { sent: boolean; reason?: string };
  aeTurnSubject: { raised: SubjectChangeRaised };
  aeTurnOfferMove: { moved: OfferAnswered };
}

export const TURN_HANDOFF_KINDS = ['aeTurnWelcome', 'aeTurnIntent', 'aeTurnPerson', 'aeTurnStage', 'aeTurnSubject', 'aeTurnOfferMove'] as const;
export type TurnHandOffKind = typeof TURN_HANDOFF_KINDS[number];

/**
 * THE FUNCTION A TURN HANDS ITS WORKFLOW WORK TO: this classification's workflows function, named in the turn function's
 * environment by the stack that deploys both. Empty where none is named, and then nothing is handed off: the caller says the
 * work's failure, and the turn function never hands work to itself, since it refuses every hand-off kind.
 */
export function workflowsFunctionName(): string {
  return (process.env.ROUTER_WORKFLOWS_FUNCTION || '').trim();
}

/** Hand off without waiting: true when the invoke was accepted. Never throws; a refusal is logged. */
export async function handOffAsync<K extends 'aeTurnWelcome' | 'aeTurnIntent'>(kind: K, payload: TurnHandOffs[K]): Promise<boolean> {
  const fn = workflowsFunctionName();
  if (!fn) { console.error('[Router][hand-off] no workflows function is named; the work is not handed off', { kind }); return false; }
  try {
    await lambdaClient.send(new InvokeCommand({
      FunctionName: fn, InvocationType: 'Event',
      Payload: new TextEncoder().encode(JSON.stringify({ [kind]: { ...payload, classification: STATIC_CLASSIFICATION } })),
    }));
    return true;
  } catch (err) {
    console.error('[Router][hand-off] the workflow work could not be handed off', { kind, errName: (err as Error)?.name, message: (err as Error)?.message });
    return false;
  }
}

/**
 * Hand off and wait for the answer. Null when the workflows function could not be reached or answered an error, which the
 * caller says as the work's failure, never as its success.
 */
export async function handOffSync<K extends keyof TurnHandOffAnswers>(kind: K, payload: TurnHandOffs[K]): Promise<TurnHandOffAnswers[K] | null> {
  const fn = workflowsFunctionName();
  if (!fn) { console.error('[Router][hand-off] no workflows function is named; the work is not handed off', { kind }); return null; }
  try {
    const res = await lambdaClient.send(new InvokeCommand({
      FunctionName: fn, InvocationType: 'RequestResponse',
      Payload: new TextEncoder().encode(JSON.stringify({ [kind]: { ...payload, classification: STATIC_CLASSIFICATION } })),
    }));
    if (res.FunctionError || !res.Payload) {
      console.error('[Router][hand-off] the workflows function answered an error', { kind, functionError: res.FunctionError });
      return null;
    }
    const answer = JSON.parse(new TextDecoder().decode(res.Payload)) as TurnHandOffAnswers[K] | null;
    return answer && typeof answer === 'object' ? answer : null;
  } catch (err) {
    console.error('[Router][hand-off] the workflow work could not be handed off', { kind, errName: (err as Error)?.name, message: (err as Error)?.message });
    return null;
  }
}
