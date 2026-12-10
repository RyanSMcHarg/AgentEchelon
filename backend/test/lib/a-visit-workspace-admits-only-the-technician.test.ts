/**
 * A VISIT'S WORKSPACE ADMITS ONLY THE TECHNICIAN, AND ONE VISIT OPENS ONE WORKSPACE (demo/field-service, Phase 2).
 *
 * What it proves:
 *  - the `visit-workspace` type is opened at `field` by the same `visit.assigned` event that opens the visit, on the service
 *    bus, and reads only the assignee: the customer's field is never resolved for it;
 *  - DENY: a customer is never admitted, even where the event names them in the technician's field: their `shared` clearance
 *    does not reach `field`, so the lead is refused and the open with it;
 *  - DENY: one visit id opens at most one workspace: the workspace watches the visit's key at `field`, and the creator opens no
 *    second conversation for a key a live one already watches;
 *  - the visit and its workspace watch the same key, each at its own classification, so neither takes the other's.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { openerPeople, openerWatchKey, resolveEventOpeners } from '../../lib/config/event-openers';
import { resolveDeploymentProfiles } from '../../lib/config/profiles';
import { ProfileRegistry } from '../../lib/profile-registry';
import { admitNamedPeople, leadRefusal, namedPersonFieldsOf } from '../../lambda/src/lib/event-named-people';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import type { PersonClearance } from '../../lambda/src/lib/membership-source';
import { FIELD_SERVICE_PROFILES } from '../../../demo/field-service/deployment-config';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const registry = new ProfileRegistry(resolveDeploymentProfiles(FIELD_SERVICE_PROFILES));
const arn = (id: string) => `arn:aws:chime:us-east-1:1:app-instance/i/user/${id}`;
const CLEARANCE: Record<string, PersonClearance> = {
  [arn('tech')]: { state: 'held', token: 'field' } as PersonClearance,
  [arn('cust')]: { state: 'held', token: 'shared' } as PersonClearance,
};
const deps = {
  resolve: async (entry: string) => (entry === 'okta|tech@example.com' ? arn('tech') : entry === 'customers|customer@example.com' ? arn('cust') : ''),
  clearanceOf: async (a: string) => CLEARANCE[a] ?? ({ state: 'none' } as PersonClearance),
  registry,
};
const opener = CONVERSATION_TYPES['visit-workspace'].openedBy![0];
const event = (assignee: string) => ({ detail: { instance: 'i', visitId: 'V-1', assignee, customer: 'customers|customer@example.com', label: 'Gateway repair' } });

describe('the workspace\'s opener', () => {
  it('opens at field on the visit\'s own event and bus, and reads the assignee alone', () => {
    expect(resolveEventOpeners(CONVERSATION_TYPES).find((o) => o.typeKey === 'visit-workspace')?.classification).toBe('field');
    expect(opener).toMatchObject({ eventBus: 'ae:service', source: 'ae.service', detailType: 'visit.assigned' });
    expect(namedPersonFieldsOf('visit-workspace')).toEqual(['technician']);
    expect(openerPeople(opener, event('okta|tech@example.com'))).toEqual({ technician: 'okta|tech@example.com' });
  });

  it('admits the technician', async () => {
    const out = await admitNamedPeople('visit-workspace', 'field', openerPeople(opener, event('okta|tech@example.com')), deps);
    expect(out.admitted).toEqual({ technician: arn('tech') });
    expect(await leadRefusal(arn('tech'), 'field', deps)).toBeUndefined();
  });

  it('DENY: a customer named in the technician\'s field is not admitted, and the open is refused', async () => {
    const out = await admitNamedPeople('visit-workspace', 'field', openerPeople(opener, event('customers|customer@example.com')), deps);
    expect(out.admitted).toEqual({});
    expect(out.refused).toEqual([{ field: 'technician', reason: 'not-cleared' }]);
    expect(await leadRefusal(arn('cust'), 'field', deps)).toMatch(/not cleared for "field"/);
  });
});

describe('DENY: one visit opens one workspace', () => {
  it('the workspace watches the visit\'s key at field, apart from the visit\'s own watch at shared', () => {
    const key = openerWatchKey(opener, event('okta|tech@example.com'));
    expect(key).toEqual({ kind: 'service-visit', id: 'V-1' });
    expect(refWatchKey('field', key!.kind, key!.id)).not.toBe(refWatchKey('shared', key!.kind, key!.id));
  });

  it('the creator opens nothing for a key a live conversation at its classification already watches', () => {
    const creator = readFileSync(resolve(__dirname, '../../lambda/src/typed-conversation-from-event.ts'), 'utf8');
    const check = creator.indexOf('ONE LIVE CONVERSATION PER WATCHED KEY');
    const create = creator.indexOf('ONE ROOM PER OPENING EVENT');
    expect(check).toBeGreaterThan(0);
    expect(create).toBeGreaterThan(check);
    expect(creator.slice(check, create)).toContain('return { ok: true, reused: true, channelArn: held.room');
  });
});
