/**
 * AN EVENT PERSON OF ANOTHER CLASSIFICATION IS NOT ADDED (ADR-069 decision 9; tenets D1, D3, D12).
 *
 * A connector fact whose receiver's record admitted several assignees leads its incident with the type's on-call role, and every
 * admitted assignee is added to the incident conversation as a responder by a workflow's add step. The people are read from the
 * record alone, forwarded by the creator to the conversation the run opens, and each is admitted against that conversation's
 * classification before they are added. What this proves:
 *
 *  - the router takes every assignee the record admitted, where it admitted two or more, and none from the payload;
 *  - the add step adds each admitted person, holding the role from the fact; one whose clearance does not reach the classification
 *    is never added, holds nothing, and is counted;
 *  - DENY: a person of another app instance, more than the most one add takes, a group-sourced role, and a request naming both one
 *    person and several, add nobody;
 *  - DENY: a run value of that name from a hand-off is replaced by the record's, and the creator and the router forward only
 *    people of this instance, only for a conversation a workflow opened;
 *  - the `ops` type's responder role is filled by a fact, confers nothing, and the integrated Ops version adds the assignees before
 *    the owner task, with the client edition's version unchanged.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { readFileSync } from 'fs';
import { join } from 'path';
import { connectorRecordConfirms, type FactClaim } from '../../lambda/src/lib/connector-fact-record';
import { factAssigneesValue, trustedConnectorFact } from '../../lambda/src/lib/router/watch-events';
import { addRoleHolders, type RoleAdditionDeps } from '../../lambda/src/lib/role-additions';
import { FACT_ASSIGNEES_VALUE, MAX_FACT_PEOPLE, eventWorkflowErrors, factPeopleOf } from '../../lambda/src/lib/event-workflow';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { integratedOpsEventWorkflows } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { opsEventWorkflows } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';
import { INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';

// THE SERVICE TEAM'S CONVERSATION TYPES ARE THE DEPLOYMENT'S, as its registry rows install them in every handler.
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const OTHER_APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/other';
const ROOM = `${APP}/channel/inc-1`;
const NOW_S = Math.floor(Date.now() / 1000);
const ROOT = join(__dirname, '..', '..');
const read = (f: string) => readFileSync(join(ROOT, f), 'utf8');

const record = (people: string[]) => ({
  state: 'published', publishedAt: NOW_S - 30, factClassification: '', factVendor: 'pagerduty', factType: 'incident.trigger', factRecordId: 'PABC123',
  admittedPeople: people, admittedRoles: people.map((person) => ({ person, role: 'assignee' })),
});
const confirmsWith = (rec: Record<string, unknown>) => (claim: FactClaim) => connectorRecordConfirms(claim, { table: async () => 'replay', get: async () => rec });
const raw = (over: Record<string, unknown> = {}) => ({ at: new Date().toISOString(), resource: '', fact: { connectorId: 'pagerduty', eventId: 'ev-1', recordId: 'PABC123', ...over } });

const savedApp = process.env.APP_INSTANCE_ARN;
beforeAll(() => { process.env.APP_INSTANCE_ARN = APP; });
afterAll(() => { process.env.APP_INSTANCE_ARN = savedApp; });

describe('the router takes every admitted assignee from the record alone', () => {
  it('two or more admitted assignees are the run\'s assignees, and nobody leads from the fact', async () => {
    const out = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.trigger', confirmsWith(record(['p-a', 'p-b', 'p-c'])));
    const fact = out && 'fact' in out ? out.fact : undefined;
    expect(fact?.person).toBeUndefined();
    expect(fact?.people).toEqual([`${APP}/user/p-a`, `${APP}/user/p-b`, `${APP}/user/p-c`]);
    expect(factAssigneesValue(fact)).toBe(`${APP}/user/p-a,${APP}/user/p-b,${APP}/user/p-c`);
  });

  it('DENY: one admitted assignee leads and is no assignee list; none admitted names nobody', async () => {
    const one = await trustedConnectorFact(raw({ person: `${APP}/user/p-a` }), 'ae.connector', 'pagerduty.incident.trigger', confirmsWith(record(['p-a'])));
    expect(one && 'fact' in one ? [one.fact.person, one.fact.people] : []).toEqual([`${APP}/user/p-a`, undefined]);
    const none = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.trigger', confirmsWith(record([])));
    expect(none && 'fact' in none ? factAssigneesValue(none.fact) : 'x').toBe('');
  });

  it('DENY: more admitted assignees than one add takes adds nobody from the fact', async () => {
    const many = Array.from({ length: MAX_FACT_PEOPLE + 1 }, (_, i) => `p-${i}`);
    const out = await trustedConnectorFact(raw(), 'ae.connector', 'pagerduty.incident.trigger', confirmsWith(record(many)));
    expect(out && 'fact' in out ? out.fact.people : 'refused').toBeUndefined();
  });

  it('DENY: the assignees value is set last from the record, so a hand-off value of that name is replaced', () => {
    const src = read('lambda/src/lib/router/watch-events.ts');
    expect(src).toMatch(/\.\.\.\(fact \? \{ \[PERSON_UNLINKED_VALUE\]: personUnlinkedOf\(fact\.record\) \} : \{\}\),\n(\s+(\/\/.*|\.\.\.\(fact\?\.record\.recordLink \? \{ \[RECORD_LINK_VALUE\]: fact\.record\.recordLink \} : \{\}\),|\.\.\.\(fact\?\.record\.recordNumber \? \{ \[RECORD_NUMBER_VALUE\]: String\(fact\.record\.recordNumber\) \} : \{\}\),)\n)+\s+\[FACT_ASSIGNEES_VALUE\]: factAssigneesValue\(fact\),\n\s+\},/);
    expect(src).toMatch(/\[FACT_ASSIGNEES_VALUE\]: factAssigneesValue\(confirmed\),\n\s+\},/);
  });
});

describe('the creator forwards the assignees only as people of this instance', () => {
  it('a run value holds people of this instance only, at most the most one add takes', () => {
    expect(factPeopleOf(`${APP}/user/a,${APP}/user/b,${APP}/user/a`, APP)).toEqual([`${APP}/user/a`, `${APP}/user/b`]);
    expect(factPeopleOf('', APP)).toEqual([]);
    expect(factPeopleOf(undefined, APP)).toEqual([]);
    // DENY: one entry of another instance, a bot, or anything not a person, and the whole list names nobody.
    expect(factPeopleOf(`${APP}/user/a,${OTHER_APP}/user/b`, APP)).toBeUndefined();
    expect(factPeopleOf(`${APP}/user/a,${APP}/bot/b`, APP)).toBeUndefined();
    expect(factPeopleOf(`${APP}/user/a,not-an-arn`, APP)).toBeUndefined();
    expect(factPeopleOf({ a: 1 }, APP)).toBeUndefined();
    expect(factPeopleOf(Array.from({ length: MAX_FACT_PEOPLE + 1 }, (_, i) => `${APP}/user/p${i}`), APP)).toBeUndefined();
  });

  it('the creator names them to conversation-opened, and the router takes them only where a workflow opened the conversation', () => {
    const creator = read('lambda/src/typed-conversation-from-event.ts');
    expect(creator).toMatch(/factPeopleOf\(detail\.continueRun\.values\?\.\[FACT_ASSIGNEES_VALUE\], APP_INSTANCE_ARN \?\? ''\)/);
    const opened = read('lambda/src/lib/router/person-events.ts');
    expect(opened).toMatch(/const named = openedBy === 'workflow' && Array\.isArray\(req\.assignees\) \? factPeopleOf\(req\.assignees, process\.env\.APP_INSTANCE_ARN \?\? ''\) : undefined;/);
  });
});

describe('each assignee is admitted against the conversation\'s classification before they are added', () => {
  const people = [`${APP}/user/p-a`, `${APP}/user/p-other-class`, `${APP}/user/p-c`];
  function deps(over: Partial<RoleAdditionDeps> = {}) {
    const added: string[] = [];
    const held: Array<[string, string, string]> = [];
    const d: RoleAdditionDeps = {
      appInstanceArn: APP, classification: 'premium',
      closedCode: async () => undefined, typeOf: async () => 'ops', groupAdmitted: async () => [`${APP}/user/from-group`],
      admits: async (p) => !p.endsWith('p-other-class'), serviceAdmin: async () => `${APP}/user/service`,
      addMember: async ({ inviteeArn }) => { added.push(inviteeArn); }, recordHolding: async (_c, role, p, origin) => { held.push([role, p, origin]); },
      ...over,
    };
    return { d, added, held };
  }

  it('an-event-person-of-another-classification-is-not-added: the others are added as responders, and that one is counted', async () => {
    const { d, added, held } = deps();
    const out = await addRoleHolders({ channelArn: ROOM, role: 'responder', people }, d);
    expect(out).toEqual({ outcome: 'added', added: 2, notAdmitted: 1 });
    expect(added).toEqual([`${APP}/user/p-a`, `${APP}/user/p-c`]);
    expect(held).toEqual([['responder', 'p-a', 'fact'], ['responder', 'p-c', 'fact']]);
  });

  it('DENY: nobody cleared for the classification adds nobody', async () => {
    const { d, added, held } = deps({ admits: async () => false });
    expect(await addRoleHolders({ channelArn: ROOM, role: 'responder', people }, d)).toEqual({ outcome: 'not-cleared', added: 0, notAdmitted: 3 });
    expect([added, held]).toEqual([[], []]);
  });

  it('DENY: a person of another app instance, too many people, a group role, or one person beside several, adds nobody', async () => {
    for (const req of [
      { role: 'responder', people: [`${APP}/user/p-a`, `${OTHER_APP}/user/p-b`] },
      { role: 'responder', people: Array.from({ length: MAX_FACT_PEOPLE + 1 }, (_, i) => `${APP}/user/p${i}`) },
      { role: 'responder', people: 'not-a-list' as unknown as string[] },
      { role: 'responder', people: [] },
      { role: 'on-call:ops', people: [`${APP}/user/p-a`, `${APP}/user/p-c`] },
      { role: 'responder', person: `${APP}/user/p-a`, people: [`${APP}/user/p-c`, `${APP}/user/p-d`] },
    ]) {
      const { d, added, held } = deps();
      const out = await addRoleHolders({ channelArn: ROOM, ...req }, d);
      expect(out.outcome).toBe('refused');
      expect([added, held]).toEqual([[], []]);
    }
  });

  it('DENY: a conversation of another classification, or another instance, adds nobody before anything is read', async () => {
    const closed = deps({ closedCode: async () => 'WRONG_CLASSIFICATION' });
    expect(await addRoleHolders({ channelArn: ROOM, role: 'responder', people }, closed.d)).toMatchObject({ outcome: 'refused', code: 'WRONG_CLASSIFICATION' });
    const elsewhere = deps();
    expect(await addRoleHolders({ channelArn: `${OTHER_APP}/channel/inc-1`, role: 'responder', people }, elsewhere.d)).toMatchObject({ outcome: 'refused' });
    expect([closed.added, elsewhere.added]).toEqual([[], []]);
  });
});

describe('the ops type and the integrated version declare it', () => {
  it('the responder role is filled by a fact and confers nothing; it stays the type\'s default role', () => {
    const ops = CONVERSATION_TYPES.ops.participants!;
    expect(ops.participantRoles!.responder).toEqual({ from: [{ fact: true }] });
    expect(ops.defaultRole).toBe('responder');
  });

  it('the integrated ops-room adds the assignees before the owner task; the client edition\'s does not', () => {
    const integrated = integratedOpsEventWorkflows()['ops-room'];
    expect(integrated.states['add-assignees']).toMatchObject({ add: { role: 'responder', person: `event:${FACT_ASSIGNEES_VALUE}` }, onSuccess: 'lead-task', onFailure: 'lead-task' });
    // The integrated incident is opened by its triage alone (`openedByWorkflow`), so its opening goes on to the assignees on every
    // edge rather than on the workflow-opened one (integrated-workflows.ts, `withoutAPersonOpenedGreeting`).
    expect(integrated.states.opening).toMatchObject({ onSuccess: 'add-assignees', onFailure: 'add-assignees' });
    expect(eventWorkflowErrors('ops-room', integrated)).toEqual([]);
    const client = opsEventWorkflows()['ops-room'];
    expect(client.states['add-assignees']).toBeUndefined();
    expect(client.states.opening.onSuccess).toEqual(expect.arrayContaining([{ to: 'lead-task', when: { 'event:openedBy': 'workflow' } }]));
  });

  it('a run value the run does not hold adds nobody and is recorded skipped, not as a fault', () => {
    const runs = read('lambda/src/lib/router/workflow-runs.ts');
    expect(runs).toMatch(/if \(def\.person && !named\) return 'failed';\n\s+if \(def\.person && !named!\.length\) return 'no-holder';/);
    const engine = read('lambda/src/lib/event-workflow.ts');
    expect(engine).toMatch(/record\(at, out === 'no-holder' \? 'skipped' : 'failed'\);/);
  });
});
