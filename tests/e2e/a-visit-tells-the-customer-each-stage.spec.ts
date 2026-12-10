/**
 * A VISIT TELLS THE CUSTOMER EACH STAGE (demo/field-service, PLAN Phase 1), against the deployed stacks.
 *
 * The unit suites prove each part (`an-event-names-its-people-by-field.test.ts`, `the-visit-driver-emits-what-the-visit-watches.test.ts`,
 * `a-shared-classification-is-reached-from-both-sides.test.ts`). What only a deployment proves is the path as AWS resources:
 *  - `visit.assigned` opens one `service-visit` conversation at `shared`, tagged `audience=shared`, with the assignee and the
 *    customer as its members, the assignee its moderator and the customer not;
 *  - the dispatch assistant posts the assigned notice there, and the watch triggers `npm run demo:visit -- setup` attached carry
 *    `visit.travel_started` and `visit.arrived` to the same conversation, which posts their notices in order;
 *  - the customer reads exactly those three notices and nothing else, the on-the-way notice with the ETA its trigger declares;
 *  - DENY: a customer an event names as the assignee opens nothing, because a shared conversation is led by the deployment's own people.
 *
 * **NOT RUN.** Written with Phase 1 and run once the demo's configuration is deployed (README setup).
 *
 * GATED: the run's AWS principal is declared in `eventBusPublishers.service`, so its puts reach the service bus.
 * FIELD_SERVICE_E2E=1, and the people by AppInstanceUser ARN: FIELD_SERVICE_ASSIGNEE_ARN (a technician cleared for
 * `field`) and FIELD_SERVICE_CUSTOMER_ARN (a customer whose clearance is `shared`). The run owns the visit it opens, and archives it.
 *
 * **Coverage:** `e2e/a-visit-tells-the-customer-each-stage.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';
import { INSTANCE, STACK_PREFIX } from './helpers/stack-prefix';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const visitEvent = require('../../backend/scripts/lib/service-visit-event.cjs') as {
  serviceEventBusName: (stackPrefix: string) => string;
  visitAssignedEntry: (a: { instance: string; visitId: string; assignee: string; customer: string; label?: string; eventBusName: string }) => Record<string, string>;
  visitStageEntry: (a: { instance: string; visitId: string; stage: string; fields?: Record<string, unknown>; eventBusName: string }) => Record<string, string>;
};
/** The deployment's own service bus, where alone a visit event opens or reaches anything; the run's principal is a declared publisher. */
const BUS = visitEvent.serviceEventBusName(STACK_PREFIX);

const RUN = process.env.FIELD_SERVICE_E2E === '1';
const ASSIGNEE = process.env.FIELD_SERVICE_ASSIGNEE_ARN || '';
const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const STAMP = Date.now().toString(36);
const VISIT = `V-e2e-${STAMP}`;
const LABEL = `Visit e2e ${STAMP}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function putEvent(entry: Record<string, string>): void {
  const file = path.join(os.tmpdir(), `visit-${STAMP}-${Math.random().toString(36).slice(2, 8)}.json`);
  fs.writeFileSync(file, JSON.stringify([entry]));
  const r = awsv(['events', 'put-events', '--entries', `file://${file}`]);
  expect(r?.FailedEntryCount ?? 0).toBe(0);
}

/** The conversation named `name` among `person`'s memberships, read as that person; '' while there is none. */
function conversationNamed(person: string, name: string): string {
  const r = awsv(['chime-sdk-messaging', 'list-channel-memberships-for-app-instance-user', '--app-instance-user-arn', person, '--chime-bearer', person, '--max-results', '50']);
  const hit = ((r?.ChannelMemberships ?? []) as Array<{ ChannelSummary?: { Name?: string; ChannelArn?: string } }>).find((m) => m.ChannelSummary?.Name === name);
  return hit?.ChannelSummary?.ChannelArn ?? '';
}

/** The messages `person` reads in a conversation, oldest first, with who sent each. */
function messagesAs(person: string, channelArn: string): Array<{ content: string; sender: string }> {
  const r = awsv(['chime-sdk-messaging', 'list-channel-messages', '--channel-arn', channelArn, '--chime-bearer', person, '--sort-order', 'ASCENDING', '--max-results', '50']);
  return ((r?.ChannelMessages ?? []) as Array<{ Content?: string; Sender?: { Arn?: string } }>).map((m) => ({ content: m.Content ?? '', sender: m.Sender?.Arn ?? '' }));
}

async function waitFor<T>(read: () => T, done: (v: T) => boolean, timeoutMs = 90_000): Promise<T> {
  const until = Date.now() + timeoutMs;
  let v = read();
  while (!done(v) && Date.now() < until) { await sleep(3_000); v = read(); }
  return v;
}

test.describe.serial('a visit tells the customer each stage', () => {
  guardBackendErrors('a-visit-tells-the-customer-each-stage');
  test.skip(!RUN, 'FIELD_SERVICE_E2E=1 runs it, once the field-service configuration is deployed');
  test.skip(!ASSIGNEE || !CUSTOMER, 'FIELD_SERVICE_ASSIGNEE_ARN and FIELD_SERVICE_CUSTOMER_ARN name the visit\'s people');

  let visit = '';

  test.afterAll(() => {
    if (!visit) return;
    // THE RUN OWNS THE VISIT IT OPENED: archived, so the next run's visit is the only one with its name.
    try { awsv(['chime-sdk-messaging', 'tag-resource', '--resource-arn', visit, '--tags', 'Key=archived,Value=true']); } catch { /* left for reset */ }
  });

  test('the assigned event opens one shared visit with its two people, the assignee leading it', async () => {
    test.setTimeout(180_000);
    putEvent(visitEvent.visitAssignedEntry({ instance: INSTANCE, visitId: VISIT, assignee: ASSIGNEE, customer: CUSTOMER, label: LABEL, eventBusName: BUS }));
    visit = await waitFor(() => conversationNamed(CUSTOMER, LABEL), (v) => Boolean(v));
    expect(visit, 'the customer is a member of the visit').toBeTruthy();
    const tags = Object.fromEntries(((awsv(['chime-sdk-messaging', 'list-tags-for-resource', '--resource-arn', visit])?.Tags ?? []) as Array<{ Key: string; Value: string }>).map((t) => [t.Key, t.Value]));
    expect(tags).toMatchObject({ classification: 'shared', audience: 'shared' });
    const moderators = ((awsv(['chime-sdk-messaging', 'list-channel-moderators', '--channel-arn', visit, '--chime-bearer', ASSIGNEE])?.ChannelModerators ?? []) as Array<{ Moderator?: { Arn?: string } }>)
      .map((m) => m.Moderator?.Arn);
    expect(moderators).toContain(ASSIGNEE);
    expect(moderators).not.toContain(CUSTOMER);
  });

  test('each stage reaches the visit that watches its id, and the customer reads the three notices in order and nothing else', async () => {
    test.setTimeout(300_000);
    expect(visit).toBeTruthy();
    const people = new Set([ASSIGNEE, CUSTOMER]);
    const notices = () => messagesAs(CUSTOMER, visit).filter((m) => !people.has(m.sender));
    expect((await waitFor(notices, (m) => m.length >= 1)).length).toBe(1);
    putEvent(visitEvent.visitStageEntry({ instance: INSTANCE, visitId: VISIT, stage: 'visit.travel_started', fields: { etaMinutes: 30 }, eventBusName: BUS }));
    expect((await waitFor(notices, (m) => m.length >= 2)).length).toBe(2);
    putEvent(visitEvent.visitStageEntry({ instance: INSTANCE, visitId: VISIT, stage: 'visit.arrived', eventBusName: BUS }));
    const seen = await waitFor(notices, (m) => m.length >= 3);
    expect(seen.map((m) => m.content)).toEqual([
      expect.stringContaining('is booked'),
      expect.stringContaining('on the way'),
      expect.stringContaining('has arrived'),
    ]);
    // THE ETA THE TRIGGER DECLARES (`etaMinutes`, a number) is printed in the on-the-way notice, and in no other.
    expect(seen.map((m) => /about 30 minutes/.test(m.content))).toEqual([false, true, false]);
  });

  test('DENY: an event naming a customer as the assignee opens nothing', async () => {
    test.setTimeout(120_000);
    const label = `${LABEL} refused`;
    putEvent(visitEvent.visitAssignedEntry({ instance: INSTANCE, visitId: `${VISIT}-x`, assignee: CUSTOMER, customer: CUSTOMER, label, eventBusName: BUS }));
    await sleep(60_000);
    expect(conversationNamed(CUSTOMER, label)).toBe('');
  });
});
