/**
 * A SURFACE COPY IS SAID ONCE, AND WHAT A RATE LIMIT LEFT IS FINISHED ON THE RETRY (integrated edition PLAN, Phase 4b steps 8 and 11).
 *
 *  - a retry of a message already said does again, idempotently, what follows its post: the channel's members (an invite the surface
 *    limited), a response's continuation (an update or a continuation message the surface limited), and the parts that waited for it;
 *    a part that arrives later continues every part said, none dropped;
 *  - a delete or a redaction removes every message the words stand in, the continuation message included;
 *  - a direct conversation ends only once its notice is said: a notice the surface limits ends nothing;
 *  - one delivery posts a message: a second one beside it posts no copy that no index row names;
 *  - an index write never rolls back an edit's instant another delivery recorded; a copy whose row and withdrawal both fail is counted;
 *  - a call whose answer was lost is counted as a copy that may stand; the sender reads `rate_limited` as the surface's limit, and an
 *    unknown outcome as unknown;
 *  - a press on a top-level card that has replies is a press at the top level; a modal's metadata is written and read one way; a
 *    `Retry-After` that is not delta seconds or an HTTP date waits the default; a refusal line's scheme is a word start in any script;
 *    a form's text answer is measured in characters.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import {
  SURFACE_RATE_LIMITED, SURFACE_RETRY_AFTER_DEFAULT_SECONDS, SURFACE_RETRY_AFTER_MAX_SECONDS, bindingLabel, groupKey, modalMetaFrom, modalMetaOf,
  mirrorMessage, rateLimitOf, reconcileMembers, refKey, retryAfterSeconds,
  type MirrorDeps, type MirroredMessage, type SurfaceAnswer, type SurfaceBinding, type SurfaceCall, type SurfaceRef, type SurfaceSelf,
} from '../../lambda/src/lib/client-surface/surface';
import { SURFACE_COPY_UNKNOWN, SURFACE_DELETE_NOT_QUEUED } from '../../lambda/src/lib/client-surface/surface-audit';
import { mirrorDeps, type SurfaceMirrorConfig } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { refusalLineMisfit } from '../../lambda/src/lib/client-surface/refusal-lines';
import { surfacePress, type SurfacePressDeps } from '../../lambda/src/lib/client-surface/surface-press';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig } from '../../lambda/src/surface-sender';
import { formAnswersOf } from '../../lambda/src/lib/task-step';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const OPS = `${APP}/bot/ops`;
const JORDAN = `${APP}/user/person-jordan`;
const PRIYA = `${APP}/user/person-priya`;
const B: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APP'] };

/** The mirror's world: a channel holding its app and Jordan, a conversation of Jordan and Priya, and a surface that limits what `limit` says. */
function world(o: { members?: string[]; texts?: Record<string, string> } = {}) {
  const calls: SurfaceCall[] = [];
  const later: string[] = [];
  const rows = new Map<string, SurfaceRef>();
  let ts = 100;
  const state = { limit: (_c: SurfaceCall): boolean => false, beforeAnswer: undefined as undefined | (() => Promise<void>) };
  const deps: MirrorDeps = {
    bindingsOf: async () => [B],
    conversationMembers: async () => o.members ?? [JORDAN, PRIYA],
    personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : u === 'U0PRIYA' ? PRIYA : null),
    accountOf: async (_b, p) => (p === JORDAN ? 'U0JORDAN' : p === PRIYA ? 'U0PRIYA' : null),
    admits: async () => 'admitted' as const,
    call: async (_b, call) => {
      calls.push(call);
      const next = state.beforeAnswer;
      state.beforeAnswer = undefined;
      if (next) await next();
      if (call.op === 'members') return { ok: true, members: ['U0APP', 'U0JORDAN'] };
      if (state.limit(call)) { later.push(call.op); return { ok: false, error: SURFACE_RATE_LIMITED, retryAfter: 6 }; }
      return { ok: true, messageRef: `1800000000.000${++ts}` };
    },
    later: (b) => { later.push(bindingLabel(b)); },
    refs: memoryRefs(rows),
    textOf: async (_c, id) => o.texts?.[id] ?? null,
    cameFromSurface: async () => false,
  };
  const ops = (op: string) => calls.filter((c) => c.op === op);
  return { deps, calls, later, rows, state, ops };
}
const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS, text: 'one', targets: [], ...over });
const part = (n: number, text: string): MirroredMessage => msg({ messageId: `m-${n}`, text, responseGroup: 'g-1', parentMessageId: 'm-1', part: n });

describe('a retry finishes what a rate limit left after the post', () => {
  it('an invite the surface limited is made on the retry, and the message is not said again', async () => {
    const w = world();
    let first = true;
    w.state.limit = (c) => { if (c.op === 'invite' && first) { first = false; return true; } return false; };
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(w.ops('invite').map((c) => (c as { user: string }).user)).toEqual(['U0PRIYA', 'U0PRIYA']);
    expect(w.ops('post')).toHaveLength(1);
  });

  it('the parts that waited for part 1 are rendered on its retry when their update was limited, and a later part continues every one of them', async () => {
    const w = world({ texts: { 'm-1': 'one', 'm-2': 'two', 'm-3': 'three' } });
    let posts = 0;
    w.state.limit = (c) => c.op === 'post' && ++posts === 1;
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    await mirrorMessage(part(2, 'two'), CLIENT_SURFACES, w.deps);
    let updates = 0;
    w.state.limit = (c) => c.op === 'update' && ++updates === 1;
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    w.state.limit = () => false;
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(w.ops('update').map((c) => (c as { text: string }).text)).toEqual(['one\ntwo', 'one\ntwo']);
    await mirrorMessage(part(3, 'three'), CLIENT_SURFACES, w.deps);
    expect((w.ops('update').at(-1) as { text: string }).text).toBe('one\ntwo\nthree');
    // ONE POST THE SURFACE LIMITED, AND ONE SAID: part 1 is never said twice.
    expect(w.ops('post')).toHaveLength(2);
  });

  it('a continuation message the surface limited is posted on the part\'s retry, and a redaction removes it with the message', async () => {
    const long = 'a'.repeat(CLIENT_SURFACES.slack.messageMax);
    const w = world({ texts: { 'm-1': long } });
    await mirrorMessage(msg({ text: long }), CLIENT_SURFACES, w.deps);
    const main = (await w.deps.refs.get(refKey(B, 'm-1')))!.messageRef!;
    let spills = 0;
    w.state.limit = (c) => c.op === 'post' && c.thread === main && ++spills === 1;
    await mirrorMessage(part(2, 'the rest'), CLIENT_SURFACES, w.deps);
    expect(w.ops('post').filter((c) => (c as { thread?: string }).thread === main)).toHaveLength(1);
    await mirrorMessage(part(2, 'the rest'), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    const spill = w.ops('post').filter((c) => (c as { thread?: string }).thread === main);
    expect(spill).toHaveLength(2);
    expect((spill[1] as { text: string }).text).toBe('\nthe rest');
    const spillRef = (await w.deps.refs.get(groupKey(B, 'g-1', ROOM)))!.spill!;
    expect(spillRef).toBeDefined();
    // A REDACTION OF ANY PART removes the message and its continuation, so none of the words stands.
    await mirrorMessage({ ...part(2, ''), event: 'REDACT_CHANNEL_MESSAGE' }, CLIENT_SURFACES, w.deps);
    expect(w.ops('delete').map((c) => (c as { messageRef: string }).messageRef)).toEqual([main, spillRef]);
  });
});

describe('a direct conversation ends only once its notice is said', () => {
  const DM: SurfaceBinding & SurfaceSelf = { ...B, channelId: 'D0JORDAN', user: 'U0JORDAN' };
  it('DENY: a notice the surface limited ends nothing; the retry says it and then ends the binding', async () => {
    const w = world({ members: [] });
    const unbound: string[] = [];
    w.deps.unbind = async (b) => { unbound.push(b.channelId); };
    w.deps.lineOf = () => 'This conversation no longer mirrors here.';
    w.state.limit = (c) => c.op === 'post';
    expect((await reconcileMembers(DM, [], w.deps, ROOM)).ok).toBe(false);
    expect(unbound).toEqual([]);
    w.state.limit = () => false;
    await reconcileMembers(DM, [], w.deps, ROOM);
    expect(w.ops('post')).toHaveLength(2);
    expect(unbound).toEqual(['D0JORDAN']);
  });
});

describe('one delivery posts a message, and its row keeps what another delivery wrote', () => {
  it('DENY: two deliveries of one message at once post one copy; the other is retried, and its retry says nothing more', async () => {
    const w = world();
    const [a, b] = await Promise.all([mirrorMessage(msg(), CLIENT_SURFACES, w.deps), mirrorMessage(msg(), CLIENT_SURFACES, w.deps)]);
    expect(w.ops('post')).toHaveLength(1);
    expect([...a, ...b]).toContainEqual({ binding: 'slack-premium/C0INCIDENT', mirrored: 'refused', reason: 'being-mirrored' });
    expect(w.later).toEqual(['slack-premium/C0INCIDENT']);
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps, { only: ['slack-premium/C0INCIDENT'] });
    expect(w.ops('post')).toHaveLength(1);
  });

  it('DENY: a pin recorded after an edit another delivery recorded never rolls its instant back', async () => {
    const T1 = '2026-11-25T10:00:01.000Z';
    const T2 = '2026-11-25T10:00:02.000Z';
    const T3 = '2026-11-25T10:00:03.000Z';
    const w = world();
    w.deps.isStatusMessage = async () => true;
    w.rows.set(refKey(B, 'm-1'), { messageRef: '1800000000.000001', by: OPS, editedAt: T1 });
    // WHILE THIS EDIT IS SAID, ANOTHER DELIVERY SAYS A NEWER ONE AND RECORDS ITS INSTANT.
    w.state.beforeAnswer = async () => { await w.deps.refs.edited(refKey(B, 'm-1'), T3); };
    await mirrorMessage(msg({ event: 'UPDATE_CHANNEL_MESSAGE', text: 'two', editedAt: T2, statusHint: true }), CLIENT_SURFACES, w.deps);
    expect(w.ops('pin')).toHaveLength(1);
    expect(await w.deps.refs.get(refKey(B, 'm-1'))).toMatchObject({ pinned: true, editedAt: T3 });
  });

  it('DENY: a copy whose index row and withdrawal both fail is counted as a copy that may remain, never as withdrawn', async () => {
    const w = world();
    const logged: string[] = [];
    const log = jest.spyOn(console, 'log').mockImplementation((l: unknown) => { logged.push(String(l)); });
    w.deps.refs.set = async () => { throw Object.assign(new Error('throttled'), { name: 'ProvisionedThroughputExceededException' }); };
    w.deps.durable = async () => { throw new Error('the queue refused'); };
    expect(await mirrorMessage(msg(), CLIENT_SURFACES, w.deps)).toEqual([{ binding: 'slack-premium/C0INCIDENT', mirrored: 'refused', reason: 'index-unwritten' }]);
    log.mockRestore();
    const events = logged.map((l) => JSON.parse(l)._auditEvent);
    expect(events).toContain(SURFACE_DELETE_NOT_QUEUED);
    expect(events).not.toContain('surface_copy_withdrawn');
  });
});

describe('a call whose answer was lost', () => {
  const CFG: SurfaceMirrorConfig = {
    channelContextParameter: '/cc', identitiesTable: 'Identities', grantsTablePrefix: 'grants-',
    connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 'ae-surface-sender-slack-premium' }],
  };
  const clients = (lambda: (call: SurfaceCall) => unknown) => ({
    doc: { send: async () => ({}) }, ssm: { send: async () => ({ Parameter: { Value: 'cc' } }) }, chime: { send: async () => ({}) },
    lambda: { send: async (cmd: { input: { Payload: Uint8Array } }) => lambda(JSON.parse(Buffer.from(cmd.input.Payload).toString('utf8')).call) },
  });

  it.each<[string, (call: SurfaceCall) => unknown]>([
    ['a sender that stopped', () => ({ FunctionError: 'Unhandled' })],
    ['a sender whose request timed out', () => ({ Payload: Buffer.from(JSON.stringify({ ok: false, error: 'unreachable-TimeoutError', outcomeUnknown: true })) })],
    ['an invoke that failed', () => { throw new Error('socket hang up'); }],
  ])('DENY: %s, after a post, is counted as a copy that may stand with no index row', async (_why, lambda) => {
    const logged: string[] = [];
    const log = jest.spyOn(console, 'log').mockImplementation((l: unknown) => { logged.push(String(l)); });
    const deps = mirrorDeps(CFG, clients(lambda) as never, () => ({}));
    await deps.call(B, { op: 'post', channel: 'C0INCIDENT', text: 'x' }).catch(() => undefined);
    await deps.call(B, { op: 'update', channel: 'C0INCIDENT', messageRef: '1800000000.000001', text: 'x' }).catch(() => undefined);
    log.mockRestore();
    expect(logged.map((l) => JSON.parse(l))).toEqual([{ _auditEvent: SURFACE_COPY_UNKNOWN, binding: 'slack-premium/C0INCIDENT', op: 'post' }]);
  });

  const C: SurfaceSenderConfig = { connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks' };
  const sender = (answer: () => Promise<{ status: number; json(): Promise<unknown>; headers?: { get(n: string): string | null } }>) => ({
    paused: async () => false, token: async () => 'xoxb', linked: async () => true, watch: async () => ({ classification: 'premium' }),
    fetch: async (url: string) => (url.endsWith('/conversations.info') ? { status: 200, json: async () => ({ ok: true, channel: { is_private: true } }) } : answer()),
  });
  const post = { teamId: 'T0STRATUM', call: { op: 'post', channel: 'C0INCIDENT', text: 'x', app: 'A0OPS' } };

  it('the sender answers a request whose answer never came as of unknown outcome', async () => {
    _resetSurfaceSenderCache();
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const a = await handleSurfaceCall(post, 'mirror', C, sender(async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }));
    jest.restoreAllMocks();
    expect(a).toEqual({ ok: false, error: 'unreachable-TimeoutError', outcomeUnknown: true });
  });

  it('DENY: Slack\'s rate_limited answer is the surface\'s limit, never a final refusal', async () => {
    _resetSurfaceSenderCache();
    jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const a = await handleSurfaceCall(post, 'mirror', C, sender(async () => ({ status: 200, json: async () => ({ ok: false, error: 'rate_limited' }) })));
    jest.restoreAllMocks();
    expect(a).toEqual({ ok: false, error: SURFACE_RATE_LIMITED, retryAfter: SURFACE_RETRY_AFTER_DEFAULT_SECONDS });
    expect(rateLimitOf(a as SurfaceAnswer)).toBe(SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
  });
});

describe('the adapter, the press and the lines read each value one way', () => {
  const press = (container: Record<string, unknown>) => {
    const payload = {
      type: 'block_actions', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, api_app_id: 'A0OPS', channel: { id: 'D0JORDAN' }, container,
      actions: [{ action_id: 'ae-task-choice-approve', value: JSON.stringify({ t: 'task-1', s: 'waiting', c: 'approve' }) }],
    };
    return slackSurface.interactionOf(new URLSearchParams({ payload: JSON.stringify(payload) }).toString());
  };

  it('a press on a top-level card that has replies is a press at the top level; one in a thread names the thread', () => {
    expect(press({ message_ts: '1800000000.000100', thread_ts: '1800000000.000100' })).not.toHaveProperty('threadTs');
    expect(press({ message_ts: '1800000000.000200', thread_ts: '1800000000.000100' })).toMatchObject({ threadTs: '1800000000.000100' });
  });

  it('a long message is cut only between whole characters: no section, text fallback, cap or continuation splits a surrogate pair', async () => {
    const text = `${'a'.repeat(2999)}${'\u{1F600}'.repeat(20)}`;
    const req = slackSurface.request({ op: 'post', channel: 'C0INCIDENT', text })!;
    const blocks = JSON.parse(req.form.blocks) as Array<{ text: { text: string } }>;
    for (const piece of [req.form.text, ...blocks.map((x) => x.text.text)]) expect(piece).not.toMatch(/[\uD800-\uDBFF]$|^[\uDC00-\uDFFF]/);
    expect(blocks.map((x) => x.text.text).join('')).toBe(text);
    // THE CONTINUATION OF A RESPONSE IN PARTS starts on a whole character too.
    const long = `${'a'.repeat(CLIENT_SURFACES.slack.messageMax - 1)}\u{1F600}tail`;
    const w = world({ texts: { 'm-1': long } });
    await mirrorMessage(msg({ text: long }), CLIENT_SURFACES, w.deps);
    await mirrorMessage(part(2, 'two'), CLIENT_SURFACES, w.deps);
    const update = w.ops('update')[0] as { text: string };
    const spill = w.ops('post').at(-1) as { text: string };
    expect(update.text.endsWith('a')).toBe(true);
    expect(spill.text.startsWith('\u{1F600}')).toBe(true);
  });

  it('an assistant\'s markdown link the deployment declares is Slack\'s own link; a person\'s, or another shape, stays as written', () => {
    const text = 'Join [the call](https://us02web.zoom.us/j/81234567890?pwd=abc123) or [the record](https://stratum.pagerduty.com/incidents/Q1ABCDEF) '
      + 'or [your settings](https://app.example.com/?settings=accounts) or [x](javascript:alert(1)) or [y](https://a.example/<b>)';
    const declared = { vendors: ['pagerduty', 'zoom'], appUrl: 'https://app.example.com' };
    const said = (markdownLinks?: true, links: typeof declared | undefined = declared) => JSON.parse(slackSurface.request({ op: 'post', channel: 'C0INCIDENT', text, ...(markdownLinks ? { markdownLinks } : {}) }, links)!.form.blocks)[0].text.text as string;
    expect(said(true)).toContain('<https://us02web.zoom.us/j/81234567890?pwd=abc123|the call>');
    expect(said(true)).toContain('<https://stratum.pagerduty.com/incidents/Q1ABCDEF|the record>');
    expect(said(true)).toContain('<https://app.example.com/?settings=accounts|your settings>');
    expect(said(true)).toContain('[x](javascript:alert(1))');
    expect(said(true)).not.toContain('|y>');
    expect(said()).toContain('[the call](https://us02web.zoom.us/j/81234567890?pwd=abc123)');
  });

  it('DENY: an assistant\'s link to a host the deployment does not declare is said with its full address, never behind its label', () => {
    const say = (text: string, links?: { vendors: string[]; appUrl?: string }) =>
      JSON.parse(slackSurface.request({ op: 'post', channel: 'C0INCIDENT', text, markdownLinks: true }, links)!.form.blocks)[0].text.text as string;
    const declared = { vendors: ['pagerduty'], appUrl: 'https://app.example.com' };
    // ANOTHER HOST, a look-alike of a declared one, and the app's host on another scheme's port: each shown whole.
    expect(say('[Open the incident record](https://evil.example/incidents/Q1)', declared)).toBe('Open the incident record (https://evil.example/incidents/Q1)');
    expect(say('[record](https://stratum.pagerduty.com.evil.example/incidents/Q1)', declared)).toBe('record (https://stratum.pagerduty.com.evil.example/incidents/Q1)');
    expect(say('[settings](https://app.example.com:8443/x)', declared)).toBe('settings (https://app.example.com:8443/x)');
    // A VENDOR THE DEPLOYMENT DECLARES NO CONNECTOR OF: its own shape is not enough.
    expect(say('[the call](https://us02web.zoom.us/j/81234567890?pwd=abc123)', declared)).toBe('the call (https://us02web.zoom.us/j/81234567890?pwd=abc123)');
    // NO DECLARATION AT ALL: every link is shown whole.
    expect(say('[the record](https://stratum.pagerduty.com/incidents/Q1ABCDEF)')).toBe('the record (https://stratum.pagerduty.com/incidents/Q1ABCDEF)');
  });

  it('the mirror marks an assistant\'s message for its links, and never a person\'s', async () => {
    const w = world();
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    await mirrorMessage(msg({ messageId: 'm-9', senderArn: JORDAN }), CLIENT_SURFACES, w.deps);
    expect(w.ops('post').map((c) => (c as { markdownLinks?: true }).markdownLinks)).toEqual([true, undefined]);
  });

  it('a modal\'s metadata is written and read one way, and DENY: a key it does not write reads as nothing', () => {
    const meta = { channelId: 'C0INCIDENT', threadTs: '1800000000.000100', taskId: 'task-1', state: 'waiting', document: { key: 'docs/v2.md', sha256: 'a'.repeat(64) } };
    const ids = { channel: slackSurface.ids.channel, messageRef: slackSurface.ids.messageRef };
    expect(modalMetaFrom(modalMetaOf(meta), ids)).toEqual(meta);
    expect(modalMetaFrom(JSON.stringify({ ...JSON.parse(modalMetaOf(meta)), x: '1' }), ids)).toBeNull();
    expect(modalMetaFrom('null', ids)).toBeNull();
  });

  it('a Retry-After that is neither delta seconds nor an HTTP date waits the default, and a longer one the cap', () => {
    expect(retryAfterSeconds('12.5')).toBe(SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    expect(retryAfterSeconds('2026-11-25')).toBe(SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    expect(retryAfterSeconds('12345678901')).toBe(SURFACE_RETRY_AFTER_MAX_SECONDS);
    expect(retryAfterSeconds('Wed, 25 Nov 2026 10:00:45 GMT', Date.parse('2026-11-25T10:00:00Z'))).toBe(45);
  });

  it('a refusal line\'s scheme is refused only where it starts a word, in any script', () => {
    expect(refusalLineMisfit('chat.removed', 'Hôtel: vous avez été retiré du salon.')).toBeUndefined();
    expect(refusalLineMisfit('chat.removed', 'Appelez tel:+33100000000.')).toBe('a link or an address');
    expect(refusalLineMisfit('chat.removed', 'Écrivez à mailto:x')).toBe('a link or an address');
  });

  it('a form\'s text answer is measured in characters, as a person typing it counts it, at the press and at the task service', async () => {
    const emoji = '\u{1F600}'.repeat(1200);
    expect(formAnswersOf([{ name: 'note', type: 'text' }], { note: emoji })).toEqual({ note: emoji });
    expect(formAnswersOf([{ name: 'note', type: 'text' }], { note: 'x'.repeat(2001) })).toBeNull();
    const deps: SurfacePressDeps = {
      tagsOf: async () => ({ classification: 'premium' }), isMember: async () => true, isCleared: async () => true, rolesHeldBy: async () => [],
      advance: async () => ({ ok: true, to: 'done' }),
    };
    const event = {
      pathParameters: { classification: 'premium', personId: 'person-jordan', conversationId: 'inc-1' },
      requestContext: { identity: { userArn: 'arn:aws:sts::111122223333:assumed-role/agent-echelon-connector-task-premium/press-person-jordan' } },
      body: JSON.stringify({ taskId: 'task-1', state: 'waiting', choice: 'submit', answers: { note: emoji } }),
    };
    expect(await surfacePress(event, { appInstanceArn: APP, resourcePrefix: 'agent-echelon' }, deps)).toEqual({ status: 200, body: { taskId: 'task-1', state: 'done' } });
  });
});
