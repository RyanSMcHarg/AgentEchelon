/**
 * AN OUTAGE PAGED IN PAGERDUTY IS RUN TO ITS REVIEW ACROSS SLACK AND ZOOM (demo/portable-assistants/integrated/README.md and
 * WALKTHROUGH.md, scenes 1 to 4; PLAN.md Phases 1, 2, 4b and 5; demo/portable-assistants/README.md "The fan-out first look";
 * DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.5, 8.1 and 10; SPEC-CONNECTORS FR5, FR13 and FR14), against a deployment with the
 * integrated edition whole: its `pagerduty`, `slack` and `zoom` connectors on the owner's accounts, the outage alarm routed to
 * PagerDuty (`npm run demo:outage -- setup --integrated`), the integrated Ops version active with its fan-out (`npm run
 * ops-assistant -- import --edition integrated --replace`), and the paged responder an Okta cast member whose PagerDuty and Slack
 * accounts are linked.
 *
 * Each part has its own spec (`a-pagerduty-page-opens-the-incident-with-the-paged-responder`, `a-resolve-in-either-place-leaves-both-
 * resolved`, `a-slack-message-reaches-the-assistant-and-its-reply-comes-back-to-slack`, `an-incidents-zoom-meeting-is-created-and-its-
 * transcript-kept-with-it`, `delegated-fan-out`). This one runs them as one incident, from the alarm to the review, and reads each
 * step back from where the platform records it, as `delegated-fan-out.spec.ts` does: the fan-out record and the turn's analytics
 * record, the conversation's own row and messages, the mirror's record of each Slack copy, S3, and the vendors' own APIs.
 *  1. THE PAGE: the demo's outage alarm goes into ALARM; its action pages PagerDuty through the service's Amazon CloudWatch
 *     integration; PagerDuty's `incident.trigger` opens the incident conversation with the paged cast member in it, watching the
 *     PagerDuty incident, which is on the Checkout service.
 *  2. THE CALL: the lead presses **Start** on the call offer at once (it ends ten minutes after it is made, beside the first look),
 *     and the zoom connector creates the meeting the conversation watches.
 *  3. THE FAN-OUT: Ops's first look delegates (its version's `delegation` on `incident_first_look`): the conversation's fan-out record
 *     is COMPLETED, and the first look's analytics record carries the fan-out id and one leaf per investigation, at most the two the
 *     version declares, each completed, partial or failed. Where a leaf failed, the reply says how many parts did not finish
 *     (`fan-out-collate.ts`): a partial fan-out is still a COMPLETED record.
 *  4. THE CAST IS TOLD IN SLACK: the platform created the incident's private channel (`inc-<hash>`), the conversation's row lists it,
 *     and the first look's Slack copy is in its history, read with the cast member's own token, posted by an app, in Ops's words.
 *  5. THE TRANSCRIPT: the transcript of a recorded meeting is delivered through the deployed Zoom route as the FIXTURE half (below),
 *     and the relay keeps it with the conversation.
 *  6. THE REVIEW GETS THE TRANSCRIPT: the lead resolves, which resolves the PagerDuty incident as the integration; the investigation
 *     is completed; the review is drafted as a file of the conversation and its turn is measured; and the draft names
 *     ZOOM_FIXTURE_TRANSCRIPT_PHRASE, a phrase said in the recorded meeting and nowhere else in the incident.
 *
 * LIVE: PagerDuty, Slack, Okta, the Zoom meeting's creation, the alarm, the fan-out and the review. FIXTURE: the transcript, which
 * needs a meeting with people in it. As in the Zoom spec, Zoom's `recording.transcript_completed` event
 * (`fixtures/zoom-recording-transcript-completed.json`) is addressed to the created meeting and to the transcript of a meeting the
 * account recorded once (ZOOM_FIXTURE_MEETING_ID), signed with the route's own secret, and POSTed to the deployed route; the relay
 * fetches the transcript from Zoom.
 *
 * **UNPROVEN, awaiting the vendor accounts.** GATED: INTEGRATED_OUTAGE_E2E=1, with PAGERDUTY_API_TOKEN, PAGERDUTY_FROM and
 * PAGERDUTY_SERVICE_ID (the Checkout service: the run reads its incidents and resolves its own afterwards, never the deployment's
 * key), the paged cast member's Okta sign-in (OKTA_CAST_USERNAME and OKTA_CAST_PASSWORD, or `integratedEdition.okta.castMember`)
 * and Slack user token (SLACK_MEMBER_USER_TOKEN, or `integratedEdition.slack.memberUserToken`), the run's Zoom reader app
 * (ZOOM_READER_ACCOUNT_ID, ZOOM_READER_CLIENT_ID and ZOOM_READER_CLIENT_SECRET, or `integratedEdition.zoom`),
 * ZOOM_FIXTURE_MEETING_ID and ZOOM_FIXTURE_TRANSCRIPT_PHRASE. SLACK_INCIDENT_PREFIX names the incident channels' prefix where the
 * deployment changed it (default `inc`). No open Checkout incident may be left in PagerDuty: a new page folds into it.
 *
 * **Coverage:** `e2e/an-outage-paged-in-pagerduty-is-run-to-its-review-across-slack-and-zoom.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { allowConsoleError, guardBackendErrors, guardConsoleErrors } from './helpers/turn-guards';
import { getAdminUser, getTestCredentials, hasTestCredentials, type ProviderSignIn } from './helpers/test-credentials';
import { idTokenFor } from './helpers/person';
import { idTokenOf } from './helpers/agent-helpers';
import { awsv } from './helpers/aws';
import { physicalIdsInClassificationStacks } from './helpers/stack-prefix';
import { turnAnalyticsRecord } from './helpers/turn-analytics-record';
import { messageRowsVisibleTo } from './helpers/third-party-view';
import { acknowledge, cancelOpenRuns, isLive, liveTaskAt, posts, runTasksIn } from './helpers/ops-incident';
import { pressCard } from './helpers/workflow-task';
import {
  SLACK_CONNECTOR, contextRow, conversationsOf, createdSlackChannelName, deliverRecordedTranscript, incidentRoomFor, integratedSecret, oktaSignInFrom,
  pagerDutyRest, s3Bytes, signInWithOkta, sleep, slackCopyOf, slackMessageAt, slackPlain, slackPrivateChannelNamed, slackSelf, startCallAsLead, topicFor,
  transcriptLinesIn, webhookSecretToken, zoomReaderFrom, zoomReaderToken, zoomRoute,
} from './helpers/integrated-edition';
import { DEFAULT_NOTICE_COPY } from '../../backend/lambda/src/lib/notice-copy';
import { opsDelegation, OPS_FIRST_LOOK_INTENT } from '../../demo/portable-assistants/ops-assistant-manifest';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const outage = require('../../backend/scripts/lib/network-outage.cjs') as { ALARM_NAME: string };

guardBackendErrors('an-outage-paged-in-pagerduty-is-run-to-its-review-across-slack-and-zoom');
guardConsoleErrors();

const RUN = process.env.INTEGRATED_OUTAGE_E2E === '1';
const PD_TOKEN = process.env.PAGERDUTY_API_TOKEN || '';
const PD_FROM = process.env.PAGERDUTY_FROM || '';
const PD_SERVICE = process.env.PAGERDUTY_SERVICE_ID || '';
const FIXTURE_MEETING = process.env.ZOOM_FIXTURE_MEETING_ID || '';
const FIXTURE_PHRASE = process.env.ZOOM_FIXTURE_TRANSCRIPT_PHRASE || '';
const INCIDENT_PREFIX = process.env.SLACK_INCIDENT_PREFIX || 'inc';
/** The most leaves Ops's first look declares (`opsDelegation`). */
const MAX_LEAVES = opsDelegation()[OPS_FIRST_LOOK_INTENT].maxLeaves;
const escaped = (s: string) => new RegExp(s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const wordsOf = (text: string, n = 6): string[] => (text.replace(/<!--[\s\S]*?-->/g, '').match(/[\p{L}\p{N}]{4,}/gu) ?? []).slice(0, n);

/** The fan-outs the coordinator recorded for one conversation since `since` (epoch ms), newest first: a short-lived table, read whole. */
function fanOutsIn(room: string, since: number): Array<Record<string, any>> {
  const [table] = physicalIdsInClassificationStacks({ type: 'AWS::DynamoDB::Table', logicalId: /^FanOutFanOutTable/ });
  if (!table) return [];
  const out = awsv(['dynamodb', 'scan', '--table-name', table, '--consistent-read']);
  return ((out?.Items ?? []) as Array<Record<string, any>>)
    .filter((i) => i.channelArn?.S === room && Number(i.createdAt?.N ?? 0) >= since)
    .sort((a, b) => Number(b.createdAt?.N ?? 0) - Number(a.createdAt?.N ?? 0));
}

test.describe.serial('an outage paged in PagerDuty is run to its review across Slack and Zoom', () => {
  let cast: ProviderSignIn | undefined;
  let reader: Awaited<ReturnType<typeof zoomReaderFrom>>;
  let slackToken = '';
  let token = '';
  let leadArn = '';
  let room = '';
  let incident = '';
  let pagedAt = 0;
  let firstLookMessageId = '';
  let meeting = '';

  test.beforeAll(async () => {
    test.skip(!RUN, 'INTEGRATED_OUTAGE_E2E=1 runs it, once the integrated edition is deployed whole on the owner\'s accounts');
    test.skip(!PD_TOKEN || !PD_FROM || !PD_SERVICE, 'PAGERDUTY_API_TOKEN, PAGERDUTY_FROM and PAGERDUTY_SERVICE_ID name the Checkout service and the run\'s own reader');
    test.skip(!FIXTURE_MEETING || !FIXTURE_PHRASE, 'ZOOM_FIXTURE_MEETING_ID and ZOOM_FIXTURE_TRANSCRIPT_PHRASE name the recorded meeting and a phrase said in it');
    const secret = await integratedSecret();
    cast = oktaSignInFrom('OKTA_CAST', secret.okta?.castMember);
    reader = zoomReaderFrom(secret.zoom);
    slackToken = process.env.SLACK_MEMBER_USER_TOKEN || secret.slack?.memberUserToken || '';
    test.skip(!cast, 'OKTA_CAST_USERNAME and OKTA_CAST_PASSWORD (or integratedEdition.okta.castMember) name the paged cast member');
    test.skip(!slackToken, 'SLACK_MEMBER_USER_TOKEN (or integratedEdition.slack.memberUserToken) is the paged cast member\'s Slack user token');
    test.skip(!reader, 'ZOOM_READER_ACCOUNT_ID, ZOOM_READER_CLIENT_ID and ZOOM_READER_CLIENT_SECRET (or integratedEdition.zoom) name the run\'s own Zoom reader app');
  });

  test.afterAll(async () => {
    test.setTimeout(240_000);
    // THE ALARM GOES BACK TO OK, the incident's runs are settled through the product's own cancel, and the run's PagerDuty incident ends.
    try { if (pagedAt) awsv(['cloudwatch', 'set-alarm-state', '--alarm-name', outage.ALARM_NAME, '--state-value', 'OK', '--state-reason', 'ae-e2e: the run ended']); } catch { /* left for reset */ }
    try {
      if (room && hasTestCredentials()) {
        const admin = await getAdminUser();
        await cancelOpenRuns(idTokenFor(admin.email, admin.password, (await getTestCredentials()).cognitoClientId), room);
      }
    } catch (err) { console.warn(`cleanup: the incident's runs were not cancelled: ${(err as Error).message.slice(0, 200)}`); }
    if (incident) await pagerDutyRest(PD_TOKEN, PD_FROM, 'PUT', `/incidents/${incident}`, { incident: { type: 'incident_reference', status: 'resolved' } }).catch(() => undefined);
  });

  test('1. the outage alarm pages PagerDuty, and the page opens the incident conversation with the paged lead', async ({ page }) => {
    test.setTimeout(600_000);
    const alarm = awsv(['cloudwatch', 'describe-alarms', '--alarm-names', outage.ALARM_NAME])?.MetricAlarms?.[0];
    expect(alarm, `the demo's outage alarm exists (npm run demo:outage -- setup --integrated)`).toBeTruthy();
    expect((alarm.AlarmActions ?? []).some((a: string) => a.startsWith('arn:aws:sns:')), 'the alarm notifies the topic PagerDuty\'s CloudWatch integration is subscribed to (npm run demo:outage -- setup --integrated)').toBe(true);
    const open = await pagerDutyRest(PD_TOKEN, PD_FROM, 'GET', `/incidents?service_ids[]=${PD_SERVICE}&statuses[]=triggered&statuses[]=acknowledged`);
    expect(open.incidents ?? [], 'no Checkout incident is open in PagerDuty; resolve it first, or the page folds into it').toEqual([]);

    const signedIn = await signInWithOkta(page, cast!);
    allowConsoleError(escaped(signedIn.oktaOrigin));
    expect(signedIn.status, JSON.stringify(signedIn.body).slice(0, 300)).toBe(200);
    leadArn = String(signedIn.body.userArn ?? '');
    await page.waitForSelector('.app-header', { timeout: 60_000 });
    token = await idTokenOf(page);
    expect(token, 'the app holds Okta\'s ID token').toBeTruthy();

    const before = new Set(conversationsOf(leadArn));
    awsv(['cloudwatch', 'set-alarm-state', '--alarm-name', outage.ALARM_NAME, '--state-value', 'OK', '--state-reason', 'ae-e2e: before the outage']);
    await sleep(5_000);
    pagedAt = Date.now();
    awsv(['cloudwatch', 'set-alarm-state', '--alarm-name', outage.ALARM_NAME, '--state-value', 'ALARM', '--state-reason', 'ae-e2e: the integrated outage']);
    declareWait('the alarm\'s action, PagerDuty\'s page and its EventBridge delivery', pagedAt + 300_000);
    ({ room, incident } = await incidentRoomFor(leadArn, before, pagedAt + 300_000));
    expect(room, 'the page opened an incident conversation with the paged lead in it').toBeTruthy();
    expect(incident, 'the conversation watches the PagerDuty incident').toBeTruthy();
    const pd = await pagerDutyRest(PD_TOKEN, PD_FROM, 'GET', `/incidents/${incident}`);
    expect(pd.incident?.service?.id, 'the incident is the Checkout service\'s').toBe(PD_SERVICE);
  });

  test('2. the lead starts the incident\'s call at once, and the zoom connector creates its meeting', async () => {
    test.setTimeout(900_000);
    expect(room).toBeTruthy();
    // AT ONCE: the call offer ends ten minutes after it is made, and the first look runs beside it.
    declareWait('the runbook reaching the call offer', Date.now() + 540_000);
    meeting = await startCallAsLead(token, room);
    expect(meeting, 'the conversation watches the meeting the zoom connector created').toBeTruthy();
  });

  test('3. Ops runs its fan-out first look: the record is COMPLETED and every leaf is recorded', async () => {
    test.setTimeout(480_000);
    expect(room).toBeTruthy();
    declareWait('the first look\'s fan-out and its collation', Date.now() + 420_000);
    let fanOut: Record<string, any> | undefined;
    for (let i = 0; i < 84; i += 1) {
      fanOut = fanOutsIn(room, pagedAt)[0];
      if (fanOut && ['COMPLETED', 'RECOVERED'].includes(String(fanOut.state?.S))) break;
      await sleep(5_000);
    }
    expect(fanOut, 'the first look fanned out: the coordinator recorded a fan-out for this conversation').toBeDefined();
    expect(fanOut!.state?.S, 'the fan-out record finished').toBe('COMPLETED');
    const fanOutId = String(fanOut!.fanOutId?.S ?? '');
    firstLookMessageId = String(fanOut!.placeholderMessageId?.S ?? '');
    const record = await turnAnalyticsRecord(firstLookMessageId, 120_000);
    expect(record, 'the first look has an analytics record').toBeDefined();
    expect(record!.channelArn).toBe(room);
    expect(String(record!.fanOutId ?? ''), 'the first look records its fan-out').toBe(fanOutId);
    const leaves = (record!.leaves ?? []) as Array<{ key: string; status: string }>;
    expect(leaves.length, 'one leaf per investigation').toBeGreaterThanOrEqual(1);
    expect(leaves.length, 'at most the leaves the version declares').toBeLessThanOrEqual(MAX_LEAVES);
    for (const leaf of leaves) expect(['completed', 'partial', 'failed']).toContain(leaf.status);
    const reply = messageRowsVisibleTo(room, leadArn).find((m) => m.messageId === firstLookMessageId);
    expect(reply?.content, 'the first look answered once, in its placeholder').toBeTruthy();
    const failed = leaves.filter((l) => l.status === 'failed').length;
    if (failed && failed < leaves.length) expect(reply!.content, 'a partial first look says how many parts did not finish').toMatch(new RegExp(`${failed} of ${leaves.length}`));
    if (failed && failed === leaves.length) expect(reply!.content).toContain(DEFAULT_NOTICE_COPY.fanOutNothingFinished);
  });

  test('4. the cast is told in Slack: the incident\'s own channel holds the first look, posted by an app', async () => {
    test.setTimeout(240_000);
    expect(firstLookMessageId).toBeTruthy();
    const { teamId } = await slackSelf(slackToken);
    const name = createdSlackChannelName(INCIDENT_PREFIX, room);
    let channel = '';
    for (let i = 0; i < 24 && !channel; i += 1) { channel = await slackPrivateChannelNamed(slackToken, name); if (!channel) await sleep(5_000); }
    expect(channel, `the platform created the incident's channel ${name}, and the cast member is in it`).toBeTruthy();
    expect(contextRow(room)?.surfaces ?? [], 'the conversation lists the channel among its surfaces').toContain(`${SLACK_CONNECTOR}#${teamId}#${channel}`);
    let copy = slackCopyOf(firstLookMessageId);
    for (let i = 0; i < 24 && !copy; i += 1) { await sleep(5_000); copy = slackCopyOf(firstLookMessageId); }
    expect(copy, 'the mirror recorded the first look\'s Slack copy').toBeTruthy();
    const { message, error } = await slackMessageAt(slackToken, copy!.channel || channel, copy!.ts);
    expect(error, 'the cast member reads the incident channel').toBeUndefined();
    expect(message?.bot_id ?? message?.app_id, 'the copy was posted by an app').toBeTruthy();
    const said = slackPlain(String(message?.text ?? '') + JSON.stringify(message?.blocks ?? []));
    const reply = messageRowsVisibleTo(room, leadArn).find((m) => m.messageId === firstLookMessageId);
    for (const word of wordsOf(reply?.content ?? '')) expect(said, `the copy carries the first look's words ("${word}")`).toContain(word);
  });

  test('5. the recorded transcript, delivered through the deployed Zoom route, is kept with the incident', async () => {
    test.setTimeout(300_000);
    expect(meeting, 'the meeting was created').toBeTruthy();
    const route = zoomRoute();
    expect(route, 'the Connectors stack declares the zoom route').toBeTruthy();
    const sent = await deliverRecordedTranscript({
      route: route!, secretToken: webhookSecretToken(route!), readerToken: await zoomReaderToken(reader!), accountId: reader!.accountId,
      fixtureMeetingId: FIXTURE_MEETING, meetingId: meeting, topic: topicFor(room),
    });
    expect(sent.status, 'the route answered Zoom at once').toBe(200);
    declareWait('the transcript\'s own step and its fetch from Zoom', Date.now() + 180_000);
    let lines = transcriptLinesIn(room, leadArn, meeting);
    for (let i = 0; i < 36 && !lines.length; i += 1) { await sleep(5_000); lines = transcriptLinesIn(room, leadArn, meeting); }
    expect(lines, 'the transcript is kept with the incident').toHaveLength(1);
  });

  test('6. the lead resolves, PagerDuty is resolved, the investigation completes, and the review is drafted from the transcript', async () => {
    test.setTimeout(900_000);
    const ownership = runTasksIn(room).find((t) => t.step === 'lead-task' && isLive(t));
    expect(ownership, 'the lead holds the incident\'s owner task').toBeTruthy();
    const resolvedAt = Date.now();
    const pressed = await pressCard(token, { channelArn: room, taskId: ownership!.taskId, state: 'open', choice: 'resolved' });
    expect(pressed.status, JSON.stringify(pressed.body).slice(0, 300)).toBe(200);
    if (pressed.body?.state === 'confirming_resolve') {
      const confirmed = await pressCard(token, { channelArn: room, taskId: ownership!.taskId, state: 'confirming_resolve', choice: 'resolved' });
      expect(confirmed.status, JSON.stringify(confirmed.body).slice(0, 300)).toBe(200);
    }
    // THE INTEGRATION RESOLVES PAGERDUTY after the lead's press (Phase 2).
    declareWait('the resolve\'s send to PagerDuty', Date.now() + 180_000);
    let status = '';
    for (let i = 0; i < 36 && status !== 'resolved'; i += 1) { await sleep(5_000); status = (await pagerDutyRest(PD_TOKEN, PD_FROM, 'GET', `/incidents/${incident}`)).incident?.status ?? ''; }
    expect(status, 'the PagerDuty incident is resolved as the integration').toBe('resolved');

    // THE INVESTIGATION COMPLETED, the review starts, drafted as a file of the conversation.
    const investigation = await liveTaskAt(room, 'investigation', { timeoutMs: 60_000 });
    expect(investigation, 'the investigation stays open after the resolve').toBeTruthy();
    expect((await acknowledge(token, investigation!)).status).toBe(200);
    declareWait('the review\'s draft', Date.now() + 300_000);
    const draftOf = () => posts(room, leadArn).find((m) => Date.parse(m.createdAt) > resolvedAt && typeof m.meta?.attachment?.fileKey === 'string'
      && !String(m.meta.attachment.fileKey).includes('/ae-transcriber-'));
    let draft = draftOf();
    for (let i = 0; i < 60 && !draft; i += 1) { await sleep(5_000); draft = draftOf(); }
    expect(draft, 'the review was drafted as a file of the incident').toBeTruthy();
    expect(await liveTaskAt(room, 'review', { timeoutMs: 120_000 }), 'the review is offered to the lead').toBeTruthy();
    expect(await turnAnalyticsRecord(draft!.messageId, 120_000), 'the review\'s turn is measured').toBeDefined();

    // THE REVIEW GETS THE TRANSCRIPT: the draft names what was said only in the recorded meeting.
    const route = zoomRoute();
    const file = s3Bytes(route!.bucket, String(draft!.meta.attachment.fileKey));
    expect(file, 'the review file is in the conversation\'s uploads').toBeTruthy();
    expect(new TextDecoder().decode(file!).toLowerCase(), 'the review draws on the Zoom transcript').toContain(FIXTURE_PHRASE.toLowerCase());
  });
});
