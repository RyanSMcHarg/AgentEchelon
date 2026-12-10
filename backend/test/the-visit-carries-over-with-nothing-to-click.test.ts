/**
 * THE VISIT CARRIES OVER WITH NOTHING TO CLICK (B6, P-11, P-12, SPEC-CONVERSATION-TYPES FR26).
 *
 * A guest never opts in to keeping their visit. What is proven here, as units:
 *
 *  - PATH B: a registration sends the account's sign-in link at once, carrying the claim token (approval
 *    `none`); with approval `admin` it holds the registration, with no claim and no email, until an
 *    operator approves it, which sends the link and forgets the address. The link is the only carrier of
 *    the token; nothing is found by the address (K2).
 *  - THE VISIT'S EVENTS (DESIGN-PROCESSES section 14.2): a registration names `registered`; a claim by the account its link
 *    made, and a bind, are a NEW PERSON: the person's record names the visit first, a claim writes the registered fields
 *    to their profile, and then `visit-became-person` is named. A claim by an existing account writes and names nothing.
 *    A record that cannot be written names nothing, and the sign-in goes on.
 *  - THE GUEST CONVERSATION GOES after, whatever the hand-off did.
 *  - THE GUEST CREATOR names a visit's events and retires a visitor's conversation of its own classification only, with
 *    when the visit started and how many messages it holds; a members classification's creator, a conversation that is
 *    not a visit, and a person that is not an AppInstanceUser are refused.
 *  - THE DECLARATION: `guest.registration.approval` is `none` or `admin`, defaults to `none`, and `admin`
 *    needs the admin capability.
 *
 * Path A's bind needing no confirmation is `lib/binding-a-guest-ends-the-guest-credential.test.ts`; erasure
 * after the guest conversation is gone is `user-management-delete.test.ts`. The live proof is
 * `scripts/deny-test-upgrade.mjs`.
 */
const mockMessagingSend = jest.fn();
const mockSsmSend = jest.fn();
const mockDdbSend = jest.fn();
const mockNameEvent = jest.fn();

jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: jest.fn().mockImplementation(() => ({ send: mockMessagingSend })),
  CreateChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'CreateChannel', input: a })),
  PutChannelExpirationSettingsCommand: jest.fn().mockImplementation((a) => ({ __type: 'PutChannelExpiration', input: a })),
  TagResourceCommand: jest.fn().mockImplementation((a) => ({ __type: 'TagResource', input: a })),
  CreateChannelMembershipCommand: jest.fn().mockImplementation((a) => ({ __type: 'CreateMembership', input: a })),
  CreateChannelModeratorCommand: jest.fn().mockImplementation((a) => ({ __type: 'CreateModerator', input: a })),
  DeleteChannelMembershipCommand: jest.fn().mockImplementation((a) => ({ __type: 'DeleteMembership', input: a })),
  DeleteChannelModeratorCommand: jest.fn().mockImplementation((a) => ({ __type: 'DeleteModerator', input: a })),
  DeleteChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'DeleteChannel', input: a })),
  AssociateChannelFlowCommand: jest.fn().mockImplementation((a) => ({ __type: 'AssociateFlow', input: a })),
  UpdateChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'UpdateChannel', input: a })),
  DescribeChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'DescribeChannel', input: a })),
  DescribeChannelMembershipCommand: jest.fn().mockImplementation((a) => ({ __type: 'DescribeMembership', input: a })),
  ListChannelMembershipsCommand: jest.fn().mockImplementation((a) => ({ __type: 'ListMemberships', input: a })),
  ListChannelMessagesCommand: jest.fn().mockImplementation((a) => ({ __type: 'ListMessages', input: a })),
  SendChannelMessageCommand: jest.fn().mockImplementation((a) => ({ __type: 'SendMessage', input: a })),
  ListTagsForResourceCommand: jest.fn().mockImplementation((a) => ({ __type: 'ListTags', input: a })),
  ChannelMessageType: { STANDARD: 'STANDARD' },
  ChannelMessagePersistenceType: { PERSISTENT: 'PERSISTENT' },
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
  GetParameterCommand: jest.fn().mockImplementation((a) => ({ __type: 'GetParam', input: a })),
  GetParameterHistoryCommand: jest.fn().mockImplementation((a) => ({ __type: 'GetParamHistory', input: a })),
}), { virtual: true });
jest.mock('../lambda/src/lib/say-through-router', () => ({
  ...jest.requireActual('../lambda/src/lib/say-through-router'),
  nameEventThroughRouter: (...a: unknown[]) => mockNameEvent(...a),
}));
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn().mockImplementation((a) => ({ __type: 'Get', input: a })),
  UpdateCommand: jest.fn().mockImplementation((a) => ({ __type: 'Update', input: a })),
  PutCommand: jest.fn().mockImplementation((a) => ({ __type: 'Put', input: a })),
  QueryCommand: jest.fn().mockImplementation((a) => ({ __type: 'Query', input: a })),
  TransactWriteCommand: jest.fn().mockImplementation((a) => ({ __type: 'Transact', input: a })),
}), { virtual: true });
jest.mock('../lambda/src/lib/conversation-primary', () => ({
  ...jest.requireActual('../lambda/src/lib/conversation-primary'),
  primaryAssignmentOf: jest.fn(async (classification: string) => ({ assistant: classification === 'guest' ? 'greeter' : 'liaison', botArn: `arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/${classification}` })),
}));

import { adminOperation, APPROVING_LEASE_SECONDS, claim, claimAddressKeyOf, MAX_CLAIM_EMAILS_PER_VISIT, register } from '../lambda/src/guest-upgrade';
import { continueBoundVisit } from '../lambda/src/lib/guest-bind';
import type { GuestConfig } from '../lambda/src/guest-session';
import { tokenKey, tokenRecordOf } from '../lambda/src/lib/tokens';
import { APPROVAL_QUEUE_ATTRIBUTE, registrationKeyOf } from '../lambda/src/lib/upgrade';
import { ownConversationArnOf } from '../lambda/src/lib/visit-landing';
import { MAX_VISIT_MESSAGES_COUNTED } from '../lambda/src/lib/event-workflow';
import { defaultEmailVoice } from '../lambda/src/lib/email-copy';
import { guestSettingsOf, issuerErrors } from '../lib/config/issuers';
import { defaultProfileRegistry } from '../lib/profile-registry';
import { edgeContext } from './helpers/edge-context';
import { sendTransactionalMail, type TransactionalMail } from '../lambda/src/lib/transactional-mail';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const GUEST_ISS = 'https://guest.example.com/guest';
const CUSTOMER_ISS = 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Customers';
const VISITOR_ID = '0190c0de-0000-7000-8000-00000000000a';
const ACCOUNT_ID = '0190c0de-0000-7000-8000-00000000000b';
const VISITOR = `${APP}/user/${VISITOR_ID}`;
const GUEST_CHANNEL = `${APP}/channel/guest-ch-1`;
const NOW = 1_800_000_000;

beforeAll(() => {
  process.env.TRUSTED_ISSUERS = JSON.stringify([
    { id: 'customers', kind: 'cognito-pool', pool: 'us-east-1_Customers', iss: CUSTOMER_ISS, subject: ['sub'], clearance: { fixed: ['customer'], classifications: ['customer'] }, outsidePeople: true, admin: false, groupsClaim: 'cognito:groups' },
    { id: 'guest', kind: 'guest', iss: GUEST_ISS, subject: ['sub'], clearance: { fixed: ['guest'], classifications: ['guest'] }, admin: false, groupsClaim: 'cognito:groups' },
  ]);
});

// ── AN IN-MEMORY `Tokens`, THE CREATORS, AND THE MAIL ────────────────────────────────────────────

function tokens() {
  const rows = new Map<string, Record<string, any>>();
  const profiles: Array<Record<string, any>> = [];
  const ccf = () => Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
  return {
    rows,
    /** What was written to the user-profile table, in order. */
    profiles,
    async send(cmd: any) {
      const name = cmd.constructor?.name === 'Object' ? cmd.__type : cmd.constructor.name;
      const i = cmd.input;
      if (i.TableName === 'profiles') { profiles.push(i); return {}; }
      if ((name === 'UpdateCommand' || name === 'Update') && i.UpdateExpression === 'SET accountMade = :yes, accountIssuer = :issuer') {
        const row = rows.get(i.Key.pk);
        if (!row) throw ccf();
        row.accountMade = true;
        row.accountIssuer = i.ExpressionAttributeValues[':issuer'];
        return {};
      }
      if (name === 'GetCommand' || name === 'Get') return { Item: rows.get(i.Key.pk) };
      if (name === 'QueryCommand' || name === 'Query') {
        // Copies, as a read returns: what was read does not change when the row is written after.
        return { Items: [...rows.values()].filter((r) => r[APPROVAL_QUEUE_ATTRIBUTE] === i.ExpressionAttributeValues[':awaiting']).map((r) => ({ ...r })) };
      }
      if (name === 'PutCommand' || name === 'Put') {
        const prev = rows.get(i.Item.pk);
        const held = prev?.status === 'approving' && !(prev.approvingUntil < i.ExpressionAttributeValues?.[':now']);
        if (prev && (i.ConditionExpression === 'attribute_not_exists(pk)' || held || !['open', 'awaiting-approval', 'approving'].includes(prev.status) || prev.personArn !== i.Item.personArn)) throw ccf();
        rows.set(i.Item.pk, { ...i.Item });
        return {};
      }
      if (name === 'UpdateCommand' || name === 'Update') {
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
        // THE APPROVAL'S THREE WRITES, each held to its condition as DynamoDB would.
        if (i.UpdateExpression.includes('approvingUntil = :until')) {
          const free = row?.status === 'awaiting-approval' || (row?.status === 'approving' && row.approvingUntil < v[':now']);
          if (!row || row.registrationId !== v[':id'] || row.revision !== v[':rev'] || !free) throw ccf();
          Object.assign(row, { status: 'approving', approvingUntil: v[':until'], approvalAttempt: v[':attempt'] });
          return {};
        }
        if (i.UpdateExpression.startsWith('SET #s = :awaiting')) {
          if (!row || row.status !== 'approving' || row.approvalAttempt !== v[':attempt']) throw ccf();
          row.status = 'awaiting-approval'; delete row.approvingUntil; delete row.approvalAttempt;
          return {};
        }
        // A REJECTION'S ONE WRITE (D4), held to the same condition an approval's hold is.
        if (i.UpdateExpression.includes('rejectedBy')) {
          const free = row?.status === 'awaiting-approval' || (row?.status === 'approving' && row.approvingUntil < v[':now']);
          if (!row || row.registrationId !== v[':id'] || row.revision !== v[':rev'] || !free) throw ccf();
          Object.assign(row, { status: 'rejected', rejectedAt: v[':now'], rejectedBy: v[':actor'] });
          delete row.deliverTo; delete row[APPROVAL_QUEUE_ATTRIBUTE]; delete row.approvingUntil; delete row.approvalAttempt;
          return {};
        }
        if (i.UpdateExpression.includes('approvedBy')) {
          if (!row || row.status !== 'approving' || row.approvalAttempt !== v[':attempt']) throw ccf();
          Object.assign(row, { status: 'open', claimKey: v[':k'], approvedAt: v[':now'], approvedBy: v[':actor'] });
          delete row.deliverTo; delete row[APPROVAL_QUEUE_ATTRIBUTE]; delete row.approvingUntil; delete row.approvalAttempt;
          return {};
        }
        if (!row || row.consumedAt !== undefined || (i.ConditionExpression.includes('expiresAt') && !(row.expiresAt > v[':now']))) throw ccf();
        row.consumedAt = v[':now'];
        if (i.ExpressionAttributeNames) for (const [k, n] of Object.entries(i.ExpressionAttributeNames)) row[n as string] = v[`:x${k.slice(2)}`];
        return { Attributes: row };
      }
      throw new Error(name);
    },
  };
}

/** The guest creator: it names a visit's events (a run, or as told) and retires. Every call is kept in order. */
function creators(named: { ok: boolean; ran?: boolean; code?: string } = { ok: true, ran: true }) {
  return {
    calls: [] as any[],
    async send(cmd: any) {
      const req = { to: cmd.input.FunctionName, ...JSON.parse(new TextDecoder().decode(cmd.input.Payload)) };
      this.calls.push(req);
      return { Payload: new TextEncoder().encode(JSON.stringify(req.kind === 'retire' ? { ok: true } : named)) };
    },
  };
}

const mails: Array<{ kind: string; bodyText: string; address: string | null }> = [];
const mailer = async (args: any) => {
  const contact = await args.deps.directory.contactFor(args.personArns[0], 'email');
  mails.push({ kind: args.kind, bodyText: args.bodyText, address: contact?.address ?? null });
  return { emailed: args.personArns, skipped: [], failed: [], muted: [] };
};
const mailedToken = (): string => decodeURIComponent(/#claim=(\S+)/.exec(mails[mails.length - 1].bodyText)![1]);

const guestEvent = (body: unknown) => ({
  httpMethod: 'POST', resource: '/guest/register',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'g-sub', iss: GUEST_ISS, ch: 'guest-ch-1' }, personId: VISITOR_ID }) },
  body: JSON.stringify(body),
});
const accountEvent = (body: unknown, email?: string) => ({
  httpMethod: 'POST', resource: '/upgrade/claim',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'c-sub', iss: CUSTOMER_ISS, ...(email ? { email } : {}) }, personId: ACCOUNT_ID }) },
  body: JSON.stringify(body),
});
/** The account, as its session names it. */
const ACCOUNT = expect.stringMatching(new RegExp(`/user/${ACCOUNT_ID}$`));
/** The visitor's AppInstanceUser, as the registration recorded it from the visitor's session. */
const visitorOf = (doc: ReturnType<typeof tokens>): string => doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!.personArn;
/** The person's record, as `recordVisit` writes it, kept in order beside the creator's calls. */
const visitsRecorded: Array<{ personId: string; visit: unknown }> = [];
let recordFails = false;
const recordVisitFake = jest.fn(async (personId: string, visit: unknown) => {
  if (recordFails) throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  visitsRecorded.push({ personId, visit });
  return true;
});
const deps = (doc: ReturnType<typeof tokens>, lambda = creators(), approval: 'none' | 'admin' = 'none') => ({
  doc, lambda, tokensTable: 'tokens', appInstanceArn: APP, creators: { customer: 'creator-customer' }, now: () => NOW * 1000,
  recordVisit: recordVisitFake as never, profileTable: 'profiles',
  guestCreator: 'creator-guest', guestClassification: 'guest', approval, appUrl: 'https://chat.example.com',
  mail: (m: TransactionalMail) => sendTransactionalMail(m, { email: mailer as never, voice: async () => defaultEmailVoice() }), funnel: async () => undefined,
});
const parse = (r: { body: string }) => JSON.parse(r.body);
const REGISTRATION = { fields: { name: 'Ada', company: 'Example Co' }, email: 'ada@example.com' };

beforeEach(() => {
  mails.length = 0;
  visitsRecorded.length = 0;
  recordFails = false;
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

// ── PATH B: THE LINK IS THE TOKEN, AND APPROVAL IS A DECLARATION ─────────────────────────────────

describe('approval none: the sign-in link goes at once', () => {
  it('a registration emails the link carrying the claim, and the answer carries no token', async () => {
    const doc = tokens();
    const r = await register(guestEvent(REGISTRATION), deps(doc));
    expect(parse(r)).toMatchObject({ status: 'sent' });
    expect(mails).toHaveLength(1);
    expect(mails[0]).toMatchObject({ kind: 'claim', address: 'ada@example.com' });
    const token = mailedToken();
    expect(r.body).not.toContain(token);
    expect(doc.rows.get(tokenKey('claim', token))).toMatchObject({ kind: 'claim', channelArn: GUEST_CHANNEL });
  });

  it('one visit sends a bounded number of links: the route is no relay to arbitrary inboxes', async () => {
    const doc = tokens();
    for (let i = 0; i < MAX_CLAIM_EMAILS_PER_VISIT; i++) expect((await register(guestEvent(REGISTRATION), deps(doc))).statusCode).toBe(200);
    const over = await register(guestEvent({ ...REGISTRATION, email: 'someone-else@example.com' }), deps(doc));
    expect(over.statusCode).toBe(429);
    expect(parse(over).code).toBe('REGISTRATION_LIMIT');
    expect(mails).toHaveLength(MAX_CLAIM_EMAILS_PER_VISIT);
  });

  it('a link that could not be emailed is said, and registering again sends a fresh one and revokes the first', async () => {
    const doc = tokens();
    const unsent = { ...deps(doc), mail: async () => false };
    const r = await register(guestEvent(REGISTRATION), unsent);
    expect(r.statusCode).toBe(503);
    expect(parse(r).code).toBe('CLAIM_EMAIL_UNSENT');
    const firstKey = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!.claimKey;
    expect((await register(guestEvent(REGISTRATION), deps(doc))).statusCode).toBe(200);
    expect(doc.rows.get(firstKey)!.consumedAt).toBe(NOW);
    expect(doc.rows.get(tokenKey('claim', mailedToken()))!.consumedAt).toBeUndefined();
  });
});

describe('approval admin: the registration waits for an operator', () => {
  it('holds the registration with its address and no claim, and sends nothing', async () => {
    const doc = tokens();
    const r = await register(guestEvent(REGISTRATION), deps(doc, creators(), 'admin'));
    expect(parse(r)).toMatchObject({ status: 'awaiting-approval' });
    expect(mails).toEqual([]);
    const reg = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!;
    expect(reg).toMatchObject({ status: 'awaiting-approval', deliverTo: 'ada@example.com', [APPROVAL_QUEUE_ATTRIBUTE]: 'awaiting' });
    expect(reg.claimKey).toBeUndefined();
    expect([...doc.rows.values()].filter((row) => row.kind === 'claim')).toEqual([]);
  });

  it('names the visit\'s registered event as it registers, beside holding it for the operator', async () => {
    const doc = tokens();
    const lambda = creators();
    await register(guestEvent(REGISTRATION), deps(doc, lambda, 'admin'));
    expect(lambda.calls).toEqual([{ to: 'creator-guest', kind: 'registered', classification: 'guest', channelArn: GUEST_CHANNEL, personArn: visitorOf(doc), path: 'registered' }]);
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!.assessment).toBeUndefined();
  });

  it('a registered event the router does not run still holds the registration for the operator', async () => {
    const doc = tokens();
    const r = await register(guestEvent(REGISTRATION), deps(doc, creators({ ok: false, code: 'NOT_NAMED' }), 'admin'));
    expect(parse(r)).toMatchObject({ status: 'awaiting-approval' });
  });

  it('lists it for the console, and approving it emails the link, forgets the address, and the link then carries the visit over', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const listed = await adminOperation({ op: 'admin-list-registrations' }, d);
    expect(listed.status).toBe(200);
    const [waiting] = (listed.body as { registrations: Array<{ registrationId: string; deliverTo: string; revision: string; fields: unknown }> }).registrations;
    expect(waiting).toMatchObject({ deliverTo: 'ada@example.com', fields: { name: 'Ada', company: 'Example Co' }, revision: expect.stringMatching(/^[0-9a-f-]{36}$/) });
    // A claim the visitor never received cannot be redeemed before approval: there is none.
    expect(mails).toEqual([]);

    const approved = await adminOperation({ op: 'admin-approve-registration', registrationId: waiting.registrationId, revision: waiting.revision, actor: 'operator-1' }, d);
    expect(approved).toEqual({ status: 200, body: { registrationId: waiting.registrationId, status: 'sent' } });
    expect(mails).toHaveLength(1);
    expect(mails[0].address).toBe('ada@example.com');
    const reg = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!;
    expect(reg).toMatchObject({ status: 'open', approvedBy: 'operator-1', claimKey: tokenKey('claim', mailedToken()) });
    expect(reg.deliverTo).toBeUndefined();
    expect(JSON.stringify([...doc.rows.values()])).not.toContain('ada@example.com');
    expect((await adminOperation({ op: 'admin-list-registrations' }, d)).body).toEqual({ registrations: [] });

    expect((await claim(accountEvent({ claimToken: mailedToken() }), d)).statusCode).toBe(200);
  });

  it('declining it (D4) sends nothing, forgets the address, takes it off the list, and the visit may not register again', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [waiting] = ((await adminOperation({ op: 'admin-list-registrations' }, d)).body as { registrations: Array<{ registrationId: string; revision: string }> }).registrations;
    // DENY: a stale revision declines nothing.
    expect((await adminOperation({ op: 'admin-reject-registration', registrationId: waiting.registrationId, revision: '00000000-0000-4000-8000-000000000000', actor: 'operator-1' }, d)).status).toBe(409);
    const rejected = await adminOperation({ op: 'admin-reject-registration', registrationId: waiting.registrationId, revision: waiting.revision, actor: 'operator-1' }, d);
    expect(rejected).toEqual({ status: 200, body: { registrationId: waiting.registrationId, status: 'rejected' } });
    expect(mails).toEqual([]);
    const reg = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!;
    expect(reg).toMatchObject({ status: 'rejected', rejectedBy: 'operator-1' });
    expect(reg.deliverTo).toBeUndefined();
    expect(reg[APPROVAL_QUEUE_ATTRIBUTE]).toBeUndefined();
    expect(JSON.stringify([...doc.rows.values()])).not.toContain('ada@example.com');
    expect([...doc.rows.values()].filter((row) => row.kind === 'claim')).toEqual([]);
    expect((await adminOperation({ op: 'admin-list-registrations' }, d)).body).toEqual({ registrations: [] });
    // DENY: a declined registration is neither approved afterwards nor written again by the visit.
    expect((await adminOperation({ op: 'admin-approve-registration', registrationId: waiting.registrationId, revision: waiting.revision, actor: 'operator-1' }, d)).status).toBe(404);
    const again = await register(guestEvent(REGISTRATION), d);
    expect(again.statusCode).toBe(409);
    expect(parse(again)).toMatchObject({ code: 'REGISTRATION_REJECTED' });
    expect(mails).toEqual([]);
  });

  it('an unknown id approves nothing, and a deployment declaring approval none answers neither operation', async () => {
    const doc = tokens();
    await register(guestEvent(REGISTRATION), deps(doc, creators(), 'admin'));
    expect((await adminOperation({ op: 'admin-approve-registration', registrationId: '00000000-0000-4000-8000-000000000000', revision: '00000000-0000-4000-8000-000000000000', actor: 'op' }, deps(doc, creators(), 'admin'))).status).toBe(404);
    expect((await adminOperation({ op: 'admin-list-registrations' }, deps(doc, creators(), 'none'))).status).toBe(404);
    expect(mails).toEqual([]);
  });
});

describe('an approval approves what its operator saw, and sends one link', () => {
  type Listed = { registrationId: string; revision: string; deliverTo: string; fields: { name: string } };
  const listedOf = async (d: ReturnType<typeof deps>): Promise<Listed[]> =>
    ((await adminOperation({ op: 'admin-list-registrations' }, d)).body as { registrations: Listed[] }).registrations;
  const approve = (d: ReturnType<typeof deps>, w: Pick<Listed, 'registrationId' | 'revision'>, actor = 'operator-1') =>
    adminOperation({ op: 'admin-approve-registration', registrationId: w.registrationId, revision: w.revision, actor }, d);
  const claimsIn = (doc: ReturnType<typeof tokens>) => [...doc.rows.values()].filter((row) => row.kind === 'claim');
  const auditLines = () => (console.log as unknown as jest.Mock).mock.calls.map(([line]) => String(line)).filter((line) => line.includes('registration_approved')).map((line) => JSON.parse(line));

  it('a visitor who registers again while it waits changes its revision, and keeps its id', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [first] = await listedOf(d);
    await register(guestEvent({ fields: { name: 'Mallory' }, email: 'mallory@example.com' }), d);
    const [second] = await listedOf(d);
    expect(second.registrationId).toBe(first.registrationId);
    expect(second.revision).not.toBe(first.revision);
    expect(second).toMatchObject({ deliverTo: 'mallory@example.com', fields: { name: 'Mallory' } });
  });

  it('DENY: an approval of a revision the visitor has since replaced is refused, issues no claim and sends nothing', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [seen] = await listedOf(d);
    await register(guestEvent({ fields: { name: 'Mallory' }, email: 'mallory@example.com' }), d);
    const r = await approve(d, seen);
    expect(r).toMatchObject({ status: 409, body: { code: 'REGISTRATION_CHANGED' } });
    expect(mails).toEqual([]);
    expect(claimsIn(doc)).toEqual([]);
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'awaiting-approval', deliverTo: 'mallory@example.com' });
    expect(auditLines()).toEqual([expect.objectContaining({ outcome: 'changed', revision: seen.revision, actor: 'operator-1' })]);
    // The console reads it again and approves what it now shows.
    const [current] = await listedOf(d);
    expect((await approve(d, current)).status).toBe(200);
    expect(mails.map((m) => m.address)).toEqual(['mallory@example.com']);
  });

  it('DENY: an approval naming no revision, or a malformed one, is refused before anything is read', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [seen] = await listedOf(d);
    for (const revision of ['', 'not-a-revision', undefined]) {
      expect(await approve(d, { registrationId: seen.registrationId, revision: revision as string })).toMatchObject({ status: 400, body: { code: 'REGISTRATION_INVALID' } });
    }
    expect(mails).toEqual([]);
  });

  it('DENY: two approvals at once issue one claim and send one email; the other is refused', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [seen] = await listedOf(d);
    // BOTH READ THE WAITING RECORD BEFORE EITHER WRITES, so the conditional update alone decides between them.
    let release!: () => void;
    const bothRead = new Promise<void>((r) => { release = r; });
    let reads = 0;
    const racing = { ...d, doc: { rows: doc.rows, async send(cmd: any) {
      const out = await doc.send(cmd);
      if (cmd.__type === 'Query' || cmd.constructor?.name === 'QueryCommand') { if (++reads === 2) release(); await bothRead; }
      return out;
    } } as ReturnType<typeof tokens> };
    const results = await Promise.all([approve(racing, seen, 'operator-1'), approve(racing, seen, 'operator-2')]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(results.find((r) => r.status === 409)!.body).toMatchObject({ code: 'REGISTRATION_CHANGED' });
    expect(mails).toHaveLength(1);
    expect(claimsIn(doc)).toHaveLength(1);
    const reg = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!;
    expect(reg).toMatchObject({ status: 'open', claimKey: tokenKey('claim', mailedToken()) });
    expect(auditLines().map((l) => l.outcome).sort()).toEqual(['changed', 'sent']);
    expect((await claim(accountEvent({ claimToken: mailedToken() }), d)).statusCode).toBe(200);
  });

  it('DENY: a visitor cannot register over a registration an approval holds, so the link goes where the operator saw', async () => {
    const doc = tokens();
    let midSend: Promise<unknown> | null = null;
    const d = deps(doc, creators(), 'admin');
    const sending = { ...d, mail: async (m: TransactionalMail) => { midSend = register(guestEvent({ fields: { name: 'Mallory' }, email: 'mallory@example.com' }), d); await midSend; return d.mail(m); } };
    await register(guestEvent(REGISTRATION), d);
    const [seen] = await listedOf(d);
    expect((await approve(sending, seen)).status).toBe(200);
    expect(((await midSend) as unknown as { statusCode: number }).statusCode).toBe(409);
    expect(mails.map((m) => m.address)).toEqual(['ada@example.com']);
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'open', fields: { name: 'Ada' } });
  });

  it('a link that could not be emailed revokes its claim, returns the registration to waiting, and a later approval succeeds once', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [seen] = await listedOf(d);
    const unsent = await approve({ ...d, mail: async () => false }, seen);
    expect(unsent).toMatchObject({ status: 503, body: { code: 'CLAIM_EMAIL_UNSENT' } });
    const reg = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!;
    expect(reg).toMatchObject({ status: 'awaiting-approval', deliverTo: 'ada@example.com', revision: seen.revision });
    expect(reg.approvalAttempt).toBeUndefined();
    const [revoked] = claimsIn(doc);
    expect(revoked.consumedAt).toBe(NOW);
    expect(await listedOf(d)).toEqual([expect.objectContaining({ registrationId: seen.registrationId, revision: seen.revision })]);

    expect((await approve(d, seen)).status).toBe(200);
    expect(mails).toHaveLength(1);
    // DENY: approved once; a second approval of the same revision finds nothing waiting and sends nothing.
    expect(await approve(d, seen)).toMatchObject({ status: 404, body: { code: 'REGISTRATION_UNKNOWN' } });
    expect(mails).toHaveLength(1);
    expect(auditLines().map((l) => l.outcome)).toEqual(['unsent', 'sent']);
  });

  it('an approval that stopped before it finished waits again once its hold lapses, and its claim never redeems', async () => {
    const doc = tokens();
    const d = deps(doc, creators(), 'admin');
    await register(guestEvent(REGISTRATION), d);
    const [seen] = await listedOf(d);
    Object.assign(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!, { status: 'approving', approvingUntil: NOW + APPROVING_LEASE_SECONDS, approvalAttempt: 'stopped' });
    // DENY: while the hold is live the record is not listed and cannot be approved.
    expect(await listedOf(d)).toEqual([]);
    expect(await approve(d, seen)).toMatchObject({ status: 404 });
    const later = { ...d, now: () => (NOW + APPROVING_LEASE_SECONDS + 1) * 1000 };
    expect(await listedOf(later)).toHaveLength(1);
    expect((await approve(later, seen)).status).toBe(200);
    expect(mails).toHaveLength(1);
  });
});

// ── THE VISIT'S EVENTS, AND THE GUEST CONVERSATION RETIRED ───────────────────────────────────────

describe('a registration names the visit\'s registered event', () => {
  it('to the visitor classification\'s creator, with the visitor as its person, once the registration is written', async () => {
    const doc = tokens();
    const lambda = creators();
    await register(guestEvent(REGISTRATION), deps(doc, lambda));
    expect(lambda.calls).toEqual([{ to: 'creator-guest', kind: 'registered', classification: 'guest', channelArn: GUEST_CHANNEL, personArn: visitorOf(doc), path: 'registered' }]);
    expect(visitorOf(doc)).toMatch(new RegExp(`/user/${VISITOR_ID}$`));
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'open' });
  });
});

describe('a claim carries a new person\'s visit over, and an existing person\'s not at all', () => {
  async function registered() {
    const doc = tokens();
    await register(guestEvent(REGISTRATION), deps(doc));
    const claimToken = mailedToken();
    return { doc, claimToken };
  }
  /** The claim link made the account, in the customers' pool: `claimAccount` recorded both on the claim. */
  const madeTheAccount = (doc: ReturnType<typeof tokens>, claimToken: string, issuer = 'customers') => { Object.assign(doc.rows.get(tokenKey('claim', claimToken))!, { accountMade: true, accountIssuer: issuer }); };

  it('A NEW PERSON: the record names the visit, the fields go to the profile, then visit-became-person is named, then the visit goes', async () => {
    const { doc, claimToken } = await registered();
    madeTheAccount(doc, claimToken);
    const lambda = creators();
    const order: string[] = [];
    recordVisitFake.mockImplementationOnce(async (personId: string, visit: unknown) => { order.push('record'); visitsRecorded.push({ personId, visit }); return true; });
    const send = lambda.send.bind(lambda);
    lambda.send = async (cmd: any) => { order.push(JSON.parse(new TextDecoder().decode(cmd.input.Payload)).kind); return send(cmd); };
    const r = await claim(accountEvent({ claimToken }, 'ada@example.com'), deps(doc, lambda));
    expect(r.statusCode).toBe(200);
    expect(order).toEqual(['record', 'became-person', 'retire']);
    expect(visitsRecorded).toEqual([{ personId: ACCOUNT_ID, visit: { conversation: GUEST_CHANNEL, visitor: visitorOf(doc), classification: 'customer' } }]);
    expect(lambda.calls[0]).toEqual({ to: 'creator-guest', kind: 'became-person', classification: 'guest', channelArn: GUEST_CHANNEL, personArn: ACCOUNT, path: 'registered' });
    expect(lambda.calls[1]).toEqual({ to: 'creator-guest', kind: 'retire', classification: 'guest', channelArn: GUEST_CHANNEL });
    // WHAT THEY REGISTERED, as their profile's facts, only where it holds none; no address.
    expect(doc.profiles).toEqual([expect.objectContaining({
      Key: { personId: ACCOUNT_ID }, ConditionExpression: 'attribute_not_exists(#facts)',
      ExpressionAttributeValues: expect.objectContaining({ ':facts': { name: 'Ada', company: 'Example Co' } }),
    })]);
    expect(JSON.stringify(doc.profiles)).not.toContain('ada@example.com');
    // THE ANSWER NAMES THE PERSON'S OWN CONVERSATION, which the hand-off opens.
    expect(parse(r)).toMatchObject({ conversationArn: ownConversationArnOf(APP, 'customer', ACCOUNT_ID), type: 'customer-engagement', sourceChannelArn: GUEST_CHANNEL, carriedOver: true });
  });

  it('AN EXISTING PERSON writes nothing and names nothing: the visit goes at once', async () => {
    const { doc, claimToken } = await registered();
    const lambda = creators();
    expect((await claim(accountEvent({ claimToken }, 'ada@example.com'), deps(doc, lambda))).statusCode).toBe(200);
    expect(lambda.calls.map((c) => c.kind)).toEqual(['retire']);
    expect(visitsRecorded).toEqual([]);
    expect(doc.profiles).toEqual([]);
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'claimed' });
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).not.toHaveProperty('claimedBy');
  });

  it('DENY: an account the link made, redeemed by a caller signed in with another address, is an existing person\'s claim', async () => {
    const { doc, claimToken } = await registered();
    madeTheAccount(doc, claimToken);
    const lambda = creators();
    expect((await claim(accountEvent({ claimToken }, 'someone-else@example.com'), deps(doc, lambda))).statusCode).toBe(200);
    expect(lambda.calls.map((c) => c.kind)).toEqual(['retire']);
    expect(visitsRecorded).toEqual([]);
    expect(claimAddressKeyOf('ada@example.com')).not.toBe(claimAddressKeyOf('someone-else@example.com'));
  });

  it('DENY: the same address signed in through another issuer than the one the link made the account in is an existing person\'s claim', async () => {
    const { doc, claimToken } = await registered();
    // THE LINK MADE THE ACCOUNT IN ANOTHER POOL: the caller's account, at the customers' issuer, already existed.
    madeTheAccount(doc, claimToken, 'partners');
    const lambda = creators();
    const r = await claim(accountEvent({ claimToken }, 'ada@example.com'), deps(doc, lambda));
    expect(r.statusCode).toBe(200);
    expect(parse(r).carriedOver).toBe(false);
    expect(lambda.calls.map((c) => c.kind)).toEqual(['retire']);
    expect(visitsRecorded).toEqual([]);
    expect(doc.profiles).toEqual([]);
    // AND A CLAIM THAT RECORDS NO ISSUER IS NEVER A NEW PERSON'S.
    const second = await registered();
    Object.assign(second.doc.rows.get(tokenKey('claim', second.claimToken))!, { accountMade: true });
    expect(parse(await claim(accountEvent({ claimToken: second.claimToken }, 'ada@example.com'), deps(second.doc, creators()))).carriedOver).toBe(false);
  });

  it('DENY: an existing person\'s claim leaves nothing of what the visitor registered, nor their consent, on the registration', async () => {
    const { doc, claimToken } = await registered();
    Object.assign(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!, { phone: '+12065550100', phoneConsent: { routes: ['sms'], version: 'v1', at: 1 } });
    await claim(accountEvent({ claimToken }), deps(doc, creators()));
    const reg = doc.rows.get(registrationKeyOf(GUEST_CHANNEL))!;
    for (const kept of ['fields', 'phone', 'phoneConsent', 'claimedBy']) expect(reg).not.toHaveProperty(kept);
    // NOR THE CLAIM: its redemption names nobody.
    expect(doc.rows.get(tokenKey('claim', claimToken))).not.toHaveProperty('claimedBy');
  });

  it('a record that cannot be written names nothing, gives the claim back and keeps the visit, so the same call carries it over', async () => {
    const { doc, claimToken } = await registered();
    madeTheAccount(doc, claimToken);
    recordFails = true;
    const lambda = creators();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await claim(accountEvent({ claimToken }, 'ada@example.com'), deps(doc, lambda));
    expect(r.statusCode).toBe(503);
    expect(lambda.calls).toEqual([]);
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'open' });
  });

  it('a visitor creator that cannot be found carries nothing over: the claim is given back and the visit kept, so a retry carries it', async () => {
    const { doc, claimToken } = await registered();
    madeTheAccount(doc, claimToken);
    const lambda = creators();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    // THE CREATOR'S PARAMETER COULD NOT BE READ: the visitor classification is declared and no creator resolves for it.
    const r = await claim(accountEvent({ claimToken }, 'ada@example.com'), { ...deps(doc, lambda), guestCreator: '' });
    expect(r.statusCode).toBe(503);
    expect(lambda.calls).toEqual([]);
    expect(doc.rows.get(tokenKey('claim', claimToken))).not.toHaveProperty('consumedAt');
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'open' });
    // THE RETRY, with the creator found, carries the visit over on the same claim.
    const again = await claim(accountEvent({ claimToken }, 'ada@example.com'), deps(doc, lambda));
    expect(parse(again).carriedOver).toBe(true);
  });

  it('a hand-off with no answer is logged, gives the claim back and keeps the visit', async () => {
    const { doc, claimToken } = await registered();
    madeTheAccount(doc, claimToken);
    const lambda = creators({ ok: false, code: 'NOT_NAMED' });
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const r = await claim(accountEvent({ claimToken }, 'ada@example.com'), deps(doc, lambda));
    expect(r.statusCode).toBe(503);
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person']);
    expect(doc.rows.get(registrationKeyOf(GUEST_CHANNEL))).toMatchObject({ status: 'open' });
  });
});

describe('a bind carries the visit over as a new person (path A)', () => {
  const CONFIG = { issuerId: 'guest', classification: 'guest', tokensTableParameter: '/p' } as unknown as GuestConfig;
  const bind = (lambda: ReturnType<typeof creators>, classification = 'customer', replay = false) => continueBoundVisit(
    { personArn: VISITOR, guestChannelArn: GUEST_CHANNEL, classification, replay },
    { config: CONFIG, lambda, guestCreator: 'creator-guest', appInstanceArn: APP, recordVisit: recordVisitFake as never, now: () => NOW * 1000 },
  );

  it('records the visit, names visit-became-person with the path signed-up, retires the visit, and answers with the person\'s own conversation', async () => {
    const lambda = creators();
    expect(await bind(lambda)).toEqual({ ok: true, conversationArn: ownConversationArnOf(APP, 'customer', VISITOR_ID), handedOff: true });
    expect(visitsRecorded).toEqual([{ personId: VISITOR_ID, visit: { conversation: GUEST_CHANNEL, visitor: VISITOR, classification: 'customer' } }]);
    expect(lambda.calls).toEqual([
      { to: 'creator-guest', kind: 'became-person', classification: 'guest', channelArn: GUEST_CHANNEL, personArn: VISITOR, path: 'signed-up' },
      { to: 'creator-guest', kind: 'retire', classification: 'guest', channelArn: GUEST_CHANNEL },
    ]);
  });

  it('at a classification with no person\'s own conversation, the visit carries over all the same and the answer names none', async () => {
    const lambda = creators();
    const r = await bind(lambda, 'basic');
    expect(r).toEqual({ ok: true, handedOff: true });
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person', 'retire']);
  });

  it('a retried bind after its visit was carried over finds the visit gone, deletes nothing, and names the conversation the hand-off opened', async () => {
    const lambda = creators({ ok: false, code: 'NOT_A_VISIT' });
    expect(await bind(lambda, 'customer', true)).toEqual({ ok: true, conversationArn: ownConversationArnOf(APP, 'customer', VISITOR_ID), handedOff: false });
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person']);
  });

  it('a retried bind whose first call did not carry the visit over carries it over now', async () => {
    const lambda = creators();
    expect(await bind(lambda, 'customer', true)).toMatchObject({ ok: true, handedOff: true });
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person', 'retire']);
  });

  it('a record that cannot be written names nothing and keeps the visit, so the exchange asks for the same call again', async () => {
    recordFails = true;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const lambda = creators();
    expect(await bind(lambda)).toMatchObject({ ok: false });
    expect(lambda.calls).toEqual([]);
  });

  it('a visit no workflow takes is settled: the visit goes, and no conversation is named', async () => {
    const lambda = creators({ ok: true, ran: false });
    expect(await bind(lambda)).toEqual({ ok: true, handedOff: false });
    expect(lambda.calls.map((c) => c.kind)).toEqual(['became-person', 'retire']);
  });

  it('DENY: never at the visitor\'s own classification: nothing is written or named', async () => {
    const lambda = creators();
    expect(await bind(lambda, 'guest')).toMatchObject({ ok: false });
    expect(visitsRecorded).toEqual([]);
    expect(lambda.calls).toEqual([]);
  });
});

// ── THE GUEST CREATOR'S HALF ─────────────────────────────────────────────────────────────────────

const ADMIN = `${APP}/user/ae-admin`;
const ADMIN_PARAM = '/agent-echelon/app-instance-admin-arn';
const VISIT_CHANNEL = `${APP}/channel/conv-guest-visitor-1800000000000-abcdef012345`;

type Creator = (req: unknown) => Promise<{ ok: boolean; code?: string; ran?: boolean }>;
function creatorAt(classification: string): Creator {
  process.env.APP_INSTANCE_ARN = APP;
  process.env.SSM_ROOT = '/agent-echelon';
  process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContextTest';
  process.env.CREATOR_BEARER_ARN_PARAM = ADMIN_PARAM;
  process.env.CREATOR_CLASSIFICATION = classification;
  let handler: Creator | undefined;
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    handler = require('../lambda/src/create-conversation-at-classification').handler;
  });
  return handler!;
}
const sent = (type: string) => mockMessagingSend.mock.calls.map(([c]) => c).filter((c) => c.__type === type);

describe('the guest creator names a visit\'s events and retires a visit of its own classification only', () => {
  const STARTED = new Date(NOW * 1000);
  beforeEach(() => {
    mockSsmSend.mockReset().mockImplementation(async (cmd: { input: { Name: string } }) => {
      if (cmd.input.Name === ADMIN_PARAM) return { Parameter: { Value: ADMIN } };
      throw Object.assign(new Error('none'), { name: 'ParameterNotFound' });
    });
    mockMessagingSend.mockReset().mockImplementation(async (cmd: { __type: string }) => {
      if (cmd.__type === 'ListTags') return { Tags: [{ Key: 'classification', Value: 'guest' }] };
      if (cmd.__type === 'DescribeChannel') return { Channel: { CreatedTimestamp: STARTED } };
      if (cmd.__type === 'ListMessages') return { ChannelMessages: [{ MessageId: 'm1' }, { MessageId: 'm2' }, { MessageId: 'm3' }] };
      return {};
    });
    mockNameEvent.mockReset().mockResolvedValue({ ran: true });
  });

  it('names visit-became-person to its own router, synchronously, with when the visit started and how many messages it holds', async () => {
    const r = await creatorAt('guest')({ kind: 'became-person', classification: 'guest', channelArn: VISIT_CHANNEL, personArn: `${APP}/user/${ACCOUNT_ID}`, path: 'registered' });
    expect(r).toEqual({ ok: true, ran: true });
    expect(mockNameEvent).toHaveBeenCalledWith('guest', {
      event: 'visit-became-person', channelArn: VISIT_CHANNEL, personArn: `${APP}/user/${ACCOUNT_ID}`, path: 'registered', visitStartedAt: STARTED.toISOString(), messages: 3,
    });
    // READ AS THE SERVICE ADMIN.
    expect(sent('ListMessages')[0].input).toMatchObject({ ChannelArn: VISIT_CHANNEL, ChimeBearer: ADMIN });
  });

  it('names registered the same way, and counts the messages only up to its bound', async () => {
    mockMessagingSend.mockImplementation(async (cmd: { __type: string }) => {
      if (cmd.__type === 'ListTags') return { Tags: [{ Key: 'classification', Value: 'guest' }] };
      if (cmd.__type === 'ListMessages') return { ChannelMessages: Array.from({ length: 50 }, (_, n) => ({ MessageId: `m${n}` })), NextToken: 'more' };
      return {};
    });
    expect(await creatorAt('guest')({ kind: 'registered', classification: 'guest', channelArn: VISIT_CHANNEL, personArn: VISITOR, path: 'registered' })).toEqual({ ok: true, ran: true });
    const [, named] = mockNameEvent.mock.calls[0];
    expect(named).toMatchObject({ event: 'registered', personArn: VISITOR, messages: MAX_VISIT_MESSAGES_COUNTED });
    expect(named.visitStartedAt).toBeUndefined();
    expect(sent('ListMessages')).toHaveLength(MAX_VISIT_MESSAGES_COUNTED / 50);
  });

  it('retires the visit as the service admin', async () => {
    expect(await creatorAt('guest')({ kind: 'retire', classification: 'guest', channelArn: VISIT_CHANNEL })).toEqual({ ok: true });
    expect(sent('DeleteChannel')).toEqual([{ __type: 'DeleteChannel', input: { ChannelArn: VISIT_CHANNEL, ChimeBearer: ADMIN } }]);
  });

  it('DENY: visit-became-person on a conversation that is not a visit of its classification is refused, and nothing is named', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockMessagingSend.mockImplementation(async (cmd: { __type: string }) => (cmd.__type === 'ListTags' ? { Tags: [{ Key: 'classification', Value: 'customer' }] } : {}));
    const person = `${APP}/user/${ACCOUNT_ID}`;
    expect(await creatorAt('guest')({ kind: 'became-person', classification: 'guest', channelArn: VISIT_CHANNEL, personArn: person, path: 'registered' })).toMatchObject({ ok: false, code: 'NOT_A_VISIT' });
    // A conversation outside the visitor's id space, whatever its tags.
    mockMessagingSend.mockImplementation(async (cmd: { __type: string }) => (cmd.__type === 'ListTags' ? { Tags: [{ Key: 'classification', Value: 'guest' }] } : {}));
    expect(await creatorAt('guest')({ kind: 'became-person', classification: 'guest', channelArn: `${APP}/channel/pat-customer-x`, personArn: person, path: 'registered' })).toMatchObject({ ok: false, code: 'NOT_A_VISIT' });
    expect(mockNameEvent).not.toHaveBeenCalled();
  });

  it('DENY: a person that is not an AppInstanceUser of this instance, a path outside the two, and another instance\'s channel are refused', async () => {
    const base = { kind: 'became-person', classification: 'guest', channelArn: VISIT_CHANNEL, personArn: `${APP}/user/${ACCOUNT_ID}`, path: 'signed-up' };
    expect(await creatorAt('guest')({ ...base, personArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/user/x' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await creatorAt('guest')({ ...base, path: 'admin' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(await creatorAt('guest')({ ...base, channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/x' })).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(mockNameEvent).not.toHaveBeenCalled();
  });

  it('DENY: a members classification\'s creator names no visit\'s event and retires none', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await creatorAt('basic')({ kind: 'became-person', classification: 'basic', channelArn: VISIT_CHANNEL, personArn: VISITOR, path: 'signed-up' })).toMatchObject({ ok: false, code: 'CLASSIFICATION_MISMATCH' });
    expect(await creatorAt('basic')({ kind: 'retire', classification: 'basic', channelArn: VISIT_CHANNEL })).toMatchObject({ ok: false, code: 'CLASSIFICATION_MISMATCH' });
    expect(sent('DeleteChannel')).toEqual([]);
    expect(mockNameEvent).not.toHaveBeenCalled();
  });

  it('a router that runs nothing is answered as such, never a thrown carry-over', async () => {
    mockNameEvent.mockResolvedValue({ ran: false, reason: 'no workflow' });
    expect(await creatorAt('guest')({ kind: 'became-person', classification: 'guest', channelArn: VISIT_CHANNEL, personArn: VISITOR, path: 'signed-up' })).toEqual({ ok: true, ran: false });
  });
});

// ── THE DECLARATION ──────────────────────────────────────────────────────────────────────────────

describe('approval is declared on the guest issuer', () => {
  const guest = (registration?: unknown) => ({ id: 'guest', kind: 'guest', clearance: { fixed: ['guest'], classifications: ['guest'] }, ...(registration !== undefined ? { guest: { registration } } : {}) });
  const self = { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true }, admin: true };
  const check = (entry: unknown, capabilities: string[] = ['admin']) => issuerErrors([self, entry], defaultProfileRegistry as never, { capabilities });

  it('defaults to none, and admin and none are the two it knows', () => {
    expect(guestSettingsOf(guest() as never).registrationApproval).toBe('none');
    expect(guestSettingsOf(guest({ approval: 'admin' }) as never).registrationApproval).toBe('admin');
    expect(check(guest({ approval: 'admin' })).filter((e) => e.includes('registration'))).toEqual([]);
    expect(check(guest({ approval: 'manual' })).join('\n')).toContain('guest.registration.approval is "none" or "admin"');
    expect(check(guest({ approval: 'none', bypass: true })).join('\n')).toContain('guest.registration.bypass is not a registration setting');
  });

  it('a phone country is an ISO 3166 alpha-2 code, and absent by default', () => {
    expect(guestSettingsOf(guest() as never).registrationPhoneCountry).toBeUndefined();
    expect(guestSettingsOf(guest({ phoneCountry: 'US' }) as never).registrationPhoneCountry).toBe('US');
    expect(check(guest({ phoneCountry: 'GB' })).filter((e) => e.includes('registration'))).toEqual([]);
    for (const bad of ['us', 'USA', 1]) {
      expect(check(guest({ phoneCountry: bad })).join('\n')).toContain('guest.registration.phoneCountry is an ISO 3166 alpha-2 country code');
    }
  });

  it('admin approval needs the admin capability, which serves the operator\'s action', () => {
    expect(check(guest({ approval: 'admin' }), []).join('\n')).toContain('needs the admin capability');
    expect(check(guest({ approval: 'none' }), []).filter((e) => e.includes('registration'))).toEqual([]);
  });
});
