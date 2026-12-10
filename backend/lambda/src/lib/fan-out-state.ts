/**
 * THE FAN-OUT RECORD (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.4): coordination state for one fan-out, keyed by the
 * turn's correlation id, so a duplicate dispatch of the same turn is the same fan-out and starts nothing.
 *
 *   [*] -> RUNNING      conditional put by the delegate tool (`attribute_not_exists`)
 *   RUNNING (claimed once)  a coordinator takes the leaves to run (claimFanOutRun), so a duplicate delivery runs none
 *   RUNNING -> COLLATING   every leaf terminal or timed out; the leaves are written with it
 *   COLLATING (posted)      the reply replaced the placeholder (markReplyPosted); recovery then completes, never overwrites
 *   COLLATING -> COMPLETED the consolidated reply posted
 *   RUNNING | COLLATING -> RECOVERED   the coordinator failed; recovery posted the fail-soft reply
 *
 * Every transition is a conditional write on the state it leaves, so two writers can never both move one fan-out, and a
 * terminal state is never left. The record ages out (`ttl`); the facts it held reach the ledger
 * (`fan-out-ledger.ts`), which is where they are read from afterwards (tenet D7).
 *
 * A classification is carried on the row, never sharded on (tenet D13): the table is keyed by the fan-out alone.
 */
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DelegationBlock, Subtask } from './fan-out-delegation.js';
import type { FanOutLeaf } from './fan-out-ledger.js';

export const FAN_OUT_STATES = ['RUNNING', 'COLLATING', 'COMPLETED', 'RECOVERED'] as const;
export type FanOutState = typeof FAN_OUT_STATES[number];
/** How long a record is kept: well past any coordinator's timeout, and short, since the ledger keeps the facts. */
export const FAN_OUT_TTL_SECONDS = 24 * 3600;

/** The task a fan-out's turn worked and the step it delegated from: what its settle needs to take the step's declared move. */
export interface FanOutTaskStep {
  taskId: string;
  taskType: string;
  state: string;
  /**
   * The entry of `state` the fan-out was dispatched from (`entrySequenceOf`, the sequence a step's claims are keyed by): its settle
   * records and moves only while the task is still on that entry. A record written before the entry was carried has none.
   */
  entry?: number;
  /** A requester's turn on a task another person holds, which takes only the requester's moves (WT114). */
  requesterTurn?: boolean;
}

/** What the processor hands the coordinator: everything the leaves and the reply need, decided on the turn. */
export interface FanOutDispatch {
  fanOutId: string;
  classification: string;
  channelArn: string;
  botArn: string;
  /** The orchestrating assistant (its profile name) and the version it served. */
  assistant: string;
  configId?: string;
  intent: string;
  /** The message the consolidated reply replaces. */
  placeholderMessageId: string;
  /** Who asked: the person a proposal card is addressed to. */
  askerArn?: string;
  purpose: string;
  subtasks: Subtask[];
  block: DelegationBlock;
  /** The assistant's own tools on this turn (`config.tools`); undefined is every tool. */
  profileTools?: string[];
  /** The Bedrock model id each leaf answers on, resolved from `block.leafModelKey` on the turn. */
  leafModelId: string;
  /** The orchestrator's own prompt and model, for the collation, which speaks as the assistant (tenet P5). */
  collate: { systemPrompt: string; modelId: string };
  guardrailId?: string;
  /** What the person wrote, the text the leaf briefing quotes only through the input guardrail. */
  userTurnText?: string;
  /** The orchestrator's own model calls up to the hand-off, so the stage's cost includes them. */
  orchestrator: { model: string; inputTokens: number; outputTokens: number; modelMs: number; toolMs: number };
  /** Each of those calls with its own model, tokens and prompt cache, so the reply's record prices each at its model. */
  orchestratorSteps?: import('./analytics-metadata.js').ConverseStep[];
  /** The run, asking step and process the turn's own record would have named (`taskRunAttribution`), carried onto the reply's record. */
  attribution?: Record<string, unknown>;
  /** The turn's language, where it has one, for the reply's lines. */
  language?: string;
  /** Which of its own templates the version says each message from, and the values it names: the reply's words. */
  messages?: import('./message-template.js').VersionMessages;
  variables?: Record<string, import('./variables.js').VersionVariable>;
  /** The alarm the conversation watches, read by a leaf's telemetry tool beside the deployment's own. */
  watchedAlarm?: string;
  /** The assistant's role, which decides the company context prefixes a leaf reads. */
  role?: string;
  /** The task step the turn delegated from, where it worked one; a plain turn carries none. */
  task?: FanOutTaskStep;
}

export interface FanOutRecord extends FanOutDispatch {
  state: FanOutState;
  createdAt: number;
  updatedAt: number;
  ttl: number;
  leaves?: FanOutLeaf[];
  /** The message the reply was posted as, once posted. */
  replyMessageId?: string;
  /** Why the record was recovered. */
  recoveredBecause?: string;
  /** When a coordinator took this fan-out's leaves to run, once (claimFanOutRun). */
  runClaimedAt?: number;
  /** When the consolidated reply replaced the placeholder (markReplyPosted): recovery never overwrites it. */
  replyPostedAt?: number;
  /** When the settle took the task's step outcome, claimed once (`claimTaskSettle`). */
  taskSettledAt?: number;
}

type Doc = { send: (cmd: any) => Promise<any> };

const isConditionFailure = (err: unknown) =>
  err instanceof ConditionalCheckFailedException || (err as { name?: string })?.name === 'ConditionalCheckFailedException';

/** Start a fan-out. False when one already exists for this turn: a duplicate dispatch starts nothing. */
export async function beginFanOut(doc: Doc, table: string, dispatch: FanOutDispatch, now = Date.now()): Promise<boolean> {
  const record: FanOutRecord = { ...dispatch, state: 'RUNNING', createdAt: now, updatedAt: now, ttl: Math.floor(now / 1000) + FAN_OUT_TTL_SECONDS };
  try {
    await doc.send(new PutCommand({ TableName: table, Item: record, ConditionExpression: 'attribute_not_exists(fanOutId)' }));
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

export async function readFanOut(doc: Doc, table: string, fanOutId: string): Promise<FanOutRecord | null> {
  const res = await doc.send(new GetCommand({ TableName: table, Key: { fanOutId }, ConsistentRead: true }));
  return (res?.Item as FanOutRecord | undefined) ?? null;
}

/** The states a transition may leave, by target. A terminal state is left by none. */
export const FAN_OUT_TRANSITIONS: Record<Exclude<FanOutState, 'RUNNING'>, readonly FanOutState[]> = {
  COLLATING: ['RUNNING'],
  COMPLETED: ['COLLATING'],
  RECOVERED: ['RUNNING', 'COLLATING'],
};

/**
 * Move a fan-out to `to`, from one of the states that transition leaves, setting `fields` with it. False when the record
 * is in no such state: another writer moved it first, or it is already terminal.
 */
export async function moveFanOut(
  doc: Doc,
  table: string,
  fanOutId: string,
  to: Exclude<FanOutState, 'RUNNING'>,
  fields: Partial<Pick<FanOutRecord, 'leaves' | 'replyMessageId' | 'recoveredBecause'>> = {},
  now = Date.now(),
): Promise<boolean> {
  const from = FAN_OUT_TRANSITIONS[to];
  const names: Record<string, string> = { '#s': 'state', '#u': 'updatedAt' };
  const values: Record<string, unknown> = { ':to': to, ':now': now };
  const sets = ['#s = :to', '#u = :now'];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    names[`#${k}`] = k;
    values[`:${k}`] = v;
    sets.push(`#${k} = :${k}`);
  }
  from.forEach((s, i) => { values[`:from${i}`] = s; });
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { fanOutId },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ConditionExpression: `attribute_exists(fanOutId) AND #s IN (${from.map((_, i) => `:from${i}`).join(', ')})`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }));
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

/** One conditional SET on a fan-out, true when its condition held. */
async function setIf(doc: Doc, table: string, fanOutId: string, field: 'runClaimedAt' | 'replyPostedAt', state: FanOutState, now: number): Promise<boolean> {
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { fanOutId },
      UpdateExpression: 'SET #f = :now, #u = :now',
      ConditionExpression: 'attribute_exists(fanOutId) AND #s = :state AND attribute_not_exists(#f)',
      ExpressionAttributeNames: { '#f': field, '#s': 'state', '#u': 'updatedAt' },
      ExpressionAttributeValues: { ':now': now, ':state': state },
    }));
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}

/**
 * TAKE A RUNNING FAN-OUT'S LEAVES TO RUN, ONCE. An asynchronous invoke is delivered at least once, so a second delivery of the
 * same event finds the claim and runs no second set of leaves (each a model spend on the leaf session). False when already
 * claimed, or the fan-out is no longer running.
 */
export const claimFanOutRun = (doc: Doc, table: string, fanOutId: string, now = Date.now()): Promise<boolean> =>
  setIf(doc, table, fanOutId, 'runClaimedAt', 'RUNNING', now);

/**
 * RECORD THAT THE REPLY IS POSTED, while the fan-out is collating: a coordinator that fails after this (its analytics, its
 * archive, its timeout) has delivered its answer, and recovery completes the fan-out rather than replacing that answer with
 * the fail-soft line.
 */
export const markReplyPosted = (doc: Doc, table: string, fanOutId: string, now = Date.now()): Promise<boolean> =>
  setIf(doc, table, fanOutId, 'replyPostedAt', 'COLLATING', now);

/** Whether a state is terminal: nothing moves it again. */
export const isTerminalFanOutState = (s: FanOutState | undefined): boolean => s === 'COMPLETED' || s === 'RECOVERED';

/**
 * CLAIM THE TASK'S STEP OUTCOME FOR A FINISHED FAN-OUT, ONCE: a conditional write on the record, so a settle delivered twice
 * takes the step's move (or its failure path) once. False when it was already claimed, or the fan-out is not terminal.
 */
/**
 * Every attribute `claimTaskSettle` names, key, condition and update alike: the processor's grant of the claim lists these
 * and no other (`FanOutCoordinator.grantDispatch`).
 */
export const TASK_SETTLE_CLAIM_ATTRIBUTES = ['fanOutId', 'taskSettledAt', 'state'] as const;

export async function claimTaskSettle(doc: Doc, table: string, fanOutId: string, now = Date.now()): Promise<boolean> {
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { fanOutId },
      UpdateExpression: 'SET #t = :now',
      ConditionExpression: 'attribute_exists(fanOutId) AND attribute_not_exists(#t) AND #s IN (:c, :r)',
      ExpressionAttributeNames: { '#t': 'taskSettledAt', '#s': 'state' },
      ExpressionAttributeValues: { ':now': now, ':c': 'COMPLETED', ':r': 'RECOVERED' },
    }));
    return true;
  } catch (err) {
    if (isConditionFailure(err)) return false;
    throw err;
  }
}
