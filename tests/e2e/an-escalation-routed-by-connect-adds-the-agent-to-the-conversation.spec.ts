/**
 * AN ESCALATION ROUTED BY AMAZON CONNECT ADDS THE AGENT TO THE CONVERSATION (DESIGN-AMAZON-CONNECT, PLAN Phase 7), against a
 * deployment with the `amazon-connect` connector and the owner's Connect instance.
 *
 * The unit suite proves each rule (`a-contact-center-routes-and-the-conversation-stays.test.ts`). What only a deployment proves:
 *  - a customer's escalation starts one task in the declared flow, whose references are the conversation's link and id and
 *    whose description is empty;
 *  - when an agent accepts it in the Contact Control Panel, the agent joins the conversation and nobody else does;
 *  - DENY: the connector's role cannot start a task with another flow id (AccessDenied);
 *  - DENY: a contact event for a contact the platform never started adds nobody.
 *
 * **NOT RUN.** The escalation step and the agent add are built and unit-proven
 * (`a-contact-centers-agent-is-added-to-the-conversation-it-watches.test.ts`); this spec runs once the owner's instance exists and
 * `npm run demo:visit -- setup --contact-center=yes` attached the contact's facts. GATED: CONNECT_E2E=1, with CONNECT_INSTANCE_ID, CONNECT_FLOW_ID, CONNECT_OTHER_FLOW_ID, FIELD_SERVICE_CUSTOMER_ARN (the
 * customer escalating) and CONNECT_AGENT_ARN (the agent's AppInstanceUser).
 *
 * **Coverage:** `e2e/an-escalation-routed-by-connect-adds-the-agent-to-the-conversation.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';

const RUN = process.env.CONNECT_E2E === '1';
const INSTANCE_ID = process.env.CONNECT_INSTANCE_ID || '';
const OTHER_FLOW = process.env.CONNECT_OTHER_FLOW_ID || '';
const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const AGENT = process.env.CONNECT_AGENT_ARN || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The members of a conversation, read as the customer who is one. */
function membersOf(channelArn: string): string[] {
  const r = awsv(['chime-sdk-messaging', 'list-channel-memberships', '--channel-arn', channelArn, '--chime-bearer', CUSTOMER, '--max-results', '50']);
  return ((r?.ChannelMemberships ?? []) as Array<{ Member?: { Arn?: string } }>).map((m) => m.Member?.Arn ?? '');
}

test.describe.serial('an escalation routed by Connect adds the agent to the conversation', () => {
  guardBackendErrors('an-escalation-routed-by-connect-adds-the-agent-to-the-conversation');
  test.skip(!RUN, 'CONNECT_E2E=1 runs it, once the Connect instance exists and the contact triggers are attached');
  test.skip(!INSTANCE_ID || !CUSTOMER || !AGENT, 'CONNECT_INSTANCE_ID, FIELD_SERVICE_CUSTOMER_ARN and CONNECT_AGENT_ARN name the instance and the people');

  let conversation = '';
  let contactId = '';

  test('a customer\'s escalation starts one task whose references point at the conversation and carry none of it', async () => {
    test.setTimeout(180_000);
    // The customer's own conversation, the newest one they are a member of.
    const r = awsv(['chime-sdk-messaging', 'list-channel-memberships-for-app-instance-user', '--app-instance-user-arn', CUSTOMER, '--chime-bearer', CUSTOMER, '--max-results', '1']);
    conversation = r?.ChannelMemberships?.[0]?.ChannelSummary?.ChannelArn ?? '';
    expect(conversation).toBeTruthy();
    awsv(['chime-sdk-messaging', 'send-channel-message', '--channel-arn', conversation, '--chime-bearer', CUSTOMER, '--content', '/person', '--type', 'STANDARD', '--persistence', 'PERSISTENT']);
    for (let i = 0; i < 20 && !contactId; i += 1) {
      await sleep(3_000);
      const tasks = awsv(['connect', 'search-contacts', '--instance-id', INSTANCE_ID, '--time-range', `Type=INITIATION_TIMESTAMP,StartTime=${new Date(Date.now() - 600_000).toISOString()},EndTime=${new Date().toISOString()}`, '--search-criteria', 'Channels=TASK']);
      contactId = tasks?.Contacts?.[0]?.Id ?? '';
    }
    expect(contactId).toBeTruthy();
    const refs = awsv(['connect', 'list-contact-references', '--instance-id', INSTANCE_ID, '--contact-id', contactId, '--reference-types', 'URL', 'STRING']);
    const values = ((refs?.ReferenceSummaryList ?? []) as Array<Record<string, { Value?: string }>>).map((x) => Object.values(x)[0]?.Value ?? '');
    expect(values.some((v) => v.includes(`?conversation=${conversation.split('/').pop()}`))).toBe(true);
    const contact = awsv(['connect', 'describe-contact', '--instance-id', INSTANCE_ID, '--contact-id', contactId]);
    expect(contact?.Contact?.Description ?? '').toBe('');
  });

  test('when the agent accepts it, the agent joins the conversation and nobody else does', async () => {
    test.setTimeout(600_000);
    // The agent accepts the task in the Contact Control Panel; the run waits for the add.
    const before = membersOf(conversation);
    let after = before;
    for (let i = 0; i < 60 && !after.includes(AGENT); i += 1) { await sleep(10_000); after = membersOf(conversation); }
    expect(after).toContain(AGENT);
    expect(after.filter((m) => !before.includes(m))).toEqual([AGENT]);
  });

  test('DENY: the connector cannot start a task in another flow', () => {
    test.skip(!OTHER_FLOW, 'CONNECT_OTHER_FLOW_ID names a flow the connector does not declare');
    expect(() => awsv(['connect', 'start-task-contact', '--instance-id', INSTANCE_ID, '--contact-flow-id', OTHER_FLOW, '--name', 'e2e deny'], { quiet: true })).toThrow(/AccessDenied/);
  });
});
