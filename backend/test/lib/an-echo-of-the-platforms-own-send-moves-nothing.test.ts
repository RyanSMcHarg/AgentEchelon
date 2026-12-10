/**
 * AN ECHO OF THE PLATFORM'S OWN SEND MOVES NOTHING (ADR-069 decision 7). When PagerDuty reports a change the platform's sender made
 * (a resolve, a note), the receiver matches it against the send record: the same connector, the same incident, the change's event
 * type, inside the echo window. A match takes one of that send's awaited echoes, is recorded as its echo with the send's id, and
 * nothing is published, so no router can move a run, cancel a runbook task or record a stage on it. A replay of the echo is a
 * duplicate. Outside the window, past the sends awaited, of another type or for another incident, the event is the vendor's own
 * and is published as any fact is; a fact on the bus naming the echo's event id confirms nothing, since its record is not published.
 * A connector that sends nothing never looks.
 */
import { handleEvent, type IngestDeps } from '../../lambda/src/connector-ingest';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { ECHO_WINDOW_SECONDS, echoIndexKey } from '../../lambda/src/lib/connectors/send-record';
import type { PartnerEvent } from '../../lambda/src/lib/connectors/vendors';
import type { RuntimeConnector } from '../../lib/config/connectors';

const NOW = Date.parse('2026-11-24T12:00:00Z');
const SOURCE = 'aws.partner/pagerduty.com/acme-incidents';
const INCIDENT = 'Q1ABCD2EFG';
const PD: RuntimeConnector = {
  id: 'pagerduty', vendor: 'pagerduty', capabilities: ['ingest', 'resolveParticipant'], subscribes: ['incident.resolve', 'incident.annotate', 'incident.acknowledge'],
  eventSource: SOURCE, classification: 'premium', namespace: 'pagerduty', sends: { events: ['resolve', 'add_note'], from: 'integration@example.com' },
};

const event = (id: string, type = 'incident.resolve', incident = INCIDENT): PartnerEvent => ({
  id: `env-${id}`, source: SOURCE, 'detail-type': 'PagerDuty Webhook', time: new Date(NOW).toISOString(),
  detail: { id, event: type, created_on: new Date(NOW).toISOString(), incident: { id: incident, assignments: [] } },
});

/** The receiver's table, with the conditions the receiver and the sender write under evaluated as DynamoDB would. */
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
        if (String(input.Key.pk).startsWith('#echo#')) {
          if (input.ConditionExpression?.includes('pending > :zero') && !(old && old.pending > 0 && old.sentAt >= v[':since'])) throw ccf();
          if (input.ConditionExpression?.includes('attribute_exists') && !old) throw ccf();
          const next = { ...(old ?? { pk: input.Key.pk }), pending: (old?.pending ?? 0) + (v[':minus'] ?? v[':one'] ?? 0) };
          items.set(input.Key.pk, next);
          return { Attributes: next };
        }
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

function deps(s: ReturnType<typeof store>, connectors: RuntimeConnector[] = [PD]) {
  const published: unknown[] = [];
  const d = {
    connectors, doc: s.doc, replayTable: 'replay', instance: 'dev', now: () => NOW,
    publish: async (detail: unknown) => { published.push(detail); },
    participants: {} as IngestDeps['participants'],
  } as unknown as IngestDeps;
  return { d, published };
}

/** What the sender wrote before its call: one awaited echo of `type` for the incident, sent `ago` seconds before now. */
function sent(s: ReturnType<typeof store>, type = 'incident.resolve', ago = 5, pending = 1) {
  s.items.set(echoIndexKey('pagerduty', INCIDENT, type), { pk: echoIndexKey('pagerduty', INCIDENT, type), pending, lastSendId: 'send-1', sentAt: Math.floor(NOW / 1000) - ago });
}

describe('an echo of the platform\'s own send moves nothing', () => {
  it('records the resolve PagerDuty echoes back as the send\'s echo, and publishes nothing', async () => {
    const s = store();
    sent(s);
    const { d, published } = deps(s);
    expect(await handleEvent(event('m-1'), d)).toMatchObject({ outcome: 'echo' });
    expect(published).toEqual([]);
    expect(s.items.get('pagerduty#m-1')).toMatchObject({ state: 'echo', echoOf: 'send-1', factType: 'incident.resolve', factRecordId: INCIDENT });
    expect(s.items.get(echoIndexKey('pagerduty', INCIDENT, 'incident.resolve'))).toMatchObject({ pending: 0 });
  });

  it('drops a replay of the echo as a duplicate, and never publishes it', async () => {
    const s = store();
    sent(s);
    const { d, published } = deps(s);
    await handleEvent(event('m-1'), d);
    expect(await handleEvent(event('m-1'), d)).toMatchObject({ outcome: 'duplicate' });
    expect(published).toEqual([]);
  });

  it('confirms nothing for a fact on the bus that names the echo\'s event', async () => {
    const s = store();
    sent(s);
    const { d } = deps(s);
    await handleEvent(event('m-1'), d);
    const confirmed = await connectorRecordConfirms(
      { connectorId: 'pagerduty', eventId: 'm-1', classification: 'premium', detailType: 'pagerduty.incident.resolve', recordId: INCIDENT },
      { table: async () => 'replay', get: async (_t, pk) => s.items.get(pk) },
    );
    expect(confirmed).toBeUndefined();
  });

  it('takes one echo per send: a second resolve of the same incident is PagerDuty\'s own and is published', async () => {
    const s = store();
    sent(s);
    const { d, published } = deps(s);
    await handleEvent(event('m-1'), d);
    expect(await handleEvent(event('m-2'), d)).toMatchObject({ outcome: 'accepted' });
    expect(published).toHaveLength(1);
  });

  it.each([
    ['outside the echo window', () => { const s = store(); sent(s, 'incident.resolve', ECHO_WINDOW_SECONDS + 1); return { s, e: event('m-1') }; }],
    ['of another change than the send made', () => { const s = store(); sent(s, 'incident.annotate'); return { s, e: event('m-1') }; }],
    ['for another incident', () => { const s = store(); sent(s); return { s, e: event('m-1', 'incident.resolve', 'Q9ZZZZ9ZZZ') }; }],
    ['with no send awaited', () => ({ s: store(), e: event('m-1') })],
  ])('publishes an event %s as the vendor\'s own fact', async (_why, arrange) => {
    const { s, e } = arrange();
    const { d, published } = deps(s);
    expect(await handleEvent(e, d)).toMatchObject({ outcome: 'accepted' });
    expect(published).toHaveLength(1);
  });

  it('never looks for an echo where the connector sends nothing', async () => {
    const s = store();
    sent(s);
    const { d, published } = deps(s, [{ ...PD, sends: undefined }]);
    expect(await handleEvent(event('m-1'), d)).toMatchObject({ outcome: 'accepted' });
    expect(published).toHaveLength(1);
  });
});
