/**
 * Router Agent Handler
 *
 * Single entry point for all Lex fulfillment. Reads channel metadata
 * to determine the conversation's classification, then routes to the correct
 * async processor (Basic/Standard/Premium) and applies classification-appropriate
 * intent classification and task tracking.
 *
 * Classification routing (single entry point for ALL classifications; deployed
 * per-classification, keyed by the CLASSIFICATION env var). Intent classification
 * mode is per-profile (`AssistantProfile.classifierMode`); ALL default profiles —
 * basic included — use the LLM classifier (`classifyIntent`). `classifyIntentByKeyword`
 * (no-LLM keyword) runs ONLY for a profile a deployment explicitly sets to
 * `classifierMode: 'keyword'`, so it is not on the default path for any classification.
 * - basic    → classifyIntent() + BASIC_ASYNC_PROCESSOR_ARN (Haiku, tasks: full)
 * - standard → classifyIntent() + STANDARD_ASYNC_PROCESSOR_ARN (Sonnet, tasks: full)
 * - premium  → classifyIntent() + PREMIUM_ASYNC_PROCESSOR_ARN (Opus, tasks: full)
 */
import { callRecordAliasRefusal, isCallRecordRequest } from './lib/call-record-callers.js';
import { type LexEvent, type LexResponse, formatLexSilentResponse } from './lib/lex-envelope.js';
import { refusedChannelReads } from './lib/router/channel-lookup.js';
import { BypassTurnEvent, isSelfDispatchedTriage, BYPASS_PLACEHOLDER_ATTR, bypassToLexEvent, withoutDeclaredTurnAttributes, isFlowEntry } from './lib/router/turn-request.js';
import { RebuttalRoundEvent, dispatchRebuttalRound, ClearMarkersEvent, clearDuelMarkers } from './lib/router/duel.js';
import { replyThroughLex, SpokenAs, postAsAssistant } from './lib/router/turn-replies.js';
import { handleTaskPickup } from './lib/router/task-pickup.js';
import { runTurn } from './lib/router/run-turn.js';
import { isWarmUp } from './lib/warm-up.js';
import { readRouterInputs, refuseEntry, released, entryKeyOf } from './lib/router/router-entry.js';
import { handleMeetingPlaceRead } from './lib/router/meeting-place.js';


/**
 * What a bypass gets back: an ordinary `LexResponse`, the SAME shape Lex receives.
 *
 * `messages[0].content` is the placeholder the caller must post, carrying its `<!--corr:{id}-->`
 * marker. That the caller posts it is the one legitimate asymmetry between the two paths and it is
 * unavoidable: Lex materializes a message from the fulfillment return, and a bypass has no Lex return
 * to materialize, so somebody has to call `SendChannelMessage`. It is also harmless to measurement -
 * TTFF is placeholder minus user message on the Amazon Chime SDK clock, which does not care which
 * component wrote it (LATENCY-TARGETS).
 *
 * An EMPTY `messages` array means POST NOTHING - a silent turn, or a duplicate fulfillment that lost
 * its claim (ADR-022). The caller must honor it rather than inventing a bubble.
 *
 * Exported so the channel flow consumes the real return type rather than a hand-copied shape that can
 * drift from it.
 */
export type { LexResponse };

/** The named kinds the turns function serves beside a Lex turn: everything here is a turn, or a read in the middle of one. */
export const TURNS_FUNCTION_KINDS = ['aeTurn', 'aeTaskPickup', 'aeRebuttal', 'aeClearMarkers', 'aeMeetingPlace'] as const;

/**
 * THE ROUTER'S TURNS FUNCTION (`AgentHandler`, DESIGN-ROUTER-DECOMPOSITION section 4): model turns, entered from Amazon Lex
 * through each provisioned bot's alias or from the channel flow (`aeTurn`), a pickup turn (`aeTaskPickup`), a duel's rounds
 * (`aeRebuttal`, `aeClearMarkers`) and a turn's meeting place (`aeMeetingPlace`). Its name and the Lex fulfillment ARN are
 * unchanged by the split. A turn hands the workflow work it starts to its classification's workflows function
 * (`lib/router/turn-handoff.ts`), so this function holds only what a turn needs. Any other payload, an event a workflow runs
 * on or a notice, is refused before the registry or the integrations are read: it belongs to the workflows or the notices
 * function, and its callers are granted that function alone.
 */
export const handler = async (rawEvent: LexEvent | BypassTurnEvent | RebuttalRoundEvent | ClearMarkersEvent, context?: { invokedFunctionArn?: string }): Promise<LexResponse> => {
  // A VISITOR'S PATH WARMED (lib/warm-up.ts): this instance is up, and there is no turn.
  if (isWarmUp(rawEvent)) return {} as unknown as LexResponse;
  // A CALL'S RECORD IS NEVER A TURN: refused by name, as the workflows function refuses one through any alias but its own.
  if (isCallRecordRequest(rawEvent) || callRecordAliasRefusal(false, context?.invokedFunctionArn)) return refuseEntry<LexResponse>('turns', rawEvent);
  // ACCEPTED POSITIVELY: a Lex V2 event (`invocationSource` set) or one of this function's named kinds.
  const key = entryKeyOf(rawEvent);
  // `sessionState.intent` is what every Lex V2 fulfillment carries, and what `runTurn` reads first.
  const isLex = !key && !!(rawEvent as LexEvent)?.sessionState?.intent;
  if (!isLex && !(key && (TURNS_FUNCTION_KINDS as readonly string[]).includes(key))) return refuseEntry<LexResponse>('turns', rawEvent);
  await readRouterInputs(rawEvent, 'turns');
  // A rebuttal round is not a Lex turn and returns its own answer to the orchestrator's synchronous invoke.
  // Typed as the Lex response only so existing callers of `handler` keep their type. Released like a
  // notice, because it posts the round's placeholder as the side.
  if (key === 'aeRebuttal') return released(async () => (await dispatchRebuttalRound((rawEvent as RebuttalRoundEvent).aeRebuttal)) as unknown as LexResponse);
  // An ended duel's waiting markers, named by whoever ended it and taken down as each side (`clearDuelMarkers`).
  if (key === 'aeClearMarkers') return released(async () => (await clearDuelMarkers((rawEvent as ClearMarkersEvent).aeClearMarkers)) as unknown as LexResponse);
  // A turn's exit gave the lock to a pickup turn (ADR-063 decision 5), dispatched here as this classification's turn.
  if (key === 'aeTaskPickup') return released(async () => (await handleTaskPickup((rawEvent as unknown as { aeTaskPickup: unknown }).aeTaskPickup)) as unknown as LexResponse);
  // A turn's meeting place, asked by this classification's processor (`handleMeetingPlaceRead`): a read on this function's role.
  if (key === 'aeMeetingPlace') return released(async () => (await handleMeetingPlaceRead((rawEvent as unknown as { aeMeetingPlace: unknown }).aeMeetingPlace)) as unknown as LexResponse);
  // ONE INVOCATION, ONE ASSISTANT. The session the turn adopts is released on every exit, so a warm
  // container never carries this turn's identity into the next (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b).
  // Work the invocation held settles first (`releaseAfterHeldWork`), so nothing it started runs after its session ends or
  // inside the next invocation's.
  return released(() => handleTurn(rawEvent as LexEvent | BypassTurnEvent));
};

const handleTurn = async (rawEvent: LexEvent | BypassTurnEvent): Promise<LexResponse> => {
  // A refusal is a fact about THIS turn, not about the container. See `refusedChannelReads`.
  refusedChannelReads.clear();
  const event: LexEvent = (rawEvent as BypassTurnEvent).aeTurn
    ? bypassToLexEvent((rawEvent as BypassTurnEvent).aeTurn)
    : withoutDeclaredTurnAttributes(rawEvent as LexEvent);

  // The identity this turn answered as, filled in by `runTurn` once it has resolved and VALIDATED it.
  // Carried out here rather than re-resolved, so the send can never post as a bot the turn itself
  // rejected (`isSanctionedBattleBot`).
  const spoke: SpokenAs = {};
  const response = await runTurn(event, spoke);
  if (!isFlowEntry(event)) return replyThroughLex(event, response, spoke);

  // A caller that handed over an EXISTING message already has one on screen - a battle continuation
  // reusing the side's "waiting" message. Posting here would strand it and give the processor two
  // candidates. Return silence so nothing else posts either; the processor updates the message it was
  // told about.
  //
  // ONLY WHEN A WORKER ACTUALLY RAN. Silence is safe because something else finishes the job; if nothing
  // was dispatched, nothing will. This returned silence unconditionally, so every non-dispatching exit -
  // the catch-all "I encountered an issue" and the `!asyncProcessorArn || !channelArn` fall-through -
  // was DISCARDED on a battle continuation: nothing posted, the side's `<!--battlewaiting-->` marker
  // never cleared, and the user waited on a turn that had already failed. Posting a fresh message leaves
  // a stale waiting marker, which is worse than tidy and far better than silent.
  if (event.requestAttributes?.[BYPASS_PLACEHOLDER_ATTR] && spoke.dispatched) {
    return formatLexSilentResponse(event);
  }
  // ── A READING OPENS NOTHING; THE NOTICE IS THE PROGRESS ──────────────────
  //
  // A reading is dispatched because a queue formed, and a queue draws a notice - the one message
  // that updates as more arrives. Posting a placeholder here put a second working indicator beside
  // it for the same piece of work.
  //
  // NOT by handing this turn the notice to answer onto: that would write the proposal at the
  // notice's position, which predates the messages the proposal is about, and putting a finished
  // answer above the question that produced it is the defect ADR-029 exists for. The processor
  // posts a fresh message when it has the proposal, so it lands at the end.
  //
  // ONLY WHEN A WORKER RAN, the same condition the branch above uses: silence is safe because
  // something else finishes the job, and if nothing was dispatched nothing will.
  if (isSelfDispatchedTriage(event) && spoke.dispatched) {
    return formatLexSilentResponse(event);
  }
  return postAsAssistant(event, response, spoke);
};
