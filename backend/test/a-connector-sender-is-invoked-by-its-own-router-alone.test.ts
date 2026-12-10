/**
 * A CONNECTOR SENDER IS INVOKED BY ITS OWN ROUTER ALONE, AND ITS SECRET HAS EXACTLY ONE READER (ADR-069 decision 6; controls C4, C6,
 * C7, C11), proven on the whole synthesized deployment of configuration C-integrated (the PagerDuty connector sending `resolve`,
 * `acknowledge` and `add_note` for `premium`). Every role in every stack is read, so a grant added anywhere else fails here:
 *  - the one invoke grant that reaches the sender is the `premium` router role's, on the sender's `router` alias by its qualified ARN;
 *    no role holds the function unqualified, another alias, or a wildcard that matches it;
 *  - the connector's service secret is read by the sender's role alone, and no wildcard grant elsewhere reaches it;
 *  - the sender's role, under a boundary of its own, holds no Amazon Chime SDK, EventBridge, Lambda or `Identities` action, and its
 *    table grants name only its own send records and its kind's watched keys.
 * And the client edition's configuration has no sender and no grant.
 */
import { synthesize, SYNTH_TIMEOUT_MS, type Synthesized } from './deploy-matrix/matrix';
import { configuration } from './deploy-matrix/configurations';

type Statement = { Sid?: string; Effect?: string; Action?: string | string[]; Resource?: unknown; Condition?: unknown };
const bare = (id: string): string => id.replace(/[0-9A-F]{8}$/, '');
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

/** The pseudo parameters a resource ARN is built from, as the matrix's account and region. */
const PSEUDO: Record<string, string> = { 'AWS::Region': 'us-east-1', 'AWS::AccountId': '123456789012', 'AWS::Partition': 'aws' };
/** A template value as text: a string, or a join of its parts; a pseudo parameter as its value, any other reference as `{ref}`. */
function flat(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o['Fn::Join'])) return ((o['Fn::Join'] as [string, unknown[]])[1]).map(flat).join(String((o['Fn::Join'] as [string])[0]));
    if (typeof o.Ref === 'string' && PSEUDO[o.Ref]) return PSEUDO[o.Ref];
    return '{ref}';
  }
  return '';
}
/** Whether an IAM resource pattern (with `*` and `?`) matches a name. */
const matches = (pattern: string, name: string): boolean =>
  new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`).test(name);

function allowsByRole(app: Synthesized): Array<{ role: string; st: Statement }> {
  const out: Array<{ role: string; st: Statement }> = [];
  for (const [stack, t] of Object.entries(app.templates)) {
    for (const [id, r] of Object.entries(t.Resources ?? {})) {
      const p = (r.Properties ?? {}) as Record<string, any>;
      if (r.Type === 'AWS::IAM::Role') for (const pol of list(p.Policies)) for (const st of list(pol.PolicyDocument?.Statement)) out.push({ role: `${stack}/${bare(id)}`, st });
      if (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') {
        const roles = list(p.Roles).map((x: any) => `${stack}/${x?.Ref ? bare(x.Ref) : JSON.stringify(x)}`);
        for (const st of list(p.PolicyDocument?.Statement)) for (const role of roles) out.push({ role, st });
      }
    }
  }
  return out.filter(({ st }) => (st.Effect ?? 'Allow') === 'Allow');
}
const grants = (app: Synthesized, action: string, name: string) => allowsByRole(app)
  .filter(({ st }) => list(st.Action).some((a) => a === action || a === `${action.split(':')[0]}:*` || a === '*'))
  .filter(({ st }) => list(st.Resource).map(flat).some((r) => matches(r, name)));

describe('a connector sender is invoked by its own router alone, and its secret has exactly one reader', () => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(configuration('C-integrated'), 'athena'); }, SYNTH_TIMEOUT_MS);

  const sender = () => Object.entries(app.templates.Connectors.Resources ?? {})
    .find(([id, r]) => r.Type === 'AWS::Lambda::Function' && /^ConnectorSenderpagerduty/.test(id))!;
  const senderName = () => String(sender()[1].Properties!.FunctionName);

  it('builds one sender for the sending connector, with a router alias and the declared events', () => {
    expect(senderName()).toMatch(/-connector-sender-pagerduty$/);
    const aliases = Object.values(app.templates.Connectors.Resources ?? {}).filter((r) => r.Type === 'AWS::Lambda::Alias');
    expect(aliases.map((a) => a.Properties!.Name)).toEqual(['router']);
    const env = JSON.stringify(sender()[1].Properties!.Environment);
    expect(env).toContain('add_note');
    expect(env).toContain('incident-integration@example.com');
  });

  it('DENY: the one role that may invoke it is the premium router\'s, on the router alias alone', () => {
    const arn = (q: string) => `arn:aws:lambda:us-east-1:123456789012:function:${senderName()}${q}`;
    const viaAlias = grants(app, 'lambda:InvokeFunction', arn(':router'));
    expect([...new Set(viaAlias.map((g) => g.role))]).toHaveLength(1);
    expect(viaAlias[0].role).toMatch(/premium/i);
    // GRANTED FROM THE CONNECTORS STACK, which owns the sender, onto the premium router's role by its fixed name (PLAN 6.5).
    expect(viaAlias[0].role).toMatch(/^Connectors\/".*-router-premium-workflows"$/);
    for (const q of ['', ':$LATEST', ':1', ':other']) expect(grants(app, 'lambda:InvokeFunction', arn(q)).map((g) => g.role)).toEqual([]);
  });

  it('the router reads its senders from the one parameter the Connectors stack writes for its classification', () => {
    const params = Object.values(app.templates.Connectors.Resources ?? {}).filter((r) => r.Type === 'AWS::SSM::Parameter' && /\/router\/premium\/integrations$/.test(String(r.Properties!.Name)));
    expect(params).toHaveLength(1);
    const value = JSON.parse(String(params[0].Properties!.Value));
    expect(Object.keys(value)).toEqual(['CONNECTOR_SENDERS']);
    expect(JSON.parse(value.CONNECTOR_SENDERS).pagerduty.function).toBe(`${senderName()}:router`);
  });

  it('DENY: the router\'s own stack names no integration: its role and every policy on it are the same with the connector declared and without', () => {
    const client = synthesize(configuration('C-example+okta'), 'athena');
    /** The premium router's role, every policy its stack attaches to it, and its boundary, by logical id without the hash. */
    const routerReach = (a: Synthesized) => {
      const res = a.templates['Assistants-premium'].Resources ?? {};
      const role = Object.keys(res).find((id) => /^RouterWorkflowsRole[0-9A-F]{8}$/.test(id))!;
      const onRole = Object.entries(res).filter(([id, r]) => id === role || /^RouterWorkflowsBoundary/.test(id)
        || (/^AWS::IAM::(Policy|ManagedPolicy)$/.test(r.Type) && JSON.stringify(r.Properties?.Roles ?? []).includes(`"${role}"`)));
      return Object.fromEntries(onRole.map(([id, r]) => [bare(id), r]));
    };
    expect(routerReach(app)).toEqual(routerReach(client));
    expect(JSON.stringify(routerReach(app))).not.toMatch(/connector-sender-pagerduty|CONNECTOR_SENDERS/);
    // NOR ITS ENVIRONMENT, NOR ANYTHING ELSE OF THE STACK: the connector is named in the Connectors stack alone.
    expect(JSON.stringify(app.templates['Assistants-premium'])).not.toMatch(/connector-sender-pagerduty|CONNECTOR_SENDERS/);
  }, SYNTH_TIMEOUT_MS);

  it('DENY: the service secret is read by the sender\'s role alone', () => {
    const prefix = senderName().replace(/-connector-sender-pagerduty$/, '');
    const readers = grants(app, 'secretsmanager:GetSecretValue', `arn:aws:secretsmanager:us-east-1:123456789012:secret:${prefix}/connector/pagerduty/service-secret-AbCdEf`);
    expect([...new Set(readers.map((g) => g.role))]).toEqual(['Connectors/ConnectorSenderRolepagerduty']);
  });

  it('DENY: the sender\'s role holds no conversation, bus, invoke or Identities action, and its table grants name its own keys alone', () => {
    const own = allowsByRole(app).filter((g) => g.role === 'Connectors/ConnectorSenderRolepagerduty').map((g) => g.st);
    const actions = own.flatMap((s) => list(s.Action));
    expect(actions.filter((a) => /^(chime|events|lambda|cognito-idp|s3):/.test(a) || a === '*')).toEqual([]);
    for (const s of own.filter((x) => list(x.Action).some((a) => a.startsWith('dynamodb:')))) {
      expect(JSON.stringify(s.Condition)).toMatch(/LeadingKeys/);
    }
    expect(JSON.stringify(own)).toContain('#send#pagerduty#*');
    expect(JSON.stringify(own)).toContain('watch#ref#premium#pagerduty#*');
    const role = Object.entries(app.templates.Connectors.Resources ?? {}).find(([id]) => /^ConnectorSenderRolepagerduty/.test(id))![1];
    expect(role.Properties!.PermissionsBoundary).toBeDefined();
  });

  it('DENY: a sender that creates a record (Zoom\'s create_meeting) reads its asking conversation\'s tags alone, and no other conversation action', () => {
    // THE INTEGRATED CONFIGURATION AS DEV RUNS IT: the PagerDuty connector, and a zoom connector that creates the incident's meeting.
    const base = configuration('C-integrated') as unknown as { connectors?: unknown[] };
    const withZoom = { ...base, id: 'C-integrated+zoom-sender', connectors: [...(base.connectors ?? []), { id: 'zoom', vendor: 'zoom', zoom: { classification: 'premium', accountIds: ['AbCdEfGhIjKl'], hostUserId: 'KDcuGIm1QgePTO8WaBcDeF' }, sends: { events: ['create_meeting', 'end_meeting'] } }] };
    const zoomApp = synthesize(withZoom as never, 'athena');
    const own = allowsByRole(zoomApp).filter((g) => g.role === 'Connectors/ConnectorSenderRolezoom').map((g) => g.st);
    expect(own.length).toBeGreaterThan(0);
    const chime = own.filter((s) => list(s.Action).some((a) => a.startsWith('chime:')));
    expect(chime.flatMap((s) => list(s.Action))).toEqual(['chime:ListTagsForResource']);
    expect(JSON.stringify(chime.map((s) => s.Resource))).toMatch(/\/channel\/\*/);
    expect(own.flatMap((s) => list(s.Action)).filter((a) => /^(events|lambda|cognito-idp|s3):/.test(a) || a === '*')).toEqual([]);
  }, SYNTH_TIMEOUT_MS);

  it('DENY: the client edition\'s configuration has no sender and gives no router a send grant', () => {
    const client = synthesize(configuration('C-example+okta'), 'athena');
    // A router's boundary names the senders' `router` aliases among its declared targets in every configuration; that is no grant.
    const text = JSON.stringify(client.templates, (key, value) => (/^Router(Workflows|Notices)?Boundary[0-9A-F]{8}$/.test(key) ? undefined : value));
    expect(text).not.toMatch(/connector-sender/);
    expect(text).not.toMatch(/CONNECTOR_SENDERS/);
  }, SYNTH_TIMEOUT_MS);
});
