/**
 * A NAMEPLATE PHOTO GETS A CITED NEXT STEP (demo/field-service/PLAN.md Phase 2, "Done when"), against a deployment with the demo's
 * configuration, the troubleshooting assistant's version imported (`field-tech-assistant-manifest.ts`), and the owner's staged
 * photos (`demo/field-service/photos/README.md`).
 *
 * The unit suites prove the reading's workflow (`the-troubleshooting-assistant-reads-a-photo-in-the-workspace.test.ts`) and the
 * workspace's admission (`a-visit-workspace-admits-only-the-technician.test.ts`). What only a deployment and a real model prove:
 *  - `visit.assigned` opens the technician's workspace at `field` beside the customer's visit, and the assistant posts its
 *    opening there;
 *  - the nameplate photo, posted as the technician's own attachment, gets the model, the serial and the cited manual section
 *    (the golden-set row: EG-600, EG6-2611-00427, section 3.2);
 *  - the glare photo gets the retake request (`photo-retake`), never a guessed serial;
 *  - DENY: the customer is no member of the workspace and cannot read it, and the customer's visit says nothing of the photos.
 *
 * **NOT RUN.** GATED: FIELD_SERVICE_E2E=1; FIELD_SERVICE_TECH_USERNAME and FIELD_SERVICE_TECH_PASSWORD (an Okta user in
 * `FS-Technicians`); FIELD_SERVICE_CUSTOMER_ARN; the photos `nameplate-eg600.jpg` and `nameplate-glare.jpg` in
 * FIELD_SERVICE_PHOTOS_DIR or `demo/field-service/photos/`. The run's AWS principal is a declared publisher on the service bus.
 * The run owns the visit and the workspace it opens, and archives both.
 *
 * **Coverage:** `e2e/a-nameplate-photo-gets-a-cited-next-step.spec.ts`
 */
import { test, expect } from './helpers/fixtures';
import { allowConsoleError, guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { PERSON_API_URL } from './helpers/api-urls';
import { chatCredentials } from './helpers/person-session';
import { signInWithOkta } from './helpers/integrated-edition';
import { INSTANCE } from './helpers/stack-prefix';
import type { VendedCredentials } from './helpers/admin-api';
import {
  FIELD_SERVICE_RUN, archiveOwned, fromAssistants, membersOf, messagesAs, openVisit, postPhoto, stagedPhoto, technicianSignIn, waitUntil,
} from './helpers/field-service';

const CUSTOMER = process.env.FIELD_SERVICE_CUSTOMER_ARN || '';
const STAMP = Date.now().toString(36);
const VISIT_ID = `V-photo-${STAMP}`;
const LABEL = `Photo e2e ${STAMP}`;
const NAMEPLATE = stagedPhoto('nameplate-eg600.jpg');
const GLARE = stagedPhoto('nameplate-glare.jpg');
const escaped = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test.describe.serial('a nameplate photo gets a cited next step', () => {
  guardBackendErrors('a-nameplate-photo-gets-a-cited-next-step');
  guardConsoleErrors();
  test.skip(!FIELD_SERVICE_RUN, 'FIELD_SERVICE_E2E=1 runs it, once the field-service configuration is deployed');
  test.skip(!PERSON_API_URL, 'VITE_PERSON_API_URL is not set: there is no PersonApi to exchange at');
  test.skip(!technicianSignIn(), 'FIELD_SERVICE_TECH_USERNAME and FIELD_SERVICE_TECH_PASSWORD name an Okta user in FS-Technicians');
  test.skip(!CUSTOMER, 'FIELD_SERVICE_CUSTOMER_ARN names the visit\'s customer');
  test.skip(!NAMEPLATE || !GLARE, 'the owner stages nameplate-eg600.jpg and nameplate-glare.jpg (demo/field-service/photos/README.md)');

  let tech = '';
  let idToken = '';
  let creds: VendedCredentials | undefined;
  let visit = '';
  let workspace = '';

  test.afterAll(() => archiveOwned(visit, workspace));

  test('the assigned visit opens the technician\'s workspace at field, and the assistant opens it', async ({ page }) => {
    test.setTimeout(300_000);
    const signedIn = await signInWithOkta(page, technicianSignIn()!);
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, JSON.stringify(signedIn.body).slice(0, 300)).toBe(200);
    tech = String(signedIn.body.userArn ?? '');
    await page.waitForSelector('.app-header', { timeout: 60_000 });
    idToken = (await page.evaluate(() => localStorage.getItem('idToken'))) || '';
    expect(idToken).toBeTruthy();

    ({ visit, workspace } = await openVisit({ instance: INSTANCE, visitId: VISIT_ID, label: LABEL, assignee: tech, customer: CUSTOMER, workspace: true }));
    expect(visit, 'the customer\'s visit opened').toBeTruthy();
    expect(workspace, 'the technician\'s workspace opened at field').toBeTruthy();
    const opening = await waitUntil(() => fromAssistants(messagesAs(tech, workspace)), (m) => m.length >= 1);
    expect(opening[0]?.content).toContain('This is your workspace for this visit.');
    creds = await chatCredentials(idToken, workspace);
  });

  test('the nameplate photo gets the model, the serial and the cited section', async () => {
    test.setTimeout(300_000);
    expect(creds, 'the technician holds a chat credential for the workspace').toBeTruthy();
    const before = fromAssistants(messagesAs(tech, workspace)).length;
    await postPhoto({ idToken, creds: creds!, channelArn: workspace, bearerArn: tech, file: NAMEPLATE, text: 'What unit is this?' });
    const replies = (await waitUntil(() => fromAssistants(messagesAs(tech, workspace)).slice(before), (m) => m.some((r) => /EG-600/.test(r.content)), 240_000));
    const reading = replies.find((r) => /EG-600/.test(r.content));
    expect(reading, `the reading names the model: ${replies.map((r) => r.content).join(' | ').slice(0, 600)}`).toBeTruthy();
    expect(reading!.content).toContain('EG6-2611-00427');
    expect(reading!.content, 'the step cites its manual section').toMatch(/\b3\.2\b/);
  });

  test('the glare photo gets a retake request, never a guessed serial', async () => {
    test.setTimeout(300_000);
    const before = fromAssistants(messagesAs(tech, workspace)).length;
    await postPhoto({ idToken, creds: creds!, channelArn: workspace, bearerArn: tech, file: GLARE, text: 'What unit is this?' });
    const replies = await waitUntil(() => fromAssistants(messagesAs(tech, workspace)).slice(before), (m) => m.some((r) => r.content.includes('Please take another')), 240_000);
    expect(replies.some((r) => r.content.includes('I could not read that photo clearly enough to be sure.')), replies.map((r) => r.content).join(' | ').slice(0, 600)).toBe(true);
    expect(replies.some((r) => r.content.includes('EG6-2611-00427')), 'no serial is guessed from the glare photo').toBe(false);
  });

  test('DENY: the customer is no member of the workspace, cannot read it, and their visit says nothing of the photos', async () => {
    expect(membersOf(workspace, tech)).not.toContain(CUSTOMER);
    expect(() => messagesAs(CUSTOMER, workspace), 'the customer reads nothing of the workspace').toThrow();
    const seen = messagesAs(CUSTOMER, visit);
    expect(seen.some((m) => /EG-600|EG6-2611|retake|nameplate/i.test(m.content) || !!m.metadata.attachment)).toBe(false);
  });
});
