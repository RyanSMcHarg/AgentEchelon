/**
 * THE OPAQUE TOKEN A ZOOM MEETING'S TOPIC CARRIES, from the conversation's id and the connector's: Zoom and every participant see it,
 * and no conversation id. The relay recomputes it for the conversation the meeting's watch names, and acts only where Zoom's event
 * carries the same topic, so a meeting's events and transcript reach the conversation it was created for and no other.
 *
 * SERVER ONLY, AND ITS OWN MODULE FOR THAT REASON: it hashes with Node's `crypto`, and `outbound.ts`, which checks the topic's
 * shape, is also read by the admin console's build through the workflow definitions, where Node's `crypto` does not exist.
 */
import { createHash } from 'crypto';

export function zoomMeetingTopic(connectorId: string, conversationId: string): string {
  return `[agentechelon] call=${createHash('sha256').update(`zoom-topic#${connectorId}#${conversationId}`).digest('hex').slice(0, 24)}`;
}
