/**
 * A RUN'S START IS ONE ARCHIVE FACT THAT NAMES WHAT STARTED IT (ADR-069 decision 13; tenets D7, D8).
 *
 * What it proves: a run that claims its key puts one `AE_RUN_STARTED` fact through the task service, on the stream the archive already
 * reads, keyed `<runKey>#start`, so its end (`AE_RUN_ENDED`, the same run key) joins it after the receiver's replay record has expired.
 * On a connector fact's run it carries the fact's ids as the receiver's record confirmed them (the connector, the vendor's event and
 * record ids, the record's number and service, the linked alarm's ARN with how and when, or why none was linked), and never the
 * record's title or any text the vendor wrote. The archive's consumer reads it as a row of its own type, as every platform fact.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { PLATFORM_FACT_EVENT_TYPES, putRunStartedFact, runStartedFactOf, runTriggerFactOf } from '../../lambda/src/lib/archive-facts';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { runTriggerOf } from '../../lambda/src/lib/router/watch-events';

const ACCOUNT = '111122223333';
const ALARM = `arn:aws:cloudwatch:us-east-1:${ACCOUNT}:alarm:Customer-API-availability`;
const CHANNEL = `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/i/channel/conv-checkout-incident-1800000000000-0a1b2c3d4e5f`;
const RUN_KEY = 'event-received#rule-abc#pagerduty-ops#QEXAMPLE0000014#ops-premium';

const LINKED = {
  connector: 'pagerduty-ops', eventId: '01JEVENT', recordId: 'QEXAMPLE0000014', recordNumber: 14, service: 'PEXAMPL',
  alarm: ALARM, alarmLinkedBy: 'declared', alarmConfirmedAt: 1796332694, alarmSince: 1796332690,
};

describe('the fact', () => {
  afterEach(() => { delete process.env.FACT_STREAM_NAME; });

  it('is a platform fact type the archive projects', () => {
    expect(PLATFORM_FACT_EVENT_TYPES).toContain('AE_RUN_STARTED');
  });

  it('carries the run, the conversation id, the trigger and the fact by its ids, with the writer\'s classification', () => {
    const fact = runStartedFactOf({
      channelArn: CHANNEL, runKey: RUN_KEY, workflow: 'incident', trigger: 'event-received', resource: ALARM, fact: LINKED,
      classification: 'basic', processId: 'abcdef012345',
    }, 'premium', '2026-12-03T21:18:15.000Z');
    expect(fact).toEqual({
      factId: `${RUN_KEY}#start`, channelArn: CHANNEL, conversationId: 'conv-checkout-incident-1800000000000-0a1b2c3d4e5f', runKey: RUN_KEY,
      workflow: 'incident', trigger: 'event-received', classification: 'premium', resource: ALARM, fact: LINKED, processId: 'abcdef012345',
      at: '2026-12-03T21:18:15.000Z',
    });
  });

  it('keeps no field that is not one of its ids, and no id of another shape', () => {
    const fact = runTriggerFactOf({
      ...LINKED, title: 'Average SuccessRate LessThanThreshold 90.0', service: 'not a service id', recordNumber: -1, alarmSince: 'yesterday',
    });
    expect(fact).toEqual({ connector: 'pagerduty-ops', eventId: '01JEVENT', recordId: 'QEXAMPLE0000014', alarm: ALARM, alarmLinkedBy: 'declared', alarmConfirmedAt: 1796332694 });
    expect(JSON.stringify(fact)).not.toMatch(/Average|Threshold/);
    // A LINK WITHOUT HOW IT WAS MADE IS NO LINK, and an alarm of another shape is none.
    expect(runTriggerFactOf({ ...LINKED, alarmLinkedBy: 'guessed' })?.alarm).toBeUndefined();
    expect(runTriggerFactOf({ ...LINKED, alarm: 'Customer-API-availability' })?.alarm).toBeUndefined();
    // NO CONNECTOR, EVENT OR RECORD, NO TRIGGER FACT.
    for (const missing of ['connector', 'eventId', 'recordId']) expect(runTriggerFactOf({ ...LINKED, [missing]: undefined })).toBeUndefined();
  });

  it('says why no alarm is linked, where none was', () => {
    expect(runTriggerFactOf({ connector: 'pagerduty-ops', eventId: 'e', recordId: 'r', service: 'PEXAMPL', alarmUnlinked: 'not-in-alarm', alarmConfirmedAt: 1796332694 }))
      .toEqual({ connector: 'pagerduty-ops', eventId: 'e', recordId: 'r', service: 'PEXAMPL', alarmUnlinked: 'not-in-alarm', alarmConfirmedAt: 1796332694 });
    expect(runTriggerFactOf({ connector: 'pagerduty-ops', eventId: 'e', recordId: 'r', alarmUnlinked: 'because' })).toEqual({ connector: 'pagerduty-ops', eventId: 'e', recordId: 'r' });
  });

  it('is no fact without its conversation, run key or workflow', () => {
    for (const missing of ['channelArn', 'runKey', 'workflow']) {
      expect(runStartedFactOf({ channelArn: CHANNEL, runKey: RUN_KEY, workflow: 'incident', [missing]: undefined }, 'premium', 'now')).toBeUndefined();
    }
  });

  it('is put on the archive\'s stream as its own type, and read by the archive as a row of it', async () => {
    process.env.FACT_STREAM_NAME = 'chime-messaging-x';
    const fact = runStartedFactOf({ channelArn: CHANNEL, runKey: RUN_KEY, workflow: 'incident', trigger: 'event-received', fact: LINKED }, 'premium', '2026-12-03T21:18:15.000Z')!;
    const sent: Array<{ input: { StreamName: string; PartitionKey: string; Data: Uint8Array } }> = [];
    await expect(putRunStartedFact(fact, { send: async (cmd) => { sent.push(cmd as never); } })).resolves.toBe(true);
    expect(sent[0].input.PartitionKey).toBe(CHANNEL);
    const rec = JSON.parse(Buffer.from(sent[0].input.Data).toString('utf8'));
    expect(rec.EventType).toBe('AE_RUN_STARTED');
    const { transformToMessageRecord } = await import('../../lambda/src/analytics-aurora/kinesis-archival');
    const row = await transformToMessageRecord(rec);
    expect(row).toMatchObject({ event_type: 'AE_RUN_STARTED', message_id: `AE_RUN_STARTED-${RUN_KEY}#start`, channel_arn: CHANNEL, content: null, conversation_classification: 'premium' });
    expect(row!.metadata).toMatchObject({ runKey: RUN_KEY, fact: { recordId: 'QEXAMPLE0000014', alarm: ALARM } });
  });
});

describe('the run records it', () => {
  it('once, when it claims its key, and never on a resume or a lost claim', async () => {
    const { runEventWorkflow } = await import('../../lambda/src/lib/event-workflow');
    const started: number[] = [];
    const wf = { on: 'assistant-joined', initial: 'done', states: { done: { disposition: 'success' } } } as never;
    const deps = {
      claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', send: async () => true, dispatchAgent: async () => true,
      started: async () => { started.push(1); },
    };
    const ctx = { event: 'assistant-joined', channelArn: 'c', values: {} } as never;
    await runEventWorkflow('w', wf, ctx, deps as never);
    await runEventWorkflow('w', wf, ctx, { ...deps, claimRun: async () => false } as never);
    await runEventWorkflow('w', wf, ctx, deps as never, { from: 'done' });
    expect(started).toEqual([1]);
    // A START THAT CANNOT BE RECORDED NEVER HOLDS UP THE RUN (tenet D5).
    await expect(runEventWorkflow('w', wf, ctx, { ...deps, started: async () => { throw new Error('throttled'); } } as never)).resolves.toMatchObject({ ran: true });
  });

  it('alongside the run\'s first step, never before it, and landed before the run returns', async () => {
    const { runEventWorkflow } = await import('../../lambda/src/lib/event-workflow');
    const order: string[] = [];
    let land: () => void = () => undefined;
    const wf = { on: 'assistant-joined', initial: 'hello', states: { hello: { send: { template: 'incident-declared', to: 'room' }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } } as never;
    const deps = {
      claimRun: async () => true, claimStep: async () => true, mentionName: async () => '', dispatchAgent: async () => true,
      send: async () => { order.push('first step'); return true; },
      started: () => new Promise<void>((resolve) => { order.push('start asked'); land = () => { order.push('start landed'); resolve(); }; }),
    };
    const ctx = { event: 'assistant-joined', channelArn: 'c', values: {} } as never;
    let returned = false;
    const run = runEventWorkflow('w', wf, ctx, deps as never).then((r) => { returned = true; return r; });
    // THE FIRST STEP RAN while the start's record was still in flight; the run has not returned without it.
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(['start asked', 'first step']);
    expect(returned).toBe(false);
    land();
    await expect(run).resolves.toMatchObject({ ran: true });
    expect(order).toEqual(['start asked', 'first step', 'start landed']);
  });

  it('from the receiver\'s record alone: the link, how and when, or why there is none', async () => {
    const record = {
      state: 'published', factClassification: 'premium', factVendor: 'pagerduty', factType: 'incident.triggered', factRecordId: 'QEXAMPLE0000014',
      publishedAt: 1796332695, admittedRoles: [], factRecordNumber: 14, factRecordTitle: 'Average SuccessRate LessThanThreshold 90.0',
      factRecordService: 'PEXAMPL', factRecordAlarm: ALARM, factAlarmLinkedBy: 'declared', factAlarmConfirmedAt: 1796332694, factAlarmSince: 1796332690,
    };
    const claim = { connectorId: 'pagerduty-ops', eventId: '01JEVENT', recordId: 'QEXAMPLE0000014', classification: 'premium', detailType: 'pagerduty.incident.triggered' };
    const read = (rec: Record<string, unknown>) => connectorRecordConfirms(claim, { table: async () => 't', get: async () => rec });
    const linked = (await read(record))!;
    expect(linked.alarmLink).toEqual({ by: 'declared', confirmedAt: 1796332694, since: 1796332690 });
    const trigger = runTriggerOf({ connector: 'pagerduty-ops', eventId: '01JEVENT', record: linked });
    expect(trigger).toEqual(LINKED);
    expect(JSON.stringify(trigger)).not.toMatch(/Average|Threshold/);
    const { factRecordAlarm: _a, factAlarmLinkedBy: _b, factAlarmSince: _c, ...bare } = record;
    const unlinked = (await read({ ...bare, factAlarmUnlinked: 'not-in-alarm' }))!;
    expect(unlinked.alarmUnlinked).toEqual({ reason: 'not-in-alarm', confirmedAt: 1796332694 });
    expect(runTriggerOf({ connector: 'pagerduty-ops', eventId: '01JEVENT', record: unlinked })).toEqual({
      connector: 'pagerduty-ops', eventId: '01JEVENT', recordId: 'QEXAMPLE0000014', recordNumber: 14, service: 'PEXAMPL', alarmUnlinked: 'not-in-alarm', alarmConfirmedAt: 1796332694,
    });
  });

  it('through the task service, the stream\'s one writer, with the confirmed fact handed to the run from the rule event', () => {
    const src = (p: string) => readFileSync(resolve(__dirname, '../../lambda/src', p), 'utf8');
    expect(src('task-service.ts')).toMatch(/case 'recordRunStarted':\s*return recordRunStarted\(/);
    expect(src('task-service.ts')).toMatch(/refusesChannel\(input\.channelArn\)\) return \{ recorded: false \};\s*const fact = runStartedFactOf\(input, SERVICE_CLASSIFICATION/);
    expect(src('lib/router/workflow-engine.ts')).toMatch(/started: async \(\) => \{[\s\S]{0,400}recordRunStarted\(\{[\s\S]{0,400}fact: ctx\.triggerFact/);
    expect(src('lib/router/watch-events.ts')).toMatch(/\.\.\.\(fact \? \{ triggerFact: runTriggerOf\(fact\) \} : \{\}\)/);
  });
});
