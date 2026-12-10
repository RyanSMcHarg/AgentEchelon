/**
 * A PAGERDUTY INCIDENT IS LINKED TO THE ALARM ITS SERVICE DECLARES, CONFIRMED WITH CLOUDWATCH, AND THE LINK IS A RECORDED FACT (ADR-069
 * decision 13).
 *
 * PagerDuty's CloudWatch integration does not key an incident by the alarm's ARN: incident #14 in development (2026-12-03), raised from
 * `Customer-API-availability` four seconds after it entered ALARM, reached the receiver with no ARN-shaped `incident_key`. So the
 * deployment declares, per PagerDuty service, the alarms that page it, and the receiver links. What this proves:
 *  - a declared service with its alarm in ALARM is linked, and the receiver's record holds the alarm's ARN, how it was linked
 *    (`declared`), the service's id and when CloudWatch confirmed it, read back by the router as the confirmed fact;
 *  - a declared service whose alarms are not in ALARM is linked to nothing, and the record says why (`not-in-alarm`);
 *  - an undeclared service is linked to nothing (`service-not-declared`), and a connector that declares no service records no link;
 *  - CloudWatch that cannot be read is recorded (`unreadable`) and the incident is still published;
 *  - of several alarms in ALARM, the record's own key picks one where it names a declared one (`incident-key`), else the latest to enter
 *    ALARM; an alarm the key names that is not declared is never linked;
 *  - the declaration is refused at load where an alarm is of another account, region or partition, is no alarm ARN, or the service id
 *    is not PagerDuty's shape, and where synth does not know the deployment's account;
 *  - the receiver's alarm read is granted on exactly the declared ARNs, and is absent where none is declared.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { describeAlarmsThrough, handleEvent, type IngestDeps } from '../../lambda/src/connector-ingest';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { factAlarmOf } from '../../lambda/src/lib/router/watch-events';
import type { AlarmReading } from '../../lambda/src/lib/connectors/alarm-link';
import type { PartnerEvent } from '../../lambda/src/lib/connectors/vendors';
import { connectorErrors, declaredServiceAlarms, type RuntimeConnector } from '../../lib/config/connectors';
import { connectorContextOf, deploymentOf } from '../../lib/constructs/connectors';
import { ConnectorsStack } from '../../lib/stacks/connectors-stack';

const ACCOUNT = '111122223333';
const ALARM = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-availability`;
const LATENCY = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-latency`;
const ROOM = `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/11111111-2222-3333-4444-555555555555/channel/conv-checkout-incident-1800000000000-0a1b2c3d4e5f`;
const SERVICE = 'PEXAMPL';
const SOURCE = 'aws.partner/pagerduty.com/stratum-Checkout';
// THE LIVE TIMES: the alarm entered ALARM at 21:18:10Z and the incident reached the receiver at 21:18:14Z.
const ALARM_AT = Date.parse('2026-12-03T21:18:10Z');
const NOW = Date.parse('2026-12-03T21:18:14Z');

const PD: RuntimeConnector = {
  id: 'pagerduty', vendor: 'pagerduty', capabilities: ['ingest', 'resolveParticipant'], subscribes: ['incident.trigger', 'incident.resolve'],
  eventSource: SOURCE, classification: 'premium', namespace: 'pagerduty', services: [{ id: SERVICE, alarms: [ALARM, LATENCY] }],
};

/**
 * PAGERDUTY'S `incident.trigger` AS ITS EVENTBRIDGE INTEGRATION DELIVERS IT, for an incident its CloudWatch integration raised: the title
 * PagerDuty generated from the alarm's trigger, the service by its reference, and a key that is no ARN.
 */
const trigger = (incident: Record<string, unknown> = {}): PartnerEvent => ({
  source: SOURCE, 'detail-type': 'PagerDuty Webhook', time: new Date(NOW).toISOString(), id: 'env-14',
  detail: {
    id: '00000000-0000-4000-8000-000000000014', event: 'incident.trigger', created_on: '2026-12-03T21:18:13Z',
    incident: {
      id: 'QEXAMPLE0000014', incident_number: 14, title: 'Average SuccessRate LessThanThreshold 90.0', status: 'triggered',
      html_url: 'https://stratum.pagerduty.com/incidents/QEXAMPLE0000014', incident_key: 'fedcba9876543210fedcba9876543210',
      service: { id: SERVICE, type: 'service_reference', summary: 'Checkout', html_url: `https://stratum.pagerduty.com/service-directory/${SERVICE}` },
      assignments: [],
      ...incident,
    },
  },
});

/** The receiver's table, with the claim and publish conditions evaluated as DynamoDB would. */
function store() {
  const items = new Map<string, Record<string, any>>();
  const ccf = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
  const send = jest.fn(async (cmd: { constructor: { name: string }; input: any }) => {
    const { input } = cmd;
    const v = input.ExpressionAttributeValues ?? {};
    switch (cmd.constructor.name) {
      case 'PutCommand':
        if (items.has(input.Item.pk)) throw ccf();
        items.set(input.Item.pk, { ...input.Item });
        return {};
      case 'GetCommand':
        return { Item: items.get(input.Key.pk) };
      case 'DeleteCommand':
        items.delete(input.Key.pk);
        return {};
      case 'UpdateCommand': {
        const old = items.get(input.Key.pk);
        const from = /#s = (:\w+) AND claimedAt = :mine/.exec(input.ConditionExpression ?? '');
        if (from && (!old || old.state !== v[from[1]] || old.claimedAt !== v[':mine'])) throw ccf();
        const to = /SET #s = (:\w+)/.exec(input.UpdateExpression)![1];
        const set: Record<string, unknown> = { state: v[to] };
        for (const m of String(input.UpdateExpression).matchAll(/(\w+) = (:\w+)/g)) if (m[1] !== 's') set[m[1]] = v[m[2]];
        items.set(input.Key.pk, { ...old, ...set });
        return {};
      }
      default:
        throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  });
  return { items, doc: { send } as unknown as IngestDeps['doc'] };
}

/** CloudWatch as the receiver's one alarm read: the alarms named, each answered by its ARN, state and when it entered it. */
function cloudwatch(states: Record<string, { state: string; at?: number }>) {
  const asked: string[][] = [];
  const alarms = async (arns: readonly string[]): Promise<AlarmReading[]> => {
    asked.push([...arns]);
    return arns.flatMap((arn) => (states[arn] ? [{ arn, state: states[arn].state, changedAt: states[arn].at ?? ALARM_AT }] : []));
  };
  return { asked, alarms };
}

async function receive(event: PartnerEvent, alarms: IngestDeps['alarms'], connectors: RuntimeConnector[] = [PD]) {
  const s = store();
  const published: Array<Record<string, unknown>> = [];
  const d = {
    connectors, doc: s.doc, replayTable: 'replay', instance: 'dev', now: () => NOW,
    publish: async (detail: Record<string, unknown>) => { published.push(detail); },
    participants: {} as IngestDeps['participants'],
    ...(alarms ? { alarms } : {}),
  } as unknown as IngestDeps;
  const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
  const out = await handleEvent(event, d);
  log.mockRestore();
  const record = [...s.items.values()].find((i) => i.state === 'published') ?? {};
  return { out, record, published };
}

const confirm = (record: Record<string, unknown>) => connectorRecordConfirms(
  { connectorId: 'pagerduty', eventId: '00000000-0000-4000-8000-000000000014', classification: 'premium', detailType: 'pagerduty.incident.trigger', recordId: 'QEXAMPLE0000014' },
  { table: async () => 'replay', get: async () => record },
);

describe('an incident of a declared service is linked to its alarm in ALARM, and the link is recorded', () => {
  it('links the declared alarm CloudWatch confirms in ALARM, records how, the service and when, and the router reads it as the run\'s resource', async () => {
    const cw = cloudwatch({ [ALARM]: { state: 'ALARM' }, [LATENCY]: { state: 'OK' } });
    const { out, record, published } = await receive(trigger(), cw.alarms);
    expect(out.outcome).toBe('accepted');
    // ONE READ, OF THE SERVICE'S DECLARED ALARMS, BY ARN.
    expect(cw.asked).toEqual([[ALARM, LATENCY]]);
    expect(record).toMatchObject({
      factRecordAlarm: ALARM, factAlarmLinkedBy: 'declared', factRecordService: SERVICE,
      factAlarmConfirmedAt: Math.floor(NOW / 1000), factAlarmSince: Math.floor(ALARM_AT / 1000),
    });
    expect(record).not.toHaveProperty('factAlarmUnlinked');
    expect(record).not.toHaveProperty('factAlarmsInAlarm');
    // NEVER ON THE BUS: the fact carries no alarm and no service.
    expect(JSON.stringify(published)).not.toMatch(/alarm|PEXAMPL/i);
    const confirmed = await confirm(record);
    expect(confirmed).toMatchObject({ recordAlarm: ALARM, alarmLink: { by: 'declared', confirmedAt: Math.floor(NOW / 1000) }, recordService: SERVICE });
    // ONE ID FOR THE ALARM: its ARN is the run's resource.
    expect(factAlarmOf(confirmed!, ROOM, 'us-east-1')).toBe(ALARM);
  });

  it('a declared service whose alarms are not in ALARM is linked to nothing, and the record says why', async () => {
    const { record } = await receive(trigger(), cloudwatch({ [ALARM]: { state: 'OK' }, [LATENCY]: { state: 'INSUFFICIENT_DATA' } }).alarms);
    expect(record).toMatchObject({ factRecordService: SERVICE, factAlarmUnlinked: 'not-in-alarm', factAlarmConfirmedAt: Math.floor(NOW / 1000) });
    expect(record).not.toHaveProperty('factRecordAlarm');
    expect(await confirm(record)).not.toHaveProperty('recordAlarm');
  });

  it('an alarm that entered ALARM after the incident\'s own time is not what raised it', async () => {
    const { record } = await receive(trigger(), cloudwatch({ [ALARM]: { state: 'ALARM', at: Date.parse('2026-12-03T21:40:00Z') } }).alarms);
    expect(record).toMatchObject({ factAlarmUnlinked: 'not-in-alarm' });
    expect(record).not.toHaveProperty('factRecordAlarm');
  });

  it('an undeclared service is linked to nothing, and CloudWatch is not asked', async () => {
    const cw = cloudwatch({ [ALARM]: { state: 'ALARM' } });
    const { out, record } = await receive(trigger({ service: { id: 'PZZZZZZ', type: 'service_reference' } }), cw.alarms);
    expect(out.outcome).toBe('accepted');
    expect(cw.asked).toEqual([]);
    expect(record).toMatchObject({ factRecordService: 'PZZZZZZ', factAlarmUnlinked: 'service-not-declared' });
    expect(record).not.toHaveProperty('factRecordAlarm');
  });

  it('an event naming no service of PagerDuty\'s shape is linked to nothing, and says so', async () => {
    const { record } = await receive(trigger({ service: { summary: 'Checkout' } }), cloudwatch({ [ALARM]: { state: 'ALARM' } }).alarms);
    expect(record).toMatchObject({ factAlarmUnlinked: 'no-service' });
    expect(record).not.toHaveProperty('factRecordAlarm');
    expect(record).not.toHaveProperty('factRecordService');
  });

  it('a connector that declares no service records no link, whatever the incident\'s key says', async () => {
    const cw = cloudwatch({ [ALARM]: { state: 'ALARM' } });
    const { record } = await receive(trigger({ incident_key: ALARM }), cw.alarms, [{ ...PD, services: undefined }]);
    expect(cw.asked).toEqual([]);
    expect(record).not.toHaveProperty('factRecordAlarm');
    expect(record).not.toHaveProperty('factAlarmUnlinked');
    expect(record.factRecordService).toBe(SERVICE);
  });

  it('CloudWatch that cannot be read is recorded as the reason, and the incident is still published', async () => {
    const { out, record, published } = await receive(trigger(), async () => { throw Object.assign(new Error('denied'), { name: 'AccessDenied' }); });
    expect(out.outcome).toBe('accepted');
    expect(published).toHaveLength(1);
    expect(record).toMatchObject({ factRecordService: SERVICE, factAlarmUnlinked: 'unreadable' });
    expect(record).not.toHaveProperty('factRecordAlarm');
  });

  it('of several in ALARM, the latest to enter it is linked by the declaration, and every one is recorded', async () => {
    const { record } = await receive(trigger(), cloudwatch({ [ALARM]: { state: 'ALARM', at: ALARM_AT - 60_000 }, [LATENCY]: { state: 'ALARM' } }).alarms);
    expect(record).toMatchObject({ factRecordAlarm: LATENCY, factAlarmLinkedBy: 'declared', factAlarmsInAlarm: [LATENCY, ALARM] });
  });

  it('the incident\'s own key picks among the declared alarms in ALARM, and an alarm it names that is not declared is never linked', async () => {
    const both = { [ALARM]: { state: 'ALARM', at: ALARM_AT - 60_000 }, [LATENCY]: { state: 'ALARM' } };
    expect((await receive(trigger({ incident_key: ALARM }), cloudwatch(both).alarms)).record).toMatchObject({ factRecordAlarm: ALARM, factAlarmLinkedBy: 'incident-key' });
    const other = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Someone-elses-alarm`;
    const { record } = await receive(trigger({ incident_key: other }), cloudwatch({ ...both, [other]: { state: 'ALARM', at: ALARM_AT + 1000 } }).alarms);
    expect(record).toMatchObject({ factRecordAlarm: LATENCY, factAlarmLinkedBy: 'declared' });
  });

  describe('the time an alarm entered ALARM is its state\'s own change, never a later reason or evaluation update', () => {
    // CloudWatch's answer as `DescribeAlarms` gives it: `StateTransitionedTimestamp` when the state value changed, and
    // `StateUpdatedTimestamp`, which a reason or evaluation update within the same state moves on.
    const answer = (alarms: Array<{ arn: string; transitioned?: number; updated: number }>) => ({
      send: async () => ({
        MetricAlarms: alarms.map((a) => ({
          AlarmArn: a.arn, StateValue: 'ALARM', StateUpdatedTimestamp: new Date(a.updated),
          ...(a.transitioned !== undefined ? { StateTransitionedTimestamp: new Date(a.transitioned) } : {}),
        })),
      }),
    }) as never;

    it('factAlarmSince is when the alarm entered ALARM, though its reason was updated since', async () => {
      const read = describeAlarmsThrough(answer([{ arn: ALARM, transitioned: ALARM_AT - 600_000, updated: ALARM_AT }]));
      expect(await read([ALARM])).toEqual([{ arn: ALARM, state: 'ALARM', changedAt: ALARM_AT - 600_000 }]);
      const { record } = await receive(trigger(), read);
      expect(record).toMatchObject({ factRecordAlarm: ALARM, factAlarmSince: Math.floor((ALARM_AT - 600_000) / 1000) });
    });

    it('of several in ALARM, the one that entered it last is linked, whichever was updated last', async () => {
      // ALARM entered first and was updated last; LATENCY entered last.
      const read = describeAlarmsThrough(answer([
        { arn: ALARM, transitioned: ALARM_AT - 600_000, updated: ALARM_AT },
        { arn: LATENCY, transitioned: ALARM_AT - 60_000, updated: ALARM_AT - 60_000 },
      ]));
      const { record } = await receive(trigger(), read);
      expect(record).toMatchObject({ factRecordAlarm: LATENCY, factAlarmLinkedBy: 'declared', factAlarmSince: Math.floor((ALARM_AT - 60_000) / 1000) });
    });

    it('an answer that carries no transition time is read by its update time', async () => {
      const read = describeAlarmsThrough(answer([{ arn: ALARM, updated: ALARM_AT - 5_000 }]));
      expect(await read([ALARM])).toEqual([{ arn: ALARM, state: 'ALARM', changedAt: ALARM_AT - 5_000 }]);
    });
  });

  it('DENY: an answer for an alarm that is not declared is never linked, whatever its state', async () => {
    const stray = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-availability-copy`;
    const { record } = await receive(trigger(), async () => [{ arn: stray, state: 'ALARM', changedAt: ALARM_AT }]);
    expect(record).toMatchObject({ factAlarmUnlinked: 'not-in-alarm' });
  });
});

describe('the declaration is checked at load', () => {
  const deployment = deploymentOf(ACCOUNT, 'us-east-1');
  const ctx = { ...connectorContextOf({ entries: [] }, deployment) };
  const entry = (services: unknown) => ({ id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], eventSource: SOURCE, classification: 'premium', services });
  const errors = (services: unknown, c = ctx) => connectorErrors([entry(services)], c, ['connectors']).join('\n');

  it('a PagerDuty service with this deployment\'s alarm ARNs is accepted', () => {
    expect(deployment).toEqual({ partition: 'aws', account: ACCOUNT, region: 'us-east-1' });
    expect(errors([{ id: SERVICE, alarms: [ALARM, LATENCY] }])).toBe('');
    expect(declaredServiceAlarms([entry([{ id: SERVICE, alarms: [LATENCY, ALARM] }, { id: 'PABCDEF', alarms: [ALARM] }]) as never])).toEqual([ALARM, LATENCY]);
  });

  it('DENY: a foreign account\'s, region\'s or partition\'s alarm is refused', () => {
    expect(errors([{ id: SERVICE, alarms: [ALARM.replace(ACCOUNT, '444455556666')] }])).toMatch(/is not an alarm of this deployment's partition, account and region/);
    expect(errors([{ id: SERVICE, alarms: [ALARM.replace('us-east-1', 'us-west-2')] }])).toMatch(/is not an alarm of this deployment's partition, account and region/);
    expect(errors([{ id: SERVICE, alarms: [ALARM.replace('arn:aws:', 'arn:aws-cn:')] }])).toMatch(/is not an alarm of this deployment's/);
  });

  it('DENY: anything but a full alarm ARN, a malformed service id, a repeat or an unknown field is refused', () => {
    expect(errors([{ id: SERVICE, alarms: ['Customer-API-availability'] }])).toMatch(/is not a CloudWatch alarm ARN/);
    expect(errors([{ id: SERVICE, alarms: [`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:*`] }])).toMatch(/is not a CloudWatch alarm ARN/);
    expect(errors([{ id: '<the PagerDuty service id, P...>', alarms: [ALARM] }])).toMatch(/is not a pagerduty service id/);
    expect(errors([{ id: SERVICE, alarms: [] }])).toMatch(/alarms is a list of one to 10/);
    expect(errors([{ id: SERVICE, alarms: [ALARM, ALARM] }])).toMatch(/names an alarm twice/);
    expect(errors([{ id: SERVICE, alarms: [ALARM] }, { id: SERVICE, alarms: [LATENCY] }])).toMatch(/is declared twice/);
    expect(errors([{ id: SERVICE, alarms: [ALARM], name: 'Checkout' }])).toMatch(/"name" is not a service field/);
    expect(errors([])).toMatch(/services is a list of one to/);
  });

  it('DENY: services is refused where synth does not know the deployment\'s account, on a vendor that names no service, and without subscribes', () => {
    expect(errors([{ id: SERVICE, alarms: [ALARM] }], connectorContextOf({ entries: [] }))).toMatch(/synth does not know/);
    expect(deploymentOf(cdk.Aws.ACCOUNT_ID, 'us-east-1')).toBeUndefined();
    const sf = { id: 'crm', vendor: 'salesforce', subscribes: ['LeadChangeEvent'], eventSource: 'aws.partner/salesforce.com/00D5e000000AbCdEAF/0YL5e000000XyZaGAK', classification: 'premium', services: [{ id: SERVICE, alarms: [ALARM] }] };
    expect(connectorErrors([sf], ctx, ['connectors']).join('\n')).toMatch(/services is read for a vendor whose events name the service/);
    const quiet = { id: 'pagerduty', vendor: 'pagerduty', grants: { redirectUris: ['https://app.example.com/cb'] }, services: [{ id: SERVICE, alarms: [ALARM] }] };
    expect(connectorErrors([quiet], ctx, ['connectors']).join('\n')).toMatch(/services needs subscribes/);
  });
});

describe('the receiver\'s alarm read reaches the declared alarms alone', () => {
  const build = (services?: unknown) => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], eventSource: SOURCE, classification: 'standard', ...(services ? { services } : {}) }] } });
    const stack = new ConnectorsStack(app, 'Connectors', {
      env: { account: ACCOUNT, region: 'us-east-1' }, appInstanceArn: `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/test`, selfPoolId: 'us-east-1_Self',
      identities: { tableName: 'Identities', tableArn: `arn:aws:dynamodb:us-east-1:${ACCOUNT}:table/Identities` }, offboardingRoleArn: `arn:aws:iam::${ACCOUNT}:role/offboarding`,
    });
    return Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  };
  /** Every statement in the stack that names `cloudwatch:DescribeAlarms` and allows it. */
  const alarmReads = (res: ReturnType<typeof build>) => Object.values(res)
    .flatMap((r) => (r.Type === 'AWS::IAM::Policy' ? r.Properties.PolicyDocument.Statement : r.Type === 'AWS::IAM::Role' ? (r.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) : []))
    .filter((s: any) => s.Effect === 'Allow' && [s.Action].flat().includes('cloudwatch:DescribeAlarms'));

  it('the grant names exactly the declared ARNs, no wildcard, on the receiver\'s role alone', () => {
    const res = build([{ id: SERVICE, alarms: [ALARM, LATENCY] }]);
    const reads = alarmReads(res);
    expect(reads).toHaveLength(1);
    expect([reads[0].Resource].flat()).toEqual([ALARM, LATENCY]);
    expect(JSON.stringify(reads[0].Resource)).not.toContain('*');
    const policy = Object.values(res).find((r) => r.Type === 'AWS::IAM::Policy' && r.Properties.PolicyDocument.Statement.some((s: any) => s.Sid === 'ReadTheDeclaredAlarms'))!;
    expect(policy.Properties.Roles).toHaveLength(1);
    expect(JSON.stringify(policy.Properties.Roles)).toContain('ConnectorEventReceiverRole');
  });

  it('DENY: no alarm read is granted where no service is declared', () => {
    expect(alarmReads(build())).toEqual([]);
  });
});
