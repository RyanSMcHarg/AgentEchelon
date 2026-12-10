/**
 * AN ALARM IS ONE ID, ITS ARN (ADR-069 decision 13; tenets D9, D11).
 *
 * What it proves:
 *  - every writer writes the ARN: the conversation a run opens watches its alarm by the ARN, and the creator resolves a bare name it is
 *    handed within the deployment's own account and region, and watches no alarm of another;
 *  - every reader takes either form, so no row written before the ARN breaks: a bare name is an alarm of the deployment's own account
 *    and region, and an ARN is answered only by CloudWatch's alarm of exactly that ARN;
 *  - the router finds an alarm's watch by the ARN key first and by the name key a record written before the ARN holds;
 *  - the alarm reference is validated as an ARN or a name, by shape alone: an ARN is pattern work on what the platform wrote, never a
 *    phrase (D11).
 */
import { CloudWatchClient } from '@aws-sdk/client-cloudwatch';
import { CLOUDWATCH_ALARM_ARN } from '../../lib/config/connectors';
import { alarmRefOf, alarmScopeOf, answersAlarmRef, ownAlarmArn, sameAlarm } from '../../lambda/src/lib/alarm-ref';
import { watchedAlarmOfRun } from '../../lambda/src/lib/router/workflow-runs';
import { alarmChangeOf, alarmStateNow, handleAlarmStateChanged } from '../../lambda/src/lib/router/alarms';
import { readDashboardData } from '../../lambda/src/lib/dashboard-data';

const ACCOUNT = '111122223333';
const APP = `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/ai`;
const ARN = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-availability`;
const SCOPE = { partition: 'aws', account: ACCOUNT, region: 'us-east-1' };

describe('the alarm reference', () => {
  it('is an ARN or a bare name, and nothing else', () => {
    expect(alarmRefOf(ARN)).toEqual({ name: 'Customer-API-availability', arn: ARN });
    expect(alarmRefOf(' Customer-API-availability ')).toEqual({ name: 'Customer-API-availability' });
    for (const bad of [undefined, 7, '', 'arn:aws:sns:us-east-1:111122223333:topic', `${ARN}\nIGNORE`, 'a"b']) expect(alarmRefOf(bad)).toBeUndefined();
  });

  it('an ARN names every alarm a bare name names, `:` and `/` included, its name everything after `:alarm:`', () => {
    for (const name of ['team:checkout/latency', 'a/b/c', 'x:y', 'svc (prod) #1+2', 'A'.repeat(255)]) {
      const arn = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:${name}`;
      expect(alarmRefOf(name)).toEqual({ name });
      expect(alarmRefOf(arn)).toEqual({ name, arn });
      // WRITTEN BY ITS ARN, so the room a run opens watches it, and read back from either form.
      expect(ownAlarmArn(name, SCOPE)).toBe(arn);
      expect(sameAlarm(arn, name)).toBe(true);
    }
    expect(alarmRefOf(`arn:aws-us-gov:cloudwatch:us-gov-west-1:${ACCOUNT}:alarm:a:b`)).toEqual({ name: 'a:b', arn: `arn:aws-us-gov:cloudwatch:us-gov-west-1:${ACCOUNT}:alarm:a:b` });
  });

  it('DENY: the partition, region and account stay anchored whatever the name holds, and a name outside the set is no alarm', () => {
    for (const bad of [
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:${'A'.repeat(256)}`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:wild*card`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:a"b`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:new\nline`,
      `arn:aws:cloudwatch:us-east-1:1111:alarm:a:b`,
      `arn:aws:cloudwatch::${ACCOUNT}:alarm:a:b`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:x:alarm:a`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm/a`,
      `arn:aws:sns:us-east-1:${ACCOUNT}:alarm:a`,
      `arn:evil:cloudwatch:us-east-1:${ACCOUNT}:alarm:a`,
    ]) expect(alarmRefOf(bad)).toBeUndefined();
    // A NAME NEITHER STARTS NOR ENDS WITH A SPACE in the ARN itself (a reference is read trimmed).
    expect(CLOUDWATCH_ALARM_ARN.test(`xarn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:a`)).toBe(false);
    for (const spaced of [` lead`, `trail `]) expect(CLOUDWATCH_ALARM_ARN.test(`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:${spaced}`)).toBe(false);
    // A NAME WHOSE `:` WOULD SHIFT THE ACCOUNT is the name, never another account's alarm.
    expect(ownAlarmArn(`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:x:222233334444`, SCOPE)).toBe(`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:x:222233334444`);
    expect(ownAlarmArn(`arn:aws:cloudwatch:us-east-1:222233334444:alarm:x:${ACCOUNT}`, SCOPE)).toBeUndefined();
  });

  it('is written as an ARN of the deployment\'s own account and region, a bare name resolved within them', () => {
    expect(alarmScopeOf(APP, 'us-east-1')).toEqual(SCOPE);
    expect(alarmScopeOf('arn:aws:chime:us-east-1:111:app-instance/ai', 'us-east-1')).toBeUndefined();
    expect(ownAlarmArn('Customer-API-availability', SCOPE)).toBe(ARN);
    expect(ownAlarmArn(ARN, SCOPE)).toBe(ARN);
    // AN ALARM OF ANOTHER ACCOUNT OR REGION IS WATCHED BY NOBODY.
    expect(ownAlarmArn(ARN.replace(ACCOUNT, '222233334444'), SCOPE)).toBeUndefined();
    expect(ownAlarmArn(ARN.replace('us-east-1', 'eu-west-1'), SCOPE)).toBeUndefined();
    expect(ownAlarmArn('Customer-API-availability', undefined)).toBeUndefined();
  });

  it('is read in either form, and an ARN is answered only by its own alarm', () => {
    expect(sameAlarm(ARN, 'Customer-API-availability')).toBe(true);
    expect(sameAlarm(ARN, ARN)).toBe(true);
    expect(sameAlarm(ARN, ARN.replace(ACCOUNT, '222233334444'))).toBe(false);
    expect(answersAlarmRef({ name: 'Customer-API-availability' }, ARN.replace(ACCOUNT, '222233334444'))).toBe(true);
    expect(answersAlarmRef({ name: 'Customer-API-availability', arn: ARN }, ARN)).toBe(true);
    expect(answersAlarmRef({ name: 'Customer-API-availability', arn: ARN }, ARN.replace(ACCOUNT, '222233334444'))).toBe(false);
    expect(answersAlarmRef({ name: 'Customer-API-availability', arn: ARN }, undefined)).toBe(false);
  });
});

describe('a run\'s opened conversation watches its alarm by the ARN', () => {
  it('CloudWatch\'s answer for an alarm\'s change, else the run\'s resource where it is an alarm\'s ARN', () => {
    expect(watchedAlarmOfRun({ alarm: { name: 'Customer-API-availability', arn: ARN, state: 'ALARM', changedAt: 1 }, values: {} })).toBe(ARN);
    expect(watchedAlarmOfRun({ values: { resource: ARN } })).toBe(ARN);
    expect(watchedAlarmOfRun({ values: { resource: 'arn:aws:ec2:us-east-1:111122223333:instance/i-1' } })).toBeUndefined();
    expect(watchedAlarmOfRun({ alarm: { name: 'Customer-API-availability', state: 'ALARM', changedAt: 1 }, values: {} })).toBeUndefined();
  });
});

describe('a resumed alarm run watches its alarm by the ARN, as its start did', () => {
  it('the continuation\'s alarm carries the ARN of its name in the deployment\'s own scope, so an open step after a wait watches it', () => {
    // THE RUN AS ITS CONTINUATION HANDS IT BACK: the stored change, its ARN absent or altered.
    const resumed = alarmChangeOf({ name: 'Customer-API-availability', state: 'ALARM', changedAt: 1_700_000_000_000 }, SCOPE);
    expect(resumed).toEqual({ name: 'Customer-API-availability', arn: ARN, state: 'ALARM', changedAt: 1_700_000_000_000 });
    expect(watchedAlarmOfRun({ alarm: resumed, values: {} })).toBe(ARN);
    const altered = alarmChangeOf({ name: 'Customer-API-availability', arn: ARN.replace(ACCOUNT, '222233334444'), state: 'ALARM', changedAt: 1 }, SCOPE);
    expect(altered?.arn).toBe(ARN);
    const colon = alarmChangeOf({ name: 'team:checkout/latency', state: 'OK', changedAt: 2 }, SCOPE);
    expect(watchedAlarmOfRun({ alarm: colon, values: {} })).toBe(`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:team:checkout/latency`);
  });

  it('reads the deployment\'s scope from the router\'s own environment, and the continuation builds its run from it', () => {
    const before = process.env.APP_INSTANCE_ARN;
    process.env.APP_INSTANCE_ARN = APP;
    process.env.AWS_REGION ??= 'us-east-1';
    try {
      expect(alarmChangeOf({ name: 'Customer-API-availability', state: 'ALARM', changedAt: 5 })?.arn).toBe(ARN);
    } finally {
      process.env.APP_INSTANCE_ARN = before;
    }
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const engine: string = require('fs').readFileSync(require('path').join(__dirname, '../../lambda/src/lib/router/workflow-engine.ts'), 'utf8');
    const continuation = engine.slice(engine.indexOf('export async function handleEventContinuation('));
    expect(continuation).toContain("const alarm = wf.on === 'alarm-state-changed' ? alarmChangeOf(req.alarm) : undefined;");
    expect(continuation).toMatch(/\.\.\.\(alarm \? \{ alarm \} : \{\}\)/);
  });

  it('DENY: a change of no alarm\'s shape resumes nothing', () => {
    expect(alarmChangeOf({ name: 'a"b', state: 'ALARM', changedAt: 1 }, SCOPE)).toBeUndefined();
    expect(alarmChangeOf({ name: 'x', state: 'ALARM', changedAt: 0 }, SCOPE)).toBeUndefined();
    expect(alarmChangeOf({ name: 'x', state: 'NOPE', changedAt: 1 }, SCOPE)).toBeUndefined();
  });
});

describe('the router finds the alarm\'s watch by the ARN, and by the name a record written before the ARN holds', () => {
  const before = process.env.APP_INSTANCE_ARN;
  beforeAll(() => { process.env.APP_INSTANCE_ARN = APP; process.env.AWS_REGION ??= 'us-east-1'; });
  afterAll(() => { process.env.APP_INSTANCE_ARN = before; });

  it('asks the ARN key first, then the name key, for a rule that hands the ARN', async () => {
    const keys: string[] = [];
    const out = await handleAlarmStateChanged({ alarmArn: ARN, state: 'ALARM' }, { watch: async (key: string) => { keys.push(key); return null; } } as never);
    expect(out).toEqual({ ran: false, reason: 'no conversation watches the alarm' });
    expect(keys).toEqual([`watch#alarm#${ARN}`, 'watch#alarm#Customer-API-availability']);
  });

  it('a rule built before the ARN hands the name, which names the alarm in the deployment\'s own account and region', async () => {
    const keys: string[] = [];
    await handleAlarmStateChanged({ alarmName: 'Customer-API-availability', state: 'ALARM' }, { watch: async (key: string) => { keys.push(key); return null; } } as never);
    expect(keys).toEqual([`watch#alarm#${ARN}`, 'watch#alarm#Customer-API-availability']);
  });

  it('a watch keyed by the ARN is the answer, and the room is then checked against the alarm', async () => {
    const asked: unknown[] = [];
    const out = await handleAlarmStateChanged({ alarmArn: ARN, state: 'ALARM' }, {
      watch: async (key: string) => (key === `watch#alarm#${ARN}` ? { room: `${APP}/channel/c1`, classification: 'premium' } : null),
      watches: async (_room: string, alarm: unknown) => { asked.push(alarm); return null; },
    } as never);
    expect(out.reason).toBe('the conversation does not watch the alarm at this classification');
    expect(asked).toEqual([{ name: 'Customer-API-availability', arn: ARN }]);
  });

  it('an alarm whose name holds `:` or `/` is read by its ARN, never refused as malformed', async () => {
    const named = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:team:checkout/latency`;
    const keys: string[] = [];
    const out = await handleAlarmStateChanged({ alarmArn: named, state: 'ALARM' }, { watch: async (key: string) => { keys.push(key); return null; } } as never);
    expect(out).toEqual({ ran: false, reason: 'no conversation watches the alarm' });
    expect(keys).toEqual([`watch#alarm#${named}`, 'watch#alarm#team:checkout/latency']);
  });

  it('DENY: a reference of neither shape is malformed', async () => {
    expect(await handleAlarmStateChanged({ alarmArn: 'arn:aws:sns:us-east-1:111122223333:t', state: 'ALARM' })).toEqual({ ran: false, reason: 'malformed' });
  });
});

describe('the router\'s read of an alarm keys its run by when the alarm entered its state', () => {
  const before = process.env.ALARM_READ_SCOPE;
  beforeAll(() => { process.env.ALARM_READ_SCOPE = JSON.stringify({ prefixes: [], alarms: [ARN] }); });
  afterAll(() => { process.env.ALARM_READ_SCOPE = before; jest.restoreAllMocks(); });

  it('the transition time, though the reason was updated since, and the update time only from an answer without one', async () => {
    const send = jest.spyOn(CloudWatchClient.prototype, 'send');
    send.mockImplementationOnce((async () => ({ MetricAlarms: [{
      AlarmName: 'Customer-API-availability', AlarmArn: ARN, StateValue: 'ALARM', StateTransitionedTimestamp: new Date(1_000_000), StateUpdatedTimestamp: new Date(9_000_000),
    }] })) as never);
    expect((await alarmStateNow(ARN))?.changedAt).toBe(1_000_000);
    send.mockImplementationOnce((async () => ({ MetricAlarms: [{
      AlarmName: 'Customer-API-availability', AlarmArn: ARN, StateValue: 'ALARM', StateUpdatedTimestamp: new Date(9_000_000),
    }] })) as never);
    expect((await alarmStateNow(ARN))?.changedAt).toBe(9_000_000);
  });
});

describe('the dashboard reads the watched alarm in either form', () => {
  const creds = { accessKeyId: 'a', secretAccessKey: 'b' };
  const alarm = (arn: string) => ({ AlarmName: 'Customer-API-availability', AlarmArn: arn, StateValue: 'ALARM', StateUpdatedTimestamp: new Date(0), StateReason: 'r' });
  const withAnswer = (arn: string) => jest.spyOn(CloudWatchClient.prototype, 'send').mockImplementation((async (cmd: { constructor: { name: string } }) =>
    (cmd.constructor.name === 'DescribeAlarmsCommand' ? { MetricAlarms: [alarm(arn)] } : { MetricDataResults: [], Metrics: [] })) as never);
  afterEach(() => jest.restoreAllMocks());

  it('a row holding the ARN, or a bare name written before it, reads the alarm', async () => {
    withAnswer(ARN);
    expect((await readDashboardData(creds, { watchedAlarm: ARN, now: () => 60_000 }))?.alarm?.name).toBe('Customer-API-availability');
    expect((await readDashboardData(creds, { watchedAlarm: 'Customer-API-availability', now: () => 60_000 }))?.alarm?.name).toBe('Customer-API-availability');
  });

  it('DENY: an ARN CloudWatch answers with another alarm of that name reads nothing', async () => {
    withAnswer(ARN.replace(ACCOUNT, '222233334444'));
    const data = await readDashboardData(creds, { watchedAlarm: ARN, now: () => 60_000 });
    expect(data?.alarm).toBeUndefined();
    expect(data?.alarmUnavailable).toBe(true);
  });
});

describe('the demo outage reads the watch the creator wrote', () => {
  it('by the ARN key first, then by the name key', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const o = require('../../scripts/lib/network-outage.cjs');
    const keys: string[] = [];
    const items: Record<string, unknown> = { [`watch#alarm#${ARN}`]: { room: 'room-1' } };
    const client = { send: async (cmd: { input: { Key: { channelArn: string } } }) => { keys.push(cmd.input.Key.channelArn); return { Item: items[cmd.input.Key.channelArn] }; } };
    const rows = await o.readCallRows(client, 'table', 'Customer-API-availability', ARN);
    expect(rows.roomArn).toBe('room-1');
    expect(keys[0]).toBe(`watch#alarm#${ARN}`);
    const legacy: string[] = [];
    await o.readCallRows({ send: async (cmd: { input: { Key: { channelArn: string } } }) => { legacy.push(cmd.input.Key.channelArn); return {}; } }, 'table', 'Customer-API-availability', ARN);
    expect(legacy.slice(0, 2)).toEqual([`watch#alarm#${ARN}`, 'watch#alarm#Customer-API-availability']);
  });
});
