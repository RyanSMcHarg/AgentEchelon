/**
 * A SLACK DELIVERY THAT PROVES NOTHING MOVES NOTHING (integrated edition PLAN, Phase 4b deny tests), each against the person vend whole:
 *
 *  - a-slack-delivery-from-an-undeclared-workspace-posts-nothing: a message, a card press, an app home, a join and an edit from a
 *    workspace (or a user of one, in a shared channel) the connector does not declare, or to an app it does not declare;
 *  - a-forged-slack-interaction-moves-no-task: a press with a forged signature, signed with another secret, signed too long ago,
 *    re-signed over a changed body, pressed in a channel no conversation binds, or by an unlinked account;
 *  - a-group-dm-with-an-unlinked-member-opens-nothing: a group DM, linked members or not, opens and posts nothing (a group DM is
 *    never a conversation in this edition);
 *  - a-non-member-added-in-slack-never-receives-a-mirrored-message: one who joins a bound channel and is not a linked member of its
 *    conversation is removed at once (the mirror's removal before every post is proven in
 *    `a-surface-member-who-is-not-a-conversation-member-receives-nothing.test.ts`).
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { SLACK_CARD_ACTION } from '../../lambda/src/lib/client-surface/slack';
import type { ParticipantOutcome } from '../../lambda/src/lib/connector-participants';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const SECRET = 'sec';
const TS = '1800000000';
const NOW = 1_800_000_000_000;
const K = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'], assistants: { ops: 'A0OPS' } };
const sign = (raw: string, secret = SECRET, ts = TS) => `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`;
const delivery = (raw: string, kind = 'events', o: { secret?: string; ts?: string; body?: string } = {}) => ({
  connectorId: 'slack-premium', kind, body: Buffer.from(o.body ?? raw).toString('base64'), timestamp: o.ts ?? TS, signature: sign(raw, o.secret, o.ts ?? TS), receivedAt: NOW,
});
const event = (ev: Record<string, unknown>, top: Record<string, unknown> = {}) => JSON.stringify({ type: 'event_callback', team_id: 'T0STRATUM', api_app_id: 'A0OPS', event_id: 'Ev0DENY1', event: ev, ...top });
const press = (over: Record<string, unknown> = {}) => new URLSearchParams({ payload: JSON.stringify({
  type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, channel: { id: 'C0INCIDENT' },
  container: { type: 'message', channel_id: 'C0INCIDENT', message_ts: '1800000000.000009' },
  actions: [{ action_id: `${SLACK_CARD_ACTION}-resolved`, value: JSON.stringify({ t: 'task-1', s: 'confirm-resolve', c: 'resolved' }) }],
  ...over,
}) }).toString();

function vend(person: ParticipantOutcome = { role: 'sender', state: 'admitted', personArn: JORDAN }) {
  const acted: string[] = [];
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => person,
    conversationOf: async (key) => (key.endsWith('#T0STRATUM#C0INCIDENT') ? { room: ROOM, classification: 'premium' } : null),
    isMember: async () => true, extract: async () => 'text',
    claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async () => { acted.push('post'); return 'msg-1'; },
    notice: async (_t, call) => { acted.push(`notice:${call.op}`); }, noticeText: (f) => `[${f}]`, mintLink: async () => null,
    accountUrl: () => 'https://chat.example.com?settings=accounts',
    pressTask: async () => { acted.push('press'); return { ok: true }; },
    openDirect: async () => { acted.push('open'); return `${APP}/channel/conv-dm-1`; },
    grantOf: async () => ({ state: 'posted', person: JORDAN, conversation: ROOM, messageId: 'msg-1' }),
    editInParts: async () => { acted.push('change'); return []; },
  };
  return { acted, decide: (m: unknown) => decideQueuedDelivery(m, K, APP, deps) };
}

describe('a-slack-delivery-from-an-undeclared-workspace-posts-nothing', () => {
  const msg = { type: 'message', channel: 'C0INCIDENT', user: 'U0JORDAN', text: 'hi', ts: '1800000000.000500' };
  it.each<[string, unknown, string]>([
    ['a message from an undeclared workspace', delivery(event(msg, { team_id: 'T0OTHER' })), 'undeclared-workspace'],
    ['a message by a user of an undeclared workspace, in a shared channel', delivery(event({ ...msg, user_team: 'T0OTHER' })), 'undeclared-workspace'],
    ['a message to an undeclared app', delivery(event(msg, { api_app_id: 'A0FORGED' })), 'app-mismatch'],
    ['a card press from an undeclared workspace', delivery(press({ team: { id: 'T0OTHER' } }), 'interactions'), 'undeclared-workspace'],
    ['an app home opened in an undeclared workspace', delivery(event({ type: 'app_home_opened', user: 'U0JORDAN', tab: 'home' }, { team_id: 'T0OTHER' })), 'undeclared-workspace'],
    ['a join in an undeclared workspace', delivery(event({ type: 'member_joined_channel', user: 'U0JORDAN', channel: 'C0INCIDENT', team: 'T0OTHER' }, { team_id: 'T0OTHER' })), 'undeclared-workspace'],
    ['a top-level direct message from an undeclared workspace', delivery(event({ ...msg, channel: 'D0JORDAN', channel_type: 'im' }, { team_id: 'T0OTHER' })), 'undeclared-workspace'],
  ])('DENY: %s', async (_why, m, reason) => {
    const v = vend();
    expect(await v.decide(m)).toMatchObject({ disposition: 'refused', reason });
    expect(v.acted.filter((a) => a !== 'notice:ephemeral' && a !== 'notice:private-thread')).toEqual([]);
  });
});

describe('a-forged-slack-interaction-moves-no-task', () => {
  const raw = press();
  it('a press signed with the connector\'s secret, in a bound channel, by a linked member, moves its task', async () => {
    const v = vend();
    expect(await v.decide(delivery(raw, 'interactions'))).toEqual({ disposition: 'answered', action: 'card-press' });
    expect(v.acted).toEqual(['press']);
  });
  it.each<[string, unknown]>([
    ['signed with another secret', delivery(raw, 'interactions', { secret: 'forged' })],
    ['re-signed over a changed body', delivery(raw, 'interactions', { body: press({ actions: [{ action_id: `${SLACK_CARD_ACTION}-resolved`, value: JSON.stringify({ t: 'task-2', s: 'confirm-resolve', c: 'resolved' }) }] }) })],
    ['signed too long ago', delivery(raw, 'interactions', { ts: String(Number(TS) - 3600) })],
    ['pressed in a channel no conversation binds', delivery(press({ channel: { id: 'C0ELSEWHERE' }, container: { type: 'message', channel_id: 'C0ELSEWHERE', message_ts: '1800000000.000009' } }), 'interactions')],
  ])('DENY: a press %s moves nothing', async (_why, m) => {
    const v = vend();
    expect((await v.decide(m)).disposition).toBe('refused');
    expect(v.acted).not.toContain('press');
  });
  it('DENY: a press by an unlinked account moves nothing', async () => {
    const v = vend({ role: 'sender', state: 'unresolved' });
    expect((await v.decide(delivery(raw, 'interactions'))).disposition).not.toBe('answered');
    expect(v.acted).not.toContain('press');
  });
});

describe('a-group-dm-with-an-unlinked-member-opens-nothing', () => {
  const group = (user: string) => delivery(event({ type: 'message', channel_type: 'mpim', channel: 'C0GROUPDM', user, text: 'can we talk?', ts: '1800000000.000700' }));
  it.each<[string, ParticipantOutcome]>([
    ['from an unlinked member', { role: 'sender', state: 'unresolved' }],
    ['from a linked, cleared member', { role: 'sender', state: 'admitted', personArn: JORDAN }],
  ])('DENY: a group DM message %s opens and posts nothing', async (_why, person) => {
    const v = vend(person);
    expect(await v.decide(group('U0JORDAN'))).toEqual({ disposition: 'refused', reason: 'unresolved-conversation' });
    expect(v.acted).toEqual([]);
  });
});

describe('a-non-member-added-in-slack-never-receives-a-mirrored-message', () => {
  it('DENY: one who joins a bound channel and is not a linked member of its conversation is removed at once', async () => {
    const v = vend({ role: 'sender', state: 'unresolved' });
    expect(await v.decide(delivery(event({ type: 'member_joined_channel', user: 'U0STRANGER', channel: 'C0INCIDENT', team: 'T0STRATUM' })))).toEqual({ disposition: 'answered', action: 'joiner-removed' });
    expect(v.acted).toContain('notice:remove');
    expect(v.acted).not.toContain('post');
  });

  it('a join retried after its removal (the notice to the joiner was rate-limited) tells the joiner, and never loops on its own removal', async () => {
    const told: string[] = [];
    const deps = {
      now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
      person: async () => ({ role: 'sender', state: 'unresolved' }) as ParticipantOutcome,
      conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => true, extract: async () => null,
      claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined, postAsPerson: async () => 'x',
      // THE KICK ALREADY LANDED: the surface answers that the joiner is not in the channel.
      notice: async (_t: string, call: { op: string }) => { if (call.op === 'remove') throw new Error('not_in_channel'); told.push(call.op); },
      noticeText: (f: string) => `[${f}]`, mintLink: async () => null, pressTask: async () => ({ ok: false }),
    } as unknown as VendDeps;
    const out = await decideQueuedDelivery(delivery(event({ type: 'member_joined_channel', user: 'U0STRANGER', channel: 'C0INCIDENT', team: 'T0STRATUM' })), K, APP, deps);
    expect(out).toEqual({ disposition: 'answered', action: 'joiner-removed' });
    expect(told).toEqual(['private-thread']);
  });
});
