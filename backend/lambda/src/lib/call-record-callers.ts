/**
 * WHO MAY ASK A CLASSIFICATION'S ROUTER FOR A CALL'S RECORD (DESIGN-TELEPHONY section 4), BY THE ALIAS IT IS GRANTED.
 *
 * A call's transcript conversation is opened, and its ended card posted and its summary turn dispatched, by the classification's
 * router, asked by the Twilio ingress of that classification's connector. The router carries one alias for it
 * (`CALL_RECORD_ALIAS`), created only where a declared twilio connector names the classification, and only the ingress's role is
 * granted the invoke on that alias by its qualified name. Lambda names the alias an invoke came through in
 * `context.invokedFunctionArn`: the router serves a call's record only through the alias, and the alias serves nothing else.
 *
 * The request decides nothing. It names a conversation and a call, and the router reads every fact it acts on itself: the
 * conversation's tags and type, the call's legs from their watch items, and the call's record on its transcript conversation's
 * row. The same mechanism as `creator-callers.ts`.
 *
 * Shared by the stack, which creates the alias and grants it, by the ingress, which invokes it, and by the router, which reads it.
 */
import { invokedAliasOf } from './profile-direct-callers.js';

/** The router's alias the Twilio ingress asks a call's record through, and the only one that serves it. */
export const CALL_RECORD_ALIAS = 'call-record';

/**
 * What the ingress asks: the call started (open its transcript conversation), ended (its card and summary), or came in from a
 * known number and was consented (`inbound`: route it to the classification's contact center).
 */
export interface CallRecordRequest {
  aeCall: { event: 'started' | 'ended' | 'inbound'; room: string; callId: string };
}

/** Whether an event is a call's record asked of the router. */
export const isCallRecordRequest = (event: unknown): event is CallRecordRequest =>
  !!event && typeof event === 'object' && !!(event as { aeCall?: unknown }).aeCall && typeof (event as { aeCall?: unknown }).aeCall === 'object';

/**
 * Why the router refuses this invoke on account of the alias it came through, or undefined when it may serve it: a call's record
 * through anything but the call-record alias is `NOT_THE_INGRESS`, and anything else through that alias is `CALL_RECORD_ONLY`.
 */
export function callRecordAliasRefusal(isCallRecord: boolean, invokedFunctionArn: string | undefined): 'NOT_THE_INGRESS' | 'CALL_RECORD_ONLY' | undefined {
  const viaAlias = invokedAliasOf(invokedFunctionArn) === CALL_RECORD_ALIAS;
  if (isCallRecord && !viaAlias) return 'NOT_THE_INGRESS';
  if (!isCallRecord && viaAlias) return 'CALL_RECORD_ONLY';
  return undefined;
}
