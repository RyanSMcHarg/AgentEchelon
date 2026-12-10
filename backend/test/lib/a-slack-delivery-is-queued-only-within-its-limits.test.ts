/**
 * A SLACK DELIVERY IS QUEUED ONLY WITHIN ITS LIMITS (integrated edition PLAN, Phase 3 and section 6, C1, C2 and C14;
 * DESIGN-CONNECTOR-PERSON-MESSAGES sections 4 and 6.1).
 *
 * `slack-ingress.ts` holds no Slack secret. It queues the raw bytes and the two signed headers, untouched, for the person vend to
 * verify, and refuses everything it can refuse cheaply first, each failing closed:
 *  - DENY: a paused connector; an oversized body; a query string; an absent or malformed signature or timestamp; a stale timestamp;
 *    a body that is not a Slack delivery; an undeclared workspace or app; a delivery with no replay key; Slack's
 *    `url_verification`, which only the vend answers; an address over its limit of refusals, and over its higher limit of
 *    requests that pass; a replay of the same signed delivery; a limit store that cannot answer;
 *  - a delivery that passes is queued once, with its bytes exactly as they arrived, grouped by the connector and its Slack
 *    channel, deduplicated by the claim key, and answered 200; a queue that cannot take it gives its claim back (503), so Slack's
 *    retry is queued;
 *  - the claim key carries the presented signature, so an unsigned sender who knows a real event's id cannot take its claim;
 *  - every refusal is counted (`IngressRefused`) and no log line carries a header value, the body or a Slack id;
 *  - NO LIMIT IS KEYED ON AN UNVERIFIED ID: a forger who names a person or a workspace spends only their own address's budget,
 *    and the person's own deliveries from another address are queued;
 *  - the function reads no secret but its salt.
 */
import { createHmac } from 'crypto';
import { handleSlackWebhook, slackGroupOf, slackOnceOf, slackRouteOf, type SlackIngressConfig } from '../../lambda/src/slack-ingress';
import type { SlackQueuedDelivery } from '../../lambda/src/lib/connectors/slack-delivery';
import { __resetKillSwitchCacheForTests, __resetLaterParametersForTests, __resetSecretCacheForTests } from '../../lambda/src/lib/guest-abuse';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'the-signing-secret-the-ingress-never-holds';
const CONFIG: SlackIngressConfig = {
  connectorId: 'slack-premium',
  teamIds: ['T0STRATUM'],
  appIds: ['A0OPS', 'A0PLATFORM'],
  killSwitchParameter: '/ae/connectors/slack-premium/ingress-kill-switch',
  abuseTableParameter: '/ae/shared/abuse-controls',
  saltSecret: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:slack-salt',
  queueUrl: 'https://sqs.us-east-1.amazonaws.com/111122223333/ae-slack-slack-premium.fifo',
  handshakeFunction: 'arn:aws:lambda:us-east-1:111122223333:function:ae-person-vend-premium:handshake',
  perIpLimit: { max: 3, windowMinutes: 1 },
  perIpAcceptedLimit: { max: 4, windowMinutes: 1 },
  maxBodyBytes: 4096,
  replayWindowSeconds: 600,
};

let paused = false;
let storeDown = false;
let queueDown = false;
let secretReads: string[] = [];
let rows: Map<string, Record<string, unknown>>;
let sent: any[] = [];
/** What the vend's handshake alias answers, and what it was asked. */
let vendAnswer: unknown = { challenge: null };
let asked: any[] = [];
const lambda = { send: async (cmd: any) => {
  asked.push(cmd.input);
  if (vendAnswer instanceof Error) throw vendAnswer;
  return { Payload: Buffer.from(JSON.stringify(vendAnswer)) };
} };
const ssm = { send: async (cmd: any) => {
  const name = cmd.input.Name;
  if (name === CONFIG.killSwitchParameter) return { Parameter: { Value: JSON.stringify({ paused }) } };
  if (name === CONFIG.abuseTableParameter) return { Parameter: { Value: 'abuse' } };
  throw Object.assign(new Error('no such parameter'), { name: 'ParameterNotFound' });
} };
const secrets = { send: async (cmd: any) => { secretReads.push(cmd.input.SecretId); return { SecretString: 'salt-value' }; } };
const doc = { send: async (cmd: any) => {
  if (storeDown) throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  const { Key, ConditionExpression, ExpressionAttributeValues: v } = cmd.input;
  const row = rows.get(Key.pk);
  const refuse = () => { throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' }); };
  if (Key.pk.startsWith('ingress-once#')) {
    if (ConditionExpression === '#by = :by') {
      if (!row || row.by !== v[':by']) refuse();
      rows.set(Key.pk, { ttl: v[':gone'] });
      return {};
    }
    if (row && (row.ttl as number) >= v[':now']) refuse();
    rows.set(Key.pk, { ttl: v[':ttl'], by: v[':by'] });
    return {};
  }
  if (row && (row.n as number) >= v[':max']) refuse();
  rows.set(Key.pk, { n: ((row?.n as number) ?? 0) + 1 });
  return {};
} };
const sqs = { send: async (cmd: any) => {
  if (queueDown) throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  sent.push(cmd.input);
  return { MessageId: `m-${sent.length}` };
} };

const eventBody = (over: Record<string, unknown> = {}) => JSON.stringify({
  token: 'x', team_id: 'T0STRATUM', api_app_id: 'A0OPS', type: 'event_callback', event_id: 'Ev0123ABCD',
  event: { type: 'message', channel: 'C0INCIDENT', user: 'U0JORDAN', text: 'the checkout error rate is back up' }, ...over,
});
const sign = (raw: string, ts = TS) => `v0=${createHmac('sha256', SECRET).update(`v0:${ts}:${raw}`).digest('hex')}`;
const request = (over: { raw?: string; path?: string; signature?: string | null; timestamp?: string | null; ip?: string; query?: Record<string, string>; base64?: boolean } = {}) => {
  const raw = over.raw ?? eventBody();
  return {
    httpMethod: 'POST',
    path: over.path ?? '/slack/slack-premium/events',
    body: over.base64 ? Buffer.from(raw).toString('base64') : raw,
    isBase64Encoded: !!over.base64,
    queryStringParameters: over.query ?? null,
    headers: {
      'content-type': 'application/json',
      ...(over.timestamp === null ? {} : { 'x-slack-request-timestamp': over.timestamp ?? TS }),
      ...(over.signature === null ? {} : { 'x-slack-signature': over.signature ?? sign(raw, over.timestamp ?? TS) }),
    },
    requestContext: { identity: { sourceIp: over.ip ?? '203.0.113.7' } },
  };
};
const call = (e: unknown) => handleSlackWebhook(e, { config: CONFIG, ssm, secrets, doc, sqs, lambda, now: () => NOW });
let logged: string[] = [];

beforeEach(() => {
  paused = false; storeDown = false; queueDown = false;
  secretReads = []; rows = new Map(); sent = []; logged = [];
  __resetKillSwitchCacheForTests(); __resetLaterParametersForTests(); __resetSecretCacheForTests();
  jest.spyOn(console, 'log').mockImplementation((line: string) => { logged.push(String(line)); });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const refusalsCounted = () => logged.map((l) => JSON.parse(l)).filter((l) => l.IngressRefused === 1).map((l) => l.Reason);

describe('the Slack routes', () => {
  it('are /slack/<connector>/<events|interactions|commands> and nothing else', () => {
    expect(slackRouteOf('/slack/slack-premium/events')).toEqual({ connectorId: 'slack-premium', kind: 'events' });
    expect(slackRouteOf('/slack/slack-premium/interactions')).toEqual({ connectorId: 'slack-premium', kind: 'interactions' });
    expect(slackRouteOf('/slack/slack-premium/commands')).toEqual({ connectorId: 'slack-premium', kind: 'commands' });
    expect(slackRouteOf('/slack/slack-premium/oauth')).toBeNull();
    expect(slackRouteOf('/slack/SLACK/events')).toBeNull();
  });

  it('DENY: another connector\'s path, another method and an absent configuration are not served', async () => {
    expect((await call(request({ path: '/slack/slack-basic/events' }))).statusCode).toBe(404);
    expect((await handleSlackWebhook({ ...request(), httpMethod: 'GET' }, { config: CONFIG, ssm, secrets, doc, sqs, now: () => NOW })).statusCode).toBe(405);
    expect((await handleSlackWebhook(request(), { config: null, ssm, secrets, doc, sqs, now: () => NOW })).statusCode).toBe(404);
    expect(sent).toEqual([]);
  });
});

describe('a delivery within its limits', () => {
  it('is queued once, byte for byte with its signed headers, grouped by the connector and its channel, and answered 200', async () => {
    const raw = eventBody();
    const res = await call(request({ raw, base64: true }));
    expect(res.statusCode).toBe(200);
    expect(sent).toHaveLength(1);
    const message = JSON.parse(sent[0].MessageBody) as SlackQueuedDelivery;
    expect(Buffer.from(message.body, 'base64').toString('utf8')).toBe(raw);
    expect(message).toMatchObject({ v: 1, connectorId: 'slack-premium', kind: 'events', signature: sign(raw), timestamp: TS, receivedAt: NOW });
    expect(sent[0]).toMatchObject({ QueueUrl: CONFIG.queueUrl, MessageGroupId: 'slack-premium.C0INCIDENT', MessageDeduplicationId: slackOnceOf('events', 'Ev0123ABCD', sign(raw)) });
  });

  it('a button press and a slash command are queued, each keyed by Slack\'s own replay key', async () => {
    const press = `payload=${encodeURIComponent(JSON.stringify({
      type: 'block_actions', team: { id: 'T0STRATUM' }, api_app_id: 'A0PLATFORM', user: { id: 'U0JORDAN' }, channel: { id: 'C0INCIDENT' },
      trigger_id: '13345224609.738474920.8088930838d88f008e0', actions: [{ action_id: 'resolve', action_ts: '1800000000.000100' }],
    }))}`;
    expect((await call(request({ raw: press, path: '/slack/slack-premium/interactions' }))).statusCode).toBe(200);
    const command = new URLSearchParams({ team_id: 'T0STRATUM', api_app_id: 'A0OPS', channel_id: 'C0INCIDENT', user_id: 'U0JORDAN', command: '/ops', trigger_id: '13345224609.738474920.8088930838d88f008e1' }).toString();
    expect((await call(request({ raw: command, path: '/slack/slack-premium/commands' }))).statusCode).toBe(200);
    expect(sent.map((m) => m.MessageDeduplicationId)).toEqual([
      slackOnceOf('interactions', '1800000000.000100:13345224609.738474920.8088930838d88f008e0', sign(press)),
      slackOnceOf('commands', '13345224609.738474920.8088930838d88f008e1', sign(command)),
    ]);
  });

  it('reads no secret but its salt, and logs no header value, body or Slack id', async () => {
    await call(request());
    await call(request({ signature: 'v0=' + '0'.repeat(64), raw: eventBody({ team_id: 'T0OTHER' }) }));
    expect(secretReads).toEqual([CONFIG.saltSecret]);
    const all = logged.join('\n');
    for (const value of ['T0STRATUM', 'T0OTHER', 'U0JORDAN', 'C0INCIDENT', 'Ev0123ABCD', 'checkout error', 'v0=', TS, '203.0.113.7']) expect(all).not.toContain(value);
  });
});

describe('DENY: everything else is refused and counted', () => {
  it.each([
    ['an absent signature', { signature: null }, 403, 'unsigned'],
    ['an absent timestamp', { timestamp: null }, 403, 'unsigned'],
    ['a malformed signature', { signature: 'v1=abc' }, 403, 'malformed'],
    ['a stale timestamp', { timestamp: String(NOW / 1000 - 301) }, 403, 'stale'],
    ['a timestamp from the future', { timestamp: String(NOW / 1000 + 301) }, 403, 'stale'],
    ['a body that is not a Slack delivery', { raw: 'not json' }, 400, 'unreadable'],
    ['an undeclared workspace', { raw: eventBody({ team_id: 'T0OTHER' }) }, 403, 'undeclared-workspace'],
    ['no workspace at all', { raw: eventBody({ team_id: undefined }) }, 403, 'undeclared-workspace'],
    ['an undeclared app', { raw: eventBody({ api_app_id: 'A0FORGED' }) }, 403, 'undeclared-app'],
    ['no replay key', { raw: eventBody({ event_id: undefined }) }, 400, 'no-replay-key'],
    ['a query string', { query: { challenge: 'x' } }, 400, 'query'],
    ['an oversized body', { raw: eventBody({ pad: 'x'.repeat(5000) }) }, 413, 'oversize'],
  ])('%s', async (_why, over, status, reason) => {
    const res = await call(request(over as never));
    expect(res.statusCode).toBe(status);
    expect(sent).toEqual([]);
    expect(refusalsCounted()).toEqual([reason]);
  });

  it('a paused connector refuses everything, before anything is read', async () => {
    paused = true;
    expect((await call(request())).statusCode).toBe(503);
    expect(secretReads).toEqual([]);
    expect(refusalsCounted()).toEqual(['paused']);
  });

  it('a replay of the same signed delivery is refused, and its queue send never repeats', async () => {
    expect((await call(request())).statusCode).toBe(200);
    expect((await call(request())).statusCode).toBe(409);
    expect(sent).toHaveLength(1);
    expect(refusalsCounted()).toEqual(['replay']);
  });

  it('an unsigned sender who knows a real event id takes only its own claim: the real delivery is queued after it', async () => {
    const raw = eventBody();
    // A forgery reusing the event id with a signature of its own shape: the ingress cannot tell, so it queues it for the vend to drop.
    expect((await call(request({ raw, signature: 'v0=' + 'f'.repeat(64) }))).statusCode).toBe(200);
    expect((await call(request({ raw }))).statusCode).toBe(200);
    expect(new Set(sent.map((m) => m.MessageDeduplicationId)).size).toBe(2);
  });

  it('an address is refused once it is over its limit of refusals', async () => {
    const forged = { raw: eventBody({ team_id: 'T0OTHER' }) };
    for (let i = 0; i < CONFIG.perIpLimit.max; i += 1) expect((await call(request(forged))).statusCode).toBe(403);
    expect((await call(request(forged))).statusCode).toBe(429);
  });

  it('an address is refused over its limit of requests that pass, and a forger naming a person locks out nobody', async () => {
    const one = (i: number, ip: string) => request({ ip, raw: eventBody({ event_id: `Ev0000000${i}`, event: { type: 'message', channel: 'C0INCIDENT', user: 'U0JORDAN' } }) });
    // A forger at one address names the person, as many times as its limit allows, and then is refused.
    for (let i = 1; i <= CONFIG.perIpAcceptedLimit.max; i += 1) expect((await call(one(i, '198.51.100.66'))).statusCode).toBe(200);
    expect((await call(one(9, '198.51.100.66'))).statusCode).toBe(429);
    // The person's own deliveries, from Slack's addresses, are still queued: nothing was keyed on their id.
    for (let i = 10; i < 14; i += 1) expect((await call(one(i, '203.0.113.7'))).statusCode).toBe(200);
    expect(refusalsCounted()).toEqual(['rate_limited']);
    expect([...rows.keys()].some((k) => /^ingress-(workspace|user)#/.test(k))).toBe(false);
  });

  it('a limit store that cannot answer refuses (503) and queues nothing', async () => {
    storeDown = true;
    expect((await call(request())).statusCode).toBe(503);
    expect(sent).toEqual([]);
  });

  it('a queue that cannot take the delivery gives its claim back (503), so Slack\'s retry is queued', async () => {
    queueDown = true;
    expect((await call(request())).statusCode).toBe(503);
    queueDown = false;
    expect((await call(request())).statusCode).toBe(200);
    expect(sent).toHaveLength(1);
  });
});

describe("Slack's url_verification is answered by the vend alone", () => {
  const HANDSHAKE = JSON.stringify({ type: 'url_verification', challenge: 'abc123', token: 't' });
  beforeEach(() => { vendAnswer = { challenge: null }; asked = []; });

  it('forwards the bytes and the signed headers to the vend\'s handshake alias, and answers the challenge it returns', async () => {
    vendAnswer = { challenge: 'abc123' };
    const res = await call(request({ raw: HANDSHAKE }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ challenge: 'abc123' });
    expect(asked).toEqual([{ FunctionName: CONFIG.handshakeFunction, Payload: expect.anything() }]);
    expect(JSON.parse(Buffer.from(asked[0].Payload).toString('utf8'))).toEqual({
      connectorId: 'slack-premium', body: Buffer.from(HANDSHAKE).toString('base64'), signature: sign(HANDSHAKE), timestamp: TS,
    });
    expect(sent).toEqual([]);
  });

  it('DENY: a challenge the vend does not return (its signature check failed) is never answered, whatever the body says', async () => {
    const res = await call(request({ raw: HANDSHAKE, signature: 'v0=' + '0'.repeat(64) }));
    expect(res.statusCode).toBe(403);
    expect(res.body).not.toContain('abc123');
    expect(refusalsCounted()).toEqual(['handshake-unverified']);
  });

  it('DENY: a vend answer not of a challenge\'s shape is not echoed', async () => {
    vendAnswer = { challenge: '<script>' };
    expect((await call(request({ raw: HANDSHAKE }))).statusCode).toBe(403);
  });

  it('DENY: an unsigned or stale handshake never reaches the vend', async () => {
    expect((await call(request({ raw: HANDSHAKE, signature: null }))).statusCode).toBe(403);
    expect((await call(request({ raw: HANDSHAKE, timestamp: String(NOW / 1000 - 301) }))).statusCode).toBe(403);
    expect(asked).toEqual([]);
  });

  it('a vend that cannot be asked refuses (503)', async () => {
    vendAnswer = Object.assign(new Error('throttled'), { name: 'TooManyRequestsException' });
    expect((await call(request({ raw: HANDSHAKE }))).statusCode).toBe(503);
  });
});

describe('the FIFO group', () => {
  it('is the connector and the channel, or the connector alone', () => {
    expect(slackGroupOf('slack-premium', 'C0INCIDENT')).toBe('slack-premium.C0INCIDENT');
    expect(slackGroupOf('slack-premium')).toBe('slack-premium.none');
  });
});
