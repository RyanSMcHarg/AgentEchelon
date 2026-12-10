/**
 * A SURFACE BINDING HOLDS ONLY WHILE ITS ACCOUNT AND ITS MEMBER DO (integrated edition PLAN, Phase 4b; section 6.1).
 *
 *  - a person's 1:1 bound to their direct conversation with an app is said to only while its one user is still that person's linked
 *    account and the person still a member: an unlinked or revoked account, a person removed or offboarded, each ends the binding
 *    (its watch is marked ended, so a delete still reaches what was said there) and nothing is said; a read that fails ends nothing;
 *    the same account linked again to the same person holds it again; a binding written before its user was recorded takes the
 *    user its creator's tags name; the sender also refuses a direct channel's top level for an account
 *    no longer linked, and any watch whose user is not the direct channel's own as Slack answers; unlinking ends the person's direct
 *    bindings at once;
 *  - a delete, a redaction and a removal land while the connector is paused, and so do the reads they rest on; a binding whose app
 *    user cannot be read still takes a delete, and says nothing else;
 *  - every part of a long Slack message is the grant's: recorded, indexed (so none is said back) and read by archival;
 *  - a private thread's replies go back only to an assistant that spoke there; a person's targeted message never redirects them,
 *    and a thread with no reply target posts nothing;
 *  - an edit, a card update or a continuation in a member's private thread is said only while that member is still a member and
 *    still linked: once they are removed or offboarded nothing is said and the thread's binding ends, and the sender refuses any
 *    call but a delete in a thread whose account is no longer linked or whose watch is ended;
 *  - a targeted message to several members is indexed copy by copy: an edit, a card update, a continuation and a delete reach each
 *    member's copy, each change held to that copy's own member; a targeted response's part, or an assistant's edit of one, is said in
 *    its place in each copy through the surface itself (`append`), no conversation message read back, once and in number order, and a
 *    copy that missed it for a reason that can pass is retried; a channel response's edit renders its group again;
 *  - the sender says a part in its place in a copy its own app posted, as the copy's own layout reads, and Slack's words read back as
 *    they were written;
 *  - an end or a removal that fails at unlinking is logged as deferred to the mirror;
 *  - a message's index rows name no account (a private thread's member is read from its own watch, which offboarding strips) and
 *    expire on their `ttl` a day past the live message window.
 */
import { createHmac } from 'crypto';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { groupKey, mirrorMessage, partsKey, refKey, SURFACE_INDEX_DAYS, type MirrorDeps, type MirroredMessage, type SurfaceBinding, type SurfaceCall, type SurfaceRef, type SurfaceSelf } from '../../lambda/src/lib/client-surface/surface';
import { mirrorDeps } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { MESSAGE_RETENTION_DAYS } from '../../lib/config/conversation-types';
import { removeUnlinkedAccount } from '../../lambda/src/lib/client-surface/unlink-removal';
import { _resetSurfaceSenderCache, handleSurfaceCall, partCutAt, type SurfaceSenderConfig } from '../../lambda/src/surface-sender';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { connectorFieldsOf } from '../../lambda/src/analytics-aurora/connector-grant-read';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const DM_ROOM = `${APP}/channel/conv-dm-1`;
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const RILEY = `${APP}/user/person-riley`;
const OPS = `${APP}/bot/ops`;
const DM: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'D0JORDAN', user: 'U0JORDAN', selfUserIds: ['U0APP'] };
const CH: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APP'] };

function mirror(o: { binding?: SurfaceBinding & SurfaceSelf; linked?: string | null; members?: string[]; refs?: Record<string, SurfaceRef>; personFails?: boolean; tagsName?: string; told?: boolean; onSurface?: string[]; watches?: Record<string, string> } = {}) {
  const calls: SurfaceCall[] = [];
  const unbound: string[] = [];
  const written: Array<SurfaceBinding & SurfaceSelf> = [];
  const queued: SurfaceCall[] = [];
  const threads: string[] = [];
  const threadUsers: string[] = [];
  const endedThreads: string[] = [];
  const refs = new Map(Object.entries(o.refs ?? {}));
  // EACH PRIVATE THREAD'S WATCH, naming the member it is addressed to: what `bindThread` writes and `threadUser` reads.
  const watches = new Map(Object.entries(o.watches ?? { 'D0JORDAN:1800000000.000001': 'U0JORDAN', 'D0RILEY:1800000000.000001': 'U0RILEY' }));
  const deps: MirrorDeps = {
    bindingsOf: async () => [o.binding ?? DM],
    conversationMembers: async () => o.members ?? [JORDAN],
    personOf: async (_b, u) => {
      if (o.personFails) throw new Error('ProvisionedThroughputExceededException');
      return u === 'U0JORDAN' ? (o.linked === undefined ? JORDAN : o.linked) : u === 'U0RILEY' ? RILEY : null;
    },
    declaredBindings: async () => (o.tagsName ? [{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'D0JORDAN', direct: { user: o.tagsName, person: JORDAN } }] : []),
    writeBinding: async (b) => { written.push(b); return true; },
    ...(o.told ? { lineOf: (form: string) => `[${form}]` } : {}),
    accountOf: async (_b, p) => (p === JORDAN ? 'U0JORDAN' : p === RILEY ? 'U0RILEY' : null),
    admits: async () => 'admitted' as const,
    call: async (_b, c) => {
      calls.push(c);
      if (c.op === 'members') return { ok: true, members: o.onSurface ?? ['U0APP', 'U0JORDAN', 'U0RILEY'] };
      if (c.op === 'private-thread') return { ok: true, messageRef: '1800000000.000001', channel: c.user === 'U0RILEY' ? 'D0RILEY' : 'D0JORDAN' };
      return { ok: true, messageRef: 'channel' in c && c.channel === 'D0RILEY' ? '1800000000.000200' : '1800000000.000100' };
    },
    refs: memoryRefs(refs),
    textOf: async () => null, cameFromSurface: async () => false,
    unbind: async (b) => { unbound.push(b.channelId); },
    durable: async (_b, c) => { queued.push(c); },
    bindThread: async (_b, d, t, _r, user, target) => { threadUsers.push(user); watches.set(`${d}:${t}`, user); if (target) threads.push(target); },
    threadUser: async (_b, d, t) => watches.get(`${d}:${t}`) ?? null,
    endThread: async (_b, d, t) => { endedThreads.push(`${d}:${t}`); },
  };
  return { deps, calls, unbound, queued, threads, threadUsers, endedThreads, written, refs };
}
/** Slack's answers for the sender: Jordan's direct channel is an IM with Jordan, as `conversations.info` says; any other call is a post. */
const dmFetch = (o: { fails?: boolean; notIm?: boolean } = {}) => async (url: string) => ({
  status: 200,
  json: async () => (url.endsWith('/conversations.info')
    ? (o.fails ? { ok: false, error: 'missing_scope' } : { ok: true, channel: { id: 'D0JORDAN', ...(o.notIm ? {} : { is_im: true }), user: 'U0JORDAN' } })
    : { ok: true, ts: '1800000000.000600' }),
});
const say = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: DM_ROOM, messageId: 'm-1', senderArn: OPS, text: 'Here is what changed.', targets: [], ...over });

describe('a 1:1 bound to a direct conversation', () => {
  it('is said to while its user is the person\'s linked account and the person a member', async () => {
    const w = mirror();
    await mirrorMessage(say(), CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.op === 'post')).toHaveLength(1);
    expect(w.unbound).toEqual([]);
  });

  it.each<[string, Parameters<typeof mirror>[0], MirroredMessage]>([
    ['the account is unlinked or revoked', { linked: null }, say()],
    ['the account is now linked to someone else', { linked: RILEY }, say()],
    ['the person was removed from the conversation', { members: [] }, say()],
    ['the person was offboarded (their membership removed)', { members: [] }, say({ event: 'DELETE_CHANNEL_MEMBERSHIP' })],
  ])('DENY: says nothing, and the binding ends, once %s', async (_why, o, m) => {
    const w = mirror(o);
    await mirrorMessage(m, CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.op === 'post' || c.op === 'card' || c.op === 'update')).toEqual([]);
    expect(w.unbound).toEqual(['D0JORDAN']);
  });

  it('a person still linked and no longer a member is told there, once, that it no longer mirrors, and nothing else is said', async () => {
    const w = mirror({ members: [], told: true });
    await mirrorMessage(say(), CLIENT_SURFACES, w.deps);
    expect(w.calls).toEqual([{ op: 'post', channel: 'D0JORDAN', text: '[directEnded]' }]);
    expect(w.unbound).toEqual(['D0JORDAN']);
  });

  it('DENY: a read of the linked account that fails says nothing and ends nothing', async () => {
    const w = mirror({ personFails: true });
    await mirrorMessage(say(), CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.op === 'post')).toEqual([]);
    expect(w.unbound).toEqual([]);
  });

  it('an ended binding holds again once the same account is linked to the same person, a member: its mark is written away', async () => {
    const w = mirror({ binding: { ...DM, ended: true } });
    await mirrorMessage(say(), CLIENT_SURFACES, w.deps);
    expect(w.written).toEqual([expect.objectContaining({ channelId: 'D0JORDAN', user: 'U0JORDAN', ended: false })]);
    expect(w.calls.filter((c) => c.op === 'post')).toHaveLength(1);
  });

  it('DENY: an ended binding whose account is still not linked says nothing, is not written again, and still takes a delete', async () => {
    const w = mirror({ binding: { ...DM, ended: true }, linked: null, refs: { [refKey(DM, 'm-1')]: { messageRef: '1800000000.000100' } } });
    await mirrorMessage(say({ messageId: 'm-2' }), CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.op === 'post')).toEqual([]);
    expect(w.written).toEqual([]);
    expect(w.unbound).toEqual([]);
    await mirrorMessage(say({ event: 'DELETE_CHANNEL_MESSAGE' }), CLIENT_SURFACES, w.deps);
    expect(w.queued).toEqual([expect.objectContaining({ op: 'delete', channel: 'D0JORDAN', messageRef: '1800000000.000100' })]);
    expect(await mirrorMessage(say({ event: 'UPDATE_CHANNEL_MESSAGE' }), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'binding-ended' })]);
  });

  it('a binding written before its user was recorded takes the user its creator\'s tags name, while that is the person\'s linked account', async () => {
    const w = mirror({ binding: { ...DM, user: undefined }, tagsName: 'U0JORDAN' });
    await mirrorMessage(say(), CLIENT_SURFACES, w.deps);
    expect(w.written).toEqual([expect.objectContaining({ user: 'U0JORDAN' })]);
    expect(w.calls.filter((c) => c.op === 'post')).toHaveLength(1);
    expect(w.unbound).toEqual([]);
  });

  it('DENY: a binding with no user whose tags name an account no longer linked says nothing', async () => {
    const w = mirror({ binding: { ...DM, user: undefined }, tagsName: 'U0OTHER' });
    await mirrorMessage(say(), CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.op === 'post')).toEqual([]);
    expect(w.written).toEqual([]);
  });

  it('unlinking ends the person\'s direct bindings at once, and removes the account from their channels', async () => {
    const ended: string[] = [];
    const removed: string[] = [];
    const n = await removeUnlinkedAccount(JORDAN, 'slack-premium', 'T0STRATUM:U0JORDAN', {
      conversationsOf: async () => [DM_ROOM, ROOM],
      surfacesOf: async (arn) => (arn === DM_ROOM ? ['slack-premium#T0STRATUM#D0JORDAN'] : ['slack-premium#T0STRATUM#C0INCIDENT']),
      remove: async (_c, _t, ch) => { removed.push(ch); return true; },
      unbindDirect: async (_c, _t, ch, user, arn) => { ended.push(`${ch}:${user}:${arn}`); return true; },
    });
    expect(n).toBe(2);
    expect(ended).toEqual([`D0JORDAN:U0JORDAN:${DM_ROOM}`]);
    expect(removed).toEqual(['C0INCIDENT']);
  });

  it('an end or a removal that fails at unlinking is logged as deferred to the mirror, never passed over in silence', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const n = await removeUnlinkedAccount(JORDAN, 'slack-premium', 'T0STRATUM:U0JORDAN', {
        conversationsOf: async () => [DM_ROOM, ROOM],
        surfacesOf: async (arn) => (arn === DM_ROOM ? ['slack-premium#T0STRATUM#D0JORDAN'] : ['slack-premium#T0STRATUM#C0INCIDENT']),
        remove: async () => { throw Object.assign(new Error('x'), { name: 'TooManyRequestsException' }); },
        unbindDirect: async () => { throw Object.assign(new Error('x'), { name: 'AccessDeniedException' }); },
      });
      expect(n).toBe(0);
      const logged = warn.mock.calls.map((c) => JSON.parse(String(c[0])));
      expect(logged).toEqual([
        { _auditEvent: 'surface_unlink_removal_deferred', connectorId: 'slack-premium', reason: 'unbind-failed', err: 'AccessDeniedException' },
        { _auditEvent: 'surface_unlink_removal_deferred', connectorId: 'slack-premium', reason: 'remove-failed', err: 'TooManyRequestsException' },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  describe('the sender says a direct channel\'s top level only to a linked account', () => {
    const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
    const deps = (linked: boolean, ended = false, watchUser = 'U0JORDAN') => ({
      paused: async () => false, token: async () => 'xoxb', linked: async () => linked,
      watch: async () => ({ classification: 'premium', user: watchUser, ...(ended ? { ended: '2026-11-25T00:00:00Z' } : {}) }),
      fetch: dmFetch(),
    });
    const post = { teamId: 'T0STRATUM', call: { op: 'post', channel: 'D0JORDAN', text: 'x' } };
    it('posts while it is linked', async () => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall(post, 'mirror', C, deps(true))).toMatchObject({ ok: true });
    });
    it('DENY: refuses once it is not', async () => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall(post, 'mirror', C, deps(false))).toEqual({ ok: false, error: 'unlinked-account' });
    });
    it('DENY: refuses a watch whose user is not the direct channel\'s own, as Slack answers, even while that user is linked', async () => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall(post, 'mirror', C, deps(true, false, 'U0RILEY'))).toEqual({ ok: false, error: 'not-the-channels-user' });
    });
    it('DENY: refuses when Slack cannot say whose direct channel it is', async () => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall(post, 'mirror', C, { ...deps(true), fetch: dmFetch({ fails: true }) })).toEqual({ ok: false, error: 'not-the-channels-user' });
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall(post, 'mirror', C, { ...deps(true), fetch: dmFetch({ notIm: true }) })).toEqual({ ok: false, error: 'not-the-channels-user' });
    });
    it('DENY: refuses a post on an ended binding, and still takes its delete', async () => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall(post, 'mirror', C, deps(true, true))).toEqual({ ok: false, error: 'binding-ended' });
      _resetSurfaceSenderCache();
      expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'delete', channel: 'D0JORDAN', messageRef: '1800000000.000100' } }, 'mirror', C, deps(false, true))).ok).toBe(true);
    });
  });
});

describe('a delete lands while the connector is paused', () => {
  const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
  const paused = () => ({
    paused: async () => true, token: async () => 'xoxb', linked: async () => true, watch: async () => ({ classification: 'premium' }),
    fetch: async (url: string) => ({ status: 200, json: async () => (url.endsWith('/auth.test') ? { ok: true, user_id: 'U0APP' } : url.endsWith('/conversations.members') ? { ok: true, members: ['U0APP'] } : url.endsWith('/conversations.info') ? { ok: true, channel: { is_private: true } } : { ok: true, ts: '1' }) }),
  });
  it.each([
    ['a delete', { op: 'delete', channel: 'C0INCIDENT', messageRef: '1800000000.000100' }],
    ['a removal', { op: 'remove', channel: 'C0INCIDENT', user: 'U0STRANGER' }],
    ['the app\'s own user', { op: 'whoami' }],
    ['the channel\'s members', { op: 'members', channel: 'C0INCIDENT' }],
  ])('%s passes the switch', async (_why, call) => {
    _resetSurfaceSenderCache();
    expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', C, paused())).ok).toBe(true);
  });
  it('DENY: a post does not', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0INCIDENT', text: 'x' } }, 'mirror', C, paused())).toEqual({ ok: false, error: 'paused' });
  });
  it('a binding whose app user could not be read still takes a delete and a redaction, and says nothing else', async () => {
    const noSelf = { ...CH, selfUserIds: [] };
    for (const event of ['DELETE_CHANNEL_MESSAGE', 'REDACT_CHANNEL_MESSAGE'] as const) {
      const w = mirror({ binding: noSelf, refs: { [refKey(CH, 'm-1')]: { messageRef: '1800000000.000100' } } });
      await mirrorMessage(say({ event, channelArn: ROOM }), CLIENT_SURFACES, w.deps);
      expect(w.queued).toEqual([expect.objectContaining({ op: 'delete', messageRef: '1800000000.000100' })]);
    }
    const w = mirror({ binding: noSelf });
    expect(await mirrorMessage(say({ channelArn: ROOM }), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'no-app-user' })]);
    expect(w.calls).toEqual([]);
  });
});

describe('every part of a long Slack message is the grant\'s', () => {
  const SECRET = 'sec';
  const raw = JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0LONG1', event: { type: 'message', channel: 'C0INCIDENT', user: 'U0JORDAN', text: 'long', ts: '1800000000.000500' } });
  const m = { connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), timestamp: '1800000000', signature: `v0=${createHmac('sha256', SECRET).update(`v0:1800000000:${raw}`).digest('hex')}`, receivedAt: 1_800_000_000_000 };
  it('is recorded on the grant and indexed, so none is said back to Slack', async () => {
    const recorded: unknown[] = [];
    const indexed: string[] = [];
    const posted: string[] = [];
    const deps: VendDeps = {
      now: () => 1_800_000_000_000, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
      person: async () => ({ role: 'sender', state: 'admitted', personArn: JORDAN }),
      conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => true, extract: async () => 'long',
      claimGrant: async () => ({ state: 'new' }), recordPosted: async (...a) => { recorded.push(a); },
      // AS DEPLOYED: each part is indexed as it is posted, before the next is.
      postAsPerson: async (post) => { for (const id of ['p-1', 'p-2', 'p-3']) { await post.onPosted?.(id); posted.push(id); } return { messageId: 'p-1', parts: ['p-1', 'p-2', 'p-3'] }; },
      notice: async () => undefined, noticeText: () => 'x', mintLink: async () => null, pressTask: async () => ({ ok: true }),
      indexPost: async (id, at) => { indexed.push(`${id}@${posted.length}:${at.grant ? 'grant' : 'none'}`); },
    };
    expect((await decideQueuedDelivery(m, { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] }, APP, deps)).disposition).toBe('posted');
    expect(recorded).toEqual([[expect.any(String), 'p-1', 1_800_000_000_000, ['p-1', 'p-2', 'p-3']]]);
    // EACH INDEXED BEFORE THE NEXT PART WAS POSTED, naming its grant.
    expect(indexed).toEqual(['p-1@0:grant', 'p-2@1:grant', 'p-3@2:grant']);
  });
  it('archival reads a later part\'s arrival from the grant that lists it, and nothing from one that does not', async () => {
    const msg = (id: string) => ({ is_bot: false, event_type: 'CREATE_CHANNEL_MESSAGE', message_id: id, sender_arn: JORDAN, channel_arn: ROOM, conversation_classification: 'premium', metadata: { via: 'slack', grant: 'a'.repeat(64), classification: 'premium' } });
    const row = { state: 'posted', messageId: 'p-1', parts: ['p-1', 'p-2', 'p-3'], person: JORDAN, conversation: ROOM, connectorId: 'slack-premium', via: 'slack' };
    expect((await connectorFieldsOf(msg('p-3'), async () => row, async () => undefined)).connector_id).toBe('slack-premium');
    expect((await connectorFieldsOf(msg('p-9'), async () => row, async () => undefined)).connector_id).toBeNull();
  });
});

describe('a private thread\'s replies go back only to an assistant that spoke there', () => {
  it('an assistant\'s targeted message names it as the reply target; a member\'s targeted message names no one', async () => {
    const w = mirror({ binding: CH, members: [JORDAN, RILEY] });
    await mirrorMessage(say({ channelArn: ROOM, targets: [JORDAN] }), CLIENT_SURFACES, w.deps);
    await mirrorMessage(say({ channelArn: ROOM, messageId: 'm-2', senderArn: RILEY, targets: [JORDAN] }), CLIENT_SURFACES, w.deps);
    expect(w.threads).toEqual([OPS]);
  });
});

describe('an edit, a card update or a continuation in a member\'s private thread', () => {
  // JORDAN'S PRIVATE THREAD in the incident conversation, holding a targeted message (m-1) and an assistant's part 1 (g-1).
  const inThread: SurfaceRef = { messageRef: '1800000000.000100', channel: 'D0JORDAN', thread: '1800000000.000001' };
  const refsOf = () => ({ [refKey(CH, 'm-1')]: { ...inThread }, [refKey(CH, 'g-1')]: { ...inThread, by: OPS } });
  const edit = (over: Partial<MirroredMessage> = {}) => say({ event: 'UPDATE_CHANNEL_MESSAGE', channelArn: ROOM, senderArn: RILEY, text: 'Changed after the fact.', ...over });
  const card = () => edit({ senderArn: OPS, card: { taskId: 'task-0001', state: 'closed', choices: ['resolve'] } });
  const part2 = () => say({ channelArn: ROOM, messageId: 'g-2', responseGroup: 'grp-1', part: 2, parentMessageId: 'g-1' });
  const said = (calls: SurfaceCall[]) => calls.filter((c) => c.op === 'update' || c.op === 'card' || c.op === 'post');

  it('every targeted send writes its thread\'s watch naming the account it is addressed to', async () => {
    const w = mirror({ binding: CH, members: [JORDAN, RILEY] });
    await mirrorMessage(say({ channelArn: ROOM, senderArn: RILEY, targets: [JORDAN] }), CLIENT_SURFACES, w.deps);
    expect(w.threadUsers).toEqual(['U0JORDAN']);
    expect(w.threads).toEqual([]);
  });

  it.each<[string, () => MirroredMessage]>([['an edit', () => edit()], ['a card update', card], ['a continuation', part2]])(
    '%s is said while the member is a member and linked', async (_why, m) => {
      const w = mirror({ binding: CH, members: [JORDAN, RILEY], refs: refsOf() });
      await mirrorMessage(m(), CLIENT_SURFACES, w.deps);
      expect(said(w.calls)).toEqual([expect.objectContaining({ channel: 'D0JORDAN', thread: '1800000000.000001' })]);
      expect(w.endedThreads).toEqual([]);
    });

  it.each<[string, Parameters<typeof mirror>[0], () => MirroredMessage]>([
    ['an edit after the member is removed', { members: [RILEY] }, () => edit()],
    ['an edit after the member is offboarded (unlinked, membership gone)', { members: [RILEY], linked: null }, () => edit()],
    ['a card update after the member is removed', { members: [RILEY] }, card],
    ['a card update after the account is unlinked', { members: [JORDAN, RILEY], linked: null }, card],
    ['a continuation after the member is removed (and the channel holds no one else)', { members: [RILEY], onSurface: ['U0APP', 'U0RILEY'] }, part2],
  ])('DENY: %s says nothing, and the thread\'s binding ends', async (_why, o, m) => {
    const w = mirror({ ...o, binding: CH, refs: refsOf() });
    expect(await mirrorMessage(m(), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'private-thread-ended' })]);
    expect(said(w.calls)).toEqual([]);
    expect(w.endedThreads).toEqual(['D0JORDAN:1800000000.000001']);
  });

  it('DENY: a read that fails says nothing and ends nothing; a thread whose watch names no account (offboarding stripped it) says nothing', async () => {
    const failing = mirror({ binding: CH, members: [JORDAN, RILEY], refs: refsOf(), personFails: true });
    expect(await mirrorMessage(edit(), CLIENT_SURFACES, failing.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'private-thread-unread' })]);
    expect(failing.endedThreads).toEqual([]);
    const w = mirror({ binding: CH, members: [JORDAN, RILEY], refs: refsOf(), watches: {} });
    expect(await mirrorMessage(edit(), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'private-thread-unaddressed' })]);
    expect(said(w.calls)).toEqual([]);
  });

  it('a delete still lands in the thread of a member who was removed', async () => {
    const w = mirror({ binding: CH, members: [RILEY], refs: refsOf() });
    await mirrorMessage(edit({ event: 'DELETE_CHANNEL_MESSAGE' }), CLIENT_SURFACES, w.deps);
    expect(w.queued).toEqual([expect.objectContaining({ op: 'delete', channel: 'D0JORDAN', thread: '1800000000.000001' })]);
  });

  describe('a targeted message to several members', () => {
    const JORDANS = { messageRef: '1800000000.000100', channel: 'D0JORDAN', thread: '1800000000.000001' };
    const RILEYS = { messageRef: '1800000000.000200', channel: 'D0RILEY', thread: '1800000000.000001' };
    const both = (o: Parameters<typeof mirror>[0] = {}) => mirror({ binding: CH, members: [JORDAN, RILEY], ...o });
    const where = (calls: SurfaceCall[], op: SurfaceCall['op']) => calls.filter((c) => c.op === op).map((c) => `${(c as { channel: string }).channel}:${(c as { messageRef?: string }).messageRef}`);

    it('indexes every member\'s private copy, not only the last one sent, and the index names no account', async () => {
      const w = both();
      await mirrorMessage(say({ channelArn: ROOM, targets: [JORDAN, RILEY] }), CLIENT_SURFACES, w.deps);
      expect(await w.deps.refs.get(refKey(CH, 'm-1'))).toEqual({ ...JORDANS, copies: [JORDANS, RILEYS], by: OPS });
      // WHO EACH COPY IS FOR is its thread's watch alone, which offboarding strips: no message's index row names a Slack account.
      const messageRows = [...w.refs].filter(([k]) => /^surface-(ref|group|wait)#/.test(k));
      expect(JSON.stringify(messageRows)).not.toMatch(/U0JORDAN|U0RILEY/);
    });

    it.each<[string, () => MirroredMessage, SurfaceCall['op']]>([['an edit', () => edit(), 'update'], ['a card update', card, 'card']])(
      '%s reaches each member\'s copy', async (_why, m, op) => {
        const w = both();
        await mirrorMessage(say({ channelArn: ROOM, targets: [JORDAN, RILEY] }), CLIENT_SURFACES, w.deps);
        w.calls.length = 0;
        await mirrorMessage(m(), CLIENT_SURFACES, w.deps);
        expect(where(w.calls, op)).toEqual(['D0JORDAN:1800000000.000100', 'D0RILEY:1800000000.000200']);
        expect(w.calls.filter((c) => op === c.op).every((c) => (c as { thread?: string }).thread === '1800000000.000001')).toBe(true);
      });

    it('DENY: each copy is held to its own member: once one is removed, only the other\'s copy changes, and the removed member\'s thread ends', async () => {
      const w = both();
      await mirrorMessage(say({ channelArn: ROOM, targets: [JORDAN, RILEY] }), CLIENT_SURFACES, w.deps);
      const after = both({ members: [JORDAN], refs: { [refKey(CH, 'm-1')]: (await w.deps.refs.get(refKey(CH, 'm-1')))! } });
      await mirrorMessage(edit(), CLIENT_SURFACES, after.deps);
      expect(where(after.calls, 'update')).toEqual(['D0JORDAN:1800000000.000100']);
      expect(after.endedThreads).toEqual(['D0RILEY:1800000000.000001']);
    });

    it('DENY: once every member is removed nothing is said, and each thread ends', async () => {
      const w = both({ members: [], refs: { [refKey(CH, 'm-1')]: { ...JORDANS, copies: [JORDANS, RILEYS] } } });
      expect(await mirrorMessage(edit(), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'private-thread-ended' })]);
      expect(said(w.calls)).toEqual([]);
      expect(w.endedThreads).toEqual(['D0JORDAN:1800000000.000001', 'D0RILEY:1800000000.000001']);
    });

    it('a delete reaches every copy, whoever is still a member', async () => {
      const w = both({ members: [], refs: { [refKey(CH, 'm-1')]: { ...JORDANS, copies: [JORDANS, RILEYS] } } });
      await mirrorMessage(edit({ event: 'DELETE_CHANNEL_MESSAGE' }), CLIENT_SURFACES, w.deps);
      expect(w.queued.map((c) => c as { channel: string; messageRef: string; thread?: string }).map((c) => `${c.channel}:${c.messageRef}:${c.thread}`)).toEqual(['D0JORDAN:1800000000.000100:1800000000.000001', 'D0RILEY:1800000000.000200:1800000000.000001']);
    });

    // A TARGETED RESPONSE IN PARTS, as the processor sends it: every part carries part 1's Target.
    const targetedPart = (part: number, over: Partial<MirroredMessage> = {}) => say({ channelArn: ROOM, messageId: `g-${part}`, targets: [JORDAN, RILEY], responseGroup: 'grp-1', part, text: `Part ${part} of the answer`, ...(part > 1 ? { parentMessageId: 'g-1' } : {}), ...over });
    const appends = (calls: SurfaceCall[]) => calls.filter((c): c is Extract<SurfaceCall, { op: 'append' }> => c.op === 'append');

    it('a continuation is said in its place in each member\'s copy through the surface, in that copy\'s own thread, and each said part\'s row names its group and number', async () => {
      const w = both();
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      w.calls.length = 0;
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(where(w.calls, 'append')).toEqual(['D0JORDAN:1800000000.000100', 'D0RILEY:1800000000.000200']);
      expect(appends(w.calls).map((c) => [c.thread, c.part])).toEqual([['1800000000.000001', 2], ['1800000000.000001', 2]]);
      expect(w.calls.filter((c) => c.op === 'update' || c.op === 'post' || c.op === 'private-thread')).toEqual([]);
      expect(await w.deps.refs.get(refKey(CH, 'g-2'))).toEqual(expect.objectContaining({ copies: [JORDANS, RILEYS], group: 'grp-1', part: 2 }));
      expect(await w.deps.refs.get(refKey(CH, 'g-1'))).toEqual(expect.objectContaining({ group: 'grp-1', part: 1 }));
    });

    it('DENY: no conversation message is read to say a targeted part: the part alone is said, in its place', async () => {
      const w = both();
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      w.deps.textOf = async () => { throw new Error('a targeted part is never read back'); };
      w.calls.length = 0;
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(appends(w.calls)).toHaveLength(2);
      for (const a of appends(w.calls)) expect(a).toEqual(expect.objectContaining({ text: targetedPart(2).text, part: 2, markdownLinks: true }));
    });

    it('the deployed read of an earlier part bears the service admin alone', async () => {
      const ADMIN = `${APP}/user/inst-admin`;
      const before = process.env.SERVICE_ADMIN_ARN;
      process.env.SERVICE_ADMIN_ARN = ADMIN;
      const bearers: string[] = [];
      const chime = { send: async (cmd: { input: { ChimeBearer: string } }) => { bearers.push(cmd.input.ChimeBearer); return { ChannelMessage: { Content: 'words' } }; } };
      const none = { send: async () => ({}) };
      const d = mirrorDeps({ channelContextParameter: '/ctx', identitiesTable: 'I', grantsTablePrefix: 'g-', connectors: [] }, { doc: none, ssm: none, lambda: none, chime } as never, () => undefined);
      try {
        await d.textOf(ROOM, 'g-1');
      } finally {
        if (before === undefined) delete process.env.SERVICE_ADMIN_ARN; else process.env.SERVICE_ADMIN_ARN = before;
      }
      expect(bearers).toEqual([ADMIN]);
    });

    it('a part that arrives ahead of the part before it is said at once, its number placing it; nothing waits for its turn', async () => {
      const w = both();
      const later: string[] = [];
      w.deps.later = (b) => { later.push(b.channelId); };
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      w.calls.length = 0;
      expect(await mirrorMessage(targetedPart(3), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'update' })]);
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(appends(w.calls).map((c) => `${c.channel}:${c.part}`)).toEqual(['D0JORDAN:3', 'D0RILEY:3', 'D0JORDAN:2', 'D0RILEY:2']);
      expect(later).toEqual([]);
      expect((await w.deps.refs.get(groupKey(CH, 'grp-1', ROOM)))?.parts).toEqual([{ id: 'g-1', part: 1 }, { id: 'g-2', part: 2 }, { id: 'g-3', part: 3 }]);
    });

    it('a copy that missed a part for a reason that can pass is retried at its binding, and the retry says it again in every copy, which the sender says nothing for where it stands', async () => {
      const w = both();
      const later: string[] = [];
      w.deps.later = (b) => { later.push(b.channelId); };
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      const call = w.deps.call;
      let lost = true;
      w.deps.call = async (b, c) => (c.op === 'append' && c.channel === 'D0RILEY' && lost ? { ok: false, error: 'sender-error', outcomeUnknown: true } : call(b, c));
      w.calls.length = 0;
      expect(await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'update' })]);
      expect(later).toEqual(['C0INCIDENT']);
      lost = false;
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(appends(w.calls).map((c) => `${c.channel}:${c.part}`)).toEqual(['D0JORDAN:2', 'D0JORDAN:2', 'D0RILEY:2']);
      expect(later).toEqual(['C0INCIDENT']);
    });

    it('DENY: a part refused for good is said in no copy it was refused for and is not retried; a part said in no copy writes no row', async () => {
      const w = both();
      const later: string[] = [];
      w.deps.later = (b) => { later.push(b.channelId); };
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      const call = w.deps.call;
      w.deps.call = async (b, c) => (c.op === 'append' && (c.channel === 'D0RILEY' || c.part === 3) ? { ok: false, error: 'not-own-message' } : call(b, c));
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(await w.deps.refs.get(refKey(CH, 'g-2'))).toEqual(expect.objectContaining({ copies: [JORDANS, RILEYS], part: 2 }));
      expect(await mirrorMessage(targetedPart(3), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'not-own-message' })]);
      expect((await w.deps.refs.get(refKey(CH, 'g-3')))?.messageRef).toBeUndefined();
      expect(later).toEqual([]);
    });

    it('DENY: one delivery at a time says a response\'s parts; another finds the claim held and is retried', async () => {
      const w = both();
      const later: string[] = [];
      w.deps.later = (b) => { later.push(b.channelId); };
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      expect(await w.deps.refs.claim(partsKey(CH, 'g-1'))).toBe(true);
      w.calls.length = 0;
      expect(await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'being-mirrored' })]);
      expect(appends(w.calls)).toEqual([]);
      expect(later).toEqual(['C0INCIDENT']);
      await w.deps.refs.release(partsKey(CH, 'g-1'));
      expect(await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'update' })]);
      expect(await w.deps.refs.claim(partsKey(CH, 'g-1'))).toBe(true);
    });

    it('a member whose part 1 is said after later parts gets their own copy, indexed beside the others', async () => {
      const CASEY = `${APP}/user/person-casey`;
      const w = both({ members: [JORDAN, RILEY, CASEY] });
      w.deps.accountOf = async (_b, p) => (p === JORDAN ? 'U0JORDAN' : p === RILEY ? 'U0RILEY' : p === CASEY ? 'U0CASEY' : null);
      const call = w.deps.call;
      let limited = true;
      w.deps.call = async (b, c) => {
        if (c.op === 'private-thread' && c.user === 'U0CASEY') return { ok: true, messageRef: '1800000000.000001', channel: 'D0CASEY' };
        if (c.op === 'post' && c.channel === 'D0CASEY') return limited ? { ok: false, error: 'rate-limited', retryAfter: 30 } : { ok: true, messageRef: '1800000000.000300' };
        return call(b, c);
      };
      const three = (part: number) => targetedPart(part, { targets: [JORDAN, RILEY, CASEY] });
      await mirrorMessage(three(1), CLIENT_SURFACES, w.deps);
      await mirrorMessage(three(2), CLIENT_SURFACES, w.deps);
      limited = false;
      expect(await mirrorMessage(three(1), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'private-thread' })]);
      expect(w.queued).toEqual([]);
      expect((await w.deps.refs.get(refKey(CH, 'g-1')))?.copies).toEqual([JORDANS, RILEYS, { messageRef: '1800000000.000300', channel: 'D0CASEY', thread: '1800000000.000001' }]);
    });

    it('an assistant\'s edit of part 1 that lands after later parts is said in part 1\'s place in each copy, so the later parts stand', async () => {
      const w = both();
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      w.calls.length = 0;
      await mirrorMessage(targetedPart(1, { event: 'UPDATE_CHANNEL_MESSAGE', text: 'Part 1, as it was finished' }), CLIENT_SURFACES, w.deps);
      expect(w.calls.filter((c) => c.op === 'update')).toEqual([]);
      expect(appends(w.calls).map((c) => `${c.channel}:${c.part}:${c.text}`)).toEqual(['D0JORDAN:1:Part 1, as it was finished', 'D0RILEY:1:Part 1, as it was finished']);
      // AN EDIT OF A LATER PART is said in that part's place, its number read from its own row.
      w.calls.length = 0;
      await mirrorMessage(targetedPart(2, { event: 'UPDATE_CHANNEL_MESSAGE', text: 'Part 2, corrected' }), CLIENT_SURFACES, w.deps);
      expect(appends(w.calls).map((c) => `${c.channel}:${c.part}`)).toEqual(['D0JORDAN:2', 'D0RILEY:2']);
    });

    it('DENY: a continuation reaches only the copies whose member is still a member, and the removed member\'s thread ends', async () => {
      const members = [JORDAN, RILEY];
      const w = both({ members });
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      members.splice(1);
      w.calls.length = 0;
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(where(w.calls, 'append')).toEqual(['D0JORDAN:1800000000.000100']);
      expect(w.endedThreads).toEqual(['D0RILEY:1800000000.000001']);
    });

    it('a continuation whose member cannot be read now is retried for that copy', async () => {
      const w = both();
      const later: string[] = [];
      w.deps.later = (b) => { later.push(b.channelId); };
      await mirrorMessage(targetedPart(1), CLIENT_SURFACES, w.deps);
      const personOf = w.deps.personOf;
      w.deps.personOf = async (b, u) => { if (u === 'U0RILEY') throw new Error('ProvisionedThroughputExceededException'); return personOf(b, u); };
      w.calls.length = 0;
      await mirrorMessage(targetedPart(2), CLIENT_SURFACES, w.deps);
      expect(where(w.calls, 'append')).toEqual(['D0JORDAN:1800000000.000100']);
      expect(later).toEqual(['C0INCIDENT']);
      expect(w.endedThreads).toEqual([]);
    });
  });

  describe('a response in parts in the channel', () => {
    const channelPart = (part: number, over: Partial<MirroredMessage> = {}) => say({ channelArn: ROOM, messageId: `c-${part}`, responseGroup: 'grp-c', part, text: `Channel part ${part}`, ...(part > 1 ? { parentMessageId: 'c-1' } : {}), ...over });
    const inChannel = () => mirror({ binding: CH, members: [JORDAN, RILEY] });

    it('DENY: an earlier part that cannot be read now says nothing, and the message is retried at its binding', async () => {
      const w = inChannel();
      const later: string[] = [];
      w.deps.later = (b) => { later.push(b.channelId); };
      await mirrorMessage(channelPart(1), CLIENT_SURFACES, w.deps);
      w.deps.textOf = async () => { throw Object.assign(new Error('x'), { name: 'ThrottledClientException' }); };
      w.calls.length = 0;
      expect(await mirrorMessage(channelPart(2), CLIENT_SURFACES, w.deps)).toEqual([expect.objectContaining({ mirrored: 'refused', reason: 'part-unread' })]);
      expect(w.calls.filter((c) => c.op === 'update' || c.op === 'post')).toEqual([]);
      expect(later).toEqual(['C0INCIDENT']);
    });

    it('an edit of part 1 that lands after later parts renders the group again, so the later parts stand', async () => {
      const w = inChannel();
      await mirrorMessage(channelPart(1), CLIENT_SURFACES, w.deps);
      w.deps.textOf = async (_c, id) => (id === 'c-1' ? 'Channel part 1' : id === 'c-2' ? 'Channel part 2' : null);
      await mirrorMessage(channelPart(2), CLIENT_SURFACES, w.deps);
      w.calls.length = 0;
      await mirrorMessage(channelPart(1, { event: 'UPDATE_CHANNEL_MESSAGE', text: 'Channel part 1, finished' }), CLIENT_SURFACES, w.deps);
      expect(w.calls.filter((c) => c.op === 'update').map((c) => (c as { text: string }).text)).toEqual(['Channel part 1, finished\nChannel part 2']);
    });
  });

  describe('the sender, in a direct channel\'s thread', () => {
    const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
    const deps = (o: { linked?: boolean; ended?: boolean; user?: string | null } = {}) => ({
      paused: async () => false, token: async () => 'xoxb', linked: async () => o.linked ?? true,
      watch: async (key: string) => (key.endsWith('#D0JORDAN:1800000000.000001')
        ? { classification: 'premium', ...(o.user === null ? {} : { user: o.user ?? 'U0JORDAN' }), ...(o.ended ? { ended: '2026-11-25T00:00:00Z' } : {}) } : null),
      fetch: dmFetch(),
    });
    const at = { channel: 'D0JORDAN', thread: '1800000000.000001' };
    const calls: Array<[string, unknown]> = [
      ['an edit', { op: 'update', ...at, messageRef: '1800000000.000100', text: 'x' }],
      ['a card update', { op: 'card', ...at, messageRef: '1800000000.000100', card: { taskId: 'task-0001', state: 'open', title: 't', choices: [{ choice: 'resolve', label: 'resolve' }] } }],
      ['a post', { op: 'post', ...at, text: 'x' }],
    ];
    it.each(calls)('%s is sent while the account its watch names is linked', async (_why, call) => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', C, deps())).toMatchObject({ ok: true });
    });
    it.each(calls)('DENY: %s to an unlinked account is refused', async (_why, call) => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', C, deps({ linked: false }))).toEqual({ ok: false, error: 'unlinked-account' });
    });
    it.each(calls)('DENY: %s on an ended thread, or one whose watch names no account, is refused', async (_why, call) => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', C, deps({ ended: true }))).toEqual({ ok: false, error: 'binding-ended' });
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', C, deps({ user: null }))).toEqual({ ok: false, error: 'unlinked-account' });
    });
    it.each(calls)('DENY: %s in a thread whose watch was rewritten to another linked account is refused', async (_why, call) => {
      _resetSurfaceSenderCache();
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', C, deps({ user: 'U0RILEY' }))).toEqual({ ok: false, error: 'not-the-channels-user' });
    });
    describe('a part said in its place in its own message (`append`)', () => {
      const PART = { op: 'append', ...at, messageRef: '1800000000.000100', part: 2, text: 'Part <two> & more', markdownLinks: true, app: 'A0OPS' };
      type Held = { by?: string; shown: string; parts?: string; full?: boolean };
      /** Slack, holding the app's copy (and its continuation) as `shown`, laid out as `parts` says, and recording each call the sender made. */
      const slack = (o: { copy?: Held; spill?: Held } = {}) => {
        const made: Array<{ path: string; form: Record<string, string> }> = [];
        const message = (ts: string, h: Held) => ({
          ts, app_id: h.by ?? 'A0OPS', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: h.shown } }],
          ...(h.parts ? { metadata: { event_type: 'ae_said', event_payload: { parts: h.parts, ...(h.full ? { full: '1' } : {}) } } } : {}),
        });
        const fetch = async (url: string, init: { body: string }) => {
          const path = url.replace('https://slack.com', '');
          const form = Object.fromEntries(new URLSearchParams(init.body));
          made.push({ path, form });
          if (path === '/api/conversations.info') return { status: 200, json: async () => ({ ok: true, channel: { id: 'D0JORDAN', is_im: true, user: 'U0JORDAN' } }) };
          if (path === '/api/conversations.replies') {
            const found = form.latest === '1800000000.000700' && o.spill ? message('1800000000.000700', o.spill)
              : form.latest === '1800000000.000100' ? message('1800000000.000100', o.copy ?? { shown: '*Ops*\nPart one' }) : null;
            return { status: 200, json: async () => ({ ok: true, messages: [{ ts: '1800000000.000001', text: 'thread head' }, ...(found ? [found] : [])] }) };
          }
          return { status: 200, json: async () => ({ ok: true, ts: path === '/api/chat.postMessage' ? '1800000000.000700' : form.ts }) };
        };
        return { made, deps: { ...deps(), fetch } };
      };
      const C_OPS: SurfaceSenderConfig = { ...C, appIds: ['A0OPS'] };
      const writes = (made: Array<{ path: string; form: Record<string, string> }>, path = '/api/chat.update') => made.filter((m) => m.path === path)
        .map((m) => ({ ts: m.form.ts ?? m.form.thread_ts, said: (JSON.parse(m.form.blocks) as Array<{ text: { text: string } }>).map((b) => b.text.text).join('\n'), layout: m.form.metadata ? JSON.parse(m.form.metadata).event_payload : undefined }));
      const send = (call: Record<string, unknown>, s: ReturnType<typeof slack>, c: SurfaceSenderConfig = C_OPS) => {
        _resetSurfaceSenderCache();
        return handleSurfaceCall({ teamId: 'T0STRATUM', call }, 'mirror', c, s.deps);
      };

      it('reads the app\'s own copy in its thread with its layout and says the part after part 1, escaped as any assistant text is', async () => {
        const s = slack();
        expect(await send(PART, s)).toEqual({ ok: true, messageRef: '1800000000.000100' });
        const read = s.made.find((m) => m.path === '/api/conversations.replies')!.form;
        expect(read).toEqual(expect.objectContaining({ channel: 'D0JORDAN', ts: '1800000000.000001', oldest: '1800000000.000100', latest: '1800000000.000100', inclusive: 'true', include_all_metadata: 'true' }));
        const two = 'Part &lt;two&gt; &amp; more';
        expect(writes(s.made)).toEqual([{ ts: '1800000000.000100', said: `*Ops*\nPart one\n${two}`, layout: { parts: `1:${'*Ops*\nPart one'.length},2:${two.length}` } }]);
      });

      it('a part said already as it stands says nothing again; a changed part replaces its own words alone', async () => {
        const copy = { shown: '*Ops*\nPart one\nPart 2', parts: '1:14,2:6' };
        const again = slack({ copy });
        expect(await send({ ...PART, text: 'Part 2' }, again)).toEqual({ ok: true, messageRef: '1800000000.000100' });
        expect(writes(again.made)).toEqual([]);
        const edited = slack({ copy });
        await send({ ...PART, part: 1, text: 'Part one, finished', author: 'Ops' }, edited);
        expect(writes(edited.made)).toEqual([{ ts: '1800000000.000100', said: '*Ops*\nPart one, finished\nPart 2', layout: { parts: '1:24,2:6' } }]);
      });

      it('a part that arrives before the part ahead of it is said in its place', async () => {
        const s = slack({ copy: { shown: 'one\nthree', parts: '1:3,3:5' } });
        await send({ ...PART, text: 'two' }, s);
        expect(writes(s.made)).toEqual([{ ts: '1800000000.000100', said: 'one\ntwo\nthree', layout: { parts: '1:3,2:3,3:5' } }]);
      });

      it('DENY: a layout that no longer matches its words says no part it names again, and a later part is said after them', async () => {
        const stale = { shown: 'changed some other way', parts: '1:3,2:3' };
        const named = slack({ copy: stale });
        await send(PART, named);
        expect(writes(named.made)).toEqual([]);
        const later = slack({ copy: stale });
        await send({ ...PART, part: 3, text: 'three' }, later);
        expect(writes(later.made)).toEqual([{ ts: '1800000000.000100', said: 'changed some other way\nthree', layout: { parts: '2:22,3:5' } }]);
      });

      it('DENY: a message another app posted is never changed, and the refusal is audited once', async () => {
        const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          const s = slack({ copy: { by: 'A0OTHER', shown: 'theirs' } });
          expect(await send(PART, s)).toEqual({ ok: false, error: 'not-own-message' });
          expect(s.made.filter((m) => m.path.startsWith('/api/chat.'))).toEqual([]);
          expect(log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('surface_call_refused'))).toHaveLength(1);
          expect(warn).not.toHaveBeenCalled();
        } finally {
          log.mockRestore();
          warn.mockRestore();
        }
      });

      it('a full copy opens its one threaded continuation with the part, and a later part is said there', async () => {
        const full = slack({ copy: { shown: 'x'.repeat(39_000) } });
        expect(await send(PART, full)).toEqual({ ok: true, messageRef: '1800000000.000100', spill: '1800000000.000700' });
        expect(writes(full.made)).toEqual([]);
        const two = 'Part &lt;two&gt; &amp; more';
        expect(writes(full.made, '/api/chat.postMessage')).toEqual([{ ts: '1800000000.000001', said: two, layout: { parts: `2:${two.length}` } }]);
        const next = slack({ copy: { shown: 'x'.repeat(39_000) }, spill: { shown: 'Part two', parts: '2:8' } });
        expect(await send({ ...PART, spill: '1800000000.000700', part: 3, text: 'Part three' }, next)).toEqual({ ok: true, messageRef: '1800000000.000100', spill: '1800000000.000700' });
        expect(writes(next.made)).toEqual([{ ts: '1800000000.000700', said: 'Part two\nPart three', layout: { parts: '2:8,3:10' } }]);
      });

      it('a continuation that fills ends with an ellipsis, and then holds no more', async () => {
        const filling = slack({ copy: { shown: 'x'.repeat(39_000) }, spill: { shown: 'word '.repeat(7_700).trim(), parts: `2:${'word '.repeat(7_700).trim().length}` } });
        await send({ ...PART, spill: '1800000000.000700', part: 3, text: 'more '.repeat(200).trim() }, filling);
        const [w] = writes(filling.made);
        expect(w.said.endsWith('…')).toBe(true);
        expect(w.said.length).toBeLessThanOrEqual(39_000);
        expect(w.layout.full).toBe('1');
        const held = slack({ copy: { shown: 'x'.repeat(39_000) }, spill: { shown: w.said, parts: w.layout.parts, full: true } });
        expect(await send({ ...PART, spill: '1800000000.000700', part: 4, text: 'Part four' }, held)).toEqual({ ok: true, messageRef: '1800000000.000100', spill: '1800000000.000700' });
        expect(writes(held.made)).toEqual([]);
      });

      it('a cut falls at a line\'s end, else a space outside a link, never inside a link\'s label', () => {
        const words = `${'a'.repeat(30)} <https://records.example.com/incidents/12345|Open the incident record>`;
        const cut = partCutAt(words, 70);
        expect(words.slice(0, cut).trim()).toBe('a'.repeat(30));
        expect(partCutAt(`${'a'.repeat(40)}\n${'b'.repeat(40)}`, 60)).toBe(40);
      });

      it('a single-app connector that names no app says the part with its plain token, held to its one declared app', async () => {
        const s = slack();
        const tokens: Array<string | undefined> = [];
        const plain = { ...s.deps, token: async (_t: string, app?: string) => { tokens.push(app); return 'xoxb'; } };
        const { app: _named, ...unnamed } = PART;
        _resetSurfaceSenderCache();
        expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: unnamed }, 'mirror', C_OPS, plain)).toEqual({ ok: true, messageRef: '1800000000.000100' });
        expect(tokens.every((t) => t === undefined)).toBe(true);
        expect(writes(s.made)).toHaveLength(1);
        // NO APP DECLARED: whose the copy is cannot be told, so no part is said in it.
        expect(await send(unnamed, slack(), C)).toEqual({ ok: false, error: 'not-supported' });
      });

      it('DENY: a part to an unlinked account, or a read, a pre-rendered update or continuation asked by any caller, is refused', async () => {
        expect(await send(PART, { ...slack(), deps: { ...slack().deps, linked: async () => false } })).toEqual({ ok: false, error: 'unlinked-account' });
        for (const call of [
          { op: 'read', ...at, messageRef: '1800000000.000100' },
          { op: 'update-said', ...at, messageRef: '1800000000.000100', said: '<!channel>' },
          { op: 'post-said', ...at, said: '<!channel>' },
          { ...PART, part: 0 },
        ]) {
          expect(await send(call, slack())).toEqual({ ok: false, error: 'malformed' });
        }
      });
    });

    describe('a message\'s words as Slack holds them', () => {
      const READ = { op: 'read' as const, channel: 'D0JORDAN', messageRef: '1800000000.000100', thread: '1800000000.000001' };
      /** The words written, then read back as Slack answers the app: its blocks and its metadata. */
      const roundTrip = (said: string) => {
        const req = slackSurface.request({ op: 'update-said', channel: 'D0JORDAN', messageRef: '1800000000.000100', said, layout: { parts: [[1, said.length]] } })!;
        const found = { ts: '1800000000.000100', app_id: 'A0OPS', blocks: JSON.parse(req.form.blocks), ...(req.form.metadata ? { metadata: JSON.parse(req.form.metadata) } : {}) };
        return slackSurface.answer(READ, 200, { ok: true, messages: [found] });
      };

      it.each<[string, string]>([
        ['a code block longer than a section', `Here:\n\`\`\`\n${'const line = 1;\n'.repeat(400)}\`\`\`\nDone.`],
        ['two code blocks side by side at a section\'s end', `${'p'.repeat(2_985)}\n\`\`\`\nnpm ci\n\`\`\`\n\`\`\`\nnpm test\n\`\`\``],
        ['a line longer than a section', 'z'.repeat(7_000)],
      ])('%s reads back as written', (_why, said) => {
        expect(roundTrip(said)).toEqual({ ok: true, text: said, app: 'A0OPS', layout: { parts: [[1, said.length]] } });
      });

      it('DENY: metadata another app wrote, or of another shape, lays nothing out', () => {
        for (const metadata of [{ event_type: 'other', event_payload: { parts: '1:2' } }, { event_type: 'ae_said', event_payload: { parts: '1:x' } }]) {
          const a = slackSurface.answer(READ, 200, { ok: true, messages: [{ ts: '1800000000.000100', app_id: 'A0OPS', blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'hi' } }], metadata }] });
          expect(a).toEqual({ ok: true, text: 'hi', app: 'A0OPS' });
        }
      });
    });
    it('a delete lands whatever the account', async () => {
      _resetSurfaceSenderCache();
      expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'delete', ...at, messageRef: '1800000000.000100' } }, 'mirror', C, deps({ linked: false, ended: true }))).ok).toBe(true);
    });
  });
});

describe('the index names no account and expires with the live window', () => {
  const rows: Record<string, Record<string, unknown>> = {
    'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:1800000000.000001': { room: ROOM, classification: 'premium', user: 'U0JORDAN' },
    'watch#slack#premium#slack-premium#T0STRATUM#D0RILEY:1800000000.000001': { room: ROOM, classification: 'premium' },
    'watch#slack#premium#slack-premium#T0STRATUM#D0OTHER:1800000000.000001': { room: `${APP}/channel/inc-9`, classification: 'premium', user: 'U0OTHER' },
  };
  const world = () => {
    const puts: Array<Record<string, unknown>> = [];
    const d = mirrorDeps({
      channelContextParameter: '/ae/cc', identitiesTable: 'Identities', grantsTablePrefix: 'ae-person-grants-',
      connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 'ae-surface-sender-slack-premium' }],
    }, {
      ssm: { send: async () => ({ Parameter: { Value: 'cc' } }) },
      doc: { send: async (cmd: any) => (cmd.input.Item ? (puts.push(cmd.input.Item), {}) : { Item: rows[cmd.input.Key.channelArn] }) },
      lambda: { send: async () => ({}) }, chime: { send: async () => ({}) },
    }, () => ({}));
    return { d, puts };
  };

  it('a private thread\'s member is read from its own watch, while it binds this conversation and names one', async () => {
    const { d } = world();
    expect(await d.threadUser!(CH, 'D0JORDAN', '1800000000.000001', ROOM)).toBe('U0JORDAN');
    // OFFBOARDED (the watch's user stripped), or bound to another conversation: no one.
    expect(await d.threadUser!(CH, 'D0RILEY', '1800000000.000001', ROOM)).toBeNull();
    expect(await d.threadUser!(CH, 'D0OTHER', '1800000000.000001', ROOM)).toBeNull();
  });

  it('a message\'s index row is written with a ttl a day past the live message window; a private thread\'s is not', async () => {
    const { d, puts } = world();
    const before = Math.floor(Date.now() / 1000);
    await d.refs.put(refKey(CH, 'm-1'), { messageRef: '1800000000.000100' });
    await d.refs.put('surface-group#slack-premium#inc-1#grp-1', { messageRef: '1800000000.000100' });
    await d.refs.put('surface-dm#slack-premium#inc-1#U0JORDAN', { messageRef: '1800000000.000001', channel: 'D0JORDAN' });
    expect(SURFACE_INDEX_DAYS).toBeGreaterThan(MESSAGE_RETENTION_DAYS);
    for (const item of puts.slice(0, 2)) expect(Number(item.ttl)).toBeGreaterThanOrEqual(before + SURFACE_INDEX_DAYS * 86_400);
    expect(puts[2]).not.toHaveProperty('ttl');
  });
});

describe('a private thread\'s watch expires with the live window, and an expired one binds nothing', () => {
  const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
  const at = { channel: 'D0JORDAN', thread: '1800000000.000001' };
  const past = Math.floor(Date.now() / 1000) - 60;
  const sender = (o: { ttl?: number; token?: boolean } = {}) => ({
    paused: async () => false, token: async () => (o.token === false ? null : 'xoxb'), linked: async () => true,
    watch: async () => ({ classification: 'premium', user: 'U0JORDAN', ...(o.ttl !== undefined ? { ttl: o.ttl } : {}) }),
    fetch: dmFetch(),
  });

  it('DENY: the sender refuses a thread whose watch is past its ttl but not yet removed, a delete included', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'post', ...at, text: 'x' } }, 'mirror', C, sender({ ttl: past }))).toEqual({ ok: false, error: 'unbound-channel' });
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'delete', ...at, messageRef: '1800000000.000100' } }, 'mirror', C, sender({ ttl: past }))).toEqual({ ok: false, error: 'unbound-channel' });
    // Within its ttl it holds as before.
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'post', ...at, text: 'x' } }, 'mirror', C, sender({ ttl: past + 86_400 }))).toMatchObject({ ok: true });
  });

  it('DENY: a direct channel whose token is missing is refused as a missing credential', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'post', ...at, text: 'x' } }, 'mirror', C, sender({ token: false }))).toEqual({ ok: false, error: 'no-credential' });
  });

  it('the mirror writes a thread\'s watch with the index\'s ttl, and reads an expired one as naming no one', async () => {
    const puts: Array<Record<string, unknown>> = [];
    const rows: Record<string, Record<string, unknown>> = {
      'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN:1800000000.000001': { room: ROOM, classification: 'premium', user: 'U0JORDAN', ttl: past },
    };
    const d = mirrorDeps({
      channelContextParameter: '/ae/cc', identitiesTable: 'Identities', grantsTablePrefix: 'ae-person-grants-',
      connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 'ae-surface-sender-slack-premium' }],
    }, {
      ssm: { send: async () => ({ Parameter: { Value: 'cc' } }) },
      doc: { send: async (cmd: any) => (cmd.input.Item ? (puts.push(cmd.input.Item), {}) : { Item: rows[cmd.input.Key.channelArn] }) },
      lambda: { send: async () => ({}) }, chime: { send: async () => ({}) },
    }, () => ({}));
    expect(await d.threadUser!(CH, 'D0JORDAN', '1800000000.000001', ROOM)).toBeNull();
    const before = Math.floor(Date.now() / 1000);
    await d.bindThread!(CH, 'D0JORDAN', '1800000000.000001', ROOM, 'U0JORDAN', OPS);
    expect(Number(puts[0].ttl)).toBeGreaterThanOrEqual(before + SURFACE_INDEX_DAYS * 86_400);
  });
});
