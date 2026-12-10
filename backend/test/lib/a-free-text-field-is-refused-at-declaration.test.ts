/**
 * A FREE-TEXT FIELD IS REFUSED AT DECLARATION (SPEC-CONNECTORS FR14; ADR-069 decision 6, control C12). A vendor's outbound events are
 * typed from a closed set (enum, number, boolean, time, id, store reference) with no text type, so a declaration naming text, or a
 * field of no shape, cannot be built; and a connector entry's `sends` is refused at synth unless every event is its vendor's, the
 * vendor's required `From` is declared, and a receiver records its sends.
 */
import { PAGERDUTY_OUTBOUND, outboundDeclarationErrors } from '../../lambda/src/lib/connectors/outbound';
import { connectorErrors, connectorRegistry, VENDORS } from '../../lib/config/connectors';

const ctx = { issuers: [], isConversational: (c: string) => c === 'premium', grantsFor: (c: string) => [c] };
const pd = (over: Record<string, unknown> = {}) => ({
  id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.resolve', 'incident.annotate'],
  eventSource: 'aws.partner/pagerduty.com/acme-incidents', classification: 'premium', capabilities: ['resolveParticipant', 'ingest'],
  sends: { events: ['resolve', 'add_note'], from: 'integration@example.com' }, ...over,
});
const errorsOf = (entry: Record<string, unknown>) => connectorErrors([entry], ctx, ['connectors']);

describe('a free-text field is refused at declaration', () => {
  it('builds PagerDuty\'s own declaration', () => {
    expect(outboundDeclarationErrors('pagerduty', PAGERDUTY_OUTBOUND)).toEqual([]);
    expect(VENDORS.pagerduty.outbound).toBe(PAGERDUTY_OUTBOUND);
  });

  it.each(['text', 'string', 'markdown', 'html', undefined])('refuses a field of type %s', (type) => {
    const decl = { ...PAGERDUTY_OUTBOUND, events: { add_note: { ...PAGERDUTY_OUTBOUND.events.add_note, fields: { ...PAGERDUTY_OUTBOUND.events.add_note.fields, body: { type } } } } };
    expect(outboundDeclarationErrors('pagerduty', decl).join('\n')).toMatch(/never free text/);
  });

  it('refuses an enum of free words, an id with no anchored shape, a record that is not a required id, and an event with no echo', () => {
    const base = PAGERDUTY_OUTBOUND.events.resolve;
    const errs = outboundDeclarationErrors('pagerduty', {
      ...PAGERDUTY_OUTBOUND,
      events: {
        a: { ...base, fields: { ...base.fields, m: { type: 'enum', values: ['Anything you like'] } } },
        b: { ...base, fields: { incident: { type: 'id', pattern: /.*/ } } },
        c: { ...base, record: 'missing' },
        d: { ...base, echo: '' },
      },
    }).join('\n');
    expect(errs).toMatch(/an enum declares its tokens/);
    expect(errs).toMatch(/an id declares its anchored shape/);
    expect(errs).toMatch(/record names a required id field/);
    expect(errs).toMatch(/names no echo/);
  });

  it('refuses an origin that is not one https origin', () => {
    expect(outboundDeclarationErrors('pagerduty', { ...PAGERDUTY_OUTBOUND, origin: 'http://api.pagerduty.com' }).join()).toMatch(/origin/);
    expect(outboundDeclarationErrors('pagerduty', { ...PAGERDUTY_OUTBOUND, origin: 'https://api.pagerduty.com/v2' }).join()).toMatch(/origin/);
  });

  it('accepts a connector that sends its vendor\'s events as the declared From, and gives its runtime form the sends', () => {
    expect(errorsOf(pd())).toEqual([]);
    expect(connectorRegistry([pd()], ctx, ['connectors']).runtime()[0].sends).toEqual({ events: ['resolve', 'add_note'], from: 'integration@example.com' });
    expect(connectorRegistry([pd()], ctx, ['connectors']).sending().map((c) => c.id)).toEqual(['pagerduty']);
  });

  it.each([
    ['an event its vendor does not declare', pd({ sends: { events: ['merge'], from: 'integration@example.com' } }), /not a pagerduty outbound event/],
    ['no From where the vendor requires it', pd({ sends: { events: ['resolve'] } }), /sends.from/],
    ['a From that is not an address', pd({ sends: { events: ['resolve'], from: 'Integration <x>' } }), /sends.from/],
    ['a field of sends it does not know (a host)', pd({ sends: { events: ['resolve'], from: 'integration@example.com', host: 'evil.example.com' } }), /"sends.host" is not a sends field/],
    ['sends with no receiver beside it', pd({ subscribes: undefined, eventSource: undefined, classification: undefined }), /sends needs subscribes/],
    ['an event twice', pd({ sends: { events: ['resolve', 'resolve'], from: 'integration@example.com' } }), /twice/],
  ])('refuses %s', (_why, entry, why) => {
    expect(errorsOf(entry).join('\n')).toMatch(why);
  });

  it('refuses sends on a vendor that declares no outbound event', () => {
    const sf = { id: 'crm', vendor: 'salesforce', subscribes: ['Lead_Assigned__e'], eventSource: 'aws.partner/salesforce.com/00D000000000001AAA/0YL000000000001', classification: 'premium', capabilities: ['resolveParticipant', 'ingest'], sends: { events: ['resolve'] } };
    expect(errorsOf(sf).join('\n')).toMatch(/sends nothing/);
  });
});
