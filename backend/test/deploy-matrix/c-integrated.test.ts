/**
 * The deploy matrix, configuration C-integrated: the integrated incident edition deployed alone on the example configuration
 * (demo/portable-assistants/integrated/PLAN.md section 5.1, step b). The shared checks are in `matrix.ts`; its additivity against
 * C-example+okta proves the client edition's stacks change only at their attach points. Below, what the edition creates and what it never
 * creates: the PagerDuty connector's receiver and rule, and nothing of the field-service demo.
 */
import { additivityViolations, describeConfiguration, synthesize, stackSet, SYNTH_TIMEOUT_MS, type Synthesized } from './matrix';
import { configuration } from './configurations';

describeConfiguration('C-integrated');

/**
 * THE CLIENT EDITION CHANGES ONLY AT ITS ATTACH POINTS AND WHERE THE SERVICE TEAM'S TYPES ARE PUBLISHED: the capability's own (the
 * connectors' stacks and grants), and in `Assistants-premium`, the one classification the declared types are at, its registry row
 * (and its S3 copy), its creator's role and its group reconcile's rule, which read the types and the groups they take people from.
 */
describe('the integrated edition changes the client edition only at its attach points and its declared types\' classification', () => {
  it('every other change is the declared types\' publication in Assistants-premium', () => {
    const before = synthesize(configuration('C-example+okta'), 'athena');
    const after = synthesize(configuration('C-integrated'), 'athena');
    const outside = additivityViolations(before, after)
      .filter((v) => !/^Assistants-premium: (ProfileRegistryRow|ProfileRegistryRowS3Copy|ConversationCreatorRole|GroupMembershipChanged)[0-9A-F]{8} /.test(v))
      .filter((v) => v !== 'Assistants-premium: its outputs change, and this stack may change only its environment');
    expect(outside).toEqual([]);
    // ITS OUTPUTS ONLY GAIN: every output the client edition's premium stack has is there, unchanged but for a description that lists
    // the types the creator opens, the declared ones among them.
    const outputs = (a: Synthesized) => Object.fromEntries(Object.entries((a.templates['Assistants-premium'] as { Outputs?: Record<string, Record<string, unknown>> }).Outputs ?? {})
      .map(([id, o]) => [id, { ...o, Description: undefined }]));
    const was = outputs(before);
    const now = outputs(after);
    for (const [id, o] of Object.entries(was)) expect([id, now[id]]).toEqual([id, o]);
  }, SYNTH_TIMEOUT_MS);
});

describe('the integrated edition alone creates the PagerDuty connector and nothing of the field-service demo', () => {
  let app: Synthesized;
  beforeAll(() => { app = synthesize(configuration('C-integrated'), 'athena'); }, SYNTH_TIMEOUT_MS);

  const resources = () => Object.entries(app.templates).flatMap(([stack, t]) => Object.entries(t.Resources ?? {}).map(([id, r]) => ({ stack, id, r })));

  it('stands up the Connectors stack with a rule on the PagerDuty partner bus and its receiver', () => {
    expect(stackSet(app)).toContain('Connectors');
    const rules = Object.values(app.templates.Connectors.Resources ?? {}).filter((r) => r.Type === 'AWS::Events::Rule');
    expect(rules.some((r) => JSON.stringify(r.Properties ?? {}).includes('aws.partner/pagerduty.com/example-incidents'))).toBe(true);
    expect(Object.values(app.templates.Connectors.Resources ?? {}).some((r) => r.Type === 'AWS::Lambda::Function')).toBe(true);
  });

  // THE VENDOR-ACCOUNT LINK IS A LAYER OF THE CONNECTORS THAT LINK (Identity, tenet D10): its routes, state table and bounded role
  // exist only where one is declared, with that connector's own reach: a policy on its own Identities rows and OAuth client secret,
  // and itself in CONNECTORS.
  const linkPolicy = (t: Synthesized) => Object.entries(t.templates.Identity.Resources ?? {}).filter(([id, r]) => r.Type === 'AWS::IAM::Policy' && /^VendorAccountLinkLinkingConnectors/.test(id));
  const linkFunction = (t: Synthesized) => Object.values(t.templates.Identity.Resources ?? {}).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties ?? {}).includes('LINK_STATE_TABLE'));
  const linkEnv = (t: Synthesized) => (linkFunction(t)!.Properties!.Environment as { Variables: Record<string, string> }).Variables.CONNECTORS;
  const linkRoutes = (t: Synthesized) => Object.values(t.templates.PersonApi.Resources ?? {}).filter((r) => r.Type === 'AWS::ApiGatewayV2::Route').map((r) => String(r.Properties?.RouteKey))
    .filter((k) => /\/connectors\/(links|\{connectorId\}\/link)/.test(k)).sort();
  const ROUTES = ['DELETE /connectors/{connectorId}/link', 'GET /connectors/links', 'POST /connectors/{connectorId}/link', 'POST /connectors/{connectorId}/link/callback'];

  it('builds the link routes with the PagerDuty connector\'s own reach, because the connector declares link', () => {
    expect(linkRoutes(app)).toEqual(ROUTES);
    expect(linkPolicy(app)).toHaveLength(1);
    expect(JSON.stringify(linkPolicy(app)[0][1].Properties)).toContain('pagerduty|*');
    expect(JSON.parse(linkEnv(app)).map((c: { id: string }) => c.id)).toEqual(['pagerduty']);
  });

  it('the link routes hold their mail hand-off in Identity, so no stack imports their role and the connector can be removed in one deploy', () => {
    const imports = Object.entries(app.templates).filter(([stack]) => stack !== 'Identity')
      .flatMap(([stack, t]) => (JSON.stringify(t).match(/"Fn::ImportValue":"[^"]*"/g) ?? []).map((m) => `${stack}: ${m}`));
    // Their ROLE: PersonApi's routes reach the function itself, as every route's integration does.
    expect(imports.filter((m) => /(VendorAccountLink|IdpAccountLinker)[A-Za-z0-9]*Role/i.test(m))).toEqual([]);
  });

  it('DENY: the client edition\'s configuration declares no linking connector, so it has no link route, function or reach', () => {
    const client = synthesize(configuration('C-example+okta'), 'athena');
    expect(linkRoutes(client)).toEqual([]);
    expect(linkPolicy(client)).toEqual([]);
    expect(linkFunction(client)).toBeUndefined();
  }, SYNTH_TIMEOUT_MS);

  // THE STATUS MESSAGE INDEX (`status-message#<classification>#`), which a classification's surface sender reads to pin a message, is
  // written by each router at its own classification alone: its role denies a write to any other classification's row.
  it('DENY: each router writes the status message index at its own classification alone', () => {
    const routers = Object.entries(app.templates).filter(([stack]) => stack.startsWith('Assistants-'))
      .flatMap(([stack, t]) => Object.entries(t.Resources ?? {}).filter(([id, r]) => r.Type === 'AWS::IAM::Role' && /^(AgentHandlerRole|RouterWorkflowsRole|RouterNoticesRole)/.test(id))
        .map(([id, r]) => ({ cls: stack.slice('Assistants-'.length), r, id, resources: t.Resources ?? {} })));
    expect(routers.length).toBeGreaterThan(0);
    for (const { cls, r, id, resources } of routers) {
      type Doc = { PolicyDocument: { Statement: Array<Record<string, any>> } };
      // Inline on the role, or in a managed policy of the same stack that names the role.
      const managed = Object.values(resources).filter((m) => m.Type === 'AWS::IAM::ManagedPolicy'
        && ((m.Properties as { Roles?: Array<{ Ref?: string }> }).Roles ?? []).some((ref) => ref?.Ref === id)).map((m) => m.Properties as unknown as Doc);
      const denies = [...((r.Properties as { Policies?: Doc[] }).Policies ?? []), ...managed]
        .flatMap((p) => p.PolicyDocument.Statement).filter((st) => st.Sid === 'NeverAnotherClassificationsStatusMessageIndex');
      expect(denies).toHaveLength(1);
      expect(denies[0]).toMatchObject({
        Effect: 'Deny', Action: expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem']),
        Condition: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['status-message#*'] }, 'ForAllValues:StringNotLike': { 'dynamodb:LeadingKeys': [`status-message#${cls}#*`] } },
      });
      // A CLIENT SURFACE'S ROWS: a Slack channel's watch and every surface row (its index rows, a channel claim, a message's mark), at
      // every classification, are never a router's to write or read, so its unconditioned conversation-row grant reaches none of them.
      const surfaces = [...((r.Properties as { Policies?: Doc[] }).Policies ?? []), ...managed]
        .flatMap((p) => p.PolicyDocument.Statement).filter((st) => st.Sid === 'NeverASurfacesBindingOrCopy');
      expect(surfaces).toEqual([expect.objectContaining({
        Effect: 'Deny', Action: expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem']),
        Condition: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['watch#slack#*', 'surface-*'] } },
      })]);
    }
  });

  // EVERY OTHER ROLE OF A CLASSIFICATION THAT HOLDS AN UNCONDITIONED CONVERSATION-ROW GRANT (the split, the typed creator, the conversation
  // creator) holds the same deny, with the status message index besides: none of them records a status message.
  it("DENY: no turn's role writes or reads a client surface's rows", () => {
    type Doc = { PolicyDocument: { Statement: Array<Record<string, any>> } };
    const roles = Object.entries(app.templates).filter(([stack]) => stack.startsWith('Assistants-') || stack === 'Conversations')
      .flatMap(([stack, t]) => Object.entries(t.Resources ?? {})
        .filter(([id, r]) => r.Type === 'AWS::IAM::Role' && /^(ConversationSplitRole|TypedConversationFromEventRole|ConversationCreatorRole|ConversationMembershipRole)/.test(id))
        .map(([id, r]) => ({ stack, id, r, resources: t.Resources ?? {} })));
    expect(roles.some(({ id }) => id.startsWith('ConversationCreatorRole'))).toBe(true);
    expect(roles.some(({ id }) => id.startsWith('TypedConversationFromEventRole'))).toBe(true);
    for (const { stack, id, r, resources } of roles) {
      const managed = Object.values(resources).filter((m) => m.Type === 'AWS::IAM::ManagedPolicy'
        && ((m.Properties as { Roles?: Array<{ Ref?: string }> }).Roles ?? []).some((ref) => ref?.Ref === id)).map((m) => m.Properties as unknown as Doc);
      const inline = Object.values(resources).filter((m) => m.Type === 'AWS::IAM::Policy'
        && ((m.Properties as { Roles?: Array<{ Ref?: string }> }).Roles ?? []).some((ref) => ref?.Ref === id)).map((m) => m.Properties as unknown as Doc);
      const denies = [...((r.Properties as { Policies?: Doc[] }).Policies ?? []), ...managed, ...inline]
        .flatMap((p) => p.PolicyDocument.Statement).filter((st) => st.Sid === 'NeverASurfacesBindingOrCopy');
      expect([`${stack}/${id}`, denies]).toEqual([`${stack}/${id}`, [expect.objectContaining({
        Effect: 'Deny', Action: expect.arrayContaining(['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem']),
        Condition: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['watch#slack#*', 'surface-*', 'status-message#*'] } },
      })]]);
    }
  });

  it('DENY: no field-service classification, no ingress, no Twilio, no contact center, no telephony', () => {
    expect(stackSet(app).filter((s) => /^Assistants-(shared|field|support|customer|guest)$/i.test(s))).toEqual([]);
    // THE ADMIN NOTICE RULES are one per notice type in every deployment, each matching only the notice its feature raises, as the
    // guest and grant notices do; the call-limit notice's rule matches nothing where no telephony is declared. A ROUTER'S BOUNDARY names
    // every action a router may take, the contact center's task start among them, and is the same in every deployment; it grants nothing.
    const field = resources().filter(({ id }) => !/^(AdminNotice|Router(Workflows|Notices)?Boundary)/.test(id)).filter(({ id, r }) => /Ingress|Twilio|Telephony|ContactCenter|CallRecord|RelayIdentit/i.test(id)
      || /connect:StartTaskContact|\/twilio\/|TWILIO_|CONTACT_CENTER|RELAYED_TRANSPORTS/.test(JSON.stringify(r.Properties ?? {})));
    expect(field.map(({ stack, id }) => `${stack}/${id}`)).toEqual([]);
    expect(resources().filter(({ stack, r }) => stack === 'Connectors' && r.Type === 'AWS::ApiGateway::RestApi')).toEqual([]);
  });

  // `npm run ready` READS WHAT MUST EXIST FROM THESE TEMPLATES (scripts/lib/deploy-readiness.cjs): the PagerDuty connector's
  // secrets, by the names its grants carry, and its partner event source.
  it('the readiness check finds the PagerDuty connector\'s secrets and partner source in the synthesized templates', () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requiredFromTemplates } = require('../../scripts/lib/deploy-readiness.cjs') as { requiredFromTemplates: (t: unknown) => { secrets: string[]; partnerSources: string[] } };
    const { secrets, partnerSources } = requiredFromTemplates(app.templates);
    const pagerduty = secrets.filter((s) => s.includes('/connector/pagerduty/')).map((s) => s.slice(s.indexOf('/connector/')));
    expect(pagerduty).toEqual(['/connector/pagerduty/oauth-client', '/connector/pagerduty/service-secret']);
    expect(partnerSources).toContain('aws.partner/pagerduty.com/example-incidents');
  });
});
