/**
 * PATH B (B6, PLAN §16.6 P-12, DESIGN-PROCESSES section 14.2): a visitor registers, the claim rides in the sign-in link emailed
 * to the address they gave, and the signed-in account redeems it. An account the link made is a new person, whose visit carries
 * over into their own conversation (`the-visit-carries-over-with-nothing-to-click.test.ts`); an account that already existed
 * carries nothing over. The answer names the person's own `customer-engagement` conversation either way.
 *
 * The B6 deny-tests for path B, as units against an in-memory `Tokens`: a claim is never found or bound
 * by email (it is found by its token's hash alone, and an email in the body is ignored); a claim redeems
 * once; a registration is the visitor's own and is made only with a guest token; an account whose
 * clearance does not reach the target consumes nothing; the number a visitor gave never reaches their profile or the
 * hand-off. The live proof is `scripts/deny-test-upgrade.mjs`.
 */
const mockStillCleared = jest.fn(async (..._a: unknown[]): Promise<string> => 'cleared');
jest.mock('../lambda/src/lib/conversation-access', () => ({
  ...jest.requireActual('../lambda/src/lib/conversation-access'),
  callerStillCleared: (...a: unknown[]) => mockStillCleared(...a),
}));
import { register, claim } from '../lambda/src/guest-upgrade';
import { tokenKey } from '../lambda/src/lib/tokens';
import { registrationKeyOf, registrationPhoneOf } from '../lambda/src/lib/upgrade';
import { claimTargetOf, GUEST_VISITOR_TYPE } from '../lib/config/conversation-types';
import { ownConversationArnOf } from '../lambda/src/lib/visit-landing';
import { edgeContext } from './helpers/edge-context';
import { defaultEmailVoice } from '../lambda/src/lib/email-copy';
import { sendTransactionalMail, type TransactionalMail } from '../lambda/src/lib/transactional-mail';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const GUEST_ISS = 'https://guest.example.com/guest';
const CUSTOMER_ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Customers';
const STAFF_ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Deployment';
const VISITOR_ID = '0190c0de-0000-7000-8000-00000000000a';
const ACCOUNT_ID = '0190c0de-0000-7000-8000-00000000000b';
const NOW = 1_800_000_000;

beforeAll(() => {
  process.env.APP_INSTANCE_ARN = APP;
  process.env.TRUSTED_ISSUERS = JSON.stringify([
    { id: 'deployment', kind: 'cognito-pool', pool: 'us-east-1_Deployment', iss: STAFF_ISS, subject: ['sub'], clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true, groupsClaim: 'cognito:groups' },
    { id: 'customers', kind: 'cognito-pool', pool: 'us-east-1_Customers', iss: CUSTOMER_ISS, subject: ['sub'], clearance: { fixed: ['customer'], classifications: ['customer'] }, outsidePeople: true, admin: false, groupsClaim: 'cognito:groups' },
    { id: 'guest', kind: 'guest', iss: GUEST_ISS, subject: ['sub'], clearance: { fixed: ['guest'], classifications: ['guest'] }, admin: false, groupsClaim: 'cognito:groups' },
  ]);
});

function tokens() {
  const rows = new Map<string, Record<string, any>>();
  const profiles: unknown[] = [];
  const ccf = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
  return {
    rows,
    /** What was written to the user-profile table. */
    profiles,
    async send(cmd: any) {
      const name = cmd.constructor.name;
      const i = cmd.input;
      if (i.TableName === 'profiles') { profiles.push(i); return {}; }
      if (name === 'GetCommand') return { Item: rows.get(i.Key.pk) };
      if (name === 'PutCommand') {
        const prev = rows.get(i.Item.pk);
        if (prev && (i.ConditionExpression === 'attribute_not_exists(pk)' || !['open', 'awaiting-approval'].includes(prev.status) || prev.personArn !== i.Item.personArn)) throw ccf();
        rows.set(i.Item.pk, i.Item);
        return {};
      }
      if (name === 'UpdateCommand') {
        const row = rows.get(i.Key.pk);
        const v = i.ExpressionAttributeValues ?? {};
        if (i.UpdateExpression.startsWith('REMOVE')) {
          if (!row || row.claimedBy !== v[':me']) throw ccf();
          delete row.consumedAt; delete row.claimedBy;
          return {};
        }
        if (i.UpdateExpression.includes(':claimed')) {
          if (!row || row.status !== 'open') throw ccf();
          Object.assign(row, { status: 'claimed', ...(v[':me'] !== undefined ? { claimedBy: v[':me'] } : {}), ...(v[':c'] !== undefined ? { conversationArn: v[':c'] } : {}) });
          // A CLAIM BY AN ACCOUNT THAT ALREADY EXISTED removes what the visitor registered, by the names it gives.
          if (/ REMOVE /.test(i.UpdateExpression)) for (const [k, n] of Object.entries(i.ExpressionAttributeNames ?? {})) if (k !== '#s' && i.UpdateExpression.includes(k)) delete row[n as string];
          return {};
        }
        // A redemption, or a revocation: both set consumedAt once.
        if (!row || row.consumedAt !== undefined || (v[':now'] !== undefined && i.ConditionExpression.includes('expiresAt') && !(row.expiresAt > v[':now']))) throw ccf();
        row.consumedAt = v[':now'];
        if (i.ExpressionAttributeNames) for (const [k, n] of Object.entries(i.ExpressionAttributeNames)) row[n as string] = v[`:x${k.slice(2)}`];
        return { Attributes: row };
      }
      throw new Error(name);
    },
  };
}

/** The visitor classification's creator: it names a visit's events and retires the visit. A claim's calls are kept (`calls`); a registration's are not. */
const creatorOk = () => ({
  calls: [] as any[],
  async send(cmd: any) {
    const req = JSON.parse(new TextDecoder().decode(cmd.input.Payload));
    if (req.kind !== 'registered') this.calls.push(req);
    return { Payload: new TextEncoder().encode(JSON.stringify(req.kind === 'retire' ? { ok: true } : { ok: true, ran: true })) };
  },
});

/** The claim email, captured: its one recipient and the link it carries. */
const mails: Array<{ personArns: string[]; kind: string; bodyText: string; address: string | null }> = [];
const mailer = async (args: any) => {
  const contact = await args.deps.directory.contactFor(args.personArns[0], 'email');
  mails.push({ personArns: args.personArns, kind: args.kind, bodyText: args.bodyText, address: contact?.address ?? null });
  return { emailed: args.personArns, skipped: [], failed: [], muted: [] };
};
/** The claim token the last email's link carries. */
const mailedToken = (): string => decodeURIComponent(/#claim=([^\s]+)/.exec(mails[mails.length - 1].bodyText)![1]);

const guestEvent = (body: unknown, ch = 'guest-ch-1') => ({
  httpMethod: 'POST', resource: '/guest/register',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'g-sub', iss: GUEST_ISS, ch }, personId: VISITOR_ID }) },
  body: JSON.stringify(body),
});
const accountEvent = (body: unknown, iss = CUSTOMER_ISS, personId = ACCOUNT_ID, email?: string) => ({
  httpMethod: 'POST', resource: '/upgrade/claim',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'c-sub', iss, ...(email ? { email } : {}) }, personId }) },
  body: JSON.stringify(body),
});

const funnelEvents: Array<{ eventType: string; personId: string; properties: Record<string, unknown> }> = [];
const deps = (doc: ReturnType<typeof tokens>, lambda = creatorOk()) => ({
  declaredConsent: { routes: ['sms', 'call'] as Array<'sms' | 'call'>, version: 'site-2026-12' },
  doc, lambda, tokensTable: 'tokens', appInstanceArn: APP, creators: { customer: 'creator-customer' }, now: () => NOW * 1000,
  recordVisit: (async () => true) as never, profileTable: 'profiles',
  guestCreator: 'creator-guest', guestClassification: 'guest', approval: 'none' as const, appUrl: 'https://chat.example.com',
  mail: (m: TransactionalMail) => sendTransactionalMail(m, { email: mailer as never, voice: async () => defaultEmailVoice() }),
  funnel: async (e: { eventType: string; personId: string; properties: Record<string, string | number | boolean> }) => { funnelEvents.push(e); },
});
const parse = (r: { body: string }) => JSON.parse(r.body);

describe('the shipped types declare path B', () => {
  it('guest-visitor claims into customer-engagement, at the customer classification', () => {
    expect(claimTargetOf(GUEST_VISITOR_TYPE)).toEqual({ typeKey: 'customer-engagement', classification: 'customer' });
  });
});

describe('a visitor registers', () => {
  it('writes the one registration of their conversation and emails its claim, which the answer never carries', async () => {
    const doc = tokens();
    const r = await register(guestEvent({ fields: { name: 'Ada', company: 'Example', email: 'ada@example.com' }, email: 'ada@example.com' }), deps(doc));
    expect(r.statusCode).toBe(200);
    expect(parse(r)).toEqual({ registrationId: expect.any(String), status: 'sent', into: 'customer-engagement' });
    const claimToken = mailedToken();
    // THE TOKEN IS THE LINK: the chat app's sign-in, carrying it in the fragment, to the address given.
    expect(mails[mails.length - 1]).toMatchObject({ kind: 'claim', personArns: [`${APP}/user/${VISITOR_ID}`], address: 'ada@example.com' });
    expect(mails[mails.length - 1].bodyText).toContain(`https://chat.example.com/#claim=${claimToken}`);
    expect(r.body).not.toContain(claimToken);
    const reg = doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))!;
    expect(reg).toMatchObject({ kind: 'registration', status: 'open', personArn: `${APP}/user/${VISITOR_ID}`, claimKey: tokenKey('claim', claimToken) });
    expect(doc.rows.get(tokenKey('claim', claimToken))!.expiresAt).toBe(NOW + 30 * 86_400);
    // NEVER KEYED, OR HELD, BY AN EMAIL: an address in the fields is dropped, and the delivery address is not stored.
    expect(reg.fields).toEqual({ name: 'Ada', company: 'Example' });
    expect(JSON.stringify([...doc.rows.values()])).not.toContain('ada@example.com');
    expect(JSON.stringify([...doc.rows.values()])).not.toContain(claimToken);
  });

  it('re-registering revokes the claim shown before', async () => {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com' }), deps(doc));
    const first = mailedToken();
    await register(guestEvent({ fields: { name: 'Ada L' }, email: 'ada@example.com' }), deps(doc));
    const second = mailedToken();
    expect(doc.rows.get(tokenKey('claim', first))!.consumedAt).toBe(NOW);
    expect(doc.rows.get(tokenKey('claim', second))!.consumedAt).toBeUndefined();
    const r = await claim(accountEvent({ claimToken: first }), deps(doc));
    expect(r.statusCode).toBe(409);
  });

  it('is refused to anyone but a guest, and without a name or an address to send the link to', async () => {
    const doc = tokens();
    const staff = { ...accountEvent({ fields: { name: 'x' }, email: 'x@example.com' }, STAFF_ISS), resource: '/guest/register' };
    expect((await register(staff, deps(doc))).statusCode).toBe(403);
    expect((await register(guestEvent({ fields: {}, email: 'ada@example.com' }), deps(doc))).statusCode).toBe(400);
    expect((await register(guestEvent({ fields: { name: 'Ada' } }), deps(doc))).statusCode).toBe(400);
    expect((await register(guestEvent({ fields: { name: 'Ada' }, email: 'not an address' }), deps(doc))).statusCode).toBe(400);
    expect(doc.rows.size).toBe(0);
  });
});

describe('a visitor\'s phone number, contact kind and reason', () => {
  it('keeps the number beside the registration, never in its fields, and the kind and reason in them', async () => {
    const doc = tokens();
    const r = await register(guestEvent({ fields: { name: 'Ada', kind: 'recruiter', reason: 'Hiring a platform lead' }, email: 'ada@example.com', phone: '+1 (206) 555-0100' }), deps(doc));
    expect(r.statusCode).toBe(200);
    const reg = doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))!;
    expect(reg.phone).toBe('+12065550100');
    expect(reg.fields).toEqual({ name: 'Ada', kind: 'recruiter', reason: 'Hiring a platform lead' });
  });

  it('DENY: a number that is not one valid number is refused and nothing is written; a kind that is not a declared id is dropped', async () => {
    const doc = tokens();
    // With no country declared, a number without its country code is not one number.
    for (const phone of ['206 555 0100', '+0 206 555 0100', '+1 555', 'call me']) {
      const r = await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone }), deps(doc));
      expect(r.statusCode).toBe(400);
      expect(parse(r).code).toBe('REGISTRATION_PHONE_INVALID');
    }
    expect(doc.rows.size).toBe(0);
    await register(guestEvent({ fields: { name: 'Ada', kind: 'Recruiter <b>' }, email: 'ada@example.com' }), deps(doc));
    expect(doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))!.fields).toEqual({ name: 'Ada' });
  });

  it('reads a number as people write it, in the deployment\'s declared country, and keeps its E.164 form', () => {
    for (const typed of ['(206) 555-0100', '206.555.0100', '206 555 0100', '1 206 555 0100', '+1 206 555 0100']) {
      expect(registrationPhoneOf(typed, 'US')).toBe('+12065550100');
    }
    expect(registrationPhoneOf('020 7946 0958', 'GB')).toBe('+442079460958');
    // With no country declared, any valid international number is one.
    expect(registrationPhoneOf('+44 20 7946 0958')).toBe('+442079460958');
    // DENY: a declared country is the only one a number may be in, one sharing its calling code included.
    expect(registrationPhoneOf('+44 20 7946 0958', 'US')).toBeNull();
    expect(registrationPhoneOf('+1 416 555 0100', 'US')).toBeNull();
    expect(registrationPhoneOf('416 555 0100', 'US')).toBeNull();
    // DENY: no country declared, or one that is not a country code, reads only an international number; nonsense is refused anywhere.
    expect(registrationPhoneOf('(206) 555-0100')).toBeNull();
    expect(registrationPhoneOf('(206) 555-0100', 'usa')).toBeNull();
    expect(registrationPhoneOf('555', 'US')).toBeNull();
    expect(registrationPhoneOf('x'.repeat(41), 'US')).toBeNull();
  });

  it('a registration reads its number in the country the deployment declares', async () => {
    const doc = tokens();
    const r = await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '(206) 555-0100' }), { ...deps(doc), phoneCountry: 'US' });
    expect(r.statusCode).toBe(200);
    expect(doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))!.phone).toBe('+12065550100');
  });

  it('keeps the channels the visitor ticked and the wording\'s version beside the number, never the words, at the time given', async () => {
    const doc = tokens();
    const r = await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100', phoneConsent: { routes: ['sms', 'call'], version: 'site-2026-12' } }), deps(doc));
    expect(r.statusCode).toBe(200);
    const reg = doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))!;
    expect(reg.phoneConsent).toEqual({ routes: ['sms', 'call'], version: 'site-2026-12', at: expect.any(Number) });
    // NOTHING TICKED, NOTHING KEPT: a consent is never assumed.
    const doc2 = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100', phoneConsent: { routes: [], version: 'site-2026-12' } }), deps(doc2));
    expect(doc2.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))!).not.toHaveProperty('phoneConsent');
  });

  it('DENY: a consent with no number, on a channel a number is not reached on, or carrying words, is refused and nothing is written', async () => {
    const doc = tokens();
    for (const [phone, phoneConsent] of [
      [undefined, { routes: ['sms'], version: 'v1' }],
      ['+12065550100', { routes: ['webrtc'], version: 'v1' }],
      // A VERSION THE DEPLOYMENT NEVER DECLARED cites words nobody was shown.
      ['+12065550100', { routes: ['sms'], version: 'site-2025-01' }],
      ['+12065550100', { routes: ['sms', 'sms'], version: 'v1' }],
      ['+12065550100', { routes: ['sms'], version: 'V 1' }],
      ['+12065550100', { routes: ['sms'], version: 'v1', wording: 'I agree to anything' }],
    ] as const) {
      const r = await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', ...(phone ? { phone } : {}), phoneConsent }), deps(doc));
      expect([r.statusCode, parse(r).code]).toEqual([400, 'REGISTRATION_CONSENT_INVALID']);
    }
    expect(doc.rows.size).toBe(0);
    // A DEPLOYMENT THAT DECLARES NO CONSENT TAKES NONE.
    const r = await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100', phoneConsent: { routes: ['sms'], version: 'site-2026-12' } }), { ...deps(doc), declaredConsent: null });
    expect(parse(r).code).toBe('REGISTRATION_CONSENT_INVALID');
  });

  it('DENY: the number never reaches a new person\'s profile or the hand-off', async () => {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada', reason: 'pricing' }, email: 'ada@example.com', phone: '+12065550100' }), deps(doc));
    const claimToken = mailedToken();
    Object.assign(doc.rows.get(tokenKey('claim', claimToken))!, { accountMade: true, accountIssuer: 'customers' });
    const lambda = creatorOk();
    expect((await claim(accountEvent({ claimToken }, CUSTOMER_ISS, ACCOUNT_ID, 'ada@example.com'), deps(doc, lambda))).statusCode).toBe(200);
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person', 'retire']);
    expect(JSON.stringify([lambda.calls, doc.profiles])).not.toContain('2065550100');
    expect(doc.profiles).toEqual([expect.objectContaining({ ExpressionAttributeValues: expect.objectContaining({ ':facts': { name: 'Ada', reason: 'pricing' } }) })]);
  });

  it('the claim\'s answer says a new person\'s number waits to be verified, with its last two digits alone, where the deployment verifies one', async () => {
    const verifying = { accountSid: `AC${'0'.repeat(32)}`, sender: 'arn:aws:lambda:us-east-1:111122223333:function:sender:verify' };
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100' }), deps(doc));
    const claimToken = mailedToken();
    Object.assign(doc.rows.get(tokenKey('claim', claimToken))!, { accountMade: true, accountIssuer: 'customers' });
    const r = await claim(accountEvent({ claimToken }, CUSTOMER_ISS, ACCOUNT_ID, 'ada@example.com'), { ...deps(doc, creatorOk()), phoneVerification: verifying });
    expect(parse(r)).toEqual({ conversationArn: ownConversationArnOf(APP, 'customer', ACCOUNT_ID), type: 'customer-engagement', sourceChannelArn: `${APP}/channel/guest-ch-1`, carriedOver: true, phoneEnding: '00', phoneBy: ['call'] });
    expect(r.body).not.toContain('2065550100');
    // NO DECLARATION, NO OFFER: the same claim without it says nothing of the number.
    const doc2 = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100' }, 'guest-ch-2'), deps(doc2));
    const unoffered = parse(await claim(accountEvent({ claimToken: mailedToken() }), { ...deps(doc2), phoneVerification: null }));
    expect(unoffered).not.toHaveProperty('phoneEnding');
    expect(unoffered).not.toHaveProperty('phoneBy');
  });

  it('the claim function a deployment builds reads the ways a code comes from its offer alone, a text and a call where its number texts', async () => {
    process.env.PHONE_VERIFICATION_OFFER = JSON.stringify(['call', 'text']);
    try {
      const doc = tokens();
      await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100' }), deps(doc));
      const claimToken = mailedToken();
      Object.assign(doc.rows.get(tokenKey('claim', claimToken))!, { accountMade: true, accountIssuer: 'customers' });
      const r = parse(await claim(accountEvent({ claimToken }, CUSTOMER_ISS, ACCOUNT_ID, 'ada@example.com'), deps(doc, creatorOk())));
      expect([r.phoneEnding, r.phoneBy]).toEqual(['00', ['text', 'call']]);
    } finally {
      delete process.env.PHONE_VERIFICATION_OFFER;
    }
  });
  it('DENY: an account that already existed carries nothing over: no number is offered, and what the visitor registered leaves the registration', async () => {
    const verifying = { accountSid: `AC${'0'.repeat(32)}`, sender: 'arn:aws:lambda:us-east-1:111122223333:function:sender:verify' };
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com', phone: '+12065550100' }), deps(doc));
    const r = await claim(accountEvent({ claimToken: mailedToken() }), { ...deps(doc), phoneVerification: verifying });
    // NOTHING OPENS THE PERSON'S OWN CONVERSATION for an account that already existed, so none is named.
    expect(parse(r)).toEqual({ type: 'customer-engagement', sourceChannelArn: `${APP}/channel/guest-ch-1`, carriedOver: false });
    const reg = [...doc.rows.values()].find((row) => row.kind === 'registration');
    expect(reg).toEqual(expect.objectContaining({ status: 'claimed' }));
    expect(reg).not.toHaveProperty('fields');
    expect(reg).not.toHaveProperty('phone');
    expect(doc.profiles).toEqual([]);
  });
});

describe('an account claims', () => {
  async function registered() {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada', note: 'pricing' }, email: 'ada@example.com' }), deps(doc));
    return { doc, claimToken: mailedToken() };
  }

  it('redeems once for the account, names the person\'s own customer-engagement conversation, and the visit goes', async () => {
    const { doc, claimToken } = await registered();
    const lambda = creatorOk();
    const r = await claim(accountEvent({ claimToken }), deps(doc, lambda));
    expect(r.statusCode).toBe(200);
    // NOTHING OPENS THE PERSON'S OWN CONVERSATION for an account that already existed, so none is named.
    expect(parse(r)).toEqual({ type: 'customer-engagement', sourceChannelArn: `${APP}/channel/guest-ch-1`, carriedOver: false });
    // AN ACCOUNT THAT ALREADY EXISTED: nothing is named, and the visitor's conversation goes at once.
    expect(lambda.calls).toEqual([{ kind: 'retire', classification: 'guest', channelArn: `${APP}/channel/guest-ch-1` }]);
    expect(doc.profiles).toEqual([]);
    // AN ACCOUNT THAT ALREADY EXISTED IS JOINED TO NOTHING OF THE VISIT: the registration is claimed and names nobody.
    expect(doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))).toMatchObject({ status: 'claimed' });
    expect(doc.rows.get(registrationKeyOf(`${APP}/channel/guest-ch-1`))).not.toHaveProperty('claimedBy');
    // A SECOND REDEMPTION IS REFUSED, and asks nothing.
    const again = await claim(accountEvent({ claimToken }), deps(doc, lambda));
    expect(again.statusCode).toBe(409);
    expect(lambda.calls).toHaveLength(1);
  });

  it('is never found by an email: a body naming one and no token is refused, and an unknown token finds nothing', async () => {
    const { doc } = await registered();
    const lambda = creatorOk();
    expect((await claim(accountEvent({ email: 'ada@example.com' }), deps(doc, lambda))).statusCode).toBe(400);
    expect((await claim(accountEvent({ claimToken: 'not-a-claim', email: 'ada@example.com' }), deps(doc, lambda))).statusCode).toBe(404);
    expect(lambda.calls).toEqual([]);
  });

  it('an account whose clearance does not reach the target consumes nothing', async () => {
    const { doc, claimToken } = await registered();
    const lambda = creatorOk();
    const r = await claim(accountEvent({ claimToken }, STAFF_ISS), deps(doc, lambda));
    expect(r.statusCode).toBe(403);
    expect(parse(r).code).toBe('NOT_CLEARED_FOR_TARGET');
    expect(doc.rows.get(tokenKey('claim', claimToken))!.consumedAt).toBeUndefined();
    expect(lambda.calls).toEqual([]);
  });

  it.each([['not-cleared', 403, 'NOT_CLEARED_FOR_TARGET'], ['unavailable', 503, 'UNAVAILABLE']])('an account whose current clearance reads %s consumes nothing', async (verdict, status, code) => {
    const { doc, claimToken } = await registered();
    const lambda = creatorOk();
    mockStillCleared.mockResolvedValueOnce(verdict);
    const r = await claim(accountEvent({ claimToken }), deps(doc, lambda));
    expect(r.statusCode).toBe(status);
    expect(parse(r).code).toBe(code);
    expect(doc.rows.get(tokenKey('claim', claimToken))!.consumedAt).toBeUndefined();
    expect(lambda.calls).toEqual([]);
  });

  it('a guest token cannot claim, its own registration least of all', async () => {
    const { doc, claimToken } = await registered();
    const asGuest = { ...guestEvent({ claimToken }), resource: '/upgrade/claim' };
    expect((await claim(asGuest, deps(doc))).statusCode).toBe(401);
  });

  it('a visitor creator that fails stops no claim: the deletion is best effort, and the visit lapses on its own', async () => {
    const { doc, claimToken } = await registered();
    const failing = { calls: [] as any[], async send() { return { FunctionError: 'Unhandled' }; } };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect((await claim(accountEvent({ claimToken }), deps(doc, failing as never))).statusCode).toBe(200);
    expect(doc.rows.get(tokenKey('claim', claimToken))!.consumedAt).toBe(NOW);
  });

  it('a new person whose visit could not be carried over is given the claim back, and the visit is kept for the same call again', async () => {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com' }), deps(doc));
    const claimToken = mailedToken();
    Object.assign(doc.rows.get(tokenKey('claim', claimToken))!, { accountMade: true, accountIssuer: 'customers' });
    const failing = { calls: [] as any[], async send(cmd: any) { this.calls.push(JSON.parse(new TextDecoder().decode(cmd.input.Payload))); return { FunctionError: 'Unhandled' }; } };
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await claim(accountEvent({ claimToken }, CUSTOMER_ISS, ACCOUNT_ID, 'ada@example.com'), deps(doc, failing as never));
    expect(r.statusCode).toBe(503);
    expect(parse(r).code).toBe('UNAVAILABLE');
    expect(doc.rows.get(tokenKey('claim', claimToken))!.consumedAt).toBeUndefined();
    expect([...doc.rows.values()].find((row) => row.kind === 'registration')).toEqual(expect.objectContaining({ status: 'open' }));
    expect(failing.calls.map((c) => c.kind)).not.toContain('retire');
    // THE SAME CALL AGAIN, once the creator answers, carries the visit over and names the conversation the hand-off opens.
    const lambda = creatorOk();
    const again = await claim(accountEvent({ claimToken }, CUSTOMER_ISS, ACCOUNT_ID, 'ada@example.com'), deps(doc, lambda));
    expect(parse(again)).toEqual(expect.objectContaining({ conversationArn: ownConversationArnOf(APP, 'customer', ACCOUNT_ID), carriedOver: true }));
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person', 'retire']);
  });

  it("a new person's visit no workflow takes settles the claim, and names no conversation nothing will open", async () => {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com' }), deps(doc));
    const claimToken = mailedToken();
    Object.assign(doc.rows.get(tokenKey('claim', claimToken))!, { accountMade: true, accountIssuer: 'customers' });
    const noRun = { calls: [] as any[], async send(cmd: any) { const req = JSON.parse(new TextDecoder().decode(cmd.input.Payload)); this.calls.push(req); return { Payload: new TextEncoder().encode(JSON.stringify(req.kind === 'retire' ? { ok: true } : { ok: true, ran: false })) }; } };
    const r = await claim(accountEvent({ claimToken }, CUSTOMER_ISS, ACCOUNT_ID, 'ada@example.com'), deps(doc, noRun as never));
    expect(r.statusCode).toBe(200);
    expect(parse(r)).not.toHaveProperty('conversationArn');
    expect(noRun.calls.map((c) => c.kind)).toEqual(['became-person', 'retire']);
  });

  it('an expired claim is refused', async () => {
    const { doc, claimToken } = await registered();
    const later = { ...deps(doc), now: () => (NOW + 31 * 86_400) * 1000 };
    expect((await claim(accountEvent({ claimToken }), later)).statusCode).toBe(410);
  });
});

describe('the target type narrows the claim by issuer (T1, FR23)', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { CONVERSATION_TYPES } = require('../lib/config/conversation-types');
  const withAdmits = async (ids: string[] | undefined, run: () => Promise<void>) => {
    const prior = CONVERSATION_TYPES['customer-engagement'].admitsIssuers;
    CONVERSATION_TYPES['customer-engagement'].admitsIssuers = ids;
    try { await run(); } finally { CONVERSATION_TYPES['customer-engagement'].admitsIssuers = prior; }
  };

  it('an account of an issuer the type does not list consumes nothing, after the clearance check', async () => {
    await withAdmits(['partner'], async () => {
      const doc = tokens();
      await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com' }), deps(doc));
      const claimToken = mailedToken();
      const lambda = creatorOk();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const r = await claim(accountEvent({ claimToken }), deps(doc, lambda));
      warn.mockRestore();
      expect(r.statusCode).toBe(403);
      expect(parse(r).code).toBe('ISSUER_NOT_ADMITTED');
      expect(doc.rows.get(tokenKey('claim', claimToken))!.consumedAt).toBeUndefined();
      expect(lambda.calls).toEqual([]);
    });
  });

  it('a listed issuer claims as before, and the narrowing never admits an account the clearance refuses', async () => {
    await withAdmits(['customers', 'deployment'], async () => {
      const doc = tokens();
      await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com' }), deps(doc));
      const claimToken = mailedToken();
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      // The staff pool is listed, but its clearance does not reach customer: refused for that, not admitted.
      const staff = await claim(accountEvent({ claimToken }, STAFF_ISS), deps(doc));
      warn.mockRestore();
      expect(parse(staff).code).toBe('NOT_CLEARED_FOR_TARGET');
      expect((await claim(accountEvent({ claimToken }), deps(doc))).statusCode).toBe(200);
    });
  });
});

describe('the funnel stages path B records (B12)', () => {
  beforeEach(() => { funnelEvents.length = 0; });

  it('a registration is claim_sent on the visitor, and a claim is claim_redeemed on the account, both on the journey of the visit', async () => {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada', email: 'ada@example.com' }, email: 'ada@example.com' }), deps(doc));
    const claimToken = mailedToken();
    expect((await claim(accountEvent({ claimToken }), deps(doc))).statusCode).toBe(200);
    expect(funnelEvents).toEqual([
      { eventType: 'claim_sent', personId: VISITOR_ID, properties: { journey: 'guest-ch-1', path: 'B' } },
      { eventType: 'claim_redeemed', personId: ACCOUNT_ID, properties: { journey: 'guest-ch-1', path: 'B' } },
    ]);
    // Joined by the conversation, never by an address.
    expect(JSON.stringify(funnelEvents)).not.toContain('@');
  });

  it('a refused claim records nothing', async () => {
    const doc = tokens();
    await register(guestEvent({ fields: { name: 'Ada' }, email: 'ada@example.com' }), deps(doc));
    const claimToken = mailedToken();
    funnelEvents.length = 0;
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    await claim(accountEvent({ claimToken }, STAFF_ISS), deps(doc));
    warn.mockRestore();
    expect(funnelEvents).toEqual([]);
  });
});
