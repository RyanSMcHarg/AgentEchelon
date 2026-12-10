/**
 * THE STEP-UP IS GRANTED WHERE IT RUNS, AND NOWHERE ELSE (DESIGN-CONNECTOR-PERSON-MESSAGES section 7).
 *
 *  - The Twilio ingress (Connectors stack, one per twilio connector) reads, writes, spends and counts its `step-up` rows of the
 *    abuse-controls table and no other row, reads a member's number on record through the directory (`Identities` read only,
 *    `AdminGetUser` on the trusted pools), and is told the chat app's origin a text's sign-in link opens. Its boundary admits
 *    exactly that. A deployment without a twilio connector has no ingress, so none of it.
 *  - The notification bridge mints an email reply's link (`step-up-link#` put alone) only where replies are taken.
 *  - The proposals function spends a link (`step-up-link#` read and spent) and writes no other row.
 *
 * The prefixes are the step-up's own (`STEP_UP_ROW_PREFIXES`), so a row the step-up starts writing is a grant this test asks for.
 */
/* eslint-disable @typescript-eslint/no-var-requires */
import * as fs from 'fs';
import * as path from 'path';

const cdk = require('aws-cdk-lib') as typeof import('aws-cdk-lib');
const { Template } = require('aws-cdk-lib/assertions') as typeof import('aws-cdk-lib/assertions');
const { BUNDLING_STACKS } = require('aws-cdk-lib/cx-api') as typeof import('aws-cdk-lib/cx-api');
const { ConnectorsStack } = require('../../lib/stacks/connectors-stack') as typeof import('../../lib/stacks/connectors-stack');
const { STEP_UP_ROW_PREFIXES, codePk, linkPk, releasePk } = require('../../lambda/src/lib/relayed-step-up') as typeof import('../../lambda/src/lib/relayed-step-up');

/** IAM's `StringLike` on a key: `*` matches any run of characters (no pattern here uses `?`). */
const like = (pattern: string, value: string) => (pattern.endsWith('*') && !pattern.slice(0, -1).includes('*')
  ? value.startsWith(pattern.slice(0, -1))
  : pattern === value);

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const CLS = 'standard';
const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS } };
const ISSUERS = [{ id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true }];
const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');

function synth(connectors: unknown[], context: Record<string, unknown> = {}) {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors, issuers: ISSUERS, ...context } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  return Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
}

const statementsOf = (res: Record<string, { Type: string; Properties: any }>, roleIdPrefix: string) => {
  const roleIds = Object.keys(res).filter((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith(roleIdPrefix));
  const inline = roleIds.flatMap((id) => (res[id].Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement));
  const attached = Object.values(res)
    .filter((r) => r.Type === 'AWS::IAM::Policy' && (r.Properties.Roles ?? []).some((ref: any) => roleIds.includes(ref?.Ref)))
    .flatMap((r) => r.Properties.PolicyDocument.Statement);
  return [...inline, ...attached] as Array<{ Sid?: string; Action: string | string[]; Resource: unknown; Condition?: any; Effect: string }>;
};
const actions = (s: { Action: string | string[] }) => [s.Action].flat();

describe('the Twilio ingress holds the step-up and nothing wider', () => {
  const res = synth([TWILIO], { appUrl: 'https://chat.example.com' });
  const st = statementsOf(res, 'TwilioIngressRole');

  it('reads, writes, spends and counts its step-up rows of the abuse-controls table alone', () => {
    const rows = st.find((s) => s.Sid === 'TheStepUpRowsAlone')!;
    expect(actions(rows).sort()).toEqual(['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
    // THE FULL PREFIX LIST, from the step-up's own constant: a code, a link, a release and a route's count of codes issued, and
    // nothing else.
    expect(Object.values(STEP_UP_ROW_PREFIXES).sort()).toEqual(['step-up-code#', 'step-up-issued#', 'step-up-link#', 'step-up-release#']);
    expect(rows.Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': Object.values(STEP_UP_ROW_PREFIXES).map((p) => `${p}*`) } });
    // DENY: no other statement of the role puts an item anywhere.
    expect(st.filter((s) => actions(s).includes('dynamodb:PutItem')).map((s) => s.Sid)).toEqual(['TheStepUpRowsAlone']);
  });

  it('may put each row the step-up writes, the release a correct code writes included, and no other key', () => {
    const route = { via: 'sms' as const, room: `${APP}/channel/c1`, member: `${APP}/user/m1` };
    const puts = st.filter((s) => actions(s).includes('dynamodb:PutItem'));
    const allowed = (pk: string) => puts.some((s) => (s.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys'] ?? []).some((p: string) => like(p, pk)));
    for (const pk of [releasePk(route, '/person'), codePk(route), linkPk('t'.repeat(43))]) expect(allowed(pk)).toBe(true);
    // DENY: a row of the abuse-controls table that is not the step-up's.
    for (const pk of ['call-minutes#fs-twilio#2026112400', 'step-up#window', 'notify-once#x']) expect(allowed(pk)).toBe(false);
  });

  it('reads a number on record through the directory: Identities read, never written, and AdminGetUser on the trusted pools', () => {
    const identities = st.find((s) => actions(s).includes('dynamodb:Query'))!;
    expect(actions(identities).sort()).toEqual(['dynamodb:GetItem', 'dynamodb:Query']);
    expect(JSON.stringify(identities.Resource)).toContain('table/Identities');
    const pools = st.find((s) => actions(s).includes('cognito-idp:AdminGetUser'))!;
    expect(JSON.stringify(pools.Resource)).toContain('userpool/us-east-1_Self');
    expect(st.find((s) => actions(s).includes('chime:DescribeAppInstanceUser'))!.Resource).toBe(`${APP}/user/*`);
  });

  it('its boundary admits the step-up and still never writes Identities nor reads another secret', () => {
    const boundary = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::ManagedPolicy' && id.startsWith('TwilioIngressBoundary'))![1];
    const b = boundary.Properties.PolicyDocument.Statement as Array<{ Sid: string; Action: string | string[]; Effect: string }>;
    const sid = (s: string) => b.find((x) => x.Sid === s)!;
    expect(actions(sid('BoundaryTheStepUpRowsAndIdentitiesReads')).sort()).toEqual(['dynamodb:PutItem', 'dynamodb:Query']);
    expect(sid('BoundaryNeverWritesIdentities').Effect).toBe('Deny');
    expect(sid('BoundaryOnlyItsOwnSecrets').Effect).toBe('Deny');
  });

  it('is told the chat app origin a text\'s sign-in link opens', () => {
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties.Environment ?? {}).includes('TWILIO_ROUTES'))!;
    const env = fn.Properties.Environment.Variables;
    expect(JSON.stringify(env.TWILIO_ROUTES)).toContain('https://chat.example.com');
    expect(env.IDENTITIES_TABLE).toBe('Identities');
    expect(env.TRUSTED_ISSUERS).toBeDefined();
  });

  it('DENY: a deployment without a twilio connector has no ingress, no step-up rows and no number on record read', () => {
    const none = synth([{
      id: 'support-desk', vendor: 'amazon-connect', subscribes: ['CONNECTED_TO_AGENT', 'DISCONNECTED'], eventSource: 'aws.connect', classification: CLS, personIssuer: 'deployment',
      contactCenter: { instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555', contactFlowId: '66666666-7777-8888-9999-000000000000', appOrigin: 'https://chat.example.com' },
    }]);
    expect(Object.keys(none).some((id) => id.startsWith('TwilioIngress'))).toBe(false);
    expect(JSON.stringify(none)).not.toContain('step-up');
  });
});

describe('the bridge and the spend hold their own step-up rows alone', () => {
  it('the notification bridge mints an email reply\'s link, `step-up-link#` alone, only where replies are taken', () => {
    const src = flat(read('lib/stacks/notification-stack.ts'));
    const at = src.indexOf("sid: 'MintAStepUpLinkAlone'");
    expect(at).toBeGreaterThan(src.indexOf('if (replyDomain) { const abuseArn'));
    expect(src.slice(at, at + 260)).toContain("actions: ['dynamodb:PutItem'], resources: [abuseArn], conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${STEP_UP_ROW_PREFIXES.link}*`] } }");
  });

  it('the spend reads and spends `step-up-link#` alone and writes no other row', () => {
    const src = flat(read('lib/stacks/conversations-stack.ts'));
    expect(src).toContain("sid: 'SpendASignInLinkAlone', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [abuseControlsTable.tableArn], conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${STEP_UP_ROW_PREFIXES.link}*`] } },");
    // DENY: the route window a spent link once raised is gone, and so is its grant.
    expect(src).not.toContain('StepUpTheLinksRouteAlone');
    expect(src).not.toContain("'step-up#*'");
    expect(src).toContain("{ api: 'person', method: 'POST', path: '/step-up/spend', handler: proposalsFn, capability: 'core', throttle: CONVERSATION_THROTTLE },");
  });
});
