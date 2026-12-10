/**
 * WHAT AN OPTIONAL CHANNEL DELIVERED, AND WHAT CAME BACK ON IT (SPEC-ADMIN-CONSOLE FR61).
 *
 * Email and SMS are optional: email where the deployment declares `notifications`, SMS where it declares a `twilio`
 * connector. The console's Channels section shows a view for each channel the deployment carries and none for one it
 * does not, and this is what each view reads: outbound reached, skipped and failed, and inbound replies by outcome.
 *
 * ── WHY CLOUDWATCH ──────────────────────────────────────────────────────────────────────────────────
 *
 * Because that is where these facts already are, and nowhere else. The notification bridge counts each fan-out's
 * outcome (`recordNotificationOutcome`, `recordTextOutcome`), and the reply paths count each inbound outcome
 * (`countReplyOutcome`, `countTextReply`); the email failure alarm watches the same series. The archive records the
 * MESSAGE a notification carried, not whom it reached, so a second count kept elsewhere would only be a second answer that
 * can disagree with the alarm (tenet D7). Like the queue panel, this reads outside the VPC, which has no CloudWatch route.
 *
 * ── NULL IS NOT ZERO ────────────────────────────────────────────────────────────────────────────────
 *
 * A series with no datapoints in the window was never emitted, because a zero is never emitted. The console says
 * "none in this range" for it rather than inventing a count.
 *
 * Rows carry a KEY and a value, never a sentence: the console names each in the reader's language (tenet P5).
 */

import type { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch';
import { requireAdmin } from '../lib/auth.js';
import { responder, originsFrom, requestOrigin, DEV_ORIGIN } from '../lib/http-response.js';
import { loadProfileRegistry } from '../../../lib/profile-registry';
import { metricWindowOf } from './queue-health.js';
import type { ReplyRefusal } from '../lib/reply-tokens.js';
import type { RelayMembership } from '../lib/relayed-message.js';

export const CHANNELS = ['email', 'sms'] as const;
export type Channel = (typeof CHANNELS)[number];

/** One row: what it counts, and the window's sum, or null where nothing was emitted. */
export interface ChannelHealthRow {
  key: string;
  value: number | null;
}

/** Every reason an email reply is refused, each counted as `Refused_<reason>` (`email-reply.ts`). */
type EmailReplyRefusal = ReplyRefusal | Exclude<RelayMembership, 'member'>;
/** Keyed by the reason type, so a reason added to either type and not listed here fails to compile. */
const EMAIL_REPLY_REFUSAL_SET: Record<EmailReplyRefusal, true> = {
  virus: true, spam: true, 'no-token': true, 'token-unknown': true, 'token-expired': true, dmarc: true,
  'person-not-reachable': true, 'from-not-the-person': true, 'classification-unreadable': true, 'not-cleared': true,
  'clearance-unresolved': true, empty: true, 'not-a-member': true, 'relay-absent': true,
};
/**
 * THE REFUSAL SERIES, NAMED, NOT LISTED: ListMetrics finds only a series with a datapoint in the last two weeks, so a window older
 * than that would read none. Each reason's series is read by its own name over any window.
 */
export const EMAIL_REPLY_REFUSALS: readonly EmailReplyRefusal[] = Object.keys(EMAIL_REPLY_REFUSAL_SET) as EmailReplyRefusal[];

/** Each row and the series it sums. A row may sum more than one series (a refusal is counted under its reason). */
type Series = { namespace: string; metric: string };
export const CHANNEL_ROWS: Readonly<Record<Channel, ReadonlyArray<{ key: string; series: Series[] }>>> = {
  email: [
    { key: 'sent', series: [{ namespace: 'AgentEchelon/Notifications', metric: 'Emailed' }] },
    { key: 'skipped', series: [{ namespace: 'AgentEchelon/Notifications', metric: 'Skipped' }] },
    { key: 'failed', series: [{ namespace: 'AgentEchelon/Notifications', metric: 'Failed' }] },
    { key: 'repliesPosted', series: [{ namespace: 'AgentEchelon/EmailReplies', metric: 'Posted' }] },
    { key: 'repliesRefused', series: EMAIL_REPLY_REFUSALS.map((reason) => ({ namespace: 'AgentEchelon/EmailReplies', metric: `Refused_${reason}` })) },
    {
      key: 'repliesFailed',
      series: [
        { namespace: 'AgentEchelon/EmailReplies', metric: 'PostFailed' },
        { namespace: 'AgentEchelon/EmailReplies', metric: 'Errored' },
        { namespace: 'AgentEchelon/EmailReplies', metric: 'Unreadable' },
      ],
    },
  ],
  sms: [
    { key: 'sent', series: [{ namespace: 'AgentEchelon/Notifications', metric: 'Texted' }] },
    { key: 'skipped', series: [{ namespace: 'AgentEchelon/Notifications', metric: 'TextSkipped' }] },
    { key: 'failed', series: [{ namespace: 'AgentEchelon/Notifications', metric: 'TextFailed' }] },
    { key: 'repliesPosted', series: [{ namespace: 'AgentEchelon/TextReplies', metric: 'Posted' }] },
    { key: 'repliesUnrouted', series: [{ namespace: 'AgentEchelon/TextReplies', metric: 'Unrouted' }] },
    { key: 'repliesRefused', series: [{ namespace: 'AgentEchelon/TextReplies', metric: 'Refused' }] },
    { key: 'optOuts', series: [{ namespace: 'AgentEchelon/TextReplies', metric: 'OptOut' }] },
  ],
};

/** The channels this deployment carries, from `CHANNELS_ON` (set at synth from what it declares). */
export function channelsOn(env: string | undefined): Set<Channel> {
  return new Set((env ?? '').split(',').map((c) => c.trim()).filter((c): c is Channel => (CHANNELS as readonly string[]).includes(c)));
}

type Cw = Pick<CloudWatchClient, 'send'>;

/** The channel's rows over the window: each row the sum of its series, null where none of them has a datapoint. */
export async function getChannelHealth(
  channel: Channel,
  params: { startDate?: string; endDate?: string },
  cw: Cw = new CloudWatchClient({ region: process.env.AWS_REGION || 'us-east-1' }),
): Promise<ChannelHealthRow[]> {
  const { start, end, period } = metricWindowOf(params);
  const rows = CHANNEL_ROWS[channel];
  const queries: MetricDataQuery[] = [];
  const idsOfRow: string[][] = rows.map((row, r) => row.series.map((s, i) => {
    const id = `r${r}s${i}`;
    queries.push({ Id: id, MetricStat: { Metric: { Namespace: s.namespace, MetricName: s.metric }, Period: period, Stat: 'Sum' }, ReturnData: true });
    return id;
  }));
  // GetMetricData takes at most 500 queries; a channel asks for a few dozen at most.
  const values = new Map<string, number[]>();
  if (queries.length) {
    let next: string | undefined;
    do {
      const res = await cw.send(new GetMetricDataCommand({ StartTime: start, EndTime: end, MetricDataQueries: queries, NextToken: next })) as {
        MetricDataResults?: Array<{ Id?: string; Values?: number[] }>; NextToken?: string;
      };
      for (const r of res.MetricDataResults ?? []) {
        const got = (r.Values ?? []).filter((n): n is number => typeof n === 'number');
        values.set(r.Id ?? '', [...(values.get(r.Id ?? '') ?? []), ...got]);
      }
      next = res.NextToken;
    } while (next);
  }
  // THE WHOLE WINDOW, NOT ITS FIRST BUCKET: periods align to epoch boundaries, so a window usually spans two.
  return rows.map((row, r) => {
    const all = idsOfRow[r].flatMap((id) => values.get(id) ?? []);
    return { key: row.key, value: all.length ? all.reduce((a, b) => a + b, 0) : null };
  });
}

const http = responder({
  origin: { allow: originsFrom(process.env.ALLOWED_ORIGINS, DEV_ORIGIN) },
  methods: 'GET,OPTIONS',
});

export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  await loadProfileRegistry();
  if (event.httpMethod === 'OPTIONS') return http.empty(200, requestOrigin(event));
  // The same gate every admin read uses.
  const gate = await requireAdmin(event);
  if ('statusCode' in gate) return gate;

  // A CHANNEL THE DEPLOYMENT DOES NOT CARRY HAS NO VIEW, and its route is not declared; a request for it is answered as unknown.
  // Each channel is its own literal route (`/analytics/channels/email`, `/analytics/channels/sms`), so each is declared, and
  // granted, only where the deployment carries it; the channel is the route's last segment.
  const channel = (event.resource || event.path || '').split('/').filter(Boolean).pop() ?? '';
  if (!channelsOn(process.env.CHANNELS_ON).has(channel as Channel)) {
    return http.respond(404, { error: 'Not a channel this deployment carries', code: 'CHANNEL_NOT_ON' }, requestOrigin(event));
  }
  try {
    const data = await getChannelHealth(channel as Channel, {
      ...(event.queryStringParameters?.startDate ? { startDate: event.queryStringParameters.startDate } : {}),
      ...(event.queryStringParameters?.endDate ? { endDate: event.queryStringParameters.endDate } : {}),
    });
    return http.respond(200, { channel, data }, requestOrigin(event));
  } catch (error) {
    console.error('[channel-health] read failed:', (error as Error)?.name);
    // NOT an empty set of rows: zeroes would read as "nothing was sent", which a failed read must never say.
    return http.respond(500, { error: 'Could not read the channel metrics' }, requestOrigin(event));
  }
};
