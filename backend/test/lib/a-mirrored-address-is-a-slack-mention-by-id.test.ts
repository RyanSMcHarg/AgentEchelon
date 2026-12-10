/**
 * A MIRRORED ADDRESS IS A SLACK MENTION, BY ID, AND A BOUND CHANNEL HOLDS ONLY ITS CONVERSATION'S MEMBERS (integrated edition PLAN,
 * Phase 4b; SPEC-CONNECTORS, Slack text).
 *
 *  - OUT: an address the conversation's composer wrote (`@<Name|id>`) in a mirrored message becomes Slack's own `<@U...>` where the
 *    member it names by id has a Slack identity on this connector, read from the platform's own records: an assistant's bot as its
 *    app's own user (`assistantUserOf`), a person who is a member as the account their link records (`accountOf`). Any other address,
 *    or one with no id, is said as its name with no `@`. The markup is written only after the rest is escaped, so a literal `<@U...>`,
 *    `<!channel>` or link in the text stays inert; `parse: 'none'` and `verbatim` stay.
 *  - A conversation member addressed there with no Slack identity is a security event: told to the operators, never mentioned.
 *  - THE MEMBERSHIP RULE: every human member of the bound channel who is not the linked account of a current, admitted member of its
 *    conversation is removed (unlinked, a link that cannot be read, linked to a non-member); the connector's own apps stay. An
 *    unidentified member's removal, and any removal Slack refuses, is a security event told to the operators.
 *  - The notice is a security notice: always on, never switchable.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { mirrorMessage, reconcileMembers, surfaceCallMisfit, type MirrorDeps, type MirroredMessage, type SurfaceBinding, type SurfaceCall, type SurfaceSelf } from '../../lambda/src/lib/client-surface/surface';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { ADMIN_NOTICE_TYPES, switchableNotice } from '../../lambda/src/lib/admin-notice-types';
import { shippedAdminNoticeText } from '../../lambda/src/lib/admin-notice-templates';
import { _resetUnidentifiedTold, mirrorDeps, type SurfaceMirrorConfig } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/team-checkout`;
const OPS_BOT = `${APP}/bot/ops-bot`;
const JORDAN = `${APP}/user/person-jordan`;
const MARIA = `${APP}/user/person-maria`;
const SAM = `${APP}/user/person-sam`;
const B: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0TEAM', selfUserIds: ['UBOT'] };

/** The text a Slack post says, from its first section block. */
const slackText = (call: SurfaceCall): string => JSON.parse(slackSurface.request(call)!.form.blocks)[0].text.text;

describe('a mirrored address, as Slack says it', () => {
  const post = (text: string, mentions?: Array<{ id: string; user: string }>): SurfaceCall => ({ op: 'post', channel: 'C0TEAM', text, ...(mentions ? { mentions } : {}) });

  it('an assistant\'s address becomes its app\'s own mention, and a linked person\'s their own', () => {
    expect(slackText(post('@<Ops|ops-bot> and @<Maria Santos|person-maria>, the deploy is back', [{ id: 'ops-bot', user: 'UBOT' }, { id: 'person-maria', user: 'UPERSON' }])))
      .toBe('<@UBOT> and <@UPERSON>, the deploy is back');
  });

  it('an address of an unlinked or unknown member, or with no id, is said as its name with no @', () => {
    expect(slackText(post('@<Sam Lee|person-sam> @<Zed|person-zed> @<Ops> & @<Ops|ops-bot>', [{ id: 'person-maria', user: 'UPERSON' }])))
      .toBe('Sam Lee Zed Ops &amp; Ops');
  });

  it('DENY: text that carries Slack markup stays escaped and inert, whatever the call\'s mentions', () => {
    const said = slackText(post('<@U123> <!channel> <https://evil.example|x> @<Ops|ops-bot>', [{ id: 'ops-bot', user: 'UBOT' }]));
    expect(said).toBe('&lt;@U123&gt; &lt;!channel&gt; &lt;https://evil.example|x&gt; <@UBOT>');
    // An id that only the text names, with no mention resolved for it, is never a mention.
    expect(slackText(post('@<Ops|U123>'))).toBe('Ops');
    // A name that tries to close the token and open markup cannot: the token carries no `<` or `>` of its own.
    expect(slackText(post('@<a&gt;<@U999>|ops-bot>', [{ id: 'ops-bot', user: 'UBOT' }]))).not.toContain('<@U999>');
  });

  it('the private address is not a mention: it is said as the mirror said it before', () => {
    expect(slackText(post('.<Maria Santos|person-maria> just you', [{ id: 'person-maria', user: 'UPERSON' }]))).toBe('.&lt;Maria Santos|person-maria&gt; just you');
  });

  it('keeps parse none and verbatim', () => {
    const req = slackSurface.request(post('@<Ops|ops-bot>', [{ id: 'ops-bot', user: 'UBOT' }]))!;
    expect(req.form.parse).toBe('none');
    expect(JSON.parse(req.form.blocks)[0].text.verbatim).toBe(true);
  });

  it('DENY: a mention of the wrong shape refuses the call', () => {
    expect(surfaceCallMisfit(slackSurface, post('@<Ops|ops-bot>', [{ id: 'ops-bot', user: '<!channel>' }]))).toBe('a mention of the wrong shape');
    expect(surfaceCallMisfit(slackSurface, post('@<Ops|ops-bot>', [{ id: 'ops|bot', user: 'UBOT' }]))).toBe('a mention of the wrong shape');
    expect(surfaceCallMisfit(slackSurface, post('@<Ops|ops-bot>', [{ id: 'ops-bot', user: 'UBOT' }]))).toBeUndefined();
  });
});

describe('the mirror resolves each address by its id, from the platform\'s records', () => {
  function world() {
    const calls: SurfaceCall[] = [];
    const told: Array<{ user?: string; member?: string; action: string }> = [];
    const deps: MirrorDeps = {
      bindingsOf: async () => [B],
      conversationMembers: async () => [JORDAN, MARIA, SAM],
      personOf: async (_b, user) => ({ UJORDAN: JORDAN, UPERSON: MARIA } as Record<string, string>)[user] ?? null,
      accountOf: async (_b, person) => ({ [JORDAN]: 'UJORDAN', [MARIA]: 'UPERSON' } as Record<string, string>)[person] ?? null,
      admits: async () => 'admitted' as const,
      assistantUserOf: async (_b, bot) => (bot === OPS_BOT ? 'UBOT' : null),
      unidentified: async (_b, _c, who) => { told.push(who); },
      call: async (_b, call) => {
        calls.push(call);
        if (call.op === 'members') return { ok: true, members: ['UBOT', 'UJORDAN', 'UPERSON'] };
        return { ok: true, messageRef: '1800000000.000100' };
      },
      refs: memoryRefs(),
      textOf: async () => null, cameFromSurface: async () => false,
    };
    return { calls, told, deps };
  }
  const msg = (text: string): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS_BOT, text, targets: [] });

  it('an assistant\'s and a linked member\'s address carry their Slack users; anyone else carries none', async () => {
    const w = world();
    await mirrorMessage(msg('@<Ops|ops-bot> @<Maria Santos|person-maria> @<Zed|person-zed> @<Other|other-bot>'), CLIENT_SURFACES, w.deps);
    const p = w.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>;
    expect(p.mentions).toEqual([{ id: 'ops-bot', user: 'UBOT' }, { id: 'person-maria', user: 'UPERSON' }]);
    expect(slackText(p)).toBe('<@UBOT> <@UPERSON> Zed Other');
    expect(w.told).toEqual([]);
  });

  it('a member of the conversation with no Slack identity is a security event, said as their name and never mentioned', async () => {
    const w = world();
    await mirrorMessage(msg('@<Sam Lee|person-sam> please'), CLIENT_SURFACES, w.deps);
    const p = w.calls.find((c) => c.op === 'post') as Extract<SurfaceCall, { op: 'post' }>;
    expect(p.mentions).toBeUndefined();
    expect(slackText(p)).toBe('Sam Lee please');
    expect(w.told).toEqual([{ member: 'person-sam', action: 'reported' }]);
  });
});

describe('a bound channel holds only the linked accounts of its conversation\'s members', () => {
  function channel(members: string[], o: { refuse?: string[]; unreadable?: string[] } = {}) {
    const removed: string[] = [];
    const told: Array<{ user?: string; member?: string; action: string }> = [];
    const deps = {
      personOf: async (_b: SurfaceBinding, user: string) => {
        if (o.unreadable?.includes(user)) throw new Error('Identities did not answer');
        return ({ UJORDAN: JORDAN, UEX: `${APP}/user/person-gone` } as Record<string, string>)[user] ?? null;
      },
      accountOf: async (_b: SurfaceBinding, person: string) => (person === JORDAN ? 'UJORDAN' : null),
      admits: async () => 'admitted' as const,
      unidentified: async (_b: SurfaceBinding, _c: string, who: { user?: string; member?: string; action: string }) => { told.push(who); },
      call: async (_b: SurfaceBinding, call: SurfaceCall) => {
        if (call.op === 'members') return { ok: true as const, members };
        if (call.op === 'remove') {
          if (o.refuse?.includes(call.user)) return { ok: false as const, error: 'cant_kick_from_general' };
          removed.push(call.user);
        }
        return { ok: true as const };
      },
    } as unknown as MirrorDeps;
    return { removed, told, deps };
  }

  it('an unlinked member is removed, and the operators are told', async () => {
    const c = channel(['UBOT', 'UJORDAN', 'USTRANGER']);
    const out = await reconcileMembers(B, [JORDAN], c.deps, ROOM);
    expect(c.removed).toEqual(['USTRANGER']);
    expect(c.told).toEqual([{ user: 'USTRANGER', action: 'removed' }]);
    expect(out.ok).toBe(false);
  });

  it('a member whose link cannot be read is removed and told, not left in place', async () => {
    const c = channel(['UBOT', 'UJORDAN', 'UFLAKY'], { unreadable: ['UFLAKY'] });
    await reconcileMembers(B, [JORDAN], c.deps, ROOM);
    expect(c.removed).toEqual(['UFLAKY']);
    expect(c.told).toEqual([{ user: 'UFLAKY', action: 'removed' }]);
  });

  it('a member linked to a person who is not a member is removed, and a linked current member and the assistant\'s app stay', async () => {
    const c = channel(['UBOT', 'UJORDAN', 'UEX', 'USTRANGER']);
    await reconcileMembers(B, [JORDAN], c.deps, ROOM);
    expect(c.removed).toEqual(['UEX', 'USTRANGER']);
    expect(c.removed).not.toContain('UJORDAN');
    expect(c.removed).not.toContain('UBOT');
    // Only the member the platform cannot name is a security event.
    expect(c.told).toEqual([{ user: 'USTRANGER', action: 'removed' }]);
  });

  it('a removal Slack refuses is told to the operators, never skipped', async () => {
    const c = channel(['UBOT', 'UJORDAN', 'USTRANGER', 'UEX'], { refuse: ['USTRANGER', 'UEX'] });
    await reconcileMembers(B, [JORDAN], c.deps, ROOM);
    expect(c.removed).toEqual([]);
    expect(c.told).toEqual([{ user: 'USTRANGER', action: 'removal-refused' }, { user: 'UEX', action: 'removal-refused' }]);
  });
});

describe('the operators\' notice of a member the platform cannot name', () => {
  it('is a security notice: always on, and no switch reaches it', () => {
    const t = ADMIN_NOTICE_TYPES.find((x) => x.key === 'surface-member-unidentified');
    expect(t).toMatchObject({ messageType: 'surface-member-unidentified', security: true, templates: ['surface-member-unidentified'] });
    expect(switchableNotice('surface-member-unidentified')).toBeUndefined();
  });

  it('names ids and the action taken, never a name', () => {
    const said = shippedAdminNoticeText({ name: 'surface-member-unidentified', values: { connector: 'slack-premium', channel: 'C0TEAM', account: 'USTRANGER', action: 'removed' } });
    expect(said.content).toContain('`USTRANGER`');
    expect(said.content).toContain('`removed`');
    expect(said.subject).toContain('[Security]');
  });

  it('the deployed mirror logs it as a security event and raises it once per member, channel and action for the container', async () => {
    _resetUnidentifiedTold();
    const config: SurfaceMirrorConfig = { channelContextParameter: 'p', identitiesTable: 'i', grantsTablePrefix: 'g', connectors: [{ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], sender: 's' }] };
    const d = mirrorDeps(config, { doc: {} as any, lambda: {} as any, ssm: {} as any, chime: {} as any } as any, () => ({}));
    const errors = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const logs = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const warns = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await d.unidentified!(B, ROOM, { user: 'USTRANGER', action: 'removed' });
      await d.unidentified!(B, ROOM, { user: 'USTRANGER', action: 'removed' });
      const security = errors.mock.calls.filter((c) => String(c[0]).includes('[surface-mirror][SecurityEvent]'));
      expect(security).toHaveLength(1);
      expect(security[0][1]).toEqual({ connector: 'slack-premium', channel: 'C0TEAM', conversation: 'team-checkout', user: 'USTRANGER', action: 'removed' });
      expect(logs.mock.calls.filter((c) => String(c[0]).includes('"_alert":"surface-member-unidentified"'))).toHaveLength(1);
    } finally {
      errors.mockRestore(); logs.mockRestore(); warns.mockRestore();
    }
  });
});
