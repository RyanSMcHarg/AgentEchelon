/**
 * AN OUTBOUND VALUE OUTSIDE ITS TYPE IS REFUSED BEFORE THE SECRET IS READ (SPEC-CONNECTORS FR14; ADR-069 decision 6, controls C11 and
 * C12). The connector's sender answers a request only for an event the connector sends, with values exactly of their declared types;
 * free text, an undeclared field, a host, a path or a header, a missing person's decision, a paused switch and a spent rate are each
 * refused with no secret read and no vendor called.
 */
import { checkOutboundValues, outboundEventOf } from '../../lambda/src/lib/connectors/outbound';
import { SEND_RATE } from '../../lambda/src/lib/connectors/send-record';
import { INCIDENT, ROOM, harness, resolveRequest } from './connector-sender-fixture';

const note = (values: Record<string, unknown>) => resolveRequest({ event: 'add_note', step: 'pd-note', decidedBy: undefined, values: { incident: INCIDENT, ...values } });

describe('an outbound value outside its type is refused before the secret is read', () => {
  const refusals: Array<[string, Record<string, unknown>]> = [
    ['a milestone written as free text', note({ milestone: 'Customers are impacted, call me at 555-0100' })],
    ['a milestone outside the declared enum', note({ milestone: 'all-clear' })],
    ['an incident id carrying a path', resolveRequest({ values: { incident: `${INCIDENT}/../../users` } })],
    ['an incident id naming another host', resolveRequest({ values: { incident: 'evil.example.com' } })],
    ['a number where an id is declared', resolveRequest({ values: { incident: 12345678 } })],
    ['an undeclared field (a URL)', resolveRequest({ values: { incident: INCIDENT, url: 'https://evil.example.com' } })],
    ['an undeclared field (a header)', resolveRequest({ values: { incident: INCIDENT, From: 'someone@evil.example.com' } })],
    ['a note with no milestone', note({})],
    ['an event the connector does not send', resolveRequest({ event: 'reassign' })],
    ['a confirmed event with no person\'s decision', resolveRequest({ decidedBy: undefined })],
    ['a conversation value that is not the asking conversation', note({ milestone: 'review-complete', conversation: 'incident-2' })],
    ['a conversation of another app instance', resolveRequest({ channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/incident-1' })],
    ['no request at all', {}],
  ];

  it.each(refusals)('refuses %s, reading no secret and calling nothing', async (_why, req) => {
    const h = harness();
    const out = await h.send(req);
    expect(out.ok).toBe(false);
    expect(out.refused).toBeTruthy();
    expect(h.secretReads).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect([...h.items.keys()].filter((k) => k.startsWith('#send#'))).toHaveLength(0);
  });

  it('refuses while the kill switch is paused, before the secret', async () => {
    const h = harness();
    h.paused = true;
    expect(await h.send(resolveRequest())).toMatchObject({ ok: false, refused: 'paused' });
    expect(h.secretReads).toBe(0);
    expect(h.calls).toHaveLength(0);
  });

  it('refuses past the connector\'s send rate, before the secret, and where the rate cannot be counted', async () => {
    const h = harness();
    h.rateUsed = SEND_RATE.max;
    expect(await h.send(resolveRequest())).toMatchObject({ ok: false, refused: 'rate' });
    const broken = harness();
    broken.deps.store.takeRate = async () => { throw new Error('unavailable'); };
    expect(await broken.send(resolveRequest())).toMatchObject({ ok: false, refused: 'rate' });
    expect(h.secretReads + broken.secretReads).toBe(0);
  });

  it('sends a value exactly of its type, with the declared From and the connector\'s own credential', async () => {
    const h = harness();
    const out = await h.send(note({ milestone: 'customers-impacted', conversation: 'incident-1' }));
    expect(out).toMatchObject({ ok: true, status: 200 });
    expect(h.secretReads).toBe(1);
    expect(h.calls).toHaveLength(1);
    const headers = h.calls[0].init.headers as Record<string, string>;
    expect(headers.From).toBe('integration@example.com');
    expect(headers.Authorization).toBe('Token token=u+service-key');
    expect(JSON.parse(String(h.calls[0].init.body))).toEqual({ note: { content: '[agentechelon] milestone=customers-impacted conversation=incident-1' } });
    expect(ROOM.endsWith('/incident-1')).toBe(true);
  });

  it('checks every type of the closed set exactly, coercing nothing', () => {
    expect(checkOutboundValues('pagerduty', 'resolve', { incident: INCIDENT })).toEqual({ values: { incident: INCIDENT } });
    expect(checkOutboundValues('pagerduty', 'resolve', { incident: ` ${INCIDENT}` })).toHaveProperty('refused');
    expect(checkOutboundValues('pagerduty', 'add_note', { incident: INCIDENT, milestone: ['review-complete'] })).toHaveProperty('refused');
    expect(checkOutboundValues('salesforce', 'resolve', { incident: INCIDENT })).toHaveProperty('refused');
  });

  it.each([['constructor'], ['toString'], ['__proto__'], ['hasOwnProperty']])('DENY: a name every object inherits (%s) is no event and no vendor, refused rather than thrown', (name) => {
    expect(checkOutboundValues('pagerduty', name, { incident: INCIDENT })).toEqual({ refused: expect.stringContaining('is not an event') });
    expect(checkOutboundValues(name, 'resolve', { incident: INCIDENT })).toEqual({ refused: expect.stringContaining('is not an event') });
    expect(outboundEventOf('pagerduty', name)).toBeUndefined();
    expect(outboundEventOf(name, 'resolve')).toBeUndefined();
  });

  it('DENY: a sender asked for an inherited name answers a refusal, never an error', async () => {
    const h = harness({ events: ['resolve', 'constructor'] });
    await expect(h.send(resolveRequest({ event: 'constructor' }))).resolves.toMatchObject({ ok: false, refused: 'not an event this connector sends' });
    expect(h.secretReads).toBe(0);
  });
});
