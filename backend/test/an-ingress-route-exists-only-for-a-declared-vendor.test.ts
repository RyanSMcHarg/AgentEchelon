/**
 * AN INGRESS ROUTE EXISTS ONLY FOR A DECLARED VENDOR, AND EACH ROUTE'S FUNCTION HOLDS ONLY ITS OWN SECRETS (integrated edition
 * PLAN, Phase 3 and section 6, C2, C6, C7 and C8; ADR-056). Synthesized, no bundling.
 *
 *  - the registry builds the `slack` and `zoom` vendors: a slack entry declares the one classification it serves, its workspaces
 *    and its apps; a zoom entry its one classification and its accounts. DENY: an entry without them, with a malformed id, a
 *    classification the deployment does not declare, a second classification, an event subscription, a person issuer, the
 *    settings on another vendor, and a Slack app declared by two connectors (C8: one app's signing secret in one
 *    classification's vend);
 *  - a deployment that declares no slack or zoom connector has no `/slack` or `/zoom` route, no Slack queue and no function told
 *    of either; one that declares a pagerduty connector alone has no IngressApi at all;
 *  - a declared slack connector serves `POST /slack/<id>/<events|interactions|commands>` and a zoom connector
 *    `POST /zoom/<id>/events` on IngressApi, each with no authorizer and its own route throttle, kill switch and limits;
 *  - SECRETS (C7): nothing in the stack is granted the Slack signing secret, and the Slack ingress's boundary refuses every secret
 *    but its salt; only the Zoom ingress is granted the Zoom webhook secret, and its boundary refuses every secret but that token
 *    and its salt;
 *  - REACH (C6): the Slack ingress sends to its own FIFO queue alone and is granted nothing of the Amazon Chime SDK or `Identities`;
 *    the Zoom ingress relays (Phase 5) as its classification's relay alone, under the archived deny, reads its own meetings' watched
 *    keys and its own linked accounts by key, and writes a transcript under the relay's own upload segment; neither role reaches a
 *    model or another function, and each boundary refuses every `Identities` write; the queue is FIFO, encrypted,
 *    TLS-only and has a FIFO dead-letter queue.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack, SLACK_ROUTE_THROTTLE, ZOOM_ROUTE_THROTTLE } from '../lib/stacks/connectors-stack';
import { VENDORS, connectorErrors, connectorSecretNames } from '../lib/config/connectors';

const ENV = { account: '111122223333', region: 'us-east-1' };
const SLACK = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0PLATFORM'], assistants: { ops: 'A0OPS' }, platformAppId: 'A0PLATFORM' } };
const ZOOM = { id: 'zoom-premium', vendor: 'zoom', zoom: { classification: 'premium', accountIds: ['AbCdEfGhIjKl'] } };
const PAGERDUTY = { id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'premium', eventSource: 'aws.partner/pagerduty.com/example-incidents' };
const ctx = { issuers: [{ id: 'deployment', classifications: ['basic', 'premium'] }], isConversational: (c: string) => ['basic', 'premium'].includes(c), grantsFor: (c: string) => [c] };

type Res = { Type: string; Properties: any };
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const text = (v: unknown) => JSON.stringify(v);

function synth(connectors: unknown[]): Record<string, Res> {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: ENV, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  return Template.fromStack(stack).toJSON().Resources as Record<string, Res>;
}
const routesOf = (res: Record<string, Res>) => Object.values(res).filter((r) => r.Type === 'AWS::ApiGatewayV2::Route').map((r) => `${r.Properties.RouteKey} ${r.Properties.AuthorizationType}`).sort();
const envKeys = (res: Record<string, Res>) => Object.values(res).filter((r) => r.Type === 'AWS::Lambda::Function').flatMap((r) => Object.keys(r.Properties.Environment?.Variables ?? {}));
/** Every Allow statement on a role, inline or attached, keyed by the role's logical id. */
function grantsOf(res: Record<string, Res>, roleId: string): any[] {
  const role = res[roleId];
  const inline = list(role.Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement));
  const attached = Object.values(res).filter((r) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && list(r.Properties.Roles).some((x: any) => x?.Ref === roleId))
    .flatMap((r) => list(r.Properties.PolicyDocument.Statement));
  return [...inline, ...attached].filter((s: any) => s.Effect === 'Allow');
}
const boundaryOf = (res: Record<string, Res>, roleId: string): any[] => list(res[res[roleId].Properties.PermissionsBoundary.Ref].Properties.PolicyDocument.Statement);
const roleId = (res: Record<string, Res>, prefix: string) => Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith(prefix))!;

describe('the slack and zoom connector entries', () => {
  it('are built, with no event source, and each declares one classification', () => {
    expect(VENDORS.slack.eventSource).toBeUndefined();
    expect(VENDORS.zoom.eventSource).toBeUndefined();
    expect(connectorErrors([SLACK, ZOOM], ctx, ['connectors'])).toEqual([]);
    expect(connectorSecretNames('ae', 'slack-premium').slackSigningSecret).toBe('ae/connector/slack-premium/signing-secret');
    expect(connectorSecretNames('ae', 'zoom-premium').zoomWebhookSecret).toBe('ae/connector/zoom-premium/webhook-secret');
  });

  it.each([
    ['a slack entry without its settings', { id: 's', vendor: 'slack' }, /declares slack: its classification, teamIds and appIds/],
    ['a classification the deployment does not declare', { ...SLACK, slack: { ...SLACK.slack, classification: 'standard' } }, /slack\.classification/],
    ['a second classification', { ...SLACK, slack: { ...SLACK.slack, classifications: ['basic'] } }, /slack\.classifications is not a slack setting; a connector serves one classification/],
    ['a malformed workspace id', { ...SLACK, slack: { ...SLACK.slack, teamIds: ['stratum'] } }, /not a Slack workspace id/],
    ['a malformed app id', { ...SLACK, slack: { ...SLACK.slack, appIds: ['B0OPS'] } }, /not a Slack app id/],
    ['no app', { ...SLACK, slack: { ...SLACK.slack, appIds: [] } }, /slack\.appIds is a non-empty list/],
    ['an event subscription', { ...SLACK, subscribes: ['message'], eventSource: 'x' }, /subscribes to no event source/],
    ['a person issuer', { ...SLACK, personIssuer: 'deployment' }, /takes no personIssuer/],
    ['slack settings on another vendor', { ...ZOOM, slack: SLACK.slack }, /slack is read only for a slack connector/],
    ['a zoom entry without its settings', { id: 'z', vendor: 'zoom' }, /declares zoom: its classification and accountIds/],
    ['a malformed Zoom account', { ...ZOOM, zoom: { ...ZOOM.zoom, accountIds: ['x'] } }, /not a Zoom account id/],
    ['zoom settings on another vendor', { ...SLACK, zoom: ZOOM.zoom }, /zoom is read only for a zoom connector/],
  ])('DENY: %s is refused', (_why, entry, refusal) => {
    expect(connectorErrors([entry], ctx, ['connectors']).join('\n')).toMatch(refusal);
  });

  it('DENY: one Zoom account declared by two connectors is refused, so an event is accepted by one connector alone (C8)', () => {
    const basic = { id: 'zoom-basic', vendor: 'zoom', zoom: { classification: 'basic', accountIds: ['AbCdEfGhIjKl'] } };
    expect(connectorErrors([ZOOM, basic], ctx, ['connectors']).join(' ')).toMatch(/zoom account "AbCdEfGhIjKl" is declared by connector "zoom-premium" too/);
    expect(connectorErrors([ZOOM, { ...basic, zoom: { ...basic.zoom, accountIds: ['OtherAcct12'] } }], ctx, ['connectors'])).toEqual([]);
  });

  it('DENY: one Slack app declared by two connectors, of one classification or two, is refused (C8)', () => {
    const basic = { id: 'slack-basic', vendor: 'slack', slack: { classification: 'basic', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } };
    expect(connectorErrors([SLACK, basic], ctx, ['connectors']).join('\n')).toMatch(/slack app "A0OPS" is declared by connector "slack-premium" too/);
    // Two connectors with apps of their own, one per classification, are what D12 asks for.
    expect(connectorErrors([SLACK, { ...basic, slack: { ...basic.slack, appIds: ['A0ADVISOR'] } }], ctx, ['connectors'])).toEqual([]);
  });
});

describe('a route exists only for a declared vendor', () => {
  it('DENY: a deployment with a pagerduty connector alone has no IngressApi, no queue and no function told of Slack or Zoom', () => {
    const res = synth([PAGERDUTY]);
    expect(routesOf(res)).toEqual([]);
    expect(Object.values(res).some((r) => r.Type === 'AWS::SQS::Queue' && /slack/.test(text(r.Properties.QueueName)))).toBe(false);
    expect(envKeys(res).filter((k) => /^SLACK_|^ZOOM_/.test(k))).toEqual([]);
    expect(text(res)).not.toMatch(/signing-secret|webhook-secret/);
  });

  it('DENY: a slack connector alone serves no /zoom route, and a zoom connector alone no /slack route', () => {
    expect(routesOf(synth([SLACK])).every((r) => r.startsWith('POST /slack/'))).toBe(true);
    expect(routesOf(synth([ZOOM]))).toEqual(['POST /zoom/zoom-premium/events NONE']);
  });

  describe('with both declared', () => {
    const res = synth([PAGERDUTY, SLACK, ZOOM]);
    const slackRole = roleId(res, 'SlackIngressRole');
    const zoomRole = roleId(res, 'ZoomIngressRole');

    it('serves each declared connector\'s routes, with no authorizer and its own throttle', () => {
      expect(routesOf(res)).toEqual([
        'POST /slack/slack-premium/commands NONE', 'POST /slack/slack-premium/events NONE', 'POST /slack/slack-premium/interactions NONE', 'POST /zoom/zoom-premium/events NONE',
      ]);
      const stage = Object.values(res).find((r) => r.Type === 'AWS::ApiGatewayV2::Stage')!;
      expect(stage.Properties.RouteSettings['POST /slack/slack-premium/events']).toEqual({ ThrottlingRateLimit: SLACK_ROUTE_THROTTLE.rate, ThrottlingBurstLimit: SLACK_ROUTE_THROTTLE.burst });
      expect(stage.Properties.RouteSettings['POST /zoom/zoom-premium/events']).toEqual({ ThrottlingRateLimit: ZOOM_ROUTE_THROTTLE.rate, ThrottlingBurstLimit: ZOOM_ROUTE_THROTTLE.burst });
    });

    it('gives each connector its own kill switch', () => {
      const switches = Object.values(res).filter((r) => r.Type === 'AWS::SSM::Parameter').map((r) => r.Properties.Name);
      expect(switches).toEqual(expect.arrayContaining([expect.stringMatching(/connectors\/slack-premium\/ingress-kill-switch$/), expect.stringMatching(/connectors\/zoom-premium\/ingress-kill-switch$/)]));
    });

    // A PERSON VEND OPENS A 1:1 THROUGH ITS CREATOR'S DIRECT-OPEN ALIAS ALONE: its role and its boundary name that qualified ARN, never the
    // creator itself, which serves every operation (`creator-callers.ts`).
    it("DENY: the person vend invokes its creator's direct-open alias alone, by its role and its boundary", () => {
      const vend = Object.keys(res).find((k) => res[k].Type === 'AWS::IAM::Role' && /^PersonVendRolepremium/.test(k))!;
      const creators = [...grantsOf(res, vend), ...boundaryOf(res, vend)]
        .flatMap((st: any) => [...list(st.Resource), ...list(st.NotResource)]).map(text).filter((r) => r.includes('ConversationCreator'));
      expect(creators.length).toBeGreaterThanOrEqual(2);
      for (const r of creators) expect(r).not.toMatch(/-ConversationCreator(?!:direct-open")/);
    });

    it('C7: nothing at the ingress is granted the Slack signing secret: its one holder is the person vend, and the Slack ingress reads its salt alone', () => {
      const holders = Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role' && text(grantsOf(res, k)).includes('signing-secret'));
      expect(holders).toEqual([expect.stringMatching(/^PersonVendRolepremium/)]);
      const reads = grantsOf(res, slackRole).filter((s) => list(s.Action).some((a) => String(a).startsWith('secretsmanager:')));
      expect(reads.flatMap((s) => list(s.Resource)).map(text)).toEqual([expect.stringContaining('SlackIngressSalt')]);
      const deny = boundaryOf(res, slackRole).find((s: any) => s.Sid === 'BoundaryOnlyItsOwnSecrets');
      expect(deny).toMatchObject({ Effect: 'Deny', Action: 'secretsmanager:*' });
      expect(list(deny.NotResource).map(text)).toEqual([expect.stringContaining('SlackIngressSalt')]);
    });

    it('C7: the Zoom webhook secret has one holder, the Zoom ingress, whose boundary refuses every other secret', () => {
      const holders = Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role' && text(grantsOf(res, k)).includes('webhook-secret'));
      expect(holders).toEqual([zoomRole]);
      const deny = boundaryOf(res, zoomRole).find((s: any) => s.Sid === 'BoundaryOnlyItsOwnSecrets');
      const kept = list(deny.NotResource).map(text);
      expect(kept).toHaveLength(2);
      expect(kept).toEqual(expect.arrayContaining([expect.stringContaining('ZoomIngressSalt'), expect.stringContaining('connector/zoom-premium/webhook-secret-??????')]));
    });

    it('C6: the Slack ingress sends to its own FIFO queue alone and reaches no Amazon Chime SDK or Identities; neither role a model or another function', () => {
      const sends = grantsOf(res, slackRole).filter((s) => list(s.Action).includes('sqs:SendMessage'));
      expect(sends.flatMap((s) => list(s.Resource))).toEqual([{ 'Fn::GetAtt': [expect.stringMatching(/^SlackDeliveriesslackpremium/), 'Arn'] }]);
      for (const id of [slackRole, zoomRole]) {
        const actions = grantsOf(res, id).flatMap((s) => list(s.Action)).map(String);
        expect([id, actions.filter((a) => /^(bedrock|events|sts|iam):/.test(a))]).toEqual([id, []]);
        if (id === slackRole) expect(actions.filter((a) => a.startsWith('chime:'))).toEqual([]);
        // A function only for Slack's ingress, and only its classification's vend through the handshake alias.
        const invokes = grantsOf(res, id).filter((s) => list(s.Action).some((a) => String(a).startsWith('lambda:')));
        // THE ZOOM ROUTE HANDS A TRANSCRIPT TO ITSELF ALONE (its own step, off Zoom's deadline).
        expect([id, invokes.flatMap((s) => list(s.Resource)).map(text)]).toEqual([id, id === slackRole ? [expect.stringMatching(/person-vend-premium:handshake"$/)] : [expect.stringMatching(/function:[a-z0-9-]+-zoom-ingress-zoom-premium"$/)]]);
        if (id === slackRole) expect(text(grantsOf(res, id)).includes('table/Identities')).toBe(false);
        expect(boundaryOf(res, id).find((s: any) => s.Sid === 'BoundaryNeverWritesIdentities')).toMatchObject({ Effect: 'Deny', Resource: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' });
        // Its writes are the ingress limit rows alone.
        const writes = grantsOf(res, id).filter((s) => list(s.Action).some((a) => ['dynamodb:UpdateItem', 'dynamodb:PutItem'].includes(String(a))));
        const rows = id === slackRole ? ['ingress-ip#*', 'ingress-accepted#*', 'ingress-once#*'] : ['ingress-ip#*', 'ingress-once#*'];
        expect(writes.map((s) => s.Condition)).toEqual([{ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': rows } }]);
        // NO LIMIT ROW IS KEYED ON AN UNVERIFIED WORKSPACE OR USER.
        expect(text(grantsOf(res, id))).not.toMatch(/ingress-workspace|ingress-user/);
      }
    });

    it('C6 (Phase 5): the Zoom ingress relays as its classification\'s relay alone, into its classification\'s conversations, under the archived deny, and its boundary holds the same', () => {
      const own = grantsOf(res, zoomRole);
      const chime = own.filter((s) => list(s.Action).some((a) => String(a).startsWith('chime:')));
      // NO PERSON AS A BEARER: the relay's own user, and channels tagged its classification; an existence read of a user alone.
      expect(chime.find((s) => s.Sid === 'AsItsClassificationsRelay').Resource).toBe('arn:aws:chime:us-east-1:111122223333:app-instance/test/user/ae-transcriber-premium');
      expect(chime.find((s) => s.Sid === 'IntoItsClassificationsConversations')).toMatchObject({ Resource: 'arn:aws:chime:us-east-1:111122223333:app-instance/test/channel/*', Condition: { StringEquals: { 'aws:ResourceTag/classification': 'premium' } } });
      expect(chime.find((s) => s.Sid === 'WhetherAPersonExists').Action).toBe('chime:DescribeAppInstanceUser');
      expect([...new Set(chime.flatMap((s) => list(s.Action)))].sort()).toEqual(['chime:DescribeAppInstanceUser', 'chime:DescribeChannelMembership', 'chime:SendChannelMessage']);
      expect(list(res[zoomRole].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement)).find((s: any) => s.Sid === 'DenyWriteOnArchivedChannel')).toMatchObject({ Effect: 'Deny', Condition: { StringEquals: { 'aws:ResourceTag/archived': 'true' } } });
      // ITS OWN MEETINGS' WATCHED KEYS AND ITS OWN LINKED ACCOUNTS, read by key; Identities never written.
      expect(own.find((s) => s.Sid === 'ItsMeetingsWatchedKeysAlone').Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['watch#ref#premium#zoom-premium#*'] } });
      expect(own.find((s) => s.Sid === 'ItsOwnLinkedAccountsAlone')).toMatchObject({ Action: 'dynamodb:GetItem', Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['zoom-premium|*'] } } });
      // A MEETING'S WATCH ENDS ONCE ITS TRANSCRIPT IS KEPT (P5-L1): its own meetings' watched keys alone.
      expect(own.find((s) => s.Sid === 'EndsItsMeetingsWatchesAlone')).toMatchObject({ Action: 'dynamodb:DeleteItem', Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['watch#ref#premium#zoom-premium#*'] } } });
      // A TRANSCRIPT UNDER THE RELAY'S OWN SEGMENT of its classification's uploads, written and never read (tenet D15).
      const put = own.find((s) => s.Sid === 'WriteATranscriptAlone');
      expect(put.Action).toBe('s3:PutObject');
      expect(text(put.Resource)).toMatch(/attachments\/premium\/\*\/ae-transcriber-premium\/\*/);
      expect(own.some((s) => list(s.Action).includes('s3:GetObject'))).toBe(false);
      // THE BOUNDARY: each of those, the archived deny, and nothing that bears a person.
      const boundary = boundaryOf(res, zoomRole);
      for (const sid of ['AsItsClassificationsRelay', 'IntoItsClassificationsConversations', 'ItsMeetingsWatchedKeysAlone', 'ItsOwnLinkedAccountsAlone', 'WriteATranscriptAlone', 'DenyWriteOnArchivedChannel']) {
        expect([sid, !!boundary.find((s: any) => s.Sid === `Boundary${sid}`)]).toEqual([sid, true]);
      }
      expect(text(boundary.filter((s: any) => s.Effect === 'Allow' && list(s.Action).includes('chime:SendChannelMessage')).flatMap((s: any) => list(s.Resource)))).not.toMatch(/user\/\*/);
    });

    it('C6: each ingress boundary allows exactly its own resources: no allow names every resource', () => {
      for (const id of [slackRole, zoomRole]) {
        const allows = boundaryOf(res, id).filter((s: any) => s.Effect === 'Allow' && !list(s.Action).every((a) => String(a).startsWith('logs:')));
        expect(allows.length).toBeGreaterThan(0);
        expect([id, allows.filter((s: any) => list(s.Resource).includes('*')).map((s: any) => s.Sid)]).toEqual([id, []]);
      }
      const queue = boundaryOf(res, slackRole).find((s: any) => s.Sid === 'BoundaryItsQueue');
      expect(list(queue.Resource)).toEqual([{ 'Fn::GetAtt': [expect.stringMatching(/^SlackDeliveriesslackpremium/), 'Arn'] }]);
      // THE ZOOM ROUTE SENDS TO ITS TRANSCRIPT STEPS' DEAD-LETTER QUEUE ALONE.
      expect(boundaryOf(res, zoomRole).filter((s: any) => list(s.Action).includes('sqs:SendMessage')).flatMap((s: any) => list(s.Resource)).map(text)).toEqual([expect.stringMatching(/ZoomTranscriptJobsDlq/)]);
    });

    it("each salt is a webhook salt of its own, outside the telephony salt pattern the router's boundary names", () => {
      const names = Object.values(res).filter((r) => r.Type === 'AWS::SecretsManager::Secret').map((r) => text(r.Properties.Name));
      expect(names.filter((n) => /slack-premium|zoom-premium/.test(n))).toEqual([expect.stringContaining('connector/slack-premium/webhook-salt'), expect.stringContaining('connector/zoom-premium/webhook-salt')]);
      expect(names.join()).not.toMatch(/(slack|zoom)-premium\/ingress-salt/);
    });

    it('the queue is FIFO, encrypted, TLS-only, deduplicated by the ingress and backed by a FIFO dead-letter queue', () => {
      const queues = Object.entries(res).filter(([, r]) => r.Type === 'AWS::SQS::Queue');
      const main = queues.find(([id]) => /^SlackDeliveriesslackpremium/.test(id))![1];
      expect(main.Properties).toMatchObject({ FifoQueue: true, ContentBasedDeduplication: false, SqsManagedSseEnabled: true });
      expect(main.Properties.RedrivePolicy.maxReceiveCount).toBe(5);
      const dlq = queues.find(([id]) => /^SlackDeliveriesDlq/.test(id))![1];
      expect(dlq.Properties.FifoQueue).toBe(true);
      const tls = Object.values(res).filter((r) => r.Type === 'AWS::SQS::QueuePolicy').map(text).join();
      expect(tls).toContain('aws:SecureTransport');
    });

    it("DENY: the queue refuses a send by any principal but its ingress's role", () => {
      const policy = Object.values(res).find((r) => r.Type === 'AWS::SQS::QueuePolicy' && text(r.Properties.Queues).includes('SlackDeliveriesslackpremium'))!;
      const only = list(policy.Properties.PolicyDocument.Statement).find((s: any) => s.Sid === 'OnlyItsIngressSends') as any;
      expect(only).toMatchObject({ Effect: 'Deny', Principal: { AWS: '*' }, Action: 'sqs:SendMessage' });
      expect(only.Condition.ArnNotEquals['aws:PrincipalArn']).toEqual({ 'Fn::GetAtt': [slackRole, 'Arn'] });
    });
  });
});
