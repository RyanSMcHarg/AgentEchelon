/**
 * THE SERVICE TEAM'S INCIDENT WORKFLOWS ARE THE OPS ASSISTANT'S, AND THE PREMIUM PRIMARY'S WELCOMES FOR THEM FOLLOW THE OPS ROLE.
 *
 * The incident demo runs on the service team's two conversation types (`SERVICE_TEAM`, demo/portable-assistants/service-team.ts),
 * never the platform's `ops` and `ops-team`. The ops assistant owns their workflows, so `ops-room` and `incident-triage` ride its own
 * version (its manifest), moved onto the team's types and on-call. The Advisor is a member of both and carries one welcome for each,
 * `welcome-incident` and `welcome-team`, on its version only while the ops role is, so the demo's console shows no incident
 * workflows before ops is created. The seed leaves them off a deployment that declares no ops role, and
 * `npm run ops-workflows -- add|remove` puts them on and takes them off, taking off the Advisor any workflow the ops assistant owns
 * and the welcomes it carried for the platform's ops conversations.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { OPS_WORKFLOW_KEYS, OWNED_BY_OPS_KEYS, RETIRED_WELCOME_KEYS, opsAssistantGap, opsWorkflows, withOpsWorkflows } from '../../../demo/portable-assistants/ops-workflows';
import { opsEventWorkflows } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { ADVISOR_WELCOME, OPS_WELCOME } from '../../../demo/portable-assistants/welcomes';
import { INTEGRATED_SERVICE_TEAM, SERVICE_TEAM, SERVICE_TEAM_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { SHIPPED_EVENT_WORKFLOWS, versionEventWorkflowsErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';

beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

/**
 * Every conversation type a workflow names (a `types` entry or an opened `type`) and every participant role or mention it holds, so a
 * platform ops type or role anywhere in it is found. The ops ASSISTANT role (`assistantRole: 'ops'`) is the assistant's, not a
 * conversation's, and is not one of these.
 */
function namedOf(v: unknown, key?: string): string[] {
  if (Array.isArray(v)) return v.flatMap((x) => (key === 'types' && typeof x === 'string' ? [x] : namedOf(x)));
  if (v && typeof v === 'object') {
    return Object.entries(v).flatMap(([k, x]) => (k === 'type' && typeof x === 'string' ? [x] : k === 'assistantRole' || k === 'role' ? [] : namedOf(x, k)));
  }
  return typeof v === 'string' && /(on-call|secondary):/.test(v) ? [v] : [];
}

describe('the ops workflows', () => {
  it('the Advisor carries its two welcomes, and the incident workflows are the ops assistant\'s, on the service team\'s types', () => {
    expect([...OPS_WORKFLOW_KEYS].sort()).toEqual(['welcome-incident', 'welcome-team']);
    expect(opsWorkflows()).toEqual(ADVISOR_WELCOME);
    expect(ADVISOR_WELCOME['welcome-incident'].types).toEqual([SERVICE_TEAM.incidentType, INTEGRATED_SERVICE_TEAM.incidentType]);
    expect(ADVISOR_WELCOME['welcome-team'].types).toEqual([SERVICE_TEAM.teamType, INTEGRATED_SERVICE_TEAM.teamType]);
    expect(OPS_WELCOME['welcome-incident'].types).toEqual([SERVICE_TEAM.incidentType]);
    expect(OPS_WELCOME['welcome-team'].types).toEqual([SERVICE_TEAM.teamType]);
    expect([...OWNED_BY_OPS_KEYS].sort()).toEqual(['customer-messaging', 'incident-triage', 'incident-watch', 'ops-room']);
    const ops = opsEventWorkflows();
    expect(ops['ops-room'].types).toEqual([SERVICE_TEAM.incidentType]);
    expect(ops['incident-triage'].types).toEqual([SERVICE_TEAM.teamType]);
    expect(ops['customer-messaging'].types).toEqual(['customer-messaging']);
    expect(ops['incident-watch'].types).toEqual([SERVICE_TEAM.incidentType]);
    expect(ops['incident-triage'].states.open.open).toEqual({ type: SERVICE_TEAM.incidentType, for: { typeRole: SERVICE_TEAM.onCallRole }, watches: 'fact' });
    expect(ops['ops-room'].states['lead-task'].task).toMatchObject({ by: { participantRole: SERVICE_TEAM.onCallRole }, decidedBy: [SERVICE_TEAM.onCallRole, 'lead'] });
    expect(versionEventWorkflowsErrors(ops)).toEqual([]);
    expect(versionEventWorkflowsErrors(ADVISOR_WELCOME)).toEqual([]);
  });

  it('no workflow either assistant carries names the platform\'s ops conversations, groups or roles', () => {
    for (const wfs of [opsEventWorkflows(), ADVISOR_WELCOME]) {
      const named = namedOf(wfs);
      expect(named.length).toBeGreaterThan(0);
      expect(named.filter((s) => ['ops', 'ops-team', 'on-call:ops', 'secondary:ops', 'participantRole:on-call:ops'].includes(s))).toEqual([]);
    }
    // Every other step is the platform's own, moved onto the team: the shipped workflow's states, by name.
    const ops = opsEventWorkflows();
    for (const k of OWNED_BY_OPS_KEYS) expect(Object.keys(ops[k].states).sort()).toEqual(Object.keys(SHIPPED_EVENT_WORKFLOWS[k].states).sort());
  });

  it('are added beside every other workflow, and a second add changes nothing', () => {
    const other = { on: 'person-joined', initial: 'done', states: { done: { disposition: 'success' } } };
    const added = withOpsWorkflows({ 'greet-joiner': other }, 'add');
    expect(added.changed).toBe(true);
    expect(Object.keys(added.eventWorkflows).sort()).toEqual(['greet-joiner', 'welcome-incident', 'welcome-team']);
    expect(added.eventWorkflows['greet-joiner']).toEqual(other);
    expect(withOpsWorkflows(added.eventWorkflows, 'add').changed).toBe(false);
  });

  it('an add takes off the Advisor the workflows the ops assistant now owns, and its welcomes for the platform\'s ops conversations', () => {
    const old = (types: string[]): EventWorkflow => ({ ...ADVISOR_WELCOME['welcome-team'], types });
    const before = {
      ...ADVISOR_WELCOME,
      'welcome-team': { ...ADVISOR_WELCOME['welcome-team'], initial: 'old' },
      'welcome-ops': old(['ops']),
      'welcome-ops-team': old(['ops-team']),
      'ops-room': SHIPPED_EVENT_WORKFLOWS['ops-room'],
      'incident-triage': SHIPPED_EVENT_WORKFLOWS['incident-triage'],
    };
    const moved = withOpsWorkflows(before, 'add');
    expect(moved.changed).toBe(true);
    expect(moved.moved.sort()).toEqual(['incident-triage', 'ops-room', ...RETIRED_WELCOME_KEYS].sort());
    expect(moved.keys).toEqual(['welcome-team']);
    expect(moved.eventWorkflows).toEqual(ADVISOR_WELCOME);
  });

  it('are removed and every other workflow is kept, and a second remove changes nothing', () => {
    const other = { on: 'person-joined', initial: 'done', states: { done: { disposition: 'success' } } };
    const removed = withOpsWorkflows({ ...opsWorkflows(), 'ops-room': SHIPPED_EVENT_WORKFLOWS['ops-room'], 'welcome-ops': ADVISOR_WELCOME['welcome-incident'], 'greet-joiner': other }, 'remove');
    expect(removed.changed).toBe(true);
    expect(removed.eventWorkflows).toEqual({ 'greet-joiner': other });
    expect(withOpsWorkflows(removed.eventWorkflows, 'remove').changed).toBe(false);
  });

  it('are not seeded on a deployment that declares no ops role', () => {
    const seed = readFileSync(resolve(__dirname, '../../scripts/seed-demo.ts'), 'utf8');
    expect(seed).toContain('...(opsRoleDeclared ? { advisor: ADVISOR_WELCOME } : {})');
  });

  it('add reports an ops assistant version that lacks the incident workflows or holds them unlike its manifest', () => {
    const shipped = opsEventWorkflows();
    expect(opsAssistantGap(shipped)).toEqual({ missing: [], differs: [] });
    // A version imported before the ops assistant owned the incident workflows: its welcomes alone.
    const welcomesOnly = Object.fromEntries(Object.entries(shipped).filter(([k]) => !(OWNED_BY_OPS_KEYS as readonly string[]).includes(k)));
    expect(opsAssistantGap(welcomesOnly)).toEqual({ missing: ['ops-room', 'incident-triage', 'customer-messaging', 'incident-watch'], differs: [] });
    expect(opsAssistantGap(undefined).missing).toEqual(['ops-room', 'incident-triage', 'customer-messaging', 'incident-watch']);
    const edited = { ...shipped, 'ops-room': { ...shipped['ops-room'], initial: 'first-look' } };
    expect(opsAssistantGap(edited)).toEqual({ missing: [], differs: ['ops-room'] });
    // A version that runs them on the platform's ops conversations differs from the manifest.
    const onPlatformTypes = { ...shipped, 'incident-triage': SHIPPED_EVENT_WORKFLOWS['incident-triage'] };
    expect(opsAssistantGap(onPlatformTypes)).toEqual({ missing: [], differs: ['incident-triage'] });
    // An inherited name is never read as a workflow the version carries.
    expect(opsAssistantGap(Object.create({ 'ops-room': shipped['ops-room'] })).missing).toContain('ops-room');
    const cli = readFileSync(resolve(__dirname, '../../scripts/ops-workflows.mjs'), 'utf8');
    expect(cli).toMatch(/if \(mode === 'add'\) \{\s*const ops = must\(await call\('\/export', \{ profileName: OPS_ASSISTANT \}\)/);
    expect(cli).toContain('opsAssistantGap(ops.manifest?.body?.eventWorkflows)');
    expect(cli).toContain('process.exitCode = 1');
  });
});
