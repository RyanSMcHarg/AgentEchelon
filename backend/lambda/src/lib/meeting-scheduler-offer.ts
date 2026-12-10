/**
 * THE SCHEDULING TOOLS ON A PERSON'S TURN (DESIGN-MEETING-REQUESTS): offered only where the turn's version lists them by name, on a
 * person's own turn. The scheduler is invoked by its fixed name on the processor's role, which may invoke it only where the
 * deployment declares `meeting-requests` (`ProcessorAsksTheScheduler`); elsewhere the invoke is refused and the tool says scheduling
 * is not available here.
 *
 * The person and the conversation are the turn's own, never the model's: the tool's input carries only the start, the length and
 * the purpose.
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { CANCEL_MEETING_TOOL, MEETING_TOOLS, MY_MEETINGS_TOOL, meetingSchedulerName, READ_OWNER_AVAILABILITY_TOOL, REQUEST_MEETING_TOOL, RESCHEDULE_MEETING_TOOL } from './meeting-tools.js';

type Invoker = { send(command: InvokeCommand): Promise<{ FunctionError?: string; Payload?: Uint8Array }> };
let client: Invoker | undefined;

export interface MeetingTurn {
  personId: string;
  /** The assistant whose turn it is (the turn's own bot ARN). */
  assistantArn: string;
  channelArn: string;
  classification: string;
  tools: readonly string[] | undefined;
}

export interface MeetingScheduler {
  /** The tools the version lists, the ones offered. */
  offered: string[];
  available: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  request: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** The person's own requests still ahead. */
  mine: () => Promise<Record<string, unknown>>;
  /** Cancels or withdraws one of the person's own requests, by id. */
  cancel: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
  /** Asks to move one of the person's own accepted meetings, by id, to a start. */
  reschedule: (input: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const UNAVAILABLE = { error: 'scheduling is not available right now; offer to pass the request on another way' };

async function ask(functionName: string, payload: Record<string, unknown>, lambda: Invoker): Promise<Record<string, unknown>> {
  try {
    const out = await lambda.send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify(payload)) }));
    if (out.FunctionError || !out.Payload) return UNAVAILABLE;
    const answer = JSON.parse(Buffer.from(out.Payload).toString('utf8')) as unknown;
    return answer && typeof answer === 'object' ? (answer as Record<string, unknown>) : UNAVAILABLE;
  } catch (err) {
    console.error('[MeetingScheduler] the scheduler could not be asked:', (err as Error)?.name);
    return UNAVAILABLE;
  }
}

/** The turn's `meetingScheduler`, or nothing where the version does not list the tools or the turn is not a person's. */
export function meetingSchedulerFor(turn: MeetingTurn, deps: { lambda?: Invoker; prefix?: string } = {}): { meetingScheduler?: MeetingScheduler } {
  const prefix = deps.prefix ?? process.env.DEPLOYMENT_FUNCTION_PREFIX ?? '';
  // LISTED BY NAME: a version that lists no tools (a seed) is not offered these, since nothing else gates them.
  const listed = (turn.tools ?? []).filter((t) => MEETING_TOOLS.includes(t));
  if (!listed.length || !prefix || !turn.personId || !turn.channelArn || !turn.assistantArn) return {};
  const fn = meetingSchedulerName(prefix);
  const lambda = deps.lambda ?? (client ??= new LambdaClient({ region: process.env.AWS_REGION || 'us-east-1' }));
  const the = { personId: turn.personId, channelArn: turn.channelArn, classification: turn.classification, assistantArn: turn.assistantArn };
  return {
    meetingScheduler: {
      offered: listed,
      available: (input) => (listed.includes(READ_OWNER_AVAILABILITY_TOOL)
        ? ask(fn, { op: 'availability', length: input.length, from: input.from, days: input.days }, lambda)
        : Promise.resolve({ error: 'not offered' })),
      request: (input) => (listed.includes(REQUEST_MEETING_TOOL)
        ? ask(fn, { op: 'request', ...the, start: input.start, length: input.length, purpose: input.purpose }, lambda)
        : Promise.resolve({ error: 'not offered' })),
      // THE PERSON'S OWN, by the turn's person: the model names no person, only a request id the scheduler checks is theirs.
      mine: () => (listed.includes(MY_MEETINGS_TOOL) ? ask(fn, { op: 'mine', ...the }, lambda) : Promise.resolve({ error: 'not offered' })),
      cancel: (input) => (listed.includes(CANCEL_MEETING_TOOL)
        ? ask(fn, { op: 'cancel-own', ...the, requestId: input.requestId }, lambda)
        : Promise.resolve({ error: 'not offered' })),
      reschedule: (input) => (listed.includes(RESCHEDULE_MEETING_TOOL)
        ? ask(fn, { op: 'reschedule-own', ...the, requestId: input.requestId, start: input.start }, lambda)
        : Promise.resolve({ error: 'not offered' })),
    },
  };
}
