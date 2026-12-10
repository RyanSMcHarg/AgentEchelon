/**
 * A CLAIM LINK MAKES AN ACCOUNT FOR A PERSON WHO HAS NONE (`claimAccount`, `POST /upgrade/claim/account`): the link is the credential,
 * and the pool emails a one-time password to the address typed. Nothing is consumed; the claim still redeems once, by whoever signs in.
 *
 *  - An open claim makes the account in the password pool the claim's conversation admits, with the registered name.
 *  - An address the pool already holds is told to sign in, and its account is left as it is.
 *  - DENY: an unknown, used or expired claim makes no account; nor does a deployment that declares no password pool it admits.
 *  - DENY: one claim asks at most MAX_ACCOUNT_REQUESTS_PER_CLAIM times, so a link cannot mail anyone at will.
 */
import { register, claimAccount, MAX_ACCOUNT_REQUESTS_PER_CLAIM } from '../lambda/src/guest-upgrade';
import { tokenKey } from '../lambda/src/lib/tokens';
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
  const ccf = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
  return {
    rows,
    async send(cmd: any) {
      const name = cmd.constructor.name;
      const i = cmd.input;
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
        if (i.UpdateExpression.startsWith('ADD accountRequests')) {
          if (!row || row.consumedAt !== undefined || (row.accountRequests ?? 0) >= v[':max']) throw ccf();
          row.accountRequests = (row.accountRequests ?? 0) + 1;
          return {};
        }
        if (i.UpdateExpression.startsWith('REMOVE')) {
          if (!row || row.claimedBy !== v[':me']) throw ccf();
          delete row.consumedAt; delete row.claimedBy;
          return {};
        }
        if (i.UpdateExpression.includes(':claimed')) {
          if (!row || row.status !== 'open') throw ccf();
          Object.assign(row, { status: 'claimed', claimedBy: v[':me'], conversationArn: v[':c'] });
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

/** The creators: the customer one opens the conversation; the guest one assesses (no assessment here) and retires the visit. */
const creatorOk = () => ({
  calls: [] as any[],
  async send(cmd: any) {
    const req = JSON.parse(new TextDecoder().decode(cmd.input.Payload));
    if (req.kind === 'assess') return { Payload: new TextEncoder().encode(JSON.stringify({ ok: false, code: 'NO_ASSESSMENT', error: 'none' })) };
    if (req.kind === 'retire') return { Payload: new TextEncoder().encode(JSON.stringify({ ok: true })) };
    this.calls.push(req);
    return { Payload: new TextEncoder().encode(JSON.stringify({ ok: true, channelArn: `${APP}/channel/customer-1` })) };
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
const accountEvent = (body: unknown, iss = CUSTOMER_ISS, personId = ACCOUNT_ID) => ({
  httpMethod: 'POST', resource: '/upgrade/claim',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'c-sub', iss }, personId }) },
  body: JSON.stringify(body),
});


const created: Array<{ pool: string; email: string; name: string }> = [];
let existing = new Set<string>();
/** People a pool holds who did not sign up with a password there: a provider's own username, found by their address. */
let heldBy = new Map<string, Set<string>>();
const holdsEmail = async (pool: string, email: string) => heldBy.get(pool)?.has(email) ?? false;
const createAccount = async (pool: string, email: string, name: string) => {
  if (existing.has(email)) return 'exists' as const;
  created.push({ pool, email, name });
  existing.add(email);
  return 'created' as const;
};
const deps = (doc: ReturnType<typeof tokens>, accountPools = [{ issuerId: 'customers', pool: 'us-east-1_Customers' }]) => ({
  doc, lambda: creatorOk(), tokensTable: 'tokens', appInstanceArn: APP, creators: { customer: 'creator-customer' }, now: () => NOW * 1000,
  guestCreator: 'creator-guest', guestClassification: 'guest', approval: 'none' as const, appUrl: 'https://chat.example.com',
  mail: (m: TransactionalMail) => sendTransactionalMail(m, { email: mailer as never, voice: async () => defaultEmailVoice() }),
  funnel: async () => {}, accountPools, createAccount, holdsEmail,
});
const anonymous = (body: unknown) => ({ httpMethod: 'POST', resource: '/upgrade/claim/account', requestContext: {}, body: JSON.stringify(body) });

async function registered() {
  const doc = tokens();
  await register(guestEvent({ fields: { name: 'Ada Lovelace' }, email: 'ada@example.com' }), deps(doc));
  return { doc, claimToken: mailedToken() };
}

beforeEach(() => { created.length = 0; existing = new Set(); heldBy = new Map(); });

describe('a claim link makes an account', () => {
  it('in the password pool the conversation admits, with the registered name, consuming nothing', async () => {
    const { doc, claimToken } = await registered();
    const r = await claimAccount(anonymous({ claimToken, email: ' Ada@Example.com ' }), deps(doc));
    expect(r.statusCode).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ status: 'created' });
    expect(created).toEqual([{ pool: 'us-east-1_Customers', email: 'ada@example.com', name: 'Ada Lovelace' }]);
    expect(doc.rows.get(tokenKey('claim', claimToken))!.consumedAt).toBeUndefined();
  });

  it('tells an address the pool already holds to sign in, and makes nothing', async () => {
    const { doc, claimToken } = await registered();
    existing.add('ada@example.com');
    const r = await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc));
    expect(JSON.parse(r.body)).toEqual({ status: 'exists' });
    expect(created).toEqual([]);
  });

  it('DENY: an unknown, used or expired claim, or no declared pool, makes no account', async () => {
    const { doc, claimToken } = await registered();
    expect((await claimAccount(anonymous({ claimToken: 'not-a-claim', email: 'ada@example.com' }), deps(doc))).statusCode).toBe(404);
    expect((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc, []))).statusCode).toBe(404);
    expect((await claimAccount(anonymous({ claimToken, email: 'not an email' }), deps(doc))).statusCode).toBe(400);
    doc.rows.get(tokenKey('claim', claimToken))!.consumedAt = NOW;
    expect((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc))).statusCode).toBe(409);
    delete doc.rows.get(tokenKey('claim', claimToken))!.consumedAt;
    doc.rows.get(tokenKey('claim', claimToken))!.expiresAt = NOW - 1;
    expect((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc))).statusCode).toBe(410);
    expect(created).toEqual([]);
  });

  it('with several pools admitted, looks for the person in every one and makes a new account only in the first declared', async () => {
    const pools = [{ issuerId: 'customers', pool: 'us-east-1_Customers' }, { issuerId: 'partners', pool: 'us-east-1_Partners' }];
    const { doc, claimToken } = await registered();
    // Signed up in the second pool through one of its providers: their username is the provider's, so only the address finds them.
    heldBy.set('us-east-1_Partners', new Set(['ada@example.com']));
    expect(JSON.parse((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc, pools))).body)).toEqual({ status: 'exists' });
    expect(created).toEqual([]);
    // A person neither pool holds gets one account, in the first.
    heldBy = new Map();
    expect(JSON.parse((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc, pools))).body)).toEqual({ status: 'created' });
    expect(created).toEqual([{ pool: 'us-east-1_Customers', email: 'ada@example.com', name: 'Ada Lovelace' }]);
  });

  it('DENY: an address that could break out of the lookup filter is refused before anything is read', async () => {
    const { doc, claimToken } = await registered();
    for (const email of ['a"b@example.com', 'a\\b@example.com']) {
      expect((await claimAccount(anonymous({ claimToken, email }), deps(doc))).statusCode).toBe(400);
    }
    expect(created).toEqual([]);
  });

  it('DENY: one claim asks a bounded number of times', async () => {
    const { doc, claimToken } = await registered();
    for (let n = 0; n < MAX_ACCOUNT_REQUESTS_PER_CLAIM; n++) {
      expect((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc))).statusCode).toBe(200);
    }
    expect((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc))).statusCode).toBe(429);
    expect(created).toHaveLength(1);
  });

  it('DENY: makes an account only for the address the link was sent to, and says nothing about any other', async () => {
    const { doc, claimToken } = await registered();
    let looked = 0;
    const counting = { ...deps(doc), holdsEmail: async () => { looked += 1; return true; } };
    const r = await claimAccount(anonymous({ claimToken, email: 'victim@example.com' }), counting);
    expect(r.statusCode).toBe(403);
    expect(JSON.parse(r.body).code).toBe('NOT_THE_CLAIMS_ADDRESS');
    // Refused before any pool is asked, so the answer says nothing about whether the stranger has an account.
    expect(looked).toBe(0);
    expect(created).toEqual([]);
    // A claim issued with no address bound to it makes no account either.
    delete doc.rows.get(tokenKey('claim', claimToken))!.addressKey;
    expect((await claimAccount(anonymous({ claimToken, email: 'ada@example.com' }), deps(doc))).statusCode).toBe(403);
    expect(created).toEqual([]);
  });
});
