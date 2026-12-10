/**
 * A RELAYED TURN DECIDES NOTHING WITHOUT A STEP-UP (DESIGN-CONNECTOR-PERSON-MESSAGES section 7; SPEC-NOTIFICATION-BRIDGE FR14).
 *
 * The channel flow reads a relayed text or email reply as its attributed member's turn and hands it to the router with that member
 * as `CHIME.sender.arn`, so a decision the router reads from the message itself would pass on the sender's say-so. What this proves:
 *  - DENY: `/person` and the manual stages (`/arrived`, `/leaving`) on a relayed turn apply nothing until the route is stepped up,
 *    and the person is answered from a template with a single-use sign-in link bound to the decision;
 *  - DENY: the press decisions (a proposal's confirm, a resolve confirm, consent, a decider's task advance) are taken only through a
 *    signed-in person's own request, which no relayed turn makes;
 *  - the one-time code is crypto-random, kept only as a salted hash, burned after 3 wrong attempts, and steps up one route alone
 *    for the declared window; an email route never gets one;
 *  - a sign-in link is spent once, and only by its own person.
 */
// A deployment that carries email replies, texts and calls, as synth tells each of its functions (`RELAYED_TRANSPORTS`).
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
jest.mock('../../lambda/src/lib/message-analytics', () => ({ readMessageAnalytics: jest.fn(), writeMessageAnalytics: jest.fn(async () => undefined) }));
jest.mock('../../lambda/src/lib/sleep-mode', () => ({ touchActivity: jest.fn() }));

import * as fs from 'fs';
import * as path from 'path';
import {
  CODE_TTL_SECONDS, DECISIONS, MAX_CODE_ATTEMPTS, RELEASE_TTL_SECONDS, codePk, consumeStepUpLink, issueStepUpCode,
  memoryStepUpStore, mintStepUpLink, relayedDecisionAllowed, stepUpDeepLink, verifyStepUpCode, type StepUpRoute,
} from '../../lambda/src/lib/relayed-step-up';
import { relayedDecisionRefusal, setStepUpStoreForTest } from '../../lambda/src/lib/router/relayed-decisions';
import { routerSource } from '../helpers/router-source';

const read = (rel: string) => fs.readFileSync(path.join(__dirname, '..', '..', rel), 'utf8');
const flat = (s: string) => s.replace(/\s+/g, ' ');

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${APP}/channel/room-1`;
const OTHER_ROOM = `${APP}/channel/room-2`;
const TECH = `${APP}/user/tech-1`;
const OTHER = `${APP}/user/someone-else`;
const T0 = Date.UTC(2026, 10, 23, 12, 0, 0);
const sms: StepUpRoute = { via: 'sms', room: ROOM, member: TECH };

const relayedEvent = (via: 'sms' | 'email' | 'call' | undefined, text: string) => ({
  inputTranscript: encodeURIComponent(text),
  sessionState: { intent: { name: 'FallbackIntent' }, sessionAttributes: {} },
  requestAttributes: {
    'CHIME.channel.arn': ROOM,
    'CHIME.sender.arn': TECH,
    'AE.entry': 'channel-flow',
    ...(via ? { 'AE.relayed.via': via } : {}),
  },
});

const contentOf = (r: unknown): string => JSON.stringify(r);

describe('the router refuses a relayed decision that is not stepped up', () => {
  const router = flat(routerSource());
  afterEach(() => { setStepUpStoreForTest(undefined); });

  it('reads the flow entry attribute this test sends', () => {
    expect(router).toContain("const FLOW_ENTRY_ATTR = 'AE.entry'; const FLOW_ENTRY_VALUE = 'channel-flow';");
  });

  it('DENY: /person and the manual stages each ask the gate before anything is read or put', () => {
    const person = router.indexOf('if (channelArn && isPersonCommand(userMessage)) {');
    const personGate = router.indexOf("relayedDecisionRefusal(event, channelArn, 'person', personWords)");
    const asked = router.indexOf("handOffSync('aeTurnPerson', { channelArn, role, botArn })");
    expect(person).toBeGreaterThan(0);
    expect(personGate).toBeGreaterThan(person);
    expect(asked).toBeGreaterThan(personGate);
    const stage = router.indexOf('if (channelArn && manualStage) {');
    const stageGate = router.indexOf("relayedDecisionRefusal(event, channelArn, 'manual-stage', stageWords)");
    const sent = router.indexOf("await handOffSync('aeTurnStage', ");
    expect(stageGate).toBeGreaterThan(stage);
    expect(sent).toBeGreaterThan(stageGate);
  });

  it.each(['sms', 'email', 'call'] as const)('DENY: a %s-relayed decision with no step-up is refused, and the router writes nothing (the link is sent where the message came in)', async (via) => {
    const store = memoryStepUpStore();
    setStepUpStoreForTest(store);
    for (const decision of DECISIONS) {
      const out = await relayedDecisionRefusal(relayedEvent(via, '/arrived') as never, ROOM, decision, {}, T0);
      expect(contentOf(out)).toContain('Nothing was changed yet');
      expect(store.rows.size).toBe(0);
    }
  });

  it('DENY: no store, or a store that cannot answer, refuses the relayed decision, and says so without a link', async () => {
    setStepUpStoreForTest(undefined);
    expect(contentOf(await relayedDecisionRefusal(relayedEvent('sms', '/person') as never, ROOM, 'person', {}, T0))).toContain('sign in to the app and make this choice there');
    const broken = { ...memoryStepUpStore(), get: async () => { throw new Error('down'); }, put: async () => { throw new Error('down'); } };
    setStepUpStoreForTest(broken);
    expect(await relayedDecisionRefusal(relayedEvent('sms', '/person') as never, ROOM, 'person', {}, T0)).toBeDefined();
  });

  it('a typed turn, and a relayed one stepped up on its own route, pass through', async () => {
    const store = memoryStepUpStore();
    setStepUpStoreForTest(store);
    expect(await relayedDecisionRefusal(relayedEvent(undefined, '/arrived') as never, ROOM, 'manual-stage', {}, T0)).toBeUndefined();
    await verifyStepUpCode(store, sms, (await issueStepUpCode(store, sms, T0, { pending: '/arrived' }))!, T0);
    expect(await relayedDecisionRefusal(relayedEvent('sms', '/arrived') as never, ROOM, 'manual-stage', {}, T0 + 1000)).toBeUndefined();
    // DENY: the release is spent; the same decision posted again is refused.
    expect(await relayedDecisionRefusal(relayedEvent('sms', '/arrived') as never, ROOM, 'manual-stage', {}, T0 + 2000)).toBeDefined();
  });

  it('DENY: a turn the flow says was relayed by a transport this function does not carry is refused, never read as typed', async () => {
    const store = memoryStepUpStore();
    setStepUpStoreForTest(store);
    await verifyStepUpCode(store, sms, (await issueStepUpCode(store, sms, T0, { pending: '/arrived' }))!, T0);
    const carried = process.env.RELAYED_TRANSPORTS;
    process.env.RELAYED_TRANSPORTS = 'email:turn';
    try {
      for (const decision of DECISIONS) {
        expect(contentOf(await relayedDecisionRefusal(relayedEvent('sms', '/arrived') as never, ROOM, decision, {}, T0 + 1000))).toContain('Nothing was changed yet');
      }
      const unknown = { ...relayedEvent(undefined, '/person'), requestAttributes: { ...relayedEvent(undefined, '/person').requestAttributes, 'AE.relayed.via': 'fax' } };
      expect(await relayedDecisionRefusal(unknown as never, ROOM, 'person', {}, T0 + 1000)).toBeDefined();
    } finally {
      process.env.RELAYED_TRANSPORTS = carried;
    }
  });

  it('DENY: the relay attribute on an entry other than the flow\'s holds the decision to the step-up', async () => {
    setStepUpStoreForTest(memoryStepUpStore());
    const lex = relayedEvent('sms', '/person') as { requestAttributes: Record<string, string> };
    delete lex.requestAttributes['AE.entry'];
    expect(await relayedDecisionRefusal(lex as never, ROOM, 'person', {}, T0)).toBeDefined();
  });

  it('DENY: a member imitating the relay attribute on a Lex entry is not relayed, so the attribute stays the flow\'s alone', () => {
    expect(router).toContain('return isFlowEntry(event) ? relayViaOf(event.requestAttributes?.[BYPASS_RELAYED_VIA_ATTR]) : undefined;');
  });
});

describe('the press decisions are a signed-in person\'s own request, which no relayed turn makes', () => {
  it('DENY: a proposal confirm (request_call, request_person, meeting_offer, an approval, the release approval) needs the edge-verified person', () => {
    const src = flat(read('lambda/src/proposals-api.ts'));
    expect(src).toContain("if (!caller || caller.source !== 'edge') return refuse(401, 'UNAUTHENTICATED'");
    expect(src).not.toMatch(/relayed|AE\.relayed/);
  });

  it('DENY: a task advance a step\'s deciders take, and a resolve confirm, are a card press by the signed-in caller', () => {
    const src = flat(read('lambda/src/user-tasks-api.ts'));
    expect(src).toContain('async function advanceOnCard(event: APIGatewayProxyEvent, origin?: string): Promise<APIGatewayProxyResult> { const personId = await callerPersonId(event);');
    expect(src).not.toMatch(/AE\.relayed/);
    const tracking = flat(read('lambda/src/lib/task-tracking.ts'));
    expect(tracking).toContain("if (args.by === 'tool' && task.workflowRun?.decidedBy?.length) { return { ok: false, error: 'illegal_transition'");
  });

  it('DENY: every decision kind is named, so a new one is added to the gate and to this test together', () => {
    expect([...DECISIONS]).toEqual(['person', 'manual-stage', 'proposal-confirm', 'resolve-confirm', 'consent-on-behalf', 'task-advance']);
  });
});

describe('the one-time code', () => {
  it('is six crypto-random digits, kept only as a salted hash under its TTL', async () => {
    const store = memoryStepUpStore();
    const code = await issueStepUpCode(store, sms, T0);
    expect(code).toMatch(/^\d{6}$/);
    const row = store.rows.get(codePk(sms))!;
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.ttl).toBe(Math.floor(T0 / 1000) + CODE_TTL_SECONDS);
    expect(read('lambda/src/lib/relayed-step-up.ts')).toContain('randomInt(0, 1_000_000)');
  });

  it(`DENY: ${MAX_CODE_ATTEMPTS} wrong attempts burn it, and the right code after that steps nothing up`, async () => {
    const store = memoryStepUpStore();
    const code = (await issueStepUpCode(store, sms, T0, { digits: () => 123456 }))!;
    expect((await verifyStepUpCode(store, sms, '000000', T0)).outcome).toBe('wrong');
    expect((await verifyStepUpCode(store, sms, 'abc', T0)).outcome).toBe('wrong');
    expect((await verifyStepUpCode(store, sms, '111111', T0)).outcome).toBe('burned');
    expect((await verifyStepUpCode(store, sms, code, T0)).outcome).toBe('none');
    expect(await relayedDecisionAllowed(store, { ...sms, text: '/arrived' }, T0)).toBe(false);
  });

  it('a correct code returns the one decision it releases, and that decision is released once', async () => {
    const store = memoryStepUpStore();
    const code = (await issueStepUpCode(store, sms, T0, { pending: '/arrived' }))!;
    const out = await verifyStepUpCode(store, sms, code, T0);
    expect(out).toEqual({ outcome: 'stepped-up', pending: '/arrived' });
    expect(await relayedDecisionAllowed(store, { ...sms, text: '/leaving' }, T0 + 1000)).toBe(false);
    expect(await relayedDecisionAllowed(store, { ...sms, text: '/arrived' }, T0 + 1000)).toBe(true);
    expect(await relayedDecisionAllowed(store, { ...sms, text: '/arrived' }, T0 + 2000)).toBe(false);
    expect((await verifyStepUpCode(store, sms, code, T0)).outcome).toBe('none');
  });

  it('DENY: a release unspent past its life requires a new code', async () => {
    const store = memoryStepUpStore();
    await verifyStepUpCode(store, sms, (await issueStepUpCode(store, sms, T0, { pending: '/arrived' }))!, T0);
    expect(await relayedDecisionAllowed(store, { ...sms, text: '/arrived' }, T0 + (RELEASE_TTL_SECONDS + 1) * 1000)).toBe(false);
  });

  it('DENY: an expired code steps nothing up', async () => {
    const store = memoryStepUpStore();
    const code = (await issueStepUpCode(store, sms, T0))!;
    expect((await verifyStepUpCode(store, sms, code, T0 + (CODE_TTL_SECONDS + 1) * 1000)).outcome).toBe('none');
  });

  it('DENY: a step-up on one route carries to no other conversation, member or transport', async () => {
    const store = memoryStepUpStore();
    await verifyStepUpCode(store, sms, (await issueStepUpCode(store, sms, T0, { pending: '/arrived' }))!, T0);
    const d = { ...sms, text: '/arrived' };
    expect(await relayedDecisionAllowed(store, { ...d, room: OTHER_ROOM }, T0)).toBe(false);
    expect(await relayedDecisionAllowed(store, { ...d, member: OTHER }, T0)).toBe(false);
    expect(await relayedDecisionAllowed(store, { ...d, via: 'call' }, T0)).toBe(false);
    expect(await relayedDecisionAllowed(store, { ...d, via: 'email' }, T0)).toBe(false);
    expect(await relayedDecisionAllowed(store, d, T0)).toBe(true);
  });

  it('DENY: an email reply never gets a code, and is never stepped up by one', async () => {
    const store = memoryStepUpStore();
    const email: StepUpRoute = { ...sms, via: 'email' };
    expect(await issueStepUpCode(store, email, T0)).toBeUndefined();
    expect(store.rows.size).toBe(0);
    expect((await verifyStepUpCode(store, email, '123456', T0)).outcome).toBe('none');
    expect(await relayedDecisionAllowed(store, { ...email, text: '/person' }, T0)).toBe(false);
  });
});

describe('the sign-in link', () => {
  it('DENY: is single-use, and only for its own person; another person\'s attempt leaves it unspent', async () => {
    const store = memoryStepUpStore();
    const token = await mintStepUpLink(store, { room: ROOM, person: TECH, decision: 'manual-stage' }, T0);
    expect(await consumeStepUpLink(store, token, OTHER, T0)).toBeNull();
    expect(await consumeStepUpLink(store, token, TECH, T0)).toEqual({ room: ROOM, decision: 'manual-stage' });
    expect(store.rows.size).toBe(1);
    expect(await consumeStepUpLink(store, token, TECH, T0)).toBeNull();
  });

  it('DENY: an expired link, and a malformed token, are spent by nobody', async () => {
    const store = memoryStepUpStore();
    const token = await mintStepUpLink(store, { room: ROOM, person: TECH, decision: 'person' }, T0);
    expect(await consumeStepUpLink(store, token, TECH, T0 + 16 * 60_000)).toBeNull();
    expect(await consumeStepUpLink(store, 'x', TECH, T0)).toBeNull();
  });

  it('is the app origin carrying the token alone, naming no conversation, and nothing without an app origin', () => {
    const token = 'A'.repeat(43);
    expect(stepUpDeepLink('https://app.example.test/', token)).toBe(`https://app.example.test?stepUp=${token}`);
    expect(stepUpDeepLink('https://app.example.test', token)).not.toContain('room-1');
    expect(stepUpDeepLink('', token)).toBeUndefined();
    expect(stepUpDeepLink('https://app.example.test', 'short')).toBeUndefined();
  });

  it('DENY: a spent link releases nothing on the route it was minted for, so the decision is made in the app', async () => {
    const store = memoryStepUpStore();
    const token = await mintStepUpLink(store, { room: ROOM, person: TECH, decision: 'manual-stage', via: 'sms', pending: '/arrived' }, T0);
    expect(await consumeStepUpLink(store, token, TECH, T0)).toMatchObject({ room: ROOM, decision: 'manual-stage', pending: '/arrived', via: 'sms' });
    expect(await relayedDecisionAllowed(store, { ...sms, text: '/arrived' }, T0 + 1000)).toBe(false);
    const mail = await mintStepUpLink(store, { room: ROOM, person: TECH, decision: 'person', via: 'email', pending: '/person' }, T0);
    const spent = await consumeStepUpLink(store, mail, TECH, T0);
    expect(spent).toMatchObject({ room: ROOM, decision: 'person', pending: '/person', via: 'email' });
    expect(spent).not.toHaveProperty('until');
    expect(await relayedDecisionAllowed(store, { ...sms, via: 'email', text: '/person' }, T0 + 1000)).toBe(false);
  });
});
