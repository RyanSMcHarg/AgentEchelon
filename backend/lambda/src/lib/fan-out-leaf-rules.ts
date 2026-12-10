/**
 * THE PLATFORM'S RULES INSIDE A LEAF (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 5.2), as the callbacks the Strands hooks
 * call. Each rule calls the function a normal turn calls, imported here and never copied: the input and output guardrail
 * from `turn-guardrails.ts`, marker and reasoning stripping from `message-markers.ts`, the tool allowlist rule from
 * `turn-tools.ts` and the iteration bound from `turn-loop-bounds.ts`. Two implementations of a guardrail policy is the
 * failure this module exists to prevent; `fan-out-reuses-turn-rules.test.ts` holds it to that.
 *
 * Pure of the SDK: the adapter (`fan-out-graph.ts`) registers these on the SDK's hook events, so the rules are tested
 * without loading it. Every callback also records what the leaf did (`LeafLedger`), which becomes the leaf's ledger row:
 * each model call, each tool call with its outcome and time, the guardrail findings and the models used.
 */
import { applyInputGuardrail, applyOutputGuardrail, takeOutputGuardrailFindings } from './turn-guardrails.js';
import { stripMessageMarkers, stripReasoningTags } from './message-markers.js';
import { filterToolSpecsByProfile } from './turn-tools.js';
import { MAX_TOOL_ITERATIONS } from './turn-loop-bounds.js';
import { REPORT_RESULT_TOOL_NAME, type LeafResult } from './fan-out-delegation.js';
import type { FanOutLeaf } from './fan-out-ledger.js';

/** A leaf ends after this many model calls: the turn's tool rounds and the answer, the turn's own bound. */
export const leafModelCallBound = (): number => MAX_TOOL_ITERATIONS + 1;
/** The most tool calls a ledger row records. */
export const LEAF_TOOL_CALLS_RECORDED = 20;

/** What a leaf did, accumulated by its callbacks. */
export interface LeafLedger {
  modelCalls: number;
  modelMs: number;
  toolMs: number;
  toolCalls: Array<{ tool: string; outcome: 'ok' | 'refused' | 'error'; ms: number }>;
  guardrail: { input: string[]; output: string[] };
  modelsUsed: string[];
  /** Why the loop was ended by a rule, when one ended it. */
  endedBy?: 'input-guardrail' | 'iteration-bound';
  result?: LeafResult;
}

/** Output-guardrail calls run one at a time, so the findings each call records are read back as that call's alone. */
let outputGuard: Promise<unknown> = Promise.resolve();

export interface LeafRulesInput {
  key: string;
  /** The tools this leaf may run, before `report_result`, which every leaf has. */
  tools: readonly string[];
  guardrailId?: string;
  copy?: object | null;
  modelId: string;
  now?: () => number;
}

/** The leaf's rules and its ledger. One instance per leaf. */
export function leafRules(input: LeafRulesInput) {
  const now = input.now ?? Date.now;
  const ledger: LeafLedger = { modelCalls: 0, modelMs: 0, toolMs: 0, toolCalls: [], guardrail: { input: [], output: [] }, modelsUsed: [] };
  // THE ALLOWLIST IS THE TURN'S RULE: the specs the leaf was given, filtered by its permitted names, as a turn's are.
  const permitted = new Set(filterToolSpecsByProfile(
    [...input.tools, REPORT_RESULT_TOOL_NAME].map((name) => ({ toolSpec: { name } })),
    [...input.tools, REPORT_RESULT_TOOL_NAME],
  ).map((s) => s.toolSpec.name));
  let modelCallStartedAt = 0;
  /** Whether the next model call is the retry of one that failed. */
  let retrying = false;
  const toolStartedAt = new Map<string, number>();

  return {
    ledger,
    permitted,

    /**
     * BEFORE THE LEAF RUNS: its briefing passes the input guardrail, as a person's message does. A block ends the leaf
     * with no model call; the findings are recorded whether or not it blocked. Returns the cancel text, or undefined.
     */
    async beforeInvocation(briefingText: string): Promise<string | undefined> {
      const verdict = await applyInputGuardrail(briefingText, input.guardrailId, input.copy ?? undefined);
      ledger.guardrail.input.push(...verdict.findings);
      if (verdict.blocked) {
        ledger.endedBy = 'input-guardrail';
        return verdict.message || 'blocked';
      }
      return undefined;
    },

    /**
     * BEFORE EACH MODEL CALL: the iteration bound. Past it, the call is cancelled and the loop ends. A retry of a failed call
     * (the SDK's retry strategy, `fan-out-graph.ts`) is the same iteration attempted again, so it is timed and not counted.
     */
    beforeModelCall(): string | undefined {
      if (retrying) {
        retrying = false;
        modelCallStartedAt = now();
        return undefined;
      }
      if (ledger.modelCalls >= leafModelCallBound()) {
        ledger.endedBy = 'iteration-bound';
        return 'iteration bound reached';
      }
      ledger.modelCalls += 1;
      modelCallStartedAt = now();
      if (!ledger.modelsUsed.includes(input.modelId)) ledger.modelsUsed.push(input.modelId);
      return undefined;
    },

    /**
     * AFTER EACH MODEL CALL: its time and the model it ran on. Whether a failed call is retried is the SDK's retry strategy's
     * decision alone (`LEAF_MODEL_ATTEMPTS`, `fan-out-graph.ts`); a failed call marks the next call as its retry, so a retry is
     * not counted against the iteration bound. Where the strategy does not retry, the failure ends the leaf and no next call comes.
     */
    afterModelCall(args: { modelId?: string; error?: { name?: string }; attemptCount: number }): void {
      if (modelCallStartedAt) ledger.modelMs += Math.max(0, now() - modelCallStartedAt);
      modelCallStartedAt = 0;
      if (args.modelId && !ledger.modelsUsed.includes(args.modelId)) ledger.modelsUsed.push(args.modelId);
      retrying = args.error !== undefined;
    },

    /** BEFORE EACH TOOL CALL: a tool outside the leaf's allowlist is refused before it runs. Returns the cancel text. */
    beforeToolCall(name: string, toolUseId: string): string | undefined {
      if (!permitted.has(name)) {
        record(name, 'refused', 0);
        return `tool not offered to this subtask: ${name}`;
      }
      toolStartedAt.set(toolUseId, now());
      return undefined;
    },

    /**
     * AFTER EACH TOOL CALL: its outcome and time. On `report_result`, the leaf's result passes the output guardrail and
     * marker stripping, the turn's own functions, before anything reads it.
     */
    async afterToolCall(name: string, toolUseId: string, outcome: { error?: unknown; input?: unknown }): Promise<void> {
      const started = toolStartedAt.get(toolUseId);
      toolStartedAt.delete(toolUseId);
      const ms = started ? Math.max(0, now() - started) : 0;
      ledger.toolMs += ms;
      record(name, outcome.error ? 'error' : 'ok', ms);
      if (name === REPORT_RESULT_TOOL_NAME && !outcome.error) ledger.result = await cleanReport(input.key, outcome.input, input.guardrailId, ledger);
    },
  };

  function record(tool: string, outcome: 'ok' | 'refused' | 'error', ms: number) {
    if (ledger.toolCalls.length < LEAF_TOOL_CALLS_RECORDED) ledger.toolCalls.push({ tool: tool.slice(0, 64), outcome, ms });
  }
}

/** A leaf's text, as a turn's reply is cleaned: reasoning and markers stripped, then the output guardrail. */
async function cleanText(text: string, guardrailId: string | undefined, ledger: LeafLedger): Promise<string> {
  const stripped = stripMessageMarkers(stripReasoningTags(text));
  if (!stripped) return '';
  const run = outputGuard.then(async () => {
    takeOutputGuardrailFindings();
    const guarded = await applyOutputGuardrail(stripped, guardrailId);
    ledger.guardrail.output.push(...takeOutputGuardrailFindings());
    return guarded;
  });
  outputGuard = run.catch(() => undefined);
  return run;
}

/** The report a leaf made, checked and cleaned. An undeclared status reads as `failed`. */
export async function cleanReport(key: string, raw: unknown, guardrailId: string | undefined, ledger: LeafLedger): Promise<LeafResult> {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const status: LeafResult['status'] = r.status === 'completed' || r.status === 'partial' ? r.status : 'failed';
  const summary = await cleanText(typeof r.summary === 'string' ? r.summary : '', guardrailId, ledger);
  const draftText = r.draft && typeof (r.draft as { text?: unknown }).text === 'string' ? (r.draft as { text: string }).text : '';
  const draft = draftText ? await cleanText(draftText, guardrailId, ledger) : '';
  const proposals = Array.isArray(r.proposals)
    ? (r.proposals as unknown[]).filter((p): p is { kind: string; payload?: unknown } => !!p && typeof p === 'object' && typeof (p as { kind?: unknown }).kind === 'string')
      .map((p) => ({ kind: p.kind, payload: p.payload ?? {} }))
    : [];
  return {
    key,
    status,
    summary: summary.slice(0, 300),
    ...(draft ? { draft: { text: draft } } : {}),
    ...(proposals.length ? { proposals } : {}),
    ...(typeof r.error === 'string' && r.error ? { error: r.error.slice(0, 300) } : {}),
  };
}

/**
 * The leaf's ledger row (`FanOutLeaf`, `fan-out-ledger.ts`): from its result where it reported one, else failed with the
 * reason, never omitted (section 6.2). Usage comes from the SDK's own figures.
 */
export function leafRowOf(
  key: string,
  ledger: LeafLedger,
  usage: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number } | undefined,
  modelId: string,
  failure?: string,
): FanOutLeaf {
  const result = ledger.result;
  const reason = failure
    ?? (ledger.endedBy === 'input-guardrail' ? 'the briefing was blocked by the input guardrail'
      : ledger.endedBy === 'iteration-bound' ? 'the iteration bound was reached before a result'
        : result ? result.error : 'ended without reporting a result');
  const status: FanOutLeaf['status'] = failure || !result ? 'failed' : result.status;
  return {
    key,
    status,
    modelId,
    inputTokens: usage?.inputTokens ?? 0,
    outputTokens: usage?.outputTokens ?? 0,
    cacheReadTokens: usage?.cacheReadInputTokens ?? 0,
    modelMs: ledger.modelMs,
    toolMs: ledger.toolMs,
    ...(result?.summary ? { summary: result.summary } : {}),
    ...(status !== 'completed' && reason ? { error: reason } : {}),
    iterations: ledger.modelCalls,
    toolCalls: ledger.toolCalls,
    guardrail: { input: [...new Set(ledger.guardrail.input)], output: [...new Set(ledger.guardrail.output)] },
    modelsUsed: ledger.modelsUsed,
  } as FanOutLeaf;
}
