/**
 * PATH A: A BIND CARRIES THE VISIT TO A NEW PERSON (B6, PLAN §16.5 P-11, DESIGN-PROCESSES section 14.2).
 *
 * A bind makes the visitor's AppInstanceUser the account, which is vended at the account's own classification and never
 * the visitor's, so the visitor's conversation is out of its reach. The person's record names the visit, the visitor
 * classification's creator names `visit-became-person`, whose workflow hands the onboarding off into the person's own
 * conversation, and the visitor's conversation goes (`the-visit-carries-over-with-nothing-to-click.test.ts`).
 *
 * Here: where a bind lands (`bindTargetOf`); a retried bind recognized against in-memory `Tokens` (`boundVisitOf`), and
 * nothing else; and no creator opening a conversation for a bind or a claim of its own: those requests are refused. The
 * exchange's wiring is `the-exchange-continues-a-bound-visit.test.ts`.
 */
const mockMessagingSend = jest.fn();
const mockSsmSend = jest.fn();
const mockDdbSend = jest.fn();

jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: jest.fn().mockImplementation(() => ({ send: mockMessagingSend })),
  CreateChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'CreateChannel', input: a })),
  PutChannelExpirationSettingsCommand: jest.fn().mockImplementation((a) => ({ __type: 'PutChannelExpiration', input: a })),
  TagResourceCommand: jest.fn().mockImplementation((a) => ({ __type: 'TagResource', input: a })),
  CreateChannelMembershipCommand: jest.fn().mockImplementation((a) => ({ __type: 'CreateMembership', input: a })),
  CreateChannelModeratorCommand: jest.fn().mockImplementation((a) => ({ __type: 'CreateModerator', input: a })),
  DeleteChannelMembershipCommand: jest.fn().mockImplementation((a) => ({ __type: 'DeleteMembership', input: a })),
  DeleteChannelModeratorCommand: jest.fn().mockImplementation((a) => ({ __type: 'DeleteModerator', input: a })),
  AssociateChannelFlowCommand: jest.fn().mockImplementation((a) => ({ __type: 'AssociateFlow', input: a })),
  UpdateChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'UpdateChannel', input: a })),
  DescribeChannelCommand: jest.fn().mockImplementation((a) => ({ __type: 'DescribeChannel', input: a })),
  DescribeChannelMembershipCommand: jest.fn().mockImplementation((a) => ({ __type: 'DescribeMembership', input: a })),
  ListChannelMembershipsCommand: jest.fn().mockImplementation((a) => ({ __type: 'ListMemberships', input: a })),
  SendChannelMessageCommand: jest.fn().mockImplementation((a) => ({ __type: 'SendMessage', input: a })),
  ListTagsForResourceCommand: jest.fn().mockImplementation((a) => ({ __type: 'ListTags', input: a })),
  ChannelMessageType: { STANDARD: 'STANDARD' },
  ChannelMessagePersistenceType: { PERSISTENT: 'PERSISTENT' },
}), { virtual: true });
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
  GetParameterCommand: jest.fn().mockImplementation((a) => ({ __type: 'GetParam', input: a })),
}), { virtual: true });
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }), { virtual: true });
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
  GetCommand: jest.fn().mockImplementation((a) => ({ __type: 'Get', input: a })),
  UpdateCommand: jest.fn().mockImplementation((a) => ({ __type: 'Update', input: a })),
  PutCommand: jest.fn().mockImplementation((a) => ({ __type: 'Put', input: a })),
  TransactWriteCommand: jest.fn().mockImplementation((a) => ({ __type: 'Transact', input: a })),
}), { virtual: true });

import { bindTargetOf, GUEST_VISITOR_TYPE } from '../lib/config/conversation-types';
import { bindSecretHashOf, boundVisitOf, dropRefusedVisit } from '../lambda/src/lib/guest-bind';
import { familyKey, type GuestConfig } from '../lambda/src/guest-session';
import { tokenKey, tokenRecordOf } from '../lambda/src/lib/tokens';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const VISITOR_ID = '0190c0de-0000-7000-8000-000000000001';
const VISITOR = `${APP}/user/${VISITOR_ID}`;
const GUEST_CHANNEL = `${APP}/channel/guest-1`;
const NOW = 1_800_000_000;
const CONFIG = { issuerId: 'guest', classification: 'guest', tokensTableParameter: '/p' } as unknown as GuestConfig;

describe('where a bound visit lands', () => {
  it('in the person\'s own conversation at their classification, where it declares one', () => {
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'customer')).toEqual({ typeKey: 'customer-engagement', classification: 'customer' });
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'basic')).toEqual({ typeKey: undefined, classification: 'basic' });
  });

  it('never at the visitor\'s own classification, and nowhere from a type that declares no bind', () => {
    expect(bindTargetOf(GUEST_VISITOR_TYPE, 'guest')).toBeNull();
    expect(bindTargetOf('general', 'basic')).toBeNull();
    expect(bindTargetOf('customer-engagement', 'customer')).toBeNull();
  });
});

// ── A RETRIED BIND ───────────────────────────────────────────────────────────────────────────────

function tokens(rows: Record<string, Record<string, unknown>> = {}) {
  const table = new Map(Object.entries(rows));
  return { table, async send(cmd: any) { if (cmd.__type === 'Get') return { Item: table.get(cmd.input.Key.pk) }; throw new Error(cmd.__type); } };
}

describe('a retried bind is recognized, and nothing else is', () => {
  const refresh = (over: Record<string, unknown> = {}) => ({
    ...tokenRecordOf('guest-refresh', 'refresh-1', { channelArn: GUEST_CHANNEL, personArn: VISITOR, issuer: 'guest', expiresAt: NOW + 600 }),
    familyId: 'fam-1', subject: 'g-sub', consumedAt: NOW, ...over,
  });
  const family = (over: Record<string, unknown> = {}) => ({
    ...tokenRecordOf('guest-family', 'fam-1', { channelArn: GUEST_CHANNEL, personArn: VISITOR, issuer: 'guest', expiresAt: NOW + 3600 }),
    status: 'revoked', revokedBy: 'bind', ...over,
  });
  /** The widget's hand-off of that credential, spent by the bind. */
  const handOff = (over: Record<string, unknown> = {}) => ({
    ...tokenRecordOf('guest-bind', 'nonce-1', { channelArn: GUEST_CHANNEL, personArn: VISITOR, issuer: 'guest', expiresAt: NOW + 600 }),
    refreshPk: tokenKey('guest-refresh', 'refresh-1'), secretHash: bindSecretHashOf('secret-1'), consumedAt: NOW, ...over,
  });
  const visit = (r = refresh(), f = family(), h = handOff()) => tokens({ [tokenKey('guest-refresh', 'refresh-1')]: r, [familyKey('fam-1')]: f, [tokenKey('guest-bind', 'nonce-1')]: h });
  const replay = (doc: ReturnType<typeof tokens>, personId = VISITOR_ID, nonce = 'nonce-1', secret = 'secret-1') =>
    boundVisitOf({ personId, request: { nonce, secret } }, { config: CONFIG, doc, tokensTable: 'tokens' });

  it('the visit\'s hand-off, spent by a bind, presented again with its secret by the AppInstanceUser it was bound to', async () => {
    expect(await replay(visit())).toBe(GUEST_CHANNEL);
  });

  it.each([
    ['another person', () => replay(visit(), '0190c0de-0000-7000-8000-0000000000ff')],
    ['an unknown hand-off', () => replay(visit(), VISITOR_ID, 'nope')],
    ['the hand-off without its secret (a forwarded link)', () => replay(visit(), VISITOR_ID, 'nonce-1', 'a-guess')],
    ['a hand-off never spent', () => replay(visit(refresh(), family(), handOff({ consumedAt: undefined })))],
    ['a credential never spent', () => replay(visit(refresh({ consumedAt: undefined })))],
    ['a family that is still live', () => replay(visit(refresh(), family({ status: 'active', revokedBy: undefined })))],
    ['a family revoked by a refresh replay, not a bind', () => replay(visit(refresh(), family({ revokedBy: 'replay' })))],
  ])('not %s', async (_why, run) => {
    expect(await run()).toBeNull();
  });
});

// ── A REFUSED BIND DROPS ONLY A LIVE VISIT ───────────────────────────────────────────────────────

describe('a refused bind drops the visit of a live, unused hand-off and of no other', () => {
  const handOff = (over: Record<string, unknown> = {}) => ({
    ...tokenRecordOf('guest-bind', 'nonce-1', { channelArn: GUEST_CHANNEL, personArn: VISITOR, issuer: 'guest', expiresAt: NOW + 600 }),
    refreshPk: tokenKey('guest-refresh', 'refresh-1'), secretHash: bindSecretHashOf('secret-1'), ...over,
  });
  const drop = (h: Record<string, unknown>) => {
    const retire = jest.fn(async () => ({ Payload: Buffer.from(JSON.stringify({ ok: true })) }));
    const run = dropRefusedVisit({ nonce: 'nonce-1', secret: 'secret-1' }, {
      config: CONFIG, doc: tokens({ [tokenKey('guest-bind', 'nonce-1')]: h }) as never, tokensTable: 'tokens',
      lambda: { send: retire } as never, guestCreator: 'creator', now: () => NOW * 1000,
    });
    return { run, retire };
  };

  it('a live hand-off no bind has spent drops its visit', async () => {
    const { run, retire } = drop(handOff());
    await run;
    expect(retire).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['one a new person already bound, whose carry-over retries', handOff({ consumedAt: NOW - 5 })],
    ['one that has expired', handOff({ expiresAt: NOW - 1 })],
  ])('never %s', async (_why, h) => {
    // Refused by the check, never by a read that failed.
    const failed = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const { run, retire } = drop(h);
    expect(await run).toBe(false);
    expect(retire).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    failed.mockRestore();
  });
});

// ── NO CREATOR OPENS A CONVERSATION FOR A BIND OR A CLAIM ────────────────────────────────────────

const BOT = `${APP}/bot/standard`;
const ADMIN = `${APP}/user/ae-admin`;
const ADMIN_PARAM = '/agent-echelon/app-instance-admin-arn';
const FLOW_PARAM = '/agent-echelon/channel-flow-arn';
const FLOW = `${APP}/channel-flow/f`;

type Creator = (req: unknown) => Promise<{ ok: boolean; code?: string; channelArn?: string }>;
function creatorAt(classification: string): Creator {
  process.env.APP_INSTANCE_ARN = APP;
  process.env.SSM_ROOT = '/agent-echelon';
  process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContextTest';
  process.env.CHANNEL_FLOW_ARN_PARAM = FLOW_PARAM;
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

describe('no creator opens a conversation of its own for a bind or a claim', () => {
  beforeEach(() => {
    mockSsmSend.mockReset().mockImplementation(async (cmd: { input: { Name: string } }) => {
      if (cmd.input.Name === ADMIN_PARAM) return { Parameter: { Value: ADMIN } };
      if (cmd.input.Name === FLOW_PARAM) return { Parameter: { Value: FLOW } };
      return { Parameter: { Value: BOT } };
    });
    mockDdbSend.mockReset().mockResolvedValue({});
    mockMessagingSend.mockReset().mockResolvedValue({});
  });

  it.each(['bind', 'upgrade', 'assess'])('DENY: a %s request is refused by any creator, and nothing is created', async (kind) => {
    for (const c of ['standard', 'customer', 'guest']) {
      expect(await creatorAt(c)({ kind, classification: c, userArn: VISITOR, sourceChannelArn: GUEST_CHANNEL, sourcePersonArn: VISITOR, channelArn: GUEST_CHANNEL })).toMatchObject({ ok: false });
    }
    expect(sent('CreateChannel')).toEqual([]);
  });
});
