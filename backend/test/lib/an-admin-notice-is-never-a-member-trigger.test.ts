/**
 * AN ADMIN NOTICE IS NEVER A MEMBER'S TRIGGER (DESIGN-EVENT-TARGETS 13.3, layer two of each crossing; SPEC-WORKFLOWS-AND-TASKS WT131).
 *
 * Layer one is the bus: `ae.alert` travels only on the admin notice bus, whose rules only a deploy writes and whose only target is
 * the admin notice run (`only-a-raiser-puts-an-admin-notice.test.ts`). This file proves the handler layer, each case a refusal:
 *  - DENY: a member router's rule and watch handlers refuse a payload whose source is `ae.alert`, in any spelling, directly after
 *    the malformed check and before any binding, record or tag read.
 *  - DENY: the trigger service attaches no pattern that could match a notice, from any branch: an exact source in any case, a
 *    copied rule naming it, a pattern with no source or a non-exact source.
 *  - DENY: the trigger service attaches no trigger on the admin plane: neither at an admin-plane classification nor for an
 *    admin-plane assistant.
 */
const mockRequireAdmin = jest.fn();
const mockChimeSend = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a) }));
jest.mock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: jest.fn(async () => undefined) }));
jest.mock('../../lambda/src/lib/chime/clients', () => ({ chimeMessagingClient: () => ({ send: (...a: unknown[]) => mockChimeSend(...a) }) }));

import type { APIGatewayProxyEvent } from 'aws-lambda';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SSMClient } from '@aws-sdk/client-ssm';
import { isAdminNoticeSource, patternCouldMatchAdminNotice } from '../../lambda/src/lib/admin-notice-types';
import { handleRuleEvent, handleWatchEvent } from '../../lambda/src/lib/router/watch-events';

const ebSend = jest.spyOn(EventBridgeClient.prototype, 'send') as unknown as jest.Mock;
const lambdaSend = jest.spyOn(LambdaClient.prototype, 'send') as unknown as jest.Mock;
const ssmSend = jest.spyOn(SSMClient.prototype, 'send') as unknown as jest.Mock;
let handler: (e: APIGatewayProxyEvent) => Promise<{ statusCode: number; body: string }>;
let copiedPattern: Record<string, unknown> = {};
let warn: jest.SpyInstance;

beforeAll(async () => {
  process.env.APP_INSTANCE_ARN = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
  process.env.EVENT_TRIGGER_RULE_PREFIX = 'ae';
  process.env.EVENT_POLICY_PARAM = '/ae/event-policy';
  process.env.TYPED_CREATOR_NAME_PATTERN = 'ae-{classification}-TypedConversationFromEvent';
  process.env.EVENT_TRIGGER_RELAY_NAME_PATTERN = 'ae-{classification}-Relay';
  const tags = jest.requireActual('../../lambda/src/lib/channel-classification');
  jest.spyOn(tags, 'readChannelTags').mockImplementation(async () => ({}));
  ({ handler } = await import('../../lambda/src/event-triggers-api'));
});

beforeEach(() => {
  jest.clearAllMocks();
  warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
  mockRequireAdmin.mockResolvedValue({ claims: { actor: 'admin-1' } });
  ssmSend.mockRejectedValue(Object.assign(new Error('nf'), { name: 'ParameterNotFound' }));
  lambdaSend.mockResolvedValue({ Payload: Buffer.from(JSON.stringify({ ok: true })) });
  copiedPattern = { source: ['ae.alert'], 'detail-type': ['assistant_error'] };
  ebSend.mockImplementation(async (cmd: { constructor: { name: string } }) => {
    if (cmd.constructor.name === 'DescribeRuleCommand') return { EventPattern: JSON.stringify(copiedPattern) };
    if (cmd.constructor.name === 'ListRulesCommand') return { Rules: [] };
    throw new Error(`nothing may be written: ${cmd.constructor.name}`);
  });
});
afterEach(() => warn.mockRestore());

const writes = () => ebSend.mock.calls.map(([c]) => (c as { constructor: { name: string } }).constructor.name).filter((n) => /^(Put|Delete|Remove|Tag)/.test(n));

describe('the source, in any spelling, and a pattern that could match it', () => {
  it.each(['ae.alert', 'AE.ALERT', ' ae.alert ', 'Ae.Alert'])('%j is a notice source', (s) => expect(isAdminNoticeSource(s)).toBe(true));
  it.each(['ae.ops', 'ae.alerts', 'aws.cloudwatch', '', 42])('%j is not', (s) => expect(isAdminNoticeSource(s)).toBe(false));
  it.each([
    ['no source', {}],
    ['an empty source', { source: [] }],
    ['a prefix', { source: [{ prefix: 'ae.' }] }],
    ['an anything-but', { source: [{ 'anything-but': ['ae.ops'] }] }],
    ['the notice source among others', { source: ['ae.ops', 'AE.alert'] }],
  ])('DENY: %s could match a notice', (_l, p) => expect(patternCouldMatchAdminNotice(p)).toBe(true));
  it('an exact list of other sources could not', () => expect(patternCouldMatchAdminNotice({ source: ['ae.ops', 'aws.cloudwatch'] })).toBe(false));
});

describe('DENY: a member router refuses a notice before any read', () => {
  it.each(['ae.alert', 'AE.Alert'])('the rule handler, source %j', async (source) => {
    const confirms = jest.fn();
    const out = await handleRuleEvent({ rule: 'abcdef012345', channelArn: 'arn:c', workflow: 'w', source, detailType: 'assistant_error', at: new Date().toISOString() }, { confirms: confirms as never });
    expect(out).toEqual({ ran: false, reason: 'a platform notice runs only in the admin notifications conversation' });
    expect(confirms).not.toHaveBeenCalled();
  });

  it.each(['ae.alert', 'AE.Alert'])('the watch handler, source %j', async (source) => {
    const binding = jest.fn();
    const out = await handleWatchEvent({ rule: 'abcdef012345', source, detailType: 'assistant_error', at: new Date().toISOString() }, { binding: binding as never });
    expect(out.ran).toBe(false);
    expect(binding).not.toHaveBeenCalled();
  });
});

describe('DENY: the trigger service attaches nothing a notice could reach', () => {
  const attach = (body: Record<string, unknown>, classification = 'premium') => handler({
    httpMethod: 'POST', resource: '/admin/event-triggers/{typeKey}/{classification}', headers: {},
    pathParameters: { typeKey: 'ops-team', classification }, requestContext: { accountId: '111122223333' },
    body: JSON.stringify({ workflow: 'incident-triage', ...body }),
  } as unknown as APIGatewayProxyEvent);

  it.each([
    ['a platform event naming it', { platformEvent: { source: 'ae.alert', detailType: 'assistant_error' } }, undefined],
    ['a copied rule naming it in another case', { rule: 'some-rule' }, { source: ['AE.ALERT'], 'detail-type': ['assistant_error'] }],
    ['a copied rule naming it among others', { rule: 'some-rule' }, { source: ['ae.ops', 'ae.alert'], 'detail-type': ['assistant_error'] }],
  ])('%s: refused, and nothing is written', async (_l, body, pattern) => {
    if (pattern) copiedPattern = pattern;
    const res = await attach(body);
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).error).toMatch(/admin notice is not a trigger/);
    expect(writes()).toEqual([]);
  });

  it('at an admin-plane classification: refused, and nothing is written', async () => {
    const res = await attach({ rule: 'some-rule' }, 'admin');
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('ADMIN_PLANE');
    expect(writes()).toEqual([]);
  });

  it('a listing at an admin-plane classification is not refused as an attach is, so a rule attached before can be found and removed', async () => {
    const res = await handler({
      httpMethod: 'GET', resource: '/admin/event-triggers/{typeKey}/{classification}', headers: {},
      pathParameters: { typeKey: 'ops-team', classification: 'admin' }, requestContext: { accountId: '111122223333' },
    } as unknown as APIGatewayProxyEvent);
    expect(JSON.parse(res.body).code).not.toBe('ADMIN_PLANE');
    expect(writes()).toEqual([]);
  });

  it('for an admin-plane assistant: refused, and nothing is written', async () => {
    const res = await attach({ rule: 'some-rule', assistant: 'admin-agent' });
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe('ADMIN_PLANE');
    expect(writes()).toEqual([]);
  });
});
