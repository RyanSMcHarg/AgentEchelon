/**
 * THE PERSON VEND BEARS ONLY THE PERSON ITS EVIDENCE NAMES (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-PERSON-MESSAGES
 * 6.3 and section 8, "Option B, synth"). Synthesized, no bundling.
 *
 *  - the posting role `connector-person-<classification>` trusts the vend's role alone, only with the four session tags (its own
 *    classification, `via=slack`, a person and a conversation, and no other key); grants `chime:SendChannelMessage` alone, into
 *    `channel/${aws:PrincipalTag/conversation}` tagged with its classification and bearing `user/${aws:PrincipalTag/person}`; under a
 *    boundary of the same statements;
 *  - the vend's role assumes that role alone, reads its connectors' signing secrets and salts alone, never writes `Identities`,
 *    invokes its extractor alone, and holds no send; its boundary refuses every other secret, role and function;
 *  - no other role in the stack can assume the posting role or send bearing a person;
 *  - the vend consumes its connector's queue, and serves a `handshake` alias that the connector's ingress alone may invoke;
 *  - one vend per classification: two slack connectors of two classifications make two vends, each with only its own secret;
 *  - the card-press role `connector-task-<classification>` trusts the vend's role alone with the same four tags, and may call the
 *    surface press route for its classification, its tagged person and its tagged conversation alone, under a boundary of the same;
 *  - the surface sender holds its own bot token alone, reads its own connector's Slack watches and linked accounts alone, and
 *    serves a `mirror` and a `vend` alias; the vend may invoke the `vend` alias alone, and mints link tokens by key alone.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';

const ENV = { account: '111122223333', region: 'us-east-1' };
const SLACK = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } };
const SLACK_BASIC = { id: 'slack-basic', vendor: 'slack', slack: { classification: 'basic', teamIds: ['T0STRATUM'], appIds: ['A0ADVISOR'] } };

type Res = { Type: string; Properties: any };
const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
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
const roleId = (res: Record<string, Res>, prefix: string) => Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith(prefix))!;
function grantsOf(res: Record<string, Res>, id: string): any[] {
  const inline = list(res[id].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement));
  const attached = Object.values(res).filter((r) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && list(r.Properties.Roles).some((x: any) => x?.Ref === id))
    .flatMap((r) => list(r.Properties.PolicyDocument.Statement));
  return [...inline, ...attached];
}
const boundaryOf = (res: Record<string, Res>, id: string): any[] => list(res[res[id].Properties.PermissionsBoundary.Ref].Properties.PolicyDocument.Statement);

describe('the posting role and the vend', () => {
  const res = synth([SLACK]);
  const person = roleId(res, 'ConnectorPersonRolepremium');
  const vend = roleId(res, 'PersonVendRolepremium');

  it('the posting role trusts the vend alone, and only with the four tags, its own classification and via', () => {
    const trust = list(res[person].Properties.AssumeRolePolicyDocument.Statement);
    expect(trust.every((s: any) => text(s.Principal) === text({ AWS: { 'Fn::GetAtt': [vend, 'Arn'] } }))).toBe(true);
    const assume = trust.find((s: any) => s.Action === 'sts:AssumeRole');
    expect(assume.Condition).toEqual({
      StringEquals: { 'aws:RequestTag/classification': 'premium', 'aws:RequestTag/via': 'slack' },
      Null: { 'aws:RequestTag/person': 'false', 'aws:RequestTag/conversation': 'false' },
      'ForAllValues:StringEquals': { 'aws:TagKeys': ['person', 'classification', 'conversation', 'via'] },
    });
    expect(trust.find((s: any) => s.Action === 'sts:TagSession').Condition['ForAllValues:StringEquals']).toEqual({ 'aws:TagKeys': ['person', 'classification', 'conversation', 'via'] });
    expect(res[person].Properties.RoleName).toMatch(/-connector-person-premium$/);
  });

  it('grants one send, into its tagged conversation of its classification, bearing its tagged person, under a boundary of the same', () => {
    const all = grantsOf(res, person);
    const grants = all.filter((s: any) => s.Effect !== 'Deny');
    // A SEND, AND AN UPDATE OR REDACTION OF THE PERSON'S OWN MESSAGE (owner, 'Follow, own messages only'): never a delete, which only
    // the admin plane is vended; a Slack delete is a redaction here.
    expect([...new Set(grants.flatMap((s: any) => list(s.Action)))].sort()).toEqual(['chime:RedactChannelMessage', 'chime:SendChannelMessage', 'chime:UpdateChannelMessage']);
    expect(JSON.stringify(grants)).not.toContain('chime:DeleteChannelMessage');
    expect(all.find((s: any) => s.Sid === 'NeverDeletesAMessage')).toMatchObject({ Effect: 'Deny', Action: 'chime:DeleteChannelMessage', Resource: '*' });
    // Every one of them bears the tagged person alone.
    expect(list(grants.find((s: any) => s.Sid === 'BearingTheTaggedPerson').Action).sort()).toEqual(['chime:RedactChannelMessage', 'chime:SendChannelMessage', 'chime:UpdateChannelMessage']);
    // An archived conversation is read-only for it, as for every chat-plane writer (ADR-017).
    expect(all.find((s: any) => s.Sid === 'DenyWriteOnArchivedChannel')).toMatchObject({ Effect: 'Deny', Condition: { StringEquals: { 'aws:ResourceTag/archived': 'true' } } });
    const channel = grants.find((s: any) => s.Sid === 'SendIntoTheTaggedConversation');
    expect(text(channel.Resource)).toContain('/channel/${aws:PrincipalTag/conversation}');
    expect(channel.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/classification': 'premium' } });
    expect(text(grants.find((s: any) => s.Sid === 'BearingTheTaggedPerson').Resource)).toContain('/user/${aws:PrincipalTag/person}');
    const boundary = boundaryOf(res, person);
    expect([...new Set(boundary.flatMap((s: any) => list(s.Action)))].sort()).toEqual(['chime:RedactChannelMessage', 'chime:SendChannelMessage', 'chime:UpdateChannelMessage']);
    expect(text(boundary)).toContain('${aws:PrincipalTag/conversation}');
  });

  it('the vend assumes its posting and card-press roles alone, reads its own secrets alone, holds no send and never writes Identities', () => {
    const grants = grantsOf(res, vend).filter((s: any) => s.Effect !== 'Deny');
    const actions = grants.flatMap((s: any) => list(s.Action));
    expect(actions).not.toContain('chime:SendChannelMessage');
    expect(grants.filter((s: any) => list(s.Action).some((a: string) => a.startsWith('sts:'))).flatMap((s: any) => list(s.Resource)))
      .toEqual([{ 'Fn::GetAtt': [person, 'Arn'] }, { 'Fn::GetAtt': [roleId(res, 'ConnectorTaskRolepremium'), 'Arn'] }]);
    // Its one function besides its extractor: its surface sender's `vend` alias; its one write besides its grants: a link token by key.
    expect(text(grants.find((s: any) => s.Sid === 'ItsSurfaceSendersNoticeAlone').Resource)).toMatch(/surface-sender-slack-premium:vend"/);
    expect(grants.find((s: any) => s.Sid === 'MintsALinkToken')).toMatchObject({ Action: 'dynamodb:PutItem', Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-link#*'] } } });
    const secrets = grants.filter((s: any) => list(s.Action).includes('secretsmanager:GetSecretValue')).flatMap((s: any) => list(s.Resource)).map(text);
    expect(secrets.some((r) => r.includes('connector/slack-premium/signing-secret-??????'))).toBe(true);
    expect(secrets.every((r) => /signing-secret|SlackIngressSalt/.test(r))).toBe(true);
    const boundary = boundaryOf(res, vend);
    expect(boundary.find((s: any) => s.Sid === 'BoundaryOnlyItsPostingAndPressRoles')).toMatchObject({ Effect: 'Deny', Action: 'sts:*' });
    expect(boundary.find((s: any) => s.Sid === 'BoundaryOnlyItsOwnSecrets')).toMatchObject({ Effect: 'Deny' });
    expect(boundary.find((s: any) => s.Sid === 'BoundaryNeverWritesIdentities')).toMatchObject({ Effect: 'Deny', Resource: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' });
    const invokeDeny = boundary.find((s: any) => s.Sid === 'BoundaryOnlyItsExtractorAndNotices');
    expect(invokeDeny).toMatchObject({ Effect: 'Deny' });
    // LAMBDA AUTHORIZES AN ALIAS INVOKE AGAINST THE VERSION BEHIND IT TOO: the deny excepts the version the sender's `vend` alias points
    // to, or every notice is refused (dev, 2026-12-01: AccessDenied on `surface-sender-slack:1`). The grant still names the alias alone.
    const versionsExcepted = list(invokeDeny.NotResource).filter((r: any) => r?.Ref && (res as any)[r.Ref]?.Type === 'AWS::Lambda::Version').map((r: any) => r.Ref);
    expect(versionsExcepted).toHaveLength(1);
    const senderFn = (res as any)[versionsExcepted[0]].Properties.FunctionName;
    expect(text(senderFn)).toMatch(/SurfaceSender/);
    // The grant names the `vend` alias and the same version, which Lambda authorizes the alias's call against, and nothing else.
    const noticeGrant = list(grants.find((s: any) => s.Sid === 'ItsSurfaceSendersNoticeAlone').Resource);
    expect(noticeGrant.filter((r: any) => typeof r === 'string' || !r?.Ref).map(text).every((r: string) => /:vend"?$/.test(r))).toBe(true);
    expect(noticeGrant.filter((r: any) => r?.Ref).map((r: any) => r.Ref)).toEqual(versionsExcepted);
  });

  it('the vend may invoke its extractor as Lambda authorizes an unqualified call, at $LATEST, and no other function', () => {
    // LAMBDA EVALUATES AN UNQUALIFIED INVOKE AGAINST `<arn>:$LATEST` (dev, 2026-12-09: the boundary's deny refused every Slack message
    // while it excepted the bare ARN alone). The grant and the boundary each name the function and its own qualifiers.
    const extractorFn = Object.keys(res).find((k) => k.startsWith('PersonExtractorpremium') && (res as any)[k].Type === 'AWS::Lambda::Function')!;
    const arn = { 'Fn::GetAtt': [extractorFn, 'Arn'] };
    const qualified = { 'Fn::Join': ['', [arn, ':*']] };
    const grant = grantsOf(res, vend).find((s: any) => s.Sid === 'ItsExtractorAlone');
    expect(list(grant.Resource)).toEqual([arn, qualified]);
    const deny = boundaryOf(res, vend).find((s: any) => s.Sid === 'BoundaryOnlyItsExtractorAndNotices');
    expect(list(deny.NotResource)).toEqual(expect.arrayContaining([arn, qualified]));
    // DENY: no other function's ARN is excepted by a wildcard, so the qualifier form reaches this extractor alone.
    expect(list(deny.NotResource).map(text).filter((r: string) => r.includes('*'))).toEqual([text(qualified)]);
  });

  it('the vend reads a Slack author\'s account and groups on its own pool, so a person an issuer clears by groups is admitted', () => {
    const reads = grantsOf(res, vend).filter((s: any) => s.Effect !== 'Deny' && list(s.Action).some((a: string) => a.startsWith('cognito-idp:')));
    const actions = new Set(reads.flatMap((s: any) => list(s.Action)));
    expect(actions.has('cognito-idp:AdminGetUser')).toBe(true);
    expect(actions.has('cognito-idp:AdminListGroupsForUser')).toBe(true);
    const groups = reads.find((s: any) => list(s.Action).includes('cognito-idp:AdminListGroupsForUser'));
    expect(list(groups.Resource).map(text)).toEqual([text('arn:aws:cognito-idp:us-east-1:111122223333:userpool/us-east-1_Self')]);
    expect(list(boundaryOf(res, vend).find((s: any) => s.Sid === 'BoundaryTheActionsTheVendTakes').Action)).toContain('cognito-idp:AdminListGroupsForUser');
  });

  it('the card-press role trusts the vend alone with the four tags, and may call the press route for its tagged person and conversation alone', () => {
    const task = roleId(res, 'ConnectorTaskRolepremium');
    expect(res[task].Properties.RoleName).toMatch(/-connector-task-premium$/);
    const trust = list(res[task].Properties.AssumeRolePolicyDocument.Statement);
    expect(trust.every((s: any) => text(s.Principal) === text({ AWS: { 'Fn::GetAtt': [vend, 'Arn'] } }))).toBe(true);
    expect(trust.find((s: any) => s.Action === 'sts:AssumeRole').Condition['ForAllValues:StringEquals']).toEqual({ 'aws:TagKeys': ['person', 'classification', 'conversation', 'via'] });
    const grants = grantsOf(res, task);
    expect(grants.flatMap((s: any) => list(s.Action))).toEqual(['execute-api:Invoke']);
    expect(text(grants[0].Resource)).toContain('/POST/surface/premium/people/${aws:PrincipalTag/person}/conversations/${aws:PrincipalTag/conversation}/press');
    expect(boundaryOf(res, task).flatMap((s: any) => list(s.Action))).toEqual(['execute-api:Invoke']);
  });

  it('the surface sender holds its own bot token alone and reads its own watches and linked accounts alone, behind two aliases', () => {
    const sender = roleId(res, 'SurfaceSenderRoleslackpremium');
    const grants = grantsOf(res, sender).filter((s: any) => s.Effect !== 'Deny' && s.Sid);
    expect(text(grants.find((s: any) => s.Sid === 'ItsBotTokenAlone').Resource)).toContain('connector/slack-premium/bot-token-??????');
    expect(grants.find((s: any) => s.Sid === 'ItsOwnSlackWatchesAlone').Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['watch#slack#premium#slack-premium#*'] } });
    expect(grants.find((s: any) => s.Sid === 'ItsOwnLinkedAccountsAlone').Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['slack-premium|*'] } });
    expect(grants.flatMap((s: any) => list(s.Action)).filter((a: string) => !a.startsWith('sqs:')).sort()).toEqual(['dynamodb:GetItem', 'dynamodb:GetItem', 'dynamodb:GetItem', 'dynamodb:GetItem', 'secretsmanager:GetSecretValue', 'ssm:GetParameter']);
    // THE STATUS MESSAGE IT MAY PIN (PLAN Phase 4b step 7): its own classification's status message index by the id and its expiry
    // alone, with a required projection, and its own connector's index rows by their ids alone.
    expect(grants.find((s: any) => s.Sid === 'ItsClassificationsStatusMessageIdsAlone').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['status-message#premium#*'] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'messageId', 'ttl'] }, StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' }, Null: { 'dynamodb:Attributes': 'false' },
    });
    // EVERY PROJECTED READ NAMES THE TABLE'S KEY, `channelArn`, which AWS requires of a `dynamodb:Attributes` grant, or it refuses every read.
    for (const st of grants.filter((x: any) => x.Condition?.['ForAllValues:StringEquals']?.['dynamodb:Attributes'] && /ChannelContext/.test(text(x.Resource)))) {
      expect(st.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toContain('channelArn');
    }
    // DENY: no conversation's row (where `statusMessage` carries a call's link and passcode) and no other classification's index, in
    // its grants or its boundary: every key it may read carries its own classification or its own connector.
    for (const doc of [grants, boundaryOf(res, sender)]) {
      expect(text(doc)).not.toContain('statusMessage');
      expect(text(doc)).not.toContain('/channel/');
    }
    const keys = grants.flatMap((s: any) => list(s.Condition?.['ForAllValues:StringLike']?.['dynamodb:LeadingKeys']));
    expect(keys.sort()).toEqual(['slack-premium|*', 'status-message#premium#*', 'surface-ref#slack-premium#*', 'watch#slack#premium#slack-premium#*']);
    expect(grants.find((s: any) => s.Sid === 'ItsOwnMessageIndexAlone').Condition).toMatchObject({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-ref#slack-premium#*'] }, 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'messageRef', 'channel'] },
    });
    // ITS DURABLE DELETES ALONE: the queue it consumes through its own alias.
    expect(text(grants.find((s: any) => s.Sid === 'ItsDurableDeletesAlone').Resource)).toContain('SurfaceDeletesslackpremium');
    const aliases = Object.values(res).filter((r) => r.Type === 'AWS::Lambda::Alias').map((r) => r.Properties.Name).sort();
    expect(aliases).toEqual(['deletes', 'handshake', 'mirror', 'unlink', 'vend']);
    // The bot token has one holder.
    const holders = Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role' && grantsOf(res, k).some((s: any) => s.Effect !== 'Deny' && text(s).includes('bot-token')));
    expect(holders).toEqual([sender]);
  });

  it('DENY: no other role can assume the posting or card-press role, send, or bear a person', () => {
    for (const id of Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role' && k !== person && k !== vend)) {
      const grants = grantsOf(res, id).filter((s: any) => s.Effect !== 'Deny');
      expect([id, grants.some((s: any) => text(s.Resource).includes(person) || text(s.Resource).includes('ConnectorTaskRole'))]).toEqual([id, false]);
      expect([id, grants.flatMap((s: any) => list(s.Action)).includes('chime:SendChannelMessage')]).toEqual([id, false]);
    }
  });

  it('the vend consumes its queue and serves a handshake alias that its ingress alone may invoke', () => {
    const mapping = Object.values(res).find((r) => r.Type === 'AWS::Lambda::EventSourceMapping' && JSON.stringify(r.Properties.EventSourceArn).includes('SlackDeliveries'))!;
    expect(text(mapping.Properties.EventSourceArn)).toContain('SlackDeliveriesslackpremium');
    expect(mapping.Properties.FunctionResponseTypes).toEqual(['ReportBatchItemFailures']);
    const alias = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Alias' && r.Properties.Name === 'handshake');
    expect(alias).toBeDefined();
    const invokers = Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role'
      && grantsOf(res, k).some((s: any) => s.Effect !== 'Deny' && list(s.Action).includes('lambda:InvokeFunction') && text(s.Resource).includes('person-vend-premium')));
    expect(invokers).toEqual([roleId(res, 'SlackIngressRole')]);
    const resource = grantsOf(res, invokers[0]).find((s: any) => s.Sid === 'ItsVendsHandshakeAlone').Resource;
    expect(text(resource)).toMatch(/person-vend-premium:handshake"/);
  });

  it('nothing at the ingress is granted the signing secret: the vend is its one holder', () => {
    const holders = Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role' && grantsOf(res, k).some((s: any) => s.Effect !== 'Deny' && text(s).includes('signing-secret')));
    expect(holders).toEqual([vend]);
  });
});

describe('one vend per classification', () => {
  it('two connectors of two classifications make two vends, each holding its own connector\'s secret alone', () => {
    const res = synth([SLACK, SLACK_BASIC]);
    for (const [cls, own, other] of [['premium', 'slack-premium', 'slack-basic'], ['basic', 'slack-basic', 'slack-premium']]) {
      const vend = roleId(res, `PersonVendRole${cls}`);
      const t = text(grantsOf(res, vend).filter((s: any) => s.Effect !== 'Deny'));
      expect([cls, t.includes(`connector/${own}/signing-secret`), t.includes(`connector/${other}/signing-secret`)]).toEqual([cls, true, false]);
    }
  });
});
