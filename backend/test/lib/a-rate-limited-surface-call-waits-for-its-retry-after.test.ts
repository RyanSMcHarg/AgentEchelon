/**
 * A RATE-LIMITED SURFACE CALL WAITS FOR ITS RETRY-AFTER, AND IS RETRIED (integrated edition PLAN, Phase 4b step 11).
 *
 * When Slack answers 429 with Retry-After (or its own `ratelimited`), the call is never a final refusal and never skipped:
 *  - the sender hands the limit back with the wait it asked for, within the cap, from the call itself and from every read the call
 *    rests on (a channel's privacy, the app's own user), never as `channel-unknown` or `not-a-removable-member`;
 *  - the durable deletes hold the queued delete back by its visibility timeout for that wait, and report it for its retry;
 *  - the vend takes a rate-limited notice as a retry carrying the wait (a refusal's notice and a link offer alike, never
 *    `notice-refused`), and holds its queued delivery back for it on its own queue;
 *  - the mirror queues the message for the bindings it was limited on, delayed by the wait, and its retry mirrors those alone, with
 *    no member's private copy said twice.
 */
import { createHmac } from 'crypto';
import {
  SURFACE_RETRY_AFTER_DEFAULT_SECONDS, SURFACE_RETRY_AFTER_MAX_SECONDS, mirrorMessage, refKey, retryAfterSeconds, rateLimitOf,
  type MirrorDeps, type MirroredMessage, type SurfaceCall, type SurfaceRef,
} from '../../lambda/src/lib/client-surface/surface';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { _resetSurfaceSenderCache, handleDeletes, handleSurfaceCall, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { SurfaceRateLimited, decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { route, vendDeps, type PersonVendConfig } from '../../lambda/src/connector-person-vend';
import { mirroredMessageOf, retryBodyOf, surfaceMirrorOnDelivery, surfaceMirrorRetries, type SurfaceMirrorConfig } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { surfaceWatchKey } from '../../lambda/src/lib/connectors/slack-keys';
import { serviceAdminArn } from '../../lambda/src/lib/chime/clients';
import type { MessageStreamEvent } from '../../lambda/src/lib/message-stream-event';
import { GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { GetChannelMessageCommand, ListChannelMembershipsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';
import { memoryRefs } from './surface-refs-fixture';
import { SURFACE_NOT_MIRRORED, SURFACE_RETRY_LOST } from '../../lambda/src/lib/client-surface/surface-audit';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const PRIYA = `${APP}/user/person-priya`;
const OPS = `${APP}/bot/ops`;
const SECRET = 'sec';
const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);

describe('the wait a Retry-After asks for', () => {
  it('is its seconds, at least one, at most the cap, an HTTP date measured from now, and the default where it is unreadable', () => {
    expect(retryAfterSeconds('12')).toBe(12);
    expect(retryAfterSeconds('0')).toBe(1);
    expect(retryAfterSeconds('86400')).toBe(SURFACE_RETRY_AFTER_MAX_SECONDS);
    expect(retryAfterSeconds(new Date(NOW + 45_000).toUTCString(), NOW)).toBe(45);
    expect(retryAfterSeconds(undefined)).toBe(SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    expect(retryAfterSeconds('soon')).toBe(SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    expect(SURFACE_RETRY_AFTER_MAX_SECONDS).toBe(900);
  });
});

describe('the sender hands a rate limit back, never a refusal', () => {
  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], platformAppId: 'A0OPS',
    botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks',
  };
  /** Every request answers from the table, by its method; a 429 carries its Retry-After. */
  const sender = (answers: Record<string, { status: number; body?: unknown; retryAfter?: string }>): SurfaceSenderDeps => ({
    paused: async () => false, token: async () => 'xoxb', watch: async () => ({ classification: 'premium' }), linked: async () => true,
    fetch: async (url) => {
      const method = url.split('/api/')[1];
      const a = answers[method] ?? { status: 200, body: method === 'auth.test' ? { ok: true, user_id: 'U0APPBOT' } : method === 'conversations.info' ? { ok: true, channel: { is_private: true } } : { ok: true, ts: '1800000000.000100' } };
      return { status: a.status, json: async () => a.body ?? {}, headers: { get: (h: string) => (h.toLowerCase() === 'retry-after' ? a.retryAfter ?? null : null) } };
    },
  });
  const post = { teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0INCIDENT', text: 'Rolled back.' } };

  it('DENY: a 429 on the call is the limit with its wait, never a refusal', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall(post, 'mirror', C, sender({ 'chat.postMessage': { status: 429, retryAfter: '7' } }))).toEqual({ ok: false, error: 'rate-limited', retryAfter: 7 });
  });

  it("Slack's own ratelimited answer is the same limit, with the default wait where no header names one", async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall(post, 'mirror', C, sender({ 'chat.postMessage': { status: 200, body: { ok: false, error: 'ratelimited' } } })))
      .toEqual({ ok: false, error: 'rate-limited', retryAfter: SURFACE_RETRY_AFTER_DEFAULT_SECONDS });
  });

  it('DENY: a 429 on a read the call rests on is the call\'s limit, never channel-unknown or not-a-removable-member', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall(post, 'mirror', C, sender({ 'conversations.info': { status: 429, retryAfter: '3' } }))).toEqual({ ok: false, error: 'rate-limited', retryAfter: 3 });
    _resetSurfaceSenderCache();
    const remove = { teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0STRANGER' } };
    expect(await handleSurfaceCall(remove, 'vend', C, sender({ 'auth.test': { status: 429, retryAfter: '4' } }))).toEqual({ ok: false, error: 'rate-limited', retryAfter: 4 });
  });

  it('the wait is capped', async () => {
    _resetSurfaceSenderCache();
    expect(rateLimitOf(await handleSurfaceCall(post, 'mirror', C, sender({ 'chat.postMessage': { status: 429, retryAfter: '99999' } })))).toBe(900);
  });

  it('a rate-limited durable delete is held back for its wait on its own queue and reported for its retry; a refused one is not delayed', async () => {
    _resetSurfaceSenderCache();
    const delayed: Array<[string | undefined, number]> = [];
    const record = { messageId: 'd-1', receiptHandle: 'rh-1', eventSourceARN: 'arn:aws:sqs:us-east-1:111122223333:ae-surface-deletes-slack-premium', body: JSON.stringify({ teamId: 'T0STRATUM', call: { op: 'delete', channel: 'C0INCIDENT', messageRef: '1800000000.000100' } }) };
    const deps = { ...sender({ 'chat.delete': { status: 429, retryAfter: '11' } }), delay: async (r: { receiptHandle?: string }, s: number) => { delayed.push([r.receiptHandle, s]); } };
    expect(await handleDeletes({ Records: [record] }, C, deps)).toEqual({ batchItemFailures: [{ itemIdentifier: 'd-1' }] });
    expect(delayed).toEqual([['rh-1', 11]]);
    delayed.length = 0;
    expect(await handleDeletes({ Records: [record] }, C, { ...sender({ 'chat.delete': { status: 500 } }), delay: deps.delay })).toEqual({ batchItemFailures: [{ itemIdentifier: 'd-1' }] });
    expect(delayed).toEqual([]);
  });
});

describe('the vend retries a rate-limited notice after its wait', () => {
  const sign = (raw: string) => `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`;
  const delivery = (kind: 'events' | 'interactions', raw: string) => ({ connectorId: 'slack-premium', kind, body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: sign(raw), receivedAt: NOW });
  const message = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0123ABCD', event: { type: 'message', user: 'U0STRANGER', channel: 'C0INCIDENT', text: 'hi', ts: '1800000000.000100' } });
  const linkPress = new URLSearchParams({ payload: JSON.stringify({ type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, actions: [{ action_id: 'ae-link-account' }] }) }).toString();
  const deps = (notice: VendDeps['notice']): VendDeps => ({
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => ({ role: 'sender', state: 'unresolved' }) as ParticipantOutcome, conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => false,
    extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined, postAsPerson: async () => 'x',
    notice, noticeText: (f) => `[${f}]`, mintLink: async () => 'https://chat.example.com?linkAccount=slack-premium.tok', pressTask: async () => ({ ok: false }),
  });
  const K = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };

  it('DENY: a refusal whose notice is rate-limited is retried with the wait, never sent another way or dropped', async () => {
    const sent: SurfaceCall[] = [];
    const out = await decideQueuedDelivery(delivery('events', message), K, APP, deps(async (_t, call) => { sent.push(call); throw new SurfaceRateLimited(9); }));
    expect(out).toEqual({ disposition: 'retry', step: 'SurfaceRateLimited', retryAfter: 9 });
    // ONE TRY: the private-conversation fallback is never taken for a rate limit.
    expect(sent).toHaveLength(1);
  });

  it('DENY: a rate-limited link offer is retried, never refused as final', async () => {
    const out = await decideQueuedDelivery(delivery('interactions', linkPress), K, APP, deps(async () => { throw new SurfaceRateLimited(5); }));
    expect(out).toEqual({ disposition: 'retry', step: 'SurfaceRateLimited', retryAfter: 5 });
  });

  it('a notice refused for another reason stays as it was: the fallback, then the refusal', async () => {
    const sent: SurfaceCall[] = [];
    const out = await decideQueuedDelivery(delivery('events', message), K, APP, deps(async (_t, call) => { sent.push(call); throw new Error('not_in_channel'); }));
    expect(out).toEqual({ disposition: 'refused', reason: 'unlinked' });
    expect(sent.map((c) => c.op)).toEqual(['ephemeral', 'private-thread']);
  });

  const CONFIG: PersonVendConfig = {
    classification: 'premium', appInstanceArn: APP, serviceAdminArn: `${APP}/user/ae-admin`, personRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-person-premium',
    extractorFunction: 'ae-extract-premium', grantTable: 'grants', abuseTableParameter: '/ae/abuse', channelContextParameter: '/ae/channel-context',
    taskRoleArn: 'arn:aws:iam::111122223333:role/ae-connector-task-premium', personApiUrlParameter: '/ae/person-api-url', surfaceLinkTable: 'ae-surface-link-tokens', appUrl: 'https://chat.example.com',
    connectors: [{
      ...K, queueArn: 'arn:aws:sqs:us-east-1:111122223333:ae-slack-slack-premium.fifo', signingSecret: 'ae/connector/slack-premium/signing-secret', saltSecret: 'salt',
      killSwitchParameter: '/ae/connectors/slack-premium/ingress-kill-switch', surfaceSender: 'ae-surface-sender-slack-premium',
    }],
    perWorkspaceLimit: { max: 10, windowMinutes: 1 }, perUserLimit: { max: 10, windowMinutes: 1 },
  };
  const clients = (sqs: unknown[]) => ({
    ssm: { send: async (cmd: any) => ({ Parameter: { Value: /kill-switch/.test(cmd.input.Name) ? JSON.stringify({ paused: false }) : 'abuse' } }) },
    secrets: { send: async () => ({ SecretString: SECRET }) },
    doc: { send: async () => ({}) }, sts: { send: async () => ({}) }, chime: { send: async () => ({}) },
    // THE SENDER answers every call rate-limited, with its wait.
    lambda: { send: async () => ({ Payload: Buffer.from(JSON.stringify({ ok: false, error: 'rate-limited', retryAfter: 13 })) }) },
    messagingWith: () => ({ send: async () => ({}) }),
    sqs: { send: async (cmd: any) => { sqs.push(cmd.input); return {}; } },
    now: () => NOW,
  });

  it("the notice effect throws the sender's rate limit as its own error, with the wait", async () => {
    const d = vendDeps(CONFIG, CONFIG.connectors[0], clients([]));
    await expect(d.notice('T0STRATUM', { op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0X', text: 'x' })).rejects.toMatchObject({ name: 'SurfaceRateLimited', retryAfter: 13 });
  });

  it('the queued delivery is held back on its own queue for the wait and reported for its retry', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sqs: any[] = [];
    const out = await route({ Records: [{ messageId: 'q-1', receiptHandle: 'rh-q', eventSourceARN: CONFIG.connectors[0].queueArn, body: JSON.stringify(delivery('interactions', linkPress)) }] },
      { invokedFunctionArn: 'arn:aws:lambda:us-east-1:111122223333:function:ae-person-vend-premium' }, CONFIG, clients(sqs));
    expect(out).toEqual({ batchItemFailures: [{ itemIdentifier: 'q-1' }] });
    expect(sqs).toEqual([{ QueueUrl: 'https://sqs.us-east-1.amazonaws.com/111122223333/ae-slack-slack-premium.fifo', ReceiptHandle: 'rh-q', VisibilityTimeout: 13 }]);
    jest.restoreAllMocks();
  });
});

describe('the mirror retries the bindings it was limited on, once each', () => {
  const B = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };
  const B2 = { ...B, connectorId: 'slack-other', channelId: 'C0OTHER' };
  const world = (limitFor: (call: SurfaceCall) => boolean) => {
    const calls: Array<{ b: string; call: SurfaceCall }> = [];
    const refs = new Map<string, SurfaceRef>();
    const deps: MirrorDeps = {
      bindingsOf: async () => [B, B2],
      conversationMembers: async () => [JORDAN, PRIYA],
      personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : u === 'U0PRIYA' ? PRIYA : null),
      accountOf: async (_b, p) => (p === JORDAN ? 'U0JORDAN' : 'U0PRIYA'),
      admits: async () => 'admitted' as const,
      call: async (b, call) => {
        calls.push({ b: b.channelId, call });
        if (call.op === 'members') return { ok: true, members: ['U0APPBOT', 'U0JORDAN', 'U0PRIYA'] };
        if (limitFor(call)) return { ok: false, error: 'rate-limited', retryAfter: 6 };
        if (call.op === 'private-thread') return { ok: true, messageRef: `1800000000.0001${call.user === 'U0JORDAN' ? '1' : '2'}0`, channel: `D0${call.user.slice(2)}` };
        return { ok: true, messageRef: '1800000000.000300' };
      },
      refs: memoryRefs(refs),
      textOf: async () => null,
      cameFromSurface: async () => false,
      threadUser: async () => 'U0JORDAN',
    };
    return { deps, calls, refs };
  };
  const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS, text: 'Rolled back.', targets: [], ...over });

  it('a retry names its bindings, and the others are left alone', async () => {
    const w = world(() => false);
    const out = await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-other/C0OTHER'] });
    expect(out).toEqual([{ binding: 'slack-other/C0OTHER', mirrored: 'post' }]);
    expect(w.calls.every((c) => c.b === 'C0OTHER')).toBe(true);
  });

  it("DENY: a targeted message's retry reaches the member it missed, and the member who has their copy gets no second one", async () => {
    let limitPriya = true;
    const w = world((call) => limitPriya && call.op === 'post' && call.channel === 'D0PRIYA');
    await mirrorMessage(msg({ targets: [JORDAN, PRIYA] }), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    const posts = () => w.calls.filter((c) => c.call.op === 'post').map((c) => (c.call as { channel: string }).channel);
    expect(posts()).toEqual(['D0JORDAN', 'D0PRIYA']);
    limitPriya = false;
    await mirrorMessage(msg({ targets: [JORDAN, PRIYA] }), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(posts()).toEqual(['D0JORDAN', 'D0PRIYA', 'D0PRIYA']);
    expect(w.refs.get(refKey(B, 'm-1'))?.copies?.map((c) => c.channel)).toEqual(['D0JORDAN', 'D0PRIYA']);
    // AND A THIRD DELIVERY SAYS NOTHING MORE.
    await mirrorMessage(msg({ targets: [JORDAN, PRIYA] }), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(posts()).toHaveLength(3);
  });

  it("DENY: a member's private copy whose index row cannot be written is taken back in that member's thread, and the copies indexed before it stand", async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const w = world(() => false);
    const set = w.deps.refs.set;
    w.deps.refs.set = async (k, v) => {
      if (k === refKey(B, 'm-1') && v.copies?.some((c) => c.channel === 'D0PRIYA')) throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
      await set(k, v);
    };
    const out = await mirrorMessage(msg({ targets: [JORDAN, PRIYA] }), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(out).toEqual([{ binding: 'slack-premium/C0INCIDENT', mirrored: 'refused', reason: 'index-unwritten' }]);
    const said = w.calls.filter((c) => c.call.op === 'post' || c.call.op === 'delete').map((c) => [c.call.op, (c.call as { channel: string }).channel]);
    expect(said).toEqual([['post', 'D0JORDAN'], ['post', 'D0PRIYA'], ['delete', 'D0PRIYA']]);
    expect(w.calls.find((c) => c.call.op === 'delete')?.call).toMatchObject({ thread: '1800000000.000120', messageRef: '1800000000.000300' });
    expect(w.refs.get(refKey(B, 'm-1'))?.channel).toBe('D0JORDAN');
    jest.restoreAllMocks();
  });

  it('DENY: a read that fails after the post was claimed (a throttle) gives the claim back and retries the message at that binding, which then says it once', async () => {
    const w = world(() => false);
    const later: string[] = [];
    w.deps.later = (b) => { later.push(b.channelId); };
    const members = w.deps.conversationMembers;
    let fails = 1;
    w.deps.conversationMembers = async (arn) => { if (fails-- > 0) throw Object.assign(new Error('throttled'), { name: 'ThrottledClientException' }); return members(arn); };
    const out = await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(out).toEqual([{ binding: 'slack-premium/C0INCIDENT', mirrored: 'refused', reason: 'ThrottledClientException' }]);
    expect(later).toEqual(['C0INCIDENT']);
    // THE RETRY CLAIMS THE ROW AT ONCE (it was given back) and says the message once.
    const retried = await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(retried).toEqual([{ binding: 'slack-premium/C0INCIDENT', mirrored: 'post' }]);
    expect(w.calls.filter((c) => c.call.op === 'post')).toHaveLength(1);
  });

  it('DENY: a retry body of another shape is dropped, and a retry with no configuration does nothing', async () => {
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const cfg = { channelContextParameter: '/cc', identitiesTable: 'I', grantsTablePrefix: 'g-', connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 's' }] };
    expect(await surfaceMirrorRetries({ Records: [{ messageId: 'r-1', body: '{"event":{},"only":["../../x"]}' }, { messageId: 'r-2', body: 'not json' }] }, cfg)).toEqual({ batchItemFailures: [] });
    expect(await surfaceMirrorRetries({ Records: [{ messageId: 'r-3', body: '{}' }] }, null)).toEqual({ batchItemFailures: [] });
    jest.restoreAllMocks();
  });
});

/**
 * THE RETRY CARRIES IDS ALONE, AND SAYS WHAT THE MESSAGE IS NOW. The bridge's own path, end to end, with fake clients: the queue body
 * names the conversation, the message and the bindings, never the words; the retry reads the message again from the Amazon Chime SDK
 * as the service admin, says nothing for one redacted or deleted while it waited, says the latest words of an edit, and follows a
 * removal that raced its post.
 */
describe('the mirror retry reads the message again, and the queue holds no words', () => {
  const SECRET_WORDS = 'the vault code is 4471';
  const CFG: SurfaceMirrorConfig = {
    channelContextParameter: '/cc', identitiesTable: 'Identities', grantsTablePrefix: 'grants-',
    retryQueueUrl: 'https://sqs.us-east-1.amazonaws.com/111122223333/ae-surface-mirror-retry',
    targetedRetryQueueUrl: 'https://sqs.us-east-1.amazonaws.com/111122223333/ae-surface-mirror-targeted-retry',
    connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 'ae-surface-sender-slack-premium' }],
  };
  const T1 = new Date(NOW + 1_000);
  const T2 = new Date(NOW + 2_000);

  /** The bridge's world: its channel-context rows, the stored message as the Amazon Chime SDK holds it, and the surface's answers. */
  // `people`: the conversation's members, each linked to the Slack account its `U0<NAME>` names (a targeted message's world).
  const bridge = (cfg: SurfaceMirrorConfig = CFG, people: string[] = []) => {
    const rows = new Map<string, Record<string, unknown>>([
      [ROOM, { surfaces: ['slack-premium#T0STRATUM#C0INCIDENT'] }],
      [surfaceWatchKey('slack', 'premium', 'slack-premium', 'T0STRATUM', 'C0INCIDENT'), { room: ROOM, classification: 'premium' }],
    ]);
    const stored: { content: string; redacted: boolean; gone: boolean; editedAt?: Date; afterReads?: number; then?: 'redacted' | 'gone'; metadata?: string } = { content: SECRET_WORDS, redacted: false, gone: false };
    let reads = 0;
    const said: SurfaceCall[] = [];
    const sqs: any[] = [];
    // CALLS THE SURFACE RATE-LIMITS: posts and updates, pins, and the app's own user as one sender reads it.
    const limit = { posts: 0, pins: 0, whoamiOf: '' };
    const invoked: string[] = [];
    // WHAT HAPPENS WHILE A POST IS IN FLIGHT: run once, before the surface takes it (a live event that lands first).
    const inFlight: { next?: () => Promise<void> } = {};
    const updates: any[] = [];
    // A MESSAGE'S INDEX ROW THAT CANNOT BE WRITTEN (the table throttling, or refusing).
    const index = { fails: false };
    // WHAT HAPPENS JUST BEFORE A TARGETED RETRY'S MEMBERS ARE MARKED: run once (a live edit that lands in that gap).
    const marking: { beforeTargets?: () => Promise<void> } = {};
    const clients = {
      // EVERY MEMBER IS ADMITTED HERE: what this file proves is the retry, not admission (`a-surface-member-no-longer-admitted-receives-nothing`).
      admit: async () => 'admitted' as const,
      ssm: { send: async () => ({ Parameter: { Value: 'channel-context' } }) },
      doc: {
        send: async (cmd: any) => {
          const i = cmd.input;
          // AS DYNAMODB REFUSES IT: a request that declares a name or a value none of its expressions reads is a ValidationException,
          // so a write the mock would accept but the table would not fails here too.
          const said = [i.UpdateExpression, i.ConditionExpression, i.ProjectionExpression, i.KeyConditionExpression, i.FilterExpression].filter(Boolean).join(' ');
          const unused = [...Object.keys(i.ExpressionAttributeNames ?? {}), ...Object.keys(i.ExpressionAttributeValues ?? {})]
            .filter((k) => !new RegExp(`${k.replace(/[$]/g, '\\$')}(?![A-Za-z0-9_])`).test(said));
          if (unused.length) throw Object.assign(new Error(`unused in expressions: ${unused.join(', ')}`), { name: 'ValidationException' });
          if (cmd instanceof GetCommand) {
            if (i.TableName !== 'channel-context') return {};
            const row = rows.get(i.Key.channelArn);
            return { Item: row ? { channelArn: i.Key.channelArn, ...row } : undefined };
          }
          const refused = () => Object.assign(new Error('failed'), { name: 'ConditionalCheckFailedException' });
          // AS DYNAMODB HOLDS EACH CONDITION: a message's row is claimed once while it names no copy, and given back only then.
          if (cmd instanceof PutCommand && i.TableName === 'channel-context') {
            const { channelArn, ...rest } = i.Item;
            const row = rows.get(channelArn);
            if (i.ConditionExpression === 'attribute_not_exists(channelArn) OR (attribute_not_exists(messageRef) AND claimedAt < :stale)'
              && row && (row.messageRef || !(typeof row.claimedAt === 'number' && row.claimedAt < i.ExpressionAttributeValues[':stale']))) throw refused();
            if (i.ConditionExpression === 'attribute_not_exists(messageRef)' && row?.messageRef) throw refused();
            rows.set(channelArn, rest);
          }
          if (cmd instanceof UpdateCommand && i.TableName === 'channel-context') {
            const row = rows.get(i.Key.channelArn);
            if (i.UpdateExpression === 'SET editedAt = :e') {
              // THE INSTANT is written only onto a row that names a message, and only forward.
              updates.push(i);
              const e = i.ExpressionAttributeValues[':e'];
              if (i.ConditionExpression !== 'attribute_exists(messageRef) AND (attribute_not_exists(editedAt) OR editedAt < :e)') throw new Error('an unconditioned write of the instant');
              if (!row?.messageRef || (row.editedAt != null && !(String(row.editedAt) < e))) throw refused();
              rows.set(i.Key.channelArn, { ...row, editedAt: e });
            } else if (String(i.UpdateExpression).startsWith('SET #f0')) {
              // A MESSAGE'S ROW BY ITS FIELDS (`refs.set`): those fields alone, the rest kept.
              if (index.fails && String(i.Key.channelArn).startsWith('surface-ref#')) throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' });
              const fields = Object.fromEntries(Object.entries(i.ExpressionAttributeNames as Record<string, string>).filter(([n]) => n.startsWith('#f')).map(([n, f]) => [f, i.ExpressionAttributeValues[n.replace('#f', ':v')]]));
              const { claimedAt: _claim, ...kept } = row ?? {};
              rows.set(i.Key.channelArn, { ...(String(i.UpdateExpression).includes('REMOVE #claimed') ? kept : row), ...fields });
            } else if (String(i.Key.channelArn).startsWith('surface-mark#')) {
              // A MESSAGE'S MARK by its fields; an edit's only forward, never over a removal; a retry's members only while no newer edit is.
              const values = i.ExpressionAttributeValues as Record<string, unknown>;
              const fields = Object.fromEntries(Object.entries(values).filter(([k]) => k !== ':carriedAt').map(([k, v]) => [k.slice(1), v]));
              const hook = fields.targets ? marking.beforeTargets : undefined;
              marking.beforeTargets = undefined;
              if (hook) await hook();
              const now = rows.get(i.Key.channelArn);
              const cond = i.ConditionExpression;
              if (cond === 'attribute_not_exists(#editedAt)') { if (now?.editedAt) throw refused(); }
              else if (cond === 'attribute_not_exists(#editedAt) OR #editedAt <= :carriedAt') { if (now?.editedAt && !(String(now.editedAt) <= String(values[':carriedAt']))) throw refused(); }
              else if (cond && (now?.removed || (now?.editedAt && !(String(now.editedAt) < String(fields.editedAt))))) throw refused();
              rows.set(i.Key.channelArn, { ...now, ...fields });
            }
          }
          // EACH MEMBER'S LINKED ACCOUNT, by the index on their person.
          if (cmd instanceof QueryCommand) {
            const person = String(i.ExpressionAttributeValues?.[':p'] ?? '');
            return { Items: people.includes(person) ? [{ issuerSubject: `slack-premium|T0STRATUM:U0${person.split('-').pop()!.toUpperCase()}`, personArn: person }] : [] };
          }
          return {};
        },
      },
      lambda: {
        send: async (cmd: any) => {
          const { call } = JSON.parse(Buffer.from(cmd.input.Payload).toString('utf8'));
          invoked.push(`${cmd.input.FunctionName} ${call.op}`);
          let a: unknown;
          if (call.op === 'whoami' && limit.whoamiOf && String(cmd.input.FunctionName).startsWith(limit.whoamiOf)) a = { ok: false, error: 'rate-limited', retryAfter: 9 };
          else if (call.op === 'whoami') a = { ok: true, self: 'U0APPBOT' };
          else if (call.op === 'pin' && limit.pins > 0) { limit.pins--; a = { ok: false, error: 'rate-limited', retryAfter: 4 }; }
          else if (call.op === 'members') a = { ok: true, members: ['U0APPBOT'] };
          else if (call.op === 'private-thread') a = { ok: true, messageRef: '1800000000.000110', channel: `D0${String(call.user).slice(2)}` };
          else if ((call.op === 'post' || call.op === 'update') && limit.posts > 0) { limit.posts--; a = { ok: false, error: 'rate-limited', retryAfter: 6 }; }
          else {
            const first = inFlight.next;
            inFlight.next = undefined;
            if (first) await first();
            said.push(call);
            a = { ok: true, messageRef: '1800000000.000300' };
          }
          return { Payload: Buffer.from(JSON.stringify(a)) };
        },
      },
      chime: {
        send: async (cmd: any) => {
          if (cmd instanceof ListChannelMembershipsCommand) return { ChannelMemberships: people.map((Arn) => ({ Member: { Arn } })) };
          if (cmd instanceof GetChannelMessageCommand) {
            // READ AS THE BRIDGE'S SERVICE IDENTITY, the grant it already holds.
            expect(cmd.input.ChimeBearer).toBe(serviceAdminArn());
            reads++;
            if (stored.afterReads !== undefined && reads > stored.afterReads) {
              if (stored.then === 'gone') stored.gone = true;
              if (stored.then === 'redacted') stored.redacted = true;
            }
            if (stored.gone) throw Object.assign(new Error('not found'), { name: 'NotFoundException' });
            return {
              ChannelMessage: {
                MessageId: 'm-1', Content: stored.redacted ? '' : stored.content, Redacted: stored.redacted, Type: 'STANDARD', Persistence: 'PERSISTENT',
                Sender: { Arn: OPS, Name: 'Ops' }, ...(stored.editedAt ? { LastEditedTimestamp: stored.editedAt } : {}), ...(stored.metadata ? { Metadata: stored.metadata } : {}),
              },
            };
          }
          return {};
        },
      },
      sqs: { send: async (cmd: any) => { sqs.push(cmd.input); return {}; } },
    };
    const event = (EventType: string, Content: string, edited?: Date): MessageStreamEvent => ({
      EventType,
      Payload: { ChannelArn: ROOM, MessageId: 'm-1', Content, Sender: { Arn: OPS, Name: 'Ops' }, Type: 'STANDARD', Persistence: 'PERSISTENT', ...(edited ? { LastEditedTimestamp: edited.toISOString() } : {}), ...(stored.metadata ? { Metadata: stored.metadata } : {}) },
    });
    const deliver = (e: MessageStreamEvent, run: { remainingMs?: () => number } = {}) => surfaceMirrorOnDelivery(e, cfg, clients, run);
    const retry = (body: string, id = 'r-1') => surfaceMirrorRetries({ Records: [{ messageId: id, body }] }, cfg, clients);
    const texts = () => said.filter((c) => c.op === 'post' || c.op === 'update').map((c) => (c as { text: string }).text);
    return { rows, stored, said, sqs, limit, inFlight, updates, index, marking, event, deliver, retry, texts, invoked };
  };

  const OLD_SERVICE_ADMIN = process.env.SERVICE_ADMIN_ARN;
  beforeEach(() => {
    process.env.SERVICE_ADMIN_ARN = `${APP}/user/ae-service-admin`;
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env.SERVICE_ADMIN_ARN = OLD_SERVICE_ADMIN;
    jest.restoreAllMocks();
  });

  it('DENY: the queue body carries ids alone, never the words', async () => {
    const w = bridge();
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    expect(w.sqs).toHaveLength(1);
    expect(w.sqs[0].DelaySeconds).toBe(6);
    expect(JSON.parse(w.sqs[0].MessageBody)).toEqual({ v: 2, kind: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', only: ['slack-premium/C0INCIDENT'] });
    expect(w.sqs[0].MessageBody).not.toContain('vault');
  });

  it('a retry says the message as it stands now', async () => {
    const w = bridge();
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
    expect(w.texts()).toEqual([SECRET_WORDS]);
  });

  it('DENY: a message redacted while its retry waits is never posted', async () => {
    const w = bridge();
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    w.stored.redacted = true;
    // THE REDACTION'S OWN EVENT finds no copy, and says nothing.
    await w.deliver(w.event('REDACT_CHANNEL_MESSAGE', ''));
    expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
    expect(w.texts()).toEqual([]);
  });

  it('DENY: a message deleted while its retry waits is never posted', async () => {
    const w = bridge();
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    w.stored.gone = true;
    expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
    expect(w.texts()).toEqual([]);
  });

  it("DENY: a redaction that races the retry's post is followed at once, and the copy is deleted", async () => {
    const w = bridge();
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    // THE FIRST READ SEES IT STANDING; it is redacted before the second.
    w.stored.afterReads = 1;
    w.stored.then = 'redacted';
    await w.retry(w.sqs[0].MessageBody);
    expect(w.said.map((c) => c.op)).toEqual(['post', 'delete']);
  });

  it('DENY: an edit retried after a newer one never overwrites it, and a late older edit says nothing', async () => {
    const w = bridge();
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', 'Rolling back.'));
    w.limit.posts = 2;
    w.stored.content = 'first edit';
    w.stored.editedAt = T1;
    await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'first edit', T1));
    w.stored.content = 'second edit';
    w.stored.editedAt = T2;
    await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'second edit', T2));
    expect(w.sqs).toHaveLength(2);
    // THE NEWER RETRY FIRST, THEN THE OLDER: each reads the message now.
    await w.retry(w.sqs[1].MessageBody, 'r-2');
    await w.retry(w.sqs[0].MessageBody, 'r-1');
    expect(w.texts()).toEqual(['Rolling back.', 'second edit', 'second edit']);
    expect(w.sqs.map((s) => s.MessageBody).join('')).not.toContain('edit');
    // AN OLDER EDIT DELIVERED LATE takes nothing from the newer one the surface message took.
    await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'first edit', T1));
    expect(w.texts()).toEqual(['Rolling back.', 'second edit', 'second edit']);
  });

  it("DENY: a live newer edit landing between the retry's read and its post is what Slack shows", async () => {
    const w = bridge();
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', 'Rolling back.'));
    w.limit.posts = 1;
    w.stored.content = 'first edit';
    w.stored.editedAt = T1;
    await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'first edit', T1));
    expect(w.sqs).toHaveLength(1);
    // THE RETRY READS THE FIRST EDIT; while its post is in flight the member edits again, and the live stream says it first.
    w.inFlight.next = async () => {
      w.stored.content = 'second edit, the secret removed';
      w.stored.editedAt = T2;
      await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'second edit, the secret removed', T2));
    };
    expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
    // THE RETRY'S OLDER WORDS LANDED LAST, so the newer ones follow at once.
    expect(w.texts()).toEqual(['Rolling back.', 'second edit, the secret removed', 'first edit', 'second edit, the secret removed']);
    expect(w.sqs).toHaveLength(1);
  });

  it("DENY: the index's editedAt never moves backward: an older edit posted after a newer one leaves the newer instant", async () => {
    const w = bridge();
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', 'Rolling back.'));
    w.limit.posts = 1;
    w.stored.content = 'first edit';
    w.stored.editedAt = T1;
    await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'first edit', T1));
    w.inFlight.next = async () => {
      w.stored.content = 'second edit';
      w.stored.editedAt = T2;
      await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'second edit', T2));
    };
    await w.retry(w.sqs[0].MessageBody);
    const key = refKey({ connectorId: 'slack-premium' }, 'm-1');
    expect(w.rows.get(key)?.editedAt).toBe(T2.toISOString());
    // EVERY WRITE OF THE INSTANT IS THAT ONE ATTRIBUTE, conditioned forward: the older one, written after the newer, is refused.
    expect(w.updates.filter((u) => u.Key.channelArn === key).map((u) => [u.UpdateExpression, u.ExpressionAttributeValues[':e']])).toEqual([
      ['SET editedAt = :e', T2.toISOString()], ['SET editedAt = :e', T1.toISOString()], ['SET editedAt = :e', T2.toISOString()],
    ]);
    // A LATE OLDER EDIT says nothing, measured against the newer instant.
    await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'first edit', T1));
    expect(w.texts().at(-1)).toBe('second edit');
    expect(w.rows.get(key)?.editedAt).toBe(T2.toISOString());
  });

  it('DENY: a copy said whose index row cannot be written is taken back at once, so no copy stands that a redaction could not reach', async () => {
    const w = bridge();
    w.index.fails = true;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    expect(w.said.map((c) => c.op)).toEqual(['post', 'delete']);
    expect(w.said[1]).toMatchObject({ op: 'delete', channel: 'C0INCIDENT', messageRef: '1800000000.000300' });
    // ON A RETRY TOO: the re-read message, said, then taken back.
    w.index.fails = false;
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    w.index.fails = true;
    await w.retry(w.sqs[0].MessageBody);
    expect(w.said.map((c) => c.op)).toEqual(['post', 'delete', 'post', 'delete']);
  });

  it('a newer edit that landed while a retry said the message follows on every binding the retry names, whatever call after the post the surface limited', async () => {
    const w = bridge();
    // THE CONVERSATION'S STATUS MESSAGE, so its pin follows the post.
    w.rows.set(ROOM, { surfaces: ['slack-premium#T0STRATUM#C0INCIDENT'], statusMessage: { messageId: 'm-1' } });
    w.stored.metadata = JSON.stringify({ statusMessage: true });
    w.stored.content = 'Status: open.';
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', 'Status: open.'));
    // THE RETRY READS v1; while its post is in flight the message is edited to v2 (the live edit found no copy), then the pin is limited.
    w.inFlight.next = async () => { w.stored.content = 'Status: acknowledged.'; w.stored.editedAt = T1; };
    w.limit.pins = 1;
    await w.retry(w.sqs[0].MessageBody);
    expect(w.texts()).toEqual(['Status: open.', 'Status: acknowledged.']);
  });

  it('DENY: a limit on a binding the message is not said at (another conversation\'s, read for a link) asks for no retry of it', async () => {
    const cfg: SurfaceMirrorConfig = { ...CFG, connectors: [...CFG.connectors, { connectorId: 'slack-other', vendor: 'slack', classification: 'premium', teamIds: ['T0OTHER'], sender: 'ae-surface-sender-slack-other' }] };
    const w = bridge(cfg);
    const linked = `${APP}/channel/inc-2`;
    w.rows.set(linked, { surfaces: ['slack-other#T0OTHER#C0LINKED'] });
    w.rows.set(surfaceWatchKey('slack', 'premium', 'slack-other', 'T0OTHER', 'C0LINKED'), { room: linked, classification: 'premium' });
    w.limit.whoamiOf = 'ae-surface-sender-slack-other';
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', 'See [the incident](?conversation=inc-2).'));
    expect(w.texts()).toEqual(['See [the incident](?conversation=inc-2).']);
    expect(w.sqs).toEqual([]);
  });

  it('a call the bridge could not see answered before its own timeout is not started: the message is retried, and no sender is invoked', async () => {
    const w = bridge();
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS), { remainingMs: () => 3_000 });
    expect(w.invoked).toEqual([]);
    expect(w.sqs).toHaveLength(1);
    expect(JSON.parse(w.sqs[0].MessageBody)).toMatchObject({ kind: 'CREATE_CHANNEL_MESSAGE', only: ['slack-premium/C0INCIDENT'] });
    expect(w.sqs[0].DelaySeconds).toBe(5);
    expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
    expect(w.texts()).toEqual([SECRET_WORDS]);
  });

  it('DENY: a stream record whose Metadata is not an object is mirrored as having none, and never throws', async () => {
    const w = bridge();
    for (const metadata of ['null', '[1]', '"x"', '7']) {
      const e = w.event('CREATE_CHANNEL_MESSAGE', 'Rolling back.');
      e.Payload!.Metadata = metadata;
      expect(mirroredMessageOf(e)).toMatchObject({ event: 'CREATE_CHANNEL_MESSAGE', text: 'Rolling back.', metadata: {} });
      await expect(w.deliver(e)).resolves.toBeUndefined();
    }
  });

  describe('a targeted message\'s retry carries its words, held to the message\'s mark', () => {
    const toJordan = (w: ReturnType<typeof bridge>, type: string, content: string, edited?: Date) => {
      const e = w.event(type, content, edited);
      e.Payload!.Target = [{ MemberArn: JORDAN }];
      return e;
    };
    const privatePosts = (w: ReturnType<typeof bridge>) => w.said.filter((c) => c.op === 'post' && (c as { channel: string }).channel === 'D0JORDAN').map((c) => (c as { text: string }).text);

    it('a private copy the surface limited is delivered on the retry, from the encrypted queue, with its words', async () => {
      const w = bridge(CFG, [JORDAN]);
      w.limit.posts = 1;
      await w.deliver(toJordan(w, 'CREATE_CHANNEL_MESSAGE', 'Resolve the incident?'));
      expect(w.sqs).toHaveLength(1);
      expect(w.sqs[0].QueueUrl).toBe(CFG.targetedRetryQueueUrl);
      expect(JSON.parse(w.sqs[0].MessageBody)).toMatchObject({ kind: 'CREATE_CHANNEL_MESSAGE', targets: [JORDAN], event: { Payload: { Content: 'Resolve the incident?' } } });
      expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
      expect(privatePosts(w)).toEqual(['Resolve the incident?']);
    });

    it('DENY: a targeted message redacted while its retry waits says nothing', async () => {
      const w = bridge(CFG, [JORDAN]);
      w.limit.posts = 1;
      await w.deliver(toJordan(w, 'CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
      await w.deliver(w.event('REDACT_CHANNEL_MESSAGE', ''));
      expect(await w.retry(w.sqs[0].MessageBody)).toEqual({ batchItemFailures: [] });
      expect(privatePosts(w)).toEqual([]);
    });

    it('DENY: a redaction that races the retry\'s words removes the copy at once', async () => {
      const w = bridge(CFG, [JORDAN]);
      w.limit.posts = 1;
      await w.deliver(toJordan(w, 'CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
      // THE REDACTION LANDS WHILE THE RETRY'S POST IS IN FLIGHT: its own event finds no copy yet, and marks the message.
      w.inFlight.next = async () => { await w.deliver(w.event('REDACT_CHANNEL_MESSAGE', '')); };
      await w.retry(w.sqs[0].MessageBody);
      expect(w.said.filter((c) => (c as { channel?: string }).channel === 'D0JORDAN').map((c) => c.op)).toEqual(['post', 'delete']);
    });

    it('an edit made while the retry waits is said to the member as the message now stands, and the stale retry says nothing', async () => {
      const w = bridge(CFG, [JORDAN]);
      w.limit.posts = 1;
      await w.deliver(toJordan(w, 'CREATE_CHANNEL_MESSAGE', 'Resolve the incident?'));
      // THE EDIT'S OWN EVENT NAMES NO MEMBER: the mark names the members the queued retry is for.
      await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'Resolve the incident now?', T1));
      expect(privatePosts(w)).toEqual(['Resolve the incident now?']);
      await w.retry(w.sqs[0].MessageBody);
      expect(privatePosts(w)).toEqual(['Resolve the incident now?']);
    });

    it("DENY: an edit that lands before a targeted retry's members are marked is never lost silently: the stale retry is counted lost and alarmed, not queued", async () => {
      const w = bridge(CFG, [JORDAN]);
      w.limit.posts = 1;
      // THE EDIT LANDS AFTER THE FIRST POST WAS LIMITED AND BEFORE ITS MEMBERS ARE MARKED: its own event names no member and finds none marked.
      w.marking.beforeTargets = async () => { await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'Resolve the incident now?', T1)); };
      await w.deliver(toJordan(w, 'CREATE_CHANNEL_MESSAGE', 'Resolve the incident?'));
      expect(privatePosts(w)).toEqual([]);
      // THE OLDER WORDS ARE NEVER QUEUED, and the lost copy is counted by the event the not-mirrored alarm counts.
      expect(w.sqs).toEqual([]);
      const lost = (console.log as jest.Mock).mock.calls.map(([line]) => { try { return JSON.parse(String(line)); } catch { return {}; } })
        .filter((e) => e._auditEvent === SURFACE_RETRY_LOST);
      expect(lost).toEqual([expect.objectContaining({ messageId: 'm-1', reason: 'edited-before-its-members-were-marked' })]);
      expect(SURFACE_NOT_MIRRORED).toContain(SURFACE_RETRY_LOST);
    });

    it("an edit that lands just after a targeted retry's members are marked is said to them, and the stale retry says nothing", async () => {
      const w = bridge(CFG, [JORDAN]);
      w.limit.posts = 1;
      await w.deliver(toJordan(w, 'CREATE_CHANNEL_MESSAGE', 'Resolve the incident?'));
      expect(w.sqs).toHaveLength(1);
      await w.deliver(w.event('UPDATE_CHANNEL_MESSAGE', 'Resolve the incident now?', T1));
      await w.retry(w.sqs[0].MessageBody);
      // THE MEMBER ENDS WITH THE LATEST COPY, said once.
      expect(privatePosts(w)).toEqual(['Resolve the incident now?']);
    });
  });

  it('DENY: a body of another shape, one that carries a message\'s words, is dropped and says nothing', async () => {
    const w = bridge();
    w.stored.content = 'what it says now';
    expect(await w.retry(JSON.stringify({ event: w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS), only: ['slack-premium/C0INCIDENT'] }))).toEqual({ batchItemFailures: [] });
    expect(w.texts()).toEqual([]);
  });

  it('DENY: a targeted message\'s retry, which the service admin cannot read, deletes nothing that was said and is counted as lost', async () => {
    const w = bridge();
    const logged: string[] = [];
    (console.log as jest.Mock).mockImplementation((line: unknown) => { logged.push(String(line)); });
    // THE ADMIN'S READ OF A TARGETED MESSAGE IS REFUSED (ADR-023, measured); a not-found would read as a deletion.
    w.stored.gone = true;
    // JORDAN'S COPY WAS SAID, AND INDEXED, before the limit on another member's.
    w.rows.set(refKey({ connectorId: 'slack-premium' }, 'm-1'), { messageRef: '1800000000.000300', channel: 'D0JORDAN', thread: '1800000000.000110' });
    const body = { v: 2, kind: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', only: ['slack-premium/C0INCIDENT'], targets: [JORDAN] };
    expect(await w.retry(JSON.stringify(body))).toEqual({ batchItemFailures: [] });
    expect(w.said).toEqual([]);
    expect(logged.map((l) => JSON.parse(l)).filter((l) => l._auditEvent === SURFACE_RETRY_LOST)).toEqual([{ _auditEvent: SURFACE_RETRY_LOST, messageId: 'm-1', reason: 'targeted-unreadable' }]);
  });

  it("DENY: a retry naming a target outside its conversation's app instance, or another kind of event, is dropped", async () => {
    const w = bridge();
    const base = { v: 2, kind: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', only: ['slack-premium/C0INCIDENT'] };
    await w.retry(JSON.stringify({ ...base, targets: ['arn:aws:chime:us-east-1:111122223333:app-instance/other/user/person-x'] }));
    await w.retry(JSON.stringify({ ...base, targets: [OPS] }));
    await w.retry(JSON.stringify({ ...base, kind: 'CREATE_CHANNEL' }));
    await w.retry(JSON.stringify({ ...base, channelArn: `${APP}/channel/../x` }));
    expect(w.texts()).toEqual([]);
  });

  it('a retry whose message cannot be read is retried, and says nothing', async () => {
    const w = bridge();
    w.limit.posts = 1;
    await w.deliver(w.event('CREATE_CHANNEL_MESSAGE', SECRET_WORDS));
    const unread = await surfaceMirrorRetries({ Records: [{ messageId: 'r-9', body: w.sqs[0].MessageBody }] }, CFG, {
      ssm: { send: async () => ({ Parameter: { Value: 'channel-context' } }) },
      doc: { send: async () => ({}) },
      lambda: { send: async () => { throw new Error('no call expected'); } },
      chime: { send: async () => { throw Object.assign(new Error('throttled'), { name: 'ThrottledClientException' }); } },
    });
    expect(unread).toEqual({ batchItemFailures: [{ itemIdentifier: 'r-9' }] });
  });
});

describe("a retry body", () => {
  const stored = (Target?: Array<{ MemberArn: string }>): MessageStreamEvent => ({
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: { ChannelArn: ROOM, MessageId: 'm-7', Content: 'private words', Metadata: '{"task":{"id":"t-1"}}', Sender: { Arn: OPS }, ...(Target ? { Target } : {}) },
  });

  it('DENY: a message the service admin can read again is retried by its ids alone, none of its words or Metadata', () => {
    const body = retryBodyOf(stored(), ['slack-premium/C0INCIDENT']);
    expect(body).toEqual({ v: 2, kind: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-7', only: ['slack-premium/C0INCIDENT'] });
    expect(JSON.stringify(body)).not.toMatch(/private words|task/);
  });

  it('a targeted message, which the service admin cannot read again, carries its stored event and its members, for the encrypted queue alone', () => {
    const body = retryBodyOf(stored([{ MemberArn: PRIYA }]), ['slack-premium/C0INCIDENT']);
    expect(body).toMatchObject({ v: 2, kind: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-7', targets: [PRIYA], event: { Payload: { Content: 'private words' } } });
  });
});
