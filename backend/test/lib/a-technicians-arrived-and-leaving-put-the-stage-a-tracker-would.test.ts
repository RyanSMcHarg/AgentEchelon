/**
 * A TECHNICIAN'S ARRIVED AND LEAVING PUT THE STAGE A TRACKER WOULD (demo/field-service/PLAN.md Phase 6).
 *
 * What it proves: where location is denied, the visit's assignee sends `/arrived` or `/leaving` as the whole message, and the
 * router puts the same `visit.arrived` or `visit.departed` event a tracker's mapping sends (`visitStageDetail`) and the scheduling
 * system's builder puts (`visitStageEntry`): on the service bus, source `ae.service`, naming the instance and the visit's id alone.
 * DENY: a customer, a person holding no role, a conversation of another classification, a closed one, one that does not watch the
 * visit, and a type that takes no stages each put nothing. No phrase is a stage (D11). The router reads it beside `/person`, and
 * replies from the generic `manual-stage-sent` and `manual-stage-refused` templates, which the demo words for the visit in its
 * classification's own templates of those names (`MANUAL_STAGE_TEMPLATES`). The router's role holds the put on the service bus, for `ae.service` alone, only where its
 * classification serves a type that takes manual stages, and the demo declares that role a publisher on the bus. The stages are
 * the visit type's declaration (`manualStages`), which the demo's deployment declares (`conversationTypes`).
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { sendManualStage, type ManualStageDeps } from '../../lambda/src/lib/manual-stage';
import { manualStageCommand } from '../../lambda/src/lib/stop-target';
import { visitStageDetail } from '../../../demo/field-service/visit-location';
import { typesWithManualStages } from '../../lib/config/conversation-types';
import { matchCommand } from '../../lambda/src/lib/flow-bypass';
import { shippedMessageTemplate, shippedMessageTemplates } from '../../lambda/src/lib/shipped-message-templates';
import { templateLine, type MessageTemplateSet } from '../../lambda/src/lib/message-lines';
import { parseTemplate } from '../../lambda/src/lib/document-template';
import { storedTemplateMisfit } from '../../lambda/src/lib/message-template';
import { assistantsOf, assistantsStackId } from '../helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from '../helpers/synth';
import { ownEventBusName, parseEventBusPublishers, routerRoleName } from '../../lib/stacks/agent-classification-common';
import { EVENT_BUS_PUBLISHERS, MANUAL_STAGE_TEMPLATES } from '../../../demo/field-service/deployment-config';
import { useDefaultDeployment, useFieldServiceDeployment } from '../helpers/field-service-deployment';
import { routerSource } from '../helpers/router-source';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { visitStageEntry } = require('../../scripts/lib/service-visit-event.cjs');

// THE DEMO'S WHOLE SET AND ITS DECLARED TYPES, as its deployment runs them.
useFieldServiceDeployment();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const ROOM = `${APP}/channel/visit-room`;
const TECH = `${APP}/user/tech-1`;
const CUSTOMER = `${APP}/user/cust-1`;
const BUS = 'Dev-service';

type Row = Awaited<ReturnType<ManualStageDeps['row']>>;
const visitRow = (): Row => ({
  conversationType: 'service-visit',
  participantRoles: { assignee: { 'tech-1': { source: 'event' } }, customer: { 'cust-1': { source: 'event' } } },
  watchedRefs: ['sms-route#abc', 'service-visit#V-1001'],
});

function deps(over: Partial<ManualStageDeps> & { rowValue?: Row } = {}) {
  const puts: Array<{ EventBusName: string; Source: string; DetailType: string; Detail: string }> = [];
  const d: ManualStageDeps = {
    instance: 'dev',
    busName: (eventBus) => (eventBus === 'ae:service' ? BUS : undefined),
    closed: async () => undefined,
    row: async () => (over.rowValue === undefined ? visitRow() : over.rowValue),
    watches: async (room, kind, id, type) => room === ROOM && kind === 'service-visit' && id === 'V-1001' && type === 'service-visit',
    put: async (entry) => { puts.push(entry); return true; },
    ...over,
  };
  return { d, puts };
}

describe('the assignee\'s Arrived and Leaving put the event a tracker would', () => {
  it.each([['arrived', 'visit.arrived'], ['leaving', 'visit.departed']] as const)('%s puts %s on the service bus, as ae.service', async (stage, detailType) => {
    const { d, puts } = deps();
    expect(await sendManualStage({ room: ROOM, senderArn: TECH, stage }, d)).toEqual({ sent: true, detailType });
    expect(puts).toHaveLength(1);
    const builder = visitStageEntry({ instance: 'dev', visitId: 'V-1001', stage: detailType, eventBusName: BUS });
    expect({ ...puts[0], Detail: JSON.parse(puts[0].Detail) }).toEqual({ ...builder, Detail: JSON.parse(builder.Detail) });
    expect(JSON.parse(puts[0].Detail)).toEqual(visitStageDetail('dev', 'V-1001', { stage: detailType }));
  });

  it('a put EventBridge does not accept is told as not sent', async () => {
    const { d } = deps({ put: async () => false });
    expect(await sendManualStage({ room: ROOM, senderArn: TECH, stage: 'arrived' }, d)).toEqual({ sent: false, reason: 'put-failed' });
  });
});

describe('DENY: nobody but the assignee of an open visit of this classification puts anything', () => {
  const cases: Array<[string, { senderArn?: string } & Partial<ManualStageDeps> & { rowValue?: Row }, string]> = [
    ['a customer', { senderArn: CUSTOMER }, 'not-the-role-holder'],
    ['a person holding no role', { senderArn: `${APP}/user/someone` }, 'not-the-role-holder'],
    ['an assistant', { senderArn: `${APP}/bot/dispatch` }, 'not-the-role-holder'],
    ['another classification\'s conversation', { closed: async () => 'not this classification' }, 'conversation-not this classification'],
    ['a closed (archived) conversation', { closed: async () => 'the conversation is archived' }, 'conversation-the conversation is archived'],
    ['a conversation whose visit\'s watch item names another room', { watches: async () => false }, 'subject-not-watched-here'],
    ['a type that takes no stages', { rowValue: { ...visitRow()!, conversationType: 'visit-workspace' } }, 'type-takes-no-stages'],
    ['a row that lists no visit', { rowValue: { ...visitRow()!, watchedRefs: ['sms-route#abc'] } }, 'no-single-subject'],
    ['a row that lists two visits', { rowValue: { ...visitRow()!, watchedRefs: ['service-visit#V-1', 'service-visit#V-2'] } }, 'no-single-subject'],
    ['no row', { rowValue: null }, 'type-takes-no-stages'],
    ['a router that names no service bus', { busName: () => undefined }, 'no-own-bus'],
    ['a stage the type does not declare', { rowValue: visitRow() }, 'stage-not-declared'],
  ];
  it.each(cases)('%s', async (label, over, reason) => {
    const { senderArn = TECH, ...rest } = over;
    const { d, puts } = deps(rest);
    const stage = label === 'a stage the type does not declare' ? 'picked-up' : 'arrived';
    expect(await sendManualStage({ room: ROOM, senderArn, stage }, d)).toEqual({ sent: false, reason });
    expect(puts).toEqual([]);
  });
});

describe('the command is the message itself (D11)', () => {
  it('reads /arrived and /leaving, mentions set aside, and no phrase', () => {
    expect(manualStageCommand('/arrived')).toBe('arrived');
    expect(manualStageCommand('  /LEAVING ')).toBe('leaving');
    expect(manualStageCommand('@dispatch /arrived')).toBe('arrived');
    for (const text of ['I have arrived', 'I /arrived early', '/arrived at the site', '/arrive', '/person', '', 'leaving now']) {
      expect(manualStageCommand(text)).toBeUndefined();
    }
  });

  it('the flow sends each to the primary assistant, as a whole message only', () => {
    expect(matchCommand('/arrived')?.dispatch).toBe('primary');
    expect(matchCommand('/leaving')?.dispatch).toBe('primary');
    expect(matchCommand('/arrived at noon')).toBeNull();
  });

  it('only the service visit takes manual stages, as its declaration says', () => {
    expect(typesWithManualStages()).toEqual([{ typeKey: 'service-visit', manualStages: { role: 'assignee', kind: 'service-visit', eventBus: 'ae:service', source: 'ae.service', stages: { arrived: { detailType: 'visit.arrived', label: 'Arrived' }, leaving: { detailType: 'visit.departed', label: 'Leaving' } } } }]);
  });
});

describe('the router reads it beside /person and replies from templates', () => {
  const router = routerSource();
  it('sits after /person and before /stop, and says only templates', () => {
    const person = router.indexOf('if (channelArn && isPersonCommand(userMessage))');
    const stage = router.indexOf('if (channelArn && manualStage)');
    const stop = router.indexOf('const parsedStop = parseStopCommand(userMessage);');
    expect(person).toBeGreaterThan(0);
    expect(stage).toBeGreaterThan(person);
    expect(stop).toBeGreaterThan(stage);
    const branch = router.slice(stage, stop);
    expect(branch).toContain("templateLine('manual-stage-sent', stageWords, { form: manualStage })");
    expect(branch).toContain("templateLine('manual-stage-refused', stageWords, out.reason === 'put-failed' || out.reason === 'no-own-bus' ? { form: 'failed' } : {})");
    expect(branch).not.toMatch(/version|eventWorkflows|intentWorkflows/);
  });

  it('both templates ship generic: the shipped lines name no stage, no visit and no technician', () => {
    expect(shippedMessageTemplates().has('manual-stage-sent')).toBe(true);
    expect(shippedMessageTemplates().has('manual-stage-refused')).toBe(true);
    expect(shippedMessageTemplates().has('visit-stage-sent')).toBe(false);
    expect(shippedMessageTemplates().has('visit-stage-refused')).toBe(false);
    const shipped = [templateLine('manual-stage-sent'), templateLine('manual-stage-sent', {}, { form: 'arrived' }), templateLine('manual-stage-refused'), templateLine('manual-stage-refused', {}, { form: 'failed' })];
    for (const line of shipped) {
      expect(line).toBeTruthy();
      expect(line).not.toMatch(/visit|technician|arriv|leav|departure/i);
    }
    expect(templateLine('manual-stage-sent', {}, { form: 'arrived' })).toBe(templateLine('manual-stage-sent'));
    expect(templateLine('manual-stage-refused', {}, { form: 'failed' })).not.toBe(templateLine('manual-stage-refused'));
  });

  it('the demo words each stage in its own templates of those names, which fit the call site and replace the shipped lines', () => {
    const DEMO_TEMPLATES = resolve(__dirname, '../../../demo/field-service/templates');
    const own = new Map(MANUAL_STAGE_TEMPLATES.map((name) => [name, parseTemplate(readFileSync(resolve(DEMO_TEMPLATES, `${name}.md`), 'utf8'))] as const));
    expect([...own.keys()].sort()).toEqual(['manual-stage-refused', 'manual-stage-sent']);
    for (const [name, template] of own) expect(storedTemplateMisfit(template, shippedMessageTemplate(name))).toBeUndefined();
    const words = { templates: { own: new Map(), classwide: own } as MessageTemplateSet };
    const arrived = templateLine('manual-stage-sent', words, { form: 'arrived' });
    const leaving = templateLine('manual-stage-sent', words, { form: 'leaving' });
    expect(arrived).toMatch(/arrival/);
    expect(leaving).toMatch(/departure/);
    expect(templateLine('manual-stage-refused', words)).toMatch(/technician/);
    expect(templateLine('manual-stage-refused', words, { form: 'failed' })).not.toBe(templateLine('manual-stage-refused', words));
  });
});

describe('the grant', () => {
  type Statement = { Sid?: string; Action: unknown; Resource: unknown; Condition?: Record<string, Record<string, unknown>> };
  type Resource = { Type: string; Properties?: Record<string, any> };
  const routerStatements = (r: Record<string, Resource>): Statement[] => Object.values(r)
    .filter((x) => (x.Type === 'AWS::IAM::Policy' || x.Type === 'AWS::IAM::ManagedPolicy') && JSON.stringify(x.Properties?.Roles ?? '').includes('RouterWorkflowsRole'))
    .flatMap((x) => x.Properties?.PolicyDocument?.Statement ?? []);
  const stacks: Record<string, Record<string, Resource>> = {};
  beforeAll(() => {
    useFieldServiceDeployment();
    for (const c of ['shared', 'field']) {
      stacks[c] = (Template.fromStack(assistantsOf(c)(new cdk.App(), assistantsStackId(c), CLASSIFICATION_TEST_PROPS as never)).toJSON() as { Resources: Record<string, Resource> }).Resources;
    }
  });

  it('the shared router puts on the service bus, for ae.service alone', () => {
    const s = routerStatements(stacks.shared).filter((x) => x.Sid === 'PutAManualStageService');
    expect(s).toHaveLength(1);
    expect(s[0].Action).toBe('events:PutEvents');
    expect(JSON.stringify(s[0].Resource)).toContain(`event-bus/${ownEventBusName('service')}`);
    expect(s[0].Condition).toEqual({ StringEquals: { 'events:source': ['ae.service'] } });
  });

  it('DENY: a classification that serves no stage-taking type holds no put on the service bus', () => {
    const s = routerStatements(stacks.field).filter((x) => JSON.stringify(x.Resource).includes(`event-bus/${ownEventBusName('service')}`));
    expect(s).toEqual([]);
  });

  it('the demo declares the shared router a publisher on the service bus', () => {
    const publishers = parseEventBusPublishers(EVENT_BUS_PUBLISHERS);
    expect(publishers.service.some((arn) => arn.endsWith(`:role/${routerRoleName('shared', 'workflows')}`))).toBe(true);
  });
});
