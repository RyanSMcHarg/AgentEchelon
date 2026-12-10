/**
 * THE ROUTER'S ROLE CARRIES A PERMISSIONS BOUNDARY, AND EVERY GRANT ON IT IS INSIDE THAT BOUNDARY (tenet D3, two layers;
 * `backend/lib/constructs/router-boundary.ts`; docs/overview/STACKS.md "Permissions boundaries"). Synthesized.
 *
 *  - every classification's three router roles (DESIGN-ROUTER-DECOMPOSITION 4.3: turns `AgentHandlerRole`, `RouterWorkflowsRole`,
 *    `RouterNoticesRole`) each carry their own boundary, in a configuration with every grant a router can hold:
 *    live drift (its conversation creation as the service admin), meetings, battle and experiments, a sending connector, and a
 *    contact center with a telephony connector at its classification;
 *  - every grant on the role is read, its own stack's and those an integration's stack attaches to it by its fixed name (the
 *    Connectors stack's `RouterIntegrationGrants-<classification>`, PLAN 6.5), and each action the role is granted is one the boundary allows, each function it invokes is a named target or one tagged `ae-router-target` = its classification, each role it
 *    passes, secret it reads and parameter it writes is its own, it bears a bot or the service admin and never a person (D1), and
 *    its channel grants are its own classification's (D12), and its one tag grant reaches a channel alone, never the service
 *    admin, the app instance or a bot (the drift creator creates untagged and then tags the new channel);
 *  - the boundary denies IAM writes and every assumed role, and its resolved size fits IAM's 6,144 characters;
 *  - DENY: a grant outside the boundary fails the synth, so it never deploys clean and is refused at runtime;
 *  - the boundary is the same whatever capabilities and connectors are declared (the deploy matrix's additivity reads it too);
 *  - no stack closes a dependency cycle through the boundary (the router's own function depends on its role).
 *
 * The live half is `backend/scripts/deny-test-permission-boundaries.mjs` (the `router` kind), UNPROVEN, awaiting deploy.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as cxapi from 'aws-cdk-lib/cx-api';
import { synthesizeApp } from '../lib/docs/api-contract';
import { ROUTER_BOUNDARY_ACTIONS, ROUTER_CHANNEL_ACTIONS, ROUTER_TARGET_TAG, actionMatches, resourceWithin, routerTargetValue } from '../lib/constructs/router-boundary';
import { assistantsOf } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { CONFIGURATIONS, contextFor, type Configuration } from './deploy-matrix/configurations';
import { SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown; Condition?: Record<string, Record<string, unknown>> };
type Resource = { Type: string; Properties?: Record<string, any>; DependsOn?: string | string[] };
type Template = { Resources?: Record<string, Resource> };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
/** A synthesized value as one string: a `Fn::Join` joined, any other reference as its JSON. */
const flatten = (v: unknown): string => {
  if (typeof v === 'string') return v;
  const join = (v as { 'Fn::Join'?: [string, unknown[]] })?.['Fn::Join'];
  return join ? join[1].map(flatten).join(join[0]) : JSON.stringify(v);
};

/**
 * The router's role in a template, its boundary's statements, and every statement granted to it: by its own stack, and by any of
 * `all` that attaches a policy to it by its fixed name (an integration's stack, PLAN 6.5: the Connectors stack grants a sender's
 * `router` alias and a contact center's reach there).
 */
/** The router's three roles and their boundaries, by logical id. */
const ROUTER_ROLES = [
  ['turns', /^AgentHandlerRole[0-9A-F]{8}$/, /^RouterBoundary/],
  ['workflows', /^RouterWorkflowsRole[0-9A-F]{8}$/, /^RouterWorkflowsBoundary/],
  ['notices', /^RouterNoticesRole[0-9A-F]{8}$/, /^RouterNoticesBoundary/],
] as const;
type RouterFn = typeof ROUTER_ROLES[number][0];
const roleOf = (fn: RouterFn) => ROUTER_ROLES.find(([f]) => f === fn)![1];

function routerOf(t: Template, all: Template[] = [t], roleId_: RegExp = roleOf('turns')) {
  const res = t.Resources ?? {};
  const [roleId, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && roleId_.test(id))!;
  const boundaryId: string | undefined = role.Properties?.PermissionsBoundary?.Ref;
  const boundary: Statement[] = boundaryId ? list(res[boundaryId].Properties!.PolicyDocument.Statement) : [];
  const attached = list(role.Properties?.ManagedPolicyArns).map((a: any) => a?.Ref).filter(Boolean);
  const granted: Statement[] = [
    ...list(role.Properties?.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement)),
    ...Object.entries(res).filter(([id, r]) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
      && (list(r.Properties?.Roles).some((x: any) => x?.Ref === roleId) || attached.includes(id)))
      .flatMap(([, r]) => list(r.Properties!.PolicyDocument.Statement) as Statement[]),
    ...(typeof role.Properties?.RoleName === 'string' ? all.filter((x) => x !== t).flatMap((x) => Object.values(x.Resources ?? {})
      .filter((r) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && list(r.Properties?.Roles).includes(role.Properties!.RoleName))
      .flatMap((r) => list(r.Properties!.PolicyDocument.Statement) as Statement[])) : []),
  ];
  return { roleId, boundaryId, boundary, granted };
}
const sid = (sts: Statement[], name: string) => sts.find((s) => s.Sid === name);

/** The boundary as IAM stores it, with each reference written as an ARN of a realistic length. */
function resolvedSize(statements: Statement[]): number {
  const est = (v: unknown): unknown => {
    if (typeof v === 'string' || typeof v !== 'object' || v === null) return v;
    if (Array.isArray(v)) return v.map(est);
    const o = v as Record<string, any>;
    if (o['Fn::Join']) return (o['Fn::Join'][1] as unknown[]).map(est).join(o['Fn::Join'][0]);
    if (o['Fn::ImportValue']) return 'arn:aws:chime:us-east-1:123456789012:app-instance/12345678-1234-1234-1234-123456789012';
    if (o.Ref || o['Fn::GetAtt']) return `arn:aws:lambda:us-east-1:123456789012:function:${'x'.repeat(64)}`;
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, est(x)]));
  };
  return JSON.stringify({ Version: '2012-10-17', Statement: est(statements) }).length;
}

/** A dependency cycle among a template's resources (Ref, GetAtt, DependsOn), as one line each. */
function cyclesOf(t: Template): string[] {
  const res = t.Resources ?? {};
  const edges = new Map<string, Set<string>>();
  const walk = (v: unknown, out: Set<string>): void => {
    if (Array.isArray(v)) v.forEach((x) => walk(x, out));
    else if (v && typeof v === 'object') {
      const o = v as Record<string, any>;
      if (typeof o.Ref === 'string' && res[o.Ref]) out.add(o.Ref);
      if (Array.isArray(o['Fn::GetAtt']) && res[o['Fn::GetAtt'][0]]) out.add(o['Fn::GetAtt'][0]);
      for (const x of Object.values(o)) walk(x, out);
    }
  };
  for (const [id, r] of Object.entries(res)) {
    const deps = new Set<string>(list(r.DependsOn));
    walk(r.Properties, deps);
    edges.set(id, deps);
  }
  const state = new Map<string, 1 | 2>();
  const found: string[] = [];
  const visit = (n: string, trail: string[]): void => {
    state.set(n, 1);
    for (const m of edges.get(n) ?? []) {
      if (state.get(m) === 1) found.push([...trail.slice(trail.indexOf(m)), n, m].join(' -> '));
      else if (!state.get(m)) visit(m, [...trail, n]);
    }
    state.set(n, 2);
  };
  for (const n of edges.keys()) if (!state.get(n)) visit(n, []);
  return found;
}

/** Every check a router's grants must pass against its boundary. Empty when each grant is inside it. */
/** Whether a resource is a function, in `t` by its `Arn` or in any of `all` by its name, tagged as `classification`'s router target. */
function taggedTarget(t: Template, all: Template[], r: unknown, classification: string): boolean {
  const tagged = (x: Resource | undefined) => list(x?.Properties?.Tags).some((tag: any) => tag?.Key === ROUTER_TARGET_TAG && tag?.Value === routerTargetValue(classification));
  const att = (r as { 'Fn::GetAtt'?: [string, string] })?.['Fn::GetAtt'];
  if (att) return tagged(t.Resources?.[att[0]]);
  // AN ALIAS OF THIS STACK'S FUNCTION (the task service's `router`), admitted by its function's tag, which Lambda reads for an alias.
  const alias = t.Resources?.[(r as { Ref?: string })?.Ref ?? ''];
  if (alias?.Type === 'AWS::Lambda::Alias') return tagged(t.Resources?.[alias.Properties?.FunctionName?.Ref]);
  const name = /:function:([^:"]+)/.exec(flatten(r))?.[1];
  return !!name && all.some((x) => Object.values(x.Resources ?? {}).some((f) => f.Type === 'AWS::Lambda::Function' && f.Properties?.FunctionName === name && tagged(f)));
}

function grantsOutside(t: Template, classification: string, all: Template[] = [t], role: RegExp = roleOf('turns')): string[] {
  const { boundary, granted } = routerOf(t, all, role);
  const out: string[] = [];
  const allowed = list(sid(boundary, 'RouterActions')!.Action);
  const targets = [...list(sid(boundary, 'DeclaredTargetsOnly')!.NotResource as unknown)];
  const named = (sidName: string) => list(sid(boundary, sidName)?.NotResource as unknown);
  for (const s of granted) {
    if (s.Effect !== 'Allow') continue;
    for (const a of list(s.Action)) {
      if (!/^logs:/.test(a) && !allowed.some((p) => actionMatches(p, a))) out.push(`${a} is outside the boundary`);
    }
    const resources = list(s.Resource as unknown);
    const takes = (p: string) => list(s.Action).some((a) => actionMatches(p, a));
    // The turn function invokes itself by its own ARN, which the boundary's tag-bounded pattern covers at runtime.
    const self = (r: unknown) => role === roleOf('turns') && /AgentHandler[0-9A-F]{8}/.test(JSON.stringify(r));
    if (takes('lambda:Invoke*')) for (const r of resources) if (!self(r) && !resourceWithin(r, targets) && !taggedTarget(t, all, r, classification)) out.push(`invokes ${JSON.stringify(r)}, not a declared target`);
    if (takes('iam:PassRole')) for (const r of resources) if (!resourceWithin(r, named('NoIam'))) out.push(`passes ${JSON.stringify(r)}`);
    if (takes('secretsmanager:GetSecretValue')) for (const r of resources) if (!resourceWithin(r, named('OwnSecretsOnly'))) out.push(`reads ${JSON.stringify(r)}`);
    if (takes('ssm:PutParameter')) for (const r of resources) if (!resourceWithin(r, named('OwnParametersOnly'))) out.push(`writes ${JSON.stringify(r)}`);
    if (takes('chime:*Channel*') || takes('chime:TagResource')) {
      for (const r of resources) if (/\/user\//.test(JSON.stringify(r)) && !/\/user\/agent-echelon-admin"/.test(JSON.stringify(r))) out.push(`bears ${JSON.stringify(r)} (D1)`);
    }
    if (resources.some((r) => /\/(channel|bot)\/\*/.test(JSON.stringify(r))) && takes('chime:DescribeChannel')) {
      const tagged = list(s.Condition?.StringEquals?.['aws:ResourceTag/classification'] as string | string[]);
      if (!tagged.length || tagged.some((v) => v !== classification)) out.push(`reads channels tagged ${JSON.stringify(tagged)} (D12)`);
    }
  }
  return out;
}

const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: 'standard' } };
const c7 = CONFIGURATIONS.find((c) => c.id === 'C7')!;
const c6b = CONFIGURATIONS.find((c) => c.id === 'C6b')!;
/** Every grant a router can hold, across the two configurations that between them declare it (a role takes ten managed policies). */
const WIDE: Array<[string, Configuration, string[]]> = [
  ['meetings, battle, experiments and a twilio connector', { ...c7, id: 'router-wide-c7', capabilities: [...new Set([...c7.capabilities, 'meetings'])], connectors: [...(c7.connectors ?? []), TWILIO] }, ['chime:GetMeeting', 'dynamodb:Scan', 'iam:PassRole']],
  ['a contact center with telephony at its classification', { ...c6b, id: 'router-wide-c6b' }, ['connect:StartTaskContact', 'secretsmanager:GetSecretValue', 'iam:PassRole']],
];

describe.each(WIDE)('every router is bounded, with %s and live drift', (_label, config, widest) => {
  let templates: Array<[string, Template]> = [];
  let everything: Template[] = [];
  beforeAll(() => {
    const app = synthesizeApp(path.resolve(__dirname, '..', '..'), { id: config.id, context: { ...contextFor(config, 'aurora'), enableLiveDrift: 'true' } });
    everything = Object.values(app.templates) as Template[];
    templates = (Object.entries(app.templates) as Array<[string, Template]>).filter(([n]) => /Assistants-/.test(n));
  }, SYNTH_TIMEOUT_MS);

  it('each classification\'s three router roles carry their own boundaries', () => {
    expect(templates.length).toBeGreaterThan(2);
    for (const [name, t] of templates) {
      for (const [fn, role, boundary] of ROUTER_ROLES) expect([name, fn, routerOf(t, [t], role).boundaryId]).toEqual([name, fn, expect.stringMatching(boundary)]);
    }
  });

  it('the widest grants are present, so the check below reads them', () => {
    const actions = new Set(templates.flatMap(([, t]) => ROUTER_ROLES.flatMap(([, role]) => routerOf(t, everything, role).granted.flatMap((s) => list(s.Action)))));
    for (const a of ['lambda:InvokeFunction', ...widest]) expect(actions).toContain(a);
  });

  it('every grant on each router role is inside its own boundary', () => {
    for (const [name, t] of templates) {
      const classification = name.replace(/^.*Assistants-/, '');
      for (const [fn, role] of ROUTER_ROLES) expect([name, fn, grantsOutside(t, classification, everything, role)]).toEqual([name, fn, []]);
    }
  });

  it('only the workflows role passes a role, and only the turn and workflows roles read a salt', () => {
    for (const [name, t] of templates) {
      for (const [fn, role] of ROUTER_ROLES) {
        const granted = routerOf(t, everything, role).granted.filter((x) => x.Effect === 'Allow');
        const passes = granted.some((x) => list(x.Action).some((a) => actionMatches(a, 'iam:PassRole')));
        const reads = granted.some((x) => list(x.Action).some((a) => actionMatches(a, 'secretsmanager:GetSecretValue')));
        if (fn !== 'workflows') expect([name, fn, passes]).toEqual([name, fn, false]);
        if (fn === 'notices') expect([name, fn, reads]).toEqual([name, fn, false]);
      }
    }
  });

  it('no router creates or tags a channel: the classification\'s conversation split opens a moved subject\'s conversation', () => {
    let read = 0;
    for (const [name, t] of templates) {
      for (const s of ROUTER_ROLES.flatMap(([, role]) => routerOf(t, everything, role).granted)) {
        read += 1;
        if (s.Effect !== 'Allow') continue;
        const opens = list(s.Action).filter((a) => actionMatches(a, 'chime:CreateChannel') || actionMatches(a, 'chime:TagResource'));
        expect([name, s.Sid, opens]).toEqual([name, s.Sid, []]);
      }
    }
    // Every router grant is read, so the check above is not vacuous.
    expect(read).toBeGreaterThan(0);
  });

  it('every function a router is granted to invoke by reference or fixed name carries its classification as ae-router-target', () => {
    let read = 0;
    for (const [name, t] of templates) {
      const classification = name.replace(/^.*Assistants-/, '');
      const fns = Object.entries(t.Resources ?? {}).filter(([, r]) => r.Type === 'AWS::Lambda::Function');
      const tagOf = (r: Resource) => list(r.Properties?.Tags).find((x: any) => x?.Key === ROUTER_TARGET_TAG)?.Value;
      for (const [id, r] of fns) {
        const tag = tagOf(r);
        // A tag names this stack's own classification and no other.
        if (tag !== undefined) { read += 1; expect([name, id, tag]).toEqual([name, id, routerTargetValue(classification)]); }
      }
    }
    // Every Meetings run and summary function is its own classification's target.
    for (const t of everything) {
      for (const [id, r] of Object.entries(t.Resources ?? {})) {
        const fnName = r.Properties?.FunctionName;
        if (r.Type !== 'AWS::Lambda::Function' || typeof fnName !== 'string' || !/MeetingRun-|MeetingSummary-/.test(fnName)) continue;
        const tag = list(r.Properties?.Tags).find((x: any) => x?.Key === ROUTER_TARGET_TAG)?.Value;
        expect([id, tag]).toEqual([id, routerTargetValue(fnName.replace(/^.*Meeting(Run|Summary)-/, ''))]);
      }
    }
    expect(read).toBeGreaterThan(0);
  });

  it('no stack closes a dependency cycle', () => {
    for (const [name, t] of templates) expect([name, cyclesOf(t)]).toEqual([name, []]);
  });
});

describe('the boundary of one router', () => {
  const app = new cdk.App({ context: { [cxapi.BUNDLING_STACKS]: [] } });
  const stack = assistantsOf('premium')(app, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
  const t = app.synth().getStackByName(stack.stackName).template as Template;
  const { boundary } = routerOf(t);
  const workflows = routerOf(t, [t], roleOf('workflows')).boundary;
  const notices = routerOf(t, [t], roleOf('notices')).boundary;

  it('allows named actions, never a service wildcard', () => {
    const allow = boundary.filter((s) => s.Effect === 'Allow').flatMap((s) => list(s.Action));
    for (const a of allow) expect(a).not.toMatch(/:\*$|^\*$/);
    expect(allow).toEqual(expect.arrayContaining([...ROUTER_BOUNDARY_ACTIONS]));
    for (const never of ['iam:CreateRole', 'sts:AssumeRole', 'chime:SendChannelMessage', 'kms:Sign', 'lambda:UpdateFunctionCode']) {
      expect(allow.some((p) => actionMatches(p, never))).toBe(false);
    }
  });

  it('denies every IAM action but the workflows function passing its own roles, and every assumed role', () => {
    for (const b of [boundary, workflows, notices]) {
      expect(list(sid(b, 'NoIam')!.Action)).toEqual(['iam:*']);
      expect(sid(b, 'NoAssume')).toMatchObject({ Effect: 'Deny', Action: 'sts:*', Resource: '*' });
    }
    expect(JSON.stringify(sid(workflows, 'NoIam')!.NotResource)).toContain('EventDeadlineSchedulerRole');
    // The turn and notices functions pass no role: every IAM action is denied them.
    for (const b of [boundary, notices]) expect(sid(b, 'NoIam')).toMatchObject({ Effect: 'Deny', Resource: '*' });
  });

  it('the three boundaries carry the same denies, each scoped to this classification', () => {
    const denies = (b: Statement[]) => b.filter((x) => x.Effect === 'Deny').map((x) => x.Sid).sort();
    expect(denies(workflows)).toEqual(denies(boundary).filter((x) => !/^OwnRouterOnly/.test(String(x))));
    expect(denies(notices)).toEqual(denies(workflows));
    for (const b of [workflows, notices]) expect(sid(b, 'OwnClassificationOnly')!.Condition).toEqual({ StringNotEquals: { 'aws:ResourceTag/classification': 'premium' } });
  });

  it('the workflows function sends to its own failure queue alone; the turn and notices functions to none', () => {
    expect(JSON.stringify(sid(workflows, 'OwnQueuesOnly')!.NotResource)).toMatch(/RouterWorkflowsFailedQueue/);
    expect(list(sid(workflows, 'OwnQueuesOnly')!.NotResource as unknown)).toHaveLength(1);
    for (const b of [boundary, notices]) expect(sid(b, 'OwnQueuesOnly')).toMatchObject({ Effect: 'Deny', Action: 'sqs:*', Resource: '*' });
  });

  it('the notices function reads no secret and writes no parameter', () => {
    expect(sid(notices, 'OwnSecretsOnly')).toMatchObject({ Effect: 'Deny', Resource: '*' });
    expect(sid(notices, 'OwnParametersOnly')).toMatchObject({ Effect: 'Deny', Resource: '*' });
  });

  it('D1: a bearer is a bot or the service admin, never a person', () => {
    const d1 = sid(boundary, 'NoPersonBearer')!;
    expect(d1.Effect).toBe('Deny');
    const kept = JSON.stringify(d1.NotResource);
    expect(kept).toContain('/bot/*');
    expect(kept).toContain('/user/agent-echelon-admin');
    expect(kept).not.toMatch(/\/user\/\*/);
  });

  it('D12: a channel or a bot of another classification, or an untagged one, is refused', () => {
    const d12 = sid(boundary, 'OwnClassificationOnly')!;
    expect(d12.Condition).toEqual({ StringNotEquals: { 'aws:ResourceTag/classification': 'premium' } });
    expect(JSON.stringify(d12.Resource)).toMatch(/\/channel\/\*.*\/bot\/\*/);
    // The deny names its actions by family: every channel action the router takes is covered, and the create, the tag write, the
    // tag read and the search are not, since a channel being created carries no tag yet and routing reads any channel's tag.
    const covered = (a: string) => list(d12.Action).some((p) => actionMatches(p, a));
    expect(ROUTER_CHANNEL_ACTIONS.filter((a) => !covered(a))).toEqual([]);
    expect(['chime:CreateChannel', 'chime:TagResource', 'chime:ListTagsForResource', 'chime:SearchChannels'].filter(covered)).toEqual([]);
  });

  it('D12 for tags: a tag write requests its own classification, and never lands on another classification\'s channel or bot', () => {
    expect(sid(boundary, 'OwnTagRequestOnly')).toMatchObject({
      Effect: 'Deny', Action: ['chime:TagResource', 'chime:UntagResource'], Resource: '*',
      Condition: { StringNotEquals: { 'aws:RequestTag/classification': 'premium' } },
    });
    // A tag write lands on this instance's channels alone: never the app instance, the service admin or a bot.
    const channelsOnly = sid(boundary, 'OwnChannelTagsOnly')!;
    // An untag requests no classification, so `OwnTagRequestOnly` refuses every one; the two tag-write denies name the tag alone.
    expect(channelsOnly).toMatchObject({ Effect: 'Deny', Action: 'chime:TagResource' });
    expect(sid(boundary, 'OwnTaggedOnly')).toMatchObject({ Effect: 'Deny', Action: 'chime:TagResource' });
    expect(channelsOnly.Condition).toBeUndefined();
    expect(list(channelsOnly.NotResource as unknown)).toHaveLength(1);
    expect(JSON.stringify(channelsOnly.NotResource)).toMatch(/\/channel\/\*"/);
    const onExisting = sid(boundary, 'OwnTaggedOnly')!;
    expect(onExisting.Effect).toBe('Deny');
    expect(onExisting.Resource).toBe('*');
    // Present and another value: a channel a create is stamping carries none yet, and the request condition binds it.
    expect(onExisting.Condition).toEqual({ StringNotEquals: { 'aws:ResourceTag/classification': 'premium' }, Null: { 'aws:ResourceTag/classification': 'false' } });
  });

  it('invokes conversation management through its own classification\'s meeting-archive alias alone, from the workflows function', () => {
    for (const b of [boundary, notices]) expect(JSON.stringify(sid(b, 'DeclaredTargetsOnly'))).not.toMatch(/meeting-archive/);
    const targets = list(sid(workflows, 'DeclaredTargetsOnly')!.NotResource as unknown).map((x) => JSON.stringify(x));
    const management = targets.filter((x) => /conversationmanagementfunctionarn/i.test(x.replace(/[^A-Za-z]/g, '')));
    expect(management).toHaveLength(1);
    expect(management[0]).toContain(':meeting-archive-premium');
  });

  it('invokes a function tagged as its own target, the targets that cannot carry one classification by name, and its own router alone by the routers\' pattern', () => {
    const declared = sid(boundary, 'DeclaredTargetsOnly')!;
    // THE TAG: every function outside the named list is refused unless it carries this router's value, absent included.
    // Instance and classification: another instance's function of the same classification is refused like any other.
    expect(routerTargetValue('premium')).toBe('agent-echelon/premium');
    expect(declared.Condition).toEqual({ StringNotEquals: { [`aws:ResourceTag/${ROUTER_TARGET_TAG}`]: 'agent-echelon/premium' } });
    const evaluate = (tag?: string) => (tag !== (declared.Condition!.StringNotEquals as Record<string, string>)[`aws:ResourceTag/${ROUTER_TARGET_TAG}`] ? 'denied' : 'not denied');
    expect([evaluate('other-instance/premium'), evaluate('agent-echelon/basic'), evaluate(undefined), evaluate('agent-echelon/premium')]).toEqual(['denied', 'denied', 'denied', 'not denied']);
    // A delete only of a channel that carries no classification: the one whose tag did not land.
    const untaggedOnly = sid(boundary, 'UntaggedDeleteOnly')!;
    expect(untaggedOnly).toMatchObject({ Effect: 'Deny', Action: 'chime:DeleteChannel', Condition: { Null: { 'aws:ResourceTag/classification': 'false' } } });
    // ON CHANNELS ALONE, so the service admin the delete bears (tagged `admin`) is not denied. Evaluated on each resource the delete
    // is authorized against, with each reference written as a wildcard.
    const asPattern = (r: unknown) => {
      const text = flatten(r).replace(/\{"Ref":"[^"]+"\}/g, '*');
      return new RegExp(`^${text.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
    };
    const deniedOn = (resource: string, tagged: boolean) => tagged && list(untaggedOnly.Resource as unknown).some((r) => asPattern(r).test(resource));
    const app = 'arn:aws:chime:us-east-1:123456789012:app-instance/abc';
    expect([
      deniedOn(`${app}/channel/conv-drift-1`, false), // the untagged channel: allowed
      deniedOn(`${app}/user/agent-echelon-admin`, true), // its bearer, the service admin, tagged admin: allowed
      deniedOn(`${app}/channel/conv-premium`, true), // a tagged channel: refused
    ]).toEqual([false, false, true]);
    const targets = JSON.stringify(declared.NotResource);
    // The turn function names its workflows function and the routers' pattern; a workflow's senders and archive are the
    // workflows function's, and the notices function names neither.
    expect(targets).toContain('AgentHandler*');
    expect(targets).toMatch(/RouterWorkflows[0-9A-F]{8}/);
    expect(targets).not.toMatch(/sender|meeting-archive/);
    const workflowTargets = JSON.stringify(sid(workflows, 'DeclaredTargetsOnly')!.NotResource);
    for (const t of ['-connector-sender-*:router', '-twilio-sender-*:router', ':meeting-archive-premium']) expect(workflowTargets).toContain(t);
    expect(workflowTargets).not.toMatch(/AgentHandler|sender-\*"|sender-\*:\*/);
    expect(JSON.stringify(sid(notices, 'DeclaredTargetsOnly'))).not.toMatch(/sender|meeting-archive|AgentHandler|RouterWorkflows/);
    expect(targets).not.toMatch(/sender-\*"|sender-\*:\*/);
    // A per-classification target is named nowhere: it is admitted by its tag, so a new one never lengthens the boundary.
    for (const t of ['TypedCreator', 'MeetingRun', 'MeetingSummary', 'AssistantVend', 'TaskService', 'AsyncProcessor']) expect(targets).not.toContain(t);
    expect(list(declared.NotResource as unknown).length).toBeLessThanOrEqual(5);
    expect(sid(boundary, 'OwnRouterOnlyClassification')!.Condition).toEqual({ StringNotEquals: { 'aws:ResourceTag/classification': 'premium' } });
    expect(sid(boundary, 'OwnRouterOnlyInstance')!.Condition).toEqual({ StringNotEquals: { 'aws:ResourceTag/Instance': 'agent-echelon' } });
  });

  it('reads a telephony connector\'s salt alone, writes the abuse circuit alone, and never writes Identities', () => {
    for (const b of [boundary, workflows]) expect(list(sid(b, 'OwnSecretsOnly')!.NotResource as string)).toEqual([expect.stringMatching(/:secret:agent-echelon\/connector\/\*\/ingress-salt-\?{6}$/)]);
    expect(list(sid(boundary, 'OwnParametersOnly')!.NotResource as string)).toEqual([expect.stringMatching(/:parameter\/agent-echelon\/abuse\/circuit$/)]);
    expect(list(sid(boundary, 'NoIdentitiesWrite')!.Action).sort()).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  });

  it('fits IAM\'s 6,144 characters for a managed policy, each of the three', () => {
    for (const b of [boundary, workflows, notices]) expect(resolvedSize(b)).toBeLessThanOrEqual(6144);
  });

  it('DENY: a grant outside the boundary fails the synth', () => {
    const strays: Array<[string, iam.PolicyStatement]> = [
      ['an assumed role', new iam.PolicyStatement({ actions: ['sts:AssumeRole'], resources: ['*'] })],
      ['a function it does not declare', new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: ['arn:aws:lambda:us-east-1:123456789012:function:somebody-else'] })],
      ['a secret not its own', new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: ['arn:aws:secretsmanager:us-east-1:123456789012:secret:other-AbCdEf'] })],
      ['a person as the bearer', new iam.PolicyStatement({ actions: ['chime:ListChannelMessages'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/user/*`] })],
      ['another classification\'s channels', new iam.PolicyStatement({ actions: ['chime:DescribeChannel'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/channel/*`], conditions: { StringEquals: { 'aws:ResourceTag/classification': 'basic' } } })],
      ['a tag write requesting another classification', new iam.PolicyStatement({ actions: ['chime:TagResource'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/channel/*`], conditions: { StringEquals: { 'aws:RequestTag/classification': 'basic' } } })],
      ['a tag write requesting no classification', new iam.PolicyStatement({ actions: ['chime:TagResource'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/channel/*`], conditions: { 'ForAllValues:StringEquals': { 'aws:TagKeys': ['archived'] } } })],
      ['a tag write on the service admin', new iam.PolicyStatement({ actions: ['chime:TagResource'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/user/agent-echelon-admin`], conditions: { StringEquals: { 'aws:RequestTag/classification': 'premium' } } })],
      ['a tag write on the app instance', new iam.PolicyStatement({ actions: ['chime:TagResource'], resources: [CLASSIFICATION_TEST_PROPS.appInstanceArn], conditions: { StringEquals: { 'aws:RequestTag/classification': 'premium' } } })],
      ['a tag write on its own classification\'s bot', new iam.PolicyStatement({ actions: ['chime:TagResource'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/bot/*`], conditions: { StringEquals: { 'aws:RequestTag/classification': 'premium', 'aws:ResourceTag/classification': 'premium' } } })],
      ['a tag write on another classification\'s channel',new iam.PolicyStatement({ actions: ['chime:TagResource'], resources: [`${CLASSIFICATION_TEST_PROPS.appInstanceArn}/channel/*`], conditions: { StringEquals: { 'aws:RequestTag/classification': 'premium', 'aws:ResourceTag/classification': 'basic' } } })],
    ];
    // A FUNCTION OF ITS OWN STACK it is granted to invoke: one with no tag, and one tagged as another classification's target.
    const untagged = (tag?: string) => (s: cdk.Stack) => {
      const fn = new lambda.Function(s, `StrayTarget${tag ?? 'None'}`, { runtime: lambda.Runtime.NODEJS_20_X, handler: 'index.handler', code: lambda.Code.fromInline('exports.handler=async()=>{}') });
      if (tag) cdk.Tags.of(fn).add(ROUTER_TARGET_TAG, tag);
      return new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [fn.functionArn] });
    };
    for (const [what, make] of [
      ['a function of its own stack with no ae-router-target', untagged()],
      ["a function tagged as another classification's target", untagged(routerTargetValue('basic'))],
      ["a function tagged as another instance's target of the same classification", untagged('other-instance/premium')],
      ['a function tagged with the bare classification', untagged('premium')],
    ] as const) {
      const stray = new cdk.App({ context: { [cxapi.BUNDLING_STACKS]: [] } });
      const s = assistantsOf('premium')(stray, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
      s.attachPoints.handlerRole.addToPrincipalPolicy(make(s));
      expect([what, (() => { try { stray.synth(); return 'synthesized'; } catch (e) { return String((e as Error).message).includes('ae-router-target') ? 'refused' : String(e); } })()]).toEqual([what, 'refused']);
    }
    // The control: the same function tagged as its own classification's target is inside the boundary.
    const own = new cdk.App({ context: { [cxapi.BUNDLING_STACKS]: [] } });
    const ownStack = assistantsOf('premium')(own, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
    ownStack.attachPoints.handlerRole.addToPrincipalPolicy(untagged(routerTargetValue('premium'))(ownStack));
    expect(() => own.synth()).not.toThrow();
    for (const [what, statement] of strays) {
      const stray = new cdk.App({ context: { [cxapi.BUNDLING_STACKS]: [] } });
      const s = assistantsOf('premium')(stray, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
      s.attachPoints.handlerRole.addToPrincipalPolicy(statement);
      expect([what, (() => { try { stray.synth(); return 'synthesized'; } catch (e) { return String((e as Error).message).includes("router's grant") ? 'refused' : String(e); } })()]).toEqual([what, 'refused']);
    }
    // THE WORKFLOWS AND NOTICES ROLES REFUSE THE SAME: an assumed role, an undeclared function and a secret not their own.
    for (const role of ['workflowsRole', 'noticesRole'] as const) {
      for (const [what, statement] of strays.slice(0, 3)) {
        const stray = new cdk.App({ context: { [cxapi.BUNDLING_STACKS]: [] } });
        const s = assistantsOf('premium')(stray, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
        s.attachPoints[role].addToPrincipalPolicy(statement);
        expect([role, what, (() => { try { stray.synth(); return 'synthesized'; } catch (e) { return String((e as Error).message).includes("router's grant") ? 'refused' : String(e); } })()]).toEqual([role, what, 'refused']);
      }
    }
    // A GRANT ANOTHER STACK ATTACHES TO THE ROUTER BY ITS FIXED NAME, as the Connectors stack attaches its integration grants, is read
    // as one of the role's own: outside the boundary, it fails the synth too.
    const named = new cdk.App({ context: { [cxapi.BUNDLING_STACKS]: [] } });
    const router = assistantsOf('premium')(named, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
    const roleName = (router.attachPoints.handlerRole.node.defaultChild as iam.CfnRole).roleName as string;
    expect(typeof roleName).toBe('string');
    const other = new cdk.Stack(named, 'AgentEchelonConnectors');
    new iam.ManagedPolicy(other, 'RouterIntegrationGrants-premium', {
      roles: [iam.Role.fromRoleName(other, 'Router-premium', roleName)],
      statements: [new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: ['arn:aws:secretsmanager:us-east-1:123456789012:secret:other-AbCdEf'] })],
    });
    expect((() => { try { named.synth(); return 'synthesized'; } catch (e) { return String((e as Error).message).includes("router's grant") ? 'refused' : String(e); } })()).toBe('refused');
  });
});

describe('the boundary is the same whatever is declared', () => {
  it('C-example+okta and C-integrated give the premium router the same boundary', () => {
    const boundaryIn = (id: string) => {
      const config = CONFIGURATIONS.find((c) => c.id === id)!;
      const app = synthesizeApp(path.resolve(__dirname, '..', '..'), { id: `router-same-${id}`, context: contextFor(config, 'athena') });
      const t = (Object.entries(app.templates) as Array<[string, Template]>).find(([n]) => /Assistants-premium$/.test(n))![1];
      return t.Resources![routerOf(t).boundaryId!];
    };
    expect(boundaryIn('C-integrated')).toEqual(boundaryIn('C-example+okta'));
  }, SYNTH_TIMEOUT_MS);
});
