/**
 * THE TWILIO CONNECTOR HOLDS ITS ONE SECRET, AND ITS WEBHOOKS ARE INGRESSAPI'S (SPEC-TELEPHONY FR2, FR11, FR12; ADR-056;
 * SPEC-CONNECTORS).
 *
 *  - The registry builds the `twilio` vendor: an entry declares its account, its pool of deployment-owned numbers and its
 *    classification; DENY an entry without them, with a malformed account or number, a number twice, an event subscription
 *    (its deliveries arrive on IngressApi), a person issuer (it names no person), or telephony on another vendor.
 *  - The stack serves `POST /twilio/<id>/<kind>` on IngressApi with no authorizer and a route throttle, on a function whose role
 *    reads the connector's auth token and its own salt and no other secret, its kill switch and the limit table's name, and
 *    writes the ingress limit rows alone. Its receivers read a route's or a leg's item by its key, a conversation's tags, and
 *    send and read membership bearing only its classification's relay, into that classification's conversations; a carrier
 *    opt-out writes `smsConsent` and `updatedAt` alone. DENY: no person's bearer; its own boundary allows its relay alone, into
 *    its classification's conversations, and refuses another connector's secret.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack, TWILIO_ROUTE_THROTTLE } from '../../lib/stacks/connectors-stack';
import { NOT_BUILT_VENDORS, VENDORS, connectorErrors, connectorSecretNames } from '../../lib/config/connectors';

const ENV = { account: '111122223333', region: 'us-east-1' };
const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001', '+15550100002'], classification: 'standard' };
const entry = (extra: Record<string, unknown> = {}) => ({ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY, ...extra });
const ctx = { issuers: [{ id: 'deployment', classifications: ['basic', 'standard'] }], isConversational: (c: string) => ['basic', 'standard'].includes(c), grantsFor: (c: string) => [c] };

describe('the twilio connector entry', () => {
  it('is built: no longer refused, with no event source, carrying texts and calls', () => {
    expect(NOT_BUILT_VENDORS.twilio).toBeUndefined();
    expect(VENDORS.twilio.eventSource).toBeUndefined();
    expect(VENDORS.twilio.capabilities).toEqual(['provideComms']);
    expect(connectorErrors([entry()], ctx, ['connectors'])).toEqual([]);
    expect(connectorSecretNames('ae', 'fs-twilio').twilioAuthToken).toBe('ae/connector/fs-twilio/twilio-auth-token');
  });

  it.each([
    ['no telephony', { telephony: undefined }, /declares telephony/],
    ['a malformed account', { telephony: { ...TELEPHONY, accountSid: 'AC123' } }, /accountSid/],
    ['a malformed number', { telephony: { ...TELEPHONY, numbers: ['5550100001'] } }, /not an E\.164 number/],
    ['a number twice', { telephony: { ...TELEPHONY, numbers: ['+15550100001', '+15550100001'] } }, /a number twice/],
    ['an undeclared classification', { telephony: { ...TELEPHONY, classification: 'premium' } }, /telephony\.classification/],
    ['an unknown setting', { telephony: { ...TELEPHONY, forwardTo: '+15550100003' } }, /telephony\.forwardTo is not a telephony setting/],
    ['an event subscription', { subscribes: ['sms'], eventSource: 'x' }, /subscribes to no event source/],
    ['a person issuer', { personIssuer: 'deployment' }, /takes no personIssuer/],
  ])('DENY: an entry with %s is refused', (_why, extra, refusal) => {
    const raw = entry(extra as Record<string, unknown>);
    if ((extra as Record<string, unknown>).telephony === undefined && 'telephony' in (extra as object)) delete (raw as Record<string, unknown>).telephony;
    expect(connectorErrors([raw], ctx, ['connectors']).join('\n')).toMatch(refusal);
  });

  it('DENY: telephony on another vendor is refused', () => {
    const pd = { id: 'pd', vendor: 'pagerduty', telephony: TELEPHONY, grants: { redirectUris: ['https://app.example.com/cb'] } };
    expect(connectorErrors([pd], ctx, ['connectors']).join('\n')).toMatch(/telephony is read only for a twilio connector/);
  });
});

describe("IngressApi's Twilio routes", () => {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [entry()] } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: ENV, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  const t = Template.fromStack(stack);
  const res = t.toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  const [roleId, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('TwilioIngressRole'))!;
  const statements = (role.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) as Array<{ Sid?: string; Action: string | string[]; Resource: unknown; Condition?: unknown }>;
  const list = (v: unknown) => (Array.isArray(v) ? v : [v]);
  const text = (v: unknown) => JSON.stringify(v);

  it('serves POST /twilio/<id>/<kind> for every kind, with no authorizer and the route throttle', () => {
    const routes = Object.values(res).filter((r) => r.Type === 'AWS::ApiGatewayV2::Route').map((r) => [r.Properties.RouteKey, r.Properties.AuthorizationType]);
    expect(routes.sort()).toEqual(['sms', 'status', 'transcription', 'voice', 'voicemail'].map((k) => [`POST /twilio/fs-twilio/${k}`, 'NONE']));
    const stage = Object.values(res).find((r) => r.Type === 'AWS::ApiGatewayV2::Stage')!;
    expect(stage.Properties.RouteSettings['POST /twilio/fs-twilio/sms']).toEqual({ ThrottlingRateLimit: TWILIO_ROUTE_THROTTLE.rate, ThrottlingBurstLimit: TWILIO_ROUTE_THROTTLE.burst });
  });

  it('reads the connector\'s auth token and its own salt, and no other secret', () => {
    const reads = statements.filter((s) => list(s.Action).includes('secretsmanager:GetSecretValue'));
    expect(reads).toHaveLength(1);
    const resources = list(reads[0].Resource).map(text);
    expect(resources).toHaveLength(2);
    expect(resources.some((r) => r.includes('connector/fs-twilio/twilio-auth-token-??????'))).toBe(true);
    expect(resources.some((r) => r.includes('TwilioIngressSalt'))).toBe(true);
    expect(resources.join()).not.toMatch(/secret:\*|\/\*"/);
  });

  it('reads a texting member\'s groups at the pool, under a boundary that allows it, so their clearance is read before a text is posted', () => {
    const attached = Object.values(res)
      .filter((r) => r.Type === 'AWS::IAM::Policy' && text(r.Properties.Roles).includes(roleId))
      .flatMap((r) => list(r.Properties.PolicyDocument.Statement));
    const groups = [...statements, ...attached].filter((s: any) => list(s.Action).includes('cognito-idp:AdminListGroupsForUser'));
    expect(groups.length).toBeGreaterThan(0);
    expect(text(groups.map((s: any) => s.Resource))).toContain('userpool/us-east-1_Self');
    const boundaryId = text(role.Properties.PermissionsBoundary).match(/"Ref":"([^"]+)"/)![1];
    const boundary = list(res[boundaryId].Properties.PolicyDocument.Statement);
    expect(boundary.find((s: any) => s.Sid === 'BoundaryANumberOnRecord').Action).toContain('cognito-idp:AdminListGroupsForUser');
  });

  it('writes the ingress limit rows of the limit table alone', () => {
    const writes = statements.filter((s) => s.Sid === 'TheIngressLimitRowsAlone');
    expect(writes).toHaveLength(1);
    expect(list(writes[0].Action)).toEqual(['dynamodb:UpdateItem']);
    expect(writes[0].Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ingress-ip#*', 'ingress-caller#*', 'ingress-once#*'] } });
  });

  it('the receivers read routes, tags and membership and post bearing only the classification\'s relay, and withdraw consent alone', () => {
    const routeRead = statements.find((s) => s.Sid === 'ReadARouteOrALegByItsKey')!;
    expect(routeRead.Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['watch#ref#standard#sms-route#*', 'watch#ref#standard#call-leg#*'] } });
    const bearer = statements.find((s) => s.Sid === 'AsItsClassificationsRelay')!;
    expect(list(bearer.Resource).map(text)).toEqual([text('arn:aws:chime:us-east-1:111122223333:app-instance/test/user/ae-transcriber-standard')]);
    const into = statements.find((s) => s.Sid === 'IntoItsClassificationsConversations')!;
    expect(into.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/classification': 'standard' } });
    const consent = statements.find((s) => s.Sid === 'WithdrawSmsConsentAlone')! as any;
    expect(consent.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['personId', 'smsConsent', 'updatedAt', 'personArn']);
    expect(Object.values(res).some((r) => r.Type === 'AWS::Lambda::Function' && text(r.Properties.Environment).includes('TWILIO_ROUTES'))).toBe(true);
  });

  it('DENY: no Amazon Chime SDK action bears a person, and its own boundary allows the relay alone, its classification alone. The connectors\' own', () => {
    const chime = statements.filter((s) => list(s.Action).some((a) => String(a).startsWith('chime:')));
    expect(text(chime.map((s) => s.Resource))).not.toMatch(/\/user\/\*|PrincipalTag/);
    expect(role.Properties.PermissionsBoundary).toBeDefined();
    const boundaryId = text(role.Properties.PermissionsBoundary).match(/"Ref":"([^"]+)"/)![1];
    expect(boundaryId).toMatch(/^TwilioIngressBoundaryfstwilio/);
    const boundary = res[boundaryId].Properties.PolicyDocument.Statement as Array<{ Sid?: string; Effect: string; Action: string | string[]; Resource?: unknown; NotResource?: unknown; Condition?: unknown }>;
    const deny = boundary.find((s) => s.Sid === 'BoundaryOnlyItsOwnSecrets')!;
    expect(deny.Effect).toBe('Deny');
    expect(text(deny.NotResource)).toContain('/connector/fs-twilio/*');
    // EVERY AMAZON CHIME SDK ALLOW IN THE BOUNDARY, by what it reaches: tags of a conversation, the classification's own
    // conversations, the relay of that classification, and, for the step-up's number on record (`relayed-step-up.ts`), a
    // person's issuer record by `DescribeAppInstanceUser`, a read that bears nobody. No `*`, no other relay, and no action
    // that sends, reads a conversation or bears a principal reaches `/user/*`.
    const chimeAllows = boundary.filter((s) => s.Effect === 'Allow' && list(s.Action).some((a) => String(a).startsWith('chime:')));
    expect(chimeAllows.map((s) => [s.Sid, list(s.Action).sort(), text(s.Resource), s.Condition ?? null])).toEqual([
      ['BoundaryAConversationsTags', ['chime:ListTagsForResource'], text('arn:aws:chime:us-east-1:111122223333:app-instance/test/channel/*'), null],
      ['BoundaryItsClassificationsConversations', ['chime:DescribeChannelMembership', 'chime:SendChannelMessage'], text('arn:aws:chime:us-east-1:111122223333:app-instance/test/channel/*'), { StringEquals: { 'aws:ResourceTag/classification': 'standard' } }],
      ['BoundaryAsItsRelayAlone', ['chime:DescribeChannelMembership', 'chime:SendChannelMessage'], text('arn:aws:chime:us-east-1:111122223333:app-instance/test/user/ae-transcriber-standard'), null],
      ['BoundaryAPersonsIssuerRecord', ['chime:DescribeAppInstanceUser'], text('arn:aws:chime:us-east-1:111122223333:app-instance/test/user/*'), null],
    ]);
    const anyUser = chimeAllows.filter((s) => text(s.Resource).includes('/user/*'));
    expect(anyUser.flatMap((s) => list(s.Action))).toEqual(['chime:DescribeAppInstanceUser']);
    // The connector runtime's shared boundary holds no channel action: only the ingress's own boundary reaches a conversation.
    const runtime = Object.entries(res).find(([id]) => id.startsWith('ConnectorRuntimeBoundary'));
    if (runtime) expect(text(runtime[1].Properties.PolicyDocument)).not.toMatch(/SendChannelMessage|DescribeChannelMembership|ListTagsForResource/);
    expect(roleId).toBeTruthy();
  });
});
