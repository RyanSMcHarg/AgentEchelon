/**
 * A REOPENED TASK STARTS ITS OWN RUN, ONCE PER REOPEN (ADR-067 decision 2, WT104, WT111).
 *
 * What it proves: \`task-reopened\` is an event a version declares one workflow on, whose person is the task's requester;
 * each reopen is its own run, keyed by the task and which reopen it is; the task service names a move from an ending into
 * a state with a way on, and only that; the router runs the version's workflow on it, read back from the row, with the
 * task's visibility; and the continuation reads the reopened task's row.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { eventWorkflowErrors, EVENTS_NAMING_A_PERSON, EVENTS_SELECTING_THEIR_WORKFLOW, TASK_REOPENED, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { eventNaturalKey } from '../../lambda/src/lib/event-natural-key';
import { routerSource } from '../helpers/router-source';
import { reopenedTaskKeepSeconds, taskStepDeadline } from '../../lambda/src/lib/router/workflow-runs';

const APPROVE_AGAIN: EventWorkflow = {
  on: 'task-reopened',
  initial: 'tell',
  states: {
    tell: { send: { to: { people: 'event:person' }, template: 'workflow-step-withheld' }, onSuccess: 'done', onFailure: 'done' },
    done: { disposition: 'success' },
  },
} as EventWorkflow;

describe('task-reopened', () => {
  it('is an event a version declares one workflow on, naming the task\'s requester as its person', () => {
    expect(TASK_REOPENED).toBe('task-reopened');
    expect(EVENTS_SELECTING_THEIR_WORKFLOW).toContain('task-reopened');
    expect(EVENTS_NAMING_A_PERSON).toContain('task-reopened');
    expect(eventWorkflowErrors('again', APPROVE_AGAIN)).toEqual([]);
  });

  it('keys each reopen as its own run, and names none without the task and its count', () => {
    expect(eventNaturalKey('task-reopened', 'arn:ch', undefined, undefined, undefined, { taskId: 't1', n: 1 })).toBe('reopen-t1-1');
    expect(eventNaturalKey('task-reopened', 'arn:ch', undefined, undefined, undefined, { taskId: 't1', n: 2 })).toBe('reopen-t1-2');
    expect(eventNaturalKey('task-reopened', 'arn:ch')).toBeUndefined();
    expect(eventNaturalKey('task-reopened', 'arn:ch', undefined, undefined, undefined, { taskId: 't1', n: 0 })).toBeUndefined();
  });

  it('the task service names a move from an ending into a state with a way on, and the router runs it from the row', () => {
    const service = readFileSync(resolve(__dirname, '../../lambda/src/task-service.ts'), 'utf8');
    expect(service).toMatch(/const wasEnding = [\s\S]{0,200}const nowOpen = [\s\S]{0,120}if \(wasEnding && nowOpen\) \{\s*await nameTaskThroughRouter\(SERVICE_CLASSIFICATION, \{ kind: 'reopened'/);
    const router = routerSource();
    expect(router).toMatch(/if \(r\.kind === 'reopened'\) return handleTaskReopened\(task\);/);
    const fn = router.slice(router.indexOf('async function handleTaskReopened('), router.indexOf('async function handleRequestAwaitingRun('));
    expect(fn).toMatch(/declaredWorkflowOn\(served\?\.version\.eventWorkflows, 'task-reopened', task\.taskType\)/);
    expect(fn).toMatch(/privateRun: isPrivateVisibility\(task\.visibility\)/);
    expect(fn).toMatch(/reopened: \{ taskId: task\.taskId, n \}/);
    // Its continuation reads the reopened task's row, never the hand-back's word for who asked.
    expect(router).toMatch(/const taskEvent = wf\.on === 'task-reopened' \|\| wf\.on === TASK_PRESSED;/);
    expect(router).toMatch(/const reopenedTask = taskEvent && req\.reopened\?\.taskId \? await getTask\(req\.reopened\.taskId, channelArn\) : undefined;/);
  });
});

describe('a reopen supersedes the run that holds its task, and its run keeps the step\'s deadline', () => {
  const router = routerSource();
  const service = readFileSync(resolve(__dirname, '../../lambda/src/task-service.ts'), 'utf8');
  const tracking = readFileSync(resolve(__dirname, '../../lambda/src/lib/task-tracking.ts'), 'utf8');

  it('ends the run that holds the reopened task whichever step took it, so a second reopen leaves one review, not two', () => {
    const fn = router.slice(router.indexOf('async function handleTaskReopened('), router.indexOf('async function handleRequestAwaitingRun('));
    expect(fn).toMatch(/if \(from\?\.runKey\) \{\s+const ended = await claimEventStep\(\{ runKey: from\.runKey, channelArn: task\.channelArn, step: RUN_END_CLAIM, outcome: 'reopened' \}\)/);
    expect(fn).not.toMatch(/from\?\.endsRun && from\.runKey/);
    // THE REOPENED TASK ITSELF STAYS OPEN for the reopen's run to take; what that run went on alongside stays too.
    expect(fn).toContain('endRunTasks(task.channelArn, from.runKey, { keepAlongside: true, keepTaskId: task.taskId })');
    expect(service).toMatch(/if \(input\.keepTaskId && task\.taskId === input\.keepTaskId\) continue;/);
  });

  it('the task it takes is kept past the step\'s deadline, and its end and first reminder are scheduled, as an opened task\'s are', () => {
    const at = router.indexOf("if (def.takes === 'reopened') {");
    const branch = router.slice(at, router.indexOf('const machineDef = versionDeclaredMachines(', at));
    expect(branch).toContain('const keepSeconds = reopenedTaskKeepSeconds(kind, deadlineAt);');
    expect(branch).toContain('...(keepSeconds !== undefined ? { ttlSeconds: keepSeconds } : {}),');
    expect(branch).toMatch(/if \(taken\) \{\s+if \(deadlineAt !== undefined\) await scheduleTaskDeadline\(ctx\.channelArn, prior\.taskId, deadlineAt\);\s+if \(kind === 'remind' && dueAt !== undefined\) await scheduleTaskReminder\(ctx\.channelArn, prior\.taskId, 1, dueAt\);/);
    const take = tracking.slice(tracking.indexOf('export async function takeReopenedTask('), tracking.indexOf('export async function attachRequestRun('));
    expect(take).toContain("UpdateExpression: `SET workflowRun = :run, updatedAt = :now${ttlSeconds ? ', #ttl = :ttl' : ''}`,");
    expect(take).toContain('Math.min(Math.max(60, extra.ttlSeconds), 45 * 24 * 3600)');
  });

  it('a taken task with a timeout deadline is kept a week past it, read in the deadline\'s own seconds, so its row outlives the deadline', () => {
    const now = 1_800_000_000;
    const thirtyDays = 30 * 24 * 3600;
    const deadline = taskStepDeadline({ deadline: { kind: 'timeout', afterMinutes: 43200 } } as never, {}, now);
    if (deadline === 'unreadable') throw new Error('unreadable');
    expect(deadline.deadlineAt).toBe(now + thirtyDays);
    expect(reopenedTaskKeepSeconds('timeout', deadline.deadlineAt, now)).toBe(thirtyDays + 7 * 24 * 3600);
    expect(reopenedTaskKeepSeconds('timeout', now - 10, now)).toBe(60 + 7 * 24 * 3600);
    expect(reopenedTaskKeepSeconds('due', now + 60, now)).toBe(45 * 24 * 3600);
    expect(reopenedTaskKeepSeconds('timeout', undefined, now)).toBeUndefined();
  });
});

describe('a reopen is part of the process it reopens (SPEC-PROCESSES P15)', () => {
  it('its run carries the process of the run that held the task, read from that run\'s record, where the version serves it there', () => {
    const src = routerSource().replace(/\s+/g, ' ');
    expect(src).toContain('...(reopenedProcess(from?.process, served?.version.processes, declared.name) ? { process: reopenedProcess(from?.process, served?.version.processes, declared.name)! } : {}),');
  });

  it("its process says it reopens, and never names the hand-off that started the run it supersedes", async () => {
    const { reopenedProcess } = await import('../../lambda/src/lib/router/workflow-engine');
    const processes = { 'incident-response': { label: 'Incident response', workflows: ['incident-triage'], joins: ['incident-reopened'] } };
    const held = { id: 'a1b2c3d4e5f6', name: 'incident-response', received: 'intake.escalate' };
    const proc = reopenedProcess(held, processes as never, 'incident-reopened');
    expect(proc).toMatchObject({ id: 'a1b2c3d4e5f6', name: 'incident-response', reopen: true });
    expect(proc).not.toHaveProperty('received');
    expect(reopenedProcess(held, processes as never, 'unserved')).toBeUndefined();
  });

  it('a reopen run is still a reopen on every continuation, though the stored record never carries it', () => {
    const src = routerSource().replace(/\s+/g, ' ');
    expect(src).toContain("if (runProc) base.process = wf.on === 'task-reopened' ? { ...runProc, reopen: true } : runProc;");
  });

  it('its records and its run-end fact say it reopened the process, and a process read from a stored record never does', async () => {
    const { processRunOf } = await import('../../lambda/src/lib/analytics-metadata');
    const { processFactFields } = await import('../../lambda/src/lib/router/process-facts');
    const { runProcessOf } = await import('../../lambda/src/lib/event-workflow');
    const proc = { id: 'a1b2c3d4e5f6', name: 'incident-response', reopen: true as const };
    expect(processRunOf(proc)).toMatchObject({ processId: 'a1b2c3d4e5f6', reopen: true });
    expect(processFactFields(proc)).toMatchObject({ processId: 'a1b2c3d4e5f6', reopen: true });
    expect(processRunOf({ id: 'a1b2c3d4e5f6', name: 'incident-response' })).not.toHaveProperty('reopen');
    expect(runProcessOf({ ...proc })).not.toHaveProperty('reopen');
  });
});

describe('the run a reopen supersedes records its end', () => {
  it('as handed on to the reopen, with its process, so the process waits on the reopen alone', () => {
    const src = routerSource().replace(/\s+/g, ' ');
    expect(src).toContain("steps: [{ step: from.step, outcome: 'reopened' }], ...(from.origin ? { originConfigId: from.origin.configId } : {}), ...processFactFields(runProcessOf(from.process)),");
  });

  it('names the trigger its start named, a received hand-off included', () => {
    const src = routerSource().replace(/\s+/g, ' ');
    expect(src).toContain("trigger: runProcessOf(from.process)?.received ? `handoff:${runProcessOf(from.process)!.received}` : from.event, disposition: 'success',");
  });

  it("a task's settlement names the run's step that opened it", () => {
    const service = readFileSync(resolve(__dirname, '../../lambda/src/task-service.ts'), 'utf8');
    expect(service).toContain('...(task.workflowRun?.step ? { step: task.workflowRun.step } : {}),');
  });
});

describe('a continuation carries its values whole', () => {
  it('a value is held to the length a workflow value may have, never cut to 500 characters', () => {
    const src = readFileSync(resolve(__dirname, '../../lambda/src/lib/router/workflow-engine.ts'), 'utf8');
    expect(src).not.toMatch(/String\(v\)\.slice\(0, 500\)/);
    expect(src).toContain('const CONTINUED_VALUE_MAX = MAX_TEXT_VALUE;');
    expect(src.match(/String\(v\)\.slice\(0, CONTINUED_VALUE_MAX\)/g)).toHaveLength(2);
  });
});
