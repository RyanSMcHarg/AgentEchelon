/**
 * A SURFACE MEMBER WHO IS NOT A CONVERSATION MEMBER RECEIVES NOTHING (integrated edition PLAN, Phase 4a item 4; PLAN 6.1, "the
 * client-surface adapter").
 *
 * The mirror reads both memberships live and fails closed, and the connector's sender holds the credential and refuses on its own:
 *  - DENY: while the surface channel holds anyone who is not a linked member of the conversation (an unlinked account, or a linked
 *    person who is not a member), nothing is mirrored there, and each such member is removed; the next message, once the channel
 *    holds members alone, is mirrored;
 *  - a linked conversation member missing from the channel is invited, and so is each of the connector's own apps (each assistant's
 *    and the platform's, its user read from the surface by `whoami`), which is never removed;
 *  - DENY: a targeted message never reaches the shared channel: each addressed member who is a member and linked gets it in a
 *    private thread, and nobody else gets anything;
 *  - DENY: a member list the surface cannot give whole decides nothing, and nothing is mirrored;
 *  - DENY: a message a person vend posted from the surface is not mirrored back;
 *  - THE SENDER: a call through an alias that may not make it, for an undeclared workspace, into a channel no conversation of its
 *    classification binds, or a private thread or invite from the mirror to an unlinked account is refused before the credential
 *    is read; an invite of one of the connector's own apps is taken only for the user the surface answers for a declared app's own
 *    token, and a call that names no app is made as the platform's app where one is declared; a call it makes goes to the adapter's one origin with the token in its header alone, and no redirect is followed;
 *  - the runtime: a conversation's surface channels are kept only where the channel's own watch binds it back to the conversation.
 */
import { mirrorMessage, type MirrorDeps, type MirroredMessage, type SurfaceBinding, type SurfaceCall, type SurfaceSelf } from '../../lambda/src/lib/client-surface/surface';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { mirrorDeps, mirroredMessageOf } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const SAM = `${APP}/user/person-sam`;
const RILEY = `${APP}/user/person-riley`;
const B: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };

function world(o: { channel: string[]; members: string[]; links: Record<string, string>; membersAnswer?: 'incomplete'; fromSurface?: boolean }) {
  const calls: SurfaceCall[] = [];
  let channel = [...o.channel];
  const deps: MirrorDeps = {
    bindingsOf: async () => [B],
    conversationMembers: async () => o.members,
    personOf: async (_b, user) => Object.entries(o.links).find(([, u]) => u === user)?.[0] ?? null,
    accountOf: async (_b, person) => o.links[person] ?? null,
    admits: async () => 'admitted' as const,
    call: async (_b, call) => {
      calls.push(call);
      if (call.op === 'members') return o.membersAnswer ? { ok: false, error: 'members-incomplete' } : { ok: true, members: [...channel] };
      if (call.op === 'remove') channel = channel.filter((u) => u !== call.user);
      if (call.op === 'invite') channel.push(call.user);
      if (call.op === 'private-thread') return { ok: true, messageRef: '1800000000.000001', channel: 'D' + call.user.slice(1) };
      return { ok: true, messageRef: '1800000000.000100' };
    },
    refs: memoryRefs(),
    textOf: async () => null,
    cameFromSurface: async () => !!o.fromSurface,
  };
  return { deps, calls, channel: () => channel };
}
const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({
  event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: `${APP}/bot/ops`, text: 'The rollback is done.', targets: [], ...over,
});
const said = (calls: SurfaceCall[]) => calls.filter((c) => c.op === 'post' || c.op === 'private-thread' || c.op === 'ephemeral' || c.op === 'card');

describe('the mirror reads both memberships live and fails closed', () => {
  it.each([
    ['an unlinked account', { channel: ['U0APPBOT', 'U0JORDAN', 'U0STRANGER'], links: { [JORDAN]: 'U0JORDAN' } }, 'U0STRANGER'],
    ['a linked person who is not a member', { channel: ['U0APPBOT', 'U0JORDAN', 'U0RILEY'], links: { [JORDAN]: 'U0JORDAN', [RILEY]: 'U0RILEY' } }, 'U0RILEY'],
  ])('DENY: a channel holding %s is told nothing, and that member is removed', async (_why, w0, outsider) => {
    const w = world({ ...w0, members: [JORDAN] });
    const out = await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(out).toEqual([{ binding: 'slack-premium/C0INCIDENT', mirrored: 'refused', reason: 'surface-member-not-in-conversation' }]);
    expect(said(w.calls)).toEqual([]);
    expect(w.calls).toContainEqual({ op: 'remove', channel: 'C0INCIDENT', user: outsider });
    // Once the channel holds members alone, the next message is mirrored.
    const next = await mirrorMessage(msg({ messageId: 'm-2' }), CLIENT_SURFACES, w.deps);
    expect(next[0].mirrored).toBe('post');
    expect(w.channel()).not.toContain(outsider);
  });

  it('a linked conversation member missing from the channel is invited; the app itself is never removed', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN'], members: [JORDAN, SAM], links: { [JORDAN]: 'U0JORDAN', [SAM]: 'U0SAM' } });
    expect((await mirrorMessage(msg(), CLIENT_SURFACES, w.deps))[0].mirrored).toBe('post');
    expect(w.calls).toContainEqual({ op: 'invite', channel: 'C0INCIDENT', user: 'U0SAM' });
    expect(w.calls.some((c) => c.op === 'remove')).toBe(false);
  });

  it('each of the connector\'s own apps missing from the channel is invited, and none is ever removed', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN'], members: [JORDAN], links: { [JORDAN]: 'U0JORDAN' } });
    const apps = { ...w.deps, bindingsOf: async () => [{ ...B, selfUserIds: ['U0APPBOT', 'U0OPSBOT', 'U0ADVISORBOT'] }] };
    expect((await mirrorMessage(msg(), CLIENT_SURFACES, apps))[0].mirrored).toBe('post');
    expect(w.calls.filter((c) => c.op === 'invite')).toEqual([
      { op: 'invite', channel: 'C0INCIDENT', user: 'U0OPSBOT' }, { op: 'invite', channel: 'C0INCIDENT', user: 'U0ADVISORBOT' },
    ]);
    expect(w.calls.some((c) => c.op === 'remove')).toBe(false);
    // ONCE THEY ARE IN, the next message invites nobody.
    w.calls.length = 0;
    await mirrorMessage(msg({ messageId: 'm-2' }), CLIENT_SURFACES, apps);
    expect(w.calls.some((c) => c.op === 'invite')).toBe(false);
  });

  it('DENY: a targeted message reaches each addressed linked member alone, in a private thread, and never the channel', async () => {
    const w = world({ channel: ['U0APPBOT', 'U0JORDAN', 'U0STRANGER'], members: [JORDAN, SAM], links: { [JORDAN]: 'U0JORDAN', [RILEY]: 'U0RILEY' } });
    const out = await mirrorMessage(msg({ targets: [JORDAN, SAM, RILEY], text: 'Only for you.' }), CLIENT_SURFACES, w.deps);
    expect(out[0].mirrored).toBe('private-thread');
    // Jordan is a member and linked; Sam is a member with no link; Riley is linked and not a member. Jordan's private thread is
    // opened once, headed with the channel, and the message goes into it.
    expect(said(w.calls)).toEqual([
      { op: 'private-thread', user: 'U0JORDAN', text: 'Only for you.', channelRef: 'C0INCIDENT' },
      { op: 'post', channel: 'D0JORDAN', thread: '1800000000.000001', text: 'Only for you.', markdownLinks: true },
    ]);
  });

  it('DENY: a member list the surface cannot give whole decides nothing', async () => {
    const w = world({ channel: ['U0JORDAN'], members: [JORDAN], links: { [JORDAN]: 'U0JORDAN' }, membersAnswer: 'incomplete' });
    expect((await mirrorMessage(msg(), CLIENT_SURFACES, w.deps))[0].mirrored).toBe('refused');
    expect(said(w.calls)).toEqual([]);
  });

  it('DENY: a message a person vend posted from the surface is not mirrored back', async () => {
    const w = world({ channel: ['U0JORDAN'], members: [JORDAN], links: { [JORDAN]: 'U0JORDAN' }, fromSurface: true });
    expect(await mirrorMessage(msg({ senderArn: JORDAN }), CLIENT_SURFACES, w.deps)).toEqual([{ binding: 'slack-premium/C0INCIDENT', mirrored: 'nothing', reason: 'came-from-surface' }]);
    expect(w.calls).toEqual([]);
  });
});

describe('the sender refuses on its own, before the credential is read', () => {
  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 'ae/connector/slack-premium/bot-token',
    channelContextParameter: '/ae/cc', identitiesTable: 'Identities', killSwitchParameter: '/ae/connectors/slack-premium/ingress-kill-switch',
  };
  function sender(o: { bound?: boolean; linked?: boolean; paused?: boolean | 'unreadable'; notPrivate?: boolean; sharedWith?: string } = {}) {
    _resetSurfaceSenderCache();
    const seen = { token: 0, fetch: [] as Array<{ url: string; init: any }>, watch: [] as string[] };
    const deps: SurfaceSenderDeps = {
      paused: async () => { if (o.paused === 'unreadable') throw new Error('denied'); return !!o.paused; },
      token: async () => { seen.token++; return 'xoxb-secret'; },
      watch: async (key) => { seen.watch.push(key); return o.bound === false ? null : { classification: 'premium' }; },
      linked: async () => o.linked !== false,
      fetch: async (url, init) => {
        if (url.endsWith('/conversations.info')) return { status: 200, json: async () => ({ ok: true, channel: { is_private: o.notPrivate !== true, is_ext_shared: !!o.sharedWith, ...(o.sharedWith ? { shared_team_ids: ['T0STRATUM', o.sharedWith] } : {}) } }) };
        if (url.endsWith('/auth.test')) return { status: 200, json: async () => ({ ok: true, user_id: 'U0APPBOT' }) };
        seen.fetch.push({ url, init });
        return { status: 200, json: async () => ({ ok: true, ts: '1800000000.000100' }) };
      },
    };
    return { deps, seen };
  }
  const post = { op: 'post', channel: 'C0INCIDENT', text: 'x' };

  describe('the connector\'s own apps', () => {
    const MULTI: SurfaceSenderConfig = { ...C, appIds: ['A0OPS', 'A0PLATFORM'], platformAppId: 'A0PLATFORM' };
    const multi = () => {
      _resetSurfaceSenderCache();
      const asked: Array<{ app?: string; url: string }> = [];
      const deps: SurfaceSenderDeps = {
        paused: async () => false, watch: async () => ({ classification: 'premium' }), linked: async () => false,
        token: async (_t, app) => (app ? `xoxb-${app}` : null),
        fetch: async (url, init) => {
          const app = String(init.headers.Authorization).replace('Bearer xoxb-', '');
          asked.push({ app, url });
          if (url.endsWith('/conversations.info')) return { status: 200, json: async () => ({ ok: true, channel: { is_private: true } }) };
          if (url.endsWith('/auth.test')) return { status: 200, json: async () => ({ ok: true, user_id: app === 'A0OPS' ? 'U0OPSBOT' : 'U0PLATFORMBOT' }) };
          return { status: 200, json: async () => ({ ok: true }) };
        },
      };
      return { deps, asked };
    };
    it('an invite of a declared app\'s own user, as the surface answers for that app\'s token, is made', async () => {
      const m = multi();
      expect((await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'invite', channel: 'C0INCIDENT', user: 'U0OPSBOT' } }, 'mirror', MULTI, m.deps)).ok).toBe(true);
      // EACH APP'S OWN USER WAS READ WITH THAT APP'S OWN TOKEN, and the invite made as the platform's app, the call naming none.
      expect(m.asked.filter((a) => a.url.endsWith('/auth.test')).map((a) => a.app).sort()).toEqual(['A0OPS', 'A0PLATFORM']);
      expect(m.asked.find((a) => a.url.endsWith('/conversations.invite'))).toEqual({ app: 'A0PLATFORM', url: expect.any(String) });
    });
    it('DENY: an invite of any other unlinked user is refused, whatever the call says it is', async () => {
      const m = multi();
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'invite', channel: 'C0INCIDENT', user: 'U0STRANGER' } }, 'mirror', MULTI, m.deps)).toEqual({ ok: false, error: 'unlinked-account' });
      expect(m.asked.some((a) => a.url.endsWith('/conversations.invite'))).toBe(false);
    });
    it('DENY: a private thread to an app\'s user is still refused: only an invite takes the connector\'s own apps', async () => {
      const m = multi();
      expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'private-thread', user: 'U0OPSBOT', text: 'x' } }, 'mirror', MULTI, m.deps)).toEqual({ ok: false, error: 'unlinked-account' });
    });
  });

  it('a call it makes goes to the adapter\'s one origin, the token in its header alone, no redirect followed', async () => {
    const s = sender();
    expect(await handleSurfaceCall({ teamId: 'T0STRATUM', call: post }, 'mirror', C, s.deps)).toEqual({ ok: true, messageRef: '1800000000.000100' });
    expect(s.seen.watch).toEqual(['watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT']);
    expect(s.seen.fetch).toHaveLength(1);
    expect(s.seen.fetch[0].url).toBe('https://slack.com/api/chat.postMessage');
    expect(s.seen.fetch[0].init).toMatchObject({ method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer xoxb-secret' } });
    expect(s.seen.fetch[0].init.body).not.toContain('xoxb');
  });

  it.each([
    ['an alias that may not post', { teamId: 'T0STRATUM', call: post }, 'vend', {}, 'op-not-for-this-caller'],
    ['the unqualified function', { teamId: 'T0STRATUM', call: post }, '', {}, 'unknown-alias'],
    ['an undeclared workspace', { teamId: 'T0OTHER', call: post }, 'mirror', {}, 'undeclared-workspace'],
    ['a channel no conversation of its classification binds', { teamId: 'T0STRATUM', call: post }, 'mirror', { bound: false }, 'unbound-channel'],
    ['a private thread from the mirror to an unlinked account', { teamId: 'T0STRATUM', call: { op: 'private-thread', user: 'U0STRANGER', text: 'x' } }, 'mirror', { linked: false }, 'unlinked-account'],
    ['an invite from the mirror of an unlinked account', { teamId: 'T0STRATUM', call: { op: 'invite', channel: 'C0INCIDENT', user: 'U0STRANGER' } }, 'mirror', { linked: false }, 'unlinked-account'],
    ['a malformed call', { teamId: 'T0STRATUM', call: { op: 'post', channel: 'https://evil.example', text: 'x' } }, 'mirror', {}, 'malformed'],
    ['a paused connector', { teamId: 'T0STRATUM', call: post }, 'mirror', { paused: true }, 'paused'],
    ['a channel that is not private', { teamId: 'T0STRATUM', call: post }, 'mirror', { notPrivate: true }, 'not-private'],
    ['a channel shared with an undeclared workspace', { teamId: 'T0STRATUM', call: post }, 'mirror', { sharedWith: 'T0OUTSIDE' }, 'shared-with-undeclared'],
    ['the app removing itself', { teamId: 'T0STRATUM', call: { op: 'remove', channel: 'C0INCIDENT', user: 'U0APPBOT' } }, 'vend', {}, 'own-app'],
    ['a kill switch that cannot be read', { teamId: 'T0STRATUM', call: post }, 'mirror', { paused: 'unreadable' }, 'paused'],
  ])('DENY: %s', async (_why, event, alias, o, error) => {
    const s = sender(o as never);
    expect(await handleSurfaceCall(event, alias, C, s.deps)).toEqual({ ok: false, error });
    // Nothing is said: the only calls made, where any, are the sender's own reads of the channel and itself.
    expect(s.seen.fetch).toEqual([]);
  });

  it('the vend\'s notice reaches the member it verified, whether or not they are linked, in a bound channel', async () => {
    const s = sender({ linked: false });
    const out = await handleSurfaceCall({ teamId: 'T0STRATUM', call: { op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0STRANGER', text: 'x' } }, 'vend', C, s.deps);
    expect(out.ok).toBe(true);
    expect(s.seen.fetch[0].url).toBe('https://slack.com/api/chat.postEphemeral');
  });
});

describe('the runtime reads a conversation\'s surface channels only where each binds back to it', () => {
  it('keeps a listed channel whose watch names this conversation, and drops one whose watch names another or none', async () => {
    const rows: Record<string, unknown> = {
      [ROOM]: { surfaces: ['slack-premium#T0STRATUM#C0INCIDENT', 'slack-premium#T0STRATUM#C0ELSEWHERE', 'slack-premium#T0STRATUM#C0NOWATCH', 'slack-basic#T0STRATUM#C0X'] },
      'watch#slack#premium#slack-premium#T0STRATUM#C0INCIDENT': { room: 'inc-1', classification: 'premium', selfUserIds: ['U0APPBOT'] },
      'watch#slack#premium#slack-premium#T0STRATUM#C0ELSEWHERE': { room: 'inc-2', classification: 'premium' },
    };
    const d = mirrorDeps({
      channelContextParameter: '/ae/cc', identitiesTable: 'Identities', grantsTablePrefix: 'ae-person-grants-',
      connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 'ae-surface-sender-slack-premium' }],
    }, {
      ssm: { send: async () => ({ Parameter: { Value: 'cc' } }) },
      doc: { send: async (cmd: any) => ({ Item: rows[cmd.input.Key.channelArn] }) },
      // The sender answers the app's own user, which the mirror reads from the surface, never from the watch.
      lambda: { send: async () => ({ Payload: Buffer.from(JSON.stringify({ ok: true, self: 'U0APPBOT' })) }) }, chime: { send: async () => ({}) },
    }, () => ({}));
    expect(await d.bindingsOf(ROOM)).toEqual([{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] }]);
  });

  it('mirrors the stored record of a person or an assistant, and never a control or non-persistent message', () => {
    const event = (over: Record<string, unknown>) => ({ EventType: 'CREATE_CHANNEL_MESSAGE', Payload: { ChannelArn: ROOM, MessageId: 'm-1', Sender: { Arn: JORDAN }, Content: 'hi%20there', ...over } });
    expect(mirroredMessageOf(event({}))).toMatchObject({ event: 'CREATE_CHANNEL_MESSAGE', text: 'hi there', targets: [] });
    expect(mirroredMessageOf(event({ Target: [{ MemberArn: SAM }] }))?.targets).toEqual([SAM]);
    expect(mirroredMessageOf(event({ Type: 'CONTROL' }))).toBeNull();
    expect(mirroredMessageOf(event({ Persistence: 'NON_PERSISTENT' }))).toBeNull();
    // A membership change is read, to reconcile the channel, and says nothing.
    expect(mirroredMessageOf({ EventType: 'CREATE_CHANNEL_MEMBERSHIP', Payload: { ChannelArn: ROOM } } as never)).toMatchObject({ event: 'CREATE_CHANNEL_MEMBERSHIP', text: '' });
    expect(mirroredMessageOf({ EventType: 'CREATE_CHANNEL', Payload: { ChannelArn: ROOM } } as never)).toBeNull();
  });
});
