/**
 * A SERVICE VISIT IS ONE PROCESS (demo/field-service; SPEC-PROCESSES P11 as the incident response is one).
 *
 * What it proves:
 *  - the `service-visit` process is valid on the dispatch assistant's version, links every visit workflow, and rides the
 *    manifest the portable-profiles route imports;
 *  - every step is labeled, and every step is deterministic: a send of a template the demo publishes, never fixed English;
 *  - each declared hand-off carries a reference to the visit (an id) and closed values (an enum, a number), never text;
 *  - DENY: only the shared classification's router may put the visit's hand-offs: the process bus denies `ae.process.shared`
 *    to every other principal, by role ARN, and the router's own grant puts nothing else.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { handoffDetailType, processSource, versionProcessesErrors } from '../../lambda/src/lib/event-workflow';
import { processBusSenderPolicy, processEventBusName, putOwnProcessSourceStatement, routerRoleName } from '../../lib/stacks/agent-classification-common';
import { SERVICE_VISIT_HANDOFFS, SERVICE_VISIT_PROCESS, VISIT_TEMPLATES, serviceVisitProcess, visitWorkflows } from '../../../demo/field-service/visit-workflows';
import { dispatchAssistantManifest } from '../../../demo/field-service/dispatch-assistant-manifest';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const DEMO = path.join(__dirname, '..', '..', '..', 'demo', 'field-service');
const SENDER = CONVERSATION_TYPES['service-visit'].classifications![0];

describe('the service-visit process', () => {
  const workflows = visitWorkflows();
  const process = serviceVisitProcess()[SERVICE_VISIT_PROCESS];

  it('is valid on the dispatch version, links every visit workflow, and rides the imported manifest', () => {
    expect(versionProcessesErrors(serviceVisitProcess(), workflows)).toEqual([]);
    expect([...process.workflows].sort()).toEqual(Object.keys(workflows).sort());
    expect(dispatchAssistantManifest().body).toMatchObject({ processes: serviceVisitProcess(), eventWorkflows: workflows });
  });

  it('labels every step, and every step sends a template the demo publishes, asks on a card worded by one, waits, puts a declared hand-off, or adds the contact center agent', () => {
    for (const wf of Object.values(workflows)) {
      for (const [name, step] of Object.entries(wf.states) as Array<[string, Record<string, any>]>) {
        if (step.disposition) continue;
        expect([name, typeof step.label, typeof step.description]).toEqual([name, 'string', 'string']);
        if (step.handoff) { expect(SERVICE_VISIT_HANDOFFS[step.handoff.name]).toBeDefined(); continue; }
        // A WAIT HOLDS THE RUN; A TASK ASKS ON A CARD whose words are a published template.
        if (step.wait) continue;
        // THE AGENT CONNECT CONNECTED, named by the run's confirmed fact person alone (`contact-center`).
        if (step.add) { expect(step.add).toEqual({ role: 'agent', person: 'event:person' }); continue; }
        if (step.task) { expect(VISIT_TEMPLATES).toContain(step.task.assigned.template); continue; }
        expect(step.send?.template).toBeDefined();
        expect(VISIT_TEMPLATES).toContain(step.send.template);
        expect(fs.existsSync(path.join(DEMO, 'templates', `${step.send.template}.md`))).toBe(true);
        expect(step.agent).toBeUndefined();
      }
    }
  });

  it('declares hand-offs that carry the visit by reference and closed values only', () => {
    for (const [name, h] of Object.entries(SERVICE_VISIT_HANDOFFS)) {
      expect(h.fields.visit).toEqual({ type: 'id' });
      for (const f of Object.values(h.fields)) expect(['id', 'enum', 'number']).toContain(f.type);
      expect(handoffDetailType(SERVICE_VISIT_PROCESS, name)).toBe(`service-visit.${name}`);
    }
  });
});

describe('DENY: only the shared router puts the visit\'s hand-offs (synth)', () => {
  const env = { account: '123456789012', region: 'us-east-1' };
  const own = new cdk.Stack(new cdk.App(), `Assistants-${SENDER}`, { env });
  processBusSenderPolicy(own, SENDER);
  const [pin] = Object.values(Template.fromStack(own).findResources('AWS::Events::EventBusPolicy')).map((p: any) => p.Properties);

  it('the bus denies ae.process.shared to every principal but the shared router role, by its ARN', () => {
    expect(pin.EventBusName).toBe(processEventBusName());
    expect(pin.Statement).toMatchObject({ Effect: 'Deny', Action: 'events:PutEvents' });
    expect(pin.Statement.Condition).toEqual({
      StringEquals: { 'events:source': processSource(SENDER) },
      ArnNotEquals: { 'aws:PrincipalArn': `arn:aws:iam::123456789012:role/${routerRoleName(SENDER, 'workflows')}` },
    });
  });

  it('the shared router\'s own grant puts its own source alone', () => {
    const stack = new cdk.Stack(new cdk.App(), 'Grant', { env });
    const s = putOwnProcessSourceStatement(stack, SENDER).toStatementJson();
    expect(s.Condition).toEqual({ StringEquals: { 'events:source': [processSource(SENDER)] } });
    expect(s.Resource).toBe(`arn:aws:events:us-east-1:123456789012:event-bus/${processEventBusName()}`);
  });
});
