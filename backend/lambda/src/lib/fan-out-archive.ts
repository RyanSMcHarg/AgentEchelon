/**
 * WHAT THE ARCHIVE KEEPS OF A FAN-OUT (DESIGN-MULTI-AGENT-STRANDS-RUNTIME): its internal exchange, as one platform fact on
 * the stream the conversation archive reads (`AE_FAN_OUT`, `archive-facts.ts`). The Firehose copies it into the S3 archive,
 * the system of record, beside the conversation's own events, and archival projects it into the messages table in the batch
 * it writes messages in. The ledger (`fan_out_leaves`) holds the figures; this holds the words.
 *
 * WHAT IT CARRIES: the subtask list; each leaf's briefing as sent (its rendered prompt, its tools, its model); each leaf's
 * structured result as collation received it (status, summary, draft, proposals, error), or its absence and why; the
 * collation's input (its plan and the prompt its model read) and the reply's message id. Model calls are not recorded one
 * by one: the briefing and the result are the exchange.
 *
 * INLINE, BOUNDED. Every part is capped (`ARCHIVE_TEXT_MAX` per text, at most `FAN_OUT_DEPLOYMENT_MAX_LEAVES` leaves), so a
 * whole fact stays far below the stream's 1 MB record limit; `FAN_OUT_FACT_BUDGET` is checked anyway, and past it the
 * drafts and then the prompts are shortened, marked `truncated`, never dropped silently. No second store is written.
 *
 * GOVERNED AS THE CONVERSATION'S MESSAGES ARE: filed against the conversation and its classification, and against the person
 * who asked (`personId`, an AppInstanceUser id), so it is erased with that person as every archived event is. The archive
 * is written once and never edited: a redaction of the reply is its own archived event and does not erase this fact, as a
 * redaction erases no archived message (SPEC-ACCESS-AND-CONTROLS-AUDITING). It is read only through the admin message read.
 */
import { putFanOutFact, type FanOutExchangeFact } from './archive-facts.js';
import { FAN_OUT_DEPLOYMENT_MAX_LEAVES, type DelegationBlock, type LeafResult, type Subtask } from './fan-out-delegation.js';
import type { FanOutLeaf } from './fan-out-ledger.js';

/** The longest text the fact keeps of any one part: a prompt, a draft, a task. */
export const ARCHIVE_TEXT_MAX = 8_000;
/** The fact's serialized budget, well inside the stream's 1 MB record limit. */
export const FAN_OUT_FACT_BUDGET = 512 * 1024;

export interface FanOutArchiveInput {
  fanOutId: string;
  channelArn: string;
  classification: string;
  assistant: string;
  configId?: string;
  intent?: string;
  /** The person who asked, as an AppInstanceUser ARN. */
  askerArn?: string;
  /** The message the consolidated reply was posted as (the turn's placeholder). */
  replyMessageId: string;
  purpose: string;
  subtasks: Subtask[];
  block: Pick<DelegationBlock, 'maxLeaves' | 'leafModelKey' | 'leafTools'>;
  /** What each leaf was sent, where it ran. */
  briefs?: Array<{ key: string; systemPrompt: string; tools: string[]; modelId: string }>;
  /** Each leaf's result as collation received it; undefined where the leaf did not finish. */
  results?: ReadonlyMap<string, LeafResult | undefined>;
  /** Each leaf's ledger row, for its status and reason. */
  rows: FanOutLeaf[];
  collate?: { kind: string; prompt?: string };
  /** How the fan-out ended. */
  ending: 'completed' | 'recovered';
  at?: string;
}

const cap = (s: unknown, max = ARCHIVE_TEXT_MAX): string | undefined => (typeof s === 'string' && s ? s.slice(0, max) : undefined);
const personIdOf = (arn?: string): string | undefined => {
  const m = /\/user\/([^/]+)$/.exec(arn ?? '');
  return m ? m[1] : undefined;
};

/** The fact for one fan-out: every subtask and leaf, in subtask order, bounded. */
export function fanOutFactOf(input: FanOutArchiveInput): FanOutExchangeFact {
  const rows = new Map(input.rows.map((r) => [r.key, r]));
  const briefs = new Map((input.briefs ?? []).map((b) => [b.key, b]));
  const subtasks = input.subtasks.slice(0, FAN_OUT_DEPLOYMENT_MAX_LEAVES);
  const leaves = subtasks.map((s) => {
    const brief = briefs.get(s.key);
    const result = input.results?.get(s.key);
    const row = rows.get(s.key);
    return {
      key: s.key,
      status: row?.status ?? 'failed',
      ...(row?.error ? { error: cap(row.error, 300) } : {}),
      briefing: brief ? { prompt: cap(brief.systemPrompt), tools: brief.tools, modelId: brief.modelId } : null,
      result: result ? {
        status: result.status,
        summary: cap(result.summary, 300),
        ...(result.draft?.text ? { draft: cap(result.draft.text) } : {}),
        ...(result.proposals?.length ? { proposals: result.proposals.slice(0, 5).map((p) => ({ kind: cap(p.kind, 64), payload: p.payload })) } : {}),
        ...(result.error ? { error: cap(result.error, 300) } : {}),
      } : null,
    };
  });
  const personId = personIdOf(input.askerArn);
  const fact: FanOutExchangeFact = {
    factId: `${input.fanOutId}#exchange`,
    channelArn: input.channelArn,
    classification: input.classification,
    fanOutId: input.fanOutId,
    assistant: input.assistant,
    ...(input.configId ? { configId: input.configId } : {}),
    ...(input.intent ? { intent: input.intent } : {}),
    ...(personId ? { personId } : {}),
    replyMessageId: input.replyMessageId,
    ending: input.ending,
    purpose: cap(input.purpose, 300) ?? '',
    bound: { maxLeaves: input.block.maxLeaves, leafModelKey: input.block.leafModelKey, leafTools: input.block.leafTools },
    subtasks: subtasks.map((s) => ({ key: s.key, task: cap(s.task) ?? '', ...(s.tools ? { tools: s.tools } : {}) })),
    leaves,
    ...(input.collate ? { collate: { kind: input.collate.kind, ...(input.collate.prompt ? { prompt: cap(input.collate.prompt, 4 * ARCHIVE_TEXT_MAX) } : {}) } } : {}),
    at: input.at ?? new Date().toISOString(),
  };
  return withinBudget(fact);
}

/** Past the budget, drafts then prompts are shortened, and the fact says so. */
function withinBudget(fact: FanOutExchangeFact): FanOutExchangeFact {
  const size = () => Buffer.byteLength(JSON.stringify(fact), 'utf8');
  if (size() <= FAN_OUT_FACT_BUDGET) return fact;
  const leaves = fact.leaves as Array<{ briefing: { prompt?: string } | null; result: { draft?: string } | null }>;
  for (const l of leaves) if (l.result?.draft) l.result.draft = l.result.draft.slice(0, 1000);
  for (const l of leaves) if (l.briefing?.prompt) l.briefing.prompt = l.briefing.prompt.slice(0, 1000);
  const collate = fact.collate as { prompt?: string } | undefined;
  if (collate?.prompt) collate.prompt = collate.prompt.slice(0, 4000);
  fact.truncated = true;
  return fact;
}

/** Put the fan-out's exchange on the archive's stream. Never throws: the reply and the ledger stand without it, loudly. */
export async function archiveFanOut(input: FanOutArchiveInput, deps: Parameters<typeof putFanOutFact>[1] = {}): Promise<boolean> {
  const put = await putFanOutFact(fanOutFactOf(input), deps);
  if (!put) console.error('[fan-out] the exchange was not archived', { fanOutId: input.fanOutId });
  return put;
}

/** The exchange a stored fact describes, for the admin read: the fact's own fields, nothing added. */
export function fanOutExchangeOf(metadata: unknown): Record<string, unknown> | null {
  if (!metadata || typeof metadata !== 'object') return null;
  const m = metadata as Record<string, unknown>;
  return typeof m.fanOutId === 'string' && typeof m.channelArn === 'string' ? m : null;
}
