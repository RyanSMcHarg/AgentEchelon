/**
 * A VOTE COUNTS TOWARD WHAT SERVED THE MESSAGE, AS THE MESSAGE RECORDS IT.
 *
 * The client names a message and a vote. The model, intent, experiment, variant and assignment mode the vote is
 * counted under are read from the voted message's own Metadata, which only the assistant that posted it could
 * write (`lib/vote-attribution.ts`). So a signed-in person cannot add votes to a variant of their choosing, an
 * experiment of another classification, or a message of a conversation they are not in.
 *
 * Membership and clearance of the named conversation are the shared check's, proven for this route in
 * `lib/a-person-route-reaches-only-a-conversation-its-caller-reaches.test.ts`. Here the check admits, and the cases
 * are about the message.
 */
const mockSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: mockSend }) },
  ScanCommand: jest.fn((input) => ({ __scan: input })),
  PutCommand: jest.fn((input) => ({ __put: input })),
}));

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/app';
const CHANNEL = `${APP}/channel/c-mine`;
const ASSISTANT = `${APP}/bot/premium`;
const PERSON = `${APP}/user/person-1`;
const ADMIN = `${APP}/user/app-admin`;

/** The messages each conversation holds, by id, as the Amazon Chime SDK would answer a read of them. */
const messages: Record<string, Record<string, { Sender: { Arn: string }; Metadata?: string }>> = {};
const reads: Array<Record<string, unknown>> = [];
let readFault: string | null = null;

jest.mock('../lambda/src/lib/chime/clients', () => ({
  ...jest.requireActual('../lambda/src/lib/chime/clients'),
  chimeMessagingClient: () => ({
    send: async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      if (cmd.constructor.name !== 'GetChannelMessageCommand') return {};
      reads.push(cmd.input);
      if (readFault) throw Object.assign(new Error('fault'), { name: readFault });
      const m = messages[cmd.input.ChannelArn]?.[cmd.input.MessageId];
      if (!m) throw Object.assign(new Error('no such message'), { name: 'NotFoundException' });
      return { ChannelMessage: { MessageId: cmd.input.MessageId, ...m } };
    },
  }),
}));
jest.mock('../lambda/src/lib/conversation-access', () => ({
  callerReachesConversation: async (_e: unknown, channelArn: string) => ({ ok: true, channelArn, classification: 'premium' }),
  refusalAnswer: () => ({ statusCode: 403, body: {} }),
}));

process.env.FEEDBACK_TABLE = 'test-feedback';
process.env.SERVICE_ADMIN_ARN = ADMIN;
import { handler } from '../lambda/src/user-feedback';
import { attributionOfMetadata } from '../lambda/src/lib/vote-attribution';
import { edgeContext } from './helpers/edge-context';

const post = (body: Record<string, unknown>): any => ({
  httpMethod: 'POST',
  headers: {},
  body: JSON.stringify(body),
  requestContext: { authorizer: edgeContext({ claims: { sub: 'u1' } }) },
});
const stored = (): Array<Record<string, unknown>> => mockSend.mock.calls.filter((c) => c[0]?.__put).map((c) => c[0].__put.Item);

const SERVED = JSON.stringify({
  bedrockModel: 'model-a', intent: 'general', experimentId: 'exp-premium', variantId: 'control', assignmentMode: 'probabilistic',
});

describe('a vote counts toward what served the message', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSend.mockResolvedValue({});
    reads.length = 0;
    readFault = null;
    for (const k of Object.keys(messages)) delete messages[k];
    messages[CHANNEL] = {
      'msg-assistant': { Sender: { Arn: ASSISTANT }, Metadata: SERVED },
      'msg-person': { Sender: { Arn: PERSON }, Metadata: JSON.stringify({ experimentId: 'exp-chosen', variantId: 'treatment' }) },
      'msg-plain': { Sender: { Arn: ASSISTANT } },
    };
    messages[`${APP}/channel/c-other`] = { 'msg-elsewhere': { Sender: { Arn: ASSISTANT }, Metadata: SERVED } };
  });

  it('records the attribution the assistant message carries, read bearing the service admin in the named conversation', async () => {
    const res = await handler(post({ messageId: 'msg-assistant', channelArn: CHANNEL, feedback: 'up' }));
    expect(res.statusCode).toBe(200);
    expect(reads).toEqual([{ ChannelArn: CHANNEL, MessageId: 'msg-assistant', ChimeBearer: ADMIN }]);
    expect(stored()).toHaveLength(1);
    expect(stored()[0]).toMatchObject({
      messageId: 'msg-assistant', modelId: 'model-a', intent: 'general',
      experimentId: 'exp-premium', variantId: 'control', assignmentMode: 'probabilistic',
    });
  });

  it('DENIED: attribution in the body is ignored; the message\'s own is recorded', async () => {
    const res = await handler(post({
      messageId: 'msg-assistant', channelArn: CHANNEL, feedback: 'up',
      modelId: 'chosen-model', intent: 'chosen-intent', experimentId: 'exp-other-classification', variantId: 'treatment', assignmentMode: 'probabilistic',
    }));
    expect(res.statusCode).toBe(200);
    expect(stored()[0]).toMatchObject({ modelId: 'model-a', intent: 'general', experimentId: 'exp-premium', variantId: 'control' });
  });

  it('DENIED: a message with no experiment records none, whatever the body claims', async () => {
    await handler(post({ messageId: 'msg-plain', channelArn: CHANNEL, feedback: 'up', experimentId: 'exp-chosen', variantId: 'treatment' }));
    expect(stored()[0]).toMatchObject({ modelId: null, intent: null, experimentId: null, variantId: null, assignmentMode: null });
  });

  it('DENIED: a made-up message id is refused and nothing is recorded', async () => {
    const res = await handler(post({ messageId: 'random-123', channelArn: CHANNEL, feedback: 'up', experimentId: 'exp-premium', variantId: 'treatment' }));
    expect(res.statusCode).toBe(404);
    expect(stored()).toHaveLength(0);
  });

  it('DENIED: a message of another conversation is refused, because it is read only in the conversation the check named', async () => {
    const res = await handler(post({ messageId: 'msg-elsewhere', channelArn: CHANNEL, feedback: 'up' }));
    expect(res.statusCode).toBe(404);
    expect(reads[0]).toMatchObject({ ChannelArn: CHANNEL });
    expect(stored()).toHaveLength(0);
  });

  it('DENIED: a person\'s own message takes no vote, whatever its Metadata says', async () => {
    const res = await handler(post({ messageId: 'msg-person', channelArn: CHANNEL, feedback: 'up' }));
    expect(res.statusCode).toBe(403);
    expect(stored()).toHaveLength(0);
  });

  it('DENIED: a malformed message id is refused before anything is read', async () => {
    const res = await handler(post({ messageId: '../x?y', channelArn: CHANNEL, feedback: 'up' }));
    expect(res.statusCode).toBe(404);
    expect(reads).toHaveLength(0);
    expect(stored()).toHaveLength(0);
  });

  it('a read that fails is unavailable, never a vote recorded without its attribution', async () => {
    readFault = 'ThrottlingException';
    const res = await handler(post({ messageId: 'msg-assistant', channelArn: CHANNEL, feedback: 'up' }));
    expect(res.statusCode).toBe(503);
    expect(stored()).toHaveLength(0);
  });
});

describe('attributionOfMetadata', () => {
  it('reads only string fields, and unparseable Metadata records nothing', () => {
    expect(attributionOfMetadata('{not json')).toEqual({ modelId: null, intent: null, experimentId: null, variantId: null, assignmentMode: null });
    expect(attributionOfMetadata(JSON.stringify({ experimentId: 7, variantId: { x: 1 } }))).toMatchObject({ experimentId: null, variantId: null });
  });
});
