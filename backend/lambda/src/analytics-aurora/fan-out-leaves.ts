/**
 * THE FAN-OUT LEDGER IN THE PROJECTION (migrations 114 and 115, DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8).
 *
 * A consolidated reply's out-of-band analytics record carries its fan-out (`fanOutId`, `leaves`, written by
 * `writeFanOutReplyAnalytics`), and archival merges that record over the reply's metadata as it merges every turn's
 * analytics. From the merged record this module writes one `fan_out_leaves` row per leaf, and sets `exchanges.fan_out_id`
 * on the reply's exchange, whichever pairing path minted it.
 *
 * AN ASSISTANT'S MESSAGE ONLY. A person writes their own message's Metadata on their own credential, so a fan-out read off
 * a person's message would let anyone who can type file leaves under somebody else's turn.
 *
 * BEST-EFFORT, LIKE THE TURN LEDGER. A failure here is logged and the batch's messages stand: losing a measurement must
 * never cost an archive record (`writeTurnEvents`).
 */
import { batchInsert, query } from './db-client.js';
import { fanOutAnalyticsOf, type FanOutAnalytics } from '../lib/fan-out-ledger.js';

/** The message events whose analytics record is the message's own: its create and its updates. */
const WRITES_THE_MESSAGE = new Set(['CREATE_CHANNEL_MESSAGE', 'UPDATE_CHANNEL_MESSAGE']);

/**
 * The fan-out an archived message event declares, or null. Read from the merged analytics (`metadata.analytics`, else the
 * metadata itself), on an assistant's create or update only.
 */
export function fanOutOfRecord(args: { isBot: boolean; eventType: string; metadata: unknown }): FanOutAnalytics | null {
  if (!args.isBot || !WRITES_THE_MESSAGE.has(args.eventType)) return null;
  const m = (args.metadata ?? {}) as Record<string, unknown>;
  const nested = m.analytics && typeof m.analytics === 'object' ? m.analytics as Record<string, unknown> : null;
  return fanOutAnalyticsOf(nested?.fanOutId ? nested : m);
}

/** What the writer reads from an archived record. */
export interface FanOutSourceRecord {
  channel_arn: string;
  /** The reply's raw Amazon Chime SDK message id (an update row's `base_message_id`). */
  source_message_id: string;
  created_at: string;
  fan_out?: FanOutAnalytics | null;
}

export const FAN_OUT_LEAF_COLUMNS = [
  'fan_out_id', 'leaf_key', 'status', 'model_id', 'input_tokens', 'output_tokens', 'cache_read_tokens',
  'model_ms', 'tool_ms', 'summary', 'error', 'channel_arn', 'source_message_id', 'created_at',
  // Migration 115: how the leaf got there.
  'iterations', 'tool_calls', 'guardrail_findings', 'models_used',
] as const;

/** One row per leaf of every record that carries a fan-out; a leaf repeated across a batch's events is one row. */
export function fanOutLeafRows(records: FanOutSourceRecord[]): Array<Record<typeof FAN_OUT_LEAF_COLUMNS[number], unknown>> {
  const rows = new Map<string, Record<typeof FAN_OUT_LEAF_COLUMNS[number], unknown>>();
  for (const r of records) {
    if (!r.fan_out || !r.channel_arn || !r.source_message_id) continue;
    for (const leaf of r.fan_out.leaves) {
      const k = `${r.fan_out.fanOutId}\u0000${leaf.key}`;
      if (rows.has(k)) continue;
      rows.set(k, {
        fan_out_id: r.fan_out.fanOutId,
        leaf_key: leaf.key,
        status: leaf.status,
        model_id: leaf.modelId ?? null,
        input_tokens: leaf.inputTokens ?? null,
        output_tokens: leaf.outputTokens ?? null,
        cache_read_tokens: leaf.cacheReadTokens ?? null,
        model_ms: leaf.modelMs ?? null,
        tool_ms: leaf.toolMs ?? null,
        summary: leaf.summary ?? null,
        error: leaf.error ?? null,
        channel_arn: r.channel_arn,
        source_message_id: r.source_message_id,
        created_at: r.created_at,
        iterations: leaf.iterations ?? null,
        tool_calls: leaf.toolCalls?.length ? JSON.stringify(leaf.toolCalls) : null,
        guardrail_findings: leaf.guardrail ? JSON.stringify(leaf.guardrail) : null,
        models_used: leaf.modelsUsed?.length ? JSON.stringify(leaf.modelsUsed) : null,
      });
    }
  }
  return [...rows.values()];
}

/**
 * Write the batch's leaf rows. Idempotent on (fan_out_id, leaf_key): every event of the reply reads the same record, and a
 * redelivered batch lands on the rows it already wrote, so the first row of a leaf stands.
 */
export async function writeFanOutLeaves(records: FanOutSourceRecord[]): Promise<number> {
  const rows = fanOutLeafRows(records);
  if (rows.length === 0) return 0;
  try {
    return await batchInsert('fan_out_leaves', [...FAN_OUT_LEAF_COLUMNS], rows, 'ON CONFLICT (fan_out_id, leaf_key) DO NOTHING');
  } catch (err) {
    console.warn('[fan-out-leaves] leaf write failed (archival is unaffected):', err);
    return 0;
  }
}

/**
 * Each fan-out's exchange takes its id: the exchange whose answer is the reply that recorded the leaves, matched by the
 * reply's conversation and message id. One statement after every pairing path has run, so whichever path minted the
 * exchange, in this batch or a later one of the same conversation, it carries the id. Fills only a NULL.
 */
export const LINK_FAN_OUT_EXCHANGES_SQL = `
  UPDATE exchanges ex
     SET fan_out_id = fl.fan_out_id
    FROM (SELECT DISTINCT fan_out_id, channel_arn, source_message_id
            FROM fan_out_leaves
           WHERE channel_arn = ANY($1::text[])) fl
    JOIN messages am
      ON am.message_id = fl.source_message_id
     AND am.channel_arn = fl.channel_arn
     AND am.event_type = 'CREATE_CHANNEL_MESSAGE'
   WHERE ex.agent_message_id = am.id
     AND ex.fan_out_id IS NULL`;

export async function linkFanOutExchanges(channelArns: string[]): Promise<number> {
  if (channelArns.length === 0) return 0;
  try {
    const result = await query(LINK_FAN_OUT_EXCHANGES_SQL, [channelArns]);
    return result.rowCount || 0;
  } catch (err) {
    console.warn('[fan-out-leaves] exchange link failed (archival is unaffected):', err);
    return 0;
  }
}
