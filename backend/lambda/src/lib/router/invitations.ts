/**
 * An invitation as the router reads it: the token store's record of an invitation this classification sent, verified
 * against the event that names it, and what a run started by it is told.
 */
import { INVITATION_ID } from '../event-workflow.js';
import { INVITATION_KEY, pendingInvitation, type InvitationRecord } from '../invitations.js';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { STATIC_CLASSIFICATION, INVITATIONS_TABLE, routingDdb } from './router-env.js';
import type { RouterGateHeld } from './workflow-engine.js';
import { declaredWorkflowOn } from '../event-workflow.js';
import type { InvitationSentNaming } from '../say-through-router.js';
import { getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { scheduleInvitationDeadline } from './deadlines.js';
import { runnerOf } from './workflow-runs.js';
import { runWorkflowFor } from './workflow-engine.js';
import { eventWorkflowOwner } from './workflow-runs.js';


let invitationsDoc: DynamoDBDocumentClient | null = null;
/** The token store's sparse invitation index is read through this, as the router reads no other token. */
export const invitationsDocOf = (): DynamoDBDocumentClient => (invitationsDoc ??= DynamoDBDocumentClient.from(routingDdb));


/**
 * THE INVITATION AN EVENT NAMES, AS ITS RECORD HOLDS IT: one of this conversation's invitations, at this router's
 * classification, still pending (`pendingInvitation`). With the record's key, which `invitation-sent` carries from the
 * function that has just written it, the record is read by that key, strongly consistent, so a fresh invitation is never
 * missed; otherwise through the sparse index that lists a conversation's invitations and holds no token, to its end. A
 * read that fails verifies nothing.
 */
export async function verifyInvitationEvent(channelArn: string, invitationId: string, invitationKey?: string): Promise<{ record: InvitationRecord } | { refused: string }> {
  if (!INVITATIONS_TABLE) return { refused: 'unreadable: no token store is named' };
  if (!INVITATION_ID.test(invitationId)) return { refused: 'unknown' };
  if (invitationKey !== undefined && !INVITATION_KEY.test(invitationKey)) return { refused: 'unknown' };
  try {
    return await pendingInvitation(invitationsDocOf(), INVITATIONS_TABLE, channelArn, invitationId, STATIC_CLASSIFICATION, Math.floor(Date.now() / 1000), invitationKey);
  } catch (err) {
    return { refused: `unreadable: ${(err as Error)?.name || 'error'}` };
  }
}


/**
 * What a narrowed agent step at an invitation's event reads as data (ADR-061 decision 8, rule 6): the names the record
 * carries, the conversation's title and the reason the inviter gave, and the invitation's expiry. Never a send's values.
 */
export function invitationPromptOf(record: InvitationRecord): NonNullable<RouterGateHeld['invitationPrompt']> {
  const values: Record<string, string> = {
    ...(record.inviteeName ? { invitee: String(record.inviteeName).slice(0, 100) } : {}),
    ...(record.inviterName ? { inviter: String(record.inviterName).slice(0, 100) } : {}),
    ...(record.conversationName ? { title: String(record.conversationName).slice(0, 200) } : {}),
    ...(record.reason ? { reason: String(record.reason).slice(0, 280) } : {}),
  };
  return { values, expiresAt: record.expiresAt };
}


/** The held values a run at an invitation's events starts from, read from the verified record. */
export function invitationHeld(record: InvitationRecord): RouterGateHeld {
  return {
    ...(record.conversationType ? { conversationType: record.conversationType } : {}),
    ...(record.reason ? { invitationReason: record.reason } : {}),
    ...(record.participantRole ? { invitationRole: record.participantRole } : {}),
    invitationPrompt: invitationPromptOf(record),
  };
}

/**
 * `invitation-sent`, VERIFIED BEFORE ANYTHING RUNS (ADR-061 decision 1): the conversation is this router's
 * classification, the invitation's record exists, names this conversation at this classification, and is still
 * pending, and the room's primary is one of this classification's assistants. The invitee and the inviter are the
 * record's, never the payload's, which carries ids alone. Then two things, each only where the primary's served version
 * declares it: the deadline `invitation-unredeemed` is scheduled (`scheduleInvitationDeadline`), and the workflow on
 * `invitation-sent` runs (`declaredWorkflowOn`), each in a conversation of a type it declares. A refusal is logged by
 * reason and conversation, never by person.
 */
export async function handleInvitationSent(req: InvitationSentNaming): Promise<{ ran: boolean; reason?: string; deadline?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][event] invitation-sent refused', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const channelArn = typeof req?.channelArn === 'string' ? req.channelArn : '';
  const invitationId = typeof req?.invitationId === 'string' ? req.invitationId : '';
  // THE RECORD'S KEY, when the invitations function named it: read strongly consistent, because the record was written
  // a moment ago and the index may not show it yet. A key that is not an invitation's is malformed.
  const invitationKey = typeof req?.invitationKey === 'string' ? req.invitationKey : undefined;
  if (req?.event !== 'invitation-sent' || !channelArn || !INVITATION_ID.test(invitationId)) return refuse('malformed');
  if (invitationKey !== undefined && !INVITATION_KEY.test(invitationKey)) return refuse('malformed');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  const invitation = await verifyInvitationEvent(channelArn, invitationId, invitationKey);
  if ('refused' in invitation) {
    console.warn('[Router][SecurityEvent] invitation-sent names no pending invitation of this conversation; nothing runs', {
      refused: invitation.refused, channelArn, classification: STATIC_CLASSIFICATION,
    });
    return { ran: false, reason: `the invitation is ${invitation.refused}` };
  }
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][event]', { conversationType: invitation.record.conversationType });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn).catch(() => undefined);
  const { record } = invitation;
  const deadline = await scheduleInvitationDeadline(record, served?.version.eventWorkflows);
  const declared = declaredWorkflowOn(served?.version.eventWorkflows, 'invitation-sent');
  if (!declared) return { ran: false, reason: 'no workflow', deadline };
  const { name, workflow: wf } = declared;
  if (wf.types?.length && !wf.types.includes(record.conversationType)) return { ran: false, reason: 'no workflow for this type', deadline };
  const out = await runWorkflowFor(name, wf, {
    event: 'invitation-sent', channelArn, eventPerson: record.personArn, invitationId: record.invitationId, inviter: record.inviterArn, values: {},
  }, runnerOf(owner.botArn, assistant.profile.name, served),
  invitationHeld(record));
  return { ...out, deadline };
}
