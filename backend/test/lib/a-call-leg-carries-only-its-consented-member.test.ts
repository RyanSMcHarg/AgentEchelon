/**
 * A CALL LEG CARRIES ONLY ITS CONSENTED MEMBER (DESIGN-TELEPHONY section 4; SPEC-TELEPHONY FR1, FR3, FR4, FR5, FR7, FR18).
 *
 *  - Placing a call: both parties must be members of the open conversation; each leg is a Twilio call from the deployment's number,
 *    on the room's own list and claimed naming its member; a call that cannot be placed whole is ended whole.
 *  - `voice`: a watched, live leg hears the `call-consent` prompt; `1` records its consent, posts `call-started` under its member,
 *    asks the router to open the call's transcript conversation, and joins the room's conference with its own track transcribed,
 *    labeled by the leg; any other answer hangs up untranscribed.
 *  - `transcription`: a final segment of a consented, live leg is a line of the call's transcript conversation under its member,
 *    tokened by the call, the leg and its sequence; NEVER a message of the conversation itself.
 *  - `status`: the leg's end posts `call-ended` when it had consented, asks the router for the call's ended card, and releases the leg.
 *  - DENY: a leg of a non-member, a leg after its conversation closed, a transcription without consent, and an unknown leg post
 *    nothing and are hung up or dropped.
 *  - At synth, the ingress may write a leg's `consentedAt` alone, release a leg by its key, and take it off its room's list alone.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import * as fs from 'fs';
import * as path from 'path';
import {
  placeCall, receiveStatus, receiveTranscription, receiveVoice, siblingUrl, type CallLegDeps, type LegHolder, type PlaceCallDeps,
} from '../../lambda/src/lib/telephony/call-legs';
import { callLine } from '../../lambda/src/lib/telephony/call-leg-deps';
import { twilioReceivers } from '../../lambda/src/lib/telephony/twilio-receivers';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { callLegRef } from '../../lambda/src/lib/telephony/telephony-keys';
import { ConnectorsStack } from '../../lib/stacks/connectors-stack';
import { VENDORS } from '../../lib/config/connectors';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const CUSTOMER = `${APP}/user/customer`;
const OUTSIDER = `${APP}/user/outsider`;
const CLS = 'standard';
const LEG_A = `CA${'a'.repeat(32)}`;
const LEG_B = `CA${'b'.repeat(32)}`;
const URL = 'https://ingress.example.com/twilio/fs-twilio';
const keyOf = (sid: string) => refWatchKey(CLS, 'call-leg', sid);

/** A world: watch items by key, the room's list, the room's members, whether it is closed, and what was posted. */
function world(opts: { members?: string[]; closed?: string; transcriptOpen?: boolean } = {}) {
  const items = new Map<string, LegHolder>();
  const list: string[] = [];
  const posts: Array<{ room: string; memberArn: string; text: string; requestToken: string }> = [];
  const released: string[] = [];
  const members = new Set(opts.members ?? [TECH, CUSTOMER]);
  const uncleared = new Set<string>();
  const hungUp: string[] = [];
  const lines: Array<{ room: string; callId: string; memberArn: string; text: string; requestToken: string }> = [];
  const asks: Array<{ event: string; room: string; callId: string; wait?: boolean }> = [];
  const transcript = { open: opts.transcriptOpen ?? true };
  const deps: CallLegDeps = {
    record: {
      line: async (a) => { if (!transcript.open) return false; lines.push({ room: a.room, callId: a.callId, memberArn: a.memberArn, text: a.text, requestToken: a.requestToken }); return true; },
      ask: async (a) => { asks.push(a); if (a.event === 'started') transcript.open = true; return true; },
    },
    classification: CLS,
    pool: ['+15550100001'],
    salt: async () => 'salt',
    holderOf: async (k) => items.get(k) ?? null,
    closed: async () => opts.closed,
    isMember: async (_room, m) => members.has(m),
    isCleared: async (m) => !uncleared.has(m),
    consent: async (k, room, member) => {
      const h = items.get(k);
      if (!h || h.room !== room || h.member !== member) return false;
      h.consentedAt = '2026-11-22T10:00:00.000Z';
      return true;
    },
    post: async (a) => { posts.push(a); },
    release: async (k, _room, ref) => { items.delete(k); list.splice(list.indexOf(ref), 1); released.push(k); return true; },
    line: callLine,
    hangUp: async (sid) => { hungUp.push(sid); },
  };
  const leg = (sid: string, member: string, consented = false) => items.set(keyOf(sid), { room: ROOM, classification: CLS, member, ...(consented ? { consentedAt: 't' } : {}) });
  return { items, list, posts, released, members, uncleared, hungUp, deps, leg, lines, asks, transcript };
}

const delivery = (kind: 'voice' | 'status' | 'transcription', params: Record<string, string>) => ({
  connectorId: 'fs-twilio', kind, params: new Map(Object.entries(params).map(([k, v]) => [k, [v]])), url: `${URL}/${kind}`,
});

describe('placing a call from a conversation', () => {
  const placing = (w: ReturnType<typeof world>, over: Partial<PlaceCallDeps> = {}) => {
    const dialed: Array<{ to: string; from: string }> = [];
    const ended: string[] = [];
    const sids = [LEG_A, LEG_B];
    const deps: PlaceCallDeps = {
      ...w.deps,
      account: async () => ({ accountSid: `AC${'0'.repeat(32)}`, authToken: 't' }),
      url: (kind) => `${URL}/${kind}`,
      numberOf: async (m) => ({ [TECH]: '+15550100111', [CUSTOMER]: '+15550100222' } as Record<string, string>)[m] ?? null,
      consentedToCalls: async () => true,
      addToList: async (_room, ref) => { w.list.push(ref); return 'added'; },
      claim: async (k, watch) => { w.items.set(k, watch); return watch.room; },
      create: async (_acc, a) => { dialed.push({ to: a.to, from: a.from }); return sids[dialed.length - 1]; },
      end: async (_acc, sid) => { ended.push(sid); },
      ...over,
    };
    return { deps, dialed, ended };
  };

  it('places the caller\'s leg, then the callee\'s, each from the deployment\'s number and watched naming its member', async () => {
    const w = world();
    const p = placing(w);
    expect(await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, p.deps)).toEqual({ ok: true, legs: [LEG_A, LEG_B] });
    expect(p.dialed).toEqual([{ to: '+15550100111', from: '+15550100001' }, { to: '+15550100222', from: '+15550100001' }]);
    expect(w.items.get(keyOf(LEG_A))).toMatchObject({ room: ROOM, member: TECH });
    expect(w.items.get(keyOf(LEG_B))).toMatchObject({ room: ROOM, member: CUSTOMER });
    expect(w.list).toEqual([callLegRef(LEG_A), callLegRef(LEG_B)]);
  });

  it('DENY: a non-member, a closed conversation, a person calling themselves, or a missing number dials nothing', async () => {
    for (const [w, a] of [
      [world({ members: [TECH] }), { callerArn: TECH, calleeArn: OUTSIDER }],
      [world({ closed: 'archived' }), { callerArn: TECH, calleeArn: CUSTOMER }],
      [world(), { callerArn: TECH, calleeArn: TECH }],
      [world({ members: [TECH, OUTSIDER] }), { callerArn: TECH, calleeArn: OUTSIDER }],
    ] as const) {
      const p = placing(w);
      expect((await placeCall({ room: ROOM, ...a }, p.deps)).ok).toBe(false);
      expect(p.dialed).toEqual([]);
      expect(w.items.size).toBe(0);
    }
  });

  it('DENY: a member no longer cleared for the classification, or whose clearance cannot be read, dials nothing', async () => {
    const uncleared = world();
    uncleared.uncleared.add(CUSTOMER);
    const unreadable = world();
    unreadable.deps.isCleared = async () => { throw new Error('issuer unreachable'); };
    for (const w of [uncleared, unreadable]) {
      const p = placing(w);
      expect(await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, p.deps)).toEqual({ ok: false, reason: 'not-cleared' });
      expect(p.dialed).toEqual([]);
    }
  });

  it('ends the whole call when a leg cannot be watched', async () => {
    const w = world();
    const p = placing(w, { claim: async (k, watch) => (k === keyOf(LEG_B) ? null : (w.items.set(k, watch), watch.room)) });
    expect(await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, p.deps)).toEqual({ ok: false, reason: 'unavailable' });
    expect(p.ended.sort()).toEqual([LEG_A, LEG_B]);
    expect(w.released.sort()).toEqual([keyOf(LEG_A), keyOf(LEG_B)].sort());
  });
});

describe('the voice receiver', () => {
  it('asks a live leg for consent, in the template\'s words, before anything else', async () => {
    const w = world();
    w.leg(LEG_A, TECH);
    const out = await receiveVoice(delivery('voice', { CallSid: LEG_A }), w.deps);
    expect(out.twiml).toContain('<Gather input="dtmf" numDigits="1"');
    expect(out.twiml).toContain(callLine('call-consent'));
    expect(w.posts).toEqual([]);
    expect(w.items.get(keyOf(LEG_A))!.consentedAt).toBeUndefined();
  });

  it('on 1, records the consent, posts call-started under the member, and joins with the leg\'s own track transcribed', async () => {
    const w = world();
    w.leg(LEG_A, TECH);
    const out = await receiveVoice(delivery('voice', { CallSid: LEG_A, Digits: '1' }), w.deps);
    expect(w.items.get(keyOf(LEG_A))!.consentedAt).toBeTruthy();
    expect(w.posts).toEqual([{ room: ROOM, memberArn: TECH, text: callLine('call-started'), requestToken: `call-started-${LEG_A}` }]);
    expect(w.asks).toEqual([{ event: 'started', room: ROOM, callId: LEG_A }]);
    expect(out.twiml).toContain(`<Transcription name="${LEG_A}" statusCallbackUrl="${URL}/transcription" track="inbound_track" inboundTrackLabel="${LEG_A}"`);
    expect(out.twiml).toMatch(/<Conference [^>]*>call-[0-9a-f]{24}<\/Conference>/);
    expect(out.twiml).not.toContain('visit-1');
  });

  it('on any other answer, hangs up untranscribed and records nothing', async () => {
    const w = world();
    w.leg(LEG_A, TECH);
    const out = await receiveVoice(delivery('voice', { CallSid: LEG_A, Digits: '2' }), w.deps);
    expect(out.twiml).toContain('<Hangup/>');
    expect(out.twiml).not.toContain('Transcription');
    expect(w.posts).toEqual([]);
    expect(w.items.get(keyOf(LEG_A))!.consentedAt).toBeUndefined();
  });

  it.each([
    ['an unknown leg', (w: ReturnType<typeof world>) => w],
    ['a leg of a member who left', (w: ReturnType<typeof world>) => { w.leg(LEG_A, TECH); w.members.delete(TECH); return w; }],
    ['a leg after its conversation closed', () => { const w = world({ closed: 'archived' }); w.leg(LEG_A, TECH); return w; }],
    ['a leg of another classification', (w: ReturnType<typeof world>) => { w.items.set(keyOf(LEG_A), { room: ROOM, classification: 'premium', member: TECH }); return w; }],
  ])('DENY: %s is hung up, consents nothing and posts nothing', async (_label, make) => {
    const w = make(world());
    for (const params of [{ CallSid: LEG_A }, { CallSid: LEG_A, Digits: '1' }] as Array<Record<string, string>>) {
      expect((await receiveVoice(delivery('voice', params), w.deps)).twiml).toContain('<Hangup/>');
    }
    expect(w.posts).toEqual([]);
    expect(w.items.get(keyOf(LEG_A))?.consentedAt).toBeUndefined();
  });
});

describe('the transcription receiver', () => {
  const segment = (sid: string, text: string, seq = '3', final = 'true') => delivery('transcription', {
    CallSid: sid, TranscriptionEvent: 'transcription-content', Final: final, SequenceId: seq, Track: 'inbound_track',
    TranscriptionData: JSON.stringify({ transcript: text, confidence: 0.9 }),
  });

  it('posts a consented leg\'s final segment into the call\'s transcript conversation under its member, and nothing into the conversation', async () => {
    const w = world();
    w.leg(LEG_A, TECH, true);
    await receiveTranscription(segment(LEG_A, 'Which door is it?'), w.deps);
    await receiveTranscription(segment(LEG_A, 'Which door is it?'), w.deps);
    expect(w.posts).toEqual([]);
    expect(w.lines).toHaveLength(2);
    expect(w.lines[0]).toMatchObject({ room: ROOM, callId: LEG_A, memberArn: TECH, text: 'Which door is it?' });
    // ONE TOKEN PER SEGMENT: a segment delivered twice is one line.
    expect(w.lines[1].requestToken).toBe(w.lines[0].requestToken);
    expect(w.lines[0].requestToken).toMatch(/^tr-[0-9a-f]{60}$/);
  });

  it('names the callee\'s line by the call\'s first leg, so both legs\' lines are one call\'s', async () => {
    const w = world();
    w.items.set(keyOf(LEG_B), { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: LEG_A });
    await receiveTranscription(segment(LEG_B, 'The side door.'), w.deps);
    expect(w.lines).toEqual([expect.objectContaining({ callId: LEG_A, memberArn: CUSTOMER })]);
  });

  it('asks the router to open the transcript conversation, waiting, when a line is not taken, then posts it once more', async () => {
    const w = world({ transcriptOpen: false });
    w.leg(LEG_A, TECH, true);
    await receiveTranscription(segment(LEG_A, 'Hello'), w.deps);
    expect(w.asks).toEqual([{ event: 'started', room: ROOM, callId: LEG_A, wait: true }]);
    expect(w.lines).toEqual([expect.objectContaining({ text: 'Hello' })]);
  });

  it('a call\'s lines never go through the relay into the conversation', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/lib/telephony/call-legs.ts'), 'utf8');
    const receiver = src.slice(src.indexOf('export async function receiveTranscription'), src.indexOf('export async function receiveStatus'));
    expect(receiver).not.toMatch(/deps\.post\(/);
    expect(receiver).toContain('record.line(');
  });

  it('DENY: a transcription without consent posts nothing', async () => {
    const w = world();
    w.leg(LEG_A, TECH);
    await receiveTranscription(segment(LEG_A, 'Which door is it?'), w.deps);
    expect(w.posts).toEqual([]);
    expect(w.lines).toEqual([]);
    expect(w.asks).toEqual([]);
  });

  it('DENY: a member whose clearance was removed mid-call posts nothing more, and their leg is ended', async () => {
    const w = world();
    w.leg(LEG_A, TECH, true);
    w.uncleared.add(TECH);
    await receiveTranscription(segment(LEG_A, 'still listening'), w.deps);
    expect([...w.posts, ...w.lines, ...w.asks]).toEqual([]);
    expect(w.hungUp).toEqual([LEG_A]);
  });

  it('a member who only left is not hung up by the transcription receiver; the removal path ends their leg', async () => {
    const w = world();
    w.leg(LEG_A, TECH, true);
    w.members.delete(TECH);
    await receiveTranscription(segment(LEG_A, 'x'), w.deps);
    expect(w.hungUp).toEqual([]);
  });

  it('DENY: an unknown leg, a member who left, or a closed conversation posts nothing; a partial result posts nothing', async () => {
    const unknown = world();
    await receiveTranscription(segment(LEG_A, 'x'), unknown.deps);
    const left = world();
    left.leg(LEG_A, TECH, true);
    left.members.delete(TECH);
    await receiveTranscription(segment(LEG_A, 'x'), left.deps);
    const closed = world({ closed: 'archived' });
    closed.leg(LEG_A, TECH, true);
    await receiveTranscription(segment(LEG_A, 'x'), closed.deps);
    const partial = world();
    partial.leg(LEG_A, TECH, true);
    await receiveTranscription(segment(LEG_A, 'x', '4', 'false'), partial.deps);
    expect([unknown, left, closed, partial].flatMap((w) => [...w.posts, ...w.lines, ...w.asks])).toEqual([]);
  });
});

describe('the status receiver', () => {
  it('posts call-ended for a consented leg at its end, and releases it', async () => {
    const w = world();
    w.leg(LEG_A, TECH, true);
    w.list.push(callLegRef(LEG_A));
    await receiveStatus(delivery('status', { CallSid: LEG_A, CallStatus: 'ringing' }), w.deps);
    expect(w.posts).toEqual([]);
    await receiveStatus(delivery('status', { CallSid: LEG_A, CallStatus: 'completed' }), w.deps);
    expect(w.posts).toEqual([{ room: ROOM, memberArn: TECH, text: callLine('call-ended'), requestToken: `call-ended-${LEG_A}` }]);
    expect(w.asks).toEqual([{ event: 'ended', room: ROOM, callId: LEG_A }]);
    expect(w.items.has(keyOf(LEG_A))).toBe(false);
    expect(w.list).toEqual([]);
  });

  it('releases a leg that never consented, posting nothing; an unknown leg changes nothing', async () => {
    const w = world();
    w.leg(LEG_B, CUSTOMER);
    w.list.push(callLegRef(LEG_B));
    await receiveStatus(delivery('status', { CallSid: LEG_B, CallStatus: 'no-answer' }), w.deps);
    await receiveStatus(delivery('status', { CallSid: LEG_A, CallStatus: 'completed' }), w.deps);
    expect(w.posts).toEqual([]);
    expect(w.asks).toEqual([]);
    expect(w.released).toEqual([keyOf(LEG_B)]);
  });
});

describe('the wiring', () => {
  it('serves voice, status and transcription only where the call dependencies are configured', () => {
    expect(Object.keys(twilioReceivers(null, world().deps)).sort()).toEqual(['status', 'transcription', 'voice']);
    expect(Object.keys(twilioReceivers(null, null))).toEqual([]);
  });

  it('names the transcription route from the signed URL alone, and nothing from an unsigned one', () => {
    expect(siblingUrl(delivery('voice', {}), 'transcription')).toBe(`${URL}/transcription`);
    expect(siblingUrl({ connectorId: 'fs-twilio', kind: 'voice', params: new Map() }, 'transcription')).toBe('');
  });

  it('renders each line from its template', () => {
    for (const name of ['call-consent', 'call-consent.declined', 'call-started', 'call-ended'] as const) expect(callLine(name)).not.toBe('');
    expect(callLine('call-consent.declined')).not.toBe(callLine('call-consent'));
  });

  it('posts a call\'s line as the relay via `call`, a record that is never a turn', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/lib/telephony/call-leg-deps.ts'), 'utf8');
    expect(src).toMatch(/postRelayed\(messaging, \{[^}]*via: 'call'/);
    const relay = fs.readFileSync(path.join(__dirname, '../../lambda/src/lib/relayed-message.ts'), 'utf8');
    expect(relay).toContain('if (!isTurnVia(relayed.via) &&');
    expect(VENDORS.twilio.transports).toEqual([{ via: 'sms', turn: true }, { via: 'call', turn: false }]);
  });
});

describe('the ingress role\'s grants for a call leg, at synth', () => {
  const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS };
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY }] } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  const res = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  const [, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('TwilioIngressRole'))!;
  const st = (role.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) as Array<{ Sid?: string; Action: string | string[]; Condition?: any }>;
  const sid = (s: string) => st.find((x) => x.Sid === s)!;

  it('writes a leg\'s consentedAt alone, on this connector\'s call legs alone', () => {
    expect(sid('ConsentOnALegAlone').Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`watch#ref#${CLS}#call-leg#*`] },
      // The room and member are named because the write's condition reads them, and a request is held to every attribute it names.
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'consentedAt', 'voicemailAt', 'room', 'member'] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
  });

  it('releases a leg by its key, and takes it off its room\'s list by the list\'s attributes alone', () => {
    expect(sid('ReleaseALegByItsKey').Condition['ForAllValues:StringLike']['dynamodb:LeadingKeys']).toEqual([`watch#ref#${CLS}#call-leg#*`]);
    expect(sid('TakeALegOffItsRoomsList').Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'watchedRefs', 'updatedAt']);
  });

  it('asks its classification\'s router for a call\'s record by the call-record alias alone, read by its published ARN', () => {
    const invokes = st.filter((x) => [].concat(x.Action as never).includes('lambda:InvokeFunction' as never)) as unknown as Array<{ Sid?: string; Resource: unknown; Condition?: any }>;
    expect(invokes.map((x) => x.Sid)).toEqual(['AskItsRouterForACallsRecord']);
    expect(JSON.stringify(invokes[0].Resource)).toContain('-RouterWorkflows*:call-record');
    expect(JSON.stringify(sid('ReadItsRoutersArn'))).toContain('/assistant/' + CLS + '/router-workflows-arn');
    const boundary = Object.values(res).find((r) => r.Type === 'AWS::IAM::ManagedPolicy' && JSON.stringify(r.Properties).includes('BoundaryItsRoutersCallRecordAlone'));
    expect(boundary).toBeDefined();
  });

  it('DENY: no statement deletes or writes an SMS route', () => {
    const writes = st.filter((x) => [].concat(x.Action as never).some((a: string) => a === 'dynamodb:DeleteItem' || a === 'dynamodb:UpdateItem'));
    for (const x of writes) expect(JSON.stringify(x.Condition ?? {})).not.toContain('sms-route');
  });
});
