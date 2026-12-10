/**
 * A CONVERSATION A FACT OPENS WATCHES ITS RECORD, AND ONLY ITS CONNECTOR REACHES IT (ADR-069 decision 4).
 *
 * An `open` step that declares `watches: 'fact'` records the external record of the connector fact that started its run as a key
 * of the connector's own kind on the conversation it opens: the kind is the connector's id and the id is the record the receiver's
 * record confirmed, never a caller's value. The creator keeps one live conversation per key (proven for every watched key in
 * `an-opener-records-the-key-it-watches.test.ts`), so a second trigger for the same incident opens no second conversation. What
 * this proves:
 *
 *  - the step records the confirmed fact's record under the connector's kind, and nothing for a run no fact started, a step that
 *    does not declare it, another event, a leaf child, or a kind the platform or an opener owns;
 *  - DENY: `watches` is `fact` alone, on `event-received` alone;
 *  - DENY: a later fact reaches a connector's key only where the receiver confirmed it under that same connector's record: a fact
 *    of another connector is refused before any watch is looked up;
 *  - a connector kind is a declared event connector's id, never a kind the platform fixes or an opener records, and the trigger
 *    service is told the declared connectors only where a connector receives events.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { eventWorkflowErrors, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { factWatch } from '../../lambda/src/lib/router/workflow-runs';
import { handleWatchEvent } from '../../lambda/src/lib/router/watch-events';
import { connectorRecordConfirms, type FactClaim } from '../../lambda/src/lib/connector-fact-record';
import {
  CONTACT_CENTER_WATCH_KIND, NAMED_WATCH_KIND, PATTERN_WATCH_KIND, PROCESS_WATCH_KIND, connectorWatchKindOf, declaredConnectorKinds, isConnectorWatchKind,
} from '../../lib/config/conversation-types';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const INCIDENT = 'PABC123';
const NOW_S = Math.floor(Date.now() / 1000);
const FACT_RUN = { event: 'event-received' as const, ruleEvent: { rule: 'abcdef012345', window: 7, fact: { connector: 'pagerduty', record: INCIDENT } } };
const SRC = join(__dirname, '..', '..');

describe('the open step records the confirmed fact\'s record under its connector\'s kind', () => {
  const step = { type: 'ops', watches: 'fact' as const };

  it('records the record the run was keyed by, under the connector\'s id', () => {
    expect(factWatch(step, FACT_RUN)).toEqual({ kind: 'pagerduty', id: INCIDENT });
  });

  it('DENY: records nothing for a run no fact started, a step that does not declare it, or another event', () => {
    expect(factWatch(step, { event: 'event-received', ruleEvent: { rule: 'abcdef012345', window: 7 } })).toBeUndefined();
    expect(factWatch({ type: 'ops' }, FACT_RUN)).toBeUndefined();
    expect(factWatch(step, { ...FACT_RUN, event: 'alarm-state-changed' })).toBeUndefined();
  });

  it('DENY: records nothing on a leaf conversation, under a kind the platform owns, or for a record that is not an id', () => {
    expect(factWatch({ type: 'customer-messaging', watches: 'fact' }, FACT_RUN)).toBeUndefined();
    for (const kind of [NAMED_WATCH_KIND, PATTERN_WATCH_KIND, PROCESS_WATCH_KIND, CONTACT_CENTER_WATCH_KIND]) {
      expect(factWatch(step, { ...FACT_RUN, ruleEvent: { ...FACT_RUN.ruleEvent, fact: { connector: kind, record: INCIDENT } } })).toBeUndefined();
    }
    expect(factWatch(step, { ...FACT_RUN, ruleEvent: { ...FACT_RUN.ruleEvent, fact: { connector: 'pagerduty', record: 'not an id' } } })).toBeUndefined();
  });

  it('the router hands the key to the creator, which keeps one live conversation per key', () => {
    const runs = readFileSync(join(SRC, 'lambda', 'src', 'lib', 'router', 'workflow-runs.ts'), 'utf8');
    expect(runs).toMatch(/factWatch\(def, ctx\) \? \{ watchesRef: factWatch\(def, ctx\) \}/);
    const creator = readFileSync(join(SRC, 'lambda', 'src', 'typed-conversation-from-event.ts'), 'utf8');
    expect(creator).toMatch(/a live conversation already watches the key; nothing is created/);
  });
});

describe('DENY: watches is declared as fact, on event-received', () => {
  const wf = (open: Record<string, unknown>, on = 'event-received'): EventWorkflow => ({
    on, types: ['ops-team'], initial: 'open',
    states: { open: { open: { type: 'ops', for: { typeRole: 'on-call:ops' }, ...open }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
  } as unknown as EventWorkflow);

  it('accepts watches: fact on event-received', () => {
    expect(eventWorkflowErrors('t', wf({ watches: 'fact' }))).toEqual([]);
  });

  it('refuses any other value, and any other event', () => {
    expect(eventWorkflowErrors('t', wf({ watches: 'resource' })).join('\n')).toMatch(/watches is fact/);
    expect(eventWorkflowErrors('t', wf({ watches: 'fact' }, 'alarm-state-changed')).join('\n')).toMatch(/watches is fact only on event-received/);
  });
});

describe('DENY: a later fact reaches a connector\'s key only as that connector\'s confirmed fact', () => {
  const RECORD = {
    state: 'published', publishedAt: NOW_S - 30, factClassification: '', factVendor: 'pagerduty', factType: 'incident.acknowledge',
    factRecordId: INCIDENT, admittedPeople: [], admittedRoles: [],
  };
  const confirms = (claim: FactClaim) => connectorRecordConfirms(claim, { table: async () => 'replay', get: async () => RECORD });
  const BINDING = { workflow: 'ops-room', type: 'ops', kind: 'pagerduty', source: 'ae.connector', detailType: 'pagerduty.incident.acknowledge' };
  const event = (connectorId: string) => ({
    rule: 'abcdef012345', at: new Date().toISOString(), source: 'ae.connector', detailType: 'pagerduty.incident.acknowledge', resource: '', key: INCIDENT,
    fact: { connectorId, eventId: 'ev-2', recordId: INCIDENT },
  });
  const deps = () => {
    const watchOf = jest.fn(async () => ({ room: `${APP}/channel/inc-1`, classification: '' }));
    return { binding: async () => BINDING, watchOf, watches: async () => true, roomTags: async () => null, confirms };
  };
  const saved = process.env.APP_INSTANCE_ARN;
  beforeAll(() => { process.env.APP_INSTANCE_ARN = APP; });
  afterAll(() => { process.env.APP_INSTANCE_ARN = saved; });

  it('a fact another connector\'s receiver recorded is refused before any watch is looked up', async () => {
    const d = deps();
    expect(await handleWatchEvent(event('another-pagerduty'), d)).toEqual({ ran: false, reason: 'a connector key is reached only by a confirmed fact of that connector' });
    expect(d.watchOf).not.toHaveBeenCalled();
  });

  it('a fact of the key\'s own connector goes on to the watch', async () => {
    const d = deps();
    expect(await handleWatchEvent(event('pagerduty'), d)).toEqual({ ran: false, reason: 'the conversation that watches the key is gone' });
    expect(d.watchOf).toHaveBeenCalledTimes(1);
  });
});

describe('a connector kind is a declared event connector\'s id, and nothing else\'s', () => {
  const declared = [{ id: 'pagerduty', vendor: 'pagerduty', classification: 'premium' }];

  it('names a declared connector, and refuses a kind the platform fixes or an opener records', () => {
    expect(connectorWatchKindOf('pagerduty', declared)).toEqual(declared[0]);
    expect(connectorWatchKindOf('salesforce', declared)).toBeUndefined();
    for (const kind of [NAMED_WATCH_KIND, PATTERN_WATCH_KIND, PROCESS_WATCH_KIND, CONTACT_CENTER_WATCH_KIND]) expect(isConnectorWatchKind(kind)).toBe(false);
    const opened = { ops: { classifications: ['premium'], initiation: 'system', openedBy: [{ source: 'ae.ops', detailType: 'Incident opened', values: { forPerson: 'a@example.com' }, watches: { kind: 'incident', path: '$.detail.id' } }] } };
    expect(isConnectorWatchKind('incident', opened as never)).toBe(false);
  });

  it('reads the declared list fail-closed: anything malformed is no connector', () => {
    expect(declaredConnectorKinds(undefined)).toEqual([]);
    expect(declaredConnectorKinds('not json')).toEqual([]);
    expect(declaredConnectorKinds(JSON.stringify([{ id: 'pagerduty' }, ...declared]))).toEqual(declared);
  });

  it('the trigger service is told the connectors only where one receives events, and checks a connector kind\'s vendor and classification', () => {
    const construct = readFileSync(join(SRC, 'lib', 'constructs', 'connectors.ts'), 'utf8');
    expect(construct).toMatch(/if \(!scope\.node\.tryGetContext\('connectors'\)\) return \{\};/);
    const api = readFileSync(join(SRC, 'lambda', 'src', 'event-triggers-api.ts'), 'utf8');
    expect(api).toContain("connectorKind && !p['detail-type'][0].startsWith(`${connectorKind.vendor}.`)");
    expect(api).toContain('connectorKind && connectorKind.classification !== classification');
  });
});
