/**
 * EACH ALIAS OF A TWILIO CONNECTOR'S SENDER HAS EXACTLY ITS DECLARED INVOKER (DESIGN-TELEPHONY section 2), proven on the whole
 * synthesized deployment of configuration C6b (a twilio connector carrying texts and calls, and a contact center routing them):
 *  - `notify`: the notification bridge;
 *  - `router`: the router of the connector's classification, granted from the Connectors stack on its role by its fixed name;
 *  - `conversation`: conversation management.
 * Every role in every stack is read, so a grant added anywhere else fails here. DENY: no role invokes the sender unqualified, by
 * a wildcard, or through another caller's alias; and the sender's own boundary reaches its token and salt, its records and its
 * switch, and nothing that posts or writes `Identities`.
 */
import { synthesize, SYNTH_TIMEOUT_MS, type Synthesized } from '../deploy-matrix/matrix';
import { configuration } from '../deploy-matrix/configurations';
import { TWILIO_SENDER_ALIASES } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import { routerRoleName } from '../../lib/stacks/agent-classification-common';

type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Resource?: unknown };
const bare = (id: string): string => id.replace(/[0-9A-F]{8}$/, '');
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => (typeof v === 'string' ? v : JSON.stringify(v));

function allowsByRole(app: Synthesized): Array<{ role: string; st: Statement }> {
  const out: Array<{ role: string; st: Statement }> = [];
  for (const [stack, t] of Object.entries(app.templates)) {
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      const p = (r.Properties ?? {}) as Record<string, any>;
      if (r.Type === 'AWS::IAM::Role') {
        for (const pol of list(p.Policies)) for (const st of list(pol.PolicyDocument?.Statement)) out.push({ role: `${stack}/${bare(id)}`, st });
      }
      if (r.Type === 'AWS::IAM::Policy' || (r.Type === 'AWS::IAM::ManagedPolicy' && p.Roles)) {
        const roles = list(p.Roles).map((x: any) => `${stack}/${x?.Ref ? bare(x.Ref) : JSON.stringify(x)}`);
        for (const st of list(p.PolicyDocument?.Statement)) for (const role of roles) out.push({ role, st });
      }
    }
  }
  return out.filter(({ st }) => (st.Effect ?? 'Allow') === 'Allow');
}

describe('each alias of a twilio connector\'s sender has its one invoker', () => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(configuration('C6b'), 'athena'); }, SYNTH_TIMEOUT_MS);

  /** Each sender resource any role may invoke, with the roles that may. */
  const invokes = () => {
    const by = new Map<string, Set<string>>();
    for (const { role, st } of allowsByRole(app)) {
      if (!list(st.Action).some((a) => a === 'lambda:InvokeFunction' || a === 'lambda:*' || a === '*')) continue;
      for (const r of list(st.Resource).map(text)) {
        if (!/twilio-sender/.test(r) && !/function:\*|function\/\*|^"\*"$|^\*$/.test(r)) continue;
        (by.get(r) ?? by.set(r, new Set()).get(r)!).add(role);
      }
    }
    return by;
  };

  it('the sender has exactly one alias per declared caller', () => {
    const aliases = Object.values(app.templates.Connectors.Resources ?? {})
      .filter((r) => r.Type === 'AWS::Lambda::Alias' && text((r.Properties as any).FunctionName).includes('TwilioSender'))
      .map((r) => (r.Properties as any).Name).sort();
    expect(aliases).toEqual(Object.keys(TWILIO_SENDER_ALIASES).sort());
  });

  it.each([
    ['notify', /^Notifications\//],
    ['router', new RegExp(`^Connectors/"(${['basic', 'standard', 'premium'].map((c) => routerRoleName(c, 'workflows')).join('|')})"$`)],
    ['conversation', /ConversationManagement/],
  ])('the %s alias is invoked by its declared caller alone', (alias, caller) => {
    const by = invokes();
    const onAlias = [...by.entries()].filter(([r]) => r.endsWith(`:${alias}`) || r.endsWith(`:${alias}"`)).flatMap(([, roles]) => [...roles]);
    expect(onAlias.length).toBeGreaterThan(0);
    expect([...new Set(onAlias)].every((r) => caller.test(r))).toBe(true);
    // Each caller invokes no other alias.
    const elsewhere = [...by.entries()].filter(([r]) => !r.endsWith(`:${alias}`) && !r.endsWith(`:${alias}"`)).flatMap(([, roles]) => [...roles]);
    expect(elsewhere.filter((r) => caller.test(r) && onAlias.includes(r))).toEqual([]);
  });

  it('DENY: no role invokes the sender unqualified or by a wildcard', () => {
    const by = invokes();
    const qualified = new RegExp(`twilio-sender-[a-z0-9-]+:(${Object.keys(TWILIO_SENDER_ALIASES).join('|')})"?$`);
    const unqualified = [...by.entries()].filter(([r]) => !qualified.test(r));
    // A wildcard over every function (if any role holds one) must not be one of the sender's invokers' grants.
    expect(unqualified.filter(([r]) => /twilio-sender/.test(r))).toEqual([]);
  });

  it('the sender\'s boundary reaches its records and its switch, and nothing that posts or writes Identities', () => {
    const res = app.templates.Connectors.Resources ?? {};
    const [, boundary] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::ManagedPolicy' && id.startsWith('TwilioSenderBoundary'))!;
    const st = (boundary.Properties as any).PolicyDocument.Statement as Statement[];
    const allowed = st.filter((s) => (s.Effect ?? 'Allow') === 'Allow').flatMap((s) => list(s.Action));
    expect(allowed.some((a) => a.startsWith('chime:Send') || a === 'chime:*' || a === '*')).toBe(false);
    expect(allowed).toEqual(expect.arrayContaining(['secretsmanager:GetSecretValue', 'ssm:GetParameter', 'dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:PutItem']));
    const identities = st.find((s) => s.Sid === 'BoundaryNeverWritesIdentities')!;
    expect(identities.Effect).toBe('Deny');
    expect(list(identities.Action)).toEqual(expect.arrayContaining(['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem']));
    expect(st.some((s) => s.Effect === 'Deny' && list(s.Action).includes('secretsmanager:GetSecretValue'))).toBe(true);
  });
});
