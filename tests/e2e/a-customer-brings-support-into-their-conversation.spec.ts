/**
 * A CUSTOMER BRINGS SUPPORT INTO THEIR CONVERSATION (demo/field-service/PLAN.md Phase 3, step 5; WT28), against a deployment with
 * the demo's configuration, whose `service-visit` type declares `escalation: { role: 'support' }`.
 *
 * The unit suites prove the router's reading of `/person` and the add's seam. What only a deployment proves:
 *  - the customer, signed in through the customer pool, sends `/person` in their visit as the whole message, with the credential
 *    the exchange vended them, and the on-duty support person (the `support-on-duty` group, admitted at `shared`) becomes a member
 *    of the same conversation, which the customer reads as themselves;
 *  - DENY: the customer cannot add anyone else: sharing the visit is refused (the type turns sharing off), and their own credential
 *    is refused adding a member on the Amazon Chime SDK.
 *
 * **NOT RUN.** GATED: FIELD_SERVICE_E2E=1; the cast secret with the customer (`--cast field-service-demo --issuer customers`) and
 * the support employee (`supportLead`); FIELD_SERVICE_ASSIGNEE_ARN (a technician cleared for `field`); FIELD_SERVICE_SUPPORT_ARN
 * (a person in `support-on-duty`). The run owns the visit it opens, and archives it.
 *
 * **Coverage:** `e2e/a-customer-brings-support-into-their-conversation.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { guardBackendErrors } from './helpers/turn-guards';
import { PERSON_API_URL } from './helpers/api-urls';
import { chatCredentials, shareWith } from './helpers/person-session';
import { INSTANCE } from './helpers/stack-prefix';
import {
  FIELD_SERVICE_RUN, archiveOwned, chimeAsPerson, customerIdToken, fieldServiceCast, membersOf, openVisit, sendAs, waitUntil, type FieldServiceCast,
} from './helpers/field-service';

const ASSIGNEE = process.env.FIELD_SERVICE_ASSIGNEE_ARN || '';
const SUPPORT = process.env.FIELD_SERVICE_SUPPORT_ARN || '';
const STAMP = Date.now().toString(36);
const LABEL = `Escalation e2e ${STAMP}`;

test.describe.serial('a customer brings support into their conversation', () => {
  guardBackendErrors('a-customer-brings-support-into-their-conversation');
  test.skip(!FIELD_SERVICE_RUN, 'FIELD_SERVICE_E2E=1 runs it, once the field-service configuration is deployed');
  test.skip(!PERSON_API_URL, 'VITE_PERSON_API_URL is not set: there is no PersonApi to exchange at');
  test.skip(!ASSIGNEE || !SUPPORT, 'FIELD_SERVICE_ASSIGNEE_ARN and FIELD_SERVICE_SUPPORT_ARN name the technician and the on-duty support person');

  let cast: FieldServiceCast = {};
  let customer = '';
  let visit = '';

  test.beforeAll(async () => {
    cast = await fieldServiceCast();
    customer = cast.customer?.userArn ?? '';
  });
  test.afterAll(() => archiveOwned(visit));

  test('/person from the customer adds the on-duty support person to the same visit', async () => {
    test.setTimeout(300_000);
    test.skip(!customer || !cast.customer?.cognitoClientId, 'the cast records no customer: run provision-test-users -- --cast field-service-demo --issuer customers');
    ({ visit } = await openVisit({ instance: INSTANCE, visitId: `V-esc-${STAMP}`, label: LABEL, assignee: ASSIGNEE, customer }));
    expect(visit).toBeTruthy();
    expect(membersOf(visit, customer), 'support is added on request only').not.toContain(SUPPORT);

    const creds = await chatCredentials(customerIdToken(cast), visit);
    const sent = sendAs(creds, visit, customer, '/person');
    expect(sent.ok, sent.error).toBe(true);
    const members = await waitUntil(() => membersOf(visit, customer), (m) => m.includes(SUPPORT), 180_000);
    expect(members, 'the on-duty support person is a member of the visit').toContain(SUPPORT);
    expect(members, 'the customer and the technician remain').toEqual(expect.arrayContaining([customer, ASSIGNEE]));
  });

  test('DENY: the customer cannot add anyone else', async () => {
    test.setTimeout(120_000);
    test.skip(!visit, 'the escalation step opened no visit');
    const token = customerIdToken(cast);
    const target = cast.supportLead;
    test.skip(!target?.userArn || target.userArn === SUPPORT, 'the cast records no supportLead other than the on-duty person to try to add');
    const shared = await shareWith(token, visit, LABEL, target!.email);
    expect(shared.status, 'sharing the visit is refused').not.toBe(200);
    const creds = await chatCredentials(token, visit);
    const added = chimeAsPerson(creds, ['create-channel-membership', '--channel-arn', visit, '--member-arn', target!.userArn!, '--type', 'DEFAULT', '--chime-bearer', customer]);
    expect(added.ok, 'the customer\'s own credential adds nobody').toBe(false);
    expect(membersOf(visit, customer)).not.toContain(target!.userArn);
  });
});
