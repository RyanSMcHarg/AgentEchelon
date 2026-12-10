/**
 * EVERY SURFACE ADAPTER MEETS THE CONNECTOR CONTRACT (docs/guides/developer/HOW-TO-ADD-A-CONNECTOR.md).
 *
 * Every adapter in the client-surface registry (`CLIENT_SURFACES`, `lambda/src/lib/client-surface/registry.ts`) is run through the same
 * behavioral checks, each one a rule the guide's checklist names, asserted without a network: the adapter's own functions, and the
 * layer's decisions (`decideQueuedDelivery`, `sayMentions`, `reconcileMembers`, `mirrorMessage`) run whole on that adapter with every
 * effect faked. The registry is read, so a new adapter is held to all of it the moment it is registered, and an empty registry fails.
 *
 * What needs a vendor body, a vendor signature or the vendor's mention markup is read from the adapter's conformance fixture
 * (`test/fixtures/surface-conformance/<vendor>.ts`, `conformanceFixture`); an adapter that declares none fails.
 *
 * Per adapter:
 *  - DECLARATION: its registry key is its vendor, it declares a fixture, and every call it builds goes to its one https origin.
 *  - INBOUND: a signed message posts as the person `Identities` names, into the conversation its channel's watch names, under the grant
 *    key; a forged, tampered, stale or future signature posts nothing; a replay posts nothing; each limit refuses; an undeclared workspace
 *    refuses; each refusal is named; the words are text alone.
 *  - IDENTITY, BY ID: a vendor mention of an assistant's app or a linked member is posted as `@<Name|id>`; anyone else as their display
 *    name with no `@`; an unknown member in the channel is removed and is a security event (`unidentified`), a refused removal too.
 *  - MEMBERSHIP: the bound channel holds exactly the admitted linked members and the connector's own apps; everyone else is removed,
 *    an unidentified one told; a joiner who is not a linked member is removed.
 *  - OUTBOUND: an address is a vendor mention only by an id the platform resolved, after escaping; any other address is its name with
 *    no `@`; typed vendor markup and broadcasts stay inert; the private address is no mention; a targeted copy reaches admitted linked
 *    members alone; a call of the wrong shape is refused before any vendor is asked.
 */
import * as fs from 'fs';
import * as path from 'path';
import { CLIENT_SURFACES } from '../lambda/src/lib/client-surface/registry';
import {
  CONVERSATION_REF, SURFACE_OPS, SURFACE_TEXT_MAX, mirrorMessage, reconcileMembers, surfaceCallMisfit,
  type MirrorDeps, type MirroredMessage, type SurfaceAdapter, type SurfaceBinding, type SurfaceCall, type SurfaceSelf,
} from '../lambda/src/lib/client-surface/surface';
import { _resetAppUsers, _resetUnidentifiedSeen, decideQueuedDelivery, grantKeyOf, type PersonPost, type VendConnector, type VendDeps } from '../lambda/src/lib/connectors/person-vend';
import { surfaceWatchKey } from '../lambda/src/lib/connectors/slack-keys';
import { extractText } from '../lambda/src/connector-extract';
import { delimitedMentionTokens } from '../lambda/src/lib/flow-bypass';
import type { ParticipantOutcome } from '../lambda/src/lib/connector-participants';
import type { SurfaceConformanceFixture } from './fixtures/surface-conformance/fixture';
import { memoryRefs } from './lib/surface-refs-fixture';

const FIXTURES = path.join(__dirname, 'fixtures', 'surface-conformance');
const VENDORS = Object.keys(CLIENT_SURFACES);

/** The adapter's declared fixture, or undefined where it declares none. */
function fixtureOf(vendor: string): SurfaceConformanceFixture | undefined {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(vendor)) return undefined;
  const file = path.join(FIXTURES, `${vendor}.ts`);
  if (!fs.existsSync(file)) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require(file) as { conformanceFixture?: SurfaceConformanceFixture }).conformanceFixture;
}

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const MARIA = `${APP}/user/person-maria`;
const SAM = `${APP}/user/person-sam`;
const GONE = `${APP}/user/person-gone`;
const OPS_BOT = `${APP}/bot/ops-bot`;
const NOW = 1_800_000_000_000;
const SECRET = 'conformance-signing-secret';
const NAMES: Record<string, string> = { [JORDAN]: 'Jordan Reyes', [MARIA]: 'Maria Santos', [SAM]: 'Sam Lee' };

describe('the registry the suite runs over', () => {
  it('holds at least one client surface: a suite run over none proves nothing', () => {
    expect(VENDORS.length).toBeGreaterThan(0);
  });

  it('every registered adapter is keyed by its own vendor and declares its conformance fixture', () => {
    for (const vendor of VENDORS) {
      expect([vendor, CLIENT_SURFACES[vendor].vendor]).toEqual([vendor, vendor]);
      const fx = fixtureOf(vendor);
      expect([vendor, fx ? 'declared' : `no conformanceFixture in test/fixtures/surface-conformance/${vendor}.ts`]).toEqual([vendor, 'declared']);
      expect([vendor, fx?.vendor]).toEqual([vendor, vendor]);
      // A FIXTURE DECLARES MENTION MARKUP EXACTLY WHERE ITS ADAPTER READS IT.
      expect([vendor, !!fx?.mention]).toEqual([vendor, !!CLIENT_SURFACES[vendor].mentionsOf]);
    }
  });
});

describe.each(VENDORS)('the %s adapter meets the connector contract', (vendor) => {
  const adapter: SurfaceAdapter = CLIENT_SURFACES[vendor];
  const fx = (): SurfaceConformanceFixture => {
    const f = fixtureOf(vendor);
    if (!f) throw new Error(`the ${vendor} adapter declares no conformance fixture (test/fixtures/surface-conformance/${vendor}.ts)`);
    return f;
  };
  const team = () => fx().connector.teamIds[0];
  const connector = (): VendConnector => ({
    connectorId: `${vendor}-premium`, vendor, classification: 'premium', teamIds: fx().connector.teamIds, appIds: fx().connector.appIds,
    assistants: { ops: fx().connector.appIds[0] },
  });
  const queued = (raw: string, o: { secret?: string; ts?: number; signedRaw?: string; kind?: string } = {}) => ({
    v: 1, connectorId: `${vendor}-premium`, kind: o.kind ?? fx().messageKind, body: Buffer.from(raw).toString('base64'),
    ...fx().sign(o.signedRaw ?? raw, o.secret ?? SECRET, o.ts ?? NOW / 1000), receivedAt: NOW,
  });
  const say = (text: string, o: { user?: string; team?: string; userTeam?: string; n?: number } = {}) =>
    fx().message({ user: o.user ?? fx().ids.jordan, channel: fx().ids.channel, ts: fx().messageRef(o.n ?? 1), text, team: o.team, userTeam: o.userTeam });

  // ── THE PERSON VEND, every effect faked ─────────────────────────────────────────────────────────────────────────────────
  interface VendWorld {
    posted: PersonPost[];
    notices: SurfaceCall[];
    told: Array<{ user: string; action: string }>;
    subjects: string[];
    limited: Array<[string, string]>;
    watchKeys: string[];
    limits: { workspace: boolean; user: boolean };
    /** The person each surface user is linked to; 'fail' where the link cannot be read. */
    links: Record<string, string | 'fail'>;
    members: Set<string>;
    /** Each surface user in the bound channel, and how a removal of them answers. */
    inChannel: Record<string, 'ok' | 'refused'>;
    extracted?: unknown;
    grants: Map<string, 'new' | 'posted'>;
  }
  let w: VendWorld;
  let seq = 0;
  const vendWorld = (): VendWorld => ({
    posted: [], notices: [], told: [], subjects: [], limited: [], watchKeys: [], limits: { workspace: true, user: true },
    links: { [fx().ids.jordan]: JORDAN, [fx().ids.maria]: MARIA, [fx().ids.exMember]: GONE }, members: new Set([JORDAN, MARIA]),
    inChannel: {}, grants: new Map(),
  });
  const displayNames = (): Record<string, { name: string; bot?: boolean }> => ({
    [fx().ids.jordan]: { name: 'Jordan Reyes' }, [fx().ids.maria]: { name: 'Maria Santos' }, [fx().ids.stranger]: { name: 'Sam Lee' },
    [fx().ids.flaky]: { name: 'Robin Gray' }, [fx().ids.exMember]: { name: 'Alex Kim' }, [fx().ids.otherBot]: { name: 'Jira', bot: true },
  });
  const vendDeps = (): VendDeps => ({
    now: () => NOW,
    paused: async () => false,
    signingSecret: async () => SECRET,
    underLimit: async (scope, subject) => { w.limited.push([scope, subject]); return w.limits[scope]; },
    person: async (_c, subject): Promise<ParticipantOutcome> => {
      w.subjects.push(subject);
      // THE SUBJECT IS THE ADAPTER'S OWN KEY of a user in a declared workspace; anyone else is nobody.
      const user = Object.keys(displayNames()).find((u) => adapter.subjectOf(team(), u) === subject);
      const linked = user ? w.links[user] : undefined;
      if (linked === 'fail') throw new Error('Identities did not answer');
      return linked ? { role: 'sender', state: 'admitted', personArn: linked } : { role: 'sender', state: 'unresolved' };
    },
    conversationOf: async (key) => { w.watchKeys.push(key); return { room: ROOM, classification: 'premium' }; },
    isMember: async (_c, person) => w.members.has(person),
    extract: async (kind, raw) => (w.extracted !== undefined ? w.extracted : extractText({ vendor, kind, body: raw })),
    claimGrant: async (key) => {
      if (w.grants.get(key) === 'posted') return { state: 'posted' };
      w.grants.set(key, 'new');
      return { state: 'new' };
    },
    recordPosted: async (key) => { w.grants.set(key, 'posted'); },
    postAsPerson: async (post) => { w.posted.push(post); return `msg-${++seq}`; },
    notice: async (_team, call) => {
      w.notices.push(call);
      if (call.op !== 'remove') return;
      const there = w.inChannel[call.user];
      if (!there) throw new Error('not_in_channel');
      if (there === 'refused') throw new Error('refused');
      delete w.inChannel[call.user];
    },
    noticeText: (form) => `[${form}]`,
    mintLink: async () => null,
    pressTask: async () => ({ ok: false }),
    appUser: async () => fx().ids.assistantApp,
    assistantMember: async (assistant, channelArn) => (assistant === 'ops' && channelArn === ROOM ? { name: 'Ops', arn: OPS_BOT } : null),
    memberName: async (channelArn, arn) => (channelArn === ROOM && w.members.has(arn) ? NAMES[arn] ?? null : null),
    surfaceUser: async (_team, user) => displayNames()[user] ?? null,
    unidentified: async (e) => { w.told.push({ user: e.user, action: e.action }); },
  });
  const vend = (raw: string, o: Parameters<typeof queued>[1] = {}) => decideQueuedDelivery(queued(raw, o), connector(), APP, vendDeps());
  /** The text a message posts as, where it posts. */
  const posted = async (text: string): Promise<string> => {
    const out = await vend(say(text));
    expect(out.disposition).toBe('posted');
    return w.posted[w.posted.length - 1].text;
  };

  beforeEach(() => {
    _resetAppUsers();
    _resetUnidentifiedSeen();
    w = vendWorld();
  });

  describe('declaration', () => {
    it('every call it builds goes to its one https origin, by a path alone', () => {
      const origin = new URL(adapter.origin);
      expect([origin.protocol, origin.pathname, origin.search, origin.hash, origin.origin]).toEqual(['https:', '/', '', '', adapter.origin]);
      const f = fx();
      const calls: SurfaceCall[] = [
        { op: 'post', channel: f.ids.channel, text: 'hello' }, { op: 'update', channel: f.ids.channel, messageRef: f.messageRef(1), text: 'hello' },
        { op: 'delete', channel: f.ids.channel, messageRef: f.messageRef(1) }, { op: 'members', channel: f.ids.channel },
        { op: 'remove', channel: f.ids.channel, user: f.ids.stranger }, { op: 'invite', channel: f.ids.channel, user: f.ids.jordan },
        { op: 'private-thread', user: f.ids.jordan, text: 'hello' }, { op: 'whoami' },
      ];
      for (const call of calls) {
        const req = adapter.request(call);
        if (!req) continue;
        expect([call.op, /^\/[^/?#:]/.test(req.path) && !req.path.includes('//')]).toEqual([call.op, true]);
      }
      // THE MEMBERSHIP RULE NEEDS THESE: a surface that cannot list, remove and invite cannot hold a bound channel to its conversation.
      for (const op of ['members', 'remove', 'invite'] as const) expect([op, !!adapter.request(calls.find((c) => c.op === op)!)]).toEqual([op, true]);
    });
  });

  describe('inbound', () => {
    it('a signed message posts once, as the person Identities names, into the conversation its channel\'s watch names, under the grant key', async () => {
      const f = fx();
      expect(await vend(say('rolling back now'))).toMatchObject({ disposition: 'posted' });
      expect(w.posted).toHaveLength(1);
      expect(w.posted[0]).toMatchObject({
        personArn: JORDAN, channelArn: ROOM, text: 'rolling back now', via: vendor, connectorId: `${vendor}-premium`,
        clientRequestToken: grantKeyOf(f.ids.channel, f.messageRef(1), vendor),
      });
      // THE PERSON BY THE ADAPTER'S OWN SUBJECT, THE CONVERSATION BY THE CHANNEL'S WATCH: nothing in the body names either.
      expect(w.subjects).toContain(adapter.subjectOf(team(), f.ids.jordan));
      expect(w.watchKeys[0]).toBe(surfaceWatchKey(vendor, 'premium', `${vendor}-premium`, team(), f.ids.channel));
    });

    it('DENY: another secret, a tampered body, a stale and a future signature each post nothing', async () => {
      const raw = say('rolling back now');
      for (const o of [{ secret: 'another-secret' }, { signedRaw: say('something else') }, { ts: NOW / 1000 - 3600 }, { ts: NOW / 1000 + 3600 }]) {
        const out = await vend(raw, o);
        expect([JSON.stringify(Object.keys(o)), out.disposition]).toEqual([JSON.stringify(Object.keys(o)), 'refused']);
      }
      expect(w.posted).toEqual([]);
      // THE ADAPTER'S OWN CHECK, over the bytes as queued.
      const ok = fx().sign(raw, SECRET, NOW / 1000);
      const d = { kind: fx().messageKind, body: Buffer.from(raw).toString('base64'), ...ok };
      expect(adapter.verify(d, SECRET, NOW)).toEqual({ verified: true });
      expect(adapter.verify(d, 'another-secret', NOW).verified).toBe(false);
      expect(adapter.verify({ ...d, body: Buffer.from(`${raw} `).toString('base64') }, SECRET, NOW).verified).toBe(false);
      expect(adapter.verify(d, SECRET, NOW + 3_600_000).verified).toBe(false);
    });

    it('DENY: the replay guard posts one message once, whenever it arrives again', async () => {
      expect((await vend(say('rolling back now'))).disposition).toBe('posted');
      expect(await vend(say('rolling back now'))).toEqual({ disposition: 'refused', reason: 'replay' });
      expect(w.posted).toHaveLength(1);
    });

    it('DENY: each limit on verified identity refuses, counted by the workspace and the adapter\'s own subject', async () => {
      await vend(say('one'));
      expect(w.limited).toEqual([['workspace', team()], ['user', adapter.subjectOf(team(), fx().ids.jordan)]]);
      for (const scope of ['workspace', 'user'] as const) {
        w = vendWorld();
        w.limits[scope] = false;
        expect(await vend(say('two', { n: 2 }))).toEqual({ disposition: 'refused', reason: 'rate_limited' });
        expect(w.posted).toEqual([]);
      }
    });

    it('DENY: a message of an undeclared workspace, or from a person of one, posts nothing', async () => {
      expect(await vend(say('hi', { team: fx().ids.otherTeam }))).toEqual({ disposition: 'refused', reason: 'undeclared-workspace' });
      expect(await vend(say('hi', { userTeam: fx().ids.otherTeam, n: 2 }))).toEqual({ disposition: 'refused', reason: 'undeclared-workspace' });
      expect(w.posted).toEqual([]);
    });

    it('each body that is not a person\'s message is refused by its named reason, by the adapter and by the vend', async () => {
      expect(fx().refusals.length).toBeGreaterThan(0);
      const garbage = adapter.messageOf('\u0000 not a body');
      expect('refused' in garbage && typeof garbage.refused === 'string' && garbage.refused.length > 0).toBe(true);
      for (const r of fx().refusals) {
        expect([r.name, adapter.messageOf(r.body)]).toEqual([r.name, { refused: r.reason }]);
        expect([r.name, await vend(r.body)]).toEqual([r.name, { disposition: 'refused', reason: r.reason }]);
      }
      expect(w.posted).toEqual([]);
    });

    it('DENY: an unlinked sender and a sender who is not a member post nothing, and are told privately', async () => {
      expect(await vend(say('hi', { user: fx().ids.stranger }))).toEqual({ disposition: 'refused', reason: 'unlinked' });
      w.members.delete(JORDAN);
      expect(await vend(say('hi', { n: 2 }))).toEqual({ disposition: 'refused', reason: 'not-a-member' });
      expect(w.posted).toEqual([]);
      const told = w.notices.filter((c) => c.op === 'ephemeral' || c.op === 'private-thread') as Array<{ user: string; text: string }>;
      expect(told.map((c) => [c.user, c.text])).toEqual([[fx().ids.stranger, '[unlinked]'], [fx().ids.jordan, '[notMember]']]);
    });

    it('the words are text alone: the extractor reads a string or nothing, and the vend posts a string or nothing', async () => {
      const f = fx();
      expect(adapter.textOf(f.messageKind, say('rolling back now'))).toBe('rolling back now');
      expect(extractText({ vendor, kind: f.messageKind, body: say('rolling back now') })).toBe('rolling back now');
      for (const body of [f.nonText, 'not a body', '']) expect([body.slice(0, 40), adapter.textOf(f.messageKind, body)]).toEqual([body.slice(0, 40), null]);
      expect(await vend(f.nonText)).toEqual({ disposition: 'refused', reason: 'not-text' });
      for (const extracted of [{ text: 'x' }, 42, ['x'], '   ']) {
        w = vendWorld();
        w.extracted = extracted;
        expect([JSON.stringify(extracted), await vend(say('x'))]).toEqual([JSON.stringify(extracted), { disposition: 'refused', reason: 'not-text' }]);
      }
    });
  });

  describe('identity, by id only', () => {
    it('a vendor mention reads as its markup and the user it names, and plain text carries none', () => {
      const f = fx();
      if (!f.mention) { expect(adapter.mentionsOf).toBeUndefined(); return; }
      expect(adapter.mentionsOf!(`hi ${f.mention(f.ids.maria)} and ${f.mention(f.ids.assistantApp)}`)).toEqual([
        { raw: f.mention(f.ids.maria), user: f.ids.maria }, { raw: f.mention(f.ids.assistantApp), user: f.ids.assistantApp },
      ]);
      expect(adapter.mentionsOf!('hi @Maria Santos and @Ops, @<Ops|ops-bot>')).toEqual([]);
    });

    it('a mention of an assistant\'s app or a linked member is posted as @<Name|id>; anyone else as a name with no @', async () => {
      const f = fx();
      if (!f.mention) { expect(await posted('no markup here')).toBe('no markup here'); return; }
      const m = f.mention;
      const text = await posted(`${m(f.ids.assistantApp)} ${m(f.ids.maria)} ${m(f.ids.stranger)} ${m(f.ids.exMember)} ${m(f.ids.otherBot)} look`);
      expect(text).toBe('@<Ops|ops-bot> @<Maria Santos|person-maria> Sam Lee Alex Kim Jira look');
      // ADDRESSED BY ID ALONE: "Sam Lee" is a member's name too, and with no `@` nothing resolves it.
      expect(delimitedMentionTokens(text).tokens.map((t) => t.id)).toEqual(['ops-bot', 'person-maria']);
      // NOBODY IN THE CHANNEL, so nobody is removed or told.
      expect(w.told).toEqual([]);
    });

    it('DENY: an unknown member in the channel is removed and is a security event, a refused removal too, and a link that cannot be read is never taken as unknown', async () => {
      const f = fx();
      if (!f.mention) return;
      w.inChannel = { [f.ids.stranger]: 'ok', [f.ids.otherBot]: 'ok' };
      expect(await posted(`${f.mention(f.ids.stranger)} ${f.mention(f.ids.otherBot)} look`)).toBe('Sam Lee Jira look');
      expect(w.notices.filter((c) => c.op === 'remove')).toEqual([{ op: 'remove', channel: f.ids.channel, user: f.ids.stranger }]);
      expect(w.told).toEqual([{ user: f.ids.stranger, action: 'removed' }]);

      _resetUnidentifiedSeen();
      w = vendWorld();
      w.inChannel = { [f.ids.stranger]: 'refused' };
      expect(await posted(`${f.mention(f.ids.stranger)} look`)).toBe('Sam Lee look');
      expect(w.told).toEqual([{ user: f.ids.stranger, action: 'removal-refused' }]);

      // A LINK THAT CANNOT BE READ says nothing about who the member is: the delivery is tried again, and nothing is posted,
      // removed or told until it can be read.
      _resetUnidentifiedSeen();
      w = vendWorld();
      w.links[f.ids.flaky] = 'fail';
      w.inChannel = { [f.ids.flaky]: 'ok' };
      expect((await vend(say(`${f.mention(f.ids.flaky)} look`))).disposition).toBe('retry');
      expect(w.posted).toEqual([]);
      expect(w.notices.filter((c) => c.op === 'remove')).toEqual([]);
      expect(w.told).toEqual([]);
    });
  });

  // ── THE MIRROR, every effect faked ────────────────────────────────────────────────────────────────────────────────────
  const binding = (): SurfaceBinding & SurfaceSelf => ({ connectorId: `${vendor}-premium`, vendor, teamId: team(), channelId: fx().ids.channel, selfUserIds: [fx().ids.self] });
  type Admission = 'admitted' | 'refused' | 'undetermined';
  function mirrorWorld(o: { channel: string[]; members: string[]; admission?: Record<string, Admission>; refuse?: string[]; unreadable?: string[]; listFails?: boolean }) {
    const f = fx();
    const calls: SurfaceCall[] = [];
    const told: Array<{ user?: string; member?: string; action: string }> = [];
    let channel = [...o.channel];
    const people: Record<string, string> = { [f.ids.jordan]: JORDAN, [f.ids.maria]: MARIA, [f.ids.exMember]: GONE };
    const deps: MirrorDeps = {
      bindingsOf: async () => [binding()],
      conversationMembers: async () => o.members,
      personOf: async (_b, user) => {
        if (o.unreadable?.includes(user)) throw new Error('Identities did not answer');
        return people[user] ?? null;
      },
      accountOf: async (_b, person) => Object.entries(people).find(([, p]) => p === person)?.[0] ?? null,
      admits: async (_b, person) => o.admission?.[person] ?? 'admitted',
      assistantUserOf: async (_b, bot) => (bot === OPS_BOT ? f.ids.assistantApp : null),
      unidentified: async (_b, _c, who) => { told.push(who); },
      call: async (_b, call) => {
        calls.push(call);
        if (call.op === 'members') return o.listFails ? { ok: false, error: 'members-incomplete' } : { ok: true, members: [...channel] };
        if (call.op === 'remove') {
          if (o.refuse?.includes(call.user)) return { ok: false, error: 'refused' };
          channel = channel.filter((u) => u !== call.user);
        }
        if (call.op === 'invite') channel.push(call.user);
        if (call.op === 'private-thread') return { ok: true, messageRef: f.messageRef(7), channel: f.ids.directChannel };
        return { ok: true, messageRef: f.messageRef(8) };
      },
      refs: memoryRefs(),
      textOf: async () => null,
      cameFromSurface: async () => false,
    };
    return { deps, calls, told, channel: () => channel };
  }
  const removed = (calls: SurfaceCall[]) => calls.filter((c): c is Extract<SurfaceCall, { op: 'remove' }> => c.op === 'remove').map((c) => c.user);

  describe('membership: a bound channel holds exactly its conversation\'s admitted linked members', () => {
    it('DENY: everyone else is removed (unlinked, an unreadable link, linked to a non-member, another app\'s user), and each one the platform cannot name is told', async () => {
      const f = fx();
      const m = mirrorWorld({ channel: [f.ids.self, f.ids.jordan, f.ids.stranger, f.ids.flaky, f.ids.exMember, f.ids.otherBot], members: [JORDAN, MARIA], unreadable: [f.ids.flaky] });
      const out = await reconcileMembers(binding(), [JORDAN, MARIA], m.deps, ROOM);
      expect(out.ok).toBe(false);
      expect(removed(m.calls)).toEqual([f.ids.stranger, f.ids.flaky, f.ids.exMember, f.ids.otherBot]);
      expect(m.told).toEqual([{ user: f.ids.stranger, action: 'removed' }, { user: f.ids.flaky, action: 'removed' }, { user: f.ids.otherBot, action: 'removed' }]);
      // THE CONNECTOR'S OWN APP AND THE LINKED MEMBER STAY; THE LINKED MEMBER MISSING IS INVITED.
      expect(m.channel()).toEqual([f.ids.self, f.ids.jordan, f.ids.maria]);
    });

    it('DENY: a removal the surface refuses is a security event too, never skipped', async () => {
      const f = fx();
      const m = mirrorWorld({ channel: [f.ids.self, f.ids.jordan, f.ids.stranger, f.ids.exMember], members: [JORDAN], refuse: [f.ids.stranger, f.ids.exMember] });
      expect((await reconcileMembers(binding(), [JORDAN], m.deps, ROOM)).ok).toBe(false);
      expect(m.told).toEqual([{ user: f.ids.stranger, action: 'removal-refused' }, { user: f.ids.exMember, action: 'removal-refused' }]);
    });

    it('DENY: a member no longer admitted is removed and never invited; one whose admission cannot be read decides nothing', async () => {
      const f = fx();
      const refused = mirrorWorld({ channel: [f.ids.self, f.ids.jordan, f.ids.maria], members: [JORDAN, MARIA], admission: { [MARIA]: 'refused' } });
      expect((await reconcileMembers(binding(), [JORDAN, MARIA], refused.deps, ROOM)).ok).toBe(false);
      expect(removed(refused.calls)).toEqual([f.ids.maria]);
      expect(refused.calls.filter((c) => c.op === 'invite')).toEqual([]);
      const unread = mirrorWorld({ channel: [f.ids.self, f.ids.jordan, f.ids.maria], members: [JORDAN, MARIA], admission: { [MARIA]: 'undetermined' } });
      expect((await reconcileMembers(binding(), [JORDAN, MARIA], unread.deps, ROOM)).ok).toBe(false);
      expect(removed(unread.calls)).toEqual([]);
    });

    it('a channel of exactly its members is kept; its own app missing is invited; a member list it cannot read decides nothing', async () => {
      const f = fx();
      const clean = mirrorWorld({ channel: [f.ids.self, f.ids.jordan], members: [JORDAN] });
      expect(await reconcileMembers(binding(), [JORDAN], clean.deps, ROOM)).toEqual({ ok: true, removed: 0, invited: 0 });
      const noApp = mirrorWorld({ channel: [f.ids.jordan], members: [JORDAN] });
      expect((await reconcileMembers(binding(), [JORDAN], noApp.deps, ROOM)).invited).toBe(1);
      expect(noApp.channel()).toContain(f.ids.self);
      const unlisted = mirrorWorld({ channel: [f.ids.self, f.ids.stranger], members: [JORDAN], listFails: true });
      expect((await reconcileMembers(binding(), [JORDAN], unlisted.deps, ROOM)).ok).toBe(false);
      expect(removed(unlisted.calls)).toEqual([]);
    });

    it('DENY: a joiner who is not a linked member of the conversation, or is of another workspace, is removed at once; a linked member stays', async () => {
      const f = fx();
      w.inChannel = { [f.ids.stranger]: 'ok' };
      expect(await vend(f.joined({ user: f.ids.stranger, channel: f.ids.channel }))).toEqual({ disposition: 'answered', action: 'joiner-removed' });
      expect(w.notices).toContainEqual({ op: 'remove', channel: f.ids.channel, user: f.ids.stranger });
      w = vendWorld();
      w.inChannel = { [f.ids.jordan]: 'ok' };
      expect(await vend(f.joined({ user: f.ids.jordan, channel: f.ids.channel, userTeam: f.ids.otherTeam }))).toEqual({ disposition: 'answered', action: 'joiner-removed' });
      w = vendWorld();
      expect(await vend(f.joined({ user: f.ids.jordan, channel: f.ids.channel }))).toEqual({ disposition: 'answered', action: 'joiner-a-member' });
      expect(w.notices.filter((c) => c.op === 'remove')).toEqual([]);
    });
  });

  describe('outbound', () => {
    const post = (text: string, mentions?: Array<{ id: string; user: string }>): SurfaceCall => ({ op: 'post', channel: fx().ids.channel, text, ...(mentions ? { mentions } : {}) });
    const said = (call: SurfaceCall) => fx().said(adapter.request(call)!);
    const mentioned = (text: string) => (adapter.mentionsOf ? adapter.mentionsOf(text).map((x) => x.user) : []);

    it('an address is the vendor\'s mention only by the id the platform resolved; any other address is its name, with no @ and no id', () => {
      const f = fx();
      const text = said(post('@<Ops|ops-bot> and @<Maria Santos|person-maria>, with @<Sam Lee|person-sam>', [{ id: 'ops-bot', user: f.ids.assistantApp }, { id: 'person-maria', user: f.ids.maria }]));
      if (f.mention) expect(mentioned(text)).toEqual([f.ids.assistantApp, f.ids.maria]);
      expect(text).toContain('Sam Lee');
      expect(text).not.toContain('person-sam');
      expect(text).not.toMatch(/@\s*(<|&lt;)?\s*Sam/);
    });

    it('DENY: typed vendor markup and broadcasts stay inert, and the only mention is the one the platform resolved', () => {
      const f = fx();
      const typed = [...f.activeMarkup, ...(f.mention ? [f.mention(f.ids.stranger)] : [])];
      const call = post(`${typed.join(' ')} @<Ops|ops-bot>`, [{ id: 'ops-bot', user: f.ids.assistantApp }]);
      const text = said(call);
      if (f.mention) expect(mentioned(text)).toEqual([f.ids.assistantApp]);
      for (const markup of typed) expect([markup, text.includes(markup)]).toEqual([markup, false]);
      expect(f.inert(adapter.request(call)!)).toBe(true);
    });

    it('DENY: an id only the text names, a resolved id the text does not address, and the private address are no mention', () => {
      const f = fx();
      expect(mentioned(said(post(`@<Ops|${f.ids.stranger}> and @<Ops|ops-bot>`)))).toEqual([]);
      expect(mentioned(said(post('hello there', [{ id: 'person-maria', user: f.ids.maria }])))).toEqual([]);
      expect(mentioned(said(post('.<Maria Santos|person-maria> just you', [{ id: 'person-maria', user: f.ids.maria }])))).toEqual([]);
    });

    it('DENY: a mention whose user is not of the vendor\'s user shape, or whose id is not a member id, refuses the call', () => {
      const f = fx();
      for (const user of ['<!channel>', '@here', 'not a user', '', `${f.ids.maria}>`]) {
        expect([user, surfaceCallMisfit(adapter, post('@<Ops|ops-bot>', [{ id: 'ops-bot', user }]))]).toEqual([user, 'a mention of the wrong shape']);
      }
      expect(surfaceCallMisfit(adapter, post('@<Ops|ops-bot>', [{ id: 'ops|bot', user: f.ids.assistantApp }]))).toBe('a mention of the wrong shape');
      expect(surfaceCallMisfit(adapter, post('@<Ops|ops-bot>', [{ id: 'ops-bot', user: f.ids.assistantApp }]))).toBeUndefined();
    });

    it('every call that says text tells the vendor to parse nothing in it', () => {
      const f = fx();
      const calls: SurfaceCall[] = [
        post('@here <!channel> hello'), { op: 'update', channel: f.ids.channel, messageRef: f.messageRef(1), text: '@here hello' },
        { op: 'ephemeral', channel: f.ids.channel, user: f.ids.jordan, text: '@here hello' }, { op: 'private-thread', user: f.ids.jordan, text: '@here hello' },
        { op: 'card', channel: f.ids.channel, card: { taskId: 'task-1', state: 'open', title: '@here approve?', choices: [{ choice: 'approve', label: 'Approve' }] } },
      ];
      for (const call of calls) {
        const req = adapter.request(call);
        if (req) expect([call.op, f.inert(req)]).toEqual([call.op, true]);
      }
    });

    it('DENY: a call of the wrong shape is refused before any vendor is asked', () => {
      const f = fx();
      const misfits: SurfaceCall[] = [
        { op: 'not-an-op' } as unknown as SurfaceCall,
        { op: 'post', channel: '../other', text: 'hi' },
        { op: 'post', channel: f.ids.channel, text: '   ' },
        { op: 'post', channel: f.ids.channel, text: 'x'.repeat(SURFACE_TEXT_MAX + 1) },
        { op: 'remove', channel: f.ids.channel, user: 'not a user' },
        { op: 'post', channel: f.ids.channel, text: 'see [it](?conversation=x)', links: [{ ref: 'https://evil.example', teamId: team(), channelId: f.ids.channel }] },
        { op: 'card', channel: f.ids.channel, card: { taskId: 'task-1', state: 'open', title: 'pick', choices: ['a', 'b', 'c', 'd', 'e', 'f'].map((c) => ({ choice: c, label: c })) } },
      ];
      for (const call of misfits) expect([JSON.stringify(call).slice(0, 60), typeof surfaceCallMisfit(adapter, call)]).toEqual([JSON.stringify(call).slice(0, 60), 'string']);
      expect(CONVERSATION_REF.test('https://evil.example')).toBe(false);
      expect(SURFACE_OPS).not.toContain('not-an-op');
    });

    const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({
      event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS_BOT, text: 'The rollback is done.', targets: [], ...over,
    });
    const sayings = (calls: SurfaceCall[]) => calls.filter((c) => c.op === 'post' || c.op === 'private-thread' || c.op === 'ephemeral' || c.op === 'card');

    it('DENY: a targeted copy reaches each admitted linked member alone, in a private thread, and never the bound channel', async () => {
      const f = fx();
      const m = mirrorWorld({ channel: [f.ids.self, f.ids.jordan, f.ids.maria], members: [JORDAN, MARIA, SAM], admission: { [MARIA]: 'refused' } });
      await mirrorMessage(msg({ targets: [JORDAN, MARIA, SAM] }), CLIENT_SURFACES, m.deps);
      const out = sayings(m.calls) as Array<{ op: string; user?: string; channel?: string }>;
      expect(out.filter((c) => c.op === 'private-thread').map((c) => c.user)).toEqual([f.ids.jordan]);
      expect(out.filter((c) => c.op !== 'private-thread').every((c) => c.channel === f.ids.directChannel)).toBe(true);
      expect(out.some((c) => c.channel === f.ids.channel)).toBe(false);
    });

    it('DENY: nothing is mirrored to a channel that holds an outsider, and a member with no identity on the surface is a security event, never a mention', async () => {
      const f = fx();
      const outsider = mirrorWorld({ channel: [f.ids.self, f.ids.jordan, f.ids.stranger], members: [JORDAN] });
      expect((await mirrorMessage(msg(), CLIENT_SURFACES, outsider.deps))[0].mirrored).toBe('refused');
      expect(sayings(outsider.calls)).toEqual([]);

      const unnamed = mirrorWorld({ channel: [f.ids.self, f.ids.jordan], members: [JORDAN, SAM] });
      await mirrorMessage(msg({ text: '@<Sam Lee|person-sam> please look' }), CLIENT_SURFACES, unnamed.deps);
      const p = unnamed.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>;
      expect(p.mentions).toBeUndefined();
      expect(unnamed.told).toEqual([{ member: 'person-sam', action: 'reported' }]);
      expect(said(p)).not.toContain('person-sam');
    });
  });
});
