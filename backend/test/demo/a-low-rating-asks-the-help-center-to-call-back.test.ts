/**
 * A VISIT'S DEPARTURE, ITS RATING AND THE CALLBACK (demo/field-service/PLAN.md, Phase 3; owner answer C).
 *
 *  - The departure notice goes out on departure; the rating is asked once the visit is both completed and departed, in whichever
 *    order their events came, and once only (`wait: { stages }`).
 *  - A rating of 1 or 2 hands the help center a callback with the visit's id and the rating, which the help center's run turns
 *    into a `callback` task held by its `help-center` role; a high rating closes with nothing open.
 *  - The rating, the callback and the help-center conversation are generic platform pieces: no field-service name in core.
 */
import * as fs from 'fs';
import * as path from 'path';
import {
  MAX_WAIT_STAGES, STAGE_RECORDED, WAIT_CAME, continueAfter, runEventWorkflow, versionEventWorkflowsErrors, versionProcessesErrors,
  type EventRunContext, type EventRunDeps, type EventWorkflow, type HandoffStep,
} from '../../lambda/src/lib/event-workflow';
import { arriveAtStages } from '../../lambda/src/lib/event-run-store';
import { stagesWaitId } from '../../lambda/src/lib/process-start';
import { DEFAULT_TASK_STATE_MACHINES, PLATFORM_MACHINE_KEYS } from '../../lambda/src/lib/task-state-machines';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { RATING_STAGES, SERVICE_VISIT_HANDOFFS, VISIT_TEMPLATES, VISIT_TRIGGERS, serviceVisitProcess, visitWorkflows } from '../../../demo/field-service/visit-workflows';
import {
  SUPPORT_DESK_ASSISTANT, SUPPORT_DESK_TEMPLATES, supportDeskAssistantManifest, supportDeskEventWorkflows, supportDeskProcesses,
} from '../../../demo/field-service/support-desk-assistant-manifest';
import { FIELD_SERVICE_PROFILES } from '../../../demo/field-service/deployment-config';
import { parseTemplate } from '../../lambda/src/lib/document-template';
import { TASK_STEP_OUTCOMES, type TaskStep } from '../../lambda/src/lib/task-step';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const DEMO = path.resolve(__dirname, '../../../demo/field-service');
const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/visit-1';
const CUSTOMER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/customer';
const TECH = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/tech';
const ON_DUTY = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/on-duty';

/** One conversation's stages record, shared by every run in it, as the store's one item is. */
function stagesStore() {
  const arrived = new Map<string, Set<string>>();
  return (workflow: string) => async (step: string, stages: readonly string[]): Promise<'last' | 'earlier' | 'failed'> => {
    const id = stagesWaitId(step, stages);
    const set = arrived.get(id) ?? new Set<string>();
    if (set.has(workflow)) return 'earlier';
    set.add(workflow);
    arrived.set(id, set);
    return stages.every((s) => set.has(s)) ? 'last' : 'earlier';
  };
}

/** Deps that record what the run did: its sends, its tasks, its hand-offs and its waits. */
function harness(workflow: string, arrive: ReturnType<ReturnType<typeof stagesStore>>) {
  const claims = new Map<string, string>();
  const sent: Array<{ template: string; to: string[] }> = [];
  const tasks: Array<{ step: string; def: TaskStep }> = [];
  const handoffs: Array<{ step: string; def: HandoffStep }> = [];
  const waits: string[] = [];
  const deps: EventRunDeps = {
    claimRun: async () => true,
    claimStep: async (step, outcome) => { if (claims.has(step)) return false; claims.set(step, outcome); return true; },
    mentionName: async () => 'Sam',
    send: async ({ template, to }) => { sent.push({ template, to }); return true; },
    dispatchAgent: async () => false,
    openTask: async (step, def) => { tasks.push({ step, def }); return 'opened'; },
    wait: async (step) => { waits.push(step); return 'waiting'; },
    handoff: async (step, def) => { handoffs.push({ step, def }); return 'sent'; },
    arriveAtStages: arrive,
    machines: DEFAULT_TASK_STATE_MACHINES,
  };
  return { deps, sent, tasks, handoffs, waits, workflow };
}

/** Every run the router starts carries a gate, which a task step's edges read the settled state through. */
const GATE = { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } } as never;
/** The demo's published templates, as the version's own, so the validator checks each step names one. */
const demoTemplate = (name: string) => {
  const file = path.join(DEMO, 'templates', `${name}.md`);
  return fs.existsSync(file) ? parseTemplate(fs.readFileSync(file, 'utf8')) : undefined;
};
const ctxOf = (detailType: string): EventRunContext => ({
  event: 'event-received', channelArn: ROOM, values: { key: 'V-202611221200', detailType }, gate: GATE,
  roles: { customer: [CUSTOMER], assignee: [TECH] },
} as EventRunContext);

describe('the departure, and the rating once the visit is completed and departed', () => {
  const workflows = visitWorkflows();

  it('declares a version the validator accepts, linked into one process', () => {
    expect(versionEventWorkflowsErrors(workflows, { machines: DEFAULT_TASK_STATE_MACHINES, template: demoTemplate })).toEqual([]);
    expect(versionProcessesErrors(serviceVisitProcess(), workflows)).toEqual([]);
    expect(serviceVisitProcess()['service-visit'].workflows).toEqual(expect.arrayContaining(['visit-completed', 'visit-departed']));
    expect(VISIT_TRIGGERS).toEqual(expect.arrayContaining([
      { detailType: 'visit.completed', workflow: 'visit-completed' }, { detailType: 'visit.departed', workflow: 'visit-departed' },
    ]));
    for (const t of VISIT_TEMPLATES) expect(fs.existsSync(path.join(DEMO, 'templates', `${t}.md`))).toBe(true);
  });

  it('tells the customer on departure, and asks the rating only after both stages, whichever came first', async () => {
    for (const order of [['visit-completed', 'visit-departed'], ['visit-departed', 'visit-completed']]) {
      const arrive = stagesStore();
      const first = harness(order[0], arrive(order[0]));
      const one = await runEventWorkflow(order[0], workflows[order[0]], ctxOf(order[0]), first.deps);
      expect(first.sent.map((s) => s.template)).toEqual([order[0]]);
      expect(one.steps).toContainEqual({ step: 'stages', outcome: STAGE_RECORDED });
      expect(one.ended).toBe('success');
      expect(first.waits).toEqual([]);
      expect(first.tasks).toEqual([]);

      const second = harness(order[1], arrive(order[1]));
      const two = await runEventWorkflow(order[1], workflows[order[1]], ctxOf(order[1]), second.deps);
      expect(second.sent.map((s) => s.template)).toEqual([order[1]]);
      expect(two.steps).toContainEqual({ step: 'stages', outcome: WAIT_CAME });
      expect(second.waits).toEqual(['before-rating']);
    }
  });

  it('a second arrival of the same stage asks nothing', async () => {
    const arrive = stagesStore();
    const a = harness('visit-departed', arrive('visit-departed'));
    await runEventWorkflow('visit-departed', workflows['visit-departed'], ctxOf('visit-departed'), a.deps);
    const again = harness('visit-departed', arrive('visit-departed'));
    const out = await runEventWorkflow('visit-departed', workflows['visit-departed'], ctxOf('visit-departed'), again.deps);
    expect(out.steps).toContainEqual({ step: 'stages', outcome: STAGE_RECORDED });
    expect(again.waits).toEqual([]);
  });

  /** The departure run once both stages are in, carried through its wait to the rating's settlement. */
  async function rated(state: string) {
    const arrive = stagesStore();
    await runEventWorkflow('visit-completed', workflows['visit-completed'], ctxOf('visit.completed'), harness('visit-completed', arrive('visit-completed')).deps);
    const h = harness('visit-departed', arrive('visit-departed'));
    const wf = workflows['visit-departed'];
    await runEventWorkflow('visit-departed', wf, ctxOf('visit.departed'), h.deps);
    await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'before-rating', outcome: WAIT_CAME }, h.deps);
    const rating = h.tasks.find((t) => t.step === 'rating');
    const after = await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'rating', outcome: `task:success:${state}` }, h.deps);
    return { h, rating, after };
  }

  it('asks the customer alone, on a rating card the customer decides', async () => {
    const { rating } = await rated('rated_5');
    expect(rating?.def).toMatchObject({ machine: 'rating', for: { participantRole: 'customer' }, by: { participantRole: 'customer' }, decidedBy: ['customer'] });
  });

  it.each(['rated_1', 'rated_2'])('%s hands the help center a callback with the visit and the rating, and asks for a comment', async (state) => {
    const { h } = await rated(state);
    expect(h.handoffs).toHaveLength(1);
    expect(h.handoffs[0].def).toEqual({ process: 'service-visit', name: 'callback', fields: { visit: 'event:key', rating: `value:${state.slice(-1)}` } });
    expect(h.sent.map((s) => s.template)).toContain('visit-callback-asked');
    expect(h.tasks.map((t) => t.def.machine)).toEqual(['rating', 'form']);
  });

  it.each(['rated_3', 'rated_4', 'rated_5'])('%s closes with no callback and nothing open past the comment', async (state) => {
    const { h, after } = await rated(state);
    expect(h.handoffs).toEqual([]);
    expect(h.tasks.map((t) => t.def.machine)).toEqual(['rating', 'form']);
    const wf = workflows['visit-departed'];
    const closed = await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'comment', outcome: 'task:success:answered' }, h.deps);
    expect(after.ran).toBe(true);
    expect(closed.ended).toBe('success');
    expect(h.sent.map((s) => s.template)).toContain('visit-thanks');
    expect(h.tasks).toHaveLength(2);
  });

  it('a rating nobody gives ends at its deadline with nothing open', async () => {
    const arrive = stagesStore();
    await runEventWorkflow('visit-completed', workflows['visit-completed'], ctxOf('visit.completed'), harness('visit-completed', arrive('visit-completed')).deps);
    const h = harness('visit-departed', arrive('visit-departed'));
    const wf = workflows['visit-departed'];
    await runEventWorkflow('visit-departed', wf, ctxOf('visit.departed'), h.deps);
    await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'before-rating', outcome: WAIT_CAME }, h.deps);
    const out = await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'rating', outcome: TASK_STEP_OUTCOMES.deadline }, h.deps);
    expect(out.ended).toBe('success');
    expect(h.handoffs).toEqual([]);
  });

  it('a callback that could not be handed over tells the technician privately and ends failed', async () => {
    const arrive = stagesStore();
    await runEventWorkflow('visit-completed', workflows['visit-completed'], ctxOf('visit.completed'), harness('visit-completed', arrive('visit-completed')).deps);
    const h = harness('visit-departed', arrive('visit-departed'));
    h.deps.handoff = async () => 'refused';
    const wf = workflows['visit-departed'];
    await runEventWorkflow('visit-departed', wf, ctxOf('visit.departed'), h.deps);
    await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'before-rating', outcome: WAIT_CAME }, h.deps);
    const out = await continueAfter('visit-departed', wf, ctxOf('visit.departed'), { step: 'rating', outcome: 'task:success:rated_1' }, h.deps);
    expect(out.ended).toBe('failure');
    expect(h.sent.at(-1)).toEqual({ template: 'visit-callback-not-sent', to: [TECH] });
  });
});

describe('the stages wait, as the validator and the store hold it', () => {
  const stage = (stages: unknown, on = 'event-received'): EventWorkflow => ({
    on, types: ['service-visit'], initial: 's',
    states: { s: { wait: { stages } as never, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
  } as EventWorkflow);

  it('is refused unless each named workflow declares the same step with the same list, its own among them', () => {
    expect(versionEventWorkflowsErrors({ a: stage(['a', 'b']), b: stage(['a', 'b']) })).toEqual([]);
    expect(versionEventWorkflowsErrors({ a: stage(['a', 'b']) }).join('\n')).toMatch(/b is an event workflow of this version declaring the step s/);
    expect(versionEventWorkflowsErrors({ a: stage(['b', 'c']), b: stage(['b', 'c']), c: stage(['b', 'c']) }).join('\n')).toMatch(/names its own workflow, a/);
    expect(versionEventWorkflowsErrors({ a: stage(['a', 'b']), b: stage(['a', 'b', 'c']), c: stage(['a', 'b', 'c']) }).join('\n')).toMatch(/same stages/);
    expect(versionEventWorkflowsErrors({ a: stage(['a']) }).join('\n')).toMatch(/2 to 8 distinct workflow names/);
    expect(versionEventWorkflowsErrors({ a: stage(Array.from({ length: MAX_WAIT_STAGES + 1 }, (_, i) => `w${i}`)) }).join('\n')).toMatch(/distinct workflow names/);
    expect(versionEventWorkflowsErrors({ a: stage(['a', 'a']) }).join('\n')).toMatch(/distinct workflow names/);
  });

  it('records each arrival in one conditional update, and only the arrival completing the list is the last', async () => {
    const commands: Array<{ input: Record<string, any> }> = [];
    const arrived = new Set<string>();
    const send = async (c: { input: Record<string, any> }) => {
      commands.push(c);
      const one = c.input.ExpressionAttributeValues[':one'];
      if (arrived.has(one)) throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' });
      arrived.add(one);
      return { Attributes: { arrived: new Set(arrived) } };
    };
    const deps = { send, table: 'tasks', now: () => 0 } as never;
    const input = { waitId: stagesWaitId('stages', RATING_STAGES), channelArn: ROOM, stages: RATING_STAGES };
    expect(await arriveAtStages({ ...input, stage: 'visit-departed' }, deps)).toBe('earlier');
    expect(await arriveAtStages({ ...input, stage: 'visit-departed' }, deps)).toBe('earlier');
    expect(await arriveAtStages({ ...input, stage: 'visit-completed' }, deps)).toBe('last');
    expect(await arriveAtStages({ ...input, stage: 'not-a-stage' }, deps)).toBe('failed');
    expect(commands[0].input).toMatchObject({ ConditionExpression: 'attribute_not_exists(arrived) OR NOT contains(arrived, :one)', ReturnValues: 'ALL_NEW' });
    expect(commands[0].input.Key).toEqual({ taskId: `event-run#wait#${input.waitId}`, channelArn: ROOM });
  });
});

describe('the help center receives the callback', () => {
  it('declares the rating and the callback as platform machines with a card choice per ending', () => {
    for (const key of ['rating', 'callback']) expect(PLATFORM_MACHINE_KEYS).toContain(key);
    expect(DEFAULT_TASK_STATE_MACHINES.rating.states.asking.choices).toEqual(['rated_1', 'rated_2', 'rated_3', 'rated_4', 'rated_5']);
    expect(DEFAULT_TASK_STATE_MACHINES.callback.states.to_call.choices).toEqual(['called', 'not_reached']);
    const labels = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../frontend/packages/shared/src/locales/en.json'), 'utf8')).taskCard.choice;
    for (const c of ['rated_1', 'rated_2', 'rated_3', 'rated_4', 'rated_5', 'called', 'not_reached']) expect(typeof labels[c]).toBe('string');
  });

  it('is a generic team conversation at a member classification, its one on-duty holder from a group', () => {
    const t = CONVERSATION_TYPES['help-center'];
    expect(t).toMatchObject({ classifications: ['support'], membershipSource: { group: 'help-center' }, initiation: 'system' });
    expect(t.participants?.participantRoles?.['help-center']).toEqual({ from: [{ group: 'help-center-on-duty' }], holders: 'one', confers: { moderator: true } });
    expect(FIELD_SERVICE_PROFILES.membershipGroups).toMatchObject({ 'help-center': 'support', 'help-center-on-duty': 'support' });
    // No field-service name in core: the type names no visit, technician or customer.
    expect(JSON.stringify(t)).not.toMatch(/visit|technician|customer|field/i);
  });

  it('opens a callback task held by the help-center role, branching on the pressed state alone', async () => {
    const wf = supportDeskEventWorkflows()['callback-asked'];
    expect(versionEventWorkflowsErrors(supportDeskEventWorkflows(), { machines: DEFAULT_TASK_STATE_MACHINES, template: demoTemplate })).toEqual([]);
    expect(versionProcessesErrors(supportDeskProcesses(), supportDeskEventWorkflows())).toEqual([]);
    const h = harness('callback-asked', stagesStore()('callback-asked'));
    const ctx = { event: 'event-received', channelArn: ROOM, values: { visit: 'V-1', rating: '1' }, gate: GATE, roles: { 'help-center': [ON_DUTY] } } as EventRunContext;
    await runEventWorkflow('callback-asked', wf, ctx, h.deps);
    expect(h.tasks).toEqual([{ step: 'callback', def: expect.objectContaining({ machine: 'callback', by: { participantRole: 'help-center' } }) }]);
    const called = await continueAfter('callback-asked', wf, ctx, { step: 'callback', outcome: 'task:success:called' }, h.deps);
    expect(called.ended).toBe('success');
    expect(h.sent.map((s) => s.template)).toEqual(['callback-called']);
    for (const t of SUPPORT_DESK_TEMPLATES) expect(fs.existsSync(path.join(DEMO, 'templates', `${t}.md`))).toBe(true);
  });

  it('is imported as a manifest naming no deployment', () => {
    const m = supportDeskAssistantManifest();
    expect(m).toMatchObject({ kind: 'assistant-profile', profileName: SUPPORT_DESK_ASSISTANT, body: { eventWorkflows: supportDeskEventWorkflows() } });
    expect(JSON.stringify(m)).not.toMatch(/arn:aws|:[0-9]{12}:/);
    expect(SERVICE_VISIT_HANDOFFS.callback.fields).toEqual({ visit: { type: 'id' }, rating: { type: 'number' } });
  });
});
