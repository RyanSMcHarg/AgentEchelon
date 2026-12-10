/**
 * THE PREMIUM PRIMARY'S WELCOMES FOR THE SERVICE TEAM'S CONVERSATIONS, PUT ON ITS VERSION ONLY ONCE THE OPS ROLE EXISTS.
 *
 * The service team's incident conversation and its standing conversation (`SERVICE_TEAM`, service-team.ts) are conversation types
 * the demo declares and the premium ops role makes real: the ops assistant owns their workflows (`workflowOwner` on both types)
 * while the conversation's primary stays the classification's, so the incident's opening (`ops-room`) and the team conversation's
 * incident (`incident-triage`) ride the ops assistant's own version (`opsEventWorkflows`, ops-assistant-manifest.ts). The premium
 * primary, the Advisor, is a member of both, and carries one welcome for each (`ADVISOR_WELCOME`, welcomes.ts). A primary whose
 * version declares welcomes for those conversations while no ops role is deployed shows a console workflow list for conversations
 * the deployment cannot open, so the seed leaves them off, and `npm run ops-workflows -- add` puts them on once
 * `npm run add-assistant-role` has deployed the role; `remove` takes them back off before the role is withdrawn.
 *
 * Both modes also take off the Advisor any workflow the ops assistant now owns, and the welcomes it carried for the platform's `ops`
 * and `ops-team` conversations before the demo moved to the service team's (`RETIRED_WELCOME_KEYS`), so an earlier version is
 * brought in line by one `add`. `add` also reads the ops assistant's active version and reports each of its incident workflows
 * it lacks or holds unlike its manifest (`opsAssistantGap`), with the import that brings it in line, since an incident
 * conversation whose owner's version lacks `ops-room` opens with no run.
 */
import { ADVISOR_WELCOME } from './welcomes.js';
import { OPS_ROOM_WORKFLOW_KEYS, opsEventWorkflows } from './ops-assistant-manifest.js';
import type { EventWorkflow } from '../../backend/lambda/src/lib/event-workflow.js';

/** The service team's conversations' welcomes the premium primary carries once the ops role is deployed, by the key each has on the version. */
export function opsWorkflows(): Record<string, EventWorkflow> {
  return JSON.parse(JSON.stringify(ADVISOR_WELCOME)) as Record<string, EventWorkflow>;
}

/** The keys `opsWorkflows` writes. */
export const OPS_WORKFLOW_KEYS: readonly string[] = Object.keys(opsWorkflows());

/** The keys the ops assistant owns, which the premium primary's version never carries. */
export const OWNED_BY_OPS_KEYS: readonly string[] = OPS_ROOM_WORKFLOW_KEYS;

/** The welcomes the premium primary carried for the platform's `ops` and `ops-team` conversations, which the demo no longer runs. */
export const RETIRED_WELCOME_KEYS: readonly string[] = ['welcome-ops', 'welcome-ops-team'];

/**
 * The version's event workflows with the service team's conversations' welcomes added or removed, and every workflow the ops
 * assistant owns or the demo retired taken off. Every other workflow is kept as it is. `changed` is false when there is nothing to
 * do, so a second `add` or `remove` writes no version. `keys` names what was added or removed; `moved` what was taken off
 * because the ops assistant owns it or it welcomed a conversation the demo no longer runs.
 */
export function withOpsWorkflows(
  current: Readonly<Record<string, unknown>> | undefined,
  mode: 'add' | 'remove',
): { eventWorkflows: Record<string, unknown>; changed: boolean; keys: string[]; moved: string[] } {
  const base = { ...(current ?? {}) };
  const moved = [...OWNED_BY_OPS_KEYS, ...RETIRED_WELCOME_KEYS].filter((k) => k in base);
  for (const k of moved) delete base[k];
  const ops = opsWorkflows();
  if (mode === 'add') {
    const missing = Object.keys(ops).filter((k) => JSON.stringify(base[k]) !== JSON.stringify(ops[k]));
    for (const k of missing) base[k] = ops[k];
    return { eventWorkflows: base, changed: missing.length > 0 || moved.length > 0, keys: missing, moved };
  }
  const present = OPS_WORKFLOW_KEYS.filter((k) => k in base);
  for (const k of present) delete base[k];
  return { eventWorkflows: base, changed: present.length > 0 || moved.length > 0, keys: present, moved };
}

/**
 * WHAT THE OPS ASSISTANT'S ACTIVE VERSION LACKS OF THE SERVICE TEAM'S INCIDENT WORKFLOWS (`OPS_ROOM_WORKFLOW_KEYS`): each it does
 * not carry (`missing`), and each it carries unlike its manifest writes it (`differs`). An incident conversation opens with no run
 * while `ops-room` is missing, and the team conversation opens no incident while `incident-triage` is. A version imported before
 * the demo moved to the service team's types holds them on the platform's `ops` types, and differs.
 */
export function opsAssistantGap(active: Readonly<Record<string, unknown>> | undefined): { missing: string[]; differs: string[] } {
  const shipped = opsEventWorkflows();
  const own = active ?? {};
  const missing = OPS_ROOM_WORKFLOW_KEYS.filter((k) => !Object.hasOwn(own, k));
  const differs = OPS_ROOM_WORKFLOW_KEYS.filter((k) => Object.hasOwn(own, k) && JSON.stringify(own[k]) !== JSON.stringify(shipped[k]));
  return { missing, differs };
}
