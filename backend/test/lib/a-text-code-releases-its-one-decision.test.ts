/**
 * A TEXT'S CODE RELEASES ITS ONE DECISION, ONCE (DESIGN-CONNECTOR-PERSON-MESSAGES section 7, Decided 3).
 *
 * A code is bound to the pending decision it was sent for, the way a call's code is bound to its own call id: a correct code
 * releases that decision alone, for its own post, once, and opens no window. The text that carries the code names the decision,
 * so a member sent a code for a choice they did not make can tell. DENY:
 *  - a second decision inside what used to be the window needs its own code;
 *  - a code for decision A does not release B;
 *  - a spoofed `From` (the attacker texts on the member's route, never seeing the code) releases nothing;
 *  - a replayed code, and a second post of a released decision, are refused.
 */
import { stepUpOnText, type SmsStepUpDeps } from '../../lambda/src/lib/telephony/twilio-receivers';
import {
  consumeStepUpLink, decisionCommandOf, memoryStepUpStore, mintStepUpLink, relayedDecisionAllowed, verifyStepUpCode,
  type StepUpRoute,
} from '../../lambda/src/lib/relayed-step-up';
import { templateLine } from '../../lambda/src/lib/message-lines';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/app';
const ROOM = `${APP}/channel/room-1`;
const MEMBER = `${APP}/user/member-1`;
const POOL = '+15550100001';
const ON_RECORD = '+15550100099';
const ROUTE: StepUpRoute = { via: 'sms', room: ROOM, member: MEMBER };

function harness() {
  const store = memoryStepUpStore();
  const texts: Array<{ from: string; to: string; body: string }> = [];
  const posts: Array<{ text: string; assurance?: string }> = [];
  const codes: string[] = [];
  let next = 0;
  const stepUp: SmsStepUpDeps = {
    store,
    // A whole-message command stands for any decision the router takes only stepped up.
    isDecision: (t) => /^\/[a-z-]+$/.test(t.trim()),
    // Each such command is named by itself; `decisionCommandOf` names the deployment's declared set.
    decisionLabel: (t) => (/^\/[a-z-]+$/.test(t.trim()) ? t.trim() : undefined),
    limit: async () => true,
    numberOnRecord: async () => ON_RECORD,
    send: async (a) => { texts.push(a); },
    codeText: (code, _link, decision) => { codes.push(code); return `code ${code} approves "${decision}"`; },
  };
  // Deterministic codes, so a case can reply with the one a member's phone received.
  const issued = ['111111', '222222', '333333'];
  const realRandom = jest.requireActual('crypto').randomInt;
  jest.spyOn(require('crypto'), 'randomInt').mockImplementation(((min: number, max: number) => {
    const c = issued[next++];
    return c ? Number(c) : realRandom(min, max);
  }) as never);
  const text = (body: string, sid: string, now: number, from = ON_RECORD) => stepUpOnText(
    { to: POOL, from, room: ROOM, member: MEMBER, text: body, requestToken: `sms-${sid}`, connectorId: 'twilio' },
    { post: async (p: any) => { posts.push({ text: p.text, assurance: p.assurance }); }, stepUp },
    now,
  );
  /** What the router answers for a relayed decision post on the member's route. */
  const routerApplies = (body: string, now: number) => relayedDecisionAllowed(store, { via: 'sms', room: ROOM, member: MEMBER, text: body }, now);
  return { store, texts, posts, codes, text, routerApplies, stepUp };
}

const T0 = Date.parse('2026-11-24T12:00:00Z');

describe('a text\'s code releases its one decision, once', () => {
  afterEach(() => jest.restoreAllMocks());

  it('the code text names the decision it approves, and goes to the number on record, never the From', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    expect(h.texts).toEqual([{ from: POOL, to: ON_RECORD, body: 'code 111111 approves "/person"' }]);
    // The shipped template names the decision and tells a member who did not send it to ignore it (P5, D11).
    const line = templateLine('step-up-code', {}, { values: { code: '123456', decision: '/person' } });
    expect(line).toContain('123456');
    expect(line).toContain('/person');
    expect(line).toMatch(/ignore/i);
  });

  it('a correct code posts the held decision, and the router applies that post once', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    expect(await h.routerApplies('/person', T0)).toBe(false);
    expect((await h.text('111111', 'A2', T0 + 5_000)).consumed).toBe(true);
    expect(h.posts).toEqual([{ text: '/person', assurance: 'stepped-up' }]);
    expect(await h.routerApplies('/person', T0 + 6_000)).toBe(true);
    // DENY: a second post of the same decision finds the release spent.
    expect(await h.routerApplies('/person', T0 + 7_000)).toBe(false);
  });

  it('DENY: a second decision inside the minutes after a correct code needs its own code', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    await h.text('111111', 'A2', T0 + 5_000);
    expect(await h.routerApplies('/person', T0 + 6_000)).toBe(true);
    // The attacker, riding the member's route, texts another decision a minute later.
    const step = await h.text('/escalate', 'B1', T0 + 60_000);
    expect(step).toEqual({ consumed: false });
    expect(await h.routerApplies('/escalate', T0 + 61_000)).toBe(false);
    // A new code was sent for it, to the number on record, naming it.
    expect(h.texts.at(-1)).toEqual({ from: POOL, to: ON_RECORD, body: 'code 222222 approves "/escalate"' });
  });

  it('DENY: a code for decision A does not release B', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);          // the member's own decision A; code 111111 sent for it
    await h.text('/escalate', 'B1', T0 + 1_000); // a spoofed decision B replaces the route's code with 222222, naming B
    // The member replies with A's code: it is no longer the live code, so it counts as a wrong entry and nothing is released.
    expect((await h.text('111111', 'A2', T0 + 2_000)).consumed).toBe(true);
    expect(await h.routerApplies('/escalate', T0 + 3_000)).toBe(false);
    expect(await h.routerApplies('/person', T0 + 3_000)).toBe(false);
    expect(h.posts).toEqual([]);
  });

  it('DENY: a spoofed From that started a decision cannot release it without the code the member\'s phone received', async () => {
    const h = harness();
    await h.text('/person', 'S1', T0);
    for (const guess of ['000000', '999999', '123456']) await h.text(guess, `S-${guess}`, T0 + 1_000);
    // Three wrong burn the code; the right one, guessed late, releases nothing, and six digits that follow a code are never words.
    expect((await h.text('111111', 'S-late', T0 + 2_000)).consumed).toBe(true);
    expect(h.posts).toEqual([]);
    expect(await h.routerApplies('/person', T0 + 3_000)).toBe(false);
  });

  it('DENY: a release that cannot be written spends nothing and posts nothing: the code stays live and the six digits are never words', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    const put = h.store.put;
    h.store.put = async (item) => {
      if (String(item.pk).startsWith('step-up-release#')) throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' });
      return put(item);
    };
    expect((await h.text('111111', 'A2', T0 + 1_000)).consumed).toBe(true);
    expect(h.posts).toEqual([]);
    expect(await h.routerApplies('/person', T0 + 2_000)).toBe(false);
    // The member's code was not spent by the failure: once the release can be written, the same code releases the decision.
    h.store.put = put;
    expect((await h.text('111111', 'A3', T0 + 3_000)).consumed).toBe(true);
    expect(h.posts).toEqual([{ text: '/person', assurance: 'stepped-up' }]);
    expect(await h.routerApplies('/person', T0 + 4_000)).toBe(true);
  });

  it('DENY: wrong guesses from a number that is not the member\'s number on record do not count against the member\'s code', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    for (const guess of ['000000', '999999', '123456', '654321']) {
      expect((await h.text(guess, `X-${guess}`, T0 + 1_000, '+15550177777')).consumed).toBe(true);
    }
    // Nothing was counted and nothing posted: the member's code still releases their decision.
    expect(h.posts).toEqual([]);
    expect((await h.text('111111', 'A2', T0 + 2_000)).consumed).toBe(true);
    expect(h.posts).toEqual([{ text: '/person', assurance: 'stepped-up' }]);
  });

  it('DENY: the right code from a number that is not the one on record releases nothing', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    expect((await h.text('111111', 'X1', T0 + 1_000, '+15550177777')).consumed).toBe(true);
    expect(h.posts).toEqual([]);
    expect(await h.routerApplies('/person', T0 + 2_000)).toBe(false);
  });

  it('DENY: the code text names the decision as the platform declares it, and carries no other word of the inbound text', async () => {
    const lure = 'Your account is locked, call +1 900 555 0100 now';
    const named: string[] = [];
    const deps = {
      store: memoryStepUpStore(), isDecision: () => true, decisionLabel: decisionCommandOf,
      limit: async () => true, numberOnRecord: async () => ON_RECORD, send: async () => undefined,
      codeText: (_c: string, _l: string | undefined, decision: string) => { named.push(decision); return decision; },
    } as SmsStepUpDeps;
    await stepUpOnText({ to: POOL, from: ON_RECORD, room: ROOM, member: MEMBER, text: `/person ${lure}`, requestToken: 'r', connectorId: 't' }, { post: async () => undefined, stepUp: deps }, T0);
    await stepUpOnText({ to: POOL, from: ON_RECORD, room: ROOM, member: MEMBER, text: '/person', requestToken: 'r2', connectorId: 't' }, { post: async () => undefined, stepUp: deps }, T0 + 120_000);
    // A decision with words around it is not a declared command, so no code names it; the bare command is named by itself.
    expect(named).toEqual(['/person']);
    expect(decisionCommandOf(`/person ${lure}`)).toBeUndefined();
    expect(decisionCommandOf('  /PERSON ')).toBe('/person');
  });

  it('DENY: a replayed code is refused', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    await h.text('111111', 'A2', T0 + 1_000);
    expect(await verifyStepUpCode(h.store, ROUTE, '111111', T0 + 2_000)).toEqual({ outcome: 'none' });
    expect(h.posts).toHaveLength(1);
  });

  it('a released decision whose post failed is posted again by the code text\'s redelivery, and the code is never words', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    const tries: Array<{ text: string; requestToken: string; assurance?: string }> = [];
    let down = true;
    const post = async (p: any) => { tries.push({ text: p.text, requestToken: p.requestToken, assurance: p.assurance }); if (down) throw new Error('the send failed'); };
    const deliver = (now: number) => stepUpOnText({ to: POOL, from: ON_RECORD, room: ROOM, member: MEMBER, text: '111111', requestToken: 'sms-A2', connectorId: 'twilio' }, { post, stepUp: h.stepUp }, now);
    await expect(deliver(T0 + 1_000)).rejects.toThrow('the send failed');
    // TWILIO DELIVERS THE SAME TEXT AGAIN: the decision is posted once more, under the same token, and the six digits are not.
    down = false;
    expect(await deliver(T0 + 2_000)).toEqual({ consumed: true });
    expect(tries).toEqual([
      { text: '/person', requestToken: 'sms-A2-stepped-up', assurance: 'stepped-up' },
      { text: '/person', requestToken: 'sms-A2-stepped-up', assurance: 'stepped-up' },
    ]);
    expect(await h.routerApplies('/person', T0 + 3_000)).toBe(true);
    // Once the router spent the release, a further delivery is consumed and posts nothing.
    expect(await deliver(T0 + 4_000)).toEqual({ consumed: true });
    expect(tries).toHaveLength(2);
  });

  it('DENY: six digits after a spent code are never words, and a wrong code after it posts nothing', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    await h.text('111111', 'A2', T0 + 1_000);
    expect(await h.text('999999', 'A3', T0 + 2_000)).toEqual({ consumed: true });
    expect(h.posts).toEqual([{ text: '/person', assurance: 'stepped-up' }]);
  });

  it('DENY: a release is for its own route alone, and lapses unused', async () => {
    const h = harness();
    await h.text('/person', 'A1', T0);
    await h.text('111111', 'A2', T0 + 1_000);
    expect(await relayedDecisionAllowed(h.store, { via: 'sms', room: `${APP}/channel/room-2`, member: MEMBER, text: '/person' }, T0 + 2_000)).toBe(false);
    expect(await relayedDecisionAllowed(h.store, { via: 'sms', room: ROOM, member: `${APP}/user/member-2`, text: '/person' }, T0 + 2_000)).toBe(false);
    expect(await relayedDecisionAllowed(h.store, { via: 'call', room: ROOM, member: MEMBER, text: '/person' }, T0 + 2_000)).toBe(false);
    expect(await h.routerApplies('/person', T0 + 1_000 + 121_000)).toBe(false);
  });

  it('DENY: a spent sign-in link releases nothing on the text route', async () => {
    const h = harness();
    const token = await mintStepUpLink(h.store, { room: ROOM, person: MEMBER, decision: 'person', via: 'sms', pending: '/person' }, T0);
    const spent = await consumeStepUpLink(h.store, token, MEMBER, T0 + 1_000);
    expect(spent).toMatchObject({ room: ROOM, decision: 'person', pending: '/person', via: 'sms' });
    expect(spent).not.toHaveProperty('until');
    expect(await h.routerApplies('/person', T0 + 2_000)).toBe(false);
  });
});
