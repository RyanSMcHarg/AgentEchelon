/**
 * THE DEPLOYMENT'S OWN APP MAKES ITS PEOPLE KNOWN THROUGH ITS OWN PROVISIONER ALONE (DESIGN-EVENT-TARGETS section 14.5), IAM's half.
 *
 * With an app connector that declares `createsPeople`:
 *
 *  - an `apps` subject provisioner is built, which may write `Identities` only under its connector's issuer's keys and only the
 *    attributes an early row carries, and may create an AppInstanceUser, never the service admin;
 *  - the connector receiver may invoke it, and is told the issuer it serves;
 *  - the credential exchange may clear the first-sign-in marker on that issuer's keys, and change nothing else with it;
 *  - the app's bus admits each declared principal and no other.
 *
 * Without the declaration, none of it is built. The handler's half is `a-person-the-app-makes-known-is-new-until-their-first-sign-in`.
 */
import * as cdk from 'aws-cdk-lib';
import * as cxapi from 'aws-cdk-lib/cx-api';
import { Template } from 'aws-cdk-lib/assertions';
import { MessagingStack } from '../lib/stacks/messaging-stack';
import { IdentityStack } from '../lib/stacks/identity-stack';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';
import { EARLY_ROW_ATTRIBUTES, provisionerIssuers } from '../lib/constructs/subject-provisioner';
import { issuersOf } from '../lib/constructs/trusted-issuers';
import { connectorsOf } from '../lib/constructs/connectors';

const env = { account: '111122223333', region: 'us-east-1' };
const DEPLOYMENT = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true };
const SITE = { id: 'site-pool', kind: 'cognito-pool', pool: 'us-east-1_site', audience: ['siteclient'], clearance: { fixed: ['basic'], classifications: ['basic'] } };
const PRINCIPALS = ['arn:aws:iam::111122223333:role/site-signin', 'arn:aws:iam::111122223333:role/site-join'];
const app = (over: Record<string, unknown> = {}) => ({
  id: 'site', vendor: 'app', subscribes: ['account-created', 'join-answered'], classification: 'basic', personIssuer: 'site-pool',
  eventSource: 'ae.app.site', appPrincipal: PRINCIPALS, createsPeople: true, ...over,
});

type Statement = { Effect?: string; Action: unknown; Resource: unknown; Condition?: Record<string, Record<string, unknown>>; Sid?: string; Principal?: unknown };
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);

function synth(connectors: unknown[]) {
  const a = new cdk.App({ context: { issuers: [DEPLOYMENT, SITE], connectors, capabilities: ['chat', 'admin', 'connectors'], [cxapi.BUNDLING_STACKS]: [] } });
  const messaging = new MessagingStack(a, 'Messaging', { env, appInstanceName: 'test' });
  const identity = new IdentityStack(a, 'Identity', {
    env, appInstanceArn: messaging.appInstanceArn,
    subjectProvisioners: provisionerIssuers(issuersOf(messaging), connectorsOf(messaging), new Set(['chat', 'admin', 'connectors'])),
  });
  const connectorsStack = new ConnectorsStack(a, 'Connectors', {
    env, appInstanceArn: messaging.appInstanceArn, selfPoolId: identity.selfPoolId,
    identities: { tableName: identity.identitiesTable.tableName, tableArn: identity.identitiesTable.tableArn },
    offboardingRoleArn: identity.offboardingRoleArn, subjectProvisioner: identity.subjectProvisioners.connectors,
    appsProvisioner: identity.subjectProvisioners.apps,
  });
  return { identity: Template.fromStack(identity), connectors: Template.fromStack(connectorsStack) };
}

function grantsOf(t: Template): Array<[string, Statement]> {
  const out: Array<[string, Statement]> = [];
  for (const [id, p] of Object.entries(t.findResources('AWS::IAM::Policy')) as Array<[string, any]>) {
    const owners = (p.Properties.Roles || []).map((r: any) => JSON.stringify(r));
    for (const st of p.Properties.PolicyDocument.Statement) out.push([owners.join(',') || id, st]);
  }
  for (const [id, role] of Object.entries(t.findResources('AWS::IAM::Role')) as Array<[string, any]>) {
    for (const pol of role.Properties.Policies || []) for (const st of pol.PolicyDocument.Statement) out.push([id, st]);
  }
  return out;
}
const provisioners = (t: Template) => Object.values(t.findResources('AWS::Lambda::Function'))
  .filter((f: any) => f.Properties.Environment?.Variables?.PROVISION_CALLER) as any[];

describe('with an app connector that creates its people', () => {
  const t = synth([app()]);

  it('builds an apps provisioner for its issuer alone', () => {
    const apps = provisioners(t.identity).filter((f) => f.Properties.Environment.Variables.PROVISION_CALLER === 'apps');
    expect(apps).toHaveLength(1);
    expect(JSON.parse(apps[0].Properties.Environment.Variables.PROVISION_ISSUERS)).toEqual(['site-pool']);
  });

  it('holds that provisioner to its issuer\'s keys and an early row\'s attributes, and to creating people other than the service admin', () => {
    const role = grantsOf(t.identity).filter(([owner]) => /SubjectProvisionerApps/.test(owner));
    const puts = role.filter(([, st]) => list(st.Action).includes('dynamodb:PutItem') && JSON.stringify(st.Resource).includes('IdentitiesTable'));
    expect(puts).toHaveLength(1);
    expect(puts[0][1].Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['site-pool|*']);
    expect(puts[0][1].Condition!['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual([...EARLY_ROW_ATTRIBUTES]);
    expect(role.some(([, st]) => list(st.Action).some((a) => /UpdateItem|DeleteItem/.test(String(a))))).toBe(false);
    const create = role.filter(([, st]) => list(st.Action).includes('chime:CreateAppInstanceUser'));
    expect(create.map(([, st]) => st.Effect ?? 'Allow').sort()).toEqual(['Allow', 'Deny']);
    expect(JSON.stringify(create.find(([, st]) => st.Effect === 'Deny')![1].Resource)).toMatch(/user\/service-admin|ServiceAdmin|admin/i);
  });

  it('lets the receiver invoke it, and tells the receiver the issuer it serves', () => {
    const invokes = grantsOf(t.connectors).filter(([owner, st]) => /ConnectorEventReceiver/.test(owner) && list(st.Action).includes('lambda:InvokeFunction'));
    expect(invokes.some(([, st]) => /SubjectProvisionerApps/.test(JSON.stringify(st.Resource)))).toBe(true);
    const fn = Object.values(t.connectors.findResources('AWS::Lambda::Function')).find((f: any) => f.Properties.Environment?.Variables?.REPLAY_TABLE) as any;
    expect(JSON.parse(fn.Properties.Environment.Variables.APP_PERSON_NAMESPACES)).toEqual(['site-pool']);
    expect(fn.Properties.Environment.Variables.APP_PERSON_FUNCTION_NAME).toBeDefined();
  });

  it('lets the exchange clear the first-sign-in marker on that issuer\'s keys, and nothing else with that grant', () => {
    const marker = grantsOf(t.identity).filter(([, st]) => st.Sid === 'ClearTheFirstSignInMarkerOnly');
    expect(marker).toHaveLength(1);
    expect(list(marker[0][1].Action)).toEqual(['dynamodb:UpdateItem']);
    expect(marker[0][1].Condition!['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['site-pool|*']);
    expect(marker[0][1].Condition!['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['issuerSubject', 'awaitingFirstSignIn']);
  });

  it('admits each declared principal to the app\'s bus, and denies every other', () => {
    const policies = Object.values(t.connectors.findResources('AWS::Events::EventBusPolicy')) as any[];
    const statements = policies.map((p) => p.Properties.Statement ?? p.Properties.Policy?.Statement).flat().filter(Boolean);
    const allow = statements.find((s: any) => s.Sid === 'cdk-TheAppPutsItsOwnSource');
    expect(list(allow.Principal.AWS).sort()).toEqual([...PRINCIPALS].sort());
    const deny = statements.find((s: any) => s.Sid === 'cdk-NoOtherPrincipalPuts');
    expect(list(deny.Condition.ArnNotEquals['aws:PrincipalArn']).sort()).toEqual([...PRINCIPALS].sort());
  });
});

describe('without the declaration', () => {
  const t = synth([app({ createsPeople: undefined })]);

  it('builds no apps provisioner, no receiver invoke of one and no marker grant', () => {
    expect(provisioners(t.identity).filter((f) => f.Properties.Environment.Variables.PROVISION_CALLER === 'apps')).toEqual([]);
    expect(grantsOf(t.identity).filter(([, st]) => st.Sid === 'ClearTheFirstSignInMarkerOnly')).toEqual([]);
    const fn = Object.values(t.connectors.findResources('AWS::Lambda::Function')).find((f: any) => f.Properties.Environment?.Variables?.REPLAY_TABLE) as any;
    expect(fn.Properties.Environment.Variables.APP_PERSON_FUNCTION_NAME).toBeUndefined();
  });
});

describe('the declaration', () => {
  const refused = (connectors: unknown[], why: RegExp) => expect(() => synth(connectors)).toThrow(why);

  it('makes people known only for an app connector that subscribes, in an issuer it names', () => {
    refused([app({ personIssuer: undefined })], /createsPeople needs a personIssuer/);
    refused([app({ createsPeople: 'yes' })], /createsPeople is true or false/);
    refused([{ id: 'pd', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'basic', eventSource: 'aws.partner/pagerduty.com/example-oncall', createsPeople: true }],
      /createsPeople is read only for an app connector that subscribes to events/);
  });

  it('admits at most five principals to the app bus, each once', () => {
    refused([app({ appPrincipal: [] })], /names appPrincipal/);
    refused([app({ appPrincipal: Array.from({ length: 6 }, (_, i) => `arn:aws:iam::111122223333:role/r${i}`) })], /names appPrincipal/);
    refused([app({ appPrincipal: [PRINCIPALS[0], PRINCIPALS[0]] })], /appPrincipal names a principal twice/);
    refused([app({ appPrincipal: ['arn:aws:iam::111122223333:role/*'] })], /names appPrincipal/);
  });
});
