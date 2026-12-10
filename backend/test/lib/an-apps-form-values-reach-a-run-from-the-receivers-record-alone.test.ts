/**
 * AN APP'S FORM VALUES REACH A RUN FROM THE RECEIVER'S RECORD ALONE (DESIGN-EVENT-TARGETS 14.2 and 14.5, WT136, WT137, WT142).
 *
 * The deployment's own app sends what a person answered on its page (a join form) beside its event. What it proves:
 *  - the app adapter keeps at most eight values, each named as a run value is and a string of at most 2,000 characters;
 *  - the receiver keeps them on its replay record alone, never on the bus, and the record gives them back only for an app's event;
 *  - a watch run reads a confirmed fact's values from that record and never from what the event on the bus carried, so a fact put
 *    again with other values carries none of them; each is still checked against the trigger's declared type;
 *  - a text value is said to the person the record admitted alone, in the conversation their own `{person}` pattern names.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ADAPTERS, appValuesOf } from '../../lambda/src/lib/connectors/vendors';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { receivedWatchValues } from '../../lambda/src/lib/event-triggers';
import { fencedForSend } from '../../lambda/src/lib/event-values';
import { CONVERSATION_TYPES, isPersonsOwnType } from '../../lib/config/conversation-types';

const read = (f: string) => readFileSync(join(__dirname, '..', '..', f), 'utf8');
const PERSON = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/p-1';
const DECLARED = { accountType: { type: 'enum', values: ['recruiter', 'general', 'skipped'] }, position: { type: 'text' } };

describe('the app adapter', () => {
  const event = (values: unknown) => ({ id: 'env-1', source: 'ae.app.site', 'detail-type': 'join.answered', time: '2026-12-06T10:00:00Z', detail: { eventId: 'e-1', ref: { recordId: 'u-42' }, people: [{ role: 'member', subject: 'u-42' }], values } });

  it('keeps the values the app sent, named and bounded', () => {
    expect(ADAPTERS.app.read(event({ accountType: 'recruiter', position: 'Staff Engineer' })).values).toEqual({ accountType: 'recruiter', position: 'Staff Engineer' });
  });

  it('DENY: a value with another name or shape, a long one, or a ninth is left out', () => {
    expect(appValuesOf({ 'bad name': 'x', nested: { a: 1 }, n: 3, long: 'x'.repeat(2001), ok: 'y' })).toEqual({ ok: 'y' });
    expect(Object.keys(appValuesOf(Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`v${i}`, 'x'])))!)).toHaveLength(8);
    expect(appValuesOf(['a'])).toBeUndefined();
    expect(ADAPTERS.app.read(event(undefined))).not.toHaveProperty('values');
  });
});

describe('the receiver\'s record', () => {
  it('keeps them on the record, clears them on a re-claim, and never publishes them', () => {
    const ingest = read('lambda/src/connector-ingest.ts');
    expect(ingest).toMatch(/factValues = :values/);
    expect(ingest).toMatch(/REMOVE [^`]*factValues/);
    expect(read('lambda/src/lib/connectors/events.ts')).not.toMatch(/values/);
  });

  const record = (over: Record<string, unknown> = {}) => ({
    state: 'published', publishedAt: 1_790_000_000, factClassification: 'premium', factVendor: 'app', factType: 'join.answered', factRecordId: 'u-42',
    admittedPeople: ['p-1'], admittedRoles: [{ person: 'p-1', role: 'member' }], factValues: { accountType: 'recruiter', position: 'Staff Engineer' }, ...over,
  });
  const fact = { connectorId: 'site', eventId: 'e-1', classification: 'premium', detailType: 'app.join.answered', recordId: 'u-42' };
  const deps = (rec: Record<string, unknown>) => ({ table: async () => 'replay', get: async () => rec });

  it('gives them back with the confirmation', async () => {
    expect((await connectorRecordConfirms(fact, deps(record())))?.values).toEqual({ accountType: 'recruiter', position: 'Staff Engineer' });
  });

  it('DENY: another vendor\'s record, or a record holding another shape, gives none', async () => {
    expect((await connectorRecordConfirms({ ...fact, detailType: 'pagerduty.join.answered' }, deps(record({ factVendor: 'pagerduty' }))))?.values).toBeUndefined();
    expect((await connectorRecordConfirms(fact, deps(record({ factValues: 'accountType=recruiter' }))))?.values).toBeUndefined();
  });
});

describe('the run', () => {
  const ruleInput = { declared: DECLARED, read: { accountType: 'general', position: 'forged on the bus' } };

  it('reads a confirmed fact\'s values from the record, each of its declared type', () => {
    const v = receivedWatchValues(ruleInput, { owner: PERSON, ownRoom: true }, { accountType: 'recruiter', position: 'Staff Engineer', other: 'x' });
    expect(v).toMatchObject({ accountType: 'recruiter', position: 'Staff Engineer' });
    expect(v).not.toHaveProperty('other');
    expect(fencedForSend(v, { to: [] })).toMatchObject({ position: 'Staff Engineer' });
  });

  it('DENY: never what the bus carried, and a value outside its type is left out', () => {
    expect(receivedWatchValues(ruleInput, {}, {})).toEqual({});
    expect(receivedWatchValues(ruleInput, {}, { accountType: 'admin' })).not.toHaveProperty('accountType');
  });

  it('DENY: a text value is said nowhere but the person\'s own conversation', () => {
    expect(fencedForSend(receivedWatchValues(ruleInput, { owner: PERSON }, { position: 'Staff Engineer' }), { to: [] })).not.toHaveProperty('position');
  });

  it('the router reads the record\'s values and fences them under the person a {person} pattern names', () => {
    const src = read('lambda/src/lib/router/watch-events.ts');
    expect(src).toMatch(/receivedWatchValues\(r\.values, \{[\s\S]{0,400}\}, confirmed \? confirmed\.record\.values \?\? \{\} : undefined\)/);
    expect(src).toMatch(/factPerson = personArn;/);
  });

  it('a type is a person\'s own only where its pattern names {person}', () => {
    (CONVERSATION_TYPES as Record<string, unknown>)['test-main'] = { classifications: ['premium'], initiation: 'system', conversationPattern: 'main:{person}' };
    (CONVERSATION_TYPES as Record<string, unknown>)['test-ticket'] = { classifications: ['premium'], initiation: 'system', conversationPattern: 'ticket:{key}' };
    try {
      expect(isPersonsOwnType('test-main')).toBe(true);
      expect(isPersonsOwnType('test-ticket')).toBe(false);
      expect(isPersonsOwnType('general')).toBe(false);
    } finally {
      delete (CONVERSATION_TYPES as Record<string, unknown>)['test-main'];
      delete (CONVERSATION_TYPES as Record<string, unknown>)['test-ticket'];
    }
  });
});
