/**
 * A SLACK MENTION ADDRESSES THE MEMBER IT NAMES, BY ID (integrated edition PLAN, Phase 4b; DESIGN-CONNECTOR-PERSON-MESSAGES 6.2).
 *
 * Slack sends a mention typed in its UI as `<@U...>`, a Slack user id, and the conversation addresses a member by the token its own
 * composer writes, `@<Name|id>`, resolved by the id first (`resolveMentionedMember`). The person vend says each mention as the
 * conversation writes one before it posts (`sayMentions`), every effect faked:
 *  - a mention of an assistant's own app (its bot user, as `whoami` answers for the app `assistants` maps it to) is posted as
 *    `@<the name its identity carries in the conversation|its bot id>`, and that text resolves to the assistant's member by its id;
 *  - a mention of a person whose Slack account is linked, admitted and a member is posted as `@<their name here|their user id>`;
 *  - anyone else (unlinked, not a member, another app's bot, an assistant not a member here) is posted as their Slack display name
 *    with no `@`, so no name scan can address a member by a coincidence of names;
 *  - an unlinked person who is in the channel is a security event: removed from the channel, and told once to the operators; one not
 *    in the channel, a linked non-member, and another app's bot are not; one whose link cannot be read now (a read that throws, or an
 *    undetermined answer) is no answer: the delivery is retried, nothing is posted, and nobody is removed or told;
 *  - a failed `whoami` posts the text unchanged and is asked again on the next message; a found one is kept;
 *  - an edit made in Slack says its mentions as its post did;
 *  - the real effects: `whoami` and `user-info` through the sender's `vend` alias (which now serves `whoami`), and the name read from
 *    the assistant directory's identity and its membership in the conversation;
 *  - the vend's role reads each declared assistant's own directory entry, and no other, and raises `ae.alert` alone.
 */
import { createHmac } from 'crypto';
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { _resetAppUsers, _resetUnidentifiedSeen, decideQueuedDelivery, type VendDeps, type PersonPost } from '../../lambda/src/lib/connectors/person-vend';
import { _resetAssistantBots, vendDeps, type PersonVendConfig } from '../../lambda/src/connector-person-vend';
import { extractText } from '../../lambda/src/connector-extract';
import { resolveMentionedAssistant, resolveMentionedMember } from '../../lambda/src/lib/flow-bypass';
import { SURFACE_SENDER_ALIASES } from '../../lambda/src/surface-sender';
import { ConnectorsStack } from '../../lib/stacks/connectors-stack';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'signing-secret-of-slack-premium';
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-checkout-1`;
const PERSON = `${APP}/user/person-jordan`;
const MARIA = `${APP}/user/person-maria`;
const SAM = `${APP}/user/person-sam`;
const OPS_BOT = `${APP}/bot/ops-bot`;
const ADVISOR_BOT = `${APP}/bot/advisor-bot`;
const CONNECTOR = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0ADVISOR'], assistants: { ops: 'A0OPS', advisor: 'A0ADVISOR' } };

const body = (text: string, event: Record<string, unknown> = {}) => JSON.stringify({
  type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0123ABCD',
  event: { type: 'message', user: 'U0JORDAN', channel: 'C0INCIDENT', text, ts: '1800000000.000100', ...event },
});
const sign = (raw: string) => `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`;
const message = (raw: string) => ({ v: 1, connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), signature: sign(raw), timestamp: TS, receivedAt: NOW });

interface World {
  posted: PersonPost[];
  /** Each app's bot user, or a failure. */
  appUsers: Record<string, string | 'fail'>;
  whoamis: string[];
  /** Each assistant's identity in the conversation (null: not a member). */
  assistants: Record<string, { name: string; arn: string } | null>;
  /** The person each Slack user is linked to (absent: unlinked; 'fail': the link cannot be read; 'undetermined': no answer now). */
  links: Record<string, string | 'fail' | 'undetermined'>;
  /** The name each person carries in the conversation (absent: not a member). */
  members: Record<string, string>;
  users: Record<string, { name: string; bot?: boolean }>;
  /** Each Slack user in the channel, and how a removal of them answers ('ok', or the error the sender throws). */
  inChannel: Record<string, 'ok' | 'refused'>;
  removed: string[];
  told: Array<{ user: string; action: string; channelId: string; connectorId: string }>;
}
let w: World;
let seq = 0;
const deps = (): VendDeps => ({
  now: () => NOW,
  paused: async () => false,
  signingSecret: async () => JSON.stringify({ A0OPS: SECRET, A0ADVISOR: 'another-apps-secret' }),
  underLimit: async () => true,
  person: async (_connector, subject) => {
    const user = subject.split(':').pop()!;
    if (user === 'U0JORDAN') return { role: 'sender', state: 'admitted', personArn: PERSON };
    const linked = w.links[user];
    if (linked === 'fail') throw new Error('Identities did not answer');
    if (linked === 'undetermined') return { role: 'sender', state: 'undetermined', personArn: `${APP}/user/person-flaky` };
    return linked ? { role: 'sender', state: 'admitted', personArn: linked } : { role: 'sender', state: 'unresolved' };
  },
  conversationOf: async () => ({ room: ROOM, classification: 'premium' }),
  isMember: async () => true,
  extract: async (_kind, raw) => extractText({ kind: 'events', body: raw }),
  claimGrant: async () => ({ state: 'new' }),
  recordPosted: async () => undefined,
  postAsPerson: async (post) => { w.posted.push(post); return `msg-${++seq}`; },
  notice: async (_team, call) => {
    if (call.op !== 'remove') return;
    const there = w.inChannel[call.user];
    if (!there) throw new Error('not_in_channel');
    if (there === 'refused') throw new Error('cant_kick_from_general');
    w.removed.push(call.user);
    delete w.inChannel[call.user];
  },
  noticeText: (form) => `[surface-refusal ${form}]`,
  mintLink: async () => null,
  pressTask: async () => ({ ok: false }),
  appUser: async (_team, app) => {
    w.whoamis.push(app);
    const u = w.appUsers[app];
    if (u === 'fail') throw new Error('the sender failed');
    return u ?? null;
  },
  assistantMember: async (assistant, channelArn) => (channelArn === ROOM ? w.assistants[assistant] ?? null : null),
  memberName: async (channelArn, memberArn) => (channelArn === ROOM ? w.members[memberArn] ?? null : null),
  surfaceUser: async (_team, user) => w.users[user] ?? null,
  unidentified: async (e) => { w.told.push({ user: e.user, action: e.action, channelId: e.channelId, connectorId: e.connectorId }); },
});
const post = async (text: string) => {
  w.posted = [];
  const out = await decideQueuedDelivery(message(body(text)), CONNECTOR, APP, deps());
  expect(out.disposition).toBe('posted');
  return w.posted[0].text;
};
/** The conversation's roster: the assistants by names their tokens do not carry, so a resolution here is by id alone. */
const ROSTER = [
  { arn: OPS_BOT, name: 'Operations', isBot: true }, { arn: ADVISOR_BOT, name: 'Advisor', isBot: true },
  { arn: PERSON, name: 'Jordan Reyes', isBot: false }, { arn: MARIA, name: 'Maria S.', isBot: false },
  // A member who shares a display name with an unlinked Slack user.
  { arn: SAM, name: 'Sam Lee', isBot: false },
];

beforeEach(() => {
  _resetAppUsers();
  _resetUnidentifiedSeen();
  w = {
    posted: [], appUsers: { A0OPS: 'UBOTOPS', A0ADVISOR: 'UBOTADVISOR' }, whoamis: [],
    assistants: { ops: { name: 'Ops', arn: OPS_BOT }, advisor: { name: 'Advisor', arn: ADVISOR_BOT } },
    links: { U0MARIA: MARIA, U0EXMEMBER: `${APP}/user/person-gone` }, members: { [PERSON]: 'Jordan Reyes', [MARIA]: 'Maria Santos' },
    users: {
      U0MARIA: { name: 'Maria Santos' }, UOTHERBOT: { name: 'Jira', bot: true }, U0STRANGER: { name: 'Sam Lee' }, U0EXMEMBER: { name: 'Alex Kim' },
      U0OUTSIDER: { name: 'Pat Doe' }, U0FLAKY: { name: 'Robin Gray' },
    },
    inChannel: { U0STRANGER: 'ok', UOTHERBOT: 'ok', U0EXMEMBER: 'ok', U0FLAKY: 'ok' },
    removed: [], told: [],
  };
});

describe('a mention typed in Slack', () => {
  it('of an assistant\'s app is posted as @<its name here|its bot id>, and addresses that assistant by its id', async () => {
    const text = await post('<@UBOTOPS> what is firing?');
    expect(text).toBe('@<Ops|ops-bot> what is firing?');
    // The roster names the assistant "Operations": the token resolves by its id, not its name.
    expect(resolveMentionedAssistant(text, ROSTER)?.arn).toBe(OPS_BOT);
    // The labelled form Slack also sends.
    expect(await post('<@UBOTADVISOR|advisor> and <@UBOTOPS>, thoughts?')).toBe('@<Advisor|advisor-bot> and @<Ops|ops-bot>, thoughts?');
  });

  it('of a linked person who is a member is posted as @<their name here|their user id>, and addresses them by id', async () => {
    const text = await post('<@U0MARIA> can you take the customer update?');
    expect(text).toBe('@<Maria Santos|person-maria> can you take the customer update?');
    expect(resolveMentionedMember(text, ROSTER)?.arn).toBe(MARIA);
    expect(w.told).toEqual([]);
  });

  it('of an unlinked person is posted as their Slack name with no @, and addresses nobody, even a member of that name', async () => {
    const text = await post('<@U0STRANGER> please look');
    expect(text).toBe('Sam Lee please look');
    // "Sam Lee" is a member's name too: with no `@` there is nothing to resolve.
    expect(resolveMentionedMember(text, ROSTER)).toBeNull();
  });

  it('of an unlinked person in the channel is a security event: they are removed and the operators told, once', async () => {
    await post('<@U0STRANGER> please look');
    expect(w.removed).toEqual(['U0STRANGER']);
    expect(w.told).toEqual([{ user: 'U0STRANGER', action: 'removed', channelId: 'C0INCIDENT', connectorId: 'slack-premium' }]);
    // Once per user and channel for the container.
    w.inChannel.U0STRANGER = 'ok';
    await post('<@U0STRANGER> again');
    expect(w.told).toHaveLength(1);
  });

  it.each<[string, 'fail' | 'undetermined']>([['cannot be read', 'fail'], ['is undetermined', 'undetermined']])(
    'DENY: of a person whose link %s, in the channel, retries the delivery: nothing is posted, nobody removed or told', async (_why, link) => {
      w.links.U0FLAKY = link;
      w.posted = [];
      const out = await decideQueuedDelivery(message(body('<@U0FLAKY> hello')), CONNECTOR, APP, deps());
      expect(out).toMatchObject({ disposition: 'retry' });
      expect(w.posted).toEqual([]);
      expect(w.removed).toEqual([]);
      expect(w.told).toEqual([]);
      // ONCE IT READS, the answer decides: still linked, the mention is their address, and they stay.
      w.links.U0FLAKY = MARIA;
      expect(await post('<@U0FLAKY> hello')).toBe('@<Maria Santos|person-maria> hello');
      expect(w.removed).toEqual([]);
    });

  it('a removal Slack refuses is told to the operators, never skipped', async () => {
    w.inChannel.U0STRANGER = 'refused';
    expect(await post('<@U0STRANGER> hi')).toBe('Sam Lee hi');
    expect(w.removed).toEqual([]);
    expect(w.told).toEqual([{ user: 'U0STRANGER', action: 'removal-refused', channelId: 'C0INCIDENT', connectorId: 'slack-premium' }]);
  });

  it('of an unlinked person not in the channel, a linked person who is not a member, or another app\'s bot: a plain name, nobody told', async () => {
    expect(await post('<@U0OUTSIDER> and <@U0EXMEMBER> and <@UOTHERBOT>, see this')).toBe('Pat Doe and Alex Kim and Jira, see this');
    expect(w.removed).toEqual([]);
    expect(w.told).toEqual([]);
    for (const text of ['Pat Doe', 'Alex Kim', 'Jira']) expect(resolveMentionedMember(text, ROSTER)).toBeNull();
  });

  it('of an assistant that is not a member here is said as its Slack name, beside one that is', async () => {
    w.assistants.advisor = null;
    w.users.UBOTADVISOR = { name: 'advisor', bot: true };
    expect(await post('<@UBOTADVISOR> or <@UBOTOPS>, are you here?')).toBe('advisor or @<Ops|ops-bot>, are you here?');
    expect(w.told).toEqual([]);
  });

  it('leaves the rest of the text, text with no mention, and a mention it cannot name, exactly as sent', async () => {
    expect(await post('rolling back &lt;@UBOTOPS&gt; the deploy')).toBe('rolling back &lt;@UBOTOPS&gt; the deploy');
    expect(await post('<@UBOTOPS>: is <#C0INCIDENT> quiet & calm?')).toBe('@<Ops|ops-bot>: is <#C0INCIDENT> quiet & calm?');
    // A user nobody can name, not in the channel, is left.
    expect(await post('<@U0UNKNOWN> and <@U0MARIA>, hi')).toBe('<@U0UNKNOWN> and @<Maria Santos|person-maria>, hi');
    // A plain name never follows an `@` the person typed.
    expect(await post('@<@U0OUTSIDER> hi')).toBe('@<@U0OUTSIDER> hi');
  });

  it('with whoami failing is posted unchanged, and whoami is asked again on the next message; a found one is kept', async () => {
    w.appUsers.A0OPS = 'fail';
    delete w.users.UBOTOPS;
    expect(await post('<@UBOTOPS> what is firing?')).toBe('<@UBOTOPS> what is firing?');
    expect(w.whoamis.filter((a) => a === 'A0OPS')).toHaveLength(1);
    w.appUsers.A0OPS = 'UBOTOPS';
    expect(await post('<@UBOTOPS> what is firing?')).toBe('@<Ops|ops-bot> what is firing?');
    expect(w.whoamis.filter((a) => a === 'A0OPS')).toHaveLength(2);
    // Found once, kept for the container.
    expect(await post('<@UBOTOPS> and now?')).toBe('@<Ops|ops-bot> and now?');
    expect(w.whoamis.filter((a) => a === 'A0OPS')).toHaveLength(2);
  });

  it('in an edit made in Slack is said as its post said it', async () => {
    const edits: string[] = [];
    const d: VendDeps = {
      ...deps(),
      grantOf: async () => ({ state: 'posted', person: PERSON, conversation: ROOM, messageId: 'msg-1' }),
      takeEdit: async () => true,
      editInParts: async (e) => { edits.push(e.text); return ['msg-1']; },
      recordParts: async () => undefined,
    };
    const raw = JSON.stringify({
      type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0EDIT',
      event: {
        type: 'message', subtype: 'message_changed', channel: 'C0INCIDENT', ts: '1800000000.000200',
        message: { type: 'message', user: 'U0JORDAN', text: '<@UBOTOPS> what is firing now?', ts: '1800000000.000100', edited: { user: 'U0JORDAN', ts: '1800000000.000200' } },
        previous_message: { user: 'U0JORDAN', text: '<@UBOTOPS> what is firing?', ts: '1800000000.000100' },
      },
    });
    const out = await decideQueuedDelivery(message(raw), CONNECTOR, APP, d);
    expect(out).toMatchObject({ disposition: 'changed', kind: 'edit' });
    expect(edits).toEqual(['@<Ops|ops-bot> what is firing now?']);
  });
});

describe('the real effects', () => {
  const config = (over: Partial<PersonVendConfig> = {}): PersonVendConfig => ({
    classification: 'premium', appInstanceArn: APP, serviceAdminArn: `${APP}/user/ae-admin`, personRoleArn: 'arn:aws:iam::1:role/p', extractorFunction: 'x',
    grantTable: 'g', abuseTableParameter: 'a', channelContextParameter: 'c', taskRoleArn: 'arn:aws:iam::1:role/t', personApiUrlParameter: 'p', surfaceLinkTable: 's',
    connectors: [], perWorkspaceLimit: { max: 1, windowMinutes: 1 }, perUserLimit: { max: 1, windowMinutes: 1 }, assistantDirectoryRoot: '/ae', ...over,
  });
  const k = { ...CONNECTOR, queueArn: 'q', signingSecret: 's', saltSecret: 's', killSwitchParameter: 'k', surfaceSender: 'ae-surface-sender-slack-premium' };
  const answer = (v: unknown) => ({ Payload: Buffer.from(JSON.stringify(v)) });

  beforeEach(() => _resetAssistantBots());

  it('asks the sender\'s vend alias for an app\'s own user and a member\'s name, which that alias now serves', async () => {
    const invokes: any[] = [];
    const lambda = { send: async (cmd: any) => {
      const payload = JSON.parse(Buffer.from(cmd.input.Payload).toString('utf8'));
      invokes.push({ fn: cmd.input.FunctionName, ...payload });
      return payload.call.op === 'whoami' ? answer({ ok: true, self: 'UBOTOPS' }) : answer({ ok: true, name: 'Maria Santos', bot: true });
    } };
    const d = vendDeps(config(), k, { ssm: { send: async () => ({}) }, secrets: {} as any, doc: {} as any, sts: {} as any, lambda, chime: {} as any, messagingWith: () => ({} as any) });
    expect(await d.appUser!('T0STRATUM', 'A0OPS')).toBe('UBOTOPS');
    expect(await d.surfaceUser!('T0STRATUM', 'U0MARIA')).toEqual({ name: 'Maria Santos', bot: true });
    expect(invokes).toEqual([
      { fn: 'ae-surface-sender-slack-premium:vend', teamId: 'T0STRATUM', call: { op: 'whoami', app: 'A0OPS' } },
      { fn: 'ae-surface-sender-slack-premium:vend', teamId: 'T0STRATUM', call: { op: 'user-info', user: 'U0MARIA' } },
    ]);
    expect(SURFACE_SENDER_ALIASES.vend).toContain('whoami');
  });

  it('reads the name the assistant\'s identity carries in the conversation, from its directory entry and its membership there', async () => {
    const reads: string[] = [];
    const ssm = { send: async (cmd: any) => { reads.push(cmd.input.Name); return { Parameter: { Value: JSON.stringify({ classification: 'premium', role: 'primary', status: 'active', botArn: OPS_BOT }) } }; } };
    const memberships: any[] = [];
    const chime = { send: async (cmd: any) => {
      memberships.push(cmd.input);
      if (cmd.input.ChannelArn !== ROOM) throw Object.assign(new Error('no'), { name: 'NotFoundException' });
      return { ChannelMembership: { Member: { Arn: OPS_BOT, Name: 'Ops' } } };
    } };
    const d = vendDeps(config(), k, { ssm, secrets: {} as any, doc: {} as any, sts: {} as any, lambda: {} as any, chime, messagingWith: () => ({} as any) });
    expect(await d.assistantMember!('ops', ROOM)).toEqual({ name: 'Ops', arn: OPS_BOT });
    expect(await d.assistantMember!('ops', `${APP}/channel/elsewhere`)).toBeNull();
    // The identity is read once per container.
    expect(reads).toEqual(['/ae/assistant-directory/ops']);
    expect(memberships[0]).toEqual({ ChannelArn: ROOM, MemberArn: OPS_BOT, ChimeBearer: `${APP}/user/ae-admin` });
    // Without the directory's root, no name is read.
    expect(vendDeps(config({ assistantDirectoryRoot: undefined }), k, { ssm, secrets: {} as any, doc: {} as any, sts: {} as any, lambda: {} as any, chime, messagingWith: () => ({} as any) }).assistantMember).toBeUndefined();
  });

  it('reads a person\'s name in the conversation from their own membership there, and logs an unidentified member as a security event', async () => {
    const chime = { send: async (cmd: any) => {
      if (cmd.input.MemberArn !== MARIA) throw Object.assign(new Error('no'), { name: 'NotFoundException' });
      return { ChannelMembership: { Member: { Arn: MARIA, Name: 'Maria Santos' } } };
    } };
    const d = vendDeps(config(), k, { ssm: { send: async () => ({}) }, secrets: {} as any, doc: {} as any, sts: {} as any, lambda: {} as any, chime, messagingWith: () => ({} as any) });
    expect(await d.memberName!(ROOM, MARIA)).toBe('Maria Santos');
    expect(await d.memberName!(ROOM, SAM)).toBeNull();
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logs = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warns = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await d.unidentified!({ connectorId: 'slack-premium', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', user: 'U0STRANGER', action: 'removed' });
      const security = errors.mock.calls.find((c) => String(c[0]).includes('[SecurityEvent]'));
      expect(security?.[1]).toEqual({ connector: 'slack-premium', team: 'T0STRATUM', channel: 'C0INCIDENT', user: 'U0STRANGER', action: 'removed' });
      // The notice it raises is the always-on security type.
      expect(logs.mock.calls.map((c) => String(c[0])).some((l) => l.includes('"_alert":"surface-member-unidentified"'))).toBe(true);
    } finally {
      errors.mockRestore(); logs.mockRestore(); warns.mockRestore();
    }
  });

  it('names no identity of another app instance, nor of an assistant that is not active', async () => {
    let entry: Record<string, unknown> = { status: 'retired', botArn: OPS_BOT };
    const ssm = { send: async () => ({ Parameter: { Value: JSON.stringify(entry) } }) };
    const chime = { send: async () => ({ ChannelMembership: { Member: { Name: 'Ops' } } }) };
    const d = vendDeps(config(), k, { ssm, secrets: {} as any, doc: {} as any, sts: {} as any, lambda: {} as any, chime, messagingWith: () => ({} as any) });
    expect(await d.assistantMember!('ops', ROOM)).toBeNull();
    entry = { status: 'active', botArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/bot/x' };
    expect(await d.assistantMember!('ops', ROOM)).toBeNull();
  });
});

describe('the vend\'s role', () => {
  it('reads each declared assistant\'s own directory entry, and no other', () => {
    const slack = { id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0ADVISOR', 'A0PLATFORM'], assistants: { ops: 'A0OPS', advisor: 'A0ADVISOR' }, platformAppId: 'A0PLATFORM' } };
    const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [slack] } });
    const stack = new ConnectorsStack(app, 'Connectors', {
      env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
      identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
      offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
    });
    const res = Template.fromStack(stack).toJSON().Resources as Record<string, { Type: string; Properties: any }>;
    const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
    const vend = Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith('PersonVendRolepremium'))!;
    const statements = Object.values(res)
      .filter((r) => r.Type === 'AWS::IAM::Policy' && list(r.Properties.Roles).some((x: any) => x?.Ref === vend))
      .flatMap((r) => list(r.Properties.PolicyDocument.Statement))
      .concat(list(res[vend].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement)));
    const read = statements.find((s: any) => s.Sid === 'ItsAssistantsDirectoryEntries');
    expect(read.Action).toBe('ssm:GetParameter');
    expect(list(read.Resource).map((r) => JSON.stringify(r))).toEqual([
      expect.stringMatching(/:parameter\/[^"]*\/assistant-directory\/advisor"$/),
      expect.stringMatching(/:parameter\/[^"]*\/assistant-directory\/ops"$/),
    ]);
    // No other statement reaches the directory.
    expect(statements.filter((s: any) => JSON.stringify(s.Resource ?? '').includes('assistant-directory'))).toEqual([read]);
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties.Environment ?? {}).includes('PERSON_VEND'))!;
    expect(JSON.stringify(fn.Properties.Environment)).toContain('assistantDirectoryRoot');
    // A MEMBER THE PLATFORM CANNOT NAME is told to the operators: `ae.alert` on the admin notice bus, and no other source or bus.
    const alerts = statements.filter((s: any) => list(s.Action).includes('events:PutEvents'));
    expect(alerts).toHaveLength(1);
    expect(alerts[0].Condition).toEqual({ StringEquals: { 'events:source': ['ae.alert'], 'events:detail-type': ['surface-member-unidentified'] } });
    expect(JSON.stringify(alerts[0].Resource)).toMatch(/:event-bus\/agent-echelon-admin-notices"/);
    expect(JSON.stringify(fn.Properties.Environment)).toContain('ALERT_INSTANCE');
  });
});
