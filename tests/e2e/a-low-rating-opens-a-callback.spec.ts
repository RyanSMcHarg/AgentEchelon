/**
 * A LOW RATING OPENS A CALLBACK (demo/field-service/PLAN.md Phase 3, "Done when"), against a deployment with the demo's
 * configuration, the dispatch and support-desk versions imported, and `npm run demo:visit -- setup` run (it attaches
 * `visit.completed`, `visit.departed` and the help center's `callback` hand-off).
 *
 * The unit suites prove each rule (the `wait: { stages }` pair, the edges on `task:state`, the typed hand-off). What only a
 * deployment proves, end to end:
 *  - `visit.completed` and `visit.departed` each tell the customer at once, and after both and a one-minute wait the customer
 *    alone is asked for a rating, on a card targeted to them (`visit-feedback-ask`, the `rating` machine);
 *  - the customer presses 1 on that card, signed in through the customer pool: they are told the help center will call back
 *    (`visit-callback-asked`), and the help center's standing conversation receives a `callback` task held by its person on
 *    duty, on a card targeted to them (`callback-asked`);
 *  - a second visit rated 5 hands the help center nothing, and its customer is told of no callback;
 *  - DENY: the rating card is the customer's alone: the help center's person on duty pressing it is refused.
 *
 * Where the plan says a high rating "closes the visit with nothing open": every rating then asks for an optional comment (the
 * `form` machine), which stays open until answered or its deadline, so this spec asserts that no callback is handed over.
 *
 * **NOT RUN.** GATED: FIELD_SERVICE_E2E=1; the cast secret with the customer (`--cast field-service-demo --issuer customers`);
 * FIELD_SERVICE_ASSIGNEE_ARN (a technician cleared for `field`); FIELD_SERVICE_HELP_CENTER_ARN (the person on duty, in the
 * `help-center` and `help-center-on-duty` groups); for the DENY also FIELD_SERVICE_HELP_CENTER_EMAIL and _PASSWORD (their
 * deployment-pool login). The run owns the visits it opens, and archives them.
 *
 * **Coverage:** `e2e/a-low-rating-opens-a-callback.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { guardBackendErrors } from './helpers/turn-guards';
import { PERSON_API_URL } from './helpers/api-urls';
import { pressCard } from './helpers/workflow-task';
import { idTokenFor } from './helpers/person';
import { INSTANCE } from './helpers/stack-prefix';
import {
  FIELD_SERVICE_RUN, archiveOwned, conversationOf, customerIdToken, fieldServiceCast, fromAssistants, messagesAs, openVisit, putVisitStage, sleep, waitUntil,
  type FieldServiceCast, type Read,
} from './helpers/field-service';

const ASSIGNEE = process.env.FIELD_SERVICE_ASSIGNEE_ARN || '';
const HELP_CENTER = process.env.FIELD_SERVICE_HELP_CENTER_ARN || '';
const HELP_CENTER_EMAIL = process.env.FIELD_SERVICE_HELP_CENTER_EMAIL || '';
const HELP_CENTER_PASSWORD = process.env.FIELD_SERVICE_HELP_CENTER_PASSWORD || '';
const STAMP = Date.now().toString(36);
const CALLBACK_TEXT = 'Our help center will call you back.';
const CALLBACK_CARD_TEXT = 'A customer rated their service visit 1 or 2.';

/** The rating card targeted to the customer: its task handle, from the message's Metadata. */
const ratingCard = (rows: Read[], customer: string) => rows.find((m) => m.target.includes(customer) && m.metadata.task?.choices?.includes('rated_1'));

/** Complete and leave a visit, then wait for the customer's rating card (after the one-minute wait). */
async function untilRated(visit: string, visitId: string, customer: string): Promise<Read> {
  putVisitStage(INSTANCE, visitId, 'visit.completed');
  putVisitStage(INSTANCE, visitId, 'visit.departed');
  const rows = await waitUntil(() => messagesAs(customer, visit), (m) => !!ratingCard(m, customer), 360_000, 10_000);
  const notices = fromAssistants(rows).map((m) => m.content);
  expect(notices.some((c) => c.includes('The work on your visit is complete.')), 'the customer is told the work is complete').toBe(true);
  expect(notices.some((c) => c.includes('Your technician has left.')), 'the customer is told the technician left').toBe(true);
  const card = ratingCard(rows, customer);
  expect(card, 'the customer is asked for a rating on a card targeted to them').toBeTruthy();
  expect(card!.content).toContain('How was your visit?');
  return card!;
}

test.describe.serial('a low rating opens a callback', () => {
  guardBackendErrors('a-low-rating-opens-a-callback');
  test.skip(!FIELD_SERVICE_RUN, 'FIELD_SERVICE_E2E=1 runs it, once the field-service configuration is deployed and demo:visit setup has run');
  test.skip(!PERSON_API_URL, 'VITE_PERSON_API_URL is not set: there is no PersonApi to press a card at');
  test.skip(!ASSIGNEE || !HELP_CENTER, 'FIELD_SERVICE_ASSIGNEE_ARN and FIELD_SERVICE_HELP_CENTER_ARN name the technician and the help center\'s person on duty');

  let cast: FieldServiceCast = {};
  let customer = '';
  let helpCenter = '';
  const opened: string[] = [];

  test.beforeAll(async () => {
    cast = await fieldServiceCast();
    customer = cast.customer?.userArn ?? '';
  });
  test.afterAll(() => archiveOwned(...opened));

  test('a rating of 1 tells the customer of a callback and gives the help center\'s person on duty a callback task', async () => {
    test.setTimeout(600_000);
    test.skip(!customer || !cast.customer?.cognitoClientId, 'the cast records no customer: run provision-test-users -- --cast field-service-demo --issuer customers');
    const label = `Rating e2e ${STAMP} low`;
    const visitId = `V-rate-${STAMP}-1`;
    const { visit } = await openVisit({ instance: INSTANCE, visitId, label, assignee: ASSIGNEE, customer });
    expect(visit).toBeTruthy();
    opened.push(visit);
    helpCenter = conversationOf(HELP_CENTER, 'Help Center', 'support');
    expect(helpCenter, 'the help center\'s standing conversation exists and its person on duty is a member').toBeTruthy();
    const callbacksBefore = messagesAs(HELP_CENTER, helpCenter).filter((m) => m.content.includes(CALLBACK_CARD_TEXT)).length;

    const card = await untilRated(visit, visitId, customer);
    const pressed = await pressCard(customerIdToken(cast), { channelArn: visit, taskId: card.metadata.task.id, state: card.metadata.task.state, choice: 'rated_1' });
    expect(pressed.status, JSON.stringify(pressed.body).slice(0, 300)).toBe(200);

    const told = await waitUntil(() => messagesAs(customer, visit), (m) => m.some((r) => r.content.includes(CALLBACK_TEXT)), 180_000);
    expect(told.find((r) => r.content.includes(CALLBACK_TEXT))!.target, 'told to the customer alone').toEqual([customer]);

    const asked = await waitUntil(() => messagesAs(HELP_CENTER, helpCenter).filter((m) => m.content.includes(CALLBACK_CARD_TEXT)), (m) => m.length > callbacksBefore, 180_000);
    const callback = asked[asked.length - 1];
    expect(callback.target, 'the callback card is the person on duty\'s').toEqual([HELP_CENTER]);
    expect(callback.metadata.task?.choices).toEqual(['called', 'not_reached']);
  });

  test('a rating of 5 hands the help center nothing', async () => {
    test.setTimeout(600_000);
    test.skip(!customer || !helpCenter, 'the low-rating run found no customer or help center');
    const label = `Rating e2e ${STAMP} high`;
    const visitId = `V-rate-${STAMP}-5`;
    const { visit } = await openVisit({ instance: INSTANCE, visitId, label, assignee: ASSIGNEE, customer });
    opened.push(visit);
    const callbacksBefore = messagesAs(HELP_CENTER, helpCenter).filter((m) => m.content.includes(CALLBACK_CARD_TEXT)).length;
    const card = await untilRated(visit, visitId, customer);
    const pressed = await pressCard(customerIdToken(cast), { channelArn: visit, taskId: card.metadata.task.id, state: card.metadata.task.state, choice: 'rated_5' });
    expect(pressed.status, JSON.stringify(pressed.body).slice(0, 300)).toBe(200);
    // The comment card follows every rating; a callback would have been handed over before it.
    await waitUntil(() => messagesAs(customer, visit), (m) => m.some((r) => r.target.includes(customer) && r.metadata.task && r.metadata.task.id !== card.metadata.task.id), 180_000);
    await sleep(30_000);
    expect(messagesAs(customer, visit).some((r) => r.content.includes(CALLBACK_TEXT)), 'no callback is told').toBe(false);
    expect(messagesAs(HELP_CENTER, helpCenter).filter((m) => m.content.includes(CALLBACK_CARD_TEXT)).length, 'no callback is handed over').toBe(callbacksBefore);
  });

  test('DENY: the rating card is the customer\'s alone', async () => {
    test.setTimeout(600_000);
    test.skip(!customer, 'the cast records no customer');
    test.skip(!HELP_CENTER_EMAIL || !HELP_CENTER_PASSWORD || !cast.cognitoClientId, 'FIELD_SERVICE_HELP_CENTER_EMAIL and _PASSWORD sign in the person on duty');
    const visitId = `V-rate-${STAMP}-x`;
    const { visit } = await openVisit({ instance: INSTANCE, visitId, label: `Rating e2e ${STAMP} deny`, assignee: ASSIGNEE, customer });
    opened.push(visit);
    const card = await untilRated(visit, visitId, customer);
    const other = await pressCard(idTokenFor(HELP_CENTER_EMAIL, HELP_CENTER_PASSWORD, cast.cognitoClientId!), { channelArn: visit, taskId: card.metadata.task.id, state: card.metadata.task.state, choice: 'rated_1' });
    expect(other.status, 'someone who is not the customer cannot press their rating').not.toBe(200);
  });
});
