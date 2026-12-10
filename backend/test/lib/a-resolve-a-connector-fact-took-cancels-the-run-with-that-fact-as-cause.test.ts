/**
 * A RESOLVE A CONNECTOR FACT TOOK CANCELS THE RUN'S OPEN WORK WITH THAT FACT AS ITS CAUSE (ADR-069 decision 11; tenets D3, D7).
 *
 * When a confirmed connector fact moves the owner task along its declared edge (`advanceByFact`), the run moves on and its open
 * runbook tasks are cancelled through the same path a press takes (`endRunTasks`). The router names the task that ended the run,
 * and the task service reads the cause from that task's own transition log, so each cancelled task's archive record says which
 * vendor event resolved it. What this proves:
 *
 *  - a fact's move writes the connector, the vendor event id and the fact type on the task's log entry, beside `by: 'system'`;
 *  - each task the run's end cancels is archived `cause: 'connector-fact'` with that fact, still ending `run-ended`;
 *  - DENY: a settling task moved by a press, of another run, or of another conversation credits no fact: the cause stays `run-ended`;
 *  - DENY: a fact on a log entry the model's call wrote (`by: 'tool'`) is never written, and never read as a cause;
 *  - DENY: a caller of the task service cannot put a fact on a log entry: `advanceTask` drops it from the payload;
 *  - the router names the settling task wherever a settlement ends or moves the run on.
 */
const sent: any[] = [];
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: async (c: any) => { sent.push(c); return { Attributes: {} }; } }) },
  QueryCommand: class { constructor(public input: any) {} },
  GetCommand: class { constructor(public input: any) {} },
  PutCommand: class { constructor(public input: any) {} },
  UpdateCommand: class { constructor(public input: any) {} },
  DeleteCommand: class { constructor(public input: any) {} },
  ScanCommand: class { constructor(public input: any) {} },
}));
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: class { send = jest.fn(); },
  ListTagsForResourceCommand: class { constructor(public input: any) {} },
}));
jest.mock('../../lambda/src/lib/default-agents', () => ({ liveAssistantsForClassification: jest.fn(async () => []) }));

process.env.SERVICE_CLASSIFICATION = 'premium';
process.env.TASKS_TABLE = 'tasks';

import { readFileSync } from 'fs';
import { join } from 'path';
import { advanceTaskStateTo, type Task } from '../../lambda/src/lib/task-tracking';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import type { TaskSettledFact } from '../../lambda/src/lib/archive-facts';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const svc = require('../../lambda/src/task-service');

const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/inc-1';
const OTHER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/inc-2';
const RESOLVE = 'pagerduty.incident.resolve';
const FACT = { connector: 'pagerduty', eventId: 'evt-9', detailType: RESOLVE };

const owner = (over: Partial<Task> = {}): Task => ({
  taskId: 'owner-1', channelArn: ROOM, status: 'completed', taskType: 'incident_ownership', taskState: 'resolved',
  stateHistory: [{ from: 'open', to: 'resolved', at: '2026-11-24T00:00:00Z', by: 'system', fact: FACT }],
  workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'lead-task', event: 'conversation-opened', botArn: 'bot', holdsEnd: true, endsRun: true, movesTo: 'resolved' },
  ...over,
} as unknown as Task);

const runbook = (id: string): Task => ({
  taskId: id, channelArn: ROOM, status: 'in_progress', taskType: 'incident_ownership', taskState: 'open', stateHistory: [],
  workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'runbook', event: 'conversation-opened', botArn: 'bot' },
} as unknown as Task);

function cancel(settling: Task | null, settledBy = 'owner-1') {
  const facts: TaskSettledFact[] = [];
  const reads: Array<{ id: string; ch: string }> = [];
  const open = [runbook('step-1'), runbook('step-2')];
  const run = svc.endRunTasks({ channelArn: ROOM, runKey: 'run-1', keepAlongside: true, settledBy }, {
    refuses: async () => false, open: async () => open, status: async () => undefined, named: async () => undefined,
    settle: async (f: TaskSettledFact) => { facts.push(f); return true; },
    read: async (id: string, ch: string) => { reads.push({ id, ch }); return settling; },
  });
  return { run, facts, reads };
}

describe('a resolve a fact took cancels the run with the fact as cause', () => {
  it('each cancelled task is archived cause connector-fact with the connector, the vendor event id and the fact type', async () => {
    const { run, facts, reads } = cancel(owner());
    expect(await run).toEqual({ cancelled: ['step-1', 'step-2'] });
    expect(reads).toEqual([{ id: 'owner-1', ch: ROOM }]);
    expect(facts.map((f) => [f.taskId, f.cause, f.terminal, f.decidedByFact])).toEqual([
      ['step-1', 'connector-fact', 'run-ended', FACT],
      ['step-2', 'connector-fact', 'run-ended', FACT],
    ]);
  });

  it('DENY: a settling task a press moved credits no fact', async () => {
    const pressed = owner({ stateHistory: [{ from: 'open', to: 'resolved', at: 'x', by: 'tool' }] } as never);
    const { run, facts } = cancel(pressed);
    await run;
    expect(facts.map((f) => [f.cause, f.decidedByFact])).toEqual([['run-ended', undefined], ['run-ended', undefined]]);
  });

  it('DENY: a fact on an entry the model wrote is never read as a cause', async () => {
    const forged = owner({ stateHistory: [{ from: 'open', to: 'resolved', at: 'x', by: 'tool', fact: FACT }] } as never);
    const { run, facts } = cancel(forged);
    await run;
    expect(facts.every((f) => f.cause === 'run-ended' && !f.decidedByFact)).toBe(true);
  });

  it('DENY: a settling task of another run or another conversation credits no fact', async () => {
    for (const other of [
      owner({ workflowRun: { runKey: 'run-2', workflow: 'ops-room', step: 'lead-task', event: 'conversation-opened', botArn: 'bot' } } as never),
      owner({ channelArn: OTHER }),
      null,
    ]) {
      const { run, facts } = cancel(other);
      await run;
      expect(facts.every((f) => f.cause === 'run-ended' && !f.decidedByFact)).toBe(true);
    }
  });

  it('DENY: a fact with an unusable connector or event id is not credited', async () => {
    const bad = owner({ stateHistory: [{ from: 'open', to: 'resolved', at: 'x', by: 'system', fact: { ...FACT, connector: 'Bad Vendor' } }] } as never);
    const { run, facts } = cancel(bad);
    await run;
    expect(facts.every((f) => f.cause === 'run-ended')).toBe(true);
  });

  it('a cancellation that names no settling task is the run\'s end, as before', async () => {
    const { run, facts, reads } = cancel(owner(), '');
    await run;
    expect(reads).toEqual([]);
    expect(facts.every((f) => f.cause === 'run-ended')).toBe(true);
  });
});

describe('only a fact\'s own move writes a fact on the log', () => {
  const machines = DEFAULT_TASK_STATE_MACHINES;
  const logged = () => {
    const update = [...sent].reverse().find((c) => c?.input?.UpdateExpression?.includes('stateHistory'));
    return update?.input?.ExpressionAttributeValues?.[':entry']?.[0];
  };

  it('a runtime move with a fact records it beside by: system', async () => {
    sent.length = 0;
    const task = { ...runbook('t-1') } as Task;
    const out = await advanceTaskStateTo({ task, toState: 'resolved', by: 'system', machines, fact: FACT });
    expect(out.ok).toBe(true);
    expect(logged()).toMatchObject({ by: 'system', to: 'resolved', fact: FACT });
  });

  it('DENY: a move the model asked for never records a fact', async () => {
    sent.length = 0;
    const task = { ...runbook('t-2') } as Task;
    const out = await advanceTaskStateTo({ task, toState: 'resolved', by: 'tool', machines, fact: FACT });
    expect(out.ok).toBe(true);
    const entry = logged();
    expect(entry).toMatchObject({ by: 'tool', to: 'resolved' });
    expect(entry.fact).toBeUndefined();
  });

  it('DENY: the task service drops a fact from any caller\'s payload; only advanceByFact passes one, out of band', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'task-service.ts'), 'utf8');
    expect(src).toMatch(/const \{ taskId, channelArn, continuedByCaller, quiet, \.\.\.rest \} = input;\n\s+delete \(rest as \{ fact\?: unknown \}\)\.fact;/);
    // A PRESS'S PERSON (`pressedBy`) is dropped from the payload the same way, and passed only by the card press path, out of band.
    expect(src).toMatch(/delete \(rest as \{ pressedBy\?: unknown \}\)\.pressedBy;/);
    expect(src).toMatch(/advanceTaskStateTo\(\{ task, \.\.\.rest, \.\.\.\(internal\.fact \? \{ fact: internal\.fact \} : \{\}\), \.\.\.\(internal\.pressedBy \? \{ pressedBy: internal\.pressedBy \} : \{\}\) \}\)/);
    expect(src).toMatch(/\}, \{ fact: \{ connector, eventId, detailType \} \}\);/);
    // The dispatcher hands the payload as the first argument only.
    expect(src).toMatch(/case 'advanceTaskState':\n\s+return advanceTask\(input as never\);/);
  });

  it('the router names the settling task wherever a settlement ends or moves the run on', () => {
    const engine = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-engine.ts'), 'utf8');
    expect(engine).toMatch(/const cancelled = await endRunTasks\(channelArn, run\.runKey, \{ settledBy: taskId \}\);/);
    expect(engine).toMatch(/const cancelled = await endRunTasks\(channelArn, run\.runKey, \{ keepAlongside: true, settledBy: taskId \}\);/);
  });
});
