/**
 * A CALL OVER A SPEND LIMIT IS REFUSED (SPEC-TELEPHONY FR20; `call-limits.ts`).
 *
 *  - A deployment declares its limits on its twilio connector (`telephony.limits`); what it leaves out takes a default, so no
 *    deployment's calls are unlimited. A limit that is not a positive whole number is refused at synth.
 *  - The breaker: an operator's `open` in SSM refuses every new call; this hour's call minutes at the limit refuse it too.
 *  - The cap: the account's live legs plus the new call's over two per allowed call refuse it.
 *  - A limit that cannot be read refuses the call (fail closed).
 *  - A refused call dials nothing. The person who asked is told from a template through the router's notice, and the operators
 *    by the admin notice path, once an hour per limit.
 *  - Every leg's minutes are counted into its hour once, at its end.
 *  - At synth, the ingress counts into the `call-minutes#` rows alone and reads its breaker; the breaker starts closed.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import * as fs from 'fs';
import * as path from 'path';
import { callLimitGate, callLimitRefusal, callLimitsOf, callMinutesKey, DEFAULT_CALL_LIMITS, legMinutes, WATCHED_LEG_READS_AT_ONCE, watchedLiveLegs } from '../../lambda/src/lib/telephony/call-limits';
import { liveCallSids } from '../../lambda/src/lib/telephony/twilio-rest';
import { placeCall, receiveStatus, type PlaceCallDeps } from '../../lambda/src/lib/telephony/call-legs';
import { callChannelNotification, parseNotifyDirective } from '../../lambda/src/lib/channel-notify';
import { callLine } from '../../lambda/src/lib/telephony/call-leg-deps';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { connectorErrors } from '../../lib/config/connectors';
import { connectorContextOf } from '../../lib/constructs/connectors';
import { DEFAULT_NOTICE_COPY, NOTICE_AUDIENCE } from '../../lambda/src/lib/notice-copy';
import { shippedAdminNoticeText } from '../../lambda/src/lib/admin-notice-templates';
import { ConnectorsStack } from '../../lib/stacks/connectors-stack';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const CUSTOMER = `${APP}/user/customer`;
const CLS = 'standard';
const LEG_A = `CA${'a'.repeat(32)}`;

const readings = (over: Partial<{ open: boolean; minutes: number; legs: number; fail: boolean }> = {}) => ({
  breakerOpen: async () => { if (over.fail) throw new Error('ssm'); return over.open ?? false; },
  minutesThisHour: async () => over.minutes ?? 0,
  liveLegs: async () => over.legs ?? 0,
});

describe('the limits a deployment declares', () => {
  it('takes the defaults for what it leaves out, so no deployment\'s calls are unlimited', () => {
    expect(callLimitsOf(undefined)).toEqual(DEFAULT_CALL_LIMITS);
    expect(callLimitsOf({ concurrentCalls: 2 })).toEqual({ ...DEFAULT_CALL_LIMITS, concurrentCalls: 2 });
    expect(callLimitsOf({ callMinutesPerHour: -1, concurrentCalls: 1.5 })).toEqual(DEFAULT_CALL_LIMITS);
  });

  it('DENY: a limit that is not a positive whole number, or an unknown limit, is refused', () => {
    const ctx = connectorContextOf({ entries: [{ id: 'deployment', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] } }] });
    const twilio = (limits: unknown) => ({ id: 'fs-twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS, limits } });
    expect(connectorErrors([twilio({ callMinutesPerHour: 60, concurrentCalls: 3 })], ctx, ['connectors'])).toEqual([]);
    expect(connectorErrors([twilio({ callMinutesPerHour: 0 })], ctx, ['connectors']).join('\n')).toContain('telephony.limits.callMinutesPerHour is a positive whole number');
    expect(connectorErrors([twilio({ dailyDollars: 5 })], ctx, ['connectors']).join('\n')).toContain('telephony.limits.dailyDollars is not a call limit');
  });

  it('counts every started minute of a leg, and nothing for one never answered', () => {
    expect(legMinutes('0')).toBe(0);
    expect(legMinutes(undefined)).toBe(0);
    expect(legMinutes('61')).toBe(2);
    expect(legMinutes('60')).toBe(1);
  });
});

describe('a new call is refused over a limit', () => {
  const limits = { callMinutesPerHour: 60, concurrentCalls: 2, holdMinutes: 5, textsPerHour: 300 };

  it('passes a call within every limit', async () => {
    expect(await callLimitRefusal(limits, readings({ minutes: 59, legs: 2 }))).toBeUndefined();
  });

  it.each([
    ['the breaker an operator opened', { open: true }, 'breaker-open'],
    ['this hour\'s minutes at the limit', { minutes: 60 }, 'minutes'],
    ['the cap on calls at once', { legs: 3 }, 'concurrent'],
    ['a limit that cannot be read', { fail: true }, 'unreadable'],
  ])('DENY: %s refuses it', async (_label, over, why) => {
    expect(await callLimitRefusal(limits, readings(over as never))).toBe(why);
  });

  it('a caller answered alone adds one leg, a call between members two', async () => {
    expect(await callLimitRefusal(limits, readings({ legs: 3 }), 1)).toBeUndefined();
    expect(await callLimitRefusal(limits, readings({ legs: 3 }), 2)).toBe('concurrent');
  });

  it('the deployed gate reads the breaker by its parameter and the hour\'s minutes by its row, and counts into that row', async () => {
    const sent: any[] = [];
    const at = Date.UTC(2026, 10, 23, 14, 30);
    const gate = callLimitGate({ connectorId: 'fs-twilio', breakerParameter: '/b', abuseTableParameter: '/t', limits }, {
      parameter: async (n) => (n === '/b' ? 'closed' : ''),
      table: async () => 'abuse',
      doc: { send: async (c: any) => { sent.push(c.input); return { Item: { minutes: 61 } }; } },
      liveLegs: async () => 0,
      now: () => at,
    });
    expect(await gate.refusal()).toBe('minutes');
    expect(sent[0].Key).toEqual({ pk: callMinutesKey('fs-twilio', at) });
    expect(callMinutesKey('fs-twilio', at)).toBe('call-minutes#fs-twilio#2026112314');
    await gate.charge(3);
    expect(sent[1]).toMatchObject({ Key: { pk: 'call-minutes#fs-twilio#2026112314' }, UpdateExpression: 'ADD #m :m SET #ttl = :ttl', ExpressionAttributeValues: expect.objectContaining({ ':m': 3 }) });
    const open = callLimitGate({ connectorId: 'fs-twilio', breakerParameter: '/b', abuseTableParameter: '/t' }, {
      parameter: async () => 'open', table: async () => 'abuse', doc: { send: async () => ({}) }, liveLegs: async () => 0,
    });
    expect(await open.refusal()).toBe('breaker-open');
  });

  it('DENY: a refused call dials nothing and claims no leg', async () => {
    const create = jest.fn(async () => LEG_A);
    const claim = jest.fn(async () => ROOM);
    const deps = {
      classification: CLS, pool: ['+15550100001'], salt: async () => 's', holderOf: async () => null, closed: async () => undefined,
      isMember: async () => true, isCleared: async () => true, consent: async () => true, post: async () => undefined, release: async () => true, line: callLine,
      account: async () => ({ accountSid: `AC${'0'.repeat(31)}1`, authToken: 't' }), url: () => 'https://x/y', numberOf: async () => '+15550100002',
      consentedToCalls: async () => true, addToList: async () => 'added' as const, claim, create,
      limits: { refusal: async () => 'concurrent' as const, charge: async () => undefined },
    } as PlaceCallDeps;
    expect(await placeCall({ room: ROOM, callerArn: TECH, calleeArn: CUSTOMER }, deps)).toEqual({ ok: false, reason: 'over-limit', limit: 'concurrent' });
    expect(create).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it('the person who asked is told, and nothing else of the call happens', async () => {
    const told = jest.fn(async () => undefined);
    const chime = { send: async (cmd: any) => (cmd.constructor.name === 'ListTagsForResourceCommand' ? { Tags: [{ Key: 'classification', Value: CLS }] } : {}) } as never;
    const out = await callChannelNotification({
      channelArn: ROOM, senderArn: TECH, messageText: 'Calling @<Casey|customer>', directive: parseNotifyDirective(JSON.stringify({ notify: { call: true } }))!, personSent: true,
      deps: {
        chime, directory: { clearanceOf: async () => ({ state: 'held', token: CLS, held: [CLS], groups: [], admin: false }) } as never,
        relaysCall: async () => true, place: async () => ({ ok: false, reason: 'over-limit', limit: 'minutes' }), overLimit: told,
      },
    });
    expect(out).toEqual({ placed: false, refused: 'over-limit' });
    expect(told).toHaveBeenCalledWith({ classification: CLS, room: ROOM, personArn: TECH, limit: 'minutes' });
  });

  it('the person\'s notice is a template said privately by the conversation\'s assistant; the operators\' is an admin notice, once an hour per limit', () => {
    expect(DEFAULT_NOTICE_COPY.callLimitReached).toBeTruthy();
    expect(NOTICE_AUDIENCE.callLimitReached).toBe('addressed');
    expect(shippedAdminNoticeText({ name: 'telephony-call-limit', values: { connector: 'fs-twilio', limit: 'minutes' } }).subject).toContain('fs-twilio');
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/lib/telephony/call-limit-notices.ts'), 'utf8');
    expect(src).toContain("sayThroughRouter(a.classification, { kind: 'callLimitReached', channelArn: a.room, botArn: primary.botArn, to: [a.personArn] })");
    expect(src).toContain('once: `call-limit:${sms.connectorId}:${a.limit}:${hourBucket(now)}`');
  });
});

describe('every leg\'s minutes count once', () => {
  it('a leg\'s end counts its minutes into its hour; a repeat of the end counts nothing', async () => {
    const charged: number[] = [];
    const items = new Map<string, any>([[refWatchKey(CLS, 'call-leg', LEG_A), { room: ROOM, classification: CLS, member: TECH, consentedAt: 't' }]]);
    const deps = {
      classification: CLS, pool: [], salt: async () => 's', holderOf: async (k: string) => items.get(k) ?? null, closed: async () => undefined,
      isMember: async () => true, isCleared: async () => true, consent: async () => true, post: async () => undefined,
      release: async (k: string) => { items.delete(k); return true; }, line: callLine,
      limits: { refusal: async () => undefined, charge: async (m: number) => { charged.push(m); } },
    };
    const end = { connectorId: 'fs-twilio', kind: 'status', params: new Map([['CallSid', [LEG_A]], ['CallStatus', ['completed']], ['CallDuration', ['125']]]), url: 'https://x/status' };
    await receiveStatus(end as never, deps as never);
    await receiveStatus(end as never, deps as never);
    expect(charged).toEqual([3]);
  });
});

describe('the ingress\'s limits at synth', () => {
  const TELEPHONY = { accountSid: `AC${'0'.repeat(31)}1`, numbers: ['+15550100001'], classification: CLS, limits: { callMinutesPerHour: 120 } };
  const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'fs-twilio', vendor: 'twilio', telephony: TELEPHONY }] } });
  const stack = new ConnectorsStack(app, 'Connectors', {
    env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: APP, selfPoolId: 'us-east-1_Self',
    identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
    offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
  });
  const t = Template.fromStack(stack);
  const res = t.toJSON().Resources as Record<string, { Type: string; Properties: any }>;

  it('counts into the call-minutes rows alone, reads its breaker, and the breaker starts closed', () => {
    const [, role] = Object.entries(res).find(([id, r]) => r.Type === 'AWS::IAM::Role' && id.startsWith('TwilioIngressRole'))!;
    const st = (role.Properties.Policies ?? []).flatMap((p: any) => p.PolicyDocument.Statement) as Array<{ Sid?: string; Condition?: any; Resource?: unknown }>;
    expect(st.find((x) => x.Sid === 'TheCallMinutesRowsAlone')!.Condition).toEqual({ 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['call-minutes#*'] } });
    expect(JSON.stringify(st.find((x) => x.Sid === 'TheKillSwitchAndTheLimitTable')!.Resource)).toContain('/connectors/fs-twilio/call-breaker');
    const breaker = Object.values(res).find((r) => r.Type === 'AWS::SSM::Parameter' && JSON.stringify(r.Properties.Name).includes('call-breaker'))!;
    expect(breaker.Properties.Value).toBe('closed');
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties?.Environment ?? {}).includes('TWILIO_ROUTES'))!;
    expect(JSON.stringify(fn.Properties.Environment)).toContain('callMinutesPerHour');
  });
});

describe('the cap on concurrent calls counts only the legs the platform watches', () => {
  const A = `CA${'a'.repeat(32)}`;
  const B = `CA${'b'.repeat(32)}`;
  const C = `CA${'c'.repeat(32)}`;

  it('a call the account carries for anything else, or a watched key whose call ended, is not counted', async () => {
    const watched = new Set([A, B, `CA${'d'.repeat(32)}`]);
    expect(await watchedLiveLegs({ liveCallSids: async () => [A, B, C], watched: async (sid) => watched.has(sid) })).toBe(2);
  });

  it('reads the watched keys together, a bounded number at a time', async () => {
    const sids = Array.from({ length: 25 }, (_, i) => `CA${String(i).padStart(32, '0')}`);
    let open = 0;
    let most = 0;
    const watched = async () => {
      open++; most = Math.max(most, open);
      await new Promise((r) => setTimeout(r, 1));
      open--;
      return true;
    };
    expect(await watchedLiveLegs({ liveCallSids: async () => sids, watched })).toBe(25);
    expect(most).toBe(WATCHED_LEG_READS_AT_ONCE);
  });

  it('DENY: a watched key that cannot be read refuses the call rather than counting short', async () => {
    const legs = () => watchedLiveLegs({ liveCallSids: async () => [A], watched: async () => { throw new Error('store'); } });
    await expect(legs()).rejects.toThrow();
    expect(await callLimitRefusal(callLimitsOf(undefined), { breakerOpen: async () => false, minutesThisHour: async () => 0, liveLegs: legs }, 2)).toBe('unreadable');
  });

  it('reads the account\'s calls in progress and ringing by their ids', async () => {
    const urls: string[] = [];
    const sids = await liveCallSids({ accountSid: `AC${'0'.repeat(32)}`, authToken: 't' }, async (url) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => ({ calls: url.includes('in-progress') ? [{ sid: A }, { sid: 'junk' }] : [{ sid: B }] }) };
    });
    expect(sids).toEqual([A, B]);
    expect(urls.map((u) => u.split('?')[1])).toEqual(['Status=in-progress&PageSize=1000', 'Status=ringing&PageSize=1000']);
  });
});
