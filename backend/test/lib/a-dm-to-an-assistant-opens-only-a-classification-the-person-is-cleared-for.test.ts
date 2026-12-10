/**
 * A DM TO AN ASSISTANT OPENS ONLY A CLASSIFICATION THE PERSON IS CLEARED FOR (integrated edition PLAN, Phase 4b step 6, deny).
 *
 *  - a linked person cleared for the vend's classification who sends an assistant's app a top-level direct message has a 1:1 with
 *    that assistant opened through the classification's own creator, and the message posted into it as them; a later one reaches it;
 *  - DENY: an unlinked account, a person not admitted at the classification, a direct message to the platform's app, and a creator
 *    that opens nothing each post nothing and open nothing;
 *  - the creator refuses a request whose surface names are not a connector, a workspace, a direct channel and a user, and its id
 *    for one surface conversation is always the same (create-or-get);
 *  - the mirror binds a 1:1 only to the linked account its creator's tags name; the sender says a direct channel's top level only
 *    where a 1:1 binds it.
 */
import { createHmac } from 'crypto';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { decideQueuedDelivery, type VendDeps, type PersonPost } from '../../lambda/src/lib/connectors/person-vend';
import { directRequestProblem } from '../../lambda/src/create-conversation-at-classification';
import { DIRECT_OPEN_ALIAS, creatorDirectAliasRefusal } from '../../lambda/src/lib/creator-callers';
import { surfaceDirectChannelIdOf } from '../../lambda/src/lib/channel-creation';
import { bindConversation, type DeclaredBinding, type MirrorDeps } from '../../lambda/src/lib/client-surface/surface';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig } from '../../lambda/src/surface-sender';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const DM_ROOM = `${APP}/channel/conv-dm-1`;
const JORDAN = `${APP}/user/person-jordan`;
const SECRET = 'sec';
const TS = '1800000000';
const NOW = 1_800_000_000_000;
const K = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0PLATFORM'], assistants: { ops: 'A0OPS' } };
const DM_KEY = 'watch#slack#premium#slack-premium#T0STRATUM#D0JORDAN';
// EACH APP SIGNS WITH ITS OWN SECRET (Slack issues one per app): the connector's secret maps each declared app to its own.
const SECRETS = JSON.stringify({ A0OPS: SECRET, A0PLATFORM: `${SECRET}-platform` });
const secretOf = (raw: string) => (JSON.parse(raw).api_app_id === 'A0PLATFORM' ? `${SECRET}-platform` : SECRET);
const signed = (raw: string) => ({ connectorId: 'slack-premium', kind: 'events', body: Buffer.from(raw).toString('base64'), timestamp: TS, signature: `v0=${createHmac('sha256', secretOf(raw)).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW });
const dm = (app = 'A0OPS', event: Record<string, unknown> = {}) => signed(JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: app, event_id: 'Ev0DM1', event: { type: 'message', channel_type: 'im', channel: 'D0JORDAN', user: 'U0JORDAN', text: 'what changed on checkout?', ts: '1800000000.000500', ...event } }));

function vend(o: { watches?: Record<string, { room: string; classification: string }>; person?: ParticipantOutcome; opens?: string | null } = {}) {
  const posted: PersonPost[] = [];
  const opened: unknown[] = [];
  const notices: unknown[] = [];
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRETS, underLimit: async () => true,
    person: async () => o.person ?? { role: 'sender', state: 'admitted', personArn: JORDAN },
    conversationOf: async (key) => (o.watches ?? {})[key] ?? null,
    isMember: async (room, person) => room === DM_ROOM && person === JORDAN,
    extract: async (_k, raw) => JSON.parse(raw).event.text,
    claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async (p) => { posted.push(p); return 'msg-1'; },
    notice: async (_t, call) => { notices.push(call); }, noticeText: (f) => `[${f}]`, mintLink: async () => null,
    pressTask: async () => ({ ok: true }),
    openDirect: async (open) => { opened.push(open); return o.opens === undefined ? DM_ROOM : o.opens; },
  };
  return { posted, opened, notices, decide: (m: unknown) => decideQueuedDelivery(m, K, APP, deps) };
}

describe('a top-level direct message to an assistant\'s app', () => {
  it('opens a cleared person\'s 1:1 with that assistant through the classification\'s creator, and posts into it as them', async () => {
    const v = vend();
    expect((await v.decide(dm())).disposition).toBe('posted');
    expect(v.opened).toEqual([{ personArn: JORDAN, assistant: 'ops', connectorId: 'slack-premium', teamId: 'T0STRATUM', channelId: 'D0JORDAN', userId: 'U0JORDAN' }]);
    expect(v.posted).toEqual([expect.objectContaining({ personArn: JORDAN, channelArn: DM_ROOM, text: 'what changed on checkout?' })]);
    expect(v.posted[0].target).toBeUndefined();
  });

  it('a later one reaches the 1:1 its binding names, and opens nothing', async () => {
    const v = vend({ watches: { [DM_KEY]: { room: DM_ROOM, classification: 'premium' } } });
    expect((await v.decide(dm())).disposition).toBe('posted');
    expect(v.opened).toEqual([]);
  });

  it.each<[string, Parameters<typeof vend>[0], unknown, string]>([
    ['an unlinked account', { person: { role: 'sender', state: 'unresolved' } }, dm(), 'unlinked'],
    ['a person not admitted at this classification', { person: { role: 'sender', state: 'refused', personArn: JORDAN } }, dm(), 'not-admitted'],
    ['a direct message to the platform\'s app, which no assistant is', {}, dm('A0PLATFORM'), 'unresolved-conversation'],
    ['a creator that opens nothing (another classification, not the primary assistant)', { opens: null }, dm(), 'unresolved-conversation'],
  ])('DENY: %s posts nothing', async (_why, o, m, reason) => {
    const v = vend(o);
    expect(await v.decide(m)).toEqual({ disposition: 'refused', reason });
    expect(v.posted).toEqual([]);
    if (reason !== 'unresolved-conversation' || (o as { opens?: unknown }).opens === undefined) expect(v.opened).toEqual([]);
  });
});

describe('the creator\'s direct request', () => {
  const req = (over: Record<string, unknown> = {}, surface: Record<string, unknown> = {}) => ({
    kind: 'direct' as const, classification: 'premium', userArn: JORDAN, assistant: 'ops',
    surface: { connectorId: 'slack-premium', teamId: 'T0STRATUM', channelId: 'D0JORDAN', userId: 'U0JORDAN', ...surface }, ...over,
  });
  it('serves a request that names a person, an assistant and a surface direct conversation', () => {
    expect(directRequestProblem(req(), APP)).toBeNull();
  });
  it.each([
    ['a person of another instance', req({ userArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/user/x' })],
    ['a channel that is not a direct one', req({}, { channelId: 'C0INCIDENT' })],
    ['a malformed workspace', req({}, { teamId: 'stratum' })],
    ['no assistant', req({ assistant: '' })],
  ])('DENY: %s', (_why, r) => {
    expect(directRequestProblem(r as never, APP)).not.toBeNull();
  });
  it('names one surface conversation by one id, and another by another', () => {
    expect(surfaceDirectChannelIdOf('slack-premium', 'T0STRATUM', 'D0JORDAN')).toBe(surfaceDirectChannelIdOf('slack-premium', 'T0STRATUM', 'D0JORDAN'));
    expect(surfaceDirectChannelIdOf('slack-premium', 'T0STRATUM', 'D0JORDAN')).not.toBe(surfaceDirectChannelIdOf('slack-premium', 'T0STRATUM', 'D0ALEX'));
    expect(surfaceDirectChannelIdOf('slack-premium', 'T0STRATUM', 'D0JORDAN')).toMatch(/^conv-dm-[0-9a-f]{40}$/);
  });
});

describe("DENY: the vend reaches its creator's 1:1 open alone, through the direct-open alias", () => {
  const CREATOR = 'arn:aws:lambda:us-east-1:111122223333:function:AgentEchelonAssistants-premium-ConversationCreator';
  it('a 1:1 open is served through the direct-open alias alone, and the alias serves nothing else', () => {
    expect(creatorDirectAliasRefusal(true, `${CREATOR}:${DIRECT_OPEN_ALIAS}`)).toBeUndefined();
    expect(creatorDirectAliasRefusal(false, CREATOR)).toBeUndefined();
    expect(creatorDirectAliasRefusal(true, CREATOR)).toBe('NOT_THE_VEND');
    expect(creatorDirectAliasRefusal(true, `${CREATOR}:role-add`)).toBe('NOT_THE_VEND');
    expect(creatorDirectAliasRefusal(false, `${CREATOR}:${DIRECT_OPEN_ALIAS}`)).toBe('DIRECT_ONLY');
  });
  it('DENY: the creator reads the person\'s clearance itself, live, before a 1:1 is created or re-opened, and refuses when it does not reach', () => {
    const src = readFileSync(resolve(__dirname, '../../lambda/src/create-conversation-at-classification.ts'), 'utf8');
    const body = src.slice(src.indexOf('async function createDirectConversation'));
    const check = body.indexOf('personReaches(defaultDirectory(), req.userArn, CLASSIFICATION)');
    expect(check).toBeGreaterThan(0);
    expect(body.slice(check, check + 300)).toMatch(/if \(reach !== 'cleared'\) return \{ ok: false, code: 'NOT_CLEARED'/);
    expect(check).toBeLessThan(body.indexOf('createConversationForSurfaceDirect('));
    expect(check).toBeLessThan(body.indexOf('readChannelTags('));
  });
  it('the creator refuses either before it reads anything', async () => {
    const { handler } = require('../../lambda/src/create-conversation-at-classification') as typeof import('../../lambda/src/create-conversation-at-classification');
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const typed = { classification: 'premium', userArn: JORDAN, modelId: 'm' };
    const direct = { kind: 'direct' as const, classification: 'premium', userArn: JORDAN, assistant: 'ops', surface: { connectorId: 'slack-premium', teamId: 'T0STRATUM', channelId: 'D0JORDAN', userId: 'U0JORDAN' } };
    expect(await handler(typed, { invokedFunctionArn: `${CREATOR}:${DIRECT_OPEN_ALIAS}` })).toMatchObject({ ok: false, code: 'DIRECT_ONLY' });
    expect(await handler(direct, { invokedFunctionArn: CREATOR })).toMatchObject({ ok: false, code: 'NOT_THE_VEND' });
    expect(await handler(direct)).toMatchObject({ ok: false, code: 'NOT_THE_VEND' });
  });
});

describe('the mirror binds a 1:1 to the account its tags name alone', () => {
  const d: DeclaredBinding = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'D0JORDAN', direct: { user: 'U0JORDAN', person: JORDAN } };
  const deps = (account: string | null) => {
    const written: unknown[] = [];
    const m = {
      declaredBindings: async () => [d], claimBinding: async () => true, writeBinding: async (b: unknown) => { written.push(b); return true; },
      accountOf: async () => account, call: async () => ({ ok: true, self: 'U0APP' }),
    } as unknown as MirrorDeps;
    return { m, written };
  };
  it('binds where the person\'s linked account is the user the tags name', async () => {
    const w = deps('U0JORDAN');
    expect((await bindConversation(DM_ROOM, CLIENT_SURFACES, w.m)).bound).toHaveLength(1);
    expect(w.written).toEqual([expect.objectContaining({ channelId: 'D0JORDAN' })]);
  });
  it.each([['another account', 'U0ALEX'], ['no account', null]])('DENY: binds nothing where the person links %s', async (_why, account) => {
    const w = deps(account);
    expect((await bindConversation(DM_ROOM, CLIENT_SURFACES, w.m)).bound).toEqual([]);
    expect(w.written).toEqual([]);
  });
});

describe('the sender says a direct channel\'s top level only where a 1:1 binds it', () => {
  const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
  const call = { teamId: 'T0STRATUM', call: { op: 'post', channel: 'D0JORDAN', text: 'Here is what changed.' } };
  const deps = (bound: boolean) => ({
    paused: async () => false, token: async () => 'xoxb', linked: async () => true,
    watch: async (key: string) => (bound && key.endsWith('#D0JORDAN') ? { classification: 'premium', user: 'U0JORDAN' } : null),
    // SLACK SAYS WHOSE DIRECT CHANNEL IT IS: Jordan's, the user the watch names.
    fetch: async (url: string) => ({ status: 200, json: async () => (url.endsWith('/conversations.info') ? { ok: true, channel: { id: 'D0JORDAN', is_im: true, user: 'U0JORDAN' } } : { ok: true, ts: '1800000000.000600' }) }),
  });
  it('posts where it is bound', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall(call, 'mirror', C, deps(true))).toMatchObject({ ok: true });
  });
  it('DENY: refuses where nothing binds it', async () => {
    _resetSurfaceSenderCache();
    expect(await handleSurfaceCall(call, 'mirror', C, deps(false))).toEqual({ ok: false, error: 'unbound-channel' });
  });
});
