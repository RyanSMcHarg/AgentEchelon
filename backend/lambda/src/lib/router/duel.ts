/**
 * A duel as the router runs it: a side the person's answer takes out of waiting, the rebuttal round it fans out once
 * both first rounds are in, the end of a duel in a conversation, and the clearing of its round markers.
 */
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { endDuelTasks } from '../task-store.js';
import { sendChannelMessage } from '../chime/send.js';
import { resolveActiveBattle, readBattleRows, resumeBotFromWaiting, battleChannelFrom, botRowsOnly, duelWasAbandoned } from '../battle-state.js';
import { clearBattleWaitingMarker, declareDuelEnded } from '../battle-waiting-marker.js';
import { variantGrantOf } from '../assistant-grant.js';
import { isSanctionedBattleBot, resolveDuelSides, battlePlaceholderContent } from '../battle-turn.js';
import { endBattle, type BattleEndReason } from '../battle-end.js';
import { botIdFromArn } from '../person-arn.js';
import { STATIC_CLASSIFICATION, ASSISTANT_ROLE, chimeClient, getBotArn } from './router-env.js';
import { resolveAsyncProcessorArn } from './assistant-index.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';
import { speakingAs } from './router-notices.js';
import { BattleTurnContext } from './turn-request.js';
import { invokeAsync } from './dispatch.js';


/**
 * This turn answered a chain a DUEL SIDE owns, so take that side out of `WAITING_FOR_USER`.
 *
 * SEPARATE FROM WHICH LOOKUP FOUND THE CHAIN, and that is the whole reason it is a function. It used
 * to live inside the assistant's-own-chain branch, which was right when a duel side's chain was owned
 * by the assistant. Under the ownership split a chain that starts in a waiting state (`awaits`) is held by
 * the PERSON from its first moment, so the person-owed lookup finds it first and the assistant's branch
 * never runs - and the resume went with it. The task advanced, the battle row stayed waiting, round 2
 * stayed suspended, and nothing errored: the person's answer was accepted and the duel simply never
 * finished. Resuming a side is a consequence of the chain being answered, not of where it was found.
 *
 * Best-effort throughout: a battle-state failure must not cost the person their answer. Returns whether
 * a side was actually taken out of the waiting state.
 */
export async function resumeDuelSideIfWaiting(
  channelArn: string,
  botArn: string,
): Promise<BattleTurnContext | null> {
  try {
    const duel = await resolveActiveBattle(channelArn);
    if (!duel?.battleId) return null;
    const rows = await readBattleRows(duel.battleId);
    const waiting = rows.some((r) => r.botArn === botArn && r.state === 'WAITING_FOR_USER');
    if (!waiting) return null;
    // No correlation id passed: this turn's is minted later, and the row's own is the one the
    // orchestrator has been tracking this side by. Leave it alone.
    const resumed = await resumeBotFromWaiting({ battleId: duel.battleId, botArn });
    console.log('[Router] duel side resumed from WAITING_FOR_USER', { battleId: duel.battleId, resumed });
    if (!resumed) return null;
    // THE RESUMED TURN IS A BATTLE TURN, and it must SAY SO. This used to return a boolean: the row
    // flipped to INVOKED but the worker dispatched with no battleContext, and every terminal write
    // in the processor sits inside `if (event.battleContext)` - so the side could never reach
    // COMPLETED, allBotsTerminal never became true, and the duel silently stranded to TTL on the
    // path a task-shaped duel actually takes. The context is synthesized from the same state the
    // orchestrator tracks: round 1 (WAITING_FOR_USER exists only there), the rival from the duel's
    // own rows. Which side is the challenger the turn reads from the alt's assignment record (`resolveDuelSides`).
    const rivalBotArn = rows.find((r) => r.botArn !== botArn)?.botArn ?? '';
    // THE MESSAGE THE SIDE PARKED ON, whose `<!--battlewaiting-->` marker the resumed turn takes down
    // (ADR-029): the step or question stays in the transcript and its answer control ends, because the
    // person has answered it. Read from the rows taken before the resume; the resume leaves it in place.
    const waitingMessageId = rows.find((r) => r.botArn === botArn)?.waitingMessageId;
    return {
      battleId: duel.battleId,
      round: 1,
      totalRounds: 2,
      selfBotArn: botArn,
      rivalBotArn,
      ...(waitingMessageId ? { clearWaitingMarkerMessageId: waitingMessageId } : {}),
    };
  } catch (err) {
    console.warn('[Router] could not resume the duel side (answer still proceeds):', err);
    return null;
  }
}


export interface RebuttalRoundEvent {
  aeRebuttal: Record<string, unknown>;
}

export interface RebuttalDispatch {
  dispatched: boolean;
  reason?: string;
  /** The round placeholder this router posted as the side, when it posted one. */
  placeholderMessageId?: string;
}


export async function dispatchRebuttalRound(p: Record<string, unknown>): Promise<RebuttalDispatch> {
  const refuse = (reason: string): RebuttalDispatch => {
    console.error('[Router][SecurityEvent] refused a rebuttal round', { reason, correlationId: p?.correlationId, classification: STATIC_CLASSIFICATION });
    return { dispatched: false, reason };
  };
  // A DUEL THAT ENDED IS NOT AN ATTACK: its rounds still in flight stand down quietly, as round 1's sides do
  // (`duelWasAbandoned` before the claim). Only a round the duel's own record does not support is a SecurityEvent.
  const standDown = (reason: string): RebuttalDispatch => {
    console.log('[Router][battle] the duel was ended before this rebuttal round ran; standing down', { reason, correlationId: p?.correlationId });
    return { dispatched: false, reason };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const botArn = str(p?.botArn);
  const channelArn = str(p?.channelArn);
  const battle = (p?.battleContext && typeof p.battleContext === 'object' ? p.battleContext : {}) as { round?: unknown };
  if (!str(p?.correlationId) || !botArn || !channelArn) return refuse('the round names no turn, assistant or conversation');
  if (str(p?.classification) !== STATIC_CLASSIFICATION) return refuse('the round is for another classification');
  // The fixed shape of a rebuttal: round 2, no person waiting, no work opened. Anything else is a turn,
  // and a turn enters through the ordinary path.
  if (battle.round !== 2 || p.trigger !== 'rebuttal' || p.deliveryOption !== 'PLACEHOLDER_UPDATE') return refuse('not a rebuttal round');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('the conversation is not this classification');
  if (!(await isSanctionedBattleBot(botArn, await getBotArn(), STATIC_CLASSIFICATION, ASSISTANT_ROLE))) {
    return refuse('the side is not an assistant of this classification');
  }
  // THE DUEL'S OWN RECORD AGREES (step 36). Round 2 exists only for a duel whose fan-out was claimed, for a
  // side that finished round 1, in the conversation the duel ran in. Read from the battle state rather than
  // trusted from the payload, so a round naming a side or a room the duel never had is refused.
  const battleId = str((battle as { battleId?: unknown }).battleId);
  const rivalBotArn = str((battle as { rivalBotArn?: unknown }).rivalBotArn);
  const rivalReplyMsgId = str((battle as { rivalReplyMsgId?: unknown }).rivalReplyMsgId);
  if (!battleId) return refuse('the round names no duel');
  const rows = await readBattleRows(battleId);
  if (!rows.some((r) => r.botArn === ORCHESTRATOR_CLAIM)) return refuse('the duel has no claimed round 2');
  const recordedChannel = battleChannelFrom(rows);
  if (recordedChannel && recordedChannel !== channelArn) return refuse('the duel ran in another conversation');
  if (duelWasAbandoned(rows)) return standDown('the duel was ended');
  if (botRowsOnly(rows).find((r) => r.botArn === botArn)?.state !== 'COMPLETED') return refuse('the side did not finish round 1');
  if (rivalBotArn && !botRowsOnly(rows).some((r) => r.botArn === rivalBotArn)) return refuse('the rival is not a side of the duel');
  const processorArn = await resolveAsyncProcessorArn(STATIC_CLASSIFICATION);
  if (!processorArn) return refuse('no processor for this classification');

  // ── WHAT THE SIDE SERVES IS RE-RESOLVED HERE, NEVER TAKEN FROM THE PAYLOAD ─────────────────────────
  //
  // The session this round is recorded with is narrowed from the routed variant (`grantEdgesFor`), and the
  // processor serves the version the dispatch carries. Both are read from the experiment's own pins, for
  // this side, exactly as round 1 read them (`resolveDuelSides`); a version, definition or attribution the
  // caller put in the payload is dropped, so a forged payload can neither be served nor widen the session.
  // The names are the sides' profiles' (`battleSideNames`): the side's names its placeholder, the rival's its rebuttal note.
  const sides = await resolveDuelSides({ classification: STATIC_CLASSIFICATION, selfBotArn: botArn, channelArn });
  // AN ENDED OR PAUSED EXPERIMENT ENDS ITS DUEL: no rebuttal from a treatment nobody
  // may judge any more. Ending is idempotent, so the other side's round finding the same answers nothing new.
  if (sides.ended) {
    await endDuelHere({ channelArn, battleId, reason: 'abandoned:experiment-ended' });
    return standDown('the experiment of the duel is no longer active; the duel is ended');
  }
  const self = sides.self;
  const {
    variantProfile: _payloadVersion, variantVersion: _payloadVersionNumber, routedVariant: _payloadVariant, experimentId: _payloadExperiment, variantId: _payloadVariantId,
    resolvedModel: _payloadModel, resolvedImageModelKey: _payloadImage, ...unversioned
  } = p;
  void _payloadVersion; void _payloadVersionNumber; void _payloadVariant; void _payloadExperiment; void _payloadVariantId; void _payloadModel; void _payloadImage;
  const payloadBattle = (unversioned.battleContext && typeof unversioned.battleContext === 'object' ? unversioned.battleContext : {}) as Record<string, unknown>;
  const { rivalName: _payloadRival, selfName: _payloadSelf, ...battleWithoutRival } = payloadBattle;
  void _payloadRival; void _payloadSelf;
  const routedVariant = self
    ? variantGrantOf({ modelKey: self.modelKey, imageModelKey: self.imageGenModelKey, profile: self.variantProfile })
    : undefined;
  // The round's duel context as the orchestrator described it, with both sides' profile names: the
  // rival's for the rebuttal note, this side's for its scorecard marker.
  const roundDuel = {
    ...battleWithoutRival,
    ...(sides.rival?.displayName && { rivalName: sides.rival.displayName }),
    ...(self?.displayName && { selfName: self.displayName }),
  };
  const round: Record<string, unknown> = {
    ...unversioned,
    battleContext: roundDuel,
    ...(self && { experimentId: self.experimentId, variantId: self.variantId, variantProfile: self.variantProfile }),
    ...(self?.variantVersion !== undefined && { variantVersion: self.variantVersion }),
    ...(routedVariant && { routedVariant }),
  };

  // THE ROUND'S PLACEHOLDER IS SAID HERE, as the side, on a speak route of this router's own, before the
  // round is recorded: the processor finds it by the correlation id its markers carry and answers into it.
  // The markers are the one battle-marker builder's (`battlePlaceholderContent`), and the placeholder
  // declares no answered message, since a rebuttal answers the rival rather than a person. A placeholder
  // that cannot be posted dispatches nothing, so no rebuttal is generated with nowhere to land.
  let placeholderMessageId: string | undefined;
  try {
    // ONE MESSAGE BY CONSTRUCTION: a duel side's placeholder, which its round-2 answer replaces in place.
    const sent = await speakingAs({ botArn, channelArn, purpose: 'duel' }, () => sendChannelMessage(chimeClient, {
      ChannelArn: channelArn,
      Content: battlePlaceholderContent({
        correlationId: str(p.correlationId),
        battleId,
        round: 2,
        totalRounds: 2,
        rivalBotArn,
        ...(rivalReplyMsgId && { rivalReplyMsgId }),
        // The side's profile name, so the working state names it as round 1 did.
        ...(self?.displayName && { displayName: self.displayName }),
      }),
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: botArn,
    }));
    placeholderMessageId = sent?.MessageId;
  } catch (err) {
    console.error('[Router][rebuttal] the round placeholder could not be posted; the round is not dispatched', {
      correlationId: p.correlationId, errName: (err as Error)?.name, err: (err as Error)?.message,
    });
    return { dispatched: false, reason: 'placeholder-failed' };
  }
  // invokeAsync records the turn (with the side's routed variant and the conversation) before dispatching.
  return (await invokeAsync(processorArn, round))
    ? { dispatched: true, ...(placeholderMessageId && { placeholderMessageId }) }
    : { dispatched: false, reason: 'the round could not be recorded or dispatched', ...(placeholderMessageId && { placeholderMessageId }) };
}


/** The exactly-once claim row the orchestrator writes before it fans round 2 out (`tryClaimOrchestratorFire`). */
const ORCHESTRATOR_CLAIM = '__orchestrator__';


export interface ClearMarkersEvent {
  aeClearMarkers: { channelArn: string; battleId: string; markers: Array<{ messageId: string; botArn: string }> };
}

export interface ClearMarkersOutcome {
  cleared: number;
  reason?: string;
}


/**
 * END A DUEL THIS ROUTER DECIDED TO END, clearing its waiting markers IN PLACE (`clearDuelMarkers`).
 *
 * Never by invoking a router: the remote path resolves `routerArnForClassification`, which this router's own
 * environment does not carry (it reads `ROUTER_ARN_PARAM` only), so a router that asked itself would leave
 * every waiting marker standing on a duel it had ended. The checks are the same either way, because the
 * in-place clear is the function the remote path invokes.
 */
export async function endDuelHere(args: { channelArn: string; battleId: string; reason: BattleEndReason }): Promise<void> {
  await endBattle({
    ...args,
    classification: STATIC_CLASSIFICATION,
    clearMarkers: async (req) => (await clearDuelMarkers(req)).cleared,
  });
}


/**
 * TAKE DOWN AN ENDED DUEL'S WAITING MARKERS, each as the side whose message carries it (step 36).
 *
 * Ending a duel (`endBattle`) clears each waiting side's "answer here" control, an edit of that side's own
 * message, so it is said as that assistant. The caller (the channel flow, the battle administration API)
 * speaks as no assistant and names the markers; this router validates them and edits on a speak route of
 * its own. Every marker is checked against the battle state before anything is edited: the duel was
 * ended, it ran in this conversation, and the message is the one that side recorded as its waiting
 * question. A marker that fails any check is skipped, and the edit removes only `<!--battlewaiting:...-->`
 * (`clearBattleWaitingMarker`), so the question text stays.
 */
export async function clearDuelMarkers(req: ClearMarkersEvent['aeClearMarkers']): Promise<ClearMarkersOutcome> {
  const refuse = (reason: string): ClearMarkersOutcome => {
    console.error('[Router][SecurityEvent] refused a marker clear', { reason, classification: STATIC_CLASSIFICATION });
    return { cleared: 0, reason };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const channelArn = str(req?.channelArn);
  const battleId = str(req?.battleId);
  if (!channelArn || !battleId || !Array.isArray(req?.markers)) return refuse('the clear names no conversation or duel');
  if (!STATIC_CLASSIFICATION) return refuse('this handler serves no classification');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('the conversation is not this classification');
  const rows = await readBattleRows(battleId);
  if (!duelWasAbandoned(rows)) return refuse('the duel was not ended');
  const recordedChannel = battleChannelFrom(rows);
  if (recordedChannel && recordedChannel !== channelArn) return refuse('the duel ran in another conversation');
  const classificationBotArn = await getBotArn();

  // ── THE WORK THE DUEL'S SIDES OPENED ENDS WITH IT (`endDuelTasks`) ──
  //
  // After the checks above, so only a duel proven ended, in this conversation, closes anything. Every end reaches this
  // handler (`endBattle` asks it whether or not a side is waiting), so no side's task is left open for its TTL. A
  // failure closes nothing and the TTL still bounds the task.
  let closedTaskIds = new Set<string>();
  try {
    closedTaskIds = new Set((await endDuelTasks(channelArn, battleId)).map((t) => t.taskId));
  } catch (err) {
    console.warn('[Router][duel] the tasks of the ended duel could not be closed', { battleId, message: (err as Error)?.message });
  }

  let cleared = 0;
  for (const marker of req.markers) {
    const botArn = str(marker?.botArn);
    const messageId = str(marker?.messageId);
    const side = botRowsOnly(rows).find((r) => r.botArn === botArn);
    if (!botArn || !messageId || !side || side.waitingMessageId !== messageId) {
      console.error('[Router][SecurityEvent] skipped a marker the duel did not record', { battleId, asBot: botIdFromArn(botArn) });
      continue;
    }
    if (!(await isSanctionedBattleBot(botArn, classificationBotArn, STATIC_CLASSIFICATION, ASSISTANT_ROLE))) {
      console.error('[Router][SecurityEvent] skipped a marker of an assistant not of this classification', { battleId });
      continue;
    }
    try {
      // THE SAME EDIT DECLARES THE SIDE'S TASK ENDED WITH THE DUEL, so the archive records the ending once, from the
      // message that carried the task, and reports read it as abandoned work (`declareDuelEnded`).
      if (await speakingAs({ botArn, channelArn, purpose: 'duel' },
        () => clearBattleWaitingMarker(channelArn, messageId, botArn, chimeClient, (m) => declareDuelEnded(m, closedTaskIds)))) cleared += 1;
    } catch (err) {
      console.warn('[Router][markers] could not clear a waiting marker', { battleId, message: (err as Error)?.message });
    }
  }
  return { cleared };
}
