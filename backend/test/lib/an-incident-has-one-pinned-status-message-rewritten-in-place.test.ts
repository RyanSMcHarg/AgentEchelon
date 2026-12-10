/**
 * AN INCIDENT HAS ONE PINNED STATUS MESSAGE, REWRITTEN IN PLACE (integrated edition PLAN, Phase 4b step 7).
 *
 *  - a status send says the stage its step names (or, for keep, the one recorded), from the template's form for that stage, with the
 *    links recorded before it and the ones its run holds; a link of another shape is never said;
 *  - a status send is a step's, to this conversation's room alone: on any other audience, beside a release or another conversation,
 *    or naming a stage of another shape, it is refused at storage;
 *  - the mirror pins the status message once, in its bound channel, as the app that posted it, and only where the conversation's own
 *    row names that message: DENY a Metadata hint alone, a person's message, a private copy, a message the row does not name;
 *  - its later rewrites follow the existing in-place update, and a status message a rate limit or a slow row left unpinned is pinned
 *    with its next change;
 *  - the sender pins the bound conversation's status message alone: DENY another message, a direct channel, a conversation with no
 *    status message, an unbound channel, and the vend's alias;
 *  - the confirmed fact's record link is the receiver's own, of the link shape, and nothing else.
 */
import {
  STATUS_KEEP, statusLinks, statusStage, statusWritten,
} from '../../lambda/src/lib/router/status-message';
import { shippedMessageTemplate } from '../../lambda/src/lib/shipped-message-templates';
import { renderMessageTemplate } from '../../lambda/src/lib/message-template';
import { eventWorkflowErrors } from '../../lambda/src/lib/event-workflow';
import { CLIENT_SURFACES } from '../../lambda/src/lib/client-surface/registry';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { mirrorMessage, refKey, type MirrorDeps, type MirroredMessage, type SurfaceCall, type SurfaceRef } from '../../lambda/src/lib/client-surface/surface';
import { mirroredMessageOf } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { _resetSurfaceSenderCache, handleSurfaceCall, type SurfaceSenderConfig, type SurfaceSenderDeps } from '../../lambda/src/surface-sender';
import { connectorRecordConfirms } from '../../lambda/src/lib/connector-fact-record';
import { memoryRefs } from './surface-refs-fixture';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const OPS = `${APP}/bot/ops`;
const JORDAN = `${APP}/user/person-jordan`;
const PD = 'https://stratum.pagerduty.com/incidents/Q1ABCDEF';
const ZOOM = 'https://us02web.zoom.us/j/81234567890?pwd=abc123';

describe('the status message says its stage and carries its links', () => {
  const template = shippedMessageTemplate('incident-status');
  const say = (stage: string, values: Record<string, string>) => {
    const t = statusWritten(template, stage)!;
    const r = renderMessageTemplate(t, values, { sections: ['chat'], refusedValue: 'empty' });
    return r.ok ? r.sections.chat : '';
  };

  it('the stage is the one the step names, or for keep the one recorded (the first stage where none is)', () => {
    expect(statusStage('acknowledged', 'open')).toBe('acknowledged');
    expect(statusStage(STATUS_KEEP, 'acknowledged')).toBe('acknowledged');
    expect(statusStage(STATUS_KEEP, undefined)).toBe('open');
    expect(statusWritten(template, 'no-such-stage')).toBeUndefined();
  });

  it('says the lead and each link it holds, and leaves out a line whose link it does not hold', () => {
    // EACH LINK BARE, ON A LINE OF ITS OWN: every surface links a bare https link as it is, and none reads a markdown link the same way.
    expect(say('acknowledged', { lead: 'Jordan Reyes', record_link: PD, meeting_link: ZOOM })).toBe(
      `Incident status: acknowledged. Led by Jordan Reyes.\nThe incident record: ${PD}\nThe call: ${ZOOM}`);
    expect(say('open', { lead: 'Jordan Reyes' })).toBe('Incident status: open, not acknowledged yet. Led by Jordan Reyes.');
    expect(say('resolved', { record_link: PD, meeting_link: ZOOM })).not.toContain(ZOOM);
    expect(say('acknowledged', { record_link: PD })).not.toMatch(/\]\(|\[/);
  });

  it('says a link whole up to the longest a status keeps, never cut mid-link', () => {
    // `statusLinks` keeps an https link of up to 508 characters; the template's own cap for it is above that.
    const long = `https://stratum.example.com/incidents/${'a'.repeat(460)}`;
    expect(statusLinks({ record_link: long })).toEqual({ record_link: long });
    expect(say('acknowledged', { record_link: long })).toContain(long);
  });

  it('DENY: keeps the links recorded and the run\'s own, each of the link shape alone', () => {
    expect(statusLinks({ record_link: PD, meeting_link: ZOOM, label: 'x' })).toEqual({ record_link: PD, meeting_link: ZOOM });
    for (const bad of ['http://stratum.pagerduty.com/incidents/Q1', 'javascript:alert(1)', `${PD}) [x](https://evil.example`, `${PD}<b>`, 'https://a b']) {
      expect(statusLinks({ record_link: bad })).toEqual({});
    }
  });
});

describe('a status send is a step\'s, to this conversation\'s room alone', () => {
  const wf = (send: Record<string, unknown>) => ({
    on: 'conversation-opened', initial: 's', states: { s: { send: { template: 'incident-status', ...send }, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } },
  });
  const statusErrors = (send: Record<string, unknown>) => eventWorkflowErrors('w', wf(send)).filter((e) => e.includes('.status'));

  it('is accepted to the room, at a stage or keep', () => {
    expect(statusErrors({ to: 'room', status: 'acknowledged' })).toEqual([]);
    expect(statusErrors({ to: 'room', status: 'keep' })).toEqual([]);
  });

  it.each([
    ['to one person', { to: 'subject', status: 'open' }],
    ['in the conversation that opened this one', { to: 'room', in: 'opener', status: 'open' }],
    ['a stage of another shape', { to: 'room', status: 'Open Now' }],
  ])('DENY: %s is refused', (_why, send) => {
    expect(statusErrors(send).length).toBeGreaterThan(0);
  });
});

describe('the mirror pins the status message once, where the conversation\'s own row names it', () => {
  const B = { connectorId: 'slack-premium', vendor: 'slack', teamId: 'T0STRATUM', channelId: 'C0INCIDENT', selfUserIds: ['U0APPBOT'] };
  const world = (o: { named?: string | null; refs?: Record<string, SurfaceRef> } = {}) => {
    const calls: SurfaceCall[] = [];
    const refs = new Map<string, SurfaceRef>(Object.entries(o.refs ?? {}));
    const deps: MirrorDeps = {
      bindingsOf: async () => [B],
      conversationMembers: async () => [JORDAN],
      personOf: async (_b, u) => (u === 'U0JORDAN' ? JORDAN : null),
      accountOf: async () => 'U0JORDAN',
      admits: async () => 'admitted' as const,
      call: async (_b, call) => {
        calls.push(call);
        if (call.op === 'members') return { ok: true, members: ['U0APPBOT', 'U0JORDAN'] };
        return { ok: true, messageRef: '1800000000.000200' };
      },
      refs: memoryRefs(refs),
      textOf: async () => null,
      cameFromSurface: async () => false,
      isStatusMessage: async (_c, id) => (o.named === undefined ? 'm-status' : o.named) === id,
      appFor: async () => 'A0OPS',
    };
    return { deps, calls, refs };
  };
  const status = (over: Partial<MirroredMessage> = {}): MirroredMessage => ({ event: 'CREATE_CHANNEL_MESSAGE', channelArn: ROOM, messageId: 'm-status', senderArn: OPS, text: 'Incident status: open.', targets: [], statusHint: true, ...over });
  const pins = (calls: SurfaceCall[]) => calls.filter((c) => c.op === 'pin');

  it('posts it, then pins it as the app that posted it, and records the pin', async () => {
    const w = world();
    await mirrorMessage(status(), CLIENT_SURFACES, w.deps);
    expect(pins(w.calls)).toEqual([{ op: 'pin', channel: 'C0INCIDENT', messageRef: '1800000000.000200', app: 'A0OPS' }]);
    expect(w.refs.get(refKey(B, 'm-status'))).toMatchObject({ pinned: true });
  });

  it('its rewrite follows the in-place update, and a pinned one is not pinned again', async () => {
    const w = world({ refs: { [refKey(B, 'm-status')]: { messageRef: '1800000000.000200', app: 'A0OPS', by: OPS, pinned: true } } });
    await mirrorMessage(status({ event: 'UPDATE_CHANNEL_MESSAGE', text: 'Incident status: acknowledged.' }), CLIENT_SURFACES, w.deps);
    expect(w.calls.filter((c) => c.op === 'update')).toEqual([expect.objectContaining({ op: 'update', channel: 'C0INCIDENT', messageRef: '1800000000.000200', text: 'Incident status: acknowledged.' })]);
    expect(pins(w.calls)).toEqual([]);
  });

  it('one a slow row or a rate limit left unpinned is pinned with its next change, or its next delivery', async () => {
    const w = world({ refs: { [refKey(B, 'm-status')]: { messageRef: '1800000000.000200', app: 'A0OPS', by: OPS } } });
    await mirrorMessage(status({ event: 'UPDATE_CHANNEL_MESSAGE', text: 'Incident status: acknowledged.' }), CLIENT_SURFACES, w.deps);
    expect(pins(w.calls)).toHaveLength(1);
    const again = world({ refs: { [refKey(B, 'm-status')]: { messageRef: '1800000000.000200', app: 'A0OPS', by: OPS } } });
    await mirrorMessage(status(), CLIENT_SURFACES, again.deps);
    expect(pins(again.calls)).toHaveLength(1);
    expect(again.calls.filter((c) => c.op === 'post')).toEqual([]);
  });

  it.each([
    ['a message the row does not name', { named: 'm-other' }, {}],
    ['a hint where the row names no status message', { named: null }, {}],
    ['a message with no hint', {}, { statusHint: undefined }],
    ['a person\'s message, whatever it hints', {}, { senderArn: JORDAN }],
  ])('DENY: %s is not pinned', async (_why, opts, over) => {
    const w = world(opts as { named?: string | null });
    await mirrorMessage(status(over as Partial<MirroredMessage>), CLIENT_SURFACES, w.deps);
    expect(pins(w.calls)).toEqual([]);
  });

  it('DENY: the hint is read from an assistant\'s message alone', () => {
    const event = (sender: string) => ({ EventType: 'CREATE_CHANNEL_MESSAGE', Payload: { ChannelArn: ROOM, MessageId: 'm-1', Sender: { Arn: sender }, Content: 'x', Metadata: JSON.stringify({ statusMessage: true }) } });
    expect(mirroredMessageOf(event(OPS) as never)?.statusHint).toBe(true);
    expect(mirroredMessageOf(event(JORDAN) as never)?.statusHint).toBeUndefined();
  });
});

describe('the sender pins the bound conversation\'s status message alone', () => {
  const C: SurfaceSenderConfig = {
    connectorId: 'slack-premium', vendor: 'slack', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], botTokenSecret: 's',
    channelContextParameter: '/cc', identitiesTable: 'Identities', killSwitchParameter: '/ks',
  };
  const deps = (o: { status?: string | null; ref?: { messageRef?: string; channel?: string } | null; bound?: boolean } = {}) => {
    const pinned: string[] = [];
    const reads: string[] = [];
    const d: SurfaceSenderDeps = {
      paused: async () => false, token: async () => 'xoxb', linked: async () => true,
      // A DIRECT CHANNEL'S WATCH NAMES ITS LINKED USER, as the mirror writes it, so only the pin rule can refuse a pin there.
      watch: async (key) => (o.bound === false ? null : { classification: 'premium', room: `${APP}/channel/inc-1`, ...(key.endsWith('#D0JORDAN') ? { user: 'U0JORDAN' } : {}) }),
      statusMessageOf: async (arn) => { reads.push(arn); return o.status === undefined ? 'm-status' : o.status; },
      surfaceRef: async (key) => { reads.push(key); return o.ref === undefined ? { messageRef: '1800000000.000200' } : o.ref; },
      fetch: async (url, init) => {
        if (url.endsWith('/conversations.info')) return { status: 200, json: async () => ({ ok: true, channel: String(init.body).includes('D0JORDAN') ? { is_im: true, user: 'U0JORDAN' } : { is_private: true } }) };
        if (url.endsWith('/pins.add')) pinned.push(String(init.body));
        return { status: 200, json: async () => ({ ok: true }) };
      },
    };
    return { d, pinned, reads };
  };
  const pin = (messageRef = '1800000000.000200', channel = 'C0INCIDENT') => ({ teamId: 'T0STRATUM', call: { op: 'pin', channel, messageRef } });

  it('pins the message the conversation\'s row names, whose copy in the channel the index names', async () => {
    _resetSurfaceSenderCache();
    const w = deps();
    expect(await handleSurfaceCall(pin(), 'mirror', C, w.d)).toEqual({ ok: true });
    expect(w.pinned).toEqual(['channel=C0INCIDENT&timestamp=1800000000.000200']);
    expect(w.reads).toEqual(['inc-1', 'surface-ref#slack-premium#m-status']);
  });

  it.each([
    ['another message', { }, pin('1800000000.000999'), 'not-the-status-message'],
    ['a conversation with no status message', { status: null }, pin(), 'not-the-status-message'],
    ['a status message the index has no copy of', { ref: null }, pin(), 'not-the-status-message'],
    ['a private copy of it', { ref: { messageRef: '1800000000.000200', channel: 'D0JORDAN' } }, pin(), 'not-the-status-message'],
    ['an unbound channel', { bound: false }, pin(), 'unbound-channel'],
    // A DIRECT CHANNEL whose watch names its own linked user, as the surface answers: every other check passes, so the pin rule refuses.
    ['a direct channel', { }, pin('1800000000.000200', 'D0JORDAN'), 'not-the-status-message'],
  ])('DENY: %s is not pinned', async (_why, opts, request, error) => {
    _resetSurfaceSenderCache();
    const w = deps(opts as never);
    const a = await handleSurfaceCall(request, 'mirror', C, w.d);
    expect(a).toEqual({ ok: false, error });
    expect(w.pinned).toEqual([]);
  });

  it('DENY: the vend\'s alias pins nothing', async () => {
    _resetSurfaceSenderCache();
    const w = deps();
    expect(await handleSurfaceCall(pin(), 'vend', C, w.d)).toEqual({ ok: false, error: 'op-not-for-this-caller' });
    expect(w.pinned).toEqual([]);
  });

  it('Slack pins through pins.add, and a message pinned already is the pin done', () => {
    expect(slackSurface.request({ op: 'pin', channel: 'C0INCIDENT', messageRef: '1800000000.000200' })).toEqual({ path: '/api/pins.add', form: { channel: 'C0INCIDENT', timestamp: '1800000000.000200' } });
    expect(slackSurface.answer({ op: 'pin', channel: 'C0INCIDENT', messageRef: '1800000000.000200' }, 200, { ok: false, error: 'already_pinned' })).toEqual({ ok: true });
    expect(slackSurface.answer({ op: 'pin', channel: 'C0INCIDENT', messageRef: '1800000000.000200' }, 200, { ok: false, error: 'not_in_channel' })).toEqual({ ok: false, error: 'not_in_channel' });
  });
});

describe('the record link a status says is the receiver\'s own', () => {
  const record = (link: unknown) => ({
    state: 'published', factClassification: 'premium', factVendor: 'pagerduty', factType: 'incident.acknowledge', factRecordId: 'Q1ABCDEF', publishedAt: 1_800_000_000,
    admittedRoles: [], ...(link === undefined ? {} : { factRecordLink: link }),
  });
  const confirm = (rec: Record<string, unknown>) => connectorRecordConfirms(
    { connectorId: 'pagerduty', eventId: 'ev-1', recordId: 'Q1ABCDEF', classification: 'premium', detailType: 'pagerduty.incident.acknowledge' },
    { table: async () => 'replay', get: async () => rec as never },
  );

  it('carries the link the receiver recorded, and DENY: none of another shape', async () => {
    expect((await confirm(record(PD)))?.recordLink).toBe(PD);
    expect((await confirm(record(undefined)))?.recordLink).toBeUndefined();
    expect((await confirm(record('javascript:alert(1)')))?.recordLink).toBeUndefined();
    expect((await confirm(record(`${PD}) [x](https://evil`)))?.recordLink).toBeUndefined();
  });

  it('DENY: a link of another host, or one an app connector published, is not the vendor\'s own and is carried nowhere', async () => {
    expect((await confirm(record('https://acme.pagerduty.com@evil.example/p')))?.recordLink).toBeUndefined();
    expect((await confirm(record('https://evil.example/incidents/Q1ABCDEF')))?.recordLink).toBeUndefined();
    const app = connectorRecordConfirms(
      { connectorId: 'ops-app', eventId: 'ev-1', recordId: 'Q1ABCDEF', classification: 'premium', detailType: 'app.incident.acknowledge' },
      { table: async () => 'replay', get: async () => ({ ...record(PD), factVendor: 'app' }) as never },
    );
    expect((await app)?.recordLink).toBeUndefined();
  });
});
