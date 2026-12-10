/**
 * A task a workflow assigned to the signed-in person (ADR-063 decision 2): `POST /tasks/advance` on the person API
 * (`backend/lambda/src/user-tasks-api.ts`). The person is the caller the edge authorizer resolved, so nothing here names
 * whose choice it is; the server takes it only for the task's current assignee, in the state the card was drawn for,
 * and only a choice that state declares.
 */
import { personUrl } from '@ae/shared';

// THE CARD'S SHAPE, ITS PARSER AND ITS ADVANCE CALL are shared with the widget (`@ae/shared/services/taskCard.ts`), so a card
// means the same thing on either surface. This module adds the chat app's own bearer and its document calls.
import { advanceTask, TaskCardError, type TaskCardOnMessage } from '@ae/shared/services/taskCard.ts';
export { FORM_ANSWER_CHOICE, taskCardFromMetadata, TaskCardError, type FormFieldOnCard, type TaskCardOnMessage } from '@ae/shared/services/taskCard.ts';

/** One version of the document a task approves: the delivered draft, or one its approver attached. */
export interface TaskDocumentOnCard { fileKey: string; name: string; by: string; at?: string }

/** Take one choice on a task's card. Resolves to the state the task moved to. */
export function chooseOnTaskCard(channelArn: string, card: TaskCardOnMessage, choice: string, answers?: Record<string, string | number | boolean>, document?: string): Promise<{ state: string }> {
  return advanceTask(localStorage.getItem('idToken'), { channelArn, taskId: card.id, state: card.state, choice, answers, document });
}

/**
 * A DECISION TAKEN FROM THE PINNED BAND: the person confirmed it there, so a choice that would end its run mid-way
 * is not asked again. The task service holds the press to the step's deciding roles, read from the conversation's record.
 */
export function decideFromBand(channelArn: string, decision: { taskId: string; state: string }, choice: string): Promise<{ state: string }> {
  return advanceTask(localStorage.getItem('idToken'), { channelArn, taskId: decision.taskId, state: decision.state, choice, confirmed: true });
}

/** The versions of the document a task approves, oldest first, or one attached by its approver. */
async function documentsCall(url: string, body: Record<string, unknown>): Promise<TaskDocumentOnCard[]> {
  const token = localStorage.getItem('idToken');
  if (!token) throw new TaskCardError('UNAUTHENTICATED', 'Not authenticated');
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
  });
  const out = await resp.json().catch(() => ({})) as { documents?: TaskDocumentOnCard[]; code?: string; error?: string };
  if (!resp.ok) throw new TaskCardError(out.code || `HTTP_${resp.status}`, out.error || resp.statusText);
  return Array.isArray(out.documents) ? out.documents : [];
}

export const readTaskDocuments = (channelArn: string, taskId: string) => documentsCall(personUrl('/tasks/documents'), { channelArn, taskId });
export const attachTaskDocument = (channelArn: string, taskId: string, fileKey: string, name: string) =>
  documentsCall(personUrl('/tasks/documents/add'), { channelArn, taskId, fileKey, name });
/** Ask the assistant that drafted the document to revise it; its revision arrives as the next version. */
export const reviseTaskDocument = (channelArn: string, taskId: string, instructions: string) =>
  documentsCall(personUrl('/tasks/documents/revise'), { channelArn, taskId, instructions });
