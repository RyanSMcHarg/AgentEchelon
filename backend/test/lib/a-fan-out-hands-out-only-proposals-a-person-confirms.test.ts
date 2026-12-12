/**
 * A FAN-OUT HANDS OUT ONLY PROPOSALS A PERSON CONFIRMS, AND EVERY ONE IS WALKED BACK TO ITS LEAF
 * (DESIGN-MULTI-AGENT-STRANDS-RUNTIME, "Handoffs out of a fan-out").
 *
 * What it proves: a leaf's proposal is recorded as an ordinary proposal carrying its leaf (`origin`) and offered as a card to
 * the one person the step names, on the orchestrating assistant's session, and performs no act; only that person's apply runs
 * the act, once, and the record and the audit line carry the proposal's audit id, the leaf, who decided and what the act
 * answered; another member and an expired proposal are refused, recorded, and send nothing; a kind that is not a declared op,
 * and a payload that breaks the draft rule, are refused and recorded, and never stored or posted.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { offerFanOutProposals, FAN_OUT_PROPOSAL_OPS } from '../../lambda/src/lib/fan-out-proposals';
import { proposalIdOf } from '../../lambda/src/lib/proposals';
import { tokenKey } from '../../lambda/src/lib/tokens';
import { applyProposal } from '../../lambda/src/proposals-api';
import { edgeContext } from '../helpers/edge-context';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

jest.mock('../../lambda/src/lib/auth', () => ({
  ...jest.requireActual('../../lambda/src/lib/auth'),
  callerHolderToken: () => 'standard',
  callerHolder: () => { const t = ('standard') as string | undefined; return { token: t, adminPlane: false, held: t ? [t] : [] }; },
}));

const APP = process.env.APP_INSTANCE_ARN || 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const CHANNEL = `${APP}/channel/incident-1`;
const BOT = `${APP}/bot/ops-assistant`;
const RILEY = 'riley';
const SAM = 'sam';
const RILEY_ARN = `${APP}/user/${RILEY}`;
const NOW = 1_800_000_000;
const FAN_OUT = 'corr-0001';
const LEAF = 'changes';

/** A token store in memory with the writes the offer and the apply make, a channel and a Lambda that record every call. */
function world(opts: { members?: string[]; act?: Record<string, unknown> } = {}) {
  const items = new Map<string, Record<string, any>>();
  const posted: any[] = [];
  const invoked: Array<{ fn: string; payload: any }> = [];
  const doc = {
    send: async (cmd: any) => {
      const name = cmd.constructor.name;
      if (name === 'PutCommand') {
        if (items.has(cmd.input.Item.pk)) throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
        items.set(cmd.input.Item.pk, { ...cmd.input.Item });
        return {};
      }
      if (name === 'GetCommand') {
        if (cmd.input.TableName === 'Context') return { Item: { conversationType: 'ops' } };
        return { Item: items.get(cmd.input.Key.pk) };
      }
      if (name === 'UpdateCommand' && String(cmd.input.ConditionExpression).includes(':applying')) {
        const item = items.get(cmd.input.Key.pk);
        const v = cmd.input.ExpressionAttributeValues;
        if (!item || item.decision !== 'applying' || item.personArn !== v[':p']) throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
        if (String(cmd.input.UpdateExpression).startsWith('REMOVE')) { delete item.consumedAt; delete item.decision; } else {
          item.decision = v[':d'];
          if (v[':r']) item.actResult = v[':r'];
        }
        return {};
      }
      if (name === 'UpdateCommand') {
        const item = items.get(cmd.input.Key.pk);
        const v = cmd.input.ExpressionAttributeValues;
        const names = cmd.input.ExpressionAttributeNames ?? {};
        const matches = Object.entries(names).filter(([k]) => k.startsWith('#m')).every(([k, field]) => item?.[field as string] === v[`:m${k.slice(2)}`]);
        if (!item || item.consumedAt !== undefined || !(item.expiresAt > v[':now']) || item.channelArn !== v[':channel'] || !matches) {
          throw Object.assign(new Error('cond'), { name: 'ConditionalCheckFailedException' });
        }
        item.consumedAt = v[':now'];
        for (const [k, field] of Object.entries(names)) if (k.startsWith('#x')) item[field as string] = v[`:x${k.slice(2)}`];
        return { Attributes: item };
      }
      throw new Error(`unexpected ${name}`);
    },
  };
  // The orchestrating assistant's session: the only thing the offer posts on.
  const assistantMessaging = { send: async (cmd: any) => { posted.push(cmd); return { MessageId: `m-${posted.length}` }; } };
  // The apply endpoint's own clients.
  const messaging = {
    send: async (cmd: any) => {
      if (cmd.constructor.name === 'DescribeChannelMembershipCommand') {
        if (cmd.input.ChimeBearer !== process.env.SERVICE_ADMIN_ARN || !(opts.members ?? [RILEY_ARN]).includes(cmd.input.MemberArn)) throw Object.assign(new Error('no'), { name: 'NotFoundException' });
        return { ChannelMembership: {} };
      }
      return { Tags: [{ Key: 'classification', Value: 'standard' }] };
    },
  };
  const lambda = {
    send: async (cmd: any) => {
      invoked.push({ fn: cmd.input.FunctionName, payload: JSON.parse(Buffer.from(cmd.input.Payload).toString()) });
      return { Payload: Buffer.from(JSON.stringify(opts.act ?? { ok: true, channelArn: `${APP}/channel/customer-messaging-1` })) };
    },
  };
  const applyDeps = { doc, messaging, lambda, tokensTable: 'Tokens', contextTable: 'Context', appInstanceArn: APP, invitationsFunction: 'Invitations', creatorOf: (c: string) => `Prefix-${c}-TypedCreator`, now: () => NOW * 1000 };
  return { items, posted, invoked, doc, assistantMessaging, applyDeps };
}

const event = (personId: string, body: unknown): APIGatewayProxyEvent => ({
  httpMethod: 'POST', path: '/proposals/apply', headers: {}, body: JSON.stringify(body),
  requestContext: { authorizer: edgeContext({ claims: { sub: `subject-of-${personId}`, token_use: 'id' }, personId }) },
}) as unknown as APIGatewayProxyEvent;

async function offer(w: ReturnType<typeof world>, proposals: Array<{ kind: string; payload: unknown }>, audit: Array<Record<string, unknown>> = []) {
  return offerFanOutProposals({
    fanOutId: FAN_OUT, leafKey: LEAF, channelArn: CHANNEL, classification: 'standard',
    assistantBotArn: BOT, addresseeArn: RILEY_ARN, proposals, conversationType: 'ops',
  }, {
    messaging: w.assistantMessaging, doc: w.doc, table: 'Tokens', now: () => NOW * 1000,
    cardText: async ({ template, values }) => `card:${template}:${values.draft ?? ''}`,
    audit: (line) => audit.push(line),
  });
}

describe('a fan-out leaf\'s proposal', () => {
  it('is offered as a card to the person the step names, carries its leaf, and performs no act', async () => {
    const w = world();
    const audit: Array<Record<string, unknown>> = [];
    const out = await offer(w, [{ kind: 'open_conversation', payload: { conversationType: 'customer-messaging', label: 'Customer update for the outage' } }], audit);
    expect(out.refused).toEqual([]);
    expect(out.offered).toHaveLength(1);
    const record = w.items.get(tokenKey('proposal', out.offered[0].handle))!;
    expect(record).toMatchObject({
      kind: 'proposal', op: 'open_conversation', personArn: RILEY_ARN, addressedAs: 'request:asker',
      origin: { fanOutId: FAN_OUT, leafKey: LEAF }, conversationType: 'customer-messaging', draft: 'Customer update for the outage',
    });
    expect(record.decision).toBeUndefined();
    // ONE CARD, privately, as the orchestrating assistant, worded by its template.
    expect(w.posted).toHaveLength(1);
    expect(w.posted[0].constructor.name).toBe('SendChannelMessageCommand');
    expect(w.posted[0].input).toMatchObject({ ChannelArn: CHANNEL, ChimeBearer: BOT, Target: [{ MemberArn: RILEY_ARN }] });
    expect(w.posted[0].input.Content).toBe(`card:${FAN_OUT_PROPOSAL_OPS.open_conversation}:Customer update for the outage`);
    expect(JSON.parse(w.posted[0].input.Metadata).proposal).toMatchObject({ id: out.offered[0].handle, op: 'open_conversation' });
    // NOTHING SENT ON ITS OWN: no act was asked for, and the audit names the proposal by its id, never its handle.
    expect(w.invoked).toEqual([]);
    expect(audit).toEqual([expect.objectContaining({ _auditEvent: 'fan_out_proposal_offered', fanOutId: FAN_OUT, leafKey: LEAF, proposalId: proposalIdOf(out.offered[0].handle) })]);
    expect(JSON.stringify(audit)).not.toContain(out.offered[0].handle);
  });

  it('walks leaf, proposal, who confirmed and what the act answered, once the addressee applies it', async () => {
    const w = world();
    const out = await offer(w, [{ kind: 'open_conversation', payload: { conversationType: 'customer-messaging' } }]);
    const handle = out.offered[0].handle;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const applied = await applyProposal(event(RILEY, { proposal: handle, decision: 'apply' }), w.applyDeps);
    const lines = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('proposal_decided')).map((l) => JSON.parse(l));
    log.mockRestore();
    expect(applied.statusCode).toBe(200);
    // The act ran once, through the classification's typed creator, for the person who confirmed.
    expect(w.invoked).toHaveLength(1);
    expect(w.invoked[0].payload.detail).toMatchObject({ conversationType: 'customer-messaging', confirmedBy: RILEY_ARN });
    // THE CHAIN, on the record and on the audit line: the leaf, the proposal's id, who decided, and what the act came to.
    const record = w.items.get(proposalIdOf(handle))!;
    expect(record).toMatchObject({ decision: 'applied', personArn: RILEY_ARN, origin: { fanOutId: FAN_OUT, leafKey: LEAF }, actResult: { op: 'open_conversation', channelArn: `${APP}/channel/customer-messaging-1` } });
    expect(lines).toEqual([expect.objectContaining({
      decision: 'applied', proposalId: proposalIdOf(handle), fanOutId: FAN_OUT, leafKey: LEAF, decidedBy: RILEY_ARN,
      actResult: { op: 'open_conversation', channelArn: `${APP}/channel/customer-messaging-1` },
    })]);
    // Once: a second apply is refused and asks for nothing.
    expect((await applyProposal(event(RILEY, { proposal: handle, decision: 'apply' }), w.applyDeps)).statusCode).toBe(409);
    expect(w.invoked).toHaveLength(1);
  });

  it('is refused for another member and once expired, recorded with its leaf, and sends nothing', async () => {
    const w = world({ members: [RILEY_ARN, `${APP}/user/${SAM}`] });
    const out = await offer(w, [{ kind: 'open_conversation', payload: { conversationType: 'customer-messaging' } }]);
    const handle = out.offered[0].handle;
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const other = await applyProposal(event(SAM, { proposal: handle, decision: 'apply' }), w.applyDeps);
    const late = await applyProposal(event(RILEY, { proposal: handle, decision: 'apply' }), { ...w.applyDeps, now: () => (NOW + 4 * 86_400) * 1000 });
    const refusals = log.mock.calls.map((c) => String(c[0])).filter((l) => l.includes('proposal_refused')).map((l) => JSON.parse(l));
    log.mockRestore();
    expect(other.statusCode).toBe(403);
    expect(late.statusCode).toBe(410);
    expect(refusals.map((r) => r.refusal)).toEqual(['not-addressee', 'expired']);
    for (const r of refusals) expect(r).toMatchObject({ proposalId: proposalIdOf(handle), fanOutId: FAN_OUT, leafKey: LEAF });
    expect(w.invoked).toEqual([]);
    expect(w.items.get(proposalIdOf(handle))!.decision).toBeUndefined();
  });

  it('of a kind that is not a declared op, or with a draft that carries a link, is refused, recorded, and never stored or posted', async () => {
    const w = world();
    const audit: Array<Record<string, unknown>> = [];
    const out = await offer(w, [
      { kind: 'pagerduty_resolve', payload: { incident: 'P123' } },
      { kind: 'send_nudge', payload: {} },
      { kind: 'open_conversation', payload: { conversationType: 'customer-messaging', label: 'See https://status.example.com' } },
      { kind: 'open_conversation', payload: { conversationType: 'not-a-declared-type' } },
    ], audit);
    expect(out.offered).toEqual([]);
    expect(out.refused).toEqual([
      { kind: 'pagerduty_resolve', reason: 'unknown-kind' },
      { kind: 'send_nudge', reason: 'unknown-kind' },
      { kind: 'open_conversation', reason: 'link' },
      { kind: 'open_conversation', reason: 'payload' },
    ]);
    expect(audit.map((a) => a._auditEvent)).toEqual(Array(4).fill('fan_out_proposal_refused'));
    for (const a of audit) expect(a).toMatchObject({ fanOutId: FAN_OUT, leafKey: LEAF });
    expect(w.items.size).toBe(0);
    expect(w.posted).toEqual([]);
    expect(w.invoked).toEqual([]);
  });

  it('is offered nothing without the card\'s words or a store, rather than a fixed sentence', async () => {
    const w = world();
    const wordless = await offerFanOutProposals({
      fanOutId: FAN_OUT, leafKey: LEAF, channelArn: CHANNEL, classification: 'standard', assistantBotArn: BOT, addresseeArn: RILEY_ARN,
      proposals: [{ kind: 'open_conversation', payload: { conversationType: 'customer-messaging' } }],
    }, { messaging: w.assistantMessaging, doc: w.doc, table: 'Tokens', cardText: async () => '', audit: () => undefined });
    const storeless = await offerFanOutProposals({
      fanOutId: FAN_OUT, leafKey: LEAF, channelArn: CHANNEL, classification: 'standard', assistantBotArn: BOT, addresseeArn: RILEY_ARN,
      proposals: [{ kind: 'open_conversation', payload: { conversationType: 'customer-messaging' } }],
    }, { messaging: w.assistantMessaging, cardText: async () => 'words', audit: () => undefined });
    expect(wordless.refused).toEqual([{ kind: 'open_conversation', reason: 'no-card-words' }]);
    expect(storeless.refused).toEqual([{ kind: 'open_conversation', reason: 'no-store' }]);
    expect(w.items.size).toBe(0);
    expect(w.posted).toEqual([]);
  });
});
