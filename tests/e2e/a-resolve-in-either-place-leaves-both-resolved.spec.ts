/**
 * A RESOLVE IN EITHER PLACE LEAVES BOTH RESOLVED (demo/portable-assistants/integrated/PLAN.md Phase 2, "Done when"; ADR-069 decisions
 * 6, 7, 11 and 12), against a deployment with the integrated edition's `pagerduty` connector sending `resolve`, `acknowledge` and
 * `add_note` on the owner's PagerDuty account (its service secret stored, its `From` declared), the integrated Ops version active, and
 * the ops lead's PagerDuty account linked from their own chat app session.
 *
 * The unit and synth suites prove each rule (`every-incident-change-goes-back-to-pagerduty-once.test.ts`,
 * `an-unconfirmed-outbound-action-is-refused.test.ts`, `an-echo-of-the-platforms-own-send-moves-nothing.test.ts`,
 * `a-send-is-recorded-once-on-a-retry.test.ts`, `a-connector-sender-is-invoked-by-its-own-router-alone.test.ts`). What only a
 * deployment and real PagerDuty deliveries prove:
 *  - the lead's Resolve in AgentEchelon resolves the PagerDuty incident, as the integration;
 *  - DENY: PagerDuty's echo of that resolve moves nothing: the conversation is not told it was resolved in PagerDuty, and PagerDuty
 *    shows one resolve;
 *  - a resolve in PagerDuty resolves the incident in AgentEchelon, and nothing is sent back: PagerDuty shows one resolve.
 *
 * **UNPROVEN, awaiting deploy.** GATED: PAGERDUTY_OUT_E2E=1, with PAGERDUTY_ROUTING_KEY (an Events API v2 integration key on the demo
 * service, whose escalation policy pages the ops lead), and PAGERDUTY_API_TOKEN and PAGERDUTY_FROM (a REST API key and a user's email,
 * used by this run alone to read the incident and to resolve it in PagerDuty, never by the deployment).
 *
 * **Coverage:** `e2e/a-resolve-in-either-place-leaves-both-resolved.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';
import { getOpsLeadUser, getTestCredentials, missingUserReason } from './helpers/test-credentials';
import { idTokenFor, personArnOf } from './helpers/person';
import { isLive, posts, runTasksIn } from './helpers/ops-incident';
import { pressCard } from './helpers/workflow-task';

const RUN = process.env.PAGERDUTY_OUT_E2E === '1';
const ROUTING_KEY = process.env.PAGERDUTY_ROUTING_KEY || '';
const API_TOKEN = process.env.PAGERDUTY_API_TOKEN || '';
const FROM = process.env.PAGERDUTY_FROM || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function pd(method: 'GET' | 'PUT', path: string, body?: unknown): Promise<any> {
  const res = await fetch(`https://api.pagerduty.com${path}`, {
    method,
    headers: { Authorization: `Token token=${API_TOKEN}`, Accept: 'application/vnd.pagerduty+json;version=2', 'Content-Type': 'application/json', From: FROM },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  expect(res.ok, `${method} ${path}`).toBe(true);
  return res.json();
}

/** How many times PagerDuty's log shows the incident resolved. */
async function resolves(incident: string): Promise<number> {
  const log = await pd('GET', `/incidents/${incident}/log_entries?limit=100`);
  return ((log.log_entries ?? []) as Array<{ type?: string }>).filter((e) => e.type === 'resolve_log_entry').length;
}

test.describe.serial('a resolve in either place leaves both resolved', () => {
  guardBackendErrors('a-resolve-in-either-place-leaves-both-resolved');
  test.skip(!RUN, 'PAGERDUTY_OUT_E2E=1 runs it, once the integrated edition sends to the owner\'s PagerDuty account');
  test.skip(!ROUTING_KEY || !API_TOKEN || !FROM, 'PAGERDUTY_ROUTING_KEY, PAGERDUTY_API_TOKEN and PAGERDUTY_FROM name the service and a reader');

  let leadArn = '';
  let token = '';

  /** Page the service and wait for the incident conversation it opens: the room, and the PagerDuty incident it watches. */
  async function page(label: string): Promise<{ room: string; incident: string }> {
    const conversations = () => ((awsv(['chime-sdk-messaging', 'list-channel-memberships-for-app-instance-user', '--app-instance-user-arn', leadArn, '--chime-bearer', leadArn, '--max-results', '50'])?.ChannelMemberships ?? []) as Array<{ ChannelSummary?: { ChannelArn?: string } }>)
      .map((m) => m.ChannelSummary?.ChannelArn ?? '').filter(Boolean);
    const metadata = (c: string) => String(awsv(['chime-sdk-messaging', 'describe-channel', '--channel-arn', c, '--chime-bearer', leadArn])?.Channel?.Metadata ?? '');
    const before = new Set(conversations());
    const at = Date.now();
    const sent = await fetch('https://events.pagerduty.com/v2/enqueue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routing_key: ROUTING_KEY, event_action: 'trigger', dedup_key: `ae-e2e-${label}-${at}`, payload: { summary: 'Customer API availability below 90%', source: 'ae-e2e', severity: 'critical' } }),
    });
    expect(sent.status).toBe(202);
    declareWait('PagerDuty paging and its EventBridge delivery', at + 240_000);
    let room = '';
    for (let i = 0; i < 48 && !room; i += 1) { await sleep(5_000); room = conversations().find((c) => !before.has(c) && metadata(c).includes('pagerduty')) ?? ''; }
    expect(room).toBeTruthy();
    const incident = /"(Q[A-Z0-9]{5,20}|P[A-Z0-9]{5,20})"/.exec(metadata(room))?.[1] ?? '';
    expect(incident).toBeTruthy();
    return { room, incident };
  }

  test.beforeAll(async () => {
    const lead = await getOpsLeadUser();
    test.skip(!lead, missingUserReason('opsLeadUser'));
    leadArn = await personArnOf(lead!);
    token = idTokenFor(lead!.email, lead!.password, (await getTestCredentials()).cognitoClientId);
  });

  test('the lead\'s Resolve in AgentEchelon resolves the PagerDuty incident, and its echo moves nothing', async () => {
    test.setTimeout(600_000);
    const { room, incident } = await page('ae');
    const owner = runTasksIn(room).find((t) => t.step === 'lead-task' && isLive(t));
    expect(owner, 'the paged lead holds the owner task').toBeTruthy();
    const at = Date.now();
    const pressed = await pressCard(token, { channelArn: room, taskId: owner!.taskId, state: 'open', choice: 'resolved' });
    expect(pressed.status, JSON.stringify(pressed.body).slice(0, 300)).toBe(200);
    if (pressed.body?.state === 'confirming_resolve') {
      expect((await pressCard(token, { channelArn: room, taskId: owner!.taskId, state: 'confirming_resolve', choice: 'resolved' })).status).toBe(200);
    }
    declareWait('the resolve\'s send and PagerDuty\'s echo', at + 180_000);
    let status = '';
    for (let i = 0; i < 36 && status !== 'resolved'; i += 1) { await sleep(5_000); status = (await pd('GET', `/incidents/${incident}`)).incident?.status ?? ''; }
    expect(status).toBe('resolved');
    // DENY: the echo is recorded against the send and moves nothing; the room is never told it was resolved in PagerDuty.
    await sleep(90_000);
    expect(posts(room, leadArn).some((m) => /resolved in PagerDuty/i.test(m.text))).toBe(false);
    expect(await resolves(incident)).toBe(1);
  });

  test('a resolve in PagerDuty resolves the incident in AgentEchelon, and nothing is sent back', async () => {
    test.setTimeout(600_000);
    const { room, incident } = await page('pd');
    const at = Date.now();
    await pd('PUT', `/incidents/${incident}`, { incident: { type: 'incident_reference', status: 'resolved' } });
    declareWait('the resolve\'s delivery', at + 180_000);
    let told = false;
    for (let i = 0; i < 36 && !told; i += 1) { await sleep(5_000); told = posts(room, leadArn).some((m) => /resolved in PagerDuty/i.test(m.text)); }
    expect(told).toBe(true);
    const owner = runTasksIn(room).find((t) => t.step === 'lead-task');
    expect(owner && isLive(owner), 'the owner task left open').toBe(false);
    // DENY: the router found no person's press on the owner task, so the run's resolve step sent nothing back.
    await sleep(60_000);
    expect(await resolves(incident)).toBe(1);
  });
});
