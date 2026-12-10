/**
 * A DEPLOYMENT'S OWN SYSTEMS TELL THE ADMINS THROUGH ONE TOPIC (`HostAlarms`, `AdminServices`): a host site's budget or page
 * monitoring names the topic as its alarm or budget action, and the one alarm notifier says it in the admin conversation, as AE's
 * own alarms are said, rather than each system posting into the channel by its ARN.
 *
 *  - The topic is published for the host to name (SSM and an output), and the one notifier is subscribed to it.
 *  - DENY: only CloudWatch alarms and AWS Budgets of the same account may publish, so another account cannot speak to the admins.
 */
import { INSTANCE_SSM } from '../lib/stacks/agent-classification-common';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { adminServicesTemplate } = require('./helpers/synth');

describe('the host alarm topic', () => {
  const template = adminServicesTemplate({});
  const topics = template.findResources('AWS::SNS::Topic');
  const hostTopicId = Object.keys(topics).find((id) => id.startsWith('HostAlarmsTopic'))!;

  it('is published for the host to name, and the one alarm notifier hears it', () => {
    expect(hostTopicId).toBeDefined();
    const params = Object.values(template.findResources('AWS::SSM::Parameter')) as any[];
    const published = params.find((p) => p.Properties.Name === INSTANCE_SSM.hostAlarmTopicArn);
    expect(published?.Properties.Value).toEqual({ Ref: hostTopicId });
    const subscriptions = Object.values(template.findResources('AWS::SNS::Subscription')) as any[];
    const toNotifier = subscriptions.find((s) => JSON.stringify(s.Properties.TopicArn) === JSON.stringify({ Ref: hostTopicId }));
    expect(toNotifier?.Properties.Protocol).toBe('lambda');
    expect(JSON.stringify(toNotifier.Properties.Endpoint)).toContain('HostAlarmsToAdminChannelFunction');
  });

  it('DENY: admits only the same account\'s CloudWatch alarms and AWS Budgets', () => {
    const policies = Object.values(template.findResources('AWS::SNS::TopicPolicy')) as any[];
    const policy = policies.find((p) => JSON.stringify(p.Properties.Topics).includes(hostTopicId));
    expect(policy).toBeDefined();
    const statements: any[] = policy.Properties.PolicyDocument.Statement;
    const publish = statements.filter((s) => [s.Action].flat().includes('sns:Publish'));
    expect(publish).toHaveLength(1);
    expect([publish[0].Principal.Service].flat().sort()).toEqual(['budgets.amazonaws.com', 'cloudwatch.amazonaws.com']);
    expect(publish[0].Condition.StringEquals['aws:SourceAccount']).toBeDefined();
    expect(JSON.stringify(statements)).not.toContain('"AWS":"*"');
  });
});
