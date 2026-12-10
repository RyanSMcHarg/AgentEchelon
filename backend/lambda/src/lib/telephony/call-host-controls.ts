/**
 * A HOST MUTES OR UNMUTES A PHONE PARTICIPANT (DESIGN-TELEPHONY section 4; SPEC-TELEPHONY FR21), from the chat app's call view.
 *
 * WHO IS A CALL'S HOST: a moderator of the conversation the call was placed from, who is a member of it and cleared for it now
 * (the caller's access check comes first), and who is one of the deployment's own people (`ownPersonAt`): at a shared
 * classification a customer is never a host, whatever they moderate. Every condition is read live; any that cannot be read
 * refuses.
 *
 * WHAT IS MUTED: a leg the conversation watches now (its watch item names this conversation and this classification), in the
 * conversation's conference, through the connector's REST call (`muteParticipant`). The request names the leg; the leg's own
 * record decides whether it is this conversation's. The listing a host's call view reads is the conversation's live legs, each
 * by its call id, its member and whether the connector holds it muted now, and nothing of a number.
 *
 * Pure but for the reads and the REST call, which the caller injects.
 */
import { CALL_LEG_KIND, CALL_SID } from './telephony-keys.js';

/** A live leg as the call view lists it. */
export interface LiveLeg { callSid: string; member: string; consented: boolean; muted?: boolean }

/** What a host's control reads and calls. */
export interface CallHostDeps {
  classification: string;
  /** Whether the person moderates the conversation now. Throws when it cannot be read. */
  moderates(room: string, personArn: string): Promise<boolean>;
  /** Whether the person is one of the deployment's own people at this classification (never a customer at a shared one). */
  ownPerson(personArn: string): Promise<boolean>;
  /** The keys the conversation lists now. */
  listOf(room: string): Promise<string[]>;
  /** A leg's watch item by its call id, or null. */
  leg(callSid: string): Promise<{ room?: string; classification?: string; member?: string; consentedAt?: string } | null>;
  /** Mute or unmute the leg in the conversation's conference (the connector's REST call). */
  mute(room: string, callSid: string, muted: boolean): Promise<void>;
  /** Which participants of the conversation's conference are muted now, by call id (the connector's REST read). */
  mutes?(room: string): Promise<Record<string, boolean>>;
}

export type HostRefusal = 'NOT_A_HOST' | 'A_CUSTOMER_HOSTS_NOTHING' | 'NOT_THIS_CONVERSATIONS_LEG' | 'MALFORMED' | 'UNAVAILABLE';

/** Why a person may not act as the call's host here, or undefined when they may. */
export async function hostRefusal(room: string, personArn: string, deps: CallHostDeps): Promise<HostRefusal | undefined> {
  try {
    if (!(await deps.ownPerson(personArn))) return 'A_CUSTOMER_HOSTS_NOTHING';
    if (!(await deps.moderates(room, personArn))) return 'NOT_A_HOST';
    return undefined;
  } catch {
    return 'UNAVAILABLE';
  }
}

/** THE CONVERSATION'S LIVE LEGS, for its host alone. */
export async function liveLegsFor(room: string, personArn: string, deps: CallHostDeps): Promise<{ ok: true; legs: LiveLeg[] } | { ok: false; code: HostRefusal }> {
  const refused = await hostRefusal(room, personArn, deps);
  if (refused) return { ok: false, code: refused };
  const prefix = `${CALL_LEG_KIND}#`;
  const legs: LiveLeg[] = [];
  for (const ref of await deps.listOf(room)) {
    const callSid = ref.startsWith(prefix) ? ref.slice(prefix.length) : '';
    if (!CALL_SID.test(callSid)) continue;
    const h = await deps.leg(callSid);
    if (h?.room === room && h.classification === deps.classification && h.member) legs.push({ callSid, member: h.member, consented: !!h.consentedAt });
  }
  // EACH LEG'S MUTE AS THE CONNECTOR HOLDS IT NOW, so the call view opens on what the call is; a read that fails leaves it unsaid.
  const mutes = legs.length && deps.mutes ? await deps.mutes(room).catch(() => undefined) : undefined;
  return { ok: true, legs: mutes ? legs.map((l) => ({ ...l, muted: mutes[l.callSid] === true })) : legs };
}

/** MUTE OR UNMUTE ONE LEG OF THE CONVERSATION'S CALL, by its host alone. */
export async function muteLeg(
  a: { room: string; personArn: string; callSid: string; muted: boolean }, deps: CallHostDeps,
): Promise<{ ok: true } | { ok: false; code: HostRefusal }> {
  if (!CALL_SID.test(a.callSid) || typeof a.muted !== 'boolean') return { ok: false, code: 'MALFORMED' };
  const refused = await hostRefusal(a.room, a.personArn, deps);
  if (refused) return { ok: false, code: refused };
  const h = await deps.leg(a.callSid).catch(() => null);
  if (!h || h.room !== a.room || h.classification !== deps.classification) return { ok: false, code: 'NOT_THIS_CONVERSATIONS_LEG' };
  try {
    await deps.mute(a.room, a.callSid, a.muted);
    return { ok: true };
  } catch {
    return { ok: false, code: 'UNAVAILABLE' };
  }
}
