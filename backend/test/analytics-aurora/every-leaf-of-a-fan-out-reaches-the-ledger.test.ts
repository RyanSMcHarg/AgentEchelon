/**
 * EVERY LEAF OF A FAN-OUT REACHES THE LEDGER (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8, migration 114).
 *
 * What it proves: the consolidated reply's out-of-band analytics record carries the fan-out (`fanOutId`, `leaves`) beside
 * the turn's own analytics; archival reads it off an assistant's create or update only, never off a person's message or a
 * redaction; each leaf becomes one `fan_out_leaves` row, a failed leaf included, and a leaf repeated across the reply's
 * events is one row; the reply's exchange takes the fan-out id after every pairing path has run, filling only a NULL; and
 * the migration adds the table, its idempotency key and the indexed exchange column without a backfill.
 */
const writeMessageAnalytics = jest.fn(async (_args: unknown) => undefined);
const readMessageAnalytics = jest.fn(async (_id: string): Promise<Record<string, unknown> | null> => null);
jest.mock('../../lambda/src/lib/message-analytics', () => ({
  readMessageAnalytics: (id: string) => readMessageAnalytics(id),
  writeMessageAnalytics: (args: unknown) => writeMessageAnalytics(args),
}));

const batchInsert = jest.fn(async (..._args: unknown[]) => 0);
const query = jest.fn(async (..._args: unknown[]) => ({ rows: [], rowCount: 0 }));
jest.mock('../../lambda/src/analytics-aurora/db-client', () => ({
  batchInsert: (...args: unknown[]) => batchInsert(...args),
  query: (...args: unknown[]) => query(...args),
  transaction: jest.fn(),
  ensureSchema: jest.fn(),
  resetConnection: jest.fn(),
  isAuthError: jest.fn(() => false),
}));

import * as fs from 'fs';
import * as path from 'path';
import { fanOutAnalyticsOf, writeFanOutReplyAnalytics, FAN_OUT_SUMMARY_MAX, type FanOutAnalytics } from '../../lambda/src/lib/fan-out-ledger';
import { fanOutOfRecord, fanOutLeafRows, writeFanOutLeaves, linkFanOutExchanges, LINK_FAN_OUT_EXCHANGES_SQL } from '../../lambda/src/analytics-aurora/fan-out-leaves';
import { transformToMessageRecord } from '../../lambda/src/analytics-aurora/kinesis-archival';

const CHANNEL = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/c-incident';
const BOT = 'arn:aws:chime:us-east-1:1:app-instance/i/bot/ops';
const HUMAN = 'arn:aws:chime:us-east-1:1:app-instance/i/user/u1';

const FAN_OUT: FanOutAnalytics = {
  fanOutId: 'corr-first-look-1',
  leaves: [
    { key: 'metrics', status: 'completed', modelId: 'us.anthropic.claude-haiku-4-5', inputTokens: 2100, outputTokens: 300, cacheReadTokens: 900, modelMs: 800, toolMs: 400, summary: 'Read the alarm metrics.' },
    { key: 'runbook', status: 'completed', modelId: 'us.anthropic.claude-haiku-4-5', inputTokens: 1800, outputTokens: 250, modelMs: 700, toolMs: 300, summary: 'Read the runbook.' },
    { key: 'changes', status: 'failed', error: 'timed out' },
  ],
};

beforeEach(() => {
  writeMessageAnalytics.mockClear();
  readMessageAnalytics.mockReset();
  readMessageAnalytics.mockResolvedValue(null);
  batchInsert.mockClear();
  query.mockClear();
});

describe('the consolidated reply records its fan-out on its own analytics record', () => {
  it('writes the turn analytics with fanOutId and leaves[], keyed by the reply message id', async () => {
    await writeFanOutReplyAnalytics({ messageId: 'reply-1', channelArn: CHANNEL, analytics: { bedrockModel: 'us.anthropic.claude-sonnet-4-6', inputTokens: 5000 }, fanOut: FAN_OUT });
    expect(writeMessageAnalytics).toHaveBeenCalledTimes(1);
    expect(writeMessageAnalytics.mock.calls[0][0]).toEqual({
      messageId: 'reply-1',
      channelArn: CHANNEL,
      analytics: { bedrockModel: 'us.anthropic.claude-sonnet-4-6', inputTokens: 5000, fanOutId: FAN_OUT.fanOutId, leaves: FAN_OUT.leaves },
    });
  });

  it('a record that names no fan-out writes the turn analytics alone', async () => {
    await writeFanOutReplyAnalytics({ messageId: 'reply-2', channelArn: CHANNEL, analytics: { inputTokens: 10 }, fanOut: { fanOutId: '  ', leaves: [] } });
    expect(writeMessageAnalytics.mock.calls[0][0]).toEqual({ messageId: 'reply-2', channelArn: CHANNEL, analytics: { inputTokens: 10 } });
  });
});

describe('a leaf entry as the ledger holds it', () => {
  it('an undeclared status is failed, never completed; a leaf with no key is dropped; the first entry of a key wins', () => {
    const got = fanOutAnalyticsOf({ fanOutId: 'f', leaves: [{ key: 'a', status: 'done' }, { status: 'completed' }, { key: 'a', status: 'completed' }, { key: 'b', status: 'partial' }] });
    expect(got).toEqual({ fanOutId: 'f', leaves: [{ key: 'a', status: 'failed' }, { key: 'b', status: 'partial' }] });
  });

  it('counts are non-negative integers or absent, and text is capped', () => {
    const [leaf] = fanOutAnalyticsOf({ fanOutId: 'f', leaves: [{ key: 'a', status: 'completed', inputTokens: -5, outputTokens: 12.4, modelMs: 'slow', summary: 'x'.repeat(FAN_OUT_SUMMARY_MAX + 50) }] })!.leaves;
    expect(leaf.inputTokens).toBeUndefined();
    expect(leaf.outputTokens).toBe(12);
    expect(leaf.modelMs).toBeUndefined();
    expect(leaf.summary).toHaveLength(FAN_OUT_SUMMARY_MAX);
  });

  it('no fan-out id is no fan-out', () => {
    expect(fanOutAnalyticsOf({ leaves: FAN_OUT.leaves })).toBeNull();
    expect(fanOutAnalyticsOf(null)).toBeNull();
  });
});

describe('archival reads the fan-out off the reply, through the record it already merges', () => {
  const update = (sender: string, eventType = 'UPDATE_CHANNEL_MESSAGE') => ({
    EventType: eventType,
    Payload: {
      MessageId: 'reply-1',
      ChannelArn: CHANNEL,
      Content: 'First look: metrics and runbook read; the change history could not be reached.',
      Sender: { Arn: sender, Name: 'Ops' },
      CreatedTimestamp: '2026-11-29T10:00:00.000Z',
      LastUpdatedTimestamp: '2026-11-29T10:00:40.000Z',
      Persistence: 'PERSISTENT',
      Metadata: JSON.stringify({ respPhase: 'final' }),
    },
  });

  it("an assistant's update carries the fan-out its out-of-band record names, every leaf included", async () => {
    readMessageAnalytics.mockResolvedValue({ messageId: 'reply-1', inputTokens: 5000, fanOutId: FAN_OUT.fanOutId, leaves: FAN_OUT.leaves });
    const rec = await transformToMessageRecord(update(BOT) as never);
    expect(readMessageAnalytics).toHaveBeenCalledWith('reply-1');
    expect(rec?.fan_out).toEqual(FAN_OUT);
    expect(rec?.base_message_id).toBe('reply-1');
  });

  it("DENY: a person's message never carries a fan-out, whatever its Metadata says", async () => {
    const ev = update(HUMAN);
    ev.Payload.Metadata = JSON.stringify({ fanOutId: 'forged', leaves: [{ key: 'x', status: 'completed', inputTokens: 1e6 }] });
    const rec = await transformToMessageRecord(ev as never);
    expect(rec?.fan_out ?? null).toBeNull();
    expect(fanOutOfRecord({ isBot: false, eventType: 'UPDATE_CHANNEL_MESSAGE', metadata: { fanOutId: 'forged', leaves: [{ key: 'x', status: 'completed' }] } })).toBeNull();
  });

  it('DENY: a redaction or a deletion of the reply writes no leaves', () => {
    for (const eventType of ['REDACT_CHANNEL_MESSAGE', 'DELETE_CHANNEL_MESSAGE']) {
      expect(fanOutOfRecord({ isBot: true, eventType, metadata: { fanOutId: FAN_OUT.fanOutId, leaves: FAN_OUT.leaves } })).toBeNull();
    }
  });

  it('a reply with no fan-out carries none', async () => {
    readMessageAnalytics.mockResolvedValue({ messageId: 'reply-1', inputTokens: 5000 });
    const rec = await transformToMessageRecord(update(BOT) as never);
    expect(rec?.fan_out).toBeNull();
  });
});

describe('one row per leaf, idempotent, best-effort', () => {
  const source = { channel_arn: CHANNEL, source_message_id: 'reply-1', created_at: '2026-11-29T10:00:40.000Z', fan_out: FAN_OUT };

  it('every leaf is a row, the failed one included, and the reply\'s repeated events write each leaf once', () => {
    const rows = fanOutLeafRows([source, { ...source, created_at: '2026-11-29T10:00:41.000Z' }, { channel_arn: CHANNEL, source_message_id: 'other', created_at: 'x', fan_out: null }]);
    expect(rows.map((r) => [r.leaf_key, r.status])).toEqual([['metrics', 'completed'], ['runbook', 'completed'], ['changes', 'failed']]);
    expect(rows[2]).toMatchObject({ fan_out_id: FAN_OUT.fanOutId, error: 'timed out', input_tokens: null, model_id: null, channel_arn: CHANNEL, source_message_id: 'reply-1' });
    expect(rows[0]).toMatchObject({ input_tokens: 2100, output_tokens: 300, cache_read_tokens: 900, model_ms: 800, tool_ms: 400 });
  });

  it('inserts on the (fan_out_id, leaf_key) key, so a redelivered batch lands on the rows it wrote', async () => {
    await writeFanOutLeaves([source]);
    expect(batchInsert).toHaveBeenCalledTimes(1);
    const [table, , rows, conflict] = batchInsert.mock.calls[0] as [string, string[], unknown[], string];
    expect(table).toBe('fan_out_leaves');
    expect(rows).toHaveLength(3);
    expect(conflict).toBe('ON CONFLICT (fan_out_id, leaf_key) DO NOTHING');
  });

  it('a batch with no fan-out writes nothing, and a failed write costs the batch nothing', async () => {
    expect(await writeFanOutLeaves([{ ...source, fan_out: null }])).toBe(0);
    expect(batchInsert).not.toHaveBeenCalled();
    batchInsert.mockRejectedValueOnce(new Error('db down'));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await expect(writeFanOutLeaves([source])).resolves.toBe(0);
    warn.mockRestore();
  });
});

describe("the reply's exchange carries the fan-out id", () => {
  it('matched by the reply\'s conversation and message id, on its create row, filling only a NULL', async () => {
    const sql = LINK_FAN_OUT_EXCHANGES_SQL.replace(/\s+/g, ' ');
    expect(sql).toContain('ON am.message_id = fl.source_message_id AND am.channel_arn = fl.channel_arn');
    expect(sql).toContain("am.event_type = 'CREATE_CHANNEL_MESSAGE'");
    expect(sql).toContain('WHERE ex.agent_message_id = am.id AND ex.fan_out_id IS NULL');
    expect(sql).toContain('WHERE channel_arn = ANY($1::text[])');
    await linkFanOutExchanges([CHANNEL]);
    expect(query.mock.calls[0][1]).toEqual([[CHANNEL]]);
    query.mockClear();
    await linkFanOutExchanges([]);
    expect(query).not.toHaveBeenCalled();
  });

  it('archival writes the leaves after the messages and links the exchange after every pairing path', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/kinesis-archival.ts'), 'utf8');
    const body = src.slice(src.indexOf('await transaction(async () => {'), src.indexOf('Sync membership events'));
    const at = (s: string) => { const i = body.indexOf(s); expect(i).toBeGreaterThan(-1); return i; };
    expect(at('await insertMessageRecords(records)')).toBeLessThan(at('await writeFanOutLeaves('));
    for (const pairing of ['createExchangesFromRecords(', 'createExchangesFromDatabase(touchedChannels)', 'backfillFromUpdateEvents(', 'createQueuedExchanges(', 'createPlatformExchanges(']) {
      expect(at(pairing)).toBeLessThan(at('await linkFanOutExchanges(touchedChannels)'));
    }
  });
});

describe('migration 114', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../../lambda/src/analytics-aurora/schema/114-a-fanned-out-turn-records-every-leaf.sql'), 'utf8')
    .split('\n').filter((l) => !l.trimStart().startsWith('--')).join('\n');

  it('adds the leaf table with every column the ledger names, its provenance and its idempotency key', () => {
    const table = sql.slice(sql.indexOf('CREATE TABLE IF NOT EXISTS fan_out_leaves'), sql.indexOf(');', sql.indexOf('CREATE TABLE IF NOT EXISTS fan_out_leaves')));
    for (const col of ['fan_out_id', 'leaf_key', 'status', 'model_id', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'model_ms', 'tool_ms', 'summary', 'error', 'channel_arn', 'source_message_id', 'created_at']) {
      expect(table).toMatch(new RegExp(`\\n\\s+${col}\\s`));
    }
    expect(table).toContain("CHECK (status IN ('completed', 'partial', 'failed'))");
    expect(sql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS \w+\s+ON fan_out_leaves \(fan_out_id, leaf_key\);/);
  });

  it('lifts the fan-out id onto exchanges as an indexed column, as battle_id was', () => {
    expect(sql).toContain('ALTER TABLE exchanges ADD COLUMN IF NOT EXISTS fan_out_id VARCHAR(64);');
    expect(sql).toMatch(/ON exchanges \(fan_out_id, created_at DESC\) WHERE fan_out_id IS NOT NULL;/);
  });

  it('is idempotent and transaction-safe, and holds no total and no data step', () => {
    expect(sql).not.toMatch(/CONCURRENTLY/i);
    expect(sql).not.toMatch(/\b(UPDATE|INSERT INTO|DELETE FROM)\b/);
    expect(sql).not.toMatch(/\b\w*total\w*\s+(?:INTEGER|BIGINT|NUMERIC)/i);
    for (const create of sql.match(/CREATE (?:UNIQUE )?(?:TABLE|INDEX)[^;]*/g) ?? []) expect(create).toMatch(/IF NOT EXISTS/);
  });
});
