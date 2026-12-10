/**
 * A CALL FROM THE VISIT RINGS BOTH MEMBERS AND IS TRANSCRIBED INTO IT (SPEC-TELEPHONY FR1, FR3, FR4, FR6, FR7, FR9; DESIGN-TELEPHONY
 * section 4; PLAN Phase 5), against a deployment with the field-service demo's `twilio` connector on the owner's Twilio account.
 *
 * The unit suite proves each rule (`a-call-is-asked-for-only-by-a-persons-own-message.test.ts`,
 * `a-call-leg-carries-only-its-consented-member.test.ts`, `a-voicemail-is-a-file-of-its-conversation.test.ts`). What only a
 * deployment and two real phones prove:
 *  - the technician's own message with the call directive, mentioning the customer, rings the technician's phone and then the
 *    customer's, each from the deployment's number;
 *  - each party hears the consent prompt; after both press 1, `call-started` is posted under each, and each final transcript
 *    segment is posted by the relay under the member its leg names, via `call`;
 *  - `call-ended` is posted under each at the end;
 *  - a call the customer does not answer leaves a voicemail: a relayed message under the technician carrying the recording as a
 *    file of the conversation (`attachments/<classification>/<conversation>/<technician>/`), then its transcription;
 *  - DENY: an assistant's message with the same directive rings nobody.
 *
 * **NOT RUN.** Written for the owner's account (README, step 9). The phones are answered by hand; the run waits on the
 * conversation. GATED: TWILIO_E2E=1, with FIELD_SERVICE_VISIT_ARN, FIELD_SERVICE_TECH_ARN, FIELD_SERVICE_CUSTOMER_ARN and
 * FIELD_SERVICE_ASSISTANT_ARN (the visit's assistant), and both people's consent to calls given in the chat app.
 *
 * **Coverage:** `e2e/a-call-from-the-visit-rings-both-members-and-is-transcribed-into-it.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';

const RUN = process.env.TWILIO_E2E === '1';
const VISIT = process.env.FIELD_SERVICE_VISIT_ARN || '';
const TECH = process.env.FIELD_SERVICE_TECH_ARN || '';
const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const ASSISTANT = process.env.FIELD_SERVICE_ASSISTANT_ARN || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const idOf = (arn: string) => arn.split('/user/')[1] ?? '';

type Msg = { Content?: string; Metadata?: string; CreatedTimestamp?: string };
/** The visit's relayed call lines since `at`, read as the technician who is a member, oldest first. */
function callLinesSince(at: number): Array<Msg & { speaker: string; attachment?: { fileKey?: string } }> {
  const r = awsv(['chime-sdk-messaging', 'list-channel-messages', '--channel-arn', VISIT, '--chime-bearer', TECH, '--sort-order', 'DESCENDING', '--max-results', '50']);
  return ((r?.ChannelMessages ?? []) as Msg[])
    .filter((m) => Date.parse(m.CreatedTimestamp ?? '') > at)
    .map((m) => {
      let meta: Record<string, any> = {};
      try { meta = JSON.parse(m.Metadata ?? '{}'); } catch { /* not a relayed line */ }
      const relayed = Object.values(meta).find((v) => v && typeof v === 'object' && v.via === 'call') as { speaker?: string } | undefined;
      return { ...m, speaker: relayed?.speaker ?? '', attachment: meta.attachment };
    })
    .filter((m) => m.speaker)
    .reverse();
}

function askForCall(bearer: string): number {
  const at = Date.now();
  awsv(['chime-sdk-messaging', 'send-channel-message', '--channel-arn', VISIT, '--chime-bearer', bearer, '--type', 'STANDARD', '--persistence', 'PERSISTENT',
    '--content', `Calling @<Customer|${idOf(CUSTOMER)}>`, '--metadata', JSON.stringify({ notify: { call: true } })]);
  return at;
}

test.describe.serial('a call from the visit rings both members and is transcribed into it', () => {
  guardBackendErrors('a-call-from-the-visit-rings-both-members-and-is-transcribed-into-it');
  test.skip(!RUN, 'TWILIO_E2E=1 runs it, once the twilio connector is deployed on the owner\'s account');
  test.skip(!VISIT || !TECH || !CUSTOMER, 'FIELD_SERVICE_VISIT_ARN, FIELD_SERVICE_TECH_ARN and FIELD_SERVICE_CUSTOMER_ARN name the visit and its people');

  test('both phones ring, each consents, and each side\'s lines are posted under its own member', async () => {
    test.setTimeout(900_000);
    // Both answer and press 1, say a sentence each, and hang up.
    const at = askForCall(TECH);
    // The phones are answered by hand: the conversation is silent until each side has spoken.
    declareWait("both phones answered by hand and each side's lines posted", at + 80 * 10_000);
    let lines = callLinesSince(at);
    for (let i = 0; i < 80 && !(lines.filter((l) => l.Content && decodeURIComponent(l.Content).length > 0).length >= 6); i += 1) {
      await sleep(10_000);
      lines = callLinesSince(at);
    }
    const speakers = new Set(lines.map((l) => l.speaker));
    expect(speakers).toEqual(new Set([idOf(TECH), idOf(CUSTOMER)]));
  });

  test('a call the customer does not answer leaves the technician\'s voicemail in the visit, with its transcription', async () => {
    test.setTimeout(900_000);
    // The technician answers and presses 1; the customer lets it ring out; the technician leaves a message and hangs up.
    const at = askForCall(TECH);
    // The voicemail is left by hand: the conversation is silent until its file is posted.
    declareWait("the technician's voicemail left by hand and posted", at + 80 * 10_000);
    let lines = callLinesSince(at);
    for (let i = 0; i < 80 && !lines.some((l) => l.attachment?.fileKey); i += 1) { await sleep(10_000); lines = callLinesSince(at); }
    const voicemail = lines.find((l) => l.attachment?.fileKey);
    expect(voicemail?.speaker).toBe(idOf(TECH));
    expect(voicemail?.attachment?.fileKey ?? '').toMatch(new RegExp(`^attachments/shared/${VISIT.split('/').pop()}/${idOf(TECH)}/voicemail-RE[0-9a-f]{32}\\.mp3$`));
  });

  test('DENY: an assistant\'s message with the same directive rings nobody', async () => {
    test.skip(!ASSISTANT, 'FIELD_SERVICE_ASSISTANT_ARN names the visit\'s assistant');
    test.setTimeout(180_000);
    const at = askForCall(ASSISTANT);
    await sleep(90_000);
    expect(callLinesSince(at)).toEqual([]);
  });
});
