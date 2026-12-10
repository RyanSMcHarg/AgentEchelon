/**
 * A LEAF THAT FINISHED IS KEPT WHEN ANOTHER TIMES OUT (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6 and 9).
 *
 * The Strands Graph (1.27.0, `multiagent/graph.js`, `_streamNode`) THROWS when one node runs past `nodeTimeout`, and returns no
 * result for any node, after waiting for every other in-flight node to finish. Reading that throw as "every leaf failed" turned
 * a fan-out that one slow leaf exceeded into "nothing finished", the case fail-soft collation exists for. Each leaf's report is
 * captured by its own hooks, so it is read from there.
 *
 * `runLeafGraph` is driven here against a stand-in for the SDK that does what 1.27.0 does: the leaves that finish report
 * through their `AfterToolCallEvent` hooks, then the Graph throws the SDK's own node-timeout error naming the slow leaf. The
 * same module also gives each agent the SDK's retry strategy, bounded, and guards exactly what a leaf is sent.
 */
import * as fs from 'fs';
import * as path from 'path';

const mockInputGuard = jest.fn();
jest.mock('../../lambda/src/lib/turn-guardrails', () => ({
  ...jest.requireActual('../../lambda/src/lib/turn-guardrails'),
  applyInputGuardrail: (...a: unknown[]) => mockInputGuard(...a),
  applyOutputGuardrail: async (t: string) => t,
  takeOutputGuardrailFindings: () => [],
}));

/** What the stand-in SDK saw, and what its Graph does when invoked. */
const sdkSaw: { agents: Array<{ id: string; config: Record<string, any>; hooks: Map<unknown, Array<(e: any) => unknown>> }>; graph?: Record<string, any> } = { agents: [] };
let graphPlay: (agents: typeof sdkSaw.agents) => Promise<{ results: unknown[] }> = async () => ({ results: [] });

jest.mock('@strands-agents/sdk', () => {
  class Event { constructor(public readonly kind: string) {} }
  const events = {
    BeforeInvocationEvent: new Event('beforeInvocation'), BeforeModelCallEvent: new Event('beforeModelCall'),
    AfterModelCallEvent: new Event('afterModelCall'), BeforeToolCallEvent: new Event('beforeToolCall'),
    AfterToolCallEvent: new Event('afterToolCall'),
  };
  class DefaultModelRetryStrategy { constructor(public readonly opts: { maxAttempts?: number }) {} }
  class Agent {
    hooks = new Map<unknown, Array<(e: any) => unknown>>();
    metrics = { accumulatedUsage: { inputTokens: 7, outputTokens: 3 } };
    constructor(public readonly config: Record<string, any>) { sdkSaw.agents.push({ id: config.id, config, hooks: this.hooks }); }
    addHook(event: unknown, cb: (e: any) => unknown) { this.hooks.set(event, [...(this.hooks.get(event) ?? []), cb]); }
  }
  class Graph {
    constructor(public readonly config: Record<string, any>) { sdkSaw.graph = config; }
    invoke() { return graphPlay(sdkSaw.agents); }
  }
  return {
    ...events, DefaultModelRetryStrategy, Agent, Graph,
    BedrockModel: class { constructor(public readonly config: unknown) {} },
    tool: (spec: unknown) => spec,
  };
}, { virtual: true });

import { runLeafGraph, leafOutcomesAfterGraph, leafGuardedInput, LEAF_MODEL_ATTEMPTS } from '../../lambda/src/lib/fan-out-graph';

/** The SDK's own node-timeout error, worded as `multiagent/graph.js` words it. */
const nodeTimeoutError = (ms: number, nodeId: string) =>
  new Error(`node_timeout=<${ms}>, node_id=<${nodeId}>, graph_id=<fan-out> | node exceeded wall-clock budget`);

/** A leaf reporting its result, as the SDK fires the hook after `report_result` runs. */
async function report(agent: (typeof sdkSaw.agents)[number], status: string, summary: string) {
  for (const cb of agent.hooks.get((jest.requireMock('@strands-agents/sdk') as any).AfterToolCallEvent) ?? []) {
    await cb({ toolUse: { name: 'report_result', toolUseId: `${agent.id}-rr`, input: { status, summary } } });
  }
}

const BLOCK = { maxLeaves: 3, leafModelKey: 'haiku', leafTools: ['read_deployment_health'], briefing: 'Investigate one part.', nodeTimeoutMs: 5_000, timeoutMs: 20_000 };
const input = () => ({
  purpose: 'Answer three things at once', block: BLOCK as never,
  subtasks: [{ key: 'a', task: 'part a' }, { key: 'b', task: 'part b' }, { key: 'slow', task: 'part c' }],
  leafModelId: 'us.haiku', credentials: { accessKeyId: 'a', secretAccessKey: 's' }, region: 'us-east-1', classification: 'premium',
  contextPrefixes: ['context/premium/'], contextBucket: 'b',
});

beforeEach(() => {
  sdkSaw.agents = []; delete sdkSaw.graph;
  mockInputGuard.mockReset().mockResolvedValue({ blocked: false, message: '', findings: [] });
});

describe('a node timeout', () => {
  it('keeps every leaf that reported, and records only the slow one as timed out', async () => {
    graphPlay = async (agents) => {
      await report(agents.find((a) => a.id === 'a')!, 'completed', 'a found');
      await report(agents.find((a) => a.id === 'b')!, 'completed', 'b found');
      throw nodeTimeoutError(5_000, 'slow');
    };
    const out = await runLeafGraph(input() as never);
    expect(out.rows.map((r) => [r.key, r.status])).toEqual([['a', 'completed'], ['b', 'completed'], ['slow', 'failed']]);
    expect(out.rows.find((r) => r.key === 'slow')?.error).toBe('the leaf timed out');
    expect(out.results.get('a')).toMatchObject({ status: 'completed', summary: 'a found' });
    expect(out.results.get('slow')).toBeUndefined();
  });

  it('the whole fan-out past its time keeps what reported, and says why the rest did not', async () => {
    graphPlay = async (agents) => {
      await report(agents.find((a) => a.id === 'a')!, 'partial', 'a half');
      throw new Error('timeout=<20000>, graph_id=<fan-out> | graph exceeded wall-clock budget');
    };
    const out = await runLeafGraph(input() as never);
    expect(out.rows.map((r) => [r.key, r.status])).toEqual([['a', 'partial'], ['b', 'failed'], ['slow', 'failed']]);
    expect(out.rows.find((r) => r.key === 'b')?.error).toMatch(/ran out of time before this leaf reported/);
  });

  it('a Graph that returned is read node by node, as before', async () => {
    graphPlay = async (agents) => {
      await report(agents.find((a) => a.id === 'a')!, 'completed', 'a found');
      return { results: [{ nodeId: 'a', status: 'COMPLETED' }, { nodeId: 'b', status: 'FAILED', error: new Error('model refused') }, { nodeId: 'slow', status: 'CANCELLED' }] };
    };
    const out = await runLeafGraph(input() as never);
    expect(out.rows.map((r) => [r.key, r.status, r.error])).toEqual([['a', 'completed', undefined], ['b', 'failed', 'model refused'], ['slow', 'failed', 'the leaf timed out']]);
  });
});

describe('what each agent is given', () => {
  it('the SDK\'s own retry strategy, one per agent, bounded at the leaf\'s attempts', async () => {
    graphPlay = async () => ({ results: [] });
    await runLeafGraph(input() as never);
    const strategies = sdkSaw.agents.map((a) => a.config.retryStrategy);
    expect(strategies.every((s) => s?.opts?.maxAttempts === LEAF_MODEL_ATTEMPTS)).toBe(true);
    expect(new Set(strategies).size).toBe(sdkSaw.agents.length);
    expect(LEAF_MODEL_ATTEMPTS).toBe(3);
  });

  it('the input guardrail checks what the leaf is sent: the purpose and its subtask', async () => {
    graphPlay = async () => ({ results: [] });
    await runLeafGraph(input() as never);
    const a = sdkSaw.agents.find((x) => x.id === 'a')!;
    for (const cb of a.hooks.get((jest.requireMock('@strands-agents/sdk') as any).BeforeInvocationEvent) ?? []) await cb({});
    expect(mockInputGuard).toHaveBeenCalledWith('Answer three things at once\n\npart a', undefined, undefined);
    expect(leafGuardedInput({ task: ' part a ' }, '')).toBe('part a');
  });
});

describe('leafOutcomesAfterGraph', () => {
  it('reads the slow leaf from the error, and keeps a leaf that reported even when the error names it', () => {
    const reported = { key: 'x', status: 'completed' as const, summary: 's' };
    const out = leafOutcomesAfterGraph([{ key: 'x', reported }, { key: 'y' }], new Map(), nodeTimeoutError(5_000, 'x'));
    expect(out.get('x')).toBeUndefined();
    expect(out.get('y')).toBe('the leaf did not report before the fan-out ended');
  });

  it('an error worded otherwise still keeps a leaf that reported and fails one that did not', () => {
    const out = leafOutcomesAfterGraph([{ key: 'x', reported: { key: 'x', status: 'completed', summary: 's' } }, { key: 'y' }], new Map(), new Error('something else'));
    expect([out.get('x'), out.get('y')]).toEqual([undefined, 'the leaf did not report before the fan-out ended']);
  });

  it('the wording read is the installed SDK\'s own', () => {
    const graphJs = fs.readFileSync(path.join(__dirname, '../../node_modules/@strands-agents/sdk/dist/src/multiagent/graph.js'), 'utf8');
    expect(graphJs).toContain('node_id=<${node.id}>, graph_id=<${this.id}> | node exceeded wall-clock budget');
    expect(graphJs).toContain('graph exceeded wall-clock budget');
  });
});
