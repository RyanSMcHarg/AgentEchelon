/**
 * A ROUTER ARCHIVES AN ENDED MEETING'S CONVERSATION THROUGH ITS OWN CLASSIFICATION'S ALIAS OF CONVERSATION MANAGEMENT, AND REACHES
 * NOTHING ELSE OF IT (tenets D1, D3, D12; `lambda/src/lib/meeting-archive-callers.ts`). Synthesized.
 *
 * Conversation management serves the person and admin routes behind API Gateway, which names the caller in `requestContext`, so a
 * principal that may invoke the unqualified function directly could name any caller. The router asks one thing of it, an ended
 * meeting's archive, through `meeting-archive-<classification>`, which serves that archive alone and only for a conversation tagged
 * the alias's classification. Read from the synthesized app, evaluated the way IAM evaluates one account's identity policy and
 * permissions boundary (an explicit Deny wins, then any Allow; an Allow's conditions taken as satisfied, so it counts at its
 * widest, and a Deny's only when it has none):
 *
 *  - the Conversations stack carries one `meeting-archive-<classification>` alias per router;
 *  - each router may invoke its own alias, by its identity policy and through its boundary;
 *  - DENY: no router may invoke the unqualified function, or another classification's alias, by either layer;
 *  - DENY: no role in the app holds an invoke of the unqualified function, so it is reached through API Gateway alone.
 *
 * The live half is `backend/scripts/deny-test-permission-boundaries.mjs` (the `router` kind, its conversation management checks),
 * UNPROVEN, awaiting deploy.
 */
import * as path from 'path';
import { synthesizeApp } from '../lib/docs/api-contract';
import { meetingArchiveAlias } from '../lambda/src/lib/meeting-archive-callers';
import { CONFIGURATIONS, contextFor, type Configuration } from './deploy-matrix/configurations';
import { SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

type Statement = { Sid?: string; Effect: string; Action?: unknown; Resource?: unknown; NotResource?: unknown; Condition?: unknown };
type Resource = { Type: string; Properties?: Record<string, any> };
type Template = { Resources?: Record<string, Resource> };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const glob = (pattern: string): RegExp => new RegExp(`^${pattern.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`);
const invokes = (s: Statement): boolean => list(s.Action as string | string[]).some((a) => glob(String(a)).test('lambda:InvokeFunction'));

/** The conversation management function, written one way however a template names it. */
const FN = 'arn:aws:lambda:R:A:function:CONVERSATION-MANAGEMENT';
const namesManagement = (id: string): boolean => /conversationmanagementfunction/i.test(id.replace(/[^A-Za-z]/g, ''));

/** A value as an ARN string: literals and pseudo parameters joined, and conversation management, by any reference, as `FN`. */
function render(v: unknown): string {
  if (typeof v === 'string') return v;
  const o = v as Record<string, any>;
  if (o?.['Fn::Join']) return (o['Fn::Join'][1] as unknown[]).map(render).join(o['Fn::Join'][0]);
  const ref: string | undefined = o?.Ref ?? (o?.['Fn::GetAtt']?.[1] === 'Arn' ? o['Fn::GetAtt'][0] : undefined);
  if (ref === 'AWS::Region') return 'R';
  if (ref === 'AWS::AccountId') return 'A';
  if (ref === 'AWS::Partition') return 'aws';
  if (typeof ref === 'string' && namesManagement(ref) && !/Role|Alias|Version/.test(ref)) return FN;
  if (o?.['Fn::ImportValue'] && namesManagement(JSON.stringify(o['Fn::ImportValue']))) return FN;
  return `<opaque ${JSON.stringify(v).slice(0, 60)}>`;
}
const normal = (arn: string): string => arn.replace(/^arn:[^:]*:lambda:[^:]*:[^:]*:function:/, 'arn:aws:lambda:R:A:function:');
const matches = (patterns: unknown, arn: string): boolean => list(patterns).some((p) => glob(normal(render(p))).test(arn));

/**
 * Whether a deny's condition holds for a function with `tags`: a `StringNotEquals` on a resource tag holds where the tag is absent
 * or another value. Conversation management carries no `ae-router-target`, since it is one function every classification archives
 * through, so the router boundary's tag condition holds for it and for every qualifier of it.
 */
const conditionHolds = (s: Statement, tags: Record<string, string>): boolean => {
  if (!s.Condition) return true;
  const entries = Object.entries(s.Condition as Record<string, Record<string, unknown>>);
  if (entries.length !== 1 || entries[0][0] !== 'StringNotEquals') return false;
  return Object.entries(entries[0][1]).every(([k, v]) => k.startsWith('aws:ResourceTag/') && tags[k.slice('aws:ResourceTag/'.length)] !== v);
};

/** Whether a set of identity statements allows invoking `arn`, a function carrying `tags`. */
function identityAllows(statements: Statement[], arn: string, tags: Record<string, string> = {}): boolean {
  const inv = statements.filter(invokes);
  const denied = inv.some((s) => s.Effect === 'Deny' && conditionHolds(s, tags) && (s.NotResource !== undefined ? !matches(s.NotResource, arn) : matches(s.Resource, arn)));
  return !denied && inv.some((s) => s.Effect === 'Allow' && s.Resource !== undefined && matches(s.Resource, arn));
}

/** The router's role in an Assistants template: the statements granted to it, and its boundary's. */
function routerOf(t: Template): { granted: Statement[]; boundary: Statement[] } {
  const res = t.Resources ?? {};
  const [roleId, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && /^RouterWorkflowsRole[0-9A-F]{8}$/.test(id))!;
  const attached = list(role.Properties?.ManagedPolicyArns).map((a: any) => a?.Ref).filter(Boolean);
  const granted: Statement[] = [
    ...list(role.Properties?.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement) as Statement[]),
    ...Object.entries(res).filter(([id, r]) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
      && (list(r.Properties?.Roles).some((x: any) => x?.Ref === roleId) || attached.includes(id)))
      .flatMap(([, r]) => list(r.Properties!.PolicyDocument.Statement) as Statement[]),
  ];
  const boundaryId: string = role.Properties!.PermissionsBoundary.Ref;
  return { granted, boundary: list(res[boundaryId].Properties!.PolicyDocument.Statement) as Statement[] };
}

/** Every identity statement every role in a template holds, keyed `<stack>/<role>`. */
function rolesOf(stack: string, t: Template): Map<string, Statement[]> {
  const res = t.Resources ?? {};
  const out = new Map<string, Statement[]>();
  const add = (k: string, s: Statement[]) => out.set(k, [...(out.get(k) ?? []), ...s]);
  for (const [id, r] of Object.entries(res)) {
    if (r.Type === 'AWS::IAM::Role') for (const p of list(r.Properties?.Policies) as any[]) add(`${stack}/${id}`, list(p.PolicyDocument?.Statement));
    if (r.Type !== 'AWS::IAM::Policy' && r.Type !== 'AWS::IAM::ManagedPolicy') continue;
    const holders = [
      ...list(r.Properties?.Roles).map((x: any) => (x?.Ref ? `${stack}/${x.Ref}` : `${stack}/imported:${JSON.stringify(x)}`)),
      ...Object.entries(res).filter(([, role]) => role.Type === 'AWS::IAM::Role' && list(role.Properties?.ManagedPolicyArns).some((a: any) => a?.Ref === id)).map(([rid]) => `${stack}/${rid}`),
    ];
    for (const h of holders) add(h, list(r.Properties?.PolicyDocument?.Statement));
  }
  return out;
}

const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: 'standard' } };
const c7 = CONFIGURATIONS.find((c) => c.id === 'C7')!;
const CONFIG: Configuration = { ...c7, id: 'meeting-archive-alias', capabilities: [...new Set([...c7.capabilities, 'meetings'])], connectors: [...(c7.connectors ?? []), TWILIO] };

describe('a router archives an ended meeting through its own alias of conversation management alone', () => {
  let templates: Array<[string, Template]> = [];
  let routers: Array<[string, Template]> = [];
  beforeAll(() => {
    const app = synthesizeApp(path.resolve(__dirname, '..', '..'), { id: CONFIG.id, context: { ...contextFor(CONFIG, 'aurora'), enableLiveDrift: 'true' } });
    templates = Object.entries(app.templates) as Array<[string, Template]>;
    routers = templates.filter(([n]) => /Assistants-/.test(n));
  }, SYNTH_TIMEOUT_MS);

  const classificationOf = (stack: string) => stack.replace(/^.*Assistants-/, '');

  it('the Conversations stack carries one meeting-archive alias per router, on the conversation management function', () => {
    const [, conversations] = templates.find(([n]) => /Conversations$/.test(n))!;
    const aliases = Object.entries(conversations.Resources ?? {}).filter(([, r]) => r.Type === 'AWS::Lambda::Alias' && /^meeting-archive-/.test(String(r.Properties?.Name)));
    expect(routers.length).toBeGreaterThan(2);
    const names = aliases.map(([, r]) => String(r.Properties!.Name));
    for (const [stack] of routers) expect(names).toContain(meetingArchiveAlias(classificationOf(stack)));
    for (const [, r] of aliases) expect(namesManagement(JSON.stringify(r.Properties!.FunctionName))).toBe(true);
  });

  it('each router may invoke its own alias, by its identity policy and through its boundary', () => {
    for (const [stack, t] of routers) {
      const own = `${FN}:${meetingArchiveAlias(classificationOf(stack))}`;
      const { granted, boundary } = routerOf(t);
      expect([stack, identityAllows(granted, own), identityAllows(boundary, own)]).toEqual([stack, true, true]);
    }
  });

  it('DENY: no router may invoke the unqualified function or another classification\'s alias, by either layer', () => {
    for (const [stack, t] of routers) {
      const { granted, boundary } = routerOf(t);
      const others = routers.map(([s]) => classificationOf(s)).filter((c) => c !== classificationOf(stack));
      expect(others.length).toBeGreaterThan(0);
      for (const arn of [FN, `${FN}:$LATEST`, `${FN}:7`, ...others.map((c) => `${FN}:${meetingArchiveAlias(c)}`)]) {
        expect([stack, arn, identityAllows(granted, arn), identityAllows(boundary, arn)]).toEqual([stack, arn, false, false]);
      }
    }
  });

  it('DENY: no role in the app holds an invoke of the unqualified function, so it is reached through API Gateway alone', () => {
    const holders: string[] = [];
    for (const [stack, t] of templates) {
      for (const [role, statements] of rolesOf(stack, t)) if (identityAllows(statements, FN)) holders.push(role);
    }
    expect(holders).toEqual([]);
  });
});
