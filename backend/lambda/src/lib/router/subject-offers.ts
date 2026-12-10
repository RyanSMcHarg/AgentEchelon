/**
 * A subject offer: the task that asks a person whether their message moves to a conversation of its own, read back
 * from the store, raised when the subject changed, and answered by the person's move or keep.
 */
import { subjectChangedWorkflowOf } from '../event-workflow.js';
import { type SubjectChange, type SubjectChangeRaised, type OfferAnswered } from '../live-drift-flow.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { runnerOf } from './workflow-runs.js';
import { runWorkflowFor, handleTaskNaming } from './workflow-engine.js';


import { offersMoveOrKeep, isSubjectOffer, openSubjectOfferOf, type OpenSubjectOffer } from './subject-offer-reads.js';
export { offersMoveOrKeep, isSubjectOffer, openSubjectOfferOf, type OpenSubjectOffer };
/**
 * RAISE `subject-changed` (WT88) as the room's assistant: the version's workflow for the room's type, else the platform's
 * `drift`, run for the person whose message changed the subject. The run's values carry what detection found, and
 * whether the message was private, which keeps the offer and the move to its sender (WT92). WHAT THE RUN DID IS READ FROM
 * ITS OWN STEPS: an offer it opened, or the subject it moved. A run that did neither leaves the turn to be answered.
 */
export async function raiseSubjectChanged(args: {
  channelArn: string; botArn: string; assistant: string; senderArn: string; change: SubjectChange; privateMessage: boolean;
  conversationType?: string;
}): Promise<SubjectChangeRaised> {
  const served = await servedWelcomeVersion(args.assistant, args.channelArn).catch(() => undefined);
  const chosen = subjectChangedWorkflowOf(served?.version.eventWorkflows, args.conversationType);
  const { change } = args;
  const values: Record<string, string> = {
    message: change.messageId, kind: change.kind,
    ...(change.rivalConversationArn ? { rival: change.rivalConversationArn } : {}),
    ...(change.driftEventId ? { driftEvent: change.driftEventId } : {}),
    ...(change.correlationId ? { correlation: change.correlationId } : {}),
    ...(args.privateMessage ? { private: '1' } : {}),
  };
  const out = await runWorkflowFor(chosen.name, chosen.workflow, {
    event: 'subject-changed', channelArn: args.channelArn, eventPerson: args.senderArn, values,
    // A PRIVATE MESSAGE'S CHANGE IS A PRIVATE RUN: a step that would reach anyone but its sender is withheld (decision 8).
    ...(args.privateMessage ? { privateRun: true, requester: args.senderArn } : {}),
  }, runnerOf(args.botArn, args.assistant, served), args.conversationType ? { conversationType: args.conversationType } : {});
  if (!out.ran) return 'none';
  // AN OFFER IS A TASK STEP WITH A NOTICE, which validation holds to the sender: another kind of task tells them nothing.
  const opened = (taken: (step: typeof chosen.workflow.states[string] | undefined) => boolean) => out.steps.some((st) => st.outcome === 'opened' && taken(chosen.workflow.states[st.step]));
  return opened((d) => !!d?.open) ? 'moved' : opened((d) => !!d?.task?.notice) ? 'offered' : 'none';
}


/**
 * A PERSON'S YES TO THEIR OFFER, MOVED (WT89): the task service took the answer for the offer's task and left its continuation to
 * the caller, so the run waiting on it goes on here, on the workflows function, in the turn that answered
 * (DESIGN-ROUTER-DECOMPOSITION section 5). Only a real failure is told.
 */
export async function moveOfferedSubject(offer: { channelArn: string; taskId: string }): Promise<OfferAnswered> {
  const went = await handleTaskNaming({ kind: 'settled', channelArn: offer.channelArn, taskId: offer.taskId });
  return went.ran && !went.moveFailed ? 'moved' : 'not-moved';
}
