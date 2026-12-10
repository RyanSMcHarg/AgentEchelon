/**
 * A PRIVATE THREAD REPLY AND A LONG MESSAGE ARE ONE TURN OF THEIR PERSON (integrated edition PLAN, Phase 4b steps 1, 6 and 9).
 *
 *  - a reply in a member's private thread with the app is posted into that thread's conversation as a targeted message back to
 *    whoever spoke last there; a card pressed in that thread moves its task in that conversation;
 *  - DENY: a top-level direct message, or a reply in a thread no conversation binds, posts nothing;
 *  - a Slack message longer than one Amazon Chime SDK message is posted as that person in ordered parts sharing one response group,
 *    each under its own token, so a retry posts none twice; one past the vend's limit is refused;
 *  - the app's home shows an unlinked member the link button alone, and a linked member their account screen;
 *  - DENY: a thread whose watch is past its `ttl` (not yet removed by DynamoDB) routes nothing and posts nothing.
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, PERSON_TEXT_MAX, type VendDeps, type PersonPost } from '../../lambda/src/lib/connectors/person-vend';
import { vendDeps, type PersonVendConfig } from '../../lambda/src/connector-person-vend';
import { SLACK_CARD_ACTION } from '../../lambda/src/lib/client-surface/slack';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const OPS = `${APP}/bot/ops`;
const SECRET = 'sec';
const TS = '1800000000';
const NOW = 1_800_000_000_000;
const K = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };
const signed = (raw: string, kind = 'events') => ({ connectorId: 'slack-premium', kind, body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW });
const message = (event: Record<string, unknown>) => signed(JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0MSG1', event: { type: 'message', user: 'U0JORDAN', text: 'on it', ts: '1800000000.000500', ...event } }));

function vend(o: { watches?: Record<string, { room: string; classification: string; target?: string }>; person?: ParticipantOutcome; conversationOf?: VendDeps['conversationOf'] } = {}) {
  const posted: PersonPost[] = [];
  const watchKeys: string[] = [];
  const pressed: unknown[] = [];
  const notices: unknown[] = [];
  const watches = o.watches ?? {};
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => o.person ?? { role: 'sender', state: 'admitted', personArn: JORDAN },
    conversationOf: async (key) => { watchKeys.push(key); return o.conversationOf ? o.conversationOf(key) : watches[key] ?? null; },
    isMember: async () => true,
    extract: async (_k, raw) => JSON.parse(raw).event.text,
    claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async (p) => { posted.push(p); return 'msg-1'; },
    notice: async (_t, call) => { notices.push(call); }, noticeText: (f) => `[${f}]`, mintLink: async () => null,
    accountUrl: () => 'https://chat.example.com?settings=accounts',
    pressTask: async (p) => { pressed.push(p); return { ok: true }; },
  };
  return { posted, watchKeys, pressed, notices, decide: (m: unknown) => decideQueuedDelivery(m, K, APP, deps) };
}
const THREAD_KEY = 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:1800000000.000001';

describe('a member\'s private thread with the app', () => {
  it('a reply there is a targeted message back, in that thread\'s conversation', async () => {
    const v = vend({ watches: { [THREAD_KEY]: { room: ROOM, classification: 'premium', target: OPS } } });
    expect((await v.decide(message({ channel: 'D0JORDAN', thread_ts: '1800000000.000001' }))).disposition).toBe('posted');
    expect(v.watchKeys).toEqual([THREAD_KEY]);
    expect(v.posted).toEqual([expect.objectContaining({ personArn: JORDAN, channelArn: ROOM, text: 'on it', target: OPS })]);
  });

  it('a card pressed there moves its task in that conversation', async () => {
    const v = vend({ watches: { [THREAD_KEY]: { room: ROOM, classification: 'premium', target: OPS } } });
    const raw = new URLSearchParams({ payload: JSON.stringify({
      type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, channel: { id: 'D0JORDAN' },
      container: { type: 'message', channel_id: 'D0JORDAN', message_ts: '1800000000.000009', thread_ts: '1800000000.000001' },
      actions: [{ action_id: `${SLACK_CARD_ACTION}-resolved`, value: JSON.stringify({ t: 'task-1', s: 'confirm-resolve', c: 'resolved' }) }],
    }) }).toString();
    expect(await v.decide(signed(raw, 'interactions'))).toEqual({ disposition: 'answered', action: 'card-press' });
    expect(v.pressed).toEqual([{ personArn: JORDAN, channelArn: ROOM, taskId: 'task-1', state: 'confirm-resolve', choice: 'resolved' }]);
  });

  it.each([
    ['a top-level direct message', message({ channel: 'D0JORDAN' })],
    ['a reply in a thread no conversation binds', message({ channel: 'D0JORDAN', thread_ts: '1800000000.000777' })],
  ])('DENY: %s posts nothing', async (_why, m) => {
    const v = vend({ watches: { [THREAD_KEY]: { room: ROOM, classification: 'premium', target: OPS } } });
    expect(await v.decide(m)).toEqual({ disposition: 'refused', reason: 'unresolved-conversation' });
    expect(v.posted).toEqual([]);
  });
});

describe('a long Slack message is one turn of its person', () => {
  const CONFIG: PersonVendConfig = {
    classification: 'premium', appInstanceArn: APP, serviceAdminArn: `${APP}/user/ae-admin`, personRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-person-premium',
    extractorFunction: 'x', grantTable: 'g', abuseTableParameter: '/a', channelContextParameter: '/c', taskRoleArn: 'arn:aws:iam::111122223333:role/t', personApiUrlParameter: '/p',
    surfaceLinkTable: 's', connectors: [{ ...K, vendor: 'slack', queueArn: 'q', signingSecret: 's', saltSecret: 's', killSwitchParameter: '/k', surfaceSender: 'ae-surface-sender-slack-premium' }],
    perWorkspaceLimit: { max: 1, windowMinutes: 1 }, perUserLimit: { max: 1, windowMinutes: 1 },
  };

  it('is posted in ordered parts sharing one response group, each under its own token derived from the grant key', async () => {
    const sends: any[] = [];
    const assumed: any[] = [];
    const d = vendDeps(CONFIG, CONFIG.connectors[0], {
      ssm: { send: async () => ({}) }, secrets: { send: async () => ({}) }, doc: { send: async () => ({}) }, lambda: { send: async () => ({}) }, chime: { send: async () => ({}) },
      sts: { send: async (cmd: any) => { assumed.push(cmd.input); return { Credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't' } }; } },
      messagingWith: () => ({ send: async (cmd: any) => { sends.push(cmd.input); return { MessageId: `m-${sends.length}` }; } }),
    });
    const long = 'word '.repeat(2000);
    expect(await d.postAsPerson({ personArn: JORDAN, channelArn: ROOM, classification: 'premium', text: long, clientRequestToken: 'k'.repeat(64), via: 'slack', connectorId: 'slack-premium' })).toEqual({ messageId: 'm-1', parts: sends.map((_s, i) => `m-${i + 1}`) });
    expect(sends.length).toBeGreaterThan(1);
    expect(sends.every((s) => s.ChimeBearer === JORDAN && s.ChannelArn === ROOM)).toBe(true);
    // A POST'S SESSION IS NARROWED TO THE SEND ALONE: the posting role's update and redaction, which a change uses, are not in it.
    expect(assumed).toHaveLength(1);
    const narrowed = JSON.stringify(JSON.parse(assumed[0].Policy));
    expect(narrowed).toContain('chime:SendChannelMessage');
    expect(narrowed).not.toMatch(/UpdateChannelMessage|RedactChannelMessage/);
    expect(sends[0].ClientRequestToken).toBe('k'.repeat(64));
    const tokens = new Set(sends.map((s) => s.ClientRequestToken));
    expect(tokens.size).toBe(sends.length);
    const later = sends.slice(1).map((s) => JSON.parse(s.Metadata));
    // EACH PART NAMES THE GRANT, as part 1 does.
    expect(later.every((m) => m.grant === 'k'.repeat(64))).toBe(true);
    expect(later.map((m) => m.part)).toEqual(sends.slice(1).map((_s, i) => i + 2));
    expect(new Set(later.map((m) => m.responseGroup)).size).toBe(1);
    expect(later.every((m) => m.parentMessageId === 'm-1' && m.continuation === true && m.totalParts === sends.length)).toBe(true);
    // Every word is posted, in order (the splitter trims whitespace at each boundary).
    expect(sends.map((s) => decodeURIComponent(s.Content)).join('').replace(/\s+/g, '')).toBe(long.replace(/\s+/g, ''));
  });

  it('DENY: a message past the vend\'s limit is refused', async () => {
    const v = vend({ watches: { 'watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT': { room: ROOM, classification: 'premium' } } });
    expect(await v.decide(message({ channel: 'C0INCIDENT', text: 'x'.repeat(PERSON_TEXT_MAX + 1) }))).toEqual({ disposition: 'refused', reason: 'too-long' });
  });
});

describe('the app\'s home', () => {
  const opened = signed(JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0HOME1', event: { type: 'app_home_opened', user: 'U0JORDAN', channel: 'D0JORDAN', tab: 'home' } }));

  it('shows an unlinked member the link button alone', async () => {
    const v = vend({ person: { role: 'sender', state: 'unresolved' } });
    expect(await v.decide(opened)).toEqual({ disposition: 'answered', action: 'home' });
    expect(v.notices).toEqual([{ op: 'home', app: 'A0OPS', user: 'U0JORDAN', home: { text: '[home]', signIn: '[signIn]' } }]);
  });

  // PUBLISHED AS THE APP WHOSE HOME WAS OPENED (A0OPS), not as the platform's: a call naming no app is made as the platform app.
  it('shows a linked member their own account screen', async () => {
    const v = vend();
    await v.decide(opened);
    expect(v.notices).toEqual([{ op: 'home', app: 'A0OPS', user: 'U0JORDAN', home: { text: '[homeLinked]', open: { label: '[openAccount]', url: 'https://chat.example.com?settings=accounts' } } }]);
  });
});

describe('a private thread whose watch has expired', () => {
  const CONFIG: PersonVendConfig = {
    classification: 'premium', appInstanceArn: APP, serviceAdminArn: `${APP}/user/ae-admin`, personRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-person-premium',
    extractorFunction: 'x', grantTable: 'g', abuseTableParameter: '/a', channelContextParameter: '/c', taskRoleArn: 'arn:aws:iam::111122223333:role/t', personApiUrlParameter: '/p',
    surfaceLinkTable: 's', connectors: [{ ...K, vendor: 'slack', queueArn: 'q', signingSecret: 's', saltSecret: 's', killSwitchParameter: '/k', surfaceSender: 'ae-surface-sender-slack-premium' }],
    perWorkspaceLimit: { max: 1, windowMinutes: 1 }, perUserLimit: { max: 1, windowMinutes: 1 },
  };
  /** The vend's own watch read, driven through its real effects with a store holding one thread watch whose ttl is the one given. */
  const realRead = (ttl: number) => vendDeps(CONFIG, CONFIG.connectors[0], {
    ssm: { send: async () => ({ Parameter: { Value: 'ChannelContextTable' } }) }, secrets: { send: async () => ({}) },
    doc: { send: async (cmd: any) => ({ Item: cmd.input.Key?.channelArn === THREAD_KEY ? { channelArn: THREAD_KEY, room: ROOM, classification: 'premium', target: OPS, user: 'U0JORDAN', ttl } : undefined }) },
    lambda: { send: async () => ({}) }, chime: { send: async () => ({}) }, sts: { send: async () => ({}) }, messagingWith: () => ({ send: async () => ({}) }),
  }).conversationOf;
  const reply = message({ channel: 'D0JORDAN', thread_ts: '1800000000.000001' });
  const nowSeconds = Math.floor(Date.now() / 1000);

  it('DENY: a reply in a thread whose watch is past its ttl, but not yet removed, routes nothing and posts nothing', async () => {
    const read = realRead(nowSeconds - 60);
    expect(await read(THREAD_KEY)).toBeNull();
    const v = vend({ conversationOf: read });
    expect(await v.decide(reply)).toEqual({ disposition: 'refused', reason: 'unresolved-conversation' });
    expect(v.posted).toEqual([]);
  });

  it('the same reply, while the watch is within its ttl, is posted into its conversation (the control)', async () => {
    const v = vend({ conversationOf: realRead(nowSeconds + 86_400) });
    expect((await v.decide(reply)).disposition).toBe('posted');
    expect(v.posted).toEqual([expect.objectContaining({ channelArn: ROOM, target: OPS })]);
  });
});
