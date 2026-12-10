/**
 * A PERSON'S OPEN SUBJECT OFFER, READ (WT89): whether a task is one, and the one a person holds in a room. Its own module so
 * the turn function reads an offer without reaching the workflow engine that raises one (DESIGN-ROUTER-DECOMPOSITION section 6).
 */
import { machinesForTask } from '../version-machines.js';
import { getTask } from '../task-store.js';
import { type UserTask } from '../task-tracking.js';
import type { Task } from '../task-tracking.js';
import { type SubjectOffer } from '../live-drift-flow.js';
import { advanceAsAssignee } from '../task-store.js';
import type { OfferAnswered } from '../live-drift-flow.js';

/** An open offer of a subject change: its task, where it waits, and what the run recorded. */
export interface OpenSubjectOffer extends SubjectOffer { channelArn: string; state: string }


/** Whether a task's current state offers `move` and `keep`, read from what the state declares and never a machine's name. */
export function offersMoveOrKeep(t: Parameters<typeof machinesForTask>[0] & { taskType?: string; taskState?: string }): boolean {
  if (!t?.taskType || !t.taskState) return false;
  const choices = machinesForTask(t)[t.taskType]?.states?.[t.taskState]?.choices ?? [];
  return choices.includes('move') && choices.includes('keep');
}


/** IS THIS TASK AN OFFER A REPLY ANSWERS (WT89)? One a `subject-changed` run opened whose state offers the two, so a version's own offer machine is answered as the platform's is. */
export function isSubjectOffer(t: Task): boolean {
  return t.workflowRun?.event === 'subject-changed' && offersMoveOrKeep(t);
}


/**
 * The person's open offer in this conversation, from the live work the turn already read for them: a workflow task here
 * whose state offers move and keep, read in full once to confirm it is a subject change's and to take what its run recorded.
 */
export async function openSubjectOfferOf(live: readonly UserTask[] | undefined, personId: string, channelArn: string): Promise<OpenSubjectOffer | undefined> {
  // EVERY TASK OFFERING THE TWO IS READ UNTIL ONE IS THIS PERSON'S SUBJECT CHANGE, since another workflow's may be listed first.
  let t: Task | null = null;
  for (const m of live ?? []) {
    if (m.channelArn !== channelArn || !m.taskId.startsWith('evt-') || !offersMoveOrKeep(m)) continue;
    const read = await getTask(m.taskId, channelArn);
    if (read && isSubjectOffer(read) && read.assigneeType === 'user' && read.assigneeId === personId) { t = read; break; }
  }
  if (!t) return undefined;
  const v = t.workflowRun?.values ?? {};
  if (!t.taskState || typeof v.message !== 'string') return undefined;
  return {
    taskId: t.taskId, channelArn: t.channelArn, state: t.taskState, originatingMessageId: v.message,
    kind: v.kind === 'redirect' ? 'redirect' : 'confirm',
    ...(t.createdAt ? { createdAt: t.createdAt } : {}),
    ...(typeof v.driftEvent === 'string' ? { driftEventId: v.driftEvent } : {}),
    ...(typeof v.correlation === 'string' ? { correlationId: v.correlation } : {}),
    ...(v.private === '1' ? { privateMessage: true } : {}),
  };
}


/**
 * THE PERSON'S ANSWER TO THEIR OFFER (WT89), relayed to their task as a card press is (`advanceAsAssignee`): the task service
 * takes it only for the task's assignee, in the state the offer was read in, along a choice that state declares, and closes
 * the task. A move goes on IN THIS TURN (`move`, the workflows function's), so it is made and said before the turn ends and only
 * a real failure is told; a kept subject is the task service's to continue, so the reply waits on nothing.
 */
export async function answerSubjectOffer(
  offer: OpenSubjectOffer, personId: string, answer: 'move' | 'keep', messageId: string,
  move: (offer: { channelArn: string; taskId: string }) => Promise<OfferAnswered>,
): Promise<OfferAnswered> {
  const relayed = await advanceAsAssignee({
    taskId: offer.taskId, channelArn: offer.channelArn, callerPersonId: personId, state: offer.state, choice: answer,
    ...(messageId ? { messageId } : {}),
    ...(answer === 'move' ? { continuedByCaller: true } : {}),
  });
  // A YES THE SERVICE COULD NOT TAKE IS A FAILED MOVE, said as one. Any other refusal means no offer is open to answer.
  if (!relayed.ok) return relayed.error === 'REFUSED' && answer === 'move' ? 'not-moved' : 'gone';
  if (answer === 'keep') return 'kept';
  return move({ channelArn: offer.channelArn, taskId: offer.taskId });
}
