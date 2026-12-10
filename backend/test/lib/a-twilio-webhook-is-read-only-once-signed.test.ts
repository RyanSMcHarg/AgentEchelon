/**
 * A TWILIO WEBHOOK IS READ ONLY ONCE SIGNED (SPEC-TELEPHONY FR2, FR11; ADR-056 decision 3; DESIGN-TELEPHONY section 2).
 *
 * `twilio-ingress.ts` runs every control before a delivery reaches its receiver, and each fails closed:
 *  - the signature is Twilio's: Base64 HMAC-SHA1 of the full URL and the sorted parameters, with the connector's auth token;
 *  - DENY: an unsigned request, a request signed with another token, for another URL, or with a parameter changed after signing;
 *  - DENY: a processed delivery sent again (a replay) is refused, keyed on what Twilio signed alone (a text by its MessageSid, a call's
 *    events by the call and the signature), so changing the unsigned idempotency
 *    header does not pass it;
 *  - a delivery that was not processed (a receiver that failed, a per-caller refusal) is given back, so Twilio's retry is processed;
 *  - DENY: an oversized body or a query string is refused before the secret is read; a paused route refuses everything;
 *  - DENY: an address over the per-IP limit of unsigned requests is refused; signed deliveries are never counted by address;
 *  - DENY: an outside party over the per-caller limit is refused; a delivery naming no outside party (a transcription, a
 *    recording, a leg the platform dialed from its own number, a status) is counted by no caller;
 *  - a limit store that cannot answer refuses (503);
 *  - a verified delivery of a kind with no receiver changes nothing (404), and one with a receiver reaches it once.
 */
import { createHmac } from 'crypto';
import { handleTwilioWebhook, routeOf, type TwilioIngressConfig, type VerifiedDelivery } from '../../lambda/src/twilio-ingress';
import { parseFormBody, twilioSignature, verifyTwilioSignature } from '../../lambda/src/lib/telephony/twilio-signature';
import { __resetKillSwitchCacheForTests, __resetLaterParametersForTests, __resetSecretCacheForTests } from '../../lambda/src/lib/guest-abuse';

const TOKEN = 'auth-token-of-the-connector';
const HOST = 'abc123.execute-api.us-east-1.amazonaws.com';
const PATH = '/twilio/fs-twilio/sms';
const CONFIG: TwilioIngressConfig = {
  connectorId: 'fs-twilio',
  authTokenSecret: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:twilio-auth',
  killSwitchParameter: '/ae/ingress/twilio/fs-twilio/kill-switch',
  abuseTableParameter: '/ae/shared/abuse-controls',
  saltSecret: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:twilio-salt',
  perIpLimit: { max: 3, windowMinutes: 1 },
  perCallerLimit: { max: 2, windowMinutes: 1 },
  maxBodyBytes: 2048,
  replayWindowSeconds: 600,
};

let paused = false;
let storeDown = false;
let secretReads: string[] = [];
let rows: Map<string, Record<string, unknown>>;
const ssm = { send: async (cmd: any) => {
  const name = cmd.input.Name;
  if (name === CONFIG.killSwitchParameter) return { Parameter: { Value: JSON.stringify({ paused }) } };
  if (name === CONFIG.abuseTableParameter) return { Parameter: { Value: 'abuse' } };
  throw Object.assign(new Error('no such parameter'), { name: 'ParameterNotFound' });
} };
const secrets = { send: async (cmd: any) => {
  secretReads.push(cmd.input.SecretId);
  return { SecretString: cmd.input.SecretId === CONFIG.authTokenSecret ? TOKEN : 'salt-value' };
} };
/** The limit table, with the conditions the controls write under. */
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
  expect(ConditionExpression).toBe('attribute_not_exists(n) OR n < :max');
  if (row && (row.n as number) >= v[':max']) refuse();
  rows.set(Key.pk, { n: ((row?.n as number) ?? 0) + 1 });
  return {};
} };

const delivered: VerifiedDelivery[] = [];
let failNext = 0;
const take = async (d: VerifiedDelivery) => {
  if (failNext > 0) { failNext -= 1; throw new Error('the receiver failed'); }
  delivered.push(d);
  return {};
};
const receivers = { sms: take, voice: take, status: take, transcription: take, voicemail: take };

const FORM = { MessageSid: 'SM1', From: '+15550100001', To: '+15550100002', Body: 'Side door, 4417' };
const body = (form: Record<string, string> = FORM) => new URLSearchParams(form).toString();
const sign = (form: Record<string, string> = FORM, token = TOKEN, url = `https://${HOST}${PATH}`) =>
  twilioSignature(token, url, parseFormBody(body(form)));
const event = (over: { form?: Record<string, string>; signature?: string | null; path?: string; idem?: string; ip?: string; query?: Record<string, string>; raw?: string } = {}) => ({
  httpMethod: 'POST',
  path: over.path ?? PATH,
  body: over.raw ?? body(over.form),
  isBase64Encoded: false,
  queryStringParameters: over.query ?? null,
  headers: {
    'content-type': 'application/x-www-form-urlencoded',
    ...(over.signature === null ? {} : { 'x-twilio-signature': over.signature ?? sign(over.form) }),
    'i-twilio-idempotency-token': over.idem ?? 'idem-1',
  },
  requestContext: { domainName: HOST, identity: { sourceIp: over.ip ?? '203.0.113.7' } },
});
const call = (e: unknown, only: Partial<typeof receivers> = receivers) => handleTwilioWebhook(e, { config: CONFIG, ssm, secrets, doc, receivers: only, now: () => 1_800_000_000_000 });

beforeEach(() => {
  paused = false;
  storeDown = false;
  secretReads = [];
  rows = new Map();
  delivered.length = 0;
  failNext = 0;
  __resetKillSwitchCacheForTests();
  __resetLaterParametersForTests();
  __resetSecretCacheForTests();
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe("Twilio's signature", () => {
  it('is the Base64 HMAC-SHA1 of the URL followed by each parameter name and value, the names sorted', () => {
    const params = parseFormBody('To=%2B1555&From=%2B1666&Body=hi');
    const expected = createHmac('sha1', TOKEN).update('https://h/p' + 'Bodyhi' + 'From+1666' + 'To+1555').digest('base64');
    expect(twilioSignature(TOKEN, 'https://h/p', params)).toBe(expected);
    expect(verifyTwilioSignature(TOKEN, 'https://h/p', params, expected)).toBe(true);
  });

  it('DENY: an empty token, an absent header and a header of another length verify nothing', () => {
    const params = parseFormBody('A=1');
    expect(verifyTwilioSignature('', 'https://h/p', params, twilioSignature('', 'https://h/p', params))).toBe(false);
    expect(verifyTwilioSignature(TOKEN, 'https://h/p', params, undefined)).toBe(false);
    expect(verifyTwilioSignature(TOKEN, 'https://h/p', params, 'short')).toBe(false);
  });

  it('takes its connector and kind from the path alone', () => {
    expect(routeOf('/twilio/fs-twilio/sms')).toEqual({ connectorId: 'fs-twilio', kind: 'sms' });
    expect(routeOf('/twilio/fs-twilio/fax')).toBeNull();
    expect(routeOf('/twilio/FS/sms')).toBeNull();
  });
});

describe('a Twilio webhook is read only once signed', () => {
  it('a signed delivery reaches its receiver once, with its parameters, and is answered with TwiML', async () => {
    const res = await call(event());
    expect(res).toMatchObject({ statusCode: 200, headers: { 'Content-Type': 'text/xml' } });
    expect(res.body).toContain('<Response/>');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].params.get('Body')).toEqual(['Side door, 4417']);
  });

  it('DENY: an unsigned request is refused and reaches no receiver', async () => {
    expect((await call(event({ signature: null }))).statusCode).toBe(403);
    expect(delivered).toEqual([]);
  });

  it('DENY: a request signed with another token, for another URL, or changed after signing is refused', async () => {
    expect((await call(event({ signature: sign(FORM, 'another-token') }))).statusCode).toBe(403);
    expect((await call(event({ signature: sign(FORM, TOKEN, `https://${HOST}/twilio/fs-twilio/voice`) }))).statusCode).toBe(403);
    expect((await call(event({ signature: sign(FORM), raw: body({ ...FORM, Body: 'Front door' }) }))).statusCode).toBe(403);
    expect(delivered).toEqual([]);
  });

  it('DENY: a signed delivery sent again is refused as a replay, whatever unsigned idempotency header rides with it', async () => {
    expect((await call(event())).statusCode).toBe(200);
    expect((await call(event())).statusCode).toBe(409);
    expect((await call(event({ idem: 'a-changed-unsigned-header' }))).statusCode).toBe(409);
    expect(delivered).toHaveLength(1);
  });

  /**
   * L7: A TEXT IS TAKEN ONCE BY ITS SIGNED `MessageSid`, remembered past any replay window (`RESOURCE_CLAIM_SECONDS`), so a captured
   * text replayed a day, a week or a month later is still refused. A call's events, several to one `CallSid`, each pass once.
   */
  it('DENY: a text replayed long after its replay window is refused by its MessageSid', async () => {
    const text = { ...FORM, MessageSid: `SM${'a1'.repeat(16)}` };
    const at = (ms: number) => handleTwilioWebhook(event({ form: text }), { config: CONFIG, ssm, secrets, doc, receivers, now: () => ms });
    expect((await at(1_800_000_000_000)).statusCode).toBe(200);
    // CONFIG's replay window is 600 s; thirty days later the text is still taken.
    expect((await at(1_800_000_000_000 + 30 * 24 * 3600 * 1000)).statusCode).toBe(409);
    expect(delivered).toHaveLength(1);
  });

  it('keys a text by its MessageSid for the resource window, and a call\'s status events by the call and the signature', () => {
    const { onceOf, RESOURCE_CLAIM_SECONDS } = require('../../lambda/src/twilio-ingress');
    const sms = onceOf('sms', parseFormBody(body({ MessageSid: `SM${'0'.repeat(32)}`, Body: 'a' })), 'sig-a', 600);
    const sameSidOtherSignature = onceOf('sms', parseFormBody(body({ MessageSid: `SM${'0'.repeat(32)}`, Body: 'a' })), 'sig-b', 600);
    expect(sms).toEqual(sameSidOtherSignature);
    expect(sms.ttlSeconds).toBe(RESOURCE_CLAIM_SECONDS);
    expect(RESOURCE_CLAIM_SECONDS).toBeGreaterThan(365 * 24 * 3600);
    const ringing = onceOf('status', parseFormBody(body({ CallSid: `CA${'0'.repeat(32)}`, CallStatus: 'ringing' })), 'sig-r', 600);
    const completed = onceOf('status', parseFormBody(body({ CallSid: `CA${'0'.repeat(32)}`, CallStatus: 'completed' })), 'sig-c', 600);
    expect(ringing.once).not.toBe(completed.once);
    expect(ringing.ttlSeconds).toBe(600);
    // A resource id of another shape is not trusted as one: the signature keys it.
    expect(onceOf('sms', parseFormBody(body({ MessageSid: 'SM1' })), 'sig-x', 600).ttlSeconds).toBe(600);
  });

  it('DENY: an oversized body and a query string are refused before the auth token is read', async () => {
    expect((await call(event({ raw: `Body=${'x'.repeat(3000)}` }))).statusCode).toBe(413);
    expect((await call(event({ query: { a: '1' } }))).statusCode).toBe(400);
    expect(secretReads).not.toContain(CONFIG.authTokenSecret);
    expect(delivered).toEqual([]);
  });

  it('DENY: a paused route refuses a signed delivery', async () => {
    paused = true;
    expect((await call(event())).statusCode).toBe(503);
    expect(delivered).toEqual([]);
  });

  it('DENY: an address over the per-IP limit of unsigned requests is answered 429, and every unsigned request is refused', async () => {
    for (let i = 0; i < 3; i++) expect((await call(event({ idem: `u-${i}`, signature: sign(FORM, 'another-token') }))).statusCode).toBe(403);
    const over = await call(event({ idem: 'u-4', signature: sign(FORM, 'another-token') }));
    expect(over.statusCode).toBe(429);
    expect(over.headers['Retry-After']).toBeDefined();
    expect(delivered).toEqual([]);
  });

  it("signed deliveries are never counted by address: Twilio's shared address carries every call's traffic", async () => {
    for (let i = 0; i < 6; i++) {
      expect((await call(event({ idem: `i-${i}`, form: { ...FORM, MessageSid: `SM-ip-${i}`, From: `+1555010010${i}` } }))).statusCode).toBe(200);
    }
    expect(delivered).toHaveLength(6);
    expect([...rows.keys()].filter((k) => k.startsWith('ingress-ip#'))).toEqual([]);
  });

  it('DENY: over the per-caller limit is refused, from any address', async () => {
    for (let i = 0; i < 2; i++) expect((await call(event({ idem: `c-${i}`, ip: `198.51.100.${i}`, form: { ...FORM, MessageSid: `SM-c-${i}` } }))).statusCode).toBe(200);
    expect((await call(event({ idem: 'c-3', ip: '198.51.100.9', form: { ...FORM, MessageSid: 'SM-c-3' } }))).statusCode).toBe(429);
    expect(delivered).toHaveLength(2);
  });

  it('a delivery about a call names no outside party and is counted by no caller: transcriptions, recordings, legs dialed, statuses', async () => {
    const at = (kind: string, form: Record<string, string>, idem: string) => {
      const url = `https://${HOST}/twilio/fs-twilio/${kind}`;
      return event({ path: `/twilio/fs-twilio/${kind}`, form, idem, signature: twilioSignature(TOKEN, url, parseFormBody(body(form))) });
    };
    const sid = `CA${'a'.repeat(32)}`;
    // Twilio's real-time transcription callback and a <Record>'s recording status callback carry no From at all.
    const transcription = { AccountSid: `AC${'b'.repeat(32)}`, CallSid: sid, TranscriptionEvent: 'transcription-content', Final: 'true', TranscriptionData: '{"transcript":"hello"}' };
    const recording = { AccountSid: `AC${'b'.repeat(32)}`, CallSid: sid, RecordingSid: `RE${'c'.repeat(32)}`, RecordingStatus: 'completed' };
    // Every leg the platform dials carries the deployment's own pool number as From.
    const dialed = { CallSid: sid, From: '+15550100002', To: '+15550100001', Direction: 'outbound-api', CallStatus: 'in-progress' };
    for (let i = 0; i < 4; i++) {
      expect((await call(at('transcription', { ...transcription, SequenceId: String(i) }, `t-${i}`))).statusCode).toBe(200);
      expect((await call(at('voicemail', { ...recording, RecordingDuration: String(i) }, `v-${i}`))).statusCode).toBe(200);
      expect((await call(at('voice', { ...dialed, Digits: String(i) }, `d-${i}`))).statusCode).toBe(200);
      expect((await call(at('status', { ...dialed, SequenceNumber: String(i) }, `s-${i}`))).statusCode).toBe(200);
    }
    expect(delivered).toHaveLength(16);
    expect([...rows.keys()].filter((k) => k.startsWith('ingress-caller#'))).toEqual([]);
  });

  it('DENY: a call the carrier delivered inbound is counted by its caller', async () => {
    const url = `https://${HOST}/twilio/fs-twilio/voice`;
    const inbound = (i: number) => {
      const form = { CallSid: `CA${String(i).repeat(32)}`, From: '+15550100009', To: '+15550100002', Direction: 'inbound' };
      return event({ path: '/twilio/fs-twilio/voice', form, idem: `in-${i}`, signature: twilioSignature(TOKEN, url, parseFormBody(body(form))) });
    };
    expect((await call(inbound(1))).statusCode).toBe(200);
    expect((await call(inbound(2))).statusCode).toBe(200);
    expect((await call(inbound(3))).statusCode).toBe(429);
    expect(delivered).toHaveLength(2);
  });

  it('a delivery whose receiver failed is given back, so the retry Twilio sends with the same token is processed, once', async () => {
    failNext = 1;
    expect((await call(event())).statusCode).toBe(500);
    expect(delivered).toEqual([]);
    expect((await call(event())).statusCode).toBe(200);
    expect(delivered).toHaveLength(1);
    expect((await call(event())).statusCode).toBe(409);
    expect(delivered).toHaveLength(1);
  });

  it('a delivery the per-caller limit refused is given back, so its retry is processed once the window allows', async () => {
    for (let i = 0; i < 2; i++) expect((await call(event({ idem: `w-${i}`, form: { ...FORM, MessageSid: `SM-w-${i}` } }))).statusCode).toBe(200);
    expect((await call(event({ idem: 'w-3', form: { ...FORM, MessageSid: 'SM-w-3' } }))).statusCode).toBe(429);
    const later = (e: unknown) => handleTwilioWebhook(e, { config: CONFIG, ssm, secrets, doc, receivers, now: () => 1_800_000_000_000 + 60_000 });
    expect((await later(event({ idem: 'w-3', form: { ...FORM, MessageSid: 'SM-w-3' } }))).statusCode).toBe(200);
    expect(delivered.map((d) => d.params.get('MessageSid')?.[0])).toEqual(['SM-w-0', 'SM-w-1', 'SM-w-3']);
  });

  it('DENY: a limit store that cannot answer refuses rather than letting the delivery through', async () => {
    storeDown = true;
    expect((await call(event())).statusCode).toBe(503);
    expect(delivered).toEqual([]);
  });

  it('DENY: a verified delivery of a kind with no receiver changes nothing, and another connector\'s path is not served', async () => {
    const voice = `https://${HOST}/twilio/fs-twilio/voice`;
    expect((await call(event({ path: '/twilio/fs-twilio/voice', signature: sign(FORM, TOKEN, voice) }), { sms: take })).statusCode).toBe(404);
    expect((await call(event({ path: '/twilio/other/sms' }))).statusCode).toBe(404);
    expect(delivered).toEqual([]);
  });
});
