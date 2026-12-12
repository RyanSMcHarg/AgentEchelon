/**
 * A DASHBOARD REFRESH SAYS WHAT CHANGED (DESIGN-CONVERSATION-DASHBOARDS section 5).
 *
 * What it proves: the dashboard's one message is updated in place on every refresh, and a change in the alarm's state is
 * also said in a line of its own ("the alarm went from In alarm to OK"), once, whichever refresh reads it first. A first
 * publish says nothing more than its own message; a refresh that changes nothing says nothing; and of two refreshes reading
 * the same change at once, the one whose write loses (S3 refuses it as written over another) draws without a word.
 */
import { publishDashboard } from '../../lambda/src/lib/dashboard-tool';
import type { DashboardData } from '../../lambda/src/lib/dashboard-data';

const APP = 'arn:aws:chime:us-east-1:111111111111:app-instance/i';
const ROOM = `${APP}/channel/esc-1`;

const data = (state: 'ALARM' | 'OK'): DashboardData => ({
  readAt: '2026-11-08T13:00:00.000Z', windowMinutes: 180,
  alarm: { name: 'router-errors', state, since: null, reason: '', metric: 'AWS/Lambda/Errors', threshold: 5 },
  series: [{ key: 'alarmMetric', points: [] }, { key: 'invocations', points: [] }, { key: 'errors', points: [] }, { key: 'throttles', points: [] }, { key: 'durationMs', points: [] }],
});

function world(opts: { refuseConditional?: boolean } = {}) {
  let meta: Record<string, string> | undefined;
  let etag = 0;
  const s3 = { send: jest.fn(async (cmd: { constructor: { name: string }; input: { Metadata?: Record<string, string>; IfMatch?: string } }) => {
    const name = cmd.constructor.name;
    if (name === 'HeadObjectCommand') { if (!meta) throw Object.assign(new Error('nf'), { name: 'NotFound' }); return { Metadata: { ...meta }, ETag: `"e${etag}"` }; }
    if (name === 'GetObjectCommand') throw Object.assign(new Error('nk'), { name: 'NoSuchKey' });
    if (name === 'PutObjectCommand' && cmd.input.IfMatch && (opts.refuseConditional || cmd.input.IfMatch !== `"e${etag}"`)) {
      throw Object.assign(new Error('precondition'), { name: 'PreconditionFailed', $metadata: { httpStatusCode: 412 } });
    }
    meta = { ...(cmd.input.Metadata ?? {}) }; etag++;
    return {};
  }) };
  const said: string[] = [];
  const calls: string[] = [];
  const messaging = { send: jest.fn(async (cmd: { constructor: { name: string }; input: { Content?: string } }) => {
    calls.push(cmd.constructor.name);
    if (cmd.constructor.name === 'SendChannelMessageCommand') said.push(decodeURIComponent(cmd.input.Content ?? ''));
    return { MessageId: 'm-1' };
  }) };
  let state: 'ALARM' | 'OK' = 'ALARM';
  const args = { mode: 'snapshot' as const, credentials: { accessKeyId: 'a', secretAccessKey: 'b' }, bucket: 'ae-attachments', channelArn: ROOM, classification: 'premium', botArn: `${APP}/bot/ops`, assistant: 'ops-premium' };
  const deps = { s3: s3 as never, messaging: messaging as never, read: async () => data(state), now: () => Date.parse('2026-11-08T13:05:00Z') };
  return {
    said, calls, meta: () => meta,
    publish: async (s: 'ALARM' | 'OK') => { state = s; return publishDashboard(args, deps); },
  };
}

describe('a refresh says what changed, once', () => {
  it('a first publish posts the dashboard message alone, and records the state it told', async () => {
    const w = world();
    await w.publish('ALARM');
    expect(w.said).toEqual(['The dashboard is updated: In alarm at 13:05 UTC.']);
    expect(w.meta()).toMatchObject({ 'message-id': 'm-1', 'told-state': 'ALARM' });
  });

  it('the alarm clearing updates the message in place and says the change in a line of its own', async () => {
    const w = world();
    await w.publish('ALARM');
    await w.publish('OK');
    expect(w.said).toEqual([
      'The dashboard is updated: In alarm at 13:05 UTC.',
      'The dashboard is updated: the alarm went from In alarm to OK at 13:05 UTC.',
    ]);
    expect(w.calls.filter((c) => c === 'UpdateChannelMessageCommand')).toHaveLength(1);
    expect(w.meta()).toMatchObject({ 'told-state': 'OK' });
  });

  it('DENY: a refresh that changes nothing says nothing, and a change already told is not told again', async () => {
    const w = world();
    await w.publish('ALARM');
    await w.publish('ALARM');
    await w.publish('OK');
    await w.publish('OK');
    expect(w.said).toHaveLength(2);
  });

  it('DENY: a refresh whose write S3 refuses as written over another draws the dashboard without a word', async () => {
    const w = world({ refuseConditional: true });
    await w.publish('ALARM');
    await expect(w.publish('OK')).resolves.toMatchObject({ published: true, alarmState: 'OK' });
    expect(w.said).toEqual(['The dashboard is updated: In alarm at 13:05 UTC.']);
    expect(w.calls.filter((c) => c === 'UpdateChannelMessageCommand')).toHaveLength(1);
  });
});
