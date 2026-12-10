/**
 * A PAGED PERSON WITH NO LINKED ACCOUNT IS TOLD FROM THE RECEIVER'S RECORD ALONE (ADR-069 decision 3; tenets D3, P5, D11).
 *
 * Where a vendor pages someone no `Identities` row names, the incident opens led by the type's on-call role, and the team
 * conversation is told so from a template. What this proves:
 *  - the receiver records how many people the vendor named that no row names, a count and never an id;
 *  - the confirmed fact reads that count from the record alone, and a record that holds none, or holds something else, reads 0;
 *  - `unlinked` only where the record admitted nobody and counted at least one unlinked person; several admitted people, or one, is
 *    `linked`, so the team is never told something the record does not say;
 *  - DENY: the run's `event:personUnlinked` is set only on a run a confirmed connector fact started, so a value a hand-off or any other
 *    event carries under that name is never read as it;
 *  - the integrated `incident-triage` tells the team from an edition template, with the on-call mentioned, and validates.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { readFileSync } from 'fs';
import { join } from 'path';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { PERSON_UNLINKED_VALUE, eventWorkflowErrors, personUnlinkedOf } from '../../lambda/src/lib/event-workflow';
import { eventSourceValues } from '../../lambda/src/lib/router/workflow-runs';
import { parseTemplate } from '../../lambda/src/lib/document-template';
import { integratedOpsEventWorkflows } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';
import { INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';

// THE SERVICE TEAM'S CONVERSATION TYPES ARE THE DEPLOYMENT'S, as its registry rows install them in every handler.
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

const ROOT = join(__dirname, '..', '..', '..');
const claim = { connectorId: 'pagerduty', eventId: 'evt-1', classification: 'premium', detailType: 'pagerduty.incident.trigger', recordId: 'PINC1' };
const record = (over: Record<string, unknown> = {}) => ({
  state: 'published', factClassification: 'premium', factVendor: 'pagerduty', factType: 'incident.trigger', factRecordId: 'PINC1', publishedAt: 1_800_000_000, admittedRoles: [], ...over,
});
const confirm = (rec: Record<string, unknown>) => connectorRecordConfirms(claim, { table: async () => 'replay', get: async () => rec });

describe('the receiver counts who it could not name, and the record alone says it', () => {
  it('the receiver writes the count with the record, before the fact is published', () => {
    const src = readFileSync(join(ROOT, 'backend', 'lambda', 'src', 'connector-ingest.ts'), 'utf8');
    expect(src).toContain("const unlinked = outcomes.filter((o) => o.state === 'unresolved').length;");
    expect(src).toMatch(/factRecordId = :record, unlinkedPeople = :unlinked'/);
    expect(src.indexOf('unlinkedPeople = :unlinked')).toBeLessThan(src.indexOf('await deps.publish({'));
  });

  it('a record taken back after its fact was never published keeps no count: every field the publish writes is removed', () => {
    const src = readFileSync(join(ROOT, 'backend', 'lambda', 'src', 'connector-ingest.ts'), 'utf8');
    const removed = /REMOVE ([^`]+)\$\{ALARM_LINK_ATTRIBUTES/.exec(src)![1].split(',').map((s) => s.trim()).filter(Boolean);
    // EVERY FIELD the published write sets beside the state, in its fixed part and its conditional parts.
    const published = src.slice(src.indexOf("UpdateExpression: 'SET #s = :published"), src.indexOf('linkSet.expression'));
    const written = [...published.matchAll(/([A-Za-z]+) = :[A-Za-z]+/g)].map((m) => m[1]).filter((f) => f !== 's');
    expect(written).toContain('unlinkedPeople');
    for (const field of written) expect(removed).toContain(field);
  });

  it.each([
    ['a count', { unlinkedPeople: 2 }, 2],
    ['no count', {}, 0],
    ['a negative count', { unlinkedPeople: -1 }, 0],
    ['a fraction', { unlinkedPeople: 1.5 }, 0],
    ['text', { unlinkedPeople: '3' }, 0],
  ])('a record with %s reads as %s', async (_label, over, n) => {
    expect((await confirm(record(over)))?.unlinked).toBe(n);
  });
});

describe('unlinked only where the record admitted nobody and counted someone it could not name', () => {
  it.each([
    ['nobody admitted, one unlinked', [], 1, 'unlinked'],
    ['nobody admitted, none unlinked', [], 0, 'linked'],
    ['one admitted, one unlinked', [{ person: 'u1', role: 'assignee' }], 1, 'linked'],
    ['two admitted', [{ person: 'u1', role: 'assignee' }, { person: 'u2', role: 'assignee' }], 0, 'linked'],
  ])('%s is %s', (_label, admitted, unlinked, expected) => {
    expect(personUnlinkedOf({ admitted, unlinked })).toBe(expected);
  });
});

describe('DENY: the run reads it only where a confirmed fact started the run', () => {
  const base = { event: 'event-received', channelArn: 'arn:ch', values: { [PERSON_UNLINKED_VALUE]: 'unlinked' } } as never;

  it('a run a confirmed fact started reads it', () => {
    const values = eventSourceValues({ ...(base as object), ruleEvent: { rule: 'r', window: 1, fact: { connector: 'pagerduty', record: 'PINC1' } } } as never);
    expect(values['event:personUnlinked']).toBe('unlinked');
  });

  it('a run no fact started, or another event, or a value outside the two, reads nothing', () => {
    expect(eventSourceValues(base)['event:personUnlinked']).toBeUndefined();
    expect(eventSourceValues({ ...(base as object), ruleEvent: { rule: 'r', window: 1, watch: { kind: 'process', key: 'x' } } } as never)['event:personUnlinked']).toBeUndefined();
    expect(eventSourceValues({ ...(base as object), event: 'conversation-opened', ruleEvent: { rule: 'r', window: 1, fact: { connector: 'p', record: 'x' } } } as never)['event:personUnlinked']).toBeUndefined();
    expect(eventSourceValues({ ...(base as object), values: { [PERSON_UNLINKED_VALUE]: 'yes' }, ruleEvent: { rule: 'r', window: 1, fact: { connector: 'p', record: 'x' } } } as never)['event:personUnlinked']).toBeUndefined();
  });

  it('the team conversation\'s run sets it last, from the confirmed record, over any value a hand-off carries', () => {
    const watch = readFileSync(join(ROOT, 'backend', 'lambda', 'src', 'lib', 'router', 'watch-events.ts'), 'utf8');
    const fn = watch.slice(watch.indexOf('export async function handleRuleEvent('), watch.indexOf('export async function watchBindingOf('));
    // Only the record's own link, number and assignees (`FACT_ASSIGNEES_VALUE`, decision 9) are set after it, from the same record.
    expect(fn).toMatch(/\.\.\.\(fact \? \{ \[PERSON_UNLINKED_VALUE\]: personUnlinkedOf\(fact\.record\) \} : \{\}\),\n(\s+(\/\/.*|\.\.\.\(fact\?\.record\.recordLink \? \{ \[RECORD_LINK_VALUE\]: fact\.record\.recordLink \} : \{\}\),|\.\.\.\(fact\?\.record\.recordNumber \? \{ \[RECORD_NUMBER_VALUE\]: String\(fact\.record\.recordNumber\) \} : \{\}\),)\n)+\s+\[FACT_ASSIGNEES_VALUE\]: factAssigneesValue\(fact\),\n\s+\},/);
    expect(fn.indexOf('...(received?.values ?? {})')).toBeLessThan(fn.indexOf('[PERSON_UNLINKED_VALUE]: personUnlinkedOf(fact.record)'));
  });
});

describe('the integrated incident-triage tells the team, from a template', () => {
  const triage = integratedOpsEventWorkflows()['incident-triage'];

  it('goes to the notice only when the person paged is unlinked, then holds as the client edition does, and validates', () => {
    expect(triage.states.tell.onSuccess).toEqual([{ to: 'tell-unlinked', when: { 'event:personUnlinked': 'unlinked' } }, { to: 'hold' }]);
    expect(triage.states['tell-unlinked']).toMatchObject({ send: { template: 'incident-lead-unlinked', to: 'room', mention: { lead: 'participantRole:on-call:checkout' } }, onSuccess: 'hold', onFailure: 'hold' });
    expect(eventWorkflowErrors('incident-triage', triage)).toEqual([]);
  });

  it('the template is the edition\'s, naming only the on-call, and carries no vendor text', () => {
    const parsed = parseTemplate(readFileSync(join(ROOT, 'demo', 'portable-assistants', 'integrated', 'templates', 'incident-lead-unlinked.md'), 'utf8')) as unknown as { name?: string; fields?: Record<string, unknown> };
    expect(parsed.name).toBe('incident-lead-unlinked');
    expect(parsed.fields).toEqual({ lead: 'person:displayName' });
  });
});
