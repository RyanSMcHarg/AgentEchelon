/**
 * A HOST OTHER THAN THE VENDOR'S FIXED API HOST IS UNREACHABLE BY CONSTRUCTION (ADR-069 decision 6, control C11). Every request the
 * sender makes is built from the vendor's one declared origin and a path whose only variable is a value that matched its declared id
 * shape; no URL, host, path or header comes from a step, a model or a vendor answer, and no redirect is followed.
 */
import { PAGERDUTY_OUTBOUND, PAGERDUTY_MILESTONES, outboundRequest } from '../../lambda/src/lib/connectors/outbound';
import { INCIDENT, harness, resolveRequest } from './connector-sender-fixture';

describe('a host other than the vendor\'s fixed API host is unreachable by construction', () => {
  const requests = [
    resolveRequest(),
    resolveRequest({ event: 'acknowledge', step: 'pd-ack' }),
    ...PAGERDUTY_MILESTONES.map((m) => resolveRequest({ event: 'add_note', step: `pd-${m}`, decidedBy: undefined, values: { incident: INCIDENT, milestone: m } })),
  ];

  it.each(requests.map((r) => [`${r.event} ${JSON.stringify(r.values)}`, r]))('%s goes to https://api.pagerduty.com alone, following no redirect', async (_n, req) => {
    const h = harness();
    expect((await h.send(req as Record<string, unknown>)).ok).toBe(true);
    expect(h.calls).toHaveLength(1);
    const url = new URL(h.calls[0].url);
    expect(url.origin).toBe(PAGERDUTY_OUTBOUND.origin);
    expect(url.pathname).toMatch(/^\/incidents\/[A-Z0-9]{6,20}(\/notes)?$/);
    expect(url.search).toBe('');
    expect(h.calls[0].init.redirect).toBe('error');
  });

  it.each(['//evil.example.com', '@evil.example.com', 'Q1ABC?x=1', 'Q1ABC#frag', '..%2F..', 'Q1ABCD2EFG.evil.example.com'])('builds no request for the record id %s', (id) => {
    expect(outboundRequest('pagerduty', 'resolve', { incident: id })).toBeUndefined();
  });

  it('builds no request for a vendor with no declaration', () => {
    expect(outboundRequest('salesforce', 'resolve', { incident: INCIDENT })).toBeUndefined();
  });
});
