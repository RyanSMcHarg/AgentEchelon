/**
 * A CARD PRESSED ON A SURFACE MOVES ITS TASK AS THE PERSON (integrated edition PLAN, Phase 4a items 2 and 3).
 *
 * The person vend, on a verified Slack interaction:
 *  - a card's choice moves its task through the card-press session, as the person the channel's binding and the link name, into
 *    the conversation the channel is bound to, never anyone or anywhere the press names;
 *  - DENY: an unlinked presser and a non-member move nothing and are told privately; a conversation of another classification, an
 *    undeclared workspace or app, a forged signature and a malformed press move nothing; a press the route refuses is counted;
 *  - the app's link button mints a link token for the presser alone and offers the link to them alone; with no app origin, none.
 * The press route (`surfacePress`):
 *  - moves the task as the person and in the conversation its path names, for a session of that classification's card-press role
 *    alone (whose policy admits that path only for its session's tags);
 *  - DENY: any other caller, another classification's role, a conversation of another classification, an archived conversation, a
 *    person who is not a member now, and a malformed path or body, each moving nothing.
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { SLACK_CARD_ACTION, SLACK_LINK_ACTION } from '../../lambda/src/lib/client-surface/slack';
import { surfacePress, type SurfacePressDeps } from '../../lambda/src/lib/client-surface/surface-press';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'signing-secret';
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const CONNECTOR = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };

const interaction = (payload: Record<string, unknown>) => new URLSearchParams({ payload: JSON.stringify(payload) }).toString();
const pressBody = (over: Record<string, unknown> = {}, action: Record<string, unknown> = {}) => interaction({
  type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, channel: { id: 'C0INCIDENT' },
  actions: [{ action_id: `${SLACK_CARD_ACTION}-approved`, value: JSON.stringify({ t: 'task-1', s: 'awaiting-approval', c: 'approved' }), ...action }], ...over,
});
const queued = (raw: string, secret = SECRET) => ({
  connectorId: 'slack-premium', kind: 'interactions', body: Buffer.from(raw).toString('base64'), timestamp: TS,
  signature: `v0=${createHmac('sha256', secret).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW,
});

function vend(o: { person?: ParticipantOutcome; member?: boolean; watch?: { room: string; classification: string } | null; press?: boolean; link?: string | null } = {}) {
  const pressed: unknown[] = [];
  const notices: unknown[] = [];
  const minted: unknown[] = [];
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => o.person ?? { role: 'sender', state: 'admitted', personArn: JORDAN },
    conversationOf: async () => (o.watch === undefined ? { room: ROOM, classification: 'premium' } : o.watch),
    isMember: async () => o.member ?? true,
    extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async () => { throw new Error('a press posts nothing'); },
    notice: async (teamId, call) => { notices.push({ teamId, call }); },
    noticeText: (form) => `[${form}]`,
    mintLink: async (account) => { minted.push(account); return o.link === undefined ? 'https://chat.example.com?linkAccount=slack-premium.TOKEN' : o.link; },
    pressTask: async (p) => { pressed.push(p); return { ok: o.press ?? true }; },
  };
  return { deps, pressed, notices, minted, decide: (m: unknown) => decideQueuedDelivery(m, CONNECTOR, APP, deps) };
}

describe('a card pressed on Slack moves its task as the person', () => {
  it('moves the task as the person the binding and the link name, into the bound conversation', async () => {
    const v = vend();
    // Fields a press might carry about a person or a conversation are never read.
    const raw = pressBody({ person: `${APP}/user/someone-else`, conversation: `${APP}/channel/other` });
    expect(await v.decide(queued(raw))).toEqual({ disposition: 'answered', action: 'card-press' });
    expect(v.pressed).toEqual([{ personArn: JORDAN, channelArn: ROOM, taskId: 'task-1', state: 'awaiting-approval', choice: 'approved' }]);
  });

  it.each([
    ['an unlinked presser', { person: { role: 'sender', state: 'unresolved' } as ParticipantOutcome }, 'unlinked', 'unlinked'],
    ['a non-member', { member: false }, 'not-a-member', 'notMember'],
  ])('DENY: %s moves nothing and is told privately', async (_why, o, reason, form) => {
    const v = vend(o);
    expect(await v.decide(queued(pressBody()))).toEqual({ disposition: 'refused', reason });
    expect(v.pressed).toEqual([]);
    expect(v.notices).toEqual([{ teamId: 'T0STRATUM', call: { op: 'ephemeral', app: 'A0OPS', channel: 'C0INCIDENT', user: 'U0JORDAN', text: `[${form}]`, ...(form === 'unlinked' ? { signIn: '[signIn]' } : {}) } }]);
  });

  it.each([
    ['a conversation of another classification', {}, { watch: { room: ROOM, classification: 'standard' } }, 'other-classification'],
    ['an unbound channel', {}, { watch: null }, 'unresolved-conversation'],
    ['an undeclared workspace', { team: { id: 'T0OTHER' } }, {}, 'undeclared-workspace'],
    ['a presser of an undeclared workspace', { user: { id: 'U0JORDAN', team_id: 'T0OUTSIDE' } }, {}, 'undeclared-workspace'],
    ['an undeclared app', { api_app_id: 'A0FORGED' }, {}, 'app-mismatch'],
    ['a press the route refuses', {}, { press: false }, 'press-refused'],
  ])('DENY: %s', async (_why, over, o, reason) => {
    const v = vend(o as never);
    expect(await v.decide(queued(pressBody(over)))).toEqual({ disposition: 'refused', reason });
    if (reason !== 'press-refused') expect(v.pressed).toEqual([]);
  });

  it.each([
    ['a choice its button does not name', pressBody({}, { value: JSON.stringify({ t: 'task-1', s: 'awaiting-approval', c: 'rejected' }) })],
    ['a value that is not a press', pressBody({}, { value: 'approved' })],
    ['two actions at once', interaction({ type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN' }, channel: { id: 'C0INCIDENT' }, actions: [{}, {}] })],
  ])('DENY: %s moves nothing', async (_why, raw) => {
    const v = vend();
    expect(await v.decide(queued(raw))).toEqual({ disposition: 'refused', reason: 'not-an-interaction' });
    expect(v.pressed).toEqual([]);
  });

  it('DENY: a press signed with another secret moves nothing', async () => {
    const v = vend();
    expect(await v.decide(queued(pressBody(), 'another-secret'))).toEqual({ disposition: 'refused', reason: 'bad-signature' });
    expect(v.pressed).toEqual([]);
  });
});

describe('the app\'s link button offers the presser a link to their own account', () => {
  const linkBody = interaction({
    type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, actions: [{ action_id: SLACK_LINK_ACTION }],
  });

  it('mints a token for the presser\'s account alone and sends the link to them alone', async () => {
    const v = vend();
    expect(await v.decide(queued(linkBody))).toEqual({ disposition: 'answered', action: 'link-offer' });
    expect(v.minted).toEqual([{ teamId: 'T0STRATUM', vendorUserId: 'U0JORDAN' }]);
    expect(v.notices).toEqual([{ teamId: 'T0STRATUM', call: { op: 'private-thread', app: 'A0OPS', user: 'U0JORDAN', text: '[linkOffer]\nhttps://chat.example.com?linkAccount=slack-premium.TOKEN' } }]);
  });

  it('DENY: with no app origin, no link is offered', async () => {
    const v = vend({ link: null });
    expect(await v.decide(queued(linkBody))).toEqual({ disposition: 'refused', reason: 'no-link' });
    expect(v.notices).toEqual([]);
  });
});

describe('the press route moves a task only for its pinned person and conversation', () => {
  const ROLE = 'agent-echelon-connector-task-premium';
  const event = (over: Record<string, unknown> = {}) => ({
    pathParameters: { classification: 'premium', personId: 'person-jordan', conversationId: 'inc-1' },
    requestContext: { identity: { userArn: `arn:aws:sts::111122223333:assumed-role/${ROLE}/press-person-jordan` } },
    body: JSON.stringify({ taskId: 'task-1', state: 'awaiting-approval', choice: 'approved', callerPersonId: 'someone-else', channelArn: `${APP}/channel/other` }),
    ...over,
  });
  function route(o: { tags?: Record<string, string>; member?: boolean; cleared?: boolean; advance?: { ok: boolean; to?: string; error?: string } | null } = {}) {
    const advanced: Array<{ classification: string; input: Record<string, unknown> }> = [];
    const deps: SurfacePressDeps = {
      tagsOf: async () => o.tags ?? { classification: 'premium' },
      isMember: async () => o.member ?? true,
      isCleared: async () => o.cleared ?? true,
      rolesHeldBy: async () => ['approver'],
      advance: async (classification, input) => { advanced.push({ classification, input }); return o.advance === undefined ? { ok: true, to: 'approved' } : o.advance; },
    };
    return { deps, advanced, press: (e: unknown) => surfacePress(e as never, { appInstanceArn: APP, resourcePrefix: 'agent-echelon' }, deps) };
  }

  it('moves the task as the path\'s person, in the path\'s conversation, never as anyone the body names', async () => {
    const r = route();
    expect(await r.press(event())).toEqual({ status: 200, body: { taskId: 'task-1', state: 'approved' } });
    expect(r.advanced).toEqual([{ classification: 'premium', input: {
      taskId: 'task-1', channelArn: ROOM, callerPersonId: 'person-jordan', state: 'awaiting-approval', choice: 'approved', callerRoles: ['approver'],
    } }]);
  });

  it.each([
    ['a caller that is no assumed role', { requestContext: { identity: { userArn: 'arn:aws:iam::111122223333:user/someone' } } }, {}, 403],
    ['another classification\'s card-press role', { requestContext: { identity: { userArn: 'arn:aws:sts::111122223333:assumed-role/agent-echelon-connector-task-standard/x' } } }, {}, 403],
    ['the posting role', { requestContext: { identity: { userArn: 'arn:aws:sts::111122223333:assumed-role/agent-echelon-connector-person-premium/x' } } }, {}, 403],
    ['a conversation of another classification', {}, { tags: { classification: 'standard' } }, 403],
    ['an archived conversation', {}, { tags: { classification: 'premium', archived: 'true' } }, 409],
    ['a person who is not a member now', {}, { member: false }, 403],
    ['a person no longer cleared for the classification', {}, { cleared: false }, 403],
    ['a malformed path', { pathParameters: { classification: 'premium', personId: '../x', conversationId: 'inc-1' } }, {}, 400],
    ['a malformed body', { body: JSON.stringify({ taskId: 'task-1', state: 'Awaiting!', choice: 'approved' }) }, {}, 400],
    ['no task service', {}, { advance: null }, 503],
  ])('DENY: %s moves nothing', async (_why, over, o, status) => {
    const r = route(o as never);
    const out = await r.press(event(over));
    expect(out.status).toBe(status);
    if (status !== 503) expect(r.advanced).toEqual([]);
  });

  it('a choice the task service refuses is answered as refused', async () => {
    const r = route({ advance: { ok: false, error: 'STATE_MOVED' } });
    expect(await r.press(event())).toEqual({ status: 409, body: { error: 'That choice could not be taken', code: 'STATE_MOVED' } });
  });
});
