/**
 * AN ALERT RAISER RAISES ONLY ITS OWN NOTICES (DESIGN-EVENT-TARGETS section 12; tenets P4, D3).
 *
 * Every `ae.alert` a component puts carries its notice's `messageType` as its `detail-type`, and AdminServices posts each by
 * the rule its catalog entry has (`ADMIN_NOTICE_TYPES`). A grant on the source alone let any raiser put any notice type: the
 * router could raise a membership-audit finding, a security notice that is always on. Each grant names the notices its function
 * raises by their catalog keys (`alertEmitterWiring`, `alertPutStatement`), and carries their types as `events:detail-type`.
 * Read from the synthesized app.
 */
import { ADMIN_NOTICE_TYPES } from '../lambda/src/lib/admin-notice-types';
import { ALERT_SOURCE, alertDetailTypes } from '../lib/stacks/agent-classification-common';
import { CONFIGURATIONS, type Configuration } from './deploy-matrix/configurations';
import { synthesize, SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

type Statement = { Sid?: string; Effect?: string; Action?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Templates = Record<string, { Resources?: Record<string, { Type: string; Properties?: Record<string, any> }> }>;
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

/** Every `ae.alert` put a role holds, keyed `<stack>/<role logical id or name>`. */
function alertPuts(templates: Templates): Map<string, Statement[]> {
  const out = new Map<string, Statement[]>();
  const add = (key: string, s: Statement) => out.set(key, [...(out.get(key) ?? []), s]);
  for (const [stack, t] of Object.entries(templates)) {
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      const p = r.Properties ?? {};
      const docs: Array<{ holders: string[]; statements: Statement[] }> = [];
      if (r.Type === 'AWS::IAM::Role') docs.push({ holders: [`${stack}/${id}`], statements: (list(p.Policies) as any[]).flatMap((pol) => list(pol.PolicyDocument?.Statement) as Statement[]) });
      if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') {
        docs.push({ holders: (list(p.Roles) as any[]).map((x) => `${stack}/${x?.Ref ?? JSON.stringify(x)}`), statements: list(p.PolicyDocument?.Statement) as Statement[] });
      }
      for (const d of docs) {
        for (const s of d.statements) {
          if (s.Effect === 'Deny' || !list(s.Action).includes('events:PutEvents')) continue;
          if (!list(s.Condition?.StringEquals?.['events:source']).includes(ALERT_SOURCE)) continue;
          for (const h of d.holders) add(h, s);
        }
      }
    }
  }
  return out;
}

const typesOf = (statements: Statement[]): string[] => [...new Set(statements.flatMap((s) => list(s.Condition?.StringEquals?.['events:detail-type']).map(String)))].sort();

describe('an alert raiser raises only its own notices', () => {
  let puts: Map<string, Statement[]>;
  beforeAll(() => {
    const c7 = CONFIGURATIONS.find((c) => c.id === 'C7')!;
    const config: Configuration = { ...c7, id: 'alert-raisers', capabilities: [...new Set([...c7.capabilities, 'meetings'])] };
    puts = alertPuts(synthesize(config, 'aurora').templates as unknown as Templates);
  }, SYNTH_TIMEOUT_MS);

  it('finds the raisers it guards (not vacuous)', () => {
    expect(puts.size).toBeGreaterThanOrEqual(6);
  });

  it('DENY: every ae.alert put names the detail types it may carry, each a catalogued notice type', () => {
    const known = new Set(ADMIN_NOTICE_TYPES.map((t) => t.messageType));
    for (const [role, statements] of puts) {
      for (const s of statements) {
        const types = list(s.Condition?.StringEquals?.['events:detail-type']).map(String);
        expect([role, types.length > 0]).toEqual([role, true]);
        expect([role, types.filter((t) => !known.has(t))]).toEqual([role, []]);
      }
    }
  });

  it('the router raises a turn that did not start alone, and the processor its error and the fan-out hold alone', () => {
    const routers = [...puts.entries()].filter(([k]) => /Assistants-[^/]+\/AgentHandlerRole/.test(k));
    const processors = [...puts.entries()].filter(([k]) => /Assistants-[^/]+\/ProcessorRole/.test(k));
    expect(routers.length).toBeGreaterThan(0);
    expect(processors.length).toBeGreaterThan(0);
    for (const [k, s] of routers) expect([k, typesOf(s)]).toEqual([k, ['turn_not_started']]);
    for (const [k, s] of processors) expect([k, typesOf(s)]).toEqual([k, ['assistant_error', 'required-fan-out-undeclared']]);
  });

  it('DENY: a security notice is raisable only by the function that raises it', () => {
    const securityRaisers: Record<string, RegExp> = {
      membership_audit_finding: /MembershipAudit/,
      'activated-past-golden-gate': /ManageProfiles|AssistantAdministration/,
      'surface-original-remains': /NotificationBridge|BridgeRole/,
      'surface-member-unidentified': /NotificationBridge|BridgeRole|PersonVend/,
      'idp-link-conflict': /IdpAccountLinker/,
      'idp-answer-unclear': /IdpAccountLinker/,
    };
    for (const [role, statements] of puts) {
      for (const t of typesOf(statements)) {
        const who = securityRaisers[t];
        if (who) expect([t, role, who.test(role)]).toEqual([t, role, true]);
      }
    }
  });

  it('refuses at synthesis a grant that names no notice or one the catalog lacks', () => {
    expect(() => alertDetailTypes([])).toThrow(/none named/);
    expect(() => alertDetailTypes(['not-a-notice'])).toThrow(/not catalogued: not-a-notice/);
    expect(alertDetailTypes(['alarm', 'boundary-refusal-alarm'])).toEqual(['cloudwatch_alarm']);
  });
});
