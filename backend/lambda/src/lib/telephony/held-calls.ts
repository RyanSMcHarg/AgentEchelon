/**
 * A CALLER HELD FOR AN AGENT (DESIGN-AMAZON-CONNECT CC11; SPEC-TELEPHONY FR5), on the router of the classification whose calls a
 * contact center routes. Two moments:
 *
 *  - THE HOLD COMES DUE (`endHeldCall`): the `call-hold` deadline the router created before the caller's task was started fires.
 *    Nothing is done unless the records say the caller is still held: the conversation is this classification's and open, the
 *    held leg is still a consented leg of this conversation naming a member and no peer, and no agent's leg names it as its peer.
 *    Then the caller hears `call-hold.callback` and the leg is hung up, the call's end is posted into the conversation (its ended
 *    card, once per call), and the leg is released where the hang-up could not be asked; a hang-up that was asked releases it
 *    through the leg's own status, which also counts its minutes and posts its `call-ended` line. The timed-out hold is claimed on
 *    the held leg's own watch item before anything is said, and only the delivery that claimed it asks for the caller's callback
 *    (`requestCallback`): a second contact-center task whose agent calls the caller back by the outbound call path, so one
 *    timed-out hold starts one callback task, never two.
 *  - THE AGENT IS CONNECTED (`placeAgentLeg`): after the contact's agent was added to the conversation, the agent's own leg is
 *    dialed from the deployment's number to the number their issuer holds for them, only where the contact's watch item names a
 *    held caller whose leg is still live, the agent is a member and cleared, and their consent to calls is recorded for that
 *    number. The leg is a `call-leg` of the same conversation naming the agent, its peer the caller's leg, so its consent prompt,
 *    its transcript and its end are the call's (`call-legs.ts`), and it joins the conversation's conference, starting it.
 *
 * Every reading and write is injected, so each rule is a unit test.
 */
import { CALL_LEG_KIND, CALL_SID, callLegId, callLegRef } from './telephony-keys.js';
import { refWatchKey } from '../event-workflow.js';
import { type LegHolder, type PlaceCallDeps } from './call-legs.js';
import { createCall, endCall } from './twilio-rest.js';
import { agentLegRefusal } from '../contact-center.js';

/** What ending a held call reads and writes. */
export interface HeldCallDeps {
  classification: string;
  /** Why the room is closed to this classification, or undefined while it is open. */
  closed(room: string): Promise<string | undefined>;
  /** A leg's watch item by its key, or null; throws when the store cannot be read. */
  holderOf(watchKey: string): Promise<LegHolder | null>;
  /** The keys the room lists now. */
  legsOf(room: string): Promise<string[]>;
  /** Say the line on the conversation's live leg, then hang it up; false where the connector refused it. */
  sayAndHangUp(callSid: string, room: string, line: string): Promise<boolean>;
  /** End the live leg of this conversation. */
  hangUp(callSid: string, room: string): Promise<void>;
  /** Release the leg: its watch item while it names this room, and its key from the room's own list. */
  release(watchKey: string, room: string, ref: string): Promise<boolean>;
  /** Post the call's end into the conversation (its ended card, once per call). */
  postEnd(room: string, callId: string): Promise<boolean>;
  /** The line the caller hears when no agent answered in time, from the deployment's templates. */
  line(): string;
  /**
   * CLAIM THE TIMED-OUT HOLD, once, on the held leg's watch item while it names this room and this caller: `claimed` for the one
   * delivery that may ask for the callback, `taken` where another already did, `failed` where the store could not be written.
   */
  claimTimeout(watchKey: string, room: string, member: string): Promise<'claimed' | 'taken' | 'failed'>;
  /**
   * Ask for the caller's callback: a contact-center task carrying the conversation's link and id and the caller's member id, and
   * no content, which the conversation watches, with the room told from a template. True once the task was started.
   */
  requestCallback(room: string, caller: { callId: string; member: string }): Promise<boolean>;
}

const keyOf = (classification: string, callSid: string): { watchKey: string; ref: string } | null => {
  const id = callLegId(callSid);
  return id ? { watchKey: refWatchKey(classification, CALL_LEG_KIND, id), ref: callLegRef(id) } : null;
};

/** The agent's leg of a held call, where one is watched in the room naming the held leg as its peer. */
async function agentLegOf(room: string, callId: string, deps: Pick<HeldCallDeps, 'classification' | 'holderOf' | 'legsOf'>): Promise<string | undefined> {
  for (const ref of await deps.legsOf(room)) {
    const other = ref.startsWith(`${CALL_LEG_KIND}#`) ? ref.slice(CALL_LEG_KIND.length + 1) : '';
    if (!CALL_SID.test(other) || other === callId) continue;
    const key = keyOf(deps.classification, other);
    const h = key ? await deps.holderOf(key.watchKey) : null;
    if (h && h.room === room && h.classification === deps.classification && h.peer === callId) return other;
  }
  return undefined;
}

/** THE HOLD CAME DUE: the held caller with no agent's leg hears the callback line and is hung up, and the call's end is posted. */
export async function endHeldCall(firing: { channelArn: string; callId: string }, deps: HeldCallDeps): Promise<{ ran: boolean; reason?: string; callback?: boolean }> {
  const { channelArn: room, callId } = firing;
  const key = CALL_SID.test(callId) ? keyOf(deps.classification, callId) : null;
  if (!key) return { ran: false, reason: 'malformed' };
  const closed = await deps.closed(room);
  if (closed) return { ran: false, reason: closed };
  const held = await deps.holderOf(key.watchKey);
  if (!held || held.classification !== deps.classification || held.room !== room || !held.member || held.peer || !held.consentedAt) {
    return { ran: false, reason: 'the held leg has ended' };
  }
  // A CALLER AN UNANSWERED AGENT LEG SENT TO LEAVE A VOICEMAIL keeps their leg until the voicemail is posted (`receiveVoicemail`).
  if (held.voicemailAt) return { ran: false, reason: 'the caller is leaving a voicemail' };
  // AN AGENT WHO ANSWERED IN TIME KEEPS THE CALL: their leg names the held leg as its peer, so nothing is ended or called back.
  if (await agentLegOf(room, callId, deps)) return { ran: false, reason: 'an agent\'s leg joined the call' };
  // ONE CALLBACK PER TIMED-OUT HOLD: claimed before the caller is hung up, since the leg's own status releases its item once it
  // ends. A store that cannot be written throws, so the deadline's delivery is retried; a delivery that finds the claim taken
  // still ends the leg (each step below is once per call) and asks for no second callback.
  const claim = await deps.claimTimeout(key.watchKey, room, held.member).catch(() => 'failed' as const);
  if (claim === 'failed') throw new Error('the timed-out hold could not be claimed');
  const said = await deps.sayAndHangUp(callId, room, deps.line()).catch(() => false);
  const ended = said || await deps.hangUp(callId, room).then(() => true, () => false);
  console.log(JSON.stringify({ _auditEvent: 'call_hold_timed_out', classification: deps.classification, hungUp: ended }));
  // THE CALL'S END IS IN THE CONVERSATION whatever the connector answered: its ended card, once per call.
  await deps.postEnd(room, callId).catch(() => false);
  // A LEG THE CONNECTOR WAS NOT ASKED TO END IS RELEASED HERE, so it is refused at every receiver; an ended leg is released by its
  // own status, which counts its minutes against the hour.
  if (!ended && !(await deps.release(key.watchKey, room, key.ref).catch(() => false))) console.warn('[held-calls] a held leg was not released; it is refused at use');
  if (claim !== 'claimed') return { ran: true, callback: false };
  const callback = await deps.requestCallback(room, { callId, member: held.member }).catch(() => false);
  console.log(JSON.stringify({ _auditEvent: callback ? 'call_callback_requested' : 'call_callback_not_requested', classification: deps.classification }));
  return { ran: true, callback };
}

/** Why an agent's leg is not placed, or the leg. */
export type AgentLeg = { ok: true; leg: string } | { ok: false; reason: 'not-held' | 'closed' | 'not-a-member' | 'no-number' | 'no-consent' | 'no-pool' | 'list-full' | 'unavailable' | 'dial-failed' };

/**
 * DIAL THE CONNECTED AGENT'S OWN LEG beside a held caller's (CC11, CC12). `held` is the contact's watch item as the router read it:
 * the caller and their pending leg, recorded when the platform started the task, never read from the event. The caller's leg must
 * still be a consented, live leg of this room naming that caller and no peer, and the agent a member of the room now, before
 * anything is dialed; the agent's consent to calls is read for the number their issuer holds now.
 */
export async function placeAgentLeg(
  a: { room: string; agentArn: string; held: { member: string; peer: string } },
  deps: Pick<PlaceCallDeps, 'classification' | 'pool' | 'closed' | 'isMember' | 'holderOf' | 'release' | 'account' | 'url' | 'numberOf' | 'consentedToCalls' | 'addToList' | 'claim' | 'create' | 'end'>,
): Promise<AgentLeg> {
  const callerKey = CALL_SID.test(a.held.peer) ? keyOf(deps.classification, a.held.peer) : null;
  if (!callerKey || a.agentArn === a.held.member) return { ok: false, reason: 'not-held' };
  if (await deps.closed(a.room)) return { ok: false, reason: 'closed' };
  const caller = await deps.holderOf(callerKey.watchKey);
  if (!caller || caller.classification !== deps.classification || caller.room !== a.room || caller.member !== a.held.member || caller.peer || !caller.consentedAt) {
    return { ok: false, reason: 'not-held' };
  }
  if (!(await deps.isMember(a.room, a.agentArn))) return { ok: false, reason: 'not-a-member' };
  const from = deps.pool[0];
  if (!from) return { ok: false, reason: 'no-pool' };
  const number = await deps.numberOf(a.agentArn);
  if (!number) return { ok: false, reason: 'no-number' };
  if (!(await deps.consentedToCalls(a.agentArn, number).catch(() => false))) return { ok: false, reason: 'no-consent' };
  const account = await deps.account();
  let sid: string;
  try {
    sid = await (deps.create ?? createCall)(account, { from, to: number, twimlUrl: deps.url('voice'), statusCallback: deps.url('status'), on: { room: a.room, member: a.agentArn } });
  } catch {
    return { ok: false, reason: 'dial-failed' };
  }
  const key = keyOf(deps.classification, sid);
  // A LEG THAT IS NOT WATCHED IS ENDED: the `voice` receiver refuses a call no conversation watches, and this ends it at once.
  const undo = async (reason: 'list-full' | 'unavailable' | 'dial-failed'): Promise<AgentLeg> => {
    await (deps.end ?? endCall)(account, sid, undefined, a.room).catch(() => undefined);
    if (key) await deps.release(key.watchKey, a.room, key.ref).catch(() => false);
    return { ok: false, reason };
  };
  if (!key) return undo('dial-failed');
  const added = await deps.addToList(a.room, key.ref);
  if (added === 'full') return undo('list-full');
  if (added === 'failed') return undo('unavailable');
  if ((await deps.claim(key.watchKey, { room: a.room, classification: deps.classification, member: a.agentArn, peer: a.held.peer })) !== a.room) return undo('unavailable');
  return { ok: true, leg: sid };
}

/** The connector fact a contact connected to an agent arrives as (`<vendor>.<event type>`, `connectors/events.ts`). */
export const CONTACT_CONNECTED_FACT = 'amazon-connect.CONNECTED_TO_AGENT';

/** What placing a connected agent's leg reads, beside the dial itself. */
export interface AgentLegGateDeps {
  classification: string;
  /** The contact's watch item, or null: written by the router when it started the task, never from an event. */
  contactWatch(contactId: string): Promise<{ room: string; classification: string; member?: string; peer?: string } | null>;
  /** Whether the person holds the run's added role on the conversation's own row now. */
  holds(room: string, personArn: string): Promise<boolean>;
  /** Whether the person is a member of the conversation now; throws when it cannot be read. */
  isMember(room: string, personArn: string): Promise<boolean>;
  /** Whether the person's clearance reaches this classification now. */
  cleared(personArn: string): Promise<boolean>;
  /** Dial the agent's leg (`placeAgentLeg`). */
  place(a: { room: string; agentArn: string; held: { member: string; peer: string } }): Promise<AgentLeg>;
  /** Tell the room, from a template, that the agent has no leg. */
  tellNoLeg(room: string): Promise<void>;
}

/**
 * THE CONNECTED AGENT'S OWN LEG, AFTER THE ADD STEP ADDED THEM (CC11, CC12): only for a `CONNECTED_TO_AGENT` fact about a contact this
 * conversation watches at this classification, whose watch item names a held caller and their pending leg, and only for the agent
 * that fact named, who holds the added role on the row, is a member now and is cleared now (`agentLegRefusal`). An escalation's
 * contact names no held caller and gets no leg. A leg that could not be placed for the agent tells the room from a template.
 */
export async function connectAgentLeg(
  a: { room: string; contactId: string; detailType: string; agentArn: string | undefined },
  deps: AgentLegGateDeps,
): Promise<{ placed: boolean; reason?: string }> {
  if (a.detailType !== CONTACT_CONNECTED_FACT) return { placed: false, reason: 'not-connected' };
  const watch = await deps.contactWatch(a.contactId);
  const contact = watch && watch.room === a.room && watch.classification === deps.classification ? { contactId: a.contactId, channelArn: a.room, connectedAgentArn: a.agentArn } : undefined;
  if (contact && (!watch!.member || !watch!.peer)) return { placed: false, reason: 'no-held-caller' };
  const agent = a.agentArn ?? '';
  const refusal = agentLegRefusal({
    contact,
    legPersonArn: agent,
    agentPersonArn: agent && contact && (await deps.holds(a.room, agent).catch(() => false)) ? agent : undefined,
    isMember: !!agent && !!contact && (await deps.isMember(a.room, agent).catch(() => false)),
    cleared: !!agent && !!contact && (await deps.cleared(agent).catch(() => false)),
  });
  if (refusal) {
    console.log(JSON.stringify({ _auditEvent: 'agent_leg_refused', classification: deps.classification, reason: refusal }));
    return { placed: false, reason: refusal };
  }
  const out = await deps.place({ room: a.room, agentArn: agent, held: { member: watch!.member!, peer: watch!.peer! } });
  if (out.ok) {
    console.log(JSON.stringify({ _auditEvent: 'agent_leg_placed', classification: deps.classification }));
    return { placed: true };
  }
  console.log(JSON.stringify({ _auditEvent: 'agent_leg_refused', classification: deps.classification, reason: out.reason }));
  // A HELD CALLER WHO IS NOT HELD ANY MORE needs no telling; every other leg not placed is told to the room.
  if (out.reason !== 'not-held') await deps.tellNoLeg(a.room).catch(() => console.warn('[held-calls] the room could not be told the agent has no leg'));
  return { placed: false, reason: out.reason };
}
