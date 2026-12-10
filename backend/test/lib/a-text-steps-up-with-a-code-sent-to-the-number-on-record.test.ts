/**
 * A TEXT STEPS UP WITH A CODE SENT TO THE NUMBER ON RECORD (DESIGN-CONNECTOR-PERSON-MESSAGES section 7; SPEC-TELEPHONY).
 *
 * The `sms` receiver posts a routed text as the member's words. Where the text is a decision (a whole-message command, never a
 * phrase) and its route is not stepped up, the router refuses it and the receiver sends a one-time code OUTBOUND to the member's
 * number on record, never to the inbound From. A code the person texts back is checked and never posted; a correct one steps the
 * route up and posts the decision it released, marked `stepped-up`, and later texts in the window are marked too.
 */
// A deployment that carries email replies, texts and calls, as synth tells each of its functions (`RELAYED_TRANSPORTS`).
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
import { receiveSms, type SmsReceiverDeps, type SmsStepUpDeps } from '../../lambda/src/lib/telephony/twilio-receivers';
import { numberHash } from '../../lambda/src/lib/telephony/telephony-keys';
import { codePk, decisionCommandOf, memoryStepUpStore, relayedDecisionAllowed } from '../../lambda/src/lib/relayed-step-up';
import { isPersonCommand, manualStageCommand } from '../../lambda/src/lib/stop-target';
import { relayedMetadata } from '../../lambda/src/lib/relayed-message';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, whose visit declares the `/arrived` stage a text may carry.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const CLS = 'basic';
const POOL = ['+15550001111'];
const SALT = 'salt-1';
const ON_RECORD = '+15551234567';
const ROOM = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst/channel/visit-1';
const TECH = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst/user/tech-1';
const HASH = numberHash(SALT, ON_RECORD);

const params = (p: Record<string, string>) => new Map(Object.entries(p).map(([k, v]) => [k, [v]]));
let sid = 0;
const text = (body: string, from = ON_RECORD) => ({
  connectorId: 'twilio-1', kind: 'sms' as const,
  params: params({ To: POOL[0], From: from, MessageSid: 'SM' + String(++sid).padStart(32, '0'), Body: body }),
});

function harness(over: Partial<SmsStepUpDeps> = {}) {
  const posted: any[] = [];
  const sent: any[] = [];
  const store = memoryStepUpStore();
  const limited = new Set<string>();
  const stepUp: SmsStepUpDeps = {
    store,
    isDecision: (t) => isPersonCommand(t) || manualStageCommand(t) !== undefined,
    decisionLabel: decisionCommandOf,
    limit: async (m) => { if (limited.has(m)) return false; limited.add(m); return true; },
    numberOnRecord: async () => ON_RECORD,
    send: async (a) => { sent.push(a); },
    codeText: (code, _link, decision) => templateLine('step-up-code', {}, { values: { code, decision } }),
    ...over,
  };
  const deps: SmsReceiverDeps = {
    classification: CLS, pool: POOL, salt: async () => SALT,
    resolve: async (a) => (a.fromHash === HASH ? { room: ROOM, member: TECH } : null),
    closed: async () => undefined, isMember: async () => true, isCleared: async () => true,
    post: async (a) => { posted.push(a); },
    notRecognized: async () => false, notRecognizedText: () => '', optOut: async () => undefined,
    stepUp,
  };
  const codeOf = () => /(\d{6})/.exec(sent[sent.length - 1].body)![1];
  return { deps, posted, sent, store, limited, codeOf };
}

describe('a decision by text sends a code to the number on record', () => {
  it('posts the decision as the person\'s words, unmarked, and texts the code to the number on record from the pool number', async () => {
    const h = harness({ numberOnRecord: async () => '+15557654321' });
    await receiveSms(text('/arrived'), h.deps);
    expect(h.posted).toEqual([expect.objectContaining({ text: '/arrived', room: ROOM, memberArn: TECH })]);
    expect(h.posted[0].assurance).toBeUndefined();
    expect(h.sent).toEqual([expect.objectContaining({ from: POOL[0], to: '+15557654321' })]);
    expect(h.sent[0].to).not.toBe(ON_RECORD);
  });

  it('DENY: the code text carries the code and the one decision it approves, and nothing else of the conversation', async () => {
    const h = harness();
    await receiveSms(text('/person'), h.deps);
    expect(h.sent[0].body).toMatch(/\d{6}/);
    // The decision is named, so a member who did not send it can tell and ignore the code.
    expect(h.sent[0].body).toContain('"/person"');
    expect(h.sent[0].body).toMatch(/ignore/i);
    expect(h.sent[0].body).not.toContain('visit-1');
  });

  it('DENY: a spoofed From matching the number on record still decides nothing without the code', async () => {
    const h = harness();
    await receiveSms(text('/arrived', ON_RECORD), h.deps);
    await receiveSms(text('/arrived', ON_RECORD), h.deps);
    expect(await relayedDecisionAllowed(h.store, { via: 'sms', room: ROOM, member: TECH, text: '/arrived' }, Date.now())).toBe(false);
    expect(h.posted.every((p) => p.assurance === undefined)).toBe(true);
  });

  it('DENY: codes are rate-limited per member, and an ordinary text sends none', async () => {
    const h = harness();
    await receiveSms(text('On my way'), h.deps);
    expect(h.sent).toHaveLength(0);
    await receiveSms(text('/arrived'), h.deps);
    await receiveSms(text('/arrived'), h.deps);
    expect(h.sent).toHaveLength(1);
  });

  it('DENY: no number on record sends no code anywhere', async () => {
    const h = harness({ numberOnRecord: async () => undefined });
    await receiveSms(text('/arrived'), h.deps);
    expect(h.sent).toHaveLength(0);
  });
});

describe('the code texted back', () => {
  it('a correct code is never posted; it steps the route up and posts the released decision marked stepped-up', async () => {
    const h = harness();
    await receiveSms(text('/arrived'), h.deps);
    const code = h.codeOf();
    h.posted.length = 0;
    await receiveSms(text(code), h.deps);
    expect(h.posted).toEqual([expect.objectContaining({ text: '/arrived', assurance: 'stepped-up' })]);
    expect(h.posted.some((p) => p.text.includes(code))).toBe(false);
    expect(await relayedDecisionAllowed(h.store, { via: 'sms', room: ROOM, member: TECH, text: '/arrived' }, Date.now())).toBe(true);
    // DENY: no window: the next decision on the route is the person's words, and needs its own code.
    await receiveSms(text('/leaving'), h.deps);
    expect(h.posted[1]).toMatchObject({ text: '/leaving' });
    expect(h.posted[1].assurance).toBeUndefined();
    expect(await relayedDecisionAllowed(h.store, { via: 'sms', room: ROOM, member: TECH, text: '/leaving' }, Date.now())).toBe(false);
  });

  it('DENY: three wrong codes burn it, none is posted, and the right one after that steps nothing up', async () => {
    const h = harness();
    await receiveSms(text('/arrived'), h.deps);
    const code = h.codeOf();
    const wrong = code === '000000' ? '111111' : '000000';
    h.posted.length = 0;
    for (let i = 0; i < 3; i++) await receiveSms(text(wrong), h.deps);
    expect(h.posted).toHaveLength(0);
    expect(h.store.rows.get(codePk({ via: 'sms', room: ROOM, member: TECH }))?.spent).toBeDefined();
    await receiveSms(text(code), h.deps);
    expect(await relayedDecisionAllowed(h.store, { via: 'sms', room: ROOM, member: TECH, text: '/arrived' }, Date.now())).toBe(false);
    // SIX DIGITS THAT FOLLOW A CODE ARE NEVER WORDS, even once it is burned: the code is not put in front of the conversation.
    expect(h.posted).toEqual([]);
  });

  it('six digits with no live code are an ordinary text', async () => {
    const h = harness();
    await receiveSms(text('123456'), h.deps);
    expect(h.posted).toEqual([expect.objectContaining({ text: '123456' })]);
  });
});

describe('the relayed metadata', () => {
  it('carries assurance only as stepped-up, with its method (code by default)', () => {
    expect(JSON.parse(relayedMetadata('tech-1', 'sms', 'stepped-up'))).toEqual({ relayed: { speaker: 'tech-1', via: 'sms', assurance: 'stepped-up', method: 'code' } });
    expect(JSON.parse(relayedMetadata('tech-1', 'sms'))).toEqual({ relayed: { speaker: 'tech-1', via: 'sms' } });
    expect(JSON.parse(relayedMetadata('tech-1', 'sms', 'stepped-up', 'link')).relayed.method).toBe('link');
  });
});
