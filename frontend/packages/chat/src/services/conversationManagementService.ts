/**
 * Conversation management service — moderator archive, member removal, self-leave.
 *
 * Calls the backend conversation-management Lambda (SPEC-CONVERSATION-ARCHIVE-AND-
 * MEMBERSHIP.md, ADR-017). These are membership mutations a non-admin moderator
 * cannot do on the chat plane, so they go server-side where the moderator check +
 * app-instance-admin bearer live. Never a local-only state change (that would
 * silently not persist, like the old deleteConversation).
 *
 * The routes are on the person API (VITE_PERSON_API_URL), under
 * /conversations/{archive,remove-member,leave}.
 */
import { personUrl } from '@ae/shared';

function getIdToken(): string {
  const idToken = localStorage.getItem('idToken');
  if (!idToken) throw new Error('Not authenticated');
  return idToken;
}

async function post(url: string, body: Record<string, unknown>): Promise<any> {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${getIdToken()}`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => ({ error: `HTTP ${response.status}` }));
    throw new Error(detail.error || `Request failed: ${response.status}`);
  }
  return response.json().catch(() => ({}));
}

/** Archive a conversation for everyone (moderator only). Read-only + hidden thereafter. */
export async function archiveConversation(channelArn: string): Promise<void> {
  await post(personUrl('/conversations/archive'), { channelArn });
}

/** Remove one member from a conversation (moderator only; never the assistant). */
export async function removeConversationMember(channelArn: string, memberArn: string): Promise<void> {
  await post(personUrl('/conversations/remove-member'), { channelArn, memberArn });
}

/** Leave a conversation (any member; removes only the caller's own membership). */
export async function leaveConversation(channelArn: string): Promise<void> {
  await post(personUrl('/conversations/leave'), { channelArn });
}

/** One phone participant of the conversation's call, as its host's call view lists it. */
/** A live leg of the conversation's call, with whether the connector holds it muted now (absent where that could not be read). */
export interface LiveCallLeg { callSid: string; member: string; consented: boolean; muted?: boolean }

/** The conversation's phone participants (its host alone; the server refuses anyone else). */
export async function listCallLegs(channelArn: string): Promise<LiveCallLeg[]> {
  const out = await post(personUrl('/conversations/call-legs'), { channelArn });
  return Array.isArray(out?.legs) ? out.legs : [];
}

/** Mute or unmute one phone participant of the conversation's call (its host alone). */
export async function muteCallLeg(channelArn: string, callSid: string, muted: boolean): Promise<void> {
  await post(personUrl('/conversations/call-leg-mute'), { channelArn, callSid, muted });
}
