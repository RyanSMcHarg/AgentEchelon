/**
 * A FANNED-OUT STAGE COSTS EVERY LEAF (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8.1; DESIGN-PROCESSES section 6).
 *
 * What it proves: a stage's cost is its step's own messages plus every leaf of the step's fan-outs, joined through the
 * fan-out id on the consolidated reply's exchange to the leaf rows that reply recorded, priced by the one rate table; the
 * stage's compute is derived as the leaves' and the step's own model and tool time, never read as a stored total; the leaf
 * count, statuses and partial collations are counted from the rows; a leaf another run's reply recorded is never counted;
 * and a stage with no fan-out reads exactly as before.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { processRunRows, stepCosts, stepFanOuts } from '../../lambda/src/analytics-aurora/analytics-query';
import { estimateStepCostUsd } from '../../lambda/src/lib/model-rate-table';

const src = readFileSync(resolve(__dirname, '../../lambda/src/analytics-aurora/analytics-query.ts'), 'utf8');
const fn = src.slice(src.indexOf('async function getProcessRuns('), src.indexOf('export function processGroupRows('));
const flat = fn.replace(/\s+/g, ' ');

const SONNET = 'us.anthropic.claude-sonnet-4-6';
const HAIKU = 'us.anthropic.claude-3-haiku-20240307-v1:0';
const price = (modelId: string, tokensIn: number, tokensOut: number) => estimateStepCostUsd({ modelId, tokensIn, tokensOut })!;

describe("a stage's cost includes the prompt cache", () => {
  it("reads the cache's tokens from the turn's steps on its latest update, and its leaves' cache reads", () => {
    expect(flat).toContain("(e->>'cacheReadTokens')::numeric AS cache_read, (e->>'cacheWriteTokens')::numeric AS cache_write");
    expect(flat).toContain("x.event_type = 'UPDATE_CHANNEL_MESSAGE' AND x.base_message_id = s.message_id AND jsonb_typeof(x.metadata->'steps') = 'array'");
    expect(flat).toContain('SUM(c.cache_read) AS cache_read, SUM(c.cache_write) AS cache_write');
    expect(flat).toContain("'cacheReadTokens', u.cache_read, 'cacheWriteTokens', u.cache_write");
  });

  it("prices a stage's cached tokens at the cache rates, and a turn that read only from the cache is priced, not unpriced", () => {
    const [row] = stepCosts([{ step: 'triage', assistant: 'ops-premium', model: SONNET, tokensIn: 1000, tokensOut: 200, cacheReadTokens: 50_000, cacheWriteTokens: 2000 }]);
    expect(row.usd).toBeCloseTo(estimateStepCostUsd({ modelId: SONNET, tokensIn: 1000, tokensOut: 200, cacheReadTokens: 50_000, cacheWriteTokens: 2000 })!, 9);
    expect(row.usd!).toBeGreaterThan(price(SONNET, 1000, 200));
    const [cachedOnly] = stepCosts([{ step: 'triage', assistant: 'ops-premium', model: SONNET, tokensIn: null, tokensOut: null, cacheReadTokens: 10_000 }]);
    expect(cachedOnly).toEqual(expect.objectContaining({ unpriced: 0 }));
    expect(cachedOnly.usd).toBeCloseTo(0.0033, 9);
  });
});

describe("a stage's cost includes every leaf of its fan-out", () => {
  it('the leaves are read through the fan-out id on the step message\'s exchange', () => {
    expect(flat).toContain('JOIN exchanges ex ON ex.agent_message_id = m.row_id AND ex.fan_out_id IS NOT NULL');
    expect(flat).toContain('s.id AS row_id, s.channel_arn, s.message_id, s.model_ms, s.tool_ms,');
  });

  it('DENY: a leaf another run\'s reply recorded is never counted: the join pins the reply\'s conversation and message id', () => {
    expect(flat).toContain('JOIN fan_out_leaves l ON l.fan_out_id = f.fan_out_id AND l.channel_arn = f.channel_arn AND l.source_message_id = f.message_id');
    // The fan-outs are read from the window's run messages of the runs read, never from the leaf table alone.
    expect(flat).toContain('FROM step_msgs m JOIN exchanges ex');
    expect(flat).toMatch(/step_fan_outs AS MATERIALIZED \( SELECT DISTINCT m\.run_key, m\.step, ex\.fan_out_id, m\.channel_arn, m\.message_id/);
    expect(flat).toContain('WHERE m.step IS NOT NULL AND m.run_key IN (SELECT run_key FROM runs) ), -- EVERY LEAF');
  });

  it("the leaves' tokens join the step's usage per model, priced by the same rate table", () => {
    expect(flat).toContain('UNION ALL SELECT l.run_key, l.step, NULL, l.model_id, SUM(l.input_tokens), SUM(l.output_tokens), SUM(l.cache_read_tokens), NULL FROM step_leaves l GROUP BY l.run_key, l.step, l.model_id');
    const own = { step: 'first-look', assistant: 'ops-premium', model: SONNET, tokensIn: 5000, tokensOut: 800 };
    const leaves = { step: 'first-look', assistant: null, model: HAIKU, tokensIn: 3900, tokensOut: 550 };
    const [withLeaves] = stepCosts([own, leaves]);
    const [ownOnly] = stepCosts([own]);
    // TOTALS DERIVED: the stage's cost is exactly the sum of its parts, each priced by the one table.
    expect(withLeaves.usd).toBeCloseTo(price(SONNET, 5000, 800) + price(HAIKU, 3900, 550), 6);
    expect(withLeaves.usd!).toBeGreaterThan(ownOnly.usd!);
    // A LEAF IS NOT AN ASSISTANT: the stage is still answered by the assistant that posted it.
    expect(withLeaves.assistant).toBe('ops-premium');
  });

  it('a leaf model the table cannot price is counted as unpriced, never as free', () => {
    const [row] = stepCosts([{ step: 'first-look', assistant: 'ops-premium', model: SONNET, tokensIn: 100, tokensOut: 10 }, { step: 'first-look', assistant: null, model: 'vendor.unknown-model', tokensIn: 100, tokensOut: 10 }]);
    expect(row.unpriced).toBe(1);
    expect(row.usd).toBeCloseTo(price(SONNET, 100, 10), 6);
  });
});

describe("a stage's compute, leaf count and partial collations", () => {
  it('are counted over the leaf rows, with compute the leaves\' and the step\'s own model and tool time', () => {
    expect(flat).toContain("COUNT(*) FILTER (WHERE l.status = 'failed') AS failed");
    expect(flat).toContain("COUNT(DISTINCT l.fan_out_id) FILTER (WHERE l.status <> 'completed') AS partial_collations");
    expect(flat).toContain('SUM(COALESCE(l.model_ms, 0) + COALESCE(l.tool_ms, 0)) AS leaf_ms');
    expect(flat).toContain("'ownMs', (SELECT SUM(COALESCE(m.model_ms, 0) + COALESCE(m.tool_ms, 0)) FROM step_msgs m WHERE m.run_key = x.run_key AND m.step = x.step)");
    expect(flat).toContain('FROM step_fan_out_facts x WHERE x.run_key = r.run_key) AS step_fan_outs');
  });

  it('compute is derived as the sum of its parts, and the leaf count as the sum of the statuses', () => {
    const [s] = stepFanOuts([{ step: 'first-look', fanOuts: 1, leaves: 99, completed: 2, partial: 0, failed: 1, partialCollations: 1, leafMs: '2200', ownMs: 1800 }]);
    expect(s).toEqual({ step: 'first-look', fanOuts: 1, leaves: 3, statuses: { completed: 2, partial: 0, failed: 1 }, partialCollations: 1, computeMs: 4000, fanOutIds: [] });
  });

  it('a step whose leaves all completed has no partial collation', () => {
    const [s] = stepFanOuts([{ step: 'first-look', fanOuts: 2, completed: 6, partial: 0, failed: 0, partialCollations: 0, leafMs: 9000, ownMs: null }]);
    expect(s).toMatchObject({ leaves: 6, partialCollations: 0, computeMs: 9000 });
  });

  it('an entry with no step or no leaf is no fan-out', () => {
    expect(stepFanOuts([{ step: '', completed: 1 }, { step: 'x', completed: 0, partial: 0, failed: 0 }, null, 'junk'])).toEqual([]);
    expect(stepFanOuts(undefined)).toEqual([]);
  });
});

describe('DENY: a stage with no fan-out reads exactly as today', () => {
  it('its cost is its own messages\' alone and it carries no fan-out entry', () => {
    const usage = [{ step: 'triage', assistant: 'ops-premium', model: SONNET, tokensIn: 1200, tokensOut: 300 }];
    const [run] = processRunRows([{ process_id: 'a1b2c3d4e5f6', workflow: 'ops-room', started_at: null, ended_at: null, process_started_at: null, step_usage: usage, step_fan_outs: [] }]);
    expect(run.step_costs).toEqual(stepCosts(usage));
    expect(run.step_costs).toEqual([{ step: 'triage', assistant: 'ops-premium', usd: price(SONNET, 1200, 300), unpriced: 0 }]);
    expect(run.step_fan_outs).toEqual([]);
  });

  it('a run read before the leaf columns existed (no step_fan_outs) reads the same', () => {
    const [run] = processRunRows([{ process_id: 'a1b2c3d4e5f6', workflow: 'ops-room', started_at: null, ended_at: null, process_started_at: null }]);
    expect(run.step_fan_outs).toEqual([]);
    expect(run.step_costs).toEqual([]);
  });
});

describe('a row that spent no tokens', () => {
  it('cost nothing, and is never counted as a model the rate table cannot price', () => {
    const [row] = stepCosts([{ step: 'triage', assistant: 'ops-premium', model: 'us.unknown-model', tokensIn: 0, tokensOut: 0, cacheReadTokens: null, cacheWriteTokens: null }]);
    expect(row).toEqual({ step: 'triage', assistant: 'ops-premium', usd: null, unpriced: 0 });
  });

  it('each call is priced at its own model, so a turn that moved between models is not priced at one', () => {
    const rows = stepCosts([
      { step: 'triage', assistant: 'ops-premium', model: SONNET, tokensIn: 1000, tokensOut: 100 },
      { step: 'triage', assistant: 'ops-premium', model: HAIKU, tokensIn: 1000, tokensOut: 100 },
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0].usd).toBeCloseTo(price(SONNET, 1000, 100) + price(HAIKU, 1000, 100), 9);
  });
});

describe('the call that asked for a fan-out is priced with the stage', () => {
  it('the dispatch names it among the reply record\'s steps, with its own cache tokens, and this iteration\'s tool time', () => {
    const core = readFileSync(resolve(__dirname, '../../lambda/src/lib/async-processor-core.ts'), 'utf8');
    const dispatch = core.slice(core.indexOf('const out = await config.delegation.dispatch({'), core.indexOf('const out = await config.delegation.dispatch({') + 1500);
    expect(dispatch).toContain("steps: [...steps, callStep('tool:' + DELEGATE_SUBTASKS_TOOL_NAME)],");
    expect(dispatch).toContain('toolMs: toolMs + (Date.now() - toolExecStart)');
    expect(core).toMatch(/const callStep = \(stepLabel: string, tools\?: ToolStepOutcome\[\]\) =>\s+makeConverseStep\(\{[\s\S]{0,600}cacheReadTokens: callCacheRead/);
  });
});
