/**
 * "GET ME A PERSON" BRINGS A PERSON INTO THE SAME CONVERSATION (WT28, WT127; demo/field-service Phases 3 and 7).
 *
 * What it proves:
 *  - the add step (`AddStep`) names a role and, for a fact-sourced role, a run value; anything else is refused at validation;
 *  - the creator adds a group-sourced role's admitted holders to the run's own conversation and records each holding;
 *  - DENY: a holder not cleared for the classification is not added; a conversation at another classification, archived, or of
 *    another app instance is refused before anything is read; a named person is taken only for a fact-sourced role;
 *  - `/person` is the message itself, never a phrase, is a declared chat command, and is read by the router before any version,
 *    from the conversation TYPE's `escalation`, so it works when a version declares nothing for it and no version can remove it;
 *  - the service visit declares support, from a membership group, as its escalation role;
 *  - a contact center's task is started only where one is declared for the classification, with the conversation's link and id
 *    and no content, and the conversation then watches the contact's id.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { eventWorkflowErrors, ADD_STEP_ADDED } from '../../lambda/src/lib/event-workflow';
import { addRoleHolders, type RoleAdditionDeps } from '../../lambda/src/lib/role-additions';
import { isPersonCommand } from '../../lambda/src/lib/stop-target';
import { CHAT_COMMANDS } from '../../lambda/src/lib/flow-bypass';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import { participantRolesOf } from '../../lib/config/participant-roles';
import { startEscalationTask, contactCenterOf } from '../../lambda/src/lib/telephony/call-tasks';
import { CONTACT_WATCH_KIND } from '../../lambda/src/lib/contact-center';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { routerSource } from '../helpers/router-source';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const ROOM = `${APP}/channel/visit-1`;
const person = (id: string) => `${APP}/user/${id}`;

function deps(over: Partial<RoleAdditionDeps> = {}) {
  const added: string[] = [];
  const held: string[] = [];
  const d: RoleAdditionDeps = {
    appInstanceArn: APP, classification: 'shared',
    closedCode: async () => undefined,
    typeOf: async () => 'service-visit',
    groupAdmitted: async () => [person('sup-1'), person('sup-2')],
    admits: async (arn) => arn !== person('sup-2'),
    serviceAdmin: async () => `${APP}/user/admin`,
    addMember: async ({ inviteeArn }) => { added.push(inviteeArn); },
    recordHolding: async (_c, role, id, origin) => { held.push(`${role}:${id}:${origin}`); },
    ...over,
  };
  return { d, added, held };
}

describe('the add step\'s declaration', () => {
  const wf = (add: unknown) => ({ on: 'event-received', types: ['service-visit'], initial: 'a', states: { a: { add, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } });
  it('names a role, and a run value only for the holder an event names', () => {
    expect(eventWorkflowErrors('w', wf({ role: 'support' }) as never)).toEqual([]);
    expect(eventWorkflowErrors('w', wf({ role: 'agent', person: 'event:person' }) as never)).toEqual([]);
  });
  it.each([
    ['no role', {}],
    ['a conversation to add into', { role: 'support', channelArn: ROOM }],
    ['a classification', { role: 'support', classification: 'field' }],
    ['a person written out', { role: 'agent', person: person('x') }],
  ])('DENY: refuses %s', (_l, add) => {
    expect(eventWorkflowErrors('w', wf(add) as never).join('\n')).toMatch(/add/);
  });
});

describe('the creator adds the role\'s holders to the run\'s own conversation', () => {
  it('adds the admitted holders of a group-sourced role and records each holding', async () => {
    const { d, added, held } = deps();
    expect(await addRoleHolders({ channelArn: ROOM, role: 'support' }, d)).toEqual({ outcome: ADD_STEP_ADDED, added: 1, notAdmitted: 1 });
    expect(added).toEqual([person('sup-1')]);
    expect(held).toEqual(['support:sup-1:group']);
  });

  it('DENY: a holder not cleared for the classification is not added, and nobody cleared adds nobody', async () => {
    const { d, added } = deps({ admits: async () => false });
    expect(await addRoleHolders({ channelArn: ROOM, role: 'support' }, d)).toMatchObject({ outcome: 'not-cleared', added: 0, notAdmitted: 2 });
    expect(added).toEqual([]);
  });

  it.each([
    ['another classification', { closedCode: async () => 'NOT_THIS_CLASSIFICATION' }, ROOM],
    ['an archived conversation', { closedCode: async () => 'CONVERSATION_ARCHIVED' }, ROOM],
    ['another app instance', {}, 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/visit-1'],
  ])('DENY: refuses %s before anything is added', async (_l, over, channelArn) => {
    const { d, added } = deps(over as Partial<RoleAdditionDeps>);
    expect((await addRoleHolders({ channelArn, role: 'support' }, d)).outcome).toBe('refused');
    expect(added).toEqual([]);
  });

  it('DENY: a named person only for a fact-sourced role, and a role the type does not declare adds nobody', async () => {
    const { d, added } = deps();
    expect((await addRoleHolders({ channelArn: ROOM, role: 'support', person: person('x') }, d)).code).toBe('NOT_A_FACT_ROLE');
    expect((await addRoleHolders({ channelArn: ROOM, role: 'nobody' }, d)).code).toBe('NO_SUCH_ROLE');
    expect((await addRoleHolders({ channelArn: ROOM, role: 'customer' }, d)).code).toBe('NOT_ADDED_ON_REQUEST');
    expect(added).toEqual([]);
  });

  it('adds the one person a connector fact named to a fact-sourced role', async () => {
    const { d, added, held } = deps();
    expect((await addRoleHolders({ channelArn: ROOM, role: 'agent', person: person('agent-1') }, d)).outcome).toBe(ADD_STEP_ADDED);
    expect(added).toEqual([person('agent-1')]);
    expect(held).toEqual(['agent:agent-1:fact']);
  });
});

describe('"get me a person" (/person)', () => {
  it('is the message itself, mentions aside, and never a phrase', () => {
    expect(isPersonCommand('/person')).toBe(true);
    expect(isPersonCommand('  @Assistant /person ')).toBe(true);
    expect(isPersonCommand('can I talk to a person')).toBe(false);
    expect(isPersonCommand('/person please, the gateway is smoking')).toBe(false);
    expect(CHAT_COMMANDS.find((c) => c.token === '/person')).toMatchObject({ match: 'whole', dispatch: 'primary', answeredWhenRosterUnreadable: true });
  });

  it('the service visit brings in support, a role filled from a membership group', () => {
    expect(CONVERSATION_TYPES['service-visit'].escalation).toEqual({ role: 'support' });
    expect(participantRolesOf('service-visit').support.from).toEqual([{ group: 'support-on-duty' }]);
  });

  it('is read before any version, from the type alone, so a version that declares nothing still has it and none can remove it', () => {
    const router = routerSource();
    const start = router.indexOf('if (channelArn && isPersonCommand(userMessage)) {');
    const stop = router.indexOf('const parsedStop = parseStopCommand(userMessage);');
    expect(start).toBeGreaterThan(0);
    expect(stop).toBeGreaterThan(start);
    const branch = router.slice(start, stop);
    expect(branch).toContain('PATTERN_TYPES[typeKey]?.escalation?.role');
    expect(branch).not.toMatch(/version|eventWorkflows|intentWorkflows/);
    for (const name of ['person-requested', 'person-unavailable', 'person-not-offered']) expect(branch).toContain(`'${name}'`);
  });
});

describe('the contact center\'s task (CC4, CC6)', () => {
  const CC = { instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555', contactFlowId: '66666666-7777-8888-9999-000000000000', appOrigin: 'https://chat.example.com' };
  afterEach(() => { delete process.env.CONTACT_CENTER; });

  it('DENY: starts nothing where no contact center is declared for the classification', async () => {
    const start = jest.fn();
    expect(await startEscalationTask(ROOM, { start, watch: jest.fn() })).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
    expect(contactCenterOf('{"instanceArn":1}')).toBeUndefined();
  });

  it('starts one task in the declared flow, with the conversation\'s link and id and no content, and watches its contact', async () => {
    process.env.CONTACT_CENTER = JSON.stringify(CC);
    const start = jest.fn(async () => ({ ContactId: 'a1b2c3d4-0000-1111-2222-333344445555' }));
    const watch = jest.fn(async () => undefined);
    expect(await startEscalationTask(ROOM, { start, watch, now: () => 0 })).toBe('a1b2c3d4-0000-1111-2222-333344445555');
    const input = (start.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(input).toMatchObject({ InstanceId: '11111111-2222-3333-4444-555555555555', ContactFlowId: CC.contactFlowId, ClientToken: 'esc-visit-1-0' });
    expect(input.References.conversation.Value).toBe('https://chat.example.com/?conversation=visit-1');
    expect(input).not.toHaveProperty('Description');
    expect(watch).toHaveBeenCalledWith(ROOM, CONTACT_WATCH_KIND, 'a1b2c3d4-0000-1111-2222-333344445555');
  });
});

describe('DENY: only the named classification\'s router may start a task, on the declared instance and flow alone (synth)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const cdk = require('aws-cdk-lib');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { contactCentersAt, contactCenterTaskStatements } = require('../../lib/constructs/contact-center-grants');
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { AMAZON_CONNECT_CONNECTOR } = require('../../../demo/field-service/deployment-config');
  const app = new cdk.App({ context: { connectors: [AMAZON_CONNECT_CONNECTOR] } });
  const stack = new cdk.Stack(app, 'S');
  const entries = () => [AMAZON_CONNECT_CONNECTOR];

  it('the connector\'s classification learns its contact center; every other learns none', () => {
    expect(contactCentersAt(stack, 'shared', entries)).toEqual([{ instanceArn: AMAZON_CONNECT_CONNECTOR.contactCenter.instanceArn, contactFlowId: AMAZON_CONNECT_CONNECTOR.contactCenter.contactFlowId, appOrigin: AMAZON_CONNECT_CONNECTOR.contactCenter.appOrigin }]);
    for (const other of ['field', 'support', 'basic', 'premium']) expect(contactCentersAt(stack, other, entries)).toEqual([]);
    expect(contactCentersAt(new cdk.Stack(new cdk.App(), 'None'), 'shared', entries)).toEqual([]);
  });

  it('the grant names the declared instance and flow, and the stack attaches it only for its own classification', () => {
    const [s] = contactCenterTaskStatements(AMAZON_CONNECT_CONNECTOR.contactCenter).map((x: { toStatementJson(): Record<string, unknown> }) => x.toStatementJson());
    expect(s.Action).toBe('connect:StartTaskContact');
    expect(s.Resource).toEqual([AMAZON_CONNECT_CONNECTOR.contactCenter.instanceArn, `${AMAZON_CONNECT_CONNECTOR.contactCenter.instanceArn}/contact-flow/${AMAZON_CONNECT_CONNECTOR.contactCenter.contactFlowId}`]);
    // THE GRANT LIVES WITH THE STACK THAT OWNS THE CONNECTOR (integrated edition PLAN, section 6.5): the Connectors stack attaches it
    // to the router of the connector's own classification, by that router's fixed name; the router's own stack names no contact center.
    const routerSrc = readFileSync(resolve(__dirname, '../../lib/stacks/assistant-profile-stack.ts'), 'utf8');
    expect(routerSrc).not.toMatch(/contactCenterTaskStatements\(|contactCentersAt\(/);
    const connectorsSrc = readFileSync(resolve(__dirname, '../../lib/stacks/connectors-stack.ts'), 'utf8');
    expect(connectorsSrc.match(/contactCenterTaskStatements\(/g)).toHaveLength(1);
    expect(connectorsSrc).toContain('const centers = contactCentersAt(scope, classification, () => registry.entries);');
    expect(connectorsSrc).toContain('statements.push(...contactCenterTaskStatements(centers[0]));');
    expect(connectorsSrc).toContain('roles: [iam.Role.fromRoleName(scope, `Router-${classification}`, routerRoleName(classification, \'workflows\'))],');
  });
});
