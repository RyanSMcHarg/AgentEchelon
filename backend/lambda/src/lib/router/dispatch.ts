/**
 * Handing a turn to this classification's async processor: the routing decision is recorded first, then the turn
 * is invoked asynchronously, carrying what this invocation decided for it (`turnMemo`).
 */
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { recordTurnRouting } from '../turn-routing.js';
import { rosterForDispatch, type ReadRoster } from '../who-is-here.js';
import { PREFERRED_LANGUAGE_KEY } from '../variables.js';
import { resolveLanguageTag } from '../../../../lib/config/languages';
import { type TurnSubjectDecision, type HeldQuestion } from '../live-drift-flow.js';
import { MAX_RELATIVES_NAMED } from '../related-conversations.js';
import { type GrantVariant } from '../assistant-grant.js';
import { markOnboarded, getReplyPreferences, setReplyPreference } from '../user-profile-client.js';
import { knownPreferences, resolvePreferenceValue, REPLY_PREFERENCES } from '../../../../lib/config/reply-preferences';
import type { PreferenceTurn } from '../reply-preferences-runtime.js';
import { appInstanceArnOf, personIdFromArn } from '../person-arn.js';
import { STATIC_CLASSIFICATION, TURN_ROUTING_TABLE, lambdaClient, routingDdb } from './router-env.js';


/**
 * What this invocation decided for its dispatch to carry. Reset at handler entry: one Lambda container handles one
 * event at a time, and a value left from the previous event must never reach the next one's dispatch.
 */
export interface TurnMemo {
  /** What this invocation's intake did about reply preferences, for the dispatch to carry to the assistant. */
  preferenceOutcome?: PreferenceTurn;
  /** What this invocation's drift comparison decided, for the dispatch to carry to the analytics record. */
  subjectDecision?: TurnSubjectDecision;
  /** The question a declined drift offer held, for this turn to answer. */
  heldQuestion?: HeldQuestion;
}

export const turnMemo: TurnMemo = {};


/**
 * Handle the `set_preference` and `show_preferences` platform intents for the person who sent the turn.
 *
 * DETERMINISTIC, AND THE ROUTER'S. The classifier decided the person is asking about their preferences;
 * the registry decides the value (`resolvePreferenceValue`), and the router writes it with the grant it
 * already holds on the profile store. No model chooses what is stored, and no assistant session needs a
 * write grant. Setting one completes onboarding, because onboarding is complete once preferences are set.
 */
async function preferenceTurnFor(intent: string, subject: string, message: string): Promise<PreferenceTurn> {
  if (intent === 'show_preferences') {
    return { action: 'show', current: knownPreferences(await getReplyPreferences(subject)) };
  }
  const saved: Record<string, string> = {};
  for (const key of Object.keys(REPLY_PREFERENCES)) {
    const value = resolvePreferenceValue(key, message);
    if (value) saved[key] = value;
  }
  if (!Object.keys(saved).length) return { action: 'choose' };
  for (const [key, value] of Object.entries(saved)) {
    if (!(await setReplyPreference(subject, key, value))) return { action: 'failed' };
  }
  await markOnboarded(subject);
  return { action: 'set', saved };
}


/**
 * @returns whether the processor was actually handed the turn.
 *
 * IT REPORTS, because the caller releases the turn lock on every path that did NOT dispatch. Silently
 * returning void made a failed invoke - a throttle, an oversized payload, a transient IAM error -
 * indistinguishable from a successful one, and the caller had already given up the lock by then. The
 * conversation was then held by a correlation id nobody was running, with no processor to reach the
 * failure destination either, so nothing recovered it until the TTL.
 */
export async function invokeAsync(
  functionName: string,
  payload: Record<string, unknown>,
  roster?: ReadRoster,
): Promise<boolean> {
  // ── THE ROUTING DECISION IS RECORDED BEFORE THE TURN IS HANDED OVER (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION, Phase 1b) ─────────────────
  //
  // The processor acts as the assistant this router chose, and the vend mints that session only from
  // this record. So a turn whose decision cannot be recorded is not dispatched: the processor would be
  // refused an identity and could not answer anyway, and reporting "not dispatched" lets the caller
  // release the conversation instead of leaving it held by a turn that cannot run.
  const correlationId = typeof payload.correlationId === 'string' ? payload.correlationId : '';
  const botArn = typeof payload.botArn === 'string' ? payload.botArn : '';
  const classification = typeof payload.classification === 'string' ? payload.classification : '';
  if (classification !== STATIC_CLASSIFICATION) {
    // This router writes only its own classification's routing table, and its processors are its
    // own. A dispatch naming another classification is refused rather than routed somewhere this
    // router cannot vouch for.
    console.error('[Router][SecurityEvent] refused to dispatch a turn for another classification', {
      classification, routerClassification: STATIC_CLASSIFICATION, correlationId,
    });
    return false;
  }
  try {
    const channelArn = typeof payload.channelArn === 'string' ? payload.channelArn : '';
    const variant = payload.routedVariant && typeof payload.routedVariant === 'object' ? payload.routedVariant as GrantVariant : undefined;
    // THE TURN'S THREAD RELATIVES, as this router read them from the server-side row, so the data plane serves their summaries.
    const relatives = (Array.isArray(payload.threadRelatives) ? payload.threadRelatives as Array<{ channelArn?: unknown }> : [])
      .map((r) => (typeof r?.channelArn === 'string' && r.channelArn.startsWith(`${appInstanceArnOf(channelArn)}/channel/`) ? r.channelArn : ''))
      .filter(Boolean).slice(0, MAX_RELATIVES_NAMED);
    // THE PERSON THE TURN ANSWERS, from the message this router dispatches: the vend pins per-person reads to them.
    const requester = personIdFromArn(typeof payload.senderArn === 'string' ? payload.senderArn : '') || '';
    await recordTurnRouting(routingDdb, TURN_ROUTING_TABLE, {
      correlationId, botArn, classification,
      ...(channelArn ? { channelArn } : {}),
      ...(requester ? { requester } : {}),
      ...(relatives.length ? { threadRelatives: relatives } : {}),
      ...(variant ? { variant } : {}),
    });
  } catch (err) {
    console.error('[Router] could not record the turn routing; not dispatching', {
      correlationId, err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
  // ── THE ASKER'S REPLY PREFERENCES TRAVEL WITH EVERY TURN ─────────────────────────────────────────
  //
  // Read here because this is the one place every turn passes through, and the router already reads
  // the profile store (the onboarding gate), so the processor needs no grant of its own to honor them.
  // Only declared preferences with declared values are passed (`knownPreferences`); the processor turns
  // them into the registry's own instructions, so nothing the person typed reaches the prompt.
  // Fail-open by construction: `getReplyPreferences` answers {} on any store error.
  const senderArn = typeof payload.senderArn === 'string' ? payload.senderArn : '';
  const senderSub = personIdFromArn(senderArn) || '';
  // WHAT THIS TURN DID ABOUT PREFERENCES, decided and STORED here, said by the assistant. The intake's
  // outcome (an offered preference just chosen) wins; otherwise the two platform intents are handled.
  // Stored before the preferences below are read, so this very reply already follows a new choice.
  let preferenceTurn = (payload.preferenceTurn as PreferenceTurn | undefined) ?? turnMemo.preferenceOutcome;
  turnMemo.preferenceOutcome = undefined;
  if (!preferenceTurn && senderSub && (payload.intent === 'set_preference' || payload.intent === 'show_preferences')) {
    preferenceTurn = await preferenceTurnFor(String(payload.intent), senderSub, String(payload.userMessage ?? ''));
  }
  if (preferenceTurn) payload = { ...payload, preferenceTurn };
  if (turnMemo.subjectDecision && payload.subjectDecision === undefined) payload = { ...payload, subjectDecision: turnMemo.subjectDecision };
  turnMemo.subjectDecision = undefined;
  if (turnMemo.heldQuestion && payload.heldQuestion === undefined) payload = { ...payload, heldQuestion: turnMemo.heldQuestion };
  turnMemo.heldQuestion = undefined;
  // WHO IS HERE: the roster the dispatching turn read and handed in, and only when it was built for this
  // dispatch's conversation and answering assistant. Every other dispatch carries none.
  const whoIsHere = rosterForDispatch(roster, payload.channelArn, payload.botArn);
  payload = { ...payload, whoIsHere };
  if (senderSub && payload.replyPreferences === undefined) {
    const stored = await getReplyPreferences(senderSub);
    const preferences = knownPreferences(stored);
    if (Object.keys(preferences).length) payload = { ...payload, replyPreferences: preferences };
    // THE SENDER'S OWN LANGUAGE (ADR-062 decision 4), from the same read: a declared tag, or nothing.
    const preferredLanguage = resolveLanguageTag(stored[PREFERRED_LANGUAGE_KEY]);
    if (preferredLanguage) payload = { ...payload, preferredLanguage };
  }
  try {
    await lambdaClient.send(new InvokeCommand({
      FunctionName: functionName,
      InvocationType: InvocationType.Event,
      Payload: Buffer.from(JSON.stringify(payload)),
    }));
    return true;
  } catch (err) {
    console.error('[Router] Failed to invoke async processor:', err);
    return false;
  }
}
