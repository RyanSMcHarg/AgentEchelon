/**
 * One turn, from the event the entry normalized to the response it returns: the conversation and the assistant it
 * answers as, the commands and the work the message continues, the intent and the delivery it takes, and the dispatch to
 * this classification's async processor. A bypass and an Amazon Lex fulfillment arrive here as the same event.
 */
import { speakAsRoutedAssistant } from '../assistant-session.js';
import { phaseTimer, logPhaseTiming } from '../cold-path.js';
import { UpdateChannelMessageCommand, ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { classifierReading, classifyIntent, classifyIntentByKeyword, IntentType, intentToDeliveryOption, type IntentClassification, type WaitingWork } from '../intent-classifier.js';
import { hydrateIntentPackFromSsm, responseSettingsForIntent, activeIntentPackRaw, taskStateMachines, getIntentPack, refusedPlatformIntents, needsOf, knownIntentKeys, type IntentPack } from '../intent-pack.js';
import { machinesForVersion, machinesForTask, resolveTaskMachines, originConfigIdOf, declaredMachineFor, machineHashOf } from '../version-machines.js';
import { classificationAllows } from '../../../../lib/config/model-availability';
import { composeRefusal } from '../capability-refusal.js';
import type { TaskStateMachine } from '../task-state-machines.js';
import { anyRequesterMoves, awaitedPartyOf, assistantOwesTheStep, machineHasAssistantStep, PLATFORM_TASK_MACHINE_KEYS, reopenTargetsFrom } from '../task-state-machines.js';
import { componentVersion } from '../config-identity.js';
import { DeliveryOption, selectDeliveryOption, quickReply, getTaskPlaceholder } from '../delivery-options.js';
// TASKS GO THROUGH THE STORE SEAM, not the table. Same signatures; the boundary is inside.
import { createTask, getTask, requesterMovableTask } from '../task-store.js';
import { isPrivateVisibility } from '../task-visibility.js';
// THE SEAM, NOT THE TABLE, for every task read on this path (ADR-033). What stays imported from
// `task-tracking` below is pure: an id derivation, a window constant, a TTL, and types - none of
// them touches DynamoDB, and none needs the boundary the service provides.
import { applyUserResponseToTask, cancelStoppedTasks, getActiveTask, getActiveTaskForOwner, getAssigneeChannelTasks, selectStoppableTasks } from '../task-store.js';
import { principalIdFromArn, RECENTLY_ENDED_TASK_WINDOW_MINUTES, taskEndedAt, TRIP_TASK_TTL_SECONDS, type TaskCreateOptions, type UserTask } from '../task-tracking.js';
import { buildStopAnswerReading, dispatchStopEvaluationTurn, type StopEvaluationDispatch, parseStopAnswer, parseStopEvaluationContext, restartedRequest } from '../stop-evaluation.js';
import { sendInParts } from '../chime/send.js';
// The duel a channel currently has in flight, and who owns it. Read on the resume path below: a
// waiting duel side's chain is resumed through the ORDINARY Lex turn, so the handler is where the
// battle row has to be moved off `WAITING_FOR_USER`.
import { resolveActiveBattle, readBattleRows, duelWasAbandoned } from '../battle-state.js';
import { evaluateAbuseGate, capUserMessage, claimCorrelation, hasCorrelationClaim } from '../abuse-controls.js';
import { turnCorrelationId, mentionCorrelationId } from '../correlation.js';
import { resolveChannelSize } from '../channel-size.js';
import { type Roommate } from '../assistant-advertisement.js';
import { intentKeptHere, parseDelegationKey, withRoommateCategories } from '../delegation.js';
import { recordClassificationBoundaryRefusal } from '../access-denial.js';
// The bypass tokens, shared with the channel flow so the two sides cannot disagree about what one is.
// The private prefix. A separate module from the bypasses on purpose: `.` is routed by Amazon Chime
// SDK from the Target, `@` is routed by the channel flow, and confusing the two answers a turn twice.
import { mightAddressPrivately, resolvePrivateTarget, stripPrivatePrefix } from '../private-prefix.js';
import { handoverCarriedText } from '../assistant-handover.js';
import { flowBypassToken, commandFor, matchCommand, flowOwnsTheTurn, matchesBattleCommand, mightMentionSomeone, resolveMentionedMember, stripAtAll, stripMentionOf } from '../flow-bypass.js';
import { inboundTarget, inboundWasTargeted, lexEntryAnswersCommand } from '../private-command.js';
import { resolveUserClearance } from '../user-clearance.js';
import { assembleHostGrounding } from '../host-grounding.js';
import { conversationRef } from '../notify-directive.js';
import { CONVERSATION_TYPES as PATTERN_TYPES } from '../../../../lib/config/conversation-types';
// SPEC-CAPABILITY-PROFILES: the single interpreter of classification tags + group clearance.
// Replaces the local CLASSIFICATION_RANK / CLEARANCE_GROUPS / minRank / isAdvancedClassification / classificationScope constants.
import { defaultProfileRegistry as profiles } from '../../../../lib/profile-registry';
import { deploymentCopyAppliesTo } from '../deployment-copy-scope.js';
import { logAssistantDecline } from '../turn-assistant.js';
import { primaryAssistantOf } from '../conversation-primary.js';
// The handler stays non-VPC (ADR-013). It reaches the VPC-attached data-plane Lambda only for drift
// detection; retrieval runs in the async processor (lib/turn-grounding.ts).
import { resolveExperimentModel, resolveClassificationExperiment, resolveBattleTreatment, resolveEnrollment, countsTowardExperiment, experimentArmOf, resolveTaskArm } from '../experiment-manager.js';
import { taskIntentOf } from '../step-models.js';
import { imagePrimaryForIntent } from '../image-route.js';
import { enrollmentOf } from '../experiment-enrollment.js';
import { normaliseLegacyTrigger } from '../interaction-kinds.js';
import { claimTurn, turnQueueEnabled, enqueueMessage, recordStop, claimNotice, releaseNoticeClaim, readTurnState, releaseLock, rememberStopDecision, deferStopEvaluation, readStopDecision, clearStopDecision } from '../turn-lock.js';
import { openDrainTask } from '../queue-drain-task.js';
import { isPersonCommand, manualStageCommand, parseStopCommand, resolveStopTarget } from '../stop-target.js';
import { showQueueNotice, noticeText, findHolderPlaceholder } from '../turn-queue-notice.js';
import { parseTriageTurnContext } from '../turn-triage-proposal.js';
import { withTurnDeclaration, isDeclarableValue } from '../turn-declaration.js';
import { getModelCatalog, bedrockInvokeId } from '../../../../lib/config/model-strategy';
import { resolveActiveProfile, resolveFromDefinition, concreteModel } from '../active-profile.js';
import { botMessageMetadata } from '../bot-message-attribution.js';
import { noticeLine } from '../assistant-notice.js';
import { loadMessageTemplateSet } from '../message-template-selection.js';
import { templateLine } from '../message-lines.js';
import { arrivalWelcomeOwner } from '../event-workflow.js';
import { contentHash12 } from '../canonical-json.js';
import type { Task } from '../task-tracking.js';
import { isMeetingTranscriptType, meetingSettingsOf } from '../../../../lib/config/conversation-types';
import type { ProfileDefinition } from '../active-profile.js';
import { joinRecapRequestFor } from '../join-recap.js';
import { randomUUID } from 'crypto';
import { runLiveDriftFlow, resolveOriginatingMessage } from '../live-drift-flow.js';
import { variantGrantOf, SPEAK_ROUTE_PREFIX } from '../assistant-grant.js';
import { startRouterSteps } from '../router-steps.js';
// Whether a turn continues in this conversation rather than being offered a new one. One named
// decision, so the two-axis rule that replaces it (task-relatedness, then conversation-relatedness)
// changes that function's body and no call site here.
import { isStalledStepCandidate, opensOtherWorkThan, reopenableFollowUpSubject, resolveTaskContinuity, resumesAStalledStep, routedAsOf } from '../task-continuity.js';
import { composeOpening, type WelcomeOrientation } from '../welcome-orientation.js';
import { recordWelcomeConfigDefect, welcomeConfigDefects } from '../welcome-metrics.js';
import { getChannelContext, putChannelContext, advanceOnboardingIntake, claimRoomNaming, releaseRoomNaming, markRoomNamed, roomNamingOf, ROOM_NAMING_LEASE_MS } from '../channel-context-client.js';
import { askRoomPrimaryToName, namingDecisionFor, type NamingDecision } from '../room-naming.js';
import { onboardingApplies, type ParticipantContext } from '../participant-shape.js';
import { isOnboardingEnabled, intakeAfterChecking, intakeAsStarted, startIntake, advanceIntake, parseStoredIntake, splitCollected, type KnownFacts } from '../onboarding-intake.js';
import { onboardingStatus, markOnboarded } from '../user-profile-client.js';
import { extractAttachment } from '../battle-attachment.js';
import { rankReferentCandidates, MAX_REFERENT_CANDIDATES, type ReferentCandidate } from '../task-referent.js';
import { answerableTaskById, referentCandidates as referentCandidatesFor } from '../task-store.js';
import { lexEnteredFacts } from '../lex-entered-message.js';
import { findReferencedTask, formatReferenceNotFound, parseTaskReference, type TaskResolution } from '../task-reference.js';
import { isSanctionedBattleBot, resolveBattleSide, resolveDuelSides, battlePlaceholderContent, type DuelSides } from '../battle-turn.js';
import { hydrateBodies } from '../profile-bodies.js';
import { appInstanceArnOf, botIdFromArn, personIdFromArn, userArnFor } from '../person-arn.js';
import { recentChannelMessages, decodeContent } from '../chime/history.js';
import { AWS_REGION, SSM_ROOT, STATIC_CLASSIFICATION, TURN_ROUTING_TABLE, ASSISTANT_ROLE, routingDdb, ssmClient, chimeClient, routerRoleChimeClient, getBotArn } from './router-env.js';
import { assistantByBotArn, roleByBotArn, altBotArns, runtimeSeedByBotArn, resolveBotArnForLexBot, assistantOfBot, resolveAsyncProcessorArn } from './assistant-index.js';
import { type LexEvent, type LexResponse, formatLexSilentResponse, formatLexNothingToPost, formatLexResponse, extractUserSub } from '../lex-envelope.js';
import { routerVariables } from './router-templates.js';
import { classifierSpendFields, channelReadWasRefused, resolveChannelClassification, placementSetsAside, channelNameCache, roomNamingMemory, resolveChannelMetadata, getHumanMemberArns, countAssistantsInChannel, resolveParticipants, resolveUserName, resolveMemberName } from './channel-lookup.js';
import { refuseAtClassificationBoundary, reportTurnNotStarted, noticeSelection } from './router-notices.js';
import { intakeForAssistant, WELCOME_PARAM, loadWelcomeFor } from './welcome-load.js';
import { isSelfDispatchedTriage, isMachineWrittenTurn, isAmendmentFold, BYPASS_MESSAGE_ID_ATTR, BYPASS_FLOW_RECEIVED_ATTR, BYPASS_TARGETED_ATTR, BYPASS_ATTACHMENT_ATTR, BYPASS_ANSWERS_TASK_ATTR, BYPASS_BOT_ARN_ATTR, BYPASS_CORRELATION_ATTR, BYPASS_TRIGGER_ATTR, BYPASS_HANDED_INTENT_ATTR, BYPASS_TRIGGER_AT_ATTR, BYPASS_TRIAGE_ATTR, BYPASS_AMENDED_FOLD_ATTR, BYPASS_FOLDED_IDS_ATTR, BYPASS_FOLDED_INTENTS_ATTR, decodeFoldedIntents, BYPASS_USER_CONTENT_ATTR, deliveryAttemptSuffix, BYPASS_STOP_EVAL_ATTR, BYPASS_PLACEHOLDER_ATTR, BYPASS_HANDOVER_ATTR, BYPASS_HANDOVER_MESSAGE_ATTR, bypassBattleContext, isFlowEntry, relayedViaOf, relayedStepUpOf, handedOverFrom, inboundMessageId, arrivedByHandover, isJoinRecap, bypassAttachment } from './turn-request.js';
import { owningAssistantDisplayName, readMessageText, resolveRoommatesForTurn, actOnDelegation, verifyHandover, handOverToOwningAssistant } from './handover.js';
import { turnMemo, invokeAsync } from './dispatch.js';
import { resumeDuelSideIfWaiting, endDuelHere } from './duel.js';
import { wordsOf, dispatchWelcomePrompt, runOriginOf } from './run-runner.js';
import { joinRecapRefusal } from './join-recap-turn.js';
import { OpenSubjectOffer, offersMoveOrKeep, isSubjectOffer, openSubjectOfferOf, answerSubjectOffer } from './subject-offer-reads.js';
import { handOffAsync, handOffSync, requestTaskOptions } from './turn-handoff.js';
import { SpokenAs } from './turn-replies.js';
import { relayedDecisionRefusal } from './relayed-decisions.js';
import { endStoppedRuns } from './stopped-runs.js';


/**
 * How long after a task ends the conversation is still treated as being about it, in milliseconds.
 *
 * Derived once from the named minutes constant (`task-tracking.ts`, which carries the reasoning for
 * the default and the trade it accepts) rather than recomputed at each of the three sites that use
 * it, so a deployment that tunes the window tunes all of them.
 */
const RECENTLY_ENDED_WINDOW_MS = RECENTLY_ENDED_TASK_WINDOW_MINUTES * 60 * 1000;


/** Whether this instance has welcomed anyone yet: its first welcome reads on fresh connections. */
let welcomedOnce = false;

export const runTurn = async (event: LexEvent, spoke: SpokenAs): Promise<LexResponse> => {
  // ONE turn path, two entries. A bypass (@all, /battle) is normalized to the same event the Lex
  // fulfillment arrives on, so everything below this line cannot tell them apart - which is the point
  // (MESSAGE-FLOW §6.1). Bypassing Lex is the only sanctioned difference, and it ends here.
  // THE ROUTER LEG'S OWN CLOCK. Everything this handler does before it hands the turn off sits in
  // front of the placeholder, so it is inside TTFF - and until now the only instrument aimed at that
  // span was exchanges.inbound_ms, which is CROSS-CLOCK and spans the flow, Lex and this handler
  // together. One server-clock measurement of this handler alone is what makes the leg divisible.
  const routerStart = Date.now();
  // AND WHERE INSIDE IT THE TIME GOES. `routerStart` gives the leg a length; the step log gives it
  // parts, as instants the durations are derived from at read (see lib/router-steps.ts). Stamped
  // from the same entry point so the marks and `routerMs` share one origin and can be checked
  // against each other.
  const { log: routerSteps, mark: markRouterStep } = startRouterSteps(routerStart);
  /**
   * The two latency fields every dispatch carries, taken together from one instant.
   *
   * Both say "the router is done": `routerMs` as a length, `routerSteps` as the instants it is made
   * of. Reading them from one call is what makes `last(routerSteps) - first(routerSteps) ===
   * routerMs` an invariant rather than a coincidence, and an invariant is what lets a later reader
   * tell a mis-stamped step from a genuinely slow one.
   */
  const flowReceivedAt = Number(event.requestAttributes?.[BYPASS_FLOW_RECEIVED_ATTR]) || undefined;
  const stampDispatch = () => {
    const at = Date.now();
    markRouterStep('dispatched', at);
    return { routerMs: at - routerStart, routerSteps, ...(flowReceivedAt && { flowReceivedAt }) };
  };
  const lexIntentName = event.sessionState?.intent?.name;
  const channelArn = event.requestAttributes?.['CHIME.channel.arn'] || '';

  // `channelArn` IS ON THIS LINE BECAUSE ITS ABSENCE MADE THE LINE UNUSABLE FOR ATTRIBUTION. One log
  // group carries every turn this classification serves, so "was Amazon Lex invoked for THIS
  // conversation" - the question any entry-configuration change is measured by - could only be
  // answered by correlating timestamps. It is resolved two lines above and costs nothing to record.
  console.log('[Router] Invoked', { intent: lexIntentName, channelArn, hasTranscript: !!event.inputTranscript });


  // ═══════════════════════════════════════════════════════════════
  // THE CHANNEL FLOW'S TURN IS NOT OURS. Return nothing visible, BEFORE any work.
  //
  // WHAT THE FLOW CLAIMS, and it is one answer rather than a list (ADR-034). `/battle` at every
  // channel size; above a 1:1, `@all` and any `@` naming a member of this conversation. In a 1:1 the
  // flow stands aside entirely except for `/battle`. `flowOwnsTheTurn` IS that rule, the flow asks it
  // to decide whether to act, and this guard asks the same function over the same roster to decide
  // whether to stand down - so the two are complements by construction rather than by two lists
  // agreeing.
  //
  // WHY A GUARD IS NEEDED AT ALL. What varies with channel size is whether Amazon Chime SDK ALSO
  // invokes Lex. In a group, `StandardMessages: AUTO` routes only messages whose `CHIME.mentions`
  // names this bot; in a 1:1 it routes EVERY message regardless of mentions, so this handler is
  // invoked for a turn the flow may also be running, and without this guard it is answered twice.
  // Deterministic at that size, not a race.
  //
  // ONE DEFINITION, BECAUSE TWO DRIFTED. This tested `@all` alone while the flow had two bypasses, so
  // a `/battle` in a 2-member channel was answered twice: the flow took its `<2 bot members` fallback
  // and dispatched through the `@all` path while the message still read `/battle`, which this guard
  // did not match. Nothing errored - two plausible answers arrived. The rule now lives in
  // `lib/flow-bypass.ts` and both sides import it, so a new shape cannot be added to one half.
  //
  // FIRST STATEMENT IN THE HANDLER, deliberately. Everything below - bot ARN, classification,
  // clearance, onboarding, the LLM classifier - is work whose result would be discarded, and the
  // classifier is a billed model call. It also keeps the guard testable without standing up all of it.
  //
  // THE MEMBER-COUNT BRANCH IS LOAD-BEARING, and this comment used to argue against it. It read "one
  // path, no member-count branch", on the grounds that one responder at every size is simpler and
  // costs no membership read. Measured 2026-08-12, that design produced two placeholders on a live
  // 1:1 `@all`, 558ms apart, one stranded at "One moment..." forever: the two entries derive
  // correlation ids by different rules - the flow has the inbound `MessageId`, the Lex path provably
  // does not - so the duplicate-placeholder claim saw two identities and had no collision to deny.
  // The branch fixes that at the root by leaving exactly one entry. See `lib/channel-size.ts`.
  //
  // WHY NOT DENY THE MESSAGE IN THE FLOW. That would keep Lex out with no change here, but a denied
  // message is never persisted: the user's own message would vanish from the channel and from the
  // assistant's history. Acceptable for a battle continuation, whose answer is deliberately private;
  // not for anything a person said to the room.
  //
  // FAILURE MODE, STATED PLAINLY. This trusts that the flow ran. If the channel flow is not associated
  // to the channel, a 1:1 `@all` is silenced here and nothing answers it. That is a broken deployment
  // rather than a normal state - the flow is associated at channel creation, before any membership -
  // and the log line below is what makes it visible.
  //
  // Matched on the UNCAPPED transcript: `capUserMessage` truncates, which could drop a trailing
  // token and un-silence the very turn this exists for.
  //
  // Tested in BOTH the decoded and raw forms, exactly as the channel flow detects it. A single
  // malformed %-sequence anywhere in the message makes `decodeURIComponent` throw, and falling back to
  // the raw string would otherwise leave a percent-encoded token that defeats the match. The two sides
  // must agree on what each token means, or one of them answers and the other stays silent.
  // ═══════════════════════════════════════════════════════════════
  const rawTranscript = event.inputTranscript || '';
  let decodedTranscript = rawTranscript;
  try {
    decodedTranscript = decodeURIComponent(rawTranscript);
  } catch {
    /* malformed encoding — fall back to the raw form, which is still tested below */
  }
  // THE GUARD SILENCES THE LEX ENTRY ONLY. When the flow invokes this handler it has already decided
  // that this turn happens and that this assistant answers it, so silencing there would mean nothing
  // answers at all. The invariant is unchanged and is still ONE responder: exactly one entry runs the
  // turn, and in a 1:1 - where AUTO routes every message to Lex regardless of mentions - the Lex entry
  // is the one that stands down.
  const bypassToken = flowBypassToken(rawTranscript, decodedTranscript);
  // WIDENED FROM TWO LITERALS TO EVERY `@` TOKEN (ADR-034). The flow now routes `@<member>` as well
  // as `@all`, so the set this guard must complement is no longer enumerable - it is any `@` that
  // resolves against this channel's roster, which cannot be known without reading the roster.
  //
  // THE PREFILTER IS WHAT KEEPS THAT AFFORDABLE. A message with no `@` in it skips this block
  // entirely and this guard reads nothing, exactly as before. What IS new is that a mention-carrying
  // turn now pays the membership read where previously only `@all` did. That cost is real and it is
  // the price of the two sides agreeing: the flow reads the same roster for the same message, and a
  // handler that guessed instead would be the second implementation this whole seam exists to prevent.
  //
  // IT IS NOT THE ONLY MEMBERSHIP READ IN THIS HANDLER, and saying otherwise would be wrong:
  // `getMemberArns` above reads the same list for `/stop` and caches it per container, while this
  // path goes through `resolveChannelSize` and does not. Two reads of one list in one handler is
  // worth collapsing, and collapsing it is a change to what `getMemberArns` returns (it discards
  // names) rather than anything this guard can do locally.
  //
  // `bypassToken` IS IN THE GATE, AND DROPPING IT WAS A DEFECT. This guard used to fire on that alone;
  // widening it to the prefilter without keeping it NARROWED the guard, because the two have different
  // match surfaces - `matchesAtAll` takes punctuation before the token and the prefilter requires a space, so
  // "(@all)" is an `@all` that the prefilter calls no mention. Every such form skipped the guard
  // entirely and this entry ran a full turn for a message the flow was claiming at the same moment.
  // A guard that grows must be a superset of the guard it replaces, or the widening is a narrowing
  // somewhere nobody looked.
  const invokesBattle = matchesBattleCommand(rawTranscript) || matchesBattleCommand(decodedTranscript);
  const mightMention = mightMentionSomeone(rawTranscript) || mightMentionSomeone(decodedTranscript);
  if (!isFlowEntry(event) && (invokesBattle || mightMention || bypassToken !== null)) {
    // `/battle` FIRST, AND WITHOUT READING ANYTHING. The flow owns a duel at every channel size: it
    // fans out when there are two assistants, and below that falls back to `handleMentionedMessage`
    // and answers anyway. So there is no size at which this entry should also answer, and reading the
    // roster to decide would be both wasted and wrong - in a 2-member channel the old code fell
    // through and produced a SECOND answer with its own placeholder, the exact duplicate
    // `lib/flow-bypass.ts` was written to remove.
    //
    // EVERY OTHER SHAPE NEEDS THE ROSTER, because the flow's behavior is per token and per size.
    // Bearer for the read: the classification bot this handler serves. `getBotArn()` is SSM-backed
    // and memoized per container, so this adds no per-turn parameter fetch.
    if (invokesBattle) {
      console.log('[Router] /battle belongs to the channel flow at every size; returning no visible message', {
        intent: lexIntentName,
      });
      return formatLexSilentResponse(event);
    }

    let size = await resolveChannelSize(chimeClient, channelArn, await getBotArn());
    // REFUSED IS CHECKED BEFORE UNKNOWN, AND BEFORE THE RETRY. A refusal sets `unknown` too, so
    // without this the retry below would re-probe the boundary and then fall into the per-token
    // fail-direction reasoning - which weighs "who answers" for an assistant that may not answer at
    // all. There is no fail direction to pick here: the turn ends (ADR-045 decision 1).
    if (size.refused) {
      return refuseAtClassificationBoundary(event, channelArn, 'channel-size:mention-or-bypass');
    }
    // UNKNOWN IS NOT "GROUP", and it must not be treated as one SILENTLY. The catch in
    // resolveChannelSize returns isOneToOne:false for an unreadable count - the right fail direction
    // for the FLOW (it dispatches) but ambiguous here: silence in a true 1:1 leaves the turn
    // answered by NOBODY. Retry once, because the usual cause is a transient throttle. If the count
    // is STILL unreadable, silence remains the chosen direction - one-responder is the owner-decided
    // invariant, and answering here in a real group would produce the second answer that rule
    // exists to forbid - but the failure is now LOUD (warn + the reason in the log) instead of
    // masquerading as a considered "this is a group" decision.
    if (size.unknown) {
      size = await resolveChannelSize(chimeClient, channelArn, await getBotArn());
      // THE RETRY CAN BE THE READ THAT IS REFUSED. The first read failing as a throttle and the
      // second as a denial is not exotic: a cold container racing an out-of-band membership change
      // produces exactly that pair. Checking only before the retry would let this turn continue on a
      // refusal the router had already been told about once.
      if (size.refused) {
        return refuseAtClassificationBoundary(event, channelArn, 'channel-size:mention-or-bypass-retry');
      }
    }
    // UNKNOWN IS NOT "GROUP", AND IT IS NOT ONE ANSWER ANY MORE EITHER. Silence is the right direction
    // only for a message the flow is CERTAIN to have claimed, and after widening this guard to every
    // `@` that is no longer the same set as "the guard fired".
    //
    //  - `@all` is a literal. The flow takes it at every size above 1:1 and its own unreadable-count
    //    path fails toward dispatching, so the flow answers and this entry must not. Silence, loudly.
    //  - ANY OTHER `@` needs the roster to mean anything, and the flow needs the same roster from the
    //    same service that just failed here. It resolved nobody and dispatched nothing. Standing down
    //    as well would leave the turn answered by NOBODY - and unlike the `@all` case that is not a
    //    rare 1:1 edge, it is every `@`-shaped message during an outage, including "meet @ 3pm".
    //
    // So the fail direction is now per token, which is what it always should have been: preserve
    // one-responder, and pick the responder that can still be right.
    if (size.unknown) {
      // THE FAIL DIRECTION IS THE COMMAND'S OWN, READ FROM THE REGISTRY rather than named here. The
      // default above trades a possible silence for one-responder, which is right for `@all` and
      // `/battle`: a duplicate answer is worse than a missing one and the person can ask again. A
      // command that cannot usefully be asked again declares `answeredWhenRosterUnreadable`, and
      // `/stop` is the one that does - `lib/stop-target.ts` settles the identical question the same
      // way on its own path, reading an unreadable membership as no ambiguity rather than as a
      // question the person must answer before anything stops. The cost of being wrong is bounded
      // there and here alike: the stop marker is keyed per responder, so the worst case is this
      // assistant being stopped twice, not a second assistant being stopped.
      const answersAnyway = commandFor(bypassToken)?.answeredWhenRosterUnreadable === true;
      if (bypassToken && !answersAnyway) {
        console.warn('[Router] channel size unreadable twice; standing down to preserve one-responder. '
          + 'If this channel is a 1:1, this turn was answered by nobody - the size read is the defect to chase.', {
          intent: lexIntentName, token: bypassToken,
        });
        return formatLexSilentResponse(event);
      }
      if (answersAnyway) {
        console.warn('[Router] channel size unreadable twice on a command that must be answered; answering '
          + 'it rather than standing down, because for this command an unanswered turn is worse than a '
          + 'duplicated one. The size read is the defect to chase.', {
          intent: lexIntentName, token: bypassToken,
        });
      }
      console.warn('[Router] roster unreadable for an @ token; answering it, because the flow faced the '
        + 'same failure and cannot have claimed it. The roster read is the defect to chase.', {
        intent: lexIntentName,
      });
    }

    // THE SAME ANSWER THE FLOW READ, from the same function over the same roster. This is the whole
    // of the complement: the flow acts when this is true, and this entry stands down when it is true.
    // Tested in both transcript forms for the reason the block header gives - one malformed
    // %-sequence makes `decodeURIComponent` throw, and a percent-encoded token would otherwise be
    // seen by one side and not the other.
    // THE SAME ANSWER THE FLOW REACHED, or the two stop being complements. Both call the shared
    // handler's own classification rather than from the channel, because that is what makes the two
    // sides agree: this Lambda is the classification's router, Amazon Chime SDK invokes the assistant
    // whose classification matches the conversation, and the flow dispatches to the router named by
    // the conversation's classification. All three are the same value for one message.
    //
    // Under `'flow'` this entry is reached only by a targeted message, because `StandardMessages` is
    // `NONE` - and `flowOwnsTheTurn` stands the flow down for a resolved private address at every
    // size, so this entry answers it. That is the complement holding at the one size it changed.
    const flowAnswers =
      flowOwnsTheTurn({ text: decodedTranscript, members: size.members, isOneToOne: size.isOneToOne })
      || flowOwnsTheTurn({ text: rawTranscript, members: size.members, isOneToOne: size.isOneToOne });

    // A PRIVATE COMMAND IN A ROOM IS THIS ENTRY'S. An unaddressed command reaches Lex in a room only when
    // it was sent with a `Target`; the flow's copy of the same message stands down once it reads that
    // `Target` back. See `lib/private-command.ts`.
    if (flowAnswers && lexEntryAnswersCommand(bypassToken, size.isOneToOne)) {
      console.log('[Router] a command reached the Lex entry in a room, so it was sent privately; answering it', {
        intent: lexIntentName,
        token: bypassToken,
        memberCount: size.memberCount,
      });
    } else if (flowAnswers) {
      console.log('[Router] the channel flow owns this turn; returning no visible message', {
        intent: lexIntentName,
        token: bypassToken,
        memberCount: size.memberCount,
      });
      return formatLexSilentResponse(event);
    }

    // THE FLOW DID NOT CLAIM IT, SO THIS ENTRY ANSWERS. Two shapes reach here, and both are correct:
    //
    //  - A 1:1 carrying any `@` token. The flow stands aside at that size (AUTO routes every message
    //    to Lex there regardless of mentions, so this entry runs whatever the flow does), and this is
    //    the one entry, with one placeholder and one correlation id.
    //  - A GROUP message whose `@` named nobody on the roster - a typo, or a member who has left.
    //    The flow logged that and dispatched nothing. If AUTO invoked this handler at all it did so
    //    because the composer named a bot in `CHIME.mentions`, so answering is right; if it did not,
    //    this code never runs and the flow's warning is the only record, which is what that warning
    //    is for.
    console.log('[Router] no bypass claimed this turn, so this entry answers it', {
      intent: lexIntentName,
      token: bypassToken,
      memberCount: size.memberCount,
      isOneToOne: size.isOneToOne,
    });
    // Fall through and run the turn as an ordinary Lex reply: one placeholder, one correlation id,
    // one answer, resolved by the standard placeholder-then-update path.
    //
    // NORMALIZED TO THE EVENT THE BYPASS WOULD HAVE CARRIED, because everything below this line
    // cannot tell the entries apart and must not need to. Two facts the flow's bypass passes were
    // missing on this entry, and both were silent:
    //   - the token itself stayed in the transcript, so the model was handed a literal `@all` the
    //     group path strips before dispatch;
    //   - the ATTACHMENT was dropped. It rides the message Metadata, Lex never sees Metadata
    //     (MESSAGE-FLOW §6.1), and the flow's stand-aside returns before reading it - so a 1:1
    //     "@all summarize this" with a PDF answered on the caption alone, with no error anywhere.
    // The stored message still holds the Metadata, so it is recovered here, on the one entry that
    // answers this turn. Best-effort: an unreadable message degrades to the text turn it already was.
    // READ BACK BY CONTENT, not by id: Chime sends Lex no `CHIME.message.id` (measured live - the
    // drift flow's resolveOriginatingMessageId documents the exact attribute set), so the stored
    // message is found the same way drift finds its anchor: newest-first listing, matched on the
    // exact transcript being handled, BEFORE the token strip below mutates it. The listing carries
    // the Metadata, which is where the attachment rides.
    //
    // ONLY WHEN THE MESSAGE REALLY ADDRESSED SOMEBODY. This block used to be reachable by `@all` and
    // `/battle` alone; widening the guard above to every `@` brought it a message like "email me
    // @home", which addresses nobody and has no bypass behind it to have dropped an attachment. That
    // is a stored-message read on ordinary traffic for no possible gain. The roster is already in
    // hand, so the question is answered exactly rather than approximated by the prefilter: a token
    // that resolves to a member (or to `@all`) can have come through a stand-aside; one that resolves
    // to nobody cannot.
    const addressed = resolveMentionedMember(decodedTranscript, size.members);
    const allSenderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
    if (channelArn && allSenderArn && (bypassToken || addressed)) {
      try {
        const listed = await recentChannelMessages(chimeClient, channelArn, await getBotArn());
        const wantedRaw = rawTranscript.trim();
        const wantedDec = decodedTranscript.trim();
        const inbound = listed.find((m) => {
          if (m.Sender?.Arn !== allSenderArn) return false;
          const raw = (m.Content || '').trim();
          // The raw form is still compared when it will not decode.
          const dec = decodeContent(raw).trim();
          return raw === wantedRaw || dec === wantedDec || dec === wantedRaw || raw === wantedDec;
        });
        const recovered = extractAttachment(inbound?.Metadata);
        if (recovered && event.requestAttributes) {
          event.requestAttributes[BYPASS_ATTACHMENT_ATTR] = JSON.stringify(recovered);
        }
      } catch (err) {
        console.warn('[Router] could not read the stored 1:1 @all message for its attachment; continuing as a text turn', err);
      }
    }
    // THE MENTION GOES TOO, not only `@all`. The comment above says this normalization exists so
    // "everything below cannot tell the entries apart and must not need to", and it named exactly one
    // token - so a 1:1 `@Atlas what is the deploy order` reached the model with the assistant's own
    // name as the first words, while the group path strips it before dispatch. Same defect the `@all`
    // normalization was added to fix, one token along. The roster was already read above.
    const normalized = addressed
      ? stripMentionOf(stripAtAll(decodedTranscript), addressed)
      : stripAtAll(decodedTranscript);
    event.inputTranscript = encodeURIComponent(normalized);
  }

  // THE FLOW'S COPY OF A PRIVATE COMMAND STANDS DOWN. The flow dispatched an unaddressed command it
  // could not see was targeted; the stored message can say so, and when it was, the Lex entry is
  // answering it (see the guard above and `lib/private-command.ts`). Only commands the flow dispatches
  // to the primary assistant pay this read.
  if (isFlowEntry(event) && channelArn) {
    const flowCommand = matchCommand(decodedTranscript) || matchCommand(rawTranscript);
    const flowMessageId = inboundMessageId(event);
    if (flowCommand?.dispatch === 'primary' && flowMessageId
      && await inboundWasTargeted(chimeClient, channelArn, flowMessageId, await getBotArn())) {
      // ── ONLY STAND DOWN IF SOMETHING ELSE WILL ANSWER (review, 2026-09-17) ──────────────────────
      //
      // This is the complement of `lexEntryAnswersCommand`, which carries `&& !isOneToOne`. This side
      // did not, so in a 1:1 BOTH entries stood down: the Lex entry because a 1:1 is not its case, and
      // this one because the message was targeted. A private `/stop` in a one-to-one stopped nothing
      // and said nothing.
      //
      // The size read is paid HERE rather than above, so it costs nothing on the ordinary path: it is
      // reached only by a primary-dispatch command that was actually sent with a `Target`, which is
      // rare. A refusal ends the turn as it does everywhere else (ADR-045).
      const commandSize = await resolveChannelSize(chimeClient, channelArn, await getBotArn());
      if (commandSize.refused) {
        return refuseAtClassificationBoundary(event, channelArn, 'channel-size:private-command');
      }
      if (!commandSize.isOneToOne) {
        console.log('[Router] the flow dispatched a command that was sent privately; the Lex entry answers it', {
          channelArn, command: flowCommand.token,
        });
        return formatLexSilentResponse(event);
      }
      // A 1:1 falls through and ANSWERS. `flowOwnsTheTurn` returns true for a one-to-one
      // unconditionally, so this dispatch is the only path the command has.
      console.log('[Router] a privately sent command in a 1:1; this dispatch is the only path, so it answers', {
        channelArn, command: flowCommand.token,
      });
    }
  }

  // THE LOCK THIS TURN WOULD STRAND, if it claims one and never hands the work on.
  //
  // Declared out here because the release below is a `finally` on the try that follows, and that
  // is the only scope it can read. Null means there is nothing to release: either this turn never
  // claimed, or it dispatched and the turn that runs owns the lock now.
  let lockToRelease: { channelArn: string; responderId: string; correlationId: string } | null = null;

  try {
    // WHICH IDENTITY THIS TURN ANSWERS AS.
    //
    // Ordinarily the classification's own bot. A duel side is told which to be, because the handler
    // resolves exactly one and a duel has two. VALIDATED, never trusted: an unchecked caller-supplied
    // ARN would let anything able to invoke this handler post as any bot in the app instance. An
    // unsanctioned ARN falls back to this classification's own bot rather than failing the turn - the
    // duel then shows the wrong author, which is visible, instead of going silent, which is not.
    // ── WHICH ASSISTANT THIS INVOCATION IS FOR, from the Amazon Lex bot it arrived on ─────────────
    //
    // Amazon Chime SDK supplies `CHIME.channel.arn` and `CHIME.sender.arn` and nothing else: it does
    // NOT say which bot was addressed (measured; DESIGN-ADDING-AN-ASSISTANT-ROLE §10a). So a
    // classification hosting two assistants cannot tell them apart from the attributes, and the
    // fallback to the classification's own bot is not a cosmetic wrong-name problem - Chime authorizes
    // a channel read on MEMBERSHIP, so the fallback identity is the one that cannot read a room only
    // the other assistant is in, and the turn dies on a refused `DescribeChannel`.
    //
    // Each additional role therefore has its own Lex bot, and the assignment record names it. The
    // invocation identifies the assistant because the Lex bot does.
    const classificationBotArn = await getBotArn();
    const addressedBotArn = await resolveBotArnForLexBot(event.bot?.id);
    const requestedBotArn = event.requestAttributes?.[BYPASS_BOT_ARN_ATTR];
    // THE ADDRESSED ASSISTANT WINS, and it is not caller-supplied: it comes from this invocation's own Lex
    // bot id matched against the deployment's records, so there is nothing for a caller to assert.
    // OTHERWISE THE ROOM'S PRIMARY answers (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION §3.8): the assistant
    // the room's `primaryAssistant` tag names, resolved through the assignment records. It must be an
    // assistant of this handler's classification; a room whose primary is not refuses the turn rather
    // than answering as some other bot.
    let botArn = addressedBotArn;
    // The room's primary when this turn resolved it, so a turn it answers asks for no second read to learn who names the room.
    let resolvedRoomPrimary: string | undefined;
    if (!botArn && channelArn) {
      const primary = await primaryAssistantOf(channelArn, chimeClient, '[Router]');
      // A handler with no static classification (the legacy path) serves the channel's own; every deployed
      // router has one, and there the primary must be an assistant of it.
      if (STATIC_CLASSIFICATION && primary.classification !== STATIC_CLASSIFICATION) {
        throw new Error(`[Router] the room's primary is a ${primary.classification} assistant; this handler serves ${STATIC_CLASSIFICATION}`);
      }
      botArn = primary.botArn;
      resolvedRoomPrimary = primary.botArn;
    }
    if (!botArn) botArn = classificationBotArn;
    if (requestedBotArn && requestedBotArn !== classificationBotArn) {
      if (await isSanctionedBattleBot(requestedBotArn, classificationBotArn, STATIC_CLASSIFICATION, ASSISTANT_ROLE)) {
        botArn = requestedBotArn;
      } else {
        console.error('[Router][SecurityEvent] rejected an unsanctioned bot identity on a bypass turn', {
          requestedBotArn, classification: STATIC_CLASSIFICATION,
        });
      }
    }
    // Publish the VALIDATED identity so a bypass posts as this bot and no other (ADR-025). Set after
    // the sanction check, never before, so a rejected ARN cannot become the sender.
    spoke.botArn = botArn;
    // ── FROM HERE, EVERYTHING THIS TURN SAYS IS SAID AS THAT ASSISTANT (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b) ──────────────────
    //
    // The router is the routing authority, so it records this decision under an id of its own and asks
    // the vend for the session it allows. Every conversation call after this - the placeholder, a
    // refusal, a handover, the queue notice - goes out on that session, which can act only as this bot.
    // The router's own role can no longer post or edit as any bot, so a turn that cannot get the
    // session cannot speak as anyone; it fails here rather than later.
    // A SPEAK ROUTE: the router posts as the assistant and nothing more, so it never holds a turn's session
    // (the speak edge carries the conversation read the boundary check makes). A refusal here is a broken or
    // missing assistant, named to the person and reported, never answered as somebody else.
    try {
      await speakAsRoutedAssistant(
        { routeId: `${SPEAK_ROUTE_PREFIX}router-${randomUUID()}`, botArn, classification: STATIC_CLASSIFICATION, tableName: TURN_ROUTING_TABLE, ...(channelArn ? { channelArn } : {}) },
        { ddb: routingDdb },
      );
    } catch (err) {
      console.error('[Router][SecurityEvent] the vend refused the routed assistant; the turn does not start', {
        botArn, channelArn, message: (err as Error)?.message,
      });
      await reportTurnNotStarted({ event, channelArn, botArn, why: `the vend refused the assistant's session (${(err as Error)?.message})`, notice: true });
      return formatLexSilentResponse(event);
    }
    const channelClassification = channelArn
      ? await resolveChannelClassification(channelArn, botArn)
      // NO CHANNEL MEANS NO ROOM TO CLASSIFY, so the turn runs at this handler's own classification.
      // It used to answer the deployment's floor, which on a ladder was the safest guess and between
      // peers is just a different classification's name.
      : STATIC_CLASSIFICATION;
    // THE DECISIVE POINT, AND IT IS DELIBERATELY BEFORE EVERYTHING EXPENSIVE. This sits ahead of
    // intent classification, processor resolution, drift and dispatch, so a refused turn writes no
    // drift row, archives nothing at this assistant's classification, and invokes no processor
    // (ADR-045 decision 1). It is also the only check a flow-entry turn passes through, which is why
    // `resolveChannelClassification` now performs a channel read rather than answering from a
    // constant.
    if (channelArn && channelReadWasRefused(channelArn)) {
      return refuseAtClassificationBoundary(event, channelArn, 'channel-classification:first-read');
    }
    // A CLASSIFICATION THIS DEPLOYMENT DOES NOT DECLARE IS REFUSED HERE, never carried on as some declared
    // one. Every reader below takes the turn's classification as a declared value (a string the registry
    // knows), so this is the one place an undeclared value can be stopped, and it is stopped before any
    // model, drift or dispatch work.
    if (!profiles.isConversational(channelClassification)) {
      console.error('[Router][SecurityEvent] the turn\'s classification is not a conversational classification this deployment declares', {
        channelArn, classification: channelClassification,
      });
      return channelArn
        ? refuseAtClassificationBoundary(event, channelArn, 'channel-classification:undeclared')
        : formatLexSilentResponse(event);
    }
    // The conversation is known. Everything above this is Amazon Chime SDK and DynamoDB reads, and it
    // is the first part of the path that leaves the Lambda at all.
    markRouterStep('channel_resolved');

    // ── THIS TURN CAN NOW SAY WHO IT IS ──────────────────────────────────────────────────────────
    //
    // The identity is validated (`spoke.botArn`) and the room is classified, which is everything a
    // message this turn posts needs in order to be attributable. Declared HERE, once, rather than at
    // each send: a send holds an ARN, and recovering an assistant's name from an ARN is precisely the
    // inference `kinesis-archival` removed for landing "unknown rows that looked like a measurement".
    //
    // The VERSION is deliberately not resolved here. It costs a read this point does not otherwise
    // need, and the acknowledgment these fields travel on is a placeholder the ANSWER overwrites -
    // and the answer declares version and configId itself (`async-processor-core`), which the
    // exchange folds. These fields say WHICH ASSISTANT and WHICH ROLE.
    //
    // ── THE TURN'S ASSISTANT PROFILE, RESOLVED ONCE ─────────────────────────────────────────────
    //
    // A profile belongs to an assistant, and a classification can have several (`premium` has
    // `advisor` and `ops-premium`). Every per-assistant setting this turn reads comes from this one
    // value: the attribution below, the onboarding intake (both call sites), the classifier mode and
    // model, the rate limit, and the copy the assistant speaks in its own voice. One resolution, so
    // no two of them can describe different assistants.
    //
    // The assistant is the one behind the bot this invocation was addressed as (`assistantByBotArn`, from
    // the assignment records). An alt runs on its own profile (`alt-{role}-{classification}`,
    // ADR-050), and a runtime assistant on the seed its record produces (ADR-048). A turn whose assistant cannot be named - no classification, a record
    // naming an undeclared assistant, unreadable records in a classification that has several, or a
    // bot with no record that is not the classification's own - is DECLINED here with no reply, never
    // answered on another assistant's settings (tenet P4, ADR-046).
    //
    // The index is loaded here and not only on a Lex turn: a turn the channel flow hands over (an
    // `@ops-premium` mention) carries no Lex bot id, only the bot it answers as.
    // A HANDLER WITH NO CLASSIFICATION OF ITS OWN DECLINES. Every deployed router carries one; the
    // channel's tag is not a substitute for the classification this handler was deployed to serve.
    // How long the turn's reads took before it answered, logged with a welcome (`_timing: welcome`).
    const turnTimer = phaseTimer();
    const turnAssignment = await turnTimer.time('assistant', () => assistantOfBot(botArn, STATIC_CLASSIFICATION ? channelClassification : '', classificationBotArn));
    if (turnAssignment.decision === 'decline') {
      logAssistantDecline('[Router]', turnAssignment.reason, {
        classification: STATIC_CLASSIFICATION || undefined,
        asBot: botIdFromArn(botArn),
        assignedAssistant: assistantByBotArn.get(botArn),
        ...(channelArn ? { channelArn } : {}),
      });
      await reportTurnNotStarted({ event, channelArn, botArn, why: `the assistant could not be named (${turnAssignment.reason})`, notice: true });
      return formatLexSilentResponse(event);
    }
    const turnProfile = turnAssignment.profile;
    // THE TURN'S WORDS, RESOLVED ONCE (ADR-062): the assistant's served version and its message template set are read the
    // first time a line of this turn needs them, and every later line of the turn reads the same set. A read that fails is
    // not kept, so the next line asks again.
    let turnWordsRead: ReturnType<typeof wordsOf> | undefined;
    const turnWords = (): ReturnType<typeof wordsOf> => (turnWordsRead ??= wordsOf(turnProfile.name, { channelArn }).catch((err) => { turnWordsRead = undefined; throw err; }));
    const turnRole = (turnAssignment.source === 'assigned' && roleByBotArn.get(botArn)) || ASSISTANT_ROLE;
    /** The turn's assistant, for the welcome: the same resolution the answer uses. */
    const turnAssistant = turnProfile.name;
    spoke.attribution = {
      agentType: turnProfile.name,
      ...(turnRole && { assistantRole: turnRole }),
      ...(turnProfile === runtimeSeedByBotArn.get(botArn) && { runtimeClassification: STATIC_CLASSIFICATION }),
      classification: channelClassification,
    };

    // Defense in depth: never trust channel metadata alone. Pull the sender's
    // real clearance from Cognito group membership and use the minimum of the two.
    // If someone was added to a premium channel they don't have the clearance for,
    // they get downgraded (not errored) and we log a security event.
    const personId = extractUserSub(event);

    // WelcomeIntent fires when the assistant/user is ADDED to the channel — a
    // Chime SYSTEM event with no CHIME.sender.arn, so `personId` is empty here.
    // Gather the greeting's context from channel metadata instead
    // (auth-agent-handler.loadProfileFromChannelMetadata does the same — a system
    // WelcomeIntent has no sender, so context lives in metadata). The creator's
    // person id is encoded in `createdBy` (…/user/<personId>) that create-conversation
    // stamped. We only personalise by name for a fresh 1:1 (creator is the sole
    // human); in a multi-member channel the event names no joiner, so greeting
    // `createdBy` would address the wrong person — fall back to a generic
    // welcome. Handled BEFORE the async-processor resolution: the welcome needs
    // no processor and must not hinge on a defaulted userClearance.
    // WelcomeIntent must mean the assistant/user was just ADDED to the channel —
    // a Chime SYSTEM event with NO inputTranscript. Lex sometimes misclassifies a
    // short real reply ("yes"/"no") as WelcomeIntent WITH a transcript; greeting
    // there would swallow the message so it never reaches the drift flow or the
    // agent (this broke drift confirm/decline). A transcript present ⇒ a real user
    // turn ⇒ fall through to normal processing regardless of the Lex intent label.
    if (lexIntentName === 'WelcomeIntent' && !(event.inputTranscript && event.inputTranscript.trim())) {
      // THE CHANNEL'S METADATA AND ITS CONTEXT ROW are read at once: neither depends on the other (both explained below).
      const [channelMeta, driftCtx] = await turnTimer.time('channel', () => Promise.all([
        channelArn ? resolveChannelMetadata(channelArn, botArn) : Promise.resolve({} as Record<string, unknown>),
        channelArn ? getChannelContext(channelArn, { consistent: true }) : Promise.resolve(null),
      ]));
      // Name personalization is intentionally NOT done here. The Chime WelcomeIntent fires on the
      // BOT's CHANNEL_MEMBERSHIP at channel creation, BEFORE the creator's membership AND before the
      // channel Metadata are reliably readable (both eventually consistent, verified empirically against
      // live Chime) — so any name resolved here races and is routinely wrong or missing. The welcome
      // stays generic; the assistant greets the user by name on their FIRST real turn instead (see the
      // async processor's first-turn greeting, driven by the resolved senderDisplayName). [A3]
      // The drift carry-over comes from the CHANNEL-CONTEXT STORE, not from channel Metadata.
      //
      // Written before `CreateChannel` and read CONSISTENTLY here, which is what makes it readable at
      // all: this intent fires on the assistant's automatic membership at creation, and Metadata is
      // eventually consistent (the note above says exactly that about the creator's name). The store is
      // also not member-writable, and not subject to Metadata's ~1KB whole-blob cap — which is what
      // truncated the quoted message.
      //
      // Metadata is still read as a FALLBACK for channels created before the move. New channels write
      // `priorSubject` here and no longer write `priorMessage` to Metadata at all.
      const triggerContext = driftCtx?.priorSubject
        || (typeof channelMeta.triggerContext === 'string' ? channelMeta.triggerContext : undefined);
      // THE STORE FIRST, METADATA AS THE FALLBACK - the same order as `triggerContext` above, and for
      // the same reason the comment above gives: this intent fires at creation, when Metadata is
      // eventually consistent. Reading Metadata alone made a topic-seeded welcome lose its grounding
      // intermittently. The fallback leg still serves channels created before the store carried it.
      const topic = driftCtx?.topic
        || (typeof channelMeta.topic === 'string' ? channelMeta.topic : undefined);

      // THE WELCOME IS COMPOSED FIRST, AND AN INTAKE ADDS TO IT RATHER THAN REPLACING IT.
      //
      // This composition used to sit BELOW the intake branch, which returned before reaching it. So
      // any deployment that configured an intake silently lost its orientation copy - the access
      // line, the example prompts, the platform note - and opened on a bare question instead. That is
      // what made a premium conversation open with a report-preference question and nothing else, and
      // it would have taken basic down the same way the moment an intake was configured there.
      //
      // Composed unconditionally now: the intake uses it as its opening line, and a conversation with
      // no intake renders exactly what it rendered before.
      // THE ADDRESSED ASSISTANT'S OWN WELCOME, falling back to the classification's configured copy.
      // Two assistants in one classification introduced themselves identically before this.
      const welcomeTypeKey = driftCtx?.conversationType;
      // A MEETING'S OWN CONVERSATION IS THE MEETING'S CHAT (FR27): its room is told by the meeting's cards, and nobody is
      // welcomed here, so no welcome, intake or meeting step runs in it. Its type, not its `meetingOf`, says so, because the
      // creator writes the type before the conversation exists.
      // A MEETING'S TRANSCRIPT CONVERSATION is its lines (C.9.1), and nobody is welcomed there either.
      if (channelArn && (meetingSettingsOf(welcomeTypeKey) || isMeetingTranscriptType(welcomeTypeKey))) return formatLexNothingToPost(event);
      const loaded = await turnTimer.time('welcome', () => loadWelcomeFor(
        turnAssistant,
        channelClassification,
        welcomeTypeKey,
        channelArn,
      ));
      const firstWelcome = !welcomedOnce;
      welcomedOnce = true;
      logPhaseTiming('welcome', turnTimer, { cold: firstWelcome, classification: channelClassification, assistant: turnAssistant });
      // ONE assembled orientation. The deployment's configured copy and the reason this conversation
      // exists are both orientation sources, merged rather than raced: before this, a channel carrying a
      // topic short-circuited past the company name and example prompts entirely.
      const welcomeOrientation: WelcomeOrientation = {
        ...(loaded.orientation ?? {}),
        ...(topic ? { topic } : {}),
        // `triggerContext` is the channel's carry-over LABEL for what a previous conversation was about.
        // Named `priorSubject` in the orientation because that is what it has to be: the drift design's
        // by-reference principle forbids copying the user's message body into a new conversation.
        ...(triggerContext ? { priorSubject: triggerContext } : {}),
        // The way back to the conversation this one continues from. Deep-links to the ORIGINATING MESSAGE
        // when the creating flow recorded one, which is what lets the welcome reference the user's earlier
        // message without copying its text (SPEC-DRIFT-CONVERGENCE's by-reference principle).
        //
        // Composed at WRITE time in the store. The Metadata fallback reassembles the same link from the
        // two structural pointers, which stay in Metadata because routing, live-drift and the data
        // plane all read them.
        ...(driftCtx?.parentRef
          ? { parentRef: driftCtx.parentRef }
          : typeof channelMeta.parentChannelArn === 'string' && channelMeta.parentChannelArn
            ? {
              // THE CHANNEL ID, matching `channel-creation.ts` and the client's own `?conversation=`
              // convention (`ChannelArn.split('/').pop()`). A full ARN here resolves to nothing and
              // the link silently does not navigate.
              parentRef: `?${conversationRef(channelMeta.parentChannelArn.split('/').pop() || channelMeta.parentChannelArn)}`
                + (typeof channelMeta.originatingMessageId === 'string' && channelMeta.originatingMessageId
                  ? `#message=${encodeURIComponent(channelMeta.originatingMessageId)}`
                  : ''),
            }
            : {}),
        // The person's own words that started this conversation, quoted back by the welcome.
        //
        // STORE ONLY — deliberately NO Metadata fallback, following the same rule `host-grounding.ts`
        // states for the private grounding fields: reading a "never put this in Metadata" field back
        // out of Metadata reintroduces exactly the member-writable path the move removed. The quoted
        // body is the person's own text, which the metadata guide puts in the never list.
        //
        // Nothing is stranded by that. `WelcomeIntent` fires on the assistant's membership at channel
        // CREATION, so a channel created before this move already received its welcome and will not
        // compose another; there is no population of old channels waiting to read this.
        ...(driftCtx?.priorMessage ? { priorMessage: driftCtx.priorMessage } : {}),
        // The line the event wrote, for a type whose template names it. Carried by
        // `channel-creation.ts` beside the grounding copy, and rendered only on request.
        ...(driftCtx?.eventSummary ? { eventSummary: driftCtx.eventSummary } : {}),
      };

      // ── A TYPE MAY DECLARE WHAT EACH ROLE SAYS, AND THAT IS WHERE THE DUPLICATE IS FIXED ──────────
      //
      // Two assistants in one room both render the same clause assembly, because that assembly answers
      // "introduce an assistant in a room" and the room is the same for both. Measured twice on the
      // deployment: the ops conversation opened with the identical sentence from each assistant, the
      // second time after the orientation-inheritance gate shipped - which is how it was established
      // that the duplicate belongs to the room's copy rather than to the assistant's.
      //
      // So the TYPE carries the per-role copy (`templateByRole`) and the role comes from the assistant this
      // invocation was addressed as. No role branch lives in the composer: the selection happens here
      // and the renderer is handed one template. A type that declares none, or a role with no entry,
      // falls through to `composeWelcome` unchanged - which is every conversation on a deployment that
      // configures nothing.
      // The assistant's role, gated exactly as the turn's attribution is (`turnRole`): one resolution.
      const welcomeRole = turnRole;
      const roleTemplate = loaded.template;
      // A TEMPLATE REPLACES WHAT IS SAID, NOT WHAT THE WELCOME IS. `variant`,
      // `usedGenericFallback` and the rest are read downstream for logging and for the intake
      // decision, and they describe the composition rather than the copy - so the assembly still
      // produces them and only `content` is overridden. `composeOpening` is also what the console's
      // preview renders, so the preview and this post are one function.
      // A TEMPLATE NAMES ITS VERSION'S VARIABLES TOO (ADR-060, slice 1c), read through the served version.
      // THE ASSISTANT'S OWN NAME, as the room shows it, for an opening that says it (`{{assistantName}}`): the serving
      // version's name, else the name the assistant was provisioned with (`displayNameFor`, the one precedence).
      const welcomeAssistantName = loaded.served?.version.displayName?.trim()
        || turnProfile.displayName?.trim()
        || profiles.displayNameFor(turnProfile.name);
      const opening = composeOpening(roleTemplate, welcomeOrientation, { role: welcomeRole, ...(welcomeAssistantName ? { name: welcomeAssistantName } : {}) },
        routerVariables(loaded.served?.version.variables, { conversationType: welcomeTypeKey }));
      const assembledWelcome = opening.composition;
      const renderedTemplate = opening.rendered;
      if (renderedTemplate) {
        console.log('[Router][WelcomeIntent] the assistant\'s own welcome template rendered', {
          assistant: turnAssistant,
          conversationType: welcomeTypeKey,
          role: welcomeRole,
          contributed: renderedTemplate.contributed,
          missing: renderedTemplate.missing,
          // AN EMPTY RENDER FALLS BACK, and says so. Every line of a template can be dropped when the
          // room carries none of the fields it names, and posting nothing would read as the assistant
          // having failed rather than as having nothing to add.
          usedTemplate: opening.usedTemplate,
        });
      }
      const welcome = { ...assembledWelcome, content: opening.content };

      // ── WHO WELCOMES THE PEOPLE THIS ROOM WAS OPENED FOR (ADR-061 decision 5) ─────────────────────────────────
      //
      // Read from configuration, never from which of the join and the creator's naming finished first. Where a
      // `conversation-opened` run owns the room and its lead, the join posts nothing and starts no intake. Where a
      // `person-joined` run owns every admitted person's welcome, the join greets the room and addresses nobody: no
      // intake, and no `subject` greeting, so each person is welcomed once (`arrivalWelcomeOwner`).
      const arrivals = arrivalWelcomeOwner({ conversationType: welcomeTypeKey, own: loaded.served?.version.eventWorkflows });
      if (channelArn && arrivals === 'conversation-opened') return formatLexNothingToPost(event);

      // Onboarding welcome (opt-in): when a deployment supplies an intake schema,
      // the welcome is the richer context-gathering flow instead of the static
      // greeting. Show the greeting + the first field's question and store the
      // intake state on the channel context row, naming the person it belongs to;
      // their answers drive the FSM on the following turns (see the intake
      // interception below). Inert (config is
      // null) unless ONBOARDING_INTAKE / ONBOARDING_INTAKE_PARAM is set.
      const loadedIntake = await intakeForAssistant(turnProfile.name, channelClassification);
      // ── CHECKED BEFORE ASKED, CHEAPLY ─────────────────
      //
      // Drop every field the deployment already asserts, so an intake asks only for what is genuinely
      // unknown. When nothing is left, `intakeAfterChecking` returns null and this whole branch is
      // skipped - the conversation opens normally with no questions at all.
      //
      // CHEAP, AND THAT IS THE DECISION RATHER THAN AN OVERSIGHT. Only what this turn already holds:
      // whether a persona is configured, the classification already resolved above, and the stored
      // facts the once-per-user gate reads anyway. A thorough check would also consult company docs,
      // which costs a tool call BEFORE the first reply - and the rule exists precisely so an intake
      // never sits in front of a question somebody is waiting on.
      //
      // THE OTHER HALF OF THE RULE ALREADY HOLDS HERE: this is `WelcomeIntent`, so an intake that does
      // run runs at conversation OPEN, not in front of a real question.
      //
      // The persona is the ACTIVE VERSION's, the same source the processor reads first, resolved only
      // when a field asserts by persona. The environment seam alone never matched here: the stacks set
      // the persona parameter on the processor, not on this handler. A persona held only in that
      // parameter is still not visible here, and the field is then ASKED - the annoying direction.
      //
      // The ASSISTANT's version, the same assistant the intake came from. The environment persona is the
      // classification's, so it counts only for the classification's primary (`deploymentCopyAppliesTo`).
      const intakeFacts: KnownFacts = {
        hasPersona: loadedIntake?.fields.some((f) => f.assertedBy?.includes('persona'))
          ? (deploymentCopyAppliesTo(turnProfile.name, profiles.profileFor(channelClassification)?.name)
            && Boolean(process.env.ASSISTANT_SYSTEM_PROMPT?.trim()))
            || await resolveActiveProfile(turnProfile.name, { ssm: ssmClient, ssmRoot: SSM_ROOT })
              .then((a) => Boolean(a?.persona?.trim())).catch(() => false)
          : false,
        classification: channelClassification,
      };
      // The profile half is applied after the gate below, from the read the gate makes.
      const intakeConfig = intakeAfterChecking(loadedIntake, intakeFacts);
      if (loadedIntake && !intakeConfig) {
        console.log('[Router][WelcomeIntent] every intake field is already asserted; asking nothing', {
          fields: loadedIntake.fields.map((f) => f.key),
        });
      }
      // A WELCOME THAT RUNS OWNS THE INTAKE (ADR-061 decision 2, W1): its author decides whether a `start_intake` step
      // follows the greeting, replaces it or is left out, so the join starts none of its own and the welcome runs below. A
      // drift-spawned room keeps the opening that answers the question it was spawned for, and its intake.
      const workflowOwnsIntake = !driftCtx?.priorMessage && loaded.plan.runs;
      if (isOnboardingEnabled(intakeConfig) && arrivals === 'person-joined') {
        console.log('[Router][WelcomeIntent] a person-joined run welcomes the people this room was opened for; no intake starts here');
      } else if (isOnboardingEnabled(intakeConfig) && workflowOwnsIntake) {
        console.log('[Router][WelcomeIntent] the workflow welcome offers the intake as its own step, where its author put one');
      } else if (isOnboardingEnabled(intakeConfig)) {
        // Once-per-user (SPEC-USER-PROFILE-AND-ONBOARDING §2/§3). Onboarding needs ONE person to key on, so
        // it applies to the `single` shape only: a group has no single subject whose profile the gate could
        // read, and a conversation with no humans yet (alert-initiated) has nobody to onboard. Neither is a
        // failure, so neither falls open to asking questions of a group.
        const { ctx: participants, source } = await resolveParticipants(channelArn, botArn);
        console.log('[Router][WelcomeIntent] participants', {
          focus: participants.focus, humans: participants.humans.length, source,
        });

        const gate = onboardingApplies(participants)
          ? await onboardingStatus(participants.subject)
          : null;
        // `toAsk` is THE intake for this conversation. `startIntake` pins its keys on the row, and every
        // answer turn runs exactly that list (`intakeAsStarted`), so the two paths cannot disagree.
        const toAsk = gate && !gate.onboarded
          ? intakeAfterChecking(intakeConfig, { ...intakeFacts, profileFacts: gate.facts, profilePreferences: gate.preferences })
          : null;
        if (!gate) {
          console.log('[Router][WelcomeIntent] onboarding does not apply to this shape; skipping intake', {
            focus: participants.focus,
          });
        } else if (gate.onboarded) {
          console.log('[Router][WelcomeIntent] participant already onboarded; skipping intake');
        } else if (!toAsk) {
          console.log('[Router][WelcomeIntent] the stored profile answers every remaining field; asking nothing');
        } else {
          // The ORIENTATION WELCOME is the opening line, so the intake adds its question to what the
          // conversation would have said anyway rather than standing in place of it.
          const step = startIntake({ ...toAsk, words: await turnWords() }, welcome.content);
          // THE QUESTION IS ASKED ONLY IF THE INTAKE WAS RECORDED. The answers are intercepted from the
          // stored row, so a question sent without one is a question whose answer nothing reads: the
          // person replies, the working assistant answers instead, and they are never onboarded. A failed
          // write falls through to the ordinary welcome, and the next conversation offers the intake again.
          const recorded = await putChannelContext(channelArn, {
            onboardingIntake: { ...step.state, subject: participants.subject },
          });
          if (recorded) {
            console.log('[Router][WelcomeIntent] onboarding intake started', { fields: toAsk.fields.length });
            return formatLexResponse(event, [{ contentType: 'PlainText', content: step.reply }]);
          }
          console.warn('[Router][WelcomeIntent] the intake could not be recorded; using the ordinary welcome');
        }
      }


      // A single absent field only omits its own piece of copy — it never falls back to the generic
      // greeting and never discards the fields that ARE configured. What it does do is get recorded,
      // because degraded copy is the only symptom this failure has.
      // Where the assistant's own template rendered, the template is the copy, and the assembly's shortfalls are not.
      for (const defect of welcomeConfigDefects({
        classification: channelClassification,
        param: WELCOME_PARAM,
        loaded,
        usedTemplate: opening.usedTemplate,
        composition: assembledWelcome,
      })) recordWelcomeConfigDefect(defect);

      console.log('[Router][WelcomeIntent]', {
        variant: welcome.variant,
        // What actually reached the user, not just what was configured. `contributed` is the readable
        // form of "which orientation sources landed in this welcome".
        contributed: welcome.contributed,
        missingFields: welcome.missingFields,
      });
      // ═══════════════════════════════════════════════════════════════
      // ANSWER THE QUESTION THAT STARTED THIS CONVERSATION, so the person does not retype it.
      //
      // A drift-spawned conversation quotes what they said ("You asked: > …") and, until now, answered
      // nothing — the welcome was a terminal message and the user had to ask again in the new thread.
      //
      // The welcome becomes the PLACEHOLDER, the same shape every other turn uses: it carries the
      // `<!--corr:{id}-->` marker, the processor resolves it and updates it in place. `messagePrefix`
      // is what keeps the welcome visible — a plain update replaces content, which would discard the
      // orientation copy to show the answer.
      //
      // ONLY on a spawned conversation. `priorMessage` is set solely by the drift creation path, so an
      // ordinary new conversation keeps a plain, unmarked welcome and dispatches nothing.
      //
      // The correlation id is derived from the SPAWNING message, exactly as an ordinary turn derives
      // from the user's, so a repeated WelcomeIntent for the same channel collapses on the processor's
      // own claim instead of answering twice.
      // ═══════════════════════════════════════════════════════════════
      if (driftCtx?.priorMessage && channelArn) {
        const welcomeCorrelationId = turnCorrelationId({
          channelArn,
          senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '',
          userMessage: driftCtx.priorMessage,
        });
        const welcomeProcessorArn = await resolveAsyncProcessorArn(channelClassification);
        if (welcomeProcessorArn) {
          // The drift-spawned welcome declares its kind for the same reason the ordinary one does: it
          // opens a conversation rather than answering a message. It keeps its correlation marker,
          // which is a different claim - that marker is how the worker finds this placeholder.
          // `assistant` for the same reason `kind` is here: this is a Lex-entry return with no
          // metadata channel, and it carries a correlation marker so the ledger counts it as a turn.
          // Without the declaration it counts as a turn by an unknown assistant.
          // AND ITS ENTRY, on both carriers: the welcome came through this router's own door and its turn answers
          // the spawning question, so it records that door like any turn a message started.
          const welcomeEntry = isFlowEntry(event) ? 'flow' as const : 'lex' as const;
          const withMarker = withTurnDeclaration(
            `${welcome.content}\n\n<!--corr:${welcomeCorrelationId}-->`,
            {
              kind: 'welcome',
              entry: welcomeEntry,
              ...(spoke.attribution?.agentType && { assistant: spoke.attribution.agentType }),
            },
          );
          await invokeAsync(welcomeProcessorArn, {
            channelArn,
            correlationId: welcomeCorrelationId,
            userMessage: driftCtx.priorMessage,
            classification: channelClassification,
            botArn,
            entry: welcomeEntry,
            // Keep the welcome above the answer.
            messagePrefix: welcome.content,
          });
          // ── THIS TURN'S PLACEHOLDER HAS NO MAPPING, AND CANNOT (measured 2026-09-22) ───────────
          //
          // Every other path writes `corr# -> MessageId` before the worker needs it: a bypass claims
          // it at the send (`postAsAssistant`), and the flow claims it as the message crosses. This
          // one can do neither. The content is RETURNED for Amazon Chime SDK to materialize, so the
          // router never sees a MessageId to record, and the message is standard - the assistants
          // carry `StandardMessages: NONE`, so nothing invokes the flow to claim it either.
          //
          // So the worker finds no mapping and falls to `scanForPlaceholderMessage`, which finds it:
          // the message genuinely exists. Measured over three days, this was every drift-spawned
          // welcome, four of them, all resolving `resolved: true`.
          //
          // THAT IS THE DESIGN, NOT A GAP. Posting it here instead and claiming at the send is the
          // obvious alternative and is BLOCKED: Chime materializes a message even from an empty
          // `messages` array (ADR-025, verified live), so returning silence would leave a stray
          // envelope beside the welcome. One billed `ListChannelMessages` per drift-spawned
          // conversation is the honest price of that, and it is paid once per NEW conversation
          // rather than per turn.
          console.log('[Router][WelcomeIntent] answering the spawning question in place', {
            correlationId: welcomeCorrelationId,
          });
          return formatLexResponse(event, [{ contentType: 'PlainText', content: withMarker }]);
        }
        console.warn('[Router][WelcomeIntent] no async processor resolved; the spawning question '
          + 'stays quoted but unanswered');
      }

      // ── THE WELCOME IS THE WORKFLOW `WelcomeIntent` STARTS (W1, ADR-061) ──────────────────────────────────────
      //
      // What the room's type selected (`loadWelcomeFor`) decides how it is said, read from the profile read that
      // composed the opening, so the check is synchronous. A welcome that RUNS (its opening followed by sends, an intake
      // step or an agent step) posts each step itself, the opening composed above among them, and the intent posts
      // nothing, so the room is greeted once. A welcome said by this reply is the opening returned below, with its one
      // PROMPT turn dispatched behind it (SPEC-WELCOME-AND-CONTEXT FR24): the opening is the welcome whatever happens
      // next (FR2), and the prompt turn's one added wait is the dispatch, an asynchronous invoke; the meter, the roster
      // and the template are the processor's, after it. Only the conversation's plain welcome dispatches it: a
      // drift-spawned welcome already answers its question, and an intake asks one, so either would put a second
      // responder in the room.
      const promptValues: Record<string, string> = {
        ...(welcomeOrientation.topic ? { topic: welcomeOrientation.topic } : {}),
        ...(welcomeOrientation.eventSummary ? { event: welcomeOrientation.eventSummary } : {}),
        ...(welcomeRole ? { role: welcomeRole } : {}),
      };
      if (channelArn && loaded.plan.runs) {
        const { ctx: participants } = await resolveParticipants(channelArn, botArn).catch(() => ({ ctx: { subject: '' } as { subject: string } }));
        // HANDED TO THE WORKFLOWS FUNCTION (DESIGN-ROUTER-DECOMPOSITION section 5), which loads the welcome the room's type selects
        // from its own records and runs it; the turn posts nothing, as it posted nothing when it ran the welcome itself.
        await handOffAsync('aeTurnWelcome', {
          channelArn, botArn, assistant: turnAssistant ?? '',
          ...(welcomeTypeKey ? { conversationType: welcomeTypeKey } : {}),
          // A `person-joined` run owns the subject's welcome here, so the join's `subject` steps address nobody.
          ...(participants.subject && arrivals !== 'person-joined' ? { subject: userArnFor(channelArn.split('/channel/')[0], participants.subject) } : {}),
          values: {
            ...(welcomeOrientation.topic ? { topic: welcomeOrientation.topic } : {}),
            ...(welcomeRole ? { role: welcomeRole } : {}),
          },
          welcome: { opening: welcome.content, promptValues },
          participants: participants as ParticipantContext,
        });
        return formatLexNothingToPost(event);
      }
      if (channelArn && loaded.plan.prompt) {
        await dispatchWelcomePrompt({
          channelArn,
          botArn,
          request: { template: loaded.plan.prompt.template, tools: loaded.plan.prompt.tools ?? [], values: promptValues },
        });
      }
      // A WELCOME ANSWERS NOTHING, AND NOW SAYS SO. It fires on the assistant's
      // membership at channel creation, so nobody sent anything to provoke it. Undeclared it fell into
      // the "answer" bucket - which means "declared nothing", not "is an answer" - and got paired to
      // whatever message happened to precede it, contributing a reply time measured from nothing.
      //
      // DECLARED IN CONTENT because this message is RETURNED for Amazon Chime SDK to materialize, so
      // there is no Metadata this handler controls. The marker is stripped before display by the same
      // parser that strips every other one.
      return formatLexResponse(event, [{ contentType: 'PlainText', content: withTurnDeclaration(welcome.content, { kind: 'welcome' }) }]);
    }

    // A PERSON OF ANOTHER ISSUER holds no clearance group in any directory this deployment reads, and
    // `resolveUserClearance` says so (`fromIssuer: false`) rather than answering a lookup failure. Their
    // reach is the conversation they were provisioned into, and IAM already decided they may send in it
    // (see below), so the channel's classification IS authoritative for them. Nothing here reads the
    // person's id: which issuer a person signs in through lives only in `Identities`.
    const senderPersonArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
    const resolvedClearance = await resolveUserClearance(senderPersonArn);
    const scopedByIssuer = !resolvedClearance.fromIssuer;
    const { clearance: userClearance, isAdmin: isExemptAdmin } = scopedByIssuer
      ? { clearance: channelClassification, isAdmin: false } // a person of another issuer is never abuse-exempt
      : resolvedClearance;
    // ONE CHANNEL, ONE CLASSIFICATION, AND IAM IS WHAT DECIDES IT.
    //
    // This was `minRank(channelClassification, userClearance)`: a per-person cap applied in
    // application code. Two members of the SAME conversation could therefore be answered at
    // different classifications - different model, different context scope - which is not a
    // property a conversation can coherently have, and nothing in the room would explain it.
    //
    // The cap also decided nothing that IAM had not already decided. The channel-scoped Allow
    // (`classificationChannelScopedAllow`) is applied to the per-classification COGNITO USER roles
    // as well as the assistant roles, and it is fail-closed: a basic-cleared identity has no grant
    // on a premium-tagged channel and cannot send into it at all. So a message ARRIVING here is
    // itself proof that IAM permitted this person to act on this channel, at this classification.
    // The only reachable disagreement was the harmless direction - a higher-cleared person in a
    // lower channel - where the min already returned the channel value.
    //
    // AND IT DOWNGRADED ON AN OUTAGE. `resolveUserClearance` answers `basic` for ANY failure, and
    // for an unset pool id. So a Cognito throttle during a turn in a premium conversation quietly
    // routed it to the BASIC processor: a worse model and a narrower context, in a channel IAM was
    // perfectly willing to serve at premium, with nothing said to anybody. A transient fault
    // presenting as a policy decision is exactly the confusion invariant E exists to stop.
    const effectiveClassification = channelClassification;

    // STILL REPORTED, and it means something stronger now. This is no longer the routine downgrade
    // it was when the cap existed: IAM should have refused this person this channel, so a mismatch
    // is either a tagging gap or a clearance lookup that failed, and both want a person.
    // ── THE ANOMALY IS REACH, NOT EQUALITY ──────────────────────────────────────────────────────
    //
    // This warned whenever the two values DIFFERED, which was only the right question while a holder's
    // reach was "own rank and below" and the two could be compared as one ladder. A holder carries a
    // token naming a SET now, so difference is the ordinary case: a premium holder in a basic room
    // holds `premium` and the room is `basic`, and nothing is wrong. Warning on that logs a
    // SecurityEvent for normal traffic, which is how a real one stops being noticed.
    //
    // What is genuinely anomalous is a sender whose reach does NOT include this channel: IAM should
    // have refused them the send, so either the channel tag is missing or the clearance lookup failed.
    // That is the condition worth a person's attention, and it is the one this now reports.
    // AN UNRESOLVED CLEARANCE REACHES NOTHING, so the check below fires - which is the point. It
    // used to be impossible to get here without a clearance because the floor was always returned;
    // now "we could not establish who this is" is distinguishable from "they are basic", and only the
    // first is worth a person's attention.
    // THE WHOLE HELD SET (ADR-073): a person reaches what any classification they hold grants, and their session is one of them.
    const userHeld = scopedByIssuer ? undefined : resolvedClearance.held;
    const senderReach = profiles.reachOf({ token: userClearance, adminPlane: !scopedByIssuer && resolvedClearance.adminPlane === true, held: userHeld });
    if (!scopedByIssuer && !senderReach.includes(channelClassification)) {
      console.warn('[Router][SecurityEvent] sender does not reach this channel classification', {
        personId,
        channelArn,
        channelClassification,
        userClearance,
        senderReach,
        effectiveClassification,
      });
      // A CLEARANCE THAT DOES NOT REACH THIS ROOM ENDS THE TURN, AND SO DOES ONE THAT CANNOT BE ESTABLISHED (`resolveUserClearance`:
      // the caller refuses the turn). A session vended before a downgrade, or before the person was removed from their pool, can
      // still post for its remaining life, so the turn reads the clearance the person holds now, and answers only on one it read.
      recordClassificationBoundaryRefusal({ channelArn, assistant: STATIC_CLASSIFICATION, refusedAt: 'sender-reach' });
      await reportTurnNotStarted({
        event, channelArn, botArn: '', notice: false,
        why: userClearance === undefined ? 'the sender\'s clearance could not be established' : 'the sender\'s clearance does not reach this conversation',
      });
      return formatLexSilentResponse(event);
    }
    // A SENDER WHOSE ISSUER DECIDES ONLY FROM A TOKEN is read through what the exchange recorded it decided at
    // their last sign-in (C3). EVIDENCE, FLAGGED AND NEVER APPLIED: the turn is still answered at the channel's
    // classification, which IAM decided they may send in. A record that does not reach this channel, or is
    // older than its issuer allows, is worth a person's attention.
    for (const e of scopedByIssuer ? resolvedClearance.lastSignIn ?? [] : []) {
      if (!e.stale && profiles.grantsFor(e.classification).includes(channelClassification)) continue;
      console.warn(`[Router][SecurityEvent] the sender's recorded clearance decision ${e.stale ? 'is stale' : 'does not reach this channel classification'}`, {
        personId, channelArn, channelClassification, issuer: e.issuer, recorded: e.classification, recordedAt: e.at, stale: e.stale,
      });
    }

    const asyncProcessorArn = await resolveAsyncProcessorArn(effectiveClassification);
    // Does the ADDRESSED assistant's profile use the LLM intent classifier? A deployment-time field,
    // read from the turn's assistant profile. True for every shipped assistant, `ops-premium` included.
    const usesLlmClassifier = turnProfile.classifierMode === 'llm';

    console.log('[Router] Resolved', {
      effectiveClassification,
      channelClassification,
      userClearance,
      asyncProcessorArn: asyncProcessorArn.split(':').pop(),
    });

    // Cap length HERE, at the entry, before it drives any expensive work: the intent classifier
    // (an LLM call) and drift detection (an embedding call) both run on this string, so a pathologically
    // long message would otherwise pay full classifier + embedding cost before the processor's own cap.
    // MAX_USER_MESSAGE_LENGTH (0/unset ⇒ off) rides abuse.env onto this handler.
    let userMessage = capUserMessage(decodeURIComponent(event.inputTranscript || '').trim());

    // ── A HANDED-OVER TURN STARTS ONLY FROM A REAL HANDOVER MESSAGE ──────────────────────────────
    //
    // The payload says "handover"; the conversation has to agree. The handover message is read back as
    // this turn's own bearer and verified (`verifyHandover`), and anything that does not verify ends here
    // with no reply. This is what closes the old shape, where any caller able to invoke this handler could
    // start another assistant's turn by naming that assistant in a payload.
    if (arrivedByHandover(event)) {
      const handoverMessageId = event.requestAttributes?.[BYPASS_HANDOVER_MESSAGE_ATTR] || '';
      const personMessageId = event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR] || '';
      const verified = handoverMessageId && personMessageId && channelArn
        ? await verifyHandover({ channelArn, handoverMessageId, personMessageId, selfBotArn: botArn, classificationBotArn })
        : null;
      if (!verified) {
        if (!handoverMessageId) {
          console.error('[Router][SecurityEvent] a handed-over turn arrived without a handover message; refusing', {
            channelArn, asBot: botIdFromArn(botArn),
          });
        }
        return formatLexSilentResponse(event);
      }
      // The sender is what the verified message says, never what the payload claimed.
      event.requestAttributes = {
        ...(event.requestAttributes || {}),
        ...(verified.marker.kind === 'task' ? { [BYPASS_HANDOVER_ATTR]: verified.fromAssistantId } : {}),
        ...(verified.marker.intent ? { [BYPASS_HANDED_INTENT_ATTR]: verified.marker.intent } : {}),
      };
      // A TASK HANDOVER CARRIES THE PERSON'S WORDS, because their answer may have been private to the
      // assistant that handed it over (`handoverContent`). Read from the verified message, not the payload.
      if (!userMessage && verified.marker.kind === 'task') {
        userMessage = capUserMessage(handoverCarriedText(verified.content));
      }
    }

    // ── A JOIN RECAP IS THE ROOM'S PRIMARY, PRIVATELY, TO A PERSON WHO IS IN THE ROOM ─────────────
    //
    // Checked against the conversation before anything is spent (`joinRecapRefusal`); a refusal ends the
    // turn with no reply. Then the turn is made what it is: targeted at the new member whatever the
    // payload declared, and answering this assistant's own request for a recap (`joinRecapRequest`),
    // so the words the model is asked come from the assistant's copy and never from the caller.
    if (isJoinRecap(event)) {
      const refusal = await joinRecapRefusal(event, channelArn, botArn);
      if (refusal) {
        console.error('[Router][SecurityEvent] refused a join recap', {
          reason: refusal, channelArn, asBot: botIdFromArn(botArn),
        });
        return formatLexSilentResponse(event);
      }
      event.requestAttributes = { ...(event.requestAttributes || {}), [BYPASS_TARGETED_ATTR]: '1' };
      const recapVersion = await resolveActiveProfile(turnProfile.name, { ssm: ssmClient, ssmRoot: SSM_ROOT }).catch(() => undefined);
      userMessage = capUserMessage(await joinRecapRequestFor({
        classification: STATIC_CLASSIFICATION, assistant: turnProfile.name, messages: recapVersion?.messages,
      }));
    }

    // ── A HANDED-OVER TURN RESOLVES THE MESSAGE ITSELF ────────────────────────────────────────────
    //
    // A roommate handover carries a REFERENCE and not the text, so the transcript is empty here. The
    // whole point of the reference is that the receiver reads the conversation with ITS OWN permissions:
    // the boundary is what this assistant may read, not the sending assistant's judgment about what is
    // safe to repeat, and nothing is republished because nothing was copied.
    //
    // WITHOUT THIS THE DESIGN IS ONLY AN INTENTION. Measured: the specialist answered "it looks like your
    // message came through empty" - it had been handed a question and no way to see it. An earlier turn
    // appeared to work only because the same question was already in the conversation history, which is
    // luck rather than a mechanism.
    //
    // FAILS TOWARD THE EMPTY TRANSCRIPT rather than throwing: a read this assistant is not entitled to
    // make is the boundary working, and the turn then behaves as it does for any message it cannot see.
    if (!userMessage && channelArn) {
      const referencedId = event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR];
      if (referencedId) {
        userMessage = capUserMessage(await readMessageText(channelArn, referencedId, botArn));
        console.log('[Router] resolved the handed-over message by reference', {
          referencedId, resolved: userMessage.length > 0,
        });
      }
    }

    // ── A HANDOVER THIS ASSISTANT CANNOT COMPLETE IS SAID OUT LOUD, BY THIS ASSISTANT ─────────────
    //
    // THE WINDOW THIS CLOSES. The sender answered "I have passed it along, and their reply will follow
    // here" and returned - before the turn claim, before any placeholder - and the dispatch is a
    // fire-and-forget invoke. So if the reference cannot be resolved here, the person has been promised a
    // reply by one assistant and nothing arrives from the other. That is worse than the silence it
    // replaced, because a promise was made: the room shows a handover that looks successful and a question
    // that is never answered again.
    //
    // IT SPEAKS AS ITSELF rather than failing the turn, which is tenet D5: a dependency that fails degrades
    // to a helpful response instead of silence. Failing would be no better than the gap - an async invoke's
    // exception is retried and then dropped, with nobody in the room told either time.
    //
    // IT ASKS FOR THE QUESTION AGAIN rather than explaining a reference it could not read. The person does
    // not know a reference was involved and does not need to; what they need is the one action that gets
    // them an answer. The log carries the diagnosis.
    //
    // REACHED ONLY WHEN THE TRANSCRIPT IS GENUINELY EMPTY, so an ordinary turn cannot land here: a direct
    // Lex turn always carries its text, and a handover that resolved its reference has it by now.
    if (!userMessage && arrivedByHandover(event)) {
      console.error('[Router] a handed-over turn could not resolve the message it was given; telling the '
        + 'person rather than going quiet', {
        channelArn,
        referencedId: event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR] || '(none)',
        asBot: botIdFromArn(botArn),
      });
      return formatLexResponse(event, [{
        contentType: 'PlainText',
        content: templateLine('handover-unresolved', await turnWords()),
      }]);
    }

    /**
     * THE TEXT AS IT WAS SENT, kept because one thing downstream matches on it CHARACTER FOR
     * CHARACTER.
     *
     * Chime hands Lex no message id (measured), so `findInboundMessage` locates the inbound message
     * by comparing stored content against this string. Stripping the private address out of
     * `userMessage` - which is right for the MODEL, since the address is not part of the question -
     * silently broke that comparison for every `.member` message: the lookup missed, so the turn
     * declared no `answers=`, and `inboundTaskFields` lost `visibility`. The task then reads as private
     * (absent fails closed), so every shared request whose lookup missed would lose its visibility too.
     *
     * So the model gets the question and the lookup gets the message. They are different strings on
     * purpose.
     *
     */
    const inboundText = userMessage;

    // THE PRIVATE ADDRESS IS NOT PART OF THE REQUEST (ADR-034). ".assistant draft me a reply" asks
    // for a draft; handing the model its own name as the first word makes the address part of the
    // question it answers, which is the same reason an `@` token is stripped before dispatch.
    //
    // RESOLVED FROM THE ROSTER, NOT FROM THE SHAPE OF THE TEXT. The token is stripped only when it
    // names a member of this conversation in full - so ".env is missing" reaches the model exactly as
    // written, because it is a sentence about a file and not an address.
    //
    // Gated on a cheap anchored test, so an ordinary message pays no membership read to answer a
    // question its first character settles.
    if (mightAddressPrivately(userMessage)) {
      const size = await resolveChannelSize(chimeClient, channelArn, await getBotArn());
      // The `.`-addressed entry shape, and one of the three the deny-test covers. Measured refused
      // for a premium router in a basic room on 2026-09-17, and before ADR-045 the empty roster read
      // as "nobody was addressed" and the turn continued into the model.
      if (size.refused) {
        return refuseAtClassificationBoundary(event, channelArn, 'channel-size:private-address');
      }
      const privateTo = resolvePrivateTarget(userMessage, size.members);
      if (privateTo) {
        userMessage = stripPrivatePrefix(userMessage, privateTo);
        console.log('[Router] private prefix resolved; the address is not part of the request', {
          addresseeIsAssistant: privateTo.isBot,
          rosterSize: size.members.length,
        });
      }
    }

    // `/stop` - CANCEL THE WORK IN THIS CONVERSATION, and it runs before everything below.
    //
    // A COMMAND, for the reasons `/battle end` is one: "stop" typed mid-sentence is ambiguous, a wrong
    // guess throws away work the person wanted, and a decision that depends on recognizing a phrase
    // does not survive the conversation being held in another language (tenet D11). A literal token
    // cannot be misread and reads the same everywhere.
    //
    // FIRST, because it is the escape hatch. The declining guard below tells people to send this, so
    // it has to reach the runtime even when the assistant believes it owes them a step - anything that
    // could swallow it would make the way out unreachable exactly when it is needed.
    //
    // AND BEFORE ANYTHING IS READ FOR IT: the intake, the intent classifier and the waiting-task step
    // all run below this (ADR-033 "Cancellation", DESIGN-TASK-ACCESS 2.5: an interrupt is acted on
    // immediately, before anything else is read). Placed after them, a stop waited on a model call to
    // be answered, and the waiting-task step had already applied it as an answer, so a REFUSED private
    // stop still handed the person's task back to the assistant. Only the text it parses is needed
    // here, with the private address already stripped above.
    // MENTION-TOLERANT, and that is a fix rather than a convenience. In a room with several
    // assistants Amazon Chime SDK puts them in MENTIONS mode, so the only way to reach one is to
    // mention it - and the exact-match check this replaces (`message === '/stop'`) failed on
    // `@analyst /stop`. The escape hatch was unreachable in exactly the rooms where naming a target
    // is the point. See `lib/stop-target.ts`.
    // ── "GET ME A PERSON" (WT28): THE PLATFORM EXIT NO VERSION CAN REMOVE ─────────────────────────────
    //
    // Read here, beside `/stop` and before the intake, the classifier, a waiting task or any version's workflow, so nothing an
    // assistant's version declares can swallow it, and it is the message itself, never a phrase (D11). Who is brought in is the
    // conversation TYPE's (`escalation`), never the version's: the creator adds the role's admitted holders to this same
    // conversation (`aeRoleAdd`, WT127), and where the deployment declares a contact center for this classification a task is
    // started there too (`startEscalationTask`). Every line said is a template.
    if (channelArn && isPersonCommand(userMessage)) {
      const personWords = await turnWords();
      const refused = await relayedDecisionRefusal(event, channelArn, 'person', personWords);
      if (refused) return refused;
      const say = (name: string) => formatLexResponse(event, [{ contentType: 'PlainText', content: templateLine(name, personWords) }]);
      const typeKey = (await getChannelContext(channelArn, { consistent: true }).catch(() => null))?.conversationType;
      const role = typeKey ? PATTERN_TYPES[typeKey]?.escalation?.role : undefined;
      if (!role) return say('person-not-offered');
      // ASKED ON THE WORKFLOWS FUNCTION, which holds the creator's role-add alias and the contact center (section 5).
      const asked = (await handOffSync('aeTurnPerson', { channelArn, role, botArn }))?.asked ?? false;
      return say(asked ? 'person-requested' : 'person-unavailable');
    }

    // ── A MANUAL STAGE (`manualStages` on the conversation's type), such as a technician's Arrived and Leaving ──
    //
    // The message itself, never a phrase (D11), read here beside `/person`, ahead of every workflow and the model. Acted on only for
    // the holder of the declared role, in an open conversation of this classification that watches its subject; it puts the
    // declared event on the declared own bus (`sendManualStage`). Every line said is a template.
    const manualStage = channelArn ? manualStageCommand(userMessage) : undefined;
    if (channelArn && manualStage) {
      const stageWords = await turnWords();
      const refused = await relayedDecisionRefusal(event, channelArn, 'manual-stage', stageWords);
      if (refused) return refused;
      // PUT ON THE WORKFLOWS FUNCTION, which holds the own bus (section 5). An unreachable function is a failed put, said as one.
      const out = (await handOffSync('aeTurnStage', { room: channelArn, senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '', stage: manualStage }))
        ?? { sent: false, reason: 'put-failed' };
      if (!out.sent) console.info('[Router][manual-stage] a manual stage was refused; nothing was put', { reason: out.reason, stage: manualStage });
      return formatLexResponse(event, [{
        contentType: 'PlainText',
        content: out.sent ? templateLine('manual-stage-sent', stageWords, { form: manualStage }) : templateLine('manual-stage-refused', stageWords, out.reason === 'put-failed' || out.reason === 'no-own-bus' ? { form: 'failed' } : {}),
      }]);
    }

    const parsedStop = parseStopCommand(userMessage);
    if (parsedStop.isStop) {
      const thisResponderId = principalIdFromArn(botArn);

      // WHICH ASSISTANT THIS STOP NAMED, resolved by lookup and never by a model call: the
      // deterministic path must not wait on a judgement (DESIGN section 1.2). The membership read is
      // the one the router already caches for this container, so this costs a filter rather than a
      // Chime call.
      const stopTarget = resolveStopTarget({
        addressed: parsedStop.addressed,
        assistantCount: await countAssistantsInChannel(channelArn, botArn),
        thisResponderId,
      });

      // THIS ASSISTANT'S OWN WORDING WHERE THE DEPLOYMENT CONFIGURED ANY. Resolution is cached per
      // container, the same bargain the queue notice strikes: configuration is affordable on this
      // path where a model call is not. Fixed English here would mean a configured persona never
      // reached the one line posted at the moment somebody asked things to stop, and a conversation
      // held in another language got English at exactly that moment (tenets P5 and D11).
      const stopWords = await turnWords();

      // ── A STOP IS SENT TO THE WHOLE ROOM, OR IT IS NOT A STOP ─────────────────
      //
      // A stop halts this assistant for everybody in the conversation. Sent privately, the room watches
      // the assistant stop working with nothing to say why. So a private stop is refused before anything
      // is stopped, and the refusal is the Lex reply, which inherits the private message's targeting and
      // reaches only the sender.
      //
      // Private here means it did not come through the channel flow in a group. A public `/stop` in a
      // room reaches the flow whether or not it names an assistant - the CHAT_COMMANDS registry
      // dispatches an unaddressed one to the primary assistant - so it arrives as a flow entry either
      // way. What reaches the Lex entry directly in a room was sent with a Target, which is what makes
      // it private. A 1:1 has no room to hide from, so it proceeds. A room whose size cannot be read
      // proceeds too: refusing a stop on a failed read would take away the escape hatch exactly when
      // something is already going wrong.
      if (!isFlowEntry(event) && channelArn) {
        const room = await resolveChannelSize(chimeClient, channelArn, botArn);
        // THE ESCAPE-HATCH ARGUMENT ABOVE IS ABOUT AN UNREADABLE ROOM, NOT A REFUSED ONE, and the two
        // part company here. Proceeding on `unknown` protects a stop during an outage. A refusal is
        // not an outage: it says this assistant may not act in this conversation, so there is nothing
        // of its own running here for a stop to halt. Ending the turn is therefore not taking the
        // escape hatch away - the thing the hatch exists to stop is already not happening.
        if (room.refused) {
          return refuseAtClassificationBoundary(event, channelArn, 'channel-size:private-stop');
        }
        if (!room.unknown && !room.isOneToOne) {
          console.log('[Router] /stop was sent privately in a group; refusing it', { channelArn });
          return formatLexResponse(event, [{
            contentType: 'PlainText',
            content: templateLine('stop-must-be-public', stopWords),
          }]);
        }
      }

      // AMBIGUOUS MEANS ASK, NEVER GUESS. Picking one assistant silences work the person may have
      // been watching; picking all of them destroys work nobody asked to lose. Nothing is stopped on
      // this branch, deliberately: the person is one word away from an unambiguous stop, and a guess
      // is not recoverable by them.
      if (stopTarget.kind === 'ambiguous') {
        console.log('[Router] /stop was not addressed and this room holds several assistants; asking', {
          channelArn, assistantCount: stopTarget.assistantCount,
        });
        return formatLexResponse(
          event,
          [{
            contentType: 'PlainText',
            content: templateLine('stop-ambiguous', stopWords),
          }],
        );
      }

      // COMPLETED WORK IS KEPT; WORK IN PROGRESS IS CANCELLED; THEN THEY ARE ASKED HOW TO PROCEED
      // (ADR-033).
      //
      // `/stop` means "stop what you are doing", and the open work is what the assistant is doing.
      // Finished work is not in this selection at all: it reads open tasks only, so nothing the person
      // already received can be cancelled by stopping what came after it.
      //
      // SCOPED TO THE ASSISTANT IT NAMED, as well as to the person who asked. `assistantId` is the
      // stable "whose work this is", unlike the owner, which moves between the person and the
      // assistant at every step boundary.
      const held = await selectStoppableTasks(channelArn, personId, stopTarget.responderId);
      // AND STOP THE TURN THAT IS ALREADY RUNNING, FIRST. Without this the Lambda mid-answer still
      // posts, so a person who stopped a report receives the report and the escape hatch did not work
      // from their side. This is the half that must not fail: it is the only part of a stop the person
      // can see working, so it is written before the cancel can cost it anything.
      await recordStop(channelArn, personId, stopTarget.responderId);
      // /stop ENDS THE PERSON'S OWN RUN (ADR-067 WT28): the platform's exit, which no team's workflow removes. A run waiting
      // on the work being stopped does not go on down its failure edge: its continuation is taken as `stopped` BEFORE the
      // cancel, so the cancel's settlement naming finds it taken and continues nothing, and the run's end is recorded once.
      if (held.length) await endStoppedRuns(channelArn, held.map(({ summary }) => summary.taskId));
      // THROUGH THE SEAM, BY THE IDS JUST SELECTED. `cancelStoppedTasks` skips anything already
      // finished and takes the per-user mirror with the row, without which `getActiveTask` resurrects
      // the task on the next turn. A turn still running cannot advance it back out of `cancelled`:
      // a status update never overwrites a terminal status.
      const cancelled = held.length
        ? await cancelStoppedTasks(channelArn, held.map(({ summary }) => summary.taskId))
          .catch((err: unknown) => {
            console.error('[Router] /stop could not cancel the work it stopped', err);
            return 0;
          })
        : 0;
      console.log('[Router] /stop suppressed this assistant\'s turn and cancelled its work in progress', {
        channelArn, responderId: stopTarget.responderId, selected: held.length, cancelled,
      });

      // NOTHING WAS CANCELLED THOUGH SOMETHING WAS OPEN: the seam refused or failed. The running answer
      // is still suppressed, so the stop is visibly working, but the task records are still open and
      // the person must not be told otherwise or asked how to proceed with work that has not stopped.
      const cancelFailed = held.length > 0 && cancelled === 0;
      if (held.length > cancelled && cancelled > 0) {
        // Partial: a task finished or was cancelled between the selection and the cancel, or one write
        // failed (`cancelStoppedTasks` logs which). The question still goes out about the whole set.
        console.warn('[Router] /stop cancelled only part of the work it selected', {
          channelArn, selected: held.length, cancelled,
        });
      }

      // THE JUDGED HALF, DISPATCHED BEHIND THE ACKNOWLEDGMENT AND NEVER IN FRONT OF IT. A model call
      // before this reply would put seconds between the person asking things to stop and being told
      // they had, on the one path where immediacy is the whole point. Its failure costs the follow-up
      // question and never the stop.
      // Declared out here because the reply below reads it: the line a person sees differs by whether
      // a question was actually arranged for them.
      let asked = false;
      const askedLine = templateLine('stopped', stopWords, { count: held.length });
      const notAskedLine = templateLine('stop-cancelled-but-not-asked', stopWords, { count: held.length });
      // ── THE ACKNOWLEDGMENT IS POSTED BEFORE THE QUESTION TURN EXISTS ──────────
      //
      // Returned to Lex, the acknowledgment is posted by Amazon Chime SDK only after this handler
      // returns, and the question turn below was already started by then - so the question often
      // landed first and read as an answer to nothing. Posting it here, and dispatching only after the
      // post returns, makes the order a fact of the code's sequence rather than of a race or a wait.
      //
      // PUBLIC, because a stop that reaches this point was sent to the room: a private one was refused
      // above.
      let postedAckId: string | undefined;
      if (held.length && !cancelFailed) {
        try {
          const posted = await sendInParts(chimeClient, {
            ChannelArn: channelArn,
            text: askedLine,
            Type: ChannelMessageType.STANDARD,
            Persistence: ChannelMessagePersistenceType.PERSISTENT,
            ChimeBearer: botArn,
            // WHO STOPPED WORK, AND HOW MUCH, as a recorded fact on the acknowledgment (SPEC-EVALUATION
            // Appendix C6). The frustration reading counts a stop from this marker, never from the
            // words of the person's message. Written by the assistant's own bearer, so no member can
            // post one.
            Metadata: botMessageMetadata(spoke.attribution, { stopped: { personId, cancelled } }),
          });
          postedAckId = posted.MessageId;
        } catch (err) {
          // The stop still stands and the question still goes out; only the order is no longer
          // guaranteed, because the acknowledgment falls back to the Lex reply below.
          console.warn('[Router] could not post the stop acknowledgment first; replying through Lex', {
            err: (err as Error)?.message,
          });
        }
      }
      if (held.length && !cancelFailed) {
        const evaluation: StopEvaluationDispatch = {
          channelArn,
          botArn,
          classification: effectiveClassification,
          // DERIVED HERE rather than reused. The turn's own correlation is resolved further down,
          // after this escape hatch has already returned, and reusing the STOPPED turn's would attach
          // this question to the answer that was just suppressed - an update landing on a message the
          // person has been told is finished with. This turn gets its own placeholder, so it needs
          // its own identity.
          correlationId: `stop-${principalIdFromArn(botArn)}-${Date.now()}`,
          senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '',
          // A BOUNDED EXCERPT, never the transcript: `requestExcerpt` is what ADR-024 D5 keeps for
          // exactly this, and it does not outlive a redaction the way a copy of the message would.
          // A PRIVATE TASK'S EXCERPT NEVER REACHES THIS PROMPT: a
          // private task is visible in that it exists, not in what it is. The evaluation's reply
          // posts to the room, so a label carrying the excerpt would publish the one thing a
          // targeted request withheld. The requester knows what their own request was; the neutral
          // label tells them WHICH kind of cancelled thing the question is about without telling the
          // room. ABSENT VISIBILITY IS PRIVATE HERE, as it is at every reader (`task-visibility.ts`).
          //
          // A task opened from a TARGETED message carries no visibility at creation: the channel-flow
          // callback does not deliver `Target` at all, so the router cannot know, and the row is only
          // narrowed later in the turn once the placeholder can be read. Reading absence as
          // `conversation` therefore turned "not yet decided" into "public" for the whole duration of
          // a turn - which is precisely the window /stop is used in, because there is nothing to stop
          // outside it.
          //
          // Costs nothing to fail closed: the neutral label goes to the person who made the request,
          // and they already know what they asked for.
          cancelledLabels: held.map(({ full }) => (!isPrivateVisibility(full.visibility)
            ? (full.requestExcerpt || full.taskType || 'work in progress')
            : 'a private request (its details stay between you and the person who made it)')),
          // WHEN A BYPASS CALLER DECLARED IT. The Lex path cannot: Amazon Chime SDK sends Lex three
          // request attributes and the message id is not among them, and resolving it here would put
          // a channel read on the one path whose whole promise is immediacy.
          ...(event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR]
            ? { userMessageId: String(event.requestAttributes[BYPASS_MESSAGE_ID_ATTR]) }
            : {}),
        };
        // THE QUESTION IS SENT WHEN THE ACKNOWLEDGEMENT IS RELEASED, not when it was sent (`deferStopEvaluation`): the
        // channel flow stamps each message as it releases it, so dispatching here let a slower acknowledgement land
        // after the question it promised. Dispatched here only when there is no posted acknowledgement to wait on, or
        // the deferral could not be recorded, so a failure costs the order and never the question.
        const deferred = postedAckId
          ? await deferStopEvaluation({ channelArn, responderId: thisResponderId, acknowledgementId: postedAckId, dispatch: evaluation })
          : false;
        asked = deferred || await dispatchStopEvaluationTurn(evaluation).catch((err) => {
          console.warn('[Router] stop evaluation dispatch failed', err);
          return false;
        });
        // ── AND THE QUESTION IS RECORDED, SO THE STOP OWNS THE ANSWER ────────────────────────────
        //
        // The evaluation asks how they want to proceed. Their answer arrives as an ordinary message
        // on a later turn, and the router reads this record before routing that message (see "THE
        // STOP QUESTION OWNS ITS FOLLOW-UP" below), so the answer is read against the question rather
        // than classified as whatever it happens to sound like.
        //
        // ONLY WHEN THE PERSON WAS ACTUALLY ASKED. `dispatchStopEvaluationTurn` returns false rather
        // than throwing when no router resolves, and a record of a question nobody heard would make a
        // later unrelated message be read as an answer to it.
        if (asked) {
          await rememberStopDecision({
            channelArn,
            responderId: stopTarget.responderId,
            askedOf: personId,
            taskIds: held.map(({ summary }) => summary.taskId),
            // THE REQUEST TEXT, for "start it again". Read back only for the person who made it, and
            // restored into a turn only under the visibility rule `restartedRequest` applies.
            requests: held.map(({ full }) => ({
              text: full.requestExcerpt || full.taskType || '',
              private: isPrivateVisibility(full.visibility),
            })),
          }).catch((err: unknown) => console.warn('[Router] could not record the stop decision', err));
        } else {
          // Loud, because the person was promised nothing and will not be asked. The work is already
          // cancelled, so nothing is stranded; they are told they can ask for it again.
          console.error('[Router] the stop evaluation was not dispatched, so no question follows the'
            + ' cancel', { channelArn, cancelled });
        }
      }

      // ── THE LINE ONLY SAYS WHAT HAPPENED, AND ONLY PROMISES WHAT WAS ARRANGED ───────────────────
      //
      // Four outcomes, four lines, because each is a different fact for the person: cancelled and a
      // question is coming; cancelled with no question (the same rule `queueWriteFailed` is written
      // under - a promise nothing can keep is not made); not cancelled at all; nothing to stop.
      // THE ACKNOWLEDGMENT WAS ALREADY POSTED. It promised a question; when none was arranged, it is
      // corrected in place rather than left promising one.
      if (postedAckId) {
        if (!asked) {
          await chimeClient.send(new UpdateChannelMessageCommand({
            ChannelArn: channelArn,
            MessageId: postedAckId,
            Content: encodeURIComponent(notAskedLine),
            ChimeBearer: botArn,
          })).catch((err: unknown) => {
            console.warn('[Router] could not correct the stop acknowledgment', { err: (err as Error)?.message });
          });
        }
        return formatLexSilentResponse(event);
      }
      return formatLexResponse(
        event,
        [{
          contentType: 'PlainText',
          content: !held.length
            ? templateLine('stop-nothing-to-stop', stopWords)
            : cancelFailed
              ? templateLine('stop-cancel-failed', stopWords, { count: held.length })
              : asked ? askedLine : notAskedLine,
        }],
      );
    }

    // A TURN AMAZON LEX ENTERED READS ITS MESSAGE BACK (ADR-036): Lex carries neither the message's Metadata nor its attachment,
    // so a private item answered by id and a file sent with it are read from the message itself, in the read that finds it for
    // the rest of the turn (`inboundMessage`). The item is honored only where the task service says its sender may answer it.
    const lexEnteredRead = !isFlowEntry(event) && channelArn
      ? resolveOriginatingMessage({
        event, channelArn, senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '', botArn, userMessage: inboundText,
      }).catch((): { messageId: string; metadata?: string } => ({ messageId: '' }))
      : undefined;
    // STARTED HERE AND AWAITED AT ITS FIRST READER (the attachment check after classification), so the read overlaps the
    // intake, version and classification work rather than standing before it. A failure surfaces where it is awaited.
    const lexEnteredPending: Promise<Awaited<ReturnType<typeof lexEnteredFacts>> | Record<string, never>> = lexEnteredRead
      ? lexEnteredRead.then((m) => lexEnteredFacts(m, { channelArn, senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '' }, answerableTaskById))
      : Promise.resolve({});
    lexEnteredPending.catch(() => undefined);

    // Onboarding intake interception (opt-in). While an intake is in progress,
    // every message from the person being onboarded is an answer to the current
    // field (or the yes/no on the summary), driven deterministically with NO
    // Bedrock call - the same instant, shaped model as the static welcome. The
    // collected answers land in channel history, so the working assistant sees
    // them once intake completes. This runs BEFORE classification, drift, and
    // dispatch so an intake answer is never misread as a query. Fully inert unless
    // the deployment opts in (config is null by default).
    //
    // THE STORED INTAKE DECIDES, not the Amazon Lex session. The state is on the
    // channel context row, written when WelcomeIntent started the intake. That
    // makes four things true that were not:
    //   - NO RECORD MEANS NO INTAKE. The Lex version read an empty session as "the
    //     first answer", so on any turn without Lex's session - the channel flow's
    //     entry, a handover, a reading, a stop evaluation - a not-yet-onboarded
    //     person's message was taken as the answer to question one, and the state
    //     it wrote was discarded, so the intake could never advance.
    //   - ONLY ITS SUBJECT ANSWERS IT. A message from anyone else, or a turn the
    //     platform wrote to itself, is not an intake answer.
    //   - A PAUSE IS HARMLESS. Lex dropped its session after five idle minutes.
    //   - THE INTAKE IS THE ONE THE WELCOME STARTED. The welcome drops asserted fields and pins the
    //     keys it asked on the row; `intakeAsStarted` runs exactly those. Advancing against the full
    //     deployed list filed every answer after a dropped field under the wrong key.
    // The SAME resolution the welcome used. If these two disagreed about which intake is in force, a
    // conversation would be opened with one assistant's questions and its answers read against
    // another's field list - which `intakeAsStarted` would then refuse, stranding the person mid-intake.
    // Both pass the turn's assistant profile, so a conversation with the ops assistant reads its answers
    // against the ops assistant's intake.
    const deployedIntake = await intakeForAssistant(turnProfile.name, channelClassification);
    if (isOnboardingEnabled(deployedIntake) && channelArn && !isMachineWrittenTurn(event) && !isAmendmentFold(event)) {
      const stored = parseStoredIntake(
        (await getChannelContext(channelArn, { consistent: true }))?.onboardingIntake,
      );
      const answering = stored && stored.subject === personId && stored.phase !== 'done' ? stored : null;
      const intakeConfig = answering ? intakeAsStarted(deployedIntake, answering, channelClassification) : null;
      if (answering && !intakeConfig) {
        console.warn('[Router][Onboarding] the deployed intake no longer has the fields this conversation was asked; not reading the turn as an answer', {
          asked: answering.asked,
        });
      }
      if (stored && answering && intakeConfig) {
        const intakeName = await resolveUserName(event.requestAttributes?.['CHIME.sender.arn'] || '');
        // DOES THIS PERSON REACH BEYOND THIS ROOM? Used only by an offer's access line.
        //
        // `undefined` RATHER THAN A GUESS when clearance did not resolve. `resolveUserClearance`
        // answers `basic` for any failure (see its note above), so a transient outage would otherwise
        // tell somebody holding premium that they must request it - a false statement about their own
        // permissions, which is worse than saying nothing about access at all.
        // THE WHOLE HELD SET (ADR-073): a person reaches beyond this conversation if any classification they hold does.
        const reachesBeyond = userClearance
          ? profiles.reachOf({ token: userClearance, adminPlane: false, held: userHeld }).some((c) => c !== channelClassification)
          : undefined;
        const step = advanceIntake({ ...intakeConfig, words: await turnWords() }, stored, userMessage, intakeName, reachesBeyond);
        console.log('[Router][Onboarding]', { phase: step.state.phase, cursor: step.state.cursor, done: step.done });
        // On completion, persist the once-per-user flag + collected facts so no future conversation
        // re-onboards this user (and the assistant keeps the facts as durable context). The stored
        // intake keeps `phase: 'done'`, so a failed flag write still does not restart the intake here.
        // CONDITIONAL ON THE STATE THIS TURN READ. A duplicate delivery of the same answer, or a second
        // message racing it, reads the same state; only one may advance it. The loser changes nothing and
        // replies with the step computed from that same state and message - the reply the winner sent -
        // so a redelivery is harmless. The once-per-user flag is written only by the turn that advanced.
        const outcome = await advanceOnboardingIntake(
          channelArn,
          { cursor: stored.cursor, phase: stored.phase, subject: stored.subject },
          { ...step.state, subject: stored.subject },
        );
        if (outcome === 'lost') {
          console.log('[Router][Onboarding] another turn advanced this intake first; replying without writing');
        } else if (step.done) {
          // A preference field's answer is stored under the person's `preferences` (the value key), every
          // other answer under `facts`.
          const { facts, preferences } = splitCollected(intakeConfig, step.state.collected);
          await markOnboarded(personId, facts, preferences);
          // The assistant confirms a preference in its own voice, so the outcome rides this turn's dispatch.
          if (step.preferencesSet) turnMemo.preferenceOutcome = { action: 'set', saved: step.preferencesSet };
        }
        // ── RELEASED: THIS TURN WAS NOT AN ANSWER, SO THE ASSISTANT TAKES IT ──────────────────────
        //
        // The person asked something, or asked to stop. The intake is closed above (its state is
        // `done` and the once-per-user flag is written), and we deliberately DO NOT return
        // `step.reply` - falling through means this same message goes on to classification and
        // dispatch, so the question they asked is the question that gets answered.
        //
        // Returning here instead is what produced the trap this fixes: the intake replied, the
        // message never reached the assistant, and no input the person could type changed that.
        if (step.release && step.pending) {
          // AN OPEN OFFER, NOT AN ANSWER. The message goes to the assistant like any other, the offer
          // stays pending for the next message, and onboarding is not recorded: a preference has to be
          // chosen (or "no preference") to finish it.
          console.log('[Router][Onboarding] the turn did not choose an offered preference; routing it and keeping the offer open');
        } else if (step.release) {
          console.log('[Router][Onboarding] the turn was not an answer; releasing it to ordinary routing', {
            phase: stored.phase, collected: Object.keys(step.state.collected).length,
          });
        } else {
          return formatLexResponse(event, [{ contentType: 'PlainText', content: step.reply }]);
        }
      }
    }

    // Hydrate the per-deployment intent pack from SSM (no-op unless ASSISTANT_INTENT_PACK_PARAM is
    // set; cached after the first cold-start fetch). Must precede classification so the categories +
    // keyword fallback reflect the deployment's taxonomy. See lib/intent-pack.ts.
    await hydrateIntentPackFromSsm();

    // Classification A/B: resolve a classifier-model experiment for this classification
    // BEFORE classifying, so the variant's model does the classification.
    // Best-effort — any failure falls back to the deployment-default classifier.
    // The mutual-exclusion rule guarantees a classification experiment never
    // coexists with a base/intent experiment on the classification, so this never
    // double-resolves with the response-model experiment.
    let classifierModelId: string | undefined;
    let classifierExperimentId: string | undefined;
    let classifierVariantId: string | undefined;
    // ── A DUEL SIDE IS ITS PINNED VERSION, FROM THE FIRST READ (DESIGN-SEPARATE-ASSISTANTS §3.7) ──────────
    //
    // Both sides of a battle are pinned versions derived at arm time, so a side's turn reads its version
    // where any turn reads the version it serves: the classifier model, the intent pack and the workflow
    // selection below all come from it, and the processor serves it whole (`variantProfile`). That is what
    // keeps a `classification` experiment meaningful in a duel: each side's version carries its variant's
    // classifier, and the side classifies with it. A side whose pin does not resolve serves its assistant
    // as it is. A duel resumed mid-turn (a person's answer to a side's question) is found after this point
    // and resolves its side below.
    const duelEntry = bypassBattleContext(event);
    const duelSides: DuelSides | undefined = duelEntry
      ? await resolveDuelSides({ classification: STATIC_CLASSIFICATION, selfBotArn: duelEntry.selfBotArn, ...(channelArn && { channelArn }) })
      : undefined;
    // A DUEL WHOSE EXPERIMENT ENDED OR PAUSED IS ENDED, NOT ANSWERED: a treatment that is
    // unjudged (paused) or decided (completed) must not keep answering. Neither side posts; the duel ends
    // through the one door, which releases the channel for the next /battle.
    if (duelEntry && duelSides?.ended && channelArn) {
      await endDuelHere({ channelArn, battleId: duelEntry.battleId, reason: 'abandoned:experiment-ended' });
      return formatLexSilentResponse(event as LexEvent);
    }
    // A SIDE OF A DUEL SOMEBODY ALREADY ENDED DOES NOT RUN. `/battle end` can land between the flow's fan-out and this
    // side's arrival, and a side that ran anyway would answer a duel that is over, post after "Battle ended", and hold
    // this assistant's turn so the next `/battle`'s side queued behind it. The end is the recorded `__abandoned__`
    // marker (`duelWasAbandoned`). Rows that cannot be read come back empty, so the side runs as it would have.
    if (duelEntry && duelWasAbandoned(await readBattleRows(duelEntry.battleId))) {
      console.log('[Router][battle] the duel was ended before this side ran; standing down', {
        battleId: duelEntry.battleId, round: duelEntry.round,
      });
      return formatLexSilentResponse(event as LexEvent);
    }
    let duelVersion: Awaited<ReturnType<typeof resolveActiveProfile>> | undefined;
    if (duelSides?.self) {
      try {
        duelVersion = { ...resolveFromDefinition(await hydrateBodies(duelSides.self.variantProfile), turnProfile.name), version: duelSides.self.variantVersion };
      } catch (error) {
        console.error('[Router][battle] the side\'s pinned version could not be read; it serves its assistant as it is:', error);
      }
    }
    // ── AN EXPERIMENT TURN SERVES ITS VERSION, FROM THE FIRST READ (DESIGN-EXPERIMENTS-BATTLE-DECISION-LOOP §3.5) ──
    //
    // An ordinary turn of a conversation enrolled in an experiment is served the version its arm pins (the
    // control's live active version, or the treatment's candidate) under the live identity, so that version's
    // classifier, intent pack and workflow selection decide the turn, as a duel side's version does. A turn
    // the alt identity answers outside a duel (a reply targeted at it, a mention) serves the alt's armed
    // candidate whatever the conversation's enrollment. Resolved once here and reused below.
    let enrolledResolution: Awaited<ReturnType<typeof resolveEnrollment>> = null;
    let enrollmentDecided = false;
    let enrolledVersion: Awaited<ReturnType<typeof resolveActiveProfile>> | undefined;
    if (!duelEntry && channelArn) {
      try {
        const catalog = getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || '');
        if (profiles.roleOfAlt(turnProfile.name)) {
          const side = await resolveBattleTreatment(turnProfile.name);
          if (side) {
            enrolledResolution = {
              experimentId: side.experimentId, variantId: side.variantId, experimentType: undefined,
              modelKey: side.modelKey, bedrockModelId: '', variantProfile: side.variantProfile, configId: side.variantProfile.configId,
              ...(side.variantVersion !== undefined ? { variantVersion: side.variantVersion } : {}),
              ...(side.imageGenModelKey ? { imageGenModelKey: side.imageGenModelKey } : {}),
            };
          }
        } else {
          const enrollment = await enrollmentOf(channelArn, effectiveClassification);
          if (enrollment) enrolledResolution = await resolveEnrollment(enrollment, effectiveClassification, channelArn, catalog);
        }
        enrollmentDecided = true;
        if (enrolledResolution?.variantProfile) {
          enrolledVersion = { ...resolveFromDefinition(await hydrateBodies(enrolledResolution.variantProfile), turnProfile.name), version: enrolledResolution.variantVersion };
        }
      } catch (error) {
        console.error('[Router] the conversation\'s experiment version could not be resolved; it serves its assistant as it is:', error);
      }
    }
    const servedVersion = duelVersion ?? enrolledVersion;
    if (usesLlmClassifier && channelArn && !servedVersion) {
      try {
        const catalog = getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || '');
        const cls = await resolveClassificationExperiment(effectiveClassification, channelArn, catalog);
        if (cls) {
          classifierModelId = cls.bedrockModelId;
          classifierExperimentId = cls.experimentId;
          classifierVariantId = cls.variantId;
          console.log('[Router] Classification experiment resolved', {
            experimentId: classifierExperimentId, variantId: classifierVariantId, modelKey: cls.modelKey,
          });
        }
      } catch (error) {
        console.error('[Router] Classification experiment resolution failed (using default classifier):', error);
      }
    }

    // U2b (SPEC-ASSISTANT-CONFIG §4): when no classification A/B overrides it, the CLASSIFIER model comes
    // from the addressed assistant's active version (`models.classifier`, read through the turn's assistant
    // profile). Byte-identical until a version names a CONCRETE model: the seed carries the
    // `'default'` sentinel, which `concreteModel` skips, so this stays undefined and `classifyIntent` uses
    // the deployment-default CLASSIFIER_MODEL (the profile's recorded choice to track the platform default).
    if (usesLlmClassifier && !classifierModelId) {
      try {
        const active = servedVersion ?? await resolveActiveProfile(turnProfile.name, { ssm: ssmClient, ssmRoot: SSM_ROOT });
        const classifierKey = concreteModel(active.models?.classifier);
        if (classifierKey) {
          const catalog = getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || '');
          const def = (catalog as Record<string, unknown>)[classifierKey];
          if (def) classifierModelId = bedrockInvokeId(def as Parameters<typeof bedrockInvokeId>[0]);
        }
      } catch (error) {
        console.error('[Router] profile classifier resolution failed (using default classifier):', error);
      }
    }

    // ── THE TAXONOMY THE SERVING ASSISTANT RECOGNIZES ────────────────────────────────────────────
    //
    // A pack rides the profile version (SPEC-PORTABLE-PROFILES), so WHICH intents exist is a property
    // of the assistant answering rather than of the deployment. Undefined here means this version
    // carries none, and the classifier falls back to the deployment pack - which is every version
    // written before the pack moved, so this reads byte-identically for them.
    //
    // Same 30s-cached read as the classifier model above; a second call inside the TTL is free.
    let profileIntentPack: IntentPack | undefined;
    // THE MACHINES THIS TURN RUNS UNDER, resolved once (ADR-047): the FULL set the serving version runs
    // (`machinesForVersion`, ADR-066), its own machines over the platform and classification graphs. A
    // task already open follows the version it started on instead (`taskMachinesOf`, below).
    //
    // The workflow SELECTION is deliberately NOT applied to this value. A selection decides what an
    // assistant may OPEN; applying it here would also hide tasks already in flight, and a task whose
    // graph disappeared from under it cannot be advanced or finished by anyone. It is applied at the
    // one place a task TYPE is chosen, below.
    let turnMachines: Record<string, TaskStateMachine> = taskStateMachines();
    /** The version this turn serves, by what a task it opens records (`originConfigId`) and the machines it declares. */
    let turnVersionForTasks: Awaited<ReturnType<typeof resolveActiveProfile>> | undefined;
    /** THE MACHINES AN OPEN TASK FOLLOWS: its origin version's (ADR-066 decision 5), else this turn's. */
    const taskMachinesOf = (t: { originConfigId?: string; taskId?: string } | null | undefined): Promise<Record<string, TaskStateMachine>> =>
      resolveTaskMachines(t, { profileName: turnProfile.name, fallback: turnMachines });
    /**
     * WHAT A TASK THIS TURN OPENS RECORDS OF ITS VERSION (ADR-066 decision 5): the served version's `configId`, the content
     * hash of the machine it starts on (`machineHashOf`), and the machine that version declares for the type, so the task
     * service starts the task in that machine's initial state.
     */
    const originTaskFields = (taskType: string | undefined): { originConfigId?: string; originMachineHash?: string; originMachine?: TaskStateMachine; machines?: Record<string, TaskStateMachine> } => {
      const originConfigId = originConfigIdOf(turnVersionForTasks);
      const originMachineHash = taskType ? machineHashOf(turnMachines[taskType]) : undefined;
      const machines = declaredMachineFor(turnVersionForTasks, taskType);
      // THE VERSION'S OWN MACHINE RIDES THE TASK (ADR-067 stage 2), so the task service and `/tasks/mine` read its steps.
      const originMachine = taskType ? machines?.[taskType] : undefined;
      return { ...(originConfigId ? { originConfigId } : {}), ...(originMachineHash ? { originMachineHash } : {}), ...(originMachine ? { originMachine } : {}), ...(machines ? { machines } : {}) };
    };
    // WHAT A PLACEHOLDER SAYS: the workflow state's declared `placeholder`, else this assistant's
    // `task-placeholder` template (ADR-062 decision 6).
    const placeholderWords = async (taskType?: string, taskState?: string) => ({
      words: await turnWords(),
      declared: taskType && taskState ? turnMachines[taskType]?.states?.[taskState]?.placeholder : undefined,
    });
    /** The serving version selection, applied only where a task is OPENED. */
    let turnWorkflowSelection: string[] | undefined;
    /**
     * MAY THIS ASSISTANT OPEN A TASK OF THIS TYPE? The selection gate, declared once because there are
     * TWO doors that open a task - the ordinary intent path and the battle side - and a gate on one of
     * them is a gate an assistant can be walked around by asking for a duel.
     *
     * Platform machines are exempt: the queue opens its own task types directly and a selection must
     * not remove them (SPEC-TASK-STATE-TRANSITIONS, two kinds of shipped machine).
     */
    const mayOpen = (t: string): boolean => !turnWorkflowSelection?.length
      || (PLATFORM_TASK_MACHINE_KEYS as readonly string[]).includes(t)
      || turnWorkflowSelection.includes(t);
    try {
      // ── THE TAXONOMY COMES FROM THE ASSISTANT ADDRESSED, NOT THE CLASSIFICATION'S PRIMARY ────────
      //
      // A classification hosting a second assistant classifies that assistant's turns against its own
      // taxonomy: an operational question put to `ops-premium` is matched against the ops intents, not
      // `advisor`'s, and reaches the processor with the delivery class and per-intent instructions the
      // ops pack declares. The processor resolves behavior from the same assistant, so both halves of one
      // turn read one profile.
      //
      // From the turn's assistant profile, the same value the classifier mode and model above read. An alt's
      // version is not a published profile (its version is derived at battle activation), so it
      // resolves to the classification's primary, the guard the processor applies too.
      const activeForPack = servedVersion ?? await resolveActiveProfile(turnProfile.name, { ssm: ssmClient, ssmRoot: SSM_ROOT });
      profileIntentPack = activeForPack.intentPack;
      turnWorkflowSelection = activeForPack.workflows;
      turnVersionForTasks = activeForPack;
      turnMachines = machinesForVersion(activeForPack);
    } catch (error) {
      // Fail to the deployment pack, never to no taxonomy: an unreadable version must not collapse
      // every domain intent to `general`, which is the failure this whole change exists to end.
      console.error('[Router] profile intent-pack resolution failed (using the deployment pack):', error);
      // The version's workflow selection is unknown, so the turn may open only the platform's own machines:
      // an unset selection means every workflow, which is wider than any version may have chosen.
      turnWorkflowSelection = [...PLATFORM_TASK_MACHINE_KEYS];
    }

    // The assistant that will answer is settled: intent pack hydrated, classifier experiment
    // resolved, the profile version's own classifier model read. Mostly SSM, and the step a cold
    // container pays most for.
    markRouterStep('profile_resolved');

    // Classify intent via the profile's classifierMode — 'llm' for all default profiles (basic
    // included), 'keyword' (classifyIntentByKeyword) only if a deployment selects it for a cheap profile.
    // THE JUDGED HALF OF A STOP IS NEVER CLASSIFIED. Its message is this system's own prompt about the work
    // that was just cancelled, so reading it for intent reads the cancelled work: measured live 2026-09-15,
    // the prompt for a stopped report classified as REPORT_GENERATION, and because a machine-written turn
    // skips the active-task lookup, the question about the stop OPENED A NEW REPORT. It asks a question, so
    // it is a general turn, and no model call is spent deciding that.
    const isStopQuestionTurn = !!parseStopEvaluationContext(event.requestAttributes?.[BYPASS_STOP_EVAL_ATTR]);
    // ── WHO ELSE IS IN THIS CONVERSATION, RESOLVED BEFORE CLASSIFYING ─────────────────────────────
    //
    // ONE PASS. The roommates' advertised lines join this assistant's own intents as categories in the
    // SAME classification that was going to happen anyway, so deciding "whose question is this" costs no
    // extra model call. The earlier shape asked twice - once over its own pack, then again over the
    // roommates' - which measured at 757 ms plus 795 ms on one turn for a question a single call can
    // answer.
    //
    // THE ORDER IS THE WHOLE SAVING, so it is worth being explicit about what it costs: resolving
    // roommates now means the roster read moves onto every turn in a room that could hold one. The assistant
    // index is cached per container, so the gate in front of it is a lookup, and it is false for every
    // deployment that has not asked for a second assistant - those pay nothing and read nothing.
    //
    // SKIPPED ENTIRELY ON A HANDED-OVER TURN. Such a turn may not delegate onward (the chain bound), so
    // offering it roommate categories would spend prompt tokens on choices it cannot act on - and risk it
    // classifying as a roommate's key and losing its own delivery option for no reason.
    //
    // AND ON A DUEL SIDE. A battle turn is one side's own answer to the same prompt the other side
    // answers, so it is never anyone else's question. Offered roommates, the alt classified the prompt as
    // the primary's key and handed its side over to the primary (measured live 2026-10-13): the alt never
    // answered, and the handed-over turn queued behind the primary's own side and put a queue notice in
    // its placeholder, so that side's scorecard stats never reached its duel message.
    // The roster the read answered stays with THIS turn and reaches only this turn's own dispatch.
    const { roommates, roster: turnRoster } = arrivedByHandover(event) || bypassBattleContext(event)
      ? { roommates: [] as Roommate[], roster: undefined }
      : await resolveRoommatesForTurn({ channelArn, selfBotArn: botArn, classification: effectiveClassification });
    const packForClassification = roommates.length
      ? withRoommateCategories(profileIntentPack, roommates)
      : profileIntentPack;

    // A HANDED-OVER TURN IS ALREADY PLACED, in this assistant's OWN taxonomy, so it does not classify
    // again. The key came out of this assistant's published advertisement, which is why accepting it is
    // not accepting the sender's opinion of the work - and it is only honored when the pack really
    // declares it, so a stale advertisement or a key this assistant has since withdrawn falls through to
    // ordinary classification rather than routing on a category it no longer serves.
    //
    // WITHOUT THIS THE RECEIVER CLASSIFIES NOTHING. The handover carries a reference and not the text,
    // so the transcript is empty here: measured as an empty message landing on `general`, which costs
    // this assistant the per-intent delivery option and model route it was chosen for.
    const handedIntent = event.requestAttributes?.[BYPASS_HANDED_INTENT_ATTR];
    // CHECKED AGAINST THIS ASSISTANT'S OWN DECLARED PACK, not the resolved one. An assistant carrying no
    // pack of its own advertises nothing and therefore cannot be a handover target, so falling through to
    // ordinary classification there is the same answer by a shorter route.
    const handedIsServed = !!handedIntent
      && (profileIntentPack?.intents ?? []).some((i) => i.key === handedIntent);
    if (handedIntent && !handedIsServed) {
      console.warn('[Router] a handover named an intent this assistant does not declare; classifying '
        + 'the turn normally', { handedIntent });
    }
    // ── WHAT THIS ASSISTANT DOES NOT OFFER, so a request for it is recognized and refused ────────────
    //
    // DESIGN-CAPABILITY-REFUSAL §3: a capability the assistant does not offer is refused, never guessed at. Every
    // platform intent this assistant's OWN pack does not declare is offered to the model as a category,
    // and a turn classified as one is refused below rather than answered as `general`. Computed from
    // the assistant's own pack, never the roommate-merged one, because the question is what THIS
    // assistant offers. The model only: the keyword path is a substring match (tenet D11).
    // A JOIN RECAP IS NEVER CLASSIFIED EITHER. It is a catch-up on this conversation by construction, which
    // is the platform's `conversation_summary` capability: every assistant answers it from the conversation,
    // no pack can drop it, and reading the request for intent would only spend a model call to agree.
    const joinRecapTurn = isJoinRecap(event);
    const refusedIntents = usesLlmClassifier && !isStopQuestionTurn && !joinRecapTurn && !handedIsServed
      ? refusedPlatformIntents(profileIntentPack ?? getIntentPack())
      : [];
    // WHAT IS WAITING ON THIS PERSON, read BEFORE the label so the model can tell a step of open work from
    // new work (`waitingWork`, intent-classifier.ts). The same read the active-task lookup below makes, made
    // once here and reused there, so an ordinary turn pays no extra query. A duel turn reads the assistant's
    // partition instead and is not prefetched. A failed read classifies as before and the lookup below
    // reads again.
    //
    // AND THE WORK THIS ASSISTANT IS STILL DOING FOR THEM. A task moves to whoever owes its next step
    // (ADR-024), so a step the assistant holds is in the ASSISTANT's partition, not the person's - and a
    // person's follow-up to it was classified blind (measured live 2026-10-26: an extraction stalled at
    // `extracting`, and "deliver it as a downloadable document" opened a report). The same read the
    // own-chain lookup below makes when the person holds nothing, made here and reused there.
    const prefetchWork = usesLlmClassifier && !isStopQuestionTurn && !joinRecapTurn && !handedIsServed
      && !!channelArn && !!personId && !bypassBattleContext(event);
    const readBeforeClassifying = (owner: string) => getAssigneeChannelTasks(owner, channelArn!, { endedWithinMs: RECENTLY_ENDED_WINDOW_MS })
      .catch((err: unknown) => {
        console.warn('[Router] could not read the open work before classifying', { err: (err as Error)?.message });
        return null;
      });
    const [prefetchedPersonTasks, prefetchedOwnTasks] = prefetchWork
      ? await Promise.all([readBeforeClassifying(personId!), readBeforeClassifying(principalIdFromArn(botArn))])
      : [null, null];
    const openWorkForThisPerson = [
      ...(prefetchedPersonTasks?.live ?? []),
      ...(prefetchedOwnTasks?.live ?? []).filter((t) => t.ownerPersonId === personId),
    ];
    // THE MESSAGE IS READ WITH THE CONVERSATION'S TASK STATE (ADR-064, amended 2026-11-12): each open task is offered
    // to the classifier as a place the message may belong, with its step, how that step is named, whether it waits on
    // this person, and (for their own work) the words that asked for it. The classifier decides once: the message
    // continues one of them, or it is a request of its own intent.
    const waitingWork: WaitingWork[] = openWorkForThisPerson.map((t) => {
      const stepLabel = t.taskState ? machinesForTask(t, turnMachines)[t.taskType]?.states?.[t.taskState]?.label : undefined;
      return {
        taskId: t.taskId,
        taskType: t.taskType,
        step: t.taskState,
        ...(stepLabel ? { stepLabel } : {}),
        waitsOnPerson: (prefetchedPersonTasks?.live ?? []).some((h) => h.taskId === t.taskId),
        ...(t.ownerPersonId === personId && t.requestExcerpt ? { request: t.requestExcerpt } : {}),
      };
    });
    const classification: IntentClassification = isStopQuestionTurn
      ? { intent: IntentType.GENERAL as string, confidence: 'high' as const }
      : joinRecapTurn
      ? { intent: IntentType.CONVERSATION_SUMMARY as string, confidence: 'high' as const }
      : handedIsServed
        ? { intent: handedIntent as string, confidence: 'high' as const }
        : usesLlmClassifier
          ? await classifyIntent(userMessage, {
            modelId: classifierModelId,
            pack: packForClassification,
            refused: refusedIntents,
            waitingWork,
          })
          : classifyIntentByKeyword(userMessage, packForClassification);
    // WHAT THE LABEL COST, as an instant rather than only as `classifierMs`. Marked on BOTH the model
    // and the keyword branch, because "this turn did not buy a classification" is itself the fact
    // `classifier_ms` records by being NULL - and a step that vanished on the fast paths would make
    // the following step absorb them.
    markRouterStep('classified');
    /**
     * The task type this turn's intent would OPEN, or undefined when it opens none: an intent owns the
     * machine of its own name when one exists and the selection allows it, the rule the opening branch
     * applies. Read at call time, because the intent is corrected below.
     */
    const turnOpensTaskType = (): string | undefined =>
      (turnMachines[classification.intent] && mayOpen(classification.intent) ? classification.intent : undefined);
    /**
     * The work this turn's intent names when it is not the waiting task's: the task type it would open, or
     * a roommate's key, which names another assistant's work and is the clearest case of other work.
     */
    const turnOpensOtherWorkKey = (): string | undefined =>
      (parseDelegationKey(classification.intent) ? classification.intent : turnOpensTaskType());
    /**
     * The intent this turn keeps if it is not handed over (`intentKeptHere`), which the other-work rule
     * compares too: a roommate key that reads back to the waiting task's own type is not other work,
     * because a handover that does not happen keeps the turn here as exactly that type.
     */
    const turnKeptHereAs = (): string => intentKeptHere(classification.intent, profileIntentPack ?? getIntentPack());
    /**
     * A step this assistant holds, of work this person owns, and the message is that work
     * (`isStalledStepCandidate`, task-continuity.ts). Asked wherever the turn finds the task.
     */
    const stalledStepCandidateHere = (t: Pick<UserTask, 'taskType' | 'taskState' | 'ownerPersonId' | 'assistantId' | 'originConfigId'>): boolean =>
      isStalledStepCandidate({
        task: t,
        awaitsAParty: !!awaitedPartyOf(machinesForTask(t, turnMachines)[t.taskType]?.states?.[t.taskState ?? '']),
        selfAssistantId: principalIdFromArn(botArn),
        speakerPersonId: personId,
        // The same turn value every caller of the rule reads, a roommate's key included: that key names no task
        // type, and what it reads back to here is `keptHereAs`.
        turnOpensTaskType: turnOpensOtherWorkKey(),
        keptHereAs: turnKeptHereAs(),
        turnIsAcknowledgment: classification.intent === IntentType.ACKNOWLEDGMENT,
      });
    /** Whether this conversation holds a live duel, read once and only when a decision needs it. */
    let duelHereRead: Promise<boolean> | undefined;
    const duelHere = (): Promise<boolean> => (duelHereRead ??= channelArn
      // An unreadable battle record holds the earlier rule (the message is the awaited answer), which is
      // the direction that cannot strand a duel side waiting on its initiator.
      ? resolveActiveBattle(channelArn).then((d) => !!d).catch(() => true)
      : Promise.resolve(false));
    /**
     * WHETHER THIS MESSAGE IS OTHER WORK THAN `task`, A TASK WAITING ON IT. The classifier's decision where it was
     * offered the task (`classifierPlacement`, task-continuity.ts: the message read with the task state, ADR-064
     * amended 2026-11-12), else the structural rule (`opensOtherWorkThan`). The duel is read through `inADuel` only
     * when the task would otherwise be set aside, so a turn already settled costs no battle read. Both waiting
     * lookups ask this.
     */
    const otherWorkThan = async (task: { taskId?: string; taskType?: string }, inADuel: () => Promise<boolean>): Promise<boolean> => {
      const placed = placementSetsAside(classification, task, { opens: turnOpensOtherWorkKey(), keptHere: turnKeptHereAs() });
      const other = placed !== undefined
        ? placed
        : opensOtherWorkThan({
          task,
          turnOpensTaskType: turnOpensOtherWorkKey(),
          keptHereAs: turnKeptHereAs(),
          namedByThePerson: false,
          platformTaskTypes: PLATFORM_TASK_MACHINE_KEYS,
          inADuel: false,
        });
      return other && !(await inADuel());
    };

    // THE MESSAGE A TURN AMAZON LEX ENTERED, read back above (`lexEnteredPending`), first needed here.
    const lexEntered: { attachment?: Awaited<ReturnType<typeof lexEnteredFacts>>['attachment']; answersTaskId?: string } = await lexEnteredPending;
    // Attachment-in: a bypass carries it (the flow reads it from message Metadata), and a turn Lex entered reads it back from
    // its message. It changes what the turn IS, not just what the processor gets: see the greeting check below.
    const turnAttachment = bypassAttachment(event) ?? lexEntered.attachment;

    // A TURN CARRYING A FILE IS NOT A GREETING, whatever its caption says.
    //
    // Both classifiers decide on the TEXT alone - they cannot see the attachment - and both call a
    // short message a greeting (`fastPathIntent`: anything under 3 characters, plus the exact
    // greeting/acknowledgement lists). So "hi" with a PDF dropped on it classifies as GREETING, and
    // GREETING has three consequences that are all wrong here: `quickReply` answers "Hey, what
    // can I help you with?" and returns DIRECT, so the processor is never dispatched and THE FILE IS
    // NEVER READ; the exchange is attributed to the wrong intent; and experiment resolution is skipped
    // for the turn.
    //
    // Corrected once, HERE, rather than at each of those three branches - the fault is the
    // classification, not what reads it. Only reachable on a bypass: Lex is never given an attachment.
    if (turnAttachment &&
        (classification.intent === IntentType.GREETING ||
         classification.intent === IntentType.ACKNOWLEDGMENT)) {
      console.log('[Router] attachment present; not treating a short caption as a greeting', {
        classifiedAs: classification.intent,
      });
      classification.intent = IntentType.GENERAL;
    }

    // Classifier-step instrumentation. The log is a convenience; the ANALYTICS record is the source,
    // and the threading this comment used to describe as future work is about 140 lines below:
    // `classifierSpendFields(...)` carries the experiment, variant, latency, tokens and model into the
    // record, archival stores them, `avg_classifier_ms` is published, and `LatencyTab` renders it.
    //
    // Said explicitly because the old wording ("logged for now... lands with the per-variant
    // measurement work") was the SOLE surviving basis for a claim that classifier spend has
    // no dashboard and must be read out of CloudWatch. A future-tense comment sitting above the code
    // that does the thing is the most durable kind of stale: it reads as a known gap.
    if (classifierExperimentId || classification.classifierLatencyMs !== undefined) {
      console.log('[Router] Classifier step', {
        classifierExperimentId,
        classifierVariantId,
        classifierModelId: classification.classifierModelId,
        classifierLatencyMs: classification.classifierLatencyMs,
        classifierTokensIn: classification.classifierTokensIn,
        classifierTokensOut: classification.classifierTokensOut,
      });
    }

    // ============================================================
    // Live drift detection (feature-flagged via ENABLE_LIVE_DRIFT).
    // The flow is shared (lib/live-drift-flow.ts) so every classification runs the
    // identical logic — this router is the handler for all classifications. It
    // gates internally on ENABLE_LIVE_DRIFT + HAS_AURORA + a real channel,
    // and suppresses itself in battle-enabled channels. A non-null result
    // short-circuits the turn (drift suggestion, or confirm/navigate); a
    // null falls through to the normal agent flow. Its state (an open offer, the
    // conversation's adopted topics) is in Aurora, never in the Lex session.
    // ============================================================
    // Resolve this channel's LIVE task before the drift check. Two consumers now share the
    // one lookup: drift suppression (below) and task continuation further down.
    //
    // Cost of the hoist: on the turn that reaches the agent flow it is free — the continuation
    // path performed exactly these reads already, just later. It is NOT free on the paths that
    // return between here and there (a fired drift suggestion, an abuse-gate rejection), which
    // now pay up to 3 GetItems they previously skipped. Bounded and small next to the reads
    // those paths already make, and the alternative — resolving it lazily inside the drift flow —
    // buys nothing, since drift runs before the gate and would force the same reads anyway.
    //
    // Drift needs it because a mid-task turn is an ANSWER to something the assistant asked,
    // and an answer is a continuation, not a pivot. Without this, a report task's
    // "audience is engineering leadership, focus on CI cost" reply lands far from the
    // summary embedding (it repeats none of its topic words) and fires a false drift
    // suggestion on the very turn the assistant solicited.
    // Hoisted above the active-task lookup: WHO OWNS the task depends on whether this is a duel side.
    // Assignable, deliberately: a person-owed resume discovers mid-turn that this ordinary Lex
    // turn IS a battle side's continuation, and synthesizes the context the bypass would have
    // carried (see resumeDuelSideIfWaiting).
    let battleCtx = bypassBattleContext(event);
    // WHETHER THE CALLER ALREADY METERED THIS TURN. True only for a DECLARED context: the channel
    // flow gates a duel as a whole before the fan-out and before a continuation invoke, so a turn
    // that ARRIVES with battleContext was paid for upstream. A context SYNTHESIZED by a resume below
    // is the opposite case - an ordinary Lex turn no upstream ever gated - and it must be metered
    // here like any other turn, or every answer in a multi-step duel chain is unmetered model spend.
    const meteredUpstream = Boolean(battleCtx);

    let activeTask: UserTask | null = null;
    /** The moves a requester may ask for on the task another person holds that this turn binds to (WT114). */
    let requesterMoves: string[] | undefined;
    /** A single-turn intent's workflow run, started beside its one-turn answer and joined with its dispatch. */
    let sideRun: Promise<unknown> = Promise.resolve();
    /**
     * THIS CHANNEL HAS LIVE WORK IN IT, whoever currently holds it.
     *
     * Distinct from `activeTask`, which is the chain this turn CONTINUES and is therefore owner-scoped
     * on purpose - a duel side must never resume its rival's work, and a bare "thanks" must not be
     * annexed by a task nobody was blocked on the speaker for. Drift asks a different question, and it
     * is the broader one: is the assistant mid-workflow in this conversation. It is, whether the
     * machine currently rests on the person or on the assistant.
     *
     * WHY THE OWNER-KEYED ANSWER WAS THE WRONG ONE. Suppression was keyed on `activeTask`, so it held
     * only while a state declared `awaits`. A state that ends its turn on a question and forgets
     * the flag therefore lost drift protection silently: `report_generation.drafting_outline` did, and
     * a one-line answer to the assistant's own outline question ("Can you make it 1-2 pages?") was
     * served an offer to split the conversation instead of an answer. The flag is worth declaring for
     * its own reasons (ownership, the person's queue), but drift must not depend on it being right.
     *
     * NO EXTRA READ. Every value below comes from lookups this turn already makes: the person's held
     * list, the assistant's own partition (read on the same branch), and the requester-keyed fallback.
     * All of them filter to `pending` and `in_progress`, so anything they return IS live.
     */
    // Which of this person's open work this message could be about, when more than one is.
    // The turn decides between them; this is the closed set it may decide FROM.
    let referentCandidateIds: string[] = [];
    let referentCandidates: ReferentCandidate[] = [];
    // How the item this message answers was decided (ADR-035), recorded on the turn's analytics row.
    let taskResolution: TaskResolution | undefined;
    // How many open items this person may answer here, and which (ADR-035): a question about one of
    // several gets a line saying which reference to type.
    let answerableTaskIds: string[] = [];
    /** The message names the person's own request that another person holds, so the requester's path takes it. */
    let requestedElsewhere = false;
    let liveTaskInChannel = false;
    /**
     * WORK THAT FINISHED HERE A MOMENT AGO, which the conversation is probably still about.
     *
     * A message arriving shortly after a task ends is usually about the thing that was just delivered:
     * "Where is the file?", "Can you make it shorter?". Nothing in the live-task signal above reaches
     * that turn, because every task lookup on this path filters to `pending`/`in_progress` and a
     * finished task is invisible to all of them. Measured on the same live conversation that produced
     * the `drafting_outline` failure: the report was delivered, the person said "Looks good", the
     * assistant said it had saved the file, and "Where is the file?" was answered with an offer to
     * start a separate conversation.
     *
     * PROVISIONAL UNTIL THE LOG CONFIRMS IT. The mirror row's `updatedAt` is when the ending was
     * MIRRORED, and a task's ending is recorded in its `stateHistory`
     * (SPEC-TASK-STATE-TRANSITIONS §6, which is explicit that there is no `resolvedAt` scalar beside
     * that log). So the widened query is a pre-filter and the ending is read from the log before this
     * is believed - one GetItem, taken only when the pre-filter matched AND nothing live was found,
     * which is precisely the rare turn this exists for.
     *
     * WHAT IT DOES NOT COVER, and these are real: work that ended longer ago than the window; a
     * conversation whose task never reached a terminal state at all (the model delivered without
     * declaring it, in which case the task is still live and the signal above catches it instead); a
     * follow-up about something the assistant said that was never a task; and the first follow-up in a
     * conversation that has no task history. None of those are reachable from a task lookup, and the
     * anchor that would reach them is a design question recorded in SPEC-DRIFT-CONVERGENCE rather than
     * a widening of this one.
     */
    let recentlyEndedTaskHere: UserTask | null = null;
    /**
     * This turn is the answer to a chain THIS ASSISTANT owns (a duel side, or any assistant-held
     * work), resumed below.
     *
     * It decides how the answer is DELIVERED. The message that triggered it is targeted at this
     * assistant - that is how the person answered privately - so the reply Amazon Chime SDK posts for
     * this turn is targeted too, and updating it in place would bury the answer in a private message
     * only its sender can see. A duel is a comparison; its answers have to be public to be one. So the
     * targeted reply stays an acknowledgement and the worker posts the answer as a NEW, untargeted
     * message.
     */
    let resumedOwnChain = false;
    /**
     * The message is one the classifier settles without a model: under 3 characters, or an exact
     * greeting/acknowledgement token (`fastPathIntent`). "ok" and "thanks" are both.
     */
    const shortAcknowledgment = classification.intent === IntentType.GREETING
      || classification.intent === IntentType.ACKNOWLEDGMENT;
    /**
     * This turn resumed work that was WAITING on this person, which makes it a continuation whatever
     * its length. Read below, once, to correct the classification the fast path gave it.
     */
    let resumedWaitingWork = false;
    /**
     * The active task is a step THIS assistant holds, of work this person owns, and the message is that
     * work. Whether it resumes or is declined is settled at the one-thread rule below
     * (`resumesAStalledStep`), which is the only place that knows whether a turn is still running.
     */
    let stalledStepCandidate = false;
    /** This assistant's live work in this conversation, when the own-chain lookup below read it. */
    let ownLive: UserTask[] = [];
    // WHAT IS WAITING ON THIS PERSON IS LOOKED UP REGARDLESS OF INTENT (ADR-026). The
    // greeting/acknowledgment skip is right for a message that OPENS work, since a bare "thanks" opens
    // none, and wrong for one that ANSWERS it. Answering a clarifying question with "ok" (2 characters)
    // or "thanks" (an exact token) is how people answer, and every continuation path sits behind this
    // gate: the response is never applied to the awaited task, the assistant's own chain is never
    // resumed, and the duel side is never taken out of `WAITING_FOR_USER`.
    //
    // `battleCtx` did not rescue the duel case, which is why it is not the guard: a flow-callback turn
    // carries no battle context at all (the callback has no `Target`, see channel-flow-processor), so
    // the person got a canned quick reply, the battle row stayed WAITING_FOR_USER, and the chain sat
    // there until the deadline reported an assistant that had in fact been answered as never finished.
    //
    // WHAT IT COSTS: one strongly-consistent Query on this person's queue for every short message,
    // plus the reads the resume paths make when that finds nothing (the assistant's own partition, the
    // channel's duel pointer). The same reads an ordinary turn already pays, and there is no cheaper
    // way to answer "is anything waiting on this person" - which is precisely the question the quick
    // reply further down is an answer to. The requester-keyed fallback is the one lookup a short
    // message still skips; see the guard on it below.
    // AND NOT AT ALL FOR A TURN THIS SYSTEM DISPATCHED TO ITSELF.
    //
    // Everything in here asks "is something waiting on this PERSON, and is this their answer". A
    // triage turn is neither: it carries a prompt this system wrote, to re-read a queue.
    //
    // Declining to APPLY it was not enough, which the deployment showed. The turn still entered this
    // region, matched the chain-resume path, and was dispatched from there as an ORDINARY turn - so
    // the triage context never reached the processor, no reading ran, and the queue stayed put. The
    // guards further down stop the task being mutated; this one stops the turn being misrouted, and
    // it is the routing that swallowed the reading.
    if ((battleCtx || channelArn || !shortAcknowledgment) && !isMachineWrittenTurn(event)) {
      if (battleCtx) {
        // A DUEL SIDE'S CHAIN IS OWNED BY THE ASSISTANT, NOT THE HUMAN (ADR-024). Each side runs its
        // own chain for one user prompt, so `getActiveTask(personId, ...)` would find the person's task
        // - or nothing - and a resumed side would silently start over instead of continuing.
        //
        // Asking by owner also removes the need for a caller to tell us which chain to continue: the
        // battle continuation used to resolve this itself and pass a delivery option down, which was
        // the channel flow deciding a turn question.
        activeTask = await getActiveTaskForOwner(principalIdFromArn(botArn), channelArn);
        // A duel turn reads the ASSISTANT's partition only, so this is what it can say about live work
        // without a second query. Narrower than the ordinary branch below by exactly the person's own
        // chains, and deliberately left that way: a battle turn already spends the reads it needs, and
        // adding a person-keyed query here to widen a suppression would be a per-turn read bought for
        // one branch. A duel side's chain is the live work in a duel channel in any case.
        liveTaskInChannel = liveTaskInChannel || !!activeTask;
      } else {
        // THE MESSAGE IS THE RESPONSE TO THE WORK THIS PERSON OWES, and that is asked FIRST.
        //
        // A task in a state that declares `awaits` was handed to the user (ADR-024 ownership), so it is
        // findable by owner without anything being tagged, carried or parsed out of message content -
        // which is what lets this work identically for every workflow instead of each inventing its
        // own waiting signal.
        //
        // WHAT THIS LOOKUP ESTABLISHES IS THAT SOMETHING IS WAITING, NOT THAT THIS MESSAGE ANSWERS IT.
        // This comment used to end "the queue has already brought them to this conversation; speaking
        // here is the answer", and that rule is wrong: speaking is never the answer, only a RELEVANT
        // message is. Somebody with a task awaiting them can perfectly well ask about something else,
        // and treating arrival as assent would close work they never addressed.
        //
        // The code does not do what that sentence said - `applyUserResponseToTask` judges relevance
        // and returns `applied: false, reason: deferred_to_model` when it cannot settle it - so what
        // was wrong here was the STATED rule, which is the more dangerous half: an implementation is
        // corrected by a test, and a rule nobody questions is copied into the next branch. It is
        // written down correctly now because it already got copied once, three lines further down.
        //
        // Asked before the requester-keyed lookup below because the two can name different rows: the
        // person may have opened a task earlier that is not the one currently waiting on them, and the
        // one waiting on them is the one this message is about.
        // ONE partition read serves every lookup on this person's queue this turn. The singular
        // helpers both delegate to this same strongly-consistent Query with the same key condition
        // and filter, so calling them separately issued up to two byte-identical reads per ordinary
        // turn; the list is fetched once and each question is answered from it.
        // ONE query, both questions: what this person holds here, and what of theirs ended here within
        // the window. The ended half is free - the filter runs after the read, so those rows are paid
        // for by the channel scan whether or not they are handed back.
        const personTasks = channelArn
          ? prefetchedPersonTasks ?? await getAssigneeChannelTasks(personId, channelArn, { endedWithinMs: RECENTLY_ENDED_WINDOW_MS })
          : { live: [], recentlyEnded: [] };
        // A DRIFT OFFER IS ANSWERED BY DRIFT (WT89), which reads the reply against it, never as input to the task.
        // AN OFFER OF A SUBJECT CHANGE IS ANSWERED BY DRIFT, read in full to say so; another workflow's move-or-keep is still held work.
        const subjectOffers = new Set((await Promise.all(personTasks.live
          .filter((t) => t.taskId.startsWith('evt-') && offersMoveOrKeep(t))
          .map((t) => getTask(t.taskId, t.channelArn))))
          .filter((t): t is Task => !!t && isSubjectOffer(t)).map((t) => t.taskId));
        const heldByPerson = personTasks.live.filter((t) => !subjectOffers.has(t.taskId));
        // Live work this person holds here. Recorded for drift the moment it is read, not when a
        // continuation decides to use it: the two branches below can legitimately decline to continue
        // one (it belongs to another assistant, or another person is the one being waited on), and the
        // conversation is mid-workflow either way.
        liveTaskInChannel = liveTaskInChannel || heldByPerson.length > 0;
        recentlyEndedTaskHere = recentlyEndedTaskHere ?? personTasks.recentlyEnded[0] ?? null;
        // ── THE PICK IS A PROPOSAL, NOT A DECISION (ADR-024 D7) ─────────
        //
        // This was `heldByPerson[0]` - newest-first - and holding more than one open piece of work
        // is ordinary: a long request opens a `report_generation` in `collecting_requirements` while
        // a queued message opens a `queued_clarification` in `asked`. Measured on the turn-queue
        // e2e, of fourteen answers TWELVE went to `collecting_requirements` and one to `asked`: the
        // clarification the assistant had just asked about stayed open while the person believed
        // they had answered it.
        //
        // Recency is a fact about the WORK. Which work a message is about is a fact about the
        // MESSAGE, and nothing here has read it - the router must return fast and spends no model
        // call. So it RANKS, hands the ranking to the turn, and the turn decides with the words in
        // front of it. `awaits` is treated as weak evidence rather than strong, which is the
        // owner's rule: work in flight is a likelier referent than a question parked a while ago.
        // ── THE CANDIDATES ARE THIS PERSON'S WORK HERE, NOT WHAT THEY HAPPEN TO HOLD ────────────
        //
        // Built from `heldByPerson` this could never apply the rule it exists for. That list is the
        // ASSIGNEE partition, and a person is the assignee only while a step awaits them - so every
        // candidate was parked by construction and "work in flight ranks above a parked question"
        // had nothing in flight to rank. The rule was inert.
        //
        // Read by OWNER instead (ADR-024 D8), which holds still while the assistant works, so both
        // kinds of work are eligible. It goes through the task service because that is where the
        // classification boundary is applied before the read runs; the owner travels from the
        // message sender, which Amazon Chime SDK stamps, never from anything the person typed.
        //
        // ONLY WHEN SOMETHING IS ALREADY OPEN FOR THEM, so this costs a read on the turns where a
        // referent question can arise rather than on every turn in the deployment.
        // ── A REPLY THAT NAMES ITS ITEM (ADR-035) ────────────────────────────────────────────────
        //
        // A leading `#<n>` says which item this message answers, on any channel, because it is text.
        // Read here, before ranking, so a valid reference fixes the item and nothing is ranked or left
        // to the model. Not on a fold: its text is written by this system, not typed by the person.
        const reference = !isAmendmentFold(event) ? parseTaskReference(userMessage) : null;
        // ── THE SAME FACT, SAID BY A CLIENT INSTEAD OF TYPED BY A PERSON ─────────────────────────
        //
        // The channel flow carries it when the message named its item in `Metadata`
        // (`TurnRequest.answersTaskId`). It fixes the item exactly as a `#<n>` does, and for the same
        // reason: the person said which item this is, so nothing is ranked and the model does not get
        // to re-decide it.
        //
        // NOT A SECOND PERMISSION PATH. It is intersected with `answerable` below - the rows this
        // person holds or owns here - so an id naming anything else finds nothing, precisely as a
        // reference to anything else does. The flow already checked it; this does not trust that.
        const declaredTaskId = !isAmendmentFold(event)
          // A turn Amazon Lex entered names its item from its message, read back above (`lexEntered`).
          ? event.requestAttributes?.[BYPASS_ANSWERS_TASK_ATTR] || lexEntered.answersTaskId || null
          : null;
        const ownedHere = (heldByPerson.length || reference || declaredTaskId) && channelArn && personId
          ? await referentCandidatesFor({
            channelArn, assistantId: principalIdFromArn(botArn), ownerPersonId: personId,
          }).catch(() => [])
          : [];
        // The assignee-held rows stay in the set: a row written before `ownerPersonId` existed has no
        // owner to match, and dropping it would make this narrower than what it replaced.
        //
        // ── AND ONLY THIS ASSISTANT'S OWN CHAINS (code review, 2026-09-04) ───────────────────────
        //
        // `heldByPerson` is the person's WHOLE assignee partition in this conversation, across every
        // assistant in it. Ranking puts this assistant's chains first but never removes the others, so
        // a rival's task reached the `task_id` enum - and `advance_task_state` checks transition
        // legality, not whose work it is. The model naming that id would have moved another
        // assistant's chain.
        //
        // That is the failure `mineWithThisPerson` and `handOverToOwningAssistant` below already exist
        // to prevent, and the exact case ranking rule 1 cites: two duel sides waiting on the same
        // person at once. Demoting it is not enough; a set the model may WRITE THROUGH has to exclude
        // it. Routing still hands a foreign chain to the assistant that owns it - that is the branch
        // above, and it is unaffected by this filter.
        //
        // A row with no `assistantId` predates the field and is kept: it belongs to whichever assistant
        // is answering, which on this turn is this one.
        const self = principalIdFromArn(botArn);
        // ── A REDIRECT REACHES WORK THE PERSON HOLDS, OR WORK AN ASSISTANT HOLDS FOR THEM ──────────────
        //
        // A request of theirs that another person now holds is reached through the requester's path below
        // (`requesterMovableTask`), which carries the moves its step declares for the requester (WT114). It is
        // not a redirect candidate. The processor holds a redirect to the same rule from the task's own row.
        const heldForThem = (o: UserTask): boolean => o.principalId === personId || o.principalId === self || o.assigneeType === 'assistant';
        // A PUBLIC MENTION IS A PUBLIC TURN (ADR-034): a message the room saw, addressed with `@`, never answers a private
        // item it did not name, so its reply goes to the room. A private item is answered from its card or with `.<assistant>`,
        // each of which names it or is targeted; folding an open `@` into one made the reply private and left the room a
        // receipt for a question everyone saw.
        // A turn the caller established as public ('0': not targeted), in a room where someone else saw it. Absent says
        // nobody established it, which leaves a private item answerable; a one-to-one room has nobody else to see the reply.
        // A room whose members cannot be read, or whose read is refused, counts as shared, so it never exposes a private item;
        // the turn itself was admitted on its own size read before this.
        const roomCandidates = [
          ...heldByPerson,
          ...ownedHere.filter((o) => !heldByPerson.some((h) => h.taskId === o.taskId) && heldForThem(o)),
        ].filter((t) => !t.assistantId || t.assistantId === self);
        const publicTurn = isFlowEntry(event) && event.requestAttributes?.[BYPASS_TARGETED_ATTR] === '0';
        const openMention = publicTurn && roomCandidates.some((t) => isPrivateVisibility(t.visibility)) && channelArn
          ? await resolveChannelSize(chimeClient, channelArn, botArn).then((s) => s.refused || s.unknown || !s.isOneToOne, () => true)
          : false;
        const candidateRows = roomCandidates.filter((t) => !(openMention && isPrivateVisibility(t.visibility)));
        const referents = rankReferentCandidates(
          candidateRows.map((t) => ({
            taskId: t.taskId,
            taskType: t.taskType,
            ...(t.taskState ? { taskState: t.taskState } : {}),
            ...(t.taskRef ? { taskRef: t.taskRef } : {}),
            ...(t.requestExcerpt ? { requestExcerpt: t.requestExcerpt } : {}),
            ...(t.visibility ? { visibility: t.visibility } : {}),
            ...(t.assistantId ? { assistantId: t.assistantId } : {}),
            updatedAt: t.updatedAt,
          })),
          { assistantId: principalIdFromArn(botArn), machines: turnMachines },
        );
        // NAMEABLE ONLY WHEN THERE IS A CHOICE. One open item is not ambiguous, and offering a
        // redirect with one destination teaches the model to redirect for no reason.
        referentCandidates = referents.length > 1
          ? referents.slice(0, MAX_REFERENT_CANDIDATES).map((c) => ({
            ...c,
            // A PRIVATE REQUEST TRAVELS WITHOUT ITS WORDS. The turn this feeds writes a reply the
            // conversation can read, so the excerpt is dropped at the source rather than trusted to
            // be withheld at every later render. What remains is what its own requester already
            // sees in their list: that it exists, its type, and where it has got to.
            ...(isPrivateVisibility(c.visibility) ? { requestExcerpt: undefined } : {}),
          }))
          : [];
        referentCandidateIds = referentCandidates.map((c) => c.taskId);

        // THE ROWS ARE THE PERMISSION. What this person holds here (the step awaits them) and what they
        // own with this assistant: a reference to anything else - closed, someone else's, another
        // conversation's - finds nothing, so it narrows what was already allowed and never widens it.
        // Another assistant's item held by this person stays in the set, and the handover below sends it
        // to its owner exactly as a ranked pick would be. A request of theirs that another person holds is answered
        // through the requester's path below, with the moves its step declares for the requester (WT114), the same
        // rule a redirect follows: answering it here would hand the step back from the person who holds it.
        const answerable = [
          ...heldByPerson,
          ...ownedHere.filter((o) => !heldByPerson.some((h) => h.taskId === o.taskId) && heldForThem(o)),
        ];
        answerableTaskIds = answerable.map((t) => t.taskId);
        // The declared id first: a client that named the item is not guessing, and a `#<n>` cannot
        // also be present on that message (the flow reads the metadata in preference to the text).
        const referenced = declaredTaskId
          ? answerable.find((t) => t.taskId === declaredTaskId) ?? null
          : reference ? findReferencedTask(answerable, reference.taskRef) : null;
        // The person's own request, held by another person: the requester's path takes the message.
        const heldElsewhere = ownedHere.filter((o) => !heldForThem(o));
        requestedElsewhere = !referenced && (declaredTaskId
          ? heldElsewhere.some((t) => t.taskId === declaredTaskId)
          : reference ? !!findReferencedTask(heldElsewhere, reference.taskRef) : false);
        if (reference && !referenced && !requestedElsewhere && answerable.length && channelArn) {
          // ANSWERED, NOT IGNORED, AND ONLY TO THE SENDER. Falling through would let the ranked path
          // attach the reply to whatever ranks first, which is the silent wrong pick a reference exists
          // to prevent. Nothing else was open for them at all ⇒ the message is not a reply to anything
          // and is answered as ordinary conversation, so "#1 priority is revenue" still gets an answer.
          const { copy } = await turnWords();
          const senderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
          console.log('[Router] a reference named nothing this person may answer', {
            taskRef: reference.taskRef, answerable: answerable.length,
          });
          if (senderArn) {
            await sendInParts(chimeClient, {
              ChannelArn: channelArn,
              text: formatReferenceNotFound(
                { copy },
                reference.taskRef,
                answerable,
              ),
              Type: ChannelMessageType.STANDARD,
              Persistence: ChannelMessagePersistenceType.PERSISTENT,
              ChimeBearer: botArn,
              Target: [{ MemberArn: senderArn }],
              Metadata: botMessageMetadata(spoke.attribution, { targetedSender: senderArn }),
            }).catch((err: unknown) => {
              console.warn('[Router] could not send the reference not-found reply', { err: (err as Error)?.message });
            });
          }
          return formatLexSilentResponse(event);
        }
        if (referenced) {
          // A PRIVATE ITEM IS ANSWERED PRIVATELY, whatever the message was. The turn
          // runs, and its delivery sends anything about the item only to the person, leaving the room a
          // line that says they were answered privately (`planResumedChainDelivery`).
          // THE ITEM IS FIXED. No candidates travel, so the turn has nothing to redirect to: the person
          // said which item this is, and the model does not get to re-decide it.
          referentCandidates = [];
          referentCandidateIds = [];
          taskResolution = declaredTaskId ? 'id' : 'reference';
          console.log('[Router] the reply named its item', {
            taskId: referenced.taskId,
            namedBy: declaredTaskId ? 'metadata' : 'reference',
            ...(reference ? { taskRef: reference.taskRef } : {}),
          });
        } else if (heldByPerson.length) {
          // A DECLARED ID THAT NAMES NOTHING falls through to ranking rather than refusing. It means
          // the item closed, or moved, between the client reading it and this turn running - the
          // person's words are still an answer to something, so the turn treats them as one and asks
          // rather than telling them an id they never saw is invalid.
          if (declaredTaskId) {
            console.log('[Router] the declared item is no longer answerable by this person; ranking instead', {
              declaredTaskId, answerable: answerable.length,
            });
          }
          taskResolution = 'ranked';
        }
        const owed = heldByPerson.find((t) => t.taskId === referents[0]?.taskId) ?? heldByPerson[0] ?? null;
        // WHICH of the chains this person holds, when they hold more than one. The lookup above returns
        // the NEWEST, and the moment two duel sides both wait on the same person that names two rows -
        // so "the active task" as an implicit notion would hand a side its rival's work.
        //
        // This assistant's own chain wins. Not because targeting decides routing (it does not, see
        // `handOverToOwningAssistant`), but because the person is speaking to an assistant that is
        // already mid-conversation with them about work of its own, and the reading that makes their
        // message answer someone ELSE's question is the wrong one. When this assistant holds nothing
        // with them, the newest chain stands and the handover below sends it where it belongs.
        const mineWithThisPerson = owed && channelArn
          && owed.assistantId !== principalIdFromArn(botArn)
          ? heldByPerson.find((t) => t.assistantId === principalIdFromArn(botArn)) ?? null
          : null;
        // NEW WORK OF ANOTHER KIND IS NOT THE AWAITED ANSWER: it opens its own task, and the waiting one
        // stays where it was (`opensOtherWorkThan`, task-continuity.ts).
        //
        // THE CANDIDATES IN THE ORDER ABOVE, not only the first. When this assistant's own chain is set aside
        // as other work, another chain the person holds may be exactly what the message answers (another
        // assistant's troubleshooting question, say), and it is that one's answer. An item they NAMED is fixed.
        // In a conversation holding a live duel the earlier rule stands: the first candidate is the answer.
        // The open mention's rule above holds for the waiting candidates too.
        const waitingCandidates = [mineWithThisPerson, owed, ...heldByPerson]
          .filter((t, i, all): t is NonNullable<typeof owed> => !!t && all.findIndex((x) => x?.taskId === t.taskId) === i)
          .filter((t) => !(openMention && isPrivateVisibility(t.visibility)));
        const firstCandidate = waitingCandidates[0] ?? null;
        // The first candidate the message is not other work for. In a live duel the first is never set
        // aside; the duel is read once (`duelHere` is memoized), so later candidates are the rule alone.
        let answered = referenced ?? null;
        if (!referenced && !requestedElsewhere) {
          for (const t of waitingCandidates) {
            if (!(await otherWorkThan(t, duelHere))) { answered = t; break; }
          }
        }
        if (!referenced && firstCandidate && answered !== firstCandidate) {
          console.log('[Router] the message opens other work; the waiting task is left as it was', {
            waitingTaskId: firstCandidate.taskId,
            waitingTaskType: firstCandidate.taskType,
            opens: classification.intent,
            ...(answered ? { answersInstead: answered.taskId } : {}),
          });
        }
        // ROUTING FOLLOWS THE TASK (rule 1). The chain names the assistant whose work it is, and if
        // that is not this one, this one stands aside rather than answering work it does not own. Not
        // attempted on a turn that ARRIVED by handover: that assistant owns the chain by construction,
        // and the bound on the hop is that only a turn without the marker may make one.
        if (answered && !handedOverFrom(event) && !arrivedByHandover(event) && channelArn && personId
            && answered.assistantId && answered.assistantId !== principalIdFromArn(botArn)) {
          const senderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
          const handed = senderArn && await handOverToOwningAssistant({
            task: answered,
            event,
            channelArn,
            senderArn,
            selfBotArn: botArn,
            classificationBotArn,
            attribution: spoke.attribution,
            words: await turnWords(),
          });
          // Silence, because everything this turn owed is already said or under way: the person has
          // their receipt, and the answer is the owning assistant's to give.
          if (handed) return formatLexSilentResponse(event);

          // ── A FAILED HANDOVER DOES NOT ANSWER, AND DOES NOT REASSIGN ─────────
          //
          // Falling through from here answered the message as THIS assistant and applied it to the
          // chain with `assistantId = self`, which moves another assistant's work onto this one on
          // the strength of a transient failure - an invoke that threw, a sanction lookup that could
          // not be read. The person is then answered by an assistant that does not own the work, and
          // the owner loses it without anything saying so.
          //
          // So the chain is left exactly where it was, and the person is told the owner could not be
          // reached. Their message is not lost: it is still in the conversation, and sending it again
          // retries the handover, which has recorded nothing for this message (the handover mark is
          // written only after a dispatch that stood).
          //
          // A REPLY TO THEIR MESSAGE, so it takes that message's visibility: the room already saw an
          // untargeted answer, and a targeted one gets a targeted reply.
          console.warn('[Router] the handover failed; not answering in the owning assistant\'s place', {
            taskId: answered.taskId, owningAssistantId: answered.assistantId,
          });
          const ownerName = await owningAssistantDisplayName(
            `${botArn.substring(0, botArn.lastIndexOf('/') + 1)}${answered.assistantId}`,
          );
          return formatLexResponse(event, [{
            contentType: 'PlainText',
            content: templateLine('handover-owner-unavailable', await turnWords(), { values: { name: ownerName } }),
          }]);
        }
        // NOT WHEN THIS SYSTEM SENT THE TURN. A prompt written here is not a candidate answer to
        // anything. This is defense rather than the fix: the judgement below already declines what it
        // cannot settle, and what actually swallowed the reading was the ROUTING above, not this.
        if (answered && !isMachineWrittenTurn(event) && !isAmendmentFold(event)) {
          const applied = await applyUserResponseToTask({
            taskId: answered.taskId,
            channelArn,
            assistantId: principalIdFromArn(botArn),
            // The machines the task follows: those of the version it started on (ADR-066 decision 5).
            machines: await taskMachinesOf(answered),
            messageId: inboundMessageId(event),
          });
          // A REDELIVERY OF THE REQUEST THAT OPENED THE TASK is not its answer (`applyUserResponseToTask`
          // refuses it). Nothing was handed back, so nothing resumed: the task is not made this turn's
          // active task, and the turn goes on to the duplicate check, which replays the first
          // delivery's placeholder.
          if (applied.reason === 'opened_by_this_message') {
            console.log('[Router] this message opened the waiting task, so it is not its answer', {
              taskId: answered.taskId,
            });
          } else {
            console.log('[Router] user response applied to the awaited task', {
              taskId: answered.taskId, ...applied,
            });
            // Either way the chain continues on this turn: an applied advance has already moved the
            // machine and handed the work back, and a deferred branch has handed it back for the model
            // to resolve with `advance_task_state`.
            activeTask = answered;
            // Something WAS waiting on this person and this message answered it, so the turn is a
            // continuation however short the message is.
            //
            // ONLY IF SOMETHING ACTUALLY ENGAGED, and the two refusals are not hypothetical: the person
            // can hold a task whose CURRENT state awaits nobody (`not_awaiting`, task-tracking.ts), or
            // whose machine is not in this deployment's pack (`no_machine`). Neither hands the work
            // back, so nothing resumed - and calling it a continuation anyway spends a full worker turn
            // on the classification floor for a "thanks" that answered nothing, because
            // `continuesActiveWork` reads this. `deferred_to_model` DOES count: the reply handed the
            // work back for `advance_task_state` to resolve, which is the one-answer path.
            //
            // Stated as what does NOT count, so an unrecognized future reason still resumes. A missed
            // resume is the deterministic-strand class this branch exists to close; a wrongly-resumed
            // turn only costs money.
            if (applied.reason !== 'not_awaiting' && applied.reason !== 'no_machine') {
              resumedWaitingWork = true;
            } else if (applied.reason === 'not_awaiting' && stalledStepCandidateHere(answered)) {
              // A STEP THIS ASSISTANT HOLDS, FOUND IN THE PERSON'S PARTITION. A task opened at a step the
              // assistant works is filed under its requester, so a turn that ended there without
              // advancing is found here rather than in this assistant's partition. It is the same
              // candidate the own-chain lookup marks, and the one-thread rule below decides whether it
              // is still running (declined) or stalled (resumed).
              stalledStepCandidate = true;
              console.log('[Router] the message is this person\'s work that this assistant holds', {
                taskId: answered.taskId, taskType: answered.taskType, taskState: answered.taskState,
              });
            }

            // AND IF THAT CHAIN IS A DUEL SIDE'S, take the side out of `WAITING_FOR_USER` too.
            //
            // THIS IS THE PATH A DUEL ACTUALLY TAKES. A duel side's chain starts in an `awaits`
            // state, so the person holds it from its first moment and THIS lookup is the one that finds
            // it - the assistant's-own-chain branch below never runs for it. Measured on the deployment:
            // the response was applied here, the battle row was never touched, and both sides sat in
            // `WAITING_FOR_USER` while the duel looked like it had simply gone quiet.
            //
            // The owner rule needs no check here, and that is a property of the lookup rather than an
            // omission: this branch only ever finds a chain THIS PERSON holds, so a member who did not
            // start the duel finds nothing and advances nothing. The refusal is structural.
            const resumedCtx = await resumeDuelSideIfWaiting(channelArn, botArn);
            if (resumedCtx) {
              battleCtx = battleCtx ?? resumedCtx;
              // A duel is a comparison, so this side's answer has to be readable by the channel - and
              // the person answered by targeting this bot, which makes the reply Amazon Chime SDK posts
              // for this turn private. Scoped to a duel deliberately: an ordinary task continuation in a
              // 1:1 has no public to broadcast to, and would gain only a receipt nobody needs.
              resumedOwnChain = true;
            }
          }
        }
        // THE ASSISTANT'S OWN WAITING CHAIN, answered through the ordinary Lex turn.
        //
        // The lookup above asks what the PERSON owes. A duel side's chain is owned by the ASSISTANT
        // (ADR-024 D1: each side runs its own, so two sides' chains stay apart by owner), so it is
        // invisible there - and the message that answers it arrives here, as an ordinary turn, because
        // the client targeted it and Amazon Chime SDK routed it to this bot's Lex.
        //
        // THIS IS THE WHOLE CONTINUATION MECHANISM NOW. It used to be the channel flow's: read the
        // message's `Target`, resolve the duel, deny the message, hand the turn back. That path never
        // ran - the flow callback does not carry `Target` at all - and it did not
        // need to exist: targeting is a client-side DELIVERY concern, already handled at send, and
        // "which work is this the answer to" is answerable from ownership alone.
        if (!activeTask && channelArn) {
          // BY ASSISTANT AND BY HOLDER, not "the current task". The chain is held by the PERSON while
          // it waits on them (that is what puts it in their queue), so it is found in their partition -
          // and `assistantId` is what picks THIS assistant's chain out of it. Two duel sides wait on
          // the same person, so without that a side could resume its rival's work.
          let mine = heldByPerson.find((t) => t.assistantId === principalIdFromArn(botArn)) ?? null;
          // The rule the lookup above applies (`otherWorkThan`): this assistant's own waiting chain does
          // not absorb new work of another kind either.
          if (!mine) {
            // A chain the assistant still holds (its state does not await anyone) or one written
            // before `assistantId` existed. A DIFFERENT partition (the bot as owner), so this one
            // is a real read - and it is where a FINISHED chain's mirror row lives too, since a report
            // is handed back to the assistant before it completes. Same query, both answers; the
            // short-circuit above is kept so a person already holding this assistant's chain still
            // costs nothing here.
            const ownTasks = prefetchedOwnTasks ?? await getAssigneeChannelTasks(
              principalIdFromArn(botArn), channelArn, { endedWithinMs: RECENTLY_ENDED_WINDOW_MS },
            );
            ownLive = ownTasks.live;
            mine = ownTasks.live[0] ?? null;
            recentlyEndedTaskHere = recentlyEndedTaskHere ?? ownTasks.recentlyEnded[0] ?? null;
          }
          // THE READ THAT ANSWERS THE DRIFT QUESTION FOR THE REPORTED FAILURE, and it is already here.
          // A chain the assistant still holds is live work in this conversation even though the
          // continuation below declines to resume it - `blockedOnAPerson` is a rule about whose message
          // may move a machine, not about whether the workflow is running. Recording it here is what
          // makes the suppression independent of a state remembering to declare `awaits`.
          liveTaskInChannel = liveTaskInChannel || !!mine;
          // ONLY A CHAIN THAT IS ACTUALLY BLOCKED ON A PERSON. `awaits` is the machine declaring
          // "I cannot go further without an answer from this party", and it is the whole license for
          // reading an ordinary message as that answer. A chain merely IN PROGRESS must not absorb what
          // someone says in the channel: that is a person's message being annexed by work they were not
          // talking about, and it is what the guard test on this path exists to prevent.
          //
          // Through the normalizer, so a per-profile machine authored in either accepted form is read
          // the same way. The only shipped reference is `requester`, a person, so the question this
          // answers is unchanged; WHO is being waited on is settled just below.
          const blockedOnAPerson = Boolean(
            mine?.taskState
            && awaitedPartyOf((await taskMachinesOf(mine))[mine.taskType]?.states?.[mine.taskState]),
          );
          if (mine && blockedOnAPerson && !(await otherWorkThan(mine, duelHere))) {
            // WHO IS THIS WAITING ON. A duel's answer belongs to the person who started it,
            // and the pointer is where that is recorded; for any other assistant-owned chain
            // it is the requester. A message from anyone else does not advance it - they are not
            // refused, their turn is simply answered as ordinary conversation.
            const duel = await resolveActiveBattle(channelArn);
            // The mirror row carries the assignee, not the requester ARN, so those are the two
            // sources: the duel's owner from the pointer, else whoever the task was assigned to.
            // Neither recorded ⇒ nobody is named, so the chain answers to whoever speaks rather than
            // becoming unanswerable - the same fail-open the duel rule takes.
            const waitingOn = duel?.initiatorUserSub ?? mine.assigneePersonId;
            if (waitingOn && personId && waitingOn !== personId) {
              console.log('[Router] a chain this assistant owns is waiting on someone else; not advancing it', {
                taskId: mine.taskId, speakerIsWaitedOn: false,
              });
            } else if (isSelfDispatchedTriage(event)) {
              // Same rule as above, and defense for the same reason: the chain waits on a person, and
              console.log('[Router] a self-dispatched triage turn is not a chain answer; leaving the chain', {
                taskId: mine.taskId,
              });
            } else {
              const applied = await applyUserResponseToTask({
                taskId: mine.taskId,
                channelArn,
                assistantId: principalIdFromArn(botArn),
                machines: await taskMachinesOf(mine),
                messageId: inboundMessageId(event),
              });
              // The same refusal as the person's branch, for a chain found only in this assistant's
              // partition: the request that opened it is not its answer, so nothing resumed.
              if (applied.reason === 'opened_by_this_message') {
                console.log('[Router] this message opened the chain, so it is not its answer', {
                  taskId: mine.taskId,
                });
              } else {
                activeTask = mine;
                // THE SAME RULE AS THE PERSON'S BRANCH: only a reply that handed the work back resumed it.
                // `not_awaiting` means the row has already moved on (the mirror lagged), so this message is
                // not the awaited input and must still meet the one-thread decline below.
                if (applied.reason !== 'not_awaiting' && applied.reason !== 'no_machine') {
                  resumedWaitingWork = true;
                }
                console.log('[Router] resuming the chain this assistant owns', {
                  taskId: mine.taskId, ...applied,
                });

                // A duel side blocked on the user is ALSO a battle row, and round 2 stays suspended
                // until it leaves `WAITING_FOR_USER`. The SAME call as the person-owed branch above, and
                // deliberately not a second copy: one of the two paths having a resume and the other not
                // is exactly the defect that left both sides of a live duel parked forever.
                battleCtx = battleCtx ?? (await resumeDuelSideIfWaiting(channelArn, botArn)) ?? undefined;

                // THE ANSWER/RECEIPT SPLIT NEEDS A PUBLIC TO SPLIT FOR, and this branch set it
                // unconditionally.
                //
                // `broadcastAnswer` makes the turn post its answer as a NEW untargeted message and leave
                // the private placeholder holding "Thanks - picking that back up. My answer is in the
                // conversation." That is right in a room: the person targeted the assistant, so the reply
                // Amazon Chime SDK posts is private, and burying a task result where only its sender can
                // read it is the defect the split exists to fix.
                //
                // In a 1:1 there is nobody else to read it. The person gets their answer AND a note
                // telling them the answer is somewhere else, which reads as the assistant replying to
                // itself - and because that note is targeted, it latches the client's sticky target, so
                // their next message goes out addressed rather than spoken to the room.
                //
                // The duel branch above already states this rule in its own comment ("an ordinary task
                // continuation in a 1:1 has no public to broadcast to, and would gain only a receipt
                // nobody needs") and scopes itself accordingly. This branch is that ordinary task
                // continuation, and did not.
                //
                // A duel always broadcasts: it is a comparison, and a channel running one has two bots in
                // it anyway. Unknown size resolves to "not 1:1", which keeps today's behavior rather
                // than inventing a new one on an unreadable read.
                if (battleCtx) {
                  resumedOwnChain = true;
                } else {
                  const size = await resolveChannelSize(chimeClient, channelArn, botArn);
                  // NOT NAMED IN ADR-045, AND IT IS A REAL ONE. The record lists the mention and
                  // private-address reads; this third one is reached by a flow-entry turn, which takes
                  // neither of those guards. A refusal here used to resolve to "not a 1:1" and carry on
                  // splitting off a receipt in a room this assistant may not act in.
                  if (size.refused) {
                    return refuseAtClassificationBoundary(event, channelArn, 'channel-size:chain-resume');
                  }
                  resumedOwnChain = !size.isOneToOne;
                  if (size.isOneToOne) {
                    console.log('[Router] 1:1 chain resume - answering in place, no receipt to split off', {
                      taskId: mine.taskId,
                    });
                  }
                }
              }
            }
          }
          // A STEP THIS ASSISTANT HOLDS, OF THIS PERSON'S OWN WORK, AND THE MESSAGE IS THAT WORK.
          //
          // The rule above stands for anyone else's message and for anything the classifier did not place
          // as this work: a chain in progress does not absorb what someone says. When the requester asks
          // for exactly this work, the task is the turn's, so the one-thread rule below decides whether
          // it is still running (declined) or stalled (resumed) instead of a second task being opened
          // beside it (`resumesAStalledStep`, task-continuity.ts).
          if (!activeTask && !battleCtx && personId) {
            const stalled = ownLive.find((t) => stalledStepCandidateHere(t));
            if (stalled) {
              activeTask = stalled;
              stalledStepCandidate = true;
              console.log('[Router] the message is this person\'s work that this assistant holds', {
                taskId: stalled.taskId, taskType: stalled.taskType, taskState: stalled.taskState,
              });
            }
          }
        }

        // A TASKLESS WAIT RESUMES TOO. A round-1 clarification asked before any chain exists parks
        // the side in `WAITING_FOR_USER` with no task row - the wait lives on the battle row alone -
        // so neither lookup above finds anything, and both resume sites sit behind a found task. The
        // answer still arrived exactly like the task-shaped one: targeted at this side, routed to its
        // Lex. Same owner rule as the chain branch above (a duel answers to whoever started it, and an
        // unrecorded initiator fails open rather than making the side unresumable), and checked BEFORE
        // the generic task fallback below so an unrelated open task cannot absorb the answer while the
        // duel strands.
        if (!activeTask && !battleCtx && channelArn) {
          const duel = await resolveActiveBattle(channelArn);
          const waitingOn = duel?.initiatorUserSub;
          if (duel && (!waitingOn || !personId || waitingOn === personId)) {
            const resumedCtx = await resumeDuelSideIfWaiting(channelArn, botArn);
            if (resumedCtx) {
              battleCtx = resumedCtx;
              // A duel is a comparison: the resumed side's answer is posted publicly, same as the
              // task-shaped resumes above.
              resumedOwnChain = true;
              resumedWaitingWork = true;
            }
          }
        }

        // THE LOOKUP FOR A TURN THAT HAS NO CHANNEL TO SCOPE TO, and only that turn.
        //
        // This was written as the requester-keyed question - "what does this person have open at
        // all", as against "what is waiting on them" - and that was a real distinction before
        // ADR-024. It is not one now. The mirror row is partitioned by the CURRENT OWNER
        // (`putMirrorRow`), so this reads the same partition as the channel lookup above, which
        // already returns every live row in it for this channel: paginated with no Limit, strongly
        // consistent, and not narrowed by task type. Per type this is the same partition key, the
        // same channel filter and the same active statuses with a type filter added - strictly
        // weaker than a read the turn has already made, and it cannot name a row that read missed.
        //
        // So with a channel it found nothing and cost up to two DynamoDB reads per declared machine
        // on the most ordinary turn there is (a GSI query, then the strongly-consistent base-table
        // re-check behind it). Skipped rather than deleted: a channel-less turn makes no owner read
        // at all - `getAssigneeChannelTasks` needs a channel for its filter - so there this is the only
        // lookup, and removing it would remove a lookup rather than a duplicate.
        //
        // NOT FOR A SHORT MESSAGE, unchanged: letting a bare "thanks" be absorbed by an open chain is
        // a message annexed by work it was not about.
        if (!activeTask && !shortAcknowledgment && !channelArn) {
          // EVERY declared task type, from the authoritative machines - not a hand-maintained list.
          // The literal trio this replaces omitted place_item/action_item and any pack-defined type,
          // so a continuation that missed the owner lookups found nothing here and the multi-step
          // branch opened a fresh task beside the live chain; the next machine anyone adds drifted
          // the same way with no error.
          for (const candidateType of Object.keys(turnMachines)) {
            activeTask = await getActiveTask(personId, candidateType);
            if (activeTask) break;
          }
        }
      }
    }
    // The requester-keyed fallback and both resume branches can each be the first to name live work,
    // so the last word is taken once, here, rather than repeated at every site that assigns a task.
    liveTaskInChannel = liveTaskInChannel || !!activeTask;
    // The conversation's live work is settled. Marked at the one place the answer is final, for the
    // same reason `liveTaskInChannel` is assigned here: every branch above can be the one that found
    // it, and a mark per branch would measure whichever branch ran rather than the step.
    markRouterStep('task_resolved');

    // A SHORT ANSWER TO A WAITING QUESTION IS NOT A PLEASANTRY, so the classification is corrected
    // here - once, in the same place and for the same reason as the attachment correction above. The
    // fault is the label, not the three things that read it: `quickReply` answers "Let me know
    // if you have other questions" and returns, so no worker is dispatched and the chain this turn
    // just resumed gets no turn; `selectDeliveryOption` maps a greeting to DIRECT, so even without the
    // quick reply the task branch is skipped; and the exchange is attributed to the wrong intent.
    //
    // ONLY WHEN SOMETHING WAS ACTUALLY RESUMED. A person with nothing waiting on them keeps their
    // greeting, their canned reply and their unspent model call, which is what the fast path is for.
    if (resumedWaitingWork && shortAcknowledgment) {
      console.log('[Router] a short message answered work that was waiting; not treating it as a greeting', {
        classifiedAs: classification.intent,
        taskId: activeTask?.taskId,
        battleId: battleCtx?.battleId,
      });
      classification.intent = IntentType.GENERAL;
    }

    // THE ENDING IS READ FROM THE LOG THAT RECORDS IT, and only when it can still change the answer.
    //
    // The widened queries above hand back a finished chain by the MIRROR's `updatedAt`, which is when
    // the ending was mirrored rather than when it happened - a second instant for a fact
    // `stateHistory` already holds, and SPEC-TASK-STATE-TRANSITIONS §6 is explicit that the log is
    // the record and there is deliberately no `resolvedAt` beside it. So the mirror decides only
    // whether to LOOK, and the log decides.
    //
    // ONE GetItem, and it is skipped on every turn that cannot use it: a turn with live work is
    // already suppressed, and a turn with nothing recently ended has nothing to confirm. What is left
    // is a conversation whose task finished minutes ago, which is the turn this exists for.
    let recentlyEndedWithinWindow = false;
    if (!liveTaskInChannel && recentlyEndedTaskHere && channelArn) {
      const ended = await getTask(recentlyEndedTaskHere.taskId, channelArn);
      const endedAt = taskEndedAt(ended);
      // AN ANSWERED OFFER IS NOT WORK THE NEXT MESSAGE CONTINUES: it was a question about the subject, and detection goes on.
      recentlyEndedWithinWindow = Boolean(
        endedAt && Date.now() - Date.parse(endedAt) <= RECENTLY_ENDED_WINDOW_MS && ended?.workflowRun?.event !== 'subject-changed',
      );
      if (recentlyEndedWithinWindow) {
        console.log('[Router] work finished here a moment ago; this turn is read as being about it', {
          taskId: recentlyEndedTaskHere.taskId,
          taskType: recentlyEndedTaskHere.taskType,
          endedAt,
          windowMinutes: RECENTLY_ENDED_TASK_WINDOW_MINUTES,
        });
      }
      // A FINISHED REPORT IS STILL REVISABLE, so a follow-up from its requester is answered against it
      // (`reopenableFollowUpSubject`, task-continuity.ts). The task stays ended and stays out of the
      // open-work list; this turn is handed it so the model can take the declared reopen if, and only
      // if, the person is asking for changes. `liveTaskInChannel` is left alone: nothing is running.
      //
      // NOT FOR A SHORT ACKNOWLEDGMENT. "thanks" after a delivery keeps its quick reply and its unspent
      // model call; a bare token is never a change request.
      // ITS REOPEN IS THE ONE ITS OWN VERSION DECLARES (ADR-066 decision 5).
      const endedMachines = ended && !activeTask ? await taskMachinesOf(ended) : turnMachines;
      if (
        !activeTask && !battleCtx && !shortAcknowledgment && ended
        && reopenableFollowUpSubject({
          task: ended,
          endedWithinWindow: recentlyEndedWithinWindow,
          assistantId: principalIdFromArn(botArn),
          senderSub: personId,
          reopenTargets: (type, state) => reopenTargetsFrom(type, state, endedMachines),
          // NOT FOR NEW WORK OF ANOTHER KIND. The same opening rule the TASK_MULTI_STEP branch below
          // applies: an intent owns the machine of its own name when one exists and may be opened.
          // A turn that would open a different workflow opens it, rather than continuing the report.
          turnOpensTaskType: turnOpensOtherWorkKey(),
          keptHereAs: turnKeptHereAs(),
        })
      ) {
        activeTask = {
          ...recentlyEndedTaskHere,
          taskType: ended.taskType ?? recentlyEndedTaskHere.taskType,
          taskState: ended.taskState,
          status: ended.status,
        };
        console.log('[Router] a follow-up on a finished, revisable task; the turn may reopen it', {
          taskId: activeTask.taskId,
          taskType: activeTask.taskType,
          taskState: activeTask.taskState,
        });
      }
    }

    // WHETHER THIS TURN CONTINUES HERE, decided in ONE named place (`lib/task-continuity.ts`) rather
    // than as a boolean assembled in the argument list below. The inputs are what this turn already
    // read; the RULE is what is going to change.
    //
    // WHAT IT DOES TODAY IS AN INTERIM, and blunter than the intent: any live task in this
    // conversation means continue here, whatever the person just said. The target design asks TWO
    // questions - is the message unrelated to the TASK, and if so is it also unrelated to the
    // CONVERSATION - and only the second is drift. Read `task-continuity.ts` before changing this: it
    // carries the target, the cost this interim accepts (while a task is open, a genuinely new
    // subject is never offered its own conversation), and the signal the two-axis version needs and
    // does not have.
    // A REQUESTER'S MOVE ON A TASK ANOTHER PERSON HOLDS (ADR-067 G8, WT114). A task a workflow gave to someone else is filed
    // under them, so the person who asked for it reaches it nowhere above. Where nothing else took this message, the
    // person's own request held by another, in a step that declares the moves its requester may ask for (a reschedule, a
    // cancel), is this turn's task, and the turn may take only those moves. Looked up only where this turn's machines
    // declare any, so a deployment that offers none pays no read for it.
    if (!activeTask && channelArn && personId && !isMachineWrittenTurn(event) && anyRequesterMoves(turnMachines)) {
      const movable = await requesterMovableTask({ channelArn, personId, machines: turnMachines }).catch(() => null);
      if (movable) {
        requesterMoves = movable.moves;
        liveTaskInChannel = true;
        activeTask = {
          principalId: movable.task.assigneeId ?? '', taskId: movable.task.taskId, channelArn,
          taskType: movable.task.taskType ?? '', taskState: movable.task.taskState, status: movable.task.status,
          ...(movable.task.assistantId ? { assistantId: movable.task.assistantId } : {}),
        } as UserTask;
        console.log('[Router] the requester asks about their task another person holds; the turn may take only its declared moves', {
          taskId: movable.task.taskId, moves: movable.moves,
        });
      }
    }

    const continuity = resolveTaskContinuity({
      liveTaskInChannel,
      recentlyEndedTaskInChannel: recentlyEndedWithinWindow,
    });

    // NOT ON A TRIAGE TURN, which is a machine-written classification step and not somebody
    // changing the subject.
    //
    // A triage turn embeds the queued messages verbatim in its own `userMessage`, so an unrelated
    // queued topic - precisely what a queue full of new subjects contains - reads as drift. Drift
    // RETURNS from here, before the claim and the dispatch, so the reading never reached the
    // processor: `clearQueue` never ran, the triage claim stayed held across a drain that would
    // never happen, and the messages sat queued being shown to the person as waiting.
    //
    // Same exclusion, and the same reason, as the awaited-task region and the task-resume region
    // above: a turn the machine wrote to itself is not a person speaking.
    // AND THAT INCLUDES A STOP EVALUATION (code review, 2026-09-04). This named the triage guard
    // rather than the machine-written one, while the comment above claims the same exclusion as the
    // two regions that use `isMachineWrittenTurn`. A stop evaluation's `userMessage` is
    // `buildStopEvaluationPrompt(...)` - text this system wrote to itself - and it was handed to drift
    // as though somebody had typed it. Drift firing on it returns below, so the judged half of the
    // stop is never dispatched: the person is told their work is HELD and then never asked what to do
    // with it, which is the one thing the judged half exists to prevent.
    // ── DEFINED HERE SO ONE TURN RESOLVES ONE TIME (2026-09-10) ──────────────────────────────────
    //
    // This used to sit two hundred lines below, AFTER the drift check - and drift resolves the same
    // fact for its own row. So a turn that fired drift and then opened a task paid TWO
    // `ListChannelMessages` for one message, in one invocation, seconds apart. The memo below is
    // handed to drift as `resolveInbound`, so whichever of them needs it first pays, and the other
    // gets the answer.
    //
    // STILL LAZY. Moving it earlier does not start it earlier: nothing here calls it, and a turn that
    // neither drifts, queues nor opens a task still pays nothing.
    // WHICH MESSAGE THIS TURN ANSWERS, AND WHETHER IT WAS ADDRESSED PRIVATELY - resolved once, here.
    //
    // Amazon Chime SDK sends Lex neither fact, and BOTH are needed before the task row is written. A
    // task stored without its visibility reads as private, so an untargeted request whose addressing
    // was never read is withheld from the room it was sent to. The processor narrows a row once the
    // placeholder comes back targeted, and never widens one, so the row has to be right when written.
    //
    // ONE LOOKUP ANSWERS BOTH, because `ChannelMessageSummary` carries `Target`: the listing that
    // identifies the message is already holding its addressing. The queued branch below wants the id
    // and the answering branch wants the visibility, and they are exclusive - so this is the SAME
    // single channel read the queued path was already paying, now also spent on the turn being answered.
    //
    // LAZY, AND THAT IS DELIBERATE. Starting it here would overlap it with the work in between and cost
    // the answering turn nothing in latency - but most turns that reach this point neither queue nor
    // open a task (a resumed chain, an ordinary question), and those would each pay a channel read for
    // an answer nobody asks for. The rule this path already follows is to spend the read on the branch
    // that needs it, so the cost lands on task creation and on queueing, and nowhere else.
    let inboundLookup: Promise<{ messageId: string; targeted?: boolean }> | null = null;
    // THE ID, ONCE THIS TURN HAS IT FOR ANY REASON. A bypass declares it; a task-shaped turn resolves
    // it for the task row. Kept here so the hand-off can pass it on rather than have the processor pay
    // a second channel read for an answer this turn already has - and left empty on the turns that
    // never needed it, which is the whole point of the lazy lookup below.
    // ── AND THE LEX PATH DOES NOT HAVE ONE. MEASURED, NOT ARGUED (2026-09-10) ────────────────────
    //
    // Amazon Chime SDK sends a Lex turn exactly three request attributes: `CHIME.channel.arn`,
    // `CHIME.sender.arn` and `x-amz-lex:channels:platform`. The message id is not among them, and
    // neither is `CHIME.mentions` - that one is a MESSAGE attribute the channel flow reads, never a
    // Lex request attribute.
    //
    // THE INSTRUMENT, so this never has to be argued from comments again: Lex text conversation logs
    // are enabled on every assistant's bot alias (`assistant-provisioner.ts`, and `AssistantLexConversationLogs`
    // in `Messaging`) and record `requestAttributes` verbatim on every turn. Swept across
    // fourteen days of those logs on all three classifications, `CHIME.message.id` occurs zero times.
    //
    // THIS FILE ASSERTED THE OPPOSITE, in a comment written with no measurement behind it, and the
    // read it justified could never fire. `inboundMessageId` reads the attribute anyway because a
    // BYPASS caller declares the same fact as `AE.message.id` - so the accessor is right and only the
    // claim about the Lex path was wrong. What an ordinary turn has instead is the lazy lookup below.
    let knownInboundMessageId = event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR] || '';
    // ── A HANDED-OVER TURN ANSWERS THE HANDOVER, NOT THE PERSON ──────────────
    //
    // The primary's acknowledgment is ITS response to the person, and pairs with the person's message
    // as the primary's exchange. The handover message is where THIS assistant's work starts, so this turn
    // declares the handover as what it answers: its exchange is (handover, reply) and its end to end is
    // measured from the handover, not from a person's message the other assistant already answered.
    // `knownInboundMessageId` stays the person's message, which is what the turn reads and what its task
    // rows record.
    const handoverMessageIdForTurn = arrivedByHandover(event)
      ? (event.requestAttributes?.[BYPASS_HANDOVER_MESSAGE_ATTR] || '')
      : '';
    const declaredAnswerId = (): string => handoverMessageIdForTurn || knownInboundMessageId;
    const inboundMessage = (): Promise<{ messageId: string; targeted?: boolean; createdAt?: string }> => {
      // A TURN AMAZON LEX ENTERED HAS ALREADY READ ITS MESSAGE BACK (`lexEnteredRead`), and that one read answers here too.
      inboundLookup ??= (lexEnteredRead ?? resolveOriginatingMessage({
        event,
        channelArn,
        senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '',
        botArn,
        // The text AS SENT, not the text handed to the model: this lookup compares against stored
        // content, so a stripped private address makes it miss every time.
        userMessage: inboundText,
      })).then((r) => {
        knownInboundMessageId ||= r.messageId;
        return r;
      }).catch(() => ({ messageId: '' }));
      return inboundLookup;
    };

    /**
     * THE PLACEHOLDER NAMES WHAT IT ANSWERS, WHENEVER THIS TURN ALREADY KNOWS.
     *
     * ── THE DEFECT THIS CLOSES ───────────────────────────────────────────────────────────────────
     *
     * The declaration used to ride the closing UPDATE alone (`closeOutAttribution`,
     * `buildAnalyticsMetadata`). Kinesis archival batches on a five second window, so a turn whose
     * time to first feedback exceeds five seconds cannot have its user message and its placeholder in
     * one batch: the in-batch pairer never sees the turn, the cross-batch sweep mints the exchange
     * from the placeholder CREATE alone, and at that moment every carrier of the declaration is still
     * NULL. The sweep therefore records `paired_by = 'swept'`, which the Latency tab excludes from
     * TTFF by design - so the slowest turns, the ones the SLO exists to catch, were the ones dropped.
     *
     * Declaring on the CREATE removes the race for those turns: the fact is in the row the sweep
     * reads, at the moment it reads it.
     *
     * ── THE CARRIER IS CONTENT, BECAUSE A PLACEHOLDER HAS NO OTHER ───────────────────────────────
     *
     * Amazon Chime SDK materializes this message from the Lex fulfillment return, and a fulfillment
     * return carries messages and session attributes - not message metadata. So the 1024 byte
     * Metadata cap is not reached at all here; the declaration travels the same way a DIRECT answer's
     * does, through `withTurnDeclaration`, which archival already folds to
     * `messages.answers_message_id`. A bypass caller posts this content verbatim
     * (`postHandedBackMessage`), so both entries carry it from one composition.
     *
     * ── WHEN KNOWN, NEVER AT ANY PRICE ───────────────────────────────────────────────────────────
     *
     * Only from the id this turn already holds: a bypass declared it, or a task row, a queue or the
     * stop path already paid the channel read for it. Buying a `ListChannelMessages` here would put
     * the read in front of the person's first frame, which is precisely what
     * `recordWhatThisTurnIsAnswering` moved OUT of the router and into the processor. A turn that does
     * not know declares nothing, keeps the exact content it posted before, and is repaired by the
     * update fold instead (`backfillFromUpdateEvents` promotes its swept label once the declaration
     * lands).
     *
     * NO PHASE IS DECLARED. This message is a placeholder and something else closes it; declaring
     * `final` here would close the response the instant it opened.
     */
    // HOW THIS TURN ENTERED, declared on everything this handler writes.
    //
    // It rides the analytics metadata too, and that metadata does not always reach archival: it is
    // slimmed in Aurora mode (`entry` is not a kept key) and a `DIRECT` answer materialized from a
    // Lex fulfillment carries none at all. `delivery` survived both because archival falls back to
    // the content declaration; `entry` had no such fallback, so it was lost on exactly those turns.
    // It is a property of the INVOCATION and known here for nothing, so it is declared rather than
    // recovered later.
    const turnEntry = isFlowEntry(event) ? 'flow' as const : 'lex' as const;
    // AND, FOR A RELAYED TURN, HOW ITS MESSAGE ARRIVED: declared beside the entry on everything this handler writes.
    const relayedVia = relayedViaOf(event);
    const relayedStepUp = relayedStepUpOf(event);
    const viaDeclared = relayedVia ? { via: relayedVia, ...(relayedStepUp ? { stepUp: relayedStepUp } : {}) } : {};
    // A JOIN RECAP ANSWERS NO MESSAGE: it catches up a person who was just added, so it declares its kind
    // and the archive never pairs it with whatever preceded it, in the batch or across batches.
    const recapKind = isJoinRecap(event) ? { kind: 'join_recap' as const } : {};
    const placeholderContent = (body: string): string => withTurnDeclaration(
      body,
      declaredAnswerId() ? { answers: declaredAnswerId(), entry: turnEntry, ...viaDeclared, ...recapKind } : { entry: turnEntry, ...viaDeclared, ...recapKind },
    );

    // ── THE STOP QUESTION OWNS ITS FOLLOW-UP (ADR-033) ─────────────────────────
    //
    // A `/stop` cancelled this person's work and asked how they want to proceed. Their answer is this
    // message or a later one, in their own words, and ordinary routing cannot be trusted with it:
    // measured live, "Drop it, I do not want that report" was classified `intent: general` and
    // answered conversationally. So the message is read against the question HERE, before drift, the
    // declining guard, the quick reply or task routing can each claim it for something else.
    //
    // THREE READINGS, AND EACH ENDS THE QUESTION:
    //   leave - the work stays cancelled; confirmed in this assistant's configured words, and done.
    //   again - the message is routed as the request it restarts: what they originally asked for,
    //           followed by what they just said about it, classified afresh so it opens its task.
    //   other - it was about something else, and it is routed exactly as sent.
    // No reading at all (the model call failed) leaves the question standing and routes the message
    // as sent, so the next message is read again rather than an answer being invented.
    //
    // A MODEL CALL, NOT A WORD LIST, because the decision is taken from what somebody said and has to
    // survive a conversation held in another language (tenet D11). It is the classifier model, and it
    // runs only on the one message after a stop question - including on a keyword-mode profile, which
    // opted out of paying for intent labels, not out of having its stop answers understood.
    //
    // AS THE SPEAKER: a question put to one person is not another member's to answer.
    if (!isMachineWrittenTurn(event) && !isAmendmentFold(event) && channelArn && personId) {
      const stopResponderId = principalIdFromArn(botArn);
      const stopQuestion = await readStopDecision({
        channelArn, responderId: stopResponderId, speakerId: personId,
      }).catch(() => undefined);
      if (stopQuestion) {
        const answer = parseStopAnswer(await classifierReading(
          buildStopAnswerReading({ requests: stopQuestion.requests, message: userMessage }),
          { modelId: classifierModelId },
        ));
        console.log('[Router][stop] the stop question read the next message', {
          channelArn,
          answer: answer ?? 'no reading; the question stays open',
          cancelled: stopQuestion.taskIds.length,
        });
        if (answer) {
          await clearStopDecision({ channelArn, responderId: stopResponderId })
            .catch((err: unknown) => console.warn('[Router][stop] could not clear the stop question', err));
        }
        if (answer === 'leave') {
          return formatLexResponse(event, [{
            contentType: 'PlainText',
            content: templateLine('stop-left-cancelled', await turnWords()),
          }]);
        }
        if (answer === 'again') {
          // THE REPLY TAKES THE VISIBILITY OF THIS MESSAGE, so whether a privately made request may be
          // restored depends on whether this message was itself private. Resolved only when a private
          // request is actually at stake, because it costs a channel read.
          const followUpIsPrivate = stopQuestion.requests.some((r) => r.private)
            ? !!(await inboundMessage()).targeted
            : false;
          const restarted = restartedRequest({
            requests: stopQuestion.requests, followUp: userMessage, followUpIsPrivate,
          });
          if (restarted) {
            userMessage = restarted;
            // CLASSIFIED AFRESH, IN PLACE. The label above was for "yes, start it again", which reads as
            // general; the restarted request is what decides whether a task opens. Assigned into the
            // same object because everything below reads `classification.intent` from it.
            Object.assign(classification, usesLlmClassifier
              ? await classifyIntent(restarted, { modelId: classifierModelId })
              : classifyIntentByKeyword(restarted));
            console.log('[Router][stop] restarting the cancelled work as asked', {
              channelArn, intent: classification.intent,
            });
          } else {
            // Every cancelled request was private and this message is not: restoring one here would
            // publish it. Routed as sent, which is what they typed in the room they typed it in.
            console.log('[Router][stop] asked to restart, but nothing may be restored into a public reply', {
              channelArn,
            });
          }
        }
      }
    }

    // A ROOMMATE KEY THIS TURN CANNOT ACT ON IS READ BACK BEFORE ANY DECISION READS THE INTENT. A duel side
    // (declared or resumed) is never delegated and a turn with no roommates has nobody to delegate to, so
    // for those the synthetic key is already known to stay: the drift, refusal and image-capability checks
    // below decide on this assistant's own intent rather than on a key no pack declares. A turn that may
    // still hand over keeps the key until the delegation decision, and is read back there if it stays.
    if ((battleCtx || roommates.length === 0) && parseDelegationKey(classification.intent)) {
      const kept = intentKeptHere(classification.intent, profileIntentPack ?? getIntentPack());
      console.log('[Router] a roommate key on a turn that cannot hand over; reading it back into this taxonomy', {
        classifiedIntent: classification.intent, intent: kept,
      });
      classification.intent = kept;
    }

    // A DUEL SIDE'S TURN IS NOT CHECKED FOR DRIFT. Its message is the `/battle` prompt, whose subject is the
    // duel, not the conversation moving on; and drift firing here makes the side answer with an offer instead
    // of its round-1 answer, so round 2 never fires (measured 2026-10-15: B-E4's fourth duel, whose prompt
    // changed subject from the third, stranded on "It looks like you're shifting topics"). The person's own
    // messages between duels are still checked.
    //
    // A REQUEST THIS ASSISTANT WILL REFUSE IS NOT DRIFT. The refusal below names where the thing is offered;
    // offering to split the conversation out for something the assistant then refuses helps nobody, and
    // since every turn is compared with the conversation's subjects such a request is usually a new
    // subject, so drift answered first and the person never learned it is not offered here (2026-10-16,
    // capability-refusal e2e). Decided once, here, and the refusal below reads the same decision.
    const servedIntentDef = profileIntentPack?.intents.find((d) => d.key === classification.intent)
      ?? { key: classification.intent };
    const imageUnavailable = needsOf(servedIntentDef) === 'image' && !classificationAllows(effectiveClassification, 'image');
    const willRefuse = !!channelArn && ((!battleCtx && (classification as { refused?: boolean }).refused) || imageUnavailable);
    let subjectOfferRead: Promise<OpenSubjectOffer | undefined> | undefined;
    const subjectOffer = () => (subjectOfferRead ??= (async () => {
      if (!channelArn || !personId) return undefined;
      const live = prefetchedPersonTasks?.live ?? (await getAssigneeChannelTasks(personId, channelArn).catch(() => null))?.live;
      return openSubjectOfferOf(live, personId, channelArn);
    })());
    const driftResponse = isMachineWrittenTurn(event) || isAmendmentFold(event) || battleCtx || willRefuse ? null : await runLiveDriftFlow({
      event,
      words: await turnWords(),
      channelArn,
      userMessage,
      personId,
      classification: effectiveClassification,
      botArn,
      intent: classification.intent,
      classifierModelId,
      // The field name is the WIRE contract: `detectDrift` runs in the data-plane Lambda and this
      // value crosses that boundary as JSON, so it is deliberately not renamed to match the widened
      // meaning. Renaming it would mean a router and a data plane deployed minutes apart disagree
      // about a field, and the failure would be silent - the suppression simply stops, exactly as it
      // did here. `taskSignal` is additive for the same reason: an older data plane that has never
      // heard of it still suppresses, and only loses the finer counter.
      activeTaskInProgress: continuity.continueHere,
      taskSignal: continuity.signal,
      // The turn's one resolution, shared. Optional on the type, so a caller without one still
      // resolves for itself exactly as before.
      resolveInbound: inboundMessage,
      onDecision: (d) => { turnMemo.subjectDecision = d; },
      onHeldQuestion: (q) => { turnMemo.heldQuestion = q; },
      // RAISED ON THE WORKFLOWS FUNCTION, which runs the room's `subject-changed` workflow (section 5); unreachable, nothing was raised.
      raiseSubjectChanged: async (change) => (await handOffSync('aeTurnSubject', {
        channelArn, botArn, assistant: turnProfile.name, senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '', change,
        // A PRIVATE MESSAGE'S CHANGE STAYS WITH ITS SENDER (DESIGN-TASK-ACCESS 2.4): a declaration short of targeted is checked
        // against the stored message, and one that cannot be read back is treated as private.
        privateMessage: event.requestAttributes?.[BYPASS_TARGETED_ATTR] === '1'
          || await inboundTarget(chimeClient, channelArn, change.messageId, await getBotArn()) !== 'public',
        ...(change.conversationType ? { conversationType: change.conversationType } : {}),
      }))?.raised ?? 'none',
      // THE PERSON'S OPEN OFFER, from the work the turn read for them before classifying, else read once now.
      openOffer: subjectOffer,
      answerOffer: async (answer, messageId) => {
        const offer = await subjectOffer();
        return offer && personId
          ? answerSubjectOffer(offer, personId, answer, messageId, async (moved) => (await handOffSync('aeTurnOfferMove', moved))?.moved ?? 'not-moved')
          : 'gone';
      },
    });
    // Drift has run, or declined to. Marked BEFORE the early return below, so a turn that drift
    // answered records how long the check took even though it never reaches a placeholder - which is
    // the turn where knowing matters most, since the person waits the whole span for a drift offer.
    markRouterStep('drift_checked');
    // A DECLINE THAT HOLDS A QUESTION IS ANSWERED BY A TURN. "no" to a drift offer is under three characters, so the
    // classifier's fast path calls it a greeting and the quick reply below would answer it ("Hey, what can I help you
    // with?") in place of the question the offer held. The same correction every resume gets.
    if (!driftResponse && turnMemo.heldQuestion
        && (classification.intent === IntentType.GREETING || classification.intent === IntentType.ACKNOWLEDGMENT)) {
      console.log('[Router] a declined drift offer holds a question; not treating the reply as a greeting', {
        classifiedAs: classification.intent, heldMessageId: turnMemo.heldQuestion.messageId,
      });
      classification.intent = IntentType.GENERAL;
    }
    if (driftResponse) {
      // ── AN OFFER ON A TARGETED REQUEST IS TARGETED (DESIGN-TASK-ACCESS 2.4) ─────────────────────
      //
      // Privacy is a property of the request, and the offer is what that request produced. A Lex reply
      // inherits the message's `Target` already; a flow entry is posted by `postAsAssistant`, which
      // targets only what `AE.turn.targeted` declares. The flow declares `0` for "not addressed in the
      // text", which is not "sent without a `Target`", so a declaration short of `1` is checked against
      // the stored message, the same read the task's visibility takes below. Measured: an offer to a
      // targeted request posted to the whole room.
      // NOTHING TO TARGET WHERE NOTHING IS POSTED: a subject change the run answered posts no reply from this turn.
      if (isFlowEntry(event) && channelArn && driftResponse.messages.length && event.requestAttributes?.[BYPASS_TARGETED_ATTR] !== '1') {
        const offeredFor = (await inboundMessage()).messageId;
        // An offer whose request cannot be read back fails toward PRIVATE: a public offer to a private
        // request discloses it, and a private offer to a public one costs only a courtesy.
        if (offeredFor && await inboundTarget(chimeClient, channelArn, offeredFor, await getBotArn()) !== 'public') {
          event.requestAttributes = { ...(event.requestAttributes || {}), [BYPASS_TARGETED_ATTR]: '1' };
          console.log('[Router] the drift offer answers a targeted request; targeting it at the sender', {
            channelArn, messageId: offeredFor,
          });
        }
      }
      return formatLexResponse(event, driftResponse.messages);
    }

    // ONE THREAD PER PIECE OF WORK.
    //
    // Drift has already answered the question this depends on: it ran above and did not fire, so this
    // message is about the work in hand rather than a new topic. What remains is whose turn it is, and
    // the task already records that - a state that does not `await` the requester is one the ASSISTANT
    // owes. A message arriving then is not input the task is waiting for; it is someone asking about
    // work already under way.
    //
    // Starting a turn for it produced a second thread on one task: the person asked "is this task
    // complete?", the runtime re-entered report generation, and they watched their finished report be
    // written again. So the runtime declines, and says so.
    //
    // THE WAY OUT IS NAMED IN THE REPLY, and that is what makes declining safe. "The assistant owes the
    // next step" is also true of a task that has stalled, so without an escape this would answer every
    // message with the same sentence for ever. `/stop` cancels the work in this conversation; changing
    // the subject also passes, because drift runs before this and returns first.
    // A TASK NO TURN HAS BEEN GIVEN IS NOT OWED, whatever state it sits in: a message to it starts the work
    // rather than a second thread (`assistantOwesTheStep`, task-state-machines.ts). Whether a turn has been
    // given it is on the task ROW (the opening turn's correlation id, the edge log, the stall counter), not
    // on the mirror this turn resolved, so the row is read.
    //
    // NOT A MESSAGE THAT ANSWERED WHAT THE TASK WAS WAITING FOR. `resumedWaitingWork` means this message
    // is the awaited input (ADR-033), and the step it hands back is the one this turn exists to work.
    // Declining it strands the task on its own answer: a `place_item` confirmation was applied at
    // `confirming` and then declined against the mirror's `collecting` (measured live, 2026-10-16).
    //
    // AND THE STATE IS THE ROW'S. The mirror this turn resolved lags the row by the write it is a copy
    // of, so the state that decides is read from the row with the rest of the record - read whenever a
    // turn has an active task to decide on, not only when the mirror already says the step is the
    // assistant's, or a mirror lagging at an `awaits` state would wave a second turn through. One read,
    // and only on a turn that carries an active task. The platform machines are decided on the state
    // this turn holds: their rule does not depend on the row (`assistantOwesTheStep`).
    const declineMachines = await taskMachinesOf(activeTask);
    const declinePlatform = !!activeTask?.taskType
      && (PLATFORM_TASK_MACHINE_KEYS as readonly string[]).includes(activeTask.taskType);
    // A MACHINE WITH NO STATE THE ASSISTANT MOVES IS NEVER OWED, at whatever state the row holds, so its
    // row is not read (`machineHasAssistantStep`). That is the one pre-check equivalent to the read: the
    // mirror's own state is not, because it lags the row.
    const declineRow = !resumedWaitingWork && activeTask?.taskType && !declinePlatform
      && machineHasAssistantStep(declineMachines, activeTask.taskType)
      ? await getTask(activeTask.taskId, activeTask.channelArn || channelArn).catch(() => null)
      : null;
    const declineState = declineRow?.taskState || activeTask?.taskState;
    // A STALLED STEP IS RESUMED, NOT DECLINED, when the requester asks for exactly that work and nothing
    // is running or delivered (`resumesAStalledStep`). Asked only for the candidate the own-chain lookup
    // marked, and the lock is read only then, so every other turn decides exactly as before.
    const owedHere = !resumedWaitingWork && !!activeTask?.taskType && !!declineState
      && assistantOwesTheStep(declineMachines, activeTask!.taskType, declineState!, declineRow);
    if (owedHere && stalledStepCandidate && channelArn) {
      const turnState = turnQueueEnabled()
        ? await readTurnState({ channelArn, responderId: principalIdFromArn(botArn) }).catch(() => ({ busy: false, queued: [], unreadable: true }))
        : null;
      if (resumesAStalledStep({
        assistantOwesTheStep: true,
        turnQueue: turnState ? { enabled: true, busy: turnState.busy, unreadable: turnState.unreadable } : null,
        taskOwnerPersonId: activeTask!.ownerPersonId,
        speakerPersonId: personId,
        labeledAsThisWork: true,
        deliveries: declineRow ? (declineRow.deliveries?.length ?? 0) : null,
      })) {
        resumedWaitingWork = true;
        console.log('[Router] resuming a stalled step of this person\'s work', {
          taskId: activeTask!.taskId, taskType: activeTask!.taskType, taskState: declineState,
        });
        // The same correction every other resume gets above: a short message that resumes work is a
        // continuation, so the quick reply below does not answer it in place of the step's turn.
        if (shortAcknowledgment) classification.intent = IntentType.GENERAL;
      }
    }
    if (!resumedWaitingWork && activeTask?.taskType && declineState) {
      if (assistantOwesTheStep(declineMachines, activeTask.taskType, declineState, declineRow)) {
        console.log('[Router] a turn is already owed on this task; declining to start a second', {
          taskId: activeTask.taskId,
          taskType: activeTask.taskType,
          taskState: declineState,
        });
        return formatLexResponse(
          event,
          [{
            contentType: 'PlainText',
            content: templateLine('turn-already-owed', await turnWords()),
          }],
        );
      }
    }

    // ── DOES THIS TURN BELONG TO A ROOMMATE? (DESIGN-SEPARATE-ASSISTANTS 3.1b, 3.4) ──────────────
    //
    // HERE, AND THE POSITION IS THE DESIGN. After classification, so the question is only asked once
    // this assistant's own taxonomy has failed to place the message. After drift, so a person changing
    // subject is offered their own conversation before the platform offers them another assistant.
    // BEFORE the turn claim and the placeholder, so a handed-over turn is claimed by the assistant that
    // will answer it rather than by this one standing down afterwards - one responder per turn, decided
    // before anybody speaks rather than repaired after.
    //
    // THE GATE IS WHETHER A ROOMMATE COULD OWN THIS, NOT WHETHER THIS ASSISTANT FELL THROUGH.
    //
    // The first version gated on the classifier returning `general`, on the reasoning that `general` is
    // the taxonomy's own way of saying "I did not recognize this as my work". Measured on a live
    // deployment, that reasoning is false and fails in the expensive direction: asked "what is the
    // deployment error rate right now", the premium primary classified `financial_metric` with HIGH
    // confidence, because its pack advertises "ask for a figure like ARR or churn" and an error rate is
    // a figure. No fall-through ever happened, so the gate never fired, and the person got the dead-end
    // referral this feature exists to replace.
    //
    // A classifier does not know what it does not know. It places a message in the nearest category it
    // was shown, confidently, and "nearest among mine" is not "mine" - so the only question that
    // separates them is one that puts both sides on the ballot. That question is asked below.
    //
    // WHAT BOUNDS THE COST, since it is no longer the fall-through. The live assistants for this
    // classification are cached per container, so "could there be a roommate at all" is free after the
    // first turn and is `false` for every deployment that has not asked for a second assistant - those
    // reach neither the roster nor the classifier. Where a roommate does exist it costs one roster read
    // and one extra classifier call per turn, which is the price of the question being answerable.
    const delegated = await actOnDelegation({
      event,
      channelArn,
      selfBotArn: botArn,
      // NOT A DUEL SIDE, including one RESUMED from waiting on the person. The category gate above sees
      // only a declared duel turn, because a resumed side's battle context is set after classification,
      // so this is where a side is kept out of handing its own answer to somebody else.
      roommates: battleCtx ? [] : roommates,
      classifiedIntent: classification.intent,
      words: await turnWords(),
    });
    if (delegated) return delegated;
    // KEPT HERE, SO IT IS THIS ASSISTANT'S OWN INTENT (`intentKeptHere`, lib/delegation.ts). A roommate's
    // key carried past this point names the delivery option, the model route and the archived intent.
    const keptIntent = intentKeptHere(classification.intent, profileIntentPack ?? getIntentPack());
    if (keptIntent !== classification.intent) {
      console.log('[Router] the turn stays here; reading the roommate key back into this taxonomy', {
        classifiedIntent: classification.intent, intent: keptIntent,
      });
      classification.intent = keptIntent;
    }

    // BATTLE SIDE RESOLUTION, on the turn path (MESSAGE-FLOW §6.1, DESIGN-BATTLE §5a).
    //
    // A duel is an interactive A/B test, so a battle turn is only worth something if it is what a
    // production turn would have been. Resolving this in the fan-out made a SECOND resolution path,
    // and a second path diverges silently - the duel still answers, so nothing errors. That is how an
    // image duel ran as a text duel for three sessions.
    //
    // Note what is battle-specific and why it is legitimate: variant SELECTION is deterministic
    // (this side is control, that side is treatment) rather than probabilistic, which IS the
    // experiment; and DIRECT is never chosen, because a duel always produces a generated reply.
    // Everything downstream of the selected variant is the ordinary resolution.
    const battleSide = battleCtx
      ? await resolveBattleSide({
          classification: STATIC_CLASSIFICATION,
          selfBotArn: battleCtx.selfBotArn,
          ...(channelArn && { channelArn }),
          intent: classification.intent,
          need: needsOf(servedIntentDef),
          // THE SECOND DOOR, NOW GATED BY THE SAME SELECTION AS THE FIRST (ADR-047). Applied where
          // the delivery option and the task type are chosen together, so a side that may not open
          // the workflow plans a generated reply with no task type and the creation branch below is
          // never reached - rather than the task id becoming conditional for the whole battle chain.
          workflowSelection: turnWorkflowSelection,
          // Read once per turn: the sides resolved above for a declared duel, else resolved here.
          ...(duelSides && duelEntry?.battleId === battleCtx.battleId && { sides: duelSides }),
        })
      : null;

    // A RESUMED DUEL SIDE (a person answering a side's question) re-reads the experiment too: an ended or
    // paused one ends the duel rather than letting the side answer.
    if (battleCtx && battleSide?.ended && channelArn) {
      await endDuelHere({ channelArn, battleId: battleCtx.battleId, reason: 'abandoned:experiment-ended' });
      return formatLexSilentResponse(event as LexEvent);
    }

    const deliveryOptionName = battleSide
      ? battleSide.deliveryOption
      : intentToDeliveryOption(classification.intent);

    // Resolve A/B experiment (if any active experiment matches this classification + intent)
    let experimentId: string | undefined;
    let variantId: string | undefined;
    let resolvedModel: string | undefined;
    let resolvedImageModelKey: string | undefined;
    let resolvedVariantProfile: ProfileDefinition | undefined;
    /** The number of `resolvedVariantProfile`, from the pin that chose it; undefined when the pin names none. */
    let resolvedVariantVersion: number | undefined;
    /** The variant's text model, recorded in the routing record so the vend narrows to what this turn serves. */
    let resolvedModelKey: string | undefined;

    // ── A TASK STAYS ON THE ARM IT WAS OPENED UNDER WHILE THE EXPERIMENT RUNS (ADR-064 decision J) ──────────────
    //
    // The conversation's enrollment was resolved before its tasks were read, so a task that recorded its arm is served
    // that arm here, ahead of the conversation's, whenever the two differ (an enrollment read that failed soft, or a
    // conversation whose enrollment no longer names the task's arm). Once the experiment stops, its losing version is
    // no longer served and `resolveTaskArm` returns null, so the task carries on with the live version, which is the
    // version it was already on where its arm is the one that became live. Not for a duel side or an alt identity, which
    // serve the side or the candidate they were armed with.
    const openTaskArm = !battleSide && !duelEntry && !profiles.roleOfAlt(turnProfile.name) ? experimentArmOf(activeTask) : null;
    if (openTaskArm && channelArn
        && !(enrolledResolution?.experimentId === openTaskArm.experimentId && enrolledResolution?.variantId === openTaskArm.variantId)) {
      try {
        const taskArm = await resolveTaskArm(openTaskArm, activeTask?.createdAt, effectiveClassification, channelArn,
          getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || ''));
        if (taskArm) {
          enrolledResolution = taskArm;
          console.log('[Router] the task is served the arm it was opened under', {
            taskId: activeTask?.taskId, experimentId: taskArm.experimentId, variantId: taskArm.variantId,
          });
        }
      } catch (error) {
        console.warn("[Router] the task's experiment arm could not be resolved; the conversation's version serves it", {
          taskId: activeTask?.taskId, err: (error as Error)?.message,
        });
      }
    }

    // A DUEL DOES NOT DRAW A PROBABILISTIC ASSIGNMENT. Its sides are already assigned - that is what
    // makes it a controlled comparison rather than two samples - so the ordinary resolver is skipped
    // and this side's variant is used instead. Attribution rides the SAME top-level fields either
    // way, which is what lets a battle exchange reach the decision loop it exists to feed.
    if (battleSide) {
      // EVERY FIELD IS THE SIDE'S PINNED VERSION, served whole like any version (§3.5): the processor
      // answers through the version's own routes and base model, so no model is forced here. `modelKey` and
      // the image model are recorded for the routing record, so the vend narrows to what the version serves.
      experimentId = battleSide.selfVariant?.experimentId;
      variantId = battleSide.selfVariant?.variantId;
      resolvedImageModelKey = battleSide.selfVariant?.imageGenModelKey;
      resolvedVariantProfile = battleSide.selfVariant?.variantProfile;
      resolvedVariantVersion = battleSide.selfVariant?.variantVersion;
      resolvedModelKey = battleSide.selfVariant?.modelKey;
      console.log('[Router][battle] side resolved', {
        battleId: battleCtx?.battleId,
        round: battleCtx?.round,
        experimentId,
        variantId,
        displayName: battleSide.selfVariant?.displayName,
        deliveryOption: deliveryOptionName,
        imageGenModelKey: battleSide.selfVariant?.imageGenModelKey,
      });
    } else if (enrolledResolution) {
      // AN ENROLLED CONVERSATION SERVES ITS ARM'S VERSION ON EVERY TURN (ADR-050, §3.5), the greeting
      // included, resolved above before classification. The version is served whole, routes included, so
      // nothing forces a model. WHICH TURNS THE EXPERIMENT COUNTS keeps each type's meaning
      // (`countsTowardExperiment`): an `intent` experiment its intent's turns, a `classification` one the
      // turns its classifier labeled, a `base_model` one every turn but the fast-path greeting.
      resolvedVariantProfile = enrolledResolution.variantProfile;
      resolvedVariantVersion = enrolledResolution.variantVersion;
      resolvedModelKey = enrolledResolution.modelKey;
      // Only a row armed before versions were pinned carries a per-turn image model; a version carries its own.
      if (!enrolledResolution.variantProfile) {
        resolvedImageModelKey = enrolledResolution.imageGenModelKey;
        resolvedModel = enrolledResolution.bedrockModelId || undefined;
      } else {
        // The image model this turn's intent is served by: its own image route, else `image_generation`'s.
        resolvedImageModelKey = imagePrimaryForIntent(enrolledResolution.variantProfile.models, classification.intent);
      }
      // A task's turns count by its intent, whatever each message was classified as (ADR-064 decision 6): its type where
      // that is an intent, else the intent of the request that opened it (decision B).
      const activeTaskIntent = activeTask
        ? taskIntentOf(activeTask.taskType, knownIntentKeys(profileIntentPack ?? getIntentPack()), activeTask.openingIntent, undefined)
        : undefined;
      if (countsTowardExperiment(enrolledResolution, classification.intent, !!classification.classifierModelId, activeTaskIntent)) {
        experimentId = enrolledResolution.experimentId;
        variantId = enrolledResolution.variantId;
      }
      console.log('[Router] Enrolled experiment version served', {
        experimentId: enrolledResolution.experimentId, variantId: enrolledResolution.variantId,
        attributed: !!experimentId, configId: enrolledResolution.configId,
        servedVersion: enrolledResolution.variantProfile?.profileName,
      });
    } else if (channelArn && classification.intent !== IntentType.GREETING && classification.intent !== IntentType.ACKNOWLEDGMENT) {
      // AN EXPERIMENT ARMED BEFORE VERSIONS WERE PINNED (an `intent` or `base_model` row with no pins, until
      // it is paused and resumed) still resolves its variant's model per turn. Every other experiment reaches
      // a turn only through the enrollment above.
      try {
        const catalog = getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || '');
        const experiment = await resolveExperimentModel(
          effectiveClassification, classification.intent, channelArn, catalog,
          // Decided above; a store outage there is retried here so a pinned conversation is never missed.
          enrollmentDecided ? null : await enrollmentOf(channelArn, effectiveClassification),
        );
        if (experiment) {
          experimentId = experiment.experimentId;
          variantId = experiment.variantId;
          // A version served here (the retried enrollment) answers through its routes; a model-only
          // variant overrides the turn's model as before.
          if (!experiment.variantProfile) resolvedModel = experiment.bedrockModelId;
          resolvedImageModelKey = experiment.variantProfile
            ? imagePrimaryForIntent(experiment.variantProfile.models, classification.intent)
            : experiment.imageGenModelKey;
          resolvedVariantProfile = experiment.variantProfile;
          resolvedVariantVersion = experiment.variantVersion;
          resolvedModelKey = experiment.modelKey;
          console.log('[Router] Experiment resolved', {
            experimentId, variantId, modelKey: experiment.modelKey, imageGenModelKey: experiment.imageGenModelKey,
            variantConfigId: experiment.configId, variantProfileVersion: experiment.variantProfile?.profileName,
          });
        }
      } catch (error) {
        console.error('[Router] Experiment resolution failed (continuing without):', error);
      }
    }

    // A CLASSIFICATION experiment is attributed on the SAME fields (DESIGN §5.4).
    //
    // Its variant changed which model LABELED this turn, which is a real assignment and belongs on
    // the exchange: the analytics rollup keys on `experimentId`, so without this the type produced no
    // rows at all - an empty results view, no recommendation, and §5.4's online confirm with nothing
    // to read. The classifier ids were resolved above and only logged.
    //
    // Reusing the fields cannot collide: the mutual-exclusion rule (§11.1) guarantees a classification
    // experiment never coexists with a response-model one on a classification, so exactly one of the
    // two resolutions can be non-null. The fallback is written that way round - response model first -
    // so if that invariant ever breaks, the response-model attribution wins and this is inert rather
    // than silently relabelling A/B traffic.
    //
    // EXPECT BOTH VARIANTS TO SHOW THE SAME MODEL in the results table. That is correct: this
    // experiment changes the classifier, not the responder. The difference it makes shows up in the
    // downstream outcome metrics, and its direct measurement is the §5 gate, not `avg_score`.
    //
    // GATED ON THE CLASSIFIER HAVING ACTUALLY RUN. `classifierModelId` is set only on the LLM path;
    // a greeting or acknowledgement is answered by the fast path in `fastPathIntent` without asking
    // any model, so the variant did nothing on that turn. Attributing those would pad the experiment
    // with exchanges it never touched - the same "wrong set" error the drill-down exists to prevent,
    // arriving one layer earlier where no reconciliation can catch it.
    if (!experimentId && classifierExperimentId && classification.classifierModelId) {
      experimentId = classifierExperimentId;
      variantId = classifierVariantId;
      console.log('[Router] Attributing turn to CLASSIFICATION experiment', {
        experimentId, variantId, classifierModelId: classification.classifierModelId,
      });
    }

    console.log('[Router]', {
      effectiveClassification,
      classifiedIntent: classification.intent,
      confidence: classification.confidence,
      deliveryOption: deliveryOptionName,
      experimentId,
      variantId,
    });

    // Per-turn correlation id, threaded through the async processor, tasks and metrics so one
    // turn's records join up, and embedded in the placeholder as `<!--corr:{id}-->` so the processor
    // can find the message to update.
    //
    // DERIVED, not random (ADR-022). One user message sometimes produces TWO fulfillments of the same
    // turn, downstream of the channel flow and beyond its reach. A random id per fulfillment gives
    // each attempt its own label, so two placeholders appear and two answers land. Deriving it from
    // the turn makes both attempts share the label, so the processor's dedup claim collapses them and
    // the flow denies the second placeholder. `CHIME.message.id` cannot serve here: Chime sends
    // exactly three request attributes (channel arn, sender arn, lex platform) and that is not among
    // them.
    //
    // NOT a "fulfillment that did not answer in time" - see `lib/correlation.ts` for the measurement
    // that rules a timeout out (a 4222ms turn was not duplicated; a 3055ms one was).
    //
    // DECLARED WHEN THE CALLER CAN DECLARE IT. A bypass supplies the inbound `MessageId`, which is
    // stable across a redelivery, so its correlation id is exact rather than window-derived. The Lex
    // path has no such id (see above) and keeps the derivation. Same id for the same turn either way -
    // only the evidence it is built from differs.
    //
    // A FULLY DECLARED id wins over both. `/battle` mints its own per side, because the battle state
    // row keys on it and has to exist before dispatch so the orchestrator can see the side in flight.
    const declaredCorrelationId = event.requestAttributes?.[BYPASS_CORRELATION_ATTR];
    const declaredMessageId = event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR];
    /**
     * The caller's declared targeting, or `undefined` when it did not declare one.
     *
     * Only the two values the writer produces are honoured. An unrecognized string is treated as no
     * declaration rather than as `false`, so a malformed attribute leaves the task private instead of
     * publishing one - the same direction every other unknown is resolved in here.
     */
    const declaredTargeted = (): boolean | undefined => {
      const raw = event.requestAttributes?.[BYPASS_TARGETED_ATTR];
      return raw === '1' ? true : raw === '0' ? false : undefined;
    };
    const correlationId = declaredCorrelationId
      ? declaredCorrelationId
      : declaredMessageId
        ? mentionCorrelationId(declaredMessageId)
        : turnCorrelationId({
            channelArn,
            senderArn: event.requestAttributes?.['CHIME.sender.arn'] || '',
            userMessage,
          });

    // DIRECT delivery for greetings/acknowledgments (all classifications)
    //
    // A DUEL NEVER TAKES THIS PATH (ADR-026, DESIGN-BATTLE). `DIRECT` answers from the handler and
    // dispatches no worker, so a battle side that took it would never run its battle path: no
    // `markBotCompleted`, no `round1Reply`, and the row left at `INVOKED` until the orchestrator reports
    // "didn't finish in time" for a side that in fact answered instantly. The duel then closes with two
    // canned greetings and no comparison.
    //
    // Reachable, not theoretical: the flow strips the command before dispatch (`stripBattleCommand`), so
    // `/battle hello` arrives at the classifier as `hello` and classifies as a greeting.
    //
    // A CONTINUATION NO LONGER ARRIVES HERE AS A GREETING AT ALL. Answering a clarifying question with
    // "ok" or "thanks" is an ACKNOWLEDGMENT carrying a whole chain, and `!battleCtx` never caught it:
    // a flow-callback turn has no battle context. That turn is relabelled GENERAL above, on the lookup
    // that finds the work it answers, so what reaches this guard is the pleasantry it was written for.
    //
    // The fan-out used to enforce this itself; the round-1 handoff moved the decision here and did not
    // bring the guard with it. Falling through to `PLACEHOLDER_UPDATE` costs a duel one model call and
    // keeps every state transition intact.
    //
    // ── AND IT DECLARES WHAT IT ANSWERED, WHICH IS WHY THE MINT NOW SITS ABOVE IT ────────────────
    //
    // This branch used to return four lines before the correlation id existed, so the one answer in
    // the system that never carried a `<!--corr:-->` marker was the one that answered fastest. The
    // marker was missing by code ORDERING, not by any platform limit: every Lex turn reaches this
    // handler, DIRECT included. Moving the mint above the branch is the whole fix for that half, and
    // nothing between the two points depended on the id not existing yet.
    //
    // The marker alone would still only make the answer RECOGNIZABLE, not PAIRED. Archival's in-batch
    // rule took the first bot message after a user message, which under a queue pairs a deferral
    // notice or a reading's proposal with somebody else's question. So the turn names the message it
    // is answering, in the only carrier a handler-answered turn has: its own content.
    //
    // THE READ IS THE PRICE, AND IT IS THE ACCEPTED ONE: "I'd rather have
    // accuracy with delay than mismatching." Amazon Chime SDK sends Lex no message id, so the id
    // comes from the memoized channel read this turn may already have paid for. A greeting is the
    // fastest turn in the system and this is the first thing that makes it wait; record the measured
    // cost when it ships rather than estimating it here.
    //
    // A DECLARATION THAT COULD NOT BE MADE IS NOT FAKED. When the lookup finds nothing the marker
    // still goes out with the delivery option alone, which leaves the pairing exactly where it was
    // rather than inventing a target.
    if (!battleCtx
        && (classification.intent === IntentType.GREETING
          || classification.intent === IntentType.ACKNOWLEDGMENT)) {
      // THE INTENT DECIDES THE REPLY (ADR-062 decision 7): the classifier recorded which greeting or
      // acknowledgment this is, and the line is that intent's template, in this assistant's words.
      const quickResponse = quickReply(classification, await turnWords());
      if (quickResponse) {
        const answers = declaredMessageId || (await inboundMessage()).messageId;
        // ── THE ID THE RESOLVED MESSAGE GIVES, WHEN IT GAVE ONE ──────────────────────────────────
        //
        // The derived id buckets on (channel, sender, text, 90s) because the Lex path has nothing
        // more exact. Every other marked message in the channel is a placeholder, and the flow's
        // one-placeholder-per-turn guard DENIES a second message holding a correlation already
        // claimed - so marking this one hands greetings the cost that derivation was priced for
        // somewhere else: "thanks" twice inside a minute is two turns, and the second answer would
        // be the one denied. Silence in reply to a real message is worse than a duplicated greeting,
        // and this is exactly the shape of message people repeat.
        //
        // The resolved id removes the collision rather than accepting it. A retry replays the same
        // user message, so it still derives the same correlation and still collapses; two distinct
        // messages carrying the same words no longer do. It is the same id the bypass path declares
        // for the same reason, and the derivation stays as the fallback for a turn that resolved
        // nothing.
        const directCorrelationId = answers ? mentionCorrelationId(answers) : correlationId;
        // AND IT DECLARES THAT IT IS ALREADY FINISHED. A bot message carrying a correlation marker
        // is read by the ledger as a PLACEHOLDER - a response something else will close. This one
        // posts once and is done, so without the phase the marker would have turned every greeting
        // into a response that never closes. `final` is the same word every other producer declares.
        // AND WHICH ASSISTANT ANSWERED. This return is materialized by Amazon Chime SDK from the
        // fulfillment, so it carries no message metadata and `spoke.attribution` cannot ride there -
        // the content declaration is the only carrier. Without it this turn lands with a NULL
        // `agent_type` and every console rollup renders it as an unknown assistant, which is one of
        // exactly two remaining producers of that row.
        const declared = withTurnDeclaration(
          `${quickResponse} <!--corr:${directCorrelationId}-->`,
          {
            answers,
            delivery: DeliveryOption.DIRECT,
            phase: 'final',
            entry: turnEntry,
            ...viaDeclared,
            ...(spoke.attribution?.agentType && { assistant: spoke.attribution.agentType }),
          },
        );
        return formatLexResponse(event, [{ contentType: 'PlainText', content: declared }]);
      }
    }

    // ── A REQUEST FOR SOMETHING THIS ASSISTANT DOES NOT OFFER IS REFUSED, HERE ────────────────────────
    //
    // DESIGN-CAPABILITY-REFUSAL §5. Beside DIRECT and before the turn claim, so a refused turn writes
    // no task, dispatches nothing and runs no model to say no. No other assistant is consulted: every
    // assistant in a conversation acts in its one classification (ADR-042), so none present offers what
    // this classification's assistant does not.
    //
    // AS VISIBLE AS THE REQUEST (SPEC FR16), and the access lines ALWAYS to the person alone
    // (SPEC FR17): they state what this person's clearance reaches, which the room must not read.
    //
    // THE REFUSAL IS USER EXPERIENCE, NOT ENFORCEMENT (tenet P4). A classification that produces no
    // document or image holds no grant to write one; a missed refusal fails at the grant.
    // AN IMAGE REQUEST IN A CLASSIFICATION THE CATALOG ALLOWS NO IMAGE MODEL IS REFUSED TOO, in a duel as
    // well as on an ordinary turn: an image intent is served only by an image model (`modelFits`,
    // `lib/config/model-availability.ts`), and there is none here for either side to use. Without this the
    // turn reached the processor, resolved no image model, and failed there.
    if (willRefuse) {
      const refusedDef = refusedIntents.find((d) => d.key === classification.intent)
        ?? (imageUnavailable ? servedIntentDef : undefined);
      const { copy } = await turnWords();
      const composed = composeRefusal({
        need: refusedDef ? needsOf(refusedDef) : undefined,
        channelClassification: effectiveClassification,
        userClearance,
        ...(userHeld ? { userHeld } : {}),
        copy,
        registry: profiles,
      });
      const senderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
      // Private when the flow declared it (`.<assistant>` dispatch), or when the message itself was
      // targeted. The channel read is the one DIRECT may already have paid for, memoized.
      const inbound = await inboundMessage();
      const privateRequest = !!senderArn
        && (event.requestAttributes?.[BYPASS_TARGETED_ATTR] === '1' || !!inbound.targeted);
      const answers = declaredMessageId || inbound.messageId;
      const refusalCorrelationId = answers ? mentionCorrelationId(answers) : correlationId;
      const text = privateRequest && composed.access
        ? `${composed.refusal}\n\n${composed.access}`
        : composed.refusal;
      // IT ANSWERS THE MESSAGE IT REFUSES, so it declares no turn kind: archival skips any message that
      // declares one when pairing, and the refusal would never become an exchange. `REFUSED` is what
      // makes it countable (SPEC FR11).
      const declared = withTurnDeclaration(
        `${text} <!--corr:${refusalCorrelationId}-->`,
        {
          answers,
          delivery: DeliveryOption.REFUSED,
          phase: 'final',
          entry: turnEntry,
          ...viaDeclared,
          ...(spoke.attribution?.agentType && { assistant: spoke.attribution.agentType }),
        },
      );
      console.log('[Router] refused: this assistant does not offer the classified intent', {
        intent: classification.intent, need: (refusedDef && needsOf(refusedDef)) ?? null, privateRequest,
        accessLine: composed.access ? 'yes' : 'no', clearanceResolved: userClearance !== undefined,
      });
      try {
        await sendInParts(chimeClient, {
          ChannelArn: channelArn,
          text: declared,
          Type: ChannelMessageType.STANDARD,
          Persistence: ChannelMessagePersistenceType.PERSISTENT,
          ChimeBearer: botArn,
          ...(privateRequest && { Target: [{ MemberArn: senderArn }] }),
          Metadata: botMessageMetadata(spoke.attribution, {
            intent: classification.intent,
            deliveryOption: DeliveryOption.REFUSED,
            respPhase: 'final',
            ...(privateRequest && { targetedSender: senderArn }),
          }),
        });
      } catch (err) {
        // THE PERSON IS STILL ANSWERED (tenet D5). The Lex fulfillment carries no metadata, so this
        // refusal goes unrecorded as one, which is the smaller loss than silence.
        console.warn('[Router] could not post the refusal; answering through the fulfillment instead', {
          err: (err as Error)?.message,
        });
        return formatLexResponse(event, [{ contentType: 'PlainText', content: declared }]);
      }
      // A PUBLIC REQUEST'S ACCESS LINES FOLLOW TO THE PERSON ALONE. Declared a `notice`: the platform
      // telling one person something, not an answer, so it never pairs as the exchange.
      if (!privateRequest && composed.access && senderArn) {
        await sendInParts(chimeClient, {
          ChannelArn: channelArn,
          text: composed.access,
          Type: ChannelMessageType.STANDARD,
          Persistence: ChannelMessagePersistenceType.PERSISTENT,
          ChimeBearer: botArn,
          Target: [{ MemberArn: senderArn }],
          Metadata: botMessageMetadata({ ...spoke.attribution, turnKind: 'notice' }, { targetedSender: senderArn }),
        }).catch((err: unknown) => {
          console.warn('[Router] could not send the refusal access lines', { err: (err as Error)?.message });
        });
      }
      return formatLexSilentResponse(event);
    }

    /**
     * The id and the addressing, as the options `createTask` takes.
     *
     * A DECLARED ID WINS. A bypass caller hands over the exact inbound `MessageId`; the lookup matches
     * on content, which is identifying but not exact, so the declared one is preferred where it exists.
     *
     * READ WHERE IT IS NEEDED: where a task is opened, and where a single-turn intent's workflow runs beside its answer
     * (to know whether its run is private), the latter started alongside the answer's dispatch, off its path.
     *
     * VISIBILITY IS OMITTED WHEN NOTHING ESTABLISHED IT, and that is the important half. An absent
     * visibility reads as private (`task-visibility.ts`), so a lookup that FAILED leaves the task
     * private rather than converting "we did not find out" into "we checked, it is public". A lookup
     * that found an untargeted message records `conversation` explicitly, which is the only way this
     * writer produces a shared task.
     */
    const inboundTaskFields = async (): Promise<Pick<TaskCreateOptions, 'userMessageId' | 'visibility'>> => {
      const { messageId, targeted: looked } = await inboundMessage();
      const id = declaredMessageId || messageId;
      // A DECLARED TARGETING WINS, for the same reason a declared id does, and here it is the ONLY
      // thing that can answer. The lookup matches the turn's text against the stored message; a flow
      // dispatch strips its address token first, so on that path the match cannot succeed and `looked`
      // is always `undefined`. Reading the declaration first is what lets an openly-asked `@all` open
      // a task the room can actually see.
      const declared = declaredTargeted();
      let targeted = declared !== undefined ? declared : looked;

      /**
       * A DECLARED `false` IS CHECKED, BECAUSE THE DECLARING PATH CANNOT SEE `Target`.
       *
       * Two owner decisions meet here and both are right about their own case:
       *
       *  - 2026-09-21: every flow dispatch DECLARES, because absent visibility reads as private and a
       *    path that stays quiet reaches private by omission. Measured on a real conversation: a plainly
       *    public "List all the tasks in this conversation and their status" opened a private task and a
       *    two-person room collected four "I have replied to you privately." receipts.
       *  - ADR-033, 2026-09-15: absent reads as private PRECISELY BECAUSE the flow callback carries no
       *    `Target`, so "failing open discloses a private request, and that cannot be taken back."
       *
       * They conflict only because the flow declares `false` for "not addressed in the text", which is
       * not the same fact as "not sent with a `Target`" - and it cannot tell them apart (ADR-029,
       * ADR-034). MEASURED 2026-09-28 on the deployed stack: `turn-queue.spec.ts:1251` sent a genuine
       * `Target` and read `conversation` off the agent row.
       *
       * SO THE DECLARATION IS TREATED AS WHAT IT IS - a statement about the TEXT - and the other half is
       * resolved from the stored message, which does carry `Target` (`lib/private-command.ts`). Both
       * decisions then hold: an openly-asked turn still opens a task the room can see, and a targeted
       * one is still private.
       *
       * THE READ IS PAID HERE AND NOWHERE EARLIER. This runs only when a task is actually being opened,
       * which is after the placeholder is posted, so it is off the time-to-first-frame path that
       * `LATENCY-TARGETS.md` is trying to shorten. Putting it in the flow instead would cost every turn
       * a `GetChannelMessage` to serve the few that open work.
       *
       * AN UNREADABLE MESSAGE IS PRIVATE. When the stored message cannot be read, whether it carried a
       * `Target` is unknown, and the task row records the request's own text: recording it as the
       * room's would disclose a private request, which cannot be taken back (ADR-033). So an unreadable
       * read, or a failed one, leaves the visibility unset, which reads as private. An ordinary turn whose
       * read fails then opens a private task and its receipt; that is the recoverable direction.
       */
      const verifyId = id;
      if (declared === false && channelArn && verifyId) {
        try {
          const stored = await inboundTarget(chimeClient, channelArn, verifyId, await getBotArn());
          if (stored === 'targeted') {
            targeted = true;
            console.log('[Router] the flow declared this untargeted; the stored message says otherwise', {
              channelArn, messageId: verifyId,
            });
          } else if (stored === 'unreadable') {
            targeted = undefined;
            console.warn('[Router] could not read the stored message; opening the task as private', { channelArn, messageId: verifyId });
          }
        } catch (err) {
          // Never fail opening the task over this check, and never open it to the room: unset reads as private.
          targeted = undefined;
          console.warn('[Router] could not verify the declared targeting; opening the task as private', {
            channelArn, messageId: verifyId, err: (err as { name?: string })?.name,
          });
        }
      }

      return {
        ...(id ? { userMessageId: id } : {}),
        ...(targeted === undefined
          ? {}
          : { visibility: targeted ? ('private' as const) : ('conversation' as const) }),
      };
    };

    // Collapse a DUPLICATE fulfillment (ADR-022). A second fulfillment of the same turn arrives after
    // the channel flow released the message, so nothing upstream can gate it; the derived correlation
    // id makes it recognisable here. Claimed under a separate namespace from the processor's own
    // dispatch claim: this one collapses two FULFILLMENTS, that one collapses two executions of a
    // single dispatch.
    //
    // The cause is unestablished and is NOT a response-time retry - `lib/correlation.ts` records the
    // measurement. It is rare (1 turn in 52 over 24h) and independent of turn latency.
    //
    // The claim is taken before the work rather than after, so a fulfillment that fails midway is not
    // retried. That is the correct trade here: the alternative leaves duplicate placeholders, and the
    // claim expires, whereas a stranded bubble does not.
    // A LATER PASS OF THE SAME TURN IS NOT A DUPLICATE DELIVERY OF IT.
    //
    // This claim is idempotency for a Lex RETRY: same turn in, same response out. A triage fold
    // re-dispatches deliberately under the SAME correlation, because the next pass is meant to own
    // that correlation and update the same placeholder - so to this guard it looked identical to a
    // retry, and it replayed the placeholder instead of running the turn.
    //
    // The two never collided until now: the fold could not fire while a six-second budget gated it,
    // so the re-dispatch path had never run in production. Observed the first time it did, live:
    // "more arrived while reading; folding into one answer" at 19:53:01, then "duplicate
    // fulfillment: replaying the same placeholder" 79ms later, and the queue never drained. The
    // handover could not rescue it either, because the triage claim is held across the drain and it
    // correctly stood down for a reader that was never going to run.
    //
    // The pass number is the discriminator and it already travels. Scoping the claim to it keeps
    // the property this guard exists for - a genuine retry of pass 2 still dedups against pass 2 -
    // while letting pass 2 be a different delivery from pass 1.
    // Parsed here rather than hoisting the declaration 350 lines up: it is a pure read of one
    // request attribute, and the guard below needs it long before the turn context is assembled.
    const attemptSuffix = deliveryAttemptSuffix(event.requestAttributes);
    // ── AND THE AMENDMENT FOLD, WHICH IS THE OTHER RE-ENTRY ON ONE CORRELATION ────────────────────
    //
    // The paragraph above is this defect, one re-dispatch path along, and it happened again exactly
    // as described.
    //
    // When a reading judges that something arriving mid-turn AMENDS the work, the processor
    // re-dispatches the turn to run again with the correction folded in - deliberately on the SAME
    // correlation id, because the placeholder and the lock have to carry over to the answer that
    // replaces them. This guard then read the second arrival as a redelivery of the first, replayed
    // the placeholder and returned without dispatching anything.
    //
    // Traced live: `bd3444ecd844c285` folded at 14:33:24.374, reached the router 40ms later, and
    // logged "duplicate fulfillment: replaying the same placeholder" at 14:33:26.038. That
    // correlation id never appears again in any log. The person was left watching "One moment..."
    // for the rest of the conversation, the lock stayed held until the staleness takeover, and the
    // amendment itself was gone - `clearAmendments` runs the moment the fold is dispatched, on the
    // reasoning that losing it to a failed invoke is the worse outcome. The invoke had succeeded.
    //
    // THE FOLD NUMBER IS THE DISCRIMINATOR AND IT ALREADY TRAVELS, as `AE.turn.amendedFold`. Scoping
    // the claim to it keeps exactly what this guard is for - a genuine retry of fold 1 still dedups
    // against fold 1 - while letting fold 1 be a different delivery from the turn it amends.
    const fulfilKey = `fulfil-${correlationId}${attemptSuffix}`;
    if (!(await claimCorrelation(fulfilKey))) {
      // IDEMPOTENT, NOT SILENT. Return the SAME placeholder the winning fulfillment returned, carrying
      // the SAME `<!--corr:{id}-->` marker, and do no work: the winner already dispatched the
      // processor, opened any task, and spent the abuse gate.
      //
      // WHY NOT AN EMPTY ENVELOPE, WHICH THIS USED TO RETURN. Because the LOSER's response is often the
      // one the user actually sees. Amazon Chime SDK materializes ONE message per turn, from the LAST
      // fulfillment response, so silencing the second attempt silences the only response that reaches
      // the channel. Traced live 2026-08-06 on an ordinary turn: fulfillment A resolved
      // `PLACEHOLDER_UPDATE` in 3055ms, claimed the correlation and dispatched the processor; its
      // response was discarded; fulfillment B arrived 3.5s later, lost the claim, and returned the
      // empty envelope - which became the channel's ONLY bot message. The processor then polled 22s
      // for A's placeholder, logged `No placeholder for correlationId`, and the user's question went
      // unanswered. The dedup had its assumption backwards: it silenced the winner.
      //
      // Returning the same placeholder makes the two attempts interchangeable, which is what
      // idempotency means here - same turn in, same response out. Whichever one materializes carries
      // the marker, so the single dispatched processor finds it and updates it in place.
      //
      // SAFE IF BOTH EVER MATERIALIZE. Bot messages created from a Lex return DO pass through the
      // channel flow (verified 2026-08-06: the flow was invoked for the exact MessageId of a
      // Lex-created bot message), so the flow's duplicate-placeholder guard claims the correlation
      // against the first MessageId and DENIES a second placeholder carrying the same marker. Two
      // "One moment..." bubbles therefore cannot both land.
      //
      // The copy may differ from the winner's when the winner used a task-specific placeholder. That
      // is immaterial: only one message survives, and the MARKER - not the wording - is what the
      // processor resolves on.
      // UNLESS THE WINNER WAS GATE-BLOCKED. The claim above runs BEFORE the abuse gate (so a
      // duplicate cannot double-meter the user), which means a winner can take the claim and then be
      // refused - it dispatched nothing and returned the block notice, not a placeholder. Replaying
      // the placeholder here would post a waiting bubble no worker will ever update, and Chime
      // materializing the LAST response would discard the notice the person should see. A gate
      // block is fast and never hits the Lex retry timeout, so the winner's notice DID materialize;
      // the correct duplicate response is the empty envelope, which materializes nothing over it.
      if (await hasCorrelationClaim(`fulfil-blocked-${correlationId}${attemptSuffix}`)) {
        console.log('[Router] duplicate of a gate-blocked fulfillment: staying silent so the notice stands', { correlationId });
        return formatLexSilentResponse(event);
      }
      console.log('[Router] duplicate fulfillment: replaying the same placeholder', { correlationId });
      return formatLexResponse(event, [{
        contentType: 'PlainText',
        content: placeholderContent(`${getTaskPlaceholder(DeliveryOption.PLACEHOLDER_UPDATE, undefined, undefined, { words: await turnWords() })} <!--corr:${correlationId}-->`),
      }]);
    }

    // ── ONE TURN AT A TIME (ADR-033) ────────────────────────────────────────────────────────────
    //
    // HERE, AND NOT IN THE CHANNEL FLOW, which is where the ADR first placed it. The flow sees every
    // message, but seeing a message is not knowing a turn will run: in a group channel an unmentioned
    // message reaches the flow and produces no turn at all, so claiming there would lock conversations
    // on messages nobody was going to answer. This point is past the dedup and past the addressing
    // rules, so a turn that gets here is one this assistant is committed to answering.
    //
    // KEYED ON THE RESPONDER, not the conversation: two people mentioning two different assistants
    // should both get answers. A duel is the deliberate exception: it occupies the whole conversation,
    // its own channel-scoped guard says so, and its sides pass this point without claiming.
    //
    // INERT UNTIL SWITCHED ON. `claimTurn` returns `claimed: true` when the feature is off or its
    // table is unset, so this whole block is a no-op on a deployment that has not enabled it.
    const responderId = principalIdFromArn(botArn);
    // A TRIAGE TURN DOES NOT CLAIM, because it is not answering.
    //
    // It reads the queue and posts a proposal while the turn it is triaging behind is still
    // running and still holds the lock - correctly. Claiming here would queue triage behind the
    // very turn it exists to describe, and the proposal would arrive only once that turn ended,
    // which is the retrospective behavior moving triage to arrival was meant to remove.
    // Read here rather than reusing the parse below, which happens after this point. A cheap guard on
    // an attribute the dispatcher set: absent means an ordinary turn, which is every turn but these.
    const isTriageTurn = !!parseTriageTurnContext(event.requestAttributes?.[BYPASS_TRIAGE_ATTR]);
    // NOR DOES THE JUDGED HALF OF A STOP, and for the same reason read from the other side: it is
    // asking about the turn that is still running, so claiming here would hold the question until
    // that turn ended - which is exactly the retrospective behavior a stop exists to escape.
    const isStopEvaluationTurn = !!parseStopEvaluationContext(
      event.requestAttributes?.[BYPASS_STOP_EVAL_ATTR],
    );
    // NOR A JOIN RECAP. It answers nobody's message, so it holds no place in the conversation's queue,
    // and queueing it behind a running turn would put its request in the queue as if the new member had
    // typed it.
    const isJoinRecapTurn = isJoinRecap(event);
    // NOR A SIDE OF A DUEL (ADR-033: `/battle` locks the conversation, through the battle pointer). The
    // flow has already decided this duel may run, and the side's answer is the comparison: it runs now,
    // whatever this assistant's previous turn is still finishing, and it never waits in the queue a
    // person's message waits in.
    const isDuelSideTurn = !!bypassBattleContext(event);
    const turnClaim = isTriageTurn || isStopEvaluationTurn || isJoinRecapTurn || isDuelSideTurn
      ? { claimed: true }
      : await claimTurn({
        channelArn,
        responderId,
        correlationId,
        // So a drain waiting on THIS person does not queue the very message it is waiting for.
        ...(personId ? { senderId: personId } : {}),
      });
    // ── AND WHAT THIS TURN IS ANSWERING, FOR WHOEVER READS THE QUEUE BEHIND IT ──────────────────
    //
    // A drain asks, per queued message, whether it AMENDS the work already running - and was told
    // that work was "the work already in progress", the same literal phrase for every turn. So the
    // model judged whether "actually, keep it to one page" amends something it had no description
    // of, and corrections were classified as new work: the amendment became a second item, answered
    // after the thing it was meant to change.
    //
    // RECORDED BY THE PROCESSOR, NOT HERE. Resolving the id costs a Chime `ListChannelMessages` on
    // every claiming turn, and this point is in front of the first frame: the whole read and the
    // DynamoDB write behind it were inside TTFF. Nothing on the return depends on either, and
    // `rememberHolderMessage` says the same from its own side - written AFTER the claim, never as
    // part of it, because a drain does not read it until a queue has formed.
    //
    // THE WINDOW THIS OPENS, STATED. The record now lands a hand-off plus a channel read after the
    // claim rather than before the return - a few hundred milliseconds. A message that arrives inside
    // that window and is triaged on arrival reads the state before the id is there, and describes the
    // work in flight bare ("something is running") instead of naming the message. That is the same
    // degradation `inFlightDescription` already produces for an unresolvable id, on a far smaller
    // population than the every-turn TTFF cost it replaces.
    //
    // WHAT TRAVELS IS THE DECISION, NOT THE WORK: this turn claimed, so it owes the record. The id
    // rides with it only when this turn already has one - a bypass declares it, a task-shaped turn
    // resolves it anyway - and otherwise the processor resolves it from the same shared matcher.
    //
    // GATED ON THE QUEUE FLAG, which `claimTurn` is not: it returns `claimed: true` when the feature
    // is off, so an ungated hand-off would have a queue-off deployment pay a channel read for a write
    // that then no-ops on its own flag check.
    // NOT ON A TRIAGE OR STOP-EVALUATION TURN, which did not claim - they were handed `claimed: true`
    // above precisely so they do NOT queue behind the turn they are describing. Their write would fail
    // the holder condition anyway, after the processor had already paid a channel read for it.
    const owesHolderRecord = turnQueueEnabled() && turnClaim.claimed
      && !isTriageTurn && !isStopEvaluationTurn && !isJoinRecapTurn && !isDuelSideTurn
      && !!channelArn && !!responderId;
    /** The hand-off fields for that record. Empty on a turn that owes nothing. */
    const holderRecordFields = (): Record<string, unknown> => (owesHolderRecord
      ? {
        rememberHolder: true,
        ...(knownInboundMessageId ? { userMessageId: knownInboundMessageId } : {}),
      }
      : {});
    // ── WHO HOLDS IT, AND WHETHER THE WORK EVER LEFT ─────────────────────────────────────
    //
    // The lock is released by the turn that RUNS, in the processor's `finally`. Every path that
    // claims here and then returns without dispatching leaves it held: the abuse gate serving a
    // rate-limit notice, a missing processor ARN, and - worst - the catch at the bottom, which
    // covers any error at all. The failure destination needs an invocation to have failed and
    // there was none, so the only other recovery is the staleness takeover in `claimTurn`, which
    // fires only when a later message arrives after the holder has gone `STALE_AFTER_MS` (default
    // five minutes) without progress, and which counts as a `LockTakeover`.
    //
    // It went unnoticed because it used to be repaired by accident: the old takeover judged any
    // holder dead the moment its placeholder existed, so a stranded lock was displaced by the
    // next message. Removing that (it was displacing LIVE turns, which is why the queue never
    // worked) took the accident away with it, and left this.
    //
    // Concretely, without this release: one rate-limited message and every later message in that
    // conversation queues behind a holder that will never drain, until one arrives after the
    // staleness bound and takes the lock over. The record has no TTL.
    if (!isTriageTurn && !isStopEvaluationTurn && !isDuelSideTurn && turnClaim.claimed) {
      lockToRelease = { channelArn, responderId, correlationId };
    }
    // ADR-033 ADMISSION IS OVER: the claim was attempted, and a turn that took it knows whether it
    // owes the queue a description of what it is answering. Marked whichever way the claim went, so a
    // REFUSED claim - the turn that queues - still says what deciding that cost. The DynamoDB round
    // trips this step covers are the ones the turn queue added to the pre-placeholder path, and they
    // had no timing at all before this.
    markRouterStep('turn_claimed');
    if (!turnClaim.claimed) {
      // The conversation is answering something else. The person's message WAITS rather than starting
      // a second turn - and they are told, because a deferred message that says nothing is
      // indistinguishable from a broken assistant.
      // THE CHIME MESSAGE ID, not this turn's correlation.
      //
      // `declaredMessageId` is only set on the bypass path, so an ordinary turn queued its own
      // CORRELATION id, and nothing downstream can use that. The queue deliberately holds ids and
      // reads the content at DRAIN time by message id, and the turn-state API resolves each queued
      // id through Amazon Chime SDK as the caller to decide what that person may see. Both then look
      // up a message that does not exist: the drain has nothing to read, so the queued message is
      // never answered, and `visibleQueued` drops every entry it cannot resolve, silently, so the
      // record holds the waiting message while every client asking is told the queue is empty.
      //
      // It cannot be passed through Lex. Measured live and recorded in live-drift-flow: the request
      // attributes are exactly `CHIME.channel.arn`, `CHIME.sender.arn` and
      // `x-amz-lex:channels:platform`. So it is read back from the channel and matched on the exact
      // text being handled, which is what drift already does for the same reason - one way to answer
      // "which message was this", not two.
      //
      // THE SAME LOOKUP THE ANSWERING BRANCH USES, not a second one. It used to be paid only here, on
      // the branch that had already decided to make somebody wait; it is now started once per turn
      // above, because the answering branch needs the addressing the same read returns. The two
      // branches are exclusive, so no turn pays for it twice.
      const queuedMessageId = declaredMessageId
        || (await inboundMessage()).messageId
        // Last resort. Queued under an id nothing can resolve still beats losing the message, and
        // the notice still tells the person something is waiting.
        || correlationId;
      // THE TURN HOLDING THE CONVERSATION IS THIS SAME MESSAGE'S, entered through the channel flow: the message is already
      // being answered, so this entry says nothing and queues nothing. The holder's id is the one the platform derives from
      // the message id (`mentionCorrelationId`), so the comparison is exact. One message has one entry, so reaching this
      // is a second entry for it: logged at warn under `[duplicate-entry]`, which is what makes it visible and countable.
      if (queuedMessageId && turnClaim.heldBy === mentionCorrelationId(queuedMessageId)) {
        console.warn('[Router] [duplicate-entry] a second entry for the turn in progress stands down', { correlationId, heldBy: turnClaim.heldBy });
        return formatLexSilentResponse(event);
      }
      // WITH THE INTENT IT WAS CLASSIFIED AS, which is what the message is attributed to wherever it is completed: the
      // task a reading opens for it, or the answer it is folded into (ADR-064 decision B).
      const queued = await enqueueMessage({ channelArn, responderId, messageId: queuedMessageId, intent: classification.intent });
      console.log('[Router] a turn is already running here; queueing', {
        correlationId, heldBy: turnClaim.heldBy, depth: queued.depth, overflowed: queued.overflowed,
      });

      // ── A QUEUE THAT DID NOT HAPPEN IS SAID OUT LOUD (code review, 2026-09-04) ────────────────
      //
      // Everything below this point assumes the message is in `queued`: the notice tells the person
      // it is waiting, the drain task is opened to read it, and this branch then returns silently.
      // When the write failed, none of that is true - no drain will ever read the message, because
      // it is not there - and the person had been told the opposite.
      //
      // So the branch stops here and ANSWERS instead. Asking them to send it again is a poor outcome
      // and it is an honest one; the alternative is a message that waits for something that will
      // never come, which is the failure the whole queue exists to prevent.
      if (queued.failed) {
        // The deployment's own words where it has them (tenet D11). Resolved here rather than at the
        // top of the branch because this path is the rare one, and the ordinary queueing path already
        // resolves the same copy a few lines below.
        const failedWords = await turnWords();
        console.error('[Router] the message could not be queued; telling the person rather than going quiet', {
          correlationId, channelArn, messageId: queuedMessageId,
        });
        return formatLexResponse(
          event,
          [{
            contentType: 'PlainText',
            content: templateLine('queue-write-failed', failedWords),
          }],
        );
      }
      // ── THE DRAIN IS A TASK, AND THIS IS WHERE IT OPENS (ADR-033) ──────────
      //
      // There is a queue now, so something has to read it, and that reading is WORK. One drain per
      // QUEUE and not per pass: this path runs for every message that queues, and the claim inside
      // makes a burst open one. Both ends of its life are in `queue-drain-task.ts`, together,
      // because the end is the half that gets forgotten - and was.
      //
      // THE MESSAGE IS REFERENCED BY ID, never copied. Its content is resolved as the caller when
      // somebody reads it, which is what keeps a targeted request invisible to a person who may
      // not see it - the same rule the queue itself follows.
      await openDrainTask({
        event,
        channelArn,
        responderId,
        ...(correlationId ? { correlationId } : {}),
        ...(queuedMessageId ? { queuedMessageId } : {}),
        // The intent of the message that opened the drain (ADR-064 decision B).
        openingIntent: classification.intent,
      });
      // ONE NOTICE, UPDATED IN PLACE. Posting a fresh reply for every queued message reproduces the
      // exact doubling this design exists to prevent: three messages while the assistant is busy
      // would draw three near-identical "still working on it" lines, and the conversation ends up
      // noisier than if nothing had been said.
      //
      // It cannot ride the Lex reply, because updating a message needs its id and a reply returned
      // through Lex is materialized by the channel flow - this handler never learns which message it
      // became. So the assistant posts it directly, the same way a bypass turn already speaks its own
      // acknowledgment, and the id that comes back is what makes the next send an update.
      // THIS ASSISTANT'S OWN WORDING, when the deployment configured any. Resolution is cached per
      // container, so the fast path pays it once rather than per queued message - which is what makes
      // configuration affordable here where a model call is not.
      const queueCopy = (await turnWords()).copy;
      // ONE TURN POSTS, THE REST UPDATE OR STAY QUIET.
      //
      // `enqueueMessage` hands back the notice id atomically, so a message queueing after a
      // notice exists updates it. Messages arriving TOGETHER all queue before any of them has
      // posted: each saw no notice, each posted its own, and one burst of three drew three
      // near-identical notices - measured, and the exact doubling this design exists to prevent.
      //
      // So the notice is claimed before anything is posted. The turn that wins posts and records
      // the real id. A turn that loses says nothing through the notice: its message is queued and
      // the winner's notice already tells the room that something is waiting. Silence from the
      // loser is recoverable - the next queued send updates the notice with the true depth - and
      // a second notice in the room is not.
      const mayPost = queued.noticeId ? true : await claimNotice({
        channelArn, responderId, correlationId,
      });
      // WHO POSTS, AND WHY. A burst that draws several notices and a burst that draws one look
      // identical from outside the handler: both end with messages in the channel. This says which
      // decision each turn took, so a duplicate names its own cause instead of needing a guess.
      console.log('[Router] queue notice decision', {
        correlationId,
        depth: queued.depth,
        existingNoticeId: queued.noticeId ?? null,
        mayPost,
      });
      // A THROW IS NOT A REFUSAL, and both used to arrive as the same `null`. Named here so the
      // claim is released either way and the cause is still in the log (invariant E).
      // ── THE NOTICE GOES INTO THE RUNNING ANSWER'S PLACEHOLDER ──────────────
      //
      // That placeholder sits right after the message being answered, which is where the person looks
      // for what is happening. The answer itself then posts at the end, after the follow-ups it
      // addresses. Resolved only for the first notice: once one exists, every later send updates it.
      const holderPlaceholder = mayPost && !queued.noticeId
        ? await findHolderPlaceholder({ channelArn, botArn, holderCorrelationId: turnClaim.heldBy })
        : undefined;
      const noticeId = mayPost
        ? await showQueueNotice({
          channelArn,
          botArn,
          responderId,
          depth: queued.depth,
          overflowed: queued.overflowed,
          ...(queued.noticeId ? { existingNoticeId: queued.noticeId } : {}),
          ...(holderPlaceholder ? { placeholderId: holderPlaceholder } : {}),
          // WHICH MESSAGE THIS ACKNOWLEDGES, so the acknowledgement is measurable. Every queued send
          // updates the same notice, so without naming the message the post is answering, all of them
          // collapse into one instant and only the first could ever have a time to first feedback.
          ...(queuedMessageId ? { acknowledges: queuedMessageId } : {}),
          ...(queueCopy ? { copy: queueCopy } : {}),
        }).catch((err) => {
          console.error('[Router] the queue notice threw while posting', {
            correlationId, message: (err as Error)?.message,
          });
          return null;
        })
        : null;

      // RELEASE THE CLAIM IF NOTHING WAS POSTED. Only when this turn is the one that claimed it:
      // `mayPost` is also true when a notice already existed, and that id belongs to another turn.
      // Leaving the marker behind is what turned one failed post into a conversation that answered
      // nobody ever again.
      if (mayPost && !noticeId && !queued.noticeId) {
        await releaseNoticeClaim({ channelArn, responderId, correlationId })
          .catch(() => { /* the next queued send corrects whatever is really there */ });
      }
      // A LOSER STILL HAS TO BE COUNTED.
      //
      // It must not post - that is the duplicate this claim exists to stop - but the notice the
      // winner posted says the depth the winner saw, which for a burst is 1 while three wait. A
      // notice that undercounts is its own defect: it tells the person less is waiting than is.
      //
      // So the loser waits briefly for the winner's real id and updates the depth. The depth comes
      // from the RECORD rather than from this turn, so two losers updating at once write the same
      // number instead of racing 2 against 3, and the answer is whatever is actually queued.
      if (!mayPost) {
        const deadline = Date.now() + 3_000;
        for (;;) {
          const seen = await readTurnState({ channelArn, responderId }).catch(() => null);
          if (seen?.noticeId) {
            await showQueueNotice({
              channelArn,
              botArn,
              responderId,
              depth: seen.queued.length || queued.depth,
              overflowed: queued.overflowed,
              existingNoticeId: seen.noticeId,
              // The same message as the post above: this branch is the retry that finally found the
              // notice to update, not a different acknowledgement.
              ...(queuedMessageId ? { acknowledges: queuedMessageId } : {}),
              ...(queueCopy ? { copy: queueCopy } : {}),
            }).catch(() => null);
            break;
          }
          // Bounded, because this is on the path of somebody who is already waiting. Giving up
          // costs an undercounted notice that the next queued send corrects; blocking costs the
          // person their turn.
          if (Date.now() > deadline) break;
          await new Promise((r) => setTimeout(r, 250));
        }
        return formatLexSilentResponse(event);
      }
      // POSTED IT OURSELVES ⇒ say nothing through Lex, or the person gets the notice twice.
      if (noticeId) return formatLexSilentResponse(event);

      // IT FAILED ⇒ hand the notice back to Lex rather than going quiet. Two notices is untidy; none
      // is indistinguishable from a broken assistant, which is what tenet 4 exists to prevent.
      return formatLexResponse(event, [{
        contentType: 'PlainText',
        content: noticeText({
          depth: queued.depth,
          overflowed: queued.overflowed,
          ...(queueCopy ? { copy: queueCopy } : {}),
        }),
      }]);
    }

    // Per-user rate limit (SPEC-ABUSE-CONTROLS): enforce the ADDRESSED ASSISTANT's hourly limit
    // before any budget spend or dispatch. Over limit -> short "try again in N min" reply, no Bedrock.
    // The limit is `rateLimitPerHour` on the turn's assistant profile (deployment config), so a turn to
    // `ops-premium` is held to its 120 and a turn to `advisor` to its own; 0/undefined disables it. The
    // COUNTER is the person's (`ratelimit#<person id>#<hour>`), shared across the assistants they talk
    // to, and the limit is that of the assistant answering this turn.
    // Shared gate (SPEC-ABUSE-CONTROLS): the rate-limit-then-budget order + reject-message selection
    // live in lib/abuse-controls (evaluateAbuseGate), so the router and the channel-flow battle path
    // enforce them identically. Over limit/budget -> serve the notice and do NOT dispatch (no Bedrock
    // cost). isExemptAdmin forwards the opt-in per-user exemption (never the global budget).
    //
    // A BATTLE TURN IS NOT METERED HERE, BY DESIGN (DESIGN-BATTLE). One `/battle` is ONE user action that becomes TWO turns. The
    // channel flow gates the duel as a whole before it fans out, so metering again per side would
    // charge a duel three times over - and worse, a rejection could land BETWEEN the sides, leaving
    // one answer with nothing to compare it against. A rejected arm is indistinguishable in the
    // results from an arm that answered badly, so that is measurement bias in an experiment, not a UX
    // wrinkle. Gating once, upstream, is what makes a duel refuse or run as a whole.
    //
    // This is the one battle-shaped branch in the handler. It is not a license for others: what is
    // special here is that the caller already authorized BOTH turns, which is true of nothing else.
    // Only a DECLARED battle context skips the gate (see meteredUpstream above): a resumed side's
    // synthesized context is a real, un-gated user turn and pays like one.
    if (battleCtx && meteredUpstream) {
      console.log('[Router] battle turn: metered once by the flow for the whole duel, not per side', {
        battleId: battleCtx.battleId,
        round: battleCtx.round,
      });
    } else {
      // A JOIN RECAP IS METERED AGAINST NOBODY'S ALLOWANCE. The person on it is the one
      // who was just added, and they asked for nothing, so neither their hourly rate limit nor their per-user
      // budget is spent on it. It still calls a model, so the deployment's global budget counts it and can
      // refuse it (`machineWritten` in `evaluateAbuseGate`).
      const recapTurn = isJoinRecap(event);
      const gate = await evaluateAbuseGate({
        personId,
        rateLimit: turnProfile.rateLimitPerHour ?? 0,
        isAdmin: isExemptAdmin,
        ...(recapTurn && { machineWritten: true }),
      });
      if (!gate.allowed && recapTurn) {
        // The new member asked nothing, so a budget line addressed to them would answer a question they never
        // put. The recap is skipped, and says so in the log.
        console.warn('[Router] the global budget refused a join recap; no recap is posted', { effectiveClassification, correlationId });
        return formatLexSilentResponse(event as LexEvent);
      }
      if (!gate.allowed) {
        // THE REFUSAL IN THIS ASSISTANT'S OWN WORDS (`rateLimited`, `budgetExhausted`). The copy is read
        // only once the gate has refused, so the allowed path pays nothing for it; an unreadable profile
        // keeps the line the gate composed.
        const refusalVersion = await resolveActiveProfile(turnProfile.name, { ssm: ssmClient, ssmRoot: SSM_ROOT }).catch(() => undefined);
        gate.message = noticeLine(undefined, gate.notice.kind, gate.notice.vars, undefined,
          await noticeSelection(gate.notice.kind, turnProfile.name, refusalVersion));
        console.warn(`[Router] ${gate.reason} gate blocked dispatch; serving notice`, { effectiveClassification, personId: personId.slice(0, 8) });
        // Mark the block beside the fulfillment claim, so a duplicate delivery of this same turn
        // knows the winner dispatched NOTHING and stays silent instead of replaying a placeholder
        // no worker will ever update. Best-effort: an unwritten marker degrades to the old replay.
        // Scoped to the pass, like the claim it mirrors: a block on pass 2 must not silence pass 3.
        await claimCorrelation(`fulfil-blocked-${correlationId}${attemptSuffix}`).catch(() => true);
        return formatLexResponse(event, [{ contentType: 'PlainText', content: gate.message }]);
      }
    }

    // Domain grounding: forward the domain context
    // stamped into channel Metadata so the async processor renders it into the system prompt.
    // Force-refresh so an edited plan (re-stamped each session by the host) is never served
    // stale from a warm container's metadata cache. Absent for non-plan AE channels ⇒ the
    // fields stay undefined and the processor's formatDomainContextForPrompt is a no-op.
    // Host grounding: member-readable routing bits + roster from channel Metadata, and the PRIVATE
    // grounding (domain context / participant profile / ...) from the server-only Channel Context
    // store. assembleHostGrounding enforces the P1 split (private fields never read from Metadata).
    let domainGrounding: Record<string, unknown> = {};
    // The context id (= the conversation's contextId, stamped by create-conversation) anchors a
    // place_item task to its plan. Undefined for non-plan AE channels.
    let contextId: string | undefined;
    if (channelArn) {
      const contextMeta = await resolveChannelMetadata(channelArn, botArn, true);
      // WHO is in the conversation comes from Chime membership, resolved live, with names from the
      // IdP — never from a roster written at creation time, which drifts the moment anyone joins or
      // leaves and then grounds the prompt on people who are not here.
      const grounding = await assembleHostGrounding(channelArn, contextMeta, {
        listHumanMemberSubs: async () =>
          (await getHumanMemberArns(channelArn, botArn)).map((a) => personIdFromArn(a) || '').filter(Boolean),
        resolveName: (memberId) => resolveMemberName(userArnFor(appInstanceArnOf(channelArn) || '', memberId)),
      });
      domainGrounding = grounding.domainGrounding;
      contextId = grounding.contextId;
    }

    // P3 (D2): per-intent response shaping (maxTokens/verbosity) from the pack — forwarded in the
    // event so the processor can size the answer per intent (e.g. tight logistics, longer research).
    // Empty ⇒ omitted ⇒ the processor uses its default budget.
    // Shaped by the pack the turn was CLASSIFIED against. Reading the deployment pack here while the
    // label came from the profile's would size the answer by a different taxonomy's numbers - and
    // silently, since a key the deployment pack does not carry returns `{}` and looks like "this intent
    // sets no override" rather than "this intent is not in the pack I just asked".
    // (Undefined falls to the parameter default, which is the deployment pack — the previous behavior.)
    const responseSettings = responseSettingsForIntent(classification.intent, profileIntentPack);
    const hasResponseSettings = Object.keys(responseSettings).length > 0;

    // P4 config attribution: the handler holds the intent pack, so it forwards the pack's version
    // (short hash of the raw pack JSON — which already includes per-intent response settings — or
    // 'default'). The processor combines it with the persona it resolves into the turn's `configId`.
    //
    // THE EFFECTIVE PACK, not the deployment one. This is the taxonomy that actually produced
    // `classification.intent` a few hundred lines above, and attribution that names a different one is
    // worse than none: it reports every turn as classified by a taxonomy that had no part in it, and it
    // does so most wrongly exactly when a profile carries its OWN pack, which is the case worth
    // measuring. A version with no pack still hashes the deployment raw, unchanged.
    //
    // The profile branch hashes the canonical `JSON.stringify` of the stored pack rather than a raw
    // string, because there is no raw string to hash - the pack arrives parsed off the version. So a
    // deployment whose seed now carries its own pack re-keys its `intentPackVersion` once, at the
    // migration, to the id its actual taxonomy earns. Same one-time re-key as `copy` on the configId.
    const intentPackVersion = profileIntentPack
      ? componentVersion(JSON.stringify(profileIntentPack))
      : componentVersion(activeIntentPackRaw());

    // First-turn greeting (A3): resolve the sender's display name (the directory, cached) and forward it
    // so the async processor greets the user by name on their FIRST turn — where the identity is settled,
    // unlike the racy channel-creation WelcomeIntent. An unresolvable sender falls back to 'there', which
    // the processor treats as "no name".
    const senderDisplayName = await resolveUserName(event.requestAttributes?.['CHIME.sender.arn'] || '');

    // THE WORKER'S BATTLE PAYLOAD, DEFINED ONCE (ADR-026).
    //
    // Both dispatch branches need it, and only one of them had it. `TASK_MULTI_STEP` omitted
    // `battleContext` entirely, so a task-shaped duel never entered the worker's battle path at all: no
    // `markBotCompleted`, no `round1Reply` captured, no `<!--battle:-->` marker on the placeholder. The
    // orchestrator then reported "didn't finish in time" for BOTH sides and closed the duel. It also
    // dropped `variantProfile`, so a `profileRef` variant silently served the profile's ACTIVE version -
    // the same defect class as the worker's second profile resolution, in a second place.
    //
    // A second copy of a payload is where that hides, because the duel still answers either way. One
    // definition, two consumers, so they cannot drift apart again.
    const workerBattleFields = battleCtx && battleSide
      ? {
          battleContext: {
            battleId: battleCtx.battleId,
            round: battleCtx.round,
            totalRounds: battleCtx.totalRounds,
            selfBotArn: battleCtx.selfBotArn,
            rivalBotArn: battleCtx.rivalBotArn,
            ...(battleCtx.rivalReply !== undefined && { rivalReply: battleCtx.rivalReply }),
            ...(battleCtx.rivalReplyMsgId && { rivalReplyMsgId: battleCtx.rivalReplyMsgId }),
            ...(battleCtx.rivalDidNotFinish && { rivalDidNotFinish: true }),
            ...(battleCtx.clearWaitingMarkerMessageId && {
              clearWaitingMarkerMessageId: battleCtx.clearWaitingMarkerMessageId,
            }),
            ...(battleCtx.originatingMessageId && { originatingMessageId: battleCtx.originatingMessageId }),
            ...(battleCtx.imageAttachment && { imageAttachment: battleCtx.imageAttachment }),
            // NOTHING ABOUT THIS SIDE'S BEHAVIOR RIDES HERE (§3.7): the side serves its pinned version, which
            // travels as `variantProfile` like any version a turn serves. What rides are the two NAMES,
            // each side's profile name as `battleSideNames` settles them: the rival's for the prompt, and this
            // side's for its scorecard marker. When both versions read the live name, the challenger's carries
            // its `battleAltName` marker, so the two scorecard columns differ.
            ...(battleSide.rivalName && { rivalName: battleSide.rivalName }),
            ...(battleSide.selfVariant?.displayName && { selfName: battleSide.selfVariant.displayName }),
            // The room's own assistant names a conversation a duel opens; the alt never does.
            ...(battleCtx.round === 1 && !altBotArns.has(battleCtx.selfBotArn) && { namesConversation: true }),
          },
        }
      : {};

    // The declared cause instant, parsed once. A finite-number guard rather than a bare Number():
    // an absent or malformed attribute must yield an ABSENT instant, because a NaN forwarded here
    // reaches a latency column and every comparison against it is silently false.
    const rawTriggerAt = event.requestAttributes?.[BYPASS_TRIGGER_AT_ATTR];
    const parsedTriggerAt = rawTriggerAt ? Number(rawTriggerAt) : NaN;
    const triggerAtFromBypass = Number.isFinite(parsedTriggerAt) ? parsedTriggerAt : undefined;

    // What a triage turn is reading, and for whom. Guarded whole: a malformed value yields NO triage
    // context, so the turn behaves as an ordinary one rather than as a triage turn whose reply can
    // never be matched against anything - or one that knows the messages but not who may see them.
    const triage = parseTriageTurnContext(event.requestAttributes?.[BYPASS_TRIAGE_ATTR]);

    // The queued messages this turn's answer addresses, declared by the fold that rolled them in.
    // Split, trimmed and re-checked against the declarable pattern: an attribute is a string a hop
    // may truncate, and a half-written id names nothing while looking exactly like a value.
    const foldedMessageIds = String(event.requestAttributes?.[BYPASS_FOLDED_IDS_ATTR] || '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id && isDeclarableValue(id));
    // What each of them was classified as when it queued (ADR-064 decision B), kept only for a declared folded id.
    const foldedIntents = Object.fromEntries(Object.entries(decodeFoldedIntents(event.requestAttributes?.[BYPASS_FOLDED_INTENTS_ATTR]))
      .filter(([id]) => foldedMessageIds.includes(id)));

    // ── THE READING CONTRACT NAMES ONLY WHAT THE PROMPT SHOWED ─────────────────────────────────
    //
    // A fold used to happen HERE: the router re-read the queue and appended anything that had landed
    // since dispatch to `triage.ids`. It was reverted because it silently destroyed every reading it
    // touched, and it is recorded rather than deleted so it is not reintroduced.
    //
    // `triage.ids` is not a list of messages. It is the CONTRACT: `triageContractDirective` demands
    // one `TRIAGE:` line per id, and `parseTriageProposal` refuses the reply whole unless it gets
    // exactly that many. The message CONTENT lives in the turn's user message, which
    // `buildTriagePrompt` rendered at dispatch and which nothing here can rebuild - this handler has
    // no in-flight label to put back into it.
    //
    // So appending an id here asked the model to classify a message it had never been shown. It
    // answered for the ones it could see, the count did not match, and the reading was refused - which
    // costs far more than the straggler it was trying to collect: the whole judged half goes, and with
    // it the priorities, the grouping, and the offer to separate subjects, all replaced by the derived
    // floor of one task per message. The more messages arrive at once, the likelier the split, so the
    // batches this was meant to help were the ones it broke.
    //
    // Late arrivals are not lost, and they are not read one at a time either. The processor checks the
    // queue again once its reading is done and BEFORE the proposal is put to anybody, and dispatches
    // another pass over everything through `dispatchTriageTurn` - which rebuilds the prompt and the id
    // set together, from the same messages, so the two cannot disagree. That path already covers this
    // window, because it compares the live queue against the ids this turn was given.
    // Guarded the same way: malformed yields NO context, and the turn's reply is then stamped as an
    // ordinary answer - late and mislabelled, but never a question closing a turn as `final`.
    const stopEvaluation = parseStopEvaluationContext(event.requestAttributes?.[BYPASS_STOP_EVAL_ATTR]);

    // ── WHO NAMES THE ROOM, WHEN THIS TURN'S ASSISTANT CANNOT (`conversation-name.ts`) ─────────────────────────────
    //
    // Only the room's primary moderates the room, so a turn answered by any other assistant (a duel's alt, a member
    // assistant addressed by name) names nothing, and the primary is asked to name it from this message instead, on its
    // own session, once per room. Not asked of a triage reading or a stop evaluation, whose message is the platform's
    // prompt rather than the person's, nor where this turn's assistant is the primary it resolved.
    //
    // READ AS CHEAPLY AS THE ROOM ALLOWS (`namingDecisionFor`): a room this container knows is named, or whose naming is in
    // hand, reads nothing; one the row records as named reads no Amazon Chime SDK; only then is the primary read.
    const naming: NamingDecision = channelArn && botArn !== resolvedRoomPrimary && !triage && !stopEvaluation
      ? await namingDecisionFor({
        channelArn, answeringBotArn: botArn, classification: STATIC_CLASSIFICATION,
        knownName: channelNameCache.get(channelArn), ...(battleCtx ? { battle: battleCtx } : {}),
      }, roomNamingMemory, {
        primaryOf: (arn) => primaryAssistantOf(arn, routerRoleChimeClient, '[Router][naming]'),
        isNamed: async (arn) => (await roomNamingOf(arn)).named,
        markNamed: (arn) => markRoomNamed(arn),
      })
      : { namer: null, ask: false };
    const roomNamingFields = naming.namer ? { namesConversation: false } : {};
    // STARTED BESIDE THE ANSWERING DISPATCH, never after it, so asking adds nothing to the turn's own latency, and it
    // never fails the turn: every failure is a room asked about again by a later message.
    const askRoomToBeNamed = (processorArn: string): Promise<void> => {
      const namer = naming.namer;
      if (!naming.ask || !namer || !channelArn) return Promise.resolve();
      return askRoomPrimaryToName(
        { channelArn, primaryBotArn: namer, userMessage, classification: STATIC_CLASSIFICATION },
        {
          claim: claimRoomNaming,
          release: releaseRoomNaming,
          markNamed: (arn) => markRoomNamed(arn),
          currentName: async (arn) => {
            channelNameCache.delete(arn);
            await resolveChannelMetadata(arn, botArn, true);
            return channelNameCache.get(arn);
          },
          dispatch: (payload) => invokeAsync(processorArn, payload),
          leaseMs: ROOM_NAMING_LEASE_MS,
        },
        roomNamingMemory,
      ).then((asked) => {
        console.log('[Router] the primary of the room is asked to name it', { asked });
      }, (err) => {
        console.warn('[Router] the primary of the room could not be asked to name it (non-fatal)', { err: (err as Error)?.name });
      });
    };

    /** Fields every dispatch owes the worker regardless of delivery option. */
    const workerCommonFields = {
      // WHAT CAUSED THIS TURN, forwarded so the measurement can tell one cause from another.
      //
      // This attribute was declared and written and then read by NOTHING, which made its own doc
      // comment wrong: it claimed to keep rebuttals out of the TTFF average, while that exclusion was
      // actually structural (a rebuttal pairs to no user message, so it never entered the average in
      // the first place). Forwarding it is what makes the claim true rather than incidental, and it
      // is what lets a REPAIRED turn - one re-driven after a failure - be told apart from a person
      // waiting, instead of being counted as one very slow answer.
      ...(event.requestAttributes?.[BYPASS_TRIGGER_ATTR] && {
        // NORMALIZED, so a row written by a not-yet-redeployed producer is still readable: the legacy
        // 'orchestrator' maps to the interaction it was overwhelmingly used for. An unrecognized
        // value becomes absent rather than being forwarded as a kind nothing understands.
        trigger: normaliseLegacyTrigger(event.requestAttributes[BYPASS_TRIGGER_ATTR]) ?? undefined,
      }),
      // The cause instant, guarded to a finite number: a malformed attribute must produce an ABSENT
      // instant, never a NaN that would propagate into a latency column.
      ...(triggerAtFromBypass !== undefined && { triggerAtMs: triggerAtFromBypass }),
      // HOW THIS TURN ENTERED. Two values, and the router is the only component that can say: both
      // entries converge here, and `AE.entry` is set by `bypassToLexEvent` and read by nothing that
      // outlives the invocation, so the fact was available and thrown away.
      //
      // WHY TWO VALUES AND NOT THREE. The interesting third case is an Amazon Lex turn that arrived
      // TARGETED rather than standard, and the router cannot know it without a channel read: Amazon
      // Chime SDK sends Amazon Lex three request attributes and none of them is the `Target` or the
      // message id (measured over fourteen days, see `resolveOriginatingMessage`). That read sits in
      // front of the person's first frame and `test/lib/what-waits-for-the-first-frame.test.ts` exists
      // to keep it there, so buying it to record a latency dimension would make the metric change the
      // thing it measures. It is not needed either: under a deployment-wide `StandardMessages: NONE`
      // an Amazon Lex invocation IS a targeted message by construction, so the split is implied by the
      // configuration rather than stored per row.
      entry: isFlowEntry(event) ? 'flow' : 'lex',
      // HOW A RELAYED TURN'S MESSAGE ARRIVED, a dimension of the turn beside its entry (`relayedViaOf`). Absent for a typed message.
      ...(relayedViaOf(event) ? { relayedVia: relayedViaOf(event) } : {}),
      ...(relayedStepUpOf(event) ? { relayedStepUp: relayedStepUpOf(event) } : {}),
      ...(triage ? { triage } : {}),
      // FINITE OR ABSENT. A malformed attribute must not become a NaN that compares false against
      // the fold limit and lets the bound fall open.
      ...(Number.isFinite(Number(event.requestAttributes?.[BYPASS_AMENDED_FOLD_ATTR]))
        && Number(event.requestAttributes?.[BYPASS_AMENDED_FOLD_ATTR]) > 0
        ? { amendedFold: Number(event.requestAttributes?.[BYPASS_AMENDED_FOLD_ATTR]) }
        : {}),
      // THE QUEUED MESSAGES THIS ANSWER ADDRESSES, re-checked on the way back. An id that does not
      // match the declarable pattern is dropped: it could not have been written by the fold, and a
      // mangled id would attribute an answer to a message that does not exist.
      ...(foldedMessageIds.length ? { foldedMessageIds } : {}),
      ...(Object.keys(foldedIntents).length ? { foldedIntents } : {}),
      // Absent leaves the guardrail screening `userMessage`, which is what every ordinary turn wants
      // and what a turn dispatched by an older version still gets.
      // A JOIN RECAP HAS NO HUMAN HALF: its message is the platform's own request for a catch-up
      // (`joinRecapRequest`), which nobody wrote. Screening it as a person's input fired the
      // prompt-attack filter on our own instruction and answered a new member with a refusal. Empty
      // content is screened as nothing (`applyInputGuardrail`); the output guardrail still runs.
      ...(isJoinRecap(event)
        ? { userContent: '' }
        : event.requestAttributes?.[BYPASS_USER_CONTENT_ATTR]
          ? { userContent: String(event.requestAttributes[BYPASS_USER_CONTENT_ATTR]) }
          : {}),
      ...(stopEvaluation ? { stopEvaluation } : {}),
      ...(turnAttachment && { attachment: turnAttachment }),
      // SPEC-PORTABLE §6: a profileRef variant runs its whole version, so the definition rides the
      // event. Resolved once here; the worker applies it without a second read.
      ...(resolvedVariantProfile && { variantProfile: resolvedVariantProfile }),
      // ITS NUMBER, so the turn is attributed to the version it is (`variantVersion`); absent when the pin names none.
      ...(resolvedVariantProfile && resolvedVariantVersion !== undefined && { variantVersion: resolvedVariantVersion }),
      // WHAT THE VARIANT REACHES, for the routing record (not read by the worker): the vend narrows this
      // turn's session to the variant it serves rather than the assistant's own definition.
      ...((() => {
        const routedVariant = variantGrantOf({ modelKey: resolvedModelKey, imageModelKey: resolvedImageModelKey, profile: resolvedVariantProfile });
        return routedVariant ? { routedVariant } : {};
      })()),
      // A continuation answers onto the side's EXISTING waiting message rather than a new one.
      ...(event.requestAttributes?.[BYPASS_PLACEHOLDER_ATTR] && {
        placeholderMessageId: event.requestAttributes[BYPASS_PLACEHOLDER_ATTR],
      }),
      // The answer to a privately-answered chain belongs to the CHANNEL (see `resumedOwnChain`): the
      // targeted reply stays an acknowledgement, and the worker broadcasts the answer itself.
      ...(resumedOwnChain && { broadcastAnswer: true }),
      // A HANDED-OVER TURN OWES THE ANSWER AND NOTHING ELSE. The assistant that received the person's
      // message already gave them their receipt, naming this one as the assistant acting, so a second
      // receipt here would tell them the same message was picked up twice by different assistants.
      ...(handedOverFrom(event) && { suppressAcknowledgement: true }),
    };

    // Task tracking runs on EVERY classification. The router is the single Lex entry point for all
    // classifications (deployed per-classification via STATIC_CLASSIFICATION); tasks are a platform
    // capability, not a standard/premium-only one. getActiveTask/createTask are classification-agnostic, and basic
    // tracks tasks in DynamoDB too (grounds the prompt + stamps task_id + advances state);
    // richProcessor:false only omits basic's rich OUTPUT (generated docs), not its task tracking.
    // The `classification.intent` used for task-type routing came from the profile's classifier above
    // (LLM by default for every classification, basic included; the keyword path only for a
    // keyword-mode profile), so task intents (report_generation/data_extraction/…) are resolved
    // the same way at every classification. A bare block keeps taskId/taskType scoping local.
    {
      // `activeTask` was resolved above (hoisted so the drift check could consume it too).
      // The lookup is scoped to the CURRENT channel (P2.4) — resuming a task from a
      // different channel would silently fail when the async processor looks up
      // the task by (taskId, channelArn), since that table is keyed by
      // both. Cross-channel awareness is surfaced separately by the
      // async processor via getActiveTasksForUser + buildCrossChannelTasksHint
      // at prompt-build time, where it belongs.
      // AN ANSWER TO A STANDING QUESTION IS NOT THE CONTINUATION OF WHATEVER ELSE WAS OPEN.
      //
      // Same shape as the duel exception below, and for the same reason: a turn must not be
      // absorbed into a task just because one is open. When the drain asked this person something
      // and this is their reply, the reply settles THAT. Folding it into the active task put two
      // instructions on one turn - work this task, and answer the offer if this answers it - and
      // the task won: somebody answered "just split out Q3 headcount, leave the rest here" and was
      // told about the pricing page, with the offer still standing and askable again.
      //
      // Anything else waiting is not lost by this. It is queued or still open, and it is picked up
      // on the next turn, which is one turn later than it would have been and is the correct
      // trade: a person cannot answer a question twice, and an unanswered offer is asked again.
      const hasActiveTask = !!activeTask && !turnClaim.answeredTheQuestion;
      // A duel side uses the delivery option resolved for its side, never the ordinary selection.
      // `selectDeliveryOption` folds in `hasActiveTask`, which is wrong for a battle: each side gets
      // its OWN task (the maintainer decision behind `hasActiveTaskForBot`), so a duel must not be
      // absorbed into whatever task the user already had open in the channel.
      const deliveryOption = battleSide
        ? battleSide.deliveryOption
        : selectDeliveryOption(classification.intent, hasActiveTask, profileIntentPack);

      // A SINGLE-TURN INTENT'S WORKFLOW RUNS BESIDE ITS ONE-TURN ANSWER: its author decided the request
      // opens no task of its own, so the run says its sends and ends in this turn, keyed by it as a multi-step request's run
      // is, and the turn answers as it always does. A run that cannot start costs the answer nothing.

      if (deliveryOption !== DeliveryOption.TASK_MULTI_STEP && !battleSide && !hasActiveTask && channelArn
        && turnVersionForTasks?.intentWorkflows?.[classification.intent]) {
        // Started now and joined with the answer's dispatch below, so the run adds nothing in front of the answer.
        const sideVersion = turnVersionForTasks;
        // HANDED TO THE WORKFLOWS FUNCTION (DESIGN-ROUTER-DECOMPOSITION section 5), which reads the version back from its origin.
        sideRun = correlationId ? inboundTaskFields().then((fields) => handOffAsync('aeTurnIntent', {
          intent: classification.intent, channelArn, botArn, assistant: turnProfile.name,
          ...(runOriginOf(sideVersion) ? { origin: runOriginOf(sideVersion) } : {}),
          ...(event.requestAttributes?.['CHIME.sender.arn'] ? { requesterArn: event.requestAttributes['CHIME.sender.arn'] } : {}),
          correlationId,
          privateRun: isPrivateVisibility(fields.visibility),
        })).catch(() => undefined) : Promise.resolve();
      }

      // TASK_MULTI_STEP: Create or continue task
      if (deliveryOption === DeliveryOption.TASK_MULTI_STEP) {
        let isNewTaskForBattle = false;
        let taskId: string;
        let taskType: string;
        let taskState: string | undefined;
        // The OPEN edge, declared where it happens: true only on the two branches that call
        // createTask this turn. The worker carries it into the analytics record as a from-less
        // transition, which is what the turn-events projection reads as task_opened.
        let taskCreated = false;

        // CONTINUE BEFORE CREATE, FOR A DUEL SIDE TOO (ADR-026).
        //
        // The battle branch used to be tested FIRST, so a resumed side called `createBattleTask` every
        // turn and restarted its state machine from state 0 - the report it had already collected
        // requirements for began again, and the abandoned chain sat `in_progress` until TTL. The
        // owner lookup above (`getActiveTaskForOwner`, the whole reason `planBattleResume` left the
        // flow) was resolved and then ignored for the task decision.
        //
        // `activeTask` is already owner-scoped: for a duel side it is that SIDE's chain in this channel,
        // never the human's and never the rival's, so continuing it cannot absorb someone else's work.
        if (activeTask) {
          taskId = activeTask.taskId;
          taskType = activeTask.taskType;
          taskState = activeTask.taskState;
        } else if (battleCtx && battleSide?.taskType) {
          // A DUEL'S TASK IS AN ORDINARY TASK WHOSE OWNER IS AN ASSISTANT (ADR-024 D1, ADR-026).
          //
          // ONE CREATION DOOR. This used to call `createBattleTask`, a near-duplicate of `createTask`
          // that differed only in taking its channel/user explicitly, stamping `battleId`, and forcing
          // an assistant owner. Once ADR-024 made "the owner may be an assistant" first-class, the
          // second door bought nothing and cost something real: because it was a separate branch, it was
          // tested BEFORE the ordinary active-task branch, and a resumed side therefore created a fresh
          // task every turn instead of continuing its own chain.
          //
          // `battleId` is descriptive only. What keeps two sides' tasks apart is the OWNER being that
          // side, which is why one door is sufficient (ADR-024 D2).
          // THE SECOND DOOR, AND IT IS GATED UPSTREAM RATHER THAN HERE (ADR-047). A duel side opens
          // a task the same way an ordinary turn does, so an ungated door made `/battle` a
          // walk-around for a workflow the serving version deselected.
          //
          // The gate is NOT applied at this line, and that is the point. Refusing here would leave
          // the side holding a TASK_MULTI_STEP delivery with no task - the reason this was carried as
          // a gap rather than fixed in place. `resolveBattleSide` takes `workflowSelection` instead,
          // builds the gate from the SERVING VARIANT's own selection where it has one, and plans a
          // generated reply with NO task type, so an ungated type never reaches this branch: reaching
          // it at all means the selection already allowed it.
          const battleTask = await createTask(event, deliveryOption, battleSide.taskType, correlationId, {
            owner: { id: principalIdFromArn(botArn), type: 'assistant' as const },
            battleId: battleCtx.battleId,
            // SAID OUT LOUD, BECAUSE ABSENT MEANS PRIVATE (review, 2026-09-17). `readTaskVisibility`
            // reads a missing value as `private` - every writer that means a task to be shared records
            // `conversation` - and this one did not, so a duel's own task read as private work. The
            // delivery planner then sent that side's answer to the person alone, and a comparison
            // nobody else in the room can see is not a comparison.
            //
            // Fixed here rather than by letting a duel override the private rule: a genuinely private
            // item answered inside a duel must still stay private, which is what
            // `a-reply-goes-where-the-work-lives.test.ts` pins.
            visibility: 'conversation' as const,
            // The DECODED message. `event.inputTranscript` is percent-encoded on a bypass, so reading it
            // would store `Produce%20a%20report` as the excerpt an operator reads back.
            requestExcerpt: userMessage,
            // The USER's message, when this caller holds a resolvable one (ADR-024 D5). A bypass
            // declares the inbound id; the Lex path has none to declare, and absent is the honest
            // value there rather than the correlation id standing in for it.
            ...(await inboundTaskFields()),
            // THE INTENT THAT OPENED IT (ADR-064 decision B), which the side's steps route and are attributed under.
            openingIntent: classification.intent,
            // THE VERSION IT STARTED ON (ADR-066 decision 5), the side's own, and the machine that version declares for it.
            ...originTaskFields(battleSide.taskType),
          });
          taskId = battleTask.taskId;
          taskCreated = true;
          // The resolved side's taskType is the authority: `Task.taskType` is optional on the record,
          // and falling back to an empty string here would silently detach the task from its state
          // machine.
          taskType = battleSide.taskType;
          taskState = battleTask.taskState;
          isNewTaskForBattle = true;
        } else {
          // AN INTENT OWNS THE TASK TYPE OF THE SAME NAME, when a machine exists for it.
          //
          // This replaces a hardcoded chain over five intents (guided_troubleshooting, data_extraction,
          // report_generation, place_item, action_item), every one of which mapped to a task type with
          // the SAME name - so on the shipped machines this is the identical answer, and the e2e suite
          // is the check on that.
          //
          // What it opens is the case the chain could not express: a deployment adds an intent to its
          // pack, declares a machine for it in the version's `machines`, and gets a real tracked
          // workflow. Before, every such intent fell to `general`, for which NO machine exists - so
          // `buildTaskLoopContext` returned undefined, the `advance_task_state` tool was never offered
          // and a TASK_MULTI_STEP intent silently answered as an ordinary reply. Declaring a taxonomy
          // you cannot attach a workflow to is the gap this closes.
          // THE ONE PLACE THE WORKFLOW SELECTION IS APPLIED (ADR-047).
          //
          // Opening is the decision a selection governs: an assistant configured not to offer a
          // workflow must not start one. Everything downstream - the prompt, the advance tool, the
          // delivery gate - runs the task it was handed against the FULL set, so a task already in
          // flight is never stranded by a selection that changed after it opened.
          //
          // Platform machines are exempt: the queue opens its own task types directly and a
          // selection must not remove them (SPEC-TASK-STATE-TRANSITIONS, two kinds of shipped machine).
          taskType = turnMachines[classification.intent] && mayOpen(classification.intent)
            ? classification.intent
            : 'general';

          // Work-item tasks (place_item / action_item) anchor to the plan + get the long plan TTL so
          // they survive until the work happens. An `action_item` also gets a
          // default assignee = the requester (the persona asks who on a shared plan; reassign later).
          // Enterprise tasks pass no opts.
          const requesterPersonId =
            personIdFromArn(event.requestAttributes?.['CHIME.sender.arn']) || undefined;
          const taskOpts: TaskCreateOptions | undefined =
            taskType === 'place_item'
              ? { contextId, ttlSeconds: TRIP_TASK_TTL_SECONDS }
              : taskType === 'action_item'
                ? {
                    contextId,
                    ttlSeconds: TRIP_TASK_TTL_SECONDS,
                    ...(requesterPersonId ? { owner: { id: requesterPersonId, type: 'user' as const } } : {}),
                  }
                : undefined;
          // The turn's correlationId ties the task to the rest of that turn's records (async
          // processor, metrics). It is NOT a message id and is no longer stored as one (ADR-024 D5):
          // the user's message id is carried separately, and stays absent on this path rather than
          // being filled with the correlation key. The duplicate-task guard is getActiveTask's
          // strongly-consistent recheck.
          // ONE TASK PER REQUEST: its id comes from the turn's correlation id, so the run's open and the open without a run
          // write the same row once, and an open that finds it reads it back (`createOnly`).
          const requestTaskId = correlationId && !taskOpts?.taskId ? `req-${contentHash12({ correlationId, intent: classification.intent, assistant: principalIdFromArn(botArn) })}` : undefined;
          // THE REQUEST'S TASK, AS EITHER OPENER WRITES IT (`requestTaskOptions`): the turn below where no run takes the request,
          // or the run's own task step on the workflows function, under the same id.
          const requestTaskBase: Record<string, unknown> = {
            ...(taskOpts ?? {}),
            // WRITTEN ONCE UNDER THE REQUEST'S ID, whoever opens it: a second open reads back the row that exists.
            ...(requestTaskId ? { taskId: requestTaskId, createOnly: true } : {}),
            // Whose work this is: the assistant running this turn (the validated identity from
            // ADR-025, same value the battle branch derives its owner from). Without it the mirror
            // row has no assistantId, and the composer's "Answering..." affordance - which resolves
            // the ADDRESSEE from this field - cannot render, so in a shared conversation the person's
            // answer goes unaddressed and only the stream-side repair can save the turn. Every
            // ordinary task was shipping that way; only duel tasks carried it, via their owner.
            // Distinct from `owner` on purpose: an action_item's owner is the requester (a person),
            // but the work still belongs to this assistant.
            assistantId: principalIdFromArn(botArn),
            // Decoded, for the same reason the battle branch passes it: an `@all` task turn is a bypass
            // too, so its transcript is percent-encoded and the stored excerpt was unreadable.
            requestExcerpt: userMessage,
            ...(await inboundTaskFields()),
            // THE INTENT THAT OPENED IT (ADR-064 decision B): the task's steps route under it where its type is not an
            // intent, and its turns are attributed to it.
            openingIntent: classification.intent,
            // THE ARM THE TASK WAS OPENED UNDER (ADR-064 decision J): while the experiment runs the task is served that
            // version; once it stops, the live one (`resolveTaskArm`, experiment-manager.ts). A field only the platform
            // writes, never `details`, which a person's own task may carry.
            ...(enrolledResolution ? { experimentArm: {
              experimentId: enrolledResolution.experimentId, variantId: enrolledResolution.variantId,
              ...(enrolledResolution.configId ? { configId: enrolledResolution.configId } : {}),
            } } : {}),
            // THE VERSION IT STARTED ON (ADR-066 decision 5): the one this turn serves, the arm's where the turn is on
            // one, so the task finishes on the machine it started on whatever is activated meanwhile.
            ...originTaskFields(taskType),
          };
          const openRequestTask = async () => createTask(event, deliveryOption, taskType, correlationId, {
            ...requestTaskOptions(requestTaskBase, undefined, undefined), assistantId: principalIdFromArn(botArn),
          });
          // A REQUEST'S WORKFLOW (ADR-067 decision 1): where the version declares one for the intent, the workflows function starts it
          // and its own task step opens this task (DESIGN-ROUTER-DECOMPOSITION section 5); else, and wherever it cannot start, the
          // task opens here as it always has.
          const handedOff = taskType === classification.intent && correlationId && channelArn
            && turnVersionForTasks?.intentWorkflows?.[taskType]
            ? await handOffSync('aeTurnIntent', {
              intent: taskType, channelArn, botArn, assistant: turnProfile.name,
              ...(runOriginOf(turnVersionForTasks) ? { origin: runOriginOf(turnVersionForTasks) } : {}),
              ...(event.requestAttributes?.['CHIME.sender.arn'] ? { requesterArn: event.requestAttributes['CHIME.sender.arn'] } : {}),
              correlationId,
              privateRun: isPrivateVisibility((await inboundTaskFields()).visibility),
              task: { event, deliveryOption, taskType, correlationId, opts: requestTaskBase },
            })
            : null;
          const task = handedOff?.task
            // THE REQUEST'S TASK WITHOUT A RUN, written once under its id (or read back where it was).
            ?? await openRequestTask();
          taskId = task.taskId;
          taskState = task.taskState;
          taskCreated = true;
        }

        // The task this turn will be answered against exists and its state is known - a DynamoDB
        // read, sometimes a write, and on a task that is being OPENED the channel read that resolves
        // which message it came from. Marked only on the task-shaped paths, so its absence says the
        // turn was an ordinary question rather than reporting task work as free.
        markRouterStep('task_prepared');

        if (asyncProcessorArn && channelArn) {
          // RELEASED ONLY IF THE TURN WAS ACTUALLY HANDED OVER - see invokeAsync.
          const [dispatched] = await Promise.all([invokeAsync(asyncProcessorArn, {
            channelArn,
            correlationId,
            userMessage,
            classification: effectiveClassification,
            // Point-in-time clearance; see the note at the main dispatch.
            userClearance,
            ...(userHeld ? { userHeld } : {}),
            taskId,
            taskType,
            taskCreated,
            // The other open work this message might be about, so the turn can name one of them
            // instead of the one this router assumed. Sent only when there was a real
            // choice, and only when the assumed task is one of them - a turn that opened fresh work
            // is not answering any of it.
            ...(referentCandidateIds.includes(taskId)
              ? { referentCandidateIds, referentCandidates }
              : {}),
            ...(taskResolution ? { taskResolution } : {}),
            // A task this turn opened counts too: it is one more thing a bare reply could answer.
            openItemCount: answerableTaskIds.length + (answerableTaskIds.includes(taskId) ? 0 : 1),
            botArn,
            // A resumed duel side IS a continuation (ADR-026). This was hardcoded `false` for every
            // battle turn on the reasoning that a duel side's task is always fresh - true only while the
            // battle branch created one unconditionally. Now that a side continues the chain it owns,
            // telling the worker otherwise would have it re-open work already in flight.
            //
            // `activeTask` is owner-scoped, so for a duel side it is that side's own chain: the case the
            // old comment worried about (an unrelated open task in the channel making a battle look like
            // a resumption) cannot arise from this lookup.
            isTaskContinuation: !isNewTaskForBattle && !!activeTask,
            // THE MOVES THIS TURN MAY TAKE ON A TASK ANOTHER PERSON HOLDS (WT114): only where the requester's message bound to it.
            ...(requesterMoves && activeTask && taskId === activeTask.taskId ? { requesterMoves } : {}),
            ...holderRecordFields(),
            ...(handoverMessageIdForTurn ? { answersMessageId: handoverMessageIdForTurn } : {}),
            senderArn: event.requestAttributes?.['CHIME.sender.arn'],
            senderDisplayName,
            // Reply visibility (targeted vs broadcast) is derived from the
            // placeholder's actual Target in the async processor, not passed
            // here - the router cannot see the inbound message's Target.
            intent: classification.intent,
            intentConfidence: classification.confidence,
            // HOW THE CLASSIFIER PLACED THE MESSAGE AGAINST THE OPEN WORK (`routedAsOf`): continuing a task, or a
            // request of its own intent. Absent when no open work was offered. A turn that continues an offered task is
            // that, whether the classifier named the task's place or its work's label.
            ...(() => {
              const routed = routedAsOf(classification);
              const continued = !isNewTaskForBattle && activeTask && classification.waitingWorkDecided?.includes(activeTask.taskId);
              return routed ? { routedAs: routed === 'own_intent' && continued ? 'continues_task' as const : routed } : {};
            })(),
            // WHAT THE LABEL COST, carried because it is the largest controllable step in TTFF and the
            // router is the only component that can see it. Absent on the no-LLM fast paths, which
            // is itself the fact worth recording: those turns did not pay for a model.
            ...(classification.classifierLatencyMs !== undefined
              && { classifierMs: classification.classifierLatencyMs }),
            // WHAT THE LABEL COST IN MONEY, not only in milliseconds. The classifier is a real Bedrock
            // call and its tokens were captured here and written to a log line and nowhere else, so
            // the cost surface could only ever cover the ANSWER. The model rides with them because the
            // classifier is per-profile configurable: a token count with no model beside it is an
            // input to a cost, not a cost. All three absent together on a fast path, which is the fact
            // worth recording rather than a gap.
            ...classifierSpendFields(classification),
            // This handler entry -> the hand-off, on ONE clock. Stamped HERE rather than at the
            // return because the payload leaves before the turn does; what is missed is formatting
            // the Lex envelope, and naming the span for what it measures beats a truer number that
            // cannot be taken.
            //
            // `dispatched` is marked from the SAME instant, so the step log's first-to-last span and
            // `routerMs` are the same number by construction. Two derivations of one span that
            // disagree is a measurement bug, and this is the pair that can show it.
            ...stampDispatch(),
            deliveryOption,
            ...(resolvedModel && { resolvedModel }),
            ...(resolvedImageModelKey && { resolvedImageModelKey }),
            ...(experimentId && { experimentId }),
            ...(variantId && { variantId }),
            ...(hasResponseSettings && { responseSettings }),
            intentPackVersion,
            ...workerCommonFields,
            ...workerBattleFields,
            ...roomNamingFields,
            ...domainGrounding,
          }, turnRoster), askRoomToBeNamed(asyncProcessorArn)]);
          if (dispatched) lockToRelease = null;
          // FROM THE INVOKE, NOT BESIDE IT. `dispatched` already decides whether the lock is held,
          // and this was set true regardless one line later - so a throttled or failed Invoke left
          // the flag saying a worker had it. Both silent-return guards key on this flag, so the
          // entry returned SILENCE for a turn nothing was running: no placeholder update, no
          // battle marker cleared, and a person waiting on work that had already stopped. Setting
          // it from the same value the lock uses makes the two agree by construction, and a false
          // value falls through to posting the turn's own words, which is what those guards
          // document as the better outcome.
          spoke.dispatched = dispatched;
        }

        // A DUEL SIDE'S PLACEHOLDER CARRIES THE BATTLE MARKER, on this branch too. Without it the
        // frontend does not render the turn as a duel side, so a task-shaped duel showed two ordinary
        // task placeholders and no scorecard. The `name=` part is this side's resolved display name,
        // which is why composing it belongs to the turn rather than the caller.
        if (battleCtx && battleSide) {
          return formatLexResponse(event, [{
            contentType: 'PlainText',
            content: battlePlaceholderContent({
              correlationId,
              battleId: battleCtx.battleId,
              round: battleCtx.round,
              totalRounds: battleCtx.totalRounds,
              rivalBotArn: battleCtx.rivalBotArn,
              displayName: battleSide.selfVariant?.displayName,
              rivalReplyMsgId: battleCtx.rivalReplyMsgId,
              // The task placeholder is the visible copy; the markers ride behind it.
              lead: getTaskPlaceholder(deliveryOption, taskType, taskState, await placeholderWords(taskType, taskState)),
              // FROM THE ID THIS TURN ALREADY HOLDS, on the same terms as `placeholderContent`
              // above: the round-1 fan-out declared it, or an earlier lookup on this turn paid for
              // it. Empty declares nothing rather than buying a channel read.
              answersMessageId: declaredAnswerId(),
              // And how the turn entered, as every placeholder this handler writes declares it.
              entry: turnEntry,
            }),
          }]);
        }

        const placeholder = getTaskPlaceholder(deliveryOption, taskType, taskState, await placeholderWords(taskType, taskState));
        return formatLexResponse(event, [{
          contentType: 'PlainText',
          content: placeholderContent(`${placeholder} <!--corr:${correlationId}-->`),
        }]);
      }
    }

    // PLACEHOLDER_UPDATE: General questions (all classifications)
    if (asyncProcessorArn && channelArn) {
      // RELEASED ONLY IF THE TURN WAS ACTUALLY HANDED OVER - see invokeAsync.
      const [dispatched] = await Promise.all([invokeAsync(asyncProcessorArn, {
        channelArn,
        correlationId,
        userMessage,
        classification: effectiveClassification,
        // THE PERSON CLEARANCE AT THIS MOMENT, beside the conversation classification above. Recorded because a
        // classification change moves it: read later, the groups and the identity tag both answer what they
        // hold NOW, and an analytics row needs what they held when the turn ran.
        userClearance,
        ...(userHeld ? { userHeld } : {}),
        botArn,
        senderArn: event.requestAttributes?.['CHIME.sender.arn'],
        senderDisplayName,
        // Reply visibility is derived from the placeholder's actual Target in
        // the async processor (see the task-continuation invoke above).
        intent: classification.intent,
        intentConfidence: classification.confidence,
        // The classifier's placement against the open work; see the task-continuation invoke above.
        ...(routedAsOf(classification) ? { routedAs: routedAsOf(classification) } : {}),
        ...(classification.classifierLatencyMs !== undefined
          && { classifierMs: classification.classifierLatencyMs }),
        // The same spend fields as the other dispatch site; see the comment there.
        ...classifierSpendFields(classification),
        ...stampDispatch(),
        deliveryOption: deliveryOptionName,
        ...holderRecordFields(),
        ...(handoverMessageIdForTurn ? { answersMessageId: handoverMessageIdForTurn } : {}),
        ...(resolvedModel && { resolvedModel }),
        ...(resolvedImageModelKey && { resolvedImageModelKey }),
        ...(experimentId && { experimentId }),
        ...(variantId && { variantId }),
        ...(hasResponseSettings && { responseSettings }),
        // The attachment, the profileRef definition, the handed-over placeholder id and the battle
        // coordination context, all from the single definitions above so this branch and the
        // task-shaped one cannot drift.
        ...workerCommonFields,
        ...workerBattleFields,
        ...roomNamingFields,
        intentPackVersion,
        ...domainGrounding,
      }, turnRoster), askRoomToBeNamed(asyncProcessorArn), sideRun]);
      if (dispatched) lockToRelease = null;
      // Same rule as the task-shaped branch above: the flag reports what the Invoke did.
      spoke.dispatched = dispatched;
    }
    // A single-turn intent's run finishes before the turn returns, whether or not the answer was dispatched.
    await sideRun;

    // A duel side's placeholder carries the battle marker as well as the correlation marker, and the
    // `name=` part is this side's resolved display name - which is why composing it belongs to the
    // turn rather than the caller. That coupling was the only reason the fan-out resolved variants.
    if (battleCtx && battleSide) {
      return formatLexResponse(event, [{
        contentType: 'PlainText',
        content: battlePlaceholderContent({
          correlationId,
          battleId: battleCtx.battleId,
          round: battleCtx.round,
          totalRounds: battleCtx.totalRounds,
          rivalBotArn: battleCtx.rivalBotArn,
          displayName: battleSide.selfVariant?.displayName,
          rivalReplyMsgId: battleCtx.rivalReplyMsgId,
          // The same declaration the ordinary placeholder below makes, from the same id. A duel
          // side is the slowest turn in the system and the one whose id is handed to it, so it is
          // the population that gains most from declaring rather than being swept.
          answersMessageId: declaredAnswerId(),
          // And how the turn entered, as the ordinary placeholder below declares it.
          entry: turnEntry,
        }),
      }]);
    }

    return formatLexResponse(event, [{
      contentType: 'PlainText',
      content: placeholderContent(`${getTaskPlaceholder(DeliveryOption.PLACEHOLDER_UPDATE, undefined, undefined, { words: await turnWords() })} <!--corr:${correlationId}-->`),
    }]);

  } catch (error) {
    console.error('[Router] Error:', error);
    return formatLexResponse(event, [{
      contentType: 'PlainText',
      content: templateLine('turn-error', await loadMessageTemplateSet({ classification: STATIC_CLASSIFICATION }).then((templates) => ({ templates }), () => ({}))),
    }]);
  } finally {
    // A `finally`, not a line before each `return`, for the reason ADR-033 gives about the
    // processor's own release: there are eight ways out of the block above and the next one
    // added would not know to release either. A held lock that nothing frees is worse than a
    // duplicate answer, because the person can recover from a duplicate and cannot from silence.
    //
    // ONLY when the work never left. A dispatched turn owns the lock now and releasing it here
    // would free the conversation while that turn is still answering, which is the double-answer
    // this lock exists to prevent.
    if (lockToRelease) {
      await releaseLock(lockToRelease)
        .catch(() => { /* the TTL is the backstop; a failed release must not fail the reply */ });
    }
  }
};
