/**
 * A CONVERSATION'S SMS ROUTES AND CALL LEGS, AS KEYS IT WATCHES (DESIGN-TELEPHONY sections 3 and 7): allocation, inbound
 * resolution and release, each through the conversation store's own helpers, so nothing here writes a record itself.
 *
 * WHAT A ROUTE IS: the key `sms-route` with id `<pool number digits>:<recipient hash>`, recorded on the room's own list
 * (`watchedRefs`) and on its watch item, which names the room, the classification and the member. It holds no content and no
 * number, and is never read for history: the conversation is the record.
 *
 * ALLOCATION picks, for one (conversation, recipient), the first pool number whose key for that recipient no live
 * conversation holds, so a recipient in two conversations is texted from two numbers and a reply to each finds its own
 * conversation. The room's own route for the recipient is reused. A pool with no free number refuses (the text is not sent),
 * and so does a room whose list is at its bound (`MAX_WATCHED_REFS`).
 *
 * RESOLUTION builds the key from what Twilio signed, the `To` number and the hash of `From`, and reads it: a key no
 * conversation watches resolves to nothing, and the caller opens a guest conversation (FR5, FR16). The number is never
 * looked up anywhere.
 *
 * RELEASE removes a member's routes and legs when they leave, and every route and leg when the room archives, one key at a
 * time (`releaseRefWatch`), so a later text to the same pool number from the same phone resolves to nothing.
 */
import { MAX_WATCHED_REFS, refKey } from '../../../../lib/config/event-openers';
import { refWatchKey } from '../event-workflow.js';
import { addWatchedRef, claimRefWatch, readChannelContext, refWatchOf, releaseRefWatch } from '../channel-context-client.js';
import { CALL_LEG_KIND, SMS_ROUTE_KIND, parseSmsRouteId, smsRouteId } from './telephony-keys.js';

/** What a route's key resolves to: the room and the member it names. */
export interface WatchHolder { room: string; classification: string; member?: string }

/** The conversation store's helpers, injected so the rules are testable whole. */
export interface RouteStore {
  /** The room's own list, or undefined when the store could not be read. */
  listOf(room: string): Promise<string[] | undefined>;
  addToList(room: string, ref: string): Promise<'added' | 'present' | 'full' | 'failed'>;
  claim(watchKey: string, watch: WatchHolder, released: (room: string) => Promise<boolean>): Promise<string | null>;
  /** The key's holder; throws when the store cannot be read. */
  holderOf(watchKey: string): Promise<WatchHolder | null>;
  release(watchKey: string, room: string, ref: string): Promise<boolean>;
}

export const defaultRouteStore = (): RouteStore => ({
  listOf: async (room) => {
    try { return (await readChannelContext(room, { consistent: true }))?.watchedRefs ?? []; } catch { return undefined; }
  },
  addToList: (room, ref) => addWatchedRef(room, ref, MAX_WATCHED_REFS),
  claim: (watchKey, watch, released) => claimRefWatch(watchKey, watch, released),
  holderOf: (watchKey) => refWatchOf(watchKey, { strict: true }),
  release: (watchKey, room, ref) => releaseRefWatch(watchKey, room, ref),
});

export type Allocation =
  | { ok: true; poolNumber: string; routeId: string }
  | { ok: false; reason: 'pool-exhausted' | 'list-full' | 'unavailable' | 'malformed' };

/**
 * THE ROUTE ONE RECIPIENT IS TEXTED FROM IN ONE CONVERSATION: the room's own route for them where it holds one, else the first
 * pool number whose key for them no live conversation holds, claimed for this room and this member. `released` answers whether
 * a room that holds a key no longer does (archived, or the key left its list).
 */
export async function allocateSmsRoute(
  a: { room: string; classification: string; member: string; recipientHash: string; pool: readonly string[] },
  released: (room: string) => Promise<boolean>,
  store: RouteStore = defaultRouteStore(),
): Promise<Allocation> {
  if (!a.room || !a.member || !a.classification) return { ok: false, reason: 'malformed' };
  const list = await store.listOf(a.room);
  if (!list) return { ok: false, reason: 'unavailable' };
  // THE ROOM'S OWN ROUTE FOR THIS RECIPIENT, where its item still names this room and this member.
  for (const ref of list) {
    const [kind, id] = splitRef(ref);
    const parsed = kind === SMS_ROUTE_KIND ? parseSmsRouteId(id) : null;
    if (!parsed || parsed.recipientHash !== a.recipientHash) continue;
    try {
      const held = await store.holderOf(refWatchKey(a.classification, SMS_ROUTE_KIND, id));
      if (held?.room === a.room && held.member === a.member) return { ok: true, poolNumber: parsed.poolNumber, routeId: id };
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }
  for (const poolNumber of a.pool) {
    const id = smsRouteId(poolNumber, a.recipientHash);
    if (!id) return { ok: false, reason: 'malformed' };
    const watchKey = refWatchKey(a.classification, SMS_ROUTE_KIND, id);
    const ref = refKey(SMS_ROUTE_KIND, id);
    let held: WatchHolder | null;
    try { held = await store.holderOf(watchKey); } catch { return { ok: false, reason: 'unavailable' }; }
    if (held && held.room !== a.room && !(await released(held.room))) continue;
    // A KEY THIS ROOM HOLDS FOR ANOTHER MEMBER is never moved to this one.
    if (held && held.room === a.room && held.member !== a.member) continue;
    const added = await store.addToList(a.room, ref);
    if (added === 'full') return { ok: false, reason: 'list-full' };
    if (added === 'failed') return { ok: false, reason: 'unavailable' };
    const holder = await store.claim(watchKey, { room: a.room, classification: a.classification, member: a.member }, released);
    if (holder === a.room) return { ok: true, poolNumber, routeId: id };
    // An unanswered claim, or this room's key for another member: nothing is released, so no member's key is taken.
    if (holder === null) return { ok: false, reason: 'unavailable' };
    // Another room took it meanwhile: the key leaves this room's list (its item names that room, so it stays), and the next
    // number is tried.
    await store.release(watchKey, a.room, ref);
  }
  return { ok: false, reason: 'pool-exhausted' };
}

/**
 * THE CONVERSATION AND MEMBER AN INBOUND TEXT RESOLVES TO, from the number it was sent to and the hash of the number it came from,
 * or null when no conversation watches that route. Throws when the store cannot be read, so an unanswered read never opens a
 * guest conversation for a text that has a route.
 */
export async function resolveSmsRoute(
  a: { classification: string; to: string; fromHash: string },
  store: Pick<RouteStore, 'holderOf'> = defaultRouteStore(),
): Promise<(WatchHolder & { member: string; routeId: string }) | null> {
  const id = smsRouteId(a.to, a.fromHash);
  if (!id) return null;
  const held = await store.holderOf(refWatchKey(a.classification, SMS_ROUTE_KIND, id));
  if (!held || held.classification !== a.classification || !held.member) return null;
  return { ...held, member: held.member, routeId: id };
}

/**
 * RELEASE A ROOM'S TELEPHONY KEYS: every route and leg it lists, or with `member`, only those whose item names that member.
 * Returns false when any key could not be released, so the caller may ask again; a key already gone counts as released.
 *
 * A LIVE LEG IS HUNG UP BEFORE ITS KEY IS RELEASED (`hangUp`, the connector's `endCall`): a member who leaves or is removed
 * is off the call at once, and an archived conversation carries no call. Only a leg whose item still names this room is hung
 * up, and its key is released right after, so a repeat finds no key and hangs up nothing: each leg is ended once. A hang-up
 * that fails still releases the key, so the receivers refuse the leg at once (an unknown leg posts nothing), and the caller is
 * told (false) so it may ask again.
 */
export async function releaseTelephonyKeys(
  a: { room: string; classification: string; member?: string; hangUp?: (callSid: string, room: string) => Promise<void> },
  store: RouteStore = defaultRouteStore(),
): Promise<boolean> {
  const list = await store.listOf(a.room);
  if (!list) return false;
  let ok = true;
  for (const ref of list) {
    const [kind, id] = splitRef(ref);
    if (kind !== SMS_ROUTE_KIND && kind !== CALL_LEG_KIND) continue;
    const watchKey = refWatchKey(a.classification, kind, id);
    let held: WatchHolder | null = null;
    if (a.member || kind === CALL_LEG_KIND) {
      try { held = await store.holderOf(watchKey); } catch { ok = false; continue; }
      // A key whose item is gone or names another room still leaves this room's list; one naming another member stays.
      if (a.member && held && held.room === a.room && held.member !== a.member) continue;
    }
    if (kind === CALL_LEG_KIND && held && held.room === a.room && a.hangUp) {
      try { await a.hangUp(id, a.room); } catch { ok = false; }
    }
    if (!(await store.release(watchKey, a.room, ref))) ok = false;
  }
  return ok;
}

/** A listed key's kind and id. */
function splitRef(ref: string): [string, string] {
  const at = ref.indexOf('#');
  return at > 0 ? [ref.slice(0, at), ref.slice(at + 1)] : ['', ''];
}
