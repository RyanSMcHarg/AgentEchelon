import { asPerson, edgeContext } from './helpers/edge-context';
/**
 * conversation-management handler (SPEC-CONVERSATION-ARCHIVE-AND-MEMBERSHIP.md).
 *
 * Pins the authorization + ordering + guards without real AWS: virtual SDK command
 * mocks (the repo's image-gen-output style), a fake Chime/SSM/DDB client. Covers:
 *  - archive rejects a non-moderator (403);
 *  - archive order: system message BEFORE the archived tag, then drop moderators;
 *  - remove-member refuses the assistant bot server-side (before any delete);
 *  - remove-member / leave delete the right membership and are idempotent, and a meeting conversation's removal removes the
 *    person from its transcript conversation too (DESIGN-ASSISTANT-MEETINGS C.9.1);
 *  - archiving a meeting conversation archives its transcript conversation through the same sequence, first.
 */

const mockChimeSend = jest.fn();
const mockSsmSend = jest.fn();
const mockDdbSend = jest.fn();

jest.mock(
  '@aws-sdk/client-chime-sdk-messaging',
  () => ({
    ChimeSDKMessagingClient: jest.fn().mockImplementation(() => ({ send: mockChimeSend })),
    ListChannelModeratorsCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'ListModerators', input })),
    DeleteChannelModeratorCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'DeleteModerator', input })),
    DeleteChannelMembershipCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'DeleteMembership', input })),
    SendChannelMessageCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'SendMessage', input })),
    TagResourceCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'Tag', input })),
    DescribeChannelCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'Describe', input })),
    // The caller's own membership, looked up as them before archive or remove acts for them (`lib/conversation-access.ts`).
    DescribeChannelMembershipCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'DescribeMembership', input })),
    UpdateChannelCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'UpdateChannel', input })),
    ListTagsForResourceCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'ListTags', input })),
    ChannelMessageType: { STANDARD: 'STANDARD' },
    ChannelMessagePersistenceType: { PERSISTENT: 'PERSISTENT' },
  }),
  { virtual: true },
);
jest.mock(
  '@aws-sdk/client-ssm',
  () => ({
    SSMClient: jest.fn().mockImplementation(() => ({ send: mockSsmSend })),
    GetParameterCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'GetParam', input })),
  }),
  { virtual: true },
);
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }), { virtual: true });
jest.mock(
  '@aws-sdk/lib-dynamodb',
  () => ({
    DynamoDBDocumentClient: { from: jest.fn(() => ({ send: mockDdbSend })) },
    PutCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'Put', input })),
  }),
  { virtual: true },
);

// THE NOTICE IS THE ASSISTANT SPEAKING (Phase 1c): its session is a client whose sends are marked, so a
// test can tell a post on the assistant's speak session from one on this function's own role.
const mockSpeakAs = jest.fn();
const mockCopy: { value: Record<string, string> | undefined } = { value: undefined };
/** Every profile name the notice's copy was read from. */
const mockCopyReadFor: string[] = [];
// THE NOTICE IS NAMED TO THE ROUTER (`say-through-router.ts`), which says it as the room's assistant from that
// assistant's own templates (here, the ones `npm run migrate-legacy-copy` would write from `mockCopy`). Emulated here with the real line builder, so the order and the words are still checked, and
// marked so a test can tell the router's post from one on this function's own role.
// AN ARCHIVED ROOM'S DEADLINES (ADR-061 decision 1) are cancelled by the router of its classification; recorded
// here so a test can check the archive asked for it.
const mockCancelDeadlines = jest.fn();
// A CONVERSATION'S SERVER-SIDE ROW, by channel: a meeting conversation's names its transcript conversation.
const mockRows: Record<string, Record<string, unknown>> = {};
jest.mock('../lambda/src/lib/channel-context-client', () => ({
  ...jest.requireActual('../lambda/src/lib/channel-context-client'),
  readChannelContext: async (arn: string) => mockRows[arn] ?? null,
}));
jest.mock('../lambda/src/lib/say-through-router', () => ({
  cancelDeadlinesThroughRouter: async (classification: string, cancel: { channelArn: string; invitationId?: string }) => {
    mockCancelDeadlines(classification, cancel);
    return true;
  },
  sayThroughRouter: async (classification: string, notice: { kind: string; botArn: string; vars?: Record<string, string> }) => {
    mockSpeakAs({ classification, ...notice });
    const { noticeLine } = jest.requireActual('../lambda/src/lib/assistant-notice');
    mockChimeSend({ _cmd: 'SendMessage', viaRouter: true, input: { ChimeBearer: notice.botArn, Content: noticeLine(mockCopy.value ? jest.requireActual('./helpers/own-templates').ownWords(mockCopy.value) : undefined, notice.kind, notice.vars ?? {}) } });
    return { posted: true };
  },
}));
jest.mock('../lambda/src/lib/active-profile', () => ({
  resolveActiveProfile: async (name: string) => { mockCopyReadFor.push(name); return { copy: mockCopy.value }; },
}));
// The room's primary (§3.8), and the archiver's identity record for the name the room shows.
const mockPrimary = jest.fn();
jest.mock('../lambda/src/lib/conversation-primary', () => ({
  primaryAssistantOf: (...args: unknown[]) => mockPrimary(...args),
  // No tag memo here: every request reads the tags it asks for.
  memoizedTagReader: (client: unknown) => client,
  tagMemoHolds: () => false,
}));
const mockIdentitySend = jest.fn();
jest.mock('@aws-sdk/client-chime-sdk-identity', () => ({
  ChimeSDKIdentityClient: jest.fn().mockImplementation(() => ({ send: mockIdentitySend })),
  DescribeAppInstanceUserCommand: jest.fn().mockImplementation((input) => ({ _cmd: 'DescribeUser', input })),
}), { virtual: true });

const APP = 'arn:aws:chime:us-east-1:123456789012:app-instance/abc';
const BOT = 'arn:aws:chime:us-east-1:123456789012:app-instance/abc/bot/assistant-premium';
const ADMIN_ARN = `${APP}/user/service-admin`;
process.env.APP_INSTANCE_ARN = APP;
process.env.ADMIN_ARN_PARAM = '/agent-echelon/app-instance-admin-arn';
process.env.AUDIT_TABLE = 'conv-actions';
process.env.ALLOWED_ORIGIN = 'https://app.example';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../lambda/src/conversation-management');

const CALLER_SUB = 'user-1';
const callerArn = `${APP}/user/${CALLER_SUB}`;
const CHANNEL = `${APP}/channel/conv-123`;

function event(resource: string, body: Record<string, unknown>) {
  return {
    resource,
    requestContext: { authorizer: edgeContext({ claims: { sub: CALLER_SUB, email: 'u@example.com', 'cognito:groups': 'premium' } }) },
    body: JSON.stringify(body),
    headers: { origin: 'https://app.example' },
  } as never;
}

/** Configure the fake Chime client; `moderators` drives the ListChannelModerators reply. */
function primeChime(moderators: string[], overrides: Partial<Record<string, unknown>> = {}) {
  mockChimeSend.mockImplementation((cmd: { _cmd: string }) => {
    if (cmd._cmd in overrides) return overrides[cmd._cmd] as Promise<unknown>;
    switch (cmd._cmd) {
      case 'ListModerators':
        return Promise.resolve({ ChannelModerators: moderators.map((a) => ({ Moderator: { Arn: a, Name: a.endsWith('/user/user-1') ? 'Riley Chen' : '' } })) });
      case 'ListTags':
        return Promise.resolve({ Tags: [{ Key: 'classification', Value: 'premium' }] });
      case 'Describe':
        return Promise.resolve({ Channel: { Name: 'Chat', Mode: 'RESTRICTED', Metadata: '{"modelTier":"premium"}' } });
      default:
        return Promise.resolve({});
    }
  });
}

const sent = (name: string) => mockChimeSend.mock.calls.filter((c) => c[0]._cmd === name);
const firstIndexOf = (name: string) => mockChimeSend.mock.calls.findIndex((c) => c[0]._cmd === name);

beforeEach(() => {
  mockChimeSend.mockReset();
  mockSsmSend.mockReset();
  mockDdbSend.mockReset();
  mockSpeakAs.mockReset();
  mockCancelDeadlines.mockReset();
  mockCopy.value = undefined;
  mockCopyReadFor.length = 0;
  mockPrimary.mockReset();
  mockPrimary.mockResolvedValue({ assistant: 'advisor', botArn: BOT, classification: 'premium', source: 'tag' });
  mockIdentitySend.mockReset();
  mockIdentitySend.mockResolvedValue({ AppInstanceUser: { Name: 'Riley Chen' } });
  mockSsmSend.mockResolvedValue({ Parameter: { Value: ADMIN_ARN } });
  mockDdbSend.mockResolvedValue({});
  for (const k of Object.keys(mockRows)) delete mockRows[k];
});

describe('archive', () => {
  it('rejects a non-moderator (403) and sets no tag', async () => {
    primeChime([]); // caller is not among the moderators
    const res = await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(res.statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
    expect(sent('DeleteModerator')).toHaveLength(0);
  });

  it('archives in order: the notice BEFORE the tag, then drops moderators', async () => {
    primeChime([callerArn, `${APP}/user/other-mod`, BOT]);
    const res = await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(res.statusCode).toBe(200);
    // notice posted, then the archived tag, then moderators removed.
    expect(firstIndexOf('SendMessage')).toBeGreaterThanOrEqual(0);
    expect(firstIndexOf('SendMessage')).toBeLessThan(firstIndexOf('Tag'));
    expect(sent('Tag')[0][0].input.Tags).toEqual([{ Key: 'archived', Value: 'true' }]);
    // one DeleteModerator per moderator (caller, other, the assistant).
    expect(sent('DeleteModerator')).toHaveLength(3);
    // metadata display-mirror written.
    expect(sent('UpdateChannel')[0][0].input.Metadata).toContain('"archived":true');
    // audit row written.
    expect(mockDdbSend).toHaveBeenCalled();
    // the router of the room's classification is asked to cancel every deadline the room carried.
    expect(mockCancelDeadlines).toHaveBeenCalledWith('premium', { channelArn: CHANNEL });
  });
});

describe('the archive notice is the conversation assistant speaking', () => {
  it("is named to the router as the ROOM'S PRIMARY, never posted by this function or the service admin", async () => {
    primeChime([callerArn]);
    await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(mockPrimary.mock.calls[0][0]).toBe(CHANNEL);
    expect(mockSpeakAs).toHaveBeenCalledWith(expect.objectContaining({ classification: 'premium', kind: 'conversationArchived', botArn: BOT }));
    const posts = sent('SendMessage').map((c) => c[0]);
    expect(posts).toHaveLength(1);
    expect(posts[0].viaRouter).toBe(true);
    expect(posts[0].input.ChimeBearer).toBe(BOT);
  });

  it('names the archiver by their identity record, the name the room shows, never by email', async () => {
    primeChime([callerArn]);
    await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(mockIdentitySend.mock.calls[0][0].input).toEqual({ AppInstanceUserArn: callerArn });
    const content = sent('SendMessage')[0][0].input.Content as string;
    expect(content).toMatch(/^Conversation archived by Riley Chen on \d{4}-\d{2}-\d{2}\. It is now read-only\.$/);
    expect(content).not.toContain('u@example.com');
  });

  it("uses the assistant's configured words when it has them", async () => {
    mockCopy.value = { conversationArchived: 'Archivado por {who} el {date}. Solo lectura.' };
    primeChime([callerArn]);
    await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(sent('SendMessage')[0][0].input.Content).toMatch(/^Archivado por Riley Chen el \d{4}-\d{2}-\d{2}\. Solo lectura\.$/);
  });

  it("names the bot of the assistant the room's primary record names, whose copy the router reads", async () => {
    const OPS_BOT = BOT.replace(/[^/]+$/, 'ops-bot');
    mockPrimary.mockResolvedValue({ assistant: 'ops-premium', botArn: OPS_BOT, classification: 'premium', source: 'tag' });
    primeChime([callerArn]);
    await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(mockSpeakAs).toHaveBeenCalledWith(expect.objectContaining({ botArn: OPS_BOT }));
    expect(sent('SendMessage')).toHaveLength(1);
  });

  it('a primary record naming an undeclared assistant posts no notice and logs a security event', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      mockPrimary.mockResolvedValue({ assistant: 'nobody-declared-this', botArn: BOT, classification: 'premium', source: 'tag' });
      primeChime([callerArn]);
      const res = await handler(event('/conversations/archive', { channelArn: CHANNEL }));
      expect(res.statusCode).toBe(200);
      expect(sent('SendMessage')).toHaveLength(0);
      expect(sent('Tag')).toHaveLength(1);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('[SecurityEvent]'), expect.objectContaining({ reason: 'undeclared-assistant' }));
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('a room with no resolvable primary is archived without a notice, and nothing posts as the platform', async () => {
    mockPrimary.mockRejectedValue(Object.assign(new Error('no primary'), { name: 'RoomHasNoPrimary' }));
    primeChime([callerArn]);
    const res = await handler(event('/conversations/archive', { channelArn: CHANNEL }));
    expect(res.statusCode).toBe(200);
    expect(sent('SendMessage')).toHaveLength(0);
    expect(sent('Tag')).toHaveLength(1);
  });
});

describe('remove-member', () => {
  it('refuses the assistant bot server-side, before any moderator check or delete', async () => {
    primeChime([callerArn]);
    const res = await handler(
      event('/conversations/remove-member', { channelArn: CHANNEL, memberArn: `${APP}/bot/assistant` }),
    );
    expect(res.statusCode).toBe(403);
    expect(sent('ListModerators')).toHaveLength(0);
    expect(sent('DeleteMembership')).toHaveLength(0);
  });

  it('removes a non-bot member when the caller is a moderator', async () => {
    primeChime([callerArn]);
    const target = `${APP}/user/victim`;
    const res = await handler(event('/conversations/remove-member', { channelArn: CHANNEL, memberArn: target }));
    expect(res.statusCode).toBe(200);
    expect(sent('DeleteMembership')[0][0].input.MemberArn).toBe(target);
  });

  it('rejects a non-moderator (403)', async () => {
    primeChime([]);
    const res = await handler(
      event('/conversations/remove-member', { channelArn: CHANNEL, memberArn: `${APP}/user/victim` }),
    );
    expect(res.statusCode).toBe(403);
    expect(sent('DeleteMembership')).toHaveLength(0);
  });
});

describe("a meeting conversation's removal reaches its transcript conversation (C.9.1)", () => {
  const TRANSCRIPT = `${APP}/channel/trn-0123456789abcdef0123456789abcdef`;

  it('a member a moderator removes is removed from the transcript conversation too, as the service admin', async () => {
    mockRows[CHANNEL] = { conversationType: 'meeting', transcriptConversation: TRANSCRIPT };
    primeChime([callerArn]);
    const target = `${APP}/user/victim`;
    expect((await handler(event('/conversations/remove-member', { channelArn: CHANNEL, memberArn: target }))).statusCode).toBe(200);
    expect(sent('DeleteMembership').map((c) => [c[0].input.ChannelArn, c[0].input.MemberArn, c[0].input.ChimeBearer]))
      .toEqual([[CHANNEL, target, ADMIN_ARN], [TRANSCRIPT, target, ADMIN_ARN]]);
  });

  it('a person who leaves leaves the transcript conversation too, and one already gone there is no error', async () => {
    mockRows[CHANNEL] = { conversationType: 'meeting', transcriptConversation: TRANSCRIPT };
    primeChime([]);
    mockChimeSend.mockImplementation((cmd: { _cmd: string; input: { ChannelArn?: string } }) => (cmd._cmd === 'DeleteMembership' && cmd.input.ChannelArn === TRANSCRIPT
      ? Promise.reject(Object.assign(new Error('gone'), { name: 'NotFoundException' })) : Promise.resolve({})));
    expect((await handler(event('/conversations/leave', { channelArn: CHANNEL }))).statusCode).toBe(200);
    expect(sent('DeleteMembership').map((c) => c[0].input.ChannelArn)).toEqual([CHANNEL, TRANSCRIPT]);
  });

  it('DENY: a removal from the transcript conversation that fails is an error, so the removal is asked again', async () => {
    mockRows[CHANNEL] = { conversationType: 'meeting', transcriptConversation: TRANSCRIPT };
    mockChimeSend.mockImplementation((cmd: { _cmd: string; input: { ChannelArn?: string } }) => (cmd._cmd === 'DeleteMembership' && cmd.input.ChannelArn === TRANSCRIPT
      ? Promise.reject(Object.assign(new Error('rate'), { name: 'ThrottledClientException' })) : Promise.resolve({})));
    expect((await handler(event('/conversations/leave', { channelArn: CHANNEL }))).statusCode).toBeGreaterThanOrEqual(500);
  });

  it('a conversation that is not a meeting\'s removes the one membership alone', async () => {
    primeChime([]);
    await handler(event('/conversations/leave', { channelArn: CHANNEL }));
    expect(sent('DeleteMembership')).toHaveLength(1);
  });
});

describe('archiving a meeting conversation archives its transcript conversation (C.9.1)', () => {
  const TRANSCRIPT = `${APP}/channel/trn-0123456789abcdef0123456789abcdef`;

  it('archives the transcript conversation through the same sequence, first and with no notice', async () => {
    mockRows[CHANNEL] = { conversationType: 'meeting', transcriptConversation: TRANSCRIPT };
    mockRows[TRANSCRIPT] = { conversationType: 'meeting-transcript', transcriptOf: CHANNEL };
    primeChime([callerArn, BOT]);
    expect((await handler(event('/conversations/archive', { channelArn: CHANNEL }))).statusCode).toBe(200);
    // Each is tagged archived, the transcript conversation first; each loses every moderator.
    expect(sent('Tag').map((c) => [c[0].input.ResourceARN, c[0].input.Tags])).toEqual([
      [TRANSCRIPT, [{ Key: 'archived', Value: 'true' }]],
      [CHANNEL, [{ Key: 'archived', Value: 'true' }]],
    ]);
    expect(new Set(sent('DeleteModerator').map((c) => c[0].input.ChannelArn))).toEqual(new Set([TRANSCRIPT, CHANNEL]));
    // One notice, in the meeting conversation alone.
    expect(mockSpeakAs).toHaveBeenCalledTimes(1);
    expect(mockCancelDeadlines).toHaveBeenCalledWith('premium', { channelArn: TRANSCRIPT });
  });

  it('DENY: a transcript conversation that cannot be archived leaves the meeting conversation open, so the archive is asked again', async () => {
    mockRows[CHANNEL] = { conversationType: 'meeting', transcriptConversation: TRANSCRIPT };
    primeChime([callerArn]);
    const base = mockChimeSend.getMockImplementation()!;
    mockChimeSend.mockImplementation((cmd: { _cmd: string; input: { ResourceARN?: string } }) => (cmd._cmd === 'Tag' && cmd.input.ResourceARN === TRANSCRIPT
      ? Promise.reject(Object.assign(new Error('rate'), { name: 'ThrottledClientException' })) : base(cmd)));
    const res = await handler(event('/conversations/archive', { channelArn: CHANNEL })).catch((e: Error) => e);
    expect(res instanceof Error || (res as { statusCode: number }).statusCode >= 500).toBe(true);
    expect(sent('Tag').map((c) => c[0].input.ResourceARN)).not.toContain(CHANNEL);
  });

  it('archives a conversation that is not a meeting conversation alone', async () => {
    primeChime([callerArn]);
    expect((await handler(event('/conversations/archive', { channelArn: CHANNEL }))).statusCode).toBe(200);
    expect(sent('Tag').map((c) => c[0].input.ResourceARN)).toEqual([CHANNEL]);
  });
});

describe('leave', () => {
  it('removes only the caller’s own membership (no moderator check)', async () => {
    primeChime([]); // not a moderator — leave still works
    const res = await handler(event('/conversations/leave', { channelArn: CHANNEL }));
    expect(res.statusCode).toBe(200);
    expect(sent('DeleteMembership')[0][0].input.MemberArn).toBe(callerArn);
  });

  it('leaves as the PERSON the token resolves to, never the token sub or a member the body names', async () => {
    const PERSON = '0190f5c2-7b3a-7c11-9d2e-5a6b7c8d9e0f';
    primeChime([]);
    const res = await handler(asPerson(event('/conversations/leave', { channelArn: CHANNEL, memberArn: `${APP}/user/someone-else` }), PERSON));
    expect(res.statusCode).toBe(200);
    expect(sent('DeleteMembership')[0][0].input.MemberArn).toBe(`${APP}/user/${PERSON}`);
    const audit = mockDdbSend.mock.calls.map((c) => c[0].input?.Item).find((i) => i?.operation === 'LEAVE');
    expect(audit).toMatchObject({ actorSub: PERSON, targetArn: `${APP}/user/${PERSON}` });
  });

  it('is idempotent when the membership is already gone (NotFoundException)', async () => {
    primeChime([], { DeleteMembership: Promise.reject(Object.assign(new Error('gone'), { name: 'NotFoundException' })) });
    const res = await handler(event('/conversations/leave', { channelArn: CHANNEL }));
    expect(res.statusCode).toBe(200);
    // DENY: no membership was removed, so no LEAVE is recorded.
    expect(mockDdbSend.mock.calls.map((c) => c[0].input?.Item).some((i) => i?.operation === 'LEAVE')).toBe(false);
  });

  it('DENY: a conversation of another app instance is refused, and nothing is removed or recorded', async () => {
    primeChime([]);
    const res = await handler(event('/conversations/leave', { channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/x' }));
    expect(res.statusCode).toBe(400);
    expect(sent('DeleteMembership')).toHaveLength(0);
    expect(mockDdbSend.mock.calls.map((c) => c[0].input?.Item).some((i) => i?.operation === 'LEAVE')).toBe(false);
  });
});

// This file declares its jest mocks at top level and imports the module under test lazily
// inside each case, so it has no top-level import/export of its own. Without one TypeScript treats
// it as a global SCRIPT rather than a module: its top-level `const`s then share one global scope
// with every other such test file, they collide (TS2451), and symbols resolve against whichever
// file won - which is how `abuse-controls.test.ts` came to be typechecked against
// `user-profile-client`. `npm run typecheck` was red with 52 errors for that reason alone, and
// these files were effectively unchecked. This marks the file as a module. Do not remove.
export {};

/**
 * ARCHIVING FROM THE ADMIN CONSOLE (`archive-conversation`, SPEC-ADMIN-CONSOLE FR51).
 *
 * The same sequence, reached on the admin API by an admin console session with a stated reason. The
 * gateway already refused anyone without the capability; the function still accepts only an admin
 * console session on that path, and only with a reason.
 */
describe('archive from the admin console', () => {
  const ADMIN_SUB = '0a1b2c3d-0000-4000-8000-00000000abcd';
  const adminEvent = (body: Record<string, unknown>, role = 'agent-echelon-admin-console') => ({
    httpMethod: 'POST',
    path: '/admin/conversations/conv-123/archive',
    requestContext: { identity: { userArn: `arn:aws:sts::1:assumed-role/${role}/console-${ADMIN_SUB}` } },
    body: JSON.stringify(body),
    headers: { origin: 'https://app.example' },
  }) as never;

  it('archives with the administrator as the actor and records the reason', async () => {
    primeChime([callerArn]);
    const res = await handler(adminEvent({ reason: 'a reported harassment thread' }));
    expect(res.statusCode).toBe(200);
    expect(sent('Tag')[0][0].input.Tags).toEqual([{ Key: 'archived', Value: 'true' }]);
    expect(sent('DeleteModerator')).toHaveLength(1);
    const audit = mockDdbSend.mock.calls.map((c) => c[0].input?.Item).find((i) => i?.operation === 'ARCHIVE');
    expect(audit).toMatchObject({ actorSub: ADMIN_SUB, reason: 'a reported harassment thread', channelArn: CHANNEL });
  });

  it('refuses without a reason, and archives nothing', async () => {
    primeChime([callerArn]);
    const res = await handler(adminEvent({}));
    expect(res.statusCode).toBe(400);
    expect(JSON.parse(res.body).code).toBe('REASON_REQUIRED');
    expect(sent('Tag')).toHaveLength(0);
  });

  it('refuses a session that is not an admin console session', async () => {
    primeChime([callerArn]);
    const res = await handler(adminEvent({ reason: 'r' }, 'agent-echelon-team-console'));
    expect(res.statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
  });

  it('parses an admin whose person id is not a UUID as the actor, and names them by their twin', async () => {
    primeChime([callerArn]);
    const opaque = 'person_01J8ZQ.x';
    const res = await handler({
      httpMethod: 'POST',
      path: '/admin/conversations/conv-123/archive',
      requestContext: { identity: { userArn: `arn:aws:sts::1:assumed-role/agent-echelon-admin-console/console-${opaque}` } },
      body: JSON.stringify({ reason: 'r' }),
      headers: { origin: 'https://app.example' },
    } as never);
    expect(res.statusCode).toBe(200);
    const audit = mockDdbSend.mock.calls.map((c) => c[0].input?.Item).find((i) => i?.operation === 'ARCHIVE');
    expect(audit).toMatchObject({ actorSub: opaque });
  });
});

/**
 * WHO ASKED IS THE ALIAS LAMBDA NAMES, NEVER THE PAYLOAD (`lib/meeting-archive-callers.ts`).
 *
 * A classification's router asks an ended meeting's archive through its own `meeting-archive-<classification>` alias, the one
 * qualified ARN it is granted. Through that alias the meeting archive alone is served, for a conversation tagged the alias's
 * classification, and `requestContext` is never read. The unqualified function serves API Gateway requests alone, and any other
 * qualifier serves nothing.
 */
describe('the meeting archive is served through its classification\'s alias alone', () => {
  const FN = 'arn:aws:lambda:us-east-1:123456789012:function:conversation-management';
  const via = (qualifier?: string) => ({ invokedFunctionArn: qualifier ? `${FN}:${qualifier}` : FN });
  const archive = { aeMeetingArchive: { channelArn: CHANNEL, meetingId: 'm-1' } } as never;
  const endedMeeting = () => { mockRows[CHANNEL] = { conversationType: 'meeting', lastMeeting: { meetingId: 'm-1' } }; };
  const forgedConsole = {
    httpMethod: 'POST',
    path: '/admin/conversations/conv-123/archive',
    requestContext: { identity: { userArn: 'arn:aws:sts::1:assumed-role/agent-echelon-admin-console/console-0a1b2c3d-0000-4000-8000-00000000abcd' } },
    body: JSON.stringify({ reason: 'forged' }),
    headers: { origin: 'https://app.example' },
  } as never;

  it('archives an ended meeting\'s conversation of the alias\'s classification', async () => {
    endedMeeting();
    primeChime([callerArn]);
    const res = await handler(archive, via('meeting-archive-premium'));
    expect(res.statusCode).toBe(200);
    expect(sent('Tag').map((c) => c[0].input.ResourceARN)).toEqual([CHANNEL]);
  });

  it('DENY: a conversation of another classification is refused through the alias, and nothing is archived', async () => {
    endedMeeting();
    primeChime([callerArn], { ListTags: Promise.resolve({ Tags: [{ Key: 'classification', Value: 'basic' }] }) });
    const res = await handler(archive, via('meeting-archive-premium'));
    expect(res.statusCode).toBe(409);
    expect(JSON.parse(res.body)).toMatchObject({ archived: false, reason: expect.stringMatching(/not this classification/) });
    expect(sent('Tag')).toHaveLength(0);
  });

  it('DENY: a conversation whose classification tag cannot be read, or is absent, is refused', async () => {
    endedMeeting();
    primeChime([callerArn], { ListTags: Promise.resolve({ Tags: [] }) });
    expect((await handler(archive, via('meeting-archive-premium'))).statusCode).toBe(409);
    primeChime([callerArn], { ListTags: { then: (_ok: unknown, fail: (e: Error) => void) => fail(new Error('denied')) } });
    expect((await handler(archive, via('meeting-archive-premium'))).statusCode).toBe(409);
    expect(sent('Tag')).toHaveLength(0);
  });

  it('DENY: through the alias, a forged API Gateway request is refused and its requestContext is never read', async () => {
    primeChime([callerArn]);
    const res = await handler(forgedConsole, via('meeting-archive-premium'));
    expect(res.statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
    expect(sent('ListModerators')).toHaveLength(0);
    const asPersonRoute = await handler(event('/conversations/archive', { channelArn: CHANNEL }), via('meeting-archive-premium'));
    expect(asPersonRoute.statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
  });

  it('DENY: the meeting archive through the unqualified function is refused', async () => {
    endedMeeting();
    primeChime([callerArn]);
    const res = await handler(archive, via());
    expect(res.statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
  });

  it('DENY: a direct invoke of the unqualified function that is not an API Gateway request is refused', async () => {
    primeChime([callerArn]);
    const res = await handler({ httpMethod: 'POST', path: '/admin/conversations/conv-123/archive', body: '{"reason":"x"}' } as never, via());
    expect(res.statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
  });

  it.each(['role-add', '$LATEST', '7', 'meeting-archive-'])('DENY: an invoke through the %s qualifier serves nothing', async (qualifier) => {
    endedMeeting();
    primeChime([callerArn]);
    expect((await handler(forgedConsole, via(qualifier))).statusCode).toBe(403);
    expect((await handler(archive, via(qualifier))).statusCode).toBe(403);
    expect(sent('Tag')).toHaveLength(0);
  });

  it('serves an API Gateway request through the unqualified function as before', async () => {
    primeChime([callerArn]);
    const res = await handler(event('/conversations/archive', { channelArn: CHANNEL }), via());
    expect(res.statusCode).toBe(200);
    expect(sent('Tag').map((c) => c[0].input.ResourceARN)).toEqual([CHANNEL]);
  });
});
