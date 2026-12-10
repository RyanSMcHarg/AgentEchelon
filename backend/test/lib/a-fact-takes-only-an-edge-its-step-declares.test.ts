/**
 * A FACT TAKES ONLY AN EDGE ITS STEP DECLARES (ADR-069 decision 5; tenets D3, D13).
 *
 * A task step declares which confirmed connector fact types may move its task, and to which state (`movedBy`). The declaration is
 * copied onto the task's own row when the run opens it, and the task service moves the task as a runtime advancer through the same
 * transition check a press takes. What this proves, against the real transition check (`advanceTaskStateTo`):
 *
 *  - a declared fact type moves the task along its edge, recorded in the archive with the connector and the vendor's event id as who
 *    decided, and the settlement is named as any move's is;
 *  - DENY: a fact type the step does not name moves nothing;
 *  - DENY: an edge the task's current state does not declare moves nothing, and takes no claim;
 *  - DENY: a task already past the edge (settled, or in a state with no edge to it) moves nothing;
 *  - DENY: a task whose step declared nothing moves nothing, whatever the fact;
 *  - DENY: the same vendor event moves a task at most once, even after a reopen;
 *  - DENY: a request with no usable fact type, connector or event id, or for a conversation of another classification, moves nothing;
 *  - DENY: `movedBy` names 1 to 4 fact types, each a state of the step's own machine some state has an edge to, on a task of the run's
 *    own, and never on a request to another assistant's role;
 *  - the router asks only for a fact it confirmed and found through a connector's key, with the connector and event id the receiver's
 *    record was read under, and the engine copies the declaration onto the task's row from the run's version.
 */
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) },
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

import { readFileSync } from 'fs';
import { join } from 'path';
import { advanceTaskStateTo, type Task } from '../../lambda/src/lib/task-tracking';
import { movedByErrors, movedByTarget, taskStepErrors } from '../../lambda/src/lib/task-step';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import type { TaskSettledFact } from '../../lambda/src/lib/archive-facts';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const svc = require('../../lambda/src/task-service');

const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/inc-1';
const RESOLVE = 'pagerduty.incident.resolve';
const ACK = 'pagerduty.incident.acknowledge';

const ownerTask = (over: Partial<Task> = {}): Task => ({
  taskId: 'owner-1', channelArn: ROOM, status: 'in_progress', taskType: 'incident_ownership', taskState: 'open', stateHistory: [],
  workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'lead-task', event: 'conversation-opened', botArn: 'bot', holdsEnd: true, endsRun: true, movesTo: 'resolved', movedBy: { [RESOLVE]: 'resolved' } },
  ...over,
} as unknown as Task);

/** The service's collaborators, with the real transition check and an in-memory claim keyed as the store keys it. */
function harness(tasks: Task[]) {
  const claims = new Set<string>();
  const settled: TaskSettledFact[] = [];
  const advanced: Array<{ taskId: string; toState: string; reason?: string; by?: string }> = [];
  const deps = {
    refuses: async () => false,
    open: async () => tasks,
    claim: async (i: { runKey: string; step: string }) => {
      const k = `${i.runKey}#step#${i.step}`;
      if (claims.has(k)) return { claimed: false, reason: 'already_claimed' };
      claims.add(k);
      return { claimed: true };
    },
    advance: async (i: { taskId: string; toState: string; by?: 'system' | 'tool'; reason?: string; machines?: Record<string, unknown> }) => {
      advanced.push({ taskId: i.taskId, toState: i.toState, reason: i.reason, by: i.by });
      const task = tasks.find((t) => t.taskId === i.taskId)!;
      const out = await advanceTaskStateTo({ task, toState: i.toState, by: i.by, machines: i.machines as never });
      if (out.ok) task.taskState = out.to;
      return out;
    },
    settle: async (f: TaskSettledFact) => { settled.push(f); return true; },
    status: jest.fn(async () => undefined),
  };
  return { deps, claims, settled, advanced };
}

const ask = (over: Record<string, unknown> = {}) => ({ channelArn: ROOM, detailType: RESOLVE, connector: 'pagerduty', eventId: 'evt-01H', ...over });

describe('a confirmed fact moves a task along the edge its step declared', () => {
  it('moves it through the transition check, recorded with the connector and the vendor event id as who decided', async () => {
    const task = ownerTask();
    const h = harness([task]);
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: ['owner-1'] });
    expect(task.taskState).toBe('resolved');
    expect(h.advanced).toEqual([{ taskId: 'owner-1', toState: 'resolved', by: 'system', reason: expect.stringContaining('connector pagerduty, vendor event evt-01H') }]);
    expect(h.settled).toHaveLength(1);
    expect(h.settled[0]).toMatchObject({ cause: 'connector-fact', taskId: 'owner-1', fromState: 'open', toState: 'resolved', terminal: 'success', decidedByFact: { connector: 'pagerduty', eventId: 'evt-01H', detailType: RESOLVE } });
    expect(h.deps.status).toHaveBeenCalledWith('owner-1', ROOM, 'completed');
  });

  it('moves it from the state that confirms a resolve too, since the machine declares that edge', async () => {
    const task = ownerTask({ taskState: 'confirming_resolve' });
    const h = harness([task]);
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: ['owner-1'] });
    expect(task.taskState).toBe('resolved');
  });
});

describe('DENY: nothing else moves', () => {
  it('a fact type the step does not name moves nothing and takes no claim', async () => {
    const h = harness([ownerTask()]);
    expect(await svc.advanceByFact(ask({ detailType: ACK }), h.deps)).toEqual({ moved: [] });
    expect(h.claims.size).toBe(0);
    expect(h.advanced).toEqual([]);
  });

  it('an edge the task\'s state does not declare moves nothing and takes no claim', async () => {
    const h = harness([ownerTask({ workflowRun: { ...ownerTask().workflowRun!, movedBy: { [RESOLVE]: 'confirming_resolve' } }, taskState: 'confirming_resolve' })]);
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: [] });
    const lacks = harness([ownerTask({ workflowRun: { ...ownerTask().workflowRun!, movedBy: { [RESOLVE]: 'escalated' } } })]);
    expect(await svc.advanceByFact(ask(), lacks.deps)).toEqual({ moved: [] });
    expect(h.claims.size + lacks.claims.size).toBe(0);
  });

  it('a task already past the edge moves nothing', async () => {
    const h = harness([ownerTask({ taskState: 'resolved' })]);
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: [] });
    expect(h.advanced).toEqual([]);
  });

  it('a task whose step declared nothing moves nothing, whatever the fact', async () => {
    const plain = ownerTask();
    delete (plain.workflowRun as { movedBy?: unknown }).movedBy;
    const h = harness([plain]);
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: [] });
    expect(h.advanced).toEqual([]);
  });

  it('the same vendor event moves a task once, even after a reopen', async () => {
    const task = ownerTask();
    const h = harness([task]);
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: ['owner-1'] });
    task.taskState = 'open';
    expect(await svc.advanceByFact(ask(), h.deps)).toEqual({ moved: [] });
    expect(task.taskState).toBe('open');
    expect(h.advanced).toHaveLength(1);
    expect(await svc.advanceByFact(ask({ eventId: 'evt-02H' }), h.deps)).toEqual({ moved: ['owner-1'] });
  });

  it.each([
    ['no fact type', { detailType: 'resolve' }],
    ['no connector', { connector: '' }],
    ['a connector id that is not one', { connector: 'PagerDuty!' }],
    ['no event id', { eventId: '' }],
    ['an event id with a space', { eventId: 'evt 1' }],
    ['no conversation', { channelArn: '' }],
  ])('a request with %s moves nothing', async (_label, over) => {
    const h = harness([ownerTask()]);
    expect(await svc.advanceByFact(ask(over), h.deps)).toEqual({ failed: true });
    expect(h.advanced).toEqual([]);
  });

  it('a conversation of another classification moves nothing', async () => {
    const h = harness([ownerTask()]);
    expect(await svc.advanceByFact(ask(), { ...h.deps, refuses: async () => true })).toEqual({ failed: true });
    expect(h.advanced).toEqual([]);
  });
});

describe('DENY: movedBy is declared narrowly', () => {
  const machine = DEFAULT_TASK_STATE_MACHINES.incident_ownership;
  const personErrors = () => [];

  it('accepts a fact type naming a state its machine has an edge to', () => {
    expect(movedByErrors({ [RESOLVE]: 'resolved' }, 'm', machine, false)).toEqual([]);
    expect(movedByTarget({ movedBy: { [RESOLVE]: 'resolved' } }, RESOLVE)).toBe('resolved');
    expect(movedByTarget({ movedBy: { [RESOLVE]: 'resolved' } }, ACK)).toBeUndefined();
    expect(movedByTarget({ movedBy: { [RESOLVE]: 'resolved' } }, 'toString')).toBeUndefined();
    expect(movedByTarget(undefined, RESOLVE)).toBeUndefined();
  });

  it.each([
    ['an empty declaration', {}, /1 to 4 connector fact types/],
    ['five types', Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((k) => [`pagerduty.incident.${k}`, 'resolved'])), /1 to 4 connector fact types/],
    ['a type that is not a fact type', { resolve: 'resolved' }, /not a connector fact type/],
    ['a state no edge reaches', { [RESOLVE]: 'escalated' }, /no state of the step's machine declares an edge to/],
    ['the initial state, which no edge reaches', { [RESOLVE]: 'nowhere' }, /no state of the step's machine declares an edge to/],
    ['a state name that is not one', { [RESOLVE]: 'Resolved!' }, /names a state of the step's machine/],
  ])('refuses %s', (_label, movedBy, message) => {
    expect(movedByErrors(movedBy, 'm', machine, false).join('\n')).toMatch(message);
  });

  it('refuses it on a request to another assistant\'s role, and as a field of a task step it is known', () => {
    expect(movedByErrors({ [RESOLVE]: 'resolved' }, 'm', machine, true).join('\n')).toMatch(/moved by that assistant/);
    const step = { machine: 'incident_ownership', by: { participantRole: 'lead' }, continue: 'alongside', movedBy: { [RESOLVE]: 'escalated' } };
    expect(taskStepErrors(step, 's', { types: ['ops'], personErrors }).join('\n')).toMatch(/no state of the step's machine declares an edge to/);
    const ok = { ...step, movedBy: { [RESOLVE]: 'resolved' } };
    expect(taskStepErrors(ok, 's', { types: ['ops'], personErrors }).join('\n')).not.toMatch(/movedBy/);
  });
});

describe('the router asks only for a confirmed fact at a connector\'s key, and the engine copies the declaration', () => {
  const src = join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router');

  it('the router names the connector and event id the receiver\'s record was read under, after the fact is confirmed', () => {
    const watch = readFileSync(join(src, 'watch-events.ts'), 'utf8');
    expect(watch).toMatch(/if \(confirmed && key && isConnectorWatchKind\(binding\.kind\)\) \{[\s\S]{0,900}\(deps\.moveByFact \?\? advanceByFact\)\(\{ channelArn, detailType, connector: confirmed\.connector, eventId: confirmed\.eventId \}\);/);
    expect(watch.match(/advanceByFact\)\(/g)).toHaveLength(1);
    expect(watch).toMatch(/return \{ fact: \{ record, connector: claim\.connectorId, eventId: claim\.eventId, at:/);
  });

  it('the engine copies the step\'s declaration onto the task\'s row, and the service reads it only from there', () => {
    const engine = readFileSync(join(src, 'workflow-engine.ts'), 'utf8');
    expect(engine).toContain('...(def.movedBy && Object.keys(def.movedBy).length ? { movedBy: { ...def.movedBy } } : {}),');
    const service = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'task-service.ts'), 'utf8');
    const fn = service.slice(service.indexOf('export async function advanceByFact('), service.indexOf('export async function openTasksOpenedFrom('));
    expect(fn).toContain('const target = movedByTarget(task.workflowRun, detailType);');
    expect(fn).toContain("by: 'system', machines,");
    expect(fn).toContain('(deps.advance ?? advanceTask)(');
  });
});
