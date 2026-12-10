/**
 * A CLIENT SURFACE IS ADDED BY ONE ADAPTER AND ONE REGISTRY ENTRY (integrated edition PLAN, Phase 4a; the second shape that proves
 * the layer is vendor-neutral).
 *
 * `chirp` is a minimal test surface: its own signature, its own body shape, its own ids, its own calls on its own origin, and no
 * ephemeral notice. It is added here by its adapter and one entry beside Slack's, and nothing else changes:
 *  - a verified chirp message from a linked member posts as that person, into the conversation its channel is bound to, under its
 *    own watch family and its own grant key; an unlinked member and a non-member post nothing and are told privately, in a private
 *    thread, since chirp has no ephemeral notice;
 *  - the conversation's record is mirrored onto a chirp channel and a Slack channel by the same layer, each call built by its own
 *    adapter on its own origin, with hidden markers stripped; an edit and a delete follow the surface message the index names; a
 *    multi-part response is one surface message edited in place;
 *  - a pressed chirp card moves its task as the person resolved from the channel's binding and the link, never from the press;
 *  - a note deleted on chirp is redacted in its conversation as its person, and recorded as removed on chirp, by chirp's own
 *    connector, how (`surface-delete`) and no actor: the adapter only says the vendor deleted it, and the layer decides and records;
 *  - a call outside the closed set, of the wrong shape or over its cap is refused before any vendor is asked.
 * Slack's adapter is held to the same contract: its requests, its answers and its interactions.
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, grantKeyOf, type VendDeps, type PersonPost } from '../../lambda/src/lib/connectors/person-vend';
import { surfaceWatchKey } from '../../lambda/src/lib/connectors/slack-keys';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { slackSurface, SLACK_CARD_ACTION, SLACK_LINK_ACTION } from '../../lambda/src/lib/client-surface/slack';
import {
  cardCall, mirrorMessage, noticeCall, surfaceCallMisfit, refKey, groupKey,
  type MirrorDeps, type SurfaceAdapter, type SurfaceCall, type SurfaceBinding, type SurfaceSelf, type MirroredMessage, type SurfaceRef,
} from '../../lambda/src/lib/client-surface/surface';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';
import { memoryRefs } from './surface-refs-fixture';

// ── THE SECOND SHAPE: chirp, a test surface, by one adapter ─────────────────────────────────────────────────────────────
const CHIRP_ID = /^[a-z]{2}-[0-9]{3,8}$/;
const chirp: SurfaceAdapter = {
  vendor: 'chirp',
  origin: 'https://api.chirp.example',
  verify: (d, secret) => {
    const raw = Buffer.from(d.body, 'base64').toString('utf8');
    const want = createHmac('sha256', secret).update(`${d.timestamp}|${raw}`).digest('hex');
    return d.signature === want ? { verified: true } : { verified: false, reason: 'bad-signature' };
  },
  messageOf: (raw) => {
    try {
      const b = JSON.parse(raw);
      if (b.kind !== 'note' || !CHIRP_ID.test(b.author) || !CHIRP_ID.test(b.room)) return { refused: 'not-a-person-message' };
      return { teamId: b.org, appId: b.app, userTeam: b.org, userId: b.author, channelId: b.room, messageTs: String(b.seq) };
    } catch {
      return { refused: 'unreadable' };
    }
  },
  textOf: (_kind, raw) => { try { return typeof JSON.parse(raw).words === 'string' ? JSON.parse(raw).words : null; } catch { return null; } },
  request: (call) => {
    if (call.op === 'card') return { path: '/v1/cards', form: { room: call.channel, title: call.card.title, choices: call.card.choices.map((c) => c.choice).join(',') } };
    const form: Record<string, string> = {};
    for (const [k, v] of Object.entries(call)) if (k !== 'op' && typeof v === 'string') form[k] = v;
    return { path: `/v1/${call.op}`, form };
  },
  answer: (call, status, body: any) => (status !== 200 ? { ok: false, error: `http-${status}` }
    : call.op === 'members' ? { ok: true, members: body.members } : { ok: true, ...(body.id ? { messageRef: body.id } : {}) }),
  ephemeral: false,
  subjectOf: (team, user) => `${team}/${user}`,
  interactionOf: (raw) => {
    try {
      const b = JSON.parse(raw);
      return b.press ? { kind: 'card-press', teamId: b.org, userTeam: b.org, userId: b.by, channelId: b.room, taskId: b.press.task, state: b.press.state, choice: b.press.choice, appId: b.app } : null;
    } catch {
      return null;
    }
  },
  ids: { channel: CHIRP_ID, user: CHIRP_ID, team: /^org-[a-z]+$/, messageRef: /^m-[0-9]+$/, channelName: /^[a-z0-9-]{1,40}$/, permalink: /^https:\/\/chirp\.example\/m\/[0-9]+$/ },
  homeOf: () => null,
  joinedOf: () => null,
  // A NOTE CHIRP SAYS WAS UNSAID: the adapter reports the vendor's delete, and nothing more.
  changeOf: (raw) => {
    try {
      const b = JSON.parse(raw);
      return b.kind === 'unsaid' && CHIRP_ID.test(b.author) && CHIRP_ID.test(b.room)
        ? { kind: 'delete', teamId: b.org, appId: b.app, userTeam: b.org, userId: b.author, channelId: b.room, messageTs: String(b.seq) } : null;
    } catch {
      return null;
    }
  },
  isDirect: () => false,
  messageMax: 60,
};
// ...AND ONE REGISTRY ENTRY.
const SURFACES = { ...CLIENT_SURFACES, chirp };

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const SAM = `${APP}/user/person-sam`;
const NOW = 1_800_000_000_000;
const SECRET = 'chirp-secret';
const CONNECTOR = { connectorId: 'chirp-premium', vendor: 'chirp', classification: 'premium', teamIds: ['org-stratum'], appIds: ['app-ops'] };

const note = (over: Record<string, unknown> = {}) => JSON.stringify({ kind: 'note', org: 'org-stratum', app: 'app-ops', author: 'jo-1001', room: 'rm-4242', seq: 7, words: 'rolling back', ...over });
const queued = (raw: string, kind = 'events') => ({
  connectorId: 'chirp-premium', kind, body: Buffer.from(raw).toString('base64'), timestamp: '1800000000',
  signature: createHmac('sha256', SECRET).update(`1800000000|${raw}`).digest('hex'), receivedAt: NOW,
});

function vend(over: Partial<{ person: ParticipantOutcome; member: boolean }> = {}) {
  const posted: PersonPost[] = [];
  const notices: Array<{ teamId: string; call: SurfaceCall }> = [];
  const watchKeys: string[] = [];
  const subjects: string[] = [];
  const pressed: unknown[] = [];
  const grants = new Map<string, unknown>();
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async (_c, subject) => { subjects.push(subject); return over.person ?? { role: 'sender', state: 'admitted', personArn: JORDAN }; },
    conversationOf: async (key) => { watchKeys.push(key); return { room: ROOM, classification: 'premium' }; },
    isMember: async () => over.member ?? true,
    extract: async (kind, raw) => chirp.textOf(kind, raw),
    claimGrant: async (key, record) => { if (grants.has(key)) return { state: 'posted' }; grants.set(key, record); return { state: 'new' }; },
    recordPosted: async () => undefined,
    postAsPerson: async (p) => { posted.push(p); return 'msg-1'; },
    notice: async (teamId, call) => { notices.push({ teamId, call }); },
    noticeText: (form) => `[${form}]`,
    mintLink: async () => null,
    pressTask: async (p) => { pressed.push(p); return { ok: true }; },
  };
  return { deps, posted, notices, watchKeys, subjects, pressed, grants };
}

describe('the second shape\'s delete is followed and recorded as its own surface\'s, by the same layer', () => {
  it('a note deleted on chirp is redacted as its person, and recorded as removed on chirp, by chirp\'s connector, with no actor', async () => {
    const v = vend();
    const removals: unknown[] = [];
    const redactions: unknown[] = [];
    const recorded: unknown[] = [];
    const deps: VendDeps = {
      ...v.deps,
      grantOf: async () => ({ state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-1' }),
      claimRemoval: async (r) => { removals.push(r); },
      redactAsPerson: async (r) => { redactions.push(r); },
      recordRedacted: async (r) => { recorded.push(r); return true; },
    };
    const raw = JSON.stringify({ kind: 'unsaid', org: 'org-stratum', app: 'app-ops', author: 'jo-1001', room: 'rm-4242', seq: 7 });
    expect(await decideQueuedDelivery(queued(raw), CONNECTOR, APP, deps, SURFACES)).toEqual({ disposition: 'changed', messageId: 'msg-1', kind: 'redact' });
    const removal = { key: grantKeyOf('rm-4242', '7', 'chirp'), connectorId: 'chirp-premium', surface: 'chirp', removedBy: 'surface-delete', person: JORDAN, conversation: ROOM, parts: ['msg-1'] };
    expect(removals).toEqual([removal]);
    expect(recorded).toEqual([removal]);
    expect(redactions).toEqual([{ personArn: JORDAN, channelArn: ROOM, messageIds: ['msg-1'], classification: 'premium', via: 'chirp' }]);
    // NO SLACK STRING ANYWHERE in what is recorded for the second shape.
    expect(JSON.stringify([removals, recorded, redactions]).toLowerCase()).not.toContain('slack');
  });
});

describe('the second shape posts a linked person\'s message as that person, through the same vend', () => {
  it('a verified chirp message from a linked member posts once, as that person, under its own watch family and grant key', async () => {
    const v = vend();
    const out = await decideQueuedDelivery(queued(note()), CONNECTOR, APP, v.deps, SURFACES);
    expect(out).toEqual({ disposition: 'posted', messageId: 'msg-1', key: grantKeyOf('rm-4242', '7', 'chirp') });
    expect(v.watchKeys).toEqual([surfaceWatchKey('chirp', 'premium', 'chirp-premium', 'org-stratum', 'rm-4242')]);
    expect(v.watchKeys[0].startsWith('watch#chirp#')).toBe(true);
    expect(v.subjects).toEqual(['org-stratum/jo-1001']);
    expect(v.posted).toEqual([expect.objectContaining({ personArn: JORDAN, channelArn: ROOM, text: 'rolling back', via: 'chirp', connectorId: 'chirp-premium' })]);
  });

  it.each([
    ['an unlinked member', { person: { role: 'sender', state: 'unresolved' } as ParticipantOutcome }, 'unlinked'],
    ['a non-member', { member: false }, 'not-a-member'],
  ])('DENY: %s posts nothing and is told privately, in a private thread (chirp has no ephemeral notice)', async (_why, over, reason) => {
    const v = vend(over);
    expect(await decideQueuedDelivery(queued(note()), CONNECTOR, APP, v.deps, SURFACES)).toEqual({ disposition: 'refused', reason });
    expect(v.posted).toEqual([]);
    // An unlinked sender's notice carries the app's link button.
    expect(v.notices).toEqual([{ teamId: 'org-stratum', call: { op: 'private-thread', user: 'jo-1001', text: reason === 'unlinked' ? '[unlinked]' : '[notMember]', ...(reason === 'unlinked' ? { signIn: '[signIn]' } : {}), app: 'app-ops' } }]);
  });

  it('DENY: a chirp body signed with another secret, and a vendor with no adapter, post nothing', async () => {
    const v = vend();
    const forged = { ...queued(note()), signature: createHmac('sha256', 'other').update(`1800000000|${note()}`).digest('hex') };
    expect(await decideQueuedDelivery(forged, CONNECTOR, APP, v.deps, SURFACES)).toEqual({ disposition: 'refused', reason: 'bad-signature' });
    // Without its registry entry the same connector is no surface at all.
    expect(await decideQueuedDelivery(queued(note()), CONNECTOR, APP, v.deps, CLIENT_SURFACES)).toEqual({ disposition: 'refused', reason: 'unreadable' });
    expect(v.posted).toEqual([]);
  });

  it('a pressed chirp card moves its task as the person the binding and the link name, never one the press names', async () => {
    const v = vend();
    const press = JSON.stringify({ org: 'org-stratum', app: 'app-ops', by: 'jo-1001', room: 'rm-4242', press: { task: 't-1', state: 'awaiting', choice: 'approved' }, person: SAM });
    expect(await decideQueuedDelivery(queued(press, 'interactions'), CONNECTOR, APP, v.deps, SURFACES)).toEqual({ disposition: 'answered', action: 'card-press' });
    expect(v.pressed).toEqual([{ personArn: JORDAN, channelArn: ROOM, taskId: 't-1', state: 'awaiting', choice: 'approved' }]);
  });
});

// ── THE MIRROR, the same layer for both surfaces ─────────────────────────────────────────────────────────────────────
function mirrorWorld(bindings: Array<SurfaceBinding & SurfaceSelf>) {
  const calls: Array<{ binding: string; call: SurfaceCall; request: unknown }> = [];
  const refs = new Map<string, SurfaceRef>();
  const texts = new Map<string, string>([['m-part-1', 'first part']]);
  const accounts: Record<string, Record<string, string>> = { chirp: { [JORDAN]: 'jo-1001' }, slack: { [JORDAN]: 'U0JORDAN' } };
  let n = 0;
  const deps: MirrorDeps = {
    bindingsOf: async () => bindings,
    conversationMembers: async () => [JORDAN],
    personOf: async (b, user) => (Object.entries(accounts[b.vendor]).find(([, u]) => u === user)?.[0] ?? null),
    accountOf: async (b, person) => accounts[b.vendor][person] ?? null,
    admits: async () => 'admitted' as const,
    call: async (b, call) => {
      const adapter = SURFACES[b.vendor as keyof typeof SURFACES];
      expect(surfaceCallMisfit(adapter, call)).toBeUndefined();
      calls.push({ binding: b.vendor, call, request: adapter.request(call) });
      // THE CHANNEL HOLDS ITS LINKED MEMBERS AND THE CONNECTOR'S OWN APPS, as a bound channel does.
      if (call.op === 'members') return { ok: true, members: [...Object.values(accounts[b.vendor]), ...((b as Partial<SurfaceSelf>).selfUserIds ?? [])] };
      return { ok: true, messageRef: b.vendor === 'chirp' ? `m-${++n}` : `1800000000.00000${++n}` };
    },
    refs: memoryRefs(refs),
    textOf: async (_c, id) => texts.get(id) ?? null,
    cameFromSurface: async () => false,
  };
  return { deps, calls, refs, texts };
}
const CHIRP_BINDING = { connectorId: 'chirp-premium', vendor: 'chirp', teamId: 'org-stratum', channelId: 'rm-4242', selfUserIds: ['app-ops'] };
const SLACK_BINDING = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };
const stored = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({
  event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'msg-a', senderArn: `${APP}/bot/ops`, text: 'Rolled back.<!--corr:abc-->', targets: [], ...over,
});

describe('the second shape is mirrored by the same layer as Slack', () => {
  it('posts to each bound channel through its own adapter, on its own origin, with hidden markers stripped', async () => {
    const w = mirrorWorld([CHIRP_BINDING, SLACK_BINDING]);
    const out = await mirrorMessage(stored(), SURFACES, w.deps);
    expect(out.map((o) => o.mirrored)).toEqual(['post', 'post']);
    const posts = w.calls.filter((c) => c.call.op === 'post');
    expect(posts.map((p) => p.request)).toEqual([
      { path: '/v1/post', form: { channel: 'rm-4242', text: 'Rolled back.' } },
      { path: '/api/chat.postMessage', form: { channel: 'C0INCIDENT', text: 'Rolled back.', blocks: JSON.stringify([{ type: 'section', text: { type: 'mrkdwn', text: 'Rolled back.', verbatim: true } }]), unfurl_links: 'false', unfurl_media: 'false', parse: 'none', link_names: 'false' } },
    ]);
    expect(w.refs.get(refKey(CHIRP_BINDING, 'msg-a'))).toEqual({ messageRef: 'm-1', by: `${APP}/bot/ops` });
  });

  it('an edit and a delete follow the surface message the index names', async () => {
    const w = mirrorWorld([CHIRP_BINDING]);
    await mirrorMessage(stored(), SURFACES, w.deps);
    await mirrorMessage(stored({ event: 'UPDATE_CHANNEL_MESSAGE', text: 'Rolled back, verified.' }), SURFACES, w.deps);
    await mirrorMessage(stored({ event: 'REDACT_CHANNEL_MESSAGE', text: '' }), SURFACES, w.deps);
    expect(w.calls.filter((c) => c.call.op !== 'members' && c.call.op !== 'invite').map((c) => c.call)).toEqual([
      { op: 'post', channel: 'rm-4242', text: 'Rolled back.', markdownLinks: true },
      { op: 'update', channel: 'rm-4242', messageRef: 'm-1', text: 'Rolled back, verified.', markdownLinks: true },
      { op: 'delete', channel: 'rm-4242', messageRef: 'm-1' },
    ]);
  });

  // A RESPONSE IN PARTS as the platform posts it (`sendInParts`): part 1 carries no group; each continuation names the group, its
  // part and the message holding part 1.
  const part = (n: number, text: string) => stored({ messageId: `m-part-${n}`, text, responseGroup: 'rg-1', part: n, parentMessageId: 'm-part-1' });
  const part1 = (text = 'first part') => stored({ messageId: 'm-part-1', text });

  it('a three-part response is one surface post and two updates, in order', async () => {
    const w = mirrorWorld([CHIRP_BINDING]);
    w.texts.set('m-part-2', 'second part');
    await mirrorMessage(part1(), SURFACES, w.deps);
    await mirrorMessage(part(2, 'second part'), SURFACES, w.deps);
    await mirrorMessage(part(3, 'third part'), SURFACES, w.deps);
    const writes = w.calls.filter((c) => c.call.op === 'post' || c.call.op === 'update').map((c) => c.call);
    expect(writes).toEqual([
      { op: 'post', channel: 'rm-4242', text: 'first part', markdownLinks: true },
      { op: 'update', channel: 'rm-4242', messageRef: 'm-1', text: 'first part\nsecond part', markdownLinks: true },
      { op: 'update', channel: 'rm-4242', messageRef: 'm-1', text: 'first part\nsecond part\nthird part', markdownLinks: true },
    ]);
  });

  it('an out-of-order part waits: a part before its part 1 is applied when part 1 arrives, and a gap ends the surface where the record ends', async () => {
    const w = mirrorWorld([CHIRP_BINDING]);
    w.texts.set('m-part-3', 'third part');
    expect((await mirrorMessage(part(3, 'third part'), SURFACES, w.deps))[0]).toMatchObject({ mirrored: 'nothing', reason: 'waiting-for-part-1' });
    await mirrorMessage(part1(), SURFACES, w.deps);
    // Part 2 is still missing: the surface shows part 1 alone.
    expect(w.calls.filter((c) => c.call.op === 'update').map((c) => (c.call as { text: string }).text)).toEqual(['first part']);
    await mirrorMessage(part(2, 'second part'), SURFACES, w.deps);
    expect(w.calls.filter((c) => c.call.op === 'update').map((c) => (c.call as { text: string }).text).pop()).toBe('first part\nsecond part\nthird part');
  });

  it('a response over the surface\'s limit spills into exactly one threaded message', async () => {
    const w = mirrorWorld([CHIRP_BINDING]);
    const long = 'x'.repeat(50);
    w.texts.set('m-part-2', long);
    await mirrorMessage(part1(long), SURFACES, w.deps);
    await mirrorMessage(part(2, long), SURFACES, w.deps);
    await mirrorMessage(part(3, long), SURFACES, w.deps);
    const threaded = w.calls.filter((c) => c.call.op === 'post' && (c.call as { thread?: string }).thread);
    expect(threaded).toHaveLength(1);
    expect(threaded[0].call).toMatchObject({ thread: 'm-1' });
  });

  it('says who said a mirrored message: its author, as Slack shows it, with their name\'s markup taken out', async () => {
    const w = mirrorWorld([SLACK_BINDING]);
    await mirrorMessage(stored({ senderName: 'Jordan *Lee*' }), SURFACES, w.deps);
    const post = w.calls.find((c) => c.call.op === 'post')!;
    expect(post.call).toEqual({ op: 'post', channel: 'C0INCIDENT', text: 'Rolled back.', author: 'Jordan *Lee*', markdownLinks: true });
    expect((post.request as { form: { text: string } }).form.text).toBe('*Jordan  Lee*\nRolled back.');
    expect(surfaceCallMisfit(slackSurface, { op: 'post', channel: 'C0INCIDENT', text: 'x', author: 'a\nb' })).toBeDefined();
  });

  it('a notice falls back to a private thread where the surface has no ephemeral notice, and a card is built by each adapter', () => {
    expect(noticeCall(chirp, { channelId: 'rm-4242', userId: 'jo-1001' }, 'x')).toEqual({ op: 'private-thread', user: 'jo-1001', text: 'x' });
    expect(noticeCall(slackSurface, { channelId: 'C0INCIDENT', userId: 'U0JORDAN' }, 'x')).toEqual({ op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text: 'x' });
    const card = { taskId: 't-1', state: 'awaiting', title: 'Approve the rollback?', choices: [{ choice: 'approved', label: 'Approve' }] };
    expect(chirp.request(cardCall('rm-4242', card))).toEqual({ path: '/v1/cards', form: { room: 'rm-4242', title: 'Approve the rollback?', choices: 'approved' } });
    const slackCard = slackSurface.request(cardCall('C0INCIDENT', card))!;
    expect(slackCard.path).toBe('/api/chat.postMessage');
    const blocks = JSON.parse(slackCard.form.blocks);
    expect(blocks[1].elements[0]).toMatchObject({ action_id: `${SLACK_CARD_ACTION}-approved`, value: JSON.stringify({ t: 't-1', s: 'awaiting', c: 'approved' }) });
    expect(slackSurface.request(cardCall('C0INCIDENT', card, '1800000000.000100'))!.path).toBe('/api/chat.update');
  });
});

describe('a call is held to its shape before any vendor is asked', () => {
  it.each([
    ['an op outside the closed set', { op: 'webhook', url: 'https://evil.example' }],
    ['a channel of another shape', { op: 'post', channel: 'https://evil.example', text: 'x' }],
    ['a user of another shape', { op: 'private-thread', user: 'C0NOTAUSER', text: 'x' }],
    ['empty text', { op: 'post', channel: 'C0INCIDENT', text: '   ' }],
    ['text over its cap', { op: 'post', channel: 'C0INCIDENT', text: 'x'.repeat(39_001) }],
    ['a card with no choice', { op: 'card', channel: 'C0INCIDENT', card: { taskId: 't-1', state: 'a', title: 't', choices: [] } }],
    ['a card choice of another shape', { op: 'card', channel: 'C0INCIDENT', card: { taskId: 't-1', state: 'a', title: 't', choices: [{ choice: 'Approve!', label: 'x' }] } }],
  ])('DENY: %s', (_why, call) => {
    expect(surfaceCallMisfit(slackSurface, call as SurfaceCall)).toBeDefined();
  });
});

describe("Slack's adapter, held to the contract", () => {
  it('a private thread posts into the app\'s own direct message with the user; nothing unfurls', () => {
    expect(slackSurface.request({ op: 'private-thread', user: 'U0JORDAN', text: 'x' })).toEqual({ path: '/api/chat.postMessage', form: { channel: 'U0JORDAN', text: 'x', unfurl_links: 'false', unfurl_media: 'false', parse: 'none', link_names: 'false' } });
    expect(slackSurface.request({ op: 'remove', channel: 'C0INCIDENT', user: 'U0OUT' })).toEqual({ path: '/api/conversations.kick', form: { channel: 'C0INCIDENT', user: 'U0OUT' } });
  });

  it('DENY: a bare @channel, @here or @everyone anyone wrote is said as written and notifies no one', () => {
    for (const call of [
      { op: 'post', channel: 'C0INCIDENT', text: '@channel the rollback is done @here @everyone' },
      { op: 'update', channel: 'C0INCIDENT', messageRef: '1800000000.000100', text: '@channel again' },
      { op: 'private-thread', user: 'U0JORDAN', text: '@here', signIn: 'Sign in' },
      { op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text: '@channel', signIn: 'Sign in' },
    ] as SurfaceCall[]) {
      const req = slackSurface.request(call)!;
      expect(req.form).toMatchObject({ parse: 'none', link_names: 'false' });
      const blocks = req.form.blocks ? JSON.parse(String(req.form.blocks)) as Array<{ text?: { type: string; verbatim?: boolean } }> : [];
      for (const b of blocks) if (b.text?.type === 'mrkdwn') expect(b.text.verbatim).toBe(true);
    }
  });

  it('a member list that continues past its page is no answer, so the membership rule decides nothing on part of it', () => {
    const members = { op: 'members', channel: 'C0INCIDENT' } as const;
    expect(slackSurface.answer(members, 200, { ok: true, members: ['U0A'], response_metadata: { next_cursor: 'abc' } })).toEqual({ ok: false, error: 'members-incomplete' });
    expect(slackSurface.answer(members, 200, { ok: true, members: ['U0A', 'not an id'] })).toEqual({ ok: true, members: ['U0A'] });
    expect(slackSurface.answer({ op: 'post', channel: 'C0INCIDENT', text: 'x' }, 200, { ok: false, error: 'not_in_channel' })).toEqual({ ok: false, error: 'not_in_channel' });
  });

  it('reads a card press and a link request from a verified interaction, and nothing else', () => {
    const form = (payload: unknown) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
    const base = { type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, channel: { id: 'C0INCIDENT' } };
    expect(slackSurface.interactionOf(form({ ...base, actions: [{ action_id: `${SLACK_CARD_ACTION}-approved`, value: JSON.stringify({ t: 't-1', s: 'awaiting', c: 'approved' }) }] })))
      .toEqual({ kind: 'card-press', teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: 'U0JORDAN', channelId: 'C0INCIDENT', taskId: 't-1', state: 'awaiting', choice: 'approved', appId: 'A0OPS' });
    expect(slackSurface.interactionOf(form({ ...base, actions: [{ action_id: SLACK_LINK_ACTION }] })))
      .toEqual({ kind: 'link-request', teamId: 'T0STRATUM', userTeam: 'T0STRATUM', userId: 'U0JORDAN', channelId: 'C0INCIDENT', appId: 'A0OPS' });
    // A button whose action names one choice and whose value names another is no press.
    expect(slackSurface.interactionOf(form({ ...base, actions: [{ action_id: `${SLACK_CARD_ACTION}-approved`, value: JSON.stringify({ t: 't-1', s: 'awaiting', c: 'rejected' }) }] }))).toBeNull();
    expect(slackSurface.interactionOf(form({ ...base, type: 'view_submission', actions: [] }))).toBeNull();
    expect(slackSurface.interactionOf('not a form')).toBeNull();
  });
});
