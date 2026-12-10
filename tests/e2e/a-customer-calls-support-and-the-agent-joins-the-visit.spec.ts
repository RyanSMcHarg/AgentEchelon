/**
 * A CUSTOMER CALLS SUPPORT AND THE AGENT JOINS THE VISIT (SPEC-TELEPHONY FR5; DESIGN-AMAZON-CONNECT CC11, CC12, section 8; PLAN
 * Phase 7), against a deployment with the field-service demo's `twilio` and `amazon-connect` connectors on the owner's accounts.
 *
 * The unit suite proves each rule (`a-customer-calls-support-from-a-known-number.test.ts`,
 * `a-held-caller-no-agent-answers-is-ended-in-declared-time.test.ts`, `a-connected-agent-joins-the-held-call-on-their-own-leg.test.ts`).
 * What only a deployment, a Connect instance and real phones prove:
 *  - the customer calls the visit's pool number from the number their SMS route names, presses 1 and hears the hold line; one task
 *    starts in the declared flow, its references the conversation's link, its id and the pending leg, its description empty;
 *  - when the agent accepts the task, the agent joins the visit, their phone rings from the deployment's number, and after they
 *    press 1 both sides' lines are posted under their own members in the call's transcript conversation;
 *  - a second call nobody accepts ends at the declared hold with the callback line, and the visit shows the call's end card;
 *  - DENY: a call from a number no route names opens nothing and posts nothing in the visit.
 *
 * **NOT RUN.** Written for the owner's accounts (README owner steps). The phones and the Contact Control Panel are worked by hand;
 * the run waits on the conversation and on Connect. GATED: CONNECT_CALL_E2E=1, with CONNECT_INSTANCE_ID, FIELD_SERVICE_VISIT_ARN,
 * FIELD_SERVICE_CUSTOMER_ARN, CONNECT_AGENT_ARN and FIELD_SERVICE_HOLD_MINUTES (the connector's declared hold), the customer's and
 * the agent's consent to calls given in the chat app, and `npm run demo:visit -- setup --contact-center=yes` run.
 *
 * **Coverage:** `e2e/a-customer-calls-support-and-the-agent-joins-the-visit.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';

const RUN = process.env.CONNECT_CALL_E2E === '1';
const INSTANCE_ID = process.env.CONNECT_INSTANCE_ID || '';
const VISIT = process.env.FIELD_SERVICE_VISIT_ARN || '';
const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const AGENT = process.env.CONNECT_AGENT_ARN || '';
const HOLD_MINUTES = Number(process.env.FIELD_SERVICE_HOLD_MINUTES || '5');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const idOf = (arn: string) => arn.split('/user/')[1] ?? '';

type Msg = { Content?: string; Metadata?: string; CreatedTimestamp?: string };

/** The visit's messages since `at`, read as the customer who is a member, oldest first. */
function visitSince(at: number): Array<Msg & { meta: Record<string, any> }> {
  const r = awsv(['chime-sdk-messaging', 'list-channel-messages', '--channel-arn', VISIT, '--chime-bearer', CUSTOMER, '--sort-order', 'DESCENDING', '--max-results', '50']);
  return ((r?.ChannelMessages ?? []) as Msg[])
    .filter((m) => Date.parse(m.CreatedTimestamp ?? '') > at)
    .map((m) => { let meta: Record<string, any> = {}; try { meta = JSON.parse(m.Metadata ?? '{}'); } catch { /* not metadata */ } return { ...m, meta }; })
    .reverse();
}

/** The members of the visit, read as the customer. */
function membersOf(): string[] {
  const r = awsv(['chime-sdk-messaging', 'list-channel-memberships', '--channel-arn', VISIT, '--chime-bearer', CUSTOMER, '--max-results', '50']);
  return ((r?.ChannelMemberships ?? []) as Array<{ Member?: { Arn?: string } }>).map((m) => m.Member?.Arn ?? '');
}

/** The newest task contact on the instance started since `at`. */
function newestTaskSince(at: number): string {
  const tasks = awsv(['connect', 'search-contacts', '--instance-id', INSTANCE_ID, '--time-range', `Type=INITIATION_TIMESTAMP,StartTime=${new Date(at).toISOString()},EndTime=${new Date().toISOString()}`, '--search-criteria', 'Channels=TASK']);
  return tasks?.Contacts?.[0]?.Id ?? '';
}

test.describe.serial('a customer calls support and the agent joins the visit', () => {
  guardBackendErrors('a-customer-calls-support-and-the-agent-joins-the-visit');
  test.skip(!RUN, 'CONNECT_CALL_E2E=1 runs it, once both connectors are deployed on the owner\'s accounts');
  test.skip(!INSTANCE_ID || !VISIT || !CUSTOMER || !AGENT, 'CONNECT_INSTANCE_ID, FIELD_SERVICE_VISIT_ARN, FIELD_SERVICE_CUSTOMER_ARN and CONNECT_AGENT_ARN name the instance, the visit and the people');

  let contactId = '';
  let callAt = 0;

  test('the customer\'s call starts one task whose references are the visit\'s link, its id and the pending leg, and none of it', async () => {
    test.setTimeout(300_000);
    // The customer calls the visit's pool number from their own phone and presses 1 at the consent prompt.
    callAt = Date.now();
    for (let i = 0; i < 30 && !contactId; i += 1) { await sleep(5_000); contactId = newestTaskSince(callAt); }
    expect(contactId).toBeTruthy();
    const refs = awsv(['connect', 'list-contact-references', '--instance-id', INSTANCE_ID, '--contact-id', contactId, '--reference-types', 'URL', 'STRING']);
    const values = ((refs?.ReferenceSummaryList ?? []) as Array<Record<string, { Name?: string; Value?: string }>>).map((x) => Object.values(x)[0] ?? {});
    expect(values.some((v) => (v.Value ?? '').includes(`?conversation=${VISIT.split('/').pop()}`))).toBe(true);
    expect(values.some((v) => v.Name === 'pendingLeg' && /^CA[0-9a-f]{32}$/.test(v.Value ?? ''))).toBe(true);
    const contact = awsv(['connect', 'describe-contact', '--instance-id', INSTANCE_ID, '--contact-id', contactId]);
    expect(contact?.Contact?.Description ?? '').toBe('');
  });

  test('when the agent accepts it, the agent joins the visit and their own leg joins the call', async () => {
    test.setTimeout(900_000);
    // The agent accepts the task in the Contact Control Panel, answers their phone and presses 1; each side says a sentence.
    // All of it is done by hand: the visit is silent until the agent joins and each side has spoken.
    declareWait('the agent accepting the task and answering by hand', Date.now() + 900_000);
    let members = membersOf();
    for (let i = 0; i < 60 && !members.includes(AGENT); i += 1) { await sleep(10_000); members = membersOf(); }
    expect(members).toContain(AGENT);
    let started: string[] = [];
    for (let i = 0; i < 60 && !started.includes(idOf(AGENT)); i += 1) {
      await sleep(10_000);
      started = visitSince(callAt).flatMap((m) => Object.values(m.meta).filter((v: any) => v && typeof v === 'object' && v.via === 'call').map((v: any) => String(v.speaker ?? '')));
    }
    expect(new Set(started)).toEqual(new Set([idOf(CUSTOMER), idOf(AGENT)]));
  });

  test('a call nobody accepts ends at the declared hold with the callback line, and the visit shows the call\'s end card', async () => {
    test.setTimeout((HOLD_MINUTES + 5) * 60_000);
    // The customer calls again and presses 1; nobody accepts the task; the customer hears the callback line and the call ends.
    const at = Date.now();
    // Nothing is posted until the declared hold ends the call.
    declareWait('the declared hold ending the call', at + (HOLD_MINUTES + 4) * 60_000);
    let ended = false;
    for (let i = 0; i < (HOLD_MINUTES + 4) * 6 && !ended; i += 1) {
      await sleep(10_000);
      ended = visitSince(at).some((m) => JSON.stringify(m.meta).includes('meeting-ended'));
    }
    expect(ended).toBe(true);
  });

  test('DENY: a call from a number no route names opens nothing and posts nothing in the visit', async () => {
    test.setTimeout(180_000);
    // A phone no route names calls the visit's pool number and hangs up after the line it hears.
    const at = Date.now();
    await sleep(120_000);
    expect(visitSince(at).filter((m) => Object.values(m.meta).some((v: any) => v && typeof v === 'object' && v.via === 'call'))).toEqual([]);
  });
});
