/**
 * A FAN-OUT MOVES THE TASK STEP IT ANSWERED, ONCE (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5).
 *
 * An incident's first look rests on `findings_shared` after it answers, whether Ops answered in one turn or a fan-out posted
 * the answer. The settle the coordinator asks the processor for takes the step's declared move with the turn's own function
 * (`takeDeclaredAutoMove`), claimed once on the fan-out record, so a settle delivered twice moves the task once. A recovered
 * fan-out takes the failed turn's path instead, and a plain turn's fan-out moves no task.
 */
const mockStore = new Map<string, Record<string, unknown>>();
const mockAdvance = jest.fn();
const mockUpdateStatus = jest.fn();
jest.mock('../../lambda/src/lib/task-store', () => ({
  ...jest.requireActual('../../lambda/src/lib/task-store'),
  getTask: async (taskId: string) => (mockStore.has(taskId) ? { ...mockStore.get(taskId) } : null),
  // THE STORE'S TRANSITION IS CONDITIONAL ON THE STATE IT LEAVES, as the task service's is.
  advanceTaskStateTo: async (args: { task: { taskId: string; taskState: string }; toState: string }) => {
    mockAdvance(args);
    const row = mockStore.get(args.task.taskId);
    if (!row || row.taskState !== args.task.taskState) return { ok: false, error: 'conflict' };
    row.taskState = args.toState;
    return { ok: true };
  },
  updateTaskStatus: (...args: unknown[]) => { mockUpdateStatus(...args); return Promise.resolve(); },
}));

import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { settleFanOutTurn, takeTaskOutcome } from '../../lambda/src/lib/fan-out-settle';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import type { FanOutRecord } from '../../lambda/src/lib/fan-out-state';

const FIRST_LOOK = { incident_first_look: DEFAULT_TASK_STATE_MACHINES.incident_first_look };
const machines = async () => FIRST_LOOK;
const conditionFailed = () => new ConditionalCheckFailedException({ message: 'no', $metadata: {} });

/** A FanOut table holding one record, whose `taskSettledAt` claim is a real conditional write. */
function table(record: Partial<FanOutRecord>) {
  const item: Record<string, unknown> = { fanOutId: 'corr-1', channelArn: 'arn:ch/1', botArn: 'arn:aws:chime:us-east-1:1:app-instance/a/bot/ops', classification: 'premium', assistant: 'ops-premium', ...record };
  const send = jest.fn(async (cmd: { input: Record<string, any> }) => {
    const input = cmd.input;
    if (input.UpdateExpression === 'SET #t = :now') {
      if (item.taskSettledAt !== undefined || !['COMPLETED', 'RECOVERED'].includes(item.state as string)) throw conditionFailed();
      item.taskSettledAt = input.ExpressionAttributeValues[':now'];
      return {};
    }
    return { Item: { ...item } };
  });
  return { doc: { send }, item };
}

const STEP = { taskId: 't1', taskType: 'incident_first_look', state: 'reading_health' };
const settleEvent = { fanOutSettle: { fanOutId: 'corr-1' }, correlationId: 'corr-1', channelArn: 'arn:ch/1', botArn: 'arn:aws:chime:us-east-1:1:app-instance/a/bot/ops' };

beforeEach(() => {
  mockStore.clear();
  mockAdvance.mockClear();
  mockUpdateStatus.mockClear();
  mockStore.set('t1', { taskId: 't1', channelArn: 'arn:ch/1', taskType: 'incident_first_look', taskState: 'reading_health', status: 'in_progress' });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});

describe('a fan-out moves the task step it answered, once', () => {
  it('a completed fan-out takes the step\'s declared move to findings_shared, before the lock is settled', async () => {
    const { doc } = table({ state: 'COMPLETED', task: STEP });
    const order: string[] = [];
    mockAdvance.mockImplementation(() => order.push('move'));
    const settle = jest.fn(async () => { order.push('settle'); });
    expect(await settleFanOutTurn(settleEvent, { doc, table: 't', settle, task: { machines } })).toBe('settled');
    expect(mockStore.get('t1')?.taskState).toBe('findings_shared');
    expect(mockAdvance).toHaveBeenCalledTimes(1);
    expect(mockAdvance.mock.calls[0][0]).toMatchObject({ toState: 'findings_shared', by: 'system', assistantId: 'ops' });
    expect(order).toEqual(['move', 'settle']);
  });

  it('a settle delivered twice moves the task once: the claim on the record is taken once', async () => {
    const { doc, item } = table({ state: 'COMPLETED', task: STEP });
    expect(await takeTaskOutcome(item as unknown as FanOutRecord, doc, 't', { machines })).toBe('moved');
    expect(await takeTaskOutcome(item as unknown as FanOutRecord, doc, 't', { machines })).toBe('already-taken');
    expect(mockAdvance).toHaveBeenCalledTimes(1);
    expect(mockStore.get('t1')?.taskState).toBe('findings_shared');
  });

  it('a recovered fan-out takes the failed turn\'s path and does not advance', async () => {
    const { doc, item } = table({ state: 'RECOVERED', task: STEP, recoveredBecause: 'timeout' });
    expect(await takeTaskOutcome(item as unknown as FanOutRecord, doc, 't', { machines })).toBe('failed');
    expect(mockAdvance).not.toHaveBeenCalled();
    expect(mockStore.get('t1')?.taskState).toBe('reading_health');
    expect(mockUpdateStatus).toHaveBeenCalledWith('t1', 'arn:ch/1', 'failed', undefined, 'the fan-out did not finish: timeout');
  });

  it('a plain turn\'s fan-out, with no task, takes no transition and claims nothing', async () => {
    const { doc } = table({ state: 'COMPLETED' });
    const settle = jest.fn(async () => undefined);
    expect(await settleFanOutTurn(settleEvent, { doc, table: 't', settle, task: { machines } })).toBe('settled');
    expect(mockAdvance).not.toHaveBeenCalled();
    expect(mockUpdateStatus).not.toHaveBeenCalled();
    expect(doc.send.mock.calls.every(([cmd]) => cmd.input.UpdateExpression === undefined)).toBe(true);
    expect(settle).toHaveBeenCalledTimes(1);
  });

  it('DENY: a task moved on since the fan-out delegated is left where a person put it', async () => {
    mockStore.get('t1')!.taskState = 'resolved';
    const { doc, item } = table({ state: 'COMPLETED', task: STEP });
    expect(await takeTaskOutcome(item as unknown as FanOutRecord, doc, 't', { machines })).toBe('step-left');
    expect(mockAdvance).not.toHaveBeenCalled();
  });

  it('DENY: a running fan-out moves nothing, and its settle is refused', async () => {
    const { doc, item } = table({ state: 'RUNNING', task: STEP });
    expect(await takeTaskOutcome(item as unknown as FanOutRecord, doc, 't', { machines })).toBe('none');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await settleFanOutTurn(settleEvent, { doc, table: 't', settle: jest.fn(), task: { machines } })).toBe('refused');
    expect(mockAdvance).not.toHaveBeenCalled();
  });
});
