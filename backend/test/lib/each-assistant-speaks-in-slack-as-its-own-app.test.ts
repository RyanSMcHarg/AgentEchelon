/**
 * EACH ASSISTANT SPEAKS IN SLACK AS ITS OWN APP (integrated edition PLAN, Phase 4b steps 3 and 7).
 *
 *  - an assistant's message posts as its own app, found by its bot's own `assistant` tag; a message no assistant authored (a person's,
 *    a relay's, the platform's) posts as the platform's app; an edit or a delete follows the app that posted;
 *  - each app has its own private conversation with a member, so a private thread is per conversation, member and app;
 *  - the sender uses the named app's own token and never another's; an app the connector does not declare is refused;
 *  - the registry refuses an assistant mapped to an undeclared app, a platform app outside `appIds`, and one of several apps that is
 *    neither an assistant's nor the platform's.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { dmKey, mirrorMessage, refKey, type MirrorDeps, type MirroredMessage, type SurfaceCall, type SurfaceRef } from '../../lambda/src/lib/client-surface/surface';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { connectorErrors } from '../../lib/config/connectors';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const OPS_BOT = `${APP}/bot/bot-ops`;
const ADVISOR_BOT = `${APP}/bot/bot-advisor`;
const B = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APP'] };
const APPS: Record<string, string> = { [OPS_BOT]: 'A0OPS', [ADVISOR_BOT]: 'A0ADVISOR' };

function world(refs0: Record<string, SurfaceRef> = {}) {
  const calls: SurfaceCall[] = [];
  const refs = new Map<string, SurfaceRef>(Object.entries(refs0));
  const deps: MirrorDeps = {
    bindingsOf: async () => [B], conversationMembers: async () => [JORDAN],
    personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : null), accountOf: async () => 'U0JORDAN',
    admits: async () => 'admitted' as const,
    call: async (_b, call) => {
      calls.push(call);
      if (call.op === 'members') return { ok: true, members: ['U0APP', 'U0JORDAN'] };
      if (call.op === 'private-thread') return { ok: true, messageRef: '1800000000.000001', channel: call.app === 'A0OPS' ? 'D0OPSJORDAN' : 'D0PLATJORDAN' };
      return { ok: true, messageRef: '1800000000.000100' };
    },
    refs: memoryRefs(refs),
    textOf: async () => null, cameFromSurface: async () => false,
    appFor: async (_b, sender) => APPS[sender] ?? 'A0PLATFORM',
    bindThread: async () => undefined,
  };
  return { deps, calls, refs };
}
const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS_BOT, text: 'Rolled back.', targets: [], ...over });

describe('each assistant posts as its own app', () => {
  it.each([
    ['Ops', OPS_BOT, 'A0OPS'],
    ['Advisor', ADVISOR_BOT, 'A0ADVISOR'],
    ['a person (no assistant authored it)', JORDAN, 'A0PLATFORM'],
  ])('%s\'s message posts as %s', async (_who, sender, app) => {
    const w = world();
    await mirrorMessage(msg({ senderArn: sender }), CLIENT_SURFACES, w.deps);
    expect(w.calls.find((c) => c.op === 'post')).toMatchObject({ app });
    expect(w.refs.get(refKey(B, 'm-1'))).toMatchObject({ app });
  });

  it('an edit and a delete follow the app that posted, whoever the stream names now', async () => {
    const w = world({ [refKey(B, 'm-1')]: { messageRef: '1800000000.000100', app: 'A0OPS' } });
    await mirrorMessage(msg({ event: 'UPDATE_CHANNEL_MESSAGE', senderArn: ADVISOR_BOT, text: 'Rolled back, verified.' }), CLIENT_SURFACES, w.deps);
    expect(w.calls.find((c) => c.op === 'update')).toMatchObject({ app: 'A0OPS' });
  });

  it('a private thread is per conversation, member and app', async () => {
    const w = world();
    await mirrorMessage(msg({ targets: [JORDAN] }), CLIENT_SURFACES, w.deps);
    expect(w.refs.get(dmKey(B, ROOM, 'U0JORDAN', 'A0OPS'))).toMatchObject({ channel: 'D0OPSJORDAN' });
    expect(w.calls.filter((c) => c.op === 'post')).toEqual([expect.objectContaining({ channel: 'D0OPSJORDAN', app: 'A0OPS' })]);
  });
});

describe('the sender uses each app\'s own token, and never another\'s', () => {
  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0PLATFORM'], botTokenSecret: 's',
    channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks',
  };
  const tokens: Record<string, string> = { 'T0STRATUM:A0OPS': 'xoxb-ops', 'T0STRATUM:A0PLATFORM': 'xoxb-platform' };
  const sender = (): { deps: SurfaceSenderDeps; auth: string[] } => {
    const auth: string[] = [];
    return {
      auth,
      deps: {
        paused: async () => false, token: async (team, app) => (app ? tokens[`${team}:${app}`] ?? null : null), watch: async () => ({ classification: 'premium' }), linked: async () => true,
        fetch: async (url, init) => {
          if (url.endsWith('/conversations.info')) return { status: 200, json: async () => ({ ok: true, channel: { is_private: true } }) };
          auth.push(init.headers.Authorization);
          return { status: 200, json: async () => ({ ok: true, ts: '1800000000.000100' }) };
        },
      },
    };
  };
  const post = (app?: string) => ({ teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0INCIDENT', text: 'x', ...(app ? { app } : {}) } });

  it('posts as the named app with that app\'s token', async () => {
    _resetSurfaceSenderCache();
    const s = sender();
    expect((await handleSurfaceCall(post('A0OPS'), 'mirror', C, s.deps)).ok).toBe(true);
    expect(s.auth).toEqual(['Bearer xoxb-ops']);
  });

  it('DENY: an app the connector does not declare is refused, and a declared app with no token of its own borrows none', async () => {
    _resetSurfaceSenderCache();
    const s = sender();
    expect(await handleSurfaceCall(post('A0FORGED'), 'mirror', C, s.deps)).toEqual({ ok: false, error: 'undeclared-app' });
    expect(await handleSurfaceCall(post('A0PLATFORM'), 'mirror', { ...C, appIds: [...C.appIds!, 'A0ADVISOR'] }, s.deps)).toMatchObject({ ok: true });
    expect(await handleSurfaceCall(post('A0ADVISOR'), 'mirror', { ...C, appIds: [...C.appIds!, 'A0ADVISOR'] }, s.deps)).toEqual({ ok: false, error: 'no-credential' });
    expect(s.auth).toEqual(['Bearer xoxb-platform']);
  });
});

describe('the registry', () => {
  const ctx = { issuers: [{ id: 'deployment', classifications: ['premium'] }], isConversational: (c: string) => c === 'premium', grantsFor: (c: string) => [c] };
  const entry = (slack: Record<string, unknown>) => ({ id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS', 'A0PLATFORM'], ...slack } });
  it('accepts each assistant\'s app and the platform\'s', () => {
    expect(connectorErrors([entry({ assistants: { ops: 'A0OPS' }, platformAppId: 'A0PLATFORM' })], ctx, ['connectors'])).toEqual([]);
  });
  it.each([
    ['an assistant mapped to an undeclared app', { assistants: { ops: 'A0FORGED' } }],
    ['a platform app outside appIds', { platformAppId: 'A0FORGED' }],
    ['an assistant id of another shape', { assistants: { 'Ops Lead': 'A0OPS' } }],
  ])('DENY: %s', (_why, slack) => {
    expect(connectorErrors([entry(slack)], ctx, ['connectors']).length).toBeGreaterThan(0);
  });
  it.each([
    ['one of several apps that is neither an assistant\'s nor the platform\'s', { assistants: { ops: 'A0OPS' } }, ['A0PLATFORM']],
    ['several apps, none mapped', {}, ['A0OPS', 'A0PLATFORM']],
  ])('DENY: %s (the mirror would read it as an outsider it cannot remove)', (_why, slack, unmapped) => {
    const errors = connectorErrors([entry(slack)], ctx, ['connectors']);
    expect(errors).toEqual(unmapped.map((a) => expect.stringContaining(`slack app "${a}" is neither an assistant's`)));
  });
  it('one app needs no mapping: the mirror and the sender both read that one app', () => {
    expect(connectorErrors([entry({ appIds: ['A0OPS'] })], ctx, ['connectors'])).toEqual([]);
  });
});
