/**
 * The turn's duel: the rebuttal context and awareness a duel side is given, the vision and generation plans and the
 * image route a turn takes, a side's clarification and its waiting marker, and the round-1 terminal write that
 * fires the duel orchestrator (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 11).
 */
import { LambdaClient, InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { imageGenModelIdToKey, IMAGE_GEN_MODELS, type ImageGenModelKey } from './image-gen-models.js';
import { turnNeedsImage } from './intent-pack.js';
import { modelFits } from '../../../lib/config/model-availability';
import { transitionBotState, readBattleRows, allBotsTerminal } from './battle-state.js';
import { resolveVisionBattleAction, visionRejectMessage, type VisionBattleAction } from './model-resolver.js';
import { IMAGE_ROUTE_KEY, imageRouteFor, type ImageRouteSource } from './image-route.js';
import { bedrockModelIdToKey } from './model-rate-table.js';
import { getModelCatalog, type BackendModelKey } from '../../../lib/config/model-strategy';
import { sessionClient } from './assistant-session.js';
import type { BattleContextPayload } from './turn-contract.js';
import { AWS_REGION } from './turn-identity.js';
import { type ConverseImageFormat, imageFormatFromContentType } from './turn-prompt.js';


// ============================================================
// /battle (SPEC-BATTLE.md)
// ============================================================

const NO_REBUTTAL_PATTERN = /^\s*NO[_\s]?REBUTTAL\s*[.!]*\s*$/i;

// /battle TASK_* clarification sentinel. SPEC-BATTLE.md: a battle bot
// that genuinely needs input asks exactly ONE concise question and
// emits this token on its OWN line. Like NO_REBUTTAL it is an explicit
// model signal, NOT keyword/substring inference (see the
// project_battle_clarification + no-string-matching rules): the line
// anchors (^…$ with /m) mean prose that merely mentions "clarification"
// can never false-positive. Horizontal-whitespace classes only (never
// \s) so the /m anchors stay line-scoped.
const NEED_CLARIFICATION_LINE = /^[ \t]*NEED[_ \t]?CLARIFICATION[ \t]*[.!:]*[ \t]*$/im;

const lambdaClient = sessionClient(LambdaClient, { region: AWS_REGION });

const BATTLE_ORCHESTRATOR_ARN = process.env.BATTLE_ORCHESTRATOR_ARN;


// SPEC-BATTLE.md "Clarification Routing": whether a model asks vs. forges
// ahead is a MEASURED dimension (project-battle-clarification-measured-
// dimension), detected from an explicit model signal, NOT keyword/substring
// inference. The NEED_CLARIFICATION sentinel above is what
// parseBattleClarification detects to drive WAITING_FOR_USER; a round-1 turn is
// now a fully normal request (no battle-specific prompt constraints), so a
// model that genuinely needs input still emits the sentinel and is routed.

/**
 * Round-2 rebuttal context (DESIGN-MULTI-ASSISTANT-TURN-ENGINE, "Battle
 * delegates to the normal engine"). A battle round-2 turn is a NORMAL request
 * with a minimal, non-adversarial note appended: the rival's round-1 reply plus
 * an invitation to build on / correct / extend it, or opt out with the
 * NO_REBUTTAL sentinel (still detected by isNoRebuttal). This is coordination
 * context the worker cannot derive itself, not a battle prompt constraint.
 * Pure.
 */
export function buildRebuttalContext(rivalDisplayName: string, rivalReply: string): string {
  const rival = rivalDisplayName || 'the other assistant';
  const reply = rivalReply || '(no reply)';
  return `\n\n[This is your REBUTTAL turn in a head-to-head battle. You and ${rival} have ALREADY answered the same prompt - your answer is above in the conversation, and ${rival}'s answer is shown below. This turn is a short written rebuttal ABOUT the two answers: do NOT produce a fresh answer, do NOT restate yours, and do NOT run any tools or generate anything new. Make the case for why YOUR answer is the better one - be specific about where yours is stronger, more accurate, or more useful, and where ${rival}'s falls short or missed something. Be pointed but fair; do not be gratuitously dismissive. If ${rival}'s answer is genuinely better or equal and you have nothing to add, respond with the single token NO_REBUTTAL.]\n<other_reply>\n${reply}\n</other_reply>`;
}


/**
 * Image-battle round-2 addendum. Appended to buildRebuttalContext ONLY when the rival's round-1
 * output was an image that has been resolved into a Converse vision block on the conversation (so the
 * model can actually see it). Points the assistant at the image it now perceives in the shared
 * conversation. buildRebuttalContext's wording is unchanged; this is an additive one-liner. Pure.
 */
export function buildRebuttalImageNote(rivalDisplayName?: string): string {
  const rival = rivalDisplayName || 'the other assistant';
  return `\n\n[This is an IMAGE battle. You have ALREADY generated your own image - do NOT generate another one and do NOT say you are unable to generate images. ${rival}'s image is shown to you above in the conversation. Look at ${rival}'s image and critique it specifically, then argue why YOUR image answered the prompt better - be concrete about what theirs gets wrong or leaves out.]`;
}


/**
 * Round-1 battle awareness. A light note so the assistant knows it is in
 * battle mode and that a rebuttal turn follows, WITHOUT the old adversarial
 * constraints or length caps (round-1 content and length stay normal). The
 * rebuttal turn itself is coached separately by buildRebuttalContext.
 */
export function buildBattleAwareness(rivalDisplayName: string): string {
  const rival = rivalDisplayName || 'another assistant';
  return `\n\n[You are in battle mode: ${rival} is answering the same prompt at the same time. Answer normally, in your own style. After both replies are posted you will get a turn to respond to theirs.]`;
}


/**
 * Phase-3 vision-in: consolidate "which model is this battle variant +
 * does the turn have a usable image + can the model read it" into one
 * pure decision, so the in-flight classification processor just branches on the
 * result. Pure (catalog via placeholder region/account — visionCapable
 * is region-independent).
 *
 *   - text             → no image; normal text battle.
 *   - vision           → send a Converse image block. `imageFormat` is
 *                        the validated Converse format.
 *   - reject-text-only → the variant posts `rejectMessage` (no Bedrock
 *                        call). Triggered by: text-only model, an
 *                        unresolvable model key, OR an image whose
 *                        content type Converse can't take (we never
 *                        send a malformed image block).
 */
export interface BattleVisionPlan {
  action: VisionBattleAction;
  modelKey: BackendModelKey | null;
  imageFormat?: ConverseImageFormat;
  rejectMessage?: string;
}


export function resolveBattleVisionPlan(input: {
  /** The challenger's variant key (e.g. 'opus'); undefined on the control side. */
  variantModelKey?: string;
  /** The effective Bedrock model id for this invocation (default side / fallback). */
  baseModelId: string;
  hasImageAttachment: boolean;
  imageContentType?: string;
}): BattleVisionPlan {
  const catalog = getModelCatalog('us-east-1', '000000000000');
  const key =
    (input.variantModelKey && input.variantModelKey in catalog
      ? (input.variantModelKey as BackendModelKey)
      : bedrockModelIdToKey(input.baseModelId)) || null;

  if (!input.hasImageAttachment) {
    return { action: 'text', modelKey: key };
  }

  // Image present but we can't confirm a vision-capable model → reject
  // rather than risk sending an image to a model that can't read it.
  if (!key) {
    return {
      action: 'reject-text-only',
      modelKey: null,
      rejectMessage: visionRejectMessage(input.baseModelId),
    };
  }

  const action = resolveVisionBattleAction(key, catalog, true);
  if (action === 'reject-text-only') {
    return { action, modelKey: key, rejectMessage: visionRejectMessage(key) };
  }

  // action === 'vision' — but only if Converse can actually take the
  // image format; otherwise reject (no malformed block).
  const imageFormat = imageFormatFromContentType(input.imageContentType);
  if (!imageFormat) {
    return { action: 'reject-text-only', modelKey: key, rejectMessage: visionRejectMessage(key) };
  }
  return { action: 'vision', modelKey: key, imageFormat };
}


/**
 * Generation-out plan (pure; the gen-out analogue of resolveBattleVisionPlan).
 * `'generation'` ONLY when `imageGenModelId` resolves to a registered image model
 * (IMAGE_GEN_MODELS); absent or unknown → `'text'` so the turn proceeds as a
 * normal text turn rather than fabricating or crashing. The unknown-but-present
 * case is a deployer misconfig — the planner stays pure; the processor logs that
 * visibly (no silent string-matching inference).
 *
 * Source-agnostic (DESIGN-MULTI-ASSISTANT-TURN-ENGINE, "image generation must become a normal
 * capability"): the caller resolves `imageGenModelId` from EITHER a battle variant's image model OR
 * the served version's image route (`resolveTurnImageRoute`), then hands the resolved id here.
 * This function only validates the id against the registry — it does not know or care about the source.
 */
export interface GenerationOutPlan {
  action: 'generation' | 'text';
  /** The validated Bedrock image-gen model id (generation only). */
  modelId?: string;
  modelKey?: ImageGenModelKey;
  displayName?: string;
}


export function resolveGenerationOutPlan(input: {
  imageGenModelId?: string;
}): GenerationOutPlan {
  const key = imageGenModelIdToKey(input.imageGenModelId);
  if (!key) return { action: 'text' };
  const def = IMAGE_GEN_MODELS[key];
  return {
    action: 'generation',
    modelId: def.bedrockModelId,
    modelKey: key,
    displayName: def.displayName,
  };
}


/** Back-compat alias (the plan is no longer battle-specific — image gen is a normal capability now).
 *  Kept so existing callers/tests importing the old name keep working. */
export const resolveBattleGenerationOutPlan = resolveGenerationOutPlan;

/** @deprecated Use {@link GenerationOutPlan}. */
export type BattleGenerationOutPlan = GenerationOutPlan;


/** Map an `ImageGenModelKey` to its Bedrock image-gen id, or undefined for an absent/unknown key. */
function imageGenKeyToBedrockId(key: string | undefined): string | undefined {
  const k = key as ImageGenModelKey | undefined;
  return k && IMAGE_GEN_MODELS[k] ? IMAGE_GEN_MODELS[k].bedrockModelId : undefined;
}


/**
 * Pure. Resolve the Bedrock image-gen model id for THIS turn (the normal-turn generation trigger), in
 * precedence (DESIGN-MULTI-ASSISTANT-TURN-ENGINE "Modality follows the profile"):
 *   1. the experiment variant's image model (`experimentImageModelKey`) - an image experiment A/Bs its
 *      variants' image models on normal traffic, so the assigned variant's image model wins over the
 *      profile default;
 *   2. the served version's image route (`resolveTurnImageRoute`) - the normal path, and the path a
 *      duel side takes: its pinned version carries its variant's image model (DESIGN-SEPARATE-ASSISTANTS
 *      §3.7), so a battle has no image source of its own.
 * EVERY source is gated twice, by the one rule every model selection follows (`modelFits`,
 * `lib/config/model-availability.ts`): the turn's intent must need an image (an image model serves only
 * an image intent, and a text question is never an image request), and the model must be an image model
 * this classification allows. A source that fails either is skipped, so a classification the catalog
 * allows no image model resolves none whatever a version, a variant or a duel side names. Returns
 * undefined ⇒ a text turn. The caller feeds the result to {@link resolveGenerationOutPlan} for registry
 * validation, so an unknown key here still resolves to a `'text'` plan (honest, never fabricated).
 */
export function resolveTurnImageGenModelId(input: {
  intent?: string;
  /** What the turn's intent needs, from its definition in the served pack (`needsOf`). Absent ⇒ the platform's. */
  need?: string;
  /** The classification the turn runs in; its catalog list decides which image models it may use. */
  classification: string;
  experimentImageModelKey?: string;
  profileImageModelKey?: string;
}): string | undefined {
  return resolveTurnImageRoute(input).primaryId;
}


/** The image route a turn takes: the Bedrock ids of its primary and, when it has one, its fallback. */
export interface TurnImageRoute {
  primaryId?: string;
  fallbackId?: string;
}


/**
 * Pure. THE IMAGE ROUTE FOR THIS TURN. What makes a turn an image turn is its ROUTE'S MODEL
 * (`image-route.ts`): the intent's route in the served version's `models.byIntent` names an image model,
 * whatever the intent is called. An intent that needs an image (`image_generation`, or a pack intent that
 * `needs` one) with no image route of its own takes the `image_generation` route, then the version's legacy
 * `models.image`, then `profileImageModelKey` (the seed's image model when no version is served).
 *
 * The primary is the experiment variant's image model when one is assigned, else the route's primary
 * (precedence as in {@link resolveTurnImageGenModelId}). The fallback is the route's, and serves only when
 * the route's own primary is the model the turn resolved: a per-turn experiment image model is a variant
 * under test, and its failure is the variant's result. Every model is gated by `modelFits` (an image
 * model this classification allows); a fallback that is the primary is no fallback. Empty ⇒ a text turn.
 */
export function resolveTurnImageRoute(input: {
  intent?: string;
  /** What the turn's intent needs, from its definition in the served pack (`needsOf`). Absent ⇒ the platform's. */
  need?: string;
  /** The classification the turn runs in; its catalog list decides which image models it may use. */
  classification: string;
  experimentImageModelKey?: string;
  /** The served version's model bundle, whose routes decide which intents generate an image. */
  models?: ImageRouteSource;
  /** The image model to use when the version names none: the seed's, when no version is served. */
  profileImageModelKey?: string;
}): TurnImageRoute {
  const needsImage = turnNeedsImage(input);
  const route = imageRouteFor(input.models, input.intent)
    ?? (needsImage
      ? imageRouteFor(input.models, IMAGE_ROUTE_KEY) ?? (input.profileImageModelKey ? { primary: input.profileImageModelKey } : undefined)
      : undefined);
  if (!route && !needsImage) return {};
  // AN IMAGE MODEL HOSTED OUTSIDE AWS IS USED EXACTLY WHERE ITS CLASSIFICATION SELECTS IT (`modelFits`), which is
  // also where its stack holds the provider's key: the platform allows, the classification selects, the profile uses.
  const allowed = (key: string | undefined): string | undefined => {
    if (!key || modelFits(key, input.classification, 'image') !== null) return undefined;
    return imageGenKeyToBedrockId(key);
  };
  const routePrimary = allowed(route?.primary);
  const primaryId = allowed(input.experimentImageModelKey) ?? routePrimary;
  const fallback = primaryId && primaryId === routePrimary ? allowed(route?.fallback) : undefined;
  return { ...(primaryId ? { primaryId } : {}), ...(fallback && fallback !== primaryId ? { fallbackId: fallback } : {}) };
}


/**
 * After a battle invocation's Bedrock call completes, write the per-bot
 * terminal state row and (if last writer) fire the orchestrator. Caller
 * provides the response text — null/undefined indicates a failure that
 * should be recorded as state=FAILED.
 *
 * Returns true iff this caller's transition write claimed the row
 * (i.e., the bot just reached terminal state) AND all bots are now
 * terminal AND this caller successfully claimed the orchestrator-fire
 * sentinel. The caller can use this to log "I fired round 2."
 */

export async function recordBattleTerminalAndFireOrchestrator(args: {
  battleContext: BattleContextPayload;
  channelArn: string;
  selfBotArn: string;
  senderArn?: string;
  response: string | null;
  round1MessageId?: string;
  correlationId: string;
  /** Original /battle user message text — passed through to the orchestrator's round-2 payload. */
  userMessage: string;
  /** The channel's classification, so round 2 answers where round 1 did rather than on premium. */
  classification?: string;
  /**
   * The intent this turn was CLASSIFIED as, persisted so round 2 can inherit it.
   *
   * A duel's two rounds answer the same user question, so they share an intent - but only round 1
   * ever runs a classifier, because round 2 is dispatched straight to the worker by the orchestrator.
   * Without carrying it, every rebuttal archived a hardcoded 'general' that nobody derived, which
   * split a duel across two intent buckets and reported one of them wrongly.
   */
  intent?: string;
}): Promise<boolean> {
  const { battleContext, response, selfBotArn, correlationId } = args;

  const terminalState = response !== null ? 'COMPLETED' : 'FAILED';

  const claimed = await transitionBotState({
    battleId: battleContext.battleId,
    botArn: selfBotArn,
    state: terminalState,
    round1Reply: response || undefined,
    round1MessageId: args.round1MessageId,
    // Recorded on the ROW rather than threaded through the orchestrator's arguments, because the
    // orchestrator fires from a timer as well as from this call and would otherwise have no source
    // for it on the timer path.
    intent: args.intent,
    correlationId,
  });
  if (!claimed) return false;

  // Round-2 invocations also call this; they shouldn't refire round 2.
  if (battleContext.round !== 1) return false;

  const rows = await readBattleRows(battleContext.battleId);
  if (!allBotsTerminal(rows)) return false;

  // Invoke the orchestrator (it is the single exactly-once authority via its
  // own tryClaimOrchestratorFire sentinel). Do NOT claim the sentinel here —
  // doing so pre-consumed it so the orchestrator's claim ALWAYS lost and round-2
  // never fired (the sentinel can only be claimed once). In the normal flow
  // only the last bot to reach terminal sees allBotsTerminal===true, so it
  // invokes once; in the rare simultaneous-finish race both bots invoke and the
  // orchestrator's claim dedups to one fan-out.
  if (!BATTLE_ORCHESTRATOR_ARN) {
    console.warn('[battle-core] BATTLE_ORCHESTRATOR_ARN unset; round-2 will not fire');
    return false;
  }

  try {
    await lambdaClient.send(
      new InvokeCommand({
        FunctionName: BATTLE_ORCHESTRATOR_ARN,
        InvocationType: InvocationType.Event,
        Payload: Buffer.from(JSON.stringify({
          battleId: battleContext.battleId,
          channelArn: args.channelArn,
          userMessage: args.userMessage,
          senderArn: args.senderArn,
          originatingMessageId: battleContext.originatingMessageId || '',
          // The duel's classification, so ROUND 2 answers where round 1 did. Without it the
          // orchestrator had nothing to route on and answered every rebuttal on the premium
          // processor - an escalation for any duel a `battleEligible` profile enabled below premium.
          classification: args.classification,
        })),
      }),
    );
    return true;
  } catch (err) {
    console.error('[battle-core] orchestrator invoke failed:', err);
    return false;
  }
}


/**
 * Round-2 NO_REBUTTAL handling. When the bot's response is the
 * NO_REBUTTAL sentinel (case-insensitive, trimmed, optional trailing
 * punctuation), delete the round-2 placeholder rather than updating it.
 * Returns true iff the response was a NO_REBUTTAL and the placeholder
 * was deleted; the caller should skip the normal finalize path.
 */
export function isNoRebuttal(response: string): boolean {
  return NO_REBUTTAL_PATTERN.test(response);
}


export interface BattleClarification {
  needsClarification: boolean;
  /** The single question to put to the user, sentinel stripped. */
  question?: string;
}


/**
 * Pure. SPEC-BATTLE.md "Clarification Routing": is a battle round-1
 * reply a clarifying question (bot emitted the NEED_CLARIFICATION
 * sentinel) or its complete answer? Whether a model asks vs. forges
 * ahead is a *measured* battle dimension, so detection must be an
 * explicit model signal — never substring inference (see
 * project_battle_clarification + the no-string-matching rule). Two
 * accepted forms, mirroring the NO_REBUTTAL design + its JSON
 * future-proofing note:
 *
 *  - Token form: NEED_CLARIFICATION on its OWN line anywhere in the
 *    reply; the question is the rest of the reply, that line removed.
 *  - JSON form: {"needsClarification": true, "question": "..."} or
 *    {"clarification": "..."}.
 *
 * No sentinel / unparseable → needsClarification:false (the reply IS
 * the bot's complete answer; the no-clarification path then drives the
 * per-bot task terminal so round-2 can fire). Pure → unit-test.
 */
export function parseBattleClarification(response: string): BattleClarification {
  const trimmed = (response ?? '').trim();
  if (!trimmed) return { needsClarification: false };

  // JSON form first — only when it actually looks like a JSON object,
  // so normal prose never reaches JSON.parse.
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const q =
        typeof obj.question === 'string' && obj.question.trim()
          ? obj.question.trim()
          : typeof obj.clarification === 'string' && obj.clarification.trim()
            ? obj.clarification.trim()
            : undefined;
      if (obj.needsClarification === true || typeof obj.clarification === 'string') {
        return { needsClarification: true, question: q };
      }
      return { needsClarification: false };
    } catch {
      // Not valid JSON after all — fall through to the token form.
    }
  }

  if (NEED_CLARIFICATION_LINE.test(trimmed)) {
    const question = trimmed
      .replace(NEED_CLARIFICATION_LINE, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    return { needsClarification: true, question: question || undefined };
  }

  return { needsClarification: false };
}


export interface BattleClarificationDelivery {
  /**
   * What replaces this side's placeholder: the QUESTION ITSELF, broadcast like every other duel
   * message, plus the `<!--battlewaiting-->` marker the frontend renders as the "Replying to:"
   * affordance. The marker shape is a contract; keep it parallel to `<!--battlestats-->` /
   * `<!--battle-->`.
   */
  waitingPlaceholderContent: string;
}


/**
 * Pure. What a round-1 clarification puts on the channel (ADR-029).
 *
 * THE QUESTION IS PUBLIC AND PERMANENT. It replaces this side's placeholder and stays there, so the
 * duel reads as a conversation: question, the user's reply, then the answer on a placeholder of its
 * own. This REVERSES the previous rule, which showed a neutral "Assistant is waiting for your
 * response." and sent the real question as a second, `Target`-ed message.
 *
 * WHY THE REVERSAL. The privacy rule existed for a measurement reason - a side that did not think to
 * ask should not free-ride on its rival's clarification - and it survives a far smaller mechanism. The
 * rival seeing the QUESTION learns what the asker found ambiguous; it does not learn the ANSWER, which
 * is where the information the user supplied lives, and which stays targeted at the asking assistant.
 * Concealing the question additionally cost the transcript, the event archive and the end-of-battle
 * summary, which is why SPEC-BATTLE could not retain the verbatim exchange: the answer half was never
 * written down anywhere.
 *
 * It also earns something. A round-2 rebuttal can now see whether its rival asked a useful clarifying
 * question or a needless one, and say so - a dimension of the comparison that was invisible.
 *
 * `senderArn` is no longer an input: nothing is targeted here, so a clarification with no resolvable
 * sender is no longer a question that silently fails to arrive.
 */
export function planBattleClarificationDelivery(args: {
  battleId: string;
  botArn: string;
  question?: string;
  /** The duel's owner, whom the side is waiting on (`battleWaitingMarker`). */
  ownerId?: string;
}): BattleClarificationDelivery {
  const waitingMarker = battleWaitingMarker(args);
  const question =
    (args.question ?? '').trim() ||
    'Could you clarify your request so I can give you the best answer?';
  return {
    waitingPlaceholderContent: `${question}${waitingMarker}`,
  };
}


/**
 * Pure. The `<!--battlewaiting-->` marker a duel side carries while it waits on the person, on a
 * clarifying question (ADR-029) and on a task step it parks on (ADR-026) alike.
 *
 * `owner` is the AppInstanceUser id of the person who ran `/battle`, the only person whose answer resumes
 * the side (`resumeDuelSideIfWaiting`). The client reads it to offer the answer control to that person
 * and to tell everyone else whom the side is waiting on. It is a display hint: the router decides whose
 * answer counts from the duel's own record, never from this marker. Omitted when unknown, and the client
 * then offers the control to every member and lets the router decide.
 *
 * The shape is a contract with `parseMessageContent` (`@ae/shared`); keep it parallel to
 * `<!--battlestats-->` and `<!--battle-->`.
 */
export function battleWaitingMarker(args: { battleId: string; botArn: string; ownerId?: string }): string {
  const owner = args.ownerId ? `,owner=${encodeURIComponent(args.ownerId)}` : '';
  return `<!--battlewaiting:battleId=${args.battleId},botArn=${args.botArn}${owner}-->`;
}
