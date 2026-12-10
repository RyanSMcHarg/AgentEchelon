/**
 * A REPLAYED VENDOR EVENT MOVES A RUN ONCE (ADR-069 decision 5; tenet D3).
 *
 * A run waits on a connector fact only where its version declares `wait: { event: '<vendor>.<event type>' }`. It holds on one record
 * of the conversation for that type; a fact the router confirmed against the receiver's record, reaching the conversation through
 * the key it watches, meets it there, and the run goes on through the continuation path every run takes, whose step claim takes
 * it once. What this proves, against the real held-run rendezvous over an in-memory record store:
 *
 *  - a fact that meets a held run moves it on `onSuccess`; delivered again, it moves it no further;
 *  - a fact that comes before the run reaches its wait is the record, and the run goes on when it gets there, once;
 *  - DENY: a fact of a type no wait of the version declares records nothing and moves nothing;
 *  - DENY: a held record of another conversation is never continued from this one;
 *  - the deadline, where declared, goes on as `timed-out`, its failure edge, and a fact that came first took the claim;
 *  - DENY: the wait is declared as one fact type with an optional deadline, and nothing else;
 *  - a task's declared edge (`movedBy`) is taken once for one vendor event: delivered again, before or after a reopen, it moves
 *    nothing further, against the real transition check (the edge's own deny cases are `a-fact-takes-only-an-edge-its-step-declares`).
 *  - a move that fails after its claim gives the claim back on its own holder and asks for the event again, and the redelivery
 *    moves it once; a claim that cannot be given back stays standing, so the move is never taken twice.
 */
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: class { send = jest.fn(); },
  ListTagsForResourceCommand: class { constructor(public input: any) {} },
}));
jest.mock('../../lambda/src/lib/default-agents', () => ({ liveAssistantsForClassification: jest.fn(async () => []) }));
import { readFileSync } from 'fs';
import { join } from 'path';
import { meetHeldRun, holdUntilEnded, factWaitId, type HeldRunRecords } from '../../lambda/src/lib/held-run';
import { meetFactWait } from '../../lambda/src/lib/router/workflow-engine';
import { WAIT_CAME, declaresEventWait, eventWorkflowErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { advanceTaskStateTo, type Task } from '../../lambda/src/lib/task-tracking';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const svc = require('../../lambda/src/task-service');

const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/inc-1';
const ACK = 'pagerduty.incident.acknowledge';

/** The held-run records as the task service keeps them: a record is claimed once, and read back as written. */
function store(): HeldRunRecords {
  const rows = new Map<string, Record<string, unknown>>();
  return {
    hold: async ({ waitId, channelArn, continuation }) => {
      const k = `${channelArn}#${waitId}`;
      if (rows.has(k)) return { claimed: false, reason: 'already_claimed' };
      rows.set(k, { ...continuation, channelArn });
      return { claimed: true };
    },
    read: async ({ waitId, channelArn }) => rows.get(`${channelArn}#${waitId}`) ?? null,
    // GIVEN BACK only while it still holds what was met, as the store's conditional delete does.
    releaseFact: async ({ waitId, channelArn, met }) => {
      const k = `${channelArn}#${waitId}`;
      const row = rows.get(k);
      const holds = row && (met === 'ended' ? typeof row.ended === 'string' : row.runKey === met.runKey && row.step === met.step);
      if (holds) rows.delete(k);
      return !!holds;
    },
  } as HeldRunRecords;
}

/** The continuation path's step claim: the first continuation of a step goes on, any later one is refused. */
function runner() {
  const claimed = new Set<string>();
  const moves: string[] = [];
  const go = jest.fn(async (c: { runKey: string; step: string; outcome: string }) => {
    const claim = `${c.runKey}#${c.step}`;
    if (claimed.has(claim)) return { ran: false, reason: 'already continued' };
    claimed.add(claim);
    moves.push(c.outcome);
    return { ran: true };
  });
  return { go, moves };
}

const continuation = { runKey: 'run-1', workflow: 'ops-room', step: 'acknowledged', event: 'conversation-opened', channelArn: ROOM, botArn: 'bot', values: {}, transitions: [] };

describe('a fact meets the run held on its type, once', () => {
  it('a fact that meets a held run moves it on; delivered again, it moves it no further', async () => {
    const records = store();
    const { go, moves } = runner();
    const meet = (r: HeldRunRecords, id: string, ch: string, e: string) => meetHeldRun(records, id, ch, e);
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ held: true });
    expect(await meetFactWait(ROOM, ACK, true, { meet, go: go as never })).toBe('moved');
    expect(await meetFactWait(ROOM, ACK, true, { meet, go: go as never })).toBe('already');
    expect(await meetFactWait(ROOM, ACK, true, { meet, go: go as never })).toBe('already');
    expect(moves).toEqual([WAIT_CAME]);
  });

  it('a fact that comes first is the record, and the run goes on when it reaches its wait, once', async () => {
    const records = store();
    const { go } = runner();
    const meet = (r: HeldRunRecords, id: string, ch: string, e: string) => meetHeldRun(records, id, ch, e);
    expect(await meetFactWait(ROOM, ACK, true, { meet, go: go as never })).toBe('recorded');
    expect(await meetFactWait(ROOM, ACK, true, { meet, go: go as never })).toBe('recorded');
    expect(go).not.toHaveBeenCalled();
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ came: WAIT_CAME });
  });

  it('DENY: a fact of a type no wait declares records nothing and moves nothing', async () => {
    const meet = jest.fn();
    const { go } = runner();
    expect(await meetFactWait(ROOM, 'pagerduty.incident.unacknowledge', false, { meet: meet as never, go: go as never })).toBe('undeclared');
    expect(await meetFactWait(ROOM, 'not a type', true, { meet: meet as never, go: go as never })).toBe('undeclared');
    expect(meet).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });

  it('DENY: a held record naming another conversation is never continued from this one', async () => {
    const { go } = runner();
    const meet = async () => ({ run: { ...continuation, channelArn: `${ROOM}-other` } });
    expect(await meetFactWait(ROOM, ACK, true, { meet: meet as never, go: go as never })).toBe('failed');
    expect(go).not.toHaveBeenCalled();
  });

  it('a second run waiting on the same type in the same conversation meets the next fact, never the one an earlier run took', async () => {
    const records = store();
    const { go, moves } = runner();
    const meet = (r: HeldRunRecords, id: string, ch: string, e: string) => meetHeldRun(records, id, ch, e);
    const deps = (eventId: string) => ({ meet, go: go as never, release: records.releaseFact, records, eventId });
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ held: true });
    expect(await meetFactWait(ROOM, ACK, true, deps('evt-1'))).toBe('moved');
    const second = { ...continuation, runKey: 'run-2' };
    // THE FIRST FACT IS SPENT: the second run waits rather than going on at once.
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, second)).toEqual({ held: true });
    expect(await meetFactWait(ROOM, ACK, true, deps('evt-2'))).toBe('moved');
    expect(moves).toEqual([WAIT_CAME, WAIT_CAME]);
    expect(go.mock.calls.map(([c]) => (c as { runKey: string }).runKey)).toEqual(['run-1', 'run-2']);
  });

  it('a fact that came first is consumed by the run it moves, so the next wait waits for the next fact', async () => {
    const records = store();
    const { go } = runner();
    const meet = (r: HeldRunRecords, id: string, ch: string, e: string) => meetHeldRun(records, id, ch, e);
    expect(await meetFactWait(ROOM, ACK, true, { meet, go: go as never, records, eventId: 'evt-1' })).toBe('recorded');
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ came: WAIT_CAME });
    expect(await records.releaseFact!({ waitId: factWaitId(ACK), channelArn: ROOM, met: 'ended' })).toBe(true);
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, { ...continuation, runKey: 'run-2' })).toEqual({ held: true });
    const engine = readFileSync(join(__dirname, '../../lambda/src/lib/router/workflow-engine.ts'), 'utf8');
    expect(engine).toContain("await HELD_RUN_RECORDS.releaseFact?.({ waitId, channelArn: ctx.channelArn, met: 'ended' })");
  });

  it('DENY: a vendor event redelivered after its record was given back moves nothing and records nothing', async () => {
    const records = store();
    const { go, moves } = runner();
    const meet = (r: HeldRunRecords, id: string, ch: string, e: string) => meetHeldRun(records, id, ch, e);
    const deps = { meet, go: go as never, release: records.releaseFact, records, eventId: 'evt-1' };
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ held: true });
    expect(await meetFactWait(ROOM, ACK, true, deps)).toBe('moved');
    expect(await meetFactWait(ROOM, ACK, true, deps)).toBe('already');
    // NO STALE ARRIVAL: the next run's wait holds, and is not met by the redelivery.
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, { ...continuation, runKey: 'run-2' })).toEqual({ held: true });
    expect(moves).toEqual([WAIT_CAME]);
    const watch = readFileSync(join(__dirname, '../../lambda/src/lib/router/watch-events.ts'), 'utf8');
    expect(watch).toContain('declaresEventWait(served?.version.eventWorkflows, detailType), { eventId: confirmed.eventId });');
  });

  it("DENY: a run never reads another run's held record as its own; its step fails rather than wait on nothing", async () => {
    const records = store();
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ held: true });
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, { ...continuation, runKey: 'run-2' })).toEqual({ failed: true });
    // ITS OWN REDELIVERY still reads as held.
    expect(await holdUntilEnded(records, factWaitId(ACK), ROOM, continuation)).toEqual({ held: true });
  });

  it("the task service gives back only a fact wait's record, through the router alias alone", () => {
    const service = readFileSync(join(__dirname, '../../lambda/src/task-service.ts'), 'utf8');
    expect(service).toContain("!input.waitId.startsWith(FACT_WAIT_PREFIX)");
    const callers = readFileSync(join(__dirname, '../../lambda/src/lib/task-service-callers.ts'), 'utf8');
    expect(callers).toContain("'readRunWait', 'releaseFactWait',");
  });

  it('each fact type has its own record in each conversation', () => {
    expect(factWaitId(ACK)).not.toBe(factWaitId('pagerduty.incident.resolve'));
    expect(factWaitId(ACK)).toMatch(/^wait-fact-[a-f0-9]{12}$/);
  });
});

describe('only a declared wait is met, and its deadline is its failure edge', () => {
  const wf = (wait: unknown): EventWorkflow => ({
    on: 'event-received', types: ['ops'], initial: 'ack',
    states: { ack: { wait, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
  } as unknown as EventWorkflow);

  it('a version declares the type it waits on, and only that type is met', () => {
    expect(eventWorkflowErrors('t', wf({ event: ACK }))).toEqual([]);
    expect(eventWorkflowErrors('t', wf({ event: ACK, minutes: 30 }))).toEqual([]);
    expect(declaresEventWait({ t: wf({ event: ACK }) }, ACK)).toBe(true);
    expect(declaresEventWait({ t: wf({ event: ACK }) }, 'pagerduty.incident.unacknowledge')).toBe(false);
    expect(declaresEventWait(undefined, ACK)).toBe(false);
  });

  it('DENY: a wait names one fact type with an optional deadline, and nothing else', () => {
    expect(eventWorkflowErrors('t', wf({ event: 'acknowledge' })).join('\n')).toMatch(/wait is \{ event, minutes\? \}/);
    expect(eventWorkflowErrors('t', wf({ event: ACK, child: 'ended' })).join('\n')).toMatch(/wait is \{ child/);
    expect(eventWorkflowErrors('t', wf({ event: ACK, minutes: 0 })).join('\n')).toMatch(/wait\.minutes is its deadline/);
  });

  it('the router meets a fact only once it is confirmed and found through a connector key, and a deadline goes on as timed out', () => {
    const src = join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router');
    const watch = readFileSync(join(src, 'watch-events.ts'), 'utf8');
    expect(watch).toMatch(/if \(confirmed && key && isConnectorWatchKind\(binding\.kind\)\) \{\n\s+const moved = await \(deps\.meetFact \?\? meetFactWait\)\(channelArn, detailType, declaresEventWait\(served\?\.version\.eventWorkflows, detailType\), \{ eventId: confirmed\.eventId \}\);/);
    const deadlines = readFileSync(join(src, 'deadlines.ts'), 'utf8');
    expect(deadlines).toMatch(/firing\.taskId\.startsWith\(FACT_WAIT_PREFIX\)\) return handleEventContinuation\(\{ \.\.\.\(held as unknown as EventContinuation\), outcome: 'timed-out' \}\)/);
  });
});


describe('a declared edge is taken once for one vendor event', () => {
  const RESOLVE = 'pagerduty.incident.resolve';
  it('delivered twice, or again after a reopen, the same event moves the task once', async () => {
    const task = {
      taskId: 'owner-1', channelArn: ROOM, status: 'in_progress', taskType: 'incident_ownership', taskState: 'open', stateHistory: [],
      workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'lead-task', event: 'conversation-opened', botArn: 'bot', movedBy: { [RESOLVE]: 'resolved' } },
    } as unknown as Task;
    const claims = new Set<string>();
    const moves: string[] = [];
    const deps = {
      refuses: async () => false, open: async () => [task], settle: async () => true, status: async () => undefined,
      claim: async (i: { runKey: string; step: string }) => {
        const k = `${i.runKey}#${i.step}`;
        if (claims.has(k)) return { claimed: false };
        claims.add(k);
        return { claimed: true };
      },
      advance: async (i: { toState: string; by?: 'system'; machines?: never }) => {
        const out = await advanceTaskStateTo({ task, toState: i.toState, by: i.by, machines: i.machines });
        if (out.ok) { task.taskState = out.to; moves.push(out.to); }
        return out;
      },
    };
    const fact = { channelArn: ROOM, detailType: RESOLVE, connector: 'pagerduty', eventId: 'evt-1' };
    expect(await svc.advanceByFact(fact, deps)).toEqual({ moved: ['owner-1'] });
    expect(await svc.advanceByFact(fact, deps)).toEqual({ moved: [] });
    task.taskState = 'open';
    expect(await svc.advanceByFact(fact, deps)).toEqual({ moved: [] });
    expect(moves).toEqual(['resolved']);
  });
});

describe('a move that fails after its claim is taken by the redelivery, once', () => {
  const RESOLVE = 'pagerduty.incident.resolve';
  const owner = () => ({
    taskId: 'owner-2', channelArn: ROOM, status: 'in_progress', taskType: 'incident_ownership', taskState: 'open', stateHistory: [],
    workflowRun: { runKey: 'run-2', workflow: 'ops-room', step: 'lead-task', event: 'conversation-opened', botArn: 'bot', movedBy: { [RESOLVE]: 'resolved' } },
  } as unknown as Task);

  /** The held claims as the store keeps them: a step is claimed once, with a holder; it is given back only on that holder. */
  function heldClaims() {
    const rows = new Map<string, string>();
    let n = 0;
    return {
      rows,
      claim: async (i: { runKey: string; step: string }) => {
        const k = `${i.runKey}#${i.step}`;
        if (rows.has(k)) return { claimed: false, reason: 'already_claimed' as const };
        const holder = `h-${++n}`;
        rows.set(k, holder);
        return { claimed: true, holder };
      },
      release: async (i: { runKey: string; step: string; holder: string }) => {
        const k = `${i.runKey}#${i.step}`;
        if (rows.get(k) !== i.holder) return false;
        rows.delete(k);
        return true;
      },
    };
  }

  function mover(task: Task, failures: Array<'throw' | 'persist_failed'>) {
    const moves: string[] = [];
    const advance = async (i: { toState: string; by?: 'system'; machines?: never }) => {
      const next = failures.shift();
      if (next === 'throw') throw Object.assign(new Error('store'), { name: 'ProvisionedThroughputExceededException' });
      if (next === 'persist_failed') return { ok: false, error: 'persist_failed' };
      const out = await advanceTaskStateTo({ task, toState: i.toState, by: i.by, machines: i.machines });
      if (out.ok) { task.taskState = out.to; moves.push(out.to); }
      return out;
    };
    return { advance, moves };
  }

  const fact = { channelArn: ROOM, detailType: RESOLVE, connector: 'pagerduty', eventId: 'evt-2' };

  it.each(['throw', 'persist_failed'] as const)('an advance that fails (%s) after the claim answers failed, gives the claim back, and the redelivery moves it once', async (how) => {
    const task = owner();
    const claims = heldClaims();
    const { advance, moves } = mover(task, [how]);
    const deps = { refuses: async () => false, open: async () => [task], settle: async () => true, status: async () => undefined, claim: claims.claim, release: claims.release, advance };
    expect(await svc.advanceByFact(fact, deps)).toEqual({ failed: true });
    expect(claims.rows.size).toBe(0);
    expect(moves).toEqual([]);
    expect(await svc.advanceByFact(fact, deps)).toEqual({ moved: ['owner-2'] });
    expect(await svc.advanceByFact(fact, deps)).toEqual({ moved: [] });
    expect(moves).toEqual(['resolved']);
  });

  it('DENY: a claim that cannot be given back stays standing, so the move is never taken twice', async () => {
    const task = owner();
    const claims = heldClaims();
    const { advance, moves } = mover(task, ['persist_failed']);
    const deps = { refuses: async () => false, open: async () => [task], settle: async () => true, status: async () => undefined, claim: claims.claim, release: async () => false, advance };
    expect(await svc.advanceByFact(fact, deps)).toEqual({ failed: true });
    expect(await svc.advanceByFact(fact, deps)).toEqual({ moved: [] });
    expect(moves).toEqual([]);
  });

  it('DENY: a claim another delivery holds is never given back by this one', async () => {
    const claims = heldClaims();
    const first = await claims.claim({ runKey: 'fact-move#owner-2', step: 'pagerduty#evt-2' });
    expect(await claims.release({ runKey: 'fact-move#owner-2', step: 'pagerduty#evt-2', holder: 'someone-else' })).toBe(false);
    expect(claims.rows.get('fact-move#owner-2#pagerduty#evt-2')).toBe((first as { holder: string }).holder);
  });

  it('the store gives a held claim back only on its own holder, and a claim that could not be written asks for the event again', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { claimHeldStep, releaseHeldStep } = require('../../lambda/src/lib/event-run-store');
    const sent: any[] = [];
    const deps = { table: 'tasks', send: async (c: any) => { sent.push(c.input); return {}; } };
    const claim = await claimHeldStep({ runKey: 'fact-move#t', channelArn: ROOM, step: 'pagerduty#e', outcome: 'resolved' }, deps);
    expect(claim.claimed).toBe(true);
    expect(sent[0].Item.holder).toBe(claim.holder);
    expect(sent[0].ConditionExpression).toBe('attribute_not_exists(taskId)');
    expect(await releaseHeldStep({ runKey: 'fact-move#t', channelArn: ROOM, step: 'pagerduty#e', holder: claim.holder }, deps)).toBe(true);
    expect(sent[1].ConditionExpression).toBe('#holder = :holder');
    expect(sent[1].ExpressionAttributeValues[':holder']).toBe(claim.holder);
    expect(sent[1].Key).toEqual({ taskId: 'event-run#fact-move#t#step#pagerduty#e', channelArn: ROOM });
    const refused = { table: 'tasks', send: async () => { throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }); } };
    expect(await releaseHeldStep({ runKey: 'fact-move#t', channelArn: ROOM, step: 'pagerduty#e', holder: 'other' }, refused)).toBe(false);
    const broken = { table: 'tasks', send: async () => { throw Object.assign(new Error('x'), { name: 'InternalServerError' }); } };
    const task = owner();
    const r = await svc.advanceByFact(fact, {
      refuses: async () => false, open: async () => [task], settle: async () => true, status: async () => undefined,
      claim: (i: any) => claimHeldStep(i, broken), release: async () => true, advance: async () => { throw new Error('never'); },
    });
    expect(r).toEqual({ failed: true });
  });
});
