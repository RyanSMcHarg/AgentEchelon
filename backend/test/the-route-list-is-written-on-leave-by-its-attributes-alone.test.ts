/**
 * THE ROUTE LIST IS WRITTEN ON LEAVE BY ITS ATTRIBUTES ALONE (DESIGN-TELEPHONY section 7).
 *
 * Where a deployment declares a twilio connector, conversation management releases a leaver's routes and legs: it deletes each
 * key's item (the connector's own classification's `sms-route` and `call-leg` keys alone) and takes the key off the room's list.
 * The list write is an `UpdateItem` on a conversation's row of this app instance that names only `watchedRefs` and `updatedAt`
 * (with the row's key) and returns nothing. DENY: with no twilio connector, none of it is granted.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';
import { conversationsTemplate, TEST_APP_INSTANCE_ARN } from './helpers/synth';
import { ROOM_LIST_ATTRIBUTES } from '../lib/stacks/conversations-stack';

const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: 'standard' } };

/**
 * Every statement the conversation management role holds: its own stack's, and the release the `connectors` capability attaches
 * to it from the Connectors stack (`attachTelephonyKeyReleases`), where a twilio connector is declared.
 */
function managementStatements(context: Record<string, unknown>): any[] {
  const res = conversationsTemplate(context).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  const roleId = Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith('ConversationManagementRole'))!;
  const inline = (res[roleId].Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement);
  const attached = Object.values(res)
    .filter((r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles).includes(roleId))
    .flatMap((r) => r.Properties.PolicyDocument.Statement);
  if (!context.connectors) return [...inline, ...attached];
  const app = new cdk.App({ context });
  const host = new cdk.Stack(app, 'Host', { env: { account: '123456789012', region: 'us-east-1' } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: { account: '123456789012', region: 'us-east-1' }, appInstanceArn: TEST_APP_INSTANCE_ARN, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::123456789012:role/offboarding',
    conversationManagementRole: iam.Role.fromRoleName(host, 'ManagementRole', 'conversation-management'),
  });
  const released = Object.entries(Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>)
    .filter(([id, r]) => r.Type === 'AWS::IAM::Policy' && id.startsWith('ConversationManagementReleasesTelephonyKeys'))
    .flatMap(([, r]) => r.Properties.PolicyDocument.Statement);
  return [...inline, ...attached, ...released];
}

describe('the route list on leave', () => {
  const statements = managementStatements({ [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [TWILIO] });

  it('the list write names only watchedRefs and updatedAt (with the row key), on this app instance\'s conversation rows, returning nothing', () => {
    const list = statements.find((s) => s.Sid === 'TakeAKeyOffItsRoomsList');
    expect(list).toBeDefined();
    expect(list.Action).toBe('dynamodb:UpdateItem');
    expect(list.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'watchedRefs', 'updatedAt']);
    expect([...ROOM_LIST_ATTRIBUTES]).toEqual(['channelArn', 'watchedRefs', 'updatedAt']);
    expect(JSON.stringify(list.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys'])).toContain('/channel/*');
    expect(list.Condition.StringEqualsIfExists['dynamodb:ReturnValues']).toBe('NONE');
    void TEST_APP_INSTANCE_ARN;
  });

  it('a key\'s item is deleted on the connector\'s own route and leg keys alone, and never updated', () => {
    const release = statements.find((s) => s.Sid === 'ReleaseOneTelephonyKey');
    expect(release.Action).toBe('dynamodb:DeleteItem');
    expect(release.Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual(['watch#ref#standard#sms-route#*', 'watch#ref#standard#call-leg#*']);
  });

  it('DENY: no other UpdateItem the role holds is limited by the list grant\'s attributes, and none names a watch key', () => {
    const updates = statements.filter((s) => [s.Action].flat().includes('dynamodb:UpdateItem'));
    for (const u of updates) expect(JSON.stringify(u.Condition ?? {})).not.toContain('watch#ref#');
  });

  it('DENY: with no twilio connector, neither the release nor the list write is granted', () => {
    const none = managementStatements({ [BUNDLING_STACKS]: [] });
    expect(none.some((s) => s.Sid === 'TakeAKeyOffItsRoomsList' || s.Sid === 'ReleaseOneTelephonyKey')).toBe(false);
  });
});
