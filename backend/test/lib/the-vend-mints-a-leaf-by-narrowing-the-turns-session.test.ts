/**
 * THE VEND MINTS A LEAF SESSION BY NARROWING THE TURN'S OWN (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 7, tenet D4).
 *
 * Same acting role, same tags, a subset of the turn session's edges, the `leaf` tag the boundary reads, and an inline
 * policy that only denies; refused outright when the assistant's approved version does not declare the leaf.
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

import { handler as vend, resetVendCaches } from '../../lambda/src/assistant-vend';

const DEFINITION = {
  modelKey: 'sonnet',
  models: { default: 'sonnet', classifier: 'haiku' },
  tools: ['load_company_context', 'read_deployment_health'],
  delegation: { incident: { maxLeaves: 3, leafModelKey: 'haiku', leafTools: ['load_company_context', 'read_deployment_health'], briefing: 'b', nodeTimeoutMs: 60000, timeoutMs: 120000 } },
};

const inputsOf = (send: jest.Mock, name: string) =>
  send.mock.calls.map((c) => c[0]).filter((cmd) => cmd?.constructor?.name === name).map((cmd) => cmd.input);

beforeEach(() => {
  mockDdbSend.mockReset(); mockSsmSend.mockReset(); mockStsSend.mockReset();
  resetVendCaches();
  mockDdbSend.mockResolvedValue({ Item: {
    correlationId: { S: 'corr-1' }, botArn: { S: OPS_BOT }, classification: { S: 'premium' },
    createdAt: { S: new Date().toISOString() }, expiresAt: { N: String(Math.floor(Date.now() / 1000) + 600) },
  } });
  mockSsmSend.mockImplementation(async (cmd: { constructor: { name: string } }) => (cmd.constructor.name === 'GetParameterCommand'
    ? { Parameter: { Value: JSON.stringify(DEFINITION), Version: 7 } }
    : { Parameters: [{ Value: JSON.stringify({ botArn: OPS_BOT, assistant: 'ops-premium', role: 'ops' }) }] }));
  mockStsSend.mockResolvedValue({ Credentials: { AccessKeyId: 'AKIA', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(Date.now() + 900_000) } });
});

describe('the vend mints a leaf by narrowing the turn\'s session', () => {
  it('the same role and tags, the leaf tag, a subset of the turn\'s edges and an inline policy that only denies', async () => {
    const turn = await vend({ correlationId: 'corr-1' });
    expect(turn).toMatchObject({ ok: true });
    const turnCall = inputsOf(mockStsSend, 'AssumeRoleCommand')[0];
    const leaf = await vend({ correlationId: 'corr-1', leaf: { modelKey: 'haiku', tools: ['load_company_context', 'read_deployment_health'] } });
    expect(leaf).toMatchObject({ ok: true, assistant: 'ops-premium', role: 'ops', grants: ['models-haiku', 'context', 'telemetry'] });
    const leafCall = inputsOf(mockStsSend, 'AssumeRoleCommand')[1];
    expect(leafCall.RoleArn).toBe(turnCall.RoleArn);
    expect(leafCall.Tags).toEqual([...turnCall.Tags, { Key: 'leaf', Value: 'true' }]);
    const turnArns = new Set(turnCall.PolicyArns.map((p: { arn: string }) => p.arn));
    for (const { arn } of leafCall.PolicyArns) expect(turnArns.has(arn) || turnArns.has(`${process.env.GRANT_POLICY_PREFIX}models-all`)).toBe(true);
    expect(leafCall.PolicyArns.map((p: { arn: string }) => p.arn)).not.toContain(`${process.env.GRANT_POLICY_PREFIX}base`);
    const inline = JSON.parse(leafCall.Policy);
    expect(inline.Statement.every((s: { Effect: string }) => s.Effect === 'Deny')).toBe(true);
    expect(leafCall.DurationSeconds).toBe(900);
  });

  it('DENY: a leaf model the assistant\'s version does not route to is refused, and nothing is assumed', async () => {
    const out = await vend({ correlationId: 'corr-1', leaf: { modelKey: 'opus', tools: [] } });
    expect(out).toMatchObject({ ok: false, reason: expect.stringMatching(/not one the assistant's version answers on/) });
    expect(inputsOf(mockStsSend, 'AssumeRoleCommand')).toHaveLength(0);
  });

  it('DENY: a leaf tool not on the assistant is refused, and nothing is assumed', async () => {
    const out = await vend({ correlationId: 'corr-1', leaf: { modelKey: 'haiku', tools: ['load_platform_info'] } });
    expect(out).toMatchObject({ ok: false });
    expect(inputsOf(mockStsSend, 'AssumeRoleCommand')).toHaveLength(0);
  });

  it('DENY: a leaf on a speak route is refused', async () => {
    const out = await vend({ correlationId: 'speak-1', leaf: { modelKey: 'haiku', tools: [] } });
    expect(out).toMatchObject({ ok: false });
  });
});
