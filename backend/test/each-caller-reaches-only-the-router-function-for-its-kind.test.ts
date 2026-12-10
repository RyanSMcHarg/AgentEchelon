/**
 * EACH CALLER REACHES ONLY THE ROUTER FUNCTION FOR ITS KIND (DESIGN-ROUTER-DECOMPOSITION section 4.1 and step 7). Synthesized.
 *
 * The router of a classification is three functions, and a caller's grant names the ones whose kinds it sends, and no other:
 * the arrows of the design's Figure 1. A caller that says only a line reaches a function that can do nothing but speak; a
 * caller that starts a run never reaches the turn function's model grant. Read in the demos' configuration (the integrated
 * edition with the field service, and meetings), which declares every caller the figure draws.
 *
 * The handler's own refusal of another function's kind is `test/lib/each-router-function-accepts-only-its-own-kinds.test.ts`;
 * the deployed probes are `backend/scripts/deny-test-permission-boundaries.mjs`.
 */
import * as path from 'path';
import { synthesizeApp } from '../lib/docs/api-contract';
import { CONFIGURATIONS, contextFor } from './deploy-matrix/configurations';
import { SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

type Statement = { Effect: string; Action: string | string[]; Resource?: unknown };
type Resource = { Type: string; Properties?: Record<string, any> };
type Template = { Resources?: Record<string, Resource> };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

const FUNCTION_OF: Record<string, RegExp> = {
  turns: /-AgentHandler\*|AgentHandler[0-9A-F]{8}/,
  workflows: /-RouterWorkflows\*|RouterWorkflows[0-9A-F]{8}/,
  notices: /-RouterNotices\*|RouterNotices[0-9A-F]{8}/,
};

/** Figure 1, by the caller's role: the router functions it may invoke. A role not listed may invoke none. */
const EXPECTED: Array<[RegExp, string[], 'optional'?]> = [
  // A classification's own: the turn hands off to workflows; the processor opens a meeting place and hands a run back.
  [/^Assistants-[a-z]+\/AgentHandlerRole$/, ['turns', 'workflows']],
  [/^Assistants-[a-z]+\/ProcessorRole$/, ['turns', 'workflows']],
  [/^Assistants-[a-z]+\/EventDeadlineSchedulerRole$/, ['workflows']],
  [/^Assistants-[a-z]+\/EventTriggerRelayServiceRole$/, ['workflows']],
  [/^Assistants-[a-z]+\/TaskServiceRole$/, ['workflows']],
  [/^Assistants-[a-z]+\/GroupMembershipReconcileRole$/, ['workflows']],
  [/^Assistants-[a-z]+\/TypedConversationFromEventRole$/, ['notices', 'workflows']],
  // The shared callers.
  [/^Battle\/BattleOrchestratorRole$/, ['notices', 'turns']],
  [/^Battle\/ChannelBattleRole$/, ['notices', 'turns']],
  [/^ChannelFlow\/ChannelFlowProcessorRole$/, ['notices', 'turns']],
  [/^Connectors\/TwilioIngressRole/, ['workflows']],
  [/^Conversations\/ConversationManagementRole$/, ['notices', 'workflows']],
  // A deployment that declares a context classification (its membership function) or meeting requests.
  [/^Conversations\/ConversationMembershipRole$/, ['notices', 'workflows'], 'optional'],
  [/^Conversations\/InvitationsFunctionServiceRole$/, ['notices']],
  [/^MeetingRequests\/SchedulerRole$/, ['notices', 'workflows'], 'optional'],
  [/^Notifications\/NotificationBridgeRole$/, ['notices']],
  [/^Notifications\/ProactiveBriefingRole$/, ['notices']],
  [/^Notifications\/ShareConversationRole$/, ['notices', 'turns', 'workflows']],
  [/^PostProcessing\/PostProcessingRole$/, ['turns']],
];

describe('each caller reaches only the router function for its kind (synth)', () => {
  let granted = new Map<string, Set<string>>();
  beforeAll(() => {
    const base = CONFIGURATIONS.find((c) => c.id === 'C-integrated+field')!;
    const config = { ...base, id: 'router-callers', capabilities: [...new Set([...base.capabilities, 'meetings'])] };
    const app = synthesizeApp(path.resolve(__dirname, '..', '..'), { id: config.id, context: contextFor(config, 'aurora') });
    granted = new Map();
    for (const [stackName, t] of Object.entries(app.templates) as Array<[string, Template]>) {
      const stack = stackName.replace(/^AgentEchelon/, '');
      const add = (role: string, s: Statement) => {
        if (s.Effect !== 'Allow' || !list(s.Action).some((a) => /^lambda:Invoke/.test(a))) return;
        const text = JSON.stringify(s.Resource);
        for (const [fn, re] of Object.entries(FUNCTION_OF)) {
          if (!re.test(text)) continue;
          const key = `${stack}/${role.replace(/[0-9A-F]{8}$/, '')}`;
          if (!granted.has(key)) granted.set(key, new Set());
          granted.get(key)!.add(fn);
        }
      };
      for (const [id, r] of Object.entries(t.Resources ?? {})) {
        if (r.Type === 'AWS::IAM::Role') for (const p of list(r.Properties?.Policies)) for (const s of list(p.PolicyDocument.Statement) as Statement[]) add(id, s);
        if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') {
          for (const role of list(r.Properties?.Roles)) {
            const id = typeof role === 'string' ? role : (role as { Ref?: string })?.Ref ?? JSON.stringify(role);
            for (const s of list(r.Properties!.PolicyDocument.Statement) as Statement[]) add(id, s);
          }
        }
      }
    }
  }, SYNTH_TIMEOUT_MS);

  it('reads callers of every function, so the checks below are not vacuous', () => {
    const all = new Set([...granted.values()].flatMap((s) => [...s]));
    expect([...all].sort()).toEqual(['notices', 'turns', 'workflows']);
    expect(granted.size).toBeGreaterThan(EXPECTED.length);
  });

  it('every role granted a router function is a caller Figure 1 draws, granted exactly its arrows', () => {
    const off: string[] = [];
    for (const [role, fns] of granted) {
      const row = EXPECTED.find(([re]) => re.test(role));
      if (!row) off.push(`${role}: ${[...fns].sort().join(',')} (no arrow in Figure 1)`);
      else if ([...fns].sort().join(',') !== row[1].join(',')) off.push(`${role}: ${[...fns].sort().join(',')}, expected ${row[1].join(',')}`);
    }
    expect(off).toEqual([]);
  });

  it('every caller Figure 1 draws is present in this configuration', () => {
    const missing = EXPECTED.filter(([re, , optional]) => !optional && ![...granted.keys()].some((k) => re.test(k))).map(([re]) => String(re));
    expect(missing).toEqual([]);
  });

  it('DENY: the notices function is reached by no caller that starts a run, and the turn function by no scheduler, relay or rule', () => {
    for (const [role, fns] of granted) {
      if (/EventDeadlineScheduler|EventTriggerRelay|TaskService|GroupMembershipReconcile|TwilioIngress/.test(role)) expect([role, [...fns]]).toEqual([role, ['workflows']]);
    }
  });
});
