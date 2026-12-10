/**
 * A TEXT FROM THE VISIT REACHES THE CUSTOMER AND THE REPLY COMES BACK (SPEC-TELEPHONY FR5, FR16, FR17; DESIGN-TELEPHONY section 3;
 * PLAN Phase 5), against a deployment with the field-service demo's `twilio` connector on the owner's Twilio account.
 *
 * The unit suite proves each rule (`a-text-reaches-its-conversation-only-through-its-route.test.ts`). What only a deployment and
 * a real phone prove:
 *  - the technician's own message that mentions the customer and asks for SMS is texted to the customer's verified number from
 *    the deployment's number, once the customer consented to texts in Account settings;
 *  - the customer's reply, signed by Twilio, arrives in the same visit conversation, posted by the classification's relay and
 *    attributed to the customer, and nowhere else;
 *  - DENY: with the customer's consent withdrawn, the same message texts nobody, so nothing comes back.
 * A text from a number with no route is proven by the unit suite alone.
 *
 * **NOT RUN.** Written for the owner's account (README, step 9). The reply is sent from the customer's phone by hand; the run
 * waits for it. GATED: TWILIO_E2E=1, with FIELD_SERVICE_VISIT_ARN (the visit conversation), FIELD_SERVICE_TECH_ARN and
 * FIELD_SERVICE_CUSTOMER_ARN (the two members), and the customer's consent to texts given in the chat app.
 *
 * **Coverage:** `e2e/a-text-from-the-visit-reaches-the-customer-and-the-reply-comes-back.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';

const RUN = process.env.TWILIO_E2E === '1';
const VISIT = process.env.FIELD_SERVICE_VISIT_ARN || '';
const TECH = process.env.FIELD_SERVICE_TECH_ARN || '';
const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const idOf = (arn: string) => arn.split('/user/')[1] ?? '';

/** The visit's newest messages, read as the technician who is a member. */
function latest(n = 20): Array<{ Content?: string; Metadata?: string; CreatedTimestamp?: string; Sender?: { Arn?: string } }> {
  const r = awsv(['chime-sdk-messaging', 'list-channel-messages', '--channel-arn', VISIT, '--chime-bearer', TECH, '--sort-order', 'DESCENDING', '--max-results', String(n)]);
  return (r?.ChannelMessages ?? []) as never;
}

test.describe.serial('a text from the visit reaches the customer, and the reply comes back', () => {
  guardBackendErrors('a-text-from-the-visit-reaches-the-customer-and-the-reply-comes-back');
  test.skip(!RUN, 'TWILIO_E2E=1 runs it, once the twilio connector is deployed on the owner\'s account');
  test.skip(!VISIT || !TECH || !CUSTOMER, 'FIELD_SERVICE_VISIT_ARN, FIELD_SERVICE_TECH_ARN and FIELD_SERVICE_CUSTOMER_ARN name the visit and its people');

  test('the technician\'s message to the customer is texted, and the reply is posted under the customer by the relay', async () => {
    test.setTimeout(600_000);
    const asked = `Which door should I use? ${Date.now()}`;
    awsv(['chime-sdk-messaging', 'send-channel-message', '--channel-arn', VISIT, '--chime-bearer', TECH, '--type', 'STANDARD', '--persistence', 'PERSISTENT',
      '--content', `${asked} @<Customer|${idOf(CUSTOMER)}>`, '--metadata', JSON.stringify({ notify: { sms: true } })]);
    // The customer replies from their phone; the reply is a relayed message attributed to them.
    let reply: { Metadata?: string; Sender?: { Arn?: string } } | undefined;
    for (let i = 0; i < 50 && !reply; i += 1) {
      await sleep(10_000);
      reply = latest().find((m) => (m.Metadata ?? '').includes(`"speaker":"${idOf(CUSTOMER)}"`) && (m.Metadata ?? '').includes('"via":"sms"'));
    }
    expect(reply).toBeTruthy();
    expect(reply!.Sender?.Arn ?? '').toContain('/bot/');
  });

  test('DENY: with the customer\'s consent withdrawn, the same message texts nobody', async () => {
    test.setTimeout(180_000);
    // The customer turns off "Texts" in Account settings before this step; the bridge logs `not texted: no consent`.
    const sentAt = Date.now();
    awsv(['chime-sdk-messaging', 'send-channel-message', '--channel-arn', VISIT, '--chime-bearer', TECH, '--type', 'STANDARD', '--persistence', 'PERSISTENT',
      '--content', `Are you home? @<Customer|${idOf(CUSTOMER)}>`, '--metadata', JSON.stringify({ notify: { sms: true } })]);
    await sleep(90_000);
    // Nothing was texted, so nothing comes back: no relayed text is posted after the send.
    const since = latest().filter((m) => Date.parse(m.CreatedTimestamp ?? '') > sentAt && (m.Metadata ?? '').includes('"via":"sms"'));
    expect(since).toEqual([]);
  });
});
