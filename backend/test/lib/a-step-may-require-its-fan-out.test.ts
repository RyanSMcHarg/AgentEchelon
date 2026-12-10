/**
 * A STEP MAY REQUIRE ITS FAN-OUT (ADR-064 decision 3, DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5).
 *
 * `requiresTool: ['delegate_subtasks']` holds a step as any required tool does, by the same record (`tool:<name>:<entry>` on
 * the task's `actionRuns`) and the same refusal (`required_tool_not_run`):
 *  - a machine may declare it without listing the delegate tool in the step's `tools`, which the version's `delegation` offers;
 *  - a turn that answered without fanning out cannot leave the step, by `advance_task_state` or by the step's declared move;
 *  - a fan-out dispatched from the step is recorded, and its settle takes the declared move once the collated answer posted;
 *  - a turn whose fan-out was withheld (a private exchange) holds the task in the step, records the held move as a declared
 *    rule's refusal, and says in the assistant's own words that the step is not done.
 */
const mockStore = new Map<string, Record<string, unknown>>();
const mockAdvance = jest.fn();
jest.mock('../../lambda/src/lib/task-store', () => ({
  ...jest.requireActual('../../lambda/src/lib/task-store'),
  getTask: async (taskId: string) => (mockStore.has(taskId) ? { ...mockStore.get(taskId) } : null),
  advanceTaskStateTo: async (args: { task: { taskId: string; taskState: string }; toState: string }) => {
    mockAdvance(args);
    const row = mockStore.get(args.task.taskId);
    if (!row || row.taskState !== args.task.taskState) return { ok: false, error: 'conflict' };
    row.taskState = args.toState;
    return { ok: true };
  },
}));

import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { takeDeclaredAutoMove } from '../../lambda/src/lib/declared-move';
import { takeTaskOutcome } from '../../lambda/src/lib/fan-out-settle';
import { recordToolRun } from '../../lambda/src/lib/task-store';
import { DEFAULT_TASK_STATE_MACHINES, validateTaskStateMachine, TaskMachineValidationError, type TaskStateMachine } from '../../lambda/src/lib/task-state-machines';
import { requiredToolsNotRun, type Task } from '../../lambda/src/lib/task-tracking';
import { stepActionStep } from '../../lambda/src/lib/state-actions';
import { noticeLine, DEFAULT_NOTICE_COPY } from '../../lambda/src/lib/assistant-notice';
import { requiredFanOutErrors, DELEGATE_SUBTASKS_TOOL_NAME } from '../../lambda/src/lib/fan-out-delegation';
import type { FanOutRecord } from '../../lambda/src/lib/fan-out-state';
import { recordRequiredToolRun, stepEntryOfTurn } from '../../lambda/src/lib/async-processor-core';
import { machinesOfTask } from '../../lambda/src/lib/version-machines';
import { requiredToolErrorDetails } from '../../lambda/src/lib/profile-lifecycle';
import { REQUIRED_FAN_OUT_NOTICE_SECONDS, stepHeldBy, tellRequiredFanOutUndeclared } from '../../lambda/src/lib/required-fan-out-hold';

const FIRST_LOOK = { incident_first_look: DEFAULT_TASK_STATE_MACHINES.incident_first_look };
const BOT = 'arn:aws:chime:us-east-1:1:app-instance/a/bot/ops';

/** The first look's task, on `reading_health`, entered once. */
function firstLookTask(): Task {
  const row = {
    taskId: 't1', channelArn: 'arn:ch/1', taskType: 'incident_first_look', taskState: 'reading_health', status: 'in_progress',
    stateHistory: [{ from: null, to: 'reading_health', at: '2026-12-03T00:00:00Z', by: 'system' }],
  } as unknown as Task;
  mockStore.set('t1', row as unknown as Record<string, unknown>);
  return { ...row } as Task;
}

beforeEach(() => {
  mockStore.clear();
  mockAdvance.mockClear();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('a machine may require the fan-out of a step', () => {
  const machine = (reading: Record<string, unknown>): TaskStateMachine => ({
    initial: 'reading',
    states: {
      reading: { transitions: ['done'], auto: 'done', tools: ['read_deployment_health'], ...reading },
      done: { transitions: [], terminal: 'success' },
    },
  } as TaskStateMachine);

  it('declares delegate_subtasks as required without listing it in the step\'s tools, which the version\'s delegation offers', () => {
    expect(() => validateTaskStateMachine('m', machine({ requiresTool: [DELEGATE_SUBTASKS_TOOL_NAME] }))).not.toThrow();
    expect(DEFAULT_TASK_STATE_MACHINES.incident_first_look.states.reading_health.requiresTool).toEqual([DELEGATE_SUBTASKS_TOOL_NAME]);
    expect(() => validateTaskStateMachine('incident_first_look', DEFAULT_TASK_STATE_MACHINES.incident_first_look)).not.toThrow();
  });

  it('DENY: the rest of the list is held as before: an unregistered tool, a tool the step does not offer, and a name twice', () => {
    expect(() => validateTaskStateMachine('m', machine({ requiresTool: ['not_a_tool'] }))).toThrow(/not a registered tool/);
    expect(() => validateTaskStateMachine('m', machine({ requiresTool: ['load_company_context'] }))).toThrow(/does not offer/);
    expect(() => validateTaskStateMachine('m', machine({ requiresTool: [DELEGATE_SUBTASKS_TOOL_NAME, DELEGATE_SUBTASKS_TOOL_NAME] })))
      .toThrow(TaskMachineValidationError);
  });
});

describe('a step that requires its fan-out is left only once the fan-out ran', () => {
  it('DENY: a turn that answered without fanning out does not take the declared move; the task stays in the step', async () => {
    const task = firstLookTask();
    const out = await takeDeclaredAutoMove({ task, machines: FIRST_LOOK, botArn: BOT, answered: true });
    expect(out).toEqual({ to: 'findings_shared', ok: false, refusal: 'required_tool_not_run', state: 'reading_health', notRun: [DELEGATE_SUBTASKS_TOOL_NAME] });
    expect(mockAdvance).not.toHaveBeenCalled();
    expect(mockStore.get('t1')?.taskState).toBe('reading_health');
  });

  it('a fan-out recorded in the step since it was entered lets the declared move be taken', async () => {
    const task = firstLookTask();
    await recordToolRun(task, 'reading_health', DELEGATE_SUBTASKS_TOOL_NAME);
    expect(requiredToolsNotRun(task, 'reading_health', [DELEGATE_SUBTASKS_TOOL_NAME])).toEqual([]);
    expect(await takeDeclaredAutoMove({ task, machines: FIRST_LOOK, botArn: BOT, answered: true })).toEqual({ to: 'findings_shared', ok: true });
    expect(mockStore.get('t1')?.taskState).toBe('findings_shared');
  });

  it('DENY: a fan-out recorded on an earlier entry of the step does not count for this one', async () => {
    const task = firstLookTask();
    await recordToolRun(task, 'reading_health', DELEGATE_SUBTASKS_TOOL_NAME);
    // The task left and came back for another read: a new entry, with no fan-out of its own yet.
    task.stateHistory = [...(task.stateHistory ?? []),
      { from: 'reading_health', to: 'findings_shared', at: '2026-12-03T00:01:00Z', by: 'system' },
      { from: 'findings_shared', to: 'reading_health', at: '2026-12-03T00:02:00Z', by: 'assistant' },
    ] as Task['stateHistory'];
    expect(requiredToolsNotRun(task, 'reading_health', [DELEGATE_SUBTASKS_TOOL_NAME])).toEqual([DELEGATE_SUBTASKS_TOOL_NAME]);
    expect((await takeDeclaredAutoMove({ task, machines: FIRST_LOOK, botArn: BOT, answered: true })).refusal).toBe('required_tool_not_run');
  });
});

describe('a required tool is recorded against the machine the declared move checks it against', () => {
  // THE TURN'S MACHINES: the first look without its requirement. The task's own row carries the machine it started on, which requires it.
  const TURN = { incident_first_look: { ...FIRST_LOOK.incident_first_look, states: { ...FIRST_LOOK.incident_first_look.states, reading_health: { ...FIRST_LOOK.incident_first_look.states.reading_health, requiresTool: undefined } } } };

  it('a tool only the task\'s own machine requires is recorded, so the declared move it holds can be taken', async () => {
    const task = { ...firstLookTask(), originMachine: FIRST_LOOK.incident_first_look } as Task;
    const record = jest.fn(recordToolRun);
    await recordRequiredToolRun({ task, machines: TURN } as never, DELEGATE_SUBTASKS_TOOL_NAME, record);
    expect(record).toHaveBeenCalledWith(task, 'reading_health', DELEGATE_SUBTASKS_TOOL_NAME);
    expect(await takeDeclaredAutoMove({ task, machines: machinesOfTask(task, TURN as never), botArn: BOT, answered: true })).toEqual({ to: 'findings_shared', ok: true });
  });

  it('DENY: a tool no machine of the task requires is never recorded', async () => {
    const task = firstLookTask();
    const record = jest.fn(recordToolRun);
    await recordRequiredToolRun({ task, machines: TURN } as never, DELEGATE_SUBTASKS_TOOL_NAME, record);
    await recordRequiredToolRun({ task, machines: FIRST_LOOK } as never, 'read_deployment_health', record);
    expect(record).not.toHaveBeenCalled();
  });
});

describe('the collated answer of a required fan-out moves the step on', () => {
  /** A FanOut table holding one record, whose `taskSettledAt` claim is a conditional write. */
  function table(record: Partial<FanOutRecord>) {
    const item: Record<string, unknown> = { fanOutId: 'corr-1', channelArn: 'arn:ch/1', botArn: BOT, classification: 'premium', assistant: 'ops-premium', ...record };
    const send = jest.fn(async (cmd: { input: Record<string, any> }) => {
      if (cmd.input.UpdateExpression === 'SET #t = :now') {
        if (item.taskSettledAt !== undefined) throw new ConditionalCheckFailedException({ message: 'no', $metadata: {} });
        item.taskSettledAt = cmd.input.ExpressionAttributeValues[':now'];
        return {};
      }
      return { Item: { ...item } };
    });
    return { doc: { send }, item: item as unknown as FanOutRecord };
  }
  const STEP = { taskId: 't1', taskType: 'incident_first_look', state: 'reading_health' };

  it('a completed fan-out of the step records it and takes the declared move to findings_shared', async () => {
    firstLookTask();
    const { doc, item } = table({ state: 'COMPLETED', task: STEP });
    const record = jest.fn(recordToolRun);
    expect(await takeTaskOutcome(item, doc, 't', { machines: async () => FIRST_LOOK, record })).toBe('moved');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({ taskId: 't1' }), 'reading_health', DELEGATE_SUBTASKS_TOOL_NAME);
    expect(mockStore.get('t1')?.taskState).toBe('findings_shared');
  });

  it('a fan-out the handoff already recorded on this entry is not written again, and the move is taken', async () => {
    const row = firstLookTask();
    mockStore.set('t1', { ...row, actionRuns: ['tool:delegate_subtasks:reading_health#1'] } as unknown as Record<string, unknown>);
    const { doc, item } = table({ state: 'COMPLETED', task: { ...STEP, entry: 1 } });
    const record = jest.fn(recordToolRun);
    expect(await takeTaskOutcome(item, doc, 't', { machines: async () => FIRST_LOOK, record })).toBe('moved');
    expect(record).not.toHaveBeenCalled();
    expect(mockStore.get('t1')?.taskState).toBe('findings_shared');
  });

  it('DENY: a fan-out of an earlier entry of a step the task re-entered records nothing and moves nothing', async () => {
    const row = firstLookTask();
    // DISPATCHED FROM THE FIRST ENTRY; the task then rested on its findings and was asked for another read, a second entry.
    mockStore.set('t1', {
      ...row,
      stateHistory: [...(row.stateHistory ?? []),
        { from: 'reading_health', to: 'findings_shared', at: '2026-12-03T00:01:00Z', by: 'system' },
        { from: 'findings_shared', to: 'reading_health', at: '2026-12-03T00:02:00Z', by: 'tool' }],
    } as unknown as Record<string, unknown>);
    const { doc, item } = table({ state: 'COMPLETED', task: { ...STEP, entry: 1 } });
    const record = jest.fn(recordToolRun);
    const move = jest.fn(takeDeclaredAutoMove);
    expect(await takeTaskOutcome(item, doc, 't', { machines: async () => FIRST_LOOK, record, move })).toBe('step-left');
    expect(record).not.toHaveBeenCalled();
    expect(move).not.toHaveBeenCalled();
    expect(mockStore.get('t1')?.taskState).toBe('reading_health');
    // THE SECOND ENTRY'S OWN FAN-OUT is the one that moves it.
    const second = table({ fanOutId: 'corr-2', state: 'COMPLETED', task: { ...STEP, entry: 2 } } as Partial<FanOutRecord>);
    expect(await takeTaskOutcome(second.item, second.doc, 't', { machines: async () => FIRST_LOOK, record })).toBe('moved');
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('a turn carries the entry of the step it fanned out from, counting the moves it made into the step', () => {
    const task = firstLookTask();
    expect(stepEntryOfTurn({ task })).toBe(1);
    task.stateHistory = [...(task.stateHistory ?? []),
      { from: 'reading_health', to: 'findings_shared', at: 'a', by: 'system' },
      { from: 'findings_shared', to: 'reading_health', at: 'b', by: 'tool' }] as Task['stateHistory'];
    expect(stepEntryOfTurn({ task })).toBe(2);
    const core = require('fs').readFileSync(require('path').join(__dirname, '../../lambda/src/lib/async-processor-core.ts'), 'utf8') as string;
    // EVERY MOVE THE TURN TAKES appends to the in-memory log the entry is read from, and the dispatch carries it.
    expect(core).toContain("targetTask.stateHistory = [...(targetTask.stateHistory ?? []), { from: result.from, to: result.to, at: new Date().toISOString(), by: 'tool' }];");
    expect(core).toContain('entry: stepEntryOfTurn(taskContext),');
  });

  it('DENY: where the fan-out could not be recorded on the task, the move is held rather than taken unrecorded', async () => {
    firstLookTask();
    const { doc, item } = table({ state: 'COMPLETED', task: STEP });
    const record = jest.fn(async () => ({ claimed: false, key: 'k', reason: 'failed' as const }));
    expect(await takeTaskOutcome(item, doc, 't', { machines: async () => FIRST_LOOK, record })).toBe('not-moved');
    expect(mockAdvance).not.toHaveBeenCalled();
    expect(mockStore.get('t1')?.taskState).toBe('reading_health');
  });
});

describe('a turn whose fan-out was withheld holds the step and says so', () => {
  it('the held move is recorded as a declared rule\'s refusal among the turn\'s steps, and the answer says the step is not done', async () => {
    // A PRIVATE EXCHANGE IS NEVER FANNED OUT, so the turn answers in place with no fan-out recorded on the step.
    const task = firstLookTask();
    const held = await takeDeclaredAutoMove({ task, machines: FIRST_LOOK, botArn: BOT, answered: true });
    expect(held.refusal).toBe('required_tool_not_run');
    const step = stepActionStep({
      state: held.state ?? '', tool: 'advance_task_state', ok: false, errorClass: 'workflow_refusal', refusal: held.refusal,
      startedAt: 'a', endedAt: 'b',
    });
    expect(step).toMatchObject({
      stepLabel: 'platform-action:advance_task_state', modelId: 'platform', estCostUsd: 0,
      action: { state: 'reading_health', tool: 'advance_task_state', ok: false, errorClass: 'workflow_refusal', refusal: 'required_tool_not_run' },
    });
    // THE ASSISTANT'S OWN WORDS, from its message templates: the shipped line where the version writes none.
    expect(noticeLine(undefined, 'stepRequirementNotMet')).toBe(DEFAULT_NOTICE_COPY.stepRequirementNotMet);
    expect(DEFAULT_NOTICE_COPY.stepRequirementNotMet).toMatch(/not done/);
    expect(mockStore.get('t1')?.taskState).toBe('reading_health');
  });

  it('a duel side, a requester\'s turn and a turn with no answer take no move and raise no refusal', async () => {
    const task = firstLookTask();
    for (const extra of [{ battle: true }, { requesterTurn: true }, { answered: false }]) {
      expect(await takeDeclaredAutoMove({ task, machines: FIRST_LOOK, botArn: BOT, answered: true, ...extra })).toEqual({ ok: false });
    }
  });
});

describe('a step held because the active version declares no delegation is told as configuration, never as this turn', () => {
  const held = { to: 'findings_shared', ok: false, refusal: 'required_tool_not_run' as const, state: 'reading_health', notRun: [DELEGATE_SUBTASKS_TOOL_NAME] };

  it('the version declares no delegation for the intent: configuration; it declares one: this turn; a move not held: neither', () => {
    expect(stepHeldBy(held, false)).toBe('configuration');
    expect(stepHeldBy(held, true)).toBe('turn');
    expect(stepHeldBy({ ...held, notRun: ['read_deployment_health'] }, false)).toBe('turn');
    expect(stepHeldBy({ to: 'findings_shared', ok: true }, false)).toBeUndefined();
    expect(stepHeldBy({ ok: false }, false)).toBeUndefined();
  });

  it('each is said by its own template line, and the configuration\'s is not the one that asks the person to ask again', () => {
    expect(noticeLine(undefined, 'stepRequirementUnconfigured')).toBe(DEFAULT_NOTICE_COPY.stepRequirementUnconfigured);
    expect(DEFAULT_NOTICE_COPY.stepRequirementUnconfigured).not.toBe(DEFAULT_NOTICE_COPY.stepRequirementNotMet);
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../lambda/src/assistant-async-processor.ts'), 'utf8') as string;
    expect(src).toContain("const heldBy = stepHeldBy(declared, !!delegationFor(active.delegation, t?.taskType ?? ''));");
    expect(src).toContain("noticeLine(turnCopy, heldBy === 'configuration' ? 'stepRequirementUnconfigured' : 'stepRequirementNotMet')");
    expect(src).toMatch(/if \(heldBy === 'configuration'\) \{\s*await tellRequiredFanOutUndeclared\(/);
  });

  it('the operators are told once per version, naming the version, the workflow, the step and the fix', async () => {
    const claimed = new Set<string>();
    const claim = jest.fn(async (key: string) => (claimed.has(key) ? false : (claimed.add(key), true)));
    const post = jest.fn(async () => true);
    const input = { assistant: 'ops-premium', configId: 'cfg-7', version: 7, classification: 'premium', workflow: 'incident_first_look', step: 'reading_health' };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await tellRequiredFanOutUndeclared(input, { claim, post })).toBe(true);
    expect(await tellRequiredFanOutUndeclared(input, { claim, post })).toBe(false);
    expect(post).toHaveBeenCalledTimes(1);
    const notice = (post.mock.calls[0] as unknown as [{ messageType: string; content: string; subject: string; words: { name: string } }])[0];
    expect(notice.messageType).toBe('required-fan-out-undeclared');
    expect(notice.words.name).toBe('required-fan-out-undeclared');
    expect(notice.content).toContain('ops-premium');
    expect(notice.content).toContain('version 7');
    expect(notice.content).toContain('incident_first_look');
    expect(notice.content).toContain('reading_health');
    expect(notice.content).toMatch(/declares `delegation` for `incident_first_look`/);
    // ANOTHER VERSION is told of its own.
    expect(await tellRequiredFanOutUndeclared({ ...input, configId: 'cfg-8', version: 8 }, { claim, post })).toBe(true);
    expect(claim).toHaveBeenCalledWith(expect.stringContaining('cfg-7'), REQUIRED_FAN_OUT_NOTICE_SECONDS);
  });

  it('telling the operators never fails the turn', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const input = { assistant: 'ops-premium', configId: 'cfg-9', classification: 'premium', workflow: 'incident_first_look', step: 'reading_health' };
    await expect(tellRequiredFanOutUndeclared(input, { claim: async () => { throw new Error('down'); } })).resolves.toBe(false);
  });
});

describe('a version may require a fan-out only on an intent it delegates', () => {
  const block = { maxLeaves: 2, leafModelKey: 'haiku', leafTools: ['read_deployment_health'], briefing: 'b', nodeTimeoutMs: 60000, timeoutMs: 120000 };

  it('a version that delegates the intent passes', () => {
    expect(requiredFanOutErrors(FIRST_LOOK, ['incident_first_look'], { incident_first_look: block })).toEqual([]);
  });

  it('DENY: a version that runs the intent and declares no delegation for it is refused, naming the workflow and the step', () => {
    for (const delegation of [undefined, {}, { another_intent: block }]) {
      expect(requiredFanOutErrors(FIRST_LOOK, ['incident_first_look'], delegation)).toEqual([{
        workflow: 'incident_first_look', state: 'reading_health', message: expect.stringMatching(/requires a fan-out .* declares no delegation for `incident_first_look`/),
      }]);
    }
  });

  describe('a read the check needs that fails refuses validate and activate, retryably, and never passes', () => {
    const throttled = () => Object.assign(new Error('slow down'), { name: 'ThrottlingException' });
    const notFound = () => Object.assign(new Error('none'), { name: 'ParameterNotFound' });
    /** An SSM client whose nth GetParameter answers as given. */
    const ssmAnswering = (...answers: Array<() => unknown>) => {
      let n = 0;
      return { send: jest.fn(async () => { const a = answers[Math.min(n++, answers.length - 1)](); if (a instanceof Error) throw a; return a; }) } as never;
    };

    it('DENY: the classification\'s machines unreadable', async () => {
      const errs = await requiredToolErrorDetails({}, ssmAnswering(throttled), '/ae', 'ops-premium');
      expect(errs).toEqual([expect.objectContaining({ code: 'required_tools_unreadable', path: 'workflows', message: expect.stringMatching(/ThrottlingException.*try again$/) })]);
    });

    it('DENY: the machines read, the intents unreadable', async () => {
      const errs = await requiredToolErrorDetails({}, ssmAnswering(notFound, throttled), '/ae', 'ops-premium');
      expect(errs).toEqual([expect.objectContaining({ code: 'required_tools_unreadable', message: expect.stringMatching(/intents .*ThrottlingException.*try again$/) })]);
    });

    it('an absent pack is the platform default, read and checked, never a refusal', async () => {
      const errs = await requiredToolErrorDetails({}, ssmAnswering(notFound), '/ae', 'ops-premium');
      expect(errs.map((e) => e.code)).not.toContain('required_tools_unreadable');
    });
  });

  it('a version that does not run the intent is not refused for a machine it never works', () => {
    expect(requiredFanOutErrors(FIRST_LOOK, ['support_request'], undefined)).toEqual([]);
  });
});
