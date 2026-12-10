/**
 * THE VENDOR-LINK ROLE DECIDES ONLY ITS PERSON'S PENDING LINK (integrated edition PLAN, Phase 4b step 1; tenets D1, D3, D10).
 * Synthesized, no bundling.
 *
 *  - the vendor-link role `connector-vendor-link-<classification>` trusts the person vend's role alone, only with its four session tags
 *    (`person`, its own `classification`, `link` and `via=slack`, and no other key); may call the confirm route for its classification,
 *    its tagged person and its tagged pending link alone, under a boundary of the same; no other role may assume it;
 *  - the vend may assume it, mints a vendor offer by key (`vendor-offer#*`) beside its link tokens, and its boundary still denies every
 *    `Identities` write; the surface sender reads PersonApi's URL and serves a `link-confirm` alias;
 *  - the link routes' role starts and takes an offer and writes and takes a pending link by their key families alone, invokes each
 *    surface sender's `link-confirm` alias alone, and serves the offer and return routes unauthenticated and the confirm route on IAM;
 *  - DENY (D10): none of it exists where no slack connector is declared, or where no connector declares a surface redirect.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';
import { IdentityStack } from '../lib/stacks/identity-stack';
import type { RuntimeConnector } from '../lib/config/connectors';
import { authOf } from '../lib/constructs/http-api';

const ENV = { account: '111122223333', region: 'us-east-1' };
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const RETURN = 'https://person-api.example.com/connectors/pagerduty/link/return';
const SLACK = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } };
const PD = {
  id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'premium', eventSource: 'aws.partner/pagerduty.com/example-incidents',
  link: { redirectUri: 'https://chat.example.com/connectors/link', surfaceRedirectUri: RETURN },
};
const PD_CHAT_ONLY = { ...PD, link: { redirectUri: 'https://chat.example.com/connectors/link' } };

type Res = { Type: string; Properties: any };
const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const text = (v: unknown) => JSON.stringify(v);

function connectors(entries: unknown[]): Record<string, Res> {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: entries } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: ENV, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  return Template.fromStack(stack).toJSON().Resources as Record<string, Res>;
}
const roleId = (res: Record<string, Res>, prefix: string) => Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith(prefix));
function grantsOf(res: Record<string, Res>, id: string): any[] {
  const inline = list(res[id].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement));
  const attached = Object.values(res).filter((r) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && list(r.Properties.Roles).some((x: any) => x?.Ref === id))
    .flatMap((r) => list(r.Properties.PolicyDocument.Statement));
  return [...inline, ...attached];
}
const boundaryOf = (res: Record<string, Res>, id: string): any[] => list(res[res[id].Properties.PermissionsBoundary.Ref].Properties.PolicyDocument.Statement);

describe('the vendor-link role and the vend', () => {
  const res = connectors([SLACK, PD]);
  const role = roleId(res, 'ConnectorVendorLinkRolepremium')!;
  const vend = roleId(res, 'PersonVendRolepremium')!;

  it('trusts the vend alone, only with its four tags, its own classification and via', () => {
    expect(res[role].Properties.RoleName).toMatch(/-connector-vendor-link-premium$/);
    const trust = list(res[role].Properties.AssumeRolePolicyDocument.Statement);
    expect(trust.every((s: any) => text(s.Principal) === text({ AWS: { 'Fn::GetAtt': [vend, 'Arn'] } }))).toBe(true);
    expect(trust.find((s: any) => s.Action === 'sts:AssumeRole').Condition).toEqual({
      StringEquals: { 'aws:RequestTag/classification': 'premium', 'aws:RequestTag/via': 'slack' },
      Null: { 'aws:RequestTag/person': 'false', 'aws:RequestTag/link': 'false' },
      'ForAllValues:StringEquals': { 'aws:TagKeys': ['person', 'classification', 'link', 'via'] },
    });
    expect(trust.find((s: any) => s.Action === 'sts:TagSession').Condition['ForAllValues:StringEquals']).toEqual({ 'aws:TagKeys': ['person', 'classification', 'link', 'via'] });
  });

  it('may call the confirm route for its classification, its tagged person and its tagged pending link alone, under a boundary of the same', () => {
    const grants = grantsOf(res, role);
    expect(grants).toEqual([{
      Sid: 'DecidesItsPersonsPendingLink', Effect: 'Allow', Action: 'execute-api:Invoke',
      Resource: 'arn:aws:execute-api:us-east-1:111122223333:*/*/POST/surface/premium/people/${aws:PrincipalTag/person}/vendor-links/${aws:PrincipalTag/link}',
    }]);
    const boundary = boundaryOf(res, role);
    expect(boundary.map((s: any) => [s.Sid, s.Effect, s.Action, s.Resource])).toEqual([[
      'BoundaryDecidesItsPersonsPendingLink', 'Allow', 'execute-api:Invoke', grants[0].Resource,
    ]]);
  });

  it('no role but the vend may assume it', () => {
    const assumers = Object.keys(res).filter((id) => res[id].Type === 'AWS::IAM::Role' && id !== vend)
      .filter((id) => grantsOf(res, id).some((s: any) => s.Effect !== 'Deny' && list(s.Action).some((a: string) => a.startsWith('sts:')) && text(s.Resource).includes(role)));
    expect(assumers).toEqual([]);
    expect(grantsOf(res, vend).find((s: any) => s.Sid === 'AssumesItsVendorLinkRoleAlone')).toMatchObject({ Action: ['sts:AssumeRole', 'sts:TagSession'], Resource: { 'Fn::GetAtt': [role, 'Arn'] } });
  });

  it('the vend mints a vendor offer by key, may assume the role, and its boundary still denies every Identities write', () => {
    const grants = grantsOf(res, vend);
    expect(grants.find((s: any) => s.Sid === 'MintsALinkToken')).toMatchObject({ Action: 'dynamodb:PutItem', Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-link#*', 'vendor-offer#*'] } } });
    const boundary = boundaryOf(res, vend);
    expect(text(boundary.find((s: any) => s.Sid === 'BoundaryOnlyItsPostingAndPressRoles').NotResource)).toContain('connector-vendor-link-premium');
    expect(boundary.find((s: any) => s.Sid === 'BoundaryNeverWritesIdentities')).toMatchObject({
      Effect: 'Deny', Action: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], Resource: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities',
    });
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && text(r.Properties.Environment ?? {}).includes('PERSON_VEND'))!;
    expect(text(fn.Properties.Environment)).toContain('\\"linkable\\":[{\\"connectorId\\":\\"pagerduty\\",\\"vendor\\":\\"pagerduty\\"}]');
  });

  it('the surface sender reads the person pages\' URL and never PersonApi\'s, and serves its link-confirm alias; the vend reads the pages\' URL too', () => {
    const sender = roleId(res, 'SurfaceSenderRoleslackpremium')!;
    expect(text(grantsOf(res, sender).find((s: any) => s.Sid === 'ThePersonPagesUrl'))).toContain('/shared/person-pages-url');
    expect(boundaryOf(res, sender).find((s: any) => s.Sid === 'BoundaryThePersonPagesUrl')).toBeDefined();
    expect(grantsOf(res, sender).find((s: any) => s.Sid === 'ThePersonApisUrl')).toBeUndefined();
    expect(text(grantsOf(res, vend).find((s: any) => s.Sid === 'ThePersonPagesUrl'))).toContain('/shared/person-pages-url');
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && text(r.Properties.Environment ?? {}).includes('PERSON_VEND'))!;
    expect(text(fn.Properties.Environment)).toContain('personPagesUrlParameter');
    const aliases = Object.values(res).filter((r) => r.Type === 'AWS::Lambda::Alias').map((r) => r.Properties.Name);
    expect(aliases).toContain('link-confirm');
  });
});

describe('DENY (D10): nothing of the vendor link from the app home where it is not declared', () => {
  it.each([
    ['a slack connector beside a linking connector with no surface redirect', [SLACK, PD_CHAT_ONLY]],
    ['a slack connector alone', [SLACK]],
  ])('%s: no vendor-link role, no offer key family, no link-confirm alias and no person pages read on the sender or the vend', (_why, entries) => {
    const res = connectors(entries);
    expect(roleId(res, 'ConnectorVendorLinkRole')).toBeUndefined();
    expect(text(res)).not.toContain('vendor-offer#');
    expect(text(res)).not.toContain('connector-vendor-link-');
    expect(Object.values(res).filter((r) => r.Type === 'AWS::Lambda::Alias').map((r) => r.Properties.Name)).not.toContain('link-confirm');
    expect(grantsOf(res, roleId(res, 'SurfaceSenderRoleslackpremium')!).find((s: any) => s.Sid === 'ThePersonPagesUrl')).toBeUndefined();
    expect(text(res)).not.toContain('person-pages-url');
  });

  it('a linking connector with a surface redirect and no slack connector builds no vend at all', () => {
    const res = connectors([PD]);
    expect(roleId(res, 'PersonVendRole')).toBeUndefined();
    expect(text(res)).not.toContain('vendor-offer#');
  });
});

describe('the link routes take an offer and a pending link once, by their key families alone', () => {
  const runtime = (entries: Array<Record<string, any>>): RuntimeConnector[] => entries.map((e) => ({
    id: e.id, vendor: e.vendor, capabilities: ['resolveParticipant'], subscribes: [], namespace: e.id,
    ...(e.slack ? { slack: e.slack } : {}), ...(e.link ? { link: { scopes: ['read'], ...e.link } } : {}),
  }) as RuntimeConnector);
  const identity = (entries: Array<Record<string, any>>) => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [] } });
    const stack = new IdentityStack(app, 'Identity', { env: ENV, appInstanceArn: APP, linkingConnectors: runtime(entries) } as never);
    return { stack, res: Template.fromStack(stack).toJSON().Resources as Record<string, Res> };
  };
  const statements = (res: Record<string, Res>) => Object.values(res).filter((r) => r.Type === 'AWS::IAM::Policy').flatMap((r) => list(r.Properties.PolicyDocument.Statement));

  it('grants the offer\'s start and take, the pending link\'s write and take, and each sender\'s link-confirm alias alone', () => {
    const { res } = identity([SLACK, PD]);
    const all = statements(res);
    expect(all.find((s: any) => s.Sid === 'StartsAndTakesAVendorOfferOnce')).toMatchObject({ Action: ['dynamodb:UpdateItem', 'dynamodb:DeleteItem'], Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['vendor-offer#*'] } } });
    // A PENDING LINK IS DECIDED ONCE BY AN UPDATE, which the same press retried decides again; it is written once and taken back unsent.
    expect(all.find((s: any) => s.Sid === 'WritesAndDecidesAPendingVendorLinkOnce')).toMatchObject({ Action: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['vendor-pending#*'] } } });
    // AN UNLINKED ACCOUNT'S REMOVAL READS A CONVERSATION'S SURFACES BY ITS KEY: the key is among the attributes, or every read is refused.
    expect(all.find((s: any) => s.Sid === 'AConversationsSurfaces')?.Condition?.['ForAllValues:StringEquals']?.['dynamodb:Attributes']).toEqual(['channelArn', 'surfaces']);
    expect(all.find((s: any) => s.Sid === 'EachSurfaceSendersLinkConfirmAlone')).toMatchObject({ Action: 'lambda:InvokeFunction', Resource: 'arn:aws:lambda:us-east-1:111122223333:function:agent-echelon-surface-sender-slack-premium:link-confirm' });
    // ITS BOUNDARY STILL REFUSES AN UPDATE OF IDENTITIES, whatever an update of the token table needs.
    const boundary = Object.values(res).find((r) => r.Type === 'AWS::IAM::ManagedPolicy' && text(r.Properties).includes('BoundaryNeverUpdatesIdentities'))!;
    expect(text(boundary)).toContain('BoundaryNeverWritesASignIn');
  });

  it('serves the offer, Slack\'s return and the vendor\'s return as person pages behind the per-address limit, and the confirmation on IAM alone', () => {
    const { stack } = identity([SLACK, PD]);
    const routes = stack.vendorAccountLink!.routes.map((r) => `${r.api} ${r.method} ${r.path} ${authOf(r)}`);
    expect(routes).toEqual(expect.arrayContaining([
      'pages GET /connectors/{connectorId}/link/offer none',
      'pages GET /connectors/{connectorId}/link/signed-in none',
      'pages GET /connectors/{connectorId}/link/return none',
      'person POST /surface/{classification}/people/{personId}/vendor-links/{linkId} iam',
    ]));
    // NO PAGE IS ON PERSONAPI, whose shared route throttle one address could hold shut; the confirm route keeps its own throttle there.
    expect(stack.vendorAccountLink!.routes.filter((r) => r.api === 'person' && authOf(r) === 'none')).toEqual([]);
    expect(stack.vendorAccountLink!.routes.find((r) => /vendor-links/.test(r.path))!.throttle).toBeDefined();
  });

  it.each([
    ['a slack connector beside a linking connector with no surface redirect', [SLACK, PD_CHAT_ONLY]],
    ['a linking connector with a surface redirect and no slack connector', [PD]],
  ])('DENY (D10): %s has no offer, return or confirm route and none of their grants', (_why, entries) => {
    const { stack, res } = identity(entries);
    expect(stack.vendorAccountLink!.routes.map((r) => r.path).filter((p) => /offer|return|vendor-links/.test(p))).toEqual([]);
    expect(text(res)).not.toContain('vendor-offer#');
    expect(text(res)).not.toContain('vendor-pending#');
    expect(text(res)).not.toContain(':link-confirm');
  });
});
