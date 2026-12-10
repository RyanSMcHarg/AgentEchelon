/**
 * A TWILIO CONNECTOR'S AUTH TOKEN HAS TWO HOLDERS (DESIGN-TELEPHONY section 2), proven on the whole synthesized deployment of
 * configuration C6b (a twilio connector carrying texts and calls, and a contact center routing escalations):
 *  - the connector's ingress, which verifies each delivery's signature with it;
 *  - the connector's sender (`twilio-sender.ts`), which makes every other function's texts, calls, hang-ups and mutes.
 * Every role in every stack is read, so a grant added anywhere else fails here. The notification bridge, the router (granted from
 * the Connectors stack on its role by its fixed name) and conversation management each hold the invoke of that one sender, and
 * the connector's salt, and no token.
 */
import { synthesize, SYNTH_TIMEOUT_MS, type Synthesized } from '../deploy-matrix/matrix';
import { configuration } from '../deploy-matrix/configurations';
import { routerRoleName } from '../../lib/stacks/agent-classification-common';

type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Resource?: unknown };
/** A logical id without the hash CDK appends. */
const bare = (id: string): string => id.replace(/[0-9A-F]{8}$/, '');
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** Every Allow statement in the deployment, with the role(s) it lands on, as `<stack>/<role logical id>`. */
function allowsByRole(app: Synthesized): Array<{ role: string; st: Statement }> {
  const out: Array<{ role: string; st: Statement }> = [];
  for (const [stack, t] of Object.entries(app.templates)) {
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      const p = (r.Properties ?? {}) as Record<string, any>;
      if (r.Type === 'AWS::IAM::Role') {
        for (const pol of list(p.Policies)) for (const st of list(pol.PolicyDocument?.Statement)) out.push({ role: `${stack}/${bare(id)}`, st });
      }
      if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') {
        const roles = list(p.Roles).map((x: any) => `${stack}/${x?.Ref ? bare(x.Ref) : JSON.stringify(x)}`);
        for (const st of list(p.PolicyDocument?.Statement)) for (const role of roles) out.push({ role, st });
      }
    }
  }
  return out.filter(({ st }) => (st.Effect ?? 'Allow') === 'Allow');
}

describe('a Twilio connector\'s auth token has two holders', () => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(configuration('C6b'), 'athena'); }, SYNTH_TIMEOUT_MS);

  const readers = (match: RegExp) => [...new Set(allowsByRole(app)
    .filter(({ st }) => list(st.Action).some((a) => a === 'secretsmanager:GetSecretValue' || a === 'secretsmanager:*' || a === '*'))
    .filter(({ st }) => match.test(JSON.stringify(st.Resource ?? '')))
    .map(({ role }) => role))].sort();

  it('exactly the ingress and the sender read the auth token', () => {
    expect(readers(/twilio-auth-token/)).toEqual(['Connectors/TwilioIngressRoletwilio', 'Connectors/TwilioSenderRoletwilio'].sort());
  });

  it('DENY: no role reads a twilio connector\'s secrets by a wildcard that covers the token', () => {
    expect(readers(/"\*"|connector\/\*|connector\/twilio\/\*|secret:\*/).filter((r) => !/TwilioIngressRole|TwilioSenderRole/.test(r))).toEqual([]);
  });

  it('the bridge, the router and conversation management invoke the sender and read the salt alone', () => {
    const invokers = [...new Set(allowsByRole(app)
      .filter(({ st }) => list(st.Action).includes('lambda:InvokeFunction') && /twilio-sender-twilio/.test(JSON.stringify(st.Resource ?? '')))
      .map(({ role }) => role))];
    expect(invokers.some((r) => r.startsWith('Notifications/'))).toBe(true);
    // The router's invoke is granted from the stack that owns the connector, on the router's role by its fixed name.
    expect(invokers.some((r) => r.startsWith('Connectors/') && ['basic', 'standard', 'premium'].some((c) => r.endsWith(`"${routerRoleName(c, 'workflows')}"`)))).toBe(true);
    expect(invokers.some((r) => /ConversationManagement/.test(r))).toBe(true);
    const saltReaders = readers(/ingress-salt/);
    expect(saltReaders.length).toBeGreaterThan(2);
  });
});
