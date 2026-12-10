/**
 * A SURFACE MESSAGE FROM AN UNLINKED ACCOUNT POSTS NOTHING, AND A LINKED ONE POSTS ONLY AS ITS PERSON, ONLY FROM VERIFIED EVIDENCE
 * (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-PERSON-MESSAGES sections 6.2 to 6.4 and 8, "Option B, unit").
 *
 * The person vend's decision (`decideQueuedDelivery`) and its handler (`connector-person-vend.ts`), with every effect faked:
 *  - a verified message from a linked, admitted member of the conversation its channel is bound to posts once, as that person,
 *    on a session minted for it with the four tags, under the grant key as its `ClientRequestToken`, with the text the extractor
 *    returned, and the grant records the post;
 *  - DENY, each posting nothing and DELETED (never retried): a bad signature, a body differing from the signed bytes, another
 *    connector's secret, a stale timestamp (measured at the ingress's `receivedAt`), a future `receivedAt`, a message from another
 *    connector's queue, an undeclared workspace or app (verified), a non-message or bot message, an unlinked vendor user, a pending
 *    or refused person, an unresolved conversation, a conversation of another classification, a non-member, non-text and too-long
 *    extractor output, a verified workspace or person over its limit, a replay of a posted key (also long after the window), a
 *    `url_verification` on the queue, and a kind not built (a button press, a command);
 *  - a conversation the message names is ignored: only the bound channel decides;
 *  - a store, the secret, STS, the kill switch or the post failing leaves the message for its retry, and a retry of a claimed,
 *    unposted key posts under the same `ClientRequestToken`, only as the person and into the conversation the claim recorded;
 *  - DENY: the connector's kill switch on, a `receivedAt` older than the queue keeps a delivery, a Slack Connect user of an
 *    undeclared workspace and a message with no `ts` each post nothing; the watch and the link each carry the verified workspace,
 *    the watch lives in its own key family, and one Slack message delivered by two declared apps posts once;
 *  - the handshake alias answers a challenge only for a verified request, and the unqualified function serves no handshake;
 *  - nothing is parsed before the signature holds.
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, grantKeyOf, slackChannelWatchKey, slackSubjectOf, answerHandshake, VEND_MAX_AGE_MS, type VendDeps, type GrantRecord, type PersonPost } from '../../lambda/src/lib/connectors/person-vend';
import { route, vendDeps, type PersonVendConfig } from '../../lambda/src/connector-person-vend';
import { extractText } from '../../lambda/src/connector-extract';
import { __resetKillSwitchCacheForTests } from '../../lambda/src/lib/guest-abuse';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'signing-secret-of-slack-premium';
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-checkout-1`;
const PERSON = `${APP}/user/person-jordan`;
const CONNECTOR = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };

const body = (over: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => JSON.stringify({
  type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0123ABCD',
  event: { type: 'message', user: 'U0JORDAN', channel: 'C0INCIDENT', text: 'rolling back the checkout deploy', ts: '1800000000.000100', ...event }, ...over,
});
const sign = (raw: string, secret = SECRET, ts = TS) => `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
const message = (raw = body(), over: Record<string, unknown> = {}) => ({
  v: 1, connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), signature: sign(raw), timestamp: TS, receivedAt: NOW, ...over,
});

interface World {
  posted: PersonPost[];
  grants: Map<string, { record: GrantRecord; state: 'pending' | 'posted'; messageId?: string }>;
  limits: { workspace: boolean; user: boolean };
  person: ParticipantOutcome;
  watch: { room: string; classification: string } | null;
  member: boolean;
  extracted: unknown;
  fail: string | null;
  parsedBeforeVerified: boolean;
  watchKeys: string[];
  subjects: string[];
  paused: boolean | 'unreadable';
  notices: Array<{ teamId: string; call: any }>;
  /** Each declared app's signing secret, where the connector declares several (Slack issues one per app). */
  secrets?: string;
}
let w: World;
const KEY = grantKeyOf('C0INCIDENT', '1800000000.000100');
const deps = (): VendDeps => ({
  now: () => NOW,
  paused: async () => { if (w.paused === 'unreadable') throw new Error('denied'); return w.paused; },
  signingSecret: async () => { if (w.fail === 'secret') throw new Error('denied'); return w.secrets ?? SECRET; },
  underLimit: async (scope) => { if (w.fail === 'limit') throw new Error('down'); return w.limits[scope]; },
  person: async (_c, subject) => { w.subjects.push(subject); return w.person; },
  conversationOf: async (key) => { w.watchKeys.push(key); if (w.fail === 'store') throw new Error('down'); return w.watch; },
  isMember: async () => w.member,
  extract: async (_kind, raw) => (w.extracted === undefined ? extractText({ kind: 'events', body: raw }) : w.extracted),
  claimGrant: async (key, record) => {
    const row = w.grants.get(key);
    if (!row) { w.grants.set(key, { record, state: 'pending' }); return { state: 'new' }; }
    return row.state === 'posted' ? { state: 'posted' } : { state: 'pending', person: row.record.person, conversation: row.record.conversation };
  },
  recordPosted: async (key, messageId) => { const row = w.grants.get(key)!; row.state = 'posted'; row.messageId = messageId; },
  postAsPerson: async (post) => { if (w.fail === 'post') { w.fail = null; throw new Error('throttled'); } w.posted.push(post); return `msg-${w.posted.length}`; },
  notice: async (teamId, call) => { w.notices.push({ teamId, call }); },
  noticeText: (form) => `[surface-refusal ${form}]`,
  mintLink: async () => null,
  pressTask: async () => ({ ok: false }),
});
const decide = (m: unknown = message()) => decideQueuedDelivery(m, CONNECTOR, APP, deps());

beforeEach(() => {
  w = {
    posted: [], grants: new Map(), limits: { workspace: true, user: true },
    person: { role: 'sender', state: 'admitted', personArn: PERSON }, watch: { room: ROOM, classification: 'premium' }, member: true,
    extracted: undefined, fail: null, parsedBeforeVerified: false, watchKeys: [], subjects: [], paused: false, notices: [],
  };
});

describe('a verified message from a linked member', () => {
  it('posts once, as that person, into the conversation its channel is bound to, under the grant key', async () => {
    const out = await decide();
    expect(out).toEqual({ disposition: 'posted', messageId: 'msg-1', key: KEY });
    expect(w.posted).toEqual([{
      personArn: PERSON, channelArn: ROOM, classification: 'premium', text: 'rolling back the checkout deploy',
      clientRequestToken: KEY, via: 'slack', connectorId: 'slack-premium', onPosted: expect.any(Function),
    }]);
    // The channel's binding and the person's link each carry the verified workspace.
    expect(w.watchKeys).toEqual(['watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT']);
    expect(w.watchKeys).toEqual([slackChannelWatchKey('premium', 'slack-premium', 'T0STRATUM', 'C0INCIDENT')]);
    expect(w.subjects).toEqual([slackSubjectOf('T0STRATUM', 'U0JORDAN')]);
    const row = w.grants.get(KEY)!;
    expect(row).toMatchObject({ state: 'posted', messageId: 'msg-1', record: { person: PERSON, conversation: ROOM, classification: 'premium', via: 'slack', ingressReceived: NOW } });
    // The grant holds who and where, never the words.
    expect(JSON.stringify(row)).not.toContain('rolling back');
  });

  it('ignores any conversation the message names: only the bound channel decides', async () => {
    const out = await decide(message(body({ conversation: `${APP}/channel/someone-elses`, channel: 'C0OTHER' })));
    expect(out.disposition).toBe('posted');
    expect(w.posted[0].channelArn).toBe(ROOM);
  });

  it('a Slack Connect user of a declared workspace is linked under their own workspace', async () => {
    const out = await decideQueuedDelivery(message(body({}, { user_team: 'T0PARTNER' })), { ...CONNECTOR, teamIds: ['T0STRATUM', 'T0PARTNER'] }, APP, deps());
    expect(out.disposition).toBe('posted');
    expect(w.subjects).toEqual(['T0PARTNER:U0JORDAN']);
    expect(w.watchKeys).toEqual([slackChannelWatchKey('premium', 'slack-premium', 'T0STRATUM', 'C0INCIDENT')]);
  });

  it('one Slack message delivered by two declared apps posts once', async () => {
    const twoApps = { ...CONNECTOR, appIds: ['A0OPS', 'A0OTHER'] };
    // EACH APP SIGNS WITH ITS OWN SECRET.
    w.secrets = JSON.stringify({ A0OPS: SECRET, A0OTHER: 'signing-secret-of-the-other-app' });
    expect((await decideQueuedDelivery(message(), twoApps, APP, deps())).disposition).toBe('posted');
    const second = body({ api_app_id: 'A0OTHER', event_id: 'Ev0999ZZZZ' });
    expect(await decideQueuedDelivery(message(second, { signature: sign(second, 'signing-secret-of-the-other-app') }), twoApps, APP, deps())).toEqual({ disposition: 'refused', reason: 'replay' });
    expect(w.posted).toHaveLength(1);
  });
});

describe('DENY: everything else posts nothing and is deleted, never retried', () => {
  const raw = body();
  it.each([
    ['a bad signature', message(raw, { signature: 'v0=' + '0'.repeat(64) }), 'bad-signature'],
    ['a body differing from the signed bytes', message(raw, { body: Buffer.from(raw.replace('rolling', 'Rolling')).toString('base64') }), 'bad-signature'],
    ["another connector's secret", message(raw, { signature: sign(raw, 'another-connectors-secret') }), 'bad-signature'],
    ['unsigned', message(raw, { signature: '' }), 'unsigned'],
    ['a stale timestamp at the ingress', message(raw, { timestamp: String(NOW / 1000 - 400), signature: sign(raw, SECRET, String(NOW / 1000 - 400)) }), 'stale'],
    ['a receivedAt in the future', message(raw, { receivedAt: NOW + 120_000 }), 'future'],
    // A direct invoke supplying an old receivedAt, re-dated to verify there: held to the window a queued delivery has.
    ['a receivedAt older than the queue keeps a delivery', message(raw, { receivedAt: NOW - VEND_MAX_AGE_MS - 1 }), 'expired'],
    ["another connector's queue", message(raw, { connectorId: 'slack-basic' }), 'connector-mismatch'],
    ['a slash command (not built)', message(raw, { kind: 'commands' }), 'kind-not-built'],
    ['a verified body that is not an interaction, on the interactions kind', message(raw, { kind: 'interactions' }), 'not-an-interaction'],
  ])('%s', async (_why, m, reason) => {
    expect(await decide(m)).toEqual({ disposition: 'refused', reason });
    expect(w.posted).toEqual([]);
  });

  it.each([
    ['an undeclared workspace', body({ team_id: 'T0OTHER' }), 'undeclared-workspace'],
    // NAMING ANOTHER APP THAN THE ONE WHOSE SECRET SIGNED IT, an undeclared one included.
    ['an undeclared app', body({ api_app_id: 'A0FORGED' }), 'app-mismatch'],
    ['no event id', body({ event_id: undefined }), 'no-event-id'],
    ['a bot message', body({}, { bot_id: 'B0BOT' }), 'not-a-person-message'],
    ['an edited message (a subtype)', body({}, { subtype: 'message_changed' }), 'not-a-person-message'],
    ['a reaction, not a message', body({}, { type: 'reaction_added' }), 'not-a-person-message'],
    ['url_verification on the queue', JSON.stringify({ type: 'url_verification', challenge: 'x' }), 'url-verification-on-queue'],
    ['a Slack Connect user of an undeclared workspace', body({}, { user_team: 'T0OUTSIDE' }), 'undeclared-workspace'],
    ['a malformed user_team', body({}, { user_team: 7 }), 'undeclared-workspace'],
    ['a message with no ts', body({}, { ts: undefined }), 'no-message-ts'],
  ])('%s, verified', async (_why, b, reason) => {
    expect(await decide(message(b))).toEqual({ disposition: 'refused', reason });
    expect(w.posted).toEqual([]);
  });

  it.each([
    ['an unlinked vendor user', () => { w.person = { role: 'sender', state: 'unresolved' }; }, 'unlinked'],
    ['a pending person', () => { w.person = { role: 'sender', state: 'pending' }; }, 'pending'],
    ['a person not cleared for the classification', () => { w.person = { role: 'sender', state: 'refused', personArn: PERSON }; }, 'not-admitted'],
    ['an unresolved conversation', () => { w.watch = null; }, 'unresolved-conversation'],
    ['a conversation of another classification', () => { w.watch = { room: ROOM, classification: 'standard' }; }, 'other-classification'],
    ['a non-member', () => { w.member = false; }, 'not-a-member'],
    ['non-text extractor output', () => { w.extracted = { text: 'x' }; }, 'not-text'],
    ['empty extractor output', () => { w.extracted = '   '; }, 'not-text'],
    ['a message past the limit of the vend (a long one is posted in parts)', () => { w.extracted = 'x'.repeat(40_001); }, 'too-long'],
    ['a verified workspace over its limit', () => { w.limits.workspace = false; }, 'rate_limited'],
    ['a verified person over their limit', () => { w.limits.user = false; }, 'rate_limited'],
    ["the connector's kill switch on", () => { w.paused = true; }, 'paused'],
  ])('%s', async (_why, set, reason) => {
    set();
    expect(await decide()).toEqual({ disposition: 'refused', reason });
    expect(w.posted).toEqual([]);
  });

  it.each([
    ['unlinked', () => { w.person = { role: 'sender', state: 'unresolved' }; }],
    ['notMember', () => { w.member = false; }],
  ])('the sender of a message that posts nothing is told why, privately, in the words of a template (%s)', async (form, set) => {
    set();
    await decide();
    // An unlinked sender is answered with the app's link button.
    expect(w.notices).toEqual([{ teamId: 'T0STRATUM', call: { op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text: `[surface-refusal ${form}]`, ...(form === 'unlinked' ? { signIn: '[surface-refusal signIn]' } : {}), app: 'A0OPS' } }]);
    expect(w.posted).toEqual([]);
  });

  it('a replay of a posted key posts nothing, whenever it arrives', async () => {
    await decide();
    expect(await decide()).toEqual({ disposition: 'refused', reason: 'replay' });
    // Long after the window: re-signed for a later instant, the same event id is still the grant's.
    const later = NOW + 30 * 86_400_000;
    const resigned = { ...message(), timestamp: String(later / 1000), signature: sign(body(), SECRET, String(later / 1000)), receivedAt: later };
    const outcome = await decideQueuedDelivery(resigned, CONNECTOR, APP, { ...deps(), now: () => later });
    expect(outcome).toEqual({ disposition: 'refused', reason: 'replay' });
    expect(w.posted).toHaveLength(1);
  });

  it('nothing is parsed before the signature holds', async () => {
    const parse = jest.spyOn(JSON, 'parse');
    await decide(message('{not json', { signature: 'v0=' + '1'.repeat(64) }));
    expect(parse).not.toHaveBeenCalled();
    parse.mockRestore();
  });
});

describe('a failure that is not a refusal is retried, and posts once', () => {
  it.each([['the secret', 'secret'], ['a store', 'store'], ['the limit store', 'limit']])('%s that cannot answer leaves the message for its retry', async (_what, fail) => {
    w.fail = fail;
    const out = await decide();
    expect(out.disposition).toBe('retry');
    expect(w.posted).toEqual([]);
  });

  it('an unreadable kill switch leaves the message for its retry', async () => {
    w.paused = 'unreadable';
    expect(await decide()).toEqual({ disposition: 'retry', step: 'kill-switch' });
    expect(w.posted).toEqual([]);
  });

  it('a post that failed is retried under the same ClientRequestToken, and its grant records the one post', async () => {
    w.fail = 'post';
    expect((await decide()).disposition).toBe('retry');
    expect(w.grants.get(KEY)!.state).toBe('pending');
    expect((await decide()).disposition).toBe('posted');
    expect(w.posted.map((p) => p.clientRequestToken)).toEqual([KEY]);
  });

  it('the limits are spent once per message: a retry of a claimed message spends nothing, and the limits never drop it', async () => {
    let counted = 0;
    const counting = (): VendDeps => ({
      ...deps(),
      underLimit: async (scope) => { counted++; return w.limits[scope]; },
      grantOf: async (key) => { const row = w.grants.get(key); return row ? { state: row.state, person: row.record.person, conversation: row.record.conversation } : null; },
    });
    w.fail = 'post';
    expect((await decideQueuedDelivery(message(), CONNECTOR, APP, counting())).disposition).toBe('retry');
    expect(counted).toBe(2);
    // OVER THE LIMIT NOW: the claimed message is still posted on its retry, and spends nothing more.
    w.limits = { workspace: false, user: false };
    expect(await decideQueuedDelivery(message(), CONNECTOR, APP, counting())).toEqual({ disposition: 'posted', messageId: 'msg-1', key: KEY });
    expect(counted).toBe(2);
    // A MESSAGE NOT CLAIMED YET is held to them.
    expect(await decideQueuedDelivery(message(body({}, { ts: '1800000000.000200' })), CONNECTOR, APP, counting())).toEqual({ disposition: 'refused', reason: 'rate_limited' });
  });

  it.each([
    ['another conversation', () => { w.watch = { room: `${APP}/channel/inc-elsewhere`, classification: 'premium' }; }],
    ['another person', () => { w.person = { role: 'sender', state: 'admitted', personArn: `${APP}/user/person-sam` }; }],
  ])('DENY: a retry that now resolves to %s than its claim recorded posts nothing', async (_why, change) => {
    w.fail = 'post';
    expect((await decide()).disposition).toBe('retry');
    change();
    expect(await decide()).toEqual({ disposition: 'refused', reason: 'grant-mismatch' });
    expect(w.posted).toEqual([]);
  });
});

describe('the handshake, answered by the vend alone', () => {
  const handshake = JSON.stringify({ type: 'url_verification', challenge: 'abc123', token: 't' });
  const req = (over: Record<string, unknown> = {}) => ({ connectorId: 'slack-premium', body: Buffer.from(handshake).toString('base64'), signature: sign(handshake), timestamp: TS, ...over });

  it('answers the challenge for a verified request', async () => {
    expect(await answerHandshake(req(), CONNECTOR, { now: () => NOW, signingSecret: async () => SECRET })).toBe('abc123');
  });

  it.each([
    ['a bad signature', { signature: 'v0=' + '0'.repeat(64) }],
    ['a stale timestamp', { timestamp: String(NOW / 1000 - 600), signature: sign(handshake, SECRET, String(NOW / 1000 - 600)) }],
    ['another connector', { connectorId: 'slack-basic' }],
  ])('DENY: %s is answered nothing', async (_why, over) => {
    expect(await answerHandshake(req(over), CONNECTOR, { now: () => NOW, signingSecret: async () => SECRET })).toBeNull();
  });
});

describe('the handler serves its queue and its handshake alias, and nothing else', () => {
  const CONFIG: PersonVendConfig = {
    classification: 'premium', appInstanceArn: APP, serviceAdminArn: `${APP}/user/ae-admin`, personRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-person-premium',
    extractorFunction: 'ae-extract-premium', grantTable: 'grants', abuseTableParameter: '/ae/abuse', channelContextParameter: '/ae/channel-context',
    taskRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-task-premium', personApiUrlParameter: '/ae/person-api-url', surfaceLinkTable: 'ae-surface-link-tokens', appUrl: 'https://chat.example.com',
    connectors: [{
      ...CONNECTOR, queueArn: 'arn:aws:sqs:us-east-1:111122223333:ae-slack-slack-premium.fifo', signingSecret: 'ae/connector/slack-premium/signing-secret', saltSecret: 'salt',
      killSwitchParameter: '/ae/connectors/slack-premium/ingress-kill-switch', surfaceSender: 'ae-surface-sender-slack-premium',
    }],
    perWorkspaceLimit: { max: 10, windowMinutes: 1 }, perUserLimit: { max: 10, windowMinutes: 1 },
  };
  const fn = 'arn:aws:lambda:us-east-1:111122223333:function:ae-person-vend-premium';
  const fakeClients = () => ({
    ssm: { send: async (cmd: any) => ({ Parameter: { Value: /kill-switch/.test(cmd.input.Name) ? JSON.stringify({ paused: false }) : 'abuse' } }) },
    secrets: { send: async () => ({ SecretString: SECRET }) },
    doc: { send: async () => ({}) }, sts: { send: async () => ({}) }, lambda: { send: async () => ({}) }, chime: { send: async () => ({}) },
    messagingWith: () => ({ send: async () => ({}) }),
    now: () => NOW,
  });

  it('DENY: the unqualified function serves no handshake, and the handshake alias serves no queue', async () => {
    await expect(route({ connectorId: 'slack-premium' }, { invokedFunctionArn: fn }, CONFIG, fakeClients())).rejects.toThrow(/its queues and its handshake alias alone/);
    expect(await route({ Records: [] }, { invokedFunctionArn: `${fn}:handshake` }, CONFIG, fakeClients())).toEqual({ challenge: null });
    await expect(route({ Records: [] }, { invokedFunctionArn: `${fn}:other` }, CONFIG, fakeClients())).rejects.toThrow(/alone/);
  });

  it('a record from a queue it does not serve is deleted unread, and an unverifiable one is deleted, not retried', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const forged = message(body(), { signature: 'v0=' + '0'.repeat(64) });
    const out = await route({ Records: [
      { messageId: 'a', body: JSON.stringify(forged), eventSourceARN: CONFIG.connectors[0].queueArn },
      { messageId: 'b', body: JSON.stringify(message()), eventSourceARN: 'arn:aws:sqs:us-east-1:111122223333:another.fifo' },
    ] }, { invokedFunctionArn: fn }, CONFIG, fakeClients());
    expect(out).toEqual({ batchItemFailures: [] });
    jest.restoreAllMocks();
  });

  it('the session is minted per message with the four tags, and the post bears the person, encoded, with the grant key', async () => {
    const calls: any[] = [];
    const clients = {
      ...fakeClients(),
      sts: { send: async (cmd: any) => { calls.push(['sts', cmd.input]); return { Credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't' } }; } },
      messagingWith: (creds: unknown) => ({ send: async (cmd: any) => { calls.push(['send', cmd.input, creds]); return { MessageId: 'm1' }; } }),
    };
    const d = vendDeps(CONFIG, CONFIG.connectors[0], clients);
    const id = await d.postAsPerson({ personArn: PERSON, channelArn: ROOM, classification: 'premium', text: 'a b', clientRequestToken: 'k'.repeat(64), via: 'slack', connectorId: 'slack-premium' });
    expect(id).toBe('m1');
    expect(calls[0]).toEqual(['sts', expect.objectContaining({
      RoleArn: CONFIG.personRoleArn, DurationSeconds: 900,
      Tags: [{ Key: 'person', Value: 'person-jordan' }, { Key: 'classification', Value: 'premium' }, { Key: 'conversation', Value: 'inc-checkout-1' }, { Key: 'via', Value: 'slack' }],
    })]);
    expect(calls[1][1]).toMatchObject({ ChannelArn: ROOM, ChimeBearer: PERSON, Content: 'a%20b', ClientRequestToken: 'k'.repeat(64), Type: 'STANDARD', Persistence: 'PERSISTENT' });
    // An index and a display hint, and no assurance: Metadata is member-writable, and the grant record is the record.
    expect(JSON.parse(calls[1][1].Metadata)).toEqual({ via: 'slack', connectorId: 'slack-premium', grant: 'k'.repeat(64), classification: 'premium' });
    expect(calls[1][2]).toEqual({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' });
    // A second post mints a second session: nothing is cached.
    await d.postAsPerson({ personArn: PERSON, channelArn: ROOM, classification: 'premium', text: 'c', clientRequestToken: 'j'.repeat(64), via: 'slack', connectorId: 'slack-premium' });
    expect(calls.filter((c) => c[0] === 'sts')).toHaveLength(2);
  });

  it('reads a Slack watch from the store its parameter names, and no other key family', async () => {
    const reads: any[] = [];
    const clients = {
      ...fakeClients(),
      ssm: { send: async (cmd: any) => { reads.push(['ssm', cmd.input.Name]); return { Parameter: { Value: 'ae-channel-context' } }; } },
      doc: { send: async (cmd: any) => { reads.push(['get', cmd.input]); return { Item: { room: ROOM, classification: 'premium' } }; } },
    };
    const d = vendDeps(CONFIG, CONFIG.connectors[0], clients);
    const key = slackChannelWatchKey('premium', 'slack-premium', 'T0STRATUM', 'C0INCIDENT');
    expect(await d.conversationOf(key)).toEqual({ room: ROOM, classification: 'premium' });
    expect(reads).toContainEqual(['get', { TableName: 'ae-channel-context', Key: { channelArn: key }, ConsistentRead: true }]);
    reads.length = 0;
    expect(await d.conversationOf('watch#ref#premium#slack-premium#C0INCIDENT')).toBeNull();
    expect(reads).toEqual([]);
  });

  it("reads the connector's kill switch: on is paused, unreadable throws for a retry", async () => {
    const at = (value: string | Error) => (__resetKillSwitchCacheForTests(), vendDeps(CONFIG, CONFIG.connectors[0], {
      ...fakeClients(),
      ssm: { send: async () => { if (value instanceof Error) throw value; return { Parameter: { Value: value } }; } },
    }));
    expect(await at(JSON.stringify({ paused: true })).paused('slack-premium')).toBe(true);
    expect(await at(JSON.stringify({ paused: false })).paused('slack-premium')).toBe(false);
    await expect(at(new Error('AccessDenied')).paused('slack-premium')).rejects.toThrow();
  });
});

describe('the extractor', () => {
  it('returns a plain message\'s text alone, and nothing for any other shape', () => {
    expect(extractText({ kind: 'events', body: body() })).toBe('rolling back the checkout deploy');
    expect(extractText({ kind: 'interactions', body: body() })).toBeNull();
    expect(extractText({ kind: 'events', body: '{' })).toBeNull();
    expect(extractText({ kind: 'events', body: JSON.stringify({ event: { type: 'message', text: 7 } }) })).toBeNull();
  });
});
