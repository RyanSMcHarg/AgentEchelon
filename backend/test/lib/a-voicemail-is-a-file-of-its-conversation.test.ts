/**
 * A VOICEMAIL IS A FILE OF ITS CONVERSATION (SPEC-TELEPHONY FR6; DESIGN-TELEPHONY section 4).
 *
 *  - A call's callee leg names the caller's leg as its peer. When the callee's leg ends unanswered, the caller, while their own
 *    leg is live and consented, is marked `voicemailAt` and answered with the `call-voicemail` prompt and a `<Record>` whose
 *    recording and transcription go to the `voicemail` route; the callee's leg is released, the caller's is kept.
 *  - `voicemail`: the recording is read from the connector's account by its id, kept as the caller's file of the conversation
 *    under its classification (`attachments/<classification>/<conversation>/<caller>/`), and posted by the relay under the
 *    caller with the `call-voicemail` line; the transcription is posted under the caller; then the recording is deleted from the
 *    account and the leg released.
 *  - DENY: a voicemail of a leg never marked, of an unknown leg, of a member who left, or with a malformed recording id posts
 *    nothing; an unanswered callee whose caller had not consented sends nobody to voicemail.
 *  - The recording is read and deleted by a URL built from the account and the id, never from the webhook.
 *  - At synth, the ingress writes a voicemail only under its classification's uploads, and marks a leg's `voicemailAt` alone.
 */
import * as cdk from 'aws-cdk-lib';
import * as fs from 'fs';
import * as path from 'path';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import {
  placeCall, receiveStatus, receiveVoicemail, type CallAttachment, type CallLegDeps, type LegHolder, type PlaceCallDeps,
} from '../../lambda/src/lib/telephony/call-legs';
import { callLine } from '../../lambda/src/lib/telephony/call-leg-deps';
import { deleteRecording, fetchRecording, TwilioCallFailed } from '../../lambda/src/lib/telephony/twilio-rest';
import { putPersonFile } from '../../lambda/src/lib/conversation-files';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { callLegRef } from '../../lambda/src/lib/telephony/telephony-keys';
import { ConnectorsStack } from '../../lib/stacks/connectors-stack';
import { routerSource } from '../helpers/router-source';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const CUSTOMER = `${APP}/user/customer`;
const CLS = 'standard';
const CALLER = `CA${'a'.repeat(32)}`;
const CALLEE = `CA${'b'.repeat(32)}`;
const REC = `RE${'c'.repeat(32)}`;
const URL = 'https://ingress.example.com/twilio/fs-twilio';
const keyOf = (sid: string) => refWatchKey(CLS, 'call-leg', sid);

function world(opts: { members?: string[] } = {}) {
  const items = new Map<string, LegHolder>();
  const posts: Array<{ room: string; memberArn: string; text: string; requestToken: string; attachment?: CallAttachment }> = [];
  const released: string[] = [];
  const redirected: Array<{ sid: string; twiml: string }> = [];
  const discarded: string[] = [];
  const stored: Array<{ memberArn: string; recordingSid: string }> = [];
  const members = new Set(opts.members ?? [TECH, CUSTOMER]);
  const lines: Array<{ callId: string; memberArn: string; text: string; requestToken: string }> = [];
  const asks: Array<{ event: string; callId: string }> = [];
  const deps: CallLegDeps = {
    record: {
      line: async (a) => { lines.push({ callId: a.callId, memberArn: a.memberArn, text: a.text, requestToken: a.requestToken }); return true; },
      ask: async (a) => { asks.push({ event: a.event, callId: a.callId }); return true; },
    },
    classification: CLS,
    pool: ['+15550100001'],
    salt: async () => 'salt',
    holderOf: async (k) => items.get(k) ?? null,
    closed: async () => undefined,
    isMember: async (_room, m) => members.has(m),
    isCleared: async () => true,
    consent: async (k, room, member, attribute = 'consentedAt') => {
      const h = items.get(k);
      if (!h || h.room !== room || h.member !== member) return false;
      h[attribute] = 't';
      return true;
    },
    post: async (a) => { posts.push(a); },
    release: async (k) => { items.delete(k); released.push(k); return true; },
    line: callLine,
    voicemail: {
      redirect: async (sid, twiml) => { redirected.push({ sid, twiml }); return true; },
      fetch: async () => new Uint8Array([1, 2, 3]),
      store: async ({ memberArn, recordingSid, bytes }) => {
        stored.push({ memberArn, recordingSid });
        return { fileKey: `attachments/${CLS}/visit-1/tech/voicemail-${recordingSid}.mp3`, name: `voicemail-${recordingSid}.mp3`, size: bytes.byteLength, type: 'audio/mpeg' };
      },
      postFile: async (a) => { posts.push(a); },
      discard: async (sid) => { discarded.push(sid); },
    },
  };
  return { items, posts, released, redirected, discarded, stored, members, deps, lines, asks };
}

const delivery = (kind: 'status' | 'voicemail', params: Record<string, string>) => ({
  connectorId: 'fs-twilio', kind, params: new Map(Object.entries(params).map(([k, v]) => [k, [v]])), url: `${URL}/${kind}`,
});

/** A call whose caller consented and whose callee leg is still ringing. */
function ringing() {
  const w = world();
  w.items.set(keyOf(CALLER), { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
  w.items.set(keyOf(CALLEE), { room: ROOM, classification: CLS, member: CUSTOMER, peer: CALLER });
  return w;
}

describe('a voicemail is left when the callee does not answer', () => {
  it('the callee\'s leg names the caller\'s as its peer when the call is placed', async () => {
    const w = world();
    const sids = [CALLER, CALLEE];
    let n = 0;
    const deps: PlaceCallDeps = {
      ...w.deps,
      account: async () => ({ accountSid: `AC${'0'.repeat(32)}`, authToken: 't' }), url: (k) => `${URL}/${k}`,
      numberOf: async (m) => (m === TECH ? '+15550100111' : '+15550100222'), consentedToCalls: async () => true,
      addToList: async () => 'added', claim: async (k, watch) => { w.items.set(k, watch); return watch.room; },
      create: async () => sids[n++], end: async () => undefined,
    };
    expect((await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, deps)).ok).toBe(true);
    expect(w.items.get(keyOf(CALLER))?.peer).toBeUndefined();
    expect(w.items.get(keyOf(CALLEE))).toMatchObject({ member: CUSTOMER, peer: CALLER });
  });

  it('an unanswered callee sends the consented caller to record, marked on their leg, which is kept', async () => {
    for (const status of ['no-answer', 'busy', 'failed']) {
      const w = ringing();
      await receiveStatus(delivery('status', { CallSid: CALLEE, CallStatus: status }) as never, w.deps);
      expect(w.items.get(keyOf(CALLER))?.voicemailAt).toBe('t');
      expect(w.redirected).toHaveLength(1);
      expect(w.redirected[0].sid).toBe(CALLER);
      expect(w.redirected[0].twiml).toContain(`<Stop><Transcription name="${CALLER}"/></Stop>`);
      expect(w.redirected[0].twiml).toContain(`recordingStatusCallback="${URL}/voicemail"`);
      expect(w.redirected[0].twiml).toContain(`transcribeCallback="${URL}/voicemail"`);
      expect(w.released).toEqual([keyOf(CALLEE)]);
      // The caller's own end keeps their leg until the voicemail is posted.
      await receiveStatus(delivery('status', { CallSid: CALLER, CallStatus: 'completed' }) as never, w.deps);
      expect(w.released).toEqual([keyOf(CALLEE)]);
    }
  });

  it('DENY: a callee who answered, or a caller who had not consented, sends nobody to voicemail', async () => {
    const answered = ringing();
    await receiveStatus(delivery('status', { CallSid: CALLEE, CallStatus: 'completed' }) as never, answered.deps);
    expect(answered.redirected).toEqual([]);
    const noConsent = ringing();
    delete noConsent.items.get(keyOf(CALLER))!.consentedAt;
    await receiveStatus(delivery('status', { CallSid: CALLEE, CallStatus: 'no-answer' }) as never, noConsent.deps);
    expect(noConsent.redirected).toEqual([]);
    expect(noConsent.items.get(keyOf(CALLER))?.voicemailAt).toBeUndefined();
  });
});

describe('the voicemail is posted into the conversation, and kept nowhere else', () => {
  const marked = () => {
    const w = world();
    w.items.set(keyOf(CALLER), { room: ROOM, classification: CLS, member: TECH, consentedAt: 't', voicemailAt: 't' });
    return w;
  };

  it('the recording is the caller\'s file, posted by the relay under them, and the transcription follows; then it is deleted', async () => {
    const w = marked();
    await receiveVoicemail(delivery('voicemail', { CallSid: CALLER, RecordingSid: REC, RecordingStatus: 'completed' }) as never, w.deps);
    expect(w.stored).toEqual([{ memberArn: TECH, recordingSid: REC }]);
    expect(w.posts).toEqual([expect.objectContaining({ memberArn: TECH, requestToken: `voicemail-${REC}`, attachment: expect.objectContaining({ fileKey: `attachments/${CLS}/visit-1/tech/voicemail-${REC}.mp3` }) })]);
    expect(w.discarded).toEqual([]);
    expect(w.released).toEqual([]);
    await receiveVoicemail(delivery('voicemail', { CallSid: CALLER, RecordingSid: REC, TranscriptionStatus: 'completed', TranscriptionText: 'Gate code is 4417' }) as never, w.deps);
    expect(w.posts.map((p) => p.requestToken)).toEqual([`voicemail-${REC}`, `voicemail-${REC}`, `voicemail-text-${REC}`]);
    expect(w.posts[2]).toMatchObject({ memberArn: TECH, text: 'Gate code is 4417' });
    expect(w.discarded).toEqual([REC]);
    expect(w.released).toEqual([keyOf(CALLER)]);
  });

  it('the voicemail\'s transcription is a line of the call\'s transcript conversation, and the call\'s end is asked once it lands', async () => {
    const w = marked();
    // THE CALLER'S LEG ENDS AFTER RECORDING: the end is not asked yet, so the summary does not run before the transcription.
    await receiveStatus(delivery('status', { CallSid: CALLER, CallStatus: 'completed' }) as never, w.deps);
    expect(w.asks).toEqual([]);
    await receiveVoicemail(delivery('voicemail', { CallSid: CALLER, RecordingSid: REC, TranscriptionStatus: 'completed', TranscriptionText: 'Gate code is 4417' }) as never, w.deps);
    expect(w.lines).toEqual([expect.objectContaining({ callId: CALLER, memberArn: TECH, text: 'Gate code is 4417' })]);
    expect(w.asks).toEqual([{ event: 'ended', callId: CALLER }]);
  });

  it('a voicemail whose transcription failed still ends the call, with no line', async () => {
    const w = marked();
    await receiveVoicemail(delivery('voicemail', { CallSid: CALLER, RecordingSid: REC, TranscriptionStatus: 'failed' }) as never, w.deps);
    expect(w.lines).toEqual([]);
    expect(w.asks).toEqual([{ event: 'ended', callId: CALLER }]);
  });

  it('DENY: the voicemail\'s summary is the owning assistant\'s card, never a message as the caller', () => {
    const router = routerSource();
    const card = router.slice(router.indexOf('async function postCallEndedCard'), router.indexOf('\n}\n', router.indexOf('async function postCallEndedCard')));
    expect(card).toContain("const poster = 'refused' in owner ? primary.botArn : owner.botArn;");
    expect(card).toContain('postMeetingCard({');
    expect(card).not.toMatch(/userArnFor|memberArn|relay/);
  });

  it('DENY: a leg never marked, an unknown leg, a member who left, or a malformed recording id posts nothing', async () => {
    const unmarked = world();
    unmarked.items.set(keyOf(CALLER), { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' });
    const left = marked();
    left.members.delete(TECH);
    const cases: Array<[ReturnType<typeof world>, Record<string, string>]> = [
      [unmarked, { CallSid: CALLER, RecordingSid: REC, RecordingStatus: 'completed' }],
      [marked(), { CallSid: CALLEE, RecordingSid: REC, RecordingStatus: 'completed' }],
      [left, { CallSid: CALLER, RecordingSid: REC, RecordingStatus: 'completed' }],
      [marked(), { CallSid: CALLER, RecordingSid: 'https://elsewhere.example.com/x', RecordingStatus: 'completed' }],
    ];
    for (const [w, params] of cases) {
      await receiveVoicemail(delivery('voicemail', params) as never, w.deps);
      expect(w.posts).toEqual([]);
      expect(w.stored).toEqual([]);
    }
  });

  it('the recording is read and deleted by a URL built from the account and the id alone', async () => {
    const account = { accountSid: `AC${'0'.repeat(32)}`, authToken: 'tok' };
    const calls: Array<{ url: string; method: string }> = [];
    const fetchFn = async (url: string, init: { method: string }) => {
      calls.push({ url, method: init.method });
      return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => new Uint8Array([9]).buffer };
    };
    expect(await fetchRecording(account, REC, fetchFn as never)).toEqual(new Uint8Array([9]));
    await deleteRecording(account, REC, fetchFn as never);
    expect(calls).toEqual([
      { url: `https://api.twilio.com/2010-04-01/Accounts/${account.accountSid}/Recordings/${REC}.mp3`, method: 'GET' },
      { url: `https://api.twilio.com/2010-04-01/Accounts/${account.accountSid}/Recordings/${REC}.json`, method: 'DELETE' },
    ]);
    await expect(fetchRecording(account, '../Calls/x', fetchFn as never)).rejects.toBeInstanceOf(TwilioCallFailed);
  });

  it('the file is written through the attachment path, under the person\'s own upload prefix alone', async () => {
    const sent: Array<{ input: { Key: string } }> = [];
    const s3 = { send: async (c: unknown) => { sent.push(c as never); return {}; } };
    const base = { bucket: 'b', classification: CLS, conversationId: 'visit-1', personId: 'tech', body: new Uint8Array([1]), contentType: 'audio/mpeg' };
    expect(await putPersonFile(s3, { ...base, fileName: `voicemail-${REC}.mp3` })).toBe(`attachments/${CLS}/visit-1/tech/voicemail-${REC}.mp3`);
    expect(await putPersonFile(s3, { ...base, fileName: '../x.mp3' })).toBeNull();
    expect(await putPersonFile(s3, { ...base, personId: 'a/b', fileName: 'v.mp3' })).toBeNull();
    expect(sent.map((c) => c.input.Key)).toEqual([`attachments/${CLS}/visit-1/tech/voicemail-${REC}.mp3`]);
  });
});

describe('the voicemail wiring at synth', () => {
  const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS };
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY }] } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  const res = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
  const [, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('TwilioIngressRole'))!;
  const st = (role.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) as Array<{ Sid?: string; Action: string | string[]; Resource: unknown; Condition?: any }>;
  const sid = (s: string) => st.find((x) => x.Sid === s)!;

  it('writes a voicemail under its classification\'s uploads alone, and a leg\'s consent or voicemail mark alone', () => {
    expect(sid('WriteAVoicemailAlone').Action).toBe('s3:PutObject');
    expect(JSON.stringify(sid('WriteAVoicemailAlone').Resource)).toContain(`/attachments/${CLS}/*/*/voicemail-*.mp3`);
    expect(sid('ConsentOnALegAlone').Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'consentedAt', 'voicemailAt', 'room', 'member']);
    expect(st.filter((s) => [].concat(s.Action as never).some((a: string) => a.startsWith('s3:')))).toHaveLength(1);
  });

  it('routes the voicemail kind, and the leg ref shape is unchanged', () => {
    const routes = Object.values(res).filter((r) => r.Type === 'AWS::ApiGatewayV2::Route').map((r) => String(r.Properties.RouteKey));
    expect(routes).toContain('POST /twilio/fs-twilio/voicemail');
    expect(callLegRef(CALLER)).toContain(CALLER);
  });
});
