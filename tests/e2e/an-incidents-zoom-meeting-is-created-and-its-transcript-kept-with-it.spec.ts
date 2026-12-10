/**
 * AN INCIDENT'S ZOOM MEETING IS CREATED THROUGH THE PLATFORM, AND ITS TRANSCRIPT IS KEPT WITH THE CONVERSATION (demo/portable-assistants/
 * integrated/PLAN.md Phase 5; README setup step 4, "Zoom"; SPEC-CONNECTORS FR5, FR13 and FR14, "Sending one declared event out";
 * ADR-069 decisions 12 and 13), against a deployment with the integrated edition's `pagerduty` and `zoom` connectors on the owner's
 * accounts, the integrated Ops version active (`npm run ops-assistant -- import --edition integrated`), and the paged responder an
 * Okta cast member whose PagerDuty account is linked.
 *
 * The unit suites prove each rule (`a-zoom-meeting-is-created-only-for-the-asking-conversation`, `a-zoom-event-is-read-only-once-signed`,
 * `a-zoom-transcript-is-fetched-only-from-zoom`, `a-zoom-participant-is-attributed-only-through-their-linked-account`). What only a
 * deployment and Zoom prove, each read from Zoom's REST API, the deployment's own record and S3, never from a page:
 *
 * LIVE, against Zoom:
 *  - a PagerDuty page opens the incident conversation; its lead, signed in through Okta, presses **Start** on the call offer, and the
 *    zoom connector's sender creates a meeting: the conversation's row watches it (`zoom#<meeting>`), the meeting's watch names the
 *    conversation, and Zoom's own record of the meeting has the topic the platform computes for this conversation and no conversation
 *    id, an instant meeting (`type` 1) recorded to the cloud, admitting only signed-in people, joinable before its host, with no
 *    waiting room;
 *  - the room is told where to join, with the meeting's own number.
 *
 * FIXTURE, through the live ingest path: a transcript needs a real recorded meeting, which no run can hold. So the transcript half
 * replays Zoom's `recording.transcript_completed` event (`fixtures/zoom-recording-transcript-completed.json`, the event's documented
 * shape) addressed to the meeting above and to the transcript of a meeting this account recorded once (ZOOM_FIXTURE_MEETING_ID),
 * signed with the route's own webhook secret token and POSTed to the deployed Zoom route (`zoom-ingress.ts`): the signature, the
 * account, the claim, the watch, the topic check, the deferred transcript step and the fetch from Zoom's own host are all the
 * deployment's. The transcript itself is Zoom's, fetched by the relay from Zoom. Then:
 *  - the relay posts the transcript line with the file attached under its own segment of the conversation's uploads
 *    (`attachments/premium/<conversation>/ae-transcriber-premium/zoom-transcript-<meeting>-...vtt`), the bytes kept in S3 are the
 *    bytes Zoom serves, and its latest copy is at the one key the review step reads; the meeting's watch is released;
 *  - DENY: the same event under another conversation's topic is kept nowhere; one naming an account the connector does not declare is
 *    refused (403); the delivery replayed is refused (409) and posts no second line.
 * Joins and leaves need people in a live call, and are proven by the unit suite alone until a run with people.
 *
 * **UNPROVEN, awaiting the Zoom, PagerDuty and Okta accounts.** GATED: ZOOM_E2E=1, with PAGERDUTY_ROUTING_KEY (an Events API v2 key
 * on the Checkout service, whose escalation policy pages the cast member), the cast member's Okta sign-in (OKTA_CAST_USERNAME and
 * OKTA_CAST_PASSWORD, or `integratedEdition.okta.castMember`), the run's own Zoom reader app (ZOOM_READER_ACCOUNT_ID,
 * ZOOM_READER_CLIENT_ID and ZOOM_READER_CLIENT_SECRET, or `integratedEdition.zoom`) in the connector's account, and
 * ZOOM_FIXTURE_MEETING_ID. PAGERDUTY_API_TOKEN and PAGERDUTY_FROM, where given, resolve the incident afterwards.
 *
 * **Coverage:** `e2e/an-incidents-zoom-meeting-is-created-and-its-transcript-kept-with-it.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { allowConsoleError, guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { getAdminUser, getTestCredentials, hasTestCredentials, type ProviderSignIn } from './helpers/test-credentials';
import { idTokenFor } from './helpers/person';
import { idTokenOf } from './helpers/agent-helpers';
import { cancelOpenRuns, posts } from './helpers/ops-incident';
import {
  INTEGRATED_CLASSIFICATION, conversationsOf, deliverRecordedTranscript, deliverToZoomRoute, incidentRoomFor, integratedSecret, latestTranscriptKey, oktaSignInFrom, pagerDutyRest,
  pagerDutyTrigger, roomWatchingMeeting, s3Bytes, sha256, signInWithOkta, signedZoomDelivery, sleep, startCallAsLead, teamConversationOf, topicFor,
  transcriptLinesIn, webhookSecretToken, zoomGet, zoomReaderFrom, zoomReaderToken, zoomRoute, type ZoomDelivery, type ZoomRoute,
} from './helpers/integrated-edition';

guardBackendErrors('an-incidents-zoom-meeting-is-created-and-its-transcript-kept-with-it');
guardConsoleErrors();

const RUN = process.env.ZOOM_E2E === '1';
const ROUTING_KEY = process.env.PAGERDUTY_ROUTING_KEY || '';
const PD_TOKEN = process.env.PAGERDUTY_API_TOKEN || '';
const PD_FROM = process.env.PAGERDUTY_FROM || '';
const FIXTURE_MEETING = process.env.ZOOM_FIXTURE_MEETING_ID || '';
const escaped = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));

test.describe.serial('an incident\'s Zoom meeting is created through the platform, and its transcript kept with the conversation', () => {
  let cast: ProviderSignIn | undefined;
  let reader: Awaited<ReturnType<typeof zoomReaderFrom>>;
  let leadArn = '';
  let room = '';
  let incident = '';
  let meeting = '';
  let route: ZoomRoute | undefined;
  let secretToken = '';
  let readerToken = '';
  let kept: ZoomDelivery | undefined;

  test.beforeAll(async () => {
    test.skip(!RUN, 'ZOOM_E2E=1 runs it, once the integrated edition\'s zoom connector is deployed on the owner\'s Zoom account');
    test.skip(!ROUTING_KEY, 'PAGERDUTY_ROUTING_KEY names the Checkout service whose page opens the incident');
    test.skip(!FIXTURE_MEETING, 'ZOOM_FIXTURE_MEETING_ID names a meeting of the connector\'s account recorded to the cloud with its audio transcript');
    const secret = await integratedSecret();
    cast = oktaSignInFrom('OKTA_CAST', secret.okta?.castMember);
    reader = zoomReaderFrom(secret.zoom);
    test.skip(!cast, 'OKTA_CAST_USERNAME and OKTA_CAST_PASSWORD (or integratedEdition.okta.castMember) name the paged cast member');
    test.skip(!reader, 'ZOOM_READER_ACCOUNT_ID, ZOOM_READER_CLIENT_ID and ZOOM_READER_CLIENT_SECRET (or integratedEdition.zoom) name the run\'s own Zoom reader app');
  });

  test.afterAll(async () => {
    test.setTimeout(180_000);
    // SETTLE WHAT THE RUN OPENED: the incident's runs through the product's own cancel, and the PagerDuty incident where a key was given.
    try {
      if (room && hasTestCredentials()) {
        const admin = await getAdminUser();
        await cancelOpenRuns(idTokenFor(admin.email, admin.password, (await getTestCredentials()).cognitoClientId), room);
      }
    } catch (err) { console.warn(`cleanup: the incident's runs were not cancelled: ${(err as Error).message.slice(0, 200)}`); }
    if (incident && PD_TOKEN && PD_FROM) {
      await pagerDutyRest(PD_TOKEN, PD_FROM, 'PUT', `/incidents/${incident}`, { incident: { type: 'incident_reference', status: 'resolved' } }).catch(() => undefined);
    }
  });

  test('a page opens the incident, and the lead\'s Start creates its Zoom meeting through the connector', async ({ page }) => {
    test.setTimeout(900_000);
    const signedIn = await signInWithOkta(page, cast!);
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, JSON.stringify(signedIn.body).slice(0, 300)).toBe(200);
    leadArn = String(signedIn.body.userArn ?? '');
    await page.waitForSelector('.app-header', { timeout: 60_000 });
    const token = await idTokenOf(page);
    expect(token, 'the app holds Okta\'s ID token').toBeTruthy();

    const before = new Set(conversationsOf(leadArn));
    const pagedAt = Date.now();
    await pagerDutyTrigger(ROUTING_KEY, `ae-e2e-zoom-${pagedAt}`);
    declareWait('PagerDuty paging and its EventBridge delivery', pagedAt + 240_000);
    ({ room, incident } = await incidentRoomFor(leadArn, before, pagedAt + 240_000));
    expect(room, 'the page opened an incident conversation with the paged lead in it').toBeTruthy();

    declareWait('the incident\'s first look and the call offer', Date.now() + 540_000);
    meeting = await startCallAsLead(token, room);
    expect(meeting, 'the conversation watches the meeting the zoom connector created').toBeTruthy();
    expect(roomWatchingMeeting(meeting), 'the meeting\'s watch names this conversation').toBe(room);

    // ZOOM'S OWN RECORD OF THE MEETING, read with the run's reader app.
    readerToken = await zoomReaderToken(reader!);
    const z = await zoomGet(readerToken, `/meetings/${meeting}`);
    expect(z.topic, 'the topic is the platform\'s token for this conversation').toBe(topicFor(room));
    expect(String(z.topic), 'and names no conversation id').not.toContain(room.split('/channel/')[1]);
    expect(z.type, 'an instant meeting').toBe(1);
    expect(z.settings?.auto_recording, 'recorded to the cloud, which the transcript needs').toBe('cloud');
    expect(z.settings?.meeting_authentication, 'admitting only people signed in to Zoom').toBe(true);
    expect(z.settings?.join_before_host, 'joinable before its host, who never joins').toBe(true);
    expect(z.settings?.waiting_room, 'with no waiting room').toBe(false);

    // THE ROOM IS TOLD WHERE TO JOIN, with the meeting's own number.
    let told = false;
    for (let i = 0; i < 24 && !told; i += 1) { told = posts(room, leadArn).some((m) => m.text.includes(`/j/${meeting}`)); if (!told) await sleep(5_000); }
    expect(told, 'the room is told the meeting\'s join link').toBe(true);
  });

  test('DENY: the transcript event under another conversation\'s topic, or an undeclared account, is kept nowhere', async () => {
    test.setTimeout(300_000);
    expect(meeting, 'the meeting was created').toBeTruthy();
    route = zoomRoute();
    expect(route, 'the Connectors stack declares the zoom route').toBeTruthy();
    secretToken = webhookSecretToken(route!);
    expect(route!.accountIds, 'the reader app is in the connector\'s Zoom account').toContain(reader!.accountId);
    const elsewhere = await deliverRecordedTranscript({ route: route!, secretToken, readerToken, accountId: reader!.accountId, fixtureMeetingId: FIXTURE_MEETING, meetingId: meeting, topic: topicFor(teamConversationOf(leadArn)) });
    expect(elsewhere.status, 'the route takes a signed delivery').toBe(200);
    const undeclared = signedZoomDelivery(secretToken, { ...JSON.parse(elsewhere.delivery.raw), payload: { ...JSON.parse(elsewhere.delivery.raw).payload, account_id: 'AeE2eUndeclared0' } });
    expect(await deliverToZoomRoute(route!, undeclared), 'an account the connector does not declare is refused').toBe(403);
    await sleep(60_000);
    expect(transcriptLinesIn(room, leadArn, meeting), 'nothing was posted for a topic that is not this conversation\'s').toEqual([]);
    expect(s3Bytes(route!.bucket, latestTranscriptKey(room)), 'and nothing was kept').toBeUndefined();
    expect(roomWatchingMeeting(meeting), 'the meeting is still watched').toBe(room);
  });

  test('the recorded transcript, delivered as Zoom delivers it, is kept with the conversation as Zoom serves it', async () => {
    test.setTimeout(300_000);
    expect(route, 'the zoom route was read').toBeTruthy();
    const sent = await deliverRecordedTranscript({ route: route!, secretToken, readerToken, accountId: reader!.accountId, fixtureMeetingId: FIXTURE_MEETING, meetingId: meeting, topic: topicFor(room) });
    expect(sent.status, 'the route answered Zoom at once').toBe(200);
    kept = sent.delivery;
    declareWait('the transcript\'s own step and its fetch from Zoom', Date.now() + 180_000);
    let lines = transcriptLinesIn(room, leadArn, meeting);
    for (let i = 0; i < 36 && !lines.length; i += 1) { await sleep(5_000); lines = transcriptLinesIn(room, leadArn, meeting); }
    expect(lines, 'one transcript line, with its file').toHaveLength(1);
    const conversationId = room.split('/channel/')[1];
    expect(lines[0].senderArn, 'posted by the classification\'s relay').toContain('/bot/');
    expect(lines[0].fileKey, 'kept under the relay\'s own segment of the conversation\'s uploads')
      .toMatch(new RegExp(`^attachments/${INTEGRATED_CLASSIFICATION}/${conversationId}/ae-transcriber-${INTEGRATED_CLASSIFICATION}/zoom-transcript-${meeting}-[0-9a-f]{12}\\.vtt$`));
    const stored = s3Bytes(route!.bucket, lines[0].fileKey);
    expect(stored, 'the transcript file is in S3').toBeTruthy();
    expect(sha256(stored!), 'the bytes kept are the bytes Zoom serves').toBe(sha256(sent.bytes));
    const latest = s3Bytes(route!.bucket, latestTranscriptKey(room));
    expect(latest && sha256(latest), 'its latest copy is at the key the review reads').toBe(sha256(sent.bytes));
    expect(roomWatchingMeeting(meeting), 'the meeting\'s watch is released once its transcript is kept').toBe('');
  });

  test('DENY: the same delivery replayed is refused and posts no second line', async () => {
    test.setTimeout(180_000);
    expect(kept, 'the transcript was delivered').toBeTruthy();
    expect(await deliverToZoomRoute(route!, kept!), 'a delivery already taken is refused').toBe(409);
    await sleep(30_000);
    expect(transcriptLinesIn(room, leadArn, meeting), 'still one transcript line').toHaveLength(1);
  });
});
