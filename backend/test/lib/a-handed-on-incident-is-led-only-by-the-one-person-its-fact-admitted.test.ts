/**
 * A HANDED-ON INCIDENT IS LED ONLY BY THE ONE PERSON ITS FACT ADMITTED (ADR-069 decision 10; tenets D3, D12, D13).
 *
 * A confirmed `incident.assign`, `incident.escalate` or `incident.delegate` replaces the incident's lead with the one assignee the
 * receiver's record admitted alone, through the same rule the person a conversation opens for is admitted by, never through a
 * fact-sourced add. What this proves:
 *
 *  - the creator replaces the one holder of the role the conversation was opened for: the new lead is made a member, the holding
 *    moves in one conditional write that records the fact, the old lead loses the lead's moderation before the new lead gains it, and
 *    the old lead stays a member;
 *  - an old lead whom another held role makes a moderator keeps that moderation;
 *  - DENY: a conversation of another classification, archived or of another app instance changes nothing;
 *  - DENY: a person of another app instance, a bot, nobody (an unlinked assignee) or several people replace nobody;
 *  - DENY: a person not cleared for the classification, not in the type's membership source, or not one of the deployment's own
 *    people at a shared classification replaces nobody;
 *  - DENY: a replay never swaps the lead back: a fact published no later than the one the lead holds by replaces nobody, and the
 *    same fact delivered again changes nothing;
 *  - DENY: a forged or malformed fact is refused before anything is read, a request through anything but the router's alias is
 *    refused, and a continuation naming another vendor event than its run's does not match the run's key;
 *  - DENY: a replacement never grants moderation through a fact-sourced role: a fact role is never replaced, the declaration check
 *    still refuses moderation on a fact source, and the holding a replacement writes is never of origin `fact`;
 *  - the task service hands the open tasks the role works to the new lead once per vendor event, recorded with the fact, and leaves
 *    every other task, and the router hands them only to the person the conversation's row records that fact made the lead.
 */
jest.mock('@aws-sdk/client-dynamodb', () => ({ DynamoDBClient: jest.fn() }));
jest.mock('@aws-sdk/lib-dynamodb', () => ({
  DynamoDBDocumentClient: { from: () => ({ send: jest.fn() }) },
  QueryCommand: class { constructor(public input: any) {} },
  GetCommand: class { constructor(public input: any) {} },
  PutCommand: class { constructor(public input: any) {} },
  UpdateCommand: class { constructor(public input: any) {} },
  DeleteCommand: class { constructor(public input: any) {} },
  ScanCommand: class { constructor(public input: any) {} },
}));
jest.mock('@aws-sdk/client-chime-sdk-messaging', () => ({
  ChimeSDKMessagingClient: class { send = jest.fn(); },
  ListTagsForResourceCommand: class { constructor(public input: any) {} },
}));
jest.mock('../../lambda/src/lib/default-agents', () => ({ liveAssistantsForClassification: jest.fn(async () => []) }));

process.env.SERVICE_CLASSIFICATION = 'premium';

import { readFileSync } from 'fs';
import { join } from 'path';
import { replaceRoleHolder, isRoleReplaceRequest, type RoleReplacementDeps } from '../../lambda/src/lib/role-replacement';
import { replaceHolding } from '../../lambda/src/lib/participant-roles';
import { creatorAliasRefusal } from '../../lambda/src/lib/creator-callers';
import { eventWorkflowErrors } from '../../lambda/src/lib/event-workflow';
import { eventNaturalKey } from '../../lambda/src/lib/event-natural-key';
import { participantRoleDeclarationErrors } from '../../lib/config/participant-roles';
import { CONVERSATION_TYPES } from '../../lib/config/conversation-types';
import type { Task } from '../../lambda/src/lib/task-tracking';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const svc = require('../../lambda/src/task-service');

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const ROOM = `${APP}/channel/inc-1`;
const person = (id: string) => `${APP}/user/${id}`;
const FACT = { connector: 'pagerduty', eventId: 'evt-02', at: '2026-11-24T10:05:00.000Z' };
const ask = (over: Record<string, unknown> = {}) => ({ channelArn: ROOM, role: 'lead', person: person('bea'), fact: FACT, ...over });

/** The creator's collaborators, recording every write in order; the lead holds by creation unless a test says otherwise. */
function harness(over: Partial<RoleReplacementDeps> = {}, stored: Record<string, Record<string, unknown>> = { lead: { ana: { origin: 'event' } } }) {
  const writes: string[] = [];
  const holdings: unknown[] = [];
  const d: RoleReplacementDeps = {
    appInstanceArn: APP, classification: 'premium',
    closedCode: async () => undefined,
    typeOf: async () => 'ops',
    admits: async () => true,
    leadRefusal: async () => undefined,
    sourceAdmits: async () => true,
    storedHoldings: async () => stored,
    serviceAdmin: async () => person('svc-admin'),
    addMember: async ({ inviteeArn }) => { writes.push(`member:${inviteeArn.split('/').pop()}`); },
    setModerator: async ({ personArn, moderator }) => { writes.push(`${moderator ? 'moderator' : 'unmoderator'}:${personArn.split('/').pop()}`); },
    replaceHolding: async (_c, role, from, to, h) => { writes.push(`holding:${role}:${from ?? '-'}->${to}`); holdings.push(h); },
    ...over,
  };
  return { d, writes, holdings };
}

describe('the creator replaces the lead with the one person a confirmed fact admitted', () => {
  it('adds them, moves the holding in one write recording the fact, and moves the moderation from the old lead to the new', async () => {
    const h = harness();
    expect(await replaceRoleHolder(ask(), h.d)).toEqual({ outcome: 'added', added: 1, notAdmitted: 0 });
    expect(h.writes).toEqual(['member:bea', 'holding:lead:ana->bea', 'unmoderator:ana', 'moderator:bea']);
    expect(h.holdings).toEqual([{ origin: 'event', moderation: 'participantRole:lead', fact: FACT }]);
  });

  it('keeps the old lead a moderator where another role they hold confers it (the on-call)', async () => {
    const h = harness({}, { lead: { ana: { origin: 'event' } }, 'on-call:ops': { ana: { origin: 'group' } } });
    await replaceRoleHolder(ask(), h.d);
    expect(h.writes).toEqual(['member:bea', 'holding:lead:ana->bea', 'moderator:bea']);
  });

  it('never removes the old lead from the conversation: no write but the holding and the moderation names them', async () => {
    const h = harness();
    await replaceRoleHolder(ask(), h.d);
    expect(h.writes.filter((w) => w.endsWith(':ana'))).toEqual(['unmoderator:ana']);
  });

  it('a lead with no holder yet takes the role only while it holds nobody', async () => {
    const h = harness({}, {});
    expect((await replaceRoleHolder(ask(), h.d)).outcome).toBe('added');
    expect(h.writes).toEqual(['member:bea', 'holding:lead:-->bea', 'moderator:bea']);
  });
});

describe('DENY: nobody replaces the lead from outside the run\'s own conversation and classification', () => {
  it.each([
    ['another classification', { closedCode: async () => 'NOT_THIS_CLASSIFICATION' }, 'NOT_THIS_CLASSIFICATION'],
    ['an archived conversation', { closedCode: async () => 'CONVERSATION_ARCHIVED' }, 'CONVERSATION_ARCHIVED'],
    ['a conversation with no type', { typeOf: async () => undefined }, 'NO_SUCH_ROLE'],
  ])('%s changes nothing', async (_n, over, code) => {
    const h = harness(over as Partial<RoleReplacementDeps>);
    expect(await replaceRoleHolder(ask(), h.d)).toMatchObject({ outcome: 'refused', code });
    expect(h.writes).toEqual([]);
  });

  it('a conversation of another app instance is refused before anything is read', async () => {
    const read = jest.fn(async () => undefined);
    const h = harness({ closedCode: read });
    expect(await replaceRoleHolder(ask({ channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/other/channel/inc-1' }), h.d)).toMatchObject({ outcome: 'refused', code: 'INVALID_REQUEST' });
    expect(read).not.toHaveBeenCalled();
  });
});

describe('DENY: only one linked person of this instance, admitted as an opener is, replaces the lead', () => {
  it.each([
    ['a person of another app instance', 'arn:aws:chime:us-east-1:111122223333:app-instance/other/user/bea'],
    ['a bot', `${APP}/bot/ops`],
    ['nobody (the assignee has no linked account)', ''],
    ['several people', [person('bea'), person('cal')]],
  ])('%s replaces nobody', async (_n, who) => {
    const h = harness();
    expect(await replaceRoleHolder(ask({ person: who }), h.d)).toMatchObject({ outcome: 'refused', code: 'NOT_A_PERSON' });
    expect(h.writes).toEqual([]);
  });

  it.each([
    ['not cleared for the classification', { admits: async () => false }, undefined],
    ['outside the type\'s membership source', { sourceAdmits: async () => false }, 'NOT_IN_SOURCE'],
    ['from outside the deployment at a shared classification', { leadRefusal: async () => 'outside' }, 'NOT_A_LEAD_HERE'],
    ['whose clearance cannot be read', { admits: async () => { throw new Error('down'); } }, undefined],
  ])('a person %s replaces nobody', async (_n, over, code) => {
    const h = harness(over as Partial<RoleReplacementDeps>);
    const out = await replaceRoleHolder(ask(), h.d);
    expect(out).toMatchObject({ outcome: 'not-cleared', added: 0, notAdmitted: 1 });
    if (code) expect(out.code).toBe(code);
    expect(h.writes).toEqual([]);
  });
});

describe('DENY: a replay never swaps the lead twice', () => {
  const byFact = (id: string, at: string) => ({ lead: { cal: { origin: 'event', moderation: 'participantRole:lead', fact: { connector: 'pagerduty', eventId: id, at } } } });

  it('a fact published no later than the one the lead holds by replaces nobody', async () => {
    const later = byFact('evt-03', '2026-11-24T10:09:00.000Z');
    for (const at of ['2026-11-24T10:05:00.000Z', '2026-11-24T10:09:00.000Z']) {
      const h = harness({}, later);
      expect(await replaceRoleHolder(ask({ fact: { ...FACT, at } }), h.d)).toMatchObject({ outcome: 'refused', code: 'STALE_FACT' });
      expect(h.writes).toEqual([]);
    }
  });

  it('the same fact delivered again changes nothing and answers as the first did', async () => {
    const h = harness({}, { lead: { bea: { origin: 'event', fact: FACT } } });
    expect(await replaceRoleHolder(ask(), h.d)).toEqual({ outcome: 'added', added: 0, notAdmitted: 0 });
    expect(h.writes).toEqual([]);
  });

  it('a newer fact naming the lead already there is recorded, so an older fact delayed past it replaces nobody', async () => {
    // THE ROW AS A STORE: each holding write lands, and the next read sees it.
    const NEWER = { connector: 'pagerduty', eventId: 'evt-04', at: '2026-11-24T10:20:00.000Z' };
    const row: Record<string, Record<string, unknown>> = { lead: { bea: { origin: 'event', moderation: 'participantRole:lead', fact: { connector: 'pagerduty', eventId: 'evt-01', at: '2026-11-24T10:00:00.000Z' } } } };
    const written: string[] = [];
    const h = harness({
      storedHoldings: async () => JSON.parse(JSON.stringify(row)),
      replaceHolding: async (_c, role, from, to, held) => {
        written.push(`holding:${role}:${from ?? '-'}->${to}`);
        if (from && from !== to) delete row[role][from];
        row[role][to] = held as unknown as Record<string, unknown>;
      },
    });
    expect(await replaceRoleHolder(ask({ fact: NEWER }), h.d)).toEqual({ outcome: 'added', added: 0, notAdmitted: 0 });
    expect(written).toEqual(['holding:lead:bea->bea']);
    expect(row.lead.bea).toEqual({ origin: 'event', moderation: 'participantRole:lead', fact: NEWER });
    // evt-02 (10:05) was published before evt-04 and arrives after it: it names cal, and is refused as stale.
    expect(await replaceRoleHolder(ask({ person: person('cal') }), h.d)).toMatchObject({ outcome: 'refused', code: 'STALE_FACT' });
    expect(Object.keys(row.lead)).toEqual(['bea']);
  });

  it('a fact naming the lead already there, where the holding records no fact yet, becomes the fact it holds by', async () => {
    const h = harness({}, { lead: { bea: { origin: 'event' } } });
    expect(await replaceRoleHolder(ask(), h.d)).toEqual({ outcome: 'added', added: 0, notAdmitted: 0 });
    expect(h.writes).toEqual(['holding:lead:bea->bea']);
    expect(h.holdings).toEqual([{ origin: 'event', fact: FACT }]);
  });

  it('a concurrent change refuses this one rather than overwriting it', async () => {
    const h = harness({ replaceHolding: async () => { throw Object.assign(new Error('x'), { name: 'ConditionalCheckFailedException' }); } });
    expect(await replaceRoleHolder(ask(), h.d)).toMatchObject({ outcome: 'refused', code: 'HELD_ELSEWHERE' });
    expect(h.writes).toEqual(['member:bea']);
  });

  it('a row that already holds two leads is refused, never resolved by a guess', async () => {
    const h = harness({}, { lead: { ana: { origin: 'event' }, cal: { origin: 'event' } } });
    expect(await replaceRoleHolder(ask(), h.d)).toMatchObject({ outcome: 'refused', code: 'MORE_THAN_ONE_HOLDER' });
  });

  it('the run of a watched conversation is one per vendor event, so a replay is the run it started', () => {
    const run = (eventId?: string) => eventNaturalKey('event-received', ROOM, undefined, undefined, undefined, undefined, {
      rule: 'abcdef012345', window: 7, watch: { kind: 'pagerduty', key: 'PINC1' }, fact: { connector: 'pagerduty', record: 'PINC1', ...(eventId ? { eventId } : {}) },
    });
    expect(run('evt-02')).toBe(run('evt-02'));
    expect(run('evt-02')).not.toBe(run('evt-03'));
    // A RUN STARTED BEFORE ITS KEY NAMED THE VENDOR EVENT keeps the key it started with.
    expect(run()).toBe(eventNaturalKey('event-received', ROOM, undefined, undefined, undefined, undefined, { rule: 'abcdef012345', window: 7, watch: { kind: 'pagerduty', key: 'PINC1' } }));
  });
});

describe('DENY: a forged or malformed fact moves nothing', () => {
  it.each([
    ['no fact', { fact: undefined }],
    ['no vendor event', { fact: { ...FACT, eventId: '' } }],
    ['no time', { fact: { ...FACT, at: 'yesterday' } }],
    ['a connector id outside its shape', { fact: { ...FACT, connector: 'Pager Duty' } }],
    ['a role outside its shape', { role: 'Lead!' }],
  ])('%s is refused before anything is read', async (_n, over) => {
    const read = jest.fn(async () => undefined);
    const h = harness({ closedCode: read });
    expect(await replaceRoleHolder(ask(over), h.d)).toMatchObject({ outcome: 'refused', code: 'INVALID_REQUEST' });
    expect(read).not.toHaveBeenCalled();
    expect(h.writes).toEqual([]);
  });

  it('a replacement is served through the router\'s alias alone, and that alias serves nothing else', () => {
    expect(isRoleReplaceRequest({ aeRoleReplace: ask() })).toBe(true);
    expect(creatorAliasRefusal(true, 'arn:aws:lambda:us-east-1:111122223333:function:creator')).toBe('NOT_THE_ROUTER');
    expect(creatorAliasRefusal(true, 'arn:aws:lambda:us-east-1:111122223333:function:creator:role-add')).toBeUndefined();
    const creator = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'typed-conversation-from-event.ts'), 'utf8');
    expect(creator).toMatch(/creatorAliasRefusal\(isRoleAddRequest\(event\) \|\| isRoleReplaceRequest\(event\) \|\|/);
  });

  it('the router asks only with the vendor event and time a confirmed fact\'s record gave, read at a connector\'s own key', () => {
    const watch = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'watch-events.ts'), 'utf8');
    expect(watch).toMatch(/\? \{ fact: \{ connector: confirmed\.connector, record: confirmed\.record\.recordId, eventId: confirmed\.eventId, at: confirmed\.at \} \} : \{\}/);
    const runs = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-runs.ts'), 'utf8');
    expect(runs).toMatch(/if \(def\.replaces\) \{\n\s+if \(ctx\.event !== 'event-received' \|\| def\.person !== 'event:person'\) return 'failed';\n\s+if \(!person\) return 'no-holder';/);
  });
});

describe('DENY: a replacement never grants moderation through a fact-sourced role', () => {
  it('a role a fact fills is never replaced', async () => {
    const h = harness();
    expect(await replaceRoleHolder(ask({ role: 'responder' }), h.d)).toMatchObject({ outcome: 'refused', code: 'NOT_A_REPLACEABLE_ROLE' });
    expect(await replaceRoleHolder(ask({ role: 'on-call:ops' }), h.d)).toMatchObject({ outcome: 'refused', code: 'NOT_A_REPLACEABLE_ROLE' });
    expect(h.writes).toEqual([]);
  });

  it('the declaration check still refuses moderation on a fact source', () => {
    const ops = CONVERSATION_TYPES.ops as any;
    const bad = { ...CONVERSATION_TYPES, ops: { ...ops, participants: { ...ops.participants, participantRoles: { ...ops.participants.participantRoles, responder: { from: [{ fact: true }], confers: { moderator: true } } } } } };
    expect(participantRoleDeclarationErrors(bad as never).join('\n')).toMatch(/confers moderator, which a fact source never fills/);
  });

  it('the holding a replacement writes is the opener\'s kind, never a fact\'s', async () => {
    const h = harness();
    await replaceRoleHolder(ask(), h.d);
    expect((h.holdings[0] as { origin: string }).origin).toBe('event');
  });
});

describe('the role\'s holding moves in one conditional write', () => {
  it('removes the old holder and writes the new together, only while the role holds exactly the old holder', async () => {
    const sent: any[] = [];
    await replaceHolding({ send: async (c: any) => { sent.push(c.input); } }, 'ctx', ROOM, 'lead', 'ana', 'bea', { origin: 'event', fact: FACT } as never);
    const swap = sent[2];
    expect(swap.UpdateExpression).toBe('REMOVE #pr.#r.#from SET #pr.#r.#to = :h');
    expect(swap.ConditionExpression).toBe('attribute_exists(#pr.#r.#from) AND size(#pr.#r) = :one');
    expect(swap.ExpressionAttributeNames).toMatchObject({ '#r': 'lead', '#from': 'ana', '#to': 'bea' });
  });

  it('with no holder, writes only while the role holds nobody', async () => {
    const sent: any[] = [];
    await replaceHolding({ send: async (c: any) => { sent.push(c.input); } }, 'ctx', ROOM, 'lead', undefined, 'bea', { origin: 'event', fact: FACT } as never);
    expect(sent[2].ConditionExpression).toBe('size(#pr.#r) = :none');
  });
});

describe('the add step\'s replacement is declared only as decision 10 allows', () => {
  const wf = (add: unknown, on = 'event-received') => ({ on, types: ['ops'], initial: 'a', states: { a: { add, onSuccess: 'done', onFailure: 'done' }, done: { disposition: 'success' } } });
  it('takes the one person a confirmed fact admitted', () => {
    expect(eventWorkflowErrors('w', wf({ role: 'lead', person: 'event:person', replaces: true }) as never)).toEqual([]);
  });
  it.each([
    ['no person', { role: 'lead', replaces: true }],
    ['the several assignees', { role: 'lead', person: 'event:assignees', replaces: true }],
    ['a call', { role: 'lead', person: 'event:person', replaces: true, during: 'meeting' }],
    ['a value other than true', { role: 'lead', person: 'event:person', replaces: 'yes' }],
  ])('DENY: %s is refused', (_n, add) => {
    expect(eventWorkflowErrors('w', wf(add) as never).join('\n')).toMatch(/replaces/);
  });
});

describe('the task service hands the tasks the replaced role works to the new holder, once per vendor event', () => {
  const task = (id: string, over: Record<string, unknown> = {}): Task => ({
    taskId: id, channelArn: ROOM, status: 'in_progress', taskType: 'incident_ownership', taskState: 'open', stateHistory: [], assigneeId: 'ana', assigneeType: 'user',
    workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'lead-task', event: 'conversation-opened', botArn: 'bot', heldBy: 'lead' },
    ...over,
  } as unknown as Task);
  function svcHarness(tasks: Task[], handOk = true) {
    const claims = new Set<string>();
    const handed: Array<{ taskId: string; to: string; fact: unknown }> = [];
    const released: string[] = [];
    const deps = {
      refuses: async () => false,
      open: async () => tasks,
      claim: async (i: { runKey: string; step: string }) => {
        const k = `${i.runKey}#${i.step}`;
        if (claims.has(k)) return { claimed: false, reason: 'already_claimed' };
        claims.add(k);
        return { claimed: true, holder: 'h-1' };
      },
      release: async (i: { runKey: string; step: string }) => { released.push(i.runKey); claims.delete(`${i.runKey}#${i.step}`); return true; },
      hand: async (taskId: string, _c: string, to: { id: string }, byFact: unknown) => { if (handOk) handed.push({ taskId, to: to.id, fact: byFact }); return handOk; },
    };
    return { deps, handed, released };
  }
  const input = (over: Record<string, unknown> = {}) => ({ channelArn: ROOM, role: 'lead', personId: 'bea', detailType: 'pagerduty.incident.assign', connector: 'pagerduty', eventId: 'evt-02', ...over });

  it('hands the open task the role works, recorded with the fact', async () => {
    const h = svcHarness([task('owner-1')]);
    expect(await svc.handRoleTasks(input(), h.deps)).toEqual({ handed: ['owner-1'] });
    expect(h.handed).toEqual([{ taskId: 'owner-1', to: 'bea', fact: { fact: { connector: 'pagerduty', eventId: 'evt-02', detailType: 'pagerduty.incident.assign' } } }]);
  });

  it('DENY: the same vendor event hands a task at most once', async () => {
    const h = svcHarness([task('owner-1')]);
    await svc.handRoleTasks(input(), h.deps);
    expect(await svc.handRoleTasks(input(), h.deps)).toEqual({ handed: [] });
    expect(h.handed).toHaveLength(1);
  });

  it('DENY: a task another role works, an assistant works, the new lead already works, or one already settled is left alone', async () => {
    const h = svcHarness([
      task('runbook-1', { workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'look', event: 'conversation-opened', botArn: 'bot', heldBy: 'on-call:ops' } }),
      task('asked-1', { assigneeType: 'assistant', assigneeId: 'ops-bot' }),
      task('mine-1', { assigneeId: 'bea' }),
      task('done-1', { taskState: 'resolved' }),
      task('none-1', { workflowRun: { runKey: 'run-1', workflow: 'ops-room', step: 'x', event: 'conversation-opened', botArn: 'bot' } }),
    ]);
    expect(await svc.handRoleTasks(input(), h.deps)).toEqual({ handed: [] });
  });

  it('a hand-over that failed gives its claim back, so the router asks again and it is handed once', async () => {
    const tasks = [task('owner-1')];
    const failing = svcHarness(tasks, false);
    expect(await svc.handRoleTasks(input(), failing.deps)).toEqual({ failed: true });
    expect(failing.released).toEqual(['fact-hand#owner-1']);
  });

  it.each([
    ['no role', { role: '' }], ['no person', { personId: '' }], ['a person id outside its shape', { personId: 'a/b' }],
    ['no fact type', { detailType: 'resolve' }], ['no connector', { connector: '' }], ['no vendor event', { eventId: '' }],
  ])('DENY: %s hands nothing', async (_n, over) => {
    const h = svcHarness([task('owner-1')]);
    expect(await svc.handRoleTasks(input(over), h.deps)).toEqual({ failed: true });
    expect(h.handed).toEqual([]);
  });

  it('DENY: a conversation this service does not serve hands nothing', async () => {
    const h = svcHarness([task('owner-1')]);
    expect(await svc.handRoleTasks(input(), { ...h.deps, refuses: async () => true })).toEqual({ failed: true });
  });

  it('the router hands them only to the person the row records that vendor event made the holder, before the run goes on', () => {
    const runs = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-runs.ts'), 'utf8');
    expect(runs).toMatch(/filter\(\(\[, h\]\) => h\?\.fact\?\.connector === args\.connector && h\?\.fact\?\.eventId === args\.eventId\)/);
    const engine = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-engine.ts'), 'utf8');
    const at = engine.indexOf('await handReplacedRoleTasks(');
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(engine.indexOf('const moving = opts.moveTo'));
    expect(engine).toMatch(/\.\.\.\(worker\.type === 'user' && taskRole\(def\.by\) \? \{ heldBy: taskRole\(def\.by\) \} : \{\}\)/);
  });
});
