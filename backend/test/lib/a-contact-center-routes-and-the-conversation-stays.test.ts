/**
 * A CONTACT CENTER ROUTES; THE CONVERSATION STAYS THE PLATFORM'S (DESIGN-AMAZON-CONNECT).
 *
 *  - The `amazon-connect` connector is one registry entry: its one instance, its one contact flow and the chat app origin,
 *    refused when malformed, and its rule matches its own instance's contact events alone on the default bus.
 *  - Its adapter names an agent by their Connect user id, and only an agent of the event's own instance.
 *  - A task carries a reference to the conversation and none of its content.
 *  - DENY: the task grant names one instance and one flow, so the connector starts no task on another.
 *  - DENY: a contact event for a contact the platform never started adds nobody, and neither does an agent who resolves to
 *    nobody or is not cleared for the conversation's classification.
 *  - DENY: a call leg is made only for the agent Connect connected to that contact, a member cleared for the conversation.
 */
import { connectorErrors, connectorEventPattern, VENDORS } from '../../lib/config/connectors';
import { contactCenterTaskStatements, contactFlowArn } from '../../lib/constructs/contact-center-grants';
import { ADAPTERS } from '../../lambda/src/lib/connectors/vendors';
import { agentAdmission, agentLegRefusal, contactWatchKey, taskInput, CONTACT_WATCH_KIND } from '../../lambda/src/lib/contact-center';

const INSTANCE_ID = '11111111-2222-3333-4444-555555555555';
const INSTANCE = `arn:aws:connect:us-east-1:111122223333:instance/${INSTANCE_ID}`;
const FLOW = '66666666-7777-8888-9999-000000000000';
const CC = { instanceArn: INSTANCE, contactFlowId: FLOW, appOrigin: 'https://chat.example.com' };
const AGENT_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const AGENT_ARN = `${INSTANCE}/agent/${AGENT_ID}`;
const CONTACT = '12345678-1234-1234-1234-123456789012';
const ctx = { issuers: [{ id: 'deployment', classifications: ['basic', 'shared'] }], isConversational: () => true, grantsFor: (c: string) => [c] };
const entry = (extra: Record<string, unknown> = {}) => ({
  id: 'support-desk', vendor: 'amazon-connect', subscribes: ['CONNECTED_TO_AGENT', 'DISCONNECTED'], eventSource: 'aws.connect',
  classification: 'shared', personIssuer: 'deployment', contactCenter: CC, ...extra,
});

describe('the amazon-connect connector entry', () => {
  it('is built, and accepts one instance, one flow and the chat app origin', () => {
    expect(VENDORS['amazon-connect'].eventSource?.defaultBus).toBe(true);
    expect(connectorErrors([entry()], ctx, ['connectors'])).toEqual([]);
  });

  it('refuses a malformed instance, flow or origin, a missing person issuer, and contactCenter on another vendor', () => {
    const errs = (e: Record<string, unknown>) => connectorErrors([e], ctx, ['connectors']).join('\n');
    expect(errs(entry({ contactCenter: { ...CC, instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/*' } }))).toMatch(/instanceArn is a Connect instance ARN/);
    expect(errs(entry({ contactCenter: { ...CC, contactFlowId: '*' } }))).toMatch(/contactFlowId/);
    expect(errs(entry({ contactCenter: { ...CC, appOrigin: 'http://chat.example.com' } }))).toMatch(/appOrigin/);
    expect(errs(entry({ contactCenter: { ...CC, queueId: 'q' } }))).toMatch(/contactCenter.queueId is not a contact-center setting/);
    expect(errs(entry({ personIssuer: undefined }))).toMatch(/names personIssuer/);
    expect(errs(entry({ contactCenter: undefined }))).toMatch(/declares contactCenter/);
  });

  it('matches its own instance\'s contact events alone', () => {
    expect(connectorEventPattern(entry() as never)).toEqual({
      source: ['aws.connect'], 'detail-type': ['Amazon Connect Contact Event'],
      detail: { eventType: ['CONNECTED_TO_AGENT', 'DISCONNECTED'], instanceArn: [INSTANCE] },
    });
  });

  it('its adapter names the agent by their Connect user id, and only an agent of the event\'s own instance', () => {
    const event = (agentArn: string) => ({ id: 'e-1', source: 'aws.connect', time: '2026-11-22T10:00:00Z', 'detail-type': 'Amazon Connect Contact Event',
      detail: { contactId: CONTACT, eventType: 'CONNECTED_TO_AGENT', instanceArn: INSTANCE, agentInfo: { agentArn } } });
    const read = ADAPTERS['amazon-connect'].read(event(AGENT_ARN));
    expect(read).toMatchObject({ type: 'CONNECTED_TO_AGENT', ref: { recordId: CONTACT }, people: [{ role: 'agent', subject: AGENT_ID }] });
    const other = `arn:aws:connect:us-east-1:111122223333:instance/99999999-2222-3333-4444-555555555555/agent/${AGENT_ID}`;
    expect(ADAPTERS['amazon-connect'].read(event(other)).people).toEqual([]);
  });
});

describe('what a task carries', () => {
  it('a reference to the conversation and none of its content', () => {
    const input = taskInput(CC, { channelId: 'conv-abc', purpose: 'escalation', name: 'Customer asks for support', clientToken: 'esc-conv-abc-1' });
    expect(input).toEqual({
      InstanceId: INSTANCE_ID, ContactFlowId: FLOW, Name: 'Customer asks for support', ClientToken: 'esc-conv-abc-1',
      References: { conversation: { Type: 'URL', Value: 'https://chat.example.com/?conversation=conv-abc' }, conversationId: { Type: 'STRING', Value: 'conv-abc' } },
      Attributes: { aeConversationId: 'conv-abc', aePurpose: 'escalation' },
    });
    expect(input).not.toHaveProperty('Description');
    expect(() => taskInput(CC, { channelId: '../x', purpose: 'meeting', name: 'n', clientToken: 't' })).toThrow(/channel id/);
    expect(contactWatchKey(CONTACT)).toEqual({ kind: CONTACT_WATCH_KIND, id: CONTACT });
  });

  it('DENY: the task grant names one instance and one flow, so no task starts on another', () => {
    const [st] = contactCenterTaskStatements(CC).map((s) => s.toStatementJson());
    expect(st).toMatchObject({ Effect: 'Allow', Action: 'connect:StartTaskContact', Resource: [INSTANCE, contactFlowArn(CC)] });
    expect(JSON.stringify(st)).not.toMatch(/\*/);
    expect(() => contactCenterTaskStatements({ instanceArn: `${INSTANCE.replace(INSTANCE_ID, '*')}`, contactFlowId: FLOW })).toThrow();
  });
});

describe('who a contact event adds', () => {
  const deps = (over: Partial<Parameters<typeof agentAdmission>[2]> = {}) => ({
    conversationWatching: async (id: string) => (id === CONTACT ? 'arn:conv' : undefined),
    personOf: async (id: string) => (id === AGENT_ID ? 'arn:person/agent' : ''),
    cleared: async () => true,
    ...over,
  });
  const connected = { contactId: CONTACT, eventType: 'CONNECTED_TO_AGENT', instanceArn: INSTANCE, agentArn: AGENT_ARN };

  it('the agent Connect connected, resolved and cleared, to the conversation that started the task', async () => {
    expect(await agentAdmission(CC, connected, deps())).toEqual({ add: { personArn: 'arn:person/agent', channelArn: 'arn:conv' } });
  });

  it('DENY: a contact the platform never started, another instance, an agent who is nobody or not cleared, adds nobody', async () => {
    expect(await agentAdmission(CC, { ...connected, contactId: '00000000-0000-0000-0000-000000000000' }, deps())).toEqual({ refused: 'unknown-contact' });
    expect(await agentAdmission(CC, { ...connected, instanceArn: INSTANCE.replace('1111', '9999') }, deps())).toEqual({ refused: 'another-instance' });
    expect(await agentAdmission(CC, connected, deps({ personOf: async () => '' }))).toEqual({ refused: 'nobody' });
    expect(await agentAdmission(CC, connected, deps({ cleared: async () => false }))).toEqual({ refused: 'not-cleared' });
    expect(await agentAdmission(CC, { ...connected, eventType: 'QUEUED' }, deps())).toEqual({ refused: 'not-connected' });
  });

  it('DENY: a call leg is made only for the connected agent, a member cleared for the conversation', () => {
    const contact = { contactId: CONTACT, channelArn: 'arn:conv', connectedAgentArn: AGENT_ARN };
    const ok = { contact, legPersonArn: 'arn:person/agent', agentPersonArn: 'arn:person/agent', isMember: true, cleared: true };
    expect(agentLegRefusal(ok)).toBeUndefined();
    expect(agentLegRefusal({ ...ok, contact: undefined })).toBe('unknown-contact');
    expect(agentLegRefusal({ ...ok, contact: { ...contact, connectedAgentArn: undefined } })).toBe('not-connected');
    expect(agentLegRefusal({ ...ok, legPersonArn: 'arn:person/someone-else' })).toBe('not-the-agent');
    expect(agentLegRefusal({ ...ok, isMember: false })).toBe('not-a-member');
    expect(agentLegRefusal({ ...ok, cleared: false })).toBe('not-cleared');
  });
});
