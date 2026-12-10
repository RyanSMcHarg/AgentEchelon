/**
 * A RECORD DELIVERED TWICE PLACES ONE CALL AND SENDS ONE TEXT (SPEC-TELEPHONY FR1, FR16; DESIGN-TELEPHONY sections 3 and 4).
 *
 * The notification bridge reads the message stream, which delivers a record at least once: a batch is retried whole, and a
 * record can arrive again. Before the call selector runs `placeCall`, and before the SMS selector texts, the bridge takes that
 * transport's send for the record's message id once (`takeDeliveryOnce`, `takeOnce` with `notify-once#` rows): a conditional
 * write keyed by the salted hash of the message id and the transport, expiring after the stream's retention.
 *
 *  - The first delivery places the call and sends the text.
 *  - DENY: the same record delivered again places nothing and texts nobody.
 *  - DENY: a record without a message id, a store that cannot answer, or no salt sends nothing (fails closed).
 *  - At synth: the bridge writes the abuse-controls table's `notify-once#` rows alone.
 */
import * as cdk from 'aws-cdk-lib';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';

const mockItems = new Map<string, number>();
let mockStoreDown = false;
const mockWrites: Array<{ pk: string; prefix: string }> = [];

jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return {
    ...actual,
    DynamoDBDocumentClient: {
      from: () => ({
        send: async (cmd: { input: { Key: { pk: string }; ConditionExpression: string; ExpressionAttributeValues: Record<string, number> } }) => {
          if (mockStoreDown) throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
          const { pk } = cmd.input.Key;
          const now = cmd.input.ExpressionAttributeValues[':now'];
          const held = mockItems.get(pk);
          // `attribute_not_exists(pk) OR #ttl < :now`, as the store evaluates it.
          if (held !== undefined && !(held < now)) throw Object.assign(new Error('taken'), { name: 'ConditionalCheckFailedException' });
          mockItems.set(pk, cmd.input.ExpressionAttributeValues[':ttl']);
          mockWrites.push({ pk, prefix: pk.split('#')[0] });
          return {};
        },
      }),
    },
  };
});
jest.mock('@aws-sdk/client-secrets-manager', () => {
  const actual = jest.requireActual('@aws-sdk/client-secrets-manager');
  return { ...actual, SecretsManagerClient: class { async send() { return { SecretString: 'the-connectors-salt' }; } } };
});
jest.mock('../../lambda/src/lib/trusted-issuers', () => ({
  ...jest.requireActual('../../lambda/src/lib/trusted-issuers'),
  trustedIssuers: () => [{ directory: 'cognito' }],
}));
jest.mock('../../lambda/src/lib/channel-notify', () => ({
  ...jest.requireActual('../../lambda/src/lib/channel-notify'),
  fanOutChannelNotification: async () => ({ emailed: [], skipped: [], failed: [] }),
}));

import { notifyOnDelivery, NOTIFY_ONCE_TTL_SECONDS } from '../../lambda/src/lib/notify-on-delivery';
import { NotificationStack } from '../../lib/stacks/notification-stack';
import { assistantClassifications } from '../../lib/config/profiles';
import { SHARED_SSM } from '../../lib/stacks/agent-classification-common';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: 'standard' };

/** A technician's own message asking for a call and a text to the one customer it mentions. */
function record(over: Record<string, unknown> = {}) {
  return {
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: {
      MessageId: 'msg-1', ChannelArn: ROOM, Sender: { Arn: TECH }, Type: 'STANDARD',
      Content: encodeURIComponent('Calling @<Casey|customer>'),
      Metadata: JSON.stringify({ notify: { call: true, sms: true } }),
      ...over,
    },
  } as never;
}

function selectors() {
  const call = jest.fn(async () => ({ placed: true as const, legs: [`CA${'a'.repeat(32)}`, `CA${'b'.repeat(32)}`] as [string, string] }));
  const text = jest.fn(async () => ({ texted: [`${APP}/user/customer`], skipped: [], failed: [] }));
  return { call, text, deps: { call: call as never, text: text as never } };
}

describe('a record delivered twice places one call and sends one text', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    mockItems.clear();
    mockWrites.length = 0;
    mockStoreDown = false;
    process.env.NOTIFY_ONCE_TABLE = 'abuse-controls';
    process.env.TWILIO_SMS = JSON.stringify({
      connectorId: 'fs-twilio', ...TELEPHONY, accountSid: `AC${'0'.repeat(32)}`, authTokenSecret: 'auth', saltSecret: 'salt',
    });
  });
  afterAll(() => { process.env = saved; });

  it('the first delivery places the call and sends the text, each taken once under `notify-once#`', async () => {
    const s = selectors();
    await notifyOnDelivery(record(), s.deps);
    expect(s.call).toHaveBeenCalledTimes(1);
    expect(s.text).toHaveBeenCalledTimes(1);
    expect(mockWrites.map((w) => w.prefix)).toEqual(['notify-once', 'notify-once']);
    // Keyed by the salted hash, never the message id itself.
    expect(mockWrites.every((w) => !w.pk.includes('msg-1'))).toBe(true);
    expect(NOTIFY_ONCE_TTL_SECONDS).toBeGreaterThan(24 * 3600);
  });

  it('DENY: the same record delivered again places nothing and texts nobody', async () => {
    const s = selectors();
    await notifyOnDelivery(record(), s.deps);
    await notifyOnDelivery(record(), s.deps);
    await notifyOnDelivery(record(), s.deps);
    expect(s.call).toHaveBeenCalledTimes(1);
    expect(s.text).toHaveBeenCalledTimes(1);
  });

  it('another message is its own send', async () => {
    const s = selectors();
    await notifyOnDelivery(record(), s.deps);
    await notifyOnDelivery(record({ MessageId: 'msg-2' }), s.deps);
    expect(s.call).toHaveBeenCalledTimes(2);
    expect(s.text).toHaveBeenCalledTimes(2);
  });

  it('DENY: no message id, a store that cannot answer, an unconfigured store or no salt sends nothing', async () => {
    const s = selectors();
    await notifyOnDelivery(record({ MessageId: undefined }), s.deps);
    mockStoreDown = true;
    await notifyOnDelivery(record({ MessageId: 'msg-3' }), s.deps);
    mockStoreDown = false;
    delete process.env.NOTIFY_ONCE_TABLE;
    await notifyOnDelivery(record({ MessageId: 'msg-4' }), s.deps);
    process.env.NOTIFY_ONCE_TABLE = 'abuse-controls';
    delete process.env.TWILIO_SMS;
    await notifyOnDelivery(record({ MessageId: 'msg-5' }), s.deps);
    expect(s.call).not.toHaveBeenCalled();
    expect(s.text).not.toHaveBeenCalled();
  });
});

describe('the bridge takes a send once at synth, with a twilio connector', () => {
  const app = new cdk.App({ context: {
    [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY }],
  } });
  const env = { account: '111122223333', region: 'us-east-1' };
  const host = new cdk.Stack(app, 'Host', { env });
  const stack = new NotificationStack(app, 'N', {
    env, appInstanceArn: APP, userPoolId: 'us-east-1_PRIMARY', classifications: assistantClassifications(),
    senderEmail: 'assistant@example.com', appUrl: 'https://app.example.com', notifyBridge: true,
    messageStream: kinesis.Stream.fromStreamArn(host, 'S', 'arn:aws:kinesis:us-east-1:111122223333:stream/s'),
    tokens: dynamodb.Table.fromTableArn(host, 'T', 'arn:aws:dynamodb:us-east-1:111122223333:table/tokens'),
  });
  const json = Template.fromStack(stack).toJSON() as { Resources: Record<string, { Type: string; Properties: any }>; Parameters?: Record<string, { Default?: string }> };

  it('writes the abuse-controls table\'s `notify-once#` rows alone, by its published name and ARN', () => {
    const [, bridge] = Object.entries(json.Resources).find(([, r]) => r.Type === 'AWS::Lambda::Function' && r.Properties.Environment?.Variables?.TWILIO_SMS)!;
    const roleId = /"Fn::GetAtt":\["([^"]+)"/.exec(JSON.stringify(bridge.Properties.Role))![1];
    const statements = Object.values(json.Resources)
      .filter((r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles).includes(roleId))
      .flatMap((r) => r.Properties.PolicyDocument.Statement as Array<{ Sid?: string; Action: unknown; Resource: unknown; Condition?: any }>);
    const once = statements.find((s) => s.Sid === 'ARecordsSendTakenOnce')!;
    expect(once.Action).toBe('dynamodb:UpdateItem');
    expect(once.Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['notify-once#*'] } });
    const params = JSON.stringify(json.Parameters ?? {});
    expect(params).toContain(SHARED_SSM.abuseControlsArn);
    expect(params).toContain(SHARED_SSM.abuseControlsName);
    expect(bridge.Properties.Environment.Variables.NOTIFY_ONCE_TABLE).toBeDefined();
  });
});
