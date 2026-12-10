/**
 * THE ARCHIVE KEEPS EACH FAN-OUT'S EXCHANGE (DESIGN-MULTI-AGENT-STRANDS-RUNTIME, "What the archive keeps of a fan-out").
 *
 * The exchange is one platform fact on the stream the conversation archive reads: the subtasks, each leaf's briefing as
 * sent and its result as collation received it, the collation's input, linked to the reply's message id and the fan-out id,
 * filed against the conversation, its classification and the person who asked. Archival projects it as it projects every
 * fact. It is read only through the conversation's message read: DENY to a reader outside the conversation's
 * classification, DENY to a team whose assistant did not run it, and a team read needs a stated, recorded reason. Nothing of
 * the exchange is written only to logs: the coordinator archives it on both its endings and logs none of its text.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const mockExchange = jest.fn();
const mockHistory = jest.fn();
const mockConversations = jest.fn();
jest.mock('../lambda/src/lib/data-plane-client.js', () => ({
  hasDataPlane: () => true,
  adminListConversations: (...a: unknown[]) => mockConversations(...a),
  adminListMessages: jest.fn().mockResolvedValue([]),
  adminMembershipHistory: (...a: unknown[]) => mockHistory(...a),
  adminFanOutExchange: (...a: unknown[]) => mockExchange(...a),
}));
jest.mock('@aws-sdk/client-athena', () => ({
  AthenaClient: jest.fn(() => ({ send: jest.fn() })),
  StartQueryExecutionCommand: jest.fn(),
  GetQueryExecutionCommand: jest.fn(),
  GetQueryResultsCommand: jest.fn(),
  QueryExecutionState: { SUCCEEDED: 'SUCCEEDED', FAILED: 'FAILED', CANCELLED: 'CANCELLED' },
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({ send: jest.fn().mockResolvedValue({ Parameter: { Value: '' } }) })),
  GetParameterCommand: jest.fn(),
}), { virtual: true });
let mockCallerScope: unknown = null;
jest.mock('../lambda/src/lib/caller-scope.js', () => ({
  ...jest.requireActual('../lambda/src/lib/caller-scope.js'),
  scopeForRequest: () => mockCallerScope,
}));
const mockScope = jest.fn();
jest.mock('../lambda/src/lib/assistant-scope.js', () => ({
  ...jest.requireActual('../lambda/src/lib/assistant-scope.js'),
  requireOwnedAssistant: (...a: unknown[]) => mockScope(...a),
}));
const mockRecordAccess = jest.fn().mockResolvedValue({});
jest.mock('../lambda/src/lib/access-log.js', () => ({
  ...jest.requireActual('../lambda/src/lib/access-log.js'),
  recordAccess: (...a: unknown[]) => mockRecordAccess(...a),
}));

const APP = 'arn:aws:chime:us-east-1:1:app-instance/app';
const BOT = `${APP}/bot/ops-premium`;
process.env.APP_INSTANCE_ARN = APP;
process.env.AURORA_DATA_PLANE_ARN = 'arn:aws:lambda:us-east-1:1:function:data-plane';
process.env.ADMIN_GROUP_NAMES = 'admins';
process.env.ADMIN_IAM_ENFORCEMENT = 'true';

import { handler } from '../lambda/src/admin-conversations';
import { fanOutFactOf, archiveFanOut, FAN_OUT_FACT_BUDGET, ARCHIVE_TEXT_MAX } from '../lambda/src/lib/fan-out-archive';
import { PLATFORM_FACT_EVENT_TYPES } from '../lambda/src/lib/archive-facts';
import type { LeafResult } from '../lambda/src/lib/fan-out-delegation';

const CHANNEL_ID = 'conv-1';
const CHANNEL_ARN = `${APP}/channel/${CHANNEL_ID}`;
const INPUT = {
  fanOutId: 'corr-1', channelArn: CHANNEL_ARN, classification: 'premium', assistant: 'ops-premium', intent: 'incident',
  askerArn: `${APP}/user/person-7`, replyMessageId: 'm-1', purpose: 'first look',
  subtasks: [{ key: 'metrics', task: 'read the alarm metrics' }, { key: 'changes', task: 'read recent changes', tools: ['read_deployment_health'] }],
  block: { maxLeaves: 3, leafModelKey: 'haiku', leafTools: ['read_deployment_health'] },
  briefs: [
    { key: 'metrics', systemPrompt: 'Investigate.\nYour subtask (metrics): read the alarm metrics', tools: ['read_deployment_health'], modelId: 'us.haiku' },
    { key: 'changes', systemPrompt: 'Investigate.\nYour subtask (changes): read recent changes', tools: ['read_deployment_health'], modelId: 'us.haiku' },
  ],
  results: new Map<string, LeafResult | undefined>([
    ['metrics', { key: 'metrics', status: 'completed', summary: 'errors doubled', draft: { text: 'Errors doubled at 10:02.' }, proposals: [{ kind: 'request_person', payload: {} }] }],
    ['changes', undefined],
  ]),
  rows: [{ key: 'metrics', status: 'completed' as const }, { key: 'changes', status: 'failed' as const, error: 'the leaf timed out' }],
  collate: { kind: 'partial', prompt: 'You ran 2 parallel subtasks for: first look.' },
  ending: 'completed' as const,
  at: '2026-11-29T10:05:00.000Z',
};

describe('the fact', () => {
  it('carries the subtasks, each leaf\'s briefing and result, and the collation\'s input, linked to the reply and the fan-out', () => {
    const fact = fanOutFactOf(INPUT);
    expect(fact).toMatchObject({
      factId: 'corr-1#exchange', fanOutId: 'corr-1', channelArn: CHANNEL_ARN, classification: 'premium', replyMessageId: 'm-1',
      personId: 'person-7', assistant: 'ops-premium', ending: 'completed',
      subtasks: [{ key: 'metrics', task: 'read the alarm metrics' }, { key: 'changes', task: 'read recent changes', tools: ['read_deployment_health'] }],
      collate: { kind: 'partial', prompt: 'You ran 2 parallel subtasks for: first look.' },
    });
    expect(fact.leaves).toEqual([
      {
        key: 'metrics', status: 'completed',
        briefing: { prompt: INPUT.briefs[0].systemPrompt, tools: ['read_deployment_health'], modelId: 'us.haiku' },
        result: { status: 'completed', summary: 'errors doubled', draft: 'Errors doubled at 10:02.', proposals: [{ kind: 'request_person', payload: {} }] },
      },
      { key: 'changes', status: 'failed', error: 'the leaf timed out', briefing: { prompt: INPUT.briefs[1].systemPrompt, tools: ['read_deployment_health'], modelId: 'us.haiku' }, result: null },
    ]);
  });

  it('is one record on the archive\'s stream, keyed by the conversation, of the platform\'s own fact type', async () => {
    process.env.FACT_STREAM_NAME = 'chime-messaging-test';
    const send = jest.fn().mockResolvedValue({});
    expect(await archiveFanOut(INPUT, { send })).toBe(true);
    const cmd = send.mock.calls[0][0].input;
    expect(cmd.StreamName).toBe('chime-messaging-test');
    expect(cmd.PartitionKey).toBe(CHANNEL_ARN);
    const rec = JSON.parse(Buffer.from(cmd.Data).toString('utf8'));
    expect(rec.EventType).toBe('AE_FAN_OUT');
    expect(PLATFORM_FACT_EVENT_TYPES).toContain('AE_FAN_OUT');
    delete process.env.FACT_STREAM_NAME;
  });

  it('stays inside the stream\'s record limit at the largest fan-out a version may declare', () => {
    const big = 'x'.repeat(ARCHIVE_TEXT_MAX * 3);
    const keys = Array.from({ length: 10 }, (_, i) => `leaf-${i}`);
    const fact = fanOutFactOf({
      ...INPUT,
      subtasks: keys.map((key) => ({ key, task: big })),
      briefs: keys.map((key) => ({ key, systemPrompt: big, tools: [], modelId: 'us.haiku' })),
      results: new Map(keys.map((key) => [key, { key, status: 'completed' as const, summary: big, draft: { text: big } }])),
      rows: keys.map((key) => ({ key, status: 'completed' as const })),
      collate: { kind: 'complete', prompt: big.repeat(4) },
    });
    expect(Buffer.byteLength(JSON.stringify({ EventType: 'AE_FAN_OUT', Payload: fact }))).toBeLessThan(FAN_OUT_FACT_BUDGET);
  });

  it('archival projects it as every fact: filed against the conversation, its classification and the person who asked', async () => {
    const { transformToMessageRecord } = await import('../lambda/src/analytics-aurora/kinesis-archival');
    const fact = fanOutFactOf(INPUT);
    const row = await transformToMessageRecord({ EventType: 'AE_FAN_OUT', Payload: fact } as never);
    expect(row).toMatchObject({
      event_type: 'AE_FAN_OUT', message_id: 'AE_FAN_OUT-corr-1#exchange', channel_arn: CHANNEL_ARN,
      person_id: 'person-7', conversation_classification: 'premium',
    });
    expect((row as { metadata: Record<string, unknown> }).metadata).toMatchObject({ fanOutId: 'corr-1', replyMessageId: 'm-1' });
  });
});

const read = (opts: { team?: boolean; query?: Record<string, string> | null } = {}): APIGatewayProxyEvent => ({
  httpMethod: 'GET',
  path: opts.team ? `/admin/assistants/ops-premium/conversations/${CHANNEL_ID}/messages` : `/admin/conversations/${CHANNEL_ID}/messages`,
  headers: { origin: 'http://localhost:5173' },
  pathParameters: { channelId: CHANNEL_ID, ...(opts.team ? { assistant: 'ops-premium' } : {}) },
  queryStringParameters: opts.query === undefined ? { fanOutId: 'corr-1', reason: 'incident review' } : opts.query,
  requestContext: { identity: { userArn: 'arn:aws:sts::1:assumed-role/agent-echelon-admin-console/console-sub@premium' } },
} as unknown as APIGatewayProxyEvent);
const body = (res: { body: string }) => JSON.parse(res.body);

describe('the read, through the conversation\'s message read', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCallerScope = null;
    mockRecordAccess.mockResolvedValue({});
    mockScope.mockResolvedValue(null);
    mockExchange.mockResolvedValue(fanOutFactOf(INPUT));
    mockConversations.mockResolvedValue({ conversations: [{ channelArn: CHANNEL_ARN, metadata: { modelTier: 'premium' } }], total: 1 });
    mockHistory.mockResolvedValue([{ action: 'joined', memberArn: BOT, timestamp: '2026-11-29T09:00:00.000Z' }]);
  });

  it('an admin reads the exchange of this conversation, by the conversation and the id together', async () => {
    const res = await handler(read({ query: { fanOutId: 'corr-1' } }));
    expect(res.statusCode).toBe(200);
    expect(body(res).fanOut.leaves[0].briefing.prompt).toContain('read the alarm metrics');
    expect(mockExchange).toHaveBeenCalledWith(CHANNEL_ARN, 'corr-1');
  });

  it('DENY: a reader outside the conversation\'s classification reads nothing', async () => {
    mockCallerScope = ['basic', 'standard'];
    const res = await handler(read({ query: { fanOutId: 'corr-1' } }));
    expect(res.statusCode).toBe(403);
    expect(mockExchange).not.toHaveBeenCalled();
  });

  it('DENY: an exchange the archive files under another conversation is not found', async () => {
    mockExchange.mockResolvedValue({ ...fanOutFactOf(INPUT), channelArn: `${APP}/channel/other` });
    expect((await handler(read({ query: { fanOutId: 'corr-1' } }))).statusCode).toBe(404);
  });

  it('a team reads its own assistant\'s fan-out with a stated reason, recorded before anything is returned', async () => {
    mockScope.mockResolvedValue({ assistant: 'ops-premium', bots: [{ assistant: 'ops-premium', botArn: BOT, classification: 'premium' }] });
    const res = await handler(read({ team: true }));
    expect(res.statusCode).toBe(200);
    expect(mockRecordAccess).toHaveBeenCalledWith(expect.objectContaining({ _auditEvent: 'team_fan_out_read', fanOutId: 'corr-1', reason: 'incident review', assistant: 'ops-premium' }));
  });

  it('DENY: a team whose assistant did not run the fan-out reads nothing, and is told nothing exists', async () => {
    mockScope.mockResolvedValue({ assistant: 'finance', bots: [{ assistant: 'finance', botArn: BOT, classification: 'premium' }] });
    const res = await handler({ ...read({ team: true }), path: `/admin/assistants/finance/conversations/${CHANNEL_ID}/messages` } as APIGatewayProxyEvent);
    expect(res.statusCode).toBe(404);
    expect(body(res).code).toBe('FAN_OUT_NOT_FOUND');
    expect(mockRecordAccess).not.toHaveBeenCalled();
  });

  it('DENY: a team read without a reason reads nothing', async () => {
    mockScope.mockResolvedValue({ assistant: 'ops-premium', bots: [{ assistant: 'ops-premium', botArn: BOT, classification: 'premium' }] });
    const res = await handler(read({ team: true, query: { fanOutId: 'corr-1' } }));
    expect(res.statusCode).toBe(400);
    expect(mockExchange).not.toHaveBeenCalled();
  });

  it('DENY: a team whose assistant was never in the conversation is told nothing exists', async () => {
    mockScope.mockResolvedValue({ assistant: 'ops-premium', bots: [{ assistant: 'ops-premium', botArn: BOT, classification: 'premium' }] });
    mockHistory.mockResolvedValue([]);
    expect((await handler(read({ team: true }))).statusCode).toBe(404);
    expect(mockExchange).not.toHaveBeenCalled();
  });
});

describe('nothing of the exchange is written only to logs', () => {
  const coordinator = fs.readFileSync(path.join(__dirname, '../lambda/src/fan-out-coordinator.ts'), 'utf8');
  it('the coordinator archives the exchange on each of its endings', () => {
    // Completed by the coordinator, recovered with the fail-soft line, and completed by recovery once the reply was posted.
    expect(coordinator.match(/await archiveFanOut\(/g)).toHaveLength(3);
  });
  it('no fan-out module logs a briefing, a draft, a prompt or a result', () => {
    const lib = path.join(__dirname, '../lambda/src/lib');
    const files = [path.join(__dirname, '../lambda/src/fan-out-coordinator.ts'), ...fs.readdirSync(lib).filter((f) => /^fan-out-.*\.ts$/.test(f) && !f.endsWith('.d.ts')).map((f) => path.join(lib, f))];
    for (const f of files) {
      for (const call of fs.readFileSync(f, 'utf8').match(/console\.(log|warn|error)\([^;]*\);/g) ?? []) {
        expect(call).not.toMatch(/systemPrompt|briefs|draft|\.prompt|results|summary|\.task\b/);
      }
    }
  });
});
