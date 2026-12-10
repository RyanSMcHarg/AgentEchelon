/**
 * A CALL IS ASKED FOR ONLY BY A PERSON'S OWN MESSAGE (SPEC-TELEPHONY FR1, FR9, FR14; DESIGN-TELEPHONY section 4).
 *
 *  - A person's own message with a `notify.call` directive that mentions exactly one other member places one call, between its
 *    writer and that member, through `placeCall` (`callChannelNotification`).
 *  - An assistant only proposes a call (`propose_call`, `request_call`): the proposal is addressed to the person who asked and names
 *    the member; its confirm is that person's own message, which the chat app sends.
 *  - DENY: an assistant's message, a relayed line, a private message, `@all`, a mention of nobody or of two members, a non-member, a
 *    type that relays no call, and a number without its consent to calls each place nothing. Consent to texts is never consent
 *    to calls.
 *  - At synth: the Connectors stack publishes the IngressApi URL, and the notification bridge reads it, with the conversation
 *    store its call legs live in.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { callChannelNotification, parseNotifyDirective } from '../../lambda/src/lib/channel-notify';
import { placeCall, type PlaceCallDeps } from '../../lambda/src/lib/telephony/call-legs';
import { callLine } from '../../lambda/src/lib/telephony/call-leg-deps';
import { mayNotify } from '../../lambda/src/lib/notice-preferences';
import { CALL_REQUEST_TOOL, callRequestOffered, offerCallRequest } from '../../lambda/src/lib/call-request-offer';
import { PERSON_ASKER } from '../../lambda/src/lib/proposals';
import { SHARED_SSM } from '../../lib/stacks/agent-classification-common';
import { ConnectorsStack } from '../../lib/stacks/connectors-stack';
import * as fs from 'fs';
import * as path from 'path';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const CUSTOMER = `${APP}/user/customer`;
const DISPATCH = `${APP}/user/dispatch`;
const OUTSIDER = `${APP}/user/outsider`;
const BOT = `${APP}/bot/field-assist`;
const CLS = 'standard';
const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS };
const callDirective = parseNotifyDirective(JSON.stringify({ notify: { call: true } }))!;

/** A conversation of `CLS` whose members are `members`, read through a fake Amazon Chime SDK client. */
function chimeOf(members: string[]) {
  return {
    send: async (cmd: { constructor: { name: string }; input: Record<string, unknown> }) => {
      if (cmd.constructor.name === 'ListTagsForResourceCommand') return { Tags: [{ Key: 'classification', Value: CLS }] };
      if (cmd.constructor.name === 'DescribeChannelMembershipCommand') {
        if (members.includes(String(cmd.input.MemberArn))) return {};
        throw Object.assign(new Error('no'), { name: 'NotFoundException' });
      }
      throw new Error(`unexpected ${cmd.constructor.name}`);
    },
  } as never;
}
const cleared = { clearanceOf: async () => ({ state: 'held' as const, token: CLS, held: [CLS], groups: [], admin: false }) } as never;

describe('a call is asked for only by a person\'s own message', () => {
  const ask = (over: Partial<Parameters<typeof callChannelNotification>[0]> = {}, members = [TECH, CUSTOMER, DISPATCH], relaysCall = true) => {
    const place = jest.fn(async (a: { room: string; callerArn: string; calleeArn: string }) => ({ ok: true as const, legs: [`CA${'a'.repeat(32)}`, `CA${'b'.repeat(32)}`] as [string, string], a }));
    return {
      place,
      run: () => callChannelNotification({
        channelArn: ROOM, senderArn: TECH, messageText: 'Calling @<Casey|customer>', directive: callDirective, personSent: true,
        ...over,
        deps: { chime: chimeOf(members), directory: cleared, relaysCall: async () => relaysCall, place },
      }),
    };
  };

  it('the directive reads `notify.call`, and a person\'s message mentioning one member places one call between them', async () => {
    expect(callDirective.notify).toEqual({ email: false, call: true });
    const a = ask();
    expect(await a.run()).toEqual({ placed: true, legs: [`CA${'a'.repeat(32)}`, `CA${'b'.repeat(32)}`] });
    expect(a.place).toHaveBeenCalledWith({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER });
  });

  it('DENY: an assistant\'s message never places a call, whatever its directive says', async () => {
    const a = ask({ senderArn: BOT, personSent: false });
    expect(await a.run()).toEqual({ placed: false, refused: 'not-a-persons-message' });
    const b = ask({ senderArn: BOT, personSent: true });
    expect(await b.run()).toEqual({ placed: false, refused: 'not-a-persons-message' });
    expect(a.place).not.toHaveBeenCalled();
    expect(b.place).not.toHaveBeenCalled();
  });

  it('DENY: a mention of nobody, of two members, `@all`, a private message or a target list places nothing', async () => {
    const cases: Array<[Partial<Parameters<typeof callChannelNotification>[0]>, string]> = [
      [{ messageText: 'Calling them' }, 'mentions-no-one'],
      [{ messageText: 'Calling @<Tech|tech>' }, 'mentions-no-one'],
      [{ messageText: 'Calling @<Casey|customer> and @<Dana|dispatch>' }, 'mentions-more-than-one'],
      [{ messageText: '@all calling @<Casey|customer>' }, 'addresses-the-room'],
      [{ privateMessage: true }, 'addressed-privately'],
      [{ directive: { ...callDirective, targets: [{ person: CUSTOMER }] } }, 'addressed-privately'],
    ];
    for (const [over, refused] of cases) {
      const a = ask(over);
      expect(await a.run()).toEqual({ placed: false, refused });
      expect(a.place).not.toHaveBeenCalled();
    }
  });

  it('DENY: a non-member, on either side, and a type that relays no call place nothing', async () => {
    const outsider = ask({ messageText: 'Calling @<Out|outsider>' });
    expect(await outsider.run()).toEqual({ placed: false, refused: 'not-a-member' });
    const callerGone = ask({}, [CUSTOMER]);
    expect(await callerGone.run()).toEqual({ placed: false, refused: 'not-a-member' });
    const noRelay = ask({}, undefined, false);
    expect(await noRelay.run()).toEqual({ placed: false, refused: 'type-relays-no-call' });
    for (const a of [outsider, callerGone, noRelay]) expect(a.place).not.toHaveBeenCalled();
  });
});

describe('a call rings only a number with its consent to calls', () => {
  const NUMBERS: Record<string, string> = { [TECH]: '+15550100111', [CUSTOMER]: '+15550100222' };
  const placing = (consented: (arn: string) => boolean) => {
    const dialed: string[] = [];
    const deps: PlaceCallDeps = {
      classification: CLS, pool: ['+15550100001'], salt: async () => 'salt', holderOf: async () => null, closed: async () => undefined,
      isMember: async (_r, m) => m === TECH || m === CUSTOMER, isCleared: async () => true, consent: async () => true, post: async () => undefined,
      release: async () => true, line: callLine,
      account: async () => ({ accountSid: `AC${'0'.repeat(32)}`, authToken: 't' }), url: (k) => `https://ingress.example.com/twilio/fs/${k}`,
      numberOf: async (m) => NUMBERS[m] ?? null, consentedToCalls: async (m) => consented(m),
      addToList: async () => 'added', claim: async (_k, w) => w.room,
      create: async (_a, a) => { dialed.push(a.to); return `CA${String(dialed.length).repeat(32)}`; }, end: async () => undefined,
    };
    return { deps, dialed };
  };

  it('DENY: the callee\'s or the caller\'s number without its consent to calls is never dialed', async () => {
    for (const missing of [CUSTOMER, TECH]) {
      const p = placing((m) => m !== missing);
      expect(await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, p.deps)).toEqual({ ok: false, reason: 'no-consent' });
      expect(p.dialed).toEqual([]);
    }
    const p = placing(() => true);
    expect((await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, p.deps)).ok).toBe(true);
    expect(p.dialed).toEqual([NUMBERS[TECH], NUMBERS[CUSTOMER]]);
  });

  it('DENY: consent to texts is not consent to calls, and the reverse', () => {
    const at = { at: '2026-11-22T10:00:00.000Z', surface: 'chat-settings', wording: 'w' };
    const textsOnly = { muted: {}, smsConsent: { h1: at } };
    const callsOnly = { muted: {}, callConsent: { h1: at } };
    expect(mayNotify(textsOnly, 'call', 'conversation', { numberHash: 'h1' })).toEqual({ ok: false, reason: 'no-consent' });
    expect(mayNotify(textsOnly, 'sms', 'conversation', { numberHash: 'h1' })).toEqual({ ok: true });
    expect(mayNotify(callsOnly, 'call', 'conversation', { numberHash: 'h1' })).toEqual({ ok: true });
    expect(mayNotify(callsOnly, 'sms', 'conversation', { numberHash: 'h1' })).toEqual({ ok: false, reason: 'no-consent' });
    expect(mayNotify(callsOnly, 'call', 'conversation', { numberHash: 'h2' })).toEqual({ ok: false, reason: 'no-consent' });
    expect(mayNotify(null, 'call', 'conversation', { numberHash: 'h1' })).toEqual({ ok: false, reason: 'unreadable' });
  });
});

describe('an assistant only proposes a call', () => {
  const turn = { channelArn: ROOM, requesterArn: TECH, classification: CLS, correlationId: 'm-1' };
  const deps = () => {
    const written: unknown[] = [];
    const posted: Array<{ to: string; card: { op: string; callee?: string } }> = [];
    return {
      written, posted,
      d: {
        writeProposal: async (r: unknown) => { written.push(r); },
        cardText: async () => 'Call them?',
        postCard: async (a: { content: string; to: string; card: { op: string; callee?: string } }) => { posted.push(a); },
        isMember: async (id: string) => id === 'customer',
      },
    };
  };

  it('is offered only where the type relays a call, and records a proposal to the asker naming the member', async () => {
    expect(CALL_REQUEST_TOOL).toBe('propose_call');
    expect(callRequestOffered('service-visit')).toBe(true);
    expect(callRequestOffered('general')).toBe(false);
    expect(callRequestOffered(undefined)).toBe(false);
    const x = deps();
    expect((await offerCallRequest(turn, { member: 'customer' }, x.d)).offered).toBe(true);
    expect(x.written[0]).toMatchObject({ op: 'request_call', callee: 'customer', personArn: TECH, addressedAs: PERSON_ASKER, channelArn: ROOM });
    expect(x.posted[0]).toMatchObject({ to: TECH, card: { op: 'request_call', callee: 'customer' } });
  });

  it('DENY: a proposal for a non-member, for the asker themselves, or for a malformed id is never recorded', async () => {
    for (const member of ['outsider', 'tech', 'a/b', '', undefined]) {
      const x = deps();
      expect((await offerCallRequest(turn, { member }, x.d)).error).toBeDefined();
      expect(x.written).toEqual([]);
      expect(x.posted).toEqual([]);
    }
  });
});

describe('the call wiring at synth', () => {
  it('the Connectors stack publishes the IngressApi URL, and the bridge reads that parameter alone', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lib/stacks/notification-stack.ts'), 'utf8');
    expect(src).toContain("fn.addEnvironment('TWILIO_CALLS', JSON.stringify({\n    ingressUrlParameter: SHARED_SSM.ingressApiUrl,");
    expect(src).toContain("fn.addEnvironment('CHANNEL_CONTEXT_TABLE'");
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY }] } });
    const stack = new ConnectorsStack(app, 'Connectors', {
      env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
      identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
      offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
    });
    const t = Template.fromStack(stack);
    t.hasResourceProperties('AWS::SSM::Parameter', { Name: SHARED_SSM.ingressApiUrl });
    const ingress = Object.values(t.findResources('AWS::Lambda::Function')).find((r: any) => r.Properties.Environment?.Variables?.TWILIO_ROUTES) as any;
    expect(ingress.Properties.Environment.Variables.CHANNEL_CONTEXT_TABLE).toBeDefined();
  });
});

