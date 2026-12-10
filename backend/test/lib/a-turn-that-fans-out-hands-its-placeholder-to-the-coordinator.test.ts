/**
 * A TURN THAT FANS OUT HANDS ITS PLACEHOLDER TO THE COORDINATOR (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.1): the delegate
 * tool in the turn's own Converse loop, offered where the version declares a fan-out, checked against its bound, dispatched
 * once, and the loop ended with nothing posted by the turn itself.
 */

// Mock the AWS SDK transitively before importing async-processor-core.
const mockBedrockSend = jest.fn();
const mockMessagingSend = jest.fn();
const mockDdbSend = jest.fn();
const mockLambdaSend = jest.fn();

jest.mock('@aws-sdk/client-bedrock-runtime', () => ({
  BedrockRuntimeClient: jest.fn().mockImplementation(() => ({ send: mockBedrockSend })),
  ConverseCommand: jest.fn().mockImplementation((input) => ({ __cmd: 'Converse', input })),
  ApplyGuardrailCommand: jest.fn().mockImplementation((input) => ({ __cmd: 'ApplyGuardrail', input })),
}), { virtual: true });

jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: jest.fn().mockImplementation(() => ({ send: mockMessagingSend })),
  ListChannelMessagesCommand: jest.fn(),
  UpdateChannelMessageCommand: jest.fn(),
  SendChannelMessageCommand: jest.fn(),
  DeleteChannelMessageCommand: jest.fn(),
}), { virtual: true });

jest.mock('@aws-sdk/client-s3', () => ({
  S3Client: jest.fn(),
  PutObjectCommand: jest.fn(),
}), { virtual: true });

jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn().mockImplementation(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn(),
  InvocationType: { Event: 'Event' },
}), { virtual: true });

jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  ScanCommand: jest.fn(),
  PutCommand: jest.fn(),
  UpdateCommand: jest.fn(),
  GetCommand: jest.fn(),
  QueryCommand: jest.fn(),
}), { virtual: true });

jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(),
}), { virtual: true });

// The tool executor is mocked — the S3/IAM boundary is tested elsewhere.
jest.mock('../../lambda/src/lib/company-context', () => ({
  loadCompanyContext: jest.fn(),
}));

// THE ASSISTANT SESSION. Company context is read under the session the vend minted for the routed
// assistant, for its assistant role (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b), so a turn holding none is offered no company context.
const ROLE_CREDS = { accessKeyId: 'AKIAROLE', secretAccessKey: 'assistant-secret', sessionToken: 'assistant-token' };
jest.mock('../../lambda/src/lib/assistant-session', () => {
  const actual = jest.requireActual('../../lambda/src/lib/assistant-session');
  return {
    ...actual,
    vendAssistantSession: jest.fn(async () => ({
      assistant: 'concierge', role: 'primary', botArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/a/bot/b',
      credentials: ROLE_CREDS,
    })),
  };
});

// THE TASK STORE, so an advance the loop dispatches is observed rather than written.
const mockAdvance = jest.fn();
jest.mock('../../lambda/src/lib/task-store', () => ({
  ...jest.requireActual('../../lambda/src/lib/task-store'),
  advanceTaskStateTo: (...args: unknown[]) => mockAdvance(...args),
}));

import { invokeBedrock, actAsAssistant, releaseAssistantIdentity } from '../../lambda/src/lib/async-processor-core';

const actAsPrimary = () => actAsAssistant('corr-tool-loop');
import { loadCompanyContext } from '../../lambda/src/lib/company-context';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import type { TaskLoopContext } from '../../lambda/src/lib/task-tools';
import type { Task } from '../../lambda/src/lib/task-tracking';

void loadCompanyContext;

const config = {
  model: 'anthropic.claude-3-haiku-20240307-v1:0',
  maxTokens: 1024,
  userType: 'basic' as const,
};
function endTurn(text: string, inTok: number, outTok: number) {
  return { stopReason: 'end_turn', output: { message: { role: 'assistant', content: [{ text }] } }, usage: { inputTokens: inTok, outputTokens: outTok } };
}

const BLOCK = { maxLeaves: 2, leafModelKey: 'haiku', leafTools: ['read_deployment_health'], briefing: 'b', nodeTimeoutMs: 60000, timeoutMs: 120000 };
const delegateCall = (subtasks: unknown[]) => ({
  stopReason: 'tool_use',
  output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'd1', name: 'delegate_subtasks', input: { purpose: 'first look', subtasks } } }] } },
  usage: { inputTokens: 40, outputTokens: 8 },
});
const offeredNames = (call: number) => (mockBedrockSend.mock.calls[call][0].input.toolConfig?.tools ?? []).map((t: any) => t.toolSpec.name);

beforeEach(async () => {
  jest.clearAllMocks();
  process.env.CONTEXT_BUCKET = 'test-context-bucket';
  await actAsPrimary();
});
afterEach(() => releaseAssistantIdentity());

describe('a turn that fans out hands its placeholder to the coordinator', () => {
  it('the delegate tool is offered only where the version declares a fan-out for the intent', async () => {
    mockBedrockSend.mockResolvedValueOnce(endTurn('hi', 1, 1)).mockResolvedValueOnce(endTurn('hi', 1, 1));
    await invokeBedrock('sys', [{ role: 'user', content: 'hi' }], config, undefined, true);
    expect(offeredNames(0)).not.toContain('delegate_subtasks');
    await invokeBedrock('sys', [{ role: 'user', content: 'hi' }], { ...config, delegation: { block: BLOCK, dispatch: jest.fn() } }, undefined, true);
    expect(offeredNames(1)).toContain('delegate_subtasks');
  });

  it('a valid call is dispatched with the turn\'s prompt and its usage so far, and the loop ends handed off with no reply of its own', async () => {
    const dispatch = jest.fn().mockResolvedValue({ handedOff: 'corr-1' });
    mockBedrockSend.mockResolvedValueOnce(delegateCall([{ key: 'metrics', task: 'read metrics' }]));
    const r = await invokeBedrock('You are Ops.', [{ role: 'user', content: 'triage' }], { ...config, delegation: { block: BLOCK, dispatch } }, undefined, true);
    expect(mockBedrockSend).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({
      input: { purpose: 'first look', subtasks: [{ key: 'metrics', task: 'read metrics' }] },
      systemPrompt: 'You are Ops.',
      usage: expect.objectContaining({ model: config.model, inputTokens: 40, outputTokens: 8 }),
      // A TURN WITH NO TASK names no run; the record still names the call that asked for the fan-out, priced at its own model.
      attribution: {},
      steps: [expect.objectContaining({ stepLabel: 'tool:delegate_subtasks', modelId: config.model, tokensIn: 40, tokensOut: 8 })],
    });
    expect(r).toMatchObject({ response: '', handedOffTo: 'corr-1', inputTokens: 40, outputTokens: 8 });
  });

  it('DENY: a list over maxLeaves is refused with a result the model reads; nothing is dispatched and the turn answers itself', async () => {
    const dispatch = jest.fn();
    mockBedrockSend
      .mockResolvedValueOnce(delegateCall([{ key: 'a', task: 't' }, { key: 'b', task: 't' }, { key: 'c', task: 't' }]))
      .mockResolvedValueOnce(endTurn('I will look at it directly.', 5, 5));
    const r = await invokeBedrock('sys', [{ role: 'user', content: 'triage' }], { ...config, delegation: { block: BLOCK, dispatch } }, undefined, true);
    expect(dispatch).not.toHaveBeenCalled();
    const toolResult = mockBedrockSend.mock.calls[1][0].input.messages.at(-1).content[0].toolResult;
    expect(toolResult.content[0].json.error).toMatch(/at most 2 at once/);
    expect(r.response).toBe('I will look at it directly.');
    expect((r as { handedOffTo?: string }).handedOffTo).toBeUndefined();
  });

  it('fans out from a task step that declares its own tools: the step narrows every other tool and never the delegate tool', async () => {
    // AN INCIDENT'S FIRST LOOK (section 6.5): its `reading_health` step declares its read tools, and the version's block is the switch.
    const task = {
      taskId: 't1', channelArn: 'arn:c', userArn: 'arn:u', taskType: 'incident_first_look', taskState: 'reading_health',
      status: 'in_progress', details: {}, stateHistory: [], createdAt: 'now', updatedAt: 'now',
    } as unknown as Task;
    const ctx: TaskLoopContext = { task, machines: { incident_first_look: DEFAULT_TASK_STATE_MACHINES.incident_first_look }, initialState: 'reading_health', transitions: [] };
    expect(DEFAULT_TASK_STATE_MACHINES.incident_first_look.states.reading_health.tools).not.toContain('delegate_subtasks');
    const dispatch = jest.fn().mockResolvedValue({ handedOff: 'corr-step' });
    mockBedrockSend.mockResolvedValueOnce(delegateCall([{ key: 'telemetry', task: 'read the alarm' }]));
    const r = await invokeBedrock('You are Ops.', [{ role: 'user', content: 'first look' }], { ...config, delegation: { block: BLOCK, dispatch } }, undefined, true, false, undefined, undefined, ctx);
    expect(offeredNames(0)).toContain('delegate_subtasks');
    expect(dispatch).toHaveBeenCalledTimes(1);
    // THE STEP THE CALL ARRIVED IN, AND ITS ENTRY, ride the record, so the settle takes that entry's declared move (`fan-out-settle.ts`).
    expect(dispatch.mock.calls[0][0].task).toEqual({ taskId: 't1', taskType: 'incident_first_look', state: 'reading_health', entry: 0 });
    expect((r as { handedOffTo?: string }).handedOffTo).toBe('corr-step');
    // THE STEP REQUIRES ITS FAN-OUT, so the dispatch is recorded on the task as a required tool's success, once per entry.
    expect(task.actionRuns).toEqual([expect.stringMatching(/^tool:delegate_subtasks:/)]);
  });

  it('DENY: a fan-out the dispatch refused is not recorded, so the step that requires it is not met', async () => {
    const task = {
      taskId: 't1', channelArn: 'arn:c', userArn: 'arn:u', taskType: 'incident_first_look', taskState: 'reading_health',
      status: 'in_progress', details: {}, stateHistory: [], createdAt: 'now', updatedAt: 'now',
    } as unknown as Task;
    const ctx: TaskLoopContext = { task, machines: { incident_first_look: DEFAULT_TASK_STATE_MACHINES.incident_first_look }, initialState: 'reading_health', transitions: [] };
    const dispatch = jest.fn().mockResolvedValue({ refusal: 'this turn has no message to answer in, so it cannot fan out; answer directly' });
    mockBedrockSend.mockResolvedValueOnce(delegateCall([{ key: 'telemetry', task: 'read the alarm' }])).mockResolvedValueOnce(endTurn('Direct look.', 1, 1));
    const r = await invokeBedrock('sys', [{ role: 'user', content: 'first look' }], { ...config, delegation: { block: BLOCK, dispatch } }, undefined, true, false, undefined, undefined, ctx);
    expect(r.response).toBe('Direct look.');
    expect(task.actionRuns ?? []).toEqual([]);
  });

  it('DENY: on that step, with the fan-out declared, a tool outside the step is still refused as the workflow\'s refusal', async () => {
    const task = {
      taskId: 't1', channelArn: 'arn:c', userArn: 'arn:u', taskType: 'incident_first_look', taskState: 'reading_health',
      status: 'in_progress', details: {}, stateHistory: [], createdAt: 'now', updatedAt: 'now',
    } as unknown as Task;
    const ctx: TaskLoopContext = { task, machines: { incident_first_look: DEFAULT_TASK_STATE_MACHINES.incident_first_look }, initialState: 'reading_health', transitions: [] };
    const dispatch = jest.fn();
    mockBedrockSend
      .mockResolvedValueOnce({ stopReason: 'tool_use', output: { message: { role: 'assistant', content: [{ toolUse: { toolUseId: 'c1', name: 'load_company_context', input: {} } }] } }, usage: { inputTokens: 1, outputTokens: 1 } })
      .mockResolvedValueOnce(endTurn('Direct look.', 1, 1));
    const r = await invokeBedrock('sys', [{ role: 'user', content: 'first look' }], { ...config, delegation: { block: BLOCK, dispatch } }, undefined, true, false, undefined, undefined, ctx);
    const toolResult = mockBedrockSend.mock.calls[1][0].input.messages.at(-1).content[0].toolResult;
    expect(toolResult.content[0].json).toMatchObject({ error: 'tool_not_in_step' });
    expect(dispatch).not.toHaveBeenCalled();
    expect(r.response).toBe('Direct look.');
  });

  it('a dispatch that refuses (no placeholder) returns its reason to the model and hands nothing off', async () => {
    const dispatch = jest.fn().mockResolvedValue({ refusal: 'this turn has no message to answer in' });
    mockBedrockSend.mockResolvedValueOnce(delegateCall([{ key: 'a', task: 't' }])).mockResolvedValueOnce(endTurn('Direct answer.', 1, 1));
    const r = await invokeBedrock('sys', [{ role: 'user', content: 'x' }], { ...config, delegation: { block: BLOCK, dispatch } }, undefined, true);
    expect(r.response).toBe('Direct answer.');
    expect((r as { handedOffTo?: string }).handedOffTo).toBeUndefined();
  });
});
