/**
 * WHAT A FAN-OUT MAY BE, DECIDED FROM THE ASSISTANT'S OWN VERSION (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.2 and 6.3).
 *
 * A version declares a `delegation` block per intent. Declaring it is the switch: the processor offers
 * `delegate_subtasks` on a turn of that intent and on no other, and an assistant whose version declares none never sees
 * the tool. Every rule here is a pure function over the version body, so activation, the processor's delegate tool, the
 * coordinator and the vend read one rule.
 *
 * A LEAF'S REACH NEVER EXTENDS BEYOND ITS ASSISTANT. Its model is one the orchestrating assistant's version answers on
 * (its default, classifier, each route's primary and fallback, each step override): not merely one the classification
 * allows. Its tools are the assistant's own tools, among the read-only tools a leaf may run, and never a tool that
 * changes, posts or proposes anything. A sub-task narrows the leaf's tools and never widens them. IAM is the second layer
 * on each (`fan-out-leaf-session.ts`).
 */
import { MAX_TOOL_ITERATIONS } from './turn-loop-bounds.js';

/** The deployment's limit on leaves per fan-out; a version's `maxLeaves` is at most this. */
export const FAN_OUT_DEPLOYMENT_MAX_LEAVES = 10;
/** The coordinator Lambda's timeout, and the time collation and the reply keep after the leaves' deadline. */
export const FAN_OUT_COORDINATOR_TIMEOUT_MS = 300_000;
export const FAN_OUT_COLLATION_MARGIN_MS = 60_000;

/**
 * A classification's coordinator, by its fixed function name: the instance's function prefix and the classification, both of
 * which the processor already carries (`DEPLOYMENT_FUNCTION_PREFIX`, `CLASSIFICATION`). The stack names the function by this
 * and the processor derives it, so the processor's environment carries no reference to the coordinator and the coordinator's
 * grant on the processor closes no dependency loop.
 */
export function fanOutCoordinatorName(functionPrefix: string, classification: string): string {
  return `${functionPrefix}Assistants-${classification}-FanOutCoordinator`;
}
/** The coordinator's recovery function, named so the coordinator's boundary can allow the on-failure invoke by its exact ARN. */
export function fanOutRecoveryName(functionPrefix: string, classification: string): string {
  return `${functionPrefix}Assistants-${classification}-FanOutRecovery`;
}
/** The shortest node timeout a version may declare: one model call and one tool call. */
export const FAN_OUT_MIN_NODE_TIMEOUT_MS = 5_000;
/** The longest briefing template, in characters: the block rides the definition inline, under its parameter limit. */
export const FAN_OUT_BRIEFING_MAX = 1_500;
/** The longest sub-task text and purpose line, in characters. */
export const FAN_OUT_TASK_MAX = 2_000;
export const FAN_OUT_PURPOSE_MAX = 200;
/** A sub-task key: stable within the fan-out, safe in a ledger row and a log line. */
export const FAN_OUT_KEY_PATTERN = /^[A-Za-z0-9_.:-]{1,64}$/;

/** The tool the orchestrator model calls to fan out. */
export const DELEGATE_SUBTASKS_TOOL_NAME = 'delegate_subtasks';
/** The tool a leaf finishes by: its input is the leaf's result (section 6.2). */
export const REPORT_RESULT_TOOL_NAME = 'report_result';

/**
 * THE TOOLS A LEAF MAY RUN: each reads, and none changes, posts, proposes or sends anything. A dashboard, a proposal
 * card, a work item, a task move and a delegation are not here, so a version naming one in `leafTools` is refused.
 * The travel search is a fixed in-process lookup whose host the tool fixes; nothing here takes a host from the model.
 */
export const LEAF_TOOLS = ['load_company_context', 'load_platform_info', 'read_deployment_health', 'search_corporate_travel'] as const;
export type LeafToolName = typeof LEAF_TOOLS[number];
export const isLeafTool = (name: string): name is LeafToolName => (LEAF_TOOLS as readonly string[]).includes(name);

/** One intent's fan-out, as a version declares it. */
export interface DelegationBlock {
  /** Hard cap on sub-tasks per fan-out, and the Graph's `maxConcurrency`. */
  maxLeaves: number;
  /** The model every leaf answers on: one the version itself answers on. */
  leafModelKey: string;
  /** The leaf allowlist: the assistant's own read-only tools. */
  leafTools: string[];
  /** The leaf prompt template; the sub-task is appended to it. A leaf has no persona of its own. */
  briefing: string;
  /** The Graph's `nodeTimeout` and `timeout`. */
  nodeTimeoutMs: number;
  timeoutMs: number;
}

/** A version's fan-outs, by intent key. */
export type VersionDelegation = Record<string, DelegationBlock>;

/** What a fan-out may reach, by intent: the leaf model and tools, the fields the vend decides a leaf's session from. */
export type DelegationReach = Record<string, { leafModelKey: string; leafTools: string[] }>;

/**
 * THE REACH OF A VERSION'S FAN-OUTS, kept on the stored definition when the block itself is a body in the profile store, so
 * the vend decides a leaf from the parameter it already reads and never from S3 or the caller.
 */
export function delegationReachOf(delegation: VersionDelegation): DelegationReach {
  return Object.fromEntries(Object.entries(delegation).map(([intent, b]) => [intent, { leafModelKey: b.leafModelKey, leafTools: [...b.leafTools] }]));
}

/** The model fields of a version that decide which models it answers on (the shape `GrantDefinition` reads). */
export interface VersionModels {
  modelKey?: string;
  models?: {
    default?: string;
    classifier?: string;
    byIntent?: Record<string, { primary?: string; fallback?: string; steps?: Record<string, { primary?: string; fallback?: string } | undefined> } | undefined>;
  };
}

const SENTINEL = 'default';

/**
 * EVERY TEXT MODEL A VERSION ANSWERS ON: its default (or base `modelKey`), its classifier, and each route's primary,
 * fallback and step overrides. The `default` sentinel names no model. A leaf model outside this set is refused at
 * activation and again by the vend at runtime.
 */
export function versionModelKeys(def: VersionModels | null | undefined): string[] {
  const keys = new Set<string>();
  const add = (k?: string) => { if (typeof k === 'string' && k && k !== SENTINEL) keys.add(k); };
  add(def?.models?.default ?? def?.modelKey);
  add(def?.modelKey);
  add(def?.models?.classifier);
  for (const route of Object.values(def?.models?.byIntent ?? {})) {
    add(route?.primary);
    add(route?.fallback);
    for (const step of Object.values(route?.steps ?? {})) { add(step?.primary); add(step?.fallback); }
  }
  return [...keys];
}

/** Whether a leaf model is one the version answers on. */
export function versionRoutesTo(def: VersionModels | null | undefined, modelKey: string): boolean {
  return versionModelKeys(def).includes(modelKey);
}

/**
 * The block's errors against the version it is declared on, each naming the field. Empty means valid.
 * `profileTools` undefined means the version declares every tool, which a leaf still narrows to `LEAF_TOOLS`.
 */
export function delegationBlockErrors(
  intent: string,
  block: unknown,
  version: VersionModels & { tools?: string[] },
  limits: { maxLeaves?: number; coordinatorTimeoutMs?: number } = {},
): string[] {
  const at = `delegation['${intent}']`;
  const errs: string[] = [];
  if (!intent || !FAN_OUT_KEY_PATTERN.test(intent)) errs.push(`${at}: the intent key is not a valid key`);
  if (!block || typeof block !== 'object' || Array.isArray(block)) return [...errs, `${at} must be an object`];
  const b = block as Partial<DelegationBlock>;
  const deploymentMax = limits.maxLeaves ?? FAN_OUT_DEPLOYMENT_MAX_LEAVES;
  if (!Number.isInteger(b.maxLeaves) || (b.maxLeaves as number) < 1 || (b.maxLeaves as number) > deploymentMax) {
    errs.push(`${at}.maxLeaves must be an integer from 1 to ${deploymentMax}, the deployment's limit`);
  }
  if (typeof b.leafModelKey !== 'string' || !b.leafModelKey) {
    errs.push(`${at}.leafModelKey is required`);
  } else if (!versionRoutesTo(version, b.leafModelKey)) {
    errs.push(`${at}.leafModelKey '${b.leafModelKey}' is not a model this version answers on; a leaf answers on one of: ${versionModelKeys(version).join(', ') || 'none'}`);
  }
  if (!Array.isArray(b.leafTools) || b.leafTools.some((t) => typeof t !== 'string')) {
    errs.push(`${at}.leafTools must be a list of tool names`);
  } else {
    const own = version.tools === undefined ? undefined : new Set(version.tools);
    for (const t of b.leafTools) {
      if (!isLeafTool(t)) errs.push(`${at}.leafTools names '${t}', which a leaf may not run: a leaf runs only read-only tools (${LEAF_TOOLS.join(', ')})`);
      else if (own && !own.has(t)) errs.push(`${at}.leafTools names '${t}', which is not one of this assistant's tools`);
    }
    if (new Set(b.leafTools).size !== b.leafTools.length) errs.push(`${at}.leafTools names a tool twice`);
  }
  if (typeof b.briefing !== 'string' || !b.briefing.trim()) errs.push(`${at}.briefing is required`);
  else if (b.briefing.length > FAN_OUT_BRIEFING_MAX) errs.push(`${at}.briefing must be at most ${FAN_OUT_BRIEFING_MAX} characters`);
  const latest = (limits.coordinatorTimeoutMs ?? FAN_OUT_COORDINATOR_TIMEOUT_MS) - FAN_OUT_COLLATION_MARGIN_MS;
  if (!Number.isInteger(b.timeoutMs) || (b.timeoutMs as number) < FAN_OUT_MIN_NODE_TIMEOUT_MS || (b.timeoutMs as number) > latest) {
    errs.push(`${at}.timeoutMs must be an integer from ${FAN_OUT_MIN_NODE_TIMEOUT_MS} to ${latest}, the coordinator's timeout less the collation margin`);
  }
  if (!Number.isInteger(b.nodeTimeoutMs) || (b.nodeTimeoutMs as number) < FAN_OUT_MIN_NODE_TIMEOUT_MS
    || (Number.isInteger(b.timeoutMs) && (b.nodeTimeoutMs as number) > (b.timeoutMs as number))) {
    errs.push(`${at}.nodeTimeoutMs must be an integer from ${FAN_OUT_MIN_NODE_TIMEOUT_MS} to timeoutMs`);
  }
  return errs;
}

/** Every block's errors on a version body. Absent `delegation` is valid: the version fans out on no intent. */
export function versionDelegationErrors(
  body: VersionModels & { tools?: string[]; delegation?: unknown },
  limits?: { maxLeaves?: number; coordinatorTimeoutMs?: number },
): string[] {
  if (body.delegation === undefined) return [];
  if (!body.delegation || typeof body.delegation !== 'object' || Array.isArray(body.delegation)) return ['delegation must be an object keyed by intent'];
  return Object.entries(body.delegation as Record<string, unknown>).flatMap(([intent, block]) => delegationBlockErrors(intent, block, body, limits));
}

/** The block a turn of this intent runs, or undefined when the version declares none for it. */
export function delegationFor(delegation: VersionDelegation | undefined, intent: string | undefined): DelegationBlock | undefined {
  if (!delegation || !intent) return undefined;
  return Object.prototype.hasOwnProperty.call(delegation, intent) ? delegation[intent] : undefined;
}

/** One step that requires a fan-out its version cannot dispatch, with the reason in words. */
export interface RequiredFanOutError { workflow: string; state: string; message: string }

/**
 * A REQUIRED FAN-OUT IS ONE THE VERSION CAN DISPATCH (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5): every step of an
 * intent's machine that requires `delegate_subtasks` belongs to an intent the version's `delegation` declares, because the
 * delegate tool is offered on that intent's turns and on no other. `intents` are the intents whose machines the version
 * runs as its own work (its multi-step intents), `machines` the set it runs. Each refusal names the workflow and the step.
 */
export function requiredFanOutErrors(
  machines: Readonly<Record<string, { states?: Record<string, { requiresTool?: unknown } | undefined> } | undefined>>,
  intents: readonly string[],
  delegation: unknown,
): RequiredFanOutError[] {
  const declared = delegation && typeof delegation === 'object' && !Array.isArray(delegation) ? delegation as VersionDelegation : undefined;
  const errs: RequiredFanOutError[] = [];
  for (const intent of new Set(intents)) {
    if (delegationFor(declared, intent)) continue;
    for (const [state, def] of Object.entries(machines[intent]?.states ?? {})) {
      if (!Array.isArray(def?.requiresTool) || !def.requiresTool.includes(DELEGATE_SUBTASKS_TOOL_NAME)) continue;
      errs.push({
        workflow: intent,
        state,
        message: `the \`${intent}\` workflow requires a fan-out (\`${DELEGATE_SUBTASKS_TOOL_NAME}\`) at \`${state}\`, and this version `
          + `declares no delegation for \`${intent}\`, so the step could never be left; declare delegation['${intent}'] or stop `
          + `running \`${intent}\``,
      });
    }
  }
  return errs;
}

/**
 * THE LEAF'S TOOLS: the block's `leafTools`, within the assistant's own tools and the read-only set, narrowed by what
 * the sub-task asks for. A sub-task can only narrow.
 */
export function leafToolsFor(block: Pick<DelegationBlock, 'leafTools'>, profileTools: readonly string[] | undefined, subtaskTools?: readonly string[]): LeafToolName[] {
  const own = profileTools === undefined ? undefined : new Set(profileTools);
  const asked = subtaskTools === undefined ? undefined : new Set(subtaskTools);
  return block.leafTools.filter((t): t is LeafToolName => isLeafTool(t) && (!own || own.has(t)) && (!asked || asked.has(t)));
}

/** One sub-task as the orchestrator model wrote it (section 6.2). */
export interface Subtask { key: string; task: string; tools?: string[] }
export interface DelegateSubtasksInput { purpose: string; subtasks: Subtask[] }

/**
 * The delegate tool's input, checked, or the refusal the model reads. Over `maxLeaves` is refused and never truncated;
 * a sub-task asking for a tool outside the block's leaf tools is refused rather than quietly narrowed, so the model
 * knows what the leaf can reach.
 */
export function checkDelegateInput(raw: unknown, block: DelegationBlock): { input: DelegateSubtasksInput } | { refusal: string } {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const purpose = typeof r.purpose === 'string' ? r.purpose.trim().slice(0, FAN_OUT_PURPOSE_MAX) : '';
  const list = Array.isArray(r.subtasks) ? r.subtasks : [];
  if (!list.length) return { refusal: 'no subtasks: name at least one' };
  if (list.length > block.maxLeaves) return { refusal: `too many subtasks: at most ${block.maxLeaves} at once; split the request or ask for fewer` };
  const seen = new Set<string>();
  const subtasks: Subtask[] = [];
  for (const entry of list) {
    const e = (entry && typeof entry === 'object' ? entry : {}) as Record<string, unknown>;
    const key = typeof e.key === 'string' ? e.key.trim() : '';
    if (!FAN_OUT_KEY_PATTERN.test(key)) return { refusal: `subtask key '${String(e.key ?? '')}' is not valid: letters, digits, '_', '.', ':' or '-', up to 64` };
    if (seen.has(key)) return { refusal: `subtask key '${key}' is used twice` };
    seen.add(key);
    const task = typeof e.task === 'string' ? e.task.trim().slice(0, FAN_OUT_TASK_MAX) : '';
    if (!task) return { refusal: `subtask '${key}' has no task` };
    let tools: string[] | undefined;
    if (e.tools !== undefined) {
      if (!Array.isArray(e.tools) || e.tools.some((t) => typeof t !== 'string')) return { refusal: `subtask '${key}' tools must be a list of tool names` };
      const outside = (e.tools as string[]).filter((t) => !block.leafTools.includes(t));
      if (outside.length) return { refusal: `subtask '${key}' asks for ${outside.join(', ')}, which a leaf of this assistant cannot run; available: ${block.leafTools.join(', ') || 'none'}` };
      tools = e.tools as string[];
    }
    subtasks.push({ key, task, ...(tools ? { tools } : {}) });
  }
  return { input: { purpose, subtasks } };
}

/** The Converse spec of the delegate tool, with the block's own limit in its description. */
export function delegateSubtasksToolSpec(block: DelegationBlock) {
  return {
    toolSpec: {
      name: DELEGATE_SUBTASKS_TOOL_NAME,
      description:
        `Split this request into at most ${block.maxLeaves} independent subtasks that run in parallel, each read-only, `
        + 'and answer with one consolidated reply once they finish. Use it when the request has separate parts that can '
        + 'be investigated independently. Each subtask may use only these tools: '
        + `${block.leafTools.join(', ') || 'none'}. Subtasks cannot post, change or send anything; anything consequential `
        + 'comes back as a proposal a person confirms. Call it once; the reply follows when the subtasks finish.',
      inputSchema: {
        json: {
          type: 'object',
          properties: {
            purpose: { type: 'string', description: 'One line: what the subtasks are for.' },
            subtasks: {
              type: 'array',
              description: `At most ${block.maxLeaves}.`,
              items: {
                type: 'object',
                properties: {
                  key: { type: 'string', description: 'A short key, unique within this call, for example a person id or an area.' },
                  task: { type: 'string', description: 'What this subtask must find out, in one or two sentences.' },
                  tools: { type: 'array', items: { type: 'string' }, description: 'Narrows the tools this subtask may use. Optional.' },
                },
                required: ['key', 'task'],
              },
            },
          },
          required: ['purpose', 'subtasks'],
        },
      },
    },
  };
}

/**
 * The result a leaf reports by calling `report_result` (section 6.2), the only way a leaf finishes. Proposals are
 * applied only on a person's confirmation (`fan-out-proposals.ts`), never by the leaf or the collation.
 */
export interface LeafResult {
  key: string;
  status: 'completed' | 'partial' | 'failed';
  summary: string;
  draft?: { text: string };
  proposals?: Array<{ kind: string; payload: unknown }>;
  error?: string;
}

/** The leaf's report schema, the input of `report_result`. */
export const REPORT_RESULT_INPUT_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['completed', 'partial', 'failed'] },
    summary: { type: 'string', description: 'One line: what this subtask found or did.' },
    draft: { type: 'object', properties: { text: { type: 'string', description: 'What the reply may say about this subtask.' } } },
    proposals: {
      type: 'array',
      description: 'Anything that would change something outside, as a proposal a person confirms. Never acted on here.',
      items: { type: 'object', properties: { kind: { type: 'string' }, payload: { type: 'object' } }, required: ['kind'] },
    },
    error: { type: 'string', description: 'Why it could not complete, when it did not.' },
  },
  required: ['status', 'summary'],
} as const;

/** The iteration bound a leaf runs under: the turn's own (`turn-loop-bounds.ts`), plus the call that reports. */
export const LEAF_MAX_MODEL_CALLS = MAX_TOOL_ITERATIONS + 1;
