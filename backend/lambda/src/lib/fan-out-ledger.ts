/**
 * WHAT A FAN-OUT OWES THE LEDGER (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8, DESIGN-MULTI-AGENT-ORCHESTRATION section 5a).
 *
 * A fan-out is one turn whose step ran several leaves. A leaf posts no message, so its model calls are recorded on the
 * consolidated reply's out-of-band analytics record (`writeMessageAnalytics`, keyed by the reply's own message id): the
 * fan-out's id (`fanOutId`, the turn's correlation id) and one entry per leaf (`leaves`). Archival merges that record over
 * the reply's metadata, as it merges every turn's analytics, and projects each entry into one `fan_out_leaves` row and the
 * id into `exchanges.fan_out_id` (migration 114).
 *
 * ONE ENTRY PER LEAF, EVERY LEAF. A leaf that failed or timed out is an entry with its status and reason, never an absence,
 * so a fan-out of three that reports two is told from a fan-out of two. Nothing is summed here: a stage's or a turn's
 * totals are derived by summing the rows, never written as a second number that could disagree with them (tenet D7).
 *
 * A LEAF IS NOT AN ASSISTANT. An entry names no assistant, persona or profile version, so no per-assistant rollup can
 * count it.
 */
import { writeMessageAnalytics } from './message-analytics.js';

/** How a leaf ended. `failed` covers a leaf that timed out or ended without reporting. */
export const FAN_OUT_LEAF_STATUSES = ['completed', 'partial', 'failed'] as const;
export type FanOutLeafStatus = typeof FAN_OUT_LEAF_STATUSES[number];

/** The longest leaf key, summary and error a record carries, in characters. */
export const FAN_OUT_KEY_MAX = 128;
export const FAN_OUT_SUMMARY_MAX = 300;
export const FAN_OUT_ERROR_MAX = 300;
/** The longest fan-out id: the turn's correlation id. */
export const FAN_OUT_ID_MAX = 64;

/** One leaf's facts, from the SDK's own usage figures and the leaf's reported result. */
export interface FanOutLeaf {
  /** Stable within the fan-out (the sub-task's key). */
  key: string;
  status: FanOutLeafStatus;
  /** The model the leaf called, as Bedrock names it. */
  modelId?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  /** Model time and tool time, in milliseconds. */
  modelMs?: number;
  toolMs?: number;
  /** One line: what the leaf did. */
  summary?: string;
  /** Why the leaf did not complete. */
  error?: string;
  /** How many model calls the leaf made. */
  iterations?: number;
  /** Each tool call, in order: the tool, how it ended and its time in milliseconds. */
  toolCalls?: FanOutToolCall[];
  /** The guardrail findings on the leaf's briefing and its result, in the shape a turn records them. */
  guardrail?: FanOutGuardrail;
  /** The distinct models the leaf's calls ran on, first to last, when more than one did (a fallback). */
  modelsUsed?: string[];
}

/** How a leaf's tool call ended: it ran, the allowlist refused it before it ran, or it failed. */
export const FAN_OUT_TOOL_OUTCOMES = ['ok', 'refused', 'error'] as const;
export type FanOutToolOutcome = typeof FAN_OUT_TOOL_OUTCOMES[number];

/** One tool call of a leaf. */
export interface FanOutToolCall {
  tool: string;
  outcome: FanOutToolOutcome;
  ms: number;
}

/** A leaf's guardrail findings: on its briefing (input) and on its reported result (output). */
export interface FanOutGuardrail {
  input?: string[];
  output?: string[];
}

/** The most tool calls, findings per side, finding length, tool-name length and models a leaf entry carries. */
export const FAN_OUT_TOOL_CALLS_MAX = 20;
export const FAN_OUT_TOOL_NAME_MAX = 64;
export const FAN_OUT_FINDINGS_MAX = 10;
export const FAN_OUT_FINDING_MAX = 200;
export const FAN_OUT_MODELS_MAX = 4;

/** The fan-out's part of the consolidated reply's out-of-band analytics record. */
export interface FanOutAnalytics {
  fanOutId: string;
  leaves: FanOutLeaf[];
}

const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  return s ? s.slice(0, max) : undefined;
};

const count = (v: unknown): number | undefined =>
  (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);

/**
 * One leaf entry as the ledger holds it, or null when it names no key. An unknown status reads as `failed`, so a leaf is
 * never counted as completed on a value nobody declared. Text is capped; counts are non-negative integers or absent.
 */
export function fanOutLeafOf(raw: unknown): FanOutLeaf | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const key = text(r.key, FAN_OUT_KEY_MAX);
  if (!key) return null;
  const status: FanOutLeafStatus = (FAN_OUT_LEAF_STATUSES as readonly string[]).includes(r.status as string)
    ? r.status as FanOutLeafStatus
    : 'failed';
  const leaf: FanOutLeaf = { key, status };
  const modelId = text(r.modelId, 256);
  if (modelId) leaf.modelId = modelId;
  for (const k of ['inputTokens', 'outputTokens', 'cacheReadTokens', 'modelMs', 'toolMs'] as const) {
    const n = count(r[k]);
    if (n !== undefined) leaf[k] = n;
  }
  const summary = text(r.summary, FAN_OUT_SUMMARY_MAX);
  if (summary) leaf.summary = summary;
  const error = text(r.error, FAN_OUT_ERROR_MAX);
  if (error) leaf.error = error;
  const iterations = count(r.iterations);
  if (iterations !== undefined) leaf.iterations = iterations;
  const toolCalls = toolCallsOf(r.toolCalls);
  if (toolCalls.length) leaf.toolCalls = toolCalls;
  const guardrail = guardrailOf(r.guardrail);
  if (guardrail) leaf.guardrail = guardrail;
  const modelsUsed = textList(r.modelsUsed, FAN_OUT_MODELS_MAX, 256, true);
  if (modelsUsed.length) leaf.modelsUsed = modelsUsed;
  return leaf;
}

/** The strings of a list, each trimmed and capped, at most `max` of them, distinct when asked. Anything else is dropped. */
function textList(v: unknown, max: number, each: number, distinct = false): string[] {
  if (!Array.isArray(v)) return [];
  const out: string[] = [];
  for (const item of v) {
    const t = text(item, each);
    if (!t || (distinct && out.includes(t))) continue;
    out.push(t);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * A leaf's tool calls as the ledger holds them: each entry names its tool, an undeclared outcome reads as `error` (a call
 * is never counted as having run on a value nobody declared), time is a non-negative integer, and the list is capped.
 */
function toolCallsOf(v: unknown): FanOutToolCall[] {
  if (!Array.isArray(v)) return [];
  const out: FanOutToolCall[] = [];
  for (const raw of v) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const tool = text(r.tool, FAN_OUT_TOOL_NAME_MAX);
    if (!tool) continue;
    const outcome: FanOutToolOutcome = (FAN_OUT_TOOL_OUTCOMES as readonly string[]).includes(r.outcome as string)
      ? r.outcome as FanOutToolOutcome
      : 'error';
    out.push({ tool, outcome, ms: count(r.ms) ?? 0 });
    if (out.length >= FAN_OUT_TOOL_CALLS_MAX) break;
  }
  return out;
}

/** A leaf's guardrail findings, each side capped, or undefined when neither side has one. */
function guardrailOf(v: unknown): FanOutGuardrail | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, unknown>;
  const input = textList(r.input, FAN_OUT_FINDINGS_MAX, FAN_OUT_FINDING_MAX);
  const output = textList(r.output, FAN_OUT_FINDINGS_MAX, FAN_OUT_FINDING_MAX);
  if (!input.length && !output.length) return undefined;
  return { ...(input.length ? { input } : {}), ...(output.length ? { output } : {}) };
}

/**
 * The fan-out an analytics record declares, or null when it declares none. The first entry of a key wins, so one leaf is
 * one row however the record repeats it.
 */
export function fanOutAnalyticsOf(raw: { fanOutId?: unknown; leaves?: unknown } | null | undefined): FanOutAnalytics | null {
  const fanOutId = text(raw?.fanOutId, FAN_OUT_ID_MAX);
  if (!fanOutId) return null;
  const seen = new Set<string>();
  const leaves: FanOutLeaf[] = [];
  for (const entry of Array.isArray(raw?.leaves) ? raw!.leaves as unknown[] : []) {
    const leaf = fanOutLeafOf(entry);
    if (!leaf || seen.has(leaf.key)) continue;
    seen.add(leaf.key);
    leaves.push(leaf);
  }
  return { fanOutId, leaves };
}

/**
 * Write the consolidated reply's out-of-band analytics record with its fan-out: the turn's own analytics, plus `fanOutId`
 * and `leaves`. One record per message, so the fan-out rides the record the turn's analytics already make, keyed by the
 * reply's message id. Fails open, as every analytics write does.
 */
export async function writeFanOutReplyAnalytics(args: {
  messageId: string;
  channelArn: string;
  analytics: Record<string, unknown>;
  fanOut: FanOutAnalytics;
}): Promise<void> {
  const fanOut = fanOutAnalyticsOf(args.fanOut);
  await writeMessageAnalytics({
    messageId: args.messageId,
    channelArn: args.channelArn,
    analytics: fanOut ? { ...args.analytics, fanOutId: fanOut.fanOutId, leaves: fanOut.leaves } : args.analytics,
  });
}
