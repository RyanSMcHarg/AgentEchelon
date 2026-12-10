/**
 * AN OPENING EVENT NAMES ITS PEOPLE BY FIELD, AND EACH IS ADMITTED AGAINST THE CONVERSATION'S CLASSIFICATION
 * (DESIGN-CONVERSATION-TYPES section 6.1, the `{ event: 'person', field }` source).
 *
 *  - An opener declares its named person fields in `people`; synth refuses a bad name or path, and a role sourced from a
 *    field an opener of its type does not declare.
 *  - Only declared fields are read from the event, so a field the event carries and the type does not declare names nobody.
 *  - Each named person is resolved and admitted: one the directory does not find, or whose clearance does not reach the
 *    classification, is refused, not added and holds nothing.
 *  - The lead is admitted too, and a refused lead refuses the open; at a shared classification the lead is one of the
 *    deployment's own people, and only they are made a moderator by a role.
 *  - The shipped `service-visit` type and the operator's event builder agree.
 */
import { CONVERSATION_TYPES, type ConversationTypeConfig } from '../../lib/config/conversation-types';
import { resolveEventOpeners, openerPeople, type EventOpener } from '../../lib/config/event-openers';
import { SERVICE_EVENT_SOURCE, SERVICE_VISIT_ASSIGNED, SERVICE_VISIT_STAGES } from '../../../demo/field-service/deployment-config';
import { participantRoleDeclarationErrors } from '../../lib/config/participant-roles';
import { admitNamedPeople, eventModeratorAdmits, leadRefusal, namedPersonFieldsOf } from '../../lambda/src/lib/event-named-people';
import { holdingsAtCreation } from '../../lambda/src/lib/participant-roles';
import type { PersonClearance } from '../../lambda/src/lib/membership-source';
import { STACK_PREFIX, ownEventBusName } from '../../lib/stacks/agent-classification-common';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

// eslint-disable-next-line @typescript-eslint/no-var-requires
const visitEvent = require('../../scripts/lib/service-visit-event.cjs');

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/x';
const arn = (id: string) => `${APP}/user/${id}`;

/** A registry where `shared` is a shared classification, `field` grants it, and a `shared` holder reaches it alone. */
const GRANTS: Record<string, string[]> = { shared: ['shared'], field: ['shared', 'field'], basic: ['basic'] };
const registry = {
  holderReaches: (h: { token?: string }, target: string) => (GRANTS[h.token ?? ''] ?? []).includes(target),
  audienceOf: (v: string) => (v === 'shared' ? 'shared' as const : 'members' as const),
};
const held = (token: string): PersonClearance => ({ state: 'held', token, held: [token], groups: [], admin: false });
const PEOPLE: Record<string, { arn: string; clearance: PersonClearance }> = {
  'tech@example.com': { arn: arn('tech'), clearance: held('field') },
  'customer@example.com': { arn: arn('cust'), clearance: held('shared') },
  'clerk@example.com': { arn: arn('clerk'), clearance: held('basic') },
};
const deps = {
  resolve: async (entry: string) => PEOPLE[entry]?.arn ?? '',
  clearanceOf: async (a: string) => Object.values(PEOPLE).find((p) => p.arn === a)?.clearance ?? { state: 'none' as const },
  registry,
};

describe('an opener declares its named person fields', () => {
  const type = (opener: Partial<EventOpener>): Record<string, ConversationTypeConfig> => ({
    t: { classifications: ['shared'], driftEnabled: false, initiation: 'alert', standalone: true, openedBy: [{ source: 'x.y', detailType: 'z', fields: { forPerson: '$.detail.a' }, ...opener }] },
  });

  it('accepts the shipped service-visit opener, which concerns no other conversation', () => {
    const resolved = resolveEventOpeners(CONVERSATION_TYPES).filter((o) => o.typeKey === 'service-visit');
    expect(resolved).toHaveLength(1);
    expect(resolved[0].opener.people).toEqual({ assignee: '$.detail.assignee', customer: '$.detail.customer' });
    expect(resolved[0].classification).toBe('shared');
  });

  it('refuses a person field name or path outside its shape, and more than eight', () => {
    expect(() => resolveEventOpeners(type({ people: { Bad_Name: '$.detail.a' } }))).toThrow(/not a person field name/);
    expect(() => resolveEventOpeners(type({ people: { lead: '$.resources[0]' } }))).toThrow(/not a plain path under \$\.detail\./);
    const many = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`p${i}`, `$.detail.p${i}`]));
    expect(() => resolveEventOpeners(type({ people: many }))).toThrow(/at most 8/);
  });

  it('a type that is not standalone still needs the conversation it concerns', () => {
    const t = type({});
    delete (t.t as { standalone?: boolean }).standalone;
    expect(() => resolveEventOpeners(t)).toThrow(/concernedChannelArn/);
  });

  it('DENY: a role sourced from a field the opener does not declare is refused at synth', () => {
    const types: Record<string, ConversationTypeConfig> = {
      t: {
        ...type({ people: { lead: '$.detail.lead' } }).t,
        participants: { participantRoles: { helper: { from: [{ event: 'person', field: 'helper' }], holders: 'one' } } },
      },
    };
    expect(participantRoleDeclarationErrors(types, { shared: ['shared'] }).join('\n')).toMatch(/does not declare the person field "helper"/);
  });

  it('DENY: a field the event carries and the opener does not declare is never read', () => {
    const event = { detail: { lead: 'tech@example.com', intruder: 'clerk@example.com' } };
    expect(openerPeople({ people: { lead: '$.detail.lead' } }, event)).toEqual({ lead: 'tech@example.com' });
  });

  it('confers moderation by an event source on a shared type, and never on an outside one', () => {
    const roles = { lead: { from: [{ event: 'person' as const, field: 'lead' }], holders: 'one' as const, confers: { moderator: true } } };
    const shared = { t: { ...type({ people: { lead: '$.detail.lead' } }).t, participants: { participantRoles: roles } } };
    expect(participantRoleDeclarationErrors(shared, { shared: ['shared'] })).toEqual([]);
    const outside = { t: { ...shared.t, classifications: ['customer'] } };
    expect(participantRoleDeclarationErrors(outside, { outside: ['customer'] }).join('\n')).toMatch(/confers moderator/);
  });
});

describe('each named person is admitted against the classification', () => {
  it('reads only the fields some role of the type names', () => {
    expect(namedPersonFieldsOf('service-visit')).toEqual(['assignee', 'customer']);
    expect(namedPersonFieldsOf('ops')).toEqual([]);
  });

  it('admits a cleared person, and records who is one of the deployment\'s own people', async () => {
    const out = await admitNamedPeople('service-visit', 'shared', { assignee: 'tech@example.com', customer: 'customer@example.com' }, deps);
    expect(out.admitted).toEqual({ assignee: arn('tech'), customer: arn('cust') });
    expect(out.refused).toEqual([]);
    expect([...out.ownPeople]).toEqual([arn('tech')]);
  });

  it('DENY: a person not cleared for the classification is not added, and one the directory does not find names nobody', async () => {
    const out = await admitNamedPeople('service-visit', 'shared', { assignee: 'tech@example.com', customer: 'clerk@example.com' }, deps);
    expect(out.admitted).toEqual({ assignee: arn('tech') });
    expect(out.refused).toEqual([{ field: 'customer', reason: 'not-cleared' }]);
    const nobody = await admitNamedPeople('service-visit', 'shared', { customer: 'stranger@example.com' }, deps);
    expect(nobody.refused).toEqual([{ field: 'customer', reason: 'nobody' }]);
    // The refusal names the field and why, never the person or the address.
    expect(JSON.stringify(nobody.refused)).not.toMatch(/stranger/);
  });

  it('records the admitted people as the roles\' holders, and a refused one holds nothing', () => {
    const holdings = holdingsAtCreation('service-visit', { forPerson: arn('tech'), people: { assignee: arn('tech') } });
    expect(holdings).toEqual({ assignee: { tech: { origin: 'event' } } });
  });
});

describe('the lead', () => {
  it('opens when cleared and one of the deployment\'s own people', async () => {
    expect(await leadRefusal(arn('tech'), 'shared', deps)).toBeUndefined();
  });

  it('DENY: a lead not cleared for the classification refuses the open', async () => {
    expect(await leadRefusal(arn('clerk'), 'shared', deps)).toMatch(/not cleared for "shared"/);
  });

  it('DENY: a lead from outside the deployment refuses an open at a shared classification', async () => {
    expect(await leadRefusal(arn('cust'), 'shared', deps)).toMatch(/from outside the deployment/);
  });

  it('DENY: a customer an event names is never made a moderator at a shared classification', () => {
    const admission = { ownPeople: new Set([arn('tech')]) };
    expect(eventModeratorAdmits('shared', 'tech', admission, registry)).toBe(true);
    expect(eventModeratorAdmits('shared', 'cust', admission, registry)).toBe(false);
    expect(eventModeratorAdmits('field', 'cust', admission, registry)).toBe(true);
  });
});

describe('the operator\'s event builder', () => {
  it('puts the source and detail types the declaration reads', () => {
    expect(visitEvent.SERVICE_EVENT_SOURCE).toBe(SERVICE_EVENT_SOURCE);
    expect(visitEvent.SERVICE_VISIT_ASSIGNED).toBe(SERVICE_VISIT_ASSIGNED);
    expect(visitEvent.SERVICE_VISIT_STAGES).toEqual([...SERVICE_VISIT_STAGES]);
    const entry = visitEvent.visitAssignedEntry({ instance: 'i', visitId: 'V-1', assignee: 'tech@example.com', customer: 'customer@example.com', label: 'Gateway repair', eventBusName: visitEvent.serviceEventBusName(STACK_PREFIX) });
    const detail = JSON.parse(entry.Detail);
    const opener = CONVERSATION_TYPES['service-visit'].openedBy![0];
    expect(openerPeople(opener, { detail })).toEqual({ assignee: 'tech@example.com', customer: 'customer@example.com' });
    expect(() => visitEvent.visitStageEntry({ instance: 'i', visitId: 'V-1', stage: 'visit.teleported', eventBusName: 'b' })).toThrow(/one of/);
    // THE BUS IS THE DEPLOYMENT'S OWN SERVICE BUS, by the same name the Messaging stack gives it; never the default bus.
    expect(entry.EventBusName).toBe(ownEventBusName('service'));
    expect(opener.eventBus).toBe('ae:service');
    expect(() => visitEvent.visitStageEntry({ instance: 'i', visitId: 'V-1', stage: 'visit.arrived' })).toThrow(/service bus/);
    expect(() => visitEvent.visitStageEntry({ instance: 'i', visitId: 'V-1', stage: 'visit.arrived', eventBusName: 'default' })).toThrow(/service bus/);
  });
});
