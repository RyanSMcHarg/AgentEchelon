/**
 * EVERY ROLE A CREDENTIAL IS MINTED ON, OR THAT SITS ON A PERSON'S REQUEST PATH, CARRIES A PERMISSIONS BOUNDARY
 * (tenet D3, two layers; docs/overview/STACKS.md "Permissions boundaries"). Synthesized, no bundling.
 *
 *  - each person vend role (`ExchangeRole` in each `Assistants-<classification>`, and the admin plane's in Identity),
 *    which a host assertion's session is vended on too: its boundary is its own bearer-pinned messaging set, statement
 *    for statement; no role bears any person but the one its session names (`no role bears any person`);
 *  - the admin exchange's roles: the admin plane (its own statements), the console roles (an admin route and
 *    nothing else) and the team attachment read (assistant deliverables alone);
 *  - the edge authorizer, on both APIs: reads of `Identities`, a person's existence, the guest keys' public
 *    halves and an assertion's `jti` under its own kind, never a write to `Identities`;
 *  - the connector runtime's three roles: the services it uses, with every Amazon Chime SDK action but
 *    `DescribeAppInstanceUser` left out, every secret but its connectors' denied, and every `Identities` write
 *    denied;
 *  - the vendor-account link role, on a person's request path: its own boundary, with no Amazon Chime SDK, KMS, Lambda or
 *    EventBridge action, every secret but its connectors' denied, and every `Identities` write to a sign-in's row
 *    (a registry issuer's namespace) or a marker denied; a linking connector's own rows are its only write;
 *  - the router (`AgentHandlerRole` in each `Assistants-<classification>`), the function every turn enters through: the actions
 *    it takes, with no IAM write, no assumed role, no person as a bearer and no function but its declared targets; every action it
 *    is granted is inside it (the full check is `the-router-role-is-bounded.test.ts`).
 *
 * The live half is `backend/scripts/deny-test-permission-boundaries.mjs`.
 */
import * as cdk from 'aws-cdk-lib';
import * as cxapi from 'aws-cdk-lib/cx-api';
import { Template } from 'aws-cdk-lib/assertions';
import { generateKeyPairSync } from 'crypto';
import { MessagingStack } from '../lib/stacks/messaging-stack';
import { IdentityStack } from '../lib/stacks/identity-stack';
import { ConversationsStack } from '../lib/stacks/conversations-stack';
import { PersonApiStack } from '../lib/stacks/person-api-stack';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';
import { provisionerIssuers } from '../lib/constructs/subject-provisioner';
import { issuersOf } from '../lib/constructs/trusted-issuers';
import { connectorsOf } from '../lib/constructs/connectors';
import { adminServicesStacks, CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { assistantsOf } from './helpers/assistants';
import { CONFIGURATIONS, type Configuration } from './deploy-matrix/configurations';
import { synthesize, SYNTH_TIMEOUT_MS } from './deploy-matrix/matrix';

const env = { account: '111122223333', region: 'us-east-1' };
const KEY = (generateKeyPairSync('rsa', { modulusLength: 2048 }).publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
const DEPLOYMENT = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true };
const HOST = {
  id: 'salesforce-org', kind: 'host-assertion', issuer: 'https://example.my.salesforce.com', allowedOrigins: ['https://example.lightning.force.com'],
  hostAssertion: { publicKeys: { k1: KEY } }, clearance: { mapping: { claim: 'permsets', values: { AE_Sales: 'standard' } }, classifications: ['basic', 'standard'] },
};
const CONNECTORS = [
  {
    id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'standard', eventSource: 'aws.partner/pagerduty.com/example-oncall',
    link: { redirectUri: 'https://app.example.com/connectors/link' },
  },
  { id: 'crm', vendor: 'salesforce', subscribes: ['Lead_Assigned__e'], classification: 'standard', eventSource: 'aws.partner/salesforce.com/00D5e000000AbCdEAF/0YL5e000000XyZaGAK', grants: { redirectUris: ['https://app.example.com/cb'] } },
];

const app = new cdk.App({ context: { issuers: [DEPLOYMENT, HOST], connectors: CONNECTORS, capabilities: ['chat', 'admin', 'connectors'], [cxapi.BUNDLING_STACKS]: [] } });
const messaging = new MessagingStack(app, 'Messaging', { env, appInstanceName: 'test' });
const identityStack = new IdentityStack(app, 'Identity', {
  env, appInstanceArn: messaging.appInstanceArn,
  subjectProvisioners: provisionerIssuers(issuersOf(messaging), connectorsOf(messaging), new Set(['chat', 'admin', 'connectors'])),
  linkingConnectors: connectorsOf(messaging).runtime().filter((c) => c.link),
});
const conversations = new ConversationsStack(app, 'Conversations', {
  env, appInstanceArn: messaging.appInstanceArn, selfPoolId: identityStack.selfPoolId,
  offboardingRoleArn: identityStack.offboardingRoleArn, credentialExchangeRoleArn: identityStack.credentialExchangeRoleArn,
});
const personApiStack = new PersonApiStack(app, 'PersonApi', {
  env, routes: identityStack.routes.filter((r) => r.api === 'person'), appInstanceArn: messaging.appInstanceArn,
  selfPoolId: identityStack.selfPoolId, selfClientIds: identityStack.selfClientIds, identities: identityStack.identitiesTable, tokens: conversations.tokensTable,
});
const connectorsStack = new ConnectorsStack(app, 'Connectors', {
  env, appInstanceArn: messaging.appInstanceArn, selfPoolId: identityStack.selfPoolId,
  identities: { tableName: identityStack.identitiesTable.tableName, tableArn: identityStack.identitiesTable.tableArn },
  offboardingRoleArn: identityStack.offboardingRoleArn, subjectProvisioner: identityStack.subjectProvisioners.connectors,
});

// A conversational classification's vend role is its own stack's. Built before the first synthesis.
const basicAssistants = assistantsOf('basic')(app, 'Assistants-basic', {
  ...CLASSIFICATION_TEST_PROPS, env, appInstanceArn: messaging.appInstanceArn, credentialExchangeRoleArn: identityStack.credentialExchangeRoleArn,
} as never);
const identity = Template.fromStack(identityStack);
const basicStack = Template.fromStack(basicAssistants);
const personApi = Template.fromStack(personApiStack);
const connectors = Template.fromStack(connectorsStack);
const admin = adminServicesStacks({});
const adminServices = Template.fromStack(admin.adminServices);
const adminApi = Template.fromStack(admin.adminApi);

type Statement = { Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown; Condition?: unknown; Sid?: string };
const list = <T>(v: T | T[] | undefined): T[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);
const actionsOf = (sts: Statement[], effect = 'Allow') => [...new Set(sts.filter((s) => s.Effect === effect).flatMap((s) => list(s.Action)))].sort();

/** Each role of a template whose logical id matches, with its boundary's logical id. */
function rolesMatching(t: Template, id: RegExp): Array<{ id: string; boundary: string | null; role: any }> {
  return (Object.entries(t.findResources('AWS::IAM::Role')) as Array<[string, any]>)
    .filter(([rid]) => id.test(rid))
    .map(([rid, role]) => ({ id: rid, role, boundary: role.Properties.PermissionsBoundary?.Ref ?? null }));
}
const boundaryStatements = (t: Template, policyId: string): Statement[] =>
  (t.findResources('AWS::IAM::ManagedPolicy')[policyId] as any).Properties.PolicyDocument.Statement;
/** Every statement a role's identity policies hold: inline, and each `AWS::IAM::Policy` naming it. */
function identityStatements(t: Template, roleId: string): Statement[] {
  const role = t.findResources('AWS::IAM::Role')[roleId] as any;
  const inline = (role.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement);
  const attached = (Object.values(t.findResources('AWS::IAM::Policy')) as any[])
    .filter((p) => (p.Properties.Roles ?? []).some((r: any) => r.Ref === roleId))
    .flatMap((p) => p.Properties.PolicyDocument.Statement);
  return [...inline, ...attached];
}
/** A statement with its Sid removed, for comparing a boundary to the identity policy it mirrors. */
const shape = (s: Statement) => JSON.stringify({ ...s, Sid: undefined });

describe('the person vend roles', () => {
  // Identity's one (the admin plane's chat identity), and a classification's own.
  const vend = [
    ...rolesMatching(identity, /^ExchangeRole/).map((r) => ({ ...r, t: identity })),
    ...rolesMatching(basicStack, /^ExchangeRole/).map((r) => ({ ...r, t: basicStack })),
  ];
  // The construct a role is built in (`ExchangeRole` <id>, its role `Role`): CDK drops the repeated `Role` of a
  // construct named `ExchangeRole`, so its role's logical id is the construct's.
  const construct = (id: string) => { const base = id.replace(/[0-9A-F]{8}$/, ''); return base === 'ExchangeRole' ? base : base.replace(/Role$/, ''); };

  it('every role carries a boundary, its own', () => {
    expect(rolesMatching(identity, /^ExchangeRole/).map((r) => construct(r.id)).sort()).toEqual(['ExchangeRoleAdmin']);
    expect(rolesMatching(basicStack, /^ExchangeRole/).map((r) => construct(r.id))).toEqual(['ExchangeRole']);
    for (const r of vend) expect(r.boundary).toMatch(new RegExp(`^${construct(r.id)}Boundary`));
    expect(new Set(vend.map((r) => `${r.t === identity}:${r.boundary}`)).size).toBe(vend.length);
  });

  it('the boundary is the role\'s own reach, statement for statement: the Amazon Chime SDK, and reading dashboards', () => {
    for (const r of vend) {
      const bounded = boundaryStatements(r.t, r.boundary!);
      expect(bounded.map(shape).sort()).toEqual(identityStatements(r.t, r.id).map(shape).sort());
      // Beyond the Amazon Chime SDK a role reads the dashboards of the classifications it grants.
      const beyondChime = bounded.filter((s) => list(s.Action).some((a) => !a.startsWith('chime:')));
      for (const s of beyondChime) {
        expect(s.Effect).toBe('Allow');
        expect(list(s.Action)).toEqual(['s3:GetObject']);
        expect(list(s.Resource).length).toBeGreaterThan(0);
        for (const resource of list(s.Resource)) expect(JSON.stringify(resource)).toContain('/dashboards/');
      }
      for (const never of ['chime:CreateChannel', 'chime:CreateChannelMembership', 'chime:CreateAppInstanceUser', 'chime:RedactChannelMessage']) {
        expect(actionsOf(bounded)).not.toContain(never);
      }
    }
  });

  it('a classification role\'s boundary posts in a channel only by its classification tag', () => {
    const basic = rolesMatching(basicStack, /^ExchangeRole/)[0];
    const gated = boundaryStatements(basicStack, basic.boundary!)
      .filter((s) => s.Effect === 'Allow' && list(s.Action).includes('chime:SendChannelMessage')
        && list(s.Resource as string | string[]).some((x) => JSON.stringify(x).includes('/channel/*')));
    expect(gated.length).toBeGreaterThan(0);
    for (const s of gated) expect(JSON.stringify(s.Condition)).toContain('aws:ResourceTag/classification');
  });
});

describe('the admin exchange\'s roles', () => {
  const byId = (re: RegExp) => rolesMatching(adminServices, re)[0];

  it('the admin plane is bounded by its own statements, and its archive routes', () => {
    const plane = byId(/^ExchangeRoleAdminPlane/);
    expect(plane.boundary).toMatch(/^ExchangeRoleAdminPlaneBoundary/);
    const bounded = boundaryStatements(adminServices, plane.boundary!);
    const archive = bounded.filter((s) => list(s.Action).includes('execute-api:Invoke'));
    expect(archive).toHaveLength(1);
    expect(bounded.filter((s) => !archive.includes(s)).map(shape).sort())
      .toEqual(identityStatements(adminServices, plane.id).map(shape).sort());
    expect(actionsOf(bounded)).not.toContain('chime:CreateAppInstanceUser');
  });

  // THE ARCHIVE PLANE NAMES THIS INSTANCE'S ADMIN API BY ITS ID. With a second instance in the same account, a
  // grant or a session policy naming any API id would reach that instance's admin routes too.
  it('the admin plane\'s grant names this instance\'s admin API by id, never any API', () => {
    const apiIds = Object.keys(adminApi.findResources('AWS::ApiGatewayV2::Api'));
    expect(apiIds).toHaveLength(1);
    const grants = (Object.entries(adminApi.findResources('AWS::IAM::ManagedPolicy')) as Array<[string, any]>)
      .filter(([id]) => id.startsWith('AdminPlaneGrant'));
    expect(grants).toHaveLength(1);
    const resources = grants[0][1].Properties.PolicyDocument.Statement.flatMap((s: Statement) => list(s.Resource as unknown[]));
    expect(resources.length).toBe(6);
    for (const r of resources) {
      const json = JSON.stringify(r);
      expect(json).toContain(`{"Ref":"${apiIds[0]}"}`);
      expect(json).not.toMatch(/execute-api:[^"]*:\*\//);
    }
    // And the role holds no execute-api grant of its own that could name another API.
    const plane = byId(/^ExchangeRoleAdminPlane/);
    expect(actionsOf(identityStatements(adminServices, plane.id))).not.toContain('execute-api:Invoke');
    expect(plane.role.Properties.RoleName).toMatch(/-admin-plane$/);
  });

  it('the exchange\'s archive templates take the API id per vend, never a wildcard', () => {
    const fns = Object.values(adminServices.findResources('AWS::Lambda::Function')) as any[];
    const env = fns.map((f) => f.Properties.Environment?.Variables ?? {}).find((v) => v.EXCHANGE_EXECUTE_API_MESSAGES_ARN);
    const templates = Object.entries(env).filter(([k]) => k.startsWith('EXCHANGE_EXECUTE_API_'));
    expect(templates.length).toBe(6);
    for (const [, value] of templates) {
      const json = JSON.stringify(value);
      expect(json).toContain(':{apiId}/*/');
      expect(json).not.toMatch(/:\*\/\*\//);
    }
  });

  it('both console roles share one boundary: an admin route and following console events, and nothing else', () => {
    const consoles = [byId(/^AdminConsoleRole/), byId(/^TeamConsoleRole/)];
    expect(new Set(consoles.map((r) => r.boundary))).toEqual(new Set([expect.stringMatching(/^ConsoleRoleBoundary/)]));
    const bounded = boundaryStatements(adminServices, consoles[0].boundary!);
    expect(actionsOf(bounded)).toEqual(['appsync:EventConnect', 'appsync:EventSubscribe', 'execute-api:Invoke']);
    // EVERY GRANT ON A CONSOLE ROLE FITS ITS BOUNDARY: a grant outside it is refused at runtime however the role reads,
    // which is how a subscribe grant once deployed and was refused. Publish stays out of both.
    for (const role of consoles) {
      const granted = actionsOf(identityStatements(adminServices, role.id));
      expect({ role: role.id, outside: granted.filter((a) => !actionsOf(bounded).includes(a)) }).toEqual({ role: role.id, outside: [] });
      expect(granted).not.toContain('appsync:EventPublish');
    }
    // What AdminApi grants each console role stays inside it.
    const grants = (Object.values(adminApi.findResources('AWS::IAM::ManagedPolicy')) as any[])
      .filter((p) => JSON.stringify(p.Properties.Roles ?? []).match(/ConsoleRole/))
      .flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(grants.length).toBeGreaterThan(0);
    expect(actionsOf(grants)).toEqual(['execute-api:Invoke']);
  });

  it('the team attachment read reaches assistant deliverables alone', () => {
    const team = byId(/^TeamAttachmentRole/);
    const bounded = boundaryStatements(adminServices, team.boundary!);
    expect(actionsOf(bounded)).toEqual(['s3:GetObject']);
    expect(JSON.stringify(bounded)).toContain('/generated-docs/*');
    expect(JSON.stringify(bounded)).not.toContain('/attachments/*');
  });
});

describe('the edge authorizer', () => {
  for (const [plane, t] of [['person', personApi], ['admin', adminApi]] as const) {
    it(`(${plane}) reads Identities and never writes them, whatever is attached to it`, () => {
      const roles = rolesMatching(t, /EdgeAuthorizerFnServiceRole/);
      expect(roles).toHaveLength(1);
      const bounded = boundaryStatements(t, roles[0].boundary!);
      const allowed = actionsOf(bounded);
      for (const a of allowed) expect(['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents', 'dynamodb:GetItem', 'dynamodb:Query', 'chime:DescribeAppInstanceUser', 'kms:GetPublicKey', 'dynamodb:PutItem']).toContain(a);
      const onIdentities = bounded.filter((s) => JSON.stringify(s.Resource).includes('IdentitiesTable'));
      expect(actionsOf(onIdentities)).toEqual(['dynamodb:GetItem', 'dynamodb:Query']);
      // The one write: an assertion's jti, on the person plane where a host-assertion issuer is declared.
      const writes = bounded.filter((s) => list(s.Action).includes('dynamodb:PutItem'));
      if (plane === 'person') {
        expect(writes).toHaveLength(1);
        expect(JSON.stringify(writes[0].Resource)).toContain('TokensTable');
        expect(writes[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['assertion-jti#*'] } });
      } else {
        expect(writes).toHaveLength(0);
      }
    });
  }
});

describe('the connector runtime', () => {
  const roles = rolesMatching(connectors, /^Connector(EventReceiver|GrantRoutes|GrantRevoker)Role/);

  it('all three roles carry the one runtime boundary', () => {
    expect(roles).toHaveLength(3);
    expect(new Set(roles.map((r) => r.boundary))).toEqual(new Set([expect.stringMatching(/^ConnectorRuntimeBoundary/)]));
  });

  it('no Amazon Chime SDK action but DescribeAppInstanceUser; no secret but its own connectors\'; no Identities write', () => {
    const bounded = boundaryStatements(connectors, roles[0].boundary!);
    expect(actionsOf(bounded).filter((a) => a.startsWith('chime:'))).toEqual(['chime:DescribeAppInstanceUser']);
    expect(actionsOf(bounded).some((a) => a.includes('*') && !a.startsWith('kms:GenerateDataKey'))).toBe(false);
    const secretDeny = bounded.find((s) => s.Effect === 'Deny' && list(s.Action).includes('secretsmanager:GetSecretValue'))!;
    expect(JSON.stringify(secretDeny.NotResource)).toContain('/connector/*');
    const identitiesDeny = bounded.find((s) => s.Effect === 'Deny' && list(s.Action).includes('dynamodb:PutItem'))!;
    expect(JSON.stringify(identitiesDeny.Resource)).toContain('IdentitiesTable');
    expect(list(identitiesDeny.Action).sort()).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
  });

  it('every action a runtime role is granted is inside the boundary', () => {
    const allowed = new Set(actionsOf(boundaryStatements(connectors, roles[0].boundary!)));
    const covers = (a: string) => allowed.has(a) || [...allowed].some((c) => c.endsWith('*') && a.startsWith(c.slice(0, -1)));
    for (const r of roles) {
      for (const a of actionsOf(identityStatements(connectors, r.id))) expect([r.id, a, covers(a)]).toEqual([r.id, a, true]);
    }
  });

  describe('the vendor-account link role, on a person\'s request path', () => {
    const [link] = rolesMatching(identity, /^VendorAccountLinkRole/);

    it('carries its own boundary', () => {
      expect(link?.boundary).toMatch(/^VendorAccountLinkBoundary/);
    });

    it('no Amazon Chime SDK, KMS, Lambda or EventBridge action; no secret but its connectors\'; no write to a sign-in row or a marker', () => {
      const bounded = boundaryStatements(identity, link.boundary!);
      const allowedActions = actionsOf(bounded.filter((s) => s.Effect !== 'Deny'));
      expect(allowedActions.filter((a) => /^(chime|kms|lambda|events):/.test(a) || a.includes('*'))).toEqual([]);
      const secretDeny = bounded.find((s) => s.Effect === 'Deny' && list(s.Action).includes('secretsmanager:GetSecretValue'))!;
      expect(JSON.stringify(secretDeny.NotResource)).toContain('/connector/pagerduty/oauth-client');
      const signIns = bounded.find((s) => s.Effect === 'Deny' && JSON.stringify(s).includes('ForAnyValue:StringLike'))!;
      expect(JSON.stringify(signIns.Resource)).toContain('IdentitiesTable');
      expect(JSON.stringify(signIns)).toContain('"deployment|*"');
      expect(JSON.stringify(signIns)).toContain('"revoked#*"');
      expect(bounded.some((s) => s.Effect === 'Deny' && JSON.stringify(s).includes('"Null"'))).toBe(true);
    });

    it('every action it is granted is inside its boundary', () => {
      const allowed = new Set(actionsOf(boundaryStatements(identity, link.boundary!).filter((s) => s.Effect !== 'Deny')));
      for (const a of actionsOf(identityStatements(identity, link.id))) expect([a, allowed.has(a)]).toEqual([a, true]);
    });
  });
});

describe('the router, which every turn enters through', () => {
  const [router] = rolesMatching(basicStack, /^AgentHandlerRole[0-9A-F]{8}$/);

  it('carries its own boundary', () => {
    expect(router?.boundary).toMatch(/^RouterBoundary/);
  });

  it('no IAM write, no assumed role, no person as a bearer, and no function but its declared targets', () => {
    const bounded = boundaryStatements(basicStack, router.boundary!);
    const denied = (sid: string) => bounded.find((st) => st.Effect === 'Deny' && st.Sid === sid);
    expect(list(denied('NoIam')!.Action)).toEqual(['iam:*']);
    expect(list(denied('NoAssume')!.Action)).toEqual(['sts:*']);
    expect(JSON.stringify(denied('NoPersonBearer')!.NotResource)).not.toMatch(/\/user\/\*/);
    expect(denied('DeclaredTargetsOnly')!.NotResource).toBeDefined();
    expect(actionsOf(bounded).filter((a) => a.endsWith(':*') || a === '*')).toEqual([]);
  });

  it('every action it is granted is inside its boundary', () => {
    const allowed = actionsOf(boundaryStatements(basicStack, router.boundary!));
    for (const a of actionsOf(identityStatements(basicStack, router.id)).filter((x) => !x.startsWith('logs:'))) expect([a, allowed.includes(a)]).toEqual([a, true]);
  });
});

/**
 * NO ROLE BEARS ANY PERSON (tenet D1): a credential acts as one person only where its session names that person. The
 * membership-bounded `restricted` role, which could bear any AppInstanceUser and send wherever that user was a member, is
 * gone; no vend role exists for a token that is not a classification or the admin plane. No role of the app holds an Amazon
 * Chime SDK bearer grant, read or write, on every user (`<app instance>/user/*`, a user wildcard, `<app instance>/*`, or `*`):
 * a person's bearer is pinned by a `${aws:PrincipalTag/...}` variable, and a service reads and acts as its own identity by
 * its exact ARN (the service admin, the relay, an assistant's bot).
 *
 * THE APP IS THE ONE `bin/backend.ts` BUILDS, with every built capability declared and a connector of each kind, so a stack
 * a capability adds is covered without being named here. The grants counted are a role's own: inline, attached and managed
 * policies naming it. A permissions boundary and a session policy only narrow, so neither is a grant.
 */
describe('no role bears any person', () => {
  /**
   * AN ACTION TAKEN AS A BEARER: a channel's messages, memberships, moderators and bans, a channel itself, and a messaging
   * session (`Connect`), named or by a wildcard that reaches them. A channel flow's own definition and an app instance's users
   * and admins are managed as resources, not borne, and are left to the app instance's provider.
   */
  const bearerAction = (a: string): boolean => a === '*' || a === 'chime:*' || a === 'chime:Connect' || /^chime:[A-Za-z*]*Channel(?!Flow)/.test(a);
  /** A resource that reaches more than one user of an app instance as a bearer: a user wildcard, the app instance's every resource, or `*`. */
  const everyUser = (resource: unknown): boolean => {
    const json = JSON.stringify(resource);
    return resource === '*'
      || /\/user\/[^"]*\*/.test(json)
      || /app-instance\/[^/"]*\/\*"?$/.test(String(resource))
      || /"\/\*"\]\]\}$/.test(json);
  };
  const pinned = (resource: unknown): boolean => JSON.stringify(resource).includes('${aws:PrincipalTag/');
  const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: 'standard' } };
  const c7 = CONFIGURATIONS.find((c) => c.id === 'C7')!;
  const everything: Configuration = {
    ...c7, id: 'every-capability-no-bearer', capabilities: [...new Set([...c7.capabilities, 'meetings'])],
    connectors: [...(c7.connectors ?? []), TWILIO],
  };
  let templates: Array<[string, Template]> = [];
  beforeAll(() => { templates = Object.entries(synthesize(everything, 'aurora').templates).map(([n, raw]) => [n, Template.fromJSON(raw as never)]); }, SYNTH_TIMEOUT_MS);

  /** Each statement a role holds, with the role's logical id. */
  const grants = (t: Template): Array<[string, Statement]> => {
    const roles = t.findResources('AWS::IAM::Role') as Record<string, any>;
    const out: Array<[string, Statement]> = [];
    for (const [id, r] of Object.entries(roles)) {
      for (const p of r.Properties.Policies ?? []) for (const st of list(p.PolicyDocument.Statement)) out.push([id, st as Statement]);
    }
    for (const type of ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy']) {
      for (const [pid, p] of Object.entries(t.findResources(type)) as Array<[string, any]>) {
        const named = (p.Properties.Roles ?? []).map((x: any) => x.Ref).filter(Boolean);
        const attachedBy = Object.entries(roles).filter(([, r]) => (r.Properties.ManagedPolicyArns ?? []).some((a: any) => a?.Ref === pid)).map(([id]) => id);
        for (const id of [...named, ...attachedBy]) for (const st of list(p.Properties.PolicyDocument.Statement)) out.push([id, st as Statement]);
      }
    }
    return out;
  };
  const strip = (id: string) => id.replace(/[0-9A-F]{8}$/, '');

  it('the app covers every stack that holds an Amazon Chime SDK channel grant', () => {
    const names = templates.map(([n]) => n);
    for (const s of ['Identity', 'Conversations', 'ChannelFlow', 'Archive', 'Notifications', 'PostProcessing', 'Battle', 'Meetings', 'Connectors', 'AdminServices']) {
      expect(names).toContain(s);
    }
  });

  it('no vend role exists but a classification\'s and the admin plane\'s: the `restricted` role is gone', () => {
    for (const [name, t] of templates) {
      const vend = (Object.values(t.findResources('AWS::IAM::Role')) as any[]).map((r) => JSON.stringify(r.Properties.RoleName ?? ''));
      expect([name, vend.filter((n) => /exchange-restricted/.test(n))]).toEqual([name, []]);
    }
    expect(JSON.stringify(identity.toJSON())).not.toMatch(/ExchangeRoleRestricted|exchange-restricted/);
  });

  it('DENY: no role holds a bearer grant, read or write, on every user; a user resource is pinned or names one identity', () => {
    let checked = 0;
    const found: string[] = [];
    for (const [name, t] of templates) {
      for (const [roleId, s] of grants(t)) {
        if (s.Effect !== 'Allow') continue;
        const bearer = list(s.Action).filter(bearerAction);
        if (bearer.length === 0) continue;
        checked++;
        if (!list(s.Resource).some((r) => everyUser(r) && !pinned(r))) continue;
        for (const a of bearer) found.push(`${name} ${strip(roleId)} ${a}`);
      }
    }
    expect(checked).toBeGreaterThan(50);
    expect([...new Set(found)].sort()).toEqual([]);
  });

  it('the scan sees a user wildcard in each form it is written in', () => {
    expect(everyUser('*')).toBe(true);
    expect(everyUser('arn:aws:chime:us-east-1:1:app-instance/x/user/*')).toBe(true);
    expect(everyUser('arn:aws:chime:us-east-1:1:app-instance/x/*')).toBe(true);
    expect(everyUser({ 'Fn::Join': ['', [{ Ref: 'AppInstance' }, '/user/*']] })).toBe(true);
    expect(everyUser({ 'Fn::Join': ['', [{ Ref: 'AppInstance' }, '/*']] })).toBe(true);
    expect(everyUser({ 'Fn::Join': ['', [{ Ref: 'AppInstance' }, '/user/agent-echelon-admin']] })).toBe(false);
    expect(everyUser({ 'Fn::Join': ['', [{ Ref: 'AppInstance' }, '/channel/*']] })).toBe(false);
    expect(pinned({ 'Fn::Join': ['', [{ Ref: 'AppInstance' }, '/user/${aws:PrincipalTag/person}']] })).toBe(true);
  });
});
