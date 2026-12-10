/**
 * AN ALIAS IS INVOKED ONLY BY ITS DECLARED CALLER, AND A GRANT BY NAME PATTERN REACHES NO QUALIFIED ARN.
 *
 * A function serves a request through an alias only to the caller that alias is declared for (`call-record-callers.ts`,
 * `creator-callers.ts`, `profile-direct-callers.ts`): the router's `call-record` alias to the Twilio ingress, and the typed
 * creator's `role-add` alias to its own classification's router. IAM's wildcard matches a colon, so a grant on a name pattern
 * that ends in one (`<prefix>*-AgentHandler*`) also names `<router>:call-record`, and `grantInvoke` grants `<arn>:*`. Each such
 * grant therefore carries a Deny on the same pattern qualified (`invokeByPattern`), and a grant on one function names its
 * unqualified ARN alone (`grantUnqualifiedInvoke`).
 *
 * Read from the synthesized app, every statement every role holds, evaluated the way IAM evaluates an identity policy in one
 * account: an explicit Deny wins, then any Allow. Conditions are taken as satisfied, so a tag-bounded grant counts at its
 * widest.
 */
import { STACK_PREFIX } from '../lib/stacks/agent-classification-common';
import { CALL_RECORD_ALIAS } from '../lambda/src/lib/call-record-callers';
import { DIRECT_OPEN_ALIAS, ROLE_ADD_ALIAS } from '../lambda/src/lib/creator-callers';
import { TASK_SERVICE_OPERATOR_ALIAS, TASK_SERVICE_ROUTER_ALIAS } from '../lambda/src/lib/task-service-callers';
import { CONFIGURATIONS, type Configuration } from './deploy-matrix/configurations';
import { synthesize, SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

type Statement = { Effect?: string; Action?: unknown; Resource?: unknown };
type Resource = { Type: string; Properties?: Record<string, any> };
type Templates = Record<string, { Resources?: Record<string, Resource> }>;

const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const glob = (pattern: string): RegExp => new RegExp(`^${pattern.split('').map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`);
/** One region and account for every rendered ARN, whether the template carried them as literals or as pseudo parameters. */
const normal = (arn: string): string => arn.replace(/^arn:[^:]*:lambda:[^:]*:[^:]*:function:/, 'arn:aws:lambda:R:A:function:');

const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: 'standard' } };

/** The name a function is deployed under: its declared name, or CloudFormation's generated one, which carries the stack name and construct id. */
function functionNameOf(stack: string, id: string, r: Resource): string {
  const declared = r.Properties?.FunctionName;
  if (typeof declared === 'string') return declared;
  return `${stack.startsWith(STACK_PREFIX) ? '' : STACK_PREFIX}${stack}-${id}-GENERATED12`;
}

/** A resource value as an ARN string: literals and pseudo parameters joined, a function or alias of the same stack by its ARN. */
function render(t: Templates[string], stack: string, v: unknown): string {
  if (typeof v === 'string') return v;
  const o = v as Record<string, any>;
  if (o?.['Fn::Join']) return (o['Fn::Join'][1] as unknown[]).map((p) => render(t, stack, p)).join(o['Fn::Join'][0]);
  const ref = o?.Ref ?? (o?.['Fn::GetAtt']?.[1] === 'Arn' ? o['Fn::GetAtt'][0] : undefined);
  if (ref === 'AWS::Region') return 'R';
  if (ref === 'AWS::AccountId') return 'A';
  if (ref === 'AWS::Partition') return 'aws';
  const target = t.Resources?.[ref];
  if (target?.Type === 'AWS::Lambda::Function') return `arn:aws:lambda:R:A:function:${functionNameOf(stack, ref, target)}`;
  if (target?.Type === 'AWS::Lambda::Alias') return `${render(t, stack, { 'Fn::GetAtt': [target.Properties!.FunctionName.Ref ?? target.Properties!.FunctionName['Fn::GetAtt']?.[0], 'Arn'] })}:${target.Properties!.Name}`;
  return `<opaque ${JSON.stringify(v).slice(0, 60)}>`;
}

/** Every statement a principal holds, keyed `<stack>/<role logical id>` (or the imported role's reference). */
function principals(templates: Templates): Map<string, Array<{ s: Statement; resources: string[] }>> {
  const out = new Map<string, Array<{ s: Statement; resources: string[] }>>();
  const add = (key: string, t: Templates[string], stack: string, s: Statement) => {
    const resources = list(s.Resource).map((r) => normal(render(t, stack, r)));
    out.set(key, [...(out.get(key) ?? []), { s, resources }]);
  };
  for (const [stack, t] of Object.entries(templates)) {
    const resources = t.Resources ?? {};
    for (const [id, r] of Object.entries(resources)) {
      const p = r.Properties ?? {};
      if (r.Type === 'AWS::IAM::Role') for (const pol of list(p.Policies) as any[]) for (const s of list(pol.PolicyDocument?.Statement) as Statement[]) add(`${stack}/${id}`, t, stack, s);
      if (r.Type !== 'AWS::IAM::Policy' && r.Type !== 'AWS::IAM::ManagedPolicy') continue;
      const holders = [
        ...list(p.Roles).map((x: any) => (x?.Ref ? `${stack}/${x.Ref}` : `${stack}/imported:${JSON.stringify(x)}`)),
        ...Object.entries(resources).filter(([, role]) => role.Type === 'AWS::IAM::Role' && list(role.Properties?.ManagedPolicyArns).some((a: any) => a?.Ref === id)).map(([rid]) => `${stack}/${rid}`),
      ];
      for (const h of holders) for (const s of list(p.PolicyDocument?.Statement) as Statement[]) add(h, t, stack, s);
    }
  }
  return out;
}

const invokes = (s: Statement): boolean => list(s.Action).some((a) => glob(String(a)).test('lambda:InvokeFunction'));

/** Whether a principal's statements allow invoking `arn`: no Deny matches it, and an Allow does. */
/**
 * A PLAIN INVOKE, AS THE SERVICE AUTHORIZES IT: the request names `<function>:$LATEST`, an Allow on the unqualified ARN covers
 * it, and a Deny is matched against the qualified name literally, so a Deny on `<pattern>:*` refuses it.
 */
function mayInvokePlain(held: Array<{ s: Statement; resources: string[] }>, unqualified: string): boolean {
  const latest = `${unqualified}:$LATEST`;
  const denied = held.some(({ s, resources }) => invokes(s) && s.Effect === 'Deny' && resources.some((r) => glob(r).test(latest) || glob(r).test(unqualified)));
  return !denied && held.some(({ s, resources }) => invokes(s) && s.Effect === 'Allow' && resources.some((r) => glob(r).test(unqualified) || glob(r).test(latest)));
}

function mayInvoke(held: Array<{ s: Statement; resources: string[] }>, arn: string): boolean {
  const matching = held.filter(({ s, resources }) => invokes(s) && resources.some((r) => glob(r).test(arn)));
  return !matching.some(({ s }) => s.Effect === 'Deny') && matching.some(({ s }) => s.Effect === 'Allow');
}

describe('an alias is invoked only by its declared caller', () => {
  let templates: Templates;
  let held: Map<string, Array<{ s: Statement; resources: string[] }>>;
  let aliases: Array<{ stack: string; id: string; name: string; arn: string }>;
  beforeAll(() => {
    const c7 = CONFIGURATIONS.find((c) => c.id === 'C7')!;
    const config: Configuration = {
      ...c7, id: 'aliases-and-their-callers', capabilities: [...new Set([...c7.capabilities, 'meetings'])],
      connectors: [...(c7.connectors ?? []), TWILIO],
    };
    templates = synthesize(config, 'aurora').templates as unknown as Templates;
    held = principals(templates);
    aliases = Object.entries(templates).flatMap(([stack, t]) => Object.entries(t.Resources ?? {})
      .filter(([, r]) => r.Type === 'AWS::Lambda::Alias')
      .map(([id, r]) => ({ stack, id, name: String(r.Properties!.Name), arn: normal(render(t, stack, { Ref: id })) })));
  }, SYNTH_TIMEOUT_MS);

  const callersOf = (arn: string): string[] => [...held.entries()].filter(([, h]) => mayInvoke(h, arn)).map(([k]) => k).sort();

  it('the app carries the router\'s call-record alias and the typed creator\'s role-add alias', () => {
    expect(aliases.some((a) => a.name === CALL_RECORD_ALIAS)).toBe(true);
    expect(aliases.some((a) => a.name === ROLE_ADD_ALIAS)).toBe(true);
  });

  it('DENY: the call-record alias is invocable by its classification\'s Twilio ingress alone', () => {
    for (const a of aliases.filter((x) => x.name === CALL_RECORD_ALIAS)) {
      const callers = callersOf(a.arn);
      expect([a.arn, callers.length]).toEqual([a.arn, 1]);
      expect(callers[0]).toMatch(/^[^/]*Connectors[^/]*\/TwilioIngress/);
    }
  });

  it('DENY: the role-add alias is invocable by its own classification\'s router alone', () => {
    for (const a of aliases.filter((x) => x.name === ROLE_ADD_ALIAS)) {
      expect([a.arn, callersOf(a.arn)]).toEqual([a.arn, [`${a.stack}/${Object.keys(templates[a.stack].Resources ?? {}).find((id) => /^RouterWorkflowsRole[0-9A-F]{8}$/.test(id))}`]]);
    }
  });

  /**
   * A RUN'S STATE AND ITS ARCHIVE FACTS ARE ASKED THROUGH THE TASK SERVICE'S `router` ALIAS, AN OPERATOR'S CANCEL THROUGH ITS
   * `operator` ALIAS (`task-service-callers.ts`). The acting role a turn runs on holds the unqualified function and neither alias,
   * so an assistant's session writes no run's start, no run's wait and no operator's cancel.
   */
  it('DENY: the task service\'s router alias is invocable by its own classification\'s router alone, never the acting role', () => {
    const routerAliases = aliases.filter((x) => x.name === TASK_SERVICE_ROUTER_ALIAS && /TaskService/.test(x.arn));
    expect(routerAliases.length).toBeGreaterThan(0);
    for (const a of routerAliases) {
      const ids = Object.keys(templates[a.stack].Resources ?? {});
      const roles = [/^AgentHandlerRole[0-9A-F]{8}$/, /^RouterWorkflowsRole[0-9A-F]{8}$/].map((re) => `${a.stack}/${ids.find((id) => re.test(id))}`);
      expect([a.arn, callersOf(a.arn)]).toEqual([a.arn, roles]);
    }
    const acting = [...held.keys()].filter((k) => /Acting/.test(k));
    expect(acting.length).toBeGreaterThan(0);
    for (const a of aliases.filter((x) => /TaskService/.test(x.arn))) {
      for (const k of acting) expect([k, a.arn, mayInvoke(held.get(k)!, a.arn)]).toEqual([k, a.arn, false]);
    }
  });

  it('DENY: the task service\'s operator alias is invocable by the admin tasks route alone', () => {
    const operatorAliases = aliases.filter((x) => x.name === TASK_SERVICE_OPERATOR_ALIAS && /TaskService/.test(x.arn));
    expect(operatorAliases.length).toBeGreaterThan(0);
    for (const a of operatorAliases) {
      const callers = callersOf(a.arn);
      expect([a.arn, callers.length]).toEqual([a.arn, 1]);
      expect(callers[0]).toMatch(/AdminServices[^/]*\/AdminTasksFn/);
    }
  });

  it('DENY: every alias is reached only by a principal granted that alias by its own qualified ARN', () => {
    for (const a of aliases) {
      for (const caller of callersOf(a.arn)) {
        const named = held.get(caller)!.some(({ s, resources }) => s.Effect === 'Allow' && invokes(s) && resources.some((r) => r.endsWith(`:${a.name}`) && glob(r).test(a.arn)));
        expect([a.arn, caller, named]).toEqual([a.arn, caller, true]);
      }
    }
  });

  it('DENY: a grant on a name pattern reaches the unqualified function and no alias of it', () => {
    let patterns = 0;
    let matchedAliases = 0;
    for (const [principal, h] of held) {
      for (const { s, resources } of h) {
        if (s.Effect !== 'Allow' || !invokes(s)) continue;
        for (const r of resources) {
          const name = r.split(':function:')[1];
          if (!name?.includes('*') || name.includes(':')) continue;
          patterns++;
          const unqualified = r.replace(/\*/g, 'x').replace(/\?/g, 'x');
          expect([principal, r, mayInvoke(h, unqualified)]).toEqual([principal, r, true]);
          // THE PLAIN INVOKE IS AUTHORIZED AS `<function>:$LATEST`, so the pattern must reach it: a Deny on every qualifier refused
          // every router, vend, task service and data plane call on dev (2026-11-29 to 2026-11-30).
          expect([principal, r, '$LATEST', mayInvokePlain(h, unqualified)]).toEqual([principal, r, '$LATEST', true]);
          // EVERY ALIAS THE APP CARRIES THAT THIS PATTERN MATCHES IS REFUSED. A version is served as the plain invoke (it carries
          // no alias, which is how a function knows its caller), so only aliases are refused.
          for (const a of aliases.filter((x) => glob(r).test(x.arn))) {
            matchedAliases++;
            expect([principal, r, a.arn, mayInvoke(h, a.arn)]).toEqual([principal, r, a.arn, false]);
          }
        }
      }
    }
    expect(patterns).toBeGreaterThan(5);
    // Not vacuous: a router pattern matches the routers' call-record aliases, and each was refused above.
    expect(matchedAliases).toBeGreaterThan(0);
  });

  it('the matcher reads IAM\'s wildcard as matching a colon, which is the reason for the Deny', () => {
    expect(glob('arn:aws:lambda:R:A:function:AE*-AgentHandler*').test('arn:aws:lambda:R:A:function:AEx-AgentHandlerx:call-record')).toBe(true);
    expect(mayInvoke([{ s: { Effect: 'Allow', Action: 'lambda:InvokeFunction' }, resources: ['f*'] }, { s: { Effect: 'Deny', Action: 'lambda:InvokeFunction' }, resources: ['f*:*'] }], 'fn:call-record')).toBe(false);
  });
});
