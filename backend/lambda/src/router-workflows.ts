/**
 * THE ROUTER'S WORKFLOWS FUNCTION (`RouterWorkflows`, DESIGN-ROUTER-DECOMPOSITION section 4): every workflow run of one
 * classification, the ones a turn starts included. It accepts only its own kinds, each verified against its record before
 * anything runs (ADR-061), and refuses any other payload before the registry or the integrations are read.
 *
 * Its kinds: an event a declared source names (`aeEvent`), a run's continuation (`aeEventContinue`), a task the task service
 * names (`aeTask`), a rule's or a watch's event (`aeRuleEvent`, `aeWatchEvent`), an alarm (`aeAlarm`), a deadline and its
 * cancel (`aeDeadline`, `aeDeadlineCancel`), a meeting's start, end and summary (`aeMeeting`, `aeMeetingSummary`), the
 * owner's answer to a meeting request (`aeMeetingAnswer`), a call's record through the `call-record` alias (`aeCall`), and a
 * turn's hand-offs (`aeTurnWelcome`, `aeTurnIntent`, `aeTurnPerson`, `aeTurnStage`, `aeTurnSubject`, `aeTurnOfferMove`).
 */
import { callRecordAliasRefusal, isCallRecordRequest } from './lib/call-record-callers.js';
import type { ConversationOpenedNaming, EventContinuation, InvitationSentNaming, PersonJoinedNaming, VisitEventNaming } from './lib/say-through-router.js';
import { handleVisitEvent } from './lib/router/visit-events.js';
import { handleTaskNaming, handleEventContinuation } from './lib/router/workflow-engine.js';
import { handleInvitationSent } from './lib/router/invitations.js';
import { handleAlarmStateChanged } from './lib/router/alarms.js';
import { handleCallRecord } from './lib/telephony/call-records.js';
import { handleMeetingLifecycle, handleMeetingSummaryWritten } from './lib/router/meetings.js';
import { handleMeetingAnswer } from './lib/router/meeting-answers.js';
import { handleDeadlineFired, handleDeadlineCancel } from './lib/router/deadlines.js';
import { handleRuleEvent, handleWatchEvent } from './lib/router/watch-events.js';
import { handlePersonJoined, handleConversationOpened } from './lib/router/person-events.js';
import {
  handleTurnWelcome, handleTurnIntent, handleTurnPerson, handleTurnStage, handleTurnSubject, handleTurnOfferMove,
} from './lib/router/turn-handoff-runs.js';
import { readRouterInputs, refuseEntry, released, entryKeyOf } from './lib/router/router-entry.js';
import { isWarmUp } from './lib/warm-up.js';

/**
 * What names an event to this router (ADR-061 decision 1): `conversation-opened` from the creator, `person-joined`
 * from each path that adds a person, `invitation-sent` from the invitations function, and a visit's `registered` and
 * `visit-became-person` from the visitor classification's creator (DESIGN-PROCESSES section 14.2).
 */
export interface EventNaming {
  aeEvent: ConversationOpenedNaming | PersonJoinedNaming | InvitationSentNaming | VisitEventNaming;
}

/** An event a declared source names, sent to the handler that verifies it. */
async function handleEventNaming(req: EventNaming['aeEvent']): Promise<{ ran: boolean; reason?: string; people?: string[] }> {
  if (req?.event === 'person-joined') return handlePersonJoined(req);
  if (req?.event === 'invitation-sent') return handleInvitationSent(req);
  if (req?.event === 'registered' || req?.event === 'visit-became-person') return handleVisitEvent(req);
  return handleConversationOpened(req as ConversationOpenedNaming);
}

/** Each kind this function serves, and the handler that verifies and runs it. */
const WORKFLOW_KINDS: Record<string, (body: never) => Promise<unknown>> = {
  aeEvent: (b: EventNaming['aeEvent']) => handleEventNaming(b),
  aeEventContinue: (b: EventContinuation) => handleEventContinuation(b),
  aeTask: (b: unknown) => handleTaskNaming(b),
  aeRuleEvent: (b: unknown) => handleRuleEvent(b),
  aeWatchEvent: (b: unknown) => handleWatchEvent(b),
  aeAlarm: (b: unknown) => handleAlarmStateChanged(b),
  aeDeadline: (b: unknown) => handleDeadlineFired(b),
  aeMeeting: (b: unknown) => handleMeetingLifecycle(b),
  aeMeetingSummary: (b: unknown) => handleMeetingSummaryWritten(b),
  aeMeetingAnswer: (b: unknown) => handleMeetingAnswer(b),
  aeTurnWelcome: (b: Parameters<typeof handleTurnWelcome>[0]) => handleTurnWelcome(b),
  aeTurnIntent: (b: Parameters<typeof handleTurnIntent>[0]) => handleTurnIntent(b),
  aeTurnPerson: (b: Parameters<typeof handleTurnPerson>[0]) => handleTurnPerson(b),
  aeTurnStage: (b: Parameters<typeof handleTurnStage>[0]) => handleTurnStage(b),
  aeTurnSubject: (b: Parameters<typeof handleTurnSubject>[0]) => handleTurnSubject(b),
  aeTurnOfferMove: (b: Parameters<typeof handleTurnOfferMove>[0]) => handleTurnOfferMove(b),
};

/** The kinds this function serves, read by the import-graph and kind tests. */
export const WORKFLOWS_FUNCTION_KINDS = [...Object.keys(WORKFLOW_KINDS), 'aeDeadlineCancel', 'aeCall'] as const;

export const handler = async (rawEvent: Record<string, unknown>, context?: { invokedFunctionArn?: string }): Promise<unknown> => {
  // A VISITOR'S PATH WARMED (lib/warm-up.ts): this instance is up, and there is no run.
  if (isWarmUp(rawEvent)) return {};
  // A CALL'S RECORD IS SERVED THROUGH THE CALL-RECORD ALIAS ALONE, which serves nothing else (`call-record-callers.ts`):
  // refused before anything is read.
  const callAlias = callRecordAliasRefusal(isCallRecordRequest(rawEvent), context?.invokedFunctionArn);
  if (callAlias) {
    console.error('[Router][SecurityEvent] refused: a call\'s record is served only through the call-record alias', { code: callAlias });
    return { ok: false, reason: callAlias };
  }
  // ACCEPTED POSITIVELY: any other payload is refused before the registry or the integrations are read.
  const key = entryKeyOf(rawEvent);
  const isCall = isCallRecordRequest(rawEvent);
  // A KIND THIS FUNCTION SERVES BY ITS OWN HANDLER: `aeCall` is served only in a call record's own shape (`isCallRecordRequest`), so
  // an `aeCall` key of any other shape is refused here as every unknown kind is, never dispatched to a handler it does not have.
  if (!isCall && (!key || !(key === 'aeDeadlineCancel' || Object.prototype.hasOwnProperty.call(WORKFLOW_KINDS, key)))) return refuseEntry('workflows', rawEvent);
  await readRouterInputs(rawEvent, 'workflows');
  if (isCall) return released(() => handleCallRecord(rawEvent as never));
  // A resolved invitation or an archived conversation whose deadline schedules are no longer needed. It adopts no session.
  if (key === 'aeDeadlineCancel') return handleDeadlineCancel(rawEvent.aeDeadlineCancel);
  return released(() => WORKFLOW_KINDS[key!](rawEvent[key!] as never));
};
