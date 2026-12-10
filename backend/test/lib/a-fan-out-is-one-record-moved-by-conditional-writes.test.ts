/**
 * A FAN-OUT IS ONE RECORD, MOVED ONLY BY CONDITIONAL WRITES (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.1 and 6.4).
 *
 * The processor's half: a duplicate dispatch of a turn starts nothing, the coordinator is started once by an Event
 * invoke, and a turn with nowhere to answer is refused rather than handed off. The state machine: RUNNING, COLLATING,
 * COMPLETED, RECOVERED, each transition conditional on the state it leaves, a terminal state never left. The settle: only
 * a finished fan-out of the same conversation releases its lock, by the path every turn's lock is settled.
 */
import { ConditionalCheckFailedException } from '@aws-sdk/client-dynamodb';
import { beginFanOut, moveFanOut, FAN_OUT_TRANSITIONS, isTerminalFanOutState, type FanOutDispatch } from '../../lambda/src/lib/fan-out-state';
import { fanOutDelegationFor, type FanOutTurn } from '../../lambda/src/lib/fan-out-dispatch';
import { settleFanOutTurn } from '../../lambda/src/lib/fan-out-settle';
import type { DelegationBlock } from '../../lambda/src/lib/fan-out-delegation';

const BLOCK: DelegationBlock = { maxLeaves: 3, leafModelKey: 'haiku', leafTools: ['read_deployment_health'], briefing: 'b', nodeTimeoutMs: 60_000, timeoutMs: 120_000 };
const TURN: FanOutTurn = {
  correlationId: 'corr-1', classification: 'premium', channelArn: 'arn:ch/1', botArn: 'arn:bot/ops', assistant: 'ops-premium', intent: 'incident',
  version: { modelKey: 'sonnet', models: { default: 'sonnet', classifier: 'haiku' } },
};
const ENV = { FAN_OUT_TABLE: 'fan-out', DEPLOYMENT_FUNCTION_PREFIX: 'AgentEchelon', CLASSIFICATION: 'premium', AWS_REGION: 'us-east-1' } as NodeJS.ProcessEnv;
const conditionFailed = () => new ConditionalCheckFailedException({ message: 'no', $metadata: {} });
const usage = { model: 'us.sonnet', inputTokens: 100, outputTokens: 10, modelMs: 900, toolMs: 0 };
const input = { purpose: 'first look', subtasks: [{ key: 'metrics', task: 'read metrics' }] };

describe('the processor\'s hand-off', () => {
  it('is offered only for a block whose leaf model the version answers on, where the stack runs a coordinator', () => {
    const deps = { doc: { send: jest.fn() }, lambda: { send: jest.fn() }, placeholder: async () => 'm-1', env: ENV };
    expect(fanOutDelegationFor(TURN, undefined, deps)).toBeUndefined();
    expect(fanOutDelegationFor(TURN, BLOCK, { ...deps, env: {} as NodeJS.ProcessEnv })).toBeUndefined();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(fanOutDelegationFor(TURN, { ...BLOCK, leafModelKey: 'opus' }, deps)).toBeUndefined();
    expect(fanOutDelegationFor(TURN, BLOCK, deps)?.block).toBe(BLOCK);
  });

  it('records the fan-out with a conditional put keyed by the turn, then starts the coordinator once by an Event invoke', async () => {
    const doc = { send: jest.fn().mockResolvedValue({}) };
    const lambda = { send: jest.fn().mockResolvedValue({}) };
    const d = fanOutDelegationFor(TURN, BLOCK, { doc, lambda, placeholder: async () => 'm-1', env: ENV, now: () => 1_000_000 })!;
    expect(await d.dispatch({ input, systemPrompt: 'You are Ops.', usage })).toEqual({ handedOff: 'corr-1' });
    const put = doc.send.mock.calls[0][0].input;
    expect(put.ConditionExpression).toBe('attribute_not_exists(fanOutId)');
    expect(put.Item).toMatchObject({ fanOutId: 'corr-1', state: 'RUNNING', placeholderMessageId: 'm-1', leafModelId: expect.stringContaining('haiku'), orchestrator: usage, collate: { systemPrompt: 'You are Ops.', modelId: 'us.sonnet' } });
    expect(put.Item.ttl).toBe(1000 + 24 * 3600);
    const invoke = lambda.send.mock.calls[0][0].input;
    expect(invoke).toMatchObject({ FunctionName: 'AgentEchelonAssistants-premium-FanOutCoordinator', InvocationType: 'Event' });
    expect(JSON.parse(Buffer.from(invoke.Payload).toString())).toEqual({ fanOutId: 'corr-1' });
  });

  it('a duplicate dispatch of the same turn starts nothing where a coordinator took the run, and the turn still hands off', async () => {
    const doc = { send: jest.fn(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'PutCommand') throw conditionFailed();
      return { Item: { fanOutId: 'corr-1', state: 'RUNNING', runClaimedAt: 5 } };
    }) };
    const lambda = { send: jest.fn() };
    const d = fanOutDelegationFor(TURN, BLOCK, { doc, lambda, placeholder: async () => 'm-1', env: ENV })!;
    expect(await d.dispatch({ input, systemPrompt: 's', usage })).toEqual({ handedOff: 'corr-1' });
    expect(lambda.send).not.toHaveBeenCalled();
  });

  it('an invoke that throws is never a hand-off, and the next dispatch of the turn starts the coordinator the first never did', async () => {
    let record: Record<string, unknown> | undefined;
    const doc = { send: jest.fn(async (cmd: { constructor: { name: string }; input: any }) => {
      if (cmd.constructor.name === 'PutCommand') {
        if (record) throw conditionFailed();
        record = cmd.input.Item;
        return {};
      }
      return { Item: record };
    }) };
    const lambda = { send: jest.fn().mockRejectedValueOnce(new Error('TooManyRequestsException')).mockResolvedValue({}) };
    const d = fanOutDelegationFor(TURN, BLOCK, { doc, lambda, placeholder: async () => 'm-1', env: ENV })!;
    await expect(d.dispatch({ input, systemPrompt: 's', usage })).rejects.toThrow('TooManyRequestsException');
    // THE RECORD IS RUNNING AND UNCLAIMED: the retried dispatch invokes the coordinator, and only then hands off.
    expect(await d.dispatch({ input, systemPrompt: 's', usage })).toEqual({ handedOff: 'corr-1' });
    expect(lambda.send).toHaveBeenCalledTimes(2);
    expect(lambda.send.mock.calls[1][0].input).toMatchObject({ FunctionName: 'AgentEchelonAssistants-premium-FanOutCoordinator', InvocationType: 'Event' });
  });

  it('a duplicate dispatch of a finished fan-out starts no coordinator', async () => {
    const doc = { send: jest.fn(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'PutCommand') throw conditionFailed();
      return { Item: { fanOutId: 'corr-1', state: 'COMPLETED', runClaimedAt: 5 } };
    }) };
    const lambda = { send: jest.fn() };
    const d = fanOutDelegationFor(TURN, BLOCK, { doc, lambda, placeholder: async () => 'm-1', env: ENV })!;
    await d.dispatch({ input, systemPrompt: 's', usage });
    expect(lambda.send).not.toHaveBeenCalled();
  });

  it('a turn with no placeholder is refused with a result the model reads, and records nothing', async () => {
    const doc = { send: jest.fn() };
    const d = fanOutDelegationFor(TURN, BLOCK, { doc, lambda: { send: jest.fn() }, placeholder: async () => null, env: ENV })!;
    expect(await d.dispatch({ input, systemPrompt: 's', usage })).toEqual({ refusal: expect.stringMatching(/cannot fan out/) });
    expect(doc.send).not.toHaveBeenCalled();
  });
});

describe('the state machine', () => {
  it('each transition is conditional on the state it leaves', async () => {
    const doc = { send: jest.fn().mockResolvedValue({}) };
    expect(await moveFanOut(doc, 't', 'f', 'COLLATING', { leaves: [{ key: 'a', status: 'completed' }] })).toBe(true);
    const u = doc.send.mock.calls[0][0].input;
    expect(u.ConditionExpression).toBe('attribute_exists(fanOutId) AND #s IN (:from0)');
    expect(u.ExpressionAttributeValues).toMatchObject({ ':to': 'COLLATING', ':from0': 'RUNNING', ':leaves': [{ key: 'a', status: 'completed' }] });
    expect(FAN_OUT_TRANSITIONS).toEqual({ COLLATING: ['RUNNING'], COMPLETED: ['COLLATING'], RECOVERED: ['RUNNING', 'COLLATING'] });
  });

  it('a move another writer already made answers false: two writers never both move one fan-out', async () => {
    const doc = { send: jest.fn().mockRejectedValue(conditionFailed()) };
    expect(await moveFanOut(doc, 't', 'f', 'RECOVERED')).toBe(false);
    expect(await beginFanOut(doc, 't', { fanOutId: 'f' } as FanOutDispatch)).toBe(false);
  });

  it('a terminal state is left by no transition', () => {
    for (const from of Object.values(FAN_OUT_TRANSITIONS)) {
      expect(from).not.toContain('COMPLETED');
      expect(from).not.toContain('RECOVERED');
    }
    expect(isTerminalFanOutState('COMPLETED')).toBe(true);
    expect(isTerminalFanOutState('RUNNING')).toBe(false);
  });
});

describe('the settle', () => {
  const record = (state: string, over: Record<string, unknown> = {}) => ({ send: jest.fn().mockResolvedValue({ Item: { fanOutId: 'corr-1', state, channelArn: 'arn:ch/1', botArn: 'arn:bot/ops', classification: 'premium', ...over } }) });
  const event = { fanOutSettle: { fanOutId: 'corr-1' }, correlationId: 'corr-1', channelArn: 'arn:ch/1', botArn: 'arn:bot/ops' };

  it('a finished fan-out\'s lock is settled by the path every turn\'s is', async () => {
    const settle = jest.fn().mockResolvedValue(undefined);
    expect(await settleFanOutTurn(event, { doc: record('COMPLETED'), table: 't', settle })).toBe('settled');
    expect(settle).toHaveBeenCalledWith({ admitted: true, redispatchedPass: false, channelArn: 'arn:ch/1', botArn: 'arn:bot/ops', correlationId: 'corr-1', classification: 'premium' });
  });

  it('DENY: a running fan-out, or one of another conversation, is never settled', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const settle = jest.fn();
    expect(await settleFanOutTurn(event, { doc: record('RUNNING'), table: 't', settle })).toBe('refused');
    expect(await settleFanOutTurn(event, { doc: record('COMPLETED', { channelArn: 'arn:ch/other' }), table: 't', settle })).toBe('refused');
    expect(await settleFanOutTurn({ ...event, correlationId: 'corr-2' }, { doc: record('COMPLETED'), table: 't', settle })).toBe('refused');
    expect(settle).not.toHaveBeenCalled();
  });
});
