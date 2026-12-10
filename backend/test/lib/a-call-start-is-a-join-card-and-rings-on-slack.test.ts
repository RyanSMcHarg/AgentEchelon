/**
 * A CALL'S START IS A JOIN CARD, AND RINGS ITS LINKED MEMBERS, ON SLACK (`SendStep.join`; integrated edition PLAN, Phase 5).
 *
 * A Slack app cannot place a call, so a call's start reaches people on Slack two ways: the message in the bound channel is its own card
 * whose one primary button opens the call's join link, and each human member of the conversation with a linked Slack account is sent a
 * direct message from the app carrying the same button, which Slack notifies them of. What this proves:
 *  - the mirror reads a join link from an assistant's message only, of a vendor's join-link shape only, and the room address that asks
 *    for the email is not said on the surface;
 *  - the Slack post carries the message's words and a primary url button to the join link, labelled from the mirror's template, and
 *    its notification text stays the words alone;
 *  - the ring: one direct message with the join button to each linked, admitted human member of the conversation now, and nobody else
 *    (an assistant, an unlinked member, a member not admitted, a Slack user who is not a member, the app itself);
 *  - DENY: a join link that is not a declared vendor's makes no button, a join button of the wrong shape refuses the call, and the
 *    sender refuses a join button to a link no declared connector's vendor forms.
 */
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { RING_CONCURRENCY, mirrorMessage, surfaceCallMisfit, type MirrorDeps, type MirroredMessage, type SurfaceBinding, type SurfaceCall, type SurfaceSelf } from '../../lambda/src/lib/client-surface/surface';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { mirroredMessageOf } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig } from '../../lambda/src/surface-sender';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const OPS = `${APP}/bot/ops`;
const JORDAN = `${APP}/user/person-jordan`;
const PRIYA = `${APP}/user/person-priya`;
const SAM = `${APP}/user/person-sam`;
const ALEX = `${APP}/user/person-alex`;
const JOIN = 'https://us02web.zoom.us/j/81234567890?pwd=abc123';
const B: SurfaceBinding & SurfaceSelf = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INC', selfUserIds: ['UBOT'] };
const LINE = "The incident's Zoom call is open: [Join the Zoom call](" + JOIN + ').';
const JOIN_LABEL = templateLine('surface-mirror', {}, { form: 'join' });
const RING = templateLine('surface-mirror', {}, { form: 'ring' });

describe('the mirror reads a call\'s join link from an assistant\'s message alone', () => {
  const record = (sender: string, metadata: unknown, content = `@humans ${LINE}`) => mirroredMessageOf({
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: { ChannelArn: ROOM, MessageId: 'm-1', Sender: { Arn: sender, Name: 'Ops' }, Content: encodeURIComponent(content), Type: 'STANDARD', Persistence: 'PERSISTENT', Metadata: JSON.stringify(metadata) },
  } as never)!;

  it('an assistant\'s join link of a vendor\'s shape, with its ring, and the room address that asks for the email is not said', () => {
    const m = record(OPS, { join: { url: JOIN, ring: true } });
    expect(m.join).toEqual({ url: JOIN, ring: true });
    expect(m.text).toBe(LINE);
  });

  it('DENY: a person\'s Metadata, or a link of any other shape, carries no join link, and the words stay as written', () => {
    expect(record(JORDAN, { join: { url: JOIN, ring: true } }).join).toBeUndefined();
    expect(record(JORDAN, { join: { url: JOIN } }).text).toBe(`@humans ${LINE}`);
    for (const url of ['https://evil.example/j/81234567890?pwd=abc123', `${JOIN}&x=1`, 'javascript:alert(1)', 42]) {
      expect(record(OPS, { join: { url, ring: true } }).join).toBeUndefined();
    }
  });
});

describe('on Slack the call\'s start is its own card with a primary Join button', () => {
  const declared = { vendors: ['slack', 'zoom'] };
  const post: SurfaceCall = { op: 'post', channel: 'C0INC', text: LINE, markdownLinks: true, join: { label: JOIN_LABEL, url: JOIN } };

  it('the words, then one actions block whose primary button opens the join link, labelled from the mirror\'s template', () => {
    expect(JOIN_LABEL).toBe('Join the call');
    const req = slackSurface.request(post, declared)!;
    expect(req.path).toBe('/api/chat.postMessage');
    const blocks = JSON.parse(req.form.blocks);
    expect(blocks[0].type).toBe('section');
    expect(blocks.at(-1)).toEqual({
      type: 'actions', block_id: 'ae-join',
      elements: [{ type: 'button', action_id: 'ae-join-open', style: 'primary', url: JOIN, text: { type: 'plain_text', text: 'Join the call' } }],
    });
    // THE NOTIFICATION TEXT is the words alone, so a push reads as the message.
    expect(req.form.text).toContain("The incident's Zoom call is open");
    expect(req.form.text).not.toContain('ae-join');
    // AN EDIT KEEPS THE BUTTON.
    const upd = slackSurface.request({ ...post, op: 'update', messageRef: '1800000000.000100' } as SurfaceCall, declared)!;
    expect(JSON.parse(upd.form.blocks).at(-1).elements[0].url).toBe(JOIN);
  });

  it('DENY: a join link of a vendor the deployment does not declare makes no button, and the words are said', () => {
    const blocks = JSON.parse(slackSurface.request(post, { vendors: ['slack'] })!.form.blocks);
    expect(blocks.every((b: { type: string }) => b.type === 'section')).toBe(true);
    const other = JSON.parse(slackSurface.request({ ...post, join: { label: 'Join', url: 'https://evil.example/j/1' } } as SurfaceCall, declared)!.form.blocks);
    expect(other.every((b: { type: string }) => b.type === 'section')).toBe(true);
  });

  it('DENY: a join button of the wrong shape refuses the call', () => {
    expect(surfaceCallMisfit(slackSurface, post)).toBeUndefined();
    expect(surfaceCallMisfit(slackSurface, { ...post, join: { label: '', url: JOIN } } as SurfaceCall)).toBe('a join button of the wrong shape');
    expect(surfaceCallMisfit(slackSurface, { ...post, join: { label: 'Join', url: 'http://us02web.zoom.us/j/81234567890?pwd=a' } } as SurfaceCall)).toBe('a join button of the wrong shape');
    expect(surfaceCallMisfit(slackSurface, { ...post, join: { label: 'Join', url: `${JOIN}|<!channel>` } } as SurfaceCall)).toBe('a join button of the wrong shape');
  });
});

describe('the ring: a direct message with the Join button to each linked human member', () => {
  function world() {
    const calls: Array<{ call: SurfaceCall; bestEffort?: boolean }> = [];
    const deps: MirrorDeps = {
      bindingsOf: async () => [B],
      // THE CONVERSATION'S PEOPLE NOW: Jordan and Priya linked, Sam unlinked, Alex linked and not admitted.
      conversationMembers: async () => [JORDAN, PRIYA, SAM, ALEX],
      personOf: async (_b, user) => ({ UJORDAN: JORDAN, UPRIYA: PRIYA, UALEX: ALEX } as Record<string, string>)[user] ?? null,
      accountOf: async (_b, person) => ({ [JORDAN]: 'UJORDAN', [PRIYA]: 'UPRIYA', [ALEX]: 'UALEX', [OPS]: 'UOPS' } as Record<string, string>)[person] ?? null,
      admits: async (_b, person) => ([JORDAN, PRIYA, SAM].includes(person) ? 'admitted' : 'refused'),
      call: async (_b, call, opts) => {
        calls.push({ call, ...(opts?.bestEffort ? { bestEffort: true } : {}) });
        if (call.op === 'members') return { ok: true, members: ['UBOT', 'UJORDAN', 'UPRIYA'] };
        return { ok: true, messageRef: '1800000000.000100', channel: 'D0X' };
      },
      refs: memoryRefs(),
      textOf: async () => null, cameFromSurface: async () => false,
      lineOf: (form) => templateLine('surface-mirror', {}, { form }),
    };
    return { calls, deps };
  }
  const msg = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-1', senderArn: OPS, text: LINE, targets: [], join: { url: JOIN, ring: true }, ...over });

  it('the channel gets the card, and each linked, admitted human member one direct message with the same button; nobody else', async () => {
    const w = world();
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    const post = w.calls.find((c) => c.call.op === 'post')!.call as Extract<SurfaceCall, { op: 'post' }>;
    expect(post.join).toEqual({ label: 'Join the call', url: JOIN });
    const rings = w.calls.filter((c) => c.call.op === 'private-thread');
    expect(rings.map((c) => (c.call as Extract<SurfaceCall, { op: 'private-thread' }>).user)).toEqual(['UJORDAN', 'UPRIYA']);
    for (const r of rings) {
      expect(r.call).toEqual({ op: 'private-thread', user: expect.any(String), text: RING, channelRef: 'C0INC', join: { label: 'Join the call', url: JOIN } });
      expect(r.bestEffort).toBe(true);
      expect(surfaceCallMisfit(slackSurface, r.call)).toBeUndefined();
      // ON SLACK: the app's direct message with the user, its primary button the join link.
      const req = slackSurface.request(r.call, { vendors: ['zoom'] })!;
      expect(req.form.channel).toBe((r.call as { user: string }).user);
      expect(JSON.parse(req.form.blocks).at(-1).elements[0]).toMatchObject({ style: 'primary', url: JOIN });
    }
    expect(RING.trim()).not.toBe('');
  });

  it('DENY: a message delivered again rings nobody twice', async () => {
    const w = world();
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.call.op === 'private-thread')).toHaveLength(2);
    const again = w.calls.length;
    await mirrorMessage(msg(), CLIENT_SURFACES, w.deps);
    expect(w.calls.slice(again).filter((c) => c.call.op === 'private-thread')).toEqual([]);
  });

  it('every member\'s ring is sent at once, at most RING_CONCURRENCY at a time, and one member\'s failure rings nobody else less', async () => {
    const people = Array.from({ length: 10 }, (_, i) => `${ROOM.split('/channel/')[0]}/user/p-${i}`);
    const w = world();
    let inFlight = 0;
    let most = 0;
    const settle = () => new Promise((r) => setTimeout(r, 5));
    const account = (person: string) => `U${person.split('/p-')[1]}X`;
    const tried: string[] = [];
    const deps: MirrorDeps = {
      ...w.deps,
      conversationMembers: async () => people,
      // EVERY MEMBER LINKED AND ADMITTED, AND ALREADY IN THE CHANNEL, so the ring alone writes to them.
      admits: async () => 'admitted',
      accountOf: async (_b, person) => account(person),
      personOf: async (_b, user) => people.find((p) => account(p) === user) ?? null,
      call: async (b, call, opts) => {
        if (call.op === 'members') return { ok: true, members: ['UBOT', ...people.map(account)] };
        if (call.op !== 'private-thread') return w.deps.call(b, call, opts);
        tried.push(call.user);
        inFlight++; most = Math.max(most, inFlight);
        await settle();
        inFlight--;
        // TWO MEMBERS' MESSAGES FAIL: one throws, one is refused.
        if (call.user === 'U1X') throw new Error('surface down');
        if (call.user === 'U3X') return { ok: false, error: 'refused' };
        return w.deps.call(b, call, opts);
      },
    };
    await mirrorMessage(msg(), CLIENT_SURFACES, deps);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(RING_CONCURRENCY);
    // EVERY MEMBER IS TRIED ONCE, AND EVERY ONE BUT THE TWO THAT FAILED IS SENT ITS RING.
    expect([...tried].sort()).toEqual(people.map(account).sort());
    const sent = w.calls.filter((c) => c.call.op === 'private-thread').map((c) => (c.call as { user: string }).user).sort();
    expect(sent).toEqual(['U0X', 'U2X', 'U4X', 'U5X', 'U6X', 'U7X', 'U8X', 'U9X']);
  });

  it('DENY: no ring without `ring`, from a person\'s message, or for a message that is not a call\'s start', async () => {
    for (const over of [{ join: { url: JOIN } }, { senderArn: JORDAN }, { join: undefined }] as Array<Partial<MirroredMessage>>) {
      const w = world();
      await mirrorMessage(msg(over), CLIENT_SURFACES, w.deps);
      expect(w.calls.filter((c) => c.call.op === 'private-thread')).toEqual([]);
    }
    // A PERSON'S MESSAGE CARRIES NO JOIN BUTTON EITHER.
    const w = world();
    await mirrorMessage(msg({ senderArn: JORDAN }), CLIENT_SURFACES, w.deps);
    expect((w.calls.find((c) => c.call.op === 'post')!.call as { join?: unknown }).join).toBeUndefined();
  });
});

describe('DENY: the sender opens a join button only to a link a declared connector\'s vendor forms', () => {
  const C = (linkVendors: string[]): SurfaceSenderConfig => ({ connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], botTokenSecret: 's', channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks', linkVendors } as SurfaceSenderConfig);
  const deps = () => {
    const posted: unknown[] = [];
    return {
      posted,
      deps: {
        paused: async () => false, token: async () => 'xoxb', linked: async () => true,
        watch: async () => ({ classification: 'premium' }) as never,
        fetch: async (url: string, init: { body: string }) => {
          if (url.endsWith('/chat.postMessage')) posted.push(JSON.parse(new URLSearchParams(init.body).get('blocks')!));
          return { status: 200, json: async () => (url.endsWith('/conversations.info') ? { ok: true, channel: { is_private: true } } : { ok: true, ts: '1800000000.000100', channel: 'D0X' }) };
        },
      },
    };
  };
  const ring = (url: string) => ({ teamId: 'T0STRATUM', call: { op: 'private-thread', user: 'UJORDAN', text: RING, app: 'A0OPS', join: { label: 'Join the call', url } } });

  it('a ring to a declared vendor\'s join link is said, with its button', async () => {
    _resetSurfaceSenderCache();
    const s = deps();
    expect((await handleSurfaceCall(ring(JOIN), 'mirror', C(['slack', 'zoom']), s.deps as never)).ok).toBe(true);
    expect(JSON.stringify(s.posted[0])).toContain(JOIN);
  });

  it('a join link of a vendor no connector declares, or of no vendor\'s shape, refuses the call before anything is said', async () => {
    _resetSurfaceSenderCache();
    const s = deps();
    expect(await handleSurfaceCall(ring(JOIN), 'mirror', C(['slack']), s.deps as never)).toEqual({ ok: false, error: 'foreign-link' });
    expect(await handleSurfaceCall(ring('https://evil.example/j/1'), 'mirror', C(['slack', 'zoom']), s.deps as never)).toEqual({ ok: false, error: 'foreign-link' });
    expect(s.posted).toEqual([]);
  });
});
