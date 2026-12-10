/**
 * A NUMBER A VISITOR REGISTERED WITH REACHES THE ACCOUNT THAT CLAIMED THE REGISTRATION ONLY ONCE THAT ACCOUNT PROVES IT HOLDS THE
 * PHONE (`guest.registration.phoneVerification`; GUEST-ISSUER, "The registered number").
 *
 * `POST /upgrade/phone/call` issues a one-time code and asks the twilio connector's sender, through its `verify` alias, to ring the
 * number the claimed registration holds and say it; `POST /upgrade/phone/confirm` checks the code, and the right one writes the
 * number to the account's own Cognito pool record, verified, and takes it off the registration. The sender reads the number from the
 * registration itself, never from the request.
 *
 * DENY: an account that did not claim the registration; an account whose issuer is not a Cognito pool; a deployment that declares no
 * verification; a wrong code (no write), and a code tried past its attempts; the sender asked by another caller's alias, for a
 * registration claimed by someone else, or past the number's daily calls; the declaration naming a connector that is not a twilio
 * connector of the claim's classification.
 */
const mockStillCleared = jest.fn(async (..._a: unknown[]): Promise<string> => 'cleared');
jest.mock('../../lambda/src/lib/conversation-access', () => ({
  ...jest.requireActual('../../lambda/src/lib/conversation-access'),
  callerStillCleared: (...a: unknown[]) => mockStillCleared(...a),
}));
import { callToVerifyPhone, confirmPhone, textToVerifyPhone, PHONE_VERIFY_VIA, VERIFY_CALLS_PER_ACCOUNT_PER_DAY } from '../../lambda/src/guest-upgrade';
import { memoryStepUpStore, MAX_CODE_ATTEMPTS } from '../../lambda/src/lib/relayed-step-up';
import { registrationKeyOf } from '../../lambda/src/lib/upgrade';
import { tokenKey } from '../../lambda/src/lib/tokens';
import { numberHash } from '../../lambda/src/lib/telephony/telephony-keys';
import { edgeContext } from '../helpers/edge-context';
import { answerSenderRequest, type SenderDeps } from '../../lambda/src/twilio-sender';
import { TwilioCallFailed } from '../../lambda/src/lib/telephony/twilio-rest';
import { TWILIO_SENDER_ALIASES, VERIFY_CALLS_PER_NUMBER_PER_DAY, aliasServes } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import { phoneVerificationErrors, type ConnectorConfig } from '../../lib/config/connectors';
import { guestSettingsOf, issuerErrors } from '../../lib/config/issuers';
import { defaultProfileRegistry } from '../../lib/profile-registry';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const CUSTOMER_ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Customers';
const PARTNER_ISS = 'https://idp.example';
const ACCOUNT_ID = '0190c0de-0000-7000-8000-00000000000b';
const OTHER_ID = '0190c0de-0000-7000-8000-00000000000c';
const ACCOUNT = `${APP}/user/${ACCOUNT_ID}`;
const VISIT = `${APP}/channel/guest-ch-1`;
const PHONE = '+15550104321';
const NOW = 1_800_000_000;
const SENDER = { accountSid: `AC${'0'.repeat(32)}`, sender: 'arn:aws:lambda:us-east-1:111122223333:function:ae-twilio-sender-twilio:verify', destinations: ['+1'] };

beforeAll(() => {
  process.env.APP_INSTANCE_ARN = APP;
  process.env.TRUSTED_ISSUERS = JSON.stringify([
    { id: 'customers', kind: 'cognito-pool', pool: 'us-east-1_Customers', iss: CUSTOMER_ISS, subject: ['sub'], clearance: { fixed: ['customer'], classifications: ['customer'] }, outsidePeople: true, admin: false, groupsClaim: 'cognito:groups' },
    { id: 'partner', kind: 'oidc', iss: PARTNER_ISS, subject: ['sub'], clearance: { fixed: ['customer'], classifications: ['customer'] }, outsidePeople: true, admin: false, groupsClaim: 'groups' },
  ]);
});

/** `Tokens`, in memory, holding one registration the account claimed, with the number it registered. */
function tokens(claimedBy = ACCOUNT, phoneConsent?: Record<string, unknown>) {
  const rows = new Map<string, Record<string, any>>();
  rows.set(registrationKeyOf(VISIT), {
    pk: registrationKeyOf(VISIT), kind: 'registration', status: 'claimed', claimedBy, channelArn: VISIT, phone: PHONE, expiresAt: NOW + 86_400,
    ...(phoneConsent ? { phoneConsent } : {}),
  });
  /** The preferences table's writes: a consent recorded on the account. */
  const preferences: Array<Record<string, any>> = [];
  return {
    rows, preferences,
    async send(cmd: any) {
      const i = cmd.input;
      if (cmd.constructor.name === 'GetCommand') return { Item: rows.get(i.Key.pk) };
      if (cmd.constructor.name === 'UpdateCommand' && i.TableName === 'preferences') {
        preferences.push(i);
        return {};
      }
      if (cmd.constructor.name === 'UpdateCommand') {
        const row = rows.get(i.Key.pk);
        if (!row || row.claimedBy !== i.ExpressionAttributeValues[':me']) throw Object.assign(new Error('c'), { name: 'ConditionalCheckFailedException' });
        expect(i.UpdateExpression).toBe('REMOVE phone, phoneConsent SET phoneVerifiedAt = :now');
        delete row.phone;
        delete row.phoneConsent;
        row.phoneVerifiedAt = i.ExpressionAttributeValues[':now'];
        return {};
      }
      throw new Error(cmd.constructor.name);
    },
  };
}

function harness(over: Record<string, unknown> = {}) {
  const doc = tokens(over.claimedBy as string | undefined, over.phoneConsent as Record<string, unknown> | undefined);
  const codes = memoryStepUpStore();
  const rang: Array<{ visit: string; member: string; line: string }> = [];
  const written: Array<[string, string, string]> = [];
  const d = {
    doc, codes, tokensTable: 'tokens', appInstanceArn: APP, now: () => NOW * 1000, phoneVerification: SENDER,
    ring: async (_a: unknown, a: { visit: string; member: string; line: string }) => { rang.push(a); return `CA${'c'.repeat(32)}`; },
    writeNumber: async (pool: string, subject: string, number: string) => { written.push([pool, subject, number]); },
    ...over,
  };
  return { d, doc, codes, rang, written };
}

const event = (path: string, body: unknown, iss = CUSTOMER_ISS, personId = ACCOUNT_ID) => ({
  httpMethod: 'POST', resource: path,
  requestContext: { authorizer: edgeContext({ claims: { sub: 'c-sub', iss }, personId }) },
  body: JSON.stringify(body),
});
const call = (iss?: string, personId?: string) => event('/upgrade/phone/call', { visit: VISIT }, iss, personId);
const confirm = (code: string) => event('/upgrade/phone/confirm', { visit: VISIT, code });
const textMe = () => event('/upgrade/phone/text', { visit: VISIT });
const parse = (r: { body: string }) => JSON.parse(r.body);
/** The six digits the call said, read back from its line. */
const spokenCode = (line: string): string => /Your code is ((?:\d ){5}\d)/.exec(line)![1].replace(/ /g, '');

describe('the account that claimed the registration verifies its number by a call', () => {
  it('rings the registration\'s number through the sender with a fresh code, said digit by digit, and keeps the code only as a hash', async () => {
    const h = harness();
    const r = await callToVerifyPhone(call(), h.d);
    expect(r.statusCode).toBe(202);
    expect(h.rang).toEqual([{ visit: VISIT, member: ACCOUNT, line: expect.stringContaining('Your code is ') }]);
    const code = spokenCode(h.rang[0].line);
    expect(code).toMatch(/^\d{6}$/);
    // THE CALLER NAMES NO NUMBER: the sender reads it from the registration.
    expect(JSON.stringify(h.rang)).not.toContain(PHONE);
    expect(JSON.stringify([...h.codes.rows.values()])).not.toContain(code);
  });

  it('the right code writes the number to the account\'s own pool record and takes it off the registration', async () => {
    const h = harness();
    await callToVerifyPhone(call(), h.d);
    const r = await confirmPhone(confirm(spokenCode(h.rang[0].line)), h.d);
    expect(r.statusCode).toBe(200);
    expect(parse(r)).toEqual({ verified: true });
    expect(h.written).toEqual([['us-east-1_Customers', 'c-sub', PHONE]]);
    const reg = h.doc.rows.get(registrationKeyOf(VISIT))!;
    expect(reg.phone).toBeUndefined();
    expect(reg.phoneVerifiedAt).toBe(NOW);
    // ONCE: the code is spent, and there is no number left to verify.
    expect((await confirmPhone(confirm(spokenCode(h.rang[0].line)), h.d)).statusCode).toBe(404);
  });

  it('a wrong code writes nothing, and a code tried past its attempts is burned', async () => {
    const h = harness();
    await callToVerifyPhone(call(), h.d);
    const right = spokenCode(h.rang[0].line);
    const wrong = right === '000000' ? '111111' : '000000';
    const first = await confirmPhone(confirm(wrong), h.d);
    expect([first.statusCode, parse(first).code]).toEqual([400, 'CODE_WRONG']);
    for (let i = 1; i < MAX_CODE_ATTEMPTS; i += 1) await confirmPhone(confirm(wrong), h.d);
    const burned = await confirmPhone(confirm(right), h.d);
    expect(burned.statusCode).not.toBe(200);
    expect(h.written).toEqual([]);
  });

  it('the code\'s route is its own transport, so it releases nothing a text or a call would', () => {
    expect(PHONE_VERIFY_VIA).toBe('phone-verify');
  });
});

describe('DENY: a call reaches only the deployment\'s destinations, a bounded number of times, and a refused call issues no code', () => {
  it('a number outside the destinations is refused before a code exists, whichever way the call is placed', async () => {
    for (const phoneVerification of [{ ...SENDER, destinations: ['+44'] }, { via: 'end-user-messaging', from: `phone-${'d4'.repeat(16)}`, destinations: ['+1206'] }]) {
      const h = harness({ phoneVerification, speak: async () => 'm' });
      const r = await callToVerifyPhone(call(), h.d);
      expect([r.statusCode, parse(r).code]).toEqual([403, 'DESTINATION_NOT_ALLOWED']);
      expect(h.rang).toEqual([]);
      expect([...h.codes.rows.keys()].some((k) => k.startsWith('step-up-code#'))).toBe(false);
    }
  });

  it('the deployment\'s calls a day are counted whichever number and account ask, and past them no code is issued', async () => {
    const h = harness({ phoneVerification: { ...SENDER, callsPerDay: 1 } });
    expect((await callToVerifyPhone(call(), h.d)).statusCode).toBe(202);
    const codeRows = () => [...h.codes.rows.keys()].filter((k) => k.startsWith('step-up-issued#')).length;
    const issued = codeRows();
    h.d.now = () => (NOW + 3_600) * 1000;
    const over = await callToVerifyPhone(call(), h.d);
    expect([over.statusCode, parse(over).code]).toEqual([429, 'TOO_MANY_CALLS']);
    expect(h.rang).toHaveLength(1);
    expect(codeRows()).toBe(issued);
  });

  it(`one account is called at most ${VERIFY_CALLS_PER_ACCOUNT_PER_DAY} times a day`, async () => {
    const h = harness();
    for (let i = 0; i < VERIFY_CALLS_PER_ACCOUNT_PER_DAY; i += 1) {
      h.d.now = () => (NOW + i * 3_600) * 1000;
      expect((await callToVerifyPhone(call(), h.d)).statusCode).toBe(202);
    }
    h.d.now = () => (NOW + 5 * 3_600) * 1000;
    expect(parse(await callToVerifyPhone(call(), h.d)).code).toBe('TOO_MANY_CALLS');
  });
});

describe('the consent the visitor gave beside the number reaches the account with it', () => {
  const GIVEN = NOW - 3_600;
  const consenting = (over: Record<string, unknown> = {}) => harness({
    phoneConsent: { routes: ['sms', 'call'], version: 'site-2026-12', at: GIVEN }, preferencesTable: 'preferences', consentSalt: async () => 'the-salt', ...over,
  });
  const verify = async (h: ReturnType<typeof harness>) => {
    await callToVerifyPhone(call(), h.d);
    return confirmPhone(confirm(spokenCode(h.rang[0].line)), h.d);
  };

  it('one consent per channel ticked, keyed by the number\'s salted hash, with the wording\'s key and the time it was given', async () => {
    const h = consenting();
    expect((await verify(h)).statusCode).toBe(200);
    const consents = h.doc.preferences.filter((u) => /Consent\.#h/.test(u.UpdateExpression));
    expect(consents.map((u) => u.UpdateExpression.match(/SET (\w+)\.#h/)![1])).toEqual(['smsConsent', 'callConsent']);
    for (const u of consents) {
      expect(u.Key).toEqual({ personId: `${ACCOUNT_ID}#notices` });
      expect(u.ExpressionAttributeNames['#h']).toBe(numberHash('the-salt', PHONE));
      expect(u.ExpressionAttributeValues[':c']).toEqual({ at: new Date(GIVEN * 1000).toISOString(), surface: 'widget-registration', wording: expect.stringMatching(/^widget\.contact\.consent\.(sms|call)@site-2026-12$/) });
    }
    expect(JSON.stringify(h.doc.preferences)).not.toContain(PHONE);
    expect(h.doc.rows.get(registrationKeyOf(VISIT))!).not.toHaveProperty('phoneConsent');
  });

  it('DENY: no consent ticked records none; and a deployment that keys no consent still verifies the number, recording nothing', async () => {
    const none = harness({ preferencesTable: 'preferences', consentSalt: async () => 'the-salt' });
    expect((await verify(none)).statusCode).toBe(200);
    expect(none.doc.preferences).toEqual([]);
    const unsalted = consenting({ consentSalt: async () => null });
    expect((await verify(unsalted)).statusCode).toBe(200);
    expect(unsalted.written).toEqual([['us-east-1_Customers', 'c-sub', PHONE]]);
    expect(unsalted.doc.preferences).toEqual([]);
  });

  it('DENY: a wrong code records no consent', async () => {
    const h = consenting();
    await callToVerifyPhone(call(), h.d);
    const right = spokenCode(h.rang[0].line);
    await confirmPhone(confirm(right === '000000' ? '111111' : '000000'), h.d);
    expect(h.doc.preferences).toEqual([]);
  });
});

describe('an AWS End User Messaging number says the code', () => {
  const FROM = `phone-${'b2'.repeat(16)}`;
  const eum = () => {
    const spoken: Array<[string, string, string]> = [];
    const h = harness({ phoneVerification: { via: 'end-user-messaging', from: FROM, destinations: ['+1'] }, speak: async (from: string, to: string, line: string) => { spoken.push([from, to, line]); return 'm-1'; } });
    return { ...h, spoken };
  };

  it('from its own number, to the number the registration holds, and the right code keeps it in the pool', async () => {
    const h = eum();
    expect((await callToVerifyPhone(call(), h.d)).statusCode).toBe(202);
    expect(h.rang).toEqual([]);
    expect(h.spoken).toEqual([[FROM, PHONE, expect.stringContaining('Your code is ')]]);
    expect((await confirmPhone(confirm(spokenCode(h.spoken[0][2])), h.d)).statusCode).toBe(200);
    expect(h.written).toEqual([['us-east-1_Customers', 'c-sub', PHONE]]);
  });

  it(`DENY: a number is called at most ${VERIFY_CALLS_PER_NUMBER_PER_DAY} times a day, and the count never holds the number`, async () => {
    const h = eum();
    for (let i = 0; i < VERIFY_CALLS_PER_NUMBER_PER_DAY; i += 1) {
      // A fresh code window each call, so only the daily count can refuse.
      h.d.now = () => (NOW + i * 3_600) * 1000;
      expect((await callToVerifyPhone(call(), h.d)).statusCode).toBe(202);
    }
    h.d.now = () => (NOW + 4 * 3_600) * 1000;
    const over = await callToVerifyPhone(call(), h.d);
    expect([over.statusCode, parse(over).code]).toEqual([429, 'TOO_MANY_CALLS']);
    expect(h.spoken).toHaveLength(VERIFY_CALLS_PER_NUMBER_PER_DAY);
    expect(JSON.stringify([...h.codes.rows.entries()])).not.toContain(PHONE.slice(1));
  });

  it('DENY: an account that did not claim the registration is rung nothing', async () => {
    const h = eum();
    expect((await callToVerifyPhone(call(CUSTOMER_ISS, OTHER_ID), h.d)).statusCode).toBe(404);
    expect(h.spoken).toEqual([]);
  });
});

describe('an AWS End User Messaging number that texts sends the code by text, where the person asks for one', () => {
  const FROM = `phone-${'c3'.repeat(16)}`;
  const eum = (text = true) => {
    const spoken: Array<[string, string, string]> = [];
    const texted: Array<[string, string, string]> = [];
    const h = harness({
      phoneVerification: { via: 'end-user-messaging', from: FROM, ...(text ? { text: true } : {}), destinations: ['+1'] },
      speak: async (from: string, to: string, line: string) => { spoken.push([from, to, line]); return 'm-1'; },
      text: async (from: string, to: string, line: string) => { texted.push([from, to, line]); return 'm-2'; },
    });
    return { ...h, spoken, texted };
  };
  const textedCode = (line: string): string => /is (\d{6})\./.exec(line)![1];

  it('texts a fresh code from its own number to the number the registration holds, and the right code keeps it in the pool', async () => {
    const h = eum();
    const r = await textToVerifyPhone(textMe(), h.d);
    expect([r.statusCode, parse(r)]).toEqual([202, { texted: true }]);
    expect(h.spoken).toEqual([]);
    expect(h.texted).toEqual([[FROM, PHONE, expect.stringMatching(/^Your code to confirm this phone number is \d{6}\. /)]]);
    expect((await confirmPhone(confirm(textedCode(h.texted[0][2])), h.d)).statusCode).toBe(200);
    expect(h.written).toEqual([['us-east-1_Customers', 'c-sub', PHONE]]);
  });

  it('the person may still ask for a call, and the call says the code as before', async () => {
    const h = eum();
    expect((await callToVerifyPhone(call(), h.d)).statusCode).toBe(202);
    expect(h.texted).toEqual([]);
    expect(h.spoken).toEqual([[FROM, PHONE, expect.stringContaining('Your code is ')]]);
  });

  it(`DENY: texts and calls share one day's count, ${VERIFY_CALLS_PER_NUMBER_PER_DAY} a number, and past it no code is issued`, async () => {
    const h = eum();
    for (let i = 0; i < VERIFY_CALLS_PER_NUMBER_PER_DAY; i += 1) {
      h.d.now = () => (NOW + i * 3_600) * 1000;
      expect((await (i % 2 ? callToVerifyPhone(call(), h.d) : textToVerifyPhone(textMe(), h.d))).statusCode).toBe(202);
    }
    h.d.now = () => (NOW + 4 * 3_600) * 1000;
    const over = await textToVerifyPhone(textMe(), h.d);
    expect([over.statusCode, parse(over).code]).toEqual([429, 'TOO_MANY_TEXTS']);
    expect(h.spoken.length + h.texted.length).toBe(VERIFY_CALLS_PER_NUMBER_PER_DAY);
  });

  it('a text the number could not send answers TEXT_NOT_SENT', async () => {
    const h = eum();
    Object.assign(h.d, { text: async () => { throw Object.assign(new Error('x'), { name: 'ValidationException' }); } });
    const r = await textToVerifyPhone(textMe(), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([503, 'TEXT_NOT_SENT']);
  });

  it('DENY: a number not declared to text sends no text and issues no code', async () => {
    const h = eum(false);
    const r = await textToVerifyPhone(textMe(), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([404, 'TEXT_NOT_OFFERED']);
    expect(h.texted).toEqual([]);
    expect(h.codes.rows.size).toBe(0);
  });

  it('DENY: a twilio connector never texts a code, so a conversation number never carries a code', async () => {
    const texted: string[] = [];
    const h = harness({ text: async (_f: string, to: string) => { texted.push(to); return 'm'; } });
    const r = await textToVerifyPhone(textMe(), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([404, 'TEXT_NOT_OFFERED']);
    expect(texted).toEqual([]);
  });

  it('DENY: an account that did not claim the registration is texted nothing', async () => {
    const h = eum();
    expect((await textToVerifyPhone(event('/upgrade/phone/text', { visit: VISIT }, CUSTOMER_ISS, OTHER_ID), h.d)).statusCode).toBe(404);
    expect(h.texted).toEqual([]);
  });
});

describe('DENY: nobody else verifies it, and nothing is rung without a declaration', () => {
  it('an account that did not claim the registration is told no number waits, and nothing is rung', async () => {
    const h = harness();
    const r = await callToVerifyPhone(call(CUSTOMER_ISS, OTHER_ID), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([404, 'NO_NUMBER_TO_VERIFY']);
    expect(h.rang).toEqual([]);
  });

  it('an account whose issuer is not a Cognito pool has nowhere to keep a number, and nothing is rung', async () => {
    const h = harness();
    const r = await callToVerifyPhone(call(PARTNER_ISS), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([409, 'NO_POOL_FOR_NUMBER']);
    expect(h.rang).toEqual([]);
  });

  it('a deployment that declares no verification rings nothing', async () => {
    const h = harness({ phoneVerification: null });
    const r = await callToVerifyPhone(call(), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([404, 'PHONE_VERIFICATION_NOT_DECLARED']);
    expect(h.rang).toEqual([]);
  });

  it('a visit outside the deployment is refused before anything is read', async () => {
    const h = harness();
    const r = await callToVerifyPhone(event('/upgrade/phone/call', { visit: 'arn:aws:chime:us-east-1:123456789012:app-instance/x/channel/y' }), h.d);
    expect([r.statusCode, parse(r).code]).toEqual([400, 'VISIT_INVALID']);
  });
});

describe('the sender rings only the number a claimed registration holds, for the account that claimed it', () => {
  const ROOM_VISIT = VISIT;
  const placed: Array<{ from: string; to: string; twiml: string }> = [];
  const deps = (over: Partial<SenderDeps> = {}): SenderDeps => ({
    config: {
      connectorId: 'twilio', accountSid: `AC${'0'.repeat(32)}`, authTokenSecret: 's', numbers: ['+15550100001', '+15550100002'], ingressUrlParameter: '/i',
      classification: 'customer', appInstanceArn: APP, saltSecret: 'salt', killSwitchParameter: '/k', preferencesTable: 'p',
      limits: { connectorId: 'twilio', breakerParameter: '/b', abuseTableParameter: '/t' }, registrationsTable: 'tokens', verificationNumber: '+15550109999',
    },
    token: async () => 'the-token', ingressUrl: async () => 'https://ingress.example', notPaused: async () => undefined, salt: async () => 'salt',
    numberOf: async () => null, preferences: async () => null, holderOf: async () => null,
    limits: () => ({ refusal: async () => undefined as never }), takeText: async () => true,
    placed: { record: async () => undefined, roomOf: async () => undefined },
    numberToVerify: async (visit, member) => (visit === ROOM_VISIT && member === ACCOUNT ? PHONE : null),
    takeVerifyCall: async () => true,
    rest: { callSaying: async (_a: unknown, a: { from: string; to: string; twiml: string }) => { placed.push(a); return `CA${'d'.repeat(32)}`; } } as SenderDeps['rest'],
    ...over,
  });
  const request = (member = ACCOUNT) => ({ op: 'verifyCall', args: { visit: ROOM_VISIT, member, line: 'Your code is 1 2 3 4 5 6.' } });

  beforeEach(() => { placed.length = 0; });

  it('the verify alias serves the verification call alone, and no other alias serves it', () => {
    expect(TWILIO_SENDER_ALIASES.verify).toEqual(['verifyCall']);
    for (const alias of Object.keys(TWILIO_SENDER_ALIASES)) expect(aliasServes(alias, 'verifyCall')).toBe(alias === 'verify');
  });

  it('rings the registration\'s number from the connector\'s verification number, never a conversation\'s, says the line and hangs up', async () => {
    const answer = await answerSenderRequest(request(), 'verify', deps());
    expect(answer.ok).toBe(true);
    expect(placed).toEqual([{ from: '+15550109999', to: PHONE, twiml: expect.stringMatching(/<Say>Your code is 1 2 3 4 5 6\.<\/Say><Hangup\/>/) }]);
  });

  it('DENY: another caller\'s alias, another account, a number past its day, and a sender with no registrations table', async () => {
    expect(await answerSenderRequest(request(), 'notify', deps())).toMatchObject({ ok: false, refused: 'not an operation this caller makes' });
    expect(await answerSenderRequest(request(`${APP}/user/${OTHER_ID}`), 'verify', deps())).toMatchObject({ ok: false, refused: 'no number to verify' });
    expect(await answerSenderRequest(request(), 'verify', deps({ takeVerifyCall: async () => false }))).toMatchObject({ ok: false, refused: 'over-limit:verify-calls-per-day' });
    expect(await answerSenderRequest(request(), 'verify', deps({ numberToVerify: undefined }))).toMatchObject({ ok: false, refused: 'not configured' });
    // NO VERIFICATION NUMBER, NO CALL: the sender never borrows a conversation's number.
    const conversationOnly = deps();
    delete conversationOnly.config.verificationNumber;
    expect(await answerSenderRequest(request(), 'verify', conversationOnly)).toMatchObject({ ok: false, refused: 'not configured' });
    const sameLine = deps();
    sameLine.config.verificationNumber = '+15550100001';
    expect(await answerSenderRequest(request(), 'verify', sameLine)).toMatchObject({ ok: false, refused: 'not configured' });
    expect(placed).toEqual([]);
    expect(VERIFY_CALLS_PER_NUMBER_PER_DAY).toBe(3);
  });

  it('a call the connector\'s limits refuse spends none of the number\'s day, and one Twilio refused gives its slot back', async () => {
    let taken = 0;
    let given = 0;
    const counted = { takeVerifyCall: async () => { taken += 1; return true; }, giveVerifyCall: async () => { given += 1; } };
    const breaker = deps({ ...counted, limits: () => ({ refusal: async () => 'breaker-open' as never }) });
    expect(await answerSenderRequest(request(), 'verify', breaker)).toMatchObject({ ok: false, refused: 'over-limit:breaker-open' });
    expect(taken).toBe(0);
    const refusedByTwilio = deps({ ...counted, rest: { callSaying: async () => { throw new TwilioCallFailed(400); } } as SenderDeps['rest'] });
    expect(await answerSenderRequest(request(), 'verify', refusedByTwilio)).toEqual({ ok: false, status: 400 });
    expect([taken, given]).toEqual([1, 1]);
    expect(placed).toEqual([]);
  });

  it('DENY: a line longer than the sender says, or a visit on another app instance', async () => {
    const long = { op: 'verifyCall', args: { visit: ROOM_VISIT, member: ACCOUNT, line: 'x'.repeat(501) } };
    expect(await answerSenderRequest(long, 'verify', deps())).toMatchObject({ ok: false, refused: 'malformed' });
    const elsewhere = { op: 'verifyCall', args: { visit: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/c', member: ACCOUNT, line: 'hi' } };
    expect(await answerSenderRequest(elsewhere, 'verify', deps())).toMatchObject({ ok: false, refused: 'malformed' });
    expect(placed).toEqual([]);
  });
});

describe('the declaration is checked at synth', () => {
  const twilio = (classification: string, verificationNumber: string | null = '+15550109999'): ConnectorConfig => ({
    id: 'twilio', vendor: 'twilio', telephony: { accountSid: `AC${'0'.repeat(32)}`, numbers: ['+15550100001'], classification, ...(verificationNumber ? { verificationNumber } : {}) },
  } as unknown as ConnectorConfig);

  it('names a declared twilio connector carrying the claim\'s classification, and nothing else', () => {
    expect(phoneVerificationErrors(undefined, [], 'customer')).toEqual([]);
    expect(phoneVerificationErrors('twilio', [twilio('customer')], 'customer')).toEqual([]);
    expect(phoneVerificationErrors('twilio', [], 'customer')[0]).toContain('not declared');
    expect(phoneVerificationErrors('twilio', [twilio('shared')], 'customer')[0]).toContain('carries "shared"');
    expect(phoneVerificationErrors('cal', [{ id: 'cal', vendor: 'google-calendar' } as unknown as ConnectorConfig], 'customer')[0]).toContain('not a twilio connector');
    expect(phoneVerificationErrors('twilio', [twilio('customer')], undefined)[0]).toContain('no registration claim');
    expect(phoneVerificationErrors('twilio', [twilio('customer', null)], 'customer')[0]).toContain('no telephony.verificationNumber');
  });

  it('the guest block reads it, and a malformed one is refused', () => {
    const guest = (phoneVerification: unknown) => ({
      id: 'guest', kind: 'guest', clearance: { fixed: ['guest'], classifications: ['guest'] }, allowedOrigins: ['https://www.example.com'],
      guest: { signingKeys: ['g1'], registration: { approval: 'none', phoneVerification } },
    });
    const D = { destinations: ['+1'] };
    const errs = (v: unknown) => issuerErrors([guest(v)], defaultProfileRegistry).filter((e) => e.includes('phoneVerification'));
    expect(guestSettingsOf(guest({ connector: 'twilio', ...D }) as never).phoneVerificationConnector).toBe('twilio');
    expect(guestSettingsOf(guest({ connector: 'twilio', ...D }) as never).phoneVerificationReach).toEqual({ destinations: ['+1'], callsPerDay: 20 });

    // NO DESTINATIONS, OR ONES THAT ARE NOT PREFIXES, AND A DAY'S CALLS THAT ARE NOT A COUNT, ARE REFUSED.
    expect(errs({ connector: 'twilio' })).toHaveLength(1);
    expect(errs({ connector: 'twilio', destinations: [] })).toHaveLength(1);
    expect(errs({ connector: 'twilio', destinations: ['1', '+0'] })).toHaveLength(1);
    expect(errs({ connector: 'twilio', destinations: ['+1206', '+44'], callsPerDay: 5 })).toEqual([]);
    expect(errs({ connector: 'twilio', ...D, callsPerDay: 0 })).toHaveLength(1);
    expect(errs({ connector: 'twilio', ...D })).toEqual([]);
    expect(errs({ connector: 'Not An Id', ...D })).toHaveLength(1);
    expect(errs({ connector: 'twilio', number: '+1', ...D })).toHaveLength(1);
    expect(errs('twilio').length).toBeGreaterThan(0);
    // AN END USER MESSAGING NUMBER, by the id its IAM resource names.
    const id = `phone-${'a1'.repeat(16)}`;
    expect(guestSettingsOf(guest({ endUserMessaging: { from: id }, ...D }) as never)).toMatchObject({ phoneVerificationFrom: id });
    expect(guestSettingsOf(guest({ endUserMessaging: { from: id }, ...D }) as never).phoneVerificationConnector).toBeUndefined();
    expect(errs({ endUserMessaging: { from: id }, ...D })).toEqual([]);
    expect(errs({ endUserMessaging: { from: '+18335550100' }, ...D })).toHaveLength(1);
    expect(errs({ endUserMessaging: { from: id, voice: 'x' }, ...D })).toHaveLength(1);
    expect(errs({ endUserMessaging: { from: id }, connector: 'twilio', ...D })).toHaveLength(1);
    // TEXTING THE CODE TOO, from the same number: `text: true` alone.
    expect(errs({ endUserMessaging: { from: id, text: true }, ...D })).toEqual([]);
    expect(errs({ endUserMessaging: { from: id, text: 'yes' }, ...D })).toHaveLength(1);
    expect(errs({ endUserMessaging: { from: id, text: false }, ...D })).toHaveLength(1);
    expect(guestSettingsOf(guest({ endUserMessaging: { from: id, text: true }, ...D }) as never)).toMatchObject({ phoneVerificationFrom: id, phoneVerificationText: true });
    expect(guestSettingsOf(guest({ endUserMessaging: { from: id }, ...D }) as never).phoneVerificationText).toBeUndefined();
  });
});

it('the registration\'s key is its visit\'s, the one the sender reads', () => {
  expect(registrationKeyOf(VISIT)).toBe(tokenKey('registration', VISIT));
});
