/**
 * A DECLARED ALARM IS READ BY ITS ROUTER, AND NO OTHER ALARM IS (ADR-069 decision 13; tenets D3, P4).
 *
 * Verified on the dev deployment 2026-12-03 before this change (`iam:SimulatePrincipalPolicy`): the premium router role's
 * `cloudwatch:DescribeAlarms` was allowed on `alarm:AgentEchelonArchive-x` and an implicit deny on `alarm:Customer-API-availability`,
 * its grant being `alarm:AgentEchelon*` and `alarm:agent-echelon-*` alone, so a linked incident's first look carried no metric,
 * threshold or latest value.
 *
 * What it proves, at the router's code-side check (`ALARM_READ_SCOPE`, the second layer behind the grant the synth test pins):
 *  - an alarm a connector of the router's classification declares is read, by its exact ARN or by its name;
 *  - an alarm under the deployment's prefixes is read as before;
 *  - an undeclared, unprefixed alarm is never asked of CloudWatch at all, and a router told no scope reads nothing;
 *  - CloudWatch's answer is taken only where it is the declared ARN exactly.
 */
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { alarmStateNow } from '../../lambda/src/lib/router/alarms';

const ACCOUNT = '111122223333';
const DECLARED = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-availability`;
const SCOPE = JSON.stringify({ prefixes: ['AgentEchelon', 'agent-echelon-'], alarms: [DECLARED] });

describe('the router\'s alarm read', () => {
  let asked: string[][];
  const answer = (arn: string) => jest.spyOn(CloudWatchClient.prototype, 'send').mockImplementation((async (cmd: { input: { AlarmNames: string[] } }) => {
    asked.push(cmd.input.AlarmNames);
    const name = cmd.input.AlarmNames[0];
    return { MetricAlarms: [{ AlarmName: name, AlarmArn: arn.replace(/[^:]+$/, name), StateValue: 'ALARM', StateUpdatedTimestamp: new Date(1_796_332_690_000), MetricName: 'SuccessRate', Threshold: 90 }] };
  }) as never);
  beforeEach(() => { asked = []; process.env.ALARM_READ_SCOPE = SCOPE; jest.spyOn(console, 'warn').mockImplementation(() => undefined); });
  afterEach(() => { delete process.env.ALARM_READ_SCOPE; jest.restoreAllMocks(); });

  it('reads a declared alarm by its ARN or its name, with its metric and threshold', async () => {
    answer(DECLARED);
    expect(await alarmStateNow(DECLARED)).toMatchObject({ arn: DECLARED, state: 'ALARM', facts: { alarmMetric: 'SuccessRate', alarmThreshold: '90' } });
    expect(await alarmStateNow('Customer-API-availability')).toMatchObject({ arn: DECLARED, state: 'ALARM' });
    expect(asked).toEqual([['Customer-API-availability'], ['Customer-API-availability']]);
  });

  it('reads an alarm under the deployment\'s prefixes as before', async () => {
    answer(DECLARED);
    expect(await alarmStateNow('AgentEchelonArchive-latency')).toMatchObject({ state: 'ALARM' });
  });

  it('DENY: an undeclared, unprefixed alarm is never asked of CloudWatch', async () => {
    answer(DECLARED);
    expect(await alarmStateNow('Billing-availability')).toBeNull();
    expect(await alarmStateNow(`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Billing-availability`)).toBeNull();
    expect(await alarmStateNow(DECLARED.replace(ACCOUNT, '222233334444'))).toBeNull();
    expect(asked).toEqual([]);
  });

  it('DENY: a router told no scope reads nothing', async () => {
    delete process.env.ALARM_READ_SCOPE;
    answer(DECLARED);
    expect(await alarmStateNow(DECLARED)).toBeNull();
    expect(await alarmStateNow('AgentEchelonArchive-latency')).toBeNull();
    expect(asked).toEqual([]);
  });

  it('DENY: an answer that is not the declared ARN is no answer', async () => {
    answer(DECLARED.replace(ACCOUNT, '222233334444'));
    expect(await alarmStateNow(DECLARED)).toBeNull();
    expect(await alarmStateNow('Customer-API-availability')).toBeNull();
  });
});
