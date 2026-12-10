/**
 * AN INTENT ASKS FOR ITS CONTACT FORM (SPEC-EMBEDDABLE-WIDGET, "What a message asks for").
 *
 * An intent declares `contactForm: <kind>`; the router forwards it with the intent's response settings, and the final reply
 * carries it as `contactForm` on its Metadata, which the widget draws. The classifier's resolved intent decides it, never a
 * phrase in the reply (tenet D11). A malformed kind is refused on the write path and dropped on the read path.
 */
const mockMessagingSend = jest.fn();
let mockAnalyticsOn = false;

jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: jest.fn(() => ({ send: mockMessagingSend })),
  GetChannelMessageCommand: class { __type = 'Get'; constructor(public input: Record<string, unknown>) {} },
  UpdateChannelMessageCommand: class { __type = 'Update'; constructor(public input: Record<string, unknown>) {} },
  SendChannelMessageCommand: class { __type = 'Send'; constructor(public input: Record<string, unknown>) {} },
  ListChannelMessagesCommand: class { __type = 'List'; constructor(public input: Record<string, unknown>) {} },
  ChannelMessagePersistenceType: { PERSISTENT: 'PERSISTENT' },
  ChannelMessageType: { STANDARD: 'STANDARD' },
}));
jest.mock('@aws-sdk/client-bedrock-runtime', () => ({ BedrockRuntimeClient: jest.fn(() => ({ send: jest.fn() })), ConverseCommand: jest.fn(), ApplyGuardrailCommand: jest.fn() }));
jest.mock('@aws-sdk/client-s3', () => ({ S3Client: jest.fn(), PutObjectCommand: jest.fn(), GetObjectCommand: jest.fn() }));
jest.mock('@aws-sdk/client-lambda', () => ({ LambdaClient: jest.fn(() => ({ send: jest.fn() })), InvokeCommand: jest.fn(), InvocationType: { Event: 'Event' } }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: jest.fn() })) },
  GetCommand: jest.fn(), PutCommand: jest.fn(), UpdateCommand: jest.fn(), QueryCommand: jest.fn(), ScanCommand: jest.fn(), DeleteCommand: jest.fn(),
}));
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }));
jest.mock('../../lambda/src/lib/battle-state', () => ({
  markBotWaitingForUser: jest.fn(), getBotRow: jest.fn().mockResolvedValue(null), computeActiveResponseMs: () => 0,
  transitionBotState: jest.fn(), readBattleRows: jest.fn().mockResolvedValue([]), allBotsTerminal: jest.fn(() => false),
}));
jest.mock('../../lambda/src/lib/message-analytics', () => ({
  writeMessageAnalytics: jest.fn().mockResolvedValue(undefined),
  messageAnalyticsEnabled: () => mockAnalyticsOn,
}));

import { finalizePlaceholderResponse } from '../../lambda/src/lib/async-processor-core';
import { parseIntentPack, responseSettingsForIntent, validateIntentPackBody } from '../../lambda/src/lib/intent-pack';

const CHANNEL = 'arn:aws:chime:us-east-1:111:app-instance/i/channel/c1';
const BOT = 'arn:aws:chime:us-east-1:111:app-instance/i/bot/b';
const USER = 'arn:aws:chime:us-east-1:111:app-instance/user/u1';

const intent = (over: Record<string, unknown>) => ({ key: 'contact_owner', description: 'Wants to reach the owner', keywords: ['contact'], delivery: 'PLACEHOLDER_UPDATE', ...over });

describe('the declaration', () => {
  it('is kept on read and forwarded with the intent\'s response settings', () => {
    const pack = parseIntentPack(JSON.stringify({ extends: 'default', intents: [intent({ contactForm: 'recruiter' })] }));
    expect(responseSettingsForIntent('contact_owner', pack)).toEqual({ contactForm: 'recruiter' });
    expect(responseSettingsForIntent('general', pack)).toEqual({});
  });

  it('DENY: a malformed kind is refused on write and dropped on read', () => {
    for (const bad of ['Recruiter', '<!--x-->', 'a b', 'x'.repeat(33), true, 7]) {
      expect(validateIntentPackBody({ extends: 'default', intents: [intent({ contactForm: bad })] }).join('\n')).toMatch(/contactForm must be a form kind/);
      const pack = parseIntentPack(JSON.stringify({ extends: 'default', intents: [intent({ contactForm: bad })] }));
      expect(responseSettingsForIntent('contact_owner', pack)).toEqual({});
    }
    expect(validateIntentPackBody({ extends: 'default', intents: [intent({ contactForm: 'general' })] })).toEqual([]);
  });
});

describe('the final reply', () => {
  const finalize = (responseSettings?: Record<string, unknown>) => finalizePlaceholderResponse({
    event: { channelArn: CHANNEL, correlationId: 'c', userMessage: 'how do I reach you?', classification: 'guest', botArn: BOT, senderArn: USER, intent: 'contact_owner', ...(responseSettings ? { responseSettings } : {}) },
    response: 'Leave your details below and the owner will be in touch.',
    model: 'm', inputTokens: 1, outputTokens: 1, bedrockTime: 1, messageId: 'placeholder', guardMs: 1, placeholderResolveMs: 1, conversationHistoryLength: 1, startTime: Date.now(),
  } as never);
  const finalMetadata = (): Record<string, unknown> => {
    const update = mockMessagingSend.mock.calls.map((c) => c[0]).filter((c) => c?.__type === 'Update' && c.input.MessageId === 'placeholder').pop();
    return JSON.parse(update.input.Metadata as string);
  };
  beforeEach(() => {
    mockMessagingSend.mockReset().mockImplementation((cmd: { __type: string }) => Promise.resolve(cmd.__type === 'Get' ? { ChannelMessage: {} } : {}));
  });

  it.each([false, true])('carries the intent\'s form on its Metadata (out-of-band analytics %s)', async (on) => {
    mockAnalyticsOn = on;
    await finalize({ contactForm: 'recruiter' });
    expect(finalMetadata().contactForm).toBe('recruiter');
  });

  it('asks for no form where the intent declares none', async () => {
    mockAnalyticsOn = true;
    await finalize();
    expect(finalMetadata()).not.toHaveProperty('contactForm');
  });
});
