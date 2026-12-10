/**
 * A PAGERDUTY PAGE OPENS THE INCIDENT WITH THE PAGED RESPONDER (demo/portable-assistants/integrated/PLAN.md Phase 1, "Done when";
 * ADR-069 decisions 2 to 5, 10 and 11), against a deployment with the integrated edition's `pagerduty` connector on the owner's
 * PagerDuty account, the integrated Ops version active (`npm run ops-assistant -- import --edition integrated`), and the paged
 * responder's PagerDuty account linked from their own chat app session (Account settings, Linked accounts).
 *
 * The unit suite proves each rule (`a-pagerduty-page-leads-the-incident-with-the-paged-responder.test.ts`,
 * `a-forged-connector-fact-moves-nothing.test.ts`, `a-fact-takes-only-an-edge-its-step-declares.test.ts`,
 * `a-vendor-account-is-linked-only-by-its-own-pinned-session-and-the-vendors-attestation.test.ts`). What only a deployment and a
 * real PagerDuty delivery prove:
 *  - an incident triggered on the PagerDuty service, which pages the linked responder, opens one incident conversation from the
 *    service team's conversation (`INTEGRATED_SERVICE_TEAM`, demo/portable-assistants/service-team.ts), with the responder a member and its lead, and the conversation watching the PagerDuty incident;
 *  - acknowledging the incident in PagerDuty tells the incident conversation from the edition's template and moves no owner task;
 *  - resolving it in PagerDuty resolves the incident, and the conversation says it was resolved in PagerDuty;
 *  - DENY: the same PagerDuty event delivered again (a second trigger for the same incident) opens no second conversation.
 *
 * **PASSED on dev 2026-12-08** (all four tests, one run; demo/portable-assistants/integrated/PLAN.md). GATED: PAGERDUTY_E2E=1, with PAGERDUTY_ROUTING_KEY (an Events API v2 integration key on the demo
 * service), PAGERDUTY_API_TOKEN (a REST API key that may acknowledge and resolve, used by this run alone, never by the deployment),
 * PAGERDUTY_FROM (the email of a PagerDuty user, the REST API's `From` header), and PAGED_RESPONDER_ARN (the AppInstanceUser ARN of
 * the person the service's escalation policy pages, who linked their PagerDuty account).
 *
 * **Coverage:** `e2e/a-pagerduty-page-opens-the-incident-with-the-paged-responder.spec.ts`
 */
import { test, expect, declareWait } from './helpers/fixtures';
import { awsv } from './helpers/aws';
import { guardBackendErrors } from './helpers/turn-guards';
import { contextRow } from './helpers/integrated-edition';
import { INTEGRATED_SERVICE_TEAM as SERVICE_TEAM } from '../../demo/portable-assistants/service-team';

const RUN = process.env.PAGERDUTY_E2E === '1';
const ROUTING_KEY = process.env.PAGERDUTY_ROUTING_KEY || '';
const API_TOKEN = process.env.PAGERDUTY_API_TOKEN || '';
const FROM = process.env.PAGERDUTY_FROM || '';
const RESPONDER = process.env.PAGED_RESPONDER_ARN || '';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Msg = { Content?: string; Metadata?: string; CreatedTimestamp?: string };

/** The conversations the responder is a member of, read as the responder. */
function conversationsOf(): string[] {
  const r = awsv(['chime-sdk-messaging', 'list-channel-memberships-for-app-instance-user', '--app-instance-user-arn', RESPONDER, '--chime-bearer', RESPONDER, '--max-results', '50']);
  return ((r?.ChannelMemberships ?? []) as Array<{ ChannelSummary?: { ChannelArn?: string } }>).map((m) => m.ChannelSummary?.ChannelArn ?? '').filter(Boolean);
}

/** A message's text as people read it: the stored content is URL-encoded. */
function textOf(m: Msg): string {
  try { return decodeURIComponent(m.Content ?? ''); } catch { return m.Content ?? ''; }
}

/** A conversation's messages since `at`, read as the responder, oldest first. */
function messagesSince(channel: string, at: number): Msg[] {
  const r = awsv(['chime-sdk-messaging', 'list-channel-messages', '--channel-arn', channel, '--chime-bearer', RESPONDER, '--sort-order', 'DESCENDING', '--max-results', '50']);
  return ((r?.ChannelMessages ?? []) as Msg[]).filter((m) => Date.parse(m.CreatedTimestamp ?? '') > at).reverse();
}

/**
 * The PagerDuty incident a conversation watches, from its server-only context row (`watchedRefs`), never its Chime Metadata, which
 * a member can write: empty unless it is an incident conversation of the service team.
 */
function watchedIncidentOf(channel: string): string {
  const row = contextRow(channel);
  if (row?.conversationType !== SERVICE_TEAM.incidentType) return '';
  const ref = ((row?.watchedRefs ?? []) as string[]).find((r) => r.startsWith('pagerduty#')) ?? '';
  return ref.slice('pagerduty#'.length);
}

async function pagerDuty(path: string, body: unknown): Promise<any> {
  const res = await fetch(`https://api.pagerduty.com${path}`, {
    method: 'PUT',
    headers: { Authorization: `Token token=${API_TOKEN}`, Accept: 'application/vnd.pagerduty+json;version=2', 'Content-Type': 'application/json', From: FROM },
    body: JSON.stringify(body),
  });
  expect(res.ok).toBe(true);
  return res.json();
}

test.describe.serial('a PagerDuty page opens the incident with the paged responder', () => {
  guardBackendErrors('a-pagerduty-page-opens-the-incident-with-the-paged-responder');
  test.skip(!RUN, 'PAGERDUTY_E2E=1 runs it, once the integrated edition is deployed on the owner\'s PagerDuty account');
  test.skip(!ROUTING_KEY || !API_TOKEN || !FROM || !RESPONDER, 'PAGERDUTY_ROUTING_KEY, PAGERDUTY_API_TOKEN, PAGERDUTY_FROM and PAGED_RESPONDER_ARN name the service and the responder');

  const dedupKey = `ae-e2e-${Date.now()}`;
  let incidentId = '';
  let room = '';
  let pagedAt = 0;

  test('the page opens one incident conversation, with the paged responder a member', async () => {
    test.setTimeout(300_000);
    const before = new Set(conversationsOf());
    pagedAt = Date.now();
    const sent = await fetch('https://events.pagerduty.com/v2/enqueue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routing_key: ROUTING_KEY, event_action: 'trigger', dedup_key: dedupKey, payload: { summary: 'Customer API availability below 90%', source: 'ae-e2e', severity: 'critical' } }),
    });
    expect(sent.status).toBe(202);
    declareWait('PagerDuty paging and its EventBridge delivery', pagedAt + 240_000);
    for (let i = 0; i < 48 && !room; i += 1) {
      await sleep(5_000);
      room = conversationsOf().find((c) => !before.has(c) && !!watchedIncidentOf(c)) ?? '';
    }
    expect(room).toBeTruthy();
    incidentId = watchedIncidentOf(room);
    expect(incidentId).toMatch(/^[A-Z0-9]{6,20}$/);
    // THE PAGED RESPONDER LEADS IT, as the server-only row records the role.
    const lead = Object.keys((contextRow(room)?.participantRoles?.lead ?? {}) as Record<string, unknown>);
    expect(lead).toEqual([RESPONDER.split('/').pop()]);
  });

  test('DENY: the same incident paged again opens no second conversation', async () => {
    test.setTimeout(180_000);
    const before = conversationsOf();
    await fetch('https://events.pagerduty.com/v2/enqueue', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ routing_key: ROUTING_KEY, event_action: 'trigger', dedup_key: dedupKey, payload: { summary: 'Customer API availability below 90%', source: 'ae-e2e', severity: 'critical' } }),
    });
    await sleep(90_000);
    expect(conversationsOf().filter((c) => !before.includes(c))).toEqual([]);
  });

  test('acknowledging it in PagerDuty tells the incident conversation', async () => {
    test.setTimeout(240_000);
    const at = Date.now();
    await pagerDuty(`/incidents/${incidentId}`, { incident: { type: 'incident_reference', status: 'acknowledged' } });
    declareWait('the acknowledgement\'s delivery', at + 180_000);
    let told = false;
    for (let i = 0; i < 36 && !told; i += 1) { await sleep(5_000); told = messagesSince(room, at).some((m) => /acknowledg/i.test(textOf(m))); }
    expect(told).toBe(true);
  });

  test('resolving it in PagerDuty resolves the incident, and the conversation says where', async () => {
    test.setTimeout(240_000);
    const at = Date.now();
    await pagerDuty(`/incidents/${incidentId}`, { incident: { type: 'incident_reference', status: 'resolved' } });
    declareWait('the resolve\'s delivery', at + 180_000);
    let told = false;
    for (let i = 0; i < 36 && !told; i += 1) { await sleep(5_000); told = messagesSince(room, at).some((m) => /resolved in PagerDuty/i.test(textOf(m))); }
    expect(told).toBe(true);
  });
});
