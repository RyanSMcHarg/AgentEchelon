/**
 * A FAN-OUT DRILLS DOWN TO EACH LEAF (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 8 and 8.1, migration 115).
 *
 * What it proves: a leaf's ledger entry carries every step it took (its model calls, each tool call with its outcome and
 * time, its guardrail findings on both sides, and the models a fallback moved it across), validated and capped; archival
 * writes them into the leaf's row; the drill reads one fan-out through the reply that recorded it, bound on a team's route
 * to the team's own assistant and its holder's clearance, so another team's leaves never appear; and the fan-out's cost is
 * exactly the sum of its leaves plus the orchestrator's own calls, priced by the one rate table a stage is priced by.
 */
import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEvent } from 'aws-lambda';

const mockDbQuery = jest.fn();
const batchInsert = jest.fn(async (..._args: unknown[]) => 0);
jest.mock('../../lambda/src/analytics-aurora/db-client', () => ({
  query: mockDbQuery,
  batchInsert: (...args: unknown[]) => batchInsert(...args),
  ensureSchema: jest.fn().mockResolvedValue(undefined),
  getClient: jest.fn(),
}));

process.env.ADMIN_IAM_ENFORCEMENT = 'true';

import { fanOutLeafOf, FAN_OUT_TOOL_CALLS_MAX, FAN_OUT_FINDINGS_MAX, FAN_OUT_FINDING_MAX, FAN_OUT_MODELS_MAX } from '../../lambda/src/lib/fan-out-ledger';
import { fanOutLeafRows, writeFanOutLeaves, FAN_OUT_LEAF_COLUMNS } from '../../lambda/src/analytics-aurora/fan-out-leaves';
import { handler, __setContentReadRecorder, fanOutDrillRows, stepCosts, stepFanOuts, ASSISTANT_FILTERED_QUERIES, FAN_OUT_LEAVES_SQL } from '../../lambda/src/analytics-aurora/analytics-query';
import { estimateStepCostUsd } from '../../lambda/src/lib/model-rate-table';
import { analyticsPathFor } from '../helpers/analytics-path';
import { edgeContext } from '../helpers/edge-context';

const SONNET = 'us.anthropic.claude-sonnet-4-6';
const HAIKU = 'us.anthropic.claude-3-haiku-20240307-v1:0';
const price = (modelId: string, tokensIn: number, tokensOut: number) => estimateStepCostUsd({ modelId, tokensIn, tokensOut })!;
const flat = (s: string) => s.replace(/\s+/g, ' ');

beforeEach(() => {
  mockDbQuery.mockReset().mockResolvedValue({ rows: [] });
  batchInsert.mockClear();
});

describe('a leaf entry records every step it took', () => {
  const leaf = fanOutLeafOf({
    key: 'metrics', status: 'completed', modelId: HAIKU, iterations: 3.4,
    toolCalls: [
      { tool: 'read_deployment_health', outcome: 'ok', ms: 412.6 },
      { tool: 'publish_dashboard', outcome: 'refused', ms: 0 },
      { tool: 'load_company_context', outcome: 'exploded', ms: -5 },
      { outcome: 'ok', ms: 1 },
      'junk',
    ],
    guardrail: { input: ['PROMPT_ATTACK:LOW', 7, ''], output: ['PII:EMAIL'] },
    modelsUsed: [SONNET, HAIKU, SONNET, ''],
  });

  it('keeps its iterations, each tool call in order, its guardrail findings and the models it ran on', () => {
    expect(leaf).toMatchObject({
      iterations: 3,
      toolCalls: [
        { tool: 'read_deployment_health', outcome: 'ok', ms: 413 },
        { tool: 'publish_dashboard', outcome: 'refused', ms: 0 },
        // An undeclared outcome reads as error, never as ran; a negative time reads as zero.
        { tool: 'load_company_context', outcome: 'error', ms: 0 },
      ],
      guardrail: { input: ['PROMPT_ATTACK:LOW'], output: ['PII:EMAIL'] },
      modelsUsed: [SONNET, HAIKU],
    });
  });

  it('caps every list: tool calls, findings per side, finding length and models', () => {
    const many = fanOutLeafOf({
      key: 'k', status: 'completed',
      toolCalls: Array.from({ length: 40 }, (_, i) => ({ tool: `t${i}`.padEnd(100, 'x'), outcome: 'ok', ms: i })),
      guardrail: { input: Array.from({ length: 30 }, (_, i) => `f${i}`.padEnd(500, 'y')) },
      modelsUsed: ['a', 'b', 'c', 'd', 'e', 'f'],
    })!;
    expect(many.toolCalls).toHaveLength(FAN_OUT_TOOL_CALLS_MAX);
    expect(many.toolCalls![0].tool.length).toBe(64);
    expect(many.guardrail!.input).toHaveLength(FAN_OUT_FINDINGS_MAX);
    expect(many.guardrail!.input![0].length).toBe(FAN_OUT_FINDING_MAX);
    expect(many.guardrail!.output).toBeUndefined();
    expect(many.modelsUsed).toHaveLength(FAN_OUT_MODELS_MAX);
  });

  it('a leaf with none of them carries none, so an older entry reads as it did', () => {
    const plain = fanOutLeafOf({ key: 'k', status: 'failed', error: 'timed out', toolCalls: 'x', guardrail: { input: [] }, modelsUsed: null })!;
    expect(plain).toEqual({ key: 'k', status: 'failed', error: 'timed out' });
  });
});

describe('archival writes the steps into the leaf row', () => {
  const records = [{
    channel_arn: 'arn:c', source_message_id: 'reply-1', created_at: '2026-11-29T10:00:00Z',
    fan_out: { fanOutId: 'corr-1', leaves: [
      { key: 'metrics', status: 'completed' as const, iterations: 2, toolCalls: [{ tool: 'read_deployment_health', outcome: 'ok' as const, ms: 300 }], guardrail: { output: ['PII:EMAIL'] }, modelsUsed: [SONNET, HAIKU] },
      { key: 'changes', status: 'failed' as const, error: 'timed out' },
    ] },
  }];

  it('the JSONB columns hold the validated arrays, and an absent step is NULL rather than empty', () => {
    const [a, b] = fanOutLeafRows(records);
    expect(a).toMatchObject({
      iterations: 2,
      tool_calls: JSON.stringify([{ tool: 'read_deployment_health', outcome: 'ok', ms: 300 }]),
      guardrail_findings: JSON.stringify({ output: ['PII:EMAIL'] }),
      models_used: JSON.stringify([SONNET, HAIKU]),
    });
    expect(b).toMatchObject({ iterations: null, tool_calls: null, guardrail_findings: null, models_used: null });
  });

  it('in the same idempotent insert as the leaf\'s cost', async () => {
    await writeFanOutLeaves(records);
    const [table, columns, , onConflict] = batchInsert.mock.calls[0] as [string, string[], unknown, string];
    expect(table).toBe('fan_out_leaves');
    expect(columns).toEqual([...FAN_OUT_LEAF_COLUMNS]);
    expect(columns).toEqual(expect.arrayContaining(['iterations', 'tool_calls', 'guardrail_findings', 'models_used']));
    expect(onConflict).toBe('ON CONFLICT (fan_out_id, leaf_key) DO NOTHING');
  });

  it('migration 115 adds the columns, idempotent and transaction-safe, with no backfill', () => {
    const sql = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/schema/115-a-leaf-records-every-step-it-took.sql'), 'utf8')
      .split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');
    for (const col of ['iterations INTEGER', 'tool_calls JSONB', 'guardrail_findings JSONB', 'models_used JSONB']) {
      expect(sql).toContain(`ALTER TABLE fan_out_leaves ADD COLUMN IF NOT EXISTS ${col};`);
    }
    expect(sql).not.toMatch(/CONCURRENTLY|UPDATE |INSERT /i);
  });
});

describe('the stage opens to its fan-outs', () => {
  it('each step that fanned out names its fan-outs, once each, read from the leaf rows', () => {
    const src = flat(fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/analytics-query.ts'), 'utf8'));
    expect(src).toContain('ARRAY_AGG(DISTINCT l.fan_out_id) AS fan_out_ids');
    expect(src).toContain("'fanOutIds', x.fan_out_ids,");
    const [s] = stepFanOuts([{ step: 'first-look', fanOuts: 2, completed: 3, partial: 0, failed: 0, fanOutIds: ['corr-b', 'corr-a', 7, ''] }]);
    expect(s.fanOutIds).toEqual(['corr-a', 'corr-b']);
  });
});

/** The fan-out the reply recorded, as the SQL returns it. */
const REPLY_ROW = {
  fan_out_id: 'corr-1', e2e_ms: 41_000, assistant: 'ops-premium', conversation_classification: 'premium',
  bedrock_model: SONNET, input_tokens: 5000, output_tokens: 800, model_ms: 3000, tool_ms: 200,
  leaves: [
    { key: 'metrics', status: 'completed', modelId: HAIKU, inputTokens: 2100, outputTokens: 300, modelMs: 800, toolMs: 400, iterations: 2,
      toolCalls: [{ tool: 'read_deployment_health', outcome: 'ok', ms: 400 }], guardrail: { input: [], output: [] }, modelsUsed: [], summary: 'Read the alarm.' },
    { key: 'runbook', status: 'completed', modelId: HAIKU, inputTokens: 1800, outputTokens: 250, modelMs: 700, toolMs: 300, iterations: 1,
      toolCalls: [], guardrail: { output: ['PII:EMAIL'] }, modelsUsed: [SONNET, HAIKU] },
    { key: 'changes', status: 'failed', error: 'timed out', modelMs: 0, toolMs: 0 },
  ],
};

describe("a fan-out's cost is its leaves plus the orchestrator's own calls", () => {
  const [drill] = fanOutDrillRows([REPLY_ROW]);

  it('each leaf is priced by the one rate table, and the total is the sum of the parts', () => {
    expect(drill.leaves[0].usd).toBeCloseTo(price(HAIKU, 2100, 300), 8);
    expect(drill.orchestrator.usd).toBeCloseTo(price(SONNET, 5000, 800), 8);
    expect(drill.totalUsd).toBeCloseTo(price(HAIKU, 2100, 300) + price(HAIKU, 1800, 250) + price(SONNET, 5000, 800), 8);
  });

  it("equals the stage's cost for the same step: the step's own messages plus its leaves (stepCosts)", () => {
    const [stage] = stepCosts([
      { step: 'first-look', assistant: 'ops-premium', model: SONNET, tokensIn: 5000, tokensOut: 800 },
      { step: 'first-look', assistant: null, model: HAIKU, tokensIn: 2100 + 1800, tokensOut: 300 + 250 },
    ]);
    expect(drill.totalUsd).toBeCloseTo(stage.usd!, 8);
  });

  it("prices the orchestrator per recorded call, with its prompt cache and its own model, as the stage's cost does", () => {
    const calls = [
      { modelId: SONNET, tokensIn: 3000, tokensOut: 500, cacheReadTokens: 20_000, cacheWriteTokens: 1000 },
      { modelId: HAIKU, tokensIn: 1500, tokensOut: 200 },
    ];
    const [cached] = fanOutDrillRows([{ ...REPLY_ROW, leaves: [], calls }]);
    const [stage] = stepCosts([
      { step: 's', model: SONNET, tokensIn: 3000, tokensOut: 500, cacheReadTokens: 20_000, cacheWriteTokens: 1000 },
      { step: 's', model: HAIKU, tokensIn: 1500, tokensOut: 200 },
      // WHAT THE CALLS DO NOT ACCOUNT FOR, at the reply's model.
      { step: 's', model: SONNET, tokensIn: 500, tokensOut: 100 },
    ]);
    expect(cached.orchestrator.usd).toBeCloseTo(stage.usd!, 8);
    expect(cached.orchestrator.usd!).toBeGreaterThan(price(SONNET, 5000, 800));
    const src = flat(fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/analytics-query.ts'), 'utf8'));
    expect(src).toContain('r.model_ms, r.tool_ms, r.created_at, r.calls,');
  });

  it('reads wall time beside compute, the leaf count, and the partial flag from the statuses', () => {
    expect(drill).toMatchObject({
      fanOutId: 'corr-1', wallMs: 41_000, computeMs: 800 + 400 + 700 + 300 + 3000 + 200, leafCount: 3,
      statuses: { completed: 2, partial: 0, failed: 1 }, partial: true, unpriced: 0,
    });
    expect(drill.leaves[1]).toMatchObject({ iterations: 1, guardrail: { input: [], output: ['PII:EMAIL'] }, modelsUsed: [SONNET, HAIKU] });
    expect(drill.leaves[2]).toMatchObject({ status: 'failed', usd: null, error: 'timed out' });
  });

  it('a leaf model the table cannot price is counted as unpriced, never as free', () => {
    const [d] = fanOutDrillRows([{ ...REPLY_ROW, leaves: [{ key: 'x', status: 'completed', modelId: 'vendor.unknown', inputTokens: 10, outputTokens: 1 }] }]);
    expect(d.unpriced).toBe(1);
    expect(d.totalUsd).toBeCloseTo(price(SONNET, 5000, 800), 8);
  });
});

describe('the drill reads a fan-out only through the reply that recorded it', () => {
  const sql = flat(FAN_OUT_LEAVES_SQL);

  it('the reply is the assistant message the fan-out\'s exchange answers with, filtered by assistant and classification', () => {
    expect(sql).toContain("JOIN messages am ON am.id = ex.agent_message_id AND am.event_type = 'CREATE_CHANNEL_MESSAGE' AND am.is_bot = true");
    expect(sql).toContain('WHERE ex.fan_out_id = $1 AND ($2::varchar IS NULL OR am.assistant = $2)');
    expect(sql).toContain('AND ($4::text[] IS NULL OR am.conversation_classification = ANY($4))');
  });

  it("DENY: the leaves are that reply's own: matched by its conversation and message id, never by the id alone", () => {
    expect(sql).toContain('WHERE l.fan_out_id = r.fan_out_id AND l.channel_arn = r.channel_arn AND l.source_message_id = r.message_id');
  });

  it('a team reads it for its own assistant only', () => {
    expect(ASSISTANT_FILTERED_QUERIES.has('fan_out_leaves')).toBe(true);
  });
});

const SUB = '11111111-2222-3333-4444-555555555555';
const teamPost = (assistant: string, body: Record<string, unknown>): APIGatewayProxyEvent => ({
  httpMethod: 'POST',
  path: `/analytics/assistants/${assistant}/query`,
  pathParameters: { assistant },
  body: JSON.stringify({ dateRange: { start: '2026-11-01', end: '2026-11-29' }, ...body }),
  requestContext: { identity: { userArn: `arn:aws:sts::1:assumed-role/agent-echelon-team-console/console-${SUB}@premium` } },
} as unknown as APIGatewayProxyEvent);
const adminPost = (body: Record<string, unknown>): APIGatewayProxyEvent => ({
  httpMethod: 'POST',
  path: analyticsPathFor(body),
  body: JSON.stringify({ dateRange: { start: '2026-11-01', end: '2026-11-29' }, ...body }),
  requestContext: { authorizer: edgeContext({ claims: { sub: 'admin', 'cognito:groups': 'admins' } }) },
} as unknown as APIGatewayProxyEvent);

/**
 * The SQL's own filter, applied to the rows a database holds: one reply per fan-out, posted by `assistant` in a room of
 * `classification`. The handler's binding decides which of them a caller receives.
 */
const HELD = [
  { ...REPLY_ROW },
  { ...REPLY_ROW, fan_out_id: 'corr-other', assistant: 'concierge', leaves: [{ key: 'secret', status: 'completed', modelId: HAIKU, inputTokens: 1, outputTokens: 1 }] },
];
function asTheDatabase(_sql: string, params: unknown[]) {
  const [fanOutId, assistant, classification, reach] = params as [string, string | null, string | null, string[] | null];
  return { rows: HELD.filter((r) => r.fan_out_id === fanOutId
    && (assistant === null || r.assistant === assistant)
    && (classification === null || r.conversation_classification === classification)
    && (reach === null || reach.includes(r.conversation_classification))) };
}

describe("DENY: another team's leaves never appear", () => {
  it("the team route binds the path's assistant, whatever the body names", async () => {
    mockDbQuery.mockImplementation(async (sql: string, params: unknown[]) => asTheDatabase(sql, params));
    await handler(teamPost('ops-premium', { queryType: 'fan_out_leaves', fanOutId: 'corr-1', agentType: 'concierge' }));
    const call = mockDbQuery.mock.calls.find(([s]) => String(s).includes('fan_out_leaves l'))!;
    expect(call[1][1]).toBe('ops-premium');
    expect(call[1]).not.toContain('concierge');
  });

  it("a team asking for another assistant's fan-out by its id gets nothing", async () => {
    mockDbQuery.mockImplementation(async (sql: string, params: unknown[]) => asTheDatabase(sql, params));
    const res = await handler(teamPost('ops-premium', { queryType: 'fan_out_leaves', fanOutId: 'corr-other' }));
    expect(res.statusCode).toBe(200);
    const body = JSON.parse(res.body);
    expect(body.data).toEqual([]);
    expect(res.body).not.toContain('secret');
  });

  it("the team's own fan-out comes back with every leaf", async () => {
    mockDbQuery.mockImplementation(async (sql: string, params: unknown[]) => asTheDatabase(sql, params));
    const res = await handler(teamPost('ops-premium', { queryType: 'fan_out_leaves', fanOutId: 'corr-1' }));
    const body = JSON.parse(res.body);
    expect(body.data).toHaveLength(1);
    expect(body.data[0].leaves.map((l: { key: string }) => l.key)).toEqual(['metrics', 'runbook', 'changes']);
  });

  it("DENY: a leaf's words are never returned by the analytics query, with or without a stated reason, on the root or a team route", async () => {
    mockDbQuery.mockImplementation(async (sql: string, params: unknown[]) => asTheDatabase(sql, params));
    const recorded: Array<Record<string, unknown>> = [];
    __setContentReadRecorder(async (line) => { recorded.push(line as Record<string, unknown>); });
    for (const req of [
      adminPost({ queryType: 'fan_out_leaves', fanOutId: 'corr-1' }),
      adminPost({ queryType: 'fan_out_leaves', fanOutId: 'corr-1', accessReason: 'reviewing the incident first look' }),
      teamPost('ops-premium', { queryType: 'fan_out_leaves', fanOutId: 'corr-1', accessReason: 'reviewing the incident first look' }),
    ]) {
      const body = JSON.parse((await handler(req)).body);
      expect(body.data[0].leaves.map((l: { summary: unknown; error: unknown }) => [l.summary, l.error])).toEqual([[null, null], [null, null], [null, null]]);
      expect(body.data[0].leaves.map((l: { status: string }) => l.status)).toEqual(['completed', 'completed', 'failed']);
    }
    expect(recorded).toEqual([]);
  });

  it('a fan-out id is required', async () => {
    const res = await handler(adminPost({ queryType: 'fan_out_leaves' }));
    expect(res.statusCode).toBe(400);
    expect(mockDbQuery).not.toHaveBeenCalledWith(expect.stringContaining('fan_out_leaves l'), expect.anything());
  });
});
