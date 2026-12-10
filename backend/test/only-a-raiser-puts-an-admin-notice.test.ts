/**
 * ONLY A RAISER PUTS AN ADMIN NOTICE (DESIGN-EVENT-TARGETS 13.2, SPEC-WORKFLOWS-AND-TASKS WT132).
 *
 * Every platform notice (`ae.alert`) travels on the admin notice bus, which the Identity stack creates. Two layers decide who may
 * put one, and this test proves both from the synthesized templates of the real app:
 *  - THE BUS: its policy denies a put of any other source, and a put by any principal whose ARN is not a router role, the
 *    notification bridge role, the credential exchange role or a role on the raiser path. It denies rule writes to every
 *    principal but the CloudFormation execution role, a rule switch to every principal but that role and the trigger service's,
 *    and its permissions, archive and replay to every principal but that role.
 *  - THE GRANT: every allow of `events:PutEvents` for `ae.alert` is the one `alertEmitterWiring` writes (`RaiseAdminNotice`), on
 *    the admin notice bus and nowhere else, to a role the bus admits: one on the raiser path whose trust names only a service,
 *    one of the fixed-name raisers, or the credential exchange role. No raise is granted on the default bus any more.
 *  - THE ORDER: every stack that holds a raiser deploys after Identity, so the bus exists before its first put.
 *
 * Admission by a stack-name pattern is refused by construction: CloudFormation shortens a long stack name inside a generated role
 * name, so such a pattern matches nothing (the reason given above `AgentHandlerSelfInvoke` in `assistant-profile-stack.ts`).
 */
import * as path from 'path';
import { SYNTH_VARIANTS, synthesizeApp, type SynthesizedApp } from '../lib/docs/api-contract';
import {
  ADMIN_NOTICE_BUS_MANAGEMENT, ADMIN_NOTICE_RULE_WRITES, ALERT_SOURCE, RES_PREFIX, STACK_PREFIX,
  adminNoticeBusName, alertRaiserPath, eventTriggersRoleName, routerRoleName,
} from '../lib/stacks/agent-classification-common';
import { notificationBridgeRoleName } from '../lib/config/connectors';
import { isOwnBusKey } from '../lib/config/event-openers';
import { REGISTRATION_NOTICE } from '../lambda/src/lib/registration-notice';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SYNTH_TIMEOUT_MS = 600_000;
const VARIANTS = SYNTH_VARIANTS.filter((v) => ['athena+guest', 'athena+second-issuer'].includes(v.id));

type Json = Record<string, any>;
type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Resource?: unknown; Condition?: Json; Principal?: unknown };

const asArray = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => JSON.stringify(v ?? '');
const identityStackOf = (app: SynthesizedApp): string => {
  const id = Object.keys(app.templates).find((k) => k === `${STACK_PREFIX}Identity`);
  if (!id) throw new Error('no Identity stack synthesized');
  return id;
};

/** The top-level stack a template belongs to: a nested stack's template is named after its parent's construct path. */
function topLevelOf(app: SynthesizedApp, template: string): string {
  if (!template.endsWith('.nested')) return template;
  const parents = Object.keys(app.dependencies).filter((k) => template.startsWith(k)).sort((a, b) => b.length - a.length);
  if (!parents.length) throw new Error(`no parent stack for ${template}`);
  return parents[0];
}

/** Every stack a stack deploys after, directly or not. */
function dependsOn(app: SynthesizedApp, stack: string, target: string, seen = new Set<string>()): boolean {
  for (const dep of app.dependencies[stack] ?? []) {
    if (dep === target) return true;
    if (!seen.has(dep)) { seen.add(dep); if (dependsOn(app, dep, target, seen)) return true; }
  }
  return false;
}

/** Each identity-policy statement of a template, with the role logical ids or names it attaches to. */
/** The actions an event bus resource policy accepts; any other makes EventBridge refuse the policy (live probe on dev, 2026-12-04). */
const BUS_POLICY_ACTIONS = [
  'events:PutEvents', 'events:PutRule', 'events:PutTargets', 'events:DeleteRule', 'events:RemoveTargets', 'events:EnableRule',
  'events:DisableRule', 'events:TagResource', 'events:UntagResource', 'events:DescribeRule', 'events:ListTargetsByRule', 'events:ListTagsForResource',
];

function grants(template: Json): Array<{ statement: Statement; roles: unknown[]; where: string }> {
  const out: Array<{ statement: Statement; roles: unknown[]; where: string }> = [];
  for (const [id, r] of Object.entries<Json>(template.Resources ?? {})) {
    if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') {
      for (const s of asArray<Statement>(r.Properties?.PolicyDocument?.Statement)) out.push({ statement: s, roles: asArray(r.Properties?.Roles), where: id });
    }
    if (r.Type === 'AWS::IAM::Role') {
      for (const p of asArray<Json>(r.Properties?.Policies)) {
        for (const s of asArray<Statement>(p.PolicyDocument?.Statement)) out.push({ statement: s, roles: [{ Ref: id }], where: `${id}/${p.PolicyName}` });
      }
    }
  }
  return out;
}

const raisesANotice = (s: Statement): boolean =>
  s.Effect !== 'Deny' && asArray(s.Action).includes('events:PutEvents') && text(s.Condition).includes(ALERT_SOURCE);

describe.each(VARIANTS.map((v) => [v.id, v] as const))('%s', (_id, variant) => {
  let app: SynthesizedApp;
  beforeAll(() => { app = synthesizeApp(REPO_ROOT, variant); }, SYNTH_TIMEOUT_MS);

  // EVERY ROUTER BY THE ROUTERS' ONE NAME PATTERN (`routerRoleName('*')`), so adding a classification changes only its own stack
  // (the deploy matrix); the notification bridge by its exact name.
  const fixedNames = (): string[] => [routerRoleName('*'), notificationBridgeRoleName(RES_PREFIX)];

  it('the Identity stack makes the bus, and its policy admits only the raisers, a deploy and the switch', () => {
    const identity = app.templates[identityStackOf(app)] as Json;
    const buses = Object.values<Json>(identity.Resources).filter((r) => r.Type === 'AWS::Events::EventBus' && r.Properties?.Name === adminNoticeBusName());
    expect(buses).toHaveLength(1);
    const policies = Object.values<Json>(identity.Resources).filter((r) => r.Type === 'AWS::Events::EventBusPolicy');
    const statements: Statement[] = [
      ...asArray<Statement>(buses[0].Properties?.Policy?.Statement),
      ...policies.flatMap((p) => asArray<Statement>(p.Properties?.Statement)),
    ];
    const bySid = (sid: string): Statement => {
      // CDK prefixes a bus policy statement's id with `cdk-`.
      const found = statements.find((s) => s.Sid === sid || s.Sid === `cdk-${sid}`);
      if (!found) throw new Error(`no ${sid} statement on the admin notice bus`);
      return found;
    };
    for (const s of statements) expect(s.Effect).toBe('Deny');

    expect(bySid('NoOtherSource').Condition).toEqual({ StringNotEquals: { 'events:source': ALERT_SOURCE } });

    const admitted = asArray<unknown>(bySid('OnlyARaiserPuts').Condition?.ArnNotLike?.['aws:PrincipalArn']).map(text);
    for (const name of fixedNames()) expect(admitted.some((a) => a.includes(`:role/${name}`))).toBe(true);
    expect(admitted.some((a) => a.includes(`:role${alertRaiserPath()}*`))).toBe(true);
    expect(admitted.some((a) => a.includes('CredentialExchangeRole'))).toBe(true);
    // No stack-name pattern: every entry is an exact role, the exchange role's token, the raiser path, or the routers' one name pattern.
    for (const a of admitted) expect(a.includes(alertRaiserPath()) || a.includes(`:role/${routerRoleName('*')}`) || !a.includes('*')).toBe(true);
    expect(admitted).toHaveLength(fixedNames().length + 2);
    // DENY: the routers' pattern admits no role under a path that begins with a router's name.
    const path = bySid('NoRouterPath');
    expect(asArray(path.Action)).toEqual(['events:PutEvents']);
    expect(text(path.Condition?.ArnLike?.['aws:PrincipalArn'])).toContain(`:role/${routerRoleName('*')}/*`);

    const subscribe = bySid('OnlyADeploySubscribes');
    expect(asArray(subscribe.Action).sort()).toEqual([...ADMIN_NOTICE_RULE_WRITES].sort());
    expect(text(subscribe.Condition)).toContain('cfn-exec-role');
    const toggle = bySid('OnlyADeployOrTheSwitchToggles');
    expect(asArray(toggle.Action).sort()).toEqual(['events:DisableRule', 'events:EnableRule']);
    expect(text(toggle.Condition)).toContain('cfn-exec-role');
    expect(text(toggle.Condition)).toContain(`:role/${eventTriggersRoleName()}`);
    // EVERY ACTION IS ONE AN EVENT BUS POLICY ACCEPTS. EventBridge refuses the whole policy for any other (bus management among
    // them; live probe on dev, 2026-12-04), which would fail the Identity deploy, so it is refused here first.
    const accepted = new Set(BUS_POLICY_ACTIONS);
    for (const s of statements) for (const a of asArray<string>(s.Action)) expect({ sid: s.Sid, action: a, accepted: accepted.has(a) }).toEqual({ sid: s.Sid, action: a, accepted: true });
  });

  it('every raise is the helper\'s grant, on the admin notice bus, to a role the bus admits, in a stack after Identity', () => {
    const identity = identityStackOf(app);
    const fixed = fixedNames();
    let count = 0;
    for (const [stack, template] of Object.entries<Json>(app.templates)) {
      for (const { statement, roles, where } of grants(template)) {
        if (!raisesANotice(statement)) continue;
        count += 1;
        const at = `${stack}/${where}`;
        expect({ at, sid: statement.Sid }).toEqual({ at, sid: 'RaiseAdminNotice' });
        const resources = asArray(statement.Resource).map(text);
        expect({ at, resources: resources.every((r) => r.includes(`event-bus/${adminNoticeBusName()}`)) }).toEqual({ at, resources: true });
        const top = topLevelOf(app, stack);
        if (top !== identity) expect({ at, afterIdentity: dependsOn(app, top, identity) }).toEqual({ at, afterIdentity: true });
        for (const role of roles) {
          const ref = (role as Json)?.Ref as string | undefined;
          const resource = ref ? (template.Resources[ref] as Json | undefined) : undefined;
          const name = typeof role === 'string' ? role : resource?.Properties?.RoleName;
          const routerName = typeof name === 'string' && name.startsWith(routerRoleName(''));
          const admittedBy = typeof name === 'string' && (fixed.includes(name) || routerName) ? 'fixed name'
            : resource?.Properties?.Path === alertRaiserPath() ? 'raiser path'
            : topLevelOf(app, stack) === identity && ref?.startsWith('CredentialExchangeRole') ? 'the exchange role'
            : 'nothing';
          expect({ at, role: ref ?? name, admittedBy: admittedBy === 'nothing' ? 'nothing' : 'admitted' }).toEqual({ at, role: ref ?? name, admittedBy: 'admitted' });
          if (admittedBy === 'raiser path') {
            const principals = asArray<Json>(resource?.Properties?.AssumeRolePolicyDocument?.Statement).flatMap((s) => Object.keys(s.Principal ?? {}));
            expect({ at, principals: [...new Set(principals)] }).toEqual({ at, principals: ['Service'] });
          }
        }
      }
    }
    expect(count).toBeGreaterThan(5);
  });

  it('DENY: no platform role is granted the bus management a bus policy cannot hold', () => {
    // The bus's permissions, its policy, an archive and a replay are IAM's alone (ADMIN_NOTICE_BUS_MANAGEMENT): no synthesized
    // grant names one, nor a wildcard that covers one.
    const managing = (a: string) => a === '*' || a === 'events:*' || (ADMIN_NOTICE_BUS_MANAGEMENT as readonly string[]).includes(a)
      || /^events:(Put|Remove|Delete|Update|Create|Start)*$/.test(a);
    for (const [stack, template] of Object.entries<Json>(app.templates)) {
      for (const { statement, where } of grants(template)) {
        if (statement.Effect === 'Deny') continue;
        const found = asArray<string>(statement.Action).filter(managing);
        expect({ at: `${stack}/${where}`, found }).toEqual({ at: `${stack}/${where}`, found: [] });
      }
    }
  });

  // ONLY THE WRITER RAISES A REGISTRATION NOTICE (DESIGN-EVENT-TARGETS 13.4, 13.11): where registrations wait for an administrator,
  // the bus refuses the type from any principal but the registration writer's role, which is on the raiser path, and no other
  // role is granted it. Where they do not, nothing is granted it and no statement is written.
  it('DENY: only the registration writer raises a registration notice, by the bus and by IAM', () => {
    const conversations = `${STACK_PREFIX}Conversations`;
    const template = app.templates[conversations] as Json;
    const pins = Object.values<Json>(template.Resources).filter((r) => r.Type === 'AWS::Events::EventBusPolicy' && r.Properties?.StatementId === 'OnlyTheWriterRaisesARegistration');
    const granted = Object.entries<Json>(app.templates).flatMap(([stack, t]) => grants(t)
      .filter(({ statement }) => raisesANotice(statement) && text(statement.Condition).includes(REGISTRATION_NOTICE))
      .map(({ roles }) => ({ stack, roles: roles.map(text) })));
    const writerRole = Object.entries<Json>(template.Resources).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('GuestUpgradeRole'));
    if (variant.id !== 'athena+guest') {
      expect(pins).toHaveLength(0);
      expect(granted).toEqual([]);
      return;
    }
    expect(writerRole).toBeDefined();
    const [writerId, role] = writerRole!;
    expect(role.Properties.Path).toBe(alertRaiserPath());
    expect(pins).toHaveLength(1);
    const st = pins[0].Properties.Statement as Statement;
    expect(pins[0].Properties.EventBusName).toBe(adminNoticeBusName());
    expect(st).toMatchObject({ Effect: 'Deny', Principal: '*', Action: 'events:PutEvents' });
    expect(text(st.Resource)).toContain(`event-bus/${adminNoticeBusName()}`);
    expect(st.Condition?.StringEquals).toEqual({ 'events:detail-type': REGISTRATION_NOTICE });
    expect(st.Condition?.ArnNotEquals?.['aws:PrincipalArn']).toEqual({ 'Fn::GetAtt': [writerId, 'Arn'] });
    expect(granted).toEqual([{ stack: conversations, roles: [text({ Ref: writerId })] }]);
    expect(dependsOn(app, conversations, identityStackOf(app))).toBe(true);
    // APPROVAL STAYS THE CONSOLE'S ROUTE (13.11(e)): one role, AdminServices' user management, may invoke the writer; the admin
    // notice run and every assistant hold no invoke on it.
    const invokers = Object.entries<Json>(app.templates).flatMap(([stack, t]) => grants(t)
      .filter(({ statement }) => statement.Effect !== 'Deny' && asArray(statement.Action).includes('lambda:InvokeFunction') && text(statement.Resource).includes('GuestUpgradeFunction'))
      .map(({ where }) => `${stack}/${where}`));
    expect(invokers).toHaveLength(1);
    expect(invokers[0]).toMatch(new RegExp(`^${STACK_PREFIX}AdminServices/`));
    expect(invokers[0]).not.toMatch(/AdminNoticeRun/);
  });

  it('no raise is granted on the default bus', () => {
    for (const [stack, template] of Object.entries<Json>(app.templates)) {
      for (const { statement, where } of grants(template)) {
        if (!raisesANotice(statement)) continue;
        expect({ at: `${stack}/${where}`, onDefault: text(statement.Resource).includes('event-bus/default') }).toEqual({ at: `${stack}/${where}`, onDefault: false });
      }
    }
  });
});

describe('the admin notice bus\'s key is reserved', () => {
  it('DENY: no opener may name its own bus admin-notices, as none may name process', () => {
    expect(isOwnBusKey('admin-notices')).toBe(false);
    expect(isOwnBusKey('process')).toBe(false);
    expect(isOwnBusKey('vendor-events')).toBe(true);
  });
});
