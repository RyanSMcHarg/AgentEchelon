/**
 * A TYPED CONVERSATION OPENED BY AN EVENT POSTS NOTHING INTO THE CONVERSATION THE EVENT CONCERNED.
 *
 * The concerned room has its own audience, and what an incident room holds is not that audience's to
 * read (DESIGN-CONVERSATION-TYPES §11). So the event path sends no message there, names no notice to a
 * router for it, and reads none of its members. It still refuses a concerned room at another
 * classification rather than linking across that boundary.
 */

const mockMessagingSend = jest.fn();
const mockSsmSend = jest.fn();
const mockCreate = jest.fn();
const mockLambdaSend = jest.fn();

// THE CONCERNED ROOM'S ROW, as the nesting rule reads it (`openIsNestedBy`): a top-level room, which may open a child.
jest.mock('../../lambda/src/lib/channel-context-client', () => ({
  ...jest.requireActual('../../lambda/src/lib/channel-context-client'),
  readChannelContext: async (arn: string) => mockRows[arn] ?? null,
}));
const mockRows: Record<string, unknown> = {};
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: jest.fn(() => ({ send: mockMessagingSend })),
  SendChannelMessageCommand: jest.fn().mockImplementation((input) => ({ __type: 'SendMessage', input })),
  ListTagsForResourceCommand: jest.fn().mockImplementation((input) => ({ __type: 'ListTags', input })),
  ListChannelMembershipsCommand: jest.fn().mockImplementation((input) => ({ __type: 'ListMemberships', input })),
  ChannelMessageType: { STANDARD: 'STANDARD' },
  ChannelMessagePersistenceType: { PERSISTENT: 'PERSISTENT' },
}));
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({ send: mockSsmSend })),
  GetParameterCommand: jest.fn().mockImplementation((input) => ({ __type: 'GetParameter', input })),
}));
// A notice named to any router would be invoked here: nothing may be.
jest.mock('@aws-sdk/client-lambda', () => ({
  LambdaClient: jest.fn(() => ({ send: mockLambdaSend })),
  InvokeCommand: jest.fn().mockImplementation((input) => ({ __type: 'Invoke', input })),
  InvocationType: { Event: 'Event', RequestResponse: 'RequestResponse' },
}));
jest.mock('../../lambda/src/lib/channel-creation', () => ({
  createConversationFromEvent: (...args: unknown[]) => mockCreate(...args),
}));
jest.mock('../../lambda/src/lib/service-admin-bearer', () => ({
  resolveServiceAdminBearer: async () => '',
}));
jest.mock('../../lambda/src/lib/default-agents', () => ({
  resolveDefaultAgents: async () => [],
}));
jest.mock('../../lambda/src/lib/conversation-primary', () => ({
  primaryAssignmentOf: async () => ({ botArn: `${APP_INSTANCE}/bot/advisor` }),
  primaryAssistantOf: jest.fn(async () => { throw new Error('the concerned room\'s assistant must not be resolved'); }),
}));
jest.mock('../../lambda/src/lib/membership-source', () => ({
  defaultDirectory: () => ({}),
  resolveAllowedSet: async () => ({ admitted: new Set([LEAD]), refused: [], undetermined: new Set() }),
}));

const APP_INSTANCE = 'arn:aws:chime:us-east-1:111:app-instance/inst';
const LEAD = `${APP_INSTANCE}/user/on-call`;
const CONCERNED = `${APP_INSTANCE}/channel/conv-customer-room`;

process.env.APP_INSTANCE_ARN = APP_INSTANCE;
process.env.CLASSIFICATION = 'premium';
process.env.CHANNEL_FLOW_ARN_PARAM = '/test/flow-arn';
process.env.USER_POOL_ID = 'us-east-1_pool';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../../lambda/src/typed-conversation-from-event');

let concernedClassification = 'premium';

beforeEach(() => {
  jest.clearAllMocks();
  concernedClassification = 'premium';
  for (const k of Object.keys(mockRows)) delete mockRows[k];
  mockSsmSend.mockResolvedValue({ Parameter: { Value: `${APP_INSTANCE}/channel-flow/flow` } });
  mockMessagingSend.mockImplementation(async (cmd: any) => {
    if (cmd.__type === 'ListTags') return { Tags: [{ Key: 'classification', Value: concernedClassification }] };
    return {};
  });
  mockCreate.mockResolvedValue({ channelArn: `${APP_INSTANCE}/channel/conv-ops-new`, channelId: 'conv-ops-new' });
});

const event = {
  detail: {
    conversationType: 'ops',
    concernedChannelArn: CONCERNED,
    forUserArn: LEAD,
    topicLabel: 'Report latency',
    summary: 'Report generation is running slow.',
  },
};

describe('an event-opened conversation and the room the event concerned', () => {
  it('opens the conversation with the concerned room as its parent', async () => {
    const result = await handler(event);
    expect(result.ok).toBe(true);
    expect(mockCreate.mock.calls[0][0].parentChannelArn).toBe(CONCERNED);
  });

  it('posts nothing into the concerned room, names no notice for it, and reads none of its members', async () => {
    await handler(event);
    // The only call against the concerned room is the classification tag read.
    const concernedCalls = mockMessagingSend.mock.calls
      .map((c) => c[0] as any)
      .filter((cmd) => JSON.stringify(cmd.input ?? {}).includes(CONCERNED));
    expect(concernedCalls.map((cmd) => cmd.__type)).toEqual(['ListTags']);
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });

  it('still refuses a concerned room at another classification, and creates nothing', async () => {
    concernedClassification = 'standard';
    const result = await handler(event);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/classified "standard"/);
    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockLambdaSend).not.toHaveBeenCalled();
  });
});

describe('DENY: nesting stops one leaf below a child, whichever way the open was asked (DESIGN-PROCESSES O32)', () => {
  it('a leaf opens nothing, a child opens no non-leaf, and nothing is created', async () => {
    mockRows[CONCERNED] = { conversationType: 'customer-messaging', parentRef: '?conversation=conv-ops-1' };
    const fromLeaf = await handler(event);
    expect(fromLeaf.ok).toBe(false);
    expect(fromLeaf.error).toMatch(/would nest past one leaf below a child/);
    mockRows[CONCERNED] = { conversationType: 'ops', parentRef: '?conversation=team-ops-team-premium' };
    expect((await handler(event)).ok).toBe(false);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('a top-level room opens a child', async () => {
    mockRows[CONCERNED] = { conversationType: 'ops-team' };
    expect((await handler(event)).ok).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });
});

/**
 * A TYPE ANOTHER TYPE'S WORKFLOW OPENS (`openedByWorkflow`) IS OPENED FROM ONE OF ITS `from` TYPES ALONE, by the concerned
 * conversation's own row, whoever asked the creator: the workflow validator holds a published step, and the creator holds every open.
 */
describe('DENY: a type another type\'s workflow opens is opened from its from types alone', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const types = require('../../lib/config/conversation-types').CONVERSATION_TYPES as Record<string, Record<string, unknown>>;
  let saved: Record<string, unknown>;
  beforeAll(() => { saved = types.ops; types.ops = { ...saved, openedByWorkflow: { from: ['ops-team'] } }; });
  afterAll(() => { types.ops = saved; });

  it('opens it from a conversation of a from type', async () => {
    mockRows[CONCERNED] = { conversationType: 'ops-team' };
    expect((await handler(event)).ok).toBe(true);
    expect(mockCreate).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a conversation of another type', { conversationType: 'general' }],
    ['a conversation whose row names no type', {}],
    ['a conversation with no row', undefined],
  ])('refuses it from %s, and creates nothing', async (_why, row) => {
    if (row) mockRows[CONCERNED] = row;
    const result = await handler(event);
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/is opened from a ops-team conversation alone/);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('refuses it with no concerned conversation, and creates nothing', async () => {
    const result = await handler({ detail: { ...event.detail, concernedChannelArn: undefined } });
    expect(result.ok).toBe(false);
    expect(mockCreate).not.toHaveBeenCalled();
  });
});
