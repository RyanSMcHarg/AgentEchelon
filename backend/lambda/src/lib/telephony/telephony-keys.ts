/**
 * THE KEYS A CONVERSATION WATCHES FOR TELEPHONY (DESIGN-TELEPHONY section 7): an index from what the phone network signs to
 * (conversation, member), and never a record of what was said. Each is a watched key (`refWatchKey(classification, kind, id)`):
 *  - an SMS ROUTE (`sms-route`): the pool number a recipient is texted from and the salted hash of the recipient's own number,
 *    written `<pool number digits>:<hash>`, so an inbound text is resolved by the number it was sent TO together with the
 *    number it came FROM, and a number is never stored;
 *  - a CALL LEG (`call-leg`): the provider's call id, one per party, written before the call is placed.
 * Both ids fit `REF_ID` (`[A-Za-z0-9._:/-]`): the `+` of an E.164 number is dropped, and `#` never appears.
 *
 * Pure: the salt comes from the caller, which reads the connector's own salt.
 */
import { createHmac } from 'crypto';
import { E164 } from '../../../../lib/config/connectors';
import { REF_ID, refKey } from '../../../../lib/config/event-openers';

export const SMS_ROUTE_KIND = 'sms-route';
export const CALL_LEG_KIND = 'call-leg';

/** A Twilio call id. */
export const CALL_SID = /^CA[0-9a-f]{32}$/;

/** The salted hash a member's number is keyed by: 32 hex digits, never reversible to the number without the salt. */
export function numberHash(salt: string, number: string): string {
  if (!salt) throw new Error('numberHash: no salt');
  if (!E164.test(number)) throw new Error('numberHash: not an E.164 number');
  return createHmac('sha256', salt).update(`number:${number}`).digest('hex').slice(0, 32);
}

/** An SMS route's id: the pool number's digits and the recipient's number hash. Undefined for a malformed part. */
export function smsRouteId(poolNumber: string, recipientHash: string): string | undefined {
  if (!E164.test(poolNumber) || !/^[0-9a-f]{32}$/.test(recipientHash)) return undefined;
  const id = `${poolNumber.slice(1)}:${recipientHash}`;
  return REF_ID.test(id) ? id : undefined;
}

/** The parts of an SMS route's id, or null for an id that is not one. */
export function parseSmsRouteId(id: string): { poolNumber: string; recipientHash: string } | null {
  const m = /^([1-9]\d{6,14}):([0-9a-f]{32})$/.exec(id);
  return m ? { poolNumber: `+${m[1]}`, recipientHash: m[2] } : null;
}

/** A call leg's id: the provider's call id, or undefined for one that is not a Twilio call id. */
export function callLegId(callSid: string): string | undefined {
  return CALL_SID.test(callSid) ? callSid : undefined;
}

/** The key as the conversation's row lists it (`watchedRefs`). */
export const smsRouteRef = (id: string): string => refKey(SMS_ROUTE_KIND, id);
export const callLegRef = (id: string): string => refKey(CALL_LEG_KIND, id);
