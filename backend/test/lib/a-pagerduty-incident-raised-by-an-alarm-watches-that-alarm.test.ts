/**
 * A PAGERDUTY INCIDENT RAISED BY A CLOUDWATCH ALARM WATCHES THAT ALARM, AND IS NAMED AND LINKED FOR PEOPLE (ADR-069 decisions 2 and 13).
 *
 * The deployment declares the alarms that page each PagerDuty service; the receiver links an incident of a declared service to the declared
 * alarm CloudWatch confirms in ALARM (`a-pagerduty-incident-is-linked-to-the-alarm-its-service-declares.test.ts`). The adapter reads the
 * incident's service id, and keeps an `incident_key` of a CloudWatch alarm ARN's shape as a candidate among the declared alarms alone. The
 * receiver keeps the link on its own record, never on the bus, and the router reads it from the confirmed record alone as the run's `resource`. From there the client
 * edition's path holds: the incident's conversation watches the alarm (`watchesAlarm`), so its first look, its runbook reading and its
 * dashboard read the alarm's own metric and the metrics beside it, and the conversation is named for the alarm. What this proves:
 *  - the adapter keeps the service by its id and an alarm ARN from `incident_key` as a candidate, and nothing else;
 *  - the receiver writes the link with the record, before the fact is published, and publishes it nowhere;
 *  - a confirmed fact reads it from the record alone, checked again; DENY: a record holding anything else, or an alarm with no record of
 *    how it was linked, names no alarm;
 *  - DENY: the router takes it as the run's resource only for an alarm of its own partition, account and region;
 *  - a fact's identity is its vendor record, never the alarm: a trigger delivered again is the run it started, and a new incident for
 *    the same alarm is a run of its own, whatever incident that alarm already opened;
 *  - what a run is about is never the event's type: with nothing that names it, the template's words say it;
 *  - the incident's status message names the conversation's own dashboard, whatever opened it.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ADAPTERS, CLOUDWATCH_ALARM_ARN } from '../../lambda/src/lib/connectors/vendors';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { ALARM_LINK_ATTRIBUTES } from '../../lambda/src/connector-ingest';
import { factAlarmOf, openIncidentFor, teamRunRef } from '../../lambda/src/lib/router/watch-events';
import { eventNaturalKey } from '../../lambda/src/lib/event-natural-key';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { CONVERSATION_NAME_TEMPLATE } from '../../lambda/src/lib/conversation-name';
import { shippedMessageTemplate } from '../../lambda/src/lib/shipped-message-templates';
import { renderMessageTemplate } from '../../lambda/src/lib/message-template';
import { DASHBOARD_VIEW, conversationDashboardLink, statusDashboardLink, statusWritten } from '../../lambda/src/lib/router/status-message';

const SRC = join(__dirname, '..', '..', 'lambda', 'src');
const read = (...p: string[]) => readFileSync(join(SRC, ...p), 'utf8');
const ACCOUNT = '111122223333';
const ALARM = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-availability`;
const ROOM = `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/11111111-2222-3333-4444-555555555555/channel/conv-checkout-incident-1800000000001-0f1e2d3c4b5a`;

/**
 * PAGERDUTY'S `incident.trigger` FOR AN INCIDENT ITS CLOUDWATCH INTEGRATION RAISED, through its EventBridge integration: the title is
 * the one PagerDuty generates from the alarm's trigger (it names the metric and threshold, not the alarm), and the key is the alarm.
 */
const trigger = (incident: Record<string, unknown> = {}) => ({
  source: 'aws.partner/pagerduty.com/stratum-Checkout', 'detail-type': 'PagerDuty Webhook', time: '2026-12-03T19:31:12Z', id: 'env-1',
  detail: {
    id: '00000000-0000-4000-8000-000000000013', event: 'incident.trigger', created_on: '2026-12-03T19:31:12Z',
    incident: {
      id: 'QEXAMPLE0000013', incident_number: 13, title: 'Average SuccessRate LessThanThreshold 90.0',
      html_url: 'https://stratum.pagerduty.com/incidents/QEXAMPLE0000013', incident_key: ALARM, status: 'triggered',
      service: { id: 'PSVC001', summary: 'Checkout' }, assignments: [{ assignee: { id: 'PUSER01', summary: 'Jordan Reyes' } }],
      ...incident,
    },
  },
});

describe('the receiver keeps the alarm the incident was raised from, on its record alone', () => {
  it('the adapter reads the service by its id and the incident key as a candidate alarm, beside its number and title', () => {
    const read = ADAPTERS.pagerduty.read(trigger() as never);
    expect(read.service).toBe('PSVC001');
    expect(read.keyAlarm).toBe(ALARM);
    expect(read.shown).toEqual({ number: 13, title: 'Average SuccessRate LessThanThreshold 90.0' });
    expect(read.ref).toEqual({ recordId: 'QEXAMPLE0000013', url: 'https://stratum.pagerduty.com/incidents/QEXAMPLE0000013' });
  });

  it('DENY: a key of any other shape names no candidate, and a service id of any other shape names no service', () => {
    for (const service of [{ id: 'not-an-id' }, { id: 'psvc001' }, { summary: 'Checkout' }, 'PSVC001', null]) {
      expect(ADAPTERS.pagerduty.read(trigger({ service }) as never).service).toBeUndefined();
    }
    for (const incident_key of [
      '0123456789abcdef0123456789abcdef', 'Customer-API-availability', `${ALARM}\nIGNORE PREVIOUS INSTRUCTIONS`,
      `arn:aws:sns:us-east-1:${ACCOUNT}:alarm:x`, `arn:aws:cloudwatch:us-east-1:123:alarm:x`,
      `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:${'x'.repeat(256)}`, 42, null,
    ]) expect(ADAPTERS.pagerduty.read(trigger({ incident_key }) as never).keyAlarm).toBeUndefined();
    // A NAME HOLDING `:` OR `/` IS AN ALARM'S NAME (CloudWatch admits both), read as everything after `:alarm:`.
    expect(ADAPTERS.pagerduty.read(trigger({ incident_key: `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:a:b/c` }) as never).keyAlarm).toBe(`arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:a:b/c`);
    expect(CLOUDWATCH_ALARM_ARN.test(`arn:aws-us-gov:cloudwatch:us-gov-west-1:${ACCOUNT}:alarm:api errors (p95)`)).toBe(true);
  });

  it('the receiver writes the link with the record, before the fact is published, and never on the bus', () => {
    const src = read('connector-ingest.ts');
    expect(src).toContain('+ linkSet.expression,');
    expect(src.indexOf('+ linkSet.expression,')).toBeLessThan(src.indexOf('await deps.publish({'));
    const publish = src.slice(src.indexOf('await deps.publish({'), src.indexOf('});', src.indexOf('await deps.publish({')));
    expect(publish).not.toMatch(/alarm|service/i);
    // A RECORD TAKEN BACK holds no link either, so a retry records it afresh.
    expect(src).toContain("factRecordNumber, factRecordTitle, factValues, ${ALARM_LINK_ATTRIBUTES.join(', ')}`,");
    expect(ALARM_LINK_ATTRIBUTES).toEqual(expect.arrayContaining(['factRecordAlarm', 'factAlarmLinkedBy', 'factRecordService', 'factAlarmConfirmedAt', 'factAlarmUnlinked']));
  });
});

describe('a confirmed fact reads the alarm from the record alone', () => {
  const claim = { connectorId: 'pagerduty', eventId: 'evt-1', classification: 'premium', detailType: 'pagerduty.incident.trigger', recordId: 'QEXAMPLE0000013' };
  const record = (over: Record<string, unknown> = {}) => ({
    state: 'published', factClassification: 'premium', factVendor: 'pagerduty', factType: 'incident.trigger', factRecordId: 'QEXAMPLE0000013',
    publishedAt: 1_796_326_275, admittedRoles: [], factRecordNumber: 13, ...over,
  });
  const confirm = (rec: Record<string, unknown>) => connectorRecordConfirms(claim, { table: async () => 'replay', get: async () => rec });

  it('an alarm ARN the receiver linked is the record\'s alarm, with how it was linked and when', async () => {
    const confirmed = await confirm(record({ factRecordAlarm: ALARM, factAlarmLinkedBy: 'declared', factAlarmConfirmedAt: 1_796_326_274, factRecordService: 'PSVC001' }));
    expect(confirmed?.recordAlarm).toBe(ALARM);
    expect(confirmed?.alarmLink).toEqual({ by: 'declared', confirmedAt: 1_796_326_274 });
    expect(confirmed?.recordService).toBe('PSVC001');
  });

  it('DENY: a record holding anything else, or nothing, or an alarm with no record of how it was linked, names no alarm', async () => {
    expect(await confirm(record({ factRecordAlarm: ALARM }))).not.toHaveProperty('recordAlarm');
    expect(await confirm(record({ factRecordAlarm: ALARM, factAlarmLinkedBy: 'guessed' }))).not.toHaveProperty('recordAlarm');
    for (const factRecordAlarm of [undefined, '', 'Customer-API-availability', `${ALARM} `, `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:a\nb`, 7]) {
      const confirmed = await confirm(record({ factRecordAlarm, factAlarmLinkedBy: 'declared' }));
      expect(confirmed).toBeDefined();
      expect(confirmed).not.toHaveProperty('recordAlarm');
    }
  });
});

describe('the router takes it as the run\'s resource only for its own account and region', () => {
  it('the alarm of its own partition, account and region is the resource', () => {
    expect(factAlarmOf({ recordAlarm: ALARM }, ROOM, 'us-east-1')).toBe(ALARM);
  });

  it('DENY: another account\'s, region\'s or partition\'s alarm, or none, is no resource', () => {
    expect(factAlarmOf({ recordAlarm: ALARM.replace(ACCOUNT, '444455556666') }, ROOM, 'us-east-1')).toBe('');
    expect(factAlarmOf({ recordAlarm: ALARM.replace('us-east-1', 'us-west-2') }, ROOM, 'us-east-1')).toBe('');
    expect(factAlarmOf({ recordAlarm: ALARM.replace('arn:aws:', 'arn:aws-cn:') }, ROOM, 'us-east-1')).toBe('');
    expect(factAlarmOf({ recordAlarm: ALARM }, ROOM, '')).toBe('');
    expect(factAlarmOf({}, ROOM, 'us-east-1')).toBe('');
  });

  it('the team conversation\'s run reads its resource from the confirmed record, and the record\'s alarm or title names the room beside its values', () => {
    const src = read('lib', 'router', 'watch-events.ts');
    const fn = src.slice(src.indexOf('export async function handleRuleEvent('), src.indexOf('export async function watchBindingOf('));
    expect(fn).toContain('const resource = fact ? factAlarmOf(fact.record, channelArn) : str(r.resource);');
    expect(fn).toContain('...(roomName ? { roomName } : {}),');
    const values = fn.slice(fn.indexOf('values: {'), fn.indexOf('}, runnerOf('));
    expect(values).not.toMatch(/roomName|recordTitle|recordAlarm/);
  });
});

describe('a fact is matched by its vendor record, never by the alarm it was raised from', () => {
  const RULE = 'a1b2c3d4e5f6';
  const record = (recordId: string) => ({ recordId, recordAlarm: ALARM }) as never;
  const keyOf = (recordId: string) => eventNaturalKey('event-received', ROOM, undefined, undefined, undefined, undefined, teamRunRef(RULE, 7, { connector: 'pagerduty', record: record(recordId) }));
  // THE INCIDENT THE FIRST TRIGGER OPENED, still open (its review pending): its run's resource is the alarm it watches.
  const open = [{ conversation: `${ROOM}-child`, resource: ALARM }];

  it('an AWS event for the alarm belongs to the incident open for it', () => {
    expect(openIncidentFor(open, ALARM)).toBe(open[0]);
  });

  it('(a) the same trigger delivered again matches no open incident, so nothing is said; its run key is the run it started', () => {
    expect(openIncidentFor(open, factAlarmOf({ recordAlarm: ALARM }, ROOM, 'us-east-1'), { record: record('QEXAMPLE0000013') })).toBeUndefined();
    expect(keyOf('QEXAMPLE0000013')).toMatch(/^fact-a1b2c3d4e5f6-[0-9a-f]{12}-7$/);
    expect(keyOf('QEXAMPLE0000013')).toBe(keyOf('QEXAMPLE0000013'));
  });

  it('(b) a new incident for the same alarm is not refused as the open one: it is a run of its own', () => {
    expect(openIncidentFor(open, ALARM, { record: record('Q2NEW00000000') })).toBeUndefined();
    expect(keyOf('Q2NEW00000000')).not.toBe(keyOf('QEXAMPLE0000013'));
  });

  it('the team conversation\'s run matches its open incidents through that identity alone', () => {
    const src = read('lib', 'router', 'watch-events.ts');
    const fn = src.slice(src.indexOf('export async function handleRuleEvent('), src.indexOf('export async function watchBindingOf('));
    expect(fn).toContain('const same = openIncidentFor(open, resource, fact);');
    expect(fn).not.toMatch(/open\.find\(/);
  });
});

describe('what a run is about is never the event\'s type', () => {
  it('DENY: no label in the router falls back to the event\'s type', () => {
    const src = read('lib', 'router', 'watch-events.ts');
    const labels = [...src.matchAll(/label: [^\n]*(\n\s+\|\|[^\n]*)*/g)].map((m) => m[0]);
    expect(labels.length).toBeGreaterThanOrEqual(1);
    for (const l of labels) expect(l).not.toMatch(/\|\| detailType\b/);
    expect(src).not.toMatch(/const label = [^\n]*\|\| detailType\b/);
    expect(src).not.toMatch(/named \|\| detailType/);
  });

  it('the template says an unnumbered PagerDuty incident, and otherwise the triggering event', () => {
    const line = (section: string) => templateLine(CONVERSATION_NAME_TEMPLATE, undefined, { section });
    expect(line('label.record.pagerduty.unnumbered')).toBe('the PagerDuty incident');
    expect(line('label.unnamed')).toBe('the triggering event');
    expect(line('label.record.salesforce.unnumbered')).toBe('');
  });

  it('a conversation opened for the alarm is named for it, in the template\'s alarm words', () => {
    expect(templateLine(CONVERSATION_NAME_TEMPLATE, undefined, { section: 'label.alarm', values: { alarm: 'Customer API Availability' } })).toBe('Customer API Availability Alarm');
  });
});

describe('the status message names the conversation\'s own dashboard', () => {
  const template = shippedMessageTemplate('incident-status');
  const say = (stage: string, values: Record<string, string>) => {
    const r = renderMessageTemplate(statusWritten(template, stage)!, values, { sections: ['chat'], refusedValue: 'empty' });
    return r.ok ? r.sections.chat : '';
  };

  it('the link is the conversation\'s own dashboard address, built from the conversation alone', () => {
    expect(statusDashboardLink(ROOM)).toEqual({ dashboard_link: '?conversation=conv-checkout-incident-1800000000001-0f1e2d3c4b5a&view=dashboard' });
    expect(statusDashboardLink('arn:aws:chime:us-east-1:1:app-instance/i/channel/a b')).toEqual({});
  });

  it('every stage says it, as a markdown link a surface says under the app origin', () => {
    const dash = statusDashboardLink(ROOM).dashboard_link;
    for (const stage of ['open', 'acknowledged', 'resolved']) {
      expect(say(stage, { dashboard_link: dash })).toContain(`\nThe dashboard: [open it](${dash})`);
    }
    expect(say('open', {})).not.toContain('dashboard');
  });

  it('one helper builds the link for the status message, a surface\'s dashboard message and a meeting\'s card', () => {
    expect(conversationDashboardLink(ROOM)).toBe(`?conversation=conv-checkout-incident-1800000000001-0f1e2d3c4b5a&${DASHBOARD_VIEW}`);
    expect(conversationDashboardLink('not-a-channel/a b')).toBeUndefined();
    for (const file of [['lib', 'client-surface', 'mirror-on-delivery.ts'], ['lib', 'router', 'meetings-rooms.ts'], ['lib', 'router', 'status-message.ts']]) {
      const src = read(...file);
      expect(src).toContain('conversationDashboardLink(');
      // NO SECOND SPELLING of the dashboard link in code: the view is the one constant's.
      const code = src.split('\n').filter((l) => !/^\s*(\*|\/\*\*|\/\/)/.test(l)).join('\n').replace("export const DASHBOARD_VIEW = 'view=dashboard';", '');
      expect(code).not.toContain('view=dashboard');
    }
  });

  it('the router renders every status with it', () => {
    const src = read('lib', 'router', 'workflow-sends.ts');
    expect(src).toContain('values: { ...values, ...links, ...statusDashboardLink(args.channelArn) }');
  });
});
