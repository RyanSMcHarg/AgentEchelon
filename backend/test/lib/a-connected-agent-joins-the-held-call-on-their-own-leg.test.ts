/**
 * A CONNECTED AGENT JOINS THE HELD CALL ON THEIR OWN LEG (DESIGN-AMAZON-CONNECT CC11, CC12; DESIGN-TELEPHONY section 4).
 *
 *  - After the visit's add step adds the agent a `CONNECTED_TO_AGENT` fact named, the router reads the contact's watch item (the held
 *    caller and their pending leg, written when the platform started the task) and gates the leg with `agentLegRefusal`: the agent
 *    the fact named, holding the added role on the row, a member now and cleared now.
 *  - The agent's leg is dialed from the deployment's number to the number their issuer holds, with their consent to calls, and
 *    claimed as a `call-leg` of the same conversation naming the agent, its peer the caller's leg.
 *  - DENY: a leg only for this contact's connected, cleared agent; a CONNECTED_TO_AGENT for a contact the platform never started
 *    adds nobody; an agent without call consent gets no leg, and the room is told from a template.
 */
process.env.CLASSIFICATION = 'standard';
import { CONTACT_CONNECTED_FACT, connectAgentLeg, placeAgentLeg, type AgentLeg, type AgentLegGateDeps } from '../../lambda/src/lib/telephony/held-calls';
import type { LegHolder } from '../../lambda/src/lib/telephony/call-legs';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { shippedMessageTemplates } from '../../lambda/src/lib/shipped-message-templates';
import { CALL_AGENT_NO_LEG } from '../../lambda/src/lib/telephony/call-tasks';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const CUSTOMER = `${APP}/user/customer`;
const AGENT = `${APP}/user/agent`;
const OTHER = `${APP}/user/someone-else`;
const CLS = 'standard';
const LEG = `CA${'c'.repeat(32)}`;
const AGENT_LEG = `CA${'a'.repeat(32)}`;
const CONTACT = '12345678-1234-1234-1234-123456789012';
const HELD = { room: ROOM, classification: CLS, member: CUSTOMER, peer: LEG };

function gate(over: Partial<{ watch: unknown; holds: boolean; member: boolean; cleared: boolean; place: AgentLeg }> = {}) {
  const placed: unknown[] = [];
  const told: string[] = [];
  const deps: AgentLegGateDeps = {
    classification: CLS,
    contactWatch: async () => (over.watch === undefined ? HELD : over.watch) as never,
    holds: async (_room, who) => (over.holds ?? true) && who === AGENT,
    isMember: async () => over.member ?? true,
    cleared: async () => over.cleared ?? true,
    place: async (a) => { placed.push(a); return over.place ?? { ok: true, leg: AGENT_LEG }; },
    tellNoLeg: async (room) => { told.push(room); },
  };
  return { deps, placed, told };
}
const connected = { room: ROOM, contactId: CONTACT, detailType: CONTACT_CONNECTED_FACT, agentArn: AGENT };

describe('the connected agent\'s leg is gated by the contact the platform started', () => {
  it('places the leg for the connected, cleared agent beside the held caller\'s leg', async () => {
    const g = gate();
    expect(await connectAgentLeg(connected, g.deps)).toEqual({ placed: true });
    expect(g.placed).toEqual([{ room: ROOM, agentArn: AGENT, held: { member: CUSTOMER, peer: LEG } }]);
    expect(g.told).toEqual([]);
  });

  it.each([
    ['an agent who does not hold the added role', { holds: false }],
    ['an agent who is not a member now', { member: false }],
    ['an agent who is not cleared now', { cleared: false }],
  ])('DENY: %s gets no leg', async (_label, over) => {
    const g = gate(over);
    expect((await connectAgentLeg(connected, g.deps)).placed).toBe(false);
    expect(g.placed).toEqual([]);
  });

  it('DENY: an agent leg only for the agent the fact named: another person, or none, gets no leg', async () => {
    for (const agentArn of [OTHER, undefined]) {
      const g = gate();
      expect((await connectAgentLeg({ ...connected, agentArn }, g.deps)).placed).toBe(false);
      expect(g.placed).toEqual([]);
    }
  });

  it('DENY: a CONNECTED_TO_AGENT for a contact the platform never started adds nobody', async () => {
    for (const watch of [null, { ...HELD, room: `${APP}/channel/other` }, { ...HELD, classification: 'premium' }]) {
      const g = gate({ watch });
      expect(await connectAgentLeg(connected, g.deps)).toEqual({ placed: false, reason: 'unknown-contact' });
      expect(g.placed).toEqual([]);
    }
  });

  it('DENY: any other fact, and an escalation\'s contact with no held caller, place nothing', async () => {
    const a = gate();
    expect((await connectAgentLeg({ ...connected, detailType: 'amazon-connect.DISCONNECTED' }, a.deps)).placed).toBe(false);
    const b = gate({ watch: { room: ROOM, classification: CLS } });
    expect(await connectAgentLeg(connected, b.deps)).toEqual({ placed: false, reason: 'no-held-caller' });
    expect([a.placed, b.placed, a.told, b.told]).toEqual([[], [], [], []]);
  });

  it('DENY: an agent without call consent gets no leg, and the room is told from a template', async () => {
    const g = gate({ place: { ok: false, reason: 'no-consent' } });
    expect(await connectAgentLeg(connected, g.deps)).toEqual({ placed: false, reason: 'no-consent' });
    expect(g.told).toEqual([ROOM]);
    expect(shippedMessageTemplates().has(CALL_AGENT_NO_LEG)).toBe(true);
  });
});

describe('the agent\'s leg is dialed and watched as a leg of the same call', () => {
  const callerKey = refWatchKey(CLS, 'call-leg', LEG);
  const place = (over: Partial<{ caller: LegHolder | null; consent: boolean; number: string | null; member: boolean }> = {}) => {
    const dialed: Array<{ to: string; from: string }> = [];
    const claimed: Array<{ watchKey: string; watch: unknown }> = [];
    const ended: string[] = [];
    const deps = {
      classification: CLS,
      pool: ['+15550100001'],
      closed: async () => undefined,
      isMember: async () => over.member ?? true,
      holderOf: async (k: string) => (k === callerKey ? (over.caller === undefined ? { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't' } : over.caller) : null),
      release: async () => true,
      account: async () => ({ accountSid: `AC${'0'.repeat(32)}`, authToken: 'x' }),
      url: (kind: string) => `https://ingress.example.com/twilio/tw/${kind}`,
      numberOf: async () => (over.number === undefined ? '+15550100002' : over.number),
      consentedToCalls: async () => over.consent ?? true,
      addToList: async () => 'added' as const,
      claim: async (watchKey: string, watch: { room: string }) => { claimed.push({ watchKey, watch }); return watch.room; },
      create: async (_a: unknown, c: { to: string; from: string }) => { dialed.push(c); return AGENT_LEG; },
      end: async (_a: unknown, sid: string) => { ended.push(sid); },
    };
    return { deps, dialed, claimed, ended };
  };
  const ask = { room: ROOM, agentArn: AGENT, held: { member: CUSTOMER, peer: LEG } };

  it('dials the agent\'s number from the deployment\'s and claims the leg naming the agent, its peer the caller\'s leg', async () => {
    const p = place();
    expect(await placeAgentLeg(ask, p.deps as never)).toEqual({ ok: true, leg: AGENT_LEG });
    expect(p.dialed).toEqual([expect.objectContaining({ from: '+15550100001', to: '+15550100002' })]);
    expect(p.claimed).toEqual([{ watchKey: refWatchKey(CLS, 'call-leg', AGENT_LEG), watch: { room: ROOM, classification: CLS, member: AGENT, peer: LEG } }]);
  });

  it.each([
    ['no consent to calls', { consent: false }, 'no-consent'],
    ['no number from their issuer', { number: null }, 'no-number'],
    ['an agent who is not a member', { member: false }, 'not-a-member'],
    ['a caller whose leg ended', { caller: null }, 'not-held'],
    ['a caller leg naming another member', { caller: { room: ROOM, classification: CLS, member: OTHER, consentedAt: 't' } }, 'not-held'],
    ['a caller leg that never consented', { caller: { room: ROOM, classification: CLS, member: CUSTOMER } }, 'not-held'],
  ])('DENY: %s dials nothing', async (_label, over, reason) => {
    const p = place(over as never);
    expect(await placeAgentLeg(ask, p.deps as never)).toEqual({ ok: false, reason });
    expect(p.dialed).toEqual([]);
  });

  it('DENY: the caller is never their own agent', async () => {
    const p = place();
    expect(await placeAgentLeg({ ...ask, agentArn: CUSTOMER }, p.deps as never)).toEqual({ ok: false, reason: 'not-held' });
    expect(p.dialed).toEqual([]);
  });
});
