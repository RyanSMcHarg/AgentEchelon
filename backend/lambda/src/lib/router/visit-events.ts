/**
 * A VISIT'S EVENTS (DESIGN-PROCESSES section 14.2): `registered` and `visit-became-person`, named by the visitor classification's
 * creator for its own visitor's conversation, each verified against the conversation before the version's workflow on it runs.
 *
 * Only a router of an outside classification runs them, only in a conversation of its own classification, and only in a visitor's
 * conversation (`guest-visitor`, read from the conversation's own context row). The person is an AppInstanceUser of this instance
 * and the path one of the declared two; every value is a platform value, so nothing a person typed reaches the run. The run is
 * synchronous: a hand-off its workflow puts is put before the creator answers the claim or the bind.
 */
import { GUEST_VISITOR_TYPE } from '../../../../lib/config/conversation-types';
import { defaultProfileRegistry as profiles } from '../../../../lib/profile-registry';
import { declaredWorkflowOn, isVisitEvent, MAX_VISIT_MESSAGES_COUNTED, VISIT_PATHS, type WorkflowEvent } from '../event-workflow.js';
import type { VisitEventNaming } from '../say-through-router.js';
import { getChannelContext } from '../channel-context-client.js';
import { isPersonArn, personIdFromArn, userArnFor } from '../person-arn.js';
import { STATIC_CLASSIFICATION, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { eventWorkflowOwner, runnerOf } from './workflow-runs.js';
import { runWorkflowFor } from './workflow-engine.js';

/** Why a visit's naming starts no run, or undefined where its shape is one this router takes. Values only, nothing read. */
export function visitNamingProblem(req: Partial<VisitEventNaming> | undefined, appInstanceArn: string): string | undefined {
  if (!req || !isVisitEvent(req.event as WorkflowEvent)) return 'malformed';
  if (typeof req.channelArn !== 'string' || !appInstanceArn || !req.channelArn.startsWith(`${appInstanceArn}/channel/`)) return 'the conversation is not one of this instance';
  if (typeof req.personArn !== 'string' || !isPersonArn(req.personArn) || !req.personArn.startsWith(userArnFor(appInstanceArn, ''))) return 'the person is not an AppInstanceUser of this instance';
  if (!(VISIT_PATHS as readonly unknown[]).includes(req.path)) return 'the path is not a declared one';
  if (req.visitStartedAt !== undefined && (typeof req.visitStartedAt !== 'string' || Number.isNaN(Date.parse(req.visitStartedAt)))) return 'the visit\'s start is not a time';
  if (req.messages !== undefined && !(Number.isInteger(req.messages) && req.messages >= 0 && req.messages <= MAX_VISIT_MESSAGES_COUNTED)) return 'the message count is out of bounds';
  return undefined;
}

export async function handleVisitEvent(req: VisitEventNaming): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][visit-event] the visit event starts nothing here', { event: req?.event, reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const problem = visitNamingProblem(req, process.env.APP_INSTANCE_ARN ?? '');
  if (problem) return refuse(problem);
  // A VISIT IS AN OUTSIDE CLASSIFICATION'S ALONE: a members router holds no visitor's conversation.
  if (!profiles.outsideClassificationValues().includes(STATIC_CLASSIFICATION)) return refuse('this router holds no visitor\'s conversation');
  if ((await resolveChannelClassificationTag(req.channelArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  const type = (await getChannelContext(req.channelArn, { consistent: true }).catch(() => null))?.conversationType;
  if (type !== GUEST_VISITOR_TYPE) return refuse('the conversation is not a visitor\'s');
  const owner = await eventWorkflowOwner(req.channelArn, '[Router][visit-event]', { conversationType: type });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, req.channelArn).catch(() => undefined);
  const declared = declaredWorkflowOn(served?.version.eventWorkflows, req.event);
  if (!declared) return { ran: false, reason: 'no workflow' };
  if (!declared.workflow.types?.includes(GUEST_VISITOR_TYPE)) return refuse('the workflow runs in another type of conversation');
  const out = await runWorkflowFor(declared.name, declared.workflow, {
    event: req.event, channelArn: req.channelArn, eventPerson: req.personArn,
    values: {
      // THE NEW PERSON, as the hand-off's `person` field names them (`event:person`): their AppInstanceUser id, read from the
      // naming the creator verified, never from anything typed.
      person: personIdFromArn(req.personArn) ?? '',
      path: req.path,
      ...(req.visitStartedAt ? { visitStartedAt: new Date(req.visitStartedAt).toISOString() } : {}),
      ...(req.messages !== undefined ? { messages: String(req.messages) } : {}),
    },
  }, runnerOf(owner.botArn, assistant.profile.name, served), { conversationType: type });
  return { ran: out.ran };
}
