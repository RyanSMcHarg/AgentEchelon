/**
 * AN OPTIONAL CHANNEL'S VIEW READS ONLY WHAT ITS CHANNEL CARRIES (SPEC-ADMIN-CONSOLE FR61).
 *
 * Email where the deployment declares `notifications`, SMS where it declares a `twilio` connector, each its own route with
 * the channel as its capability, so a deployment that carries neither declares no route and the console shows no view. Each
 * view sums its series over the whole window, says null where nothing was emitted rather than zero, and expands a refusal
 * counted under its reason to every reason it is counted by, each read by name over any window.
 */
import * as fs from 'fs';
import * as path from 'path';

const mockAdmin = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockAdmin(...a) }));
jest.mock('../../lib/profile-registry', () => ({ loadProfileRegistry: async () => undefined }));

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { getChannelHealth, channelsOn, handler, CHANNEL_ROWS } = require('../../lambda/src/analytics-aurora/channel-health');

/** A CloudWatch double: ListMetrics answers `names` for a namespace, GetMetricData answers `values` by series name. */
function fakeCw(values: Record<string, number[]>, names: Record<string, string[]> = {}) {
  const asked: any[] = [];
  return {
    asked,
    send: async (cmd: any) => {
      const input = cmd.input;
      asked.push(input);
      if (input.MetricDataQueries) {
        return {
          MetricDataResults: input.MetricDataQueries.map((q: any) => ({ Id: q.Id, Values: values[q.MetricStat.Metric.MetricName] ?? [] })),
        };
      }
      return { Metrics: (names[input.Namespace] ?? []).map((MetricName) => ({ MetricName })) };
    },
  };
}
const value = (rows: Array<{ key: string; value: number | null }>, key: string) => rows.find((r) => r.key === key)?.value;

describe('a channel view sums its own series over the window', () => {
  it('adds every bucket, and says null where nothing was emitted', async () => {
    const cw = fakeCw({ Emailed: [3, 4], Failed: [1] });
    const rows = await getChannelHealth('email', { startDate: '2026-12-01', endDate: '2026-12-06' }, cw);
    expect(value(rows, 'sent')).toBe(7);
    expect(value(rows, 'failed')).toBe(1);
    // Never emitted is not zero: a zero is never emitted, so no datapoint means none in this range.
    expect(value(rows, 'skipped')).toBeNull();
  });

  it('counts a refused email reply under every reason it is counted by, and a failed one under each way it fails', async () => {
    const cw = fakeCw({ 'Refused_token-unknown': [2], Refused_dmarc: [1], 'Refused_not-a-member': [4], PostFailed: [1], Unreadable: [2] });
    const rows = await getChannelHealth('email', {}, cw);
    expect(value(rows, 'repliesRefused')).toBe(7);
    expect(value(rows, 'repliesFailed')).toBe(3);
    expect(value(rows, 'repliesPosted')).toBeNull();
  });

  it('reads every refusal reason by name over a window older than two weeks: nothing is listed, so nothing ages out of the count', async () => {
    // LISTMETRICS FINDS NONE of a series with no datapoint in the last two weeks; the view never asks it.
    const cw = fakeCw({ Refused_dmarc: [5], 'Refused_relay-absent': [1] }, {});
    const rows = await getChannelHealth('email', { startDate: '2026-06-01', endDate: '2026-06-30' }, cw);
    expect(value(rows, 'repliesRefused')).toBe(6);
    expect(cw.asked.every((i: any) => !!i.MetricDataQueries)).toBe(true);
    const read = cw.asked.flatMap((i: any) => i.MetricDataQueries.map((q: any) => q.MetricStat.Metric.MetricName));
    // EVERY REASON email-reply.ts COUNTS: each refusal of `decideReply`, and each membership that is not a member.
    for (const reason of ['virus', 'spam', 'no-token', 'token-unknown', 'token-expired', 'dmarc', 'person-not-reachable', 'from-not-the-person',
      'classification-unreadable', 'not-cleared', 'clearance-unresolved', 'empty', 'not-a-member', 'relay-absent']) {
      expect(read).toContain(`Refused_${reason}`);
    }
  });

  it('reads SMS from the text series and never from the email ones', async () => {
    const cw = fakeCw({ Texted: [5], Emailed: [99], OptOut: [1], Unrouted: [2] });
    const rows = await getChannelHealth('sms', {}, cw);
    expect(value(rows, 'sent')).toBe(5);
    expect(value(rows, 'optOuts')).toBe(1);
    expect(value(rows, 'repliesUnrouted')).toBe(2);
    const read = cw.asked.flatMap((i: any) => (i.MetricDataQueries ?? []).map((q: any) => q.MetricStat.Metric.MetricName));
    expect(read).not.toContain('Emailed');
    expect(read).not.toContain('Skipped');
    expect(read).not.toContain('Failed');
  });

  it('names every row by a key, never a sentence, so the console words it in the reader language', () => {
    for (const rows of Object.values(CHANNEL_ROWS) as Array<Array<{ key: string }>>) {
      for (const r of rows) expect(r.key).toMatch(/^[a-z][A-Za-z]+$/);
    }
  });
});

describe('a channel the deployment does not carry has no view', () => {
  beforeEach(() => mockAdmin.mockReset().mockResolvedValue({ principal: 'admin' }));
  const event = (resource: string) => ({ httpMethod: 'GET', resource, path: resource, headers: {}, queryStringParameters: null }) as any;

  it('reads the carried channels from CHANNELS_ON and ignores anything else', () => {
    expect([...channelsOn('email, sms,fax')].sort()).toEqual(['email', 'sms']);
    expect(channelsOn(undefined).size).toBe(0);
  });

  it('answers a channel that is not carried as unknown, before reading anything', async () => {
    const prior = process.env.CHANNELS_ON;
    process.env.CHANNELS_ON = 'email';
    try {
      const res = await handler(event('/analytics/channels/sms'));
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body).code).toBe('CHANNEL_NOT_ON');
    } finally {
      process.env.CHANNELS_ON = prior;
    }
  });

  it('refuses a caller the admin gate refuses', async () => {
    mockAdmin.mockResolvedValue({ statusCode: 403, body: '{}' });
    const res = await handler(event('/analytics/channels/email'));
    expect(res.statusCode).toBe(403);
  });

  it('declares each channel route only where the channel is carried, with the channel as its capability, outside the VPC', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'lib', 'constructs', 'admin-analytics.ts'), 'utf8');
    const start = src.indexOf('private channels(');
    const end = src.indexOf('\n  }\n', start);
    const body = src.slice(start, end);
    expect(body).toContain('channel-health.ts');
    expect(body).toContain('if (!on.length) return;');
    expect(body).toMatch(/capability: c === 'email' \? 'notifications' : 'sms'/);
    expect(body).not.toMatch(/\bvpc\b|securityGroups|vpcSubnets/);
    expect(body).not.toMatch(/PutMetricData|PutMetricAlarm|DeleteAlarms/);
  });
});
