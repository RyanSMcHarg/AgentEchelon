/**
 * A ZOOM MEETING IS CREATED ONLY FOR THE ASKING CONVERSATION (integrated edition PLAN, Phase 5; ADR-069 decision 6; section 6,
 * C11, C12, C7).
 *
 *  - THE DECLARATION: `zoom.create_meeting` creates (`creates`), its one field the conversation's id, unconfirmed; a creating event
 *    whose record is not a conversation's id, or that claims a person's decision, is refused at declaration;
 *  - THE REQUEST: `POST https://api.zoom.us/v2/users/<the declared host>/meetings`, every meeting setting fixed (signed-in joiners,
 *    cloud recording, a topic naming the conversation's id alone); DENY: a host of another shape (`me`, a path), any other event;
 *  - THE TOKEN: asked for only at `https://zoom.us/oauth/token`, the app's credentials as HTTP Basic, no redirect followed; a secret
 *    of another shape asks nothing and sends nothing;
 *  - THE SENDER: a create names the asking conversation and no other; reads no watched key; counts no echo; answers what Zoom made
 *    only where its number and join link are of Zoom's shape (DENY: a link on another host, another path, another meeting's number,
 *    a `javascript:` link): otherwise the send failed and nothing is said; the send record makes a retried step call Zoom once;
 *  - THE ROUTER: a create sends the run's own conversation's id, records the meeting as a watched key of the connector's kind at its
 *    classification, and hands the link on; DENY: a link the sender answered of another shape is never recorded or said;
 *  - THE WORKFLOW: an offer's start may go on to a step that creates a meeting; its link is the run value the next send says; a
 *    create's step not made here stops the run, as a meeting step's does; a create may not read `from: opener` or a watched key;
 *  - THE REGISTRY: a zoom connector that sends names its meeting host, a Zoom user id; it needs a receiver in the deployment for its
 *    send records; the link flow presents Zoom's OAuth client as HTTP Basic, never in the form.
 */
import { CHANNEL_ID, VENDOR_OUTBOUND, ZOOM_OUTBOUND, outboundCreated, outboundDeclarationErrors, outboundRequest, zoomTokenRequest } from '../../lambda/src/lib/connectors/outbound';
import { zoomMeetingTopic } from '../../lambda/src/lib/connectors/zoom-topic';

const TOPIC = zoomMeetingTopic('zoom', 'incident-1');
import { notifyStepErrors } from '../../lambda/src/lib/notify-step';
import { sendConnectorEvent } from '../../lambda/src/lib/router/workflow-runs';
import { continueAfter, eventWorkflowErrors, MEETING_LINK_VALUE, type EventRunContext, type EventRunDeps, type EventWorkflow } from '../../lambda/src/lib/event-workflow';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';
import { senderConfigFromEnv } from '../../lambda/src/connector-sender';
import { connectorErrors, VENDORS } from '../../lib/config/connectors';
import { harness, APP, ROOM, OTHER_ROOM } from './connector-sender-fixture';
import { eventTaskId } from '../../lambda/src/lib/event-task';
import { integratedOpsEventWorkflows } from '../../../demo/portable-assistants/integrated/integrated-workflows';

const HOST = 'KDcuGIm1QgePTO8WbOqwIQ';
const S2S = JSON.stringify({ accountId: 'AbCdEfGhIjKl', clientId: 'zoomClientId01', clientSecret: 'zoomClientSecret01' });
const JOIN = 'https://us06web.zoom.us/j/85012345678?pwd=AbC.dEf-123';

function zoomSender(answer: Record<string, unknown> = { id: 85012345678, join_url: JOIN }, opts: { tokenStatus?: number; secret?: string; classification?: string } = {}) {
  const h = harness({ connectorId: 'zoom', vendor: 'zoom', events: ['create_meeting'], from: undefined, hostUserId: HOST, secretName: 'ae/connector/zoom/service-secret' });
  h.deps.secret = async () => { h.secretReads += 1; return opts.secret ?? S2S; };
  h.deps.conversationClassification = async (arn) => (arn === ROOM ? (opts.classification ?? 'premium') : null);
  h.deps.fetch = (async (url: string, init: RequestInit) => {
    h.calls.push({ url, init });
    if (url === 'https://zoom.us/oauth/token') return new Response(JSON.stringify({ access_token: 'eyJhbGciOi.zoomAccessToken.sig', token_type: 'bearer' }), { status: opts.tokenStatus ?? 200 });
    // ZOOM ANSWERS THE PASSCODE AND THE SETTINGS IT WAS GIVEN, unless the answer says otherwise.
    const asked = JSON.parse(String(init.body ?? '{}'));
    return new Response(JSON.stringify({ password: asked.password, settings: asked.settings, ...answer }), { status: 201 });
  }) as unknown as typeof fetch;
  const ask = (over: Record<string, unknown> = {}) => h.send({ event: 'create_meeting', values: { conversation: 'incident-1' }, channelArn: ROOM, runKey: 'run#ops-room#1', step: 'start-call', ...over });
  return { h, ask };
}

describe('the declaration', () => {
  it('creates a meeting for the asking conversation, unconfirmed, with the conversation\'s id its one field', () => {
    expect(VENDOR_OUTBOUND.zoom).toBe(ZOOM_OUTBOUND);
    expect(ZOOM_OUTBOUND.events.create_meeting).toMatchObject({ record: 'conversation', creates: true, confirmed: false });
    expect(outboundDeclarationErrors('zoom', ZOOM_OUTBOUND)).toEqual([]);
    expect(VENDORS.zoom.outbound).toBe(ZOOM_OUTBOUND);
  });
  it.each([
    ['a creating event whose record is not a conversation\'s id', { record: 'meeting', fields: { meeting: { type: 'id', pattern: /^\d+$/ } }, echo: 'x', confirmed: false, creates: true }, /record is the asking conversation/],
    ['a creating event that claims a person\'s decision', { record: 'conversation', fields: { conversation: { type: 'id', pattern: CHANNEL_ID } }, echo: 'x', confirmed: true, creates: true }, /not confirmed/],
  ])('DENY: %s is refused at declaration', (_why, event, re) => {
    expect(outboundDeclarationErrors('zoom', { origin: 'https://api.zoom.us', from: 'none', events: { e: event } }).join(' ')).toMatch(re);
  });
});

describe('the request', () => {
  it('is a POST on the fixed origin naming the declared host, every meeting setting fixed', () => {
    const req = outboundRequest('zoom', 'create_meeting', { conversation: 'incident-1' }, { hostUserId: HOST, connectorId: 'zoom', topic: TOPIC, passcode: 'Ab3dE5gH7k' })!;
    expect(req).toEqual({
      method: 'POST', path: `/v2/users/${HOST}/meetings`,
      body: { topic: zoomMeetingTopic('zoom', 'incident-1'), type: 2, duration: 60, password: 'Ab3dE5gH7k', settings: { use_pmi: false, meeting_authentication: true, join_before_host: true, jbh_time: 0, waiting_room: false, mute_upon_entry: true, approval_type: 2, auto_recording: 'cloud' } },
    });
    // NO CONVERSATION ID REACHES ZOOM: the topic is an opaque token.
    expect(JSON.stringify(req.body)).not.toContain('incident-1');
  });
  it('restricts joins to the declared domains where the connector declares them, and keeps the passcode either way', () => {
    const req = outboundRequest('zoom', 'create_meeting', { conversation: 'incident-1' }, { hostUserId: HOST, connectorId: 'zoom', topic: TOPIC, passcode: 'Ab3dE5gH7k', joinAuth: { optionId: 'signIn_AbCd1234', domains: ['stratum.example', 'ops.stratum.example'] } })!;
    expect(req.body).toMatchObject({ password: 'Ab3dE5gH7k', settings: { meeting_authentication: true, authentication_option: 'signIn_AbCd1234', authentication_domains: 'stratum.example,ops.stratum.example' } });
  });
  it.each([
    ['no domain', { optionId: 'signIn_AbCd1234', domains: [] }],
    ['a domain of another shape', { optionId: 'signIn_AbCd1234', domains: ['evil.example,attacker.example'] }],
    ['an option id of another shape', { optionId: 'a b', domains: ['stratum.example'] }],
    ['a field it does not declare', { optionId: 'signIn_AbCd1234', domains: ['stratum.example'], extra: 1 }],
  ])('DENY: a join restriction with %s builds no request', (_why, joinAuth) => {
    expect(outboundRequest('zoom', 'create_meeting', { conversation: 'incident-1' }, { hostUserId: HOST, connectorId: 'zoom', topic: TOPIC, passcode: 'Ab3dE5gH7k', joinAuth: joinAuth as never })).toBeUndefined();
  });
  it('the registry takes a join restriction only of its shape, on a zoom connector that sends', () => {
    const ctx = { isConversational: (c: string) => c === 'premium', issuers: [] } as never;
    const PD = { id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], eventSource: 'aws.partner/pagerduty.com/acme-checkout', classification: 'premium' };
    const z = (joinAuth: unknown, sends = true) => ({ id: 'zoom', vendor: 'zoom', zoom: { classification: 'premium', accountIds: ['AbCdEfGhIjKl'], hostUserId: HOST, joinAuth }, ...(sends ? { sends: { events: ['create_meeting'] } } : {}) });
    expect(connectorErrors([PD, z({ optionId: 'signIn_AbCd1234', domains: ['stratum.example'] })], ctx, ['connectors'])).toEqual([]);
    expect(connectorErrors([PD, z({ optionId: 'signIn_AbCd1234', domains: ['not a domain'] })], ctx, ['connectors']).join(' ')).toMatch(/zoom.joinAuth/);
  });
  it('DENY (P5-M1): no passcode of its shape builds no request', () => {
    for (const passcode of [undefined, '', 'short', 'has space!!']) {
      expect(outboundRequest('zoom', 'create_meeting', { conversation: 'incident-1' }, { hostUserId: HOST, connectorId: 'zoom', topic: TOPIC, passcode })).toBeUndefined();
    }
  });
  it('ends a meeting the conversation watches, as a confirmed event, on the fixed origin', () => {
    expect(ZOOM_OUTBOUND.events.end_meeting).toMatchObject({ record: 'meeting', confirmed: true });
    expect(outboundRequest('zoom', 'end_meeting', { meeting: '85012345678' })).toEqual({ method: 'PUT', path: '/v2/meetings/85012345678/status', body: { action: 'end' } });
    expect(outboundRequest('zoom', 'end_meeting', { meeting: '85/../1' })).toBeUndefined();
  });
  it.each([
    ['no host', {}],
    ['the token user `me`', { hostUserId: 'me' }],
    ['a host carrying a path', { hostUserId: 'KDcuGIm1QgePTO8W/../x' }],
  ])('DENY: %s builds no request', (_why, settings) => {
    expect(outboundRequest('zoom', 'create_meeting', { conversation: 'incident-1' }, settings)).toBeUndefined();
  });
  it('DENY: a conversation of another shape, or another event, builds no request', () => {
    expect(outboundRequest('zoom', 'create_meeting', { conversation: '../x' }, { hostUserId: HOST })).toBeUndefined();
    expect(outboundRequest('zoom', 'delete_meeting', { conversation: 'incident-1' }, { hostUserId: HOST })).toBeUndefined();
  });
  it('asks for a token only at Zoom\'s fixed endpoint, the app as HTTP Basic, the account in the form; a secret of another shape asks nothing', () => {
    const ask = zoomTokenRequest(S2S)!;
    expect(ask.url).toBe('https://zoom.us/oauth/token');
    expect(ask.init.headers.Authorization).toBe(`Basic ${Buffer.from('zoomClientId01:zoomClientSecret01').toString('base64')}`);
    expect(ask.init.body).toBe('grant_type=account_credentials&account_id=AbCdEfGhIjKl');
    for (const bad of ['not json', '{}', JSON.stringify({ accountId: 'a b', clientId: 'zoomClientId01', clientSecret: 'zoomClientSecret01' }), JSON.stringify({ accountId: 'AbCdEfGhIjKl', clientId: 'x', clientSecret: 'y' })]) {
      expect(zoomTokenRequest(bad)).toBeUndefined();
    }
  });
});

describe('the sender', () => {
  it('creates the meeting once, with a token asked for at Zoom with no redirect followed, and answers what Zoom made', async () => {
    const z = zoomSender();
    const out = await z.ask();
    expect(out).toMatchObject({ ok: true, status: 201, created: { id: '85012345678', link: JOIN } });
    // A PASSCODE OF ITS OWN for this meeting, from a cryptographic source.
    const sent = JSON.parse(String(z.h.calls[1].init.body));
    expect(sent.password).toMatch(/^[A-Za-z0-9]{10}$/);
    expect(sent.default_password).toBeUndefined();
    expect(sent.settings.use_pmi).toBe(false);
    expect(z.h.calls.map((c) => [c.url, (c.init as { redirect?: string }).redirect])).toEqual([['https://zoom.us/oauth/token', 'error'], [`https://api.zoom.us/v2/users/${HOST}/meetings`, 'error']]);
    expect((z.h.calls[1].init.headers as Record<string, string>).Authorization).toBe('Bearer eyJhbGciOi.zoomAccessToken.sig');
    // NO ECHO IS COUNTED FOR A CREATE: only the send record is kept.
    expect([...z.h.items.keys()].some((k) => k.startsWith('#echo#'))).toBe(false);
    // A RETRIED STEP CALLS ZOOM NO MORE, and answers the same meeting, so the router records it rather than orphaning it.
    expect(await z.ask()).toEqual({ ok: true, status: 201, sendId: out.sendId, repeated: true, created: { id: '85012345678', link: JOIN } });
    expect(z.h.calls).toHaveLength(2);
    // A RETRY AFTER THE ROUTER WATCHED IT for this conversation answers it still.
    z.h.watched.set('watch#ref#premium#zoom#85012345678', ROOM);
    expect(await z.ask()).toMatchObject({ ok: true, repeated: true, created: { id: '85012345678', link: JOIN } });
    // DENY: a retry whose meeting another conversation now watches answers no meeting.
    z.h.watched.set('watch#ref#premium#zoom#85012345678', OTHER_ROOM);
    const taken = await z.ask();
    expect(taken).toMatchObject({ ok: false, repeated: true });
    expect(taken.created).toBeUndefined();
    expect(z.h.calls).toHaveLength(2);
  });

  it.each<[string, Record<string, unknown>]>([
    ['a link on another host', { id: 85012345678, join_url: 'https://zoom.us.evil.example/j/85012345678' }],
    ['a link on another path', { id: 85012345678, join_url: 'https://us06web.zoom.us/s/85012345678' }],
    ['a link to another meeting', { id: 85012345678, join_url: 'https://us06web.zoom.us/j/85099999999' }],
    ['a script link', { id: 85012345678, join_url: 'javascript:alert(1)//zoom.us/j/85012345678' }],
    ['a link with more than its password', { id: 85012345678, join_url: `${JOIN}&next=https://evil.example` }],
    ['a link with no passcode (P5-M1)', { id: 85012345678, join_url: 'https://us06web.zoom.us/j/85012345678' }],
    ['a meeting with another passcode than the one asked for (P5B-L1: a personal meeting)', { id: 85012345678, join_url: JOIN, password: 'NotTheOne1' }],
    ['no meeting number', { join_url: JOIN }],
    ['a meeting anyone may join without signing in to Zoom (an account default applied)', { id: 85012345678, join_url: JOIN, settings: { meeting_authentication: false } }],
    ['a meeting whose answer says nothing of sign-in', { id: 85012345678, join_url: JOIN, settings: {} }],
  ])('DENY: %s is a failed send, and nothing is answered to say', async (_why, answer) => {
    const out = await zoomSender(answer).ask();
    expect(out.ok).toBe(false);
    expect(out.created).toBeUndefined();
  });

  it('DENY (P5B-L1): a meeting number another conversation already watches is a failed create, and nothing is answered to say', async () => {
    const z = zoomSender();
    z.h.watched.set('watch#ref#premium#zoom#85012345678', OTHER_ROOM);
    const out = await z.ask();
    expect(out.ok).toBe(false);
    expect(out.created).toBeUndefined();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['another conversation\'s id', { values: { conversation: 'incident-2' } }, 'the conversation value is not the asking conversation'],
    ['a conversation of another app instance', { channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/incident-1' }, 'not a conversation of this app instance'],
    ['a field it does not declare', { values: { conversation: 'incident-1', topic: 'free text' } }, '"topic" is not a field of create_meeting'],
  ])('DENY: %s is refused before the secret is read', async (_why, over, refused) => {
    const z = zoomSender();
    expect(await z.ask(over)).toEqual({ ok: false, status: 0, refused });
    expect(z.h.secretReads).toBe(0);
    expect(z.h.calls).toEqual([]);
  });

  it('DENY: a secret of another shape, or a token Zoom refuses, sends nothing to the API', async () => {
    for (const z of [zoomSender(undefined, { secret: 'a PagerDuty key' }), zoomSender(undefined, { tokenStatus: 401 })]) {
      expect((await z.ask()).ok).toBe(false);
      expect(z.h.calls.filter((c) => c.url.startsWith('https://api.zoom.us'))).toEqual([]);
    }
  });

  it('DENY (P5-L2): a conversation whose classification tag names another classification, or none, creates nothing', async () => {
    for (const z of [zoomSender(undefined, { classification: 'basic' }), zoomSender(undefined, { classification: '' })]) {
      expect(await z.ask()).toEqual({ ok: false, status: 0, refused: 'the asking conversation is not of this connector\'s classification' });
      expect(z.h.calls).toEqual([]);
    }
  });

  it('DENY: a zoom sender is configured only with a host of Zoom\'s shape', () => {
    const base = { connectorId: 'zoom', vendor: 'zoom', classification: 'premium', appInstanceArn: APP, events: ['create_meeting'], secretName: 's', table: 't', killSwitchParameter: '/k' };
    expect(senderConfigFromEnv(JSON.stringify({ ...base, hostUserId: HOST }))).not.toBeNull();
    expect(senderConfigFromEnv(JSON.stringify(base))).toBeNull();
    expect(senderConfigFromEnv(JSON.stringify({ ...base, hostUserId: 'me' }))).toBeNull();
  });
});

describe('the router', () => {
  const create = { connector: 'zoom', event: 'zoom.create_meeting', values: { conversation: 'conversation' } } as const;
  const SENDERS = () => ({ zoom: { vendor: 'zoom', events: ['create_meeting'], function: 'ae-connector-sender-zoom:router' } });
  function route(answer: unknown) {
    const asked: unknown[] = [];
    const watched: Array<[string, string, string]> = [];
    const deps = {
      senders: SENDERS, classification: 'premium', row: async () => ({ watchedRefs: ['pagerduty#Q1ABCD2EFG'] }),
      invoke: async (_fn: string, p: unknown) => { asked.push(p); return answer; },
      watch: async (key: string, listed: string, room: string) => { watched.push([key, listed, room]); return true; },
    };
    return { deps, asked, watched };
  }

  it('sends the run\'s own conversation\'s id, records the meeting as a watched key of the connector\'s kind, and hands the link on', async () => {
    const r = route({ ok: true, status: 201, created: { id: '85012345678', link: JOIN } });
    expect(await sendConnectorEvent(create, ROOM, 'run#1', 'start-call', [], r.deps)).toEqual({ outcome: 'sent', link: JOIN });
    expect(r.asked).toEqual([{ event: 'create_meeting', values: { conversation: 'incident-1' }, channelArn: ROOM, runKey: 'run#1', step: 'start-call' }]);
    expect(r.watched).toEqual([['watch#ref#premium#zoom#85012345678', 'zoom#85012345678', ROOM]]);
  });

  it.each([
    ['a link of another shape', { ok: true, created: { id: '85012345678', link: 'https://evil.example/j/85012345678' } }],
    ['no created record', { ok: true }],
    ['a refused send', { ok: false, refused: 'rate' }],
  ])('DENY: %s is never recorded or said', async (_why, answer) => {
    const r = route(answer);
    expect(await sendConnectorEvent(create, ROOM, 'run#1', 'start-call', [], r.deps)).toBe('refused');
    expect(r.watched).toEqual([]);
  });

  it('DENY (P5-L1): a meeting this conversation cannot watch (its number held by another conversation) is a failed create, and its link is never said', async () => {
    const r = route({ ok: true, status: 201, created: { id: '85012345678', link: JOIN } });
    r.deps.watch = async () => false;
    expect(await sendConnectorEvent(create, ROOM, 'run#1', 'start-call', [], r.deps)).toBe('refused');
  });

  it('DENY: a create the version names `from: opener` sends nothing', async () => {
    const r = route({ ok: true, created: { id: '85012345678', link: JOIN } });
    expect(await sendConnectorEvent({ ...create, from: 'opener' }, ROOM, 'run#1', 'start-call', [], r.deps)).toBe('refused');
    expect(r.asked).toEqual([]);
  });

  it('DENY (at storage): a create reads its record from the conversation alone, never the watched key or the opener', () => {
    const states = { a: { notify: create, onSuccess: 'z', onFailure: 'z' }, z: { disposition: 'success' } };
    expect(notifyStepErrors(create, 'states.a.notify', states, 'a', 'x')).toEqual([]);
    expect(notifyStepErrors({ ...create, values: { conversation: 'key' } }, 'states.a.notify', states, 'a', 'x').join(' ')).toMatch(/read as "conversation" alone/);
    expect(notifyStepErrors({ ...create, from: 'opener' }, 'states.a.notify', states, 'a', 'x').join(' ')).toMatch(/takes no from/);
  });

  it('DENY: where the declared domains are asked for, an answer without that authentication option is not the meeting asked for', () => {
    const joinAuth = { optionId: 'signIn_AbCd1234', domains: ['stratum.example'] };
    const made = { id: 85012345678, join_url: JOIN, password: 'Ab3dE5gH7k' };
    const asked = { passcode: 'Ab3dE5gH7k', authenticated: true, joinAuth };
    expect(outboundCreated('zoom', 'create_meeting', { ...made, settings: { meeting_authentication: true, authentication_option: 'signIn_AbCd1234' } }, asked)).toEqual({ id: '85012345678', link: JOIN });
    expect(outboundCreated('zoom', 'create_meeting', { ...made, settings: { meeting_authentication: true, authentication_option: 'signIn_Default0' } }, asked)).toBeUndefined();
    expect(outboundCreated('zoom', 'create_meeting', { ...made, settings: { meeting_authentication: true } }, asked)).toBeUndefined();
    expect(outboundCreated('zoom', 'create_meeting', { ...made, settings: { meeting_authentication: false, authentication_option: 'signIn_AbCd1234' } }, asked)).toBeUndefined();
  });

  it('the sender\'s answer and the router\'s check are one function', () => {
    expect(outboundCreated('zoom', 'create_meeting', { id: '85012345678', link: JOIN })).toEqual({ id: '85012345678', link: JOIN });
    expect(OTHER_ROOM).not.toBe(ROOM);
  });
});

describe('the workflow', () => {
  const CHANNEL = `${APP}/channel/incident-1`;
  const WF = {
    on: 'event-received', types: ['ops-team'], initial: 'offer',
    states: {
      offer: {
        task: { machine: 'meeting_offer', for: { participantRole: 'on-call:ops' }, by: { participantRole: 'on-call:ops' }, visibility: 'private', deadline: { afterMinutes: 10 } },
        onSuccess: [{ to: 'create', when: { 'task:state': 'start' } }, { to: 'later' }], onFailure: 'later',
      },
      create: { notify: { connector: 'zoom', event: 'zoom.create_meeting', values: { conversation: 'conversation' } }, onSuccess: 'tell', onFailure: 'later' },
      tell: { send: { to: 'room', template: 'agenda' }, onSuccess: 'done' },
      later: { send: { to: 'room', template: 'no-meeting' }, onSuccess: 'done' },
      done: { disposition: 'success' },
    },
  } as unknown as EventWorkflow;
  const ctx = {
    event: 'event-received', channelArn: CHANNEL, values: {},
    gate: { lookup: () => undefined, values: {}, callSite: { identitySettled: true, conversationSettled: true, subjectSettled: true } },
  } as unknown as EventRunContext;
  function world(notify: EventRunDeps['notify'], claims = new Set<string>()) {
    const said: Array<{ template: string; values: Record<string, string> }> = [];
    const deps: EventRunDeps = {
      claimRun: async () => true,
      claimStep: async (step, outcome) => (claims.has(`${step}#${outcome}`) ? false : (claims.add(`${step}#${outcome}`), true)),
      mentionName: async () => '', send: async (a) => { said.push({ template: a.template, values: a.values }); return true; }, dispatchAgent: async () => true,
      ...(notify ? { notify } : {}),
    };
    return { deps, said, claims };
  }

  it('validates: an offer\'s start may go on to a step that creates a meeting', () => {
    expect(eventWorkflowErrors('zoom-call', WF, {})).toEqual([]);
  });

  it('the created meeting\'s link is the run value the next send says', async () => {
    const w = world(async () => ({ outcome: 'sent', link: JOIN }));
    await continueAfter('zoom-call', WF, ctx, { step: 'offer', outcome: 'task:success:start' }, w.deps, DEFAULT_TASK_STATE_MACHINES);
    expect(w.said).toEqual([{ template: 'agenda', values: expect.objectContaining({ [MEETING_LINK_VALUE]: JOIN }) }]);
  });

  it('a create that failed goes on as a declined offer does, saying no link', async () => {
    const w = world(async () => 'refused');
    await continueAfter('zoom-call', WF, ctx, { step: 'offer', outcome: 'task:success:start' }, w.deps, DEFAULT_TASK_STATE_MACHINES);
    expect(w.said.map((s) => s.template)).toEqual(['no-meeting']);
  });

  it('DENY: a create this run did not make has no link to say, so the run stops there', async () => {
    const calls: string[] = [];
    const w = world(async () => { calls.push('x'); return { outcome: 'sent', link: JOIN }; }, new Set(['create#sent']));
    await continueAfter('zoom-call', WF, ctx, { step: 'offer', outcome: 'task:success:start' }, w.deps, DEFAULT_TASK_STATE_MACHINES);
    expect(calls).toEqual([]);
    expect(w.said).toEqual([]);
  });
});

describe('the lead\'s resolve ends the call', () => {
  const RUN = 'run#ops-room#1';
  const end = { connector: 'zoom', event: 'zoom.end_meeting', values: { meeting: 'key' } } as const;
  const resolve = { connector: 'pagerduty', event: 'pagerduty.resolve', values: { incident: 'key' } } as const;
  const SENDERS = () => ({
    zoom: { vendor: 'zoom', events: ['create_meeting', 'end_meeting'], function: 'ae-connector-sender-zoom:router' },
    pagerduty: { vendor: 'pagerduty', events: ['resolve'], function: 'ae-connector-sender-pagerduty:router' },
  });
  // THE RUNBOOK'S SHAPE: the lead's task, then the end and the resolve, each a send.
  const STATES = { 'lead-task': { task: { by: 'subject', movesTo: 'end-call' } }, 'end-call': { notify: end, onSuccess: 'pd-resolve', onFailure: 'pd-resolve' }, 'pd-resolve': { notify: resolve, onSuccess: 'z', onFailure: 'z' }, 'triage': { agent: {}, onSuccess: 'end-call' } };
  const world = (last: Record<string, unknown>) => {
    const asked: Array<{ fn: string; p: any }> = [];
    return {
      asked,
      deps: {
        senders: SENDERS, classification: 'premium',
        row: async () => ({ watchedRefs: ['pagerduty#Q1ABCD2EFG', 'zoom#85012345678'] }),
        task: async (id: string) => (id === eventTaskId(RUN, 'lead-task') ? { channelArn: ROOM, workflowRun: { runKey: RUN }, stateHistory: [{ to: 'open', by: 'system' }, last] } : null),
        invoke: async (fn: string, p: unknown) => { asked.push({ fn, p }); return { ok: true, status: 204 }; },
      },
    };
  };

  it('the integrated runbook ends the incident\'s Zoom meeting after the lead\'s press, then resolves PagerDuty', () => {
    // The runbook's room resolve is one send step whose vendor events (`then`) end the meeting and then resolve PagerDuty, in that
    // order, each checked at the send's place by the same rules a notify step takes (a-send-moves-the-status-and-tells-the-vendor-in-one-step).
    const room = integratedOpsEventWorkflows()['ops-room'];
    expect(room.states['lead-task'].task?.movesTo).toBe('resolved');
    expect(room.states.resolved.send?.then).toEqual([end, resolve]);
    expect(eventWorkflowErrors('ops-room', room, {}).filter((e) => /resolved/.test(e))).toEqual([]);
  });

  it('the lead\'s press sends the end for the meeting the conversation watches, and PagerDuty\'s resolve still follows that press', async () => {
    const w = world({ to: 'resolved', by: 'person', pressedBy: 'person-jordan' });
    const transitions = [{ step: 'lead-task', outcome: 'task:success:resolved' }];
    expect(await sendConnectorEvent(end, ROOM, RUN, 'end-call', transitions as never, w.deps, STATES)).toBe('sent');
    expect(w.asked[0]).toEqual({ fn: 'ae-connector-sender-zoom:router', p: expect.objectContaining({ event: 'end_meeting', values: { meeting: '85012345678' }, decidedBy: 'person-jordan' }) });
    // PAST THE END'S OWN SEND, the resolve reads the same press.
    expect(await sendConnectorEvent(resolve, ROOM, RUN, 'pd-resolve', [...transitions, { step: 'end-call', outcome: 'sent' }] as never, w.deps, STATES)).toBe('sent');
    // A REFUSED END IS STILL A SEND: the resolve reads past it to the same press.
    expect(await sendConnectorEvent(resolve, ROOM, RUN, 'pd-resolve', [...transitions, { step: 'end-call', outcome: 'refused' }] as never, w.deps, STATES)).toBe('sent');
  });

  it('a second call in the same incident is ended too: the end goes to every meeting the conversation watches', async () => {
    const w = world({ to: 'resolved', by: 'person', pressedBy: 'person-jordan' });
    const deps = { ...w.deps, row: async () => ({ watchedRefs: ['pagerduty#Q1ABCD2EFG', 'zoom#85012345678', 'zoom#85087654321'] }) };
    const transitions = [{ step: 'lead-task', outcome: 'task:success:resolved' }];
    expect(await sendConnectorEvent(end, ROOM, RUN, 'end-call', transitions as never, deps, STATES)).toBe('sent');
    expect(w.asked.map((a) => a.p.values.meeting)).toEqual(['85012345678', '85087654321']);
    expect(w.asked.every((a) => a.p.decidedBy === 'person-jordan')).toBe(true);
    // ONE THAT IS NOT ENDED IS A REFUSED SEND, so the step says so; the others are still asked.
    const one = { ...deps, invoke: async (fn: string, p: any) => { w.asked.push({ fn, p }); return { ok: p.values.meeting !== '85012345678', status: 204 }; } };
    w.asked.length = 0;
    expect(await sendConnectorEvent(end, ROOM, RUN, 'end-call', transitions as never, one, STATES)).toBe('refused');
    expect(w.asked).toHaveLength(2);
  });

  it('DENY: a resolve made in PagerDuty (a fact, no press) ends nothing', async () => {
    const w = world({ to: 'resolved', by: 'system', fact: { type: 'pagerduty.incident.resolve' } });
    expect(await sendConnectorEvent(end, ROOM, RUN, 'end-call', [{ step: 'lead-task', outcome: 'task:success:resolved' }] as never, w.deps, STATES)).toBe('unconfirmed');
    expect(w.asked).toEqual([]);
  });

  it('DENY: a step that is not a send is never read past, whatever its outcome, so an earlier press confirms nothing after it', async () => {
    const w = world({ to: 'resolved', by: 'person', pressedBy: 'person-jordan' });
    const transitions = [{ step: 'lead-task', outcome: 'task:success:resolved' }, { step: 'triage', outcome: 'refused' }];
    expect(await sendConnectorEvent(end, ROOM, RUN, 'end-call', transitions as never, w.deps, STATES)).toBe('unconfirmed');
    // AND WITHOUT THE WORKFLOW'S STATES nothing is known to be a send or a task: nothing is confirmed.
    expect(await sendConnectorEvent(end, ROOM, RUN, 'end-call', [{ step: 'lead-task', outcome: 'task:success:resolved' }] as never, w.deps)).toBe('unconfirmed');
    expect(w.asked).toEqual([]);
  });

  it('DENY (at storage): an end reached by anything but a person\'s decision is refused', () => {
    const states = { a: { send: { to: 'room', template: 'x' }, onSuccess: 'b' }, b: { notify: end, onSuccess: 'z', onFailure: 'z' }, z: { disposition: 'success' } };
    expect(notifyStepErrors(end, 'states.b.notify', states, 'b', 'a').join(' ')).toMatch(/WT83/);
  });
});

describe('the registry', () => {
  const ctx = { isConversational: (c: string) => c === 'premium', issuers: [] } as never;
  const PD = { id: 'pagerduty', vendor: 'pagerduty', subscribes: ['incident.trigger'], eventSource: 'aws.partner/pagerduty.com/acme-checkout', classification: 'premium' };
  const ZOOM = { id: 'zoom', vendor: 'zoom', zoom: { classification: 'premium', accountIds: ['AbCdEfGhIjKl'], hostUserId: HOST }, sends: { events: ['create_meeting'] } };
  it('accepts a zoom connector that sends, names its host, and has a receiver in the deployment', () => {
    expect(connectorErrors([PD, ZOOM], ctx, ['connectors'])).toEqual([]);
  });
  it.each<[string, unknown[], RegExp]>([
    ['a zoom connector that sends with no host', [PD, { ...ZOOM, zoom: { classification: 'premium', accountIds: ['AbCdEfGhIjKl'] } }], /names zoom.hostUserId/],
    ['a host of another shape', [PD, { ...ZOOM, zoom: { ...ZOOM.zoom, hostUserId: 'me' } }], /names zoom.hostUserId/],
    ['a host on a zoom connector that sends nothing', [PD, { id: 'zoom', vendor: 'zoom', zoom: ZOOM.zoom }], /hostUserId is read only for a zoom connector that sends/],
    ['a send with no receiver in the deployment', [ZOOM], /records its sends in a receiver's table/],
  ])('DENY: %s is refused at synth', (_why, list, re) => {
    expect(connectorErrors(list, ctx, ['connectors']).join(' ')).toMatch(re);
  });
  it('links a Zoom account through Zoom\'s fixed OAuth hosts, its client as HTTP Basic, and its own "who am I"', () => {
    expect(VENDORS.zoom.link).toMatchObject({
      authorizeUrl: 'https://zoom.us/oauth/authorize', tokenUrl: 'https://zoom.us/oauth/token', revokeUrl: 'https://zoom.us/oauth/revoke',
      whoAmIUrl: 'https://api.zoom.us/v2/users/me', userIdAt: ['id'], clientAuth: 'http-basic',
    });
    expect(VENDORS.zoom.transports).toEqual([{ via: 'zoom', turn: false }]);
  });
});

describe("the deployed sender reads the asking conversation's classification from its tag", () => {
  // DEV, 2026-12-02: the deployed read went through the platform registry, which the sender never loads, so every create was refused.
  it("reads the tag's value as written, with no registry loaded, and null where the conversation has no classification tag", async () => {
    const { conversationClassificationTag } = await import('../../lambda/src/connector-sender');
    const client = (tags: Array<{ Key: string; Value: string }>) => ({ send: async (c: { constructor: { name: string } }) => { expect(c.constructor.name).toBe('ListTagsForResourceCommand'); return { Tags: tags }; } });
    expect(await conversationClassificationTag(client([{ Key: 'classification', Value: 'premium' }, { Key: 'archived', Value: 'false' }]), 'arn:room')).toBe('premium');
    expect(await conversationClassificationTag(client([{ Key: 'archived', Value: 'false' }]), 'arn:room')).toBeNull();
  });
});
