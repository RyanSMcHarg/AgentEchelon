/**
 * A CARD THAT ENDED SAYS SO ON SLACK (dev, 2026-12-01: an incident's call offer ran out at its deadline, its Slack copy kept its
 * buttons, and the lead's later presses were refused with nothing said). A Slack card says when it ends, in the reader's own time,
 * and a press that takes nothing is answered privately, where the presser reads it: in the card's own thread, in the channel, or, for a
 * card in their own conversation with the app, in a private message. A press that was taken says nothing more: its card is rewritten.
 */
import { createHmac } from 'crypto';
import { decideQueuedDelivery, type VendDeps } from '../../lambda/src/lib/connectors/person-vend';
import { SLACK_CARD_ACTION, slackSurface } from '../../lambda/src/lib/client-surface/slack';
import { surfaceCallMisfit } from '../../lambda/src/lib/client-surface/surface';

const NOW = 1_800_000_000_000;
const TS = String(NOW / 1000);
const SECRET = 'signing-secret';
const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const CONNECTOR = { connectorId: 'slack-premium', classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] };
const CARD_TS = '1800000000.000100';

const press = (over: Record<string, unknown> = {}) => new URLSearchParams({ payload: JSON.stringify({
  type: 'block_actions', api_app_id: 'A0OPS', team: { id: 'T0STRATUM' }, user: { id: 'U0JORDAN', team_id: 'T0STRATUM' }, channel: { id: 'C0INCIDENT' },
  container: { type: 'message', message_ts: CARD_TS, channel_id: 'C0INCIDENT' },
  actions: [{ action_id: `${SLACK_CARD_ACTION}-start`, value: JSON.stringify({ t: 'task-1', s: 'offered', c: 'start' }) }], ...over,
}) }).toString();
const queued = (raw: string) => ({
  connectorId: 'slack-premium', kind: 'interactions', body: Buffer.from(raw).toString('base64'), timestamp: TS,
  signature: `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`, receivedAt: NOW,
});

function vend(answer: { ok: boolean; code?: string }, o: { refuseEphemeral?: boolean; unlinked?: boolean; member?: boolean } = {}) {
  const notices: Array<{ call: Record<string, unknown> }> = [];
  const deps: VendDeps = {
    now: () => NOW, paused: async () => false, signingSecret: async () => SECRET, underLimit: async () => true,
    person: async () => (o.unlinked ? { role: 'sender', state: 'unresolved' } : { role: 'sender', state: 'admitted', personArn: JORDAN }),
    conversationOf: async () => ({ room: ROOM, classification: 'premium' }), isMember: async () => o.member ?? true,
    extract: async () => null, claimGrant: async () => ({ state: 'new' }), recordPosted: async () => undefined,
    postAsPerson: async () => { throw new Error('a press posts nothing'); },
    notice: async (_teamId, call) => { notices.push({ call: call as never }); if (o.refuseEphemeral && (call as { op: string }).op === 'ephemeral') throw new Error('unbound-channel'); },
    noticeText: (form) => `[${form}]`, mintLink: async () => null,
    pressTask: async () => answer as never,
  };
  return { notices, decide: (m: unknown) => decideQueuedDelivery(m, CONNECTOR, APP, deps) };
}

describe('a press that takes nothing is answered', () => {
  it.each([
    ['a card that ended (its time ran out, or it was decided)', 'SETTLED', '[pressEnded]'],
    ['a card whose task moved on', 'STATE_MOVED', '[pressMoved]'],
    ['a card not theirs to decide', 'NOT_ASSIGNEE', '[pressRefused]'],
  ])('%s: the presser is told why, privately, and nothing else is changed', async (_why, code, text) => {
    const v = vend({ ok: false, code });
    expect(await v.decide(queued(press()))).toEqual({ disposition: 'refused', reason: 'press-refused' });
    expect(v.notices.map((n) => n.call)).toEqual([{ op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text, app: 'A0OPS' }]);
  });

  it("a card in the person's own conversation with the app, where no ephemeral lands: the answer comes as a private message", async () => {
    const v = vend({ ok: false, code: 'SETTLED' }, { refuseEphemeral: true });
    await v.decide(queued(press()));
    expect(v.notices.map((n) => n.call)).toEqual([
      { op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text: '[pressEnded]', app: 'A0OPS' },
      { op: 'private-thread', user: 'U0JORDAN', text: '[pressEnded]', app: 'A0OPS' },
    ]);
  });

  it('a card in a thread is answered in that thread, never at the channel\x27s top level', async () => {
    const v = vend({ ok: false, code: 'SETTLED' });
    await v.decide(queued(press({ container: { type: 'message', message_ts: CARD_TS, channel_id: 'C0INCIDENT', thread_ts: '1800000000.000050' } })));
    const call = v.notices[0].call;
    expect(call).toEqual({ op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text: '[pressEnded]', app: 'A0OPS', thread: '1800000000.000050' });
    expect(surfaceCallMisfit(slackSurface, call as never)).toBeUndefined();
    expect((slackSurface.request!(call as never) as { form: Record<string, unknown> }).form.thread_ts).toBe('1800000000.000050');
  });

  it.each<[string, { unlinked?: boolean; member?: boolean }, string, string]>([
    ['an unlinked presser', { unlinked: true }, 'unlinked', '[unlinked]'],
    ['a presser who is not a member', { member: false }, 'not-a-member', '[notMember]'],
  ])('%s is told why, privately, from the app that was pressed', async (_why, o, reason, text) => {
    const v = vend({ ok: false }, o);
    expect(await v.decide(queued(press()))).toEqual({ disposition: 'refused', reason });
    expect(v.notices.map((n) => n.call)).toEqual([expect.objectContaining({ op: 'ephemeral', channel: 'C0INCIDENT', user: 'U0JORDAN', text, app: 'A0OPS' })]);
  });

  it('a press that was taken says nothing more: its card is rewritten where it was pressed', async () => {
    const v = vend({ ok: true });
    expect(await v.decide(queued(press()))).toEqual({ disposition: 'answered', action: 'card-press' });
    expect(v.notices).toEqual([]);
  });
});

describe('a Slack card says when it ends', () => {
  const card = (until?: unknown) => ({ op: 'card' as const, channel: 'C0INCIDENT', card: { taskId: 'task-1', state: 'offered', title: '**Start a call** for this incident?', choices: [{ choice: 'start', label: 'start' }], ...(until !== undefined ? { until } : {}) } });

  it('in the reader\'s own time, with the UTC time for a client that cannot show it, and its title formatted', () => {
    const r = slackSurface.request!(card({ at: 1_800_000_600, label: 'Open until' }) as never) as unknown as { form: { blocks: string } };
    const blocks = JSON.parse(r.form.blocks);
    expect(blocks[0].text).toEqual({ type: 'mrkdwn', text: '*Start a call* for this incident?', verbatim: true });
    expect(blocks[1]).toEqual({ type: 'context', elements: [{ type: 'mrkdwn', text: 'Open until <!date^1800000600^{time}|08:10 UTC>', verbatim: true }] });
  });

  it.each([
    ['a time that is not whole seconds', { at: 1.5, label: 'Open until' }],
    ['a time past 2100', { at: 5_000_000_000, label: 'Open until' }],
    ['no words', { at: 1_800_000_600, label: '' }],
    ['not an object', 'soon'],
  ])('DENY: %s is refused before it reaches Slack', (_why, until) => {
    expect(surfaceCallMisfit(slackSurface, card(until) as never)).toBe('a card end of the wrong shape');
  });

  it('DENY: a title\'s markup stays escaped', () => {
    const r = slackSurface.request!({ ...card(), card: { ...card().card, title: '<!channel> **now**' } } as never) as unknown as { form: { blocks: string } };
    expect(JSON.parse(r.form.blocks)[0].text.text).toBe('&lt;!channel&gt; *now*');
  });
});
