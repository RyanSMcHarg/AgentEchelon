/**
 * A FACT THE PLATFORM RECORDS IN THE CONVERSATION ARCHIVE WHERE NO MESSAGE CARRIES IT (ADR-067 decision 6, WT61).
 *
 * A task an assistant's turn settles reaches the archive on that turn's message (`task_terminal`, `task_transition`). A
 * task a person settles on its card, or a deadline ends, posts no message, so the settlement had no record. The task
 * service puts one record per such settlement into the stream the archive already reads (`chime-messaging-*`), of the
 * platform's own event type: the Firehose copies it into the S3 archive with every message event, and the archival
 * consumer projects it into Aurora in the batch it writes messages in. One archive, one consumer, no counter (tenet D7).
 *
 * WHAT A SETTLEMENT, A RUN'S START OR A RUN'S END CARRIES IS REFERENCES: the conversation, the task, the AppInstanceUser id of
 * whoever pressed the card, the states, the cause, the edition hashes, and what started the run by its ids. Never message text,
 * never a requirement's value, never a vendor's free text. A
 * fan-out's exchange (`AE_FAN_OUT`) carries the conversation's own words, bounded, because the leaves' words are what the
 * reply was made from. Every fact follows the archive's erasure path with the person's id, as every archived event does.
 *
 * BEST-EFFORT AND LOUD. A record that cannot be put is logged and the settlement stands: the task's own row is the
 * authority on its state, and analytics missing one settlement is the cheaper failure than a card press that fails.
 */
import { KinesisClient, PutRecordCommand } from '@aws-sdk/client-kinesis';
import { ALARM_LINKED_BY, ALARM_UNLINKED_REASONS, type AlarmLinkedBy, type AlarmUnlinkedReason } from './connectors/alarm-link.js';
import { alarmRefOf } from './alarm-ref.js';

/** The event types the platform puts beside the Amazon Chime SDK's own. */
export const PLATFORM_FACT_EVENT_TYPES = ['AE_TASK_SETTLED', 'AE_RUN_STARTED', 'AE_RUN_ENDED', 'AE_FAN_OUT'] as const;
export type PlatformFactEventType = typeof PLATFORM_FACT_EVENT_TYPES[number];

/**
 * Why a task moved with no message of its own: a card, a deadline, an archive, a run's end, a quiet step the platform ran, or a
 * confirmed connector fact taking an edge its step declared (`connector-fact`, ADR-069 decision 5).
 */
export type SettlementCause = 'card' | 'deadline' | 'archive' | 'run-ended' | 'platform-step' | 'connector-fact';

export interface TaskSettledFact {
  /** Fixed when the fact is made, so a redelivered record lands on the row it already wrote: `<taskId>#<cause>#<toState or ending>#<at>`. */
  factId: string;
  channelArn: string;
  taskId: string;
  taskType?: string;
  fromState?: string;
  toState?: string;
  /** The terminal kind the task ended in, where it ended. */
  terminal?: string;
  /** The declared action a quiet step ran, and how it went (`platform-step`). */
  action?: { tool: string; outcome: 'success' | 'failure' };
  cause: SettlementCause;
  /** Whoever pressed the card, as an AppInstanceUser id. Absent for a deadline. */
  personId?: string;
  /** `connector-fact` only: the connector and the vendor's event id that decided the move, as the receiver's record confirmed them. */
  decidedByFact?: { connector: string; eventId: string; detailType: string };
  classification: string;
  originConfigId?: string;
  originMachineHash?: string;
  /** The run the task belongs to, by its key, where a workflow step opened it. */
  runKey?: string;
  workflow?: string;
  /** The run's step that opened the task, so a task the run went on beside is timed to its settlement. */
  step?: string;
  /** The process the run belongs to (SPEC-PROCESSES P8), where the run carries one. */
  processId?: string;
  at: string;
}

/**
 * A RUN'S END (ADR-067 decision 6, WT62): one record when a workflow's run reaches an end step, so a run is measured by
 * what it started on and how it ended, whatever its steps were. References only: the run key, the workflow, the
 * trigger, the ending, the version and the person who asked (an intent's run), never a message.
 */
export interface RunEndedFact {
  /** `<runKey>#end`: one per run, so a redelivered end lands on the row it already wrote. */
  factId: string;
  channelArn: string;
  runKey: string;
  workflow: string;
  /** The event, or `intent`. */
  trigger: string;
  disposition: 'success' | 'failure';
  classification: string;
  /** The steps the run took, by name and outcome, in order: no values. */
  steps?: Array<{ step: string; outcome: string }>;
  originConfigId?: string;
  /** The person who asked, as an AppInstanceUser id, on an intent's run. */
  personId?: string;
  /** The process the run belongs to, its edition, and the team that owned the run's assistant (SPEC-PROCESSES P8). */
  processId?: string;
  /** The process's name, which the process view groups by. */
  process?: string;
  processEdition?: string;
  ownerTeam?: string;
  /** The stage that ends the run's process, where its version declares one, so the archive says when the process is done. */
  finalStage?: { workflow: string; step: string };
  /** The run reopened its process (a reopened task's run), so the process ends where this run ends. */
  reopen?: true;
  at: string;
}

/**
 * THE CONNECTOR FACT A RUN STARTED FROM (ADR-069 decision 13), by its ids as the receiver's record confirmed them: the connector, the
 * vendor's event id, the vendor's record (a PagerDuty incident's id and number), the vendor's service, and the alarm the receiver
 * linked, how and when, or why it linked none. Ids, enums and times only: never the record's title or any text the vendor carried.
 */
export interface RunTriggerFact {
  connector: string;
  eventId: string;
  recordId: string;
  recordNumber?: number;
  /** The vendor's own id for the service the record was raised on (a PagerDuty service id). */
  service?: string;
  /** The alarm the receiver linked, by its ARN. */
  alarm?: string;
  alarmLinkedBy?: AlarmLinkedBy;
  /** Epoch seconds the receiver read CloudWatch. */
  alarmConfirmedAt?: number;
  /** Epoch seconds the linked alarm entered ALARM, as CloudWatch reported it. */
  alarmSince?: number;
  /** Why no alarm is linked, where the connector declares the alarms of its services. */
  alarmUnlinked?: AlarmUnlinkedReason;
}

/**
 * A RUN'S START (ADR-069 decision 13): one record when a workflow's run claims its key, before its first step, so every event run,
 * ended or still open, is traceable to what started it, and its end (`AE_RUN_ENDED`, under the same run key) joins it. The run key,
 * the workflow, the conversation, the trigger, the AWS resource the run is for (an alarm, by its ARN) and, on a connector fact's run,
 * that fact's ids (`RunTriggerFact`). It outlives the receiver's record, which expires with the replay window.
 */
export interface RunStartedFact {
  /** `<runKey>#start`: one per run, so a redelivered start lands on the row it already wrote. */
  factId: string;
  channelArn: string;
  /** The conversation's own id, the last part of its channel ARN: what a person searches by. */
  conversationId: string;
  runKey: string;
  workflow: string;
  /** The event, or `handoff:<process>.<name>`, as the run's end names it. */
  trigger: string;
  classification: string;
  /** The AWS resource the run is for, by its ARN, where it is one: an alarm's. */
  resource?: string;
  fact?: RunTriggerFact;
  originConfigId?: string;
  processId?: string;
  at: string;
}

/** An id a trigger fact carries: printable, no spaces, bounded. */
const TRIGGER_ID = /^[A-Za-z0-9._:@/-]{1,256}$/;
/** A connector's id, as the registry declares it. */
const CONNECTOR_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** A vendor's id for a service: letters and digits (a PagerDuty service id is `P` and five to thirteen more). */
const SERVICE_ID = /^[A-Za-z0-9]{1,64}$/;
/** An AWS resource the run is for, by its ARN: no spaces, bounded. */
const RESOURCE_ARN = /^arn:aws(?:-[a-z]+)*:[a-z0-9-]{1,32}:[a-z0-9-]*:\d{0,12}:[A-Za-z0-9._:/#+()-]{1,1024}$/;
/** A process id, as a run carries it (SPEC-PROCESSES P8). */
const PROCESS_REF = /^[a-f0-9]{12}$/;
const positiveInteger = (v: unknown): number | undefined => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);

/** A trigger fact, each field only where it has its shape: one without its connector, event and record is none. */
export function runTriggerFactOf(raw: unknown): RunTriggerFact | undefined {
  const f = raw && typeof raw === 'object' ? raw as Record<string, unknown> : undefined;
  if (!f) return undefined;
  const id = (v: unknown) => (typeof v === 'string' && TRIGGER_ID.test(v) ? v : undefined);
  const connector = typeof f.connector === 'string' && CONNECTOR_ID.test(f.connector) ? f.connector : undefined;
  const eventId = id(f.eventId);
  const recordId = id(f.recordId);
  if (!connector || !eventId || !recordId) return undefined;
  const alarm = alarmRefOf(f.alarm)?.arn;
  const linkedBy = ALARM_LINKED_BY.find((b) => b === f.alarmLinkedBy);
  const unlinked = ALARM_UNLINKED_REASONS.find((r) => r === f.alarmUnlinked);
  const recordNumber = positiveInteger(f.recordNumber);
  const confirmedAt = positiveInteger(f.alarmConfirmedAt);
  const since = positiveInteger(f.alarmSince);
  return {
    connector, eventId, recordId,
    ...(recordNumber ? { recordNumber } : {}),
    ...(typeof f.service === 'string' && SERVICE_ID.test(f.service) ? { service: f.service } : {}),
    // THE LINK ONLY WITH HOW IT WAS MADE, as the confirmed record holds it; otherwise why there is none.
    ...(alarm && linkedBy ? { alarm, alarmLinkedBy: linkedBy, ...(since ? { alarmSince: since } : {}) } : unlinked ? { alarmUnlinked: unlinked } : {}),
    ...(confirmedAt ? { alarmConfirmedAt: confirmedAt } : {}),
  };
}

/**
 * THE RUN-START FACT FROM WHAT THE ROUTER NAMED, each part only where it has its shape, or undefined where the conversation, the run
 * key or the workflow is missing. `classification` is the writer's own, never the caller's.
 */
export function runStartedFactOf(input: Record<string, unknown>, classification: string, at: string): RunStartedFact | undefined {
  const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);
  const channelArn = str(input.channelArn, 1024);
  const runKey = str(input.runKey, 1024);
  const workflow = str(input.workflow, 128);
  if (!channelArn || !runKey || !workflow) return undefined;
  const resource = typeof input.resource === 'string' && RESOURCE_ARN.test(input.resource) ? input.resource : undefined;
  const fact = runTriggerFactOf(input.fact);
  const origin = str(input.originConfigId, 128);
  return {
    factId: `${runKey}#start`, channelArn, conversationId: channelArn.split('/').pop() ?? '', runKey, workflow,
    trigger: str(input.trigger, 160) ?? '', classification,
    ...(resource ? { resource } : {}),
    ...(fact ? { fact } : {}),
    ...(origin ? { originConfigId: origin } : {}),
    ...(typeof input.processId === 'string' && PROCESS_REF.test(input.processId) ? { processId: input.processId } : {}),
    at,
  };
}

/**
 * A FAN-OUT'S INTERNAL EXCHANGE (DESIGN-MULTI-AGENT-STRANDS-RUNTIME, "What the archive keeps of a fan-out"): the subtasks, each
 * leaf's briefing as sent and its result as handed to collation, and the collation's input, linked to the reply it produced.
 * Built and bounded by `fan-out-archive.ts`. Unlike the other facts it carries text, the conversation's own: the leaves'
 * words became the reply, so it is filed against the person who asked (`personId`) and the conversation's classification,
 * and is kept, erased and read under the same rules as the conversation's messages.
 */
export interface FanOutExchangeFact {
  /** `<fanOutId>#exchange`: one per fan-out, so a redelivered record lands on the row it already wrote. */
  factId: string;
  channelArn: string;
  classification: string;
  fanOutId: string;
  [field: string]: unknown;
  at: string;
}

let client: KinesisClient | undefined;
const kinesis = () => (client ??= new KinesisClient({ region: process.env.AWS_REGION || 'us-east-1' }));

/** The stream the archive reads, named by the deployment (`FACT_STREAM_NAME`). Absent: no fact is put. */
export const factStreamName = (): string | undefined => process.env.FACT_STREAM_NAME || undefined;

/** The stream record for a fact: the shape the archive's records already have (`EventType`, `Payload`). */
export function factRecord(fact: TaskSettledFact): { EventType: PlatformFactEventType; Payload: TaskSettledFact } {
  return { EventType: 'AE_TASK_SETTLED', Payload: fact };
}

/** Put one run-start fact. Never throws. */
export async function putRunStartedFact(fact: RunStartedFact, deps: { send?: (cmd: PutRecordCommand) => Promise<unknown> } = {}): Promise<boolean> {
  return putRecord('AE_RUN_STARTED', fact, deps);
}

/** Put one run-end fact. Never throws. */
export async function putRunEndedFact(fact: RunEndedFact, deps: { send?: (cmd: PutRecordCommand) => Promise<unknown> } = {}): Promise<boolean> {
  return putRecord('AE_RUN_ENDED', fact, deps);
}

/** Put one fan-out exchange fact. Never throws. */
export async function putFanOutFact(fact: FanOutExchangeFact, deps: { send?: (cmd: PutRecordCommand) => Promise<unknown> } = {}): Promise<boolean> {
  return putRecord('AE_FAN_OUT', fact, deps);
}

async function putRecord(type: PlatformFactEventType, fact: TaskSettledFact | RunStartedFact | RunEndedFact | FanOutExchangeFact, deps: { send?: (cmd: PutRecordCommand) => Promise<unknown> }): Promise<boolean> {
  const stream = factStreamName();
  if (!stream) return false;
  try {
    const cmd = new PutRecordCommand({
      StreamName: stream,
      // By conversation, so one conversation's events and facts keep their order on one shard.
      PartitionKey: fact.channelArn,
      Data: Buffer.from(JSON.stringify({ EventType: type, Payload: fact }), 'utf8'),
    });
    await (deps.send ? deps.send(cmd) : kinesis().send(cmd));
    return true;
  } catch (err) {
    console.error('[archive-facts] a fact could not be put; what it records stands', { type, errName: (err as Error)?.name });
    return false;
  }
}

/** Put one settlement fact. Never throws. */
export async function putTaskSettledFact(fact: TaskSettledFact, deps: { send?: (cmd: PutRecordCommand) => Promise<unknown> } = {}): Promise<boolean> {
  return putRecord('AE_TASK_SETTLED', fact, deps);
}
