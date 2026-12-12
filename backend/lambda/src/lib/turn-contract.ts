/**
 * The turn contract: the event the router hands the turn processor, the result it returns, the configuration each
 * entry runs it with, and the shapes a long response and a conversation message take. Types only, so a module of
 * the processor imports the contract without importing the core (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 0).
 */
import type { OpenWorkSummaryItem } from './open-work-summary.js';
import type { InteractionKind } from './interaction-kinds.js';
import type { StopEvaluationContext } from './stop-evaluation.js';
import type { TriageTurnContext } from './turn-triage-proposal.js';
import type { Speaker } from './transcript-attribution.js';
import type { ProfileDefinition, AssistantCopy } from './active-profile.js';
import type { StepActionEnv } from './state-actions.js';
import type { ReferentCandidate } from './task-referent.js';
import type { RelayVia } from './relay-vias.js';
import type { StepUpMethod } from './relayed-step-up.js';
import type { StepModelChoice } from './step-models.js';


// ============================================================
// Types
// ============================================================

export interface BattleContextPayload {
  battleId: string;
  round: 1 | 2;
  totalRounds: 2;
  selfBotArn: string;
  rivalBotArn: string;
  /** Round-1: undefined. Round-2: the rival bot's round-1 reply text. */
  rivalReply?: string;
  /** Round-2: the rival bot's round-1 message id. Referenced (never quoted) in the prompt. */
  rivalReplyMsgId?: string;
  /** Originating /battle user message id — referenced in round-1 prompts. */
  originatingMessageId?: string;
  /**
   * A RESUME only: the message holding this side's clarifying question, whose `<!--battlewaiting-->`
   * marker this turn clears (ADR-029). Never a placeholder id - this turn answers on its own
   * placeholder, like every other turn - so it is deliberately not called one.
   */
  clearWaitingMarkerMessageId?: string;
  /**
   * Phase-3 vision-in: the image attachment on the `/battle` turn (from
   * the user message Metadata's `attachment`). Present only when the
   * triggering message carried an image. Each variant decides via
   * resolveVisionBattleAction whether to send a Converse image block
   * (vision-capable model) or reply with visionRejectMessage (text-only).
   */
  imageAttachment?: {
    fileKey: string;
    contentType: string;
  };
  /**
   * THE RIVAL SIDE'S NAME, its profile's (`battleSideNames`, DESIGN-SEPARATE-ASSISTANTS §3.7): the one
   * fact about the OTHER side the battle-awareness note and the round-2 rebuttal note need. Nothing about
   * THIS side's variant rides the battle context: the side serves its pinned version, carried as the
   * event's `variantProfile` like any version a turn serves.
   */
  rivalName?: string;
  /**
   * THIS SIDE'S NAME, its profile's as `battleSideNames` settles it (`BattleSide.displayName`), and the only
   * source of the battlestats marker's `name=`. The client lets that field title the scorecard column. Both
   * pinned versions are usually versions of the live assistant, so when the two names match the challenger's
   * carries its `battleAltName` marker and the columns differ. Absent when no name resolves; the client then
   * shows the bot's name.
   */
  selfName?: string;
  /**
   * THIS SIDE NAMES THE CONVERSATION: the room's own assistant, never a duel's alt. A duel's first message is often the
   * conversation's first, so the side that moderates the room names it from the battle prompt, the way any
   * first turn does; the alt is a transient member and is never asked.
   */
  namesConversation?: boolean;
}


export interface AsyncProcessorEvent {
  /**
   * THE ROOM'S OWN ASSISTANT NAMES THE ROOM, AND DOES NOTHING ELSE (`conversation-name.ts`): dispatched by the router, as
   * the room's primary, when a person's message the room is still unnamed for went to an assistant that does not
   * moderate it. The processor derives the title from `userMessage` on that primary's own session and renames the room
   * if it still carries the placeholder; it answers nothing and takes no turn lock.
   */
  nameRoom?: boolean;
  /**
   * FALSE WHEN THE ASSISTANT ANSWERING THIS TURN DOES NOT NAME THE ROOM: it is not the room's primary, so it does not
   * moderate the room, and the router has asked the primary to name it instead (`nameRoom`). Absent: the turn names
   * the room as before.
   */
  namesConversation?: boolean;
  /**
   * AN IDLE ASSISTANT TAKING UP A TASK ASSIGNED TO IT (ADR-063 decision 5), dispatched by the router: the task and the state
   * it was ready in, ids only. The processor reads the task again, claims the entry, and runs the state's own step.
   */
  taskPickup?: { taskId: string; state: string };
  /**
   * An event workflow's `agent` step (ADR-061 decision 8), dispatched by the router. Ids and the conversation's
   * fields only: the step itself is read from the platform's workflow by name (`runEventAgentStep`).
   */
  eventStep?: {
    /** The version the run started on, handed back with the step's outcome (ADR-067 stage 2). */
    origin?: import('./task-tracking.js').RunOrigin;
    /** An intent's run only: the task its own step opened, handed back so the router reads that row. */
    runTaskId?: string;
    /** `task-reopened` only: the task that reopened, and which reopen. */
    reopened?: { taskId: string; n: number };
    /** `event-received` only: the rule that matched and its window, handed back so the run goes on in its room. */
    ruleEvent?: import('./event-workflow.js').RuleEventRef;
    /** A meeting's events only: the meeting, handed back so the run's natural key is computed again. */
    meeting?: { meetingId: string };
    /** The run's process (SPEC-PROCESSES P2), handed back as it came. */
    process?: { id: string; name: string; edition?: string; ownerTeam?: string; received?: string };
    /** The run's workflow's hash (WT60), stamped on the step's message. */
    workflowHash?: string;
    /** What started the run (WT118), stamped on the step's message. */
    runTrigger?: import('./task-tracking.js').RunTrigger;
    /** A turn another assistant's run asked this assistant for (WT118). */
    asked?: import('./asked-turn.js').AskedTurn;
    runKey: string;
    workflow: string;
    step: string;
    event: import('./event-workflow.js').WorkflowEvent;
    eventPerson?: string;
    subject?: string;
    /** An invitation's events only: the invitation the router verified, and the inviter its record names. */
    invitationId?: string;
    inviter?: string;
    /** `alarm-state-changed` only: the alarm and the state it entered, as the router read them back from CloudWatch. */
    alarm?: import('./event-workflow.js').AlarmChange;
    values: Record<string, string>;
    /**
     * An invitation's events only: what a narrowed step's prompt reads as data (ADR-061 decision 8, rule 6), the names
     * and the reason the invitation's record carries, and the epoch second a proposal it drafts may not outlive.
     */
    promptValues?: Record<string, string>;
    proposalNotAfter?: number;
    /** The run's moves before this step, carried on to the archive with its message. */
    transitions?: Array<{ step: string; outcome: string }>;
    /**
     * The participant roles the step names or that confer a brief or a template, each role's holders as the router read
     * them from the context row (AppInstanceUser ARNs), and the conversation's type. The processor keeps only holders the
     * live roster still holds before it addresses or names anyone.
     */
    roles?: Record<string, string[]>;
    conversationType?: string;
  };
  /**
   * A `prompt` welcome's turn (SPEC-WELCOME-AND-CONTEXT FR24), dispatched by the router after the structured opening.
   * Present, the processor runs it alone (`runWelcomePromptTurn`): no placeholder, one post on success, nothing on a
   * fallback.
   */
  welcomePrompt?: import('./welcome-prompt-turn.js').WelcomePromptRequest;
  /**
   * A recorded meeting's summary (SPEC-ASSISTANT-MEETINGS FR66), dispatched by the router once its transcript is written, to
   * the room's owning assistant. Present, the processor runs it alone (`runMeetingSummaryTurn`): it posts nothing, records
   * the turn against the ended card and hands the summary back to the router.
   */
  meetingSummary?: import('./meeting-summary-turn.js').MeetingSummaryTurnRequest;
  /**
   * The sender's own language (ADR-062 decision 4): a declared tag the router read from the user-profile store with the
   * reply preferences. Read by the turn's resolver as `person:preferredLanguage`, only for a message addressed to them.
   */
  preferredLanguage?: string;
  /**
   * An event workflow's `send` of a `fill: voice` template whose reader's language has no written variant (ADR-062
   * decision 4), handed over by the router because the render is a model call on the assistant's own session. Ids,
   * the template's name, the run's own values and the languages the router's order chose: the template is read by
   * name through the same selection, so a payload never supplies words.
   */
  voiceSend?: {
    runKey: string;
    workflow: string;
    step: string;
    event: import('./event-workflow.js').WorkflowEvent;
    template: string;
    values: Record<string, string>;
    /** The people it is targeted at; empty for the room. */
    to: string[];
    /** The fields bound as mentions, which the template's audience check reads. */
    mentions?: string[];
    /** The reader's language, a declared tag: the order's first. */
    target: string;
    /** The first written language in the order: the fallback's text. */
    writtenLanguage: string;
    transitions?: Array<{ step: string; outcome: string }>;
    /** The run's version and workflow hash (WT60), stamped on the message the voice send posts. */
    origin?: import('./task-tracking.js').RunOrigin;
    workflowHash?: string;
    /** What started the run (WT118), stamped on the message the voice send posts. */
    runTrigger?: import('./task-tracking.js').RunTrigger;
    /** The run's process (SPEC-PROCESSES P8), which the message's out-of-band record carries. */
    process?: { id: string; name: string; edition?: string; ownerTeam?: string; received?: string };
  };
  /**
   * SAY THE TURN FAILED, AND NOTHING ELSE.
   *
   * Set by the recovery handler once a died turn has exhausted its retries. It runs the cheapest
   * path this processor has - no model call, no tools, no retrieval - because it runs after three
   * failures of the expensive one and its whole job is to succeed where that did not.
   *
   * It exists so the apology comes from the ASSISTANT rather than from a shared recovery function:
   * messages in a conversation come from assistants, and a recovery function that spoke would need
   * channel-send across every classification and would carry none of this deployment's voice.
   */
  announceFailure?: boolean;
  /**
   * WHICH ATTEMPT AT THIS TURN THIS IS, set by the recovery handler when it re-dispatches a turn
   * that died. It arrived here already - the recovery spreads the whole failing payload - but only
   * as an untyped passenger, so nothing on this side could key on it. The delivery dedup key does
   * (`deliveryCorrelationId`): without it every retry claimed the id the dead turn already held and
   * was dropped as a duplicate, which made the retry budget inert.
   */
  turnAttempt?: number;
  channelArn: string;
  correlationId: string;
  userMessage: string;
  userName?: string;
  /**
   * The sender's resolved display name, forwarded by the router (Cognito, cached). Used ONLY for the
   * first-turn greeting (see firstTurnGreetingDirective); distinct from `userName`, which is a
   * host-stamped metadata field carrying a "do not address by name in normal replies" instruction.
   */
  senderDisplayName?: string;
  /**
   * THE CONVERSATION'S CLASSIFICATION, read by the dispatcher from the channel's immutable tag.
   *
   * The one classification this turn runs at: grounding scope, the queue and handover records, the
   * battle round and the analytics row all read it. There is no per-person value to prefer over it,
   * because a person's credential cannot reach a channel above their clearance.
   */
  classification: string;
  /**
   * THE CALLER CLEARANCE IN FORCE WHEN THE ROUTER RESOLVED THIS TURN.
   *
   * Declared by the router, never re-derived downstream. Forwarding it is what lets the analytics row
   * carry a historical fact rather than a value somebody looks up later and gets the current answer to.
   *
   * NOT `classification`, which is the conversation's.
   */
  userClearance?: string;
  /** Every classification the caller holds when the router resolved this turn (ADR-073); `userClearance` is the default among them. */
  userHeld?: string[];
  /**
   * Attachment-in (image OR document) on the current turn, from the triggering message
   * Metadata's `attachment`. The standard processor fetches it and attaches a Converse
   * image/document block. Populated on the direct-invoke paths (@all); the Lex path does
   * not carry it.
   */
  attachment?: {
    fileKey: string;
    contentType?: string;
    name?: string;
  };
  taskId?: string;
  taskType?: string;
  /**
   * The router CREATED this task on this turn (as opposed to resuming an active one). This is the
   * task's OPEN edge, declared by the one component that knows it happened: without it the analytics
   * record never carries a from-less transition, `turn_events` never gets a `task_opened` row, and
   * `v_task_resolution.opened_at` is NULL for every task - the task-resolution unit tests synthesized
   * the from-less edge that no producer emitted, and the e2e against a live deployment is what caught it.
   */
  taskCreated?: boolean;
  /**
   * EVERY PIECE OF THIS PERSON'S OPEN WORK THIS MESSAGE MIGHT BE ABOUT (ADR-024 D7).
   *
   * `taskId` above is the router's assumption, ranked from facts about the WORK. This is the set it
   * was chosen from, sent only when there was more than one, so the turn - which has the message the
   * ranking never saw - can name a different one or ask which was meant.
   *
   * A CLOSED SET built by the router from this person's own partition in this conversation. It is
   * what bounds a redirect, so nothing downstream may add to it.
   */
  referentCandidateIds?: string[];
  /**
   * The same set, as much of each row as a chooser needs: what the person asked for, what type of
   * work it is, and where it has got to. Sent alongside the ids so the turn can NAME the options
   * when it has to ask which was meant - "the headcount one or the onboarding one" rather than two
   * opaque ids.
   *
   * A PRIVATE ROW TRAVELS WITHOUT ITS WORDS. The router strips the excerpt before sending, so the
   * words of a targeted request are not carried into a turn whose reply the room can read. What is
   * left - that it exists, its type and state - is what that person already sees in their own list.
   */
  referentCandidates?: ReferentCandidate[];
  botArn: string;
  conversationHistory?: Array<{ role: 'user' | 'assistant'; content: string }>;
  senderArn?: string;
  // NOTE: a reply's visibility is NOT passed in. `handleLongResponse` reads the
  // placeholder message's actual `Target` (what Chime set based on whether the
  // inbound was targeted) and mirrors it onto the continuation chunks. The
  // caller cannot know the inbound's target (Chime does not surface it to Lex),
  // so any caller-supplied target would be a guess - which is exactly the UF-2
  // over-targeting bug. The placeholder is the ground truth.

  /**
   * Domain grounding. Forwarded by
   * router-agent-handler from the channel's Metadata. `domainContext` = the current plan
   * (primary grounding — title + work items); `otherContexts` = the user's other plans/contexts
   * (title/slug only) for disambiguation. Rendered into the system prompt via
   * `formatDomainContextForPrompt`. Absent on non-plan turns ⇒ no injection.
   */
  domainContext?: unknown;
  otherContexts?: unknown;
  /** Participant roster — owner + shared members for a SHARED
   *  plan, so the assistant is multi-participant aware + can assign work items. A per-session snapshot of
   *  the plan's access list, NOT authoritative. Absent for solo plans. */
  participants?: unknown;
  /** The people and other assistants in the conversation, forwarded by the router when it read the roster
   *  for this turn (`lib/who-is-here.ts`). Absent means the turn has no who-is-here section. */
  whoIsHere?: unknown;
  /** The conversation's type as its context row records it (ADR-053), forwarded with the host grounding. */
  conversationType?: string;
  /** The alarm this conversation watches, as its context row records it, forwarded with the host grounding. */
  watchedAlarm?: string;
  /**
   * THE CONVERSATIONS THIS ONE THREADS WITH, as the context row names them, UNCHECKED (DESIGN-WORKFLOWS-AND-TASKS section 6).
   * The processor reads each one's members as the turn's assistant before any of their summaries is read.
   */
  threadRelatives?: Array<{ channelArn: string; relation: 'parent' | 'child' }>;
  /** Host i18n: the user's chosen site language (e.g. "en"/"zh"); the assistant replies in it. */
  userLanguage?: string;
  /** Free-text participant profile (the user's stated preferences/working style) — personalizes replies. */
  participantProfile?: string;
  /**
   * The asker's reply preferences as registry value keys, attached by the router at dispatch. The
   * processor renders the registry's own instructions for them (`replyPreferencesDirective`).
   */
  replyPreferences?: Record<string, string>;
  /**
   * What the router did about preferences on THIS turn (set, could not resolve, or listed), so the
   * assistant says it in its own voice. Absent on every other turn.
   */
  preferenceTurn?: import('./reply-preferences-runtime.js').PreferenceTurn;
  /** What the router's drift comparison decided for this turn; recorded on the analytics record. */
  subjectDecision?: { decision: 'same' | 'new' | 'skipped'; distance?: number };
  /** The question a declined drift offer held; this turn answers it first (held-question.ts). */
  heldQuestion?: { messageId: string; text: string };
  /**
   * WHAT CAUSED THIS TURN (`TurnRequest.trigger`), forwarded by the router.
   *
   * 'user' is a person's message; 'orchestrator' is the platform driving a turn - a battle round 2, a
   * repair. It rides the analytics record so the latency ledger can record it, because "how long did
   * this take" means something different for the two: one is a person waiting, the other is not.
   * Absent ⇒ treated as a user turn, which is what every path did before this existed.
   */
  trigger?: InteractionKind;
  /** When the cause happened, epoch ms. See `AnalyticsMetadata.triggerAtMs`. Absent is legal. */
  triggerAtMs?: number;
  /**
   * HOW THE TURN ENTERED (`TurnRequest.entry`), forwarded by the router, which is the only component
   * that can tell: both entries converge on it.
   *
   * `'lex'` is Amazon Chime SDK invoking the assistant's Amazon Lex bot, `'flow'` is the channel flow
   * invoking the router directly. The two are different code paths with different work in front of
   * the first frame, so "how long did this take" is not comparable across them and the ledger has to
   * be able to separate them. Absent means a producer that predates the field, never a default: a
   * guessed entry would put the difference being measured into the measurement.
   */
  entry?: 'lex' | 'flow';
  /**
   * HOW A RELAYED TURN'S MESSAGE ARRIVED (`TurnRequest.relayedVia`), forwarded by the router from the flow's strict read: a text,
   * an email reply or a call's line. Absent for a typed message. Recorded beside the entry (`messages.relayed_via`).
   */
  relayedVia?: RelayVia;
  /**
   * HOW A RELAYED TURN'S ROUTE WAS STEPPED UP (`TurnRequest.relayedStepUp`): `code` or `link`. Absent for a relayed turn that was
   * not, and for a typed message. Recorded beside `relayedVia` (`messages.relayed_assurance`, `messages.relayed_step_up`).
   */
  relayedStepUp?: StepUpMethod;
  /**
   * THIS IS A TRIAGE TURN (ADR-033): the queued messages it is reading, and what the work it creates
   * may be seen by.
   *
   * Its `userMessage` is a prompt rather than anything a person wrote, and its reply is parsed as a
   * triage proposal rather than posted as an answer. This travels separately from the prompt because
   * the parse must key on what was actually queued, and because the visibility was decided from
   * message targeting that the prompt does not carry.
   */
  triage?: TriageTurnContext;
  /**
   * How many times this turn has already folded in an amendment. Bounds the fold the way the pass
   * count bounds the triage chain: a person who keeps amending must not hold a turn indefinitely.
   */
  amendedFold?: number;
  /**
   * THE QUEUED MESSAGES THIS TURN'S ANSWER ADDRESSES, declared by the fold that rolled them in.
   *
   * See `TurnRequest.foldedMessageIds` for why this is a recorded fact rather than an inference, and
   * why ADR-033's objection to marking a queued message with "the answer that addressed it" does not
   * apply to it. Stamped onto the answer as `answeredQueued`, folded to `messages.answered_queued`
   * at archival, and turned into one labeled exchange per id.
   */
  foldedMessageIds?: string[];
  /**
   * THE INTENT EACH FOLDED MESSAGE WAS CLASSIFIED AS WHEN IT QUEUED, by message id (ADR-064 decision B), accumulated
   * across folds like `foldedMessageIds`. Declared on the answer (`answeredQueuedIntents`) so each folded message's
   * exchange carries its own intent rather than the answer's.
   */
  foldedIntents?: Record<string, string>;
  /**
   * This run already waited once for a reading (`parkTurnForReading`) and was resumed. It does not
   * wait again, so an answer is delayed by at most one reading per run.
   */
  parkedOnce?: boolean;
  /**
   * THIS TURN IS THE JUDGED HALF OF A `/stop` (ADR-033). Its reply is a QUESTION - what to do with
   * the held work - so it must not be stamped `final`: a question does not end the person's wait,
   * and folding it into the completion metrics would close a turn on a message carrying no answer.
   * The same rule the triage proposal already follows.
   */
  stopEvaluation?: StopEvaluationContext;
  /**
   * THE PERSON'S OWN WORDS, when `userMessage` is a contract assembled around them.
   *
   * The amendment fold sets this. `triage` and `stopEvaluation` carry the same thing in their own
   * shapes, because each was fixed where it was found; all three are read by the same one line in
   * the processor, which is the place to look before adding a fourth.
   */
  userContent?: string;
  /** Geography routing signal (SPEC-CONTEXT-AWARE-MODEL-ROUTING) — the geo segment for this turn;
   *  `segment.country === 'CN'` routes to the Chinese model + reply. Absent ⇒ today's routing. */
  segment?: { country?: string; region?: string; lat?: number; lng?: number };

  // Multi-turn task continuation
  isTaskContinuation?: boolean;
  /** The only moves this turn may take on a task another person holds, where the requester's message reached it (WT114). */
  requesterMoves?: string[];

  // /battle resume: update THIS existing placeholder instead of polling
  // for a fresh one by correlationId. Set by the continuation router so
  // a resumed bot reuses its "waiting" message (no orphan; the cleared
  // battlewaiting marker is the frontend's "waiting ended" signal).
  placeholderMessageId?: string;
  /**
   * The PUBLIC message a broadcast answer was posted to, set at RUNTIME by
   * `finalizePlaceholderResponse` - never by a dispatcher.
   *
   * The broadcast branch posts a new public message and answers onto THAT, but the correlation
   * mapping still points at the private placeholder, and it is deliberately write-once (duplicate
   * detection depends on that) so it cannot be re-pointed. Without this the error path resolved the
   * placeholder and wrote its notice there, leaving the public bubble - posted with a bare "..." -
   * empty in the room for good.
   */
  broadcastMessageId?: string;
  /**
   * This turn resumed a chain an assistant was holding, so deliver it as the NORMALIZED PAIR: the
   * answer UNTARGETED, the acknowledgement TARGETED at the person who spoke.
   *
   * Set when the turn resumes a chain this assistant owns (`resumedOwnChain` in the handler). Which of
   * the two the placeholder already is depends on how the person's message arrived - Amazon Chime SDK
   * gives a Lex reply the inbound's targeting - so the processor reads the placeholder's real `Target`
   * and posts whichever message is missing. It does NOT mean "post a second message": on an untargeted
   * inbound the placeholder is already the public answer, and it is the receipt that gets one.
   *
   * A duel is a comparison and its answers have to be public to be one; a task step's result belongs to
   * the conversation for the same reason. Continuation chunks follow the message the answer is in, so a
   * long answer does not end up half public.
   */
  broadcastAnswer?: boolean;
  /**
   * Somebody else already gave the person their receipt, so this turn owes only the answer.
   *
   * The handover case (rule 3): the assistant the person ADDRESSED does not own the chain, so it
   * acknowledges with copy of its own - saying the message was passed to the assistant whose work it is
   * - and hands the turn over. The owning assistant then answers. Without this the person gets two
   * receipts for one message, the second of them contradicting the first about who is acting.
   *
   * Only meaningful alongside `broadcastAnswer`: the answer is still untargeted, it is the receipt that
   * is already spoken for.
   */
  suppressAcknowledgement?: boolean;
  /**
   * Text to KEEP above the answer when this turn's placeholder is a real message rather than a
   * throwaway "One moment...".
   *
   * The welcome path is the case that needs it. A drift-spawned conversation quotes the question that
   * started it ("You asked: > …") and then answered nothing, so the person had to retype it. The
   * welcome now IS the placeholder — it carries the `<!--corr:-->` marker and this processor resolves
   * and updates it — but a plain update REPLACES content, which would throw the orientation copy away
   * (company, access line, example prompts) to show the answer. Prepending keeps both: the welcome
   * stays, the answer arrives underneath it.
   *
   * Absent on every ordinary turn, where the placeholder is disposable and replacing it is correct.
   */
  messagePrefix?: string;

  // Intent classification (passed from agent handler for analytics)
  intent?: string;
  intentConfidence?: string;
  /**
   * How the router decided which open item this message answers (ADR-035): `reference` when the
   * person named it with `#<n>`, `ranked` when it was ranked from their open work. Absent when nothing
   * was waiting on them. Recorded so the share of named replies, and whether they cut the asked round
   * trips, is measurable.
   */
  taskResolution?: 'reference' | 'id' | 'ranked';
  /**
   * How the router's classifier placed the message against the open work (`routedAsOf`, task-continuity.ts):
   * `continues_task` or `own_intent`. Absent when no open work was offered. Recorded on the turn (`AnalyticsMetadata.routedAs`).
   */
  routedAs?: 'continues_task' | 'own_intent';
  /** How many open items the person may answer here, counting this turn's (ADR-035). */
  openItemCount?: number;
  /**
   * What the intent classification cost, in ms, as measured by the ROUTER.
   *
   * Carried on the dispatch rather than re-derived because the classifier runs before the
   * placeholder is minted and the processor never sees it. ABSENT on the pre-LLM fast paths and on
   * an orchestrator-dispatched rebuttal, neither of which asks a model for a label - so a null here
   * means "no classification was bought", not "not measured".
   */
  classifierMs?: number;
  /**
   * The ROUTER leg: its handler entry to the moment it handed this turn off, on one clock.
   *
   * The span that sits in front of the placeholder and is therefore inside TTFF. Distinct from
   * exchanges.inbound_ms, which is cross-clock and spans the channel flow, Lex AND this handler as a
   * single figure - useful as a bound, useless for deciding which of them to fix. classifierMs is a
   * SUB-STEP of this, not a sibling.
   */
  routerMs?: number;
  /**
   * WHERE INSIDE THE ROUTER LEG THE TIME WENT: one instant per boundary of the pre-placeholder path
   * (lib/router-steps.ts), from which the durations are derived at read.
   *
   * Carried for the same reason `routerMs` is - the processor cannot see any of it - and stamped
   * from the same instant, so the log's first-to-last span IS `routerMs`. Instants rather than
   * durations so the two can be checked against each other and against the ledger's outer bracket;
   * a stamped duration can only be believed.
   */
  routerSteps?: { step: string; at: number }[];
  /** When the channel flow received the message (standard path only). See TurnRequest. */
  flowReceivedAt?: number;
  deliveryOption?: string;

  // Per-intent response shaping. Forwarded by the router from the
  // intent pack; the processor clamps `maxTokens` to the classification's token limit + reasoning floor. Absent ⇒
  // the processor's default budget.
  responseSettings?: { maxTokens?: number; verbosity?: 'tight' | 'normal' | 'long'; contactForm?: string };

  // P4 config attribution. The handler has the intent pack, so it forwards the pack's version (short
  // hash of the raw pack JSON, or 'default'); the processor combines it with the persona it resolves
  // into a `configId`. Absent ⇒ the processor treats the pack as 'default'.
  intentPackVersion?: string;

  // Intent-based model override (resolved by model-resolver or experiment-manager)
  resolvedModel?: string;
  fallbackModel?: string;

  // The resolved experiment variant's IMAGE model (ImageGenModelKey), when an image_generation
  // experiment binds this turn. Serves the variant's image model in the NORMAL (non-battle) flow,
  // parallel to `resolvedModel` for text. Absent ⇒ the served version's image route is used.
  resolvedImageModelKey?: string;

  // A/B experiment tracking
  experimentId?: string;
  variantId?: string;

  /**
   * The assigned variant's FULL profile version, for a `profileRef` variant (SPEC-PORTABLE §6).
   *
   * A variant is not a model. `resolvedModel` alone cannot express the experiment §6 exists for — two
   * versions differing ONLY in `tools`, or in persona, or in classifier mode — because both sides would
   * resolve to the same model and the comparison would report no difference for a reason that has
   * nothing to do with what was varied. Resolved ONCE by the router (or the battle fan-out) and stamped
   * here, so the worker performs no second resolution.
   *
   * Absent ⇒ the worker resolves the profile's own ACTIVE version exactly as before. Serving this never
   * touches the warm-container profile cache (which is keyed by profile NAME), or the next ordinary turn
   * on the same container would inherit the variant's persona and tools.
   */
  variantProfile?: ProfileDefinition;

  /**
   * The parameter version `variantProfile` is, from the pin that chose it (`ExperimentResolution.variantVersion`).
   *
   * A definition does not carry its own number, so without this a turn served from a pinned version was
   * attributed with no `profileVersion`, though the pin knew it. Absent ⇒ the turn's attribution leaves the
   * number out; it is never inferred.
   */
  variantVersion?: number;

  // /battle invocation (SPEC-BATTLE.md). When set, this invocation
  // is part of an /battle fan-out — the system prompt is augmented with
  // battle-mode constraints, the variant config may override the model,
  // and the final state is recorded in BattleStateTable so the
  // orchestrator can fire round-2 once all bots are terminal.
  battleContext?: BattleContextPayload;

  /**
   * THIS TURN CLAIMED, SO IT OWES THE QUEUE A DESCRIPTION OF WHAT IT IS ANSWERING (ADR-033).
   *
   * A drain judges, per queued message, whether it AMENDS the work already running, and can only do
   * that if something named the message that work came from. The router decides who owes the record -
   * it is the component that claims - and the processor writes it, because resolving the id costs a
   * channel read that has no business in front of the first frame.
   *
   * Absent means this turn owes nothing: it did not claim, or the turn queue is off.
   */
  rememberHolder?: boolean;
  /**
   * What this turn's reply DECLARES it answers, when that is not `userMessageId`: a handed-over turn
   * answers the handover message, which is where its work started (lib/assistant-handover.ts).
   */
  answersMessageId?: string;
  /**
   * The id of the message this turn is answering, WHEN THE ROUTER ALREADY HAD IT - declared by a
   * bypass caller, or resolved for a task row. Absent means no component has paid for it yet, and the
   * processor resolves it itself if it needs it.
   */
  userMessageId?: string;

  /**
   * GROUNDING DOES NOT RIDE THE DISPATCH (ADR-001 + ADR-002, ADR-017).
   *
   * The retrieved chunks and the conversation's running summary used to be fetched by the router and
   * forwarded here, on the reasoning that the router was the component with data-plane access. It is
   * not: both reach Aurora through the same non-VPC `data-plane-client` invoke, which this processor
   * can make too. What the arrangement did buy was two data-plane round trips in front of the first
   * frame, inside TTFF, for context nothing reads until the model call.
   *
   * So the processor fetches its own, via `resolveTurnGrounding` (`lib/turn-grounding.ts`), from the
   * fields already on this event: `channelArn`, `classification`, `intent` and `userMessage`.
   */
}


export interface AsyncProcessorResult {
  success: boolean;
  response?: string;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  latencyMs?: number;
  error?: string;
}


export interface AsyncProcessorConfig {
  /**
   * DRAW A STEP'S IMAGE (ADR-064 decision E): the processor's image path, bound to this turn, which the `generate_image`
   * step action runs on entering a step that produces an image. Absent where this turn cannot generate one.
   */
  generateImage?: StepActionEnv['generateImage'];
  /**
   * THE MODEL A STEP RUNS ON WHEN THE TASK ENTERS IT MID-TURN (ADR-064 decision B): an advance into a step the version's
   * route overrides, or into a step that delivers the intent's work, moves the rest of the turn's Converse loop onto that
   * step's model, so the confirming turn that starts generating answers on the intent's route. Undefined
   * keeps the turn's model. Absent where an experiment, a routing rule or a context rule chose the turn's model.
   */
  stepModel?: (taskType: string | undefined, state: string | undefined) => StepModelChoice | undefined;
  /**
   * The open work in this conversation as the `open_work_summary` tool reports it, built from rows the
   * turn already read. Present only on a turn that may offer the tool; absent means it is not offered.
   */
  openWorkSummary?: OpenWorkSummaryItem[];
  /** The alarm this conversation watches, which `read_deployment_health` reads by name beside the deployment's own. */
  watchedAlarm?: string;
  /**
   * THE CONVERSATION THIS TURN IS IN, as a dashboard tool writes it (DESIGN-CONVERSATION-DASHBOARDS): its channel, its
   * classification and the assistant's bot. The tool builds its key from these, never from the model's input.
   */
  conversation?: { channelArn: string; classification: string; botArn: string; assistant: string; language?: string };
  /**
   * PEOPLE PROPOSED FOR THE CONVERSATION'S RUNNING MEETING (`propose_meeting_invites`, `lib/meeting-invite-offer.ts`): present
   * only on a person's turn in a conversation whose meeting runs. The tool records a proposal and posts its card; it adds
   * nobody. Absent, the tool is not offered.
   */
  meetingInvites?: { offer: (input: Record<string, unknown>) => Promise<Record<string, unknown>> };
  /**
   * A PERSON BROUGHT INTO THE CONVERSATION (`propose_person`, `lib/person-request-offer.ts`): present only on a person's turn
   * in a conversation whose type declares `escalation`. The tool records a proposal and posts its card; it brings in nobody.
   * The person's confirm is their own `/person` message. Absent, the tool is not offered.
   */
  personRequest?: { offer: () => Promise<Record<string, unknown>> };
  /**
   * A CALL PROPOSED (`propose_call`, `lib/call-request-offer.ts`, SPEC-TELEPHONY FR9): present only on a person's turn in a
   * conversation whose type relays `call`. The tool records a proposal and posts its card; it dials nobody. The person's confirm
   * is their own message with a `notify.call` directive. Absent, the tool is not offered.
   */
  callRequest?: { offer: (input: Record<string, unknown>) => Promise<Record<string, unknown>> };
  /**
   * A LINK THE PERSON SENT, READ (`read_link`, `lib/link-reader-offer.ts`, DESIGN-URL-FETCH-TOOL): present only on a person's
   * turn whose own message carries a link, where the deployment declares `url-fetch`. The model picks a link by its index.
   */
  linkReader?: { links: string[]; read: (input: Record<string, unknown>) => Promise<Record<string, unknown>> };
  /**
   * THE OWNER'S FREE STARTS AND A REQUEST FOR ONE (`read_owner_availability`, `request_meeting`, `lib/meeting-scheduler-offer.ts`,
   * DESIGN-MEETING-REQUESTS): present only on a person's turn whose version lists the tools; the scheduler answers both.
   */
  meetingScheduler?: import('./meeting-scheduler-offer.js').MeetingScheduler;
  /**
   * A NEW REQUEST MID-TASK (WT106): the multi-step intents the person's message may be opened under as its own task, and
   * the door that opens it. Present only on a task turn of a person's message; absent, `open_new_request` is not offered.
   */
  newRequest?: { intents: string[]; open: (intent: string, request: string) => Promise<{ taskRef?: number } | null> };
  model: string;
  maxTokens: number;
  temperature?: number;
  /**
   * THE SERVING PROCESSOR'S PROFILE NAME (`PROFILE_NAME`), not anything about the turn. It keys the
   * model strategy and scopes the company-context documents this processor may load. Distinct from
   * `AsyncProcessorEvent.classification`, which is the conversation's.
   */
  userType: string;
  /**
   * THE DEPLOYMENT'S OWN WORDS, for the few lines the loop itself has to speak (tenet D11).
   *
   * The loop normally says nothing in its own right - the model's text is the reply. The exception is
   * a turn that produced no text, where something still has to be said, and until now that something
   * was hardcoded English. A configured persona and a conversation held in another language both
   * stopped at this boundary, in the one message a person reads when a turn has gone wrong.
   */
  copy?: AssistantCopy;
  /**
   * THE QUEUED IDS THIS TURN IS READING, when it is a triage turn.
   *
   * Present means the reading tool is offered, with these ids as its enum - so the model selects from
   * exactly this queue rather than naming a message in prose. Absent means an ordinary turn, which has
   * no reading to record.
   */
  readingOf?: string[];
  /** Per-profile tool ALLOWLIST (the active version's `tools`). Gates WHICH registered tools this
   *  assistant may use, intersected with each tool's runtime availability. `undefined` ⇒ all available
   *  tools (legacy/unset — byte-identical to the pre-allowlist behavior). SPEC-ASSISTANT-CONFIG §4. */
  tools?: string[];
  /**
   * THE FAN-OUT THIS TURN MAY RUN (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.1): present only on an answering turn of an
   * intent the version declares a `delegation` block for, with a placeholder to hand over. Present means
   * `delegate_subtasks` is offered; its call is checked against `block` and handed to `dispatch`, which records the
   * fan-out and starts the coordinator. A hand-off ends the loop with the placeholder owned by the coordinator.
   */
  delegation?: {
    block: import('./fan-out-delegation.js').DelegationBlock;
    dispatch: (req: {
      input: import('./fan-out-delegation.js').DelegateSubtasksInput;
      systemPrompt: string;
      usage: { model: string; inputTokens: number; outputTokens: number; modelMs: number; toolMs: number };
      /** The task the turn works and the step the delegate call arrived in, whose declared move the fan-out's settle takes. */
      task?: import('./fan-out-state.js').FanOutTaskStep;
      /** The run, asking step and process the turn's own record would name, carried onto the reply's record. */
      attribution?: Record<string, unknown>;
      /** Each model call so far, with its own model, tokens and prompt cache. */
      steps?: import('./analytics-metadata.js').ConverseStep[];
    }) => Promise<{ handedOff: string } | { refusal: string }>;
  };
  /** Skip the INPUT guardrail for this turn. Set only for orchestrator-triggered follow-on turns that
   *  carry NO NEW user input (a /battle round-2 rebuttal): the user's prompt was already vetted on the
   *  round-1 turn, and re-guarding the re-sent history would inconsistently block a rebuttal whose prompt
   *  round-1 already allowed. The OUTPUT guardrail still runs. Never set for a real user turn. */
  skipInputGuardrail?: boolean;
  /** THE TEXT THIS TURN'S HUMAN ACTUALLY SUBMITTED, scored by the input guardrail (ADR-027 phase 1).
   *  The guardrail previously scored the last user-ROLE entry in the assembled transcript, which is a
   *  different thing the moment a second assistant is in the channel: `loadChannelHistory` gives every
   *  participant that is not this bot the user role, so a peer's message can take that position. A platform
   *  notice authored by one bot then reaches its rival as an instruction about model behavior and is
   *  scored as a prompt attack, blocking that side before its model is called - deterministically, and
   *  only for the side that did not write the notice. Scoring the turn's own input is also parity with the
   *  external-provider path, which already passes `event.userMessage`. Absent ⇒ falls back to the
   *  transcript scan, so a caller that cannot name the turn's input keeps the prior behavior. */
  userTurnText?: string;
  /** The guardrail this assistant SELECTS (SPEC-CONFIGURABLE-ASSISTANTS 4.6), from the resolved profile
   *  version. Applied by applyInput/OutputGuardrail in place of the deployment `GUARDRAIL_ID` env; absent
   *  ⇒ the deployment default. Selection only (an unprovisioned id AccessDenies → fails open). */
  guardrailId?: string;
}


export interface LongResponseResult {
  content: string;
  responseGroup?: string;
  totalParts?: number;
  /**
   * Posts parts 2..N, to be called once `content` is written into the message they continue, so the parts arrive and
   * read in order. Absent when there is nothing to post: one part, a withheld audience, or a stopped turn.
   */
  postContinuations?: () => Promise<void>;
}


export type ConversationMessage = {
  role: 'user' | 'assistant';
  content: string;
  /**
   * Vision-through-conversation: image attachments carried on THIS message (from the Chime message
   * Metadata's `attachment`), captured by loadChannelHistory and preserved across consolidation. Each
   * entry's `bytes` is filled in later by a bounded fetch (resolveHistoryImageBlocks);
   * buildConverseMessages then renders each as a Converse image block on this message, so the assistant
   * genuinely SEES images shared earlier in the shared channel (e.g. a rival's generated image in an
   * /battle round-2 rebuttal) by reading the conversation itself. Absent on text turns -> byte-identical
   * to before.
   */
  images?: Array<{ fileKey: string; contentType: string; bytes?: Uint8Array }>;
  /**
   * WHO said this (ADR-027 part 1). Resolved during history assembly and no longer discarded: the
   * Converse role is two-valued, so without this every non-self participant - colleagues AND peer
   * assistants - collapses into one `user` voice the moment consolidation merges them. Absent on an
   * entry assembled by a path that has no sender to resolve, which renders exactly as before.
   */
  speaker?: Speaker;
  /** This assistant's own prior turn. Distinct from `role`, which a renderer derives from it. */
  isSelf?: boolean;
};
