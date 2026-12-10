/**
 * A MEETING'S TRANSCRIPT IS A SUB-CONVERSATION OF ITS MEETING CONVERSATION (DESIGN-ASSISTANT-MEETINGS C.9.1).
 *
 * - Each speaker's turn is one message posted by the classification's transcriber, attributed to its speaker in metadata,
 *   never posted as the speaker; a speaker's consecutive lines are one message, and a new speaker starts a new one.
 * - The transcriber's grant is `chime:SendChannelMessage` alone, on its own classification's transcript conversations, with
 *   itself as the only bearer: DENY it a non-transcript conversation, another classification, and any person.
 * - The transcript conversation's people are the meeting conversation's: an admit, a carry and a revocation make the same
 *   change in it, and a person the meeting conversation no longer holds is removed from it.
 * - A reader takes a line only from the transcriber of the conversation's classification; a member's message that imitates
 *   the marker is an ordinary message.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';

const mockMessagingSend = jest.fn();
const mockSsmSend = jest.fn();
const mockCreate = jest.fn();
const mockAdd = jest.fn();
const mockRemove = jest.fn();
const mockGetContext = jest.fn();
const mockClaim = jest.fn();
const mockRecordOf = jest.fn();
const mockRoomPrimary = jest.fn();
const mockClearance = jest.fn();

jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ...jest.requireActual('@aws-sdk/client-chime-sdk-messaging'),
  ChimeSDKMessagingClient: jest.fn(() => ({ send: mockMessagingSend })),
  ListTagsForResourceCommand: jest.fn().mockImplementation((input) => ({ __type: 'ListTags', input })),
  SendChannelMessageCommand: jest.fn().mockImplementation((input) => ({ __type: 'SendMessage', input })),
  DescribeChannelMembershipCommand: jest.fn().mockImplementation((input) => ({ __type: 'DescribeMembership', input })),
  DescribeChannelCommand: jest.fn().mockImplementation((input) => ({ __type: 'DescribeChannel', input })),
  ListChannelMembershipsCommand: jest.fn().mockImplementation((input) => ({ __type: 'ListChannelMemberships', input })),
  DeleteChannelMembershipCommand: jest.fn().mockImplementation((input) => ({ __type: 'DeleteMembership', input })),
  DeleteChannelModeratorCommand: jest.fn().mockImplementation((input) => ({ __type: 'DeleteModerator', input })),
}));
jest.mock('@aws-sdk/client-ssm', () => ({
  SSMClient: jest.fn(() => ({ send: mockSsmSend })),
  GetParameterCommand: jest.fn().mockImplementation((input) => ({ __type: 'GetParameter', input })),
}));
jest.mock('../../lambda/src/lib/channel-creation', () => ({
  ...jest.requireActual('../../lambda/src/lib/channel-creation'),
  createConversationFromEvent: (...a: unknown[]) => mockCreate(...a),
  addInvitedMember: (...a: unknown[]) => mockAdd(...a),
  removeInvitedMember: (...a: unknown[]) => mockRemove(...a),
}));
jest.mock('../../lambda/src/lib/channel-context-client', () => ({
  ...jest.requireActual('../../lambda/src/lib/channel-context-client'),
  readChannelContext: (...a: unknown[]) => mockGetContext(...a),
  claimTranscriptConversation: (...a: unknown[]) => mockClaim(...a),
  recordTranscriptOf: (...a: unknown[]) => mockRecordOf(...a),
  dropCallHoldingOf: async () => true,
}));
jest.mock('../../lambda/src/lib/service-admin-bearer', () => ({ resolveServiceAdminBearer: async () => `${APP_INSTANCE}/user/ae-admin` }));
jest.mock('../../lambda/src/lib/conversation-primary', () => ({
  ...jest.requireActual('../../lambda/src/lib/conversation-primary'),
  primaryAssistantOf: (...a: unknown[]) => mockRoomPrimary(...a),
}));
jest.mock('../../lambda/src/lib/default-agents', () => ({
  ...jest.requireActual('../../lambda/src/lib/default-agents'),
  liveAssistantsByHandleOrThrow: async () => new Map([
    ['concierge', { handle: 'concierge', botArn: `${APP_INSTANCE}/bot/concierge`, role: 'primary' }],
    ['ops', { handle: 'ops', botArn: `${APP_INSTANCE}/bot/ops`, role: 'ops' }],
    ['analyst', { handle: 'analyst', botArn: `${APP_INSTANCE}/bot/analyst`, role: 'analyst' }],
  ]),
}));
jest.mock('../../lambda/src/lib/membership-source', () => ({
  ...jest.requireActual('../../lambda/src/lib/membership-source'),
  defaultDirectory: () => ({ clearanceOf: (...a: unknown[]) => mockClearance(...a) }),
}));
jest.mock('../../lambda/src/lib/message-template-selection', () => ({
  ...jest.requireActual('../../lambda/src/lib/message-template-selection'),
  loadMessageTemplateSet: async () => undefined,
}));

const APP_INSTANCE = 'arn:aws:chime:us-east-1:111122223333:app-instance/abc';
const ROOM = `${APP_INSTANCE}/channel/room-1`;
const MEETING = `${APP_INSTANCE}/channel/meet-1`;
const A = `${APP_INSTANCE}/user/person-a`;
const B = `${APP_INSTANCE}/user/person-b`;
const SPECIALIST = `${APP_INSTANCE}/user/person-specialist`;
const ADMIN = `${APP_INSTANCE}/user/ae-admin`;

process.env.APP_INSTANCE_ARN = APP_INSTANCE;
process.env.CLASSIFICATION = 'premium';
process.env.CHANNEL_FLOW_ARN_PARAM = '/test/flow-arn';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { handler } = require('../../lambda/src/typed-conversation-from-event');
import { mergeTurns, readTranscriptLine, transcriberArnFor, transcriptChannelIdOf, turnMetadata, turnRequestToken, TRANSCRIPT_MARKER } from '../../lambda/src/lib/meeting-transcriber';
import { __setTranscriberClient, handler as transcriberHandler } from '../../lambda/src/meeting-transcriber-function';
import { classifyPrincipal } from '../../lambda/src/lib/principal-role';
import { isTeamRoomType, isMeetingTranscriptType } from '../../lib/config/conversation-types';

const TRANSCRIPT = `${APP_INSTANCE}/channel/${transcriptChannelIdOf(MEETING)}`;
const TRANSCRIBER = transcriberArnFor(APP_INSTANCE, 'premium');
const members: Record<string, string[]> = {};
const rows: Record<string, Record<string, unknown>> = {};
const tags: Record<string, Record<string, string>> = {};
const added = () => mockAdd.mock.calls.map((c) => [c[0].channelArn, c[0].inviteeArn]);

beforeEach(() => {
  jest.clearAllMocks();
  for (const o of [members, rows, tags]) for (const k of Object.keys(o)) delete o[k];
  tags[ROOM] = { classification: 'premium' };
  tags[MEETING] = { classification: 'premium' };
  tags[TRANSCRIPT] = { classification: 'premium' };
  rows[ROOM] = { conversationType: 'general', meetingConversation: { channelArn: MEETING, at: 'x' } };
  rows[MEETING] = { conversationType: 'meeting', meetingOf: ROOM };
  members[ROOM] = [A, B];
  members[MEETING] = [A, B, `${APP_INSTANCE}/bot/ops`];
  members[TRANSCRIPT] = [];
  mockClearance.mockResolvedValue({ state: 'held', token: 'premium' });
  mockSsmSend.mockResolvedValue({ Parameter: { Value: `${APP_INSTANCE}/channel-flow/flow` } });
  mockMessagingSend.mockImplementation(async (cmd: { __type: string; input: { ResourceARN: string; ChannelArn: string; MemberArn: string } }) => {
    if (cmd.__type === 'ListTags') return { Tags: Object.entries(tags[cmd.input.ResourceARN] ?? {}).map(([Key, Value]) => ({ Key, Value })) };
    if (cmd.__type === 'DescribeChannel') return { Channel: { Name: 'Gateway call' } };
    if (cmd.__type === 'ListChannelMemberships') return { ChannelMemberships: (members[cmd.input.ChannelArn] ?? []).map((Arn) => ({ Member: { Arn } })) };
    if (cmd.__type === 'DescribeMembership') {
      if ((members[cmd.input.ChannelArn] ?? []).includes(cmd.input.MemberArn)) return { ChannelMembership: { Member: { Arn: cmd.input.MemberArn } } };
      throw Object.assign(new Error('not a member'), { name: 'NotFoundException' });
    }
    if (cmd.__type === 'DeleteMembership') {
      members[cmd.input.ChannelArn] = (members[cmd.input.ChannelArn] ?? []).filter((m) => m !== cmd.input.MemberArn);
      return {};
    }
    return {};
  });
  mockGetContext.mockImplementation(async (arn: string) => rows[arn] ?? null);
  mockClaim.mockImplementation(async (meetingArn: string, transcriptArn: string) => {
    rows[meetingArn].transcriptConversation ??= transcriptArn;
    return rows[meetingArn].transcriptConversation;
  });
  mockRecordOf.mockResolvedValue(true);
  mockCreate.mockResolvedValue({ channelArn: TRANSCRIPT, channelId: transcriptChannelIdOf(MEETING) });
  mockAdd.mockImplementation(async (i: { channelArn: string; inviteeArn: string }) => {
    members[i.channelArn] = [...new Set([...(members[i.channelArn] ?? []), i.inviteeArn])];
  });
  mockRemove.mockImplementation(async (i: { channelArn: string; inviteeArn: string }) => {
    members[i.channelArn] = (members[i.channelArn] ?? []).filter((m) => m !== i.inviteeArn);
  });
  mockRoomPrimary.mockResolvedValue({ assistant: 'concierge', botArn: `${APP_INSTANCE}/bot/concierge`, classification: 'premium', source: 'tag' });
});

describe('the transcript conversation is opened from the meeting conversation', () => {
  it('as a `meeting-transcript` thread child of the meeting conversation, at its classification, at the id derived from it, with the meeting conversation\'s assistants and the transcriber as members', async () => {
    expect(await handler({ aeMeeting: 'transcript', meetingChannelArn: MEETING })).toEqual({ ok: true, channelArn: TRANSCRIPT });
    expect(mockCreate.mock.calls[0][0]).toMatchObject({
      typeKey: 'meeting-transcript', classification: 'premium', parentChannelArn: MEETING, additionalMemberArns: [],
      botArn: `${APP_INSTANCE}/bot/concierge`, agents: [{ handle: 'ops', botArn: `${APP_INSTANCE}/bot/ops`, role: 'ops' }],
      transcriptRoom: { channelId: transcriptChannelIdOf(MEETING) },
    });
    expect(mockClaim).toHaveBeenCalledWith(MEETING, TRANSCRIPT);
    expect(mockRecordOf).toHaveBeenCalledWith(TRANSCRIPT, MEETING);
    expect(members[TRANSCRIPT]).toContain(TRANSCRIBER);
  });

  it("its people are the meeting conversation's people, added as the service admin", async () => {
    await handler({ aeMeeting: 'transcript', meetingChannelArn: MEETING });
    expect(members[TRANSCRIPT].filter((m) => m !== TRANSCRIBER).sort()).toEqual([A, B].sort());
    expect(mockAdd.mock.calls.every((c) => c[0].bearerArn === ADMIN)).toBe(true);
  });

  it('DENY: a person the meeting conversation does not hold is removed from it, and one not cleared now is never added', async () => {
    const OUTSIDER = `${APP_INSTANCE}/user/person-outsider`;
    members[TRANSCRIPT] = [OUTSIDER];
    mockClearance.mockImplementation(async (arn: string) => (arn === B ? { state: 'held', token: 'basic' } : { state: 'held', token: 'premium' }));
    await handler({ aeMeeting: 'transcript', meetingChannelArn: MEETING });
    expect(members[TRANSCRIPT]).not.toContain(OUTSIDER);
    expect(members[TRANSCRIPT]).not.toContain(B);
    expect(members[TRANSCRIPT]).toContain(A);
  });

  it('DENY: a conversation that is not a meeting\'s opens no transcript', async () => {
    expect(await handler({ aeMeeting: 'transcript', meetingChannelArn: ROOM })).toEqual({ ok: false, code: 'NOT_A_MEETING' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('a type no team room or pattern is ever opened for', () => {
    expect(isMeetingTranscriptType('meeting-transcript')).toBe(true);
    expect(isTeamRoomType('meeting-transcript')).toBe(false);
  });
});

describe("the transcript conversation's members follow the meeting conversation's", () => {
  beforeEach(() => { rows[MEETING].transcriptConversation = TRANSCRIPT; members[TRANSCRIPT] = [TRANSCRIBER, A, B]; });

  it('a person admitted to the meeting conversation is added to the transcript conversation too', async () => {
    members[ROOM].push(SPECIALIST);
    expect(await handler({ aeMeeting: 'admit', meetingChannelArn: MEETING, personArn: SPECIALIST, parentChannelArn: ROOM })).toEqual({ ok: true, channelArn: MEETING });
    expect(added()).toEqual([[MEETING, SPECIALIST], [TRANSCRIPT, SPECIALIST]]);
  });

  it('DENY: a call holding revoked removes the specialist from the transcript conversation too, before the holding is dropped', async () => {
    members[MEETING].push(SPECIALIST);
    members[TRANSCRIPT].push(SPECIALIST);
    const WORKSPACE = ROOM;
    rows[WORKSPACE].participantRoles = { specialist: { 'person-specialist': { origin: 'group', call: { meeting: 'm-1', meetingConversation: MEETING, until: new Date(Date.now() + 60_000).toISOString() } } } };
    const out = await handler({ aeRoleRevoke: { channelArn: WORKSPACE, meetingId: 'm-1', why: 'ended' } }, { invokedFunctionArn: 'arn:aws:lambda:us-east-1:111122223333:function:creator:role-add' });
    expect(out).toEqual(expect.objectContaining({ revoked: 1 }));
    expect(members[MEETING]).not.toContain(SPECIALIST);
    expect(members[TRANSCRIPT]).not.toContain(SPECIALIST);
  });
});

describe('the transcriber posts each turn as itself, attributed to its speaker', () => {
  const send = jest.fn();
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ MessageId: 'x' });
    __setTranscriberClient({ send });
    process.env.TRANSCRIBER_CLASSIFICATION = 'premium';
  });
  const seg = (resultId: string, personId: string, startMs: number, text: string) => ({ resultId, personId, startMs, endMs: startMs + 1, text });

  it("merges a speaker's consecutive lines into one message, and starts a new message when the speaker changes", () => {
    const turns = mergeTurns([seg('r1', 'p-a', 1, 'we ship'), seg('r2', 'p-a', 2, 'on friday'), seg('r3', 'p-b', 3, 'agreed'), seg('r4', 'p-a', 4, 'good')]);
    expect(turns.map((t) => [t.speaker, t.text])).toEqual([['p-a', 'we ship on friday'], ['p-b', 'agreed'], ['p-a', 'good']]);
  });

  it('posts as the transcriber, never as the speaker, with the speaker in the marker and a request token from its lines', async () => {
    const out = await transcriberHandler({ channelArn: TRANSCRIPT, meetingId: 'm-1', segments: [seg('r1', 'person-a', 10, 'we ship'), seg('r2', 'person-a', 11, 'on friday')] });
    expect(out).toEqual({ ok: true, posted: 1 });
    const input = send.mock.calls[0][0].input;
    expect(input.ChimeBearer).toBe(TRANSCRIBER);
    expect(input.ChimeBearer).not.toContain('person-a');
    expect(input.ChannelArn).toBe(TRANSCRIPT);
    expect(decodeURIComponent(input.Content)).toBe('we ship on friday');
    expect(JSON.parse(input.Metadata)).toEqual({ [TRANSCRIPT_MARKER]: { speaker: 'person-a', meetingId: 'm-1', at: 10 } });
    expect(input.ClientRequestToken).toBe(turnRequestToken('m-1', { speaker: 'person-a', resultIds: ['r1', 'r2'] }));
  });

  it('DENY: refuses a line that names the transcriber as its speaker, and a request outside its app instance', async () => {
    expect(await transcriberHandler({ channelArn: TRANSCRIPT, meetingId: 'm-1', segments: [seg('r1', 'ae-transcriber-premium', 1, 'x')] })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(await transcriberHandler({ channelArn: 'arn:aws:chime:us-east-1:999:app-instance/other/channel/c', meetingId: 'm-1', segments: [seg('r1', 'person-a', 1, 'x')] })).toEqual({ ok: false, code: 'INVALID_REQUEST' });
    expect(send).not.toHaveBeenCalled();
  });
});

describe('a reader trusts a line only from the transcriber of its classification', () => {
  const meta = turnMetadata({ speaker: 'person-a', at: 5, text: 'x', resultIds: ['r1'] }, 'm-1');

  it('reads the transcriber\'s line as the speaker\'s', () => {
    expect(readTranscriptLine({ Sender: { Arn: TRANSCRIBER }, Content: encodeURIComponent('we ship'), Metadata: meta }, 'premium'))
      .toEqual({ speaker: 'person-a', meetingId: 'm-1', at: 5, text: 'we ship' });
  });

  it("DENY: a member's message imitating the marker, and another classification's transcriber, are not transcript lines", () => {
    expect(readTranscriptLine({ Sender: { Arn: A }, Content: 'I never said that', Metadata: meta }, 'premium')).toBeNull();
    expect(readTranscriptLine({ Sender: { Arn: transcriberArnFor(APP_INSTANCE, 'basic') }, Content: 'x', Metadata: meta }, 'premium')).toBeNull();
    expect(readTranscriptLine({ Sender: { Arn: TRANSCRIBER }, Content: 'x', Metadata: '{}' }, 'premium')).toBeNull();
  });

  it('the transcriber is its own kind of principal, and never a person\'s key', () => {
    expect(classifyPrincipal(TRANSCRIBER, 'ae-admin')).toEqual({ kind: 'transcriber', sub: null });
  });
});

describe("the transcriber's grant (MeetingsStack)", () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { MeetingsStack } = require('../../lib/stacks/meetings-stack');
  const template = Template.fromStack(new MeetingsStack(new cdk.App(), 'TestMeetings', {
    env: { account: '111122223333', region: 'us-east-1' },
    appInstanceArn: APP_INSTANCE,
    selfPoolId: 'us-east-1_test',
    appUrl: 'https://example.test',
    archive: { bucketName: 'b', bucketArn: 'arn:aws:s3:::b', keyArn: 'arn:aws:kms:us-east-1:111122223333:key/k' },
    classifications: ['standard', 'premium'],
  }));
  const policies = template.findResources('AWS::IAM::Policy');
  const statementsOf = (fnPrefix: string) => Object.entries(policies)
    .filter(([id]) => id.startsWith(fnPrefix))
    .flatMap(([, p]) => (p as { Properties: { PolicyDocument: { Statement: Array<Record<string, unknown>> } } }).Properties.PolicyDocument.Statement);

  it('holds SendChannelMessage alone, on its classification\'s transcript conversations, as its own transcriber alone', () => {
    const all = statementsOf('MeetingTranscriberFunctionpremium');
    // An archived transcript is read-only for it, as for every chat-plane writer (ADR-017): its one Deny.
    const denies = all.filter((s) => s.Effect === 'Deny');
    expect(denies.map((s) => s.Sid)).toEqual(['DenyWriteOnArchivedChannel']);
    expect(denies[0].Condition).toEqual({ StringEquals: { 'aws:ResourceTag/archived': 'true' } });
    const statements = all.filter((s) => s.Effect !== 'Deny');
    expect(statements.map((s) => s.Sid).sort()).toEqual(['AsItsTranscriber', 'IntoItsClassificationsTranscripts']);
    for (const s of statements) expect(s.Action).toBe('chime:SendChannelMessage');
    const into = statements.find((s) => s.Sid === 'IntoItsClassificationsTranscripts')!;
    expect(into.Resource).toBe(`${APP_INSTANCE}/channel/*`);
    // DENY: a non-transcript conversation, and another classification's.
    expect(into.Condition).toEqual({ StringEquals: { 'aws:ResourceTag/classification': 'premium', 'aws:ResourceTag/conversationType': 'meeting-transcript' } });
    // DENY: any person. The only bearer is the transcriber, named exactly; no `/user/*`.
    expect(statements.find((s) => s.Sid === 'AsItsTranscriber')!.Resource).toBe(TRANSCRIBER);
    expect(JSON.stringify(statements)).not.toContain('/user/*');
    expect(JSON.stringify(statements)).not.toMatch(/List|Get|Describe|Membership|Update|Delete/);
  });

  it('DENY: one classification\'s transcriber role never names another classification\'s transcriber or tag', () => {
    const standard = JSON.stringify(statementsOf('MeetingTranscriberFunctionstandard'));
    expect(standard).not.toContain('premium');
    expect(standard).toContain(transcriberArnFor(APP_INSTANCE, 'standard'));
  });
});
