/**
 * A CUSTOMER CALLS SUPPORT FROM A KNOWN NUMBER (SPEC-TELEPHONY FR5, DESIGN-AMAZON-CONNECT CC11).
 *
 *  - The ingress resolves a call Twilio delivers as `inbound` through the conversation's `sms-route` key (the pool number called and
 *    the salted hash of the caller's number), and answers it only while the conversation is open, its member a member, their consent
 *    to calls recorded for that number, its type relays `call`, its classification declares a contact center, and the spend limits
 *    allow one more leg. Then the leg is claimed naming the member and answered with the consent prompt.
 *  - On the member's `1` the router is asked to route the call (`inbound`) BEFORE anything is posted or transcribed; refused, the
 *    leg is hung up and released. Routed, `call-started` is posted, the transcript conversation asked for, and the caller held
 *    (`call-hold`) in the conversation's conference without starting it.
 *  - The router routes only a consented first leg of an open conversation whose type relays `call`, where a contact center is
 *    declared, for a caller cleared now; the task carries the link, the conversation id and the pending leg as a STRING, no content.
 *  - DENY: an unknown caller opens nothing and is told once per window; an ex-member or a closed conversation gets nothing; no
 *    transcription without consent; the task carries no content.
 */
process.env.CLASSIFICATION = 'standard';
/* eslint-disable @typescript-eslint/no-var-requires */
import { receiveTranscription, receiveVoice, type CallLegDeps, type CallStepUpDeps, type InboundCallDeps, type LegHolder } from '../../lambda/src/lib/telephony/call-legs';
import { memoryStepUpStore } from '../../lambda/src/lib/relayed-step-up';
import { callLine } from '../../lambda/src/lib/telephony/call-leg-deps';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { taskInput } from '../../lambda/src/lib/contact-center';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const { handleCallRecord } = require('../../lambda/src/lib/telephony/call-records') as typeof import('../../lambda/src/lib/telephony/call-records');

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const CUSTOMER = `${APP}/user/customer`;
const CLS = 'standard';
const POOL = '+15550100001';
const CALLER = '+15550100222';
const LEG = `CA${'c'.repeat(32)}`;
const URL = 'https://ingress.example.com/twilio/fs-twilio';
const keyOf = (sid: string) => refWatchKey(CLS, 'call-leg', sid);

function world(opts: { route?: boolean; members?: string[]; closed?: string; consented?: boolean; relays?: boolean; contactCenter?: boolean; limit?: string; routed?: boolean } = {}) {
  const items = new Map<string, LegHolder>();
  const list: string[] = [];
  const posts: string[] = [];
  const released: string[] = [];
  const asks: string[] = [];
  const routes: Array<{ room: string; callId: string }> = [];
  const lines: string[] = [];
  const told = new Set<string>();
  const limitAsks: Array<number | undefined> = [];
  // THE CODE A CALL INTO SUPPORT IS STEPPED UP WITH, texted to the number on record (`askForCode`).
  const texts: Array<{ from: string; to: string; body: string }> = [];
  const stepUp: CallStepUpDeps = {
    store: memoryStepUpStore(),
    numberOnRecord: async () => '+15550100999',
    send: async (a) => { texts.push(a); },
    codeText: (code) => `code ${code}`,
    prompt: (form) => `prompt-${form}`,
  };
  const inbound: InboundCallDeps = {
    contactCenter: opts.contactCenter ?? true,
    resolve: async () => (opts.route === false ? null : { room: ROOM, member: CUSTOMER }),
    consentedToCalls: async () => opts.consented ?? true,
    relaysCall: async () => opts.relays ?? true,
    addToList: async (_room, ref) => { list.push(ref); return 'added'; },
    claim: async (k, w) => { items.set(k, { room: w.room, classification: w.classification, member: w.member }); return w.room; },
    notRecognized: async (hash) => { if (told.has(hash)) return false; told.add(hash); return true; },
    route: async (a) => { routes.push(a); return opts.routed ?? true; },
  };
  const deps: CallLegDeps = {
    classification: CLS,
    pool: [POOL],
    salt: async () => 'salt',
    holderOf: async (k) => items.get(k) ?? null,
    closed: async () => opts.closed,
    isMember: async (_room, m) => (opts.members ?? [CUSTOMER]).includes(m),
    isCleared: async () => true,
    consent: async (k, room, member) => {
      const h = items.get(k);
      if (!h || h.room !== room || h.member !== member) return false;
      h.consentedAt = 't';
      return true;
    },
    post: async (a) => { posts.push(a.text); },
    release: async (k) => { items.delete(k); released.push(k); return true; },
    line: callLine,
    limits: { refusal: async (legs) => { limitAsks.push(legs); return opts.limit as never; }, charge: async () => undefined },
    record: { line: async (a) => { lines.push(a.text); return true; }, ask: async (a) => { asks.push(a.event); return true; } },
    inbound,
    stepUp,
  };
  return { deps, items, list, posts, released, asks, routes, lines, limitAsks, texts };
}

/** The code the last text carried. */
const codeIn = (texts: Array<{ body: string }>): string => /([0-9]{6})/.exec(texts[texts.length - 1].body)![1];

const call = (params: Record<string, string> = {}, kind: 'voice' | 'transcription' = 'voice') => ({
  connectorId: 'fs-twilio', kind,
  params: new Map(Object.entries({ CallSid: LEG, Direction: 'inbound', To: POOL, From: CALLER, ...params }).map(([k, v]) => [k, [v]])),
  url: `${URL}/${kind}`,
});

describe('the ingress answers a call into support only from a known number', () => {
  it('claims the leg naming the member and plays the consent prompt, after checking one more leg against the limits', async () => {
    const w = world();
    const answer = await receiveVoice(call(), w.deps);
    expect(answer.twiml).toContain('<Gather');
    expect(answer.twiml).toContain(callLine('call-consent'));
    expect(w.items.get(keyOf(LEG))).toEqual({ room: ROOM, classification: CLS, member: CUSTOMER });
    expect(w.list).toEqual([`call-leg#${LEG}`]);
    expect(w.limitAsks).toEqual([1]);
    // Nothing is posted, routed or transcribed before the member's own consent.
    expect([w.posts, w.routes, w.asks]).toEqual([[], [], []]);
  });

  it('on the member\'s 1 and the right code: routes the call first, then posts call-started, asks for the transcript, and holds the caller', async () => {
    const w = world();
    await receiveVoice(call(), w.deps);
    await receiveVoice(call({ Digits: '1' }), w.deps);
    const answer = await receiveVoice(call({ Digits: codeIn(w.texts) }), w.deps);
    expect(w.routes).toEqual([{ room: ROOM, callId: LEG }]);
    expect(w.posts).toEqual([callLine('call-started')]);
    expect(w.asks).toEqual(['started']);
    expect(answer.twiml).toContain(`<Say>${callLine('call-hold')}</Say>`);
    expect(answer.twiml).toContain('startConferenceOnEnter="false"');
    expect(answer.twiml).toContain(`statusCallbackUrl="${URL}/transcription"`);
  });

  it('DENY: an unknown caller opens nothing, posts nothing, and is told once per number in the window', async () => {
    const w = world({ route: false });
    const first = await receiveVoice(call(), w.deps);
    const again = await receiveVoice(call(), w.deps);
    expect(first.twiml).toContain(callLine('call-not-recognized'));
    expect(again.twiml).not.toContain('<Say>');
    expect(again.twiml).toContain('<Hangup/>');
    expect([w.items.size, w.list, w.posts, w.routes, w.asks]).toEqual([0, [], [], [], []]);
  });

  it.each([
    ['an ex-member', { members: [] as string[] }],
    ['a closed conversation', { closed: 'archived' }],
    ['a number without consent to calls', { consented: false }],
    ['a type that relays no call', { relays: false }],
    ['a classification with no contact center', { contactCenter: false }],
    ['a call over a spend limit', { limit: 'concurrent' }],
  ])('DENY: %s gets nothing: hung up, nothing claimed or posted, and no reply', async (_label, opts) => {
    const w = world(opts);
    const answer = await receiveVoice(call(), w.deps);
    expect(answer.twiml).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect([w.items.size, w.list, w.posts, w.routes]).toEqual([0, [], [], []]);
  });

  it('DENY: the router refusing the route hangs up and releases the leg, and nothing is posted or transcribed', async () => {
    const w = world({ routed: false });
    await receiveVoice(call(), w.deps);
    await receiveVoice(call({ Digits: '1' }), w.deps);
    const answer = await receiveVoice(call({ Digits: codeIn(w.texts) }), w.deps);
    expect(answer.twiml).toContain('<Hangup/>');
    expect(answer.twiml).not.toContain('Transcription');
    expect(w.released).toEqual([keyOf(LEG)]);
    expect([w.posts, w.asks]).toEqual([[], []]);
  });

  it('DENY: no transcription without consent: a declined caller is hung up untranscribed, and a segment of the leg posts nothing', async () => {
    const w = world();
    await receiveVoice(call(), w.deps);
    const declined = await receiveVoice(call({ Digits: '2' }), w.deps);
    expect(declined.twiml).not.toContain('Transcription');
    await receiveTranscription(call({ TranscriptionEvent: 'transcription-content', Final: 'true', TranscriptionData: '{"transcript":"hello"}', SequenceId: '1' }, 'transcription'), w.deps);
    expect([w.routes, w.posts, w.lines]).toEqual([[], [], []]);
  });

  it('DENY: an outbound leg the platform did not place is not taken for a call into support', async () => {
    const w = world();
    const answer = await receiveVoice(call({ Direction: 'outbound-api' }), w.deps);
    expect(answer.twiml).toContain('<Hangup/>');
    expect(w.items.size).toBe(0);
  });
});

describe('the router routes a consented call into support', () => {
  const routerWorld = (over: { leg?: any; cleared?: boolean; contactCenter?: boolean; roomType?: string; tags?: any } = {}) => {
    const routed: Array<{ room: string; callId: string; member: string }> = [];
    const deps = {
      tags: async () => (over.tags === undefined ? { classification: CLS } : over.tags),
      row: async () => ({ conversationType: over.roomType ?? 'service-visit' }) as any,
      leg: async () => (over.leg === undefined ? { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't' } : over.leg),
      openTranscript: async () => true,
      card: async () => true,
      contactCenter: () => over.contactCenter ?? true,
      cleared: async () => over.cleared ?? true,
      routeCall: async (room: string, c: { callId: string; member: string }) => { routed.push({ room, ...c }); return '12345678-1234-1234-1234-123456789012'; },
    };
    return { deps, routed };
  };
  const inbound = { aeCall: { event: 'inbound' as const, room: ROOM, callId: LEG } };

  it('starts the task for the caller and their pending leg', async () => {
    const w = routerWorld();
    expect(await handleCallRecord(inbound, w.deps)).toEqual({ ok: true });
    expect(w.routed).toEqual([{ room: ROOM, callId: LEG, member: CUSTOMER }]);
  });

  it.each([
    ['a caller not cleared now', { cleared: false }],
    ['a classification with no contact center', { contactCenter: false }],
    ['a closed conversation', { tags: { classification: CLS, archived: 'true' } }],
    ['a leg without consent', { leg: { room: ROOM, classification: CLS, member: CUSTOMER } }],
    ['a leg of another conversation', { leg: { room: `${APP}/channel/other`, classification: CLS, member: CUSTOMER, consentedAt: 't' } }],
    ['a callee\'s leg', { leg: { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: `CA${'d'.repeat(32)}` } }],
    ['a type that relays no call', { roomType: 'general' }],
  ])('DENY: %s starts no task', async (_label, over) => {
    const w = routerWorld(over);
    expect((await handleCallRecord(inbound, w.deps)).ok).toBe(false);
    expect(w.routed).toEqual([]);
  });
});

describe('the held caller\'s task', () => {
  const CC = { instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555', contactFlowId: 'f', appOrigin: 'https://chat.example.com' };

  it('DENY: carries the link, the conversation id and the pending leg as a STRING, and no content', () => {
    const input = taskInput(CC, { channelId: 'visit-1', purpose: 'call', name: 'Support call', clientToken: `call-${LEG}`, pendingLeg: LEG });
    expect(input.References).toEqual({
      conversation: { Type: 'URL', Value: expect.stringContaining('https://chat.example.com/') },
      conversationId: { Type: 'STRING', Value: 'visit-1' },
      pendingLeg: { Type: 'STRING', Value: LEG },
    });
    expect(input.Attributes).toEqual({ aeConversationId: 'visit-1', aePurpose: 'call' });
    expect(Object.keys(input)).not.toContain('Description');
  });

  it('DENY: a pending leg is a call id and nothing else', () => {
    expect(() => taskInput(CC, { channelId: 'visit-1', purpose: 'call', name: 'n', clientToken: 't', pendingLeg: 'hello there' })).toThrow();
  });
});

describe('the ingress role\'s grants for a call into support, at synth', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const cdk = require('aws-cdk-lib') as typeof import('aws-cdk-lib');
  const { Template } = require('aws-cdk-lib/assertions') as typeof import('aws-cdk-lib/assertions');
  const { BUNDLING_STACKS } = require('aws-cdk-lib/cx-api') as typeof import('aws-cdk-lib/cx-api');
  const { ConnectorsStack } = require('../../lib/stacks/connectors-stack') as typeof import('../../lib/stacks/connectors-stack');
  const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: [POOL], classification: CLS } };
  const CONNECT = {
    id: 'support-desk', vendor: 'amazon-connect', subscribes: ['CONNECTED_TO_AGENT', 'DISCONNECTED'], eventSource: 'aws.connect', classification: CLS, personIssuer: 'deployment',
    contactCenter: { instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555', contactFlowId: '66666666-7777-8888-9999-000000000000', appOrigin: 'https://chat.example.com' },
  };
  const ingress = (connectors: unknown[]) => {
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors, issuers: [{ id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true }] } });
    const stack = new ConnectorsStack(app, 'Connectors', {
      env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
      identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
      offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
    });
    const res = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
    const [, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('TwilioIngressRole'))!;
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties.Environment ?? {}).includes('TWILIO_ROUTES'))!;
    const st = (role.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) as Array<{ Sid?: string; Condition?: any }>;
    return { sid: (s: string) => st.find((x) => x.Sid === s), routes: JSON.stringify(fn.Properties.Environment.Variables.TWILIO_ROUTES) };
  };

  it('where a contact center routes the classification: reads consent to calls and claims a leg naming its member, attributes alone', () => {
    const r = ingress([TWILIO, CONNECT]);
    expect(r.sid('ReadCallConsentAlone')!.Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] } });
    expect(r.sid('ClaimACallersLeg')!.Condition).toEqual({
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`watch#ref#${CLS}#call-leg#*`] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'room', 'classification', 'member', 'updatedAt'] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    });
    expect(r.routes).toContain('contactCenter');
  });

  it('reads its conversation\'s type by a projection, beside the room\'s list, which is the one read the type check makes', () => {
    expect(ingress([TWILIO, CONNECT]).sid('ReadARoomsList')!.Condition).toEqual({
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'watchedRefs', 'updatedAt', 'conversationType'] },
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${APP}/channel/*`] },
      StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
      Null: { 'dynamodb:Attributes': 'false' },
    });
  });

  it('DENY: without a contact center, the ingress answers no call into support and holds neither grant', () => {
    const r = ingress([TWILIO]);
    expect([r.sid('ReadCallConsentAlone'), r.sid('ClaimACallersLeg')]).toEqual([undefined, undefined]);
    expect(r.sid('ReadARoomsList')!.Condition['ForAllValues:StringEquals']['dynamodb:Attributes']).toEqual(['channelArn', 'watchedRefs', 'updatedAt']);
    expect(r.routes).not.toContain('contactCenter');
  });
});

describe('a call into support is stepped up by a keypad code before it is routed (DESIGN-CONNECTOR-PERSON-MESSAGES section 7)', () => {
  it('on the member 1: texts a code to the number on record from the pool number called, never to the caller, and asks for it by keypad; nothing is routed yet', async () => {
    const w = world();
    await receiveVoice(call(), w.deps);
    const answer = await receiveVoice(call({ Digits: '1' }), w.deps);
    expect(w.texts).toEqual([expect.objectContaining({ from: POOL, to: '+15550100999' })]);
    expect(w.texts[0].to).not.toBe(CALLER);
    expect(answer.twiml).toContain('<Gather input="dtmf" numDigits="6"');
    expect(answer.twiml).toContain('prompt-ask');
    // AN ABSENT CODE: the gather times out into the refused line and a hang-up.
    expect(answer.twiml).toMatch(/<\/Gather><Say>prompt-refused<\/Say><Hangup\/>/);
    expect([w.routes, w.posts, w.asks]).toEqual([[], [], []]);
  });

  it('DENY: a wrong code is asked again, and the third wrong one refuses the call with the templated line, releases the leg and starts no task', async () => {
    const w = world();
    await receiveVoice(call(), w.deps);
    await receiveVoice(call({ Digits: '1' }), w.deps);
    const wrong = codeIn(w.texts) === '000000' ? '111111' : '000000';
    expect((await receiveVoice(call({ Digits: wrong }), w.deps)).twiml).toContain('prompt-wrong');
    expect((await receiveVoice(call({ Digits: wrong }), w.deps)).twiml).toContain('prompt-wrong');
    const third = await receiveVoice(call({ Digits: wrong }), w.deps);
    expect(third.twiml).toContain('<Say>prompt-refused</Say><Hangup/>');
    expect(w.released).toEqual([keyOf(LEG)]);
    expect([w.routes, w.posts]).toEqual([[], []]);
  });

  it('DENY: the right code after it was burned routes nothing', async () => {
    const w = world();
    await receiveVoice(call(), w.deps);
    await receiveVoice(call({ Digits: '1' }), w.deps);
    const code = codeIn(w.texts);
    const wrong = code === '000000' ? '111111' : '000000';
    for (let i = 0; i < 3; i++) await receiveVoice(call({ Digits: wrong }), w.deps);
    await receiveVoice(call({ Digits: code }), w.deps);
    expect(w.routes).toEqual([]);
  });

  it('DENY: with no number on record, or no step-up configured, the call is not routed and no task is started', async () => {
    const none = world();
    none.deps.stepUp = { ...none.deps.stepUp!, numberOnRecord: async () => undefined };
    await receiveVoice(call(), none.deps);
    const refused = await receiveVoice(call({ Digits: '1' }), none.deps);
    expect(refused.twiml).toContain('<Say>prompt-refused</Say><Hangup/>');
    expect([none.texts, none.routes]).toEqual([[], []]);
    const bare = world();
    delete bare.deps.stepUp;
    const answer = await receiveVoice(call(), bare.deps);
    expect(answer.twiml).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Hangup/></Response>');
    expect([bare.items.size, bare.routes]).toEqual([0, []]);
  });

  it('the lines are the step-up-code template, not fixed English', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'telephony', 'call-leg-deps.ts'), 'utf8');
    expect(src).toContain("codeText: (code) => templateLine('step-up-code', {}, { form: 'call', values: { code } }),");
    expect(src).toContain("prompt: (form) => templateLine('step-up-code', {}, { form }),");
  });
});
