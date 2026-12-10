/**
 * A HELD CALLER NO AGENT ANSWERS IS ENDED IN THE DECLARED TIME (DESIGN-AMAZON-CONNECT CC11; SPEC-TELEPHONY FR5, FR20).
 *
 *  - The connector declares how long a caller into support is held (`telephony.limits.holdMinutes`, default 5, at most 60).
 *  - The router times the hold BEFORE it starts the caller's contact-center task: a `call-hold` deadline, ids only. A hold that
 *    cannot be timed starts no task.
 *  - When the hold comes due with no agent's leg naming the held leg, the caller hears `call-hold.callback` and is hung up, and the
 *    call's end is posted into the conversation. A leg the connector could not be asked to end is released by the router.
 *  - OWNER DECISION: the callback is a second contact-center task, purpose `callback`, carrying the conversation's link and id and
 *    the caller's person id, and no content and no phone number. The hold is claimed once on the leg's own item, so one timed-out
 *    hold starts one callback task, never two. The conversation watches the callback's contact with no held leg on it, so its
 *    agent is added by the same contact-center path and no leg is dialed: the agent calls back by the outbound call path.
 *  - DENY: a hold an agent answered in time, a leg that already ended, a closed conversation or a caller leaving a voicemail ends
 *    nothing and posts nothing.
 *  - The router holds no token: it holds the invoke of its connector's sender by the `router` alias, which says the callback line
 *    and hangs up only a leg the conversation holds, the salt, the IngressApi URL's parameter and the release of its own
 *    classification's call legs, and only where a twilio connector carries its calls.
 */
process.env.CLASSIFICATION = 'standard';
import { callLimitsOf, DEFAULT_CALL_LIMITS } from '../../lambda/src/lib/telephony/call-limits';
import { callHoldFiringOf } from '../../lambda/src/lib/event-deadlines';
import { endHeldCall, type HeldCallDeps } from '../../lambda/src/lib/telephony/held-calls';
import { sayAndHangUp, type LegHolder } from '../../lambda/src/lib/telephony/call-legs';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { connectorErrors } from '../../lib/config/connectors';
import { connectorContextOf } from '../../lib/constructs/connectors';
import { startCallTask, startCallbackTask } from '../../lambda/src/lib/telephony/call-tasks';
import { connectAgentLeg } from '../../lambda/src/lib/telephony/held-calls';
import { heldCallDepsFromEnv } from '../../lambda/src/lib/telephony/call-leg-deps';
import { __setSenderInvoke } from '../../lambda/src/lib/telephony/twilio-rest';
import { TWILIO_SENDER_ALIASES } from '../../lambda/src/lib/telephony/twilio-sender-callers';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const CUSTOMER_ID = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const CUSTOMER = `${APP}/user/${CUSTOMER_ID}`;
const AGENT = `${APP}/user/agent`;
const CLS = 'standard';
const LEG = `CA${'c'.repeat(32)}`;
const AGENT_LEG = `CA${'a'.repeat(32)}`;
const keyOf = (sid: string) => refWatchKey(CLS, 'call-leg', sid);

function world(over: { legs?: Record<string, LegHolder | null>; closed?: string; redirect?: boolean; hangUp?: boolean; claim?: 'failed' } = {}) {
  const legs: Record<string, LegHolder | null> = over.legs ?? { [LEG]: { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't' } };
  const said: Array<{ sid: string; room: string; twiml: string }> = [];
  const ended: string[] = [];
  const released: string[] = [];
  const posted: string[] = [];
  const callbacks: Array<{ room: string; callId: string; member: string }> = [];
  const marks = new Set<string>();
  const deps: HeldCallDeps = {
    classification: CLS,
    closed: async () => over.closed,
    holderOf: async (k) => Object.entries(legs).find(([sid]) => keyOf(sid) === k)?.[1] ?? null,
    legsOf: async () => Object.keys(legs).map((sid) => `call-leg#${sid}`),
    // THE LINE AND THE HANG-UP AS THE SENDER MAKES THEM (`twilio-sender.ts`): its TwiML, on the conversation's own leg.
    sayAndHangUp: async (sid, room, line) => { if (over.redirect === false) throw new Error('refused'); said.push({ sid, room, twiml: sayAndHangUp(line) }); return true; },
    hangUp: async (sid) => { if (over.hangUp === false) throw new Error('refused'); ended.push(sid); },
    release: async (k) => { released.push(k); return true; },
    postEnd: async (_room, callId) => { posted.push(callId); return true; },
    line: () => 'No agent is free right now. An agent will call you back.',
    // THE CLAIM AS THE STORE MAKES IT: once per leg's item, naming this room and caller.
    claimTimeout: async (k, room, member) => {
      if (over.claim) return over.claim;
      const h = Object.entries(legs).find(([sid]) => keyOf(sid) === k)?.[1];
      if (!h || h.room !== room || h.member !== member || marks.has(k)) return 'taken';
      marks.add(k);
      return 'claimed';
    },
    requestCallback: async (room, caller) => { callbacks.push({ room, ...caller }); return true; },
  };
  return { deps, said, ended, released, posted, callbacks };
}

describe('the hold a connector declares', () => {
  it('defaults to five minutes and is never longer than an hour', () => {
    expect(DEFAULT_CALL_LIMITS.holdMinutes).toBe(5);
    expect(callLimitsOf(undefined).holdMinutes).toBe(5);
    expect(callLimitsOf({ holdMinutes: 10 }).holdMinutes).toBe(10);
    expect(callLimitsOf({ holdMinutes: 600 }).holdMinutes).toBe(60);
  });

  it('DENY: synth refuses a hold that is not a whole number of minutes up to sixty', () => {
    const ctx = connectorContextOf({ entries: [{ id: 'deployment', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] } }] } as never);
    const twilio = (holdMinutes: unknown) => ({ id: 'tw', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS, limits: { holdMinutes } } });
    expect(connectorErrors([twilio(5)] as never, ctx, ['connectors']).filter((e) => e.includes('holdMinutes'))).toEqual([]);
    for (const bad of [0, 1.5, 61, 'five']) expect(connectorErrors([twilio(bad)] as never, ctx, ['connectors']).some((e) => e.includes('holdMinutes'))).toBe(true);
  });
});

describe('the hold is timed before the task starts', () => {
  const CC = { instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555', contactFlowId: 'f', appOrigin: 'https://chat.example.com' };
  beforeAll(() => { process.env.CONTACT_CENTER = JSON.stringify(CC); });
  afterAll(() => { delete process.env.CONTACT_CENTER; });

  it('schedules the hold, then starts the task and watches the contact', async () => {
    const order: string[] = [];
    const id = await startCallTask(ROOM, { callId: LEG, member: CUSTOMER }, {
      schedule: async (room, callId) => { order.push(`hold:${room === ROOM}:${callId}`); return true; },
      start: async () => { order.push('start'); return { ContactId: '12345678-1234-1234-1234-123456789012' }; },
      watch: async () => { order.push('watch'); },
    });
    expect(id).toBe('12345678-1234-1234-1234-123456789012');
    expect(order).toEqual([`hold:true:${LEG}`, 'start', 'watch']);
  });

  it('DENY: a hold that cannot be timed starts no task', async () => {
    const started: unknown[] = [];
    const id = await startCallTask(ROOM, { callId: LEG, member: CUSTOMER }, {
      schedule: async () => false, start: async (i) => { started.push(i); return { ContactId: '12345678-1234-1234-1234-123456789012' }; }, watch: async () => undefined,
    });
    expect(id).toBeUndefined();
    expect(started).toEqual([]);
  });

  it('a firing carries the conversation and the call id alone; anything else is not one', () => {
    expect(callHoldFiringOf({ kind: 'call-hold', channelArn: ROOM, callId: LEG })).toEqual({ kind: 'call-hold', channelArn: ROOM, callId: LEG });
    expect(callHoldFiringOf({ kind: 'call-hold', channelArn: ROOM, callId: 'hello' })).toBeNull();
    expect(callHoldFiringOf({ kind: 'call-hold', channelArn: 'nowhere', callId: LEG })).toBeNull();
    expect(callHoldFiringOf({ kind: 'call-holding', channelArn: ROOM, meetingId: LEG })).toBeNull();
  });
});

describe('the hold comes due', () => {
  it('with no agent: the caller hears the callback line and is hung up, and the call\'s end is posted', async () => {
    const w = world();
    expect(await endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps)).toEqual({ ran: true, callback: true });
    expect(w.said).toHaveLength(1);
    expect(w.said[0].sid).toBe(LEG);
    expect(w.said[0].room).toBe(ROOM);
    expect(w.said[0].twiml).toContain('<Say>No agent is free right now. An agent will call you back.</Say><Hangup/>');
    expect(w.posted).toEqual([LEG]);
    // AN ENDED LEG IS RELEASED BY ITS OWN STATUS, which counts its minutes.
    expect(w.released).toEqual([]);
  });

  it('a redirect the connector refuses ends the leg; a leg it cannot end at all is released here', async () => {
    const a = world({ redirect: false });
    await endHeldCall({ channelArn: ROOM, callId: LEG }, a.deps);
    expect([a.ended, a.released, a.posted]).toEqual([[LEG], [], [LEG]]);
    const b = world({ redirect: false, hangUp: false });
    await endHeldCall({ channelArn: ROOM, callId: LEG }, b.deps);
    expect([b.released, b.posted]).toEqual([[keyOf(LEG)], [LEG]]);
  });

  it('DENY: a hold an agent answered in time gets no callback: nothing is said, ended or posted', async () => {
    const w = world({ legs: {
      [LEG]: { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't' },
      [AGENT_LEG]: { room: ROOM, classification: CLS, member: AGENT, peer: LEG, consentedAt: 't' },
    } });
    expect(await endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps)).toEqual({ ran: false, reason: 'an agent\'s leg joined the call' });
    expect([w.said, w.ended, w.posted, w.released, w.callbacks]).toEqual([[], [], [], [], []]);
  });

  it.each([
    ['the held leg ended', { legs: { [LEG]: null } }],
    ['a leg of another conversation', { legs: { [LEG]: { room: `${APP}/channel/other`, classification: CLS, member: CUSTOMER, consentedAt: 't' } } }],
    ['a leg that never consented', { legs: { [LEG]: { room: ROOM, classification: CLS, member: CUSTOMER } } }],
    ['a callee\'s leg', { legs: { [LEG]: { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', peer: AGENT_LEG } } }],
    ['a caller leaving a voicemail', { legs: { [LEG]: { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't', voicemailAt: 't' } } }],
    ['a closed conversation', { closed: 'archived' }],
  ])('DENY: %s ends nothing and posts nothing', async (_label, over) => {
    const w = world(over as never);
    expect((await endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps)).ran).toBe(false);
    expect([w.said, w.ended, w.posted, w.released, w.callbacks]).toEqual([[], [], [], [], []]);
  });
});

describe('the callback is a second contact-center task (owner decision)', () => {
  const CC = { instanceArn: 'arn:aws:connect:us-east-1:111122223333:instance/11111111-2222-3333-4444-555555555555', contactFlowId: 'f', appOrigin: 'https://chat.example.com' };
  const CONTACT = '87654321-4321-4321-4321-210987654321';
  beforeAll(() => { process.env.CONTACT_CENTER = JSON.stringify(CC); });
  afterAll(() => { delete process.env.CONTACT_CENTER; });

  it('a timed-out hold asks for the caller\'s callback, naming the conversation and the caller', async () => {
    const w = world();
    await endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps);
    expect(w.callbacks).toEqual([{ room: ROOM, callId: LEG, member: CUSTOMER }]);
  });

  it('DENY: a callback task is started once per timed-out hold, never twice', async () => {
    const w = world();
    const first = await endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps);
    const again = await endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps);
    expect(first.callback).toBe(true);
    expect(again).toEqual({ ran: true, callback: false });
    expect(w.callbacks).toHaveLength(1);
  });

  it('DENY: a hold that cannot be claimed says nothing and asks for nothing; its delivery is retried', async () => {
    const w = world({ claim: 'failed' });
    await expect(endHeldCall({ channelArn: ROOM, callId: LEG }, w.deps)).rejects.toThrow('could not be claimed');
    expect([w.said, w.ended, w.posted, w.callbacks]).toEqual([[], [], [], []]);
  });

  it('DENY: the callback task carries no content and no phone number: the link, the conversation id and the caller\'s person id', async () => {
    const inputs: any[] = [];
    const watched: unknown[][] = [];
    const told: unknown[][] = [];
    const id = await startCallbackTask(ROOM, { callId: LEG, member: CUSTOMER }, {
      start: async (i) => { inputs.push(i); return { ContactId: CONTACT }; },
      watch: async (...a) => { watched.push(a); },
      tell: async (...a) => { told.push(a); },
    });
    expect(id).toBe(CONTACT);
    const input = inputs[0];
    expect(input.ClientToken).toBe(`callback-${LEG}`);
    expect(input.Attributes).toEqual({ aeConversationId: 'visit-1', aePurpose: 'callback' });
    expect(Object.keys(input.References).sort()).toEqual(['conversation', 'conversationId', 'member']);
    expect(input.References.member).toEqual({ Type: 'STRING', Value: CUSTOMER_ID });
    expect(input.References.conversation.Value).toMatch(/^https:\/\/chat\.example\.com\//);
    expect(input).not.toHaveProperty('Description');
    // NO NUMBER AND NO WORDS: the task holds no phone number and not the call's id.
    const references = JSON.stringify(input.References) + JSON.stringify(input.Attributes) + input.Name;
    expect(references).not.toMatch(/\+?\d{10,}/);
    expect(references).not.toContain(LEG);
    // THE CONVERSATION WATCHES THE CONTACT WITH NO HELD LEG, and the room is told it was requested.
    expect(watched).toEqual([[ROOM, 'contact-center-contact', CONTACT]]);
    expect(told).toEqual([[ROOM, LEG, true]]);
  });

  it('DENY: a caller named by anything but a person id starts no task', async () => {
    for (const member of [`${APP}/user/+15550100001`, `${APP}/user/customer`, 'nobody']) {
      const inputs: unknown[] = [];
      expect(await startCallbackTask(ROOM, { callId: LEG, member }, { start: async (i) => { inputs.push(i); return { ContactId: CONTACT }; }, watch: async () => undefined, tell: async () => undefined })).toBeUndefined();
      expect(inputs).toEqual([]);
    }
  });

  it('a task that could not be started tells the room it was not requested, and watches nothing', async () => {
    const watched: unknown[] = [];
    const told: unknown[][] = [];
    const id = await startCallbackTask(ROOM, { callId: LEG, member: CUSTOMER }, {
      start: async () => { throw new Error('throttled'); }, watch: async (...a) => { watched.push(a); }, tell: async (...a) => { told.push(a); },
    });
    expect(id).toBeUndefined();
    expect(watched).toEqual([]);
    expect(told).toEqual([[ROOM, LEG, false]]);
  });

  it('the agent connected to the callback is dialed no leg: the callback contact names no held caller', async () => {
    const placed: unknown[] = [];
    const told: string[] = [];
    const out = await connectAgentLeg({ room: ROOM, contactId: CONTACT, detailType: 'amazon-connect.CONNECTED_TO_AGENT', agentArn: AGENT }, {
      classification: CLS,
      contactWatch: async () => ({ room: ROOM, classification: CLS }),
      holds: async () => true, isMember: async () => true, cleared: async () => true,
      place: async (p) => { placed.push(p); return { ok: true, leg: AGENT_LEG }; },
      tellNoLeg: async (room) => { told.push(room); },
    });
    expect(out).toEqual({ placed: false, reason: 'no-held-caller' });
    expect([placed, told]).toEqual([[], []]);
  });
});

describe('the router\'s call grants, at synth', () => {
  /* eslint-disable @typescript-eslint/no-var-requires */
  const cdk = require('aws-cdk-lib') as typeof import('aws-cdk-lib');
  const { contactCenterCallWiring } = require('../../lib/constructs/contact-center-grants') as typeof import('../../lib/constructs/contact-center-grants');
  const TWILIO = { id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS, limits: { holdMinutes: 7 } } };
  const wiring = (connectors: unknown[], classification = CLS) => {
    const stack = new cdk.Stack(new cdk.App({ context: { connectors, capabilities: ['connectors'] } }), 'S', { env: { account: '111122223333', region: 'us-east-1' } });
    return contactCenterCallWiring(stack, classification, 'arn:aws:dynamodb:us-east-1:111122223333:table/ChannelContext');
  };

  it('names the connector\'s sender and salt alone, no token, the IngressApi URL alone, and the release of this classification\'s legs alone', () => {
    const w = wiring([TWILIO])!;
    const st = Object.fromEntries(w.statements.map((s) => [s.sid, s.toStatementJson()]));
    expect(st.TheCallConnectorsSaltAlone.Action).toBe('secretsmanager:GetSecretValue');
    expect(st.TheCallConnectorsSaltAlone.Resource).toMatch(/connector\/fs-twilio\/ingress-salt-\?{6}$/);
    expect(st.TheCallConnectorsSenderAlone).toMatchObject({ Action: 'lambda:InvokeFunction' });
    expect(st.TheCallConnectorsSenderAlone.Resource).toMatch(/:function:[^:]+-twilio-sender-fs-twilio:router$/);
    // DENY: the router holds no token; the sender makes its calls.
    expect(JSON.stringify(w.statements.map((s) => s.toStatementJson()))).not.toContain('twilio-auth-token');
    expect(JSON.parse(w.env.TWILIO_SMS)).not.toHaveProperty('authTokenSecret');
    expect(st.TheIngressApiUrlAlone.Resource).toMatch(/parameter.*\/shared\/connectors\/ingress-api-url$/);
    expect(st.ReleaseOneCallLegOfThisClassification).toMatchObject({
      Action: 'dynamodb:DeleteItem',
      Condition: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`watch#ref#${CLS}#call-leg#*`] } },
    });
    expect(JSON.parse(w.env.TWILIO_CALLS).holdMinutes).toBe(7);
    expect(JSON.parse(w.env.TWILIO_SMS).classification).toBe(CLS);
  });

  // THE ROUTER'S CALLBACK LINE GOES THROUGH ITS SENDER'S `router` ALIAS: the router holds no token, so a line said on its own
  // account would be refused and the caller would hear nothing before the hang-up.
  it('says the callback line through the sender\'s router alias, naming the conversation, the leg and the words, never TwiML', async () => {
    const w = wiring([TWILIO])!;
    const asked: Array<{ fn: string; payload: unknown }> = [];
    __setSenderInvoke(async (fn, payload) => { asked.push({ fn, payload }); return { ok: true, result: null }; });
    try {
      const deps = heldCallDepsFromEnv(CLS, { closed: async () => undefined, postEnd: async () => true, requestCallback: async () => true }, { TWILIO_SMS: w.env.TWILIO_SMS, TWILIO_CALLS: w.env.TWILIO_CALLS })!;
      expect(await deps.sayAndHangUp(LEG, ROOM, 'An agent will call you back.')).toBe(true);
      expect(asked).toEqual([{
        fn: expect.stringMatching(/:function:[^:]+-twilio-sender-fs-twilio:router$/),
        payload: { op: 'sayAndHangUp', args: { room: ROOM, callSid: LEG, line: 'An agent will call you back.' } },
      }]);
      expect(TWILIO_SENDER_ALIASES.router).toContain('sayAndHangUp');
    } finally {
      __setSenderInvoke();
    }
  });

  it('DENY: a router whose classification no twilio connector carries holds no telephony grant', () => {
    expect(wiring([TWILIO], 'premium')).toBeUndefined();
    expect(wiring([])).toBeUndefined();
  });
});
