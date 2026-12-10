/**
 * A turn as the router receives it: the request a caller that bypasses Amazon Lex sends, and the request
 * attributes that carry it onto the Lex event shape the router reads.
 *
 * A bypass turn is turned into the same `LexEvent` a Lex fulfillment receives, so one handler serves both
 * entries, and every fact the caller declares travels as a named `AE.*` request attribute read back here.
 */
import { relayViaOf, type RelayVia } from '../relay-vias.js';
import { parseStopEvaluationContext, type StopEvaluationContext } from '../stop-evaluation.js';
import { type InteractionKind } from '../interaction-kinds.js';
import { stepUpMethodOf, type StepUpMethod } from '../relayed-step-up.js';
import { parseTriageTurnContext } from '../turn-triage-proposal.js';
import { isDeclarableValue } from '../turn-declaration.js';
import type { TriageTurnContext } from '../turn-triage-proposal.js';
import { type MessageAttachment } from '../battle-attachment.js';
import { type LexEvent } from '../lex-envelope.js';


// ============================================================
// Non-Lex entry (the Lex bypass)
// ============================================================

/**
 * A turn that did not arrive through Lex.
 *
 * `@all` and `/battle` are not Amazon Chime SDK mentions, so Amazon Chime SDK will not route them to
 * Lex and the channel flow has to decide that a turn happens at all. That decision - WHO responds -
 * is the flow's job and only the flow can make it: it is the one component that sees every message
 * with a stable `MessageId` (ADR-022).
 *
 * Everything after that decision is an ordinary turn, and this is how a bypass asks for one.
 * Bypassing Lex is the ONLY sanctioned difference (MESSAGE-FLOW §6.1); a bypass that re-implemented
 * classification, profile resolution or variant resolution would be a second turn path, and a second
 * turn path diverges SILENTLY - the turn still answers, so nothing errors and no test fails.
 */
export interface TurnRequest {
  /**
   * When the channel flow received the message, on the server clock. Set only on the standard path;
   * a Lex-entered turn never crossed the flow. Carried to the worker beside `routerSteps`, never
   * folded into them: those are the router's own span, and `routerMs` is their first-to-last.
   */
  flowReceivedAt?: number;
  channelArn: string;
  /**
   * The human who spoke. Drives identity, grounding and the user's profile. For a relayed text or email reply this is the
   * person it is attributed to, once the flow read it strictly (`relayedTurnOf`), never the relay.
   */
  senderArn: string;
  /** How a relayed turn's message arrived (`sms`, `email`): a dimension of the turn. Absent for a typed message. */
  relayedVia?: RelayVia;
  /**
   * How a relayed turn's route was stepped up when the relay posted it (`code`, `link`), from the flow's strict read of the relay's
   * own metadata: a dimension of the turn beside `relayedVia`. Absent for a turn that was not stepped up, and for a typed message.
   */
  relayedStepUp?: StepUpMethod;
  /**
   * Already decoded. The caller strips its own command token (`@all`, `/battle`) first.
   *
   * OPTIONAL, because a reference-only handover deliberately carries no text: the receiving assistant
   * resolves the message from `userMessageId` with its own permissions, so that the boundary is what it
   * may read rather than what the sender chose to repeat. A caller that has the text still passes it.
   */
  userMessage?: string;
  /**
   * The inbound Amazon Chime SDK `MessageId` of the user message this turn answers.
   *
   * COORDINATION CONTEXT, not turn logic: it lets the turn's correlation id be DECLARED rather than
   * derived. The Lex path cannot supply it - Amazon Chime SDK sends Lex exactly three request
   * attributes and the message id is not among them - so that path derives the id from a time bucket
   * (`turnCorrelationId`). The flow sees a stable id on every message, so a redelivery of the same
   * `@all` re-derives the SAME correlation id and collapses instead of answering twice. Dropping it
   * would put that dedup on a 90-second window it does not need.
   */
  userMessageId?: string;
  /**
   * Whether the turn's own reply is TARGETED at the asker rather than shown to the room.
   *
   * DECLARED, BECAUSE THE LOOKUP CANNOT ESTABLISH IT ON THIS PATH. `inboundMessage()` decides
   * targeting by finding the stored channel message whose content matches the turn's text. A flow
   * dispatch strips its own address token first (`stripAtAll`, `stripMentionOf`), so the dispatched
   * text NEVER equals the stored content and that match cannot succeed - not rarely, structurally.
   * The lookup then returns `undefined`, the task is written with no visibility, and an absent
   * visibility reads as private (`task-visibility.ts`). Every task opened by an openly-asked `@all`
   * turn was therefore private, and the room was told the assistant had replied privately.
   *
   * The flow already holds the fact as `broadcast`, so it declares it here for the same reason it
   * declares `userMessageId`: the caller knows, and deriving it again downstream is a second
   * implementation that disagrees silently.
   */
  targeted?: boolean;
  /**
   * HOW MANY TIMES THIS TURN HAS ALREADY FOLDED IN AN AMENDMENT.
   *
   * A person may keep amending, and each fold restarts the step. Unbounded, that is a turn held for
   * as long as somebody keeps typing - the stranding tenet 2 forbids, reached by a route that looks
   * like responsiveness. Bounded by a count for the same reason the triage chain is: a wall clock
   * would guess at how long the work should take.
   */
  amendedFold?: number;
  /**
   * THE QUEUED MESSAGES THIS TURN'S ANSWER ADDRESSES, by Amazon Chime SDK `MessageId`.
   *
   * ── WHY THIS IS A DECLARATION AND NOT AN INFERENCE ────────────────────────
   *
   * ADR-033 argued that queued messages "do not map one-to-one onto answers" and that marking each
   * queued message with the answer that addressed it "has no correct behavior to implement". That
   * objection was about INFERRING the mapping from adjacency or transcript ordering, and it stands
   * for that. It does not bind here, because this list is not inferred: the reading produces exactly
   * one entry per queued message and labels it `amends`, `new` or `unclear`, and the fold takes the
   * `amends` entries and rolls them into the running answer. The fold is the moment the mapping
   * becomes a recorded fact - these messages are answered by THIS answer - and this is where it is
   * written down. Where one reply addresses three queued messages, all three are named here.
   *
   * It accumulates across folds: a turn that folds twice answers both batches, and both are named.
   */
  foldedMessageIds?: string[];
  /**
   * THE INTENT EACH FOLDED MESSAGE WAS CLASSIFIED AS WHEN IT QUEUED, by message id (ADR-064 decision B). Declared on the
   * answer beside `foldedMessageIds`, so each folded message's exchange carries its own intent.
   */
  foldedIntents?: Record<string, string>;
  /**
   * THE PERSON'S OWN WORDS, when `userMessage` is a contract assembled around them.
   *
   * Set by a caller that wraps instructions around what somebody wrote - today the amendment fold.
   * The input guardrail screens this instead of `userMessage`, because screening our own scaffolding
   * protects nobody and blocks the turn. See `BYPASS_USER_CONTENT_ATTR` for what that cost.
   */
  userContent?: string;
  /**
   * Attachment-in (image or document) carried on the user's message.
   *
   * The flow reads it from the message Metadata, which Lex never sees, so this is the only way it can
   * reach the turn. Forwarded to the async processor unchanged.
   */
  attachment?: MessageAttachment;
  /**
   * THE OPEN ITEM THIS TURN ANSWERS, already decided, by task id.
   *
   * Set by the channel flow when the message named an item in its `Metadata` rather than in its text
   * (`resolveReferenceTarget`). It is the id form of a leading `#<n>`: the person said which item this
   * is, so the turn fixes that item instead of ranking candidates and letting the model pick.
   *
   * ALREADY CHECKED, AND NOT RE-OPENED. The flow asked the task service whether this sender may answer
   * this item before dispatching, which is the same permission the reference path applies; the turn
   * still intersects it with the rows it reads for itself, so a stale id narrows to nothing rather
   * than widening what this person may reach.
   *
   * Absent on every Lex turn, which has no metadata to carry it.
   */
  answersTaskId?: string;
  /**
   * Which bot identity this turn answers as.
   *
   * The handler otherwise resolves exactly ONE identity, from its per-classification SSM parameter. A
   * duel has two sides, so the caller has to say which. VALIDATED against this classification's own bot
   * and its assignment records (`isSanctionedBattleBot`) - an unchecked
   * caller-supplied identity would let anything able to invoke this handler post as any bot in the
   * app instance.
   *
   * Absent ⇒ the classification's own bot, exactly as on the Lex path.
   */
  botArn?: string;
  /**
   * The receiver's own advertised intent key, when a roommate handed this turn over.
   *
   * NOT the sender's opinion of what the work is: the key comes out of the RECEIVER's published
   * advertisement, so this hands a category back to the assistant that declared it. It exists because a
   * reference-only handover leaves the receiving turn with no transcript to classify - measured, as an
   * empty message classified `general` - which costs that assistant its own per-intent delivery option
   * and model route on the one turn it was chosen for.
   */
  handedOverIntent?: string;
  /**
   * The turn's correlation id, DECLARED by the caller.
   *
   * `/battle` needs this: the battle state row keys on it and must exist before dispatch so the
   * orchestrator can see the side in flight, which means the caller mints it. `@all` does not - it
   * hands `userMessageId` instead and lets the handler derive.
   */
  correlationId?: string;
  /**
   * Battle coordination context: which duel, which round, which side, which rival, and for round 2
   * the rival's reply. Everything a side cannot derive about itself.
   *
   * Its presence is what makes this a battle turn. It carries NO turn decisions - not the intent, not
   * the delivery option, not the variant - those are resolved here, on the one turn path.
   */
  battleContext?: BattleTurnContext;
  /**
   * An EXISTING message this turn's answer should land on, instead of the turn posting a new one.
   *
   * Coordination context, not turn logic. Exactly one caller has it: a battle continuation, where the
   * side already has a visible "waiting" message from when it asked its clarifying question. Updating
   * that message in place is what makes the cleared `<!--battlewaiting-->` marker the frontend's
   * "waiting ended" signal; posting a fresh placeholder instead would strand the old one.
   *
   * Present ⇒ the turn does NOT post its own acknowledgment (ADR-025) and hands this id to the
   * processor. Absent ⇒ ordinary behavior.
   *
   * **NO PRODUCER SINCE [ADR-029].** The battle continuation was the only caller; it now posts its own
   * placeholder like every other turn and passes `battleContext.clearWaitingMarkerMessageId` instead,
   * which names a message to un-mark rather than one to answer onto. This field, the
   * `BYPASS_PLACEHOLDER_ATTR` silence branch below and the processor's handed-id resolution step are
   * therefore unreachable, and are kept only until the removal is done deliberately with its tests.
   * Do not add a caller: answering onto a message that already exists is what put a
   * finished answer above the question that produced it.
   */
  placeholderMessageId?: string;
  /**
   * What caused this turn. `user` (the default) means a person spoke; `orchestrator` means the system
   * did - a round-2 rebuttal answers a rival, not a person.
   *
   * Load-bearing for measurement, not just bookkeeping: a system-triggered response has no user
   * message to measure from, so its TTFF is UNDEFINED and must be null rather than zero
   * (LATENCY-TARGETS). It also keeps rebuttals out of the TTFF average, where they would otherwise
   * drag it toward a number nobody experienced.
   *
   * `join_recap` also changes what the turn IS: the room's primary catches up a person who was just
   * added, privately, answering its own copy rather than a message (`isJoinRecap`, `lib/join-recap.ts`).
   * Such a turn carries no `userMessage` and no `botArn`; the router supplies both.
   */
  trigger?: InteractionKind;
  /**
   * WHEN THE CAUSE HAPPENED, epoch ms, declared by the dispatcher that knows it.
   *
   * Without this a proactive turn has a KIND but nothing to measure from, so it is named and still
   * unmeasured. Absent is legal and means exactly that - the metric stays NULL rather than being
   * anchored to the dispatch, which would report a repaired turn as fast by excluding the whole
   * detection delay the person actually waited through.
   */
  triggerAtMs?: number;
  /**
   * THIS TURN IS A TRIAGE TURN (ADR-033): what it is reading, and what the work it creates may be
   * seen by.
   *
   * Its `userMessage` is the triage PROMPT rather than anything a person wrote, which is why this
   * travels separately: the parse must key on what was actually queued, not on what the prompt
   * happens to say, and the visibility was decided from message targeting the prompt does not carry.
   */
  triage?: TriageTurnContext;
  /**
   * THIS TURN IS THE JUDGED HALF OF A `/stop` (ADR-033): it evaluates why the stop was sent and asks
   * what to do with the work being held.
   *
   * Like the triage turn, its `userMessage` is a prompt rather than anything a person wrote, and it
   * must not claim the conversation: it is not answering a new message, and queueing it behind the
   * turn it is asking ABOUT would deliver the question only once that turn had ended.
   */
  stopEvaluation?: StopEvaluationContext;
  /**
   * THIS TURN ARRIVED BY HANDOVER, and names the assistant that passed it on (a principal id).
   *
   * Routing follows the TASK, never who the message was addressed to. A person can
   * answer work in the channel without addressing anyone, or address the wrong assistant - the same
   * case either way - so the assistant that RECEIVES the message is not necessarily the one whose
   * chain it answers. The receiver resolves the task, finds an `assistantId` that is not its own, and
   * hands the turn to that assistant rather than answering work it does not own or dropping it.
   *
   * Two things follow from its presence, and both are why it is a field rather than a log line:
   *   - The receiving assistant already gave the person their receipt (with copy of its own, saying
   *     who the work went to), so this turn owes only the answer. Without that, one message earns two
   *     acknowledgements, the second contradicting the first about who is acting.
   *   - A handed-over turn never hands over again. The owning assistant owns the chain by
   *     construction, so a second hop should be impossible, and "should be impossible" is not a loop
   *     bound. Only a turn WITHOUT this field may create one, so the chain is bounded at one hop
   *     structurally rather than by a counter each side declares for itself - which is the failure
   *     ADR-023's hop cap has, measured on the deployment.
   */
  handedOverFrom?: string;
  /**
   * THE HANDOVER MESSAGE THIS TURN WAS STARTED FROM (`lib/assistant-handover.ts`).
   *
   * Required on every `trigger: 'handover'` turn, and it is the authority rather than this payload: the
   * receiving turn reads the message back as its own bearer and proceeds only when an assistant of this
   * classification sent it, it is targeted at this assistant, and it references a person's message. So a
   * caller able to invoke this handler cannot start a handed-over turn without a real handover in the
   * conversation, and an assistant cannot start another assistant's turn by naming it in a payload.
   */
  handoverMessageId?: string;
}


/**
 * The battle coordination context a caller supplies. Mirrors the worker's `BattleContextPayload`
 * minus every field the TURN resolves (variant, display names, image model), which is the point:
 * the caller says which duel and which side, the turn decides what that side IS.
 */
export interface BattleTurnContext {
  battleId: string;
  round: 1 | 2;
  totalRounds: 2;
  selfBotArn: string;
  rivalBotArn: string;
  /** Round 2 only: the rival's round-1 reply, and its message id. */
  rivalReply?: string;
  rivalReplyMsgId?: string;
  /** Round 2 only: the rival never finished, so the rebuttal must say so rather than invent one. */
  rivalDidNotFinish?: boolean;
  /**
   * A resume only: the message holding this side's clarifying QUESTION, whose `<!--battlewaiting-->`
   * marker this turn clears (ADR-029).
   *
   * NOT a placeholder id, and named so it cannot be mistaken for one. This turn does not answer onto
   * that message - it posts its own placeholder like every other turn. It only ends the frontend's
   * waiting affordance while leaving the question text in the transcript.
   */
  clearWaitingMarkerMessageId?: string;
  originatingMessageId?: string;
  imageAttachment?: { fileKey: string; contentType: string };
}


/**
 * The bypass invocation payload.
 *
 * The channel flow is a SEPARATE Lambda, so it reaches the turn the same way it reaches the async
 * processor: by invoking this function, not by importing it. Running the router's code inside the
 * flow would put the turn on the flow's IAM role - which holds no Bedrock or SSM grants - and would
 * ship a second copy of the router in a second bundle, which is the duplication this work removes.
 *
 * The reply is an ordinary `LexResponse`. The caller posts `messages[0].content` as the placeholder;
 * an EMPTY `messages` array means "post nothing", which is how a duplicate fulfillment that lost its
 * correlation claim reports itself (ADR-022), and the caller must honor it rather than inventing a
 * bubble.
 */
export interface BypassTurnEvent {
  aeTurn: TurnRequest;
}


/** Marks the invocation as the flow's, so guards that exist to keep LEX quiet do not fire here. */
const FLOW_ENTRY_ATTR = 'AE.entry';

const FLOW_ENTRY_VALUE = 'channel-flow';

/**
 * A TURN THIS SYSTEM DISPATCHED TO ITSELF, rather than a person speaking.
 *
 * The region below asks what is waiting on a PERSON and whether this turn bears on it. A turn this
 * system dispatched to itself is not a person and bears on nothing: it carries a prompt written
 * here, to re-read a queue.
 *
 * AN EARLIER VERSION OF THIS COMMENT SAID the region rests on "speaking here is the answer", true of
 * a person and false of a machine. That was wrong twice over. Speaking is never the answer - only a
 * relevant message is - so the rule does not hold for a person either, and the real distinction is
 * not person-versus-machine at all. It is that relevance is JUDGED, and a self-dispatched turn is
 * not a candidate for that judgement in the first place.
 *
 * Observed live: a triage fold re-dispatched pass 2, an awaited task existed by then because the
 * turn being triaged behind had asked its own question, and the region took the turn - not by
 * applying the prompt to the task, which it correctly declined to do, but by matching the
 * chain-resume path and dispatching it onward as an ORDINARY turn. The triage context never reached
 * the processor, so no reading ran and the queue stayed put. Pass 1 escaped only because nothing was
 * awaiting yet when it went.
 *
 * Read from the request attribute rather than from the turn context, which is assembled a thousand
 * lines further down - long after these branches have already decided what the turn is.
 */
export function isSelfDispatchedTriage(event: { requestAttributes?: Record<string, string> }): boolean {
  return !!parseTriageTurnContext(event.requestAttributes?.[BYPASS_TRIAGE_ATTR])?.ids.length;
}


/**
 * A turn this assistant wrote to itself, of ANY kind - a triage reading or a stop evaluation.
 *
 * A stop evaluation has the same shape as a self-dispatched triage: the `userMessage` is written by
 * the machine and the sender is a real person, so anything reading the message as that person's
 * words is wrong about both. Triage was excluded from those branches and the stop evaluation was
 * excluded nowhere, because it is not parsed until a thousand lines further down.
 *
 * What that cost: a `/stop` sent while the person had a task awaiting them applied the
 * machine-written stop prompt AS their answer to it. If the task belonged to another assistant,
 * `handOverToOwningAssistant` then built a TurnRequest with no `stopEvaluation` at all, and the
 * stop question was lost outright.
 */
export function isMachineWrittenTurn(event: { requestAttributes?: Record<string, string> }): boolean {
  return isSelfDispatchedTriage(event)
    || !!parseStopEvaluationContext(event.requestAttributes?.[BYPASS_STOP_EVAL_ATTR])
    // A join recap: its message is the assistant's own copy, and the new member said nothing.
    || isJoinRecap(event);
}


/**
 * AN AMENDMENT FOLD RE-RUNS A TURN THAT ALREADY RAN THIS PATH (live 2026-09-14).
 *
 * Its message is the original request with the follow-ups folded in, assembled by this system, so it
 * is not the person answering anything: the original run already applied their message to the task,
 * checked drift and read any stop question. Treated as a person speaking, the fold was applied a
 * SECOND time as the answer to an open task.
 *
 * DELIBERATELY NOT `isMachineWrittenTurn`. That also skips the task lookup, and a fold must keep the
 * task context the turn it re-runs had, or a report step re-runs as a general answer.
 */
export function isAmendmentFold(event: { requestAttributes?: Record<string, string> }): boolean {
  return Number(event.requestAttributes?.[BYPASS_AMENDED_FOLD_ATTR]) > 0;
}


/** The inbound message id, when the caller can declare it. See `TurnRequest.userMessageId`. */
export const BYPASS_MESSAGE_ID_ATTR = 'AE.message.id';

/** When the channel flow received the message. See `TurnRequest.flowReceivedAt`. */
export const BYPASS_FLOW_RECEIVED_ATTR = 'AE.flow.receivedAt';

/** How a relayed turn's message arrived. See `TurnRequest.relayedVia`. */
export const BYPASS_RELAYED_VIA_ATTR = 'AE.relayed.via';

/** How a relayed turn's route was stepped up. See `TurnRequest.relayedStepUp`. */
export const BYPASS_RELAYED_STEP_UP_ATTR = 'AE.relayed.stepUp';

/**
 * Whether the reply is targeted at the asker. See `TurnRequest.targeted`.
 *
 * Carried as the string `'1'` / `'0'` rather than omitted-when-false, because ABSENT and FALSE mean
 * different things here: absent is "nobody established it" (leave the task private), false is "the
 * caller checked, it is public". Collapsing them is the bug this attribute exists to fix.
 */
export const BYPASS_TARGETED_ATTR = 'AE.turn.targeted';

/** The turn's attachment, JSON-encoded. See `TurnRequest.attachment`. */
export const BYPASS_ATTACHMENT_ATTR = 'AE.attachment';

/** The open item this turn answers, by id. See `TurnRequest.answersTaskId`. */
export const BYPASS_ANSWERS_TASK_ATTR = 'AE.turn.answersTask';

/** Which bot identity to answer as. See `TurnRequest.botArn`. */
export const BYPASS_BOT_ARN_ATTR = 'AE.bot.arn';

/** A caller-declared correlation id. See `TurnRequest.correlationId`. */
export const BYPASS_CORRELATION_ATTR = 'AE.corr';

/** Battle coordination context, JSON-encoded. See `TurnRequest.battleContext`. */
const BYPASS_BATTLE_ATTR = 'AE.battle';

/** What caused the turn. See `TurnRequest.trigger`. */
export const BYPASS_TRIGGER_ATTR = 'AE.trigger';

/** The receiver's OWN advertised intent key, when this turn was handed to it by a roommate. */
export const BYPASS_HANDED_INTENT_ATTR = 'AE.handedOverIntent';

/** When the cause happened, epoch ms as a string. See `TurnRequest.triggerAtMs`. */
export const BYPASS_TRIGGER_AT_ATTR = 'AE.trigger.at';

/** What a triage turn is reading, and for whom. See `TurnRequest.triage`. */
export const BYPASS_TRIAGE_ATTR = 'AE.triage.queued';

/**
 * How many amendments this turn has already folded in, carried across the same hop as the triage
 * context and for the same reason: Amazon Chime SDK gives Lex three request attributes, so anything
 * a turn must know about ITSELF travels here or not at all. Without it the fold count resets on
 * every re-dispatch and the bound that stops a person holding a turn by amending never binds.
 */
export const BYPASS_AMENDED_FOLD_ATTR = 'AE.turn.amendedFold';

/**
 * WHICH QUEUED MESSAGES THIS TURN'S ANSWER ADDRESSES. See `TurnRequest.foldedMessageIds`.
 *
 * Comma-joined, because a request attribute is a string. Every id is checked against the declarable
 * value pattern before it is joined and again when it is read back, so a value that could not
 * survive the round trip is dropped rather than mangled - the same rule `turn-declaration.ts`
 * applies, and for the same reason: a truncated message id names nothing and looks like a value.
 */
export const BYPASS_FOLDED_IDS_ATTR = 'AE.turn.foldedIds';

/**
 * WHAT EACH FOLDED MESSAGE ASKED FOR. See `TurnRequest.foldedIntents`.
 *
 * `<messageId>:<intent>` pairs, comma-joined, each half checked against the declarable value pattern on the way in and
 * on the way back, so a pair that could not survive the hop is dropped rather than attributing a message to a mangled
 * intent.
 */
export const BYPASS_FOLDED_INTENTS_ATTR = 'AE.turn.foldedIntents';

/** The folded intents as the attribute carries them, keeping only pairs whose halves both round-trip. */
export function encodeFoldedIntents(intents: Record<string, string> | undefined): string {
  return Object.entries(intents ?? {})
    .filter(([id, intent]) => isDeclarableValue(id) && isDeclarableValue(intent))
    .map(([id, intent]) => `${id}:${intent}`)
    .join(',');
}

/** The folded intents read back from the attribute, dropping any pair a hop mangled. */
export function decodeFoldedIntents(value: string | undefined): Record<string, string> {
  const byId: Record<string, string> = {};
  for (const pair of String(value || '').split(',')) {
    const [id, intent, extra] = pair.trim().split(':');
    if (extra === undefined && id && intent && isDeclarableValue(id) && isDeclarableValue(intent)) byId[id] = intent;
  }
  return byId;
}

/**
 * WHAT A PERSON ACTUALLY WROTE, when this turn's `userMessage` is an assembled contract.
 *
 * A fold rewrites `userMessage` into the original request plus instructions telling the model how to
 * treat the amendment ("answer the request AS AMENDED", "do not mention that a revision happened").
 * That is the shape of a prompt-injection attempt, so the input guardrail's prompt-attack filter
 * fires on our own scaffolding and blocks the turn before the model is called. Observed live
 * 2026-09-09 on the turn-queue sweep: the amendment was folded, the turn was re-dispatched, and
 * `input guardrail intervened; blocking turn before model call` replaced a finished report with a
 * refusal - `scoredIsWholePrompt: true`, 856 characters of contract screened as though a person had
 * typed them.
 *
 * THE THIRD PATH TO DO THIS. `turn-triage.ts` carries the fix for the reading turn and
 * `stop-evaluation.ts` for the stop, each with the same reasoning written above it. The answer is
 * never to stop screening; it is to screen the part that is actually untrusted.
 */
export const BYPASS_USER_CONTENT_ATTR = 'AE.turn.userContent';


/**
 * WHICH ATTEMPT AT A TURN THIS IS, for the delivery dedup key.
 *
 * A turn keeps ONE correlation id for its whole chain - that identity is load-bearing well past
 * delivery: arrival triage names its turn by the triage claim it holds, so a reading turn's
 * correlation id IS `triagedBy`, and `turn-handover` recognizes "this turn was the reading" by
 * comparing them. Giving a re-dispatch a fresh id trades a stranded queue for a dead conversation.
 *
 * So the two identities are separated: the turn keeps its id, and only the DELIVERY key carries
 * which attempt is being delivered. Anything that re-enters the router on the same correlation has
 * to appear here, or the duplicate-fulfillment guard reads it as a redelivery of the turn that
 * dispatched it, replays that turn's placeholder, and returns without dispatching anything.
 *
 * TWO THINGS RE-ENTER, and each cost a live conversation before it was added:
 *
 *   - A FURTHER TRIAGE PASS, when the queue moved under a reading. Observed as "more arrived while
 *     reading; folding into one answer" followed 79ms later by "duplicate fulfillment", with the
 *     queue never draining.
 *   - AN AMENDMENT FOLD, when a reading judged that something arriving mid-turn changes the work
 *     rather than starting new work. Observed 2026-09-05 on `bd3444ecd844c285`: folded at
 *     14:33:24.374, "duplicate fulfillment" at 14:33:26.038, and that id never appears again. The
 *     person watched "One moment..." for the rest of the conversation, the lock stayed held until
 *     the staleness takeover, and the amendment was already gone - `clearAmendments` runs as soon
 *     as the fold is dispatched, because losing it to a failed invoke is the worse outcome. The
 *     invoke had succeeded; it was this guard that discarded the turn.
 *
 * Both discriminators already travel on the request. The empty string for a first attempt is what
 * keeps the key identical to what it has always been for the ordinary turn, so this narrows nothing
 * that was working: a genuine retry of a fold still dedups against that fold.
 */
export function deliveryAttemptSuffix(requestAttributes?: Record<string, string>): string {
  const t = parseTriageTurnContext(requestAttributes?.[BYPASS_TRIAGE_ATTR]);
  const pass = t?.pass && t.pass > 1 ? `#p${t.pass}` : '';
  const raw = Number(requestAttributes?.[BYPASS_AMENDED_FOLD_ATTR] ?? 0);
  const fold = Number.isFinite(raw) && raw > 0 ? `#f${raw}` : '';
  return `${pass}${fold}`;
}

/** That this turn is the judged half of a stop. See `TurnRequest.stopEvaluation`. */
export const BYPASS_STOP_EVAL_ATTR = 'AE.stop.evaluation';

/** An existing message to answer onto. See `TurnRequest.placeholderMessageId`. */
export const BYPASS_PLACEHOLDER_ATTR = 'AE.placeholder.id';

/** The assistant that handed this turn over. See `TurnRequest.handedOverFrom`. */
export const BYPASS_HANDOVER_ATTR = 'AE.handover.from';

/** The handover message a handed-over turn was started from. See `TurnRequest.handoverMessageId`. */
export const BYPASS_HANDOVER_MESSAGE_ATTR = 'AE.handover.message';


/**
 * Normalize a bypass payload into the event shape the turn already runs on.
 *
 * `FallbackIntent` is the intent every real user turn arrives on. `WelcomeIntent` means "the
 * assistant was just added" and carries no sender or transcript, so a bypass must never claim it.
 *
 * The extra context rides `requestAttributes` rather than a parallel field on the event, because that
 * is already how per-turn context reaches this handler - `CHIME.channel.arn` and `CHIME.sender.arn`
 * arrive the same way. One event type, one set of accessors, and no branch below this function that
 * has to ask which entry it came from.
 */
export function bypassToLexEvent(req: TurnRequest): LexEvent {
  return {
    // The handler decodes the transcript (Amazon Chime SDK delivers it percent-encoded), so encode
    // here to keep the round trip lossless. Passing raw text would corrupt any message containing a
    // literal '%' and throw outright on a malformed escape.
    // `?? ''` BECAUSE `encodeURIComponent(undefined)` IS THE STRING "undefined". A reference-only
    // handover carries no text by design, so this field is legitimately absent on that entry - and
    // without the guard the receiving turn was handed the four-character word "undefined" as the
    // person's message. Measured: it classified that string, landed on `general`, and the assistant
    // replied "it looks like your message came through empty" - which was true, and arrived by a route
    // nothing would have flagged, because a non-empty string is what every downstream check tests for.
    inputTranscript: encodeURIComponent(req.userMessage ?? ''),
    sessionState: { intent: { name: 'FallbackIntent' }, sessionAttributes: {} },
    requestAttributes: {
      'CHIME.channel.arn': req.channelArn,
      'CHIME.sender.arn': req.senderArn,
      [FLOW_ENTRY_ATTR]: FLOW_ENTRY_VALUE,
      ...(req.userMessageId && { [BYPASS_MESSAGE_ID_ATTR]: req.userMessageId }),
      ...(req.flowReceivedAt !== undefined && { [BYPASS_FLOW_RECEIVED_ATTR]: String(req.flowReceivedAt) }),
      ...(req.relayedVia && { [BYPASS_RELAYED_VIA_ATTR]: req.relayedVia }),
      ...(req.relayedVia && req.relayedStepUp && { [BYPASS_RELAYED_STEP_UP_ATTR]: req.relayedStepUp }),
      ...(req.targeted !== undefined && { [BYPASS_TARGETED_ATTR]: req.targeted ? '1' : '0' }),
      ...(req.attachment && { [BYPASS_ATTACHMENT_ATTR]: JSON.stringify(req.attachment) }),
      ...(req.answersTaskId && { [BYPASS_ANSWERS_TASK_ATTR]: req.answersTaskId }),
      ...(req.botArn && { [BYPASS_BOT_ARN_ATTR]: req.botArn }),
      ...(req.correlationId && { [BYPASS_CORRELATION_ATTR]: req.correlationId }),
      ...(req.battleContext && { [BYPASS_BATTLE_ATTR]: JSON.stringify(req.battleContext) }),
      ...(req.trigger && { [BYPASS_TRIGGER_ATTR]: req.trigger }),
      ...(req.handedOverIntent && { [BYPASS_HANDED_INTENT_ATTR]: req.handedOverIntent }),
      // Stringified because request attributes are a string map. Read back with a finite-number guard
      // on the other side, so a malformed value is an absent instant rather than a NaN latency.
      ...(req.triggerAtMs !== undefined && { [BYPASS_TRIGGER_AT_ATTR]: String(req.triggerAtMs) }),
      // JSON, because it is a record. Read back with a shape guard: a malformed value must yield NO
      // triage context rather than a half-parsed one, which would make the reply unmatchable and, if
      // the visibility were the part that went missing, would show private work to the room.
      ...(req.triage?.ids.length && { [BYPASS_TRIAGE_ATTR]: JSON.stringify(req.triage) }),
      ...(req.amendedFold ? { [BYPASS_AMENDED_FOLD_ATTR]: String(req.amendedFold) } : {}),
      ...(req.foldedMessageIds?.filter(isDeclarableValue).length
        ? { [BYPASS_FOLDED_IDS_ATTR]: req.foldedMessageIds.filter(isDeclarableValue).join(',') }
        : {}),
      ...(encodeFoldedIntents(req.foldedIntents) ? { [BYPASS_FOLDED_INTENTS_ATTR]: encodeFoldedIntents(req.foldedIntents) } : {}),
      ...(req.userContent ? { [BYPASS_USER_CONTENT_ATTR]: req.userContent } : {}),
      ...(req.stopEvaluation && { [BYPASS_STOP_EVAL_ATTR]: JSON.stringify(req.stopEvaluation) }),
      ...(req.placeholderMessageId && { [BYPASS_PLACEHOLDER_ATTR]: req.placeholderMessageId }),
      ...(req.handedOverFrom && { [BYPASS_HANDOVER_ATTR]: req.handedOverFrom }),
      ...(req.handoverMessageId && { [BYPASS_HANDOVER_MESSAGE_ATTR]: req.handoverMessageId }),
    },
  };
}


/**
 * The battle coordination context, or undefined on an ordinary turn.
 *
 * Malformed JSON yields undefined, which degrades the turn to an ordinary one rather than dropping
 * it. That is the safe direction here: an answer without duel framing is recoverable; silence is not.
 */
export function bypassBattleContext(event: LexEvent): BattleTurnContext | undefined {
  const raw = event.requestAttributes?.[BYPASS_BATTLE_ATTR];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as BattleTurnContext;
    return parsed && typeof parsed.battleId === 'string' && parsed.battleId ? parsed : undefined;
  } catch {
    console.warn('[Router] battle context is not valid JSON; running as an ordinary turn');
    return undefined;
  }
}


/**
 * A TURN THAT ARRIVED THROUGH AMAZON LEX CARRIES ONLY WHAT LEX SENDS. The `AE.*` attributes are this
 * system's own declarations about a turn it dispatched to itself, and only `bypassToLexEvent` writes them.
 */
export function withoutDeclaredTurnAttributes(event: LexEvent): LexEvent {
  const attributes = event.requestAttributes;
  if (!attributes || !Object.keys(attributes).some((k) => k.startsWith('AE.'))) return event;
  return { ...event, requestAttributes: Object.fromEntries(Object.entries(attributes).filter(([k]) => !k.startsWith('AE.'))) };
}


/** True when the channel flow invoked this turn rather than Lex. */
export function isFlowEntry(event: LexEvent): boolean {
  return event.requestAttributes?.[FLOW_ENTRY_ATTR] === FLOW_ENTRY_VALUE;
}


/**
 * HOW A RELAYED TURN'S MESSAGE ARRIVED (`TurnRequest.relayedVia`), read only on the flow's own entry, which alone sets it after
 * its strict read of the relay's message (`relayedTurnOf`), and only as one of `relayVias`. Absent on every other turn.
 */
export function relayedViaOf(event: LexEvent): RelayVia | undefined {
  return isFlowEntry(event) ? relayViaOf(event.requestAttributes?.[BYPASS_RELAYED_VIA_ATTR]) : undefined;
}

/**
 * WHETHER THE TURN SAYS IT WAS RELAYED AT ALL: the relayed-via attribute is present with any value, on any entry. A decision reads
 * this beside `relayedViaOf`, so a turn that says it was relayed by a transport this function does not carry, or says so on an
 * entry that is not the flow's, is held to the step-up rather than read as typed.
 */
export function claimsRelayed(event: LexEvent): boolean {
  const raw = event.requestAttributes?.[BYPASS_RELAYED_VIA_ATTR];
  return raw !== undefined && raw !== null && raw !== '';
}


/**
 * HOW A RELAYED TURN'S ROUTE WAS STEPPED UP (`TurnRequest.relayedStepUp`): read as `relayedViaOf` is, only on a relayed turn the flow
 * entered, and only as one of `STEP_UP_METHODS`. Absent on every other turn.
 */
export function relayedStepUpOf(event: LexEvent): StepUpMethod | undefined {
  return relayedViaOf(event) ? stepUpMethodOf(event.requestAttributes?.[BYPASS_RELAYED_STEP_UP_ATTR]) : undefined;
}


/** The assistant that handed this turn over, or undefined on a turn that arrived directly. */
export function handedOverFrom(event: LexEvent): string | undefined {
  return event.requestAttributes?.[BYPASS_HANDOVER_ATTR] || undefined;
}


/**
 * The id of the message this turn is answering, from whichever entry it arrived on.
 *
 * A bypass caller declares it as `AE.message.id`. The Lex path is read for `CHIME.message.id` too, but
 * Amazon Chime SDK sends Lex no message id (the three request attributes are the channel, the sender and
 * the platform), so on a Lex turn this is normally undefined and the id is resolved from the channel. ONE accessor, because reading only the
 * Lex form silently yields `undefined` on every bypass - which does not fail, it just records a task
 * response with no message behind it (ADR-024 D5), and the gap only shows up much later as a chain
 * nobody can trace back to what answered it.
 *
 * EXPORTED SO THE RESOLUTION CAN BE EXECUTED RATHER THAN READ. Two things key off this - the one
 * handover per message claim and the reference a handover carries - and both are silently inert rather
 * than broken when it returns `undefined`: the claim skips, and a redelivery buys a second model turn.
 * A test that reads the call site cannot tell a populated key from a blank one, so it is asserted by
 * calling it with each entry's own attributes (`delegation-sits-after-drift-and-before-the-claim`).
 */
export function inboundMessageId(event: LexEvent): string | undefined {
  return event.requestAttributes?.['CHIME.message.id']
    || event.requestAttributes?.[BYPASS_MESSAGE_ID_ATTR]
    || undefined;
}


/**
 * Did this turn arrive because another assistant handed it over?
 *
 * The depth bound for delegation reads this, and the attribute it reads already travels: the bypass
 * envelope carries `trigger`, and both handover producers set it. So the bound costs nothing new and
 * cannot be lost by a caller forgetting to pass a depth.
 *
 * TASK HANDOVER COUNTS TOO, deliberately. A message routed to the assistant that owns the work it
 * answers is also a turn somebody else started, and letting that one delegate onward would reopen the
 * cycle through a second door.
 */
export function arrivedByHandover(event: LexEvent): boolean {
  return event.requestAttributes?.[BYPASS_TRIGGER_ATTR] === 'handover';
}


/**
 * A RECAP FOR SOMEBODY WHO WAS JUST ADDED TO THE CONVERSATION (`lib/join-recap.ts`).
 *
 * Asked for by the share, answered here as an ordinary turn by the room's primary, privately to the new
 * member. Its message is this assistant's own copy rather than anything the person said, so it is a
 * machine-written turn in every branch that asks whether a person is answering something.
 *
 * FLOW ENTRY ONLY. The trigger rides a request attribute, and only `bypassToLexEvent` writes those; a
 * Lex event carrying it is not one this platform produced.
 */
export function isJoinRecap(event: { requestAttributes?: Record<string, string> }): boolean {
  return event.requestAttributes?.[BYPASS_TRIGGER_ATTR] === 'join_recap'
    && event.requestAttributes?.[FLOW_ENTRY_ATTR] === FLOW_ENTRY_VALUE;
}


/**
 * The turn's attachment, or undefined.
 *
 * Malformed JSON yields undefined rather than throwing: an unreadable attachment must degrade to a
 * text turn, never drop the turn. Undefined on the Lex path, which never carries one.
 */
export function bypassAttachment(event: LexEvent): MessageAttachment | undefined {
  const raw = event.requestAttributes?.[BYPASS_ATTACHMENT_ATTR];
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as MessageAttachment;
    return parsed && typeof parsed.fileKey === 'string' && parsed.fileKey ? parsed : undefined;
  } catch {
    console.warn('[Router] bypass attachment is not valid JSON; continuing as a text turn');
    return undefined;
  }
}
