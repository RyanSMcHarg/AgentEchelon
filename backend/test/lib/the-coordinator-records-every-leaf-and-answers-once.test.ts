/**
 * THE COORDINATOR RECORDS EVERY LEAF AND ANSWERS ONCE (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.1, 8 and 9).
 *
 * Driven with its collaborators replaced at the module seam: the vend is asked twice (the turn's session, then the leaf's
 * narrowed from it, with the leaf model and the union of the leaves' tools), the leaves' rows reach the ledger through
 * `writeFanOutReplyAnalytics` with the orchestrator's and the collation's own tokens beside them, the reply replaces the
 * placeholder once, and the lock is settled through the processor. A failed coordinator is recovered: the fail-soft line,
 * every leaf recorded, the lock settled, posted once.
 */
const mockDocSend = jest.fn();
const mockLambdaSend = jest.fn();
const mockBedrockSend = jest.fn();
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDocSend })) } };
});
jest.mock('@aws-sdk/client-lambda', () => {
  const actual = jest.requireActual('@aws-sdk/client-lambda');
  return { ...actual, LambdaClient: jest.fn(() => ({ send: mockLambdaSend })) };
});
const mockVend = jest.fn();
jest.mock('../../lambda/src/lib/assistant-session', () => ({
  ...jest.requireActual('../../lambda/src/lib/assistant-session'),
  vendAssistantSession: (...a: unknown[]) => mockVend(...a),
}));
jest.mock('../../lambda/src/lib/turn-identity', () => ({
  ...jest.requireActual('../../lambda/src/lib/turn-identity'),
  bedrockClient: { send: (...a: unknown[]) => mockBedrockSend(...a) },
}));
const mockRunLeafGraph = jest.fn();
jest.mock('../../lambda/src/lib/fan-out-graph', () => ({ runLeafGraph: (...a: unknown[]) => mockRunLeafGraph(...a) }));
const mockWriteLedger = jest.fn();
jest.mock('../../lambda/src/lib/fan-out-ledger', () => ({
  ...jest.requireActual('../../lambda/src/lib/fan-out-ledger'),
  writeFanOutReplyAnalytics: (...a: unknown[]) => mockWriteLedger(...a),
}));
const mockUpdate = jest.fn();
jest.mock('../../lambda/src/lib/turn-delivery', () => ({
  ...jest.requireActual('../../lambda/src/lib/turn-delivery'),
  handleLongResponse: async (r: string) => ({ content: r }),
  updateMessage: (...a: unknown[]) => mockUpdate(...a),
}));
jest.mock('../../lambda/src/lib/message-template-selection', () => ({
  ...jest.requireActual('../../lambda/src/lib/message-template-selection'),
  loadMessageTemplateSet: async () => ({}),
}));
// The assistant's words as the shipped templates alone: the reply's lines are the shipped ones.
jest.mock('../../lambda/src/lib/message-lines', () => ({
  ...jest.requireActual('../../lambda/src/lib/message-lines'),
  withMessageTemplates: () => ({}),
}));
jest.mock('../../lambda/src/lib/turn-guardrails', () => ({
  ...jest.requireActual('../../lambda/src/lib/turn-guardrails'),
  applyOutputGuardrail: async (t: string) => t,
}));

process.env.FAN_OUT_TABLE = 'fan-out';
process.env.PROCESSOR_FUNCTION = 'AgentEchelonAssistants-premium-AsyncProcessor';

import { handler, recover } from '../../lambda/src/fan-out-coordinator';
import { noticeLine } from '../../lambda/src/lib/assistant-notice';

const RECORD = {
  fanOutId: 'corr-1', state: 'RUNNING', classification: 'premium', channelArn: 'arn:ch/1', botArn: 'arn:bot/ops', assistant: 'ops-premium',
  intent: 'incident', placeholderMessageId: 'm-1', purpose: 'first look', createdAt: 1, updatedAt: 1, ttl: 2,
  subtasks: [{ key: 'metrics', task: 'read metrics' }, { key: 'changes', task: 'read changes', tools: ['read_deployment_health'] }],
  block: { maxLeaves: 3, leafModelKey: 'haiku', leafTools: ['load_company_context', 'read_deployment_health'], briefing: 'b', nodeTimeoutMs: 60000, timeoutMs: 120000 },
  profileTools: ['load_company_context', 'read_deployment_health'], leafModelId: 'us.haiku',
  collate: { systemPrompt: 'You are Ops.', modelId: 'us.sonnet' },
  orchestrator: { model: 'us.sonnet', inputTokens: 100, outputTokens: 10, modelMs: 800, toolMs: 5 },
};
const SESSION = { assistant: 'ops-premium', role: 'ops', botArn: 'arn:bot/ops', credentials: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' } };
const ROWS = [
  { key: 'metrics', status: 'completed', modelId: 'us.haiku', inputTokens: 50, outputTokens: 5, iterations: 2 },
  { key: 'changes', status: 'failed', modelId: 'us.haiku', inputTokens: 20, outputTokens: 0, error: 'the leaf timed out', iterations: 1 },
];

beforeEach(() => {
  [mockDocSend, mockLambdaSend, mockBedrockSend, mockVend, mockRunLeafGraph, mockWriteLedger, mockUpdate].forEach((m) => m.mockReset());
  mockVend.mockResolvedValue(SESSION);
  mockUpdate.mockResolvedValue(undefined);
  mockLambdaSend.mockResolvedValue({});
  mockBedrockSend.mockResolvedValue({ output: { message: { content: [{ text: 'Metrics are normal.' }] } }, usage: { inputTokens: 30, outputTokens: 7 } });
  mockRunLeafGraph.mockResolvedValue({ rows: ROWS, results: new Map([['metrics', { key: 'metrics', status: 'completed', summary: 'normal', draft: { text: 'Metrics normal' } }], ['changes', undefined]]), wallMs: 900 });
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('the coordinator', () => {
  it('vends the turn\'s session, then the leaf\'s narrowed from it with the leaf model and the leaves\' tools', async () => {
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: RECORD } : {}));
    await handler({ fanOutId: 'corr-1' });
    expect(mockVend.mock.calls[0]).toEqual(['corr-1']);
    expect(mockVend.mock.calls[1]).toEqual(['corr-1', { leaf: { modelKey: 'haiku', tools: ['load_company_context', 'read_deployment_health'] } }]);
    expect(mockRunLeafGraph.mock.calls[0][0]).toMatchObject({ credentials: SESSION.credentials, leafModelId: 'us.haiku', classification: 'premium' });
  });

  it('writes every leaf to the ledger with the orchestrator\'s and the collation\'s own calls, answers once, says what is missing, and settles the lock', async () => {
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: RECORD } : {}));
    await handler({ fanOutId: 'corr-1' });
    const ledger = mockWriteLedger.mock.calls[0][0];
    expect(ledger).toMatchObject({ messageId: 'm-1', channelArn: 'arn:ch/1', fanOut: { fanOutId: 'corr-1', leaves: ROWS } });
    expect(ledger.analytics).toMatchObject({ bedrockModel: 'us.sonnet', inputTokens: 130, outputTokens: 17, intent: 'incident' });
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    const [channel, messageId, content, bot, phase] = mockUpdate.mock.calls[0];
    expect([channel, messageId, bot, phase]).toEqual(['arn:ch/1', 'm-1', 'arn:bot/ops', 'final']);
    expect(content).toBe(`Metrics are normal.\n\n${noticeLine({}, 'fanOutPartial', { failed: 1, total: 2 })}`);
    // EVERY WRITE TO THE RECORD, IN ORDER: the run claimed once, the leaves collated, the collation's spend kept, the reply marked posted, completed, and the settle marked asked.
    const updates = mockDocSend.mock.calls.map((c) => c[0]).filter((c) => c.constructor.name === 'UpdateCommand')
      .map((c) => c.input.ExpressionAttributeValues[':to'] ?? c.input.ExpressionAttributeNames['#f']);
    expect(updates).toEqual(['runClaimedAt', 'COLLATING', 'collateUsage', 'replyPostedAt', 'COMPLETED', 'lockSettleAskedAt']);
    const settle = mockLambdaSend.mock.calls.map((c) => c[0].input).find((i) => i.FunctionName === 'AgentEchelonAssistants-premium-AsyncProcessor');
    expect(JSON.parse(Buffer.from(settle.Payload).toString())).toEqual({ fanOutSettle: { fanOutId: 'corr-1' }, correlationId: 'corr-1', channelArn: 'arn:ch/1', botArn: 'arn:bot/ops' });
  });

  it('a fan-out that is not running is left alone: nothing vended, posted or recorded', async () => {
    mockDocSend.mockResolvedValue({ Item: { ...RECORD, state: 'COMPLETED' } });
    await handler({ fanOutId: 'corr-1' });
    expect(mockVend).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockWriteLedger).not.toHaveBeenCalled();
  });
  it('a second delivery of the same event runs no second set of leaves: the run is claimed once', async () => {
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string }; input: any }) => {
      if (cmd.constructor.name === 'GetCommand') return { Item: RECORD };
      if (cmd.constructor.name === 'UpdateCommand' && cmd.input.ExpressionAttributeNames['#f'] === 'runClaimedAt') {
        const err = new Error('claimed'); (err as { name: string }).name = 'ConditionalCheckFailedException'; throw err;
      }
      return {};
    });
    await handler({ fanOutId: 'corr-1' });
    expect(mockVend).not.toHaveBeenCalled();
    expect(mockRunLeafGraph).not.toHaveBeenCalled();
    expect(mockUpdate).not.toHaveBeenCalled();
  });
});
describe('recovery, the coordinator\'s on-failure destination', () => {
  it('replaces the placeholder with the fail-soft line, records every leaf as failed, and settles the lock', async () => {
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: RECORD } : {}));
    await recover({ requestPayload: { fanOutId: 'corr-1' }, requestContext: { condition: 'RetriesExhausted' } });
    const moved = mockDocSend.mock.calls.map((c) => c[0]).find((c) => c.constructor.name === 'UpdateCommand').input;
    expect(moved.ExpressionAttributeValues).toMatchObject({ ':to': 'RECOVERED', ':from0': 'RUNNING', ':from1': 'COLLATING' });
    expect(mockUpdate.mock.calls[0][2]).toBe(noticeLine({}, 'turnFailed'));
    expect(mockWriteLedger.mock.calls[0][0].fanOut.leaves).toEqual([
      { key: 'metrics', status: 'failed', error: 'the fan-out did not finish' },
      { key: 'changes', status: 'failed', error: 'the fan-out did not finish' },
    ]);
    expect(mockLambdaSend).toHaveBeenCalled();
  });

  it('a fan-out another writer already finished or recovered posts nothing', async () => {
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
      if (cmd.constructor.name === 'GetCommand') return { Item: RECORD };
      const err = new Error('no'); (err as { name: string }).name = 'ConditionalCheckFailedException'; throw err;
    });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockWriteLedger).not.toHaveBeenCalled();
  });

  it('a reply already posted is the answer: recovery completes the fan-out, records its leaves, settles the lock, and posts nothing', async () => {
    const posted = { ...RECORD, state: 'COLLATING', replyPostedAt: 5, leaves: ROWS };
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: posted } : {}));
    await recover({ requestPayload: { fanOutId: 'corr-1' }, requestContext: { condition: 'RetriesExhausted' } });
    const moved = mockDocSend.mock.calls.map((c) => c[0]).find((c) => c.constructor.name === 'UpdateCommand').input;
    expect(moved.ExpressionAttributeValues).toMatchObject({ ':to': 'COMPLETED', ':from0': 'COLLATING' });
    expect(mockUpdate).not.toHaveBeenCalled();
    // ITS RECORD WAS WRITTEN BEFORE THE REPLY WAS POSTED, with the collation's tokens, and is never overwritten with none.
    expect(mockWriteLedger).not.toHaveBeenCalled();
    expect(mockLambdaSend).toHaveBeenCalled();
  });
});

describe('recovery takes each step until it has happened, and none twice', () => {
  const settles = () => mockLambdaSend.mock.calls.map((c) => c[0].input).filter((i) => i.FunctionName === 'AgentEchelonAssistants-premium-AsyncProcessor');
  const updatesOf = () => mockDocSend.mock.calls.map((c) => c[0]).filter((c) => c.constructor.name === 'UpdateCommand')
    .map((c) => c.input.ExpressionAttributeValues[':to'] ?? c.input.ExpressionAttributeNames['#f']);
  const reading = (item: object) => mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: item } : {}));

  it('a recovery whose fail-soft post threw is retried and posts it: the RECOVERED record has no posted marker', async () => {
    reading({ ...RECORD, state: 'COLLATING' });
    mockUpdate.mockRejectedValueOnce(new Error('throttled'));
    await expect(recover({ requestPayload: { fanOutId: 'corr-1' } })).rejects.toThrow('throttled');
    expect(updatesOf()).toEqual(['RECOVERED', 'lockSettleAskedAt']);
    // THE RETRY reads the record the first attempt left: RECOVERED, the settle asked, the line not posted.
    mockDocSend.mockReset();
    mockLambdaSend.mockClear();
    reading({ ...RECORD, state: 'RECOVERED', lockSettleAskedAt: 2, leaves: ROWS });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    expect(mockUpdate).toHaveBeenCalledTimes(2);
    expect(mockUpdate.mock.calls[1][2]).toBe(noticeLine({}, 'turnFailed'));
    expect(updatesOf()).toEqual(['recoveryPostedAt']);
    expect(settles()).toHaveLength(0);
  });

  it('a recovery whose fail-soft line landed and whose settle was asked does nothing more', async () => {
    reading({ ...RECORD, state: 'RECOVERED', recoveryPostedAt: 3, lockSettleAskedAt: 3 });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockWriteLedger).not.toHaveBeenCalled();
    expect(settles()).toHaveLength(0);
  });

  it('a COMPLETED fan-out whose coordinator died before asking for the settle has it asked for, and nothing posted', async () => {
    reading({ ...RECORD, state: 'COMPLETED', replyPostedAt: 2, leaves: ROWS });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    expect(mockUpdate).not.toHaveBeenCalled();
    expect(mockWriteLedger).not.toHaveBeenCalled();
    expect(settles()).toHaveLength(1);
    expect(updatesOf()).toEqual(['lockSettleAskedAt']);
  });

  it('a collation that ran before the coordinator died is priced on the recovered reply\'s record, as the completed reply\'s would be', async () => {
    // THE COORDINATOR: the collation's spend is kept on the record the moment the model answered.
    reading(RECORD);
    mockWriteLedger.mockRejectedValueOnce(new Error('the coordinator died before the reply\'s record was written'));
    await expect(handler({ fanOutId: 'corr-1' })).rejects.toThrow('the coordinator died');
    const kept = mockDocSend.mock.calls.map((c) => c[0]).find((c) => c.constructor.name === 'UpdateCommand' && c.input.ExpressionAttributeNames['#f'] === 'collateUsage');
    expect(kept.input.ExpressionAttributeValues[':state']).toBe('COLLATING');
    const usage = kept.input.ExpressionAttributeValues[':usage'];
    expect(usage).toMatchObject({ inputTokens: 30, outputTokens: 7 });
    // RECOVERY reads the record it left, and its reply's record carries the collation exactly as the completed path's does.
    mockDocSend.mockReset();
    mockWriteLedger.mockReset();
    reading({ ...RECORD, state: 'COLLATING', leaves: ROWS, collateUsage: usage });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    const { analytics } = mockWriteLedger.mock.calls[0][0];
    expect(analytics).toMatchObject({ inputTokens: 130, outputTokens: 17, fanOutRecovered: true });
    expect(analytics.steps).toEqual([expect.objectContaining({ stepLabel: 'collate', modelId: 'us.sonnet', tokensIn: 30, tokensOut: 7 })]);
  });

  it('a fan-out recovered before any collation ran prices none', async () => {
    reading({ ...RECORD, state: 'RUNNING' });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    const { analytics } = mockWriteLedger.mock.calls[0][0];
    expect(analytics).toMatchObject({ inputTokens: 100, outputTokens: 10 });
    expect(analytics.steps).toBeUndefined();
  });

  it('a COMPLETED fan-out whose settle was asked is left as it is', async () => {
    reading({ ...RECORD, state: 'COMPLETED', replyPostedAt: 2, lockSettleAskedAt: 2 });
    await recover({ requestPayload: { fanOutId: 'corr-1' } });
    expect(settles()).toHaveLength(0);
    expect(updatesOf()).toEqual([]);
  });

  it('the coordinator asks for the settle as soon as it completes, before the archive: a run that dies archiving has settled', async () => {
    reading(RECORD);
    const order: string[] = [];
    mockLambdaSend.mockImplementation(async () => { order.push('settle'); return {}; });
    const archive = jest.spyOn(require('../../lambda/src/lib/fan-out-archive'), 'archiveFanOut').mockImplementation(async () => { order.push('archive'); throw new Error('the archive died'); });
    try {
      await expect(handler({ fanOutId: 'corr-1' })).rejects.toThrow('the archive died');
    } finally {
      archive.mockRestore();
    }
    expect(order).toEqual(['settle', 'archive']);
  });
});

describe("the reply's record names what the turn's own record would have", () => {
  const ATTRIBUTION = {
    workflowRun: { workflow: 'ops-room', step: 'triage', runKey: 'conversation-opened#arn:ch/1#ops-premium' },
    processRun: { processId: 'a1b2c3d4e5f6', process: 'incident-response' },
  };
  const STEP = { stepIndex: 0, stepLabel: 'step', modelId: 'us.sonnet', startedAt: '2026-12-09T00:00:00.000Z', endedAt: '2026-12-09T00:00:01.000Z', durationMs: 1000, tokensIn: 100, tokensOut: 10, cacheReadTokens: 4000 };

  it("carries the run, the process and each model call, the collation's with its own model, and is written before the reply is posted", async () => {
    const order: string[] = [];
    mockWriteLedger.mockImplementation(async () => { order.push('record'); });
    mockUpdate.mockImplementation(async () => { order.push('post'); });
    const record = { ...RECORD, attribution: ATTRIBUTION, orchestratorSteps: [STEP] };
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: record } : {}));
    await handler({ fanOutId: 'corr-1' });
    expect(order).toEqual(['record', 'post']);
    const { analytics } = mockWriteLedger.mock.calls[0][0];
    expect(analytics).toMatchObject(ATTRIBUTION);
    expect(analytics.steps).toHaveLength(2);
    expect(analytics.steps[0]).toEqual(STEP);
    expect(analytics.steps[1]).toMatchObject({ stepLabel: 'collate', modelId: 'us.sonnet', tokensIn: 30, tokensOut: 7 });
  });

  it('a fan-out recovered before its reply was posted writes its record before the fail-soft reply', async () => {
    const order: string[] = [];
    mockWriteLedger.mockImplementation(async () => { order.push('record'); });
    mockUpdate.mockImplementation(async () => { order.push('post'); });
    mockDocSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetCommand' ? { Item: { ...RECORD, attribution: ATTRIBUTION } } : {}));
    await recover({ requestPayload: { fanOutId: 'corr-1' }, requestContext: { condition: 'RetriesExhausted' } });
    expect(order).toEqual(['record', 'post']);
    expect(mockWriteLedger.mock.calls[0][0].analytics).toMatchObject(ATTRIBUTION);
  });
});