/**
 * THE LEAVES, RUN AS A STRANDS GRAPH (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 2, 5 and 6, decision C).
 *
 * One `Agent` per sub-task, each an independent node of one `Graph` with no edges: parallel up to `maxLeaves`
 * (`maxConcurrency`), each bounded by `nodeTimeoutMs` (`nodeTimeout`, cooperative through the agent's cancel signal, which
 * every leaf tool forwards) and the whole by `timeoutMs` (`timeout`). Never `Swarm` and never an agent as another agent's
 * tool: leaves are independent and only the collation speaks.
 *
 * THE COLLATION RUNS AFTER THE GRAPH, NOT AS A NODE OF IT. The SDK's Graph runs a node only when every incoming edge's
 * source COMPLETED, so a collate node behind the leaves would never run once any leaf failed or timed out, which is the
 * case fail-soft collation exists for. The coordinator reads every leaf's terminal result once the Graph returns and
 * collates them itself (`fan-out-collate.ts`).
 *
 * The platform's rules attach as hooks that call the turn's own functions (`fan-out-leaf-rules.ts`). Each leaf's model
 * runs on the leaf session (`clientConfig.credentials`), and each tool is a thin wrapper over the handler the processor
 * dispatches, called with the leaf session's credentials: the leaf reads only what its narrowed session reaches.
 *
 * The SDK is ESM and is loaded with a dynamic import, so this module is the only one that touches it.
 */
import type { AwsCredentialIdentity } from '@aws-sdk/types';
import { loadCompanyContext, loadPlatformInfo } from './company-context.js';
import { readDeploymentHealth } from './deployment-health.js';
import { searchCorporateTravel, type TravelSearchArgs } from './corporate-travel-tool.js';
import { COMPANY_CONTEXT_TOOL_CONFIG, DEPLOYMENT_HEALTH_TOOL_CONFIG, PLATFORM_INFO_TOOL_CONFIG } from './turn-tools.js';
import { CORPORATE_TRAVEL_TOOL_SPEC } from './corporate-travel-tool.js';
import { REPORT_RESULT_INPUT_SCHEMA, REPORT_RESULT_TOOL_NAME, leafToolsFor, type DelegationBlock, type Subtask } from './fan-out-delegation.js';
import { leafRules, leafRowOf } from './fan-out-leaf-rules.js';
import type { FanOutLeaf } from './fan-out-ledger.js';
import type { LeafResult } from './fan-out-delegation.js';

/** A leaf's answer per model call: a finding and a draft, never a document. */
export const LEAF_MAX_TOKENS = 2000;
/** A leaf's model attempts for one call: the first and up to two retries of a throttle or a network failure (section 9). */
export const LEAF_MODEL_ATTEMPTS = 3;

export interface LeafGraphInput {
  purpose: string;
  subtasks: Subtask[];
  block: DelegationBlock;
  profileTools?: string[];
  leafModelId: string;
  /** The leaf session: the orchestrator's own, narrowed by the vend. */
  credentials: AwsCredentialIdentity;
  region: string;
  classification: string;
  /** The company context prefixes the assistant's role reads. */
  contextPrefixes: string[];
  contextBucket: string;
  watchedAlarm?: string;
  guardrailId?: string;
  copy?: object;
}

export interface LeafGraphOutput {
  rows: FanOutLeaf[];
  /** What each leaf was sent: its rendered prompt, its tools and its model, for the archive. */
  briefs: Array<{ key: string; systemPrompt: string; tools: string[]; modelId: string }>;
  results: Map<string, LeafResult | undefined>;
  wallMs: number;
}

/** The leaf's tool descriptions, from the specs the turn offers, so a leaf and a turn read one description. */
function specOf(name: string): { description: string; inputSchema: unknown } {
  const all = [...COMPANY_CONTEXT_TOOL_CONFIG.tools, ...PLATFORM_INFO_TOOL_CONFIG.tools, ...DEPLOYMENT_HEALTH_TOOL_CONFIG.tools, CORPORATE_TRAVEL_TOOL_SPEC];
  const s = all.find((t) => t.toolSpec.name === name)!.toolSpec;
  return { description: s.description, inputSchema: s.inputSchema.json };
}

/** One leaf tool: the processor's handler, called on the leaf session. */
function runLeafTool(name: string, input: Record<string, unknown>, g: LeafGraphInput): Promise<unknown> {
  switch (name) {
    case 'load_company_context': {
      const docs = Array.isArray(input.documents) ? (input.documents as unknown[]).filter((d): d is string => typeof d === 'string') : undefined;
      return loadCompanyContext(g.contextBucket, g.classification, { ...(docs?.length ? { documents: docs } : {}), prefixes: g.contextPrefixes, credentials: g.credentials });
    }
    case 'load_platform_info':
      return loadPlatformInfo(g.contextBucket, g.classification, { credentials: g.credentials });
    case 'read_deployment_health':
      return readDeploymentHealth(g.credentials, { windowMinutes: Number(input.windowMinutes) || undefined, ...(g.watchedAlarm ? { watchedAlarm: g.watchedAlarm } : {}) });
    case 'search_corporate_travel':
      return Promise.resolve(searchCorporateTravel(input as unknown as TravelSearchArgs));
    default:
      return Promise.resolve({ error: `unknown tool: ${name}` });
  }
}

/** A tool call that settles when its work does or when the leaf is cancelled, whichever is first. */
export function untilAborted<T>(work: Promise<T>, signal?: AbortSignal): Promise<T | { error: string }> {
  if (!signal) return work;
  if (signal.aborted) return Promise.resolve({ error: 'cancelled: the subtask ran out of time' });
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve({ error: 'cancelled: the subtask ran out of time' });
    signal.addEventListener('abort', onAbort, { once: true });
    work.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
  });
}

/** The leaf's whole prompt: the version's briefing and the sub-task. A leaf carries no persona of its own. */
export function leafSystemPrompt(block: DelegationBlock, subtask: Subtask, purpose: string): string {
  return [
    block.briefing.trim(),
    '',
    `The overall purpose: ${purpose || 'see the subtask'}.`,
    `Your subtask (${subtask.key}): ${subtask.task}`,
    '',
    `Finish by calling ${REPORT_RESULT_TOOL_NAME} exactly once with your status, a one-line summary and, where useful, a `
      + 'draft of what the reply may say. Anything that would change something outside goes in proposals; you act on nothing.',
  ].join('\n');
}

/** Run every leaf and return one ledger row per sub-task, in sub-task order, and each leaf's result. */
export async function runLeafGraph(g: LeafGraphInput): Promise<LeafGraphOutput> {
  const sdk = await import('@strands-agents/sdk');
  const started = Date.now();
  const leaves = g.subtasks.map((subtask) => {
    const tools = leafToolsFor(g.block, g.profileTools, subtask.tools);
    const rules = leafRules({ key: subtask.key, tools, ...(g.guardrailId ? { guardrailId: g.guardrailId } : {}), ...(g.copy ? { copy: g.copy } : {}), modelId: g.leafModelId });
    const strandsTools = [
      ...tools.map((name) => sdk.tool({
        name,
        ...specOf(name),
        // THE NODE TIMEOUT REACHES THE TOOL: the call settles as cancelled the moment the leaf's signal aborts, so a read
        // that outlives its node holds nothing up, and its session can post nothing either way.
        callback: async (input: unknown, ctx: { cancelSignal?: AbortSignal }) =>
          (await untilAborted(runLeafTool(name, (input ?? {}) as Record<string, unknown>, g), ctx?.cancelSignal)) as never,
      } as never)),
      sdk.tool({
        name: REPORT_RESULT_TOOL_NAME,
        description: 'Report this subtask\'s result. Call it exactly once, last.',
        inputSchema: REPORT_RESULT_INPUT_SCHEMA as never,
        callback: () => ({ received: true }),
      } as never),
    ];
    const agent = new sdk.Agent({
      id: subtask.key,
      name: subtask.key,
      model: new sdk.BedrockModel({ modelId: g.leafModelId, region: g.region, stream: false, maxTokens: LEAF_MAX_TOKENS, clientConfig: { credentials: g.credentials } }),
      tools: strandsTools as never,
      systemPrompt: leafSystemPrompt(g.block, subtask, g.purpose),
      printer: false,
      // THE THROTTLE BOUND IS THE SDK'S OWN STRATEGY, one per agent as the SDK requires: throttles and network failures are retried
      // with its backoff up to the leaf's attempts, and no further. A hook that set `retry` beside the default strategy bounded
      // nothing, since the default kept retrying after it, to six attempts.
      retryStrategy: new sdk.DefaultModelRetryStrategy({ maxAttempts: LEAF_MODEL_ATTEMPTS }),
    } as never) as InstanceType<typeof sdk.Agent>;
    // WHAT THE LEAF IS SENT, AND NOTHING ELSE, passes the input guardrail: the purpose (its user message and part of its prompt)
    // and its subtask. The version's briefing is the builder's own text; the person's words reach a leaf only as the orchestrator
    // quoted them in these two, which is why these two are checked.
    const briefing = leafGuardedInput(subtask, g.purpose);
    agent.addHook(sdk.BeforeInvocationEvent, async (e) => {
      const cancel = await rules.beforeInvocation(briefing);
      if (cancel) e.cancel = cancel;
    });
    agent.addHook(sdk.BeforeModelCallEvent, (e) => {
      const cancel = rules.beforeModelCall();
      if (cancel) e.cancel = cancel;
    });
    agent.addHook(sdk.AfterModelCallEvent, (e) => {
      rules.afterModelCall({ attemptCount: e.attemptCount, ...(e.error ? { error: e.error } : {}) });
    });
    agent.addHook(sdk.BeforeToolCallEvent, (e) => {
      const cancel = rules.beforeToolCall(e.toolUse.name, e.toolUse.toolUseId);
      if (cancel) e.cancel = cancel;
    });
    agent.addHook(sdk.AfterToolCallEvent, async (e) => {
      await rules.afterToolCall(e.toolUse.name, e.toolUse.toolUseId, { ...(e.error ? { error: e.error } : {}), input: e.toolUse.input });
    });
    return { subtask, agent, rules, brief: { key: subtask.key, systemPrompt: leafSystemPrompt(g.block, subtask, g.purpose), tools: [...tools], modelId: g.leafModelId } };
  });

  const graph = new sdk.Graph({
    id: 'fan-out',
    nodes: leaves.map(({ agent }) => ({ agent, timeout: g.block.nodeTimeoutMs })) as never,
    edges: [],
    maxConcurrency: g.block.maxLeaves,
    maxSteps: leaves.length,
    nodeTimeout: g.block.nodeTimeoutMs,
    timeout: g.block.timeoutMs,
  });

  const nodeOutcome = new Map<string, NodeOutcome>();
  let graphError: unknown;
  try {
    const result = await graph.invoke(g.purpose || 'run the subtasks');
    for (const r of result.results) {
      nodeOutcome.set(r.nodeId, { status: r.status, ...(r.error ? { error: r.error.message } : {}), ...(r.usage ? { usage: r.usage } : {}) });
    }
  } catch (err) {
    // THE GRAPH THROWS WHEN ONE LEAF TIMES OUT, and returns no result for any (`multiagent/graph.js`, `_streamNode`); it still
    // waits for every other leaf to finish first. What each leaf reported was captured by its own hooks, so it is read below.
    graphError = err;
  }

  const outcomes = leafOutcomesAfterGraph(leaves.map(({ subtask, rules }) => ({ key: subtask.key, reported: rules.ledger.result })), nodeOutcome, graphError);
  const rows: FanOutLeaf[] = [];
  const results = new Map<string, LeafResult | undefined>();
  for (const { subtask, agent, rules } of leaves) {
    const node = nodeOutcome.get(subtask.key);
    const usage = node?.usage ?? agent.metrics?.accumulatedUsage;
    const row = leafRowOf(subtask.key, rules.ledger, usage, g.leafModelId, outcomes.get(subtask.key));
    rows.push(row);
    results.set(subtask.key, row.status === 'failed' ? undefined : rules.ledger.result);
  }
  return { rows, results, briefs: leaves.map((l) => l.brief), wallMs: Date.now() - started };
}

/** What the Graph returned for one node, where it returned anything. */
export interface NodeOutcome { status: string; error?: string; usage?: { inputTokens?: number; outputTokens?: number; cacheReadInputTokens?: number } }

/**
 * WHY EACH LEAF FAILED, OR UNDEFINED WHERE IT DID NOT, from what the Graph returned or threw and what each leaf reported.
 *
 * A Graph that returned names each node's status. A Graph that threw (a leaf past its node timeout, or the whole past its own)
 * names none, so a leaf that reported its result before the Graph ended keeps it, and a leaf the error names that did not is
 * recorded as timed out. The error's wording is only read for that name: a leaf that reported is kept, and one that did not is failed,
 * whatever the wording says.
 */
export function leafOutcomesAfterGraph(
  leaves: ReadonlyArray<{ key: string; reported?: LeafResult }>,
  nodeOutcome: ReadonlyMap<string, NodeOutcome>,
  graphError?: unknown,
): Map<string, string | undefined> {
  const message = graphError === undefined ? '' : String((graphError as Error)?.message ?? graphError);
  const timedOutNode = /node_id=<([^>]+)>[^|]*\|\s*node exceeded/.exec(message)?.[1];
  const graphTimedOut = /graph exceeded wall-clock budget/.test(message);
  const out = new Map<string, string | undefined>();
  for (const { key, reported } of leaves) {
    const node = nodeOutcome.get(key);
    if (node) {
      out.set(key, node.status === 'COMPLETED' ? undefined
        : node.status === 'CANCELLED' ? 'the leaf timed out' : node.error ?? `the leaf ended ${node.status.toLowerCase()}`);
    } else if (graphError === undefined) {
      out.set(key, 'the leaf did not run');
    } else if (reported) {
      // Its result was in before the Graph ended, even where its own node then ran past its time.
      out.set(key, undefined);
    } else if (key === timedOutNode) {
      out.set(key, 'the leaf timed out');
    } else {
      out.set(key, graphTimedOut ? 'the fan-out ran out of time before this leaf reported' : 'the leaf did not report before the fan-out ended');
    }
  }
  return out;
}

/** The text a leaf's input guardrail checks: exactly what the leaf is sent beyond the version's own briefing. */
export function leafGuardedInput(subtask: Pick<Subtask, 'task'>, purpose: string): string {
  return [purpose, subtask.task].map((t) => (t ?? '').trim()).filter(Boolean).join('\n\n');
}
