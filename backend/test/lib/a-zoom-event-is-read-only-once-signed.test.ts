/**
 * A ZOOM EVENT IS READ ONLY ONCE SIGNED (integrated edition PLAN, Phase 3 and section 6, C1 and C2).
 *
 * `zoom-ingress.ts` verifies Zoom's `x-zm-signature` (`v0=` and the hex HMAC-SHA256 of `v0:<x-zm-request-timestamp>:<raw body>`
 * under the connector's webhook secret token) and the timestamp before it reads the body, and each control fails closed:
 *  - DENY: unsigned, a bad signature, another secret's signature, a body changed after signing, a stale timestamp; each counted,
 *    and an address over its limit of them is refused (429);
 *  - DENY: a forged `endpoint.url_validation` challenge is never answered; a signed one answers its `plainToken` with that
 *    token's HMAC-SHA256 under the secret;
 *  - DENY: a replay of a signed event, and Zoom's retry of one already claimed, are refused (409);
 *  - DENY: an event naming an undeclared account is refused and claims nothing;
 *  - DENY: a paused connector, an oversized body, a query string, a limit store or a secret that cannot answer;
 *  - a signed event of a declared account is claimed once and answered 200, with nothing resolved: no participant is named by a
 *    name or an email address, and no log line carries the secret, a header, the body or an address.
 */
import { createHmac } from 'crypto';
import { handleZoomWebhook, zoomRouteOf, type ZoomIngressConfig } from '../../lambda/src/zoom-ingress';
import { __resetKillSwitchCacheForTests, __resetLaterParametersForTests, __resetSecretCacheForTests } from '../../lambda/src/lib/guest-abuse';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'zoom-webhook-secret-token';
const CONFIG: ZoomIngressConfig = {
  connectorId: 'zoom-premium',
  accountIds: ['AbCdEfGhIjKl'],
  webhookSecret: 'ae/connector/zoom-premium/webhook-secret',
  killSwitchParameter: '/ae/connectors/zoom-premium/ingress-kill-switch',
  abuseTableParameter: '/ae/shared/abuse-controls',
  saltSecret: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:zoom-salt',
  perIpLimit: { max: 3, windowMinutes: 1 },
  maxBodyBytes: 4096,
  replayWindowSeconds: 600,
};

let paused = false;
let storeDown = false;
let secretDown = false;
let secretReads: string[] = [];
let rows: Map<string, Record<string, unknown>>;
const ssm = { send: async (cmd: any) => {
  const name = cmd.input.Name;
  if (name === CONFIG.killSwitchParameter) return { Parameter: { Value: JSON.stringify({ paused }) } };
  if (name === CONFIG.abuseTableParameter) return { Parameter: { Value: 'abuse' } };
  throw Object.assign(new Error('no such parameter'), { name: 'ParameterNotFound' });
} };
const secrets = { send: async (cmd: any) => {
  if (secretDown && cmd.input.SecretId === CONFIG.webhookSecret) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
  secretReads.push(cmd.input.SecretId);
  return { SecretString: cmd.input.SecretId === CONFIG.webhookSecret ? SECRET : 'salt-value' };
} };
const doc = { send: async (cmd: any) => {
  if (storeDown) throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  const { Key, ConditionExpression, ExpressionAttributeValues: v } = cmd.input;
  const row = rows.get(Key.pk);
  const refuse = () => { throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' }); };
  if (Key.pk.startsWith('ingress-once#')) {
    if (ConditionExpression === '#by = :by') { rows.set(Key.pk, { ttl: v[':gone'] }); return {}; }
    if (row && (row.ttl as number) >= v[':now']) refuse();
    rows.set(Key.pk, { ttl: v[':ttl'], by: v[':by'] });
    return {};
  }
  if (row && (row.n as number) >= v[':max']) refuse();
  rows.set(Key.pk, { n: ((row?.n as number) ?? 0) + 1 });
  return {};
} };

const started = (over: Record<string, unknown> = {}) => JSON.stringify({
  event: 'meeting.participant_joined', event_ts: NOW,
  payload: { account_id: 'AbCdEfGhIjKl', object: { id: '85012345678', participant: { user_id: 'zU1', user_name: 'Jordan Reyes', email: 'jordan@example.com' } } }, ...over,
});
const sign = (raw: string, secret = SECRET, ts = TS) => `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
const request = (over: { raw?: string; signature?: string | null; timestamp?: string; ip?: string; query?: Record<string, string>; path?: string } = {}) => {
  const raw = over.raw ?? started();
  return {
    httpMethod: 'POST', path: over.path ?? '/zoom/zoom-premium/events', body: raw, isBase64Encoded: false, queryStringParameters: over.query ?? null,
    headers: {
      'content-type': 'application/json', 'x-zm-request-timestamp': over.timestamp ?? TS,
      ...(over.signature === null ? {} : { 'x-zm-signature': over.signature ?? sign(raw, SECRET, over.timestamp ?? TS) }),
    },
    requestContext: { identity: { sourceIp: over.ip ?? '203.0.113.9' } },
  };
};
const call = (e: unknown) => handleZoomWebhook(e, { config: CONFIG, ssm, secrets, doc, now: () => NOW });
let logged: string[] = [];
const refusalsCounted = () => logged.map((l) => JSON.parse(l)).filter((l) => l.IngressRefused === 1).map((l) => l.Reason);

beforeEach(() => {
  paused = false; storeDown = false; secretDown = false; secretReads = []; rows = new Map(); logged = [];
  __resetKillSwitchCacheForTests(); __resetLaterParametersForTests(); __resetSecretCacheForTests();
  jest.spyOn(console, 'log').mockImplementation((line: string) => { logged.push(String(line)); });
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('the Zoom route', () => {
  it('is /zoom/<connector>/events alone', () => {
    expect(zoomRouteOf('/zoom/zoom-premium/events')).toEqual({ connectorId: 'zoom-premium', kind: 'events' });
    expect(zoomRouteOf('/zoom/zoom-premium/recordings')).toBeNull();
  });

  it('a signed event of a declared account is claimed once and answered 200, naming nobody', async () => {
    const res = await call(request());
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('');
    const all = logged.join('\n');
    expect(all).toContain('zoom_event_claimed');
    for (const value of ['Jordan Reyes', 'jordan@example.com', 'zU1', 'AbCdEfGhIjKl', SECRET, 'v0=', '203.0.113.9']) expect(all).not.toContain(value);
    expect(secretReads.sort()).toEqual([CONFIG.saltSecret, CONFIG.webhookSecret].sort());
  });
});

describe('DENY: nothing is read before the signature holds', () => {
  it.each([
    ['unsigned', { signature: null }, 'unsigned'],
    ['a malformed signature', { signature: 'v0=xyz' }, 'malformed'],
    ['a bad signature', { signature: 'v0=' + '0'.repeat(64) }, 'bad-signature'],
    ["another secret's signature", { signature: sign(started(), 'another-secret') }, 'bad-signature'],
    ['a body changed after signing', { raw: started({ event: 'meeting.ended' }), signature: sign(started()) }, 'bad-signature'],
    ['a stale timestamp, signed for it', { timestamp: String(NOW / 1000 - 301) }, 'stale'],
  ])('%s', async (_why, over, reason) => {
    expect((await call(request(over as never))).statusCode).toBe(403);
    expect(refusalsCounted()).toEqual([reason]);
    expect([...rows.keys()].some((k) => k.startsWith('ingress-once#'))).toBe(false);
  });

  it('an address is refused over its limit of unsigned requests', async () => {
    for (let i = 0; i < CONFIG.perIpLimit.max; i += 1) expect((await call(request({ signature: null }))).statusCode).toBe(403);
    expect((await call(request({ signature: null }))).statusCode).toBe(429);
  });
});

describe("Zoom's endpoint.url_validation", () => {
  const challenge = JSON.stringify({ event: 'endpoint.url_validation', event_ts: NOW, payload: { plainToken: 'qgg8vlvZRS6UYooatFL8Aw' } });

  it('a signed challenge is answered with its plainToken and that token\'s HMAC-SHA256 under the secret', async () => {
    const res = await call(request({ raw: challenge }));
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ plainToken: 'qgg8vlvZRS6UYooatFL8Aw', encryptedToken: createHmac('sha256', SECRET).update('qgg8vlvZRS6UYooatFL8Aw').digest('hex') });
  });

  it('DENY: a forged challenge is never answered', async () => {
    for (const signature of [null, 'v0=' + '0'.repeat(64), sign(challenge, 'forger')]) {
      const res = await call(request({ raw: challenge, signature }));
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain('encryptedToken');
    }
  });

  it('DENY: a signed challenge whose token is not of Zoom\'s shape is not echoed', async () => {
    const odd = JSON.stringify({ event: 'endpoint.url_validation', payload: { plainToken: '<img src=x>' } });
    expect((await call(request({ raw: odd }))).statusCode).toBe(400);
  });
});

describe('DENY: a signed event is claimed once, and only for a declared account', () => {
  it('a replay, and Zoom\'s retry of an event already claimed, are refused', async () => {
    expect((await call(request())).statusCode).toBe(200);
    expect((await call(request())).statusCode).toBe(409);
    // A retry carries the same body under a later timestamp and its own signature: the claim is the body's.
    const later = String(NOW / 1000 + 30);
    expect((await call(request({ timestamp: later }))).statusCode).toBe(409);
    expect(refusalsCounted()).toEqual(['replay', 'replay']);
  });

  it('an event naming an undeclared account is refused and claims nothing', async () => {
    const raw = started({ payload: { account_id: 'SomeoneElse1', object: { id: '1' } } });
    expect((await call(request({ raw }))).statusCode).toBe(403);
    expect(refusalsCounted()).toEqual(['undeclared-account']);
    expect([...rows.keys()].some((k) => k.startsWith('ingress-once#'))).toBe(false);
  });

  it('a signed body that is not an event is refused', async () => {
    expect((await call(request({ raw: '[1,2]' }))).statusCode).toBe(400);
  });
});

describe('DENY: every control fails closed', () => {
  it('a paused connector reads nothing', async () => {
    paused = true;
    expect((await call(request())).statusCode).toBe(503);
    expect(secretReads).toEqual([]);
  });

  it('an oversized body and a query string are refused before the secret is read', async () => {
    expect((await call(request({ raw: started({ pad: 'x'.repeat(5000) }) }))).statusCode).toBe(413);
    expect((await call(request({ query: { a: 'b' } }))).statusCode).toBe(400);
    expect(secretReads).toEqual([]);
  });

  it('a secret or a limit store that cannot answer refuses (503)', async () => {
    secretDown = true;
    expect((await call(request())).statusCode).toBe(503);
    secretDown = false;
    __resetSecretCacheForTests();
    storeDown = true;
    expect((await call(request())).statusCode).toBe(503);
  });

  it('another connector\'s path is not served', async () => {
    expect((await call(request({ path: '/zoom/zoom-basic/events' }))).statusCode).toBe(404);
  });
});
