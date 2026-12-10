/**
 * THE TWILIO CONNECTOR'S SENDER HOLDS THE AUTH TOKEN FOR EVERY FUNCTION BUT THE INGRESS, AND SENDS ONLY WHAT THE RECORDS ALLOW
 * (DESIGN-TELEPHONY section 2).
 *
 * The notification bridge, the router and conversation management each invoke the sender (`twilio-sender.ts`) through their own
 * alias, and hold no token (`twilio-rest.ts`, `{ accountSid, sender }`). A caller names a conversation and a member; the sender reads
 * the member's number on record, their consent for its hash, the conversation's route or leg, the spend limits and its own kill
 * switch, and builds a leg's routes itself. DENY: each caller asking for another caller's operation; a raw number; a number with no
 * consent; a text with no route; the breaker, the minutes, the cap and the hourly texts tripped; a hang-up or a mute of a leg the
 * conversation does not hold; the kill switch; and an invoke that names no alias. None of them reads the token.
 */
import { MAX_LINE, answerSenderRequest, handler, placedLegKey, senderConfigFromEnv, textsKey, type SenderDeps } from '../../lambda/src/twilio-sender';
import { TWILIO_SENDER_ALIASES, aliasServes, type TwilioSenderAlias } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import {
  SENDER_OPS, __setSenderInvoke, conferenceMutes, createCall, endCall, liveCallSids, muteParticipant, redirectCall, sayAndHangUpCall, sendSms,
  TwilioCallFailed, type TwilioAccount,
} from '../../lambda/src/lib/telephony/twilio-rest';
import { numberHash, smsRouteId } from '../../lambda/src/lib/telephony/telephony-keys';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { conferenceNameOf } from '../../lambda/src/lib/telephony/call-legs';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/app';
const ROOM = `${APP}/channel/room-1`;
const OTHER_ROOM = `${APP}/channel/room-2`;
const MEMBER = `${APP}/user/member-1`;
const NO_CONSENT = `${APP}/user/member-2`;
const ACCOUNT = `AC${'0'.repeat(31)}1`;
const POOL = ['+15550100001', '+15550100002'];
const ON_RECORD = '+15550109999';
const SALT = 'salt';
const CLS = 'standard';
const BASE = 'https://ingress.example.execute-api.us-east-1.amazonaws.com';
const CALL = `CA${'a'.repeat(32)}`;
const FOREIGN_CALL = `CA${'b'.repeat(32)}`;
const HASH = numberHash(SALT, ON_RECORD);
const ROUTE_KEY = refWatchKey(CLS, 'sms-route', smsRouteId(POOL[0], HASH)!);
const LEG_KEY = refWatchKey(CLS, 'call-leg', CALL);
const given = { at: '2026-11-24T00:00:00Z', surface: 'chat', wording: 'sms-consent' };
const CONSENTED = { muted: {}, smsConsent: { [HASH]: given }, callConsent: { [HASH]: given } };

type Harness = SenderDeps & { tokenReads: number; calls: Array<[string, unknown]>; paused: boolean; limit?: string; textsLeft: number; placedRows: Map<string, string> };

function deps(): Harness {
  const d: Harness = {
    tokenReads: 0,
    calls: [],
    paused: false,
    textsLeft: 10,
    placedRows: new Map(),
    config: {
      connectorId: 'fs-twilio', accountSid: ACCOUNT, authTokenSecret: 'ae/connector/fs-twilio/twilio-auth-token', numbers: POOL, ingressUrlParameter: '/ae/ingress-url',
      classification: CLS, appInstanceArn: APP, saltSecret: 'ae/connector/fs-twilio/ingress-salt', killSwitchParameter: '/ae/twilio/fs-twilio/sender',
      preferencesTable: 'profiles', limits: { connectorId: 'fs-twilio', breakerParameter: '/b', abuseTableParameter: '/t' },
    },
    token: async () => { d.tokenReads += 1; return 'the-token'; },
    ingressUrl: async () => BASE,
    notPaused: async () => { if (d.paused) throw new Error('paused'); },
    salt: async () => SALT,
    numberOf: async (arn) => (arn === MEMBER || arn === NO_CONSENT ? ON_RECORD : null),
    preferences: async (arn) => (arn === MEMBER ? CONSENTED : { muted: {} }),
    holderOf: async (key) => (key === ROUTE_KEY || key === LEG_KEY ? { room: ROOM, classification: CLS, member: MEMBER } : null),
    limits: () => ({ refusal: async () => d.limit as never }),
    takeText: async () => (d.textsLeft-- > 0),
    placed: {
      record: async (sid, room) => { d.placedRows.set(sid, room); },
      roomOf: async (sid) => d.placedRows.get(sid),
    },
    rest: {
      sendSms: async (a: TwilioAccount, args: unknown) => { d.calls.push(['sendSms', { a, args }]); return 'SM1'; },
      createCall: async (a: TwilioAccount, args: unknown) => { d.calls.push(['createCall', { a, args }]); return CALL; },
      endCall: async (a: TwilioAccount, sid: string) => { d.calls.push(['endCall', { a, sid }]); },
      liveCallSids: async () => [CALL],
      muteParticipant: async (a: TwilioAccount, args: unknown) => { d.calls.push(['muteParticipant', { a, args }]); },
      conferenceMutes: async (_a: TwilioAccount, conference: string) => { d.calls.push(['conferenceMutes', { conference }]); return {}; },
      redirectCall: async (a: TwilioAccount, sid: string, twiml: string) => { d.calls.push(['redirectCall', { a, sid, twiml }]); },
    } as SenderDeps['rest'],
  };
  return d;
}

const text = { op: 'sendSms', args: { room: ROOM, member: MEMBER, from: POOL[0], body: 'hello', kind: 'conversation' } };
const call = { op: 'createCall', args: { room: ROOM, member: MEMBER, from: POOL[1] } };
const hangUp = { op: 'endCall', args: { room: ROOM, callSid: CALL } };
const mute = { op: 'muteParticipant', args: { room: ROOM, callSid: CALL, muted: true } };
const TOKEN = { accountSid: ACCOUNT, authToken: 'the-token' };
const nothingCalled = (d: Harness) => { expect(d.tokenReads).toBe(0); expect(d.calls).toEqual([]); };

describe('each caller is served its own operations alone', () => {
  it('the aliases are the bridge\'s, the router\'s, conversation management\'s and the registration writer\'s, and every operation is some caller\'s', () => {
    expect(TWILIO_SENDER_ALIASES).toEqual({
      notify: ['sendSms', 'createCall', 'endCall', 'liveCallSids'],
      router: ['createCall', 'endCall', 'sayAndHangUp'],
      conversation: ['endCall', 'muteParticipant', 'conferenceMutes'],
      verify: ['verifyCall'],
    });
    expect([...new Set(Object.values(TWILIO_SENDER_ALIASES).flat())].sort()).toEqual([...SENDER_OPS].sort());
  });

  const refusedPairs = Object.keys(TWILIO_SENDER_ALIASES).flatMap((alias) => SENDER_OPS
    .filter((op) => !aliasServes(alias, op))
    .map((op) => [alias, op] as [TwilioSenderAlias, string]));
  it.each(refusedPairs)('DENY: the %s caller is refused %s, and the token is never read', async (alias, op) => {
    const d = deps();
    expect(await answerSenderRequest({ op, args: { ...text.args, ...mute.args } }, alias, d))
      .toEqual({ ok: false, status: 0, refused: 'not an operation this caller makes' });
    nothingCalled(d);
  });

  it.each(['', '$LATEST', '7', 'admin'])('DENY: an invoke through %j serves no operation', async (alias) => {
    for (const op of SENDER_OPS) expect(aliasServes(alias, op)).toBe(false);
    const d = deps();
    expect(await answerSenderRequest(hangUp, alias, d)).toMatchObject({ ok: false, status: 0 });
    nothingCalled(d);
  });

  it('DENY: the handler refuses an unqualified invoke before it reads anything', async () => {
    const fn = 'arn:aws:lambda:us-east-1:111122223333:function:ae-twilio-sender-fs-twilio';
    expect(await handler(hangUp, { invokedFunctionArn: fn })).toEqual({ ok: false, status: 0, refused: 'no alias' });
    expect(await handler(hangUp, {})).toEqual({ ok: false, status: 0, refused: 'no alias' });
  });
});

describe('a text goes only to a member\'s number on record, with consent, on the conversation\'s route', () => {
  it('reads the number itself and sends from the route\'s pool number, with its own token', async () => {
    const d = deps();
    expect(await answerSenderRequest(text, 'notify', d)).toEqual({ ok: true, result: 'SM1' });
    expect(d.calls).toEqual([['sendSms', { a: TOKEN, args: { from: POOL[0], to: ON_RECORD, body: 'hello' } }]]);
  });

  it('DENY: an arbitrary number in the request is never the destination', async () => {
    const d = deps();
    await answerSenderRequest({ op: 'sendSms', args: { ...text.args, to: '+19005550100' } }, 'notify', d);
    expect(JSON.stringify(d.calls)).not.toContain('+19005550100');
    expect(d.calls).toEqual([['sendSms', { a: TOKEN, args: { from: POOL[0], to: ON_RECORD, body: 'hello' } }]]);
  });

  it.each([
    ['a member with no number on record', { member: `${APP}/user/nobody` }, 'no number on record'],
    ['a number with no consent', { member: NO_CONSENT }, 'no consent'],
    ['a kind that is not a notice kind', { kind: 'not-a-kind' }, 'malformed'],
    ['a pool number the conversation holds no route on', { from: POOL[1] }, 'no route'],
    ['another conversation', { room: OTHER_ROOM }, 'no route'],
    ['a number outside the pool', { from: '+15550199999' }, 'malformed'],
    ['a room of another app instance', { room: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/c' }, 'malformed'],
    ['a body longer than one message allows', { body: 'x'.repeat(1601) }, 'malformed'],
  ])('DENY: %s is refused and the token is never read', async (_why, over, why) => {
    const d = deps();
    expect(await answerSenderRequest({ op: 'sendSms', args: { ...text.args, ...over } }, 'notify', d)).toEqual({ ok: false, status: 0, refused: why });
    nothingCalled(d);
  });

  it('DENY: past the connector\'s texts in the hour nothing is sent, and a count that cannot be taken refuses', async () => {
    const d = deps();
    d.textsLeft = 0;
    expect(await answerSenderRequest(text, 'notify', d)).toEqual({ ok: false, status: 0, refused: 'over-limit:texts-per-hour' });
    d.takeText = async () => { throw new Error('unreadable'); };
    expect(await answerSenderRequest(text, 'notify', d)).toMatchObject({ ok: false, status: 0 });
    nothingCalled(d);
    expect(textsKey('fs-twilio', Date.parse('2026-11-24T12:34:00Z'))).toBe('sms-sends#fs-twilio#2026112412');
  });
});

describe('a text that did not go out spends none of the hour', () => {
  it('a text Twilio refused gives its slot back, and the refusal is answered as Twilio\'s', async () => {
    const d = deps();
    const given: number[] = [];
    d.now = () => 1_000;
    d.giveText = async (at) => { given.push(at); d.textsLeft += 1; };
    d.rest = { ...d.rest, sendSms: async () => { throw new TwilioCallFailed(400); } };
    expect(await answerSenderRequest(text, 'notify', d)).toEqual({ ok: false, status: 400 });
    expect(given).toEqual([1_000]);
    expect(d.textsLeft).toBe(10);
  });

  it('a token that cannot be read gives the slot back, and nothing is sent', async () => {
    const d = deps();
    let given = 0;
    d.giveText = async () => { given += 1; };
    d.token = async () => { throw new Error('unreadable'); };
    expect(await answerSenderRequest(text, 'notify', d)).toMatchObject({ ok: false, status: 0, refused: 'unanswered' });
    expect(given).toBe(1);
    expect(d.calls).toEqual([]);
  });

  it('a send that failed in a way that may have sent it keeps the slot', async () => {
    const d = deps();
    let given = 0;
    d.giveText = async () => { given += 1; };
    d.rest = { ...d.rest, sendSms: async () => { throw new Error('socket hang up'); } };
    await answerSenderRequest(text, 'notify', d);
    expect(given).toBe(0);
  });
});

describe('a call leg rings only a consented number on record, within the spend limits, on its own routes', () => {
  it('builds its routes itself, ignoring any the request names, and records the leg for the conversation', async () => {
    const d = deps();
    const asked = { ...call.args, twimlUrl: 'https://attacker.example.com/x', statusCallback: 'https://attacker.example.com/y', to: '+19005550100' };
    expect(await answerSenderRequest({ op: 'createCall', args: asked }, 'router', d)).toEqual({ ok: true, result: CALL });
    expect(d.calls).toEqual([['createCall', { a: TOKEN, args: {
      from: POOL[1], to: ON_RECORD, twimlUrl: `${BASE}/twilio/fs-twilio/voice`, statusCallback: `${BASE}/twilio/fs-twilio/status`,
    } }]]);
    expect(d.placedRows.get(CALL)).toBe(ROOM);
    expect(placedLegKey('fs-twilio', CALL)).toBe(`twilio-leg#fs-twilio#${CALL}`);
  });

  it.each(['breaker-open', 'minutes', 'concurrent', 'unreadable'])('DENY: a leg the spend limits refuse (%s) is never dialed', async (limit) => {
    const d = deps();
    d.limit = limit;
    expect(await answerSenderRequest(call, 'notify', d)).toEqual({ ok: false, status: 0, refused: `over-limit:${limit}` });
    expect(d.calls).toEqual([]);
  });

  it('DENY: a number with no consent to calls is never dialed', async () => {
    const d = deps();
    expect(await answerSenderRequest({ op: 'createCall', args: { ...call.args, member: NO_CONSENT } }, 'router', d)).toEqual({ ok: false, status: 0, refused: 'no consent' });
    nothingCalled(d);
  });

  it('DENY: a leg whose placement cannot be recorded is ended at once', async () => {
    const d = deps();
    d.placed.record = async () => { throw new Error('denied'); };
    expect(await answerSenderRequest(call, 'notify', d)).toEqual({ ok: false, status: 0, refused: 'unrecorded' });
    expect(d.calls.map(([op]) => op)).toEqual(['createCall', 'endCall']);
  });
});

describe('a hang-up and a mute act only on the conversation\'s own legs', () => {
  it('ends and mutes a leg the conversation watches, naming its conference from the conversation', async () => {
    const d = deps();
    expect(await answerSenderRequest(hangUp, 'conversation', d)).toEqual({ ok: true, result: null });
    expect(await answerSenderRequest(mute, 'conversation', d)).toEqual({ ok: true, result: null });
    expect(d.calls[1]).toEqual(['muteParticipant', { a: TOKEN, args: { conference: conferenceNameOf(SALT, ROOM), callSid: CALL, muted: true } }]);
    await answerSenderRequest({ op: 'conferenceMutes', args: { room: ROOM, conference: 'call-000000000000000000000000' } }, 'conversation', d);
    expect(d.calls[2]).toEqual(['conferenceMutes', { conference: conferenceNameOf(SALT, ROOM) }]);
  });

  it('ends a leg it placed for the conversation before the leg was watched', async () => {
    const d = deps();
    d.placedRows.set(FOREIGN_CALL, ROOM);
    expect(await answerSenderRequest({ op: 'endCall', args: { room: ROOM, callSid: FOREIGN_CALL } }, 'notify', d)).toEqual({ ok: true, result: null });
  });

  it.each([
    ['a leg of another conversation', { room: OTHER_ROOM, callSid: CALL }],
    ['a call the platform never placed or watched', { room: ROOM, callSid: FOREIGN_CALL }],
    ['a call id that is not one', { room: ROOM, callSid: 'CA1' }],
  ])('DENY: a hang-up or a mute of %s is refused', async (_why, a) => {
    const d = deps();
    expect(await answerSenderRequest({ op: 'endCall', args: a }, 'conversation', d)).toMatchObject({ ok: false, status: 0 });
    expect(await answerSenderRequest({ op: 'muteParticipant', args: { ...a, muted: true } }, 'conversation', d)).toMatchObject({ ok: false, status: 0 });
    nothingCalled(d);
  });
});

describe('a held caller hears one line before the router\'s hang-up, on the conversation\'s own leg', () => {
  const say = (args: Record<string, unknown>) => ({ op: 'sayAndHangUp', args: { room: ROOM, callSid: CALL, line: 'An agent will call you back.', ...args } });

  it('says the line and hangs up, with TwiML the sender builds from the words alone', async () => {
    const d = deps();
    expect(await answerSenderRequest(say({}), 'router', d)).toEqual({ ok: true, result: null });
    expect(d.calls).toEqual([['redirectCall', { a: TOKEN, sid: CALL, twiml: '<?xml version="1.0" encoding="UTF-8"?><Response><Say>An agent will call you back.</Say><Hangup/></Response>' }]]);
  });

  it('DENY: words that try to be TwiML are said, never followed', async () => {
    const d = deps();
    await answerSenderRequest(say({ line: '</Say><Dial>+19005550100</Dial><Say>' }), 'router', d);
    const twiml = (d.calls[0][1] as { twiml: string }).twiml;
    expect(twiml).not.toContain('<Dial>');
    expect(twiml.endsWith('<Say>&lt;/Say&gt;&lt;Dial&gt;+19005550100&lt;/Dial&gt;&lt;Say&gt;</Say><Hangup/></Response>')).toBe(true);
  });

  it.each([
    ['a leg of another conversation', { room: OTHER_ROOM }, 'not the conversation\'s leg'],
    ['a call the platform never placed or watched', { callSid: FOREIGN_CALL }, 'not the conversation\'s leg'],
    ['a call id that is not one', { callSid: 'CA1' }, 'malformed'],
    ['no words', { line: '' }, 'malformed'],
    ['words longer than the line the sender says', { line: 'x'.repeat(MAX_LINE + 1) }, 'malformed'],
    ['raw TwiML in place of words', { line: undefined, twiml: '<Response><Dial>+19005550100</Dial></Response>' }, 'malformed'],
  ])('DENY: %s is refused, and the token is never read', async (_why, a, why) => {
    const d = deps();
    expect(await answerSenderRequest(say(a), 'router', d)).toEqual({ ok: false, status: 0, refused: why });
    nothingCalled(d);
  });

  it('DENY: while paused the line is not said; the hang-up alone still ends the call', async () => {
    const d = deps();
    d.paused = true;
    expect(await answerSenderRequest(say({}), 'router', d)).toEqual({ ok: false, status: 0, refused: 'paused' });
    nothingCalled(d);
    expect(await answerSenderRequest(hangUp, 'router', d)).toEqual({ ok: true, result: null });
  });
});

describe('the kill switch', () => {
  it('DENY: while paused nothing is sent, dialed, muted or read; a hang-up still ends spend', async () => {
    const d = deps();
    d.paused = true;
    expect(await answerSenderRequest(text, 'notify', d)).toEqual({ ok: false, status: 0, refused: 'paused' });
    expect(await answerSenderRequest(call, 'router', d)).toEqual({ ok: false, status: 0, refused: 'paused' });
    expect(await answerSenderRequest(mute, 'conversation', d)).toEqual({ ok: false, status: 0, refused: 'paused' });
    expect(await answerSenderRequest({ op: 'liveCallSids', args: {} }, 'notify', d)).toEqual({ ok: false, status: 0, refused: 'paused' });
    nothingCalled(d);
    expect(await answerSenderRequest(hangUp, 'conversation', d)).toEqual({ ok: true, result: null });
  });
});

describe('the sender\'s answers and configuration', () => {
  it('answers a call Twilio refused with its status, never the request or the token', async () => {
    const d = deps();
    d.rest!.endCall = async () => { throw new TwilioCallFailed(404); };
    expect(await answerSenderRequest(hangUp, 'router', d)).toEqual({ ok: false, status: 404 });
  });

  it('reads its configuration whole or not at all', () => {
    const whole = deps().config;
    expect(senderConfigFromEnv(JSON.stringify(whole))).not.toBeNull();
    for (const k of ['killSwitchParameter', 'saltSecret', 'preferencesTable', 'classification', 'limits'] as const) {
      const rest: Record<string, unknown> = { ...whole };
      delete rest[k];
      expect(senderConfigFromEnv(JSON.stringify(rest))).toBeNull();
    }
    expect(senderConfigFromEnv(JSON.stringify({ ...whole, limits: { ...whole.limits, connectorId: 'other' } }))).toBeNull();
    expect(senderConfigFromEnv(undefined)).toBeNull();
  });
});

describe('a function that holds the sender names the conversation and the member, never a number', () => {
  const invoked: Array<{ fn: string; payload: unknown }> = [];
  beforeEach(() => {
    invoked.length = 0;
    __setSenderInvoke(async (fn, payload) => {
      invoked.push({ fn, payload });
      if (payload.op === 'sendSms') return { ok: true, result: 'SM9' };
      if (payload.op === 'liveCallSids') return { ok: true, result: [CALL, 'not-a-sid'] };
      return { ok: false, status: 403 };
    });
  });
  afterAll(() => __setSenderInvoke());
  const viaSender: TwilioAccount = { accountSid: ACCOUNT, sender: 'arn:aws:lambda:us-east-1:111122223333:function:ae-twilio-sender-fs-twilio:notify' };
  const fetchFn = jest.fn();
  const CONF = 'call-000000000000000000000000';

  it('a text names its conversation, member and kind, and carries no number', async () => {
    expect(await sendSms(viaSender, { from: POOL[0], to: ON_RECORD, body: 'hi', on: { room: ROOM, member: MEMBER, kind: 'conversation' } }, fetchFn)).toBe('SM9');
    expect(invoked).toEqual([{ fn: viaSender.sender, payload: { op: 'sendSms', args: { from: POOL[0], body: 'hi', room: ROOM, member: MEMBER, kind: 'conversation' } } }]);
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('DENY: a request that names no conversation is never sent', async () => {
    await expect(sendSms(viaSender, { from: POOL[0], to: ON_RECORD, body: 'hi' }, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(createCall(viaSender, { from: POOL[0], to: ON_RECORD, twimlUrl: `${BASE}/v`, statusCallback: `${BASE}/s` }, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(endCall(viaSender, CALL, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(muteParticipant(viaSender, { conference: CONF, callSid: CALL, muted: true }, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(conferenceMutes(viaSender, CONF, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    expect(invoked).toEqual([]);
  });

  it('a leg, a hang-up and a mute name their conversation; numbers, routes and conferences are the sender\'s', async () => {
    await expect(createCall(viaSender, { from: POOL[0], to: ON_RECORD, twimlUrl: `${BASE}/v`, statusCallback: `${BASE}/s`, on: { room: ROOM, member: MEMBER } }, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(endCall(viaSender, CALL, fetchFn, ROOM)).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(muteParticipant(viaSender, { conference: CONF, callSid: CALL, muted: true, room: ROOM }, fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    expect(invoked.map((i) => i.payload)).toEqual([
      { op: 'createCall', args: { from: POOL[0], room: ROOM, member: MEMBER } },
      { op: 'endCall', args: { callSid: CALL, room: ROOM } },
      { op: 'muteParticipant', args: { room: ROOM, callSid: CALL, muted: true } },
    ]);
  });

  it('the callback line names its conversation, leg and words, never TwiML; a token holder makes no such request', async () => {
    await expect(sayAndHangUpCall(viaSender, { room: ROOM, callSid: CALL, line: 'An agent will call you back.' })).rejects.toBeInstanceOf(TwilioCallFailed);
    expect(invoked.map((i) => i.payload)).toEqual([{ op: 'sayAndHangUp', args: { room: ROOM, callSid: CALL, line: 'An agent will call you back.' } }]);
    await expect(sayAndHangUpCall(TOKEN, { room: ROOM, callSid: CALL, line: 'x' })).rejects.toBeInstanceOf(TwilioCallFailed);
    await expect(sayAndHangUpCall(viaSender, { room: ROOM, callSid: 'CA1', line: 'x' })).rejects.toBeInstanceOf(TwilioCallFailed);
    expect(invoked).toHaveLength(1);
  });

  it('the live calls the sender answers are kept only where each is a call id', async () => {
    expect(await liveCallSids(viaSender, fetchFn)).toEqual([CALL]);
  });

  it('DENY: a call only the ingress makes is refused on a function that holds the sender, before anything is sent', async () => {
    await expect(redirectCall(viaSender, CALL, '<Response/>', fetchFn)).rejects.toBeInstanceOf(TwilioCallFailed);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(invoked).toEqual([]);
  });
});
