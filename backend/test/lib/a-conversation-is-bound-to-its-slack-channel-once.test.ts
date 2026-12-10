/**
 * A CONVERSATION IS BOUND TO ITS SLACK CHANNEL ONCE, AS ITS CONNECTOR DECLARES (integrated edition PLAN, Phase 4b step 4).
 *
 *  - a conversation of a type a connector declares `create` for gets one new private channel, named `<prefix>-<words>-<short id>`,
 *    bound on its first stored message, and is then mirrored there;
 *  - the words are only the subject the platform set at creation (the confirmed record's name, else the watched alarm), read from
 *    the conversation's server-only context row; DENY: a member's rename of the conversation never reaches the channel's name;
 *  - a type declared with an existing `channelId` is bound to it, the app's own user learned from the surface;
 *  - DENY: a second delivery that finds the binding claimed creates nothing; a channel already bound to another conversation
 *    binds nothing; an undeclared type binds nothing and mirrors nothing; a membership change binds nothing;
 *  - the registry refuses a binding with both or neither of `channelId` and `create`, a prefix of another shape, a type bound
 *    twice, and a team the connector does not declare.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import {
  SURFACE_RATE_LIMITED, SURFACE_RETRY_AFTER_DEFAULT_SECONDS, bindingLabel, conversationIdSuffix, createdChannelName, mirrorMessage, rateLimitOf,
  type DeclaredBinding, type MirrorDeps, type MirroredMessage, type SurfaceAnswer, type SurfaceCall,
} from '../../lambda/src/lib/client-surface/surface';
import { SURFACE_BIND_REFUSED } from '../../lambda/src/lib/client-surface/surface-audit';
import { connectorErrors } from '../../lib/config/connectors';
import { memoryRefs } from './surface-refs-fixture';
import { mirrorDeps } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { readFileSync } from 'fs';
import { join } from 'path';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/9f1c2a7b-4d4e-4f00-9c1a-123456789abc`;
const JORDAN = `${APP}/user/person-jordan`;

/**
 * A WORLD WITH ONE BIND CLAIM, as the deployed claim row behaves: taken once, recording the channel its holder created, given back where
 * none was created. `claimedBy` is another delivery's claim held before this one runs, with the channel it recorded, if any.
 */
function world(o: { declared?: DeclaredBinding[]; claimedBy?: { channel?: string }; boundElsewhere?: boolean; create?: (n: number) => SurfaceAnswer } = {}) {
  const calls: SurfaceCall[] = [];
  const written: unknown[] = [];
  const later: Array<{ label: string; seconds: number }> = [];
  const refused: string[] = [];
  let bindings: any[] = [];
  let claim: { channel?: string } | null = o.claimedBy ?? null;
  let creates = 0;
  const deps: MirrorDeps = {
    bindingsOf: async () => bindings,
    declaredBindings: async () => o.declared ?? [{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', create: { prefix: 'inc' } }],
    claimBinding: async () => { if (claim) return false; claim = {}; return true; },
    claimedChannel: async () => claim?.channel ?? null,
    recordClaimedChannel: async (_d, _arn, channel) => { claim = { channel }; },
    releaseClaim: async () => { if (!claim?.channel) claim = null; },
    writeBinding: async (b) => { if (o.boundElsewhere) return false; written.push(b); bindings = [b]; return true; },
    later: (b, seconds) => { later.push({ label: bindingLabel(b), seconds }); },
    conversationMembers: async () => [JORDAN],
    personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : null),
    accountOf: async () => 'U0JORDAN',
    admits: async () => 'admitted' as const,
    call: async (_b, call) => {
      calls.push(call);
      if (call.op === 'create-channel') {
        const a = o.create?.(++creates) ?? { ok: true, channel: 'G0NEW', self: 'U0APP' };
        if (rateLimitOf(a) !== undefined) later.push({ label: bindingLabel(_b), seconds: rateLimitOf(a)! });
        return a;
      }
      if (call.op === 'whoami') return { ok: true, self: 'U0APP' };
      if (call.op === 'members') return { ok: true, members: ['U0APP', 'U0JORDAN'] };
      return { ok: true, messageRef: '1800000000.000100' };
    },
    refs: memoryRefs(),
    textOf: async () => null,
    cameFromSurface: async () => false,
  };
  const log = jest.spyOn(console, 'log').mockImplementation((line: unknown) => { if (String(line).includes(SURFACE_BIND_REFUSED)) refused.push(String(line)); });
  return { deps, calls, written, later, refused, restore: () => log.mockRestore() };
}
const opening: MirroredMessage = { event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: `${APP}/bot/ops`, text: 'Incident opened.', targets: [] };

describe('a conversation is bound to its Slack channel once', () => {
  it('creates one private channel named from declared fields alone, binds it, and mirrors the first message there', async () => {
    const w = world();
    const out = await mirrorMessage(opening, CLIENT_SURFACES, w.deps);
    w.restore();
    expect(out.map((o) => o.mirrored)).toEqual(['bound', 'post']);
    expect(w.calls[0]).toEqual({ op: 'create-channel', name: 'inc-123456789abc' });
    expect(createdChannelName('inc', ROOM)).toBe('inc-123456789abc');
    expect(w.written).toEqual([{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'G0NEW', selfUserIds: ['U0APP'] }]);
    expect(w.calls).toContainEqual({ op: 'post', channel: 'G0NEW', text: 'Incident opened.', markdownLinks: true });
  });

  it('every conversation of one type gets a channel name of its own, a valid channel name, whatever its id shares with another', () => {
    const ids = [
      'conv-checkout-incident-1800000000000-a1b2c3', 'conv-checkout-incident-1800000000001-d4e5f6', 'conv-customer-messaging-1800000000000-a1b2c3',
      'conv-1800000000000', 'conv-1800000000001', '9f1c2a7b-4d4e-4f00-9c1a-123456789abc', '9f1c2a7b-4d4e-4f00-9c1a-123456789abd', 'Conv-1', 'conv-1',
    ];
    const names = ids.map((id) => createdChannelName('inc', `${APP}/channel/${id}`));
    expect(new Set(names).size).toBe(ids.length);
    for (const n of names) expect(n).toMatch(CLIENT_SURFACES.slack.ids.channelName);
    // THE LONGEST DECLARED PREFIX (`SLACK_CHANNEL_PREFIX`, 40 characters) stays a channel name.
    expect(createdChannelName('a'.repeat(40), ROOM)).toMatch(CLIENT_SURFACES.slack.ids.channelName);
  });

  it('a created channel carries a literal piece of its conversation\'s own id, so a search for the id finds the channel', () => {
    const id = 'conv-checkout-incident-1800000000000-0a1b2c3d4e5f';
    expect(conversationIdSuffix(id)).toBe('0a1b2c3d4e5f');
    expect(createdChannelName('inc', `${APP}/channel/${id}`, 'Customer API Availability Alarm')).toBe('inc-customer-api-availability-alarm-0a1b2c3d4e5f');
    expect(id.endsWith(createdChannelName('inc', `${APP}/channel/${id}`).split('-').pop()!)).toBe(true);
    // AN ID THAT DOES NOT END IN TWELVE HEX CHARACTERS (none the platform mints) is carried by its hash, still a channel name.
    expect(conversationIdSuffix('conv-1')).toMatch(/^[0-9a-f]{12}$/);
  });

  it('a created channel says what its conversation is for, from the subject the platform set at creation, and keeps its id', async () => {
    const w = world();
    const out = await mirrorMessage(opening, CLIENT_SURFACES, { ...w.deps, createdChannelSubject: async () => 'Customer API Availability Alarm' });
    w.restore();
    expect(out.map((o) => o.mirrored)).toEqual(['bound', 'post']);
    expect(w.calls[0]).toEqual({ op: 'create-channel', name: 'inc-customer-api-availability-alarm-123456789abc' });
    // TWO INCIDENTS WITH ONE NAME ARE TWO CHANNELS: the id is the conversation's own.
    expect(createdChannelName('inc', `${APP}/channel/conv-2`, 'Customer API Availability Alarm')).not.toBe(createdChannelName('inc', ROOM, 'Customer API Availability Alarm'));
  });

  it('DENY: a vendor\'s title reaches a channel name as Latin letters, digits and hyphens alone, bounded, or not at all', () => {
    const name = (title: string, prefix = 'inc') => createdChannelName(prefix, ROOM, title);
    // AT MOST FORTY CHARACTERS OF WORDS, never ending on a hyphen.
    expect(name('Average SuccessRate LessThanThreshold 90.0')).toBe('inc-average-successrate-lessthanthreshold-90-123456789abc');
    expect(name('Café <script>alert(1)</script> @here #general')).toBe('inc-cafe-script-alert-1-script-here-general-123456789abc');
    // NOTHING OF THE ALPHABET LEFT: the prefix and id alone, as before.
    expect(name('障害 発生')).toBe('inc-123456789abc');
    expect(name('   ---   ')).toBe('inc-123456789abc');
    for (const n of [name('x'.repeat(500)), name('Checkout '.repeat(30), 'a'.repeat(40)), name('a-'.repeat(100))]) {
      expect(n).toMatch(CLIENT_SURFACES.slack.ids.channelName);
      expect(n).toMatch(/-123456789abc$/);
      expect(n).not.toMatch(/--/);
    }
    expect(name('Checkout '.repeat(30), 'a'.repeat(40)).length).toBeLessThanOrEqual(80);
  });

  it('a subject that cannot be read leaves the channel its prefix and id', async () => {
    const w = world();
    await mirrorMessage(opening, CLIENT_SURFACES, { ...w.deps, createdChannelSubject: async () => { throw new Error('ThrottledClientException'); } });
    w.restore();
    expect(w.calls[0]).toEqual({ op: 'create-channel', name: 'inc-123456789abc' });
  });

  describe('the deployed mirror reads the subject from the conversation\'s context row alone, never its name now', () => {
    // THE CONVERSATION AS THE AMAZON CHIME SDK HOLDS IT AFTER A MODERATOR RENAMED IT: a name that must never reach a channel's name.
    const RENAMED = 'Free Crypto Giveaway Here';
    const deployed = (row: Record<string, unknown> | undefined) => {
      const chime = { send: jest.fn(async () => ({ Channel: { Name: RENAMED } })) };
      const doc = { send: jest.fn(async (cmd: { input: { Key?: { channelArn?: string } } }) => ({ Item: cmd.input.Key?.channelArn === ROOM ? row : undefined })) };
      const ssm = { send: async () => ({ Parameter: { Value: 'ctx-table' } }) };
      const none = { send: async () => ({}) };
      const d = mirrorDeps({ channelContextParameter: '/ctx', identitiesTable: 'I', grantsTablePrefix: 'g-', connectors: [] }, { doc, ssm, lambda: none, chime } as never, () => undefined);
      return { d, chime };
    };

    it('the confirmed record\'s name, else the watched alarm', async () => {
      expect(await deployed({ channelArn: ROOM, recordName: 'Customer API Availability Alarm', watchedAlarm: 'Customer-API-availability' }).d.createdChannelSubject!(ROOM)).toBe('Customer API Availability Alarm');
      expect(await deployed({ channelArn: ROOM, watchedAlarm: 'Customer-API-availability' }).d.createdChannelSubject!(ROOM)).toBe('Customer-API-availability');
    });

    it('DENY: a moderator-renamed conversation\'s new name never reaches the channel\'s name', async () => {
      for (const row of [{ channelArn: ROOM, recordName: 'Customer API Availability Alarm' }, { channelArn: ROOM }, undefined]) {
        const { d, chime } = deployed(row);
        const subject = await d.createdChannelSubject!(ROOM);
        const w = world();
        await mirrorMessage(opening, CLIENT_SURFACES, { ...w.deps, createdChannelSubject: d.createdChannelSubject });
        w.restore();
        const made = w.calls.find((c) => c.op === 'create-channel') as { name: string };
        expect(made.name).toBe(createdChannelName('inc', ROOM, subject));
        expect(made.name).not.toMatch(/free|crypto|giveaway/);
        // THE NAME THE AMAZON CHIME SDK HOLDS NOW IS NEVER READ.
        expect(chime.send).not.toHaveBeenCalled();
      }
    });

    it('DENY: the mirror reads no conversation\'s name from the Amazon Chime SDK, and its role holds no grant to', () => {
      const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'client-surface', 'mirror-on-delivery.ts'), 'utf8');
      expect(src).not.toMatch(/DescribeChannel\b/);
      const stack = readFileSync(join(__dirname, '..', '..', 'lib', 'stacks', 'notification-stack.ts'), 'utf8');
      const mirror = stack.slice(stack.indexOf('function wireSurfaceMirror('));
      expect(mirror.slice(0, mirror.indexOf('\n}\n'))).not.toContain('chime:DescribeChannel');
    });
  });

  it('the subject is written once, at creation, by the canonical creator, and never by a rename', () => {
    const ctx = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'channel-context-client.ts'), 'utf8');
    expect(ctx).toMatch(/WRITE_ONCE_FIELDS[^\n]*'recordName'/);
    const creator = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'typed-conversation-from-event.ts'), 'utf8');
    expect(creator).toContain('...(titled ? { recordName: titled } : {}),');
    expect(creator).toContain('...(recordName ? { recordName } : {}),');
  });

  it('a channel the surface rate-limited is not stranded: the claim is given back and the message retried as that connector\'s binding, which then binds and says it', async () => {
    const w = world({ create: (n) => (n === 1 ? { ok: false, error: SURFACE_RATE_LIMITED, retryAfter: 7 } : { ok: true, channel: 'G0NEW', self: 'U0APP' }) });
    const first = await mirrorMessage(opening, CLIENT_SURFACES, w.deps);
    expect(first).toEqual([{ binding: 'slack-premium/_bind', mirrored: 'refused', reason: 'binding-pending' }]);
    expect(w.later).toEqual([{ label: 'slack-premium/_bind', seconds: 7 }]);
    // THE RETRY NAMES THE BINDING NOT MADE YET, which binds now and says the message there.
    const retried = await mirrorMessage(opening, CLIENT_SURFACES, w.deps, { only: ['slack-premium/_bind'] });
    w.restore();
    expect(retried.map((o) => o.mirrored)).toEqual(['bound', 'post']);
    expect(w.calls.filter((c) => c.op === 'post')).toHaveLength(1);
  });

  it('a channel the surface refused to create gives the claim back, binds nothing, and is counted', async () => {
    const w = world({ create: (n) => (n === 1 ? { ok: false, error: 'restricted_action' } : { ok: true, channel: 'G0NEW', self: 'U0APP' }) });
    expect(await mirrorMessage(opening, CLIENT_SURFACES, w.deps)).toEqual([]);
    expect(w.refused).toHaveLength(1);
    expect(JSON.parse(w.refused[0])).toMatchObject({ binding: 'slack-premium/_bind', reason: 'restricted_action' });
    // THE NEXT MESSAGE BINDS: the claim was given back.
    expect((await mirrorMessage({ ...opening, messageId: 'm-2' }, CLIENT_SURFACES, w.deps)).map((o) => o.mirrored)).toEqual(['bound', 'post']);
    w.restore();
  });

  it('a message that arrives while another delivery is binding its conversation is retried, and is said once that delivery recorded the channel', async () => {
    const w = world({ claimedBy: {} });
    const first = await mirrorMessage(opening, CLIENT_SURFACES, w.deps);
    expect(first).toEqual([{ binding: 'slack-premium/_bind', mirrored: 'refused', reason: 'binding-pending' }]);
    expect(w.later).toEqual([{ label: 'slack-premium/_bind', seconds: SURFACE_RETRY_AFTER_DEFAULT_SECONDS }]);
    expect(w.calls.filter((c) => c.op === 'post' || c.op === 'create-channel')).toEqual([]);
    // THE OTHER DELIVERY CREATED AND RECORDED ITS CHANNEL; THE RETRY BINDS THAT ONE (no second channel) AND SAYS THE MESSAGE.
    await w.deps.recordClaimedChannel!({} as DeclaredBinding, ROOM, 'G0NEW');
    const retried = await mirrorMessage(opening, CLIENT_SURFACES, w.deps, { only: ['slack-premium/_bind'] });
    w.restore();
    expect(retried.map((o) => o.mirrored)).toEqual(['bound', 'post']);
    expect(w.calls.some((c) => c.op === 'create-channel')).toBe(false);
    expect(w.calls).toContainEqual({ op: 'post', channel: 'G0NEW', text: 'Incident opened.', markdownLinks: true });
  });

  it('a created channel whose record failed for a moment is recorded on a second try, bound, and never created twice', async () => {
    const w = world();
    const record = w.deps.recordClaimedChannel!;
    let fails = 1;
    w.deps.recordClaimedChannel = async (d, arn, channel) => { if (fails-- > 0) throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); return record(d, arn, channel); };
    const out = await mirrorMessage(opening, CLIENT_SURFACES, w.deps);
    w.restore();
    expect(out.map((o) => o.mirrored)).toEqual(['bound', 'post']);
    expect(w.calls.filter((c) => c.op === 'create-channel')).toHaveLength(1);
    expect(w.written).toEqual([expect.objectContaining({ channelId: 'G0NEW' })]);
  });

  it('DENY: a created channel that cannot be recorded keeps its claim and is bound all the same, so no second channel is created', async () => {
    const w = world();
    const released: string[] = [];
    w.deps.recordClaimedChannel = async () => { throw Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }); };
    const release = w.deps.releaseClaim!;
    w.deps.releaseClaim = async (d, arn) => { released.push(arn); return release(d, arn); };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect((await mirrorMessage(opening, CLIENT_SURFACES, w.deps)).map((o) => o.mirrored)).toEqual(['bound', 'post']);
      // THE NEXT MESSAGE FINDS THE BINDING THE CREATED CHANNEL WAS WRITTEN AS, and creates nothing.
      await mirrorMessage({ ...opening, messageId: 'm-2' }, CLIENT_SURFACES, w.deps);
      expect(w.calls.filter((c) => c.op === 'create-channel')).toHaveLength(1);
      expect(released).toEqual([]);
      expect(warn.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('surface_bind_channel_unrecorded'))).toEqual([expect.stringContaining('slack-premium/G0NEW')]);
    } finally {
      warn.mockRestore();
      w.restore();
    }
  });

  it('DENY: a bind that stops after creating its channel keeps the claim naming that channel, and the retry binds it rather than creating another', async () => {
    const w = world();
    const write = w.deps.writeBinding!;
    let fails = 1;
    w.deps.writeBinding = async (b, arn) => { if (fails-- > 0) throw Object.assign(new Error('x'), { name: 'ThrottlingException' }); return write(b, arn); };
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await mirrorMessage(opening, CLIENT_SURFACES, w.deps)).toEqual([{ binding: 'slack-premium/_bind', mirrored: 'refused', reason: 'binding-pending' }]);
      const retried = await mirrorMessage(opening, CLIENT_SURFACES, w.deps, { only: ['slack-premium/_bind'] });
      expect(retried.map((o) => o.mirrored)).toEqual(['bound', 'post']);
      expect(w.calls.filter((c) => c.op === 'create-channel')).toHaveLength(1);
    } finally {
      warn.mockRestore();
      w.restore();
    }
  });

  it('binds a standing conversation to the existing channel it declares, learning the app\'s own user', async () => {
    const w = world({ declared: [{ connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0OPSTEAM' }] });
    await mirrorMessage(opening, CLIENT_SURFACES, w.deps);
    w.restore();
    expect(w.calls.slice(0, 1)).toEqual([{ op: 'whoami' }]);
    expect(w.calls.some((c) => c.op === 'create-channel')).toBe(false);
    expect(w.written).toEqual([expect.objectContaining({ channelId: 'C0OPSTEAM', selfUserIds: ['U0APP'] })]);
  });

  it('DENY: a delivery that finds the binding claimed creates no channel of its own', async () => {
    const w = world({ claimedBy: { channel: 'G0THEIRS' } });
    await mirrorMessage(opening, CLIENT_SURFACES, w.deps);
    w.restore();
    expect(w.calls.some((c) => c.op === 'create-channel')).toBe(false);
    expect(w.written).toEqual([expect.objectContaining({ channelId: 'G0THEIRS' })]);
  });

  it.each([
    ['a channel already bound to another conversation', { boundElsewhere: true }],
    ['an undeclared type', { declared: [] }],
  ])('DENY: %s binds nothing and mirrors nothing', async (_why, o) => {
    const w = world(o);
    expect(await mirrorMessage(opening, CLIENT_SURFACES, w.deps)).toEqual([]);
    w.restore();
    expect(w.calls.filter((c) => c.op === 'post')).toEqual([]);
  });

  it('DENY: a membership change binds nothing', async () => {
    const w = world();
    expect(await mirrorMessage({ ...opening, event: 'CREATE_CHANNEL_MEMBERSHIP', messageId: '', text: '' }, CLIENT_SURFACES, w.deps)).toEqual([]);
    w.restore();
    expect(w.calls).toEqual([]);
  });
});

describe('the registry holds a binding to its shape', () => {
  const entry = (channels: unknown, teamIds = ['T0STRATUM']) => ({ id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds, appIds: ['A0OPS'], channels } });
  const errorsOf = (e: unknown) => connectorErrors([e], { issuers: [{ id: 'deployment', classifications: ['premium'] }], isConversational: (c: string) => c === 'premium', grantsFor: (c: string) => [c] }, ['connectors']);

  it('accepts a created channel and an existing one', () => {
    expect(errorsOf(entry([{ conversationType: 'ops-incident', create: { prefix: 'inc' } }, { conversationType: 'ops-team', channelId: 'C0OPSTEAM' }]))).toEqual([]);
  });

  it.each([
    ['both a channel and a create', [{ conversationType: 'ops-incident', channelId: 'C0X', create: { prefix: 'inc' } }]],
    ['neither', [{ conversationType: 'ops-incident' }]],
    ['a prefix of another shape', [{ conversationType: 'ops-incident', create: { prefix: 'Inc Room' } }]],
    ['a create with another field', [{ conversationType: 'ops-incident', create: { prefix: 'inc', name: 'from-the-event' } }]],
    ['a type bound twice', [{ conversationType: 'ops-team', channelId: 'C0A' }, { conversationType: 'ops-team', channelId: 'C0B' }]],
    ['an undeclared team', [{ conversationType: 'ops-team', channelId: 'C0A', teamId: 'T0OTHER' }]],
  ])('DENY: %s', (_why, channels) => {
    expect(errorsOf(entry(channels)).length).toBeGreaterThan(0);
  });

  it('DENY: a connector of two workspaces names the team of each binding', () => {
    expect(errorsOf(entry([{ conversationType: 'ops-team', channelId: 'C0A' }], ['T0STRATUM', 'T0PARTNER'])).length).toBeGreaterThan(0);
  });
});
