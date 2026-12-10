/**
 * A LEAF'S SESSION IS ITS ASSISTANT'S OWN, NARROWED (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 7, tenet D4).
 *
 * The vend mints a leaf session exactly as it mints the orchestrating assistant's turn session, on the same acting role,
 * with the same `assistant`, `classification`, `role` and `bot` tags, under the same boundary, and then narrows it:
 *
 * 1. GRANT EDGES: a subset of the turn session's own edges (`leafEdgesFor`). Never `base` (the conversation, turn state,
 *    invokes, the data plane), never `speak`, `utility`, `dashboard` or an image edge; one text model edge, the leaf's
 *    model's, which the turn session reaches; `context`, `platform` and `telemetry` only where a leaf tool needs them and
 *    the turn session holds them. A request whose edges would not be a subset is refused, so IAM cannot grant a leaf
 *    anything its assistant lacks.
 * 2. AN INLINE SESSION POLICY THAT ONLY DENIES (`leafSessionPolicy`): everything outside the leaf's reads. A session policy
 *    that only denies grants nothing, so it narrows and never widens.
 * 3. THE `leaf` SESSION TAG, which the classification's boundary reads to deny the same actions to any session carrying it
 *    (`AssistantBoundary` in `agent-classification-common.ts`), so the deny holds even if a grant edge grew.
 *
 * WHAT A LEAF SESSION CAN THEREFORE DO: invoke its one model, read its classification's company context and platform
 * knowledge where its tools need them, and read the deployment's telemetry where its role is an observability role. It
 * cannot call Amazon Chime SDK messaging, invoke a Lambda (a connector sender, a typed creator, a workflow step, another
 * assistant's processor or router), put an EventBridge event, send email, call an API Gateway route, or write anything.
 */
import { MAX_SESSION_POLICIES, type GrantCatalog } from './assistant-grant.js';
import { LEAF_TOOLS, isLeafTool, versionRoutesTo } from './fan-out-delegation.js';

/** The session tag a leaf session carries; the boundary denies everything outside the leaf's reads to it. */
export const LEAF_SESSION_TAG = 'leaf';
export const LEAF_SESSION_TAG_VALUE = 'true';

/**
 * EVERY ACTION A LEAF SESSION MAY TAKE: its model, the S3 reads of context and platform knowledge (and the key that
 * decrypts them), and the telemetry reads. The inline session policy and the boundary deny every other action.
 */
export const LEAF_ALLOWED_ACTIONS = [
  'bedrock:InvokeModel',
  'bedrock:InvokeModelWithResponseStream',
  's3:GetObject',
  's3:ListBucket',
  'kms:Decrypt',
  'cloudwatch:GetMetricData',
  'cloudwatch:GetMetricStatistics',
  'cloudwatch:ListMetrics',
  'cloudwatch:DescribeAlarms',
] as const;

/** The edges a leaf session may ever carry, by kind. `models-<key>` is the one text model edge. */
const LEAF_EDGE_FOR_TOOL: Record<string, string | undefined> = {
  load_company_context: 'context',
  load_platform_info: 'platform',
  read_deployment_health: 'telemetry',
  search_corporate_travel: undefined,
};

export interface LeafGrantRequest {
  modelKey: string;
  tools: string[];
}

/**
 * THE LEAF'S EDGES, AS A SUBSET OF THE TURN SESSION'S. `turnGrants` are the edges the vend selected for the orchestrating
 * assistant on this turn. Returns the refusal instead when the leaf would need an edge the turn session lacks, a tool a
 * leaf may not run, or a model with no edge of its own (a model reached only through `models-all` would widen the leaf
 * to every model of the classification, so it is refused rather than granted).
 */
export function leafEdgesFor(turnGrants: readonly string[], leaf: LeafGrantRequest, catalog: Pick<GrantCatalog, 'edges'>): { edges: string[] } | { refusal: string } {
  const turn = new Set(turnGrants);
  const edges: string[] = [];
  const modelEdge = `models-${leaf.modelKey}`;
  if (!catalog.edges.has(modelEdge)) return { refusal: `the leaf model ${leaf.modelKey} has no grant edge of its own in this classification` };
  if (!turn.has(modelEdge) && !turn.has('models-all')) return { refusal: `the leaf model ${leaf.modelKey} is not one the assistant's session reaches` };
  edges.push(modelEdge);
  for (const tool of leaf.tools) {
    if (!isLeafTool(tool)) return { refusal: `the leaf tool ${tool} is not one a leaf may run (${LEAF_TOOLS.join(', ')})` };
    const edge = LEAF_EDGE_FOR_TOOL[tool];
    if (!edge || edges.includes(edge)) continue;
    // The dashboard edge carries the telemetry statements, so a turn session holding it reaches what `telemetry` grants.
    const held = turn.has(edge) || (edge === 'telemetry' && turn.has('dashboard'));
    if (!held || !catalog.edges.has(edge)) return { refusal: `the leaf tool ${tool} needs the ${edge} grant, which the assistant's session does not hold` };
    edges.push(edge);
  }
  if (edges.length > MAX_SESSION_POLICIES) return { refusal: 'the leaf would carry more session policies than IAM allows' };
  return { edges };
}

/** Whether `leaf` is a subset of `turn`, edge by edge, the property `leafEdgesFor` guarantees. */
export function isNarrowingOf(leaf: readonly string[], turn: readonly string[]): boolean {
  const t = new Set(turn);
  return leaf.every((e) => t.has(e)
    || (e.startsWith('models-') && e !== 'models-all' && e !== 'models-cn' && t.has('models-all'))
    || (e === 'telemetry' && t.has('dashboard')));
}

/**
 * THE INLINE SESSION POLICY: one statement that denies every action outside `LEAF_ALLOWED_ACTIONS`. It grants nothing, so
 * the session's permission stays the acting role, its boundary and the leaf's edges, less everything this denies.
 */
export function leafSessionPolicy(): string {
  return JSON.stringify({
    Version: '2012-10-17',
    Statement: [{
      Sid: 'ALeafActsOnNothing',
      Effect: 'Deny',
      NotAction: [...LEAF_ALLOWED_ACTIONS],
      Resource: '*',
    }],
  });
}

/**
 * WHETHER THE ASSISTANT'S APPROVED DEFINITION ALLOWS THIS LEAF, decided by the vend from the definition it read itself,
 * never from the caller: a fan-out the version declares names this model and these tools (each within that block's
 * `leafTools`), the model is one the version answers on, and every tool is one of the version's own. Returns the
 * refusal, or undefined when the leaf is allowed.
 */
export function leafDefinitionRefusal(
  def: (import('./fan-out-delegation.js').VersionModels & { tools?: string[]; delegation?: Record<string, { leafModelKey?: string; leafTools?: string[] }> }) | null,
  leaf: LeafGrantRequest,
): string | undefined {
  if (!def) return 'the assistant has no approved version, so it declares no fan-out';
  if (!versionRoutesTo(def, leaf.modelKey)) return `the leaf model ${leaf.modelKey} is not one the assistant's version answers on`;
  if (def.tools !== undefined) {
    const own = new Set(def.tools);
    const outside = leaf.tools.filter((t) => !own.has(t));
    if (outside.length) return `the leaf tools ${outside.join(', ')} are not the assistant's own`;
  }
  const declared = Object.values(def.delegation ?? {}).some((b) => b.leafModelKey === leaf.modelKey
    && leaf.tools.every((t) => (b.leafTools ?? []).includes(t)));
  if (!declared) return 'no fan-out the assistant\'s version declares names this leaf model and these tools';
  return undefined;
}
