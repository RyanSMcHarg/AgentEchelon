/**
 * THE IDENTITY PROVIDER'S ACCOUNT LINKER HOLDS ONLY ITS DECLARED REACH (SPEC-CONNECTORS, "Linking from the identity provider's
 * assignment", controls I1, I4, I6, I7; tenets P4, D10).
 *
 * Synthesized from the Identity stack:
 *  - nothing of it exists where no issuer's provisioning names a declared connector, an issuer declaring it alone included;
 *  - its role's exact grants: the provisioning issuers' rows and its connectors' rows and markers read; its connectors' rows put and
 *    deleted alone; a person's rows by `byPerson` and its connectors' rows by `byIssuer` (its connectors' namespaces as the leading
 *    key) read the keys and person alone, every key of the table and the index named, and no Scan; its access records; its issuers' API client
 *    secrets alone; `ae.alert` alone; and, only where a slack connector is provisioned, the unlinked account's removal;
 *  - its boundary's exact statements: every `Identities` write to a sign-in's row, a marker or no key denied, no update, no Scan of the
 *    table or an index, a `byIssuer` query of another namespace or of no key denied, every secret
 *    but its issuers' API clients denied, every event source but `ae.alert` denied;
 *  - one rule per issuer on that issuer's partner event bus with the declared pattern, the function's resource policy for that rule
 *    alone, retries, a dead-letter queue and its alarm told to the admins, one invocation at a time and a fixed name.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { IdentityStack } from '../lib/stacks/identity-stack';
import { IdpAccountLinker } from '../lib/constructs/idp-account-linker';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { runtimeIdpProvisioning, idpProvisioningEventPattern } from '../lib/config/idp-provisioning';
import type { RuntimeConnector } from '../lib/config/connectors';
import { readFileSync } from 'fs';
import { join } from 'path';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const SOURCE = 'aws.partner/okta.com/example/ae-account-provisioning';
const PD_APP = '0oaPAGERDUTY00000001';
const SLACK_APP = '0oaSLACK00000000001';
const OKTA = {
  id: 'okta', kind: 'oidc', issuer: 'https://example.okta.com/oauth2/default',
  discoveryUrl: 'https://example.okta.com/oauth2/default/.well-known/openid-configuration', audience: 'spa-client', directory: 'claims',
  clearance: { groups: { map: { 'AE-Premium': 'premium' } }, classifications: ['premium'] },
  accountProvisioning: { adapter: 'okta', eventSource: SOURCE, apiOrigin: 'https://example.okta.com' },
};
const DEPLOYMENT = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true }, admin: true };
const PD: RuntimeConnector = { id: 'pagerduty', vendor: 'pagerduty', capabilities: [], subscribes: [], namespace: 'pagerduty', provisionedBy: { issuer: 'okta', app: PD_APP } };
const SLACK: RuntimeConnector = {
  id: 'slack', vendor: 'slack', capabilities: [], subscribes: [], namespace: 'slack',
  slack: { classification: 'premium', teamIds: ['T0WORK'], appIds: ['A0OPS'] }, provisionedBy: { issuer: 'okta', app: SLACK_APP, teamId: 'T0WORK' },
};

type Res = Record<string, { Type: string; Properties: any }>;
function synth(connectors: RuntimeConnector[] | null) {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], issuers: [DEPLOYMENT, OKTA] } });
  const stack = new IdentityStack(app, 'Identity', {
    env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP,
    ...(connectors ? { idpProvisioning: { provisioning: runtimeIdpProvisioning([OKTA as never], connectors), connectors } } : {}),
  });
  return Template.fromStack(stack).toJSON().Resources as Res;
}
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown; Condition?: any };
const actions = (s: Statement) => [s.Action].flat();
const linkerOf = (res: Res) => {
  const roleId = Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith('IdpAccountLinkerRole'));
  if (!roleId) return null;
  const inline = (res[roleId].Properties.Policies as any[]).flatMap((p) => p.PolicyDocument.Statement) as Statement[];
  const attached = Object.values(res).filter((r) => r.Type === 'AWS::IAM::Policy' && (r.Properties.Roles ?? []).some((x: any) => x?.Ref === roleId)).flatMap((r) => r.Properties.PolicyDocument.Statement) as Statement[];
  const boundaryId = res[roleId].Properties.PermissionsBoundary.Ref as string;
  return { roleId, inline, attached, boundary: res[boundaryId].Properties.PolicyDocument.Statement as Statement[] };
};
const text = (v: unknown) => JSON.stringify(v);

describe('the linker exists only where an issuer\'s provisioning names a declared connector (tenet D10)', () => {
  it('DENY: with no provisioned connector, an issuer declaring accountProvisioning builds nothing', () => {
    const res = synth(null);
    expect(linkerOf(res)).toBeNull();
    expect(Object.keys(res).filter((id) => id.startsWith('IdpAccountLinker'))).toEqual([]);
    expect(text(res)).not.toContain(SOURCE);
  });
});

describe('the linker\'s role holds its declared reach alone', () => {
  const res = synth([PD]);
  const linker = linkerOf(res)!;
  const sid = (s: string) => linker.inline.find((x) => x.Sid === s)!;

  it('its inline grants, exactly', () => {
    expect(linker.inline.map((s) => s.Sid)).toEqual([
      'ReadTheIssuersRowsAndTheConnectorsRows', 'WriteAProvisionedConnectorsRowAlone', 'ReadAPersonsRowsKeyAndPersonAlone',
      'ReadAProvisionedConnectorsRowsKeyAndPersonAlone', 'RecordEveryLinkUnlinkAndConflict', 'ItsIssuersApiClientsAlone',
    ]);
    expect(actions(sid('ReadTheIssuersRowsAndTheConnectorsRows'))).toEqual(['dynamodb:GetItem']);
    expect(sid('ReadTheIssuersRowsAndTheConnectorsRows').Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['okta|*', 'pagerduty|*', 'revoked#pagerduty#*'] } });
    expect(actions(sid('WriteAProvisionedConnectorsRowAlone')).sort()).toEqual(['dynamodb:DeleteItem', 'dynamodb:PutItem']);
    expect(sid('WriteAProvisionedConnectorsRowAlone').Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['pagerduty|*'] }, Null: { 'dynamodb:LeadingKeys': 'false' } });
    expect(actions(sid('ReadAPersonsRowsKeyAndPersonAlone'))).toEqual(['dynamodb:Query']);
    expect(text(sid('ReadAPersonsRowsKeyAndPersonAlone').Resource)).toMatch(/\/index\/byPerson"\]\]\}$/);
    expect(sid('ReadAPersonsRowsKeyAndPersonAlone').Condition).toEqual({
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' }, 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['issuerSubject', 'personArn'] },
    });
    // A PROVISIONED CONNECTOR'S ROWS: by `byIssuer`, its own namespace the leading key, the key and person alone.
    expect(actions(sid('ReadAProvisionedConnectorsRowsKeyAndPersonAlone'))).toEqual(['dynamodb:Query']);
    expect(text(sid('ReadAProvisionedConnectorsRowsKeyAndPersonAlone').Resource)).toMatch(/\/index\/byIssuer"\]\]\}$/);
    expect(sid('ReadAProvisionedConnectorsRowsKeyAndPersonAlone').Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': ['pagerduty'], 'dynamodb:Attributes': ['issuerSubject', 'issuer', 'personArn'] },
      StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' }, Null: { 'dynamodb:LeadingKeys': 'false' },
    });
    // A QUERY'S `dynamodb:Attributes` NAMES EVERY KEY OF THE TABLE AND OF THE INDEX IT READS, or AWS denies the Query whole.
    const keysOf: Record<string, string[]> = { byPerson: ['issuerSubject', 'personArn'], byIssuer: ['issuerSubject', 'issuer'] };
    for (const q of linker.inline.filter((x) => x.Effect === 'Allow' && actions(x).includes('dynamodb:Query'))) {
      const index = /\/index\/(\w+)"/.exec(text(q.Resource))![1];
      expect(q.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(expect.arrayContaining(keysOf[index]));
    }
    // DENY: NO SCAN, of the table or any index, granted anywhere.
    expect([...linker.inline, ...linker.attached].filter((s) => s.Effect === 'Allow').flatMap(actions)).not.toContain('dynamodb:Scan');
    expect(actions(sid('RecordEveryLinkUnlinkAndConflict'))).toEqual(['dynamodb:PutItem']);
    expect(text(sid('ItsIssuersApiClientsAlone').Resource)).toContain(':secret:agent-echelon/idp/okta/api-client-??????');
    // ITS OWN TWO NOTICES AND NO OTHER, through the one helper every raiser's grant comes from: the admin notice bus, `ae.alert`
    // and the two detail types pinned (DESIGN-EVENT-TARGETS 13.2).
    const raise = [...linker.inline, ...linker.attached].filter((s) => s.Sid === 'RaiseAdminNotice');
    expect(raise).toHaveLength(1);
    expect(text(raise[0].Resource)).toContain(':event-bus/agent-echelon-admin-notices');
    expect(raise[0].Condition).toEqual({
      StringEquals: { 'events:source': ['ae.alert'], 'events:detail-type': ['idp-answer-unclear', 'idp-link-conflict'] },
    });
  });

  it('DENY: no Amazon Chime SDK, KMS, Lambda or IAM action, no update and no write of any other key family', () => {
    const all = [...linker.inline, ...linker.attached].filter((s) => s.Effect === 'Allow');
    // THE MAIL HAND-OFF IS NOTIFICATIONS' OWN POLICY, attached from that stack: none here.
    expect(all.flatMap(actions).filter((a) => /^(chime|kms|lambda|iam|sts|s3|ssm):/.test(a))).toEqual([]);
    expect(all.flatMap(actions)).not.toContain('dynamodb:UpdateItem');
    expect(text(all)).not.toMatch(/"(deployment|okta)\|\*"[^\]]*\][^}]*"dynamodb:(PutItem|DeleteItem)"/);
    const writes = all.filter((s) => actions(s).some((a) => /Put|Delete/.test(a)) && text(s.Resource).includes('IdentitiesTable'));
    expect(writes.map((s) => s.Sid)).toEqual(['WriteAProvisionedConnectorsRowAlone']);
  });

  it('its boundary, exactly', () => {
    const b = (s: string) => linker.boundary.find((x) => x.Sid === s)!;
    expect(linker.boundary.map((s) => s.Sid)).toEqual([
      'BoundaryItsOwnLogs', 'BoundaryTheServicesTheLinkerUses', 'BoundaryTheMailHandOff', 'BoundaryOnlyItsIssuersApiClients', 'BoundaryNeverWritesASignIn',
      'BoundaryNoIdentitiesWriteWithoutAKey', 'BoundaryNeverUpdatesIdentities', 'BoundaryNeverScansIdentities', 'BoundaryOnlyItsConnectorsNamespaces',
      'BoundaryNoNamespaceQueryWithoutAKey', 'BoundaryOnlyTheAdminNotice',
    ]);
    expect(actions(b('BoundaryTheServicesTheLinkerUses'))).not.toContain('dynamodb:Scan');
    // ITS SERVICES IN THIS ACCOUNT AND REGION ALONE, and its one invoke a statement of its own.
    expect(text(b('BoundaryTheServicesTheLinkerUses').Resource)).not.toMatch(/"\*"/);
    expect(b('BoundaryTheMailHandOff')).toMatchObject({ Action: 'lambda:InvokeFunction' });
    expect(b('BoundaryNeverScansIdentities')).toMatchObject({ Effect: 'Deny', Action: 'dynamodb:Scan' });
    expect(text(b('BoundaryNeverScansIdentities').Resource)).toContain('/index/*');
    expect(b('BoundaryOnlyItsConnectorsNamespaces')).toMatchObject({ Effect: 'Deny', Action: 'dynamodb:Query', Condition: { 'ForAnyValue:StringNotEquals': { 'dynamodb:LeadingKeys': ['pagerduty'] } } });
    expect(b('BoundaryNoNamespaceQueryWithoutAKey')).toMatchObject({ Effect: 'Deny', Action: 'dynamodb:Query', Condition: { Null: { 'dynamodb:LeadingKeys': 'true' } } });
    expect(actions(b('BoundaryTheServicesTheLinkerUses')).filter((a) => /^(chime|ssm):|UpdateItem/.test(a))).toEqual([]);
    expect(b('BoundaryOnlyItsIssuersApiClients')).toMatchObject({ Effect: 'Deny', Action: 'secretsmanager:GetSecretValue' });
    expect(text(b('BoundaryOnlyItsIssuersApiClients').NotResource)).toContain('/idp/okta/api-client-??????');
    expect(b('BoundaryNeverWritesASignIn').Condition).toEqual({ 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['deployment|*', 'okta|*', 'revoked#*'] } });
    expect(b('BoundaryNoIdentitiesWriteWithoutAKey').Condition).toEqual({ Null: { 'dynamodb:LeadingKeys': 'true' } });
    expect(actions(b('BoundaryNeverUpdatesIdentities')).sort()).toEqual(['dynamodb:BatchWriteItem', 'dynamodb:UpdateItem']);
    expect(b('BoundaryOnlyTheAdminNotice')).toMatchObject({ Effect: 'Deny', Condition: { StringNotEquals: { 'events:source': ['ae.alert'] } } });
  });

  it('one rule on the issuer\'s own partner bus with the declared pattern, invoking the linker through that rule alone', () => {
    const rules = Object.entries(res).filter(([id, r]) => r.Type === 'AWS::Events::Rule' && id.startsWith('IdpAccountLinker')).map(([, r]) => r);
    expect(rules).toHaveLength(1);
    expect(rules[0].Properties.EventBusName).toBe(SOURCE);
    const want = idpProvisioningEventPattern({ adapter: 'okta', eventSource: SOURCE });
    expect(rules[0].Properties.EventPattern).toEqual({ source: want.source, 'detail-type': want['detail-type'], detail: want.detail });
    const fnId = Object.keys(res).find((id) => res[id].Type === 'AWS::Lambda::Function' && id.startsWith('IdpAccountLinkerFunction'))!;
    expect(rules[0].Properties.Targets[0].Arn).toEqual({ 'Fn::GetAtt': [fnId, 'Arn'] });
    expect(rules[0].Properties.Targets[0].DeadLetterConfig).toBeDefined();
    const perms = Object.values(res).filter((r) => r.Type === 'AWS::Lambda::Permission' && text(r.Properties.FunctionName).includes(fnId));
    expect(perms).toHaveLength(1);
    expect(perms[0].Properties.Principal).toBe('events.amazonaws.com');
    expect(text(perms[0].Properties.SourceArn)).toContain('IdpAccountLinkerEventsokta');
    const fn = res[fnId].Properties;
    expect(fn.FunctionName).toBe('agent-echelon-idp-account-linker');
    expect(fn.ReservedConcurrentExecutions).toBe(1);
    expect(fn.DeadLetterConfig).toBeDefined();
    expect(JSON.parse(fn.Environment.Variables.CONNECTORS).map((c: { id: string }) => c.id)).toEqual(['pagerduty']);
    expect(JSON.parse(fn.Environment.Variables.IDP_PROVISIONING)).toEqual([{ issuerId: 'okta', adapter: 'okta', eventSource: SOURCE, apiOrigin: 'https://example.okta.com', apps: [{ app: PD_APP, connectorId: 'pagerduty', vendor: 'pagerduty', field: 'externalId' }] }]);
    // ITS DEAD-LETTER ALARM IS TOLD TO THE ADMINS, when it fires and when it clears.
    const alarm = Object.values(res).find((r) => r.Type === 'AWS::CloudWatch::Alarm' && String(r.Properties.AlarmName ?? '').includes('idp-account-link-undelivered'))!;
    expect(alarm.Properties.AlarmActions).toHaveLength(1);
    expect(alarm.Properties.OKActions).toEqual(alarm.Properties.AlarmActions);
    // A CATCH-UP HAS LAMBDA'S LONGEST RUN, and stops short of it.
    expect(fn.Timeout).toBe(900);
  });
});

describe('one link of a connector at a time per person', () => {
  it('where a person links their own accounts, the linker puts its provisioned connectors\' link holds alone, and is told the table', () => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [] } });
    const stack = new cdk.Stack(app, 'S', { env: { account: '111122223333', region: 'us-east-1' } });
    const table = (id: string) => new dynamodb.Table(stack, id, { partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING } });
    const linker = new IdpAccountLinker(stack, 'IdpAccountLinker', {
      appInstanceArn: APP, resourcePrefix: 'agent-echelon', identities: table('Identities'), accessLog: table('AccessLog'), issuerIds: ['deployment', 'okta'],
      provisioning: runtimeIdpProvisioning([OKTA as never], [PD]), connectors: [PD], linkStateTable: table('LinkState'),
    });
    expect(linker).toBeDefined();
    const res = Template.fromStack(stack).toJSON().Resources as Res;
    const l = linkerOf(res)!;
    const hold = l.inline.find((s) => s.Sid === 'ClaimsAPersonsLinkHoldAlone')!;
    expect(actions(hold)).toEqual(['dynamodb:PutItem']);
    expect(text(hold.Resource)).toContain('LinkState');
    expect(hold.Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['link-hold#pagerduty#*'] }, Null: { 'dynamodb:LeadingKeys': 'false' } });
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && r.Properties.FunctionName === 'agent-echelon-idp-account-linker')!;
    expect(text(fn.Properties.Environment.Variables.LINK_STATE_TABLE)).toContain('LinkState');
    // WITHOUT IT, NO GRANT ON ANY LINK STATE.
    expect(linkerOf(synth([PD]))!.inline.map((s) => s.Sid)).not.toContain('ClaimsAPersonsLinkHoldAlone');
  });
});

describe('provisioning can be removed with one deploy', () => {
  it('the linker holds its mail hand-off on its own role, by the mail function\'s fixed name, and Identity exports nothing of it', () => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], issuers: [DEPLOYMENT, OKTA] } });
    const stack = new IdentityStack(app, 'Identity', {
      env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP,
      idpProvisioning: { provisioning: runtimeIdpProvisioning([OKTA as never], [PD]), connectors: [PD] },
    });
    stack.idpAccountLinker!.grantMailHandOff('agent-echelon-TransactionalMail');
    const t = Template.fromStack(stack).toJSON();
    const linker = linkerOf(t.Resources as Res)!;
    const handOff = linker.attached.find((s) => s.Sid === 'HandsTheEmailToNotifications')!;
    expect(actions(handOff)).toEqual(['lambda:InvokeFunction']);
    expect(text(handOff.Resource)).toContain(':function:agent-echelon-TransactionalMail');
    expect(text(t.Outputs ?? {})).not.toContain('IdpAccountLinkerRole');
    // THE MAIL FUNCTION IS NAMED WITH ITS GRANT, and only then: a linker that may not invoke it is told none.
    const linkerFn = (res: Res) => Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && r.Properties.FunctionName === 'agent-echelon-idp-account-linker')!;
    expect(linkerFn(t.Resources as Res).Properties.Environment.Variables.TRANSACTIONAL_MAIL_FUNCTION).toBe('agent-echelon-TransactionalMail');
    expect(linkerFn(synth([PD])).Properties.Environment.Variables).not.toHaveProperty('TRANSACTIONAL_MAIL_FUNCTION');
    // NOTIFICATIONS NAMES NO LINKER ROLE: the capability grants the hand-off from Identity's side.
    const capabilities = readFileSync(join(__dirname, '../lib/config/capabilities.ts'), 'utf8');
    expect(capabilities).toContain('core.identity.idpAccountLinker?.grantMailHandOff(CAPABILITY_RESOURCES.transactionalMail);');
    expect(capabilities).not.toMatch(/mailSenders: \[[^\]]*idpAccountLinker/);
    // THE LINK ROUTES THE SAME WAY, so a surface connector can be removed with one deploy too.
    expect(capabilities).toContain('core.identity.vendorAccountLink?.grantMailHandOff(CAPABILITY_RESOURCES.transactionalMail);');
    expect(capabilities).not.toMatch(/mailSenders: \[[^\]]*vendorAccountLink/);
  });
});

describe('a provisioned Slack account leaves its bound channels at once, with the link routes\' own reach', () => {
  it('the removal grants exist where a slack connector is provisioned, and never a private thread\'s watch', () => {
    const linker = linkerOf(synth([PD, SLACK]))!;
    const all = [...linker.inline, ...linker.attached];
    expect(all.map((s) => s.Sid)).toEqual(expect.arrayContaining(['APersonsConversationsAsTheServiceAdmin', 'AConversationsSurfaces', 'EndsAnUnlinkedAccountsDirectBindings', 'NeverAPrivateThreadsWatch', 'EachSurfaceSendersUnlinkAlone']));
    expect(text(all.find((s) => s.Sid === 'EachSurfaceSendersUnlinkAlone')!.Resource)).toMatch(/surface-sender-slack:unlink/);
    expect(text(all.find((s) => s.Sid === 'WriteAProvisionedConnectorsRowAlone')!.Condition)).toContain('slack|*');
    expect(all.find((s) => s.Sid === 'ReadAProvisionedConnectorsRowsKeyAndPersonAlone')!.Condition['ForAllValues:StringEquals']['dynamodb:LeadingKeys']).toEqual(['pagerduty', 'slack']);
  });
});
