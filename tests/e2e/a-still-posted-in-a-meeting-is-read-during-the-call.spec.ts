/**
 * A STILL POSTED IN A MEETING IS READ DURING THE CALL (demo/field-service/PLAN.md Phase 4, "Done when"; DESIGN-ASSISTANT-MEETINGS
 * C.7.9), against a deployment with the demo's configuration, the troubleshooting assistant's version imported, and the owner's
 * staged photo `display-e101.jpg`.
 *
 * The unit suites prove the call's add and its revocation (`a-help-center-specialist-holds-the-workspace-for-the-call-alone.test.ts`)
 * and the photo ask (`a-photo-is-asked-of-one-person.test.ts`). What only a deployment proves:
 *  - the technician asks for the help center in their workspace; they alone are offered the call (`meeting_offer`), press start,
 *    the workspace's meeting starts, and the on-duty specialist (`fs-help-center-on-duty`) becomes a member for the call;
 *  - asked for a still, the assistant asks the technician privately: a message targeted to them alone, carrying `asks: 'photo'`
 *    in its Metadata, which their chat app reads as an offer of the camera; DENY: the specialist does not read it;
 *  - the still, posted as the technician's own attachment, gets its reading and cited section (E101, section 4.3) in the workspace
 *    while the call runs;
 *  - the technician ends the call, and the specialist is no longer a member of the workspace;
 *  - DENY: the customer is never a member of the workspace.
 *
 * **NOT RUN.** GATED: FIELD_SERVICE_E2E=1; FIELD_SERVICE_TECH_USERNAME and FIELD_SERVICE_TECH_PASSWORD (an Okta user in
 * `FS-Technicians`); FIELD_SERVICE_SPECIALIST_ARN (an Okta user in `FS-HelpCenter`, signed in once so they exist);
 * FIELD_SERVICE_CUSTOMER_ARN; the photo `display-e101.jpg` in FIELD_SERVICE_PHOTOS_DIR or `demo/field-service/photos/`. The
 * run owns the visit and the workspace it opens, ends its call, and archives both.
 *
 * **Coverage:** `e2e/a-still-posted-in-a-meeting-is-read-during-the-call.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { allowConsoleError, guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { PERSON_API_URL, personUrl } from './helpers/api-urls';
import { chatCredentials, postAs } from './helpers/person-session';
import { MEETING_OFFER_START } from '../../backend/lambda/src/lib/event-workflow';
import { signInWithOkta } from './helpers/integrated-edition';
import { liveTaskAt, press } from './helpers/ops-incident';
import { INSTANCE } from './helpers/stack-prefix';
import type { VendedCredentials } from './helpers/admin-api';
import {
  FIELD_SERVICE_RUN, archiveOwned, fromAssistants, membersOf, messagesAs, openVisit, postPhoto, sendAs, stagedPhoto, technicianSignIn, waitUntil,
} from './helpers/field-service';

const SPECIALIST = process.env.FIELD_SERVICE_SPECIALIST_ARN || '';
const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const STAMP = Date.now().toString(36);
const LABEL = `Still e2e ${STAMP}`;
const STILL = stagedPhoto('display-e101.jpg');
const STILL_ASK = 'The help center asked for a still.';
const escaped = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test.describe.serial('a still posted in a meeting is read during the call', () => {
  guardBackendErrors('a-still-posted-in-a-meeting-is-read-during-the-call');
  guardConsoleErrors();
  test.skip(!FIELD_SERVICE_RUN, 'FIELD_SERVICE_E2E=1 runs it, once the field-service configuration is deployed');
  test.skip(!PERSON_API_URL, 'VITE_PERSON_API_URL is not set: there is no PersonApi to exchange at');
  test.skip(!technicianSignIn(), 'FIELD_SERVICE_TECH_USERNAME and FIELD_SERVICE_TECH_PASSWORD name an Okta user in FS-Technicians');
  test.skip(!SPECIALIST || !CUSTOMER, 'FIELD_SERVICE_SPECIALIST_ARN and FIELD_SERVICE_CUSTOMER_ARN name the on-duty specialist and the visit\'s customer');
  test.skip(!STILL, 'the owner stages display-e101.jpg (demo/field-service/photos/README.md)');

  let tech = '';
  let idToken = '';
  let creds: VendedCredentials | undefined;
  let visit = '';
  let workspace = '';
  let callEnded = false;

  test.afterAll(async () => {
    if (workspace && idToken && !callEnded) await postAs(idToken, personUrl('/meetings/end'), { channelArn: workspace }).catch(() => undefined);
    archiveOwned(visit, workspace);
  });

  test('the technician alone starts the help-center call, and the specialist joins the workspace for it', async ({ page }) => {
    test.setTimeout(420_000);
    const signedIn = await signInWithOkta(page, technicianSignIn()!);
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, JSON.stringify(signedIn.body).slice(0, 300)).toBe(200);
    tech = String(signedIn.body.userArn ?? '');
    await page.waitForSelector('.app-header', { timeout: 60_000 });
    idToken = (await page.evaluate(() => localStorage.getItem('idToken'))) || '';

    ({ visit, workspace } = await openVisit({ instance: INSTANCE, visitId: `V-still-${STAMP}`, label: LABEL, assignee: tech, customer: CUSTOMER, workspace: true }));
    expect(workspace, 'the technician\'s workspace opened').toBeTruthy();
    expect(membersOf(workspace, tech), 'the specialist is not in the workspace before a call').not.toContain(SPECIALIST);
    creds = await chatCredentials(idToken, workspace);

    expect(sendAs(creds, workspace, tech, 'I need to call the help center about this gateway.').ok).toBe(true);
    const offer = await liveTaskAt(workspace, 'offer-call', { timeoutMs: 240_000 });
    expect(offer, 'the technician is offered the call').toBeTruthy();
    const started = await press(idToken, offer!, MEETING_OFFER_START, offer!.taskState || 'offered');
    expect(started.status, JSON.stringify(started.body).slice(0, 300)).toBe(200);

    const members = await waitUntil(() => membersOf(workspace, tech), (m) => m.includes(SPECIALIST), 180_000);
    expect(members, 'the on-duty specialist is a member for the call').toContain(SPECIALIST);
    const told = await waitUntil(() => fromAssistants(messagesAs(tech, workspace)), (m) => m.some((r) => r.content.includes('is joining this workspace for the call')), 120_000);
    expect(told.some((r) => r.content.includes('is joining this workspace for the call'))).toBe(true);
  });

  test('asked for a still, the assistant asks the technician alone, with the camera offered; the specialist does not read it', async () => {
    test.setTimeout(300_000);
    expect(creds).toBeTruthy();
    expect(sendAs(creds!, workspace, tech, 'The help center needs a still of the display.').ok).toBe(true);
    const asked = await waitUntil(() => messagesAs(tech, workspace), (m) => m.some((r) => r.content.includes(STILL_ASK)), 240_000);
    const ask = asked.find((r) => r.content.includes(STILL_ASK))!;
    expect(ask, 'the technician is asked for a still').toBeTruthy();
    expect(ask.target, 'asked of the technician alone').toEqual([tech]);
    expect(ask.metadata.asks, 'the message offers the technician\'s camera').toBe('photo');
    expect(messagesAs(SPECIALIST, workspace).some((r) => r.content.includes(STILL_ASK)), 'the specialist does not read the private ask').toBe(false);
  });

  test('the still, posted by the technician during the call, gets its reading and cited section', async () => {
    test.setTimeout(300_000);
    expect(membersOf(workspace, tech), 'the call is still running').toContain(SPECIALIST);
    const before = fromAssistants(messagesAs(tech, workspace)).length;
    await postPhoto({ idToken, creds: creds!, channelArn: workspace, bearerArn: tech, file: STILL, text: 'Here is the still of the display.' });
    const replies = await waitUntil(() => fromAssistants(messagesAs(tech, workspace)).slice(before), (m) => m.some((r) => /E101/.test(r.content)), 240_000);
    const reading = replies.find((r) => /E101/.test(r.content));
    expect(reading, replies.map((r) => r.content).join(' | ').slice(0, 600)).toBeTruthy();
    expect(reading!.content, 'the step cites its manual section').toMatch(/\b4\.3\b/);
    // The specialist is in the workspace for the call, so they read the reading too.
    expect(messagesAs(SPECIALIST, workspace).some((r) => r.id === reading!.id)).toBe(true);
  });

  test('the call ends, and the specialist is no longer a member; the customer never was', async () => {
    test.setTimeout(300_000);
    const ended = await postAs(idToken, personUrl('/meetings/end'), { channelArn: workspace });
    expect(ended.status, JSON.stringify(ended.body).slice(0, 300)).toBe(200);
    callEnded = true;
    const members = await waitUntil(() => membersOf(workspace, tech), (m) => !m.includes(SPECIALIST), 240_000);
    expect(members, 'the meeting\'s end revoked the specialist\'s holding').not.toContain(SPECIALIST);
    expect(members).not.toContain(CUSTOMER);
  });
});
