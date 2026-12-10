/**
 * A ROUTER OPENS NO CONVERSATION AND WRITES NO FACT A CREATION OR A MEETING RECORDS.
 *
 * The router is the Lex-facing per-turn handler. A moved subject's conversation is opened by the classification's conversation
 * split, asked through the split's `router-move` alias (`SPLIT_MOVE_ALIAS`), which serves a move and nothing else; the split checks
 * the parent is its own classification's and that the sender and everyone carried are members of it now. The router's patch on the
 * conversation rows is held off every fact in `ROUTER_NEVER_WRITES` by an IAM Deny, so a router that is talked into writing a roster,
 * a parent link or a running meeting is refused by IAM whatever its code does.
 */

const mockTags = jest.fn();
const mockSend = jest.fn();
const mockCreate = jest.fn();

jest.mock('../../lambda/src/lib/turn-lock.js', () => ({
  readPendingSplit: jest.fn(async () => null),
  clearPendingSplit: jest.fn(async () => undefined),
}));
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: class {
    send = (cmd: { kind?: string }) => (cmd?.kind === 'tags' ? mockTags(cmd) : mockSend(cmd));
  },
  ListChannelMembershipsCommand: class { constructor(public input: unknown) {} },
  ListTagsForResourceCommand: class { readonly kind = 'tags'; constructor(public input: unknown) {} },
}));
jest.mock('../../lambda/src/lib/channel-creation.js', () => ({
  createConversationFromDrift: (...a: unknown[]) => mockCreate(...a),
}));

const APP = 'arn:aws:chime:us-east-1:1:app-instance/i';
const PARENT = `${APP}/channel/c1`;
const BOT = `${APP}/bot/atlas`;
const ALICE = `${APP}/user/alice`;
const BOB = `${APP}/user/bob`;
const MALLORY = `${APP}/user/mallory`;
const SPLIT = 'arn:aws:lambda:us-east-1:1:function:ae-Profile-standard-ConversationSplit';

process.env.APP_INSTANCE_ARN = APP;
process.env.CLASSIFICATION = 'standard';

import { SPLIT_MOVE_ALIAS, splitMoveAliasRefusal } from '../../lambda/src/lib/creator-callers';
import { ROUTER_NEVER_WRITES, routerNeverWritesConversationFacts } from '../../lib/stacks/agent-classification-common';

const { handler } = require('../../lambda/src/conversation-split');

const viaMove = { invokedFunctionArn: `${SPLIT}:${SPLIT_MOVE_ALIAS}` };
const move = (over: Record<string, unknown> = {}) => ({
  aeMove: { parentChannelArn: PARENT, originatingMessageId: 'm9', botArn: BOT, senderArn: ALICE, topicLabel: 'billing', ...over },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockTags.mockResolvedValue({ Tags: [{ Key: 'classification', Value: 'standard' }] });
  mockSend.mockResolvedValue({ ChannelMemberships: [{ Member: { Arn: ALICE } }, { Member: { Arn: BOB } }] });
  mockCreate.mockResolvedValue({ channelArn: `${APP}/channel/new`, channelId: 'new' });
});

describe('the split serves a move through the router\'s alias alone', () => {
  it('DENY: a move through the unqualified function, another alias or no context', () => {
    expect(splitMoveAliasRefusal(true, SPLIT)).toBe('NOT_THE_ROUTER');
    expect(splitMoveAliasRefusal(true, `${SPLIT}:role-add`)).toBe('NOT_THE_ROUTER');
    expect(splitMoveAliasRefusal(true, undefined)).toBe('NOT_THE_ROUTER');
  });

  it('DENY: an offered split through the router\'s alias', () => {
    expect(splitMoveAliasRefusal(false, viaMove.invokedFunctionArn)).toBe('MOVE_ONLY');
  });

  it('serves a move through the alias and an offered split without it', () => {
    expect(splitMoveAliasRefusal(true, viaMove.invokedFunctionArn)).toBeUndefined();
    expect(splitMoveAliasRefusal(false, SPLIT)).toBeUndefined();
  });

  it('DENY: the handler creates nothing for a move that did not come through the alias', async () => {
    expect(await handler(move(), { invokedFunctionArn: SPLIT })).toEqual({ refused: 'NOT_THE_ROUTER' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('DENY: the handler answers no offered split through the alias', async () => {
    const out = await handler({ channelArn: PARENT, responderId: 'atlas', botArn: BOT, userArn: ALICE, labels: ['billing'], originatingMessageId: 'm9' }, viaMove);
    expect(out).toEqual({ created: [], refused: ['billing'] });
    expect(mockCreate).not.toHaveBeenCalled();
  });
});

describe('a move opens a conversation only from its own classification\'s parent, for its members', () => {
  it('DENY: a parent of another classification', async () => {
    mockTags.mockResolvedValue({ Tags: [{ Key: 'classification', Value: 'premium' }] });
    expect(await handler(move(), viaMove)).toEqual({ refused: 'other-classification' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('DENY: a parent whose classification cannot be read', async () => {
    mockTags.mockResolvedValue({ Tags: [] });
    expect(await handler(move(), viaMove)).toEqual({ refused: 'classification-unreadable' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('DENY: a sender who is not a member of the parent now', async () => {
    expect(await handler(move({ senderArn: MALLORY }), viaMove)).toEqual({ refused: 'not-a-member' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('DENY: carrying someone who is not a member of the parent now', async () => {
    expect(await handler(move({ memberArns: [BOB, MALLORY] }), viaMove)).toEqual({ refused: 'not-a-member' });
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('DENY: a parent, bot or sender of another app instance', async () => {
    const other = 'arn:aws:chime:us-east-1:1:app-instance/other';
    for (const over of [{ parentChannelArn: `${other}/channel/c1` }, { botArn: `${other}/bot/atlas` }, { senderArn: `${other}/user/alice` }]) {
      expect(await handler(move(over), viaMove)).toEqual({ refused: 'invalid' });
    }
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('DENY: a bot or sender ARN that is not exactly one principal of this app instance', async () => {
    for (const over of [
      { botArn: `${APP}/user/alice/bot/atlas` },
      { botArn: `${APP}/bot/atlas/extra` },
      { senderArn: `${APP}/bot/alice/user/alice` },
      { senderArn: `${APP}/user/ae-transcriber-standard` },
    ]) {
      expect(await handler(move(over), viaMove)).toEqual({ refused: 'invalid' });
    }
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('opens the conversation at the parent\'s classification, carrying its members, and leaves the parent\'s link to the router', async () => {
    expect(await handler(move({ memberArns: [BOB], typeKey: 'incident' }), viaMove)).toEqual({ channelArn: `${APP}/channel/new`, channelId: 'new' });
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({
      postParentLink: false, modelTier: 'standard', parentChannelArn: PARENT, userArn: ALICE, botArn: BOT,
      additionalMemberArns: [BOB], typeKey: 'incident', topicLabel: 'billing', originatingMessageId: 'm9',
    }));
  });
});

describe('the router\'s patch on the conversation rows never reaches a creation or meeting fact', () => {
  const statement = routerNeverWritesConversationFacts('arn:aws:dynamodb:us-east-1:1:table/ctx').toJSON();

  it('DENY: every write action, on the context table, for any request naming one of the facts', () => {
    expect(statement.Effect).toBe('Deny');
    expect(statement.Action).toEqual(['dynamodb:UpdateItem', 'dynamodb:PutItem']);
    expect(statement.Resource).toBe('arn:aws:dynamodb:us-east-1:1:table/ctx');
    expect(statement.Condition['ForAnyValue:StringEquals']['dynamodb:Attributes']).toEqual([...ROUTER_NEVER_WRITES]);
  });

  it('names the roster, the parent link and the running meeting', () => {
    for (const fact of ['participants', 'memberIdentities', 'participantRoles', 'membershipSource', 'conversationType', 'parentRef', 'activeMeeting', 'meetingOf', 'transcriptOf']) {
      expect(ROUTER_NEVER_WRITES).toContain(fact);
    }
  });

  it('leaves the facts that are the router\'s own', () => {
    for (const own of ['enrollment', 'onboardingIntake', 'watchedRefs', 'roomNamedAt', 'namingClaimedAt', 'statusMessage', 'lastMeeting', 'updatedAt', 'channelArn', 'room', 'member', 'classification']) {
      expect(ROUTER_NEVER_WRITES).not.toContain(own);
    }
  });

  it('the router\'s functions call none of the creation or meeting-record writes', () => {
    const fs = require('fs') as typeof import('fs');
    const path = require('path') as typeof import('path');
    const src = (f: string) => fs.readFileSync(path.join(__dirname, '..', '..', 'lambda', 'src', f), 'utf8');
    expect(src('lib/live-drift-flow.ts')).not.toMatch(/createConversationFromDrift\(/);
    expect(src('lib/router/meetings.ts')).not.toMatch(/releaseActiveMeeting\(|recordMeetingFact\(/);
  });
});

describe('the synthesized classification stack holds the router to it (live drift on)', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const cdk = require('aws-cdk-lib') as typeof import('aws-cdk-lib');
  const { Template } = require('aws-cdk-lib/assertions') as typeof import('aws-cdk-lib/assertions');
  const { assistantsOf } = require('../helpers/assistants') as typeof import('../helpers/assistants');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const env = { account: '123456789012', region: 'us-east-1' };
  const props = {
    env,
    appInstanceArn: 'arn:aws:chime:us-east-1:123456789012:app-instance/test',
    attachmentsBucketName: 'agent-echelon-attachments-test', attachmentsBucketArn: 'arn:aws:s3:::agent-echelon-attachments-test',
    companyBucketName: 'agent-echelon-company-test', companyBucketArn: 'arn:aws:s3:::agent-echelon-company-test',
    profileBucketName: 'agent-echelon-profile-test', profileBucketArn: 'arn:aws:s3:::agent-echelon-profile-test',
    auroraDriftHookup: { rdsProxy: false, liveDrift: true },
  };
  type Stmt = { Effect: string; Action: string | string[]; Resource: unknown; Sid?: string };
  let resources: Record<string, { Type: string; Properties: any }>;
  let statementsOf: (roleId: string) => Stmt[];
  let roleId: (prefix: string) => string;
  beforeAll(() => {
    const app = new cdk.App();
    resources = Template.fromStack(assistantsOf('premium')(app, 'AgentEchelonAssistants-premium', props)).toJSON().Resources;
    const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
    statementsOf = (id) => [
      ...list(resources[id].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement)),
      ...Object.entries(resources).filter(([, r]) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
        && list(r.Properties.Roles).some((x: any) => x?.Ref === id)).flatMap(([, r]) => list(r.Properties.PolicyDocument.Statement)),
    ];
    roleId = (prefix) => Object.keys(resources).find((k) => resources[k].Type === 'AWS::IAM::Role' && new RegExp(`^${prefix}[0-9A-F]{8}$`).test(k))!;
  }, 600_000);
  const actions = (s: Stmt) => ([] as string[]).concat(s.Action);
  const ROUTERS = ['AgentHandlerRole', 'RouterWorkflowsRole', 'RouterNoticesRole'];

  it('DENY: no router role creates a channel, and each holds the Deny on the facts a creation or a meeting records', () => {
    for (const prefix of ROUTERS) {
      const st = statementsOf(roleId(prefix));
      const creates = st.some((s) => s.Effect === 'Allow' && actions(s).some((a) => a === 'chime:CreateChannel' || a === 'chime:*'));
      const denied = st.some((s) => s.Effect === 'Deny' && s.Sid === 'RouterNeverWritesConversationFacts');
      expect([prefix, creates, denied]).toEqual([prefix, false, true]);
    }
  });

  it("DENY: the split's router-move alias is granted to the per-turn handler and the workflow runs alone", () => {
    const alias = Object.keys(resources).find((k) => resources[k].Type === 'AWS::Lambda::Alias' && resources[k].Properties.Name === SPLIT_MOVE_ALIAS);
    expect(alias).toBeDefined();
    const granted = Object.keys(resources).filter((k) => resources[k].Type === 'AWS::IAM::Role'
      && statementsOf(k).some((s) => s.Effect === 'Allow' && actions(s).includes('lambda:InvokeFunction') && JSON.stringify(s.Resource).includes(`"Ref":"${alias}"`)));
    expect(granted.sort()).toEqual([roleId('AgentHandlerRole'), roleId('RouterWorkflowsRole')].sort());
  });

  it('DENY: no role is granted every qualifier of the split, so the acting role reaches the unqualified function alone', () => {
    const split = Object.keys(resources).find((k) => resources[k].Type === 'AWS::Lambda::Function' && /^ConversationSplit[0-9A-F]{8}$/.test(k));
    expect(split).toBeDefined();
    const everyQualifier = Object.keys(resources).filter((k) => resources[k].Type === 'AWS::IAM::Role').filter((k) => statementsOf(k).some((s) => s.Effect === 'Allow'
      && actions(s).includes('lambda:InvokeFunction') && JSON.stringify(s.Resource).includes(`{"Fn::Join":["",[{"Fn::GetAtt":["${split}","Arn"]},":*"]]}`)));
    expect(everyQualifier).toEqual([]);
  });
});
