/**
 * THE INTEGRATED EDITION'S VENDORS, AS ITS E2E SPECS REACH THEM (demo/portable-assistants/integrated; SPEC-CONNECTORS): Okta's
 * hosted sign-in page, Slack's Web API with a person's own user token, Zoom's REST API with a reader app of the run's own, the
 * deployed Zoom ingress route, and the PagerDuty Events API. Each call goes to the vendor's documented public endpoint; nothing
 * here reaches a vendor through the deployment's own credentials, which only the deployment's functions hold.
 *
 * WHAT IS READ BACK FROM THE DEPLOYMENT is read where the platform keeps it: a conversation's row and its watches in the
 * channel-context table, a message's surface copy in the same table (`surface-ref#<connector>#<message id>`), and the Zoom
 * route's own configuration on its function (`ZOOM_INGRESS`), so a spec names no table, bucket or secret by hand.
 *
 * EVERY VALUE A HUMAN SUPPLIES has an environment variable, which wins, and a field in the test secret's `integratedEdition`
 * block (`test-credentials.ts`). A value that is absent is '' or undefined here, and the spec that needs it skips naming it.
 */
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { expect, type Page } from '@playwright/test';
import { awsv, awsvText } from './aws';
import { SSM_ROOT, physicalIdsIn, stackName } from './stack-prefix';
import { unmarshalItem } from './task-backend';
import { liveTaskAt, press, ssmValue } from './ops-incident';
import { messageRowsVisibleTo, type VisibleMessage } from './third-party-view';
import { fillSecret } from './unrecorded-secret';
import { getTestCredentials, type IntegratedEditionSecret, type ProviderSignIn } from './test-credentials';
import { v0Signature } from '../../../backend/lambda/src/lib/connectors/v0-signature';
import { zoomMeetingTopic } from '../../../backend/lambda/src/lib/connectors/zoom-topic';
import { ZOOM_API_ORIGIN, zoomAccessTokenOf, zoomTokenRequest } from '../../../backend/lambda/src/lib/connectors/outbound';
import { slackChannelWatchKey } from '../../../backend/lambda/src/lib/connectors/slack-keys';
import { createdChannelName } from '../../../backend/lambda/src/lib/client-surface/surface';
import { MEETING_OFFER_START, refWatchKey } from '../../../backend/lambda/src/lib/event-workflow';
import { relayFileKey } from '../../../backend/lambda/src/lib/relay-file-read';
import { teamRoomChannelId } from '../../../backend/lambda/src/lib/event-triggers';
import { INTEGRATED_SERVICE_TEAM as SERVICE_TEAM } from '../../../demo/portable-assistants/service-team';

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The classification every integrated connector serves (`connectors.example.json`, `SERVICE_TEAM.classification`). */
export const INTEGRATED_CLASSIFICATION = SERVICE_TEAM.classification;
/** The connector ids the edition declares (`connectors.example.json`); a deployment that renamed one says so here. */
export const SLACK_CONNECTOR = process.env.SLACK_CONNECTOR_ID || 'slack';
export const ZOOM_CONNECTOR = process.env.ZOOM_CONNECTOR_ID || 'zoom';

// ── THE HUMAN-SUPPLIED VALUES ─────────────────────────────────────────────────────────────────────────

/** The test secret's `integratedEdition` block, or an empty one where the secret cannot be read or carries none. */
export async function integratedSecret(): Promise<IntegratedEditionSecret> {
  try { return (await getTestCredentials()).integratedEdition ?? {}; } catch { return {}; }
}

/** A person's Okta sign-in, from `<prefix>_USERNAME` and `<prefix>_PASSWORD`, or the secret's entry; undefined where either half is absent. */
export function oktaSignInFrom(prefix: string, fromSecret: ProviderSignIn | undefined): ProviderSignIn | undefined {
  const username = process.env[`${prefix}_USERNAME`] || fromSecret?.username || '';
  const password = process.env[`${prefix}_PASSWORD`] || fromSecret?.password || '';
  return username && password ? { username, password } : undefined;
}

/** The run's own Zoom reader app, from ZOOM_READER_ACCOUNT_ID, ZOOM_READER_CLIENT_ID and ZOOM_READER_CLIENT_SECRET, or the secret's. */
export function zoomReaderFrom(fromSecret: IntegratedEditionSecret['zoom']): IntegratedEditionSecret['zoom'] | undefined {
  const accountId = process.env.ZOOM_READER_ACCOUNT_ID || fromSecret?.accountId || '';
  const clientId = process.env.ZOOM_READER_CLIENT_ID || fromSecret?.clientId || '';
  const clientSecret = process.env.ZOOM_READER_CLIENT_SECRET || fromSecret?.clientSecret || '';
  return accountId && clientId && clientSecret ? { accountId, clientId, clientSecret } : undefined;
}

// ── THE DEPLOYMENT'S OWN RECORD ───────────────────────────────────────────────────────────────────────

/** The channel-context table, by the name the deployment publishes. */
export function contextTable(): string {
  const table = ssmValue(`${SSM_ROOT}/shared/tables/channel-context-name`);
  expect(table, 'no channel-context table is published').toBeTruthy();
  return table;
}

/** One row of the channel-context table by its key, read consistently, or undefined. */
export function contextRow(key: string): Record<string, any> | undefined {
  const r = awsv(['dynamodb', 'get-item', '--table-name', contextTable(), '--key', JSON.stringify({ channelArn: { S: key } }), '--consistent-read']);
  return r?.Item ? unmarshalItem(r.Item) : undefined;
}

/** The service team's standing conversation (`integrated-checkout-team`), in the app instance a person's ARN names. */
export function teamConversationOf(personArn: string): string {
  const instance = personArn.replace(/\/(channel|user|bot)\/.*$/, '');
  return `${instance}/channel/${teamRoomChannelId(SERVICE_TEAM.teamType, INTEGRATED_CLASSIFICATION)}`;
}

/** The conversations a person is a member of, read as that person. */
export function conversationsOf(personArn: string): string[] {
  const out: string[] = [];
  let next = '';
  for (let page = 0; page < 20; page += 1) {
    const r = awsv(['chime-sdk-messaging', 'list-channel-memberships-for-app-instance-user', '--app-instance-user-arn', personArn, '--chime-bearer', personArn, '--max-results', '50', ...(next ? ['--next-token', next] : [])]);
    for (const m of (r?.ChannelMemberships ?? []) as Array<{ ChannelSummary?: { ChannelArn?: string } }>) if (m.ChannelSummary?.ChannelArn) out.push(m.ChannelSummary.ChannelArn);
    next = String(r?.NextToken || '');
    if (!next) break;
  }
  return out;
}

/** A conversation's own Metadata, read as a member: its type and the record it watches. */
export function metadataOf(channelArn: string, asArn: string): Record<string, unknown> {
  const r = awsv(['chime-sdk-messaging', 'describe-channel', '--channel-arn', channelArn, '--chime-bearer', asArn]);
  try { return JSON.parse(r?.Channel?.Metadata ?? '{}'); } catch { return {}; }
}

/** A conversation's display name, read as a member. */
export function conversationName(channelArn: string, asArn: string): string {
  return String(awsv(['chime-sdk-messaging', 'describe-channel', '--channel-arn', channelArn, '--chime-bearer', asArn])?.Channel?.Name ?? '');
}

/** Whether a person is a member of a conversation now, read as that person. */
export function isMemberOf(channelArn: string, personArn: string): boolean {
  return conversationsOf(personArn).includes(channelArn);
}

// ── PAGERDUTY ─────────────────────────────────────────────────────────────────────────────────────────

/** Trigger (or re-trigger) an incident on the service a routing key names, through PagerDuty's Events API v2. */
export async function pagerDutyTrigger(routingKey: string, dedupKey: string): Promise<void> {
  const sent = await fetch('https://events.pagerduty.com/v2/enqueue', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ routing_key: routingKey, event_action: 'trigger', dedup_key: dedupKey, payload: { summary: 'Checkout availability below 90%', source: 'ae-e2e', severity: 'critical' } }),
  });
  expect(sent.status, 'PagerDuty accepted the event').toBe(202);
}

/** A call on PagerDuty's REST API v2 with the run's own key (never the deployment's), answered as JSON. */
export async function pagerDutyRest(token: string, from: string, method: 'GET' | 'PUT', route: string, body?: unknown): Promise<any> {
  const res = await fetch(`https://api.pagerduty.com${route}`, {
    method,
    headers: { Authorization: `Token token=${token}`, Accept: 'application/vnd.pagerduty+json;version=2', 'Content-Type': 'application/json', From: from },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect(res.ok, `PagerDuty ${method} ${route}`).toBe(true);
  return res.json();
}

/**
 * THE INCIDENT CONVERSATION A PAGE OPENED for a person: a conversation they joined after `before` whose own Metadata names the
 * PagerDuty record it watches, and that incident's id. Polled until `untilMs`; '' for either where none opened.
 */
export async function incidentRoomFor(personArn: string, before: Set<string>, untilMs: number): Promise<{ room: string; incident: string }> {
  let room = '';
  while (!room && Date.now() < untilMs) {
    await sleep(5_000);
    room = conversationsOf(personArn).find((c) => !before.has(c) && JSON.stringify(metadataOf(c, personArn)).includes('pagerduty')) ?? '';
  }
  const incident = room ? /"(Q[A-Z0-9]{5,20}|P[A-Z0-9]{5,20})"/.exec(JSON.stringify(metadataOf(room, personArn)))?.[1] ?? '' : '';
  return { room, incident };
}

// ── OKTA ──────────────────────────────────────────────────────────────────────────────────────────────

/**
 * SIGN IN THROUGH OKTA'S OWN HOSTED PAGE, from the chat app's sign-in button (IDENTITY-PROVIDER-GUIDE, "Step 4: A person signs in"),
 * and answer the credential exchange the app then makes with Okta's ID token. The page is Okta's, driven as a person drives it:
 * the identifier, then the password where the Identity Engine asks for it on a second page (the Classic Engine asks for both on
 * one). The person's sign-in policy must ask for the password alone: a second factor stops the run here, as it would stop a person.
 *
 * The password is filled as a stand-in that is swapped only on the request to Okta's own origin (`fillSecret`), so it is in no
 * trace. Returns the exchange's answer as the service gave it, and Okta's origin.
 */
export async function signInWithOkta(page: Page, person: ProviderSignIn, buttonName = process.env.OKTA_BUTTON_NAME || 'Sign in with Okta'): Promise<{ status: number; body: any; oktaOrigin: string }> {
  await page.goto('/');
  const appHost = new URL(page.url()).host;
  const exchanged = page.waitForResponse((r) => r.url().includes('/exchange-credentials') && r.request().method() === 'POST', { timeout: 180_000 });
  await page.getByRole('button', { name: buttonName }).click();
  await page.waitForURL((u) => u.host !== appHost, { timeout: 60_000 });
  const oktaOrigin = new URL(page.url()).origin;
  const submit = () => page.locator('input[type="submit"], button[type="submit"]').first().click();
  const identifier = page.locator('input[name="identifier"], input[name="username"], #okta-signin-username').first();
  await identifier.waitFor({ state: 'visible', timeout: 60_000 });
  await identifier.fill(person.username);
  const password = page.locator('input[name="credentials.passcode"], input[name="password"], #okta-signin-password').first();
  if (!(await password.isVisible().catch(() => false))) {
    await submit();
    await password.waitFor({ state: 'visible', timeout: 60_000 });
  }
  await fillSecret(password, person.password, { endpoint: new RegExp(`^${oktaOrigin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/`) });
  await submit();
  const res = await exchanged;
  const body = await res.json().catch(() => ({}));
  return { status: res.status(), body, oktaOrigin };
}

/**
 * THE CLASSIFICATION A CREDENTIAL EXCHANGE VENDED, read from its answer's wire field, which keeps the name the chat app reads while
 * its value is the caller's classification (`credential-exchange.ts`).
 */
export function vendedClassification(body: unknown): string {
  const { tier: classification }: { tier?: string } = (body ?? {}) as never;
  return classification ?? '';
}

// ── SLACK ─────────────────────────────────────────────────────────────────────────────────────────────

/** A Slack Web API method, called as the person a user token names (form-encoded, the token as a bearer). Slack's `ok` is the caller's to read. */
export async function slackApi(token: string, method: string, params: Record<string, string | number | boolean> = {}): Promise<any> {
  const res = await fetch(`https://slack.com/api/${method}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8' },
    body: new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString(),
  });
  expect(res.status, `Slack ${method} answered`).toBe(200);
  return res.json();
}

/** The Slack user a token names, and their workspace (`auth.test`). */
export async function slackSelf(token: string): Promise<{ userId: string; teamId: string }> {
  const me = await slackApi(token, 'auth.test');
  expect(me.ok, `auth.test: ${me.error}`).toBe(true);
  return { userId: String(me.user_id), teamId: String(me.team_id) };
}

/** The one Slack message at `ts` in a channel, read as the token's person, or undefined; Slack's error where the read is refused. */
export async function slackMessageAt(token: string, channel: string, ts: string): Promise<{ message?: Record<string, any>; error?: string }> {
  const r = await slackApi(token, 'conversations.history', { channel, latest: ts, inclusive: true, limit: 1 });
  if (!r.ok) return { error: String(r.error) };
  const message = ((r.messages ?? []) as Array<Record<string, any>>).find((m) => m.ts === ts);
  return { message };
}

/** The members of a Slack channel, as the token's person reads them; Slack's error where the read is refused. */
export async function slackMembers(token: string, channel: string): Promise<{ members: string[]; error?: string }> {
  const r = await slackApi(token, 'conversations.members', { channel, limit: 200 });
  return r.ok ? { members: (r.members ?? []) as string[] } : { members: [], error: String(r.error) };
}

/** The private channel the token's person sees by name (`conversations.list`, every page), or ''. */
export async function slackPrivateChannelNamed(token: string, name: string): Promise<string> {
  let cursor = '';
  for (let page = 0; page < 20; page += 1) {
    const r = await slackApi(token, 'conversations.list', { types: 'private_channel', exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) });
    expect(r.ok, `conversations.list: ${r.error}`).toBe(true);
    const hit = ((r.channels ?? []) as Array<{ id: string; name: string }>).find((c) => c.name === name);
    if (hit) return hit.id;
    cursor = String(r.response_metadata?.next_cursor || '');
    if (!cursor) break;
  }
  return '';
}

/** The private channel the platform created for a conversation bound with `create: { prefix }`: its name, from the conversation's id alone. */
export const createdSlackChannelName = (prefix: string, channelArn: string): string => createdChannelName(prefix, channelArn);

/** The conversation a Slack channel is bound to, through the channel's own watch (`watch#slack#...`), or ''. */
export function conversationBoundTo(teamId: string, channelId: string): string {
  const row = contextRow(slackChannelWatchKey(INTEGRATED_CLASSIFICATION, SLACK_CONNECTOR, teamId, channelId));
  return row?.classification === INTEGRATED_CLASSIFICATION && typeof row.room === 'string' ? row.room : '';
}

/** The Slack copy the mirror recorded for one conversation message (`surface-ref#<connector>#<message id>`): its `ts`, and its channel where it is not the bound one. */
export function slackCopyOf(messageId: string): { ts: string; channel: string } | undefined {
  const row = contextRow(`surface-ref#${SLACK_CONNECTOR}#${messageId}`);
  return row?.messageRef ? { ts: String(row.messageRef), channel: String(row.channel ?? '') } : undefined;
}

/** Slack's text as a reader sees it: Slack's three escapes undone. */
export const slackPlain = (text: string): string => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// ── ZOOM ──────────────────────────────────────────────────────────────────────────────────────────────

/** An access token for the run's own Zoom reader app, from Zoom's one token endpoint (`zoomTokenRequest`, the sender's own shape). */
export async function zoomReaderToken(reader: NonNullable<IntegratedEditionSecret['zoom']>): Promise<string> {
  const ask = zoomTokenRequest(JSON.stringify(reader));
  expect(ask, 'the Zoom reader app\'s credentials are of the Server-to-Server OAuth shape').toBeTruthy();
  const res = await fetch(ask!.url, ask!.init);
  expect(res.ok, `Zoom's token endpoint answered ${res.status}`).toBe(true);
  const token = zoomAccessTokenOf(await res.json());
  expect(token, 'Zoom answered an access token').toBeTruthy();
  return token!;
}

/** A GET on Zoom's REST API as the reader app. */
export async function zoomGet(token: string, route: string): Promise<any> {
  const res = await fetch(`${ZOOM_API_ORIGIN}/v2${route}`, { headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' } });
  expect(res.ok, `Zoom GET ${route} answered ${res.status}`).toBe(true);
  return res.json();
}

/** The meeting a conversation watches at the zoom connector (`<connector>#<meeting>` in its row's `watchedRefs`), or ''. */
export function watchedMeetingOf(room: string): string {
  const kind = `${ZOOM_CONNECTOR}#`;
  const ref = ((contextRow(room)?.watchedRefs ?? []) as string[]).find((r) => r.startsWith(kind));
  return ref ? ref.slice(kind.length) : '';
}

/** The conversation a meeting's watch names (`watch#ref#<classification>#<connector>#<meeting>`), or ''. */
export function roomWatchingMeeting(meetingId: string): string {
  const row = contextRow(refWatchKey(INTEGRATED_CLASSIFICATION, ZOOM_CONNECTOR, meetingId));
  return row?.classification === INTEGRATED_CLASSIFICATION && typeof row.room === 'string' ? row.room : '';
}

/** The topic a meeting created for a conversation carries: the sender's own token, recomputed (`zoomMeetingTopic`). */
export const topicFor = (room: string): string => zoomMeetingTopic(ZOOM_CONNECTOR, room.split('/channel/')[1] ?? '');

/** The deployed Zoom route: its URL, the accounts it declares, its webhook secret's name and the attachments bucket its relay keeps files in. */
export interface ZoomRoute { url: string; accountIds: string[]; webhookSecret: string; bucket: string }

/** The Zoom route as deployed: the Connectors stack's `IngressApiUrl` output and the route function's own `ZOOM_INGRESS`. */
export function zoomRoute(): ZoomRoute | undefined {
  const stack = stackName('Connectors');
  const outputs = (awsv(['cloudformation', 'describe-stacks', '--stack-name', stack])?.Stacks?.[0]?.Outputs ?? []) as Array<{ OutputKey?: string; OutputValue?: string }>;
  const base = (outputs.find((o) => o.OutputKey === 'IngressApiUrl')?.OutputValue ?? '').replace(/\/$/, '');
  for (const fn of physicalIdsIn([stack], { type: 'AWS::Lambda::Function', logicalId: /^ZoomIngress/ })) {
    const raw = awsv(['lambda', 'get-function-configuration', '--function-name', fn])?.Environment?.Variables?.ZOOM_INGRESS;
    let c: any;
    try { c = JSON.parse(String(raw ?? '')); } catch { continue; }
    if (c?.connectorId !== ZOOM_CONNECTOR) continue;
    const bucket = String(c.relay?.attachmentsBucketArn ?? '').replace(/^arn:aws[a-z-]*:s3:::/, '');
    return base ? { url: `${base}/zoom/${c.connectorId}/events`, accountIds: c.accountIds ?? [], webhookSecret: String(c.webhookSecret ?? ''), bucket } : undefined;
  }
  return undefined;
}

/** The route's webhook secret token, read by name from Secrets Manager with the run's own AWS principal. */
export function webhookSecretToken(route: ZoomRoute): string {
  return awsvText(['secretsmanager', 'get-secret-value', '--secret-id', route.webhookSecret, '--query', 'SecretString', '--output', 'text'], { quiet: true }).trim();
}

/** One signed delivery: the raw body and Zoom's two headers over it (`x-zm-signature`, `v0` HMAC-SHA256 of `v0:<timestamp>:<body>`). */
export interface ZoomDelivery { raw: string; headers: Record<string, string> }

export function signedZoomDelivery(secretToken: string, body: unknown): ZoomDelivery {
  const raw = JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return { raw, headers: { 'Content-Type': 'application/json', 'x-zm-request-timestamp': timestamp, 'x-zm-signature': v0Signature(secretToken, timestamp, raw) } };
}

/** POST a delivery to the deployed route, as Zoom posts it; the route's status. */
export async function deliverToZoomRoute(route: ZoomRoute, d: ZoomDelivery): Promise<number> {
  const res = await fetch(route.url, { method: 'POST', headers: d.headers, body: d.raw });
  return res.status;
}

/**
 * THE RECORDED TRANSCRIPT, AS ZOOM SERVES IT: the one `TRANSCRIPT` file of a meeting this account recorded once to the cloud with its
 * audio transcript on (`ZOOM_FIXTURE_MEETING_ID`), listed with the reader app (`GET /meetings/{id}/recordings`). Its download URL is
 * Zoom's own, so the relay fetches it from Zoom exactly as it fetches a new meeting's.
 */
export async function recordedTranscript(token: string, meetingId: string): Promise<{ downloadUrl: string; bytes: Uint8Array }> {
  const listed = await zoomGet(token, `/meetings/${encodeURIComponent(meetingId)}/recordings`);
  const file = ((listed.recording_files ?? []) as Array<{ file_type?: string; download_url?: string }>).find((f) => f.file_type === 'TRANSCRIPT');
  expect(file?.download_url, `meeting ${meetingId} has a cloud recording with its audio transcript`).toBeTruthy();
  const res = await fetch(file!.download_url!, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.ok, `Zoom served the transcript (${res.status})`).toBe(true);
  return { downloadUrl: file!.download_url!, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/**
 * THE `recording.transcript_completed` FIXTURE (`fixtures/zoom-recording-transcript-completed.json`, the event's documented shape),
 * addressed to one meeting: the account the route declares, the meeting the platform created and its topic, the recorded transcript's
 * Zoom download URL, and a token Zoom accepts for it (the reader app's: Zoom's download URLs take an OAuth access token as a bearer).
 */
export function transcriptEvent(a: { accountId: string; meetingId: string; topic: string; downloadUrl: string; downloadToken: string }): Record<string, any> {
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'zoom-recording-transcript-completed.json'), 'utf8'));
  fixture.event_ts = Date.now();
  fixture.download_token = a.downloadToken;
  fixture.payload.account_id = a.accountId;
  fixture.payload.object.account_id = a.accountId;
  fixture.payload.object.id = Number(a.meetingId);
  fixture.payload.object.topic = a.topic;
  for (const f of fixture.payload.object.recording_files) f.download_url = a.downloadUrl;
  return fixture;
}

/** An S3 object's bytes, read with the run's own AWS principal; undefined where it is not there. */
export function s3Bytes(bucket: string, key: string): Uint8Array | undefined {
  const out = path.join(os.tmpdir(), `ae-e2e-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    awsv(['s3api', 'get-object', '--bucket', bucket, '--key', key, out], { quiet: true });
    return new Uint8Array(fs.readFileSync(out));
  } catch {
    return undefined;
  } finally {
    try { fs.unlinkSync(out); } catch { /* never written */ }
  }
}

export const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** The one key the latest Zoom transcript of a conversation is kept at, which the review step reads (`relayFile: 'zoom-transcript'`). */
export const latestTranscriptKey = (room: string): string => relayFileKey(INTEGRATED_CLASSIFICATION, room.split('/channel/')[1] ?? '', 'zoom-transcript') ?? '';

// ── THE INCIDENT'S CALL ───────────────────────────────────────────────────────────────────────────────

/**
 * THE LEAD STARTS THE CALL: the incident's call offer (`offer-call`, a `meeting_offer` card the lead holds) pressed **Start** as the
 * lead, as the card's button does, and the meeting the zoom connector's sender created for the conversation, read from the
 * conversation's own watched keys once it is there. '' where no meeting is watched by `timeoutMs`.
 */
export async function startCallAsLead(token: string, room: string, timeoutMs = 120_000): Promise<string> {
  const offer = await liveTaskAt(room, 'offer-call', { timeoutMs: 420_000 });
  expect(offer, 'the lead is offered the incident\'s call').toBeTruthy();
  const started = await press(token, offer!, MEETING_OFFER_START, offer!.taskState || 'offered');
  expect(started.status, JSON.stringify(started.body).slice(0, 300)).toBe(200);
  const until = Date.now() + timeoutMs;
  let meeting = watchedMeetingOf(room);
  while (!meeting && Date.now() < until) { await sleep(5_000); meeting = watchedMeetingOf(room); }
  return meeting;
}

/** A relayed transcript line in a conversation: the relay's message carrying the transcript file it kept for `meetingId`. */
export function transcriptLinesIn(room: string, asArn: string, meetingId: string): Array<VisibleMessage & { fileKey: string }> {
  return messageRowsVisibleTo(room, asArn).flatMap((m) => {
    let meta: Record<string, any> = {};
    try { meta = JSON.parse(m.metadata || '{}'); } catch { /* not a relayed file */ }
    const fileKey = String(meta?.attachment?.fileKey ?? '');
    return fileKey.includes(`/zoom-transcript-${meetingId}-`) ? [{ ...m, fileKey }] : [];
  });
}

/**
 * THE RECORDED TRANSCRIPT, DELIVERED AS ZOOM DELIVERS IT: the fixture event addressed to the meeting the platform created, signed with
 * the route's own webhook secret token and posted to the deployed Zoom route, the same path, checks and relay Zoom's own delivery
 * takes. Returns the route's answer, the signed delivery (to replay it) and the transcript's bytes as Zoom serves them.
 */
export async function deliverRecordedTranscript(a: {
  route: ZoomRoute; secretToken: string; readerToken: string; accountId: string; fixtureMeetingId: string; meetingId: string; topic: string;
}): Promise<{ status: number; delivery: ZoomDelivery; bytes: Uint8Array }> {
  const { downloadUrl, bytes } = await recordedTranscript(a.readerToken, a.fixtureMeetingId);
  const event = transcriptEvent({ accountId: a.accountId, meetingId: a.meetingId, topic: a.topic, downloadUrl, downloadToken: a.readerToken });
  const delivery = signedZoomDelivery(a.secretToken, event);
  return { status: await deliverToZoomRoute(a.route, delivery), delivery, bytes };
}
