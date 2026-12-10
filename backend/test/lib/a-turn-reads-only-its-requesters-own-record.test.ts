/**
 * A TURN READS ONLY ITS REQUESTER'S OWN RECORD (tenets D1, D3). A per-person context source (the user-profile table, which also
 * holds each person's contact rows) was granted to the turn session on the whole table, so only code held a turn to the
 * person who asked. Now the router records the requester with the turn, the vend tags the session with it, and the grant
 * reads at that key alone (`dynamodb:LeadingKeys`). A turn no person started carries no tag, and every such read is refused.
 */
const mockDdbSend = jest.fn();
const mockSsmSend = jest.fn();
const mockStsSend = jest.fn();
jest.mock('@aws-sdk/client-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/client-dynamodb');
  return { ...actual, DynamoDBClient: jest.fn(() => ({ send: mockDdbSend })) };
});
jest.mock('@aws-sdk/client-ssm', () => {
  const actual = jest.requireActual('@aws-sdk/client-ssm');
  return { ...actual, SSMClient: jest.fn(() => ({ send: mockSsmSend })) };
});
jest.mock('@aws-sdk/client-sts', () => {
  const actual = jest.requireActual('@aws-sdk/client-sts');
  return { ...actual, STSClient: jest.fn(() => ({ send: mockStsSend })) };
});
jest.unmock('../../lambda/src/lib/turn-routing');

const OPS_BOT = 'arn:aws:chime:us-east-1:111122223333:app-instance/app-1/bot/bot-ops-5678';
process.env.CLASSIFICATION = 'premium';
process.env.TURN_ROUTING_TABLE = 'routing-premium';
process.env.ACTING_ROLE_ARN = 'arn:aws:iam::111122223333:role/agent-echelon/assistant/acting';
process.env.SSM_ROOT = '/agent-echelon';
process.env.GRANT_POLICY_PREFIX = 'arn:aws:iam::111122223333:policy/AgentEchelonAssistantGrant-premium-';
process.env.GRANT_EDGES = JSON.stringify(['base', 'speak', 'utility', 'context', 'platform', 'telemetry', 'models-all', 'models-haiku', 'models-sonnet', 'models-opus']);
process.env.GRANT_ROUTED_MODELS = JSON.stringify(['haiku', 'sonnet']);
process.env.GRANT_DEFAULT_IMAGE_MODEL = '';

import { PutItemCommand } from '@aws-sdk/client-dynamodb';
import { handler as vend, resetVendCaches } from '../../lambda/src/assistant-vend';
import { recordTurnRouting, readTurnRouting } from '../../lambda/src/lib/turn-routing';
import { contextSourceGrant } from '../../lib/config/context-sources';

const routingItem = (requester?: string) => ({ Item: {
  correlationId: { S: 'corr-1' }, botArn: { S: OPS_BOT }, classification: { S: 'premium' },
  ...(requester !== undefined ? { requester: { S: requester } } : {}),
  createdAt: { S: new Date().toISOString() }, expiresAt: { N: String(Math.floor(Date.now() / 1000) + 600) },
} });
const tagsOf = (call: number) => {
  const inputs = mockStsSend.mock.calls.map((c) => c[0]).filter((cmd) => cmd?.constructor?.name === 'AssumeRoleCommand').map((cmd) => cmd.input);
  return Object.fromEntries((inputs[call].Tags as Array<{ Key: string; Value: string }>).map((t) => [t.Key, t.Value]));
};

beforeEach(() => {
  mockDdbSend.mockReset(); mockSsmSend.mockReset(); mockStsSend.mockReset();
  resetVendCaches();
  mockSsmSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetParameterCommand'
    ? { Parameter: { Value: JSON.stringify({ modelKey: 'sonnet', tools: ['load_company_context'] }), Version: 7 } }
    : { Parameters: [{ Value: JSON.stringify({ botArn: OPS_BOT, assistant: 'ops-premium', role: 'ops' }) }] }));
  mockStsSend.mockResolvedValue({ Credentials: { AccessKeyId: 'AKIA', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(Date.now() + 900_000) } });
});

describe('a turn reads only its requester\'s own record', () => {
  it('a per-person table is granted at the requester\'s key alone; a shared table is not narrowed', () => {
    const base = { key: 'k', title: 't', description: 'd', useWhen: 'u', type: 'dynamodb-table', arn: 'arn:aws:dynamodb:us-east-1:1:table/profiles', locator: 'profiles', fields: {} } as any;
    expect(contextSourceGrant({ ...base, perPerson: true })[0].conditions)
      .toEqual({ 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['${aws:PrincipalTag/requester}'] } });
    expect(contextSourceGrant(base)[0].conditions).toBeUndefined();
  });

  it('the routing record carries the requester the router wrote', async () => {
    mockDdbSend.mockResolvedValueOnce({});
    await recordTurnRouting({ send: mockDdbSend } as any, 'routing-premium', { correlationId: 'corr-1', botArn: OPS_BOT, classification: 'premium', requester: 'person-a' });
    const put = mockDdbSend.mock.calls[0][0] as PutItemCommand;
    expect(put.input.Item?.requester).toEqual({ S: 'person-a' });
    mockDdbSend.mockResolvedValueOnce(routingItem('person-a'));
    expect((await readTurnRouting({ send: mockDdbSend } as any, 'routing-premium', 'corr-1'))?.requester).toBe('person-a');
  });

  it('the vend tags the session with the requester, and two people\'s turns never share a session', async () => {
    mockDdbSend.mockResolvedValueOnce(routingItem('person-a'));
    expect(await vend({ correlationId: 'corr-1' })).toMatchObject({ ok: true });
    mockDdbSend.mockResolvedValueOnce(routingItem('person-b'));
    expect(await vend({ correlationId: 'corr-1' })).toMatchObject({ ok: true });
    expect(tagsOf(0).requester).toBe('person-a');
    expect(tagsOf(1).requester).toBe('person-b');
  });

  it('DENY: a turn no person started carries no requester, so a per-person read is refused', async () => {
    mockDdbSend.mockResolvedValueOnce(routingItem());
    expect(await vend({ correlationId: 'corr-1' })).toMatchObject({ ok: true });
    expect(tagsOf(0)).not.toHaveProperty('requester');
  });

  it('DENY: a requester that is not an AppInstanceUser id is never a tag', async () => {
    mockDdbSend.mockResolvedValueOnce(routingItem('a*b'));
    expect(await vend({ correlationId: 'corr-1' })).toMatchObject({ ok: true });
    expect(tagsOf(0)).not.toHaveProperty('requester');
  });
});
