import { edgeContext } from '../helpers/edge-context';
/**
 * AN ARCHIVED CONVERSATION IS NEVER SHARED: it is read-only and its membership frozen, so the share handler refuses it
 * before it adds anyone, as an invitation does (`invitations.ts`). Without this a cleared member could add another
 * cleared person to an archived conversation, who would then read its history.
 */
import { seedRegistryRows } from '../helpers/registry-rows';
const mockChime = jest.fn();
const mockCognito = jest.fn();
const mockDdb = jest.fn();

const tagged = (t: string) => class { __t = t; constructor(public input: any) {} };
// The sharer is cleared for the premium conversation (`lib/conversation-access.ts`); an uncleared sharer's
// refusal is proven in `lib/a-person-route-reaches-only-a-conversation-its-caller-reaches.test.ts`.
jest.mock('../../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../../lambda/src/lib/auth'),
  callerHolderToken: () => 'premium',
  callerHolder: () => { const t = ('premium') as string | undefined; return { token: t, adminPlane: false, held: t ? [t] : [] }; },
}));
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: jest.fn(() => ({ send: (...a: unknown[]) => mockChime(...a) })),
  CreateChannelMembershipCommand: tagged('CreateChannelMembership'),
  ListChannelMembershipsCommand: tagged('ListChannelMemberships'),
  ListChannelMessagesCommand: tagged('ListChannelMessages'),
  SendChannelMessageCommand: tagged('SendChannelMessage'),
  DescribeChannelCommand: tagged('DescribeChannel'),
  DescribeChannelMembershipCommand: tagged('DescribeChannelMembership'),
  ListTagsForResourceCommand: tagged('ListTagsForResource'),
}));
jest.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: jest.fn(() => ({ send: (...a: unknown[]) => mockCognito(...a) })),
  ListUsersCommand: tagged('ListUsers'),
  AdminListGroupsForUserCommand: tagged('AdminListGroupsForUser'),
}));
jest.mock('@aws-sdk/client-dynamodb', () => ({
  DynamoDBClient: jest.fn(() => ({ send: (...a: unknown[]) => mockDdb(...a) })),
  GetItemCommand: tagged('GetItem'),
}));
jest.mock('@aws-sdk/client-sesv2', () => ({ SESv2Client: jest.fn(() => ({ send: jest.fn() })), SendEmailCommand: tagged('SendEmail') }));
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({ send: async () => ({ Parameter: { Value: 'arn:aws:chime:us-east-1:1:app-instance/i/bot/premium' } }) })),
  GetParameterCommand: tagged('GetParameter'),
}));

process.env.APP_INSTANCE_ARN = 'arn:aws:chime:us-east-1:1:app-instance/i';
process.env.USER_POOL_ID = 'pool';
process.env.CHANNEL_CONTEXT_TABLE = 'ctx';
// The deployment's registry rows, read at runtime by the handler: the shipped catalog.
seedRegistryRows();

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../../lambda/share-conversation/index.js');

const event = {
  httpMethod: 'POST',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'caller', email: 'lead@example.com' } }) },
  // A conversation of this deployment's app instance: one outside it is refused before anything is read.
  body: JSON.stringify({ conversationArn: 'arn:aws:chime:us-east-1:1:app-instance/i/channel/c1', recipientEmail: 'someone@example.com' }),
};

const tags = (archived: boolean) => [{ Key: 'classification', Value: 'premium' }, ...(archived ? [{ Key: 'archived', Value: 'true' }] : [])];
let archived = true;

beforeEach(() => {
  archived = true;
  mockChime.mockReset().mockImplementation((cmd: { __t: string }) =>
    Promise.resolve(cmd.__t === 'ListTagsForResource' ? { Tags: tags(archived) } : {}));
  mockCognito.mockReset().mockResolvedValue({ Users: [{ Username: 'invitee', Attributes: [] }], Groups: [{ GroupName: 'premium' }] });
  mockDdb.mockReset().mockResolvedValue({ Item: {} });
});

describe('the share handler on an archived conversation', () => {
  it('DENY: answers 409 CONVERSATION_ARCHIVED and never adds the invitee', async () => {
    const res = await handler(event);
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body).code).toBe('CONVERSATION_ARCHIVED');
    expect(mockChime.mock.calls.some(([c]) => c.__t === 'CreateChannelMembership')).toBe(false);
  });

  it('is not vacuous: the same conversation unarchived reaches the add', async () => {
    archived = false;
    await handler(event).catch(() => undefined);
    expect(mockChime.mock.calls.some(([c]) => c.__t === 'CreateChannelMembership')).toBe(true);
  });
});
