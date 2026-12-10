/**
 * THE SEND RECORD (SPEC-CONNECTORS FR8; ADR-069 decisions 6 and 7): one item per outbound send, written by the connector's sender
 * before it calls the vendor, in the connector receiver's own table, beside the record of every vendor event. Each key starts with `#`, which no connector id does, so none is ever a vendor event's key (`<connector>#<event id>`).
 *
 *  - `#send#<connector>#<send id>`: the send itself (connector, event, record id, the expected echo, the run and step, who decided,
 *    and the outcome once known). The send id is derived from the connector, the run, the step and the event (and the record, for
 *    an event sent for each watched record), never taken from a caller, so a retried step finds the record it already wrote and the
 *    vendor is called once per record.
 *  - `#echo#<connector>#<record id>#<echo type>`: how many sends of that change to that record are awaiting their echo, and when the
 *    last was made. The receiver takes one from it for each vendor event it matches inside the window, and records that event as
 *    the platform's own change, so nothing moves on it. A send the vendor refused gives its count back.
 *
 * These are the analytics source for outbound sends and their echoes: nothing counts them a second time (tenet D7).
 */
import { createHash } from 'crypto';

/** How long after a send its echo is recognized. A vendor event of that change to that record inside it is the platform's own. */
export const ECHO_WINDOW_SECONDS = 15 * 60;
/** How long a send record is kept: the receiver's replay window, so the analytics of a week can read it. */
export const SEND_RECORD_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * A send's id: the connector, the run, the step and the event, hashed. The same step of the same run is the same send. An event sent
 * for each watched record (`each`, Zoom's `end_meeting`) adds the record id, so each record's send is its own and a retry of one
 * finds only that one; every other send's id is unchanged, so the records already written still match.
 */
export function sendIdOf(connectorId: string, runKey: string, step: string, event: string, eachRecordId?: string): string {
  const base = `${connectorId}\u0000${runKey}\u0000${step}\u0000${event}`;
  return createHash('sha256').update(eachRecordId === undefined ? base : `${base}\u0000${eachRecordId}`).digest('hex').slice(0, 32);
}

/**
 * THE ALIAS EACH CALLER INVOKES A SENDER THROUGH, and what it may ask: the classification's router alone, through `router`, for the
 * connector's declared events. IAM grants the router's role this qualified ARN and nothing else of the sender, and the handler serves
 * a request only through it, so an unqualified invoke, or one through any other alias, is refused.
 */
export const SENDER_ROUTER_ALIAS = 'router';

/** The most sends one connector makes in one window, every conversation together; past it, a send is refused (fail closed). */
export const SEND_RATE = { max: 60, windowSeconds: 10 * 60 } as const;

/** The counter of one connector's sends in one window. */
export const sendRateKey = (connectorId: string, windowStart: number): string => `#rate#${connectorId}#${windowStart}`;

export const sendRecordKey =(connectorId: string, sendId: string): string => `#send#${connectorId}#${sendId}`;
export const echoIndexKey = (connectorId: string, recordId: string, echoType: string): string => `#echo#${connectorId}#${recordId}#${echoType}`;
