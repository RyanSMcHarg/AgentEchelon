/**
 * A DEPLOYMENT'S SPEND LIMITS ON CALLS (DESIGN-TELEPHONY section 4; SPEC-TELEPHONY FR20), declared on its twilio connector
 * (`telephony.limits`) and applied before any new call is dialed or answered:
 *  - A CIRCUIT BREAKER ON CALL MINUTES PER HOUR. Every leg's minutes are counted into the hour they ended in (the abuse-controls
 *    table's `call-minutes#` row of the connector and the hour, expiring by the table's TTL). Once the hour's minutes reach the
 *    limit, the breaker is open for the rest of the hour. An operator opens it at any time by the connector's `call-breaker`
 *    parameter in SSM, as the ingress's kill switch is turned, and closes it the same way.
 *  - A CAP ON CONCURRENT CALLS: the account's legs in progress or ringing, two to a call, counting only the legs the platform
 *    watches (`watchedLiveLegs`), so a call the account carries for anything else never blocks one, and a watched key whose call
 *    has ended never holds a place.
 * A limit that cannot be read refuses the call: a spend limit fails closed. The person who asked is told from a template, and
 * the operators by the admin notice path, once per hour per limit.
 *
 * Pure but for the readings, which the caller injects.
 */
import { addToCounter, readCounter } from '../guest-abuse.js';

/** What a deployment declares; absent, the defaults hold, so no deployment's calls are unlimited. */
export interface CallLimits {
  /** The most call minutes, every leg counted, the connector's account may carry in one clock hour. */
  callMinutesPerHour: number;
  /** The most calls in progress at once, a call being two legs. */
  concurrentCalls: number;
  /** How long a caller into support is held for an agent before the call ends with a callback (`call-hold`), in minutes. */
  holdMinutes: number;
  /** The most texts the connector's sender sends in one clock hour, every caller together (`twilio-sender.ts`). */
  textsPerHour: number;
}

export const DEFAULT_CALL_LIMITS: CallLimits = { callMinutesPerHour: 300, concurrentCalls: 5, holdMinutes: 5, textsPerHour: 300 };

/** The longest hold a connector may declare: a caller is never held longer than an hour. */
export const MAX_HOLD_MINUTES = 60;

/** Which limit refused a call. */
export type CallLimitRefusal = 'breaker-open' | 'minutes' | 'concurrent' | 'unreadable';

/** What a limit check reads: the breaker's switch, this hour's minutes, and the account's live legs. Each throws when unreadable. */
export interface CallLimitReadings {
  breakerOpen(): Promise<boolean>;
  minutesThisHour(): Promise<number>;
  liveLegs(): Promise<number>;
}

/** The hour a leg's minutes are counted in, as the counter row names it: `YYYYMMDDHH`, UTC. */
export const hourBucket = (at: number): string => new Date(at).toISOString().slice(0, 13).replace(/[-T]/g, '');

/** The counter row of a connector's call minutes in one hour. */
export const callMinutesKey = (connectorId: string, at: number): string => `call-minutes#${connectorId}#${hourBucket(at)}`;

/** A leg's minutes from its status callback's `CallDuration` (seconds): every started minute counts, nothing for an unanswered leg. */
export function legMinutes(callDuration: string | undefined): number {
  const seconds = Number(callDuration);
  return Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds / 60) : 0;
}

/**
 * WHETHER A NEW CALL MAY BE PLACED OR ANSWERED NOW: undefined when it may, else the limit that refuses it. `legs` is how many legs
 * the new call adds (two for a call between members, one for a caller answered while an agent is found).
 */
export async function callLimitRefusal(limits: CallLimits, read: CallLimitReadings, legs = 2): Promise<CallLimitRefusal | undefined> {
  try {
    if (await read.breakerOpen()) return 'breaker-open';
    if ((await read.minutesThisHour()) >= limits.callMinutesPerHour) return 'minutes';
    if ((await read.liveLegs()) + legs > limits.concurrentCalls * 2) return 'concurrent';
    return undefined;
  } catch {
    return 'unreadable';
  }
}

/** The limits a connector declares, each a positive whole number, the defaults for what it leaves out. */
export function callLimitsOf(declared: Partial<CallLimits> | undefined): CallLimits {
  const pick = (v: unknown, d: number) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : d);
  return {
    callMinutesPerHour: pick(declared?.callMinutesPerHour, DEFAULT_CALL_LIMITS.callMinutesPerHour),
    concurrentCalls: pick(declared?.concurrentCalls, DEFAULT_CALL_LIMITS.concurrentCalls),
    holdMinutes: Math.min(pick(declared?.holdMinutes, DEFAULT_CALL_LIMITS.holdMinutes), MAX_HOLD_MINUTES),
    textsPerHour: pick(declared?.textsPerHour, DEFAULT_CALL_LIMITS.textsPerHour),
  };
}

/** What the deployed limits read and write: the connector, its breaker's parameter, and the abuse-controls table's parameter. */
export interface CallLimitConfig { connectorId: string; breakerParameter: string; abuseTableParameter: string; limits?: Partial<CallLimits> }

/** The connector's call limits as a caller applies them: `refusal` before a new call, `charge` at a leg's end. */
export interface CallLimitGate {
  refusal(legs?: number): Promise<CallLimitRefusal | undefined>;
  charge(minutes: number): Promise<void>;
}

/** How many keys `watchedLiveLegs` reads at once. */
export const WATCHED_LEG_READS_AT_ONCE = 10;

/**
 * THE LIVE LEGS THE PLATFORM WATCHES: each call the account carries now whose id is a `call-leg` key a conversation watches, the keys
 * read `WATCHED_LEG_READS_AT_ONCE` at a time. A key that cannot be read throws, so the cap refuses rather than counting short.
 */
export async function watchedLiveLegs(io: { liveCallSids(): Promise<string[]>; watched(callSid: string): Promise<boolean> }): Promise<number> {
  const sids = await io.liveCallSids();
  let n = 0;
  for (let i = 0; i < sids.length; i += WATCHED_LEG_READS_AT_ONCE) {
    const watched = await Promise.all(sids.slice(i, i + WATCHED_LEG_READS_AT_ONCE).map((sid) => io.watched(sid)));
    n += watched.filter(Boolean).length;
  }
  return n;
}

/** The row's time to live: two hours past its hour, so a counter is never read after the hour it counts. */
const MINUTES_TTL_SECONDS = 2 * 3600;

/**
 * THE DEPLOYED LIMITS (`CallLimitGate`): the breaker's switch read from SSM at each check, this hour's minutes read from and added
 * to the connector's counter row, and the account's live legs the platform watches (`watchedLiveLegs`).
 */
export function callLimitGate(
  c: CallLimitConfig,
  io: {
    parameter(name: string): Promise<string>;
    table(): Promise<string>;
    doc: { send(command: unknown): Promise<any> };
    liveLegs(): Promise<number>;
    now?: () => number;
  },
): CallLimitGate {
  const limits = callLimitsOf(c.limits);
  const now = io.now ?? Date.now;
  return {
    refusal: (legs = 2) => callLimitRefusal(limits, {
      breakerOpen: async () => (await io.parameter(c.breakerParameter)).trim() === 'open',
      minutesThisHour: async () => {
        return readCounter(io.doc as never, { table: await io.table(), pk: callMinutesKey(c.connectorId, now()), field: 'minutes' });
      },
      liveLegs: io.liveLegs,
    }, legs),
    charge: async (minutes) => {
      if (!(minutes > 0)) return;
      const at = now();
      await addToCounter(io.doc as never, { table: await io.table(), pk: callMinutesKey(c.connectorId, at), field: 'minutes', by: minutes, expiresAt: Math.floor(at / 1000) + MINUTES_TTL_SECONDS });
    },
  };
}
