/**
 * A VERSION'S TASK STEP MAY NAME THE ASSISTANT'S OWN TEMPLATE, and a template nobody wrote is still refused.
 *
 * What a task's holder is told (`task.assigned`), what is asked (`task.ask`) and an offer's notice (`task.notice`) are
 * message templates this assistant has. The in-memory check knows only the shipped set, so for a version's own workflow
 * it leaves any other name to the store check (`eventWorkflowTemplateErrors`), which reads the assistant's and its
 * classification's templates; before this, the in-memory check refused every name the platform does not ship, so a
 * version whose task step named its own template could never be imported. The platform's shipped workflows still name
 * shipped templates only.
 */
import {
  SHIPPED_EVENT_WORKFLOWS, eventWorkflowErrors, versionEventWorkflowsErrors, templatesNamedBy, type EventWorkflow,
} from '../../lambda/src/lib/event-workflow';
import { eventWorkflowTemplateErrors, classificationServedBy } from '../../lambda/src/lib/profile-lifecycle';
import { shippedMessageTemplates } from '../../lambda/src/lib/shipped-message-templates';
import { putTemplate, activateTemplate } from '../../lambda/src/lib/template-store';

const OWN = 'lead-told-our-way';
const withAssigned = (template: string): EventWorkflow => {
  const wf = JSON.parse(JSON.stringify(SHIPPED_EVENT_WORKFLOWS['ops-room']));
  wf.states['lead-task'].task.assigned = { template };
  return wf;
};

function store() {
  const objects = new Map<string, string>();
  const params = new Map<string, string>();
  return {
    bucket: 'b', ssmRoot: '/ae', now: () => 1,
    s3: { send: jest.fn(async (cmd: any) => {
      const i = cmd.input;
      if (cmd.constructor.name === 'PutObjectCommand') { objects.set(i.Key, i.Body); return {}; }
      if (cmd.constructor.name === 'ListObjectsV2Command') return { Contents: [...objects.keys()].filter((k) => k.startsWith(i.Prefix)).map((Key) => ({ Key })) };
      if (!objects.has(i.Key)) throw Object.assign(new Error('nk'), { name: 'NoSuchKey' });
      return { Body: { transformToString: async () => objects.get(i.Key) } };
    }) } as any,
    ssm: { send: jest.fn(async (cmd: any) => {
      const i = cmd.input;
      if (cmd.constructor.name === 'PutParameterCommand') { params.set(i.Name, i.Value); return {}; }
      if (!params.has(i.Name)) throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      return { Parameter: { Value: params.get(i.Name) } };
    }) } as any,
  };
}

describe('a task step may name the assistant\'s own template', () => {
  const assistant = 'ops-premium';
  const classification = classificationServedBy(assistant)!;

  it('the store check is told every template a task step names', () => {
    const named = templatesNamedBy(withAssigned(OWN));
    expect(named).toContainEqual({ name: OWN, kind: 'message', at: 'lead-task.task.assigned.template' });
  });

  it('a version\'s own workflow leaves a name the platform does not ship to the store check', () => {
    expect(versionEventWorkflowsErrors({ 'ops-room': withAssigned(OWN) }).join('\n')).not.toMatch(/assigned\.template/);
  });

  it('DENY: the platform\'s shipped workflow still names a shipped template only', () => {
    expect(eventWorkflowErrors('ops-room', withAssigned(OWN)).join()).toMatch(/assigned\.template names lead-told-our-way/);
  });

  it('DENY: a shipped template of another kind is refused in a version too', () => {
    const prompt = [...shippedMessageTemplates().entries()].find(([, t]) => t.template.kind === 'prompt')![0];
    expect(versionEventWorkflowsErrors({ 'ops-room': withAssigned(prompt) }).join()).toMatch(new RegExp(`assigned\\.template names ${prompt}`));
  });

  it('DENY: the store check refuses the name until the assistant holds it, then passes', async () => {
    const deps = store();
    const body = { eventWorkflows: { 'ops-room': withAssigned(OWN) } } as any;
    expect((await eventWorkflowTemplateErrors(body, assistant, deps)).join()).toMatch(/lead-task\.task\.assigned\.template names "lead-told-our-way"/);

    const shippedName = SHIPPED_EVENT_WORKFLOWS['ops-room'].states['lead-task'].task!.assigned!.template;
    const source = shippedMessageTemplates().get(shippedName)!.source.replace(/"name":\s*"[^"]+"/, `"name": "${OWN}"`);
    const owner = { family: 'assistant' as const, assistant };
    const put = await putTemplate(classification, source, deps, { owner });
    await activateTemplate(classification, put.name, put.contentHash, deps, { owner });
    expect(await eventWorkflowTemplateErrors(body, assistant, deps)).toEqual([]);
  });
});

describe('an intent workflow\'s task step may name the assistant\'s own template too', () => {
  const assistant = 'ops-premium';
  // Its own name: the template loader remembers a name it has read, so the event workflow's case above must not answer this one.
  const INTENT_OWN = 'lead-told-for-the-intent';
  const intentWorkflow = (template: string) => {
    const wf = withAssigned(template) as any;
    return { ...wf, on: { intent: 'investigate' } };
  };

  it('DENY: the store check refuses a template nobody wrote, naming the intent workflow', async () => {
    const deps = store();
    const errors = await eventWorkflowTemplateErrors({ intentWorkflows: { investigate: intentWorkflow(INTENT_OWN) } } as any, assistant, deps);
    expect(errors.join()).toMatch(/^intentWorkflows\.investigate\.states\.lead-task\.task\.assigned\.template names "lead-told-for-the-intent"/);
  });

  it('passes once the assistant holds it', async () => {
    const deps = store();
    const shippedName = SHIPPED_EVENT_WORKFLOWS['ops-room'].states['lead-task'].task!.assigned!.template;
    const source = shippedMessageTemplates().get(shippedName)!.source.replace(/"name":\s*"[^"]+"/, `"name": "${INTENT_OWN}"`);
    const owner = { family: 'assistant' as const, assistant };
    const classification = classificationServedBy(assistant)!;
    const put = await putTemplate(classification, source, deps, { owner });
    await activateTemplate(classification, put.name, put.contentHash, deps, { owner });
    expect(await eventWorkflowTemplateErrors({ intentWorkflows: { investigate: intentWorkflow(INTENT_OWN) } } as any, assistant, deps)).toEqual([]);
  });
});
