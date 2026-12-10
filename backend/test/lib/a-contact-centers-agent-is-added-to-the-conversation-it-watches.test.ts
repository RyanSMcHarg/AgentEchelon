/**
 * A CONTACT CENTER'S AGENT IS ADDED TO THE CONVERSATION THAT WATCHES THE CONTACT (DESIGN-AMAZON-CONNECT CC7, CC8; WT127).
 *
 * What it proves:
 *  - the trigger service accepts the platform-recorded `contact-center-contact` kind: only from the amazon-connect connector's
 *    facts (`ae.connector`, `amazon-connect.<event type>`), only on a type that declares `escalation` (where `/person` records it),
 *    matched to this deployment's instance, with the key path the platform fixes and the fact's person carried to the router;
 *  - DENY: another source, another vendor's facts and a type the platform never records the kind on are refused;
 *  - the router reaches only the conversation that watches the contact: DENY, a contact the platform never started (watched by
 *    nobody) adds nobody; a fact's person is the run's `person` only where the receiver's own record admitted that person alone;
 *  - the visit's `contact-center` workflow adds that one person to the `agent` role and tells the room either way, and tells
 *    the room the contact ended on its `DISCONNECTED` fact; DENY, an agent who resolves to nobody (no person on the fact) fails the add step,
 *    and one not cleared for the classification is not added by the creator.
 */
const mockRequireAdmin = jest.fn();
const mockChimeSend = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a) }));
jest.mock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: jest.fn(async () => undefined) }));
jest.mock('../../lambda/src/lib/chime/clients', () => ({ chimeMessagingClient: () => ({ send: (...a: unknown[]) => mockChimeSend(...a) }) }));
jest.mock('../../lambda/src/lib/event-policy', () => {
  const actual = jest.requireActual('../../lambda/src/lib/event-policy');
  return {
    ...actual,
    readEventPolicy: async () => ({
      ...actual.DEV_EVENT_POLICY, enabled: true,
      allowedEventTypes: [
        { source: 'ae.connector', detailType: 'amazon-connect.CONNECTED_TO_AGENT' }, { source: 'ae.connector', detailType: 'pagerduty.incident.triggered' },
        { source: 'ae.ops', detailType: 'Incident updated' },
      ],
    }),
  };
});

import * as fs from 'fs';
import * as path from 'path';
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { CONTACT_CENTER_WATCH_KIND, PLATFORM_WATCH_KINDS } from '../../lib/config/conversation-types';
import { CONTACT_WATCH_KIND } from '../../lambda/src/lib/contact-center';
import { addRoleHolders } from '../../lambda/src/lib/role-additions';
import { eventWorkflowErrors } from '../../lambda/src/lib/event-workflow';
import { STACK_PREFIX, processEventBusName } from '../../lib/stacks/agent-classification-common';
import { CONTACT_TRIGGERS, VISIT_TEMPLATES, visitWorkflows } from '../../../demo/field-service/visit-workflows';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { routerSource } from '../helpers/router-source';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const ACCOUNT = '123456789012';
const APP = `arn:aws:chime:us-east-1:${ACCOUNT}:app-instance/i`;
const ROOT = path.join(__dirname, '..', '..');
const read = (f: string) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const CONTACT = '0b7f2a52-0000-4000-8000-0000000000c1';

describe('the contact-center kind is the platform\'s own', () => {
  it('is the kind the escalation records, reached by the amazon-connect connector\'s facts at the fact\'s record reference', () => {
    expect(CONTACT_WATCH_KIND).toBe(CONTACT_CENTER_WATCH_KIND);
    expect(PLATFORM_WATCH_KINDS[CONTACT_CENTER_WATCH_KIND]).toMatchObject({ vendor: 'amazon-connect', keyPath: '$.detail.ref.recordId' });
    expect(PLATFORM_WATCH_KINDS[CONTACT_CENTER_WATCH_KIND]!.recordedOn('service-visit')).toBe(true);
    expect(PLATFORM_WATCH_KINDS[CONTACT_CENTER_WATCH_KIND]!.recordedOn('ops')).toBe(false);
  });
});

describe('the trigger service attaches a contact\'s facts to the conversation that watches it', () => {
  const ebSend = jest.spyOn(EventBridgeClient.prototype, 'send') as unknown as jest.Mock;
  let handler: (e: APIGatewayProxyEvent) => Promise<{ statusCode: number; body: string }>;

  beforeAll(async () => {
    process.env.APP_INSTANCE_ARN = APP;
    process.env.EVENT_TRIGGER_RULE_PREFIX = `${STACK_PREFIX}-`;
    process.env.AE_INSTANCE_NAME = 'dev';
    process.env.PROCESS_EVENT_BUS = processEventBusName();
    process.env.EVENT_TRIGGER_RELAY_NAME_PATTERN = `${STACK_PREFIX}Assistants-{classification}-EventTriggerRelay`;
    ({ handler } = await import('../../lambda/src/event-triggers-api'));
  });
  beforeEach(() => {
    ebSend.mockReset();
    mockRequireAdmin.mockResolvedValue({ claims: { actor: 'admin-1' } });
    mockChimeSend.mockResolvedValue({});
  });

  const attach = (typeKey: string, classification: string, body: Record<string, unknown>) => handler({
    httpMethod: 'POST', resource: '/admin/event-triggers/{typeKey}/{classification}', headers: {}, pathParameters: { typeKey, classification },
    requestContext: { accountId: ACCOUNT }, body: JSON.stringify(body),
  } as unknown as APIGatewayProxyEvent);
  const contactTrigger = (over: Record<string, unknown> = {}) => ({
    workflow: 'contact-center', target: 'watched', kind: CONTACT_CENTER_WATCH_KIND,
    platformEvent: { source: 'ae.connector', detailType: 'amazon-connect.CONNECTED_TO_AGENT' }, ...over,
  });

  it('writes the rule on the default bus for this instance, at the fixed key path, carrying the fact to the router', async () => {
    const sent: Array<{ name: string; input: Record<string, any> }> = [];
    ebSend.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
      sent.push({ name: cmd.constructor.name, input: cmd.input });
      if (cmd.constructor.name === 'ListRulesCommand') return { Rules: [] };
      if (cmd.constructor.name === 'PutRuleCommand') return { RuleArn: `arn:aws:events:us-east-1:${ACCOUNT}:rule/${cmd.input.Name}` };
      return {};
    });
    // The caller's own key path is not the one written: the platform fixes it for its own kind.
    const res = await attach('service-visit', 'shared', contactTrigger({ keyPath: '$.detail.connectorId' }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toMatchObject({ kind: CONTACT_CENTER_WATCH_KIND, keyPath: '$.detail.ref.recordId' });
    const put = sent.find((s) => s.name === 'PutRuleCommand')!;
    const targets = sent.find((s) => s.name === 'PutTargetsCommand')!;
    expect(put.input.EventBusName).toBeUndefined();
    expect(JSON.parse(put.input.EventPattern)).toEqual({ source: ['ae.connector'], 'detail-type': ['amazon-connect.CONNECTED_TO_AGENT'], detail: { instance: ['dev'] } });
    const transformer = targets.input.Targets[0].InputTransformer;
    expect(transformer.InputPathsMap).toMatchObject({ key: '$.detail.ref.recordId', person: '$.detail.admitted[0].personArn', eventId: '$.detail.eventId', connectorId: '$.detail.connectorId' });
    expect(transformer.InputTemplate).toContain('"fact":{');
  });

  it('DENY: another source, another vendor\'s facts, and a type the platform never records the kind on are refused, and nothing is written', async () => {
    ebSend.mockResolvedValue({ Rules: [] });
    const fromOps = await attach('service-visit', 'shared', contactTrigger({ platformEvent: { source: 'ae.ops', detailType: 'Incident updated' } }));
    expect([fromOps.statusCode, JSON.parse(fromOps.body).code]).toEqual([409, 'NEEDS_A_CONNECTOR_FACT']);
    const otherVendor = await attach('service-visit', 'shared', contactTrigger({ platformEvent: { source: 'ae.connector', detailType: 'pagerduty.incident.triggered' } }));
    expect([otherVendor.statusCode, JSON.parse(otherVendor.body).code]).toEqual([409, 'KIND_OF_ANOTHER_SOURCE']);
    const noEscalation = await attach('visit-workspace', 'field', contactTrigger());
    expect([noEscalation.statusCode, JSON.parse(noEscalation.body).code]).toEqual([409, 'NO_CONVERSATION_WATCHES_KIND']);
    expect(ebSend.mock.calls.map((c) => (c[0] as { constructor: { name: string } }).constructor.name)).not.toContain('PutRuleCommand');
  });
});

describe('the router reaches only the conversation that watches the contact, and its agent only by the receiver\'s record', () => {
  let handleWatchEvent: typeof import('../../lambda/src/lib/router/watch-events').handleWatchEvent;
  beforeAll(async () => {
    process.env.APP_INSTANCE_ARN = APP;
    ({ handleWatchEvent } = await import('../../lambda/src/lib/router/watch-events'));
  });
  const ROOM = `${APP}/channel/visit-1`;
  const AGENT = `${APP}/user/agent-7`;
  const BINDING = { workflow: 'contact-center', type: 'service-visit', kind: CONTACT_CENTER_WATCH_KIND, source: 'ae.connector', detailType: 'amazon-connect.CONNECTED_TO_AGENT' };
  const event = (fact: Record<string, unknown> = {}) => ({
    rule: 'abcdef012345', at: new Date().toISOString(), source: 'ae.connector', detailType: 'amazon-connect.CONNECTED_TO_AGENT', resource: '', key: CONTACT,
    fact: { connectorId: 'connect', eventId: `${CONTACT}:CONNECTED_TO_AGENT:e-1`, recordId: CONTACT, person: AGENT, ...fact },
  });
  // THE RECEIVER'S RECORD of the fact, as the router's confirmation gives it back: the agent admitted alone.
  const recorded = (admitted = [{ person: 'agent-7', role: 'agent' }]) => async () => ({ publishedAt: Math.floor(Date.now() / 1000), recordId: CONTACT, admitted, unlinked: 0 });
  const watched = { binding: async () => BINDING, watchOf: async () => ({ room: ROOM, classification: '' }), watches: async () => true };

  it('DENY: a contact the platform never started is watched by nobody, so its agent is added nowhere', async () => {
    expect(await handleWatchEvent(event(), { binding: async () => BINDING, watchOf: async () => null, confirms: recorded() })).toEqual({ ran: false, reason: 'no conversation watches the key' });
  });

  it('DENY: a person the receiver did not admit alone for the event, or another instance\'s person, starts nothing', async () => {
    expect(await handleWatchEvent(event(), { ...watched, confirms: async () => undefined }))
      .toEqual({ ran: false, reason: 'the receiver did not record this fact' });
    expect(await handleWatchEvent(event(), { ...watched, confirms: recorded([{ person: 'agent-7', role: 'agent' }, { person: 'agent-8', role: 'agent' }]) }))
      .toEqual({ ran: false, reason: 'the receiver did not admit that person alone for the event' });
    expect(await handleWatchEvent(event({ person: 'arn:aws:chime:us-east-1:111122223333:app-instance/x/user/agent-7' }), { ...watched, confirms: recorded() }))
      .toEqual({ ran: false, reason: 'the fact names a person the receiver did not admit' });
  });

  it('DENY: a platform-recorded key reached by anything but a connector fact starts nothing', async () => {
    expect(await handleWatchEvent({ ...event(), source: 'ae.ops' }, { ...watched, binding: async () => ({ ...BINDING, source: 'ae.ops' }), confirms: recorded() }))
      .toEqual({ ran: false, reason: 'a platform-recorded key is reached only by a connector fact' });
  });

  it('a person the receiver admitted alone goes on to the conversation\'s checks, and is the run\'s person value', async () => {
    const confirms = jest.fn(recorded());
    expect(await handleWatchEvent(event(), { ...watched, confirms, roomTags: async () => null })).toEqual({ ran: false, reason: 'the conversation that watches the key is gone' });
    expect(confirms).toHaveBeenCalledWith(expect.objectContaining({ connectorId: 'connect', eventId: `${CONTACT}:CONNECTED_TO_AGENT:e-1`, recordId: CONTACT, detailType: 'amazon-connect.CONNECTED_TO_AGENT' }));
    const router = routerSource();
    expect(router).toMatch(/\.\.\.\(factPerson \? \{ person: factPerson \} : \{\}\)/);
  });
});

describe('the visit\'s contact-center workflows (dispatch)', () => {
  const wfs = visitWorkflows();

  it('the agent connected adds that one person to the agent role and tells the room either way; the contact ending is told', () => {
    const wf = wfs['contact-center']!;
    expect(eventWorkflowErrors('contact-center', wf)).toEqual([]);
    // ONE WORKFLOW, BRANCHED ON THE FACT'S DETAIL TYPE (a typed run value): the end is told only on its own fact.
    expect(wf.states.ended).toMatchObject({ when: { 'event:detailType': 'amazon-connect.DISCONNECTED' }, send: { template: 'visit-contact-ended', to: 'room' } });
    expect(wf.states.ended.onSuccess).toEqual([{ to: 'add', when: { 'event:detailType': 'amazon-connect.CONNECTED_TO_AGENT' } }, { to: 'done' }]);
    expect(wf.states.add).toMatchObject({ label: 'Agent added', add: { role: 'agent', person: 'event:person' }, onSuccess: 'tell', onFailure: 'tell-not-added' });
    expect(wf.states['tell-not-added']).toMatchObject({ send: { template: 'visit-agent-not-added', to: 'room' }, onSuccess: 'failed' });
    expect(wf.states.failed).toEqual({ disposition: 'failure' });
    expect(CONTACT_TRIGGERS).toEqual([
      { detailType: 'amazon-connect.CONNECTED_TO_AGENT', workflow: 'contact-center' },
      { detailType: 'amazon-connect.DISCONNECTED', workflow: 'contact-center' },
    ]);
    for (const t of ['visit-agent-joined', 'visit-agent-not-added', 'visit-contact-ended']) expect(VISIT_TEMPLATES).toContain(t);
  });

  it('DENY: an agent who resolves to nobody carries no person, so the add step goes on its failure edge before anything is asked', () => {
    const router = routerSource();
    const fn = router.slice(router.indexOf('async function addRoleStep('), router.indexOf('async function openChildConversation('));
    // A value that is not a person of this instance asks for nobody and fails; a value the run does not hold names no holder.
    expect(fn).toMatch(/const named = def\.person \? factPeopleOf\(ctx\.values\?\.\[def\.person\.slice\('event:'\.length\)\], process\.env\.APP_INSTANCE_ARN \?\? ''\) : \[\];/);
    expect(fn).toMatch(/if \(def\.person && !named\) return 'failed';\n\s+if \(def\.person && !named!\.length\) return 'no-holder';/);
  });

  it('DENY: an agent not cleared for the conversation\'s classification is not added, and holds nothing', async () => {
    const added: string[] = [];
    const held: string[] = [];
    const out = await addRoleHolders({ channelArn: `${APP}/channel/visit-1`, role: 'agent', person: `${APP}/user/agent-7` }, {
      appInstanceArn: APP, classification: 'shared',
      closedCode: async () => undefined, typeOf: async () => 'service-visit', groupAdmitted: async () => [],
      admits: async () => false, serviceAdmin: async () => `${APP}/user/service`,
      addMember: async ({ inviteeArn }) => { added.push(inviteeArn); }, recordHolding: async (_c, _r, p) => { held.push(p); },
    });
    expect(out).toEqual({ outcome: 'not-cleared', added: 0, notAdmitted: 1 });
    expect(added).toEqual([]);
    expect(held).toEqual([]);
  });
});
