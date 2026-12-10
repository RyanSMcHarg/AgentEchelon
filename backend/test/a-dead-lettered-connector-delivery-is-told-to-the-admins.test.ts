/**
 * A DEAD-LETTERED CONNECTOR DELIVERY IS TOLD TO THE ADMINS. A vendor event no retry delivered (a PagerDuty `incident.trigger` that
 * should open an incident) and a Slack message the person vend could not take each land in a dead-letter queue, and nothing else
 * says they were lost. So every dead-letter queue of the Connectors stack has an alarm, and every such alarm has the admins'
 * action (`alarmToAdmins`), for when it fires and when it clears.
 *
 * DENY: no dead-letter queue of the stack is left without an alarm that reaches the admins.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';

const SLACK = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } };
const PAGERDUTY = { id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], classification: 'premium', eventSource: 'aws.partner/pagerduty.com/example-incidents' };

type Res = Record<string, { Type: string; Properties: any }>;
let res: Res;
beforeAll(() => {
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [SLACK, PAGERDUTY] } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  res = Template.fromStack(stack).toJSON().Resources as Res;
});

const deadLetterQueues = () => Object.keys(res).filter((id) => res[id].Type === 'AWS::SQS::Queue' && /Dlq|DeadLetter/i.test(id));
const alarmsOn = (queueId: string) => Object.values(res).filter((r) => r.Type === 'AWS::CloudWatch::Alarm'
  && JSON.stringify(r.Properties.Dimensions ?? []).includes(queueId));

it('finds the dead-letter queues it checks: the connector events\' and the Slack deliveries\'', () => {
  const ids = deadLetterQueues();
  expect(ids.some((id) => id.startsWith('ConnectorEventsDlq'))).toBe(true);
  expect(ids.some((id) => id.startsWith('SlackDeliveriesDlq'))).toBe(true);
});

it('DENY: every dead-letter queue has an alarm, and every such alarm reaches the admins when it fires and when it clears', () => {
  for (const id of deadLetterQueues()) {
    const alarms = alarmsOn(id);
    expect({ id, alarmed: alarms.length > 0 }).toEqual({ id, alarmed: true });
    for (const a of alarms) {
      expect(a.Properties.AlarmActions?.length ?? 0).toBeGreaterThan(0);
      expect(a.Properties.OKActions?.length ?? 0).toBeGreaterThan(0);
    }
  }
});
