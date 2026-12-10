/**
 * A REMOVED MEMBER'S CALL LEG IS HUNG UP (DESIGN-TELEPHONY section 7; SPEC-TELEPHONY FR5).
 *
 *  - When a member leaves or is removed, each live leg naming them is hung up through the connector (`endCall`), then its key
 *    released; nobody else's leg is touched. When the conversation archives, every live leg is hung up.
 *  - Each leg is ended once: a repeat finds no key and hangs up nothing. A hang-up that fails still releases the key, so every
 *    receiver refuses the leg at once.
 *  - DENY: once removed, the member's leg posts nothing: no transcript line, no consent, no call-started.
 *  - A call ends whole: the end of its first leg, or of a leg that was on it, hangs up every other leg of the call once; an
 *    unanswered callee's end sends its caller to voicemail and hangs up nobody.
 */
import * as fs from 'fs';
import * as path from 'path';
import { releaseTelephonyKeys, type RouteStore, type WatchHolder } from '../../lambda/src/lib/telephony/sms-routes';
import { receiveStatus, receiveTranscription, receiveVoice, type CallLegDeps, type LegHolder } from '../../lambda/src/lib/telephony/call-legs';
import { callLine } from '../../lambda/src/lib/telephony/call-leg-deps';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { callLegRef, smsRouteRef } from '../../lambda/src/lib/telephony/telephony-keys';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const OTHER_ROOM = `${APP}/channel/visit-2`;
const TECH = `${APP}/user/tech`;
const CUSTOMER = `${APP}/user/customer`;
const CLS = 'standard';
const LEG_A = `CA${'a'.repeat(32)}`;
const LEG_B = `CA${'b'.repeat(32)}`;
const LEG_C = `CA${'c'.repeat(32)}`;
const ROUTE = `15550100001:${'f'.repeat(32)}`;
const legKey = (sid: string) => refWatchKey(CLS, 'call-leg', sid);
const routeKey = refWatchKey(CLS, 'sms-route', ROUTE);

/** One store both the conversation's management and the receivers read: the room's list and each key's item. */
function world() {
  const items = new Map<string, LegHolder>();
  const list: string[] = [];
  const hungUp: string[] = [];
  const members = new Set([TECH, CUSTOMER]);
  const lines: unknown[] = [];
  const posts: unknown[] = [];
  const release = async (k: string, room: string, ref: string) => {
    const h = items.get(k);
    if (h && h.room === room) items.delete(k);
    const at = list.indexOf(ref);
    if (at >= 0) list.splice(at, 1);
    return true;
  };
  const store: RouteStore = {
    listOf: async () => [...list],
    addToList: async () => 'added',
    claim: async () => null,
    holderOf: async (k) => (items.get(k) as WatchHolder | undefined) ?? null,
    release,
  };
  const hangUp = async (sid: string) => { hungUp.push(sid); };
  const deps: CallLegDeps = {
    classification: CLS,
    pool: ['+15550100001'],
    salt: async () => 'salt',
    holderOf: async (k) => items.get(k) ?? null,
    closed: async () => undefined,
    isMember: async (_room, m) => members.has(m),
    isCleared: async () => true,
    consent: async (k) => { const h = items.get(k); if (!h) return false; h.consentedAt = 't'; return true; },
    post: async (a) => { posts.push(a); },
    release,
    line: callLine,
    record: { line: async (a) => { lines.push(a); return true; }, ask: async () => true },
    legsOf: async () => [...list],
    hangUp,
  };
  const leg = (sid: string, h: LegHolder) => { items.set(legKey(sid), h); list.push(callLegRef(sid)); };
  return { items, list, hungUp, members, lines, posts, store, deps, leg, hangUp };
}

const delivery = (kind: 'voice' | 'status' | 'transcription', params: Record<string, string>) => ({
  connectorId: 'fs-twilio', kind, params: new Map(Object.entries(params).map(([k, v]) => [k, [v]])), url: `https://ingress.example.com/twilio/fs-twilio/${kind}`,
});

describe('a member who leaves or is removed is off the call at once', () => {
  it('hangs up the member\'s live leg, then releases it; the other member\'s leg is untouched', async () => {
    const w = world();
    w.leg(LEG_A, { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: LEG_A });
    expect(await releaseTelephonyKeys({ room: ROOM, classification: CLS, member: CUSTOMER, hangUp: w.hangUp }, w.store)).toBe(true);
    expect(w.hungUp).toEqual([LEG_B]);
    expect(w.items.has(legKey(LEG_B))).toBe(false);
    expect(w.items.has(legKey(LEG_A))).toBe(true);
  });

  it('ends each leg once: a repeat of the removal, or the archive after it, hangs up nothing more for that leg', async () => {
    const w = world();
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: LEG_A });
    await releaseTelephonyKeys({ room: ROOM, classification: CLS, member: CUSTOMER, hangUp: w.hangUp }, w.store);
    await releaseTelephonyKeys({ room: ROOM, classification: CLS, member: CUSTOMER, hangUp: w.hangUp }, w.store);
    await releaseTelephonyKeys({ room: ROOM, classification: CLS, hangUp: w.hangUp }, w.store);
    expect(w.hungUp).toEqual([LEG_B]);
  });

  it('an archive hangs up every live leg of the conversation and releases its routes without dialing anything', async () => {
    const w = world();
    w.leg(LEG_A, { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, peer: LEG_A });
    w.items.set(routeKey, { room: ROOM, classification: CLS, member: CUSTOMER });
    w.list.push(smsRouteRef(ROUTE));
    expect(await releaseTelephonyKeys({ room: ROOM, classification: CLS, hangUp: w.hangUp }, w.store)).toBe(true);
    expect(w.hungUp.sort()).toEqual([LEG_A, LEG_B]);
    expect(w.list).toEqual([]);
    expect(w.items.size).toBe(0);
  });

  it('DENY: a leg whose item names another conversation is not hung up from this one', async () => {
    const w = world();
    w.items.set(legKey(LEG_C), { room: OTHER_ROOM, classification: CLS, member: CUSTOMER });
    w.list.push(callLegRef(LEG_C));
    await releaseTelephonyKeys({ room: ROOM, classification: CLS, member: CUSTOMER, hangUp: w.hangUp }, w.store);
    await releaseTelephonyKeys({ room: ROOM, classification: CLS, hangUp: w.hangUp }, w.store);
    expect(w.hungUp).toEqual([]);
    expect(w.items.has(legKey(LEG_C))).toBe(true);
  });

  it('a hang-up that fails still releases the key, and says so', async () => {
    const w = world();
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: LEG_A });
    const ok = await releaseTelephonyKeys({ room: ROOM, classification: CLS, member: CUSTOMER, hangUp: async () => { throw new Error('twilio'); } }, w.store);
    expect(ok).toBe(false);
    expect(w.items.has(legKey(LEG_B))).toBe(false);
  });

  it('DENY: once removed, the member\'s leg posts nothing: no line, no consent, no call-started', async () => {
    const w = world();
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: LEG_A });
    w.members.delete(CUSTOMER);
    await releaseTelephonyKeys({ room: ROOM, classification: CLS, member: CUSTOMER, hangUp: w.hangUp }, w.store);
    await receiveTranscription(delivery('transcription', {
      CallSid: LEG_B, TranscriptionEvent: 'transcription-content', Final: 'true', SequenceId: '9', TranscriptionData: JSON.stringify({ transcript: 'still here' }),
    }), w.deps);
    const voice = await receiveVoice(delivery('voice', { CallSid: LEG_B, Digits: '1' }), w.deps);
    expect(voice.twiml).toContain('<Hangup/>');
    expect(w.lines).toEqual([]);
    expect(w.posts).toEqual([]);
    expect(w.hungUp).toEqual([LEG_B]);
  });

  it('conversation management passes the connector\'s hang-up on leave, removal and archive', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/conversation-management.ts'), 'utf8');
    expect(src).toContain('...(hangUp ? { hangUp } : {}) });');
    expect(src).toContain('const hangUp = legHangUpFromEnv(classification);');
  });
});

describe('a call ends whole', () => {
  it('the caller\'s end hangs up every other leg of the call once', async () => {
    const w = world();
    w.leg(LEG_A, { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, peer: LEG_A });
    await receiveStatus(delivery('status', { CallSid: LEG_A, CallStatus: 'completed' }), w.deps);
    await receiveStatus(delivery('status', { CallSid: LEG_A, CallStatus: 'completed' }), w.deps);
    expect(w.hungUp).toEqual([LEG_B]);
    expect(w.list).toEqual([]);
  });

  it('a consented callee\'s end hangs up the caller; another call\'s leg in the same conversation is untouched', async () => {
    const w = world();
    w.leg(LEG_A, { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: LEG_A });
    w.leg(LEG_C, { room: ROOM, classification: CLS, member: CUSTOMER });
    await receiveStatus(delivery('status', { CallSid: LEG_B, CallStatus: 'completed' }), w.deps);
    expect(w.hungUp).toEqual([LEG_A]);
    expect(w.items.has(legKey(LEG_C))).toBe(true);
  });

  it('an unanswered callee hangs up nobody, so its caller may leave a voicemail', async () => {
    const w = world();
    w.leg(LEG_A, { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
    w.leg(LEG_B, { room: ROOM, classification: CLS, member: CUSTOMER, peer: LEG_A });
    await receiveStatus(delivery('status', { CallSid: LEG_B, CallStatus: 'no-answer' }), w.deps);
    expect(w.hungUp).toEqual([]);
    expect(w.items.has(legKey(LEG_A))).toBe(true);
  });
});
