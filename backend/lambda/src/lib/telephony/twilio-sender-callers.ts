/**
 * WHO MAY ASK A TWILIO CONNECTOR'S SENDER FOR WHAT (DESIGN-TELEPHONY section 2). The sender (`twilio-sender.ts`) is invoked only
 * through one alias per caller, and each alias serves only the operations its caller makes:
 *  - `notify`, the notification bridge: a text to a member on its route, a call leg to a member, the end of a leg it placed, and the
 *    live calls the call cap counts;
 *  - `router`, the router of the connector's classification: a connected agent's leg, and the end of a held caller's leg, with the
 *    callback line said on it first (`sayAndHangUp`);
 *  - `conversation`, conversation management: the end of a leg as a member leaves or the conversation archives, and a host's mute
 *    of a phone participant and the read of who is muted.
 *  - `verify`, the registration writer (`guest-upgrade.ts`): one call that says a phone verification code to the number a claimed
 *    registration holds, for the account that claimed it.
 * Each caller's role is granted `lambda:InvokeFunction` on its own alias's qualified ARN alone, and the sender refuses an operation
 * its alias does not serve, and any invoke that names no alias.
 */
import type { SenderOp } from './twilio-rest.js';
import { hourBucket } from './call-limits.js';

export const TWILIO_SENDER_ALIASES = {
  notify: ['sendSms', 'createCall', 'endCall', 'liveCallSids'],
  router: ['createCall', 'endCall', 'sayAndHangUp'],
  conversation: ['endCall', 'muteParticipant', 'conferenceMutes'],
  verify: ['verifyCall'],
} as const satisfies Record<string, readonly SenderOp[]>;

export type TwilioSenderAlias = keyof typeof TWILIO_SENDER_ALIASES;

/** Whether the alias an invoke arrived on serves this operation. An unknown alias, `$LATEST` and a bare version serve none. */
export function aliasServes(alias: string, op: string): boolean {
  return Object.prototype.hasOwnProperty.call(TWILIO_SENDER_ALIASES, alias)
    && (TWILIO_SENDER_ALIASES[alias as TwilioSenderAlias] as readonly string[]).includes(op);
}

/** The qualified ARN a caller invokes the sender by: the sender's function ARN and the caller's own alias. */
export const twilioSenderAliasArn = (senderArn: string, alias: TwilioSenderAlias): string => `${senderArn}:${alias}`;

/** The key of a leg the sender placed, in the abuse-controls table. */
export const placedLegKey = (connectorId: string, callSid: string): string => `twilio-leg#${connectorId}#${callSid}`;
/** The sender's counter row of a connector's texts in one hour. */
export const textsKey = (connectorId: string, at: number): string => `sms-sends#${connectorId}#${hourBucket(at)}`;
/** The most verification calls one number is placed in a day, whoever asks: a number is not called over and over (SPEC-TELEPHONY FR20). */
export const VERIFY_CALLS_PER_NUMBER_PER_DAY = 3;
/** The sender's counter row of the verification calls one number (by its salted hash) was placed in one day. */
export const verifyCallsKey = (connectorId: string, numberHash: string, at: number): string => `verify-calls#${connectorId}#${numberHash}#${Math.floor(at / 86_400_000)}`;
