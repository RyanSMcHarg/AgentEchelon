/**
 * A STATUS MESSAGE HAS ITS CHANNEL'S BOOKMARKS BESIDE IT (integrated edition PLAN, Phase 4b step 7a).
 *
 *  - with the status message's post or rewrite, the bound channel gets one bookmark of each kind: the conversation's own dashboard,
 *    always; the PagerDuty incident, titled by its number, while the status links it; and the call while the status says its join link;
 *  - once per kind per channel: a delivery again or a rewrite that changes nothing says nothing, a changed link or title edits that one
 *    bookmark, a bookmark removed on Slack is added anew, and the call's bookmark is removed once the status stops saying the call;
 *  - DENY: a Metadata hint the row does not confirm, a person's message, a private copy, a direct binding, and a row another delivery holds;
 *  - a scope the app was not granted (`missing_scope`) is told once, says nothing in the channel, and is not tried again for a while;
 *  - the sender bookmarks beside the bound conversation's status message alone, with links it declares: DENY a foreign link, another
 *    message, a direct channel, an unbound channel and the vend's alias;
 *  - the titles come from the `surface-mirror` template, and a status carries the record's number of its digits alone.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';
import {
  SURFACE_CLAIM_STALE_MS, SURFACE_INDEX_ROW_ATTRIBUTES, SURFACE_SCOPE_RECHECK_MS, _resetSurfaceScopeChecks, bookmarkLinkDeclared, bookmarksKey, dashboardLinkOf, mirrorMessage, refKey, surfaceCallMisfit,
  type MirrorDeps, type MirroredMessage, type SurfaceAnswer, type SurfaceBookmarks, type SurfaceCall, type SurfaceRef, type SurfaceStatusLinks,
} from '../../lambda/src/lib/client-surface/surface';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { mirrorDeps } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { conversationDashboardLink, statusLinks } from '../../lambda/src/lib/router/status-message';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { memoryRefs } from './surface-refs-fixture';
import { readFileSync } from 'fs';
import { join } from 'path';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const OPS = `${APP}/bot/ops`;
const JORDAN = `${APP}/user/person-jordan`;
const PD = 'https://example.pagerduty.com/incidents/Q1ABCDEF';
const PD2 = 'https://example.pagerduty.com/incidents/Q2GHIJKL';
const ZOOM = 'https://us02web.zoom.us/j/81234567890?pwd=abc123';
const DASH = '?conversation=inc-1&view=dashboard';
const TS = '1800000000.000200';
const B = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };
const TITLES: Record<string, string> = { dashboard: 'Dashboard', record: 'PagerDuty #', recordUnnumbered: 'PagerDuty incident', call: 'Zoom call' };

type Bookmarked = Extract<SurfaceCall, { op: 'bookmark' }>;

describe('the mirror keeps one bookmark of each kind beside the status message', () => {
  beforeEach(() => _resetSurfaceScopeChecks());
  const world = (o: { status?: SurfaceStatusLinks | null; row?: SurfaceBookmarks; held?: boolean; answer?: (c: Bookmarked) => SurfaceAnswer; pinned?: boolean; app?: string } = {}) => {
    const calls: SurfaceCall[] = [];
    const refs = new Map<string, SurfaceRef>([[refKey(B, 'm-status'), { messageRef: TS, app: o.app ?? 'A0OPS', by: OPS, ...(o.pinned === false ? {} : { pinned: true }) }]]);
    if (o.row) refs.set(bookmarksKey(B), { bookmarks: o.row });
    const claims: string[] = [];
    let held = o.held ?? false;
    const scope: string[] = [];
    let next = 0;
    const deps: MirrorDeps = {
      bindingsOf: async () => [B],
      conversationMembers: async () => [JORDAN],
      personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : null),
      accountOf: async () => 'U0JORDAN',
      admits: async () => 'admitted' as const,
      call: async (_b, call) => {
        calls.push(call);
        if (call.op === 'members') return { ok: true, members: ['U0APPBOT', 'U0JORDAN'] };
        if (call.op === 'bookmark') {
          if (o.answer) return o.answer(call);
          return call.action === 'remove' ? { ok: true } : { ok: true, bookmark: call.bookmark ?? `Bk0NEW${++next}` };
        }
        return { ok: true, messageRef: TS };
      },
      refs: memoryRefs(refs),
      textOf: async () => null,
      cameFromSurface: async () => false,
      isStatusMessage: async (_c, id) => id === 'm-status',
      appFor: async () => 'A0OPS',
      statusLinksOf: async (_c, id) => (id === 'm-status' ? (o.status === undefined ? { dashboard: DASH, record: PD, recordNumber: '9', call: ZOOM } : o.status) : null),
      bookmarkTitleOf: (kind, _vendor, number) => (kind === 'record' ? (number ? `${TITLES.record}${number}` : TITLES.recordUnnumbered) : TITLES[kind]),
      bookmarkRow: {
        claim: async (key) => { claims.push(`claim ${key}`); if (held) return null; held = true; return 'holder-1'; },
        record: async (key, bookmarks) => { refs.set(key, { ...refs.get(key), bookmarks: { ...bookmarks } }); },
        release: async (key, holder) => { claims.push(`release ${key}`); if (holder === 'holder-1') held = false; },
      },
      scopeMissing: (_b, op) => { scope.push(op); },
    };
    return { deps, calls, refs, claims, scope, bookmarks: () => refs.get(bookmarksKey(B))?.bookmarks };
  };
  const statusText = (call = true) => `Incident status: acknowledged.\nThe incident record: ${PD}${call ? `\nThe call: ${ZOOM}` : ''}\nThe dashboard: [open it](${DASH})`;
  const status = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({
    event: 'UPDATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-status', senderArn: OPS, text: statusText(), targets: [], statusHint: true, ...over,
  });
  const marks = (calls: SurfaceCall[]) => calls.filter((c): c is Bookmarked => c.op === 'bookmark');
  const all: SurfaceBookmarks = {
    dashboard: { id: 'Bk0DASH1', link: DASH, title: 'Dashboard' },
    record: { id: 'Bk0PD1', link: PD, title: 'PagerDuty #9' },
    call: { id: 'Bk0ZOOM1', link: ZOOM, title: 'Zoom call' },
  };

  it('with the first post, adds the dashboard, the PagerDuty incident by its number and the call, as the app that posted it, and records each', async () => {
    const w = world({ pinned: false });
    const refs = w.refs;
    refs.delete(refKey(B, 'm-status'));
    await mirrorMessage(status({ event: 'CREATE_CHANNEL_MESSAGE' }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toEqual([
      { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'dashboard', action: 'add', url: DASH, title: 'Dashboard', app: 'A0OPS' },
      { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'record', action: 'add', url: PD, title: 'PagerDuty #9', app: 'A0OPS' },
      { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'call', action: 'add', url: ZOOM, title: 'Zoom call', app: 'A0OPS' },
    ]);
    expect(w.bookmarks()).toEqual({
      dashboard: { id: 'Bk0NEW1', link: DASH, title: 'Dashboard' }, record: { id: 'Bk0NEW2', link: PD, title: 'PagerDuty #9' }, call: { id: 'Bk0NEW3', link: ZOOM, title: 'Zoom call' },
    });
    expect(w.claims).toEqual([`claim ${bookmarksKey(B)}`, `release ${bookmarksKey(B)}`]);
  });

  it('a delivery again, or a rewrite that changes nothing they say, says nothing and takes no claim', async () => {
    const w = world({ row: all });
    await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
    await mirrorMessage(status({ event: 'CREATE_CHANNEL_MESSAGE' }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toEqual([]);
    expect(w.claims).toEqual([]);
  });

  it('a changed link edits that one bookmark in place, by its id', async () => {
    const w = world({ row: all, status: { dashboard: DASH, record: PD2, recordNumber: '9', call: ZOOM } });
    await mirrorMessage(status({ text: statusText().replace(PD, PD2) }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toEqual([{ op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'record', action: 'edit', bookmark: 'Bk0PD1', url: PD2, title: 'PagerDuty #9', app: 'A0OPS' }]);
    expect(w.bookmarks()?.record).toEqual({ id: 'Bk0PD1', link: PD2, title: 'PagerDuty #9' });
  });

  it('a record first said with no number is titled by its unnumbered form, and retitled once its number is held', async () => {
    const w = world({ status: { dashboard: DASH, record: PD }, row: { dashboard: all.dashboard }, });
    await mirrorMessage(status({ text: statusText(false) }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls).map((c) => [c.kind, c.action, c.title])).toEqual([['record', 'add', 'PagerDuty incident']]);
    const later = world({ status: { dashboard: DASH, record: PD, recordNumber: '9' }, row: w.bookmarks() });
    await mirrorMessage(status({ text: statusText(false) }), CLIENT_SURFACES, later.deps);
    expect(marks(later.calls).map((c) => [c.kind, c.action, c.bookmark, c.title])).toEqual([['record', 'edit', 'Bk0NEW1', 'PagerDuty #9']]);
  });

  it('the call\'s bookmark is removed once the status stops saying the call (the resolved stage), and the rest stand', async () => {
    const w = world({ row: all });
    await mirrorMessage(status({ text: statusText(false) }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toEqual([{ op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'call', action: 'remove', bookmark: 'Bk0ZOOM1', app: 'A0OPS' }]);
    expect(w.bookmarks()).toEqual({ dashboard: all.dashboard, record: all.record });
  });

  it('a bookmark removed on Slack is added anew, once', async () => {
    const w = world({
      row: all, status: { dashboard: DASH, record: PD2, recordNumber: '9', call: ZOOM },
      answer: (c) => (c.action === 'edit' ? { ok: false, error: 'not_found' } : { ok: true, bookmark: 'Bk0PD2' }),
    });
    await mirrorMessage(status({ text: statusText().replace(PD, PD2) }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls).map((c) => c.action)).toEqual(['edit', 'add']);
    expect(w.bookmarks()?.record).toEqual({ id: 'Bk0PD2', link: PD2, title: 'PagerDuty #9' });
  });

  it.each([
    ['a hint the conversation\'s row does not confirm', { status: null }, {}],
    ['a person\'s message, whatever it hints', {}, { senderArn: JORDAN }],
    ['a message with no hint', {}, { statusHint: undefined }],
  ])('DENY: %s bookmarks nothing', async (_why, opts, over) => {
    const w = world(opts as never);
    await mirrorMessage(status(over as Partial<MirroredMessage>), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toEqual([]);
    expect(w.bookmarks()).toBeUndefined();
  });

  it('DENY: a row another delivery holds is left to it, and nothing is said twice', async () => {
    const w = world({ held: true });
    await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toEqual([]);
  });

  it('a claim that fails (a write the grant refuses) says nothing and is logged for the operators, never passed over in silence', async () => {
    const w = world();
    w.deps.bookmarkRow!.claim = async () => { throw Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' }); };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
      expect(marks(w.calls)).toEqual([]);
      const logged = warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('"_auditEvent":"surface_bookmark_unclaimed"'));
      expect(logged).toEqual([expect.stringContaining('"err":"AccessDeniedException"')]);
    } finally {
      warn.mockRestore();
    }
  });

  it('a scope the app was not granted is told once, says nothing in the channel, and is not tried again within the window', async () => {
    const w = world({ answer: () => ({ ok: false, error: 'missing_scope' }) });
    await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
    await mirrorMessage(status({ text: statusText(false) }), CLIENT_SURFACES, w.deps);
    expect(marks(w.calls)).toHaveLength(1);
    expect(w.scope).toEqual(['bookmark']);
    expect(w.calls.filter((c) => c.op === 'ephemeral' || c.op === 'post' || c.op === 'private-thread')).toEqual([]);
    expect(w.claims.filter((c) => c.startsWith('release'))).toHaveLength(1);
    // PAST THE WINDOW it is tried again, so a scope granted later takes effect without a restart.
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now + SURFACE_SCOPE_RECHECK_MS + 1);
    try {
      await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
    } finally {
      spy.mockRestore();
    }
    expect(marks(w.calls)).toHaveLength(2);
  });

  it('a scope one app lacks holds that app\'s bookmarks alone; another app of the same connector goes on', async () => {
    const lacking = world({ app: 'A0OPS', answer: () => ({ ok: false, error: 'missing_scope' }) });
    await mirrorMessage(status(), CLIENT_SURFACES, lacking.deps);
    expect(lacking.scope).toEqual(['bookmark']);
    const granted = world({ app: 'A0OTHER' });
    await mirrorMessage(status(), CLIENT_SURFACES, granted.deps);
    expect(marks(granted.calls).map((c) => [c.kind, c.action, c.app])).toEqual([['dashboard', 'add', 'A0OTHER'], ['record', 'add', 'A0OTHER'], ['call', 'add', 'A0OTHER']]);
    // AND THE APP THAT LACKS IT is still held within the window.
    const again = world({ app: 'A0OPS' });
    await mirrorMessage(status(), CLIENT_SURFACES, again.deps);
    expect(marks(again.calls)).toEqual([]);
  });

  it('an id Slack answers in a shape its reference does not show is recorded, so a rewrite edits that bookmark and adds none', async () => {
    let n = 0;
    const w = world({ answer: (c) => (c.action === 'add' ? { ok: true, bookmark: `Bm0ODD${++n}` } : { ok: true, bookmark: c.bookmark }) });
    await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
    expect(w.bookmarks()?.record?.id).toBe('Bm0ODD2');
    w.calls.length = 0;
    await mirrorMessage(status({ text: statusText(true).replace(PD, PD2) }), CLIENT_SURFACES, { ...w.deps, statusLinksOf: async () => ({ dashboard: DASH, record: PD2, recordNumber: '9', call: ZOOM }) });
    expect(marks(w.calls).map((c) => [c.kind, c.action, c.bookmark])).toEqual([['record', 'edit', 'Bm0ODD2']]);
  });

  it('a rate-limited bookmark stops the pass and queues no retry of the message', async () => {
    const w = world({ answer: () => ({ ok: false, error: 'rate-limited', retryAfter: 30 }) });
    const later = jest.fn();
    await mirrorMessage(status(), CLIENT_SURFACES, { ...w.deps, later });
    expect(marks(w.calls)).toHaveLength(1);
    expect(later).not.toHaveBeenCalled();
  });

  it('DENY: a status message in a direct binding, or a private copy of it, is never bookmarked', async () => {
    const direct = world();
    await mirrorMessage(status(), CLIENT_SURFACES, { ...direct.deps, bindingsOf: async () => [{ ...B, channelId: 'D0JORDAN', user: 'U0JORDAN' }] });
    expect(marks(direct.calls)).toEqual([]);
    const copy = world();
    copy.refs.set(refKey(B, 'm-status'), { messageRef: TS, channel: 'D0JORDAN', thread: TS, app: 'A0OPS', by: OPS, pinned: true });
    await mirrorMessage(status(), CLIENT_SURFACES, copy.deps);
    expect(marks(copy.calls)).toEqual([]);
  });
});

describe('the sender bookmarks beside the bound conversation\'s status message alone, with links the deployment declares', () => {
  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], botTokenSecret: 's',
    channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks', appUrl: 'https://chat.stratum.example', linkVendors: ['pagerduty', 'zoom'],
  };
  const deps = (o: { status?: string | null; bound?: boolean } = {}) => {
    const said: Array<{ path: string; body: string }> = [];
    const d: SurfaceSenderDeps = {
      paused: async () => false, token: async () => 'xoxb', linked: async () => true,
      watch: async (key) => (o.bound === false ? null : { classification: 'premium', room: ROOM, ...(key.endsWith('#D0JORDAN') ? { user: 'U0JORDAN' } : {}) }),
      statusMessageOf: async () => (o.status === undefined ? 'm-status' : o.status),
      surfaceRef: async () => ({ messageRef: TS }),
      fetch: async (url, init) => {
        if (url.endsWith('/conversations.info')) return { status: 200, json: async () => ({ ok: true, channel: String(init.body).includes('D0JORDAN') ? { is_im: true, user: 'U0JORDAN' } : { is_private: true } }) };
        said.push({ path: new URL(url).pathname, body: String(init.body) });
        return { status: 200, json: async () => ({ ok: true, bookmark: { id: 'Bk0NEW1' } }) };
      },
    };
    return { d, said };
  };
  const mark = (over: Record<string, unknown> = {}) => ({ teamId: 'T0STRATUM', call: { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'dashboard', action: 'add', title: 'Dashboard', url: DASH, ...over } });

  it.each([
    ['the conversation\'s own dashboard, under the declared app origin', mark(), '/api/bookmarks.add', `channel_id=C0INCIDENT&title=Dashboard&type=link&link=${encodeURIComponent(`https://chat.stratum.example/${DASH}`)}`],
    ['the PagerDuty incident', mark({ kind: 'record', title: 'PagerDuty #9', url: PD }), '/api/bookmarks.add', `channel_id=C0INCIDENT&title=PagerDuty+%239&type=link&link=${encodeURIComponent(PD)}`],
    ['the call, edited in place', mark({ kind: 'call', action: 'edit', bookmark: 'Bk0ZOOM1', title: 'Zoom call', url: ZOOM }), '/api/bookmarks.edit', `channel_id=C0INCIDENT&bookmark_id=Bk0ZOOM1&title=Zoom+call&link=${encodeURIComponent(ZOOM)}`],
    ['a removal', mark({ kind: 'call', action: 'remove', bookmark: 'Bk0ZOOM1', title: undefined, url: undefined }), '/api/bookmarks.remove', 'channel_id=C0INCIDENT&bookmark_id=Bk0ZOOM1'],
  ])('says %s', async (_why, request, path, body) => {
    _resetSurfaceSenderCache();
    const w = deps();
    const a = await handleSurfaceCall(JSON.parse(JSON.stringify(request)), 'mirror', C, w.d);
    expect(a.ok).toBe(true);
    expect(w.said).toEqual([{ path, body }]);
  });

  it.each([
    ['another conversation\'s dashboard', {}, mark({ url: '?conversation=inc-2&view=dashboard' }), 'foreign-link'],
    ['a record link of another host', {}, mark({ kind: 'record', url: 'https://evil.example/incidents/Q1ABCDEF' }), 'foreign-link'],
    ['a record link said as the call', {}, mark({ kind: 'call', url: PD }), 'foreign-link'],
    ['a join link said as the record', {}, mark({ kind: 'record', url: ZOOM }), 'foreign-link'],
    ['a link on the app origin that is not the dashboard', {}, mark({ url: 'https://chat.stratum.example/?settings=accounts' }), 'foreign-link'],
    ['a message that is not the status message', {}, mark({ messageRef: '1800000000.000999' }), 'not-the-status-message'],
    ['a conversation with no status message', { status: null }, mark(), 'not-the-status-message'],
    ['a direct channel', {}, mark({ channel: 'D0JORDAN' }), 'not-the-status-message'],
    ['an unbound channel', { bound: false }, mark(), 'unbound-channel'],
  ])('DENY: %s is refused, and nothing is said', async (_why, opts, request, error) => {
    _resetSurfaceSenderCache();
    const w = deps(opts as never);
    expect(await handleSurfaceCall(request, 'mirror', C, w.d)).toEqual({ ok: false, error });
    expect(w.said).toEqual([]);
  });

  it('DENY: the vend\'s alias bookmarks nothing, and with no app origin declared there is no dashboard bookmark', async () => {
    _resetSurfaceSenderCache();
    const w = deps();
    expect(await handleSurfaceCall(mark(), 'vend', C, w.d)).toEqual({ ok: false, error: 'op-not-for-this-caller' });
    const { appUrl: _origin, ...noOrigin } = C;
    expect(await handleSurfaceCall(mark(), 'mirror', noOrigin, w.d)).toEqual({ ok: false, error: 'foreign-link' });
    expect(w.said).toEqual([]);
  });

  it('a missing scope is the surface\'s answer, handed back as it is, and said nowhere in the channel', async () => {
    _resetSurfaceSenderCache();
    const w = deps();
    const d: SurfaceSenderDeps = { ...w.d, fetch: async (url, init) => (url.endsWith('/conversations.info') ? w.d.fetch(url, init) : { status: 200, json: async () => ({ ok: false, error: 'missing_scope' }) }) };
    expect(await handleSurfaceCall(mark(), 'mirror', C, d)).toEqual({ ok: false, error: 'missing_scope' });
  });
});

describe('a bookmark call is held to its shape, and Slack reads its answer', () => {
  const misfit = (over: Record<string, unknown>) => surfaceCallMisfit(slackSurface, { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'dashboard', action: 'add', title: 'Dashboard', url: DASH, ...over } as SurfaceCall);

  it('takes an add, an edit by its id and a removal by its id alone', () => {
    expect(misfit({})).toBeUndefined();
    expect(misfit({ action: 'edit', bookmark: 'Bk0DASH1' })).toBeUndefined();
    expect(misfit({ action: 'remove', bookmark: 'Bk0DASH1', title: undefined, url: undefined })).toBeUndefined();
  });

  it.each([
    ['an undeclared kind', { kind: 'anything' }],
    ['an add naming an id', { bookmark: 'Bk0DASH1' }],
    ['an edit naming none', { action: 'edit' }],
    ['a removal carrying a link', { action: 'remove', bookmark: 'Bk0DASH1' }],
    ['an id that is no safe token', { action: 'edit', bookmark: 'not an id' }],
    ['an id with a control character', { action: 'edit', bookmark: 'Bk\u00071' }],
    ['a title with a line break', { title: 'Dash\nboard' }],
    ['a link that is neither https nor the dashboard', { url: 'javascript:alert(1)' }],
    ['a link with markup', { url: 'https://a.example/<x|y>' }],
  ])('DENY: %s is malformed', (_why, over) => {
    expect(misfit(over)).toBeDefined();
  });

  it('a bookmark removed already is the removal done, and an add Slack answers with an id is added, whatever the id\'s shape', () => {
    const remove = { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'call', action: 'remove', bookmark: 'Bk0ZOOM1' } as SurfaceCall;
    const add = { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'call', action: 'add', title: 'Zoom call', url: ZOOM } as SurfaceCall;
    expect(slackSurface.answer(remove, 200, { ok: false, error: 'not_found' })).toEqual({ ok: true });
    expect(slackSurface.answer(add, 200, { ok: true, bookmark: { id: 'Bk033XFJ9BTJ' } })).toEqual({ ok: true, bookmark: 'Bk033XFJ9BTJ' });
    // AN ID OF ANOTHER SHAPE IS SLACK'S ID ALL THE SAME: recorded, with a warning in the log.
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      for (const id of ['Bm0SOMETHING', 'bk-lower.1', 'X'.repeat(64)]) expect(slackSurface.answer(add, 200, { ok: true, bookmark: { id } })).toEqual({ ok: true, bookmark: id });
      expect(warn).toHaveBeenCalledTimes(3);
      expect(slackSurface.ids.bookmark!.test('Bm0SOMETHING')).toBe(true);
    } finally {
      warn.mockRestore();
    }
    expect(slackSurface.answer(add, 200, { ok: false, error: 'missing_scope' })).toEqual({ ok: false, error: 'missing_scope' });
  });

  it.each([
    ['no id', {}], ['an empty id', { id: '' }], ['an id with a space', { id: 'Bk 1' }], ['an id with a control character', { id: 'Bk\u00071' }],
    ['an id past the cap', { id: 'B'.repeat(65) }], ['an id that is not a string', { id: 7 }],
  ])('DENY: an add answered with %s records no bookmark', (_why, bookmark) => {
    const add = { op: 'bookmark', channel: 'C0INCIDENT', messageRef: TS, kind: 'call', action: 'add', title: 'Zoom call', url: ZOOM } as SurfaceCall;
    expect(slackSurface.answer(add, 200, { ok: true, bookmark })).toEqual({ ok: false, error: 'no-bookmark' });
  });
});

describe('the titles are the template\'s, and the links the status record\'s own', () => {
  it('says each bookmark\'s title from the surface-mirror template', () => {
    const line = (section: string, values?: Record<string, string>) => templateLine('surface-mirror', {}, { section, ...(values ? { values } : {}) });
    expect(line('label.bookmark.dashboard')).toBe('Dashboard');
    expect(line('label.bookmark.record.pagerduty', { number: '9' })).toBe('PagerDuty #9');
    expect(line('label.bookmark.record.pagerduty.unnumbered')).toBe('PagerDuty incident');
    expect(line('label.bookmark.call.zoom')).toBe('Zoom call');
  });

  it('the dashboard link by the conversation\'s id is the one the status message says', () => {
    expect(dashboardLinkOf('inc-1')).toBe(conversationDashboardLink(ROOM));
    expect(dashboardLinkOf('../x')).toBeUndefined();
    expect(bookmarkLinkDeclared('dashboard', DASH, 'inc-1', { vendors: [], appUrl: 'https://chat.stratum.example' })).toBe(true);
    expect(bookmarkLinkDeclared('record', PD, 'inc-1', { vendors: ['zoom'] })).toBe(false);
  });

  it('a run a confirmed fact started holds the record\'s number from the receiver\'s record alone, in both of its run paths', () => {
    const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'watch-events.ts'), 'utf8');
    expect(src).toContain('...(fact?.record.recordNumber ? { [RECORD_NUMBER_VALUE]: String(fact.record.recordNumber) } : {}),');
    expect(src).toContain('...(confirmed?.record.recordNumber ? { [RECORD_NUMBER_VALUE]: String(confirmed.record.recordNumber) } : {}),');
  });

  it('a status carries the record\'s number of its digits alone, and DENY: any other value under its name', () => {
    expect(statusLinks({ record_link: PD, record_number: '9' })).toEqual({ record_link: PD, record_number: '9' });
    for (const bad of ['0', '09', '-1', '9 ', 'nine', '1'.repeat(13), `9](${PD})`]) expect(statusLinks({ record_number: bad })).toEqual({});
  });
});

describe('the deployed bookmarks row is held by one delivery\'s own token', () => {
  /** One row of the channel-context table, written by conditional updates as DynamoDB evaluates them for these two writes. */
  function oneRow() {
    let row: Record<string, unknown> = {};
    const fail = () => Object.assign(new Error('conditional'), { name: 'ConditionalCheckFailedException' });
    const doc = {
      send: jest.fn(async (cmd: { input: Record<string, any> }) => {
        const { UpdateExpression: update, ExpressionAttributeValues: v = {} } = cmd.input;
        if (typeof update !== 'string') return { Item: row };
        if (update.startsWith('SET claimedAt')) {
          if (row.claimedAt !== undefined && !((row.claimedAt as number) < v[':stale'])) throw fail();
          row = { ...row, claimedAt: v[':now'], claimedBy: v[':by'] };
        } else if (update === 'REMOVE claimedAt, claimedBy') {
          if (row.claimedBy !== v[':by']) throw fail();
          const { claimedAt: _a, claimedBy: _b, ...rest } = row;
          row = rest;
        } else if (update.startsWith('SET bookmarks')) {
          row = { ...row, bookmarks: v[':b'] };
        }
        return {};
      }),
    };
    const ssm = { send: async () => ({ Parameter: { Value: 'ctx-table' } }) };
    const d = mirrorDeps({ channelContextParameter: '/ctx', identitiesTable: 'I', grantsTablePrefix: 'g-', connectors: [] }, { doc, ssm, lambda: { send: async () => ({}) } } as never, () => undefined);
    return { row: () => row, rows: d.bookmarkRow!, sent: doc.send };
  }

  it('every attribute its claim, record and release name is one the mirror\'s grant on the row names, the holder token included', async () => {
    const { rows, sent } = oneRow();
    const key = 'surface-ref#slack-premium#bookmarks#C0INCIDENT';
    const holder = await rows.claim(key);
    await rows.record(key, { dashboard: { id: 'Bk0DASH1', link: DASH, title: 'Dashboard' } });
    await rows.release(key, holder!);
    const named = new Set<string>();
    for (const [cmd] of sent.mock.calls as Array<[{ input: Record<string, any> }]>) {
      const { UpdateExpression: update, ConditionExpression: condition = '', ExpressionAttributeNames: names = {} } = cmd.input;
      if (typeof update !== 'string') continue;
      for (const token of `${update} ${condition}`.match(/(?<![:\w#])#?[A-Za-z_][A-Za-z0-9_]*/g) ?? []) {
        if (/^(SET|REMOVE|OR|AND|attribute_not_exists|attribute_exists)$/.test(token)) continue;
        named.add(token.startsWith('#') ? names[token] : token);
      }
    }
    expect([...named].sort()).toEqual(['bookmarks', 'claimedAt', 'claimedBy', 'ttl']);
    for (const attribute of named) expect(SURFACE_INDEX_ROW_ATTRIBUTES).toContain(attribute);
  });

  it('a delivery whose stale claim was taken over releases nothing of the claim that took it over', async () => {
    const { row, rows } = oneRow();
    const key = 'surface-bookmarks#k';
    const t0 = Date.now();
    const clock = jest.spyOn(Date, 'now').mockReturnValue(t0);
    try {
      const first = await rows.claim(key);
      expect(first).toEqual(expect.any(String));
      // HELD: a second delivery within the window takes nothing.
      expect(await rows.claim(key)).toBeNull();
      // STALE: the second delivery takes it over with a token of its own.
      clock.mockReturnValue(t0 + SURFACE_CLAIM_STALE_MS + 1);
      const second = await rows.claim(key);
      expect(second).toEqual(expect.any(String));
      expect(second).not.toBe(first);
      // THE FIRST DELIVERY FINISHES LATE: its release leaves the takeover standing.
      await rows.release(key, first!);
      expect(row()).toMatchObject({ claimedBy: second });
      expect(await rows.claim(key)).toBeNull();
      // THE HOLDER'S OWN RELEASE frees it.
      await rows.release(key, second!);
      expect(row()).not.toHaveProperty('claimedAt');
      expect(await rows.claim(key)).toEqual(expect.any(String));
    } finally {
      clock.mockRestore();
    }
  });
});
