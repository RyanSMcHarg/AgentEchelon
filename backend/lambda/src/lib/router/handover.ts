/**
 * A turn the router gives to another assistant: a roommate the delegation chose, or the assistant that owns
 * the work the person's message answers.
 *
 * A handover is a post in the conversation that names its receiver, verified after it is sent, and the
 * receiver reads the message it refers to with its own credentials.
 */
import { GetChannelMessageCommand, ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { principalIdFromArn, type UserTask } from '../task-tracking.js';
import { sendChannelMessage, sendInParts } from '../chime/send.js';
import { capUserMessage, claimCorrelation, hasCorrelationClaim } from '../abuse-controls.js';
import { resolveChannelSize } from '../channel-size.js';
import { roommatesInConversation, type Roommate } from '../assistant-advertisement.js';
import { whoIsHereFrom, type ReadRoster } from '../who-is-here.js';
import { decideDelegation } from '../delegation.js';
import { liveAssistantsForClassification } from '../default-agents.js';
import { handoverContent, handoverMetadata, parseHandover, isAssistantArn, type HandoverMarker } from '../assistant-handover.js';
import { resolveBattleTreatment } from '../experiment-manager.js';
import { botMessageMetadata, type BotMessageAttribution } from '../bot-message-attribution.js';
import { templateLine, type VersionWords } from '../message-lines.js';
import { isSanctionedBattleBot, duelChallengerOf } from '../battle-turn.js';
import { STATIC_CLASSIFICATION, ASSISTANT_ROLE, chimeClient } from './router-env.js';
import { type LexEvent, formatLexSilentResponse, formatLexResponse } from '../lex-envelope.js';
import { BYPASS_TARGETED_ATTR, inboundMessageId } from './turn-request.js';


/**
 * The receipt for a message that answered work belonging to a DIFFERENT assistant (rule 3).
 *
 * Its own copy, deliberately. The ordinary receipt says "picking that back up", which would be a lie
 * here - this assistant is not picking anything up, it is standing aside - and a person who is told
 * their answer was received but then watches a different assistant reply has no way to tell a handover
 * from a bug.
 */
function handoverAcknowledgement(owningAssistantName: string, words: VersionWords = {}): string {
  return templateLine('handover-receipt', words, { values: { name: owningAssistantName } });
}


/**
 * What to CALL the assistant the work went to, in copy a person reads.
 *
 * Its principal id is not it. `Alt-premium` names a role's alt, and in a duel the name in the channel is
 * the duel side's, from its profile - so printing the id would name something the person has never seen, in a
 * message whose only job is to tell them where their answer went.
 *
 * Best-effort, and the fallback is deliberately vague rather than precise-and-wrong: the owning
 * assistant's reply arrives in the conversation moments later under its own name, so a receipt that
 * says "another assistant here" costs a little and a receipt that says `Alt-premium` costs trust.
 *
 * KNOWN GAP, AND AN ATTEMPT AT IT WAS REVERTED (2026-09-21). Only a BATTLE variant resolves here; an
 * ordinary renamed assistant falls to the vague phrasing, because the bot's principal id
 * (`premium-bot`) is not the profile name (`advisor`).
 *
 * The assignment record now maps a bot to its assistant, so the mapping exists - but reading it here
 * made the receipt WORSE in both cases it can actually reach today, which is why it is not wired:
 *
 *   - The only sanctioned handover target in a one-assistant classification is that role's ALT, and
 *     its recorded assistant is `alt-{role}`. That is a record name, not a name anybody has seen, and
 *     printing it is precisely what the paragraph above says costs trust.
 *   - For an ordinary assistant, `displayNameFor(assistant)` without the active version's
 *     `displayName` returns the PROVISIONED name - so a renamed assistant, the one case this was
 *     for, is named by what it used to be called. Precise and wrong is worse than vague.
 *
 * What it needs, stated so the next attempt starts from it: resolve the assistant's ACTIVE VERSION
 * and take its `displayName` (that is where a rename lives, and what `apply-assistant-name.ts`
 * pushes onto the identity), and skip record-shaped names rather than rendering them. Neither is
 * hard; both were missing, and the case they serve - a second ordinary assistant in one
 * classification - does not exist yet, so the machinery was pure risk.
 */
export async function owningAssistantDisplayName(owningBotArn: string): Promise<string> {
  try {
    // The duel's challenger in this classification, when the work went to it.
    const challenger = await duelChallengerOf(STATIC_CLASSIFICATION);
    const variant = challenger && challenger.botArn === owningBotArn ? await resolveBattleTreatment(challenger.assistant) : null;
    if (variant?.displayName) return variant.displayName;
  } catch (err) {
    console.warn('[Router] could not resolve the owning assistant\'s display name:', err);
  }
  return 'another assistant here';
}


/**
 * One message's text, read by id as a given bearer.
 *
 * Exists so a handover can carry a reference instead of the question: the receiver resolves what it was
 * asked with its own credentials, and a bearer that may not read this conversation gets nothing rather
 * than a copy somebody else decided to send it.
 *
 * Returns '' on any failure - not entitled, deleted, redacted, unreadable. The caller then behaves as it
 * does for any message it cannot see, which is the same fail direction every other read here takes.
 */
export async function readMessageText(channelArn: string, messageId: string, bearerArn: string): Promise<string> {
  try {
    const res = await chimeClient.send(new GetChannelMessageCommand({
      ChannelArn: channelArn,
      MessageId: messageId,
      ChimeBearer: bearerArn,
    }));
    const raw = res.ChannelMessage?.Content || '';
    // Content is URL-encoded on the wire, exactly as the Lex transcript is, so it is decoded the same
    // way and the two entries produce the same string for the same message. Markers are NOT stripped
    // here: the flow already strips them before a message reaches a turn, and stripping twice would
    // differ from what the direct entry produces for the same text.
    return decodeURIComponent(raw).trim();
  } catch (err) {
    console.warn('[Router] could not resolve the referenced message; the turn sees no text', {
      messageId, err: (err as { name?: string })?.name ?? err,
    });
    return '';
  }
}


/**
 * THE ASSISTANTS SHARING THIS CONVERSATION, and what each of them advertises.
 *
 * Called BEFORE classification, because their advertised lines become categories in the one
 * classification this turn makes. That ordering is what removed a second model call.
 *
 * ── THE GATE IS A CACHED LOOKUP, AND IT IS THE WHOLE COST CONTROL ────────────────────────────────
 *
 * "Could this classification hold a roommate at all" is answered from the assistant index, which is cached per
 * container. It is false for every deployment that has not asked for a second assistant, and those
 * therefore read no roster, fetch no advertisement, and send no larger prompt. Where it is true the turn
 * pays one `ListChannelMemberships`; the advertisements themselves are cached per assistant.
 *
 * ── EVERY FAILURE RETURNS NO ROOMMATES ──────────────────────────────────────────────────────────
 *
 * An unreadable assistant index, an unreadable roster, a missing advertisement: all mean this turn classifies
 * against its own pack exactly as it would have before any of this existed. A routing improvement must
 * never cost a person their reply (tenet D5).
 *
 * ── THE ROSTER IT READ BELONGS TO THIS TURN ─────────────────────────────────────────────────────
 *
 * The membership read also answers the "who is here" section, so it is returned beside the roommates,
 * tagged with the conversation and the answering assistant it was built for. The turn hands it to its own
 * dispatch, and `rosterForDispatch` forwards it only into a dispatch for that same conversation and
 * assistant (`lib/who-is-here.ts`).
 */
export async function resolveRoommatesForTurn(args: {
  channelArn: string;
  selfBotArn: string;
  classification: string;
}): Promise<{ roommates: Roommate[]; roster?: ReadRoster }> {
  const { channelArn, selfBotArn, classification } = args;
  if (!channelArn || !selfBotArn) return { roommates: [] };
  let roster: ReadRoster | undefined;
  try {
    const liveAssistants = await liveAssistantsForClassification(classification);
    if (liveAssistants.filter((s) => s.botArn !== selfBotArn).length === 0) return { roommates: [] };

    const size = await resolveChannelSize(chimeClient, channelArn, selfBotArn);
    if (size.unknown || size.refused) return { roommates: [] };
    const botArnsInRoom = size.members.filter((m) => m.isBot).map((m) => m.arn);
    roster = { channelArn, selfBotArn, roster: whoIsHereFrom(size.members, selfBotArn, []) };
    if (botArnsInRoom.filter((a) => a !== selfBotArn).length === 0) return { roommates: [], roster };

    const roommates = await roommatesInConversation({
      botArnsInRoom,
      selfBotArn,
      liveAssistants: liveAssistants.map((s) => ({ handle: s.handle, botArn: s.botArn, role: s.role })),
    });
    roster = { channelArn, selfBotArn, roster: whoIsHereFrom(size.members, selfBotArn, roommates) };
    return { roommates, roster };
  } catch (err) {
    console.warn('[Router] could not resolve this conversation\'s other assistants; classifying against '
      + 'this assistant\'s own pack only', { err: err instanceof Error ? err.message : String(err) });
    return { roommates: [], roster };
  }
}


/**
 * ACT ON WHAT THE CLASSIFICATION DECIDED: hand the turn over, ask which assistant, or keep it.
 *
 * No model call of its own. The decision was already made by the turn's single classification over the
 * merged pack, so this reads a key and acts.
 *
 * Returns a Lex response when this assistant is done - having handed over, or having asked - and null
 * when it should answer the turn itself.
 */
export async function actOnDelegation(args: {
  event: LexEvent;
  channelArn: string;
  selfBotArn: string;
  roommates: Roommate[];
  classifiedIntent: string;
  /** What this assistant's lines are worded from. */
  words?: VersionWords;
}): Promise<ReturnType<typeof formatLexResponse> | null> {
  if (args.roommates.length === 0) return null;
  const decision = decideDelegation({
    classifiedIntent: args.classifiedIntent,
    roommates: args.roommates,
  });
  if (decision.kind !== 'keep') {
    console.log('[Router] delegation decision', {
      decision: decision.kind,
      classifiedIntent: args.classifiedIntent,
      ...(decision.kind === 'handover' ? { to: decision.roommate.assistant, key: decision.key } : {}),
      ...(decision.kind === 'ask' ? { candidates: decision.roommates.map((r) => r.assistant) } : {}),
    });
  }
  if (decision.kind === 'keep') return null;

  if (decision.kind === 'ask') {
    // REFUSING TO CHOOSE IS AN ANSWER, SO IT IS SAID. Naming the candidates is the whole value: the
    // person can then address one directly, which is the thing they could not do when they did not know
    // the other assistant was there.
    const names = decision.roommates.map((r) => r.advertisement.displayName);
    const and = templateLine('roommates-ambiguous', args.words, { section: 'label.and' });
    return formatLexResponse(args.event, [{
      contentType: 'PlainText',
      content: templateLine('roommates-ambiguous', args.words, { values: { names: names.join(` ${and} `) } }),
    }]);
  }

  // ── ONE HANDOVER PER MESSAGE, WHATEVER DELIVERY DOES ──────────────────────────────────────────
  //
  // Amazon Chime SDK delivery is at-least-once, so a redelivered message reaches this point again as a
  // fresh turn that has not arrived by handover - the chain bound cannot see it - and would dispatch a
  // second model turn to the same specialist for the same question. The person would get two answers and
  // the deployment would pay for both.
  //
  // CLAIMED BEFORE THE DISPATCH, because the thing being made once is the dispatch. Fails OPEN like every
  // claim here: a dedup table hiccup must not swallow a person's question.
  const inboundForDedup = inboundMessageId(args.event) || '';
  if (inboundForDedup && !(await claimCorrelation(`delegate-${inboundForDedup}`))) {
    console.log('[Router] this message has already been handed over; not dispatching a second turn', {
      inboundMessageId: inboundForDedup, to: decision.roommate.assistant,
    });
    return formatLexSilentResponse(args.event);
  }

  const handedOver = await dispatchTurnToRoommate({
    event: args.event,
    channelArn: args.channelArn,
    roommate: decision.roommate,
    selfBotArn: args.selfBotArn,
    intentKey: decision.key,
  });
  if (!handedOver) return null;

  // ── THIS ASSISTANT ANSWERS, AND ITS ANSWER IS WHERE THE QUESTION WENT ────────────────────────────
  //
  // Not silence. A person who asked one assistant and is answered by another has no way to tell a
  // handover from a bug, and the one they addressed going quiet is the part that reads as broken. So the
  // turn's response says it was passed on and NAMES who has it - and the specialist's reply follows as
  // its own message, which is the order a person can follow: acknowledgement, then answer.
  //
  // RETURNED RATHER THAN POSTED, unlike the task handover's receipt. That one is posted and targeted
  // because it answers a message that may itself have been private; this turn answers a question the
  // person asked the room, so the room is where the acknowledgement belongs - returning it keeps it on the
  // same visibility as the question.
  //
  // THE DISPLAY NAME, never the handle. `ops-premium` is an internal identifier; what a person is told to
  // expect has to match the name they will see on the reply.
  return formatLexResponse(args.event, [{
    contentType: 'PlainText',
    content: handedToRoommateAcknowledgement(decision.roommate.advertisement.displayName, args.words),
  }]);
}


/**
 * What this assistant says when it passes a question to a roommate.
 *
 * Its own copy rather than the task handover's, because the two are not the same event: that one answers
 * work already under way ("that answers work X is handling"), and this is a fresh question that belongs
 * to somebody else. Telling a person their message continued a chain that does not exist would be worse
 * than saying nothing.
 *
 * Said from the `handed-to-roommate` message template, as the handover receipt beside it is said from
 * `handover-receipt`, so both carry the assistant's wording and are reworded the same way (ADR-062).
 */
function handedToRoommateAcknowledgement(assistantDisplayName: string, words: VersionWords = {}): string {
  return templateLine('handed-to-roommate', words, { values: { name: assistantDisplayName } });
}


/**
 * Hand a person's message to a roommate by POSTING A HANDOVER MESSAGE targeted at it, carrying a
 * REFERENCE and never the question (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION §3.4).
 *
 * NOT AN INVOKE. This handler never starts another assistant's turn itself: the channel flow routes the
 * handover (post-processing if the flow could not), and the receiving turn reads it back and verifies it
 * before acting (`verifyHandover`). So an assistant reaches another only through a stored conversation
 * message, under the same bearer pinning and read rules as every other message.
 *
 * THE RECEIVER READS THE PERSON'S MESSAGE ITSELF, with its own permissions, and fails closed if it may
 * not. The boundary is the receiver's own read access rather than this assistant's judgment about what is
 * safe to repeat, and nothing is republished because nothing was copied.
 */
async function dispatchTurnToRoommate(args: {
  event: LexEvent;
  channelArn: string;
  roommate: { assistant: string; botArn: string; role: string; advertisement: { displayName: string } };
  selfBotArn: string;
  /** The receiver's own advertised key this turn was placed in. */
  intentKey: string;
}): Promise<boolean> {
  // THROUGH THE SHARED RESOLVER, because a flow-entry turn carries the id as a bypass attribute rather
  // than as `CHIME.message.id`. Without an id there is nothing to reference, so nothing is handed over.
  const inboundId = inboundMessageId(args.event);
  if (!inboundId) {
    console.warn('[Router] no inbound message id to hand over; this assistant keeps the turn', {
      to: args.roommate.assistant, intentKey: args.intentKey,
    });
    return false;
  }
  const posted = await postHandover({
    channelArn: args.channelArn,
    selfBotArn: args.selfBotArn,
    receiver: { name: args.roommate.advertisement.displayName || args.roommate.assistant, botArn: args.roommate.botArn },
    // THE KEY THE RECEIVER'S OWN TAXONOMY NAMED, so it does not re-classify an empty transcript and lose
    // its own per-intent delivery option and model route. It came out of the RECEIVER's advertisement.
    marker: {
      personMessageId: inboundId,
      personSenderArn: args.event.requestAttributes?.['CHIME.sender.arn'] || '',
      personWasPrivate: args.event.requestAttributes?.[BYPASS_TARGETED_ATTR] === '1',
      kind: 'capability',
      intent: args.intentKey,
    },
  });
  if (posted) {
    console.log('[Router] handed the turn to a roommate', {
      to: args.roommate.assistant, role: args.roommate.role, inboundId, intentKey: args.intentKey,
    });
  }
  return posted;
}


/**
 * Post a handover message: targeted at the receiver, led by its address token, marked in `Metadata`.
 * Returns whether it was posted. See `lib/assistant-handover.ts` for the bounds it carries.
 */
async function postHandover(args: {
  channelArn: string;
  selfBotArn: string;
  receiver: { name: string; botArn: string };
  marker: HandoverMarker;
  /** The person's words, on a task handover only (`handoverContent`). */
  personText?: string;
}): Promise<boolean> {
  try {
    // ONE MESSAGE BY CONSTRUCTION: the receiving assistant takes this instruction as its turn's one message, so it is
    // never split into parts that would each start a turn.
    await sendChannelMessage(chimeClient, {
      ChannelArn: args.channelArn,
      Content: encodeURIComponent(handoverContent(args.receiver, args.personText ? capUserMessage(args.personText) : undefined)),
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: args.selfBotArn,
      // READABLE BY THE SENDER AND THE RECEIVER ONLY. The room is told where the question went by the
      // acknowledgment; this message is the instruction, and nobody else needs to see it.
      Target: [{ MemberArn: args.receiver.botArn }],
      Metadata: handoverMetadata(args.marker),
    });
    return true;
  } catch (err) {
    console.error('[Router] could not post the handover; answering here instead', {
      to: args.receiver.botArn.split('/').pop(), kind: args.marker.kind,
      err: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}


/**
 * THE AUTHORITY FOR A HANDED-OVER TURN IS THE HANDOVER MESSAGE, READ BACK, NOT THE PAYLOAD.
 *
 * Read as THIS turn's bearer, which Amazon Chime SDK permits only to the message's sender and its
 * `Target`. Accepted only when all hold:
 *  - it is a handover (`parseHandover`), and its `personMessageId` is the message this turn answers;
 *  - its sender is an assistant this classification sanctions, and not this assistant;
 *  - it is targeted at this assistant.
 * A read moments after the post can miss, so it is retried once, as the private-address check is.
 *
 * Returns the verified marker and the sender's assistant id, or null. A null ends the turn quietly: there is
 * no person waiting on a handover that does not exist, and a forged one deserves no reply.
 */
export async function verifyHandover(args: {
  channelArn: string;
  handoverMessageId: string;
  personMessageId: string;
  selfBotArn: string;
  classificationBotArn: string;
}): Promise<{ marker: HandoverMarker; fromAssistantId: string; content: string } | null> {
  let message: { Content?: string; Metadata?: string; Sender?: { Arn?: string }; Target?: Array<{ MemberArn?: string }> } | undefined;
  for (let attempt = 1; attempt <= 2 && !message; attempt++) {
    if (attempt > 1) await new Promise((r) => setTimeout(r, 250));
    try {
      const res = await chimeClient.send(new GetChannelMessageCommand({
        ChannelArn: args.channelArn,
        MessageId: args.handoverMessageId,
        ChimeBearer: args.selfBotArn,
      }));
      message = res.ChannelMessage;
    } catch (err) {
      if (attempt === 2) {
        console.warn('[Router] the handover this turn names is not readable to it', {
          handoverMessageId: args.handoverMessageId, err: (err as { name?: string })?.name ?? err,
        });
      }
    }
  }
  if (!message) return null;
  const marker = parseHandover(message.Metadata);
  const senderArn = message.Sender?.Arn || '';
  const targeted = (message.Target || []).some((t) => t.MemberArn === args.selfBotArn);
  const reject = (reason: string) => {
    console.error('[Router][SecurityEvent] a handed-over turn named a message that is not a valid handover to it; refusing', {
      reason, handoverMessageId: args.handoverMessageId, sender: senderArn.split('/').pop(),
    });
    return null;
  };
  if (!marker) return reject('not-a-handover');
  if (marker.personMessageId !== args.personMessageId) return reject('references-another-message');
  if (!isAssistantArn(senderArn) || senderArn === args.selfBotArn) return reject('sender-not-another-assistant');
  if (!targeted) return reject('not-targeted-at-this-assistant');
  if (!(await isSanctionedBattleBot(senderArn, args.classificationBotArn, STATIC_CLASSIFICATION, ASSISTANT_ROLE))) {
    return reject('sender-not-sanctioned-in-this-classification');
  }
  let content = '';
  try { content = decodeURIComponent(message.Content || ''); } catch { content = message.Content || ''; }
  return { marker, fromAssistantId: principalIdFromArn(senderArn), content };
}


/**
 * A person's message answers work a DIFFERENT assistant owns, so give it to that assistant.
 *
 * ROUTING FOLLOWS THE TASK, NEVER THE TARGET. Whether the person addressed nobody
 * or addressed the wrong assistant is the same case, because targeting is a DELIVERY concern the client
 * already settled at send - it says who sees the message, not what the message is about. What it is
 * about is answerable from the task alone: the chain names its `assistantId`, and that assistant is the
 * one that can act on it.
 *
 * The transport is the handler bypass, the same seam the round-2 dispatch and the delegation to an alt
 * already run on. It is not a message from one assistant to another, and it cannot be: ADR-023 measured
 * that Amazon Chime SDK does not deliver a bot-authored message to another bot's Lex (bot to bot, 0
 * invocations; the identical user to bot control, 1), so a handover sent as a message would silently
 * reach nobody. When ADR-023's B-proxy identities land this can move onto them; until then this is the
 * only route that arrives.
 *
 * IDENTITY IS VALIDATED, NOT ASSUMED. The owning bot's ARN is reconstructed from the task's
 * `assistantId` against this turn's own app instance, then checked with `isSanctionedBattleBot` - the
 * same gate that stops a caller-supplied identity becoming an impersonation seam - so a task carrying a
 * junk or foreign `assistantId` cannot make this handler invoke a turn as an arbitrary bot.
 *
 * Returns TRUE when the turn was handed over and this assistant owes nothing further. FALSE means it
 * could not be handed over, and the caller tells the person the owning assistant could not be reached.
 * It must not answer in the owner's place: applying the message to the chain as
 * this assistant moves the owner's work onto it on the strength of a transient failure.
 */
export async function handOverToOwningAssistant(args: {
  task: UserTask;
  event: LexEvent;
  channelArn: string;
  senderArn: string;
  selfBotArn: string;
  classificationBotArn: string;
  /** Who this turn is, for the receipt below. See `SpokenAs.attribution`. */
  attribution?: BotMessageAttribution;
  /** What this assistant's receipt is worded from. */
  words?: VersionWords;
}): Promise<boolean> {
  const { task, event, channelArn, senderArn, selfBotArn, classificationBotArn, attribution } = args;
  const owningAssistantId = task.assistantId;
  const selfAssistantId = principalIdFromArn(selfBotArn);
  if (!owningAssistantId || owningAssistantId === selfAssistantId) return false;

  // The owning bot lives in the SAME app instance as this one, so its ARN is this bot's with the
  // principal swapped. Derived rather than stored: a second copy of an ARN is a second thing that can
  // disagree with the wiring it describes, and the sanction check below is what makes deriving it safe.
  const owningBotArn = `${selfBotArn.substring(0, selfBotArn.lastIndexOf('/') + 1)}${owningAssistantId}`;
  if (!(await isSanctionedBattleBot(owningBotArn, classificationBotArn, STATIC_CLASSIFICATION, ASSISTANT_ROLE))) {
    console.error('[Router][SecurityEvent] a task names an assistant this classification does not sanction; not handing over', {
      taskId: task.taskId, owningAssistantId, classification: STATIC_CLASSIFICATION,
    });
    return false;
  }

  // ONCE PER INBOUND MESSAGE, AND THE MARK RECORDS A DISPATCH THAT HAPPENED. Delivery is
  // at-least-once, and this runs ahead of the turn's own correlation claim (`fulfil-`), which cannot
  // cover it: that claim is minted per FULFILLMENT, and a redelivery of the same message is a new one.
  // Unmarked, a duplicate delivery gives the person two receipts and the owning assistant two turns on
  // one message - the visible half of the same defect the placeholder claim exists to prevent.
  //
  // TAKEN BEFORE THE DISPATCH, THE MARK CAUSED WHAT IT PREVENTED. A container that died between
  // claiming and invoking left the mark standing with no turn behind it, and the redelivery read it as
  // "the first handover stands" - so no invoke was ever issued and nobody answered the person at all.
  // The mark is therefore a record of a dispatch, written after one, and a delivery that finds no mark
  // does the work: the first delivery, or the redelivery of one that never got there.
  //
  // WHAT THAT TRADES. Two deliveries inside the dispatch window - the invoke itself - both find no
  // mark and both dispatch. Priced deliberately: a redelivery arrives seconds later rather than inside
  // a millisecond invoke, and a doubled answer is recoverable where a dropped one is not.
  //
  // Keyed on the message, so it is the same key from either entry (`inboundMessageId`). Fails OPEN
  // like every claim here: a dedup table hiccup must not swallow a person's answer.
  const inboundId = inboundMessageId(event);
  const handoverMark = inboundId ? `handover-${inboundId}` : '';
  if (handoverMark && await hasCorrelationClaim(handoverMark)) {
    console.log('[Router] this message was handed over already; the first handover stands', {
      taskId: task.taskId, messageId: inboundId,
    });
    // TRUE, not false. The handover already happened, so this delivery owes nothing - falling through
    // to answer it would put the receiving assistant's reply beside the owning assistant's.
    return true;
  }

  // A HANDOVER MESSAGE, NOT AN INVOKE (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION §3.4). The person's
  // words ride it because their answer may have been addressed privately to THIS assistant, which the
  // owner cannot read; the handover is readable only by this assistant and the owner, so the words reach
  // exactly the assistant the payload used to carry them to.
  if (!inboundId) return false;
  const posted = await postHandover({
    channelArn,
    selfBotArn,
    receiver: { name: await owningAssistantDisplayName(owningBotArn), botArn: owningBotArn },
    marker: {
      personMessageId: inboundId,
      personSenderArn: senderArn,
      personWasPrivate: event.requestAttributes?.[BYPASS_TARGETED_ATTR] === '1',
      kind: 'task',
      taskId: task.taskId,
    },
    personText: event.inputTranscript ? decodeURIComponent(event.inputTranscript) : '',
  });
  if (!posted) {
    // NOTHING WAS SAID AND NOTHING WAS MARKED, which is what makes the caller's notice honest: no
    // receipt contradicts it, and a redelivery or a resend is free to attempt the handover again.
    return false;
  }

  // The dispatch stands, so record it - and let the RECORD decide who speaks. A delivery that loses
  // this claim raced one that already dispatched and posted, so it stays quiet rather than telling the
  // person a second time where their answer went.
  const speaksForTheHandover = !handoverMark || await claimCorrelation(handoverMark);

  // THE RECEIPT FOLLOWS THE DISPATCH, and it is POSTED rather than returned.
  //
  // It follows because it is a promise about something that has to be true by the time it is read.
  // Sent first, an invoke that then threw left the person told that another assistant had their answer
  // while this one answered it instead, under a name they were never given.
  //
  // It is posted rather than returned because a Lex reply inherits the INBOUND's targeting, so
  // returning this as the turn's message would make it public exactly when the person did not address
  // anyone - broadcasting to the channel that a message it never saw was passed somewhere. Targeted
  // here explicitly, which is the whole of rule 2's "the code targets it".
  //
  // Best-effort in this direction only: a person who gets the answer without the receipt has lost a
  // courtesy, so a failed post does not undo a dispatch that already stands.
  if (speaksForTheHandover) {
    try {
      await sendInParts(chimeClient, {
        ChannelArn: channelArn,
        text: handoverAcknowledgement(await owningAssistantDisplayName(owningBotArn), args.words),
        Type: ChannelMessageType.STANDARD,
        Persistence: ChannelMessagePersistenceType.PERSISTENT,
        ChimeBearer: selfBotArn,
        Target: [{ MemberArn: senderArn }],
        // THE HANDING-OVER ASSISTANT'S OWN ATTRIBUTION, not the receiving one's: this receipt is said
        // by the assistant that is standing down, and the turn that follows is attributed separately
        // by the assistant that runs it.
        Metadata: botMessageMetadata(attribution),
      });
    } catch (err) {
      console.warn('[Router] could not post the handover receipt (the handover still stands):', err);
    }
  }
  console.log('[Router] handed the turn to the assistant that owns the chain', {
    taskId: task.taskId, from: selfAssistantId, to: owningAssistantId,
  });
  return true;
}
