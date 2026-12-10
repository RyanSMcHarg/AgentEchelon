/**
 * A SURFACE BINDING ENDS BY A MARK, AND ITS ALARMS REACH THE ADMINS (integrated edition PLAN, Phase 4b; re-check of 2026-11-25).
 * Synthesized, no bundling.
 *
 *  - the link routes end an unlinked account's direct bindings by the `ended` mark alone: an update of that one attribute on a
 *    direct conversation's top-level watch of their own token-linking connector at its classification, never a delete, never a
 *    private thread's watch (denied), and never a conversation's `surfaces`;
 *  - the mirror marks its own connectors' direct watches ended by that one attribute, gives back a non-direct binding's bind claim
 *    of its own connectors alone, and claims each operator notice once;
 *  - the vend marks its own connector's index rows removed on the surface by that one attribute;
 *  - the bridge's log group is created with it, so the metric filter that counts an unqueued delete reads a log group the stack
 *    owns from the first deploy, and both delete alarms are said to the admins.
 */
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { NotificationStack } from '../lib/stacks/notification-stack';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';
import { VendorAccountLink } from '../lib/constructs/vendor-account-link';
import { assistantClassifications } from '../lib/config/profiles';
import { connectorRegistry } from '../lib/config/connectors';
import { SURFACE_INDEX_ROW_ATTRIBUTES } from '../lambda/src/lib/client-surface/surface';
import { unlinkRemovalDeps } from '../lambda/src/lib/client-surface/unlink-removal-deps';
import { SSMClient } from '@aws-sdk/client-ssm';

const ENV = { account: '111122223333', region: 'us-east-1' };
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const SLACK = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } };
type Res = Record<string, { Type: string; Properties: any }>;
const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const statements = (res: Res) => Object.values(res).filter((r) => ['AWS::IAM::Policy', 'AWS::IAM::ManagedPolicy', 'AWS::IAM::Role'].includes(r.Type))
  .flatMap((r) => [...list(r.Properties.PolicyDocument?.Statement), ...list(r.Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement))]);
const bySid = (res: Res, sid: string) => statements(res).filter((s: any) => s.Sid === sid);

/** Every attribute `unbindDirect`'s one write names (its key, what it sets, what its condition reads), from the command it sends. */
async function unbindDirectAttributes(): Promise<string[]> {
  process.env.CHANNEL_CONTEXT_PARAMETER = '/test/channel-context';
  const ssm = jest.spyOn(SSMClient.prototype, 'send').mockResolvedValue({ Parameter: { Value: 'ChannelContext' } } as never);
  const sent: Array<Record<string, any>> = [];
  const doc = { send: async (cmd: { input: Record<string, any> }) => { sent.push(cmd.input); return {}; } };
  try {
    expect(await unlinkRemovalDeps(doc as never, 'premium').unbindDirect!('slack-premium', 'T0STRATUM', 'D0JORDAN', 'U0JORDAN', `${APP}/channel/dm-1`)).toBe(true);
  } finally {
    ssm.mockRestore();
  }
  expect(sent).toHaveLength(1);
  const { Key: key, UpdateExpression: update, ConditionExpression: condition = '', ExpressionAttributeNames: names = {} } = sent[0];
  const named = new Set<string>(Object.keys(key));
  for (const token of `${update} ${condition}`.match(/(?<![:\w#])#?[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
    if (/^(SET|REMOVE|OR|AND|attribute_not_exists|attribute_exists)$/.test(token)) continue;
    named.add(token.startsWith('#') ? names[token] : token);
  }
  return [...named].sort();
}

describe('the link routes end a direct binding by its mark alone', () => {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [] } });
  const stack = new cdk.Stack(app, 'Identity', { env: ENV });
  const linking = connectorRegistry([SLACK], { isConversational: () => true, issuers: [] } as never, ['connectors']).runtime();
  new VendorAccountLink(stack, 'Link', {
    appInstanceArn: APP, selfPoolId: 'us-east-1_Self', resourcePrefix: 'ae', issuerIds: ['okta'], linking,
    identities: dynamodb.Table.fromTableArn(stack, 'I', 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities'),
    accessLog: dynamodb.Table.fromTableArn(stack, 'A', 'arn:aws:dynamodb:us-east-1:111122223333:table/AccessLog'),
  });
  const res = Template.fromStack(stack).toJSON().Resources as Res;

  it('updates the `ended` mark on its own connector\'s direct top-level watches alone', () => {
    const [end] = bySid(res, 'EndsAnUnlinkedAccountsDirectBindings');
    expect(end.Action).toBe('dynamodb:UpdateItem');
    expect(end.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['watch#slack#premium#slack-premium#*#D*']);
    // THE WATCH'S `room` AND `user`, which the mark's condition reads, are named, as an attribute a conditional write evaluates is accessed.
    expect(end.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'ended', 'room', 'user']);
  });

  it("names every attribute the end's own write reads or sets (`unbindDirect`), and no other", async () => {
    const [end] = bySid(res, 'EndsAnUnlinkedAccountsDirectBindings');
    const granted: string[] = end.Condition['ForAllValues:StringEquals']['dynamodb:Attributes'];
    expect(await unbindDirectAttributes()).toEqual([...granted].sort());
  });

  it('DENY: never a private thread\'s watch, never a delete of a watch, never a conversation\'s `surfaces`', () => {
    const [thread] = bySid(res, 'NeverAPrivateThreadsWatch');
    expect(thread).toMatchObject({ Effect: 'Deny', Condition: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['watch#slack#*:*'] } } });
    const all = JSON.stringify(statements(res).filter((s: any) => s.Effect !== 'Deny'));
    expect(bySid(res, 'AConversationsSurfacesEntry')).toEqual([]);
    expect(statements(res).some((s: any) => s.Effect !== 'Deny' && list(s.Action).includes('dynamodb:DeleteItem') && JSON.stringify(s).includes('watch#slack'))).toBe(false);
    expect(all).not.toContain('"surfaces"]},"StringEqualsIfExists"');
  });
});

describe('the mirror and its alarm', () => {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [SLACK] } });
  const host = new cdk.Stack(app, 'Host', { env: ENV });
  const stack = new NotificationStack(app, 'N', {
    env: ENV, appInstanceArn: APP, userPoolId: 'us-east-1_PRIMARY', classifications: assistantClassifications(),
    senderEmail: 'assistant@example.com', appUrl: 'https://app.example.com', notifyBridge: true,
    messageStream: kinesis.Stream.fromStreamArn(host, 'S', 'arn:aws:kinesis:us-east-1:111122223333:stream/s'),
    tokens: dynamodb.Table.fromTableArn(host, 'T', 'arn:aws:dynamodb:us-east-1:111122223333:table/tokens'),
  });
  const res = Template.fromStack(stack).toJSON().Resources as Res;

  it('marks its own connectors\' direct watches ended by that attribute alone, and gives back its own connectors\' bind claims alone', () => {
    const [mark] = bySid(res, 'MarksItsConnectorsDirectBindingsEnded');
    expect(mark.Action).toBe('dynamodb:UpdateItem');
    expect(mark.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['watch#slack#premium#slack-premium#*']);
    // THE WATCH'S `room`, which the mark's condition reads, is named, as an attribute a conditional write evaluates is accessed.
    expect(mark.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'ended', 'room']);
    const [end] = bySid(res, 'EndsItsConnectorsBindingsAlone');
    expect(end.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['watch#slack#premium#slack-premium#*', 'surface-bind#slack-premium#*']);
    expect(JSON.stringify(bySid(res, 'TheSurfaceIndexAndItsWatchesAlone'))).toContain('surface-remains#*');
  });

  it("writes a message's index row by its own fields alone: the key, the ids, the pin, an edit's instant, the expiry and the claim", () => {
    const [edit] = bySid(res, 'AMessagesIndexRowByItsFields');
    expect(edit.Action).toBe('dynamodb:UpdateItem');
    expect(edit.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['surface-ref#*']);
    expect(edit.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual([...SURFACE_INDEX_ROW_ATTRIBUTES]);
    // THE EDIT'S CONDITION READS `messageRef`, which is named.
    expect(SURFACE_INDEX_ROW_ATTRIBUTES).toEqual(expect.arrayContaining(['channelArn', 'messageRef', 'editedAt', 'pinned']));
    // A BOUND CHANNEL'S BOOKMARKS ROW (`surface-ref#`) IS CLAIMED BY A HOLDER TOKEN, which is named, so the claim is allowed.
    expect(SURFACE_INDEX_ROW_ATTRIBUTES).toEqual(expect.arrayContaining(['bookmarks', 'claimedAt', 'claimedBy', 'ttl']));
    expect(edit.Condition.StringEqualsIfExists['dynamodb:ReturnValues']).toBe('NONE');
  });

  it('A TARGETED MESSAGE\'S RETRY, which carries its words, is encrypted under a key only the bridge may use, and kept two hours', () => {
    const queues = Object.entries(res).filter(([, r]) => r.Type === 'AWS::SQS::Queue');
    const [, targeted] = queues.find(([, r]) => String(r.Properties.QueueName).endsWith('surface-mirror-targeted-retry'))!;
    const [, dlq] = queues.find(([, r]) => String(r.Properties.QueueName).endsWith('surface-mirror-targeted-retry-dlq'))!;
    const keyId = targeted.Properties.KmsMasterKeyId['Fn::GetAtt'][0];
    expect(res[keyId].Type).toBe('AWS::KMS::Key');
    expect(dlq.Properties.KmsMasterKeyId['Fn::GetAtt'][0]).toBe(keyId);
    expect(targeted.Properties.MessageRetentionPeriod).toBe(7200);
    expect(dlq.Properties.MessageRetentionPeriod).toBe(21600);
    // FIVE RECEIVES AT THE LONGEST WAIT (900 s) STAY INSIDE ITS RETENTION, so no retry expires before its dead-letter queue alarms.
    expect(targeted.Properties.RedrivePolicy.maxReceiveCount * 900).toBeLessThan(7200);
    // ONLY THE BRIDGE'S ROLE ENCRYPTS OR DECRYPTS WITH IT, short of a key policy change: the account administers the key, so CloudFormation
    // can update it, and holds no action that creates a grant around the policy.
    const keyStatements = list(res[keyId].Properties.KeyPolicy.Statement);
    const users = keyStatements.filter((st: any) => list(st.Action).some((a: string) => /^kms:(Decrypt|Encrypt|GenerateDataKey|\*)/.test(a)));
    expect(users).toHaveLength(1);
    expect(JSON.stringify(users[0].Principal)).toContain('NotificationBridge');
    expect(res[keyId].Properties.EnableKeyRotation).toBe(true);
    const admin = keyStatements.find((st: any) => st.Sid === 'TheAccountAdministersTheKey');
    expect(list(admin.Action)).toEqual(expect.arrayContaining(['kms:Put*', 'kms:Update*', 'kms:Delete*', 'kms:ScheduleKeyDeletion']));
    expect(list(admin.Action).filter((a: string) => a === 'kms:Create*' || a === 'kms:CreateGrant')).toEqual([]);
    // A MESSAGE'S MARK, by its own fields and its key alone.
    const [mark] = bySid(res, 'AMessagesMarkByItsFields');
    expect(mark.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['surface-mark#*']);
    expect(mark.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'removed', 'editedAt', 'targets', 'ttl']);
  });

  it('binds a conversation: its `surfaces` are written by that attribute and the row\'s key, which every attribute list must name', () => {
    const [surfaces] = bySid(res, 'AConversationsSurfacesAlone');
    expect(surfaces.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'surfaces']);
  });

  it('DENY: no write of the mirror\'s names an attribute list without the table\'s key, or the bind would be refused at its last write', () => {
    const mirror = statements(res).filter((st: any) => st.Effect !== 'Deny' && JSON.stringify(st.Resource).includes('ChannelContextTable') && list(st.Action).some((a: string) => /^dynamodb:(UpdateItem|PutItem|DeleteItem)$/.test(a)));
    const listed = mirror.filter((st: any) => st.Condition?.['ForAllValues:StringEquals']?.['dynamodb:Attributes']);
    expect(listed.length).toBeGreaterThan(0);
    for (const st of listed) expect([st.Sid, st.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']]).toEqual([st.Sid, expect.arrayContaining(['channelArn'])]);
  });

  it('counts an unqueued delete on a log group the stack creates, which the bridge writes to, and says the alarm to the admins', () => {
    const groups = Object.entries(res).filter(([, r]) => r.Type === 'AWS::Logs::LogGroup').map(([id]) => id);
    const [filter] = Object.values(res).filter((r) => r.Type === 'AWS::Logs::MetricFilter');
    expect(groups).toContain(filter.Properties.LogGroupName.Ref);
    const bridge = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties.LoggingConfig ?? {}).includes(filter.Properties.LogGroupName.Ref));
    expect(bridge).toBeDefined();
    const alarm = Object.values(res).find((r) => r.Type === 'AWS::CloudWatch::Alarm' && String(r.Properties.AlarmName ?? '').includes('surface-delete-not-queued'))!;
    expect(list(alarm.Properties.AlarmActions)).toHaveLength(1);
    expect(list(alarm.Properties.OKActions)).toHaveLength(1);
  });

  it('A RATE-LIMITED MESSAGE waits on a retry queue the bridge alone sends to and consumes, and its losses are said to the admins', () => {
    const queues = Object.entries(res).filter(([, r]) => r.Type === 'AWS::SQS::Queue');
    const [retryId, retry] = queues.find(([, r]) => r.Properties.QueueName === 'ae-surface-mirror-retry') ?? queues.find(([, r]) => String(r.Properties.QueueName).endsWith('surface-mirror-retry'))!;
    expect(retry.Properties.RedrivePolicy.maxReceiveCount).toBe(10);
    const policy = Object.values(res).find((r) => r.Type === 'AWS::SQS::QueuePolicy' && JSON.stringify(r.Properties.Queues).includes(retryId))!;
    expect(list(policy.Properties.PolicyDocument.Statement).find((st: any) => st.Sid === 'OnlyTheBridgeSends')).toMatchObject({ Effect: 'Deny', Action: 'sqs:SendMessage' });
    const mapping = Object.values(res).find((r) => r.Type === 'AWS::Lambda::EventSourceMapping' && JSON.stringify(r.Properties.EventSourceArn).includes(retryId))!;
    expect(mapping.Properties.FunctionResponseTypes).toEqual(['ReportBatchItemFailures']);
    // ONE RETRY AN INVOCATION, so a batch never outlives the bridge's own timeout.
    expect(mapping.Properties.BatchSize).toBe(1);
    const [own] = bySid(res, 'ItsOwnRetries');
    expect(list(own.Action)).toEqual(['sqs:SendMessage', 'sqs:ChangeMessageVisibility']);
    expect(JSON.stringify(own.Resource)).toContain(retryId);
    for (const name of ['surface-mirror-retries-lost', 'surface-retry-not-queued']) {
      const alarm = Object.values(res).find((r) => r.Type === 'AWS::CloudWatch::Alarm' && JSON.stringify(r.Properties.AlarmName ?? '').includes(name))!;
      expect(list(alarm.Properties.AlarmActions)).toHaveLength(1);
    }
  });
});

describe('the connector\'s undone deletes, and the vend\'s mark', () => {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [SLACK] } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: ENV, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  const res = Template.fromStack(stack).toJSON().Resources as Res;

  it('says the undone-deletes alarm to the admins', () => {
    const alarm = Object.values(res).find((r) => r.Type === 'AWS::CloudWatch::Alarm' && JSON.stringify(r.Properties.AlarmName ?? '').includes('surface-deletes-undone'))!;
    expect(list(alarm.Properties.AlarmActions)).toHaveLength(1);
  });

  it('the vend marks its own connector\'s index rows removed on the surface by that attribute alone', () => {
    const [mark] = bySid(res, 'MarksItsOwnPostsRemovedOnTheSurface');
    expect(mark.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['surface-ref#slack-premium#*']);
    expect(mark.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'removedOnSurface', 'fromSurface']);
  });
});
