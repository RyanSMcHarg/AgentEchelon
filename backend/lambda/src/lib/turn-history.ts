/**
 * The turn's history: the one reader of conversation content a turn is given, bounded at the turn's own message,
 * with the privacy rule that decides which targeted messages a reply may see (`privateReaderOf`,
 * `historyMessageReaches`) and the history images the conversation holds (DESIGN-TURN-PROCESSOR-DECOMPOSITION
 * step 2).
 */
import { parseHandover } from './assistant-handover.js';
import { movedMessageIds } from './moved-subject.js';
import { refusedMessageIds } from './refused-message.js';
import { type ChannelMessageSummary } from '@aws-sdk/client-chime-sdk-messaging';
import { isPlaceholderMessage } from './turn-declaration.js';
import { speakerIdFrom, speakerKindFor, type Speaker } from './transcript-attribution.js';
import { extractAttachment } from './battle-attachment.js';
import { conversationHoldsHistoryImageKey, fetchAttachmentBytes, type S3GetClient } from './attachment-bytes.js';
import { attachmentFitsModelLimits, recordAttachmentOverBudget } from './attachment-budget.js';
import { appInstanceArnOf, userArnFor } from './person-arn.js';
import { readRelayedMessage } from './relayed-message.js';
import { recentChannelMessages, decodeContent } from './chime/history.js';
import type { ConversationMessage } from './turn-contract.js';
import { messagingClient } from './turn-identity.js';
import { imageFormatFromContentType } from './turn-prompt.js';


/**
 * WHERE THIS TURN'S HISTORY ENDS.
 *
 * History is what came BEFORE the message this turn answers. The listing reads the newest messages
 * in the channel, so without a bound it also returns what arrived AFTER that message: the queued
 * messages waiting behind this turn, and the queue notice announcing them. Measured live: a turn
 * answering "What is AgentEchelon?" loaded "How does it work?", "Who created it" and "Who is Spot"
 * (`roles: 'auuu'`) while the router held all three in the queue, answered them, and the reading then
 * proposed work that was already done. ADR-033's `waiting` stage is explicit that a turn does nothing
 * to the queue and finishes the turn it is on.
 *
 * So the history stops at the turn's own message, found by its id when the turn has one and otherwise
 * by the newest message from this sender with this text. Ids the queue holds are excluded as well,
 * which covers a turn that cannot find its own message.
 */
export interface HistoryBound {
  /** The Amazon Chime SDK message id this turn answers, when known. */
  currentMessageId?: string;
  /** Who sent it, so a text match cannot anchor on somebody else's identical message. */
  senderArn?: string;
  /** Message ids that belong to the queue rather than to the past: queued and amending messages. */
  excludeIds?: string[];
  /**
   * THE ANSWER IS POSTED TO THE ROOM whatever the inbound's targeting: a resumed chain's answer and a
   * duel side. Such a turn is given no targeted message, as if its own message were untargeted.
   */
  answeredInPublic?: boolean;
  /**
   * The conversation's classification: a message its relay posted with the `relayed` marker (`readRelayedMessage`) is the
   * message of the person it is attributed to, as sender, speaker and words, so a relayed turn anchors on it once.
   */
  classification?: string;
}


/**
 * A MESSAGE AS ITS PERSON SAID IT: a message the conversation's classification's relay posted with the `relayed` marker is
 * the attributed person's, as sender and words; every other message is its sender's, as listed.
 */
export function asItsPerson<M extends { Sender?: { Arn?: string; Name?: string }; Content?: string; Metadata?: string }>(
  m: M, classification: string | undefined,
): M {
  const relayed = classification ? readRelayedMessage(m, classification) : null;
  const app = relayed ? appInstanceArnOf(m.Sender?.Arn ?? '') : null;
  if (!relayed || !app) return m;
  return { ...m, Sender: { Arn: userArnFor(app, relayed.speaker) }, Content: encodeURIComponent(relayed.text) };
}


/**
 * WHO A TARGETED MESSAGE IN HISTORY MAY REACH: ONLY A REPLY ITS AUDIENCE ALREADY SEES.
 *
 * The assistant can read a message addressed privately to it, so a private request is in its listing.
 * A turn whose reply has a wider audience than that message could repeat it to people it was never
 * addressed to. Measured on the live turn-queue e2e 2026-09-14: after `/stop` on a private briefing
 * request, the stop evaluation's room-visible reply named the request's topic, although its prompt
 * carried only a neutral label and told it not to. A prompt instruction is not a boundary; what the
 * model is not given it cannot repeat.
 *
 * So every targeted message is left out by default, and kept only when the reply's audience is known
 * to be one person who already sees it: this turn's own message is targeted and was sent by the person
 * the turn answers, the answer is not posted publicly, and that person sent the message or is among its
 * targets. A turn with no message of its own (a reading, a stop evaluation, a join recap), an
 * untargeted message, or a public answer is given no targeted message at all. A join recap is addressed
 * to the new member alone, and what others said privately before they joined is not theirs to read.
 *
 * Returns that one person, or undefined when the reply's audience is wider than any target.
 */
export function privateReaderOf(
  own: Pick<ChannelMessageSummary, 'Sender' | 'Target'> | undefined,
  bound: Pick<HistoryBound, 'senderArn' | 'answeredInPublic'>,
): string | undefined {
  if (!own || bound.answeredInPublic || !bound.senderArn) return undefined;
  if (own.Sender?.Arn !== bound.senderArn) return undefined;
  return targetsOf(own).length > 0 ? bound.senderArn : undefined;
}


/** May `reader` see this message? An untargeted message is everyone's; a targeted one is its sender's and its targets'. */
export function historyMessageReaches(
  m: Pick<ChannelMessageSummary, 'Sender' | 'Target'>,
  reader: string | undefined,
): boolean {
  const targets = targetsOf(m);
  if (targets.length === 0) return true;
  if (!reader) return false;
  return m.Sender?.Arn === reader || targets.includes(reader);
}


function targetsOf(m: Pick<ChannelMessageSummary, 'Target'>): string[] {
  return (Array.isArray(m.Target) ? m.Target : [])
    .map((t) => t?.MemberArn)
    .filter((a): a is string => !!a);
}


export async function loadChannelHistory(
  channelArn: string,
  botArn: string,
  currentMessage: string,
  bound: HistoryBound = {},
): Promise<ConversationMessage[]> {
  const MAX_HISTORY_PAIRS = 5;

  try {

    // A HANDOVER IS SAID PRIVATELY IN THE CONVERSATION, ONE ASSISTANT TO ANOTHER (lib/assistant-handover.ts), and is
    // left out of the PROMPT only: the turn already holds the person's question, from their own message or, on a
    // task handover, from the verified handover, so including it would repeat that question as another assistant's line.
    // A RELAYED TEXT OR EMAIL REPLY IS ITS PERSON'S (`asItsPerson`): read as the person from here on, so the anchor below finds
    // the turn's own relayed message by its person, and history attributes every relayed message to its person.
    const listed = (await recentChannelMessages(messagingClient, channelArn, botArn)).filter((m) => !parseHandover(m.Metadata))
      .map((m) => asItsPerson(m, bound.classification)).slice().reverse();
    if (listed.length === 0) return [];

    // THE ANCHOR: this turn's own message. By id first; otherwise the NEWEST human message from this
    // sender with this text, because a later identical message is still later than the one answered
    // and the queue exclusion below removes it.
    let anchor = bound.currentMessageId
      ? listed.findIndex((m) => m.MessageId === bound.currentMessageId)
      : -1;
    /**
     * THE ID RESOLVED, so the skip below can use it and need not read anybody's words.
     *
     * Recorded here rather than recomputed because `anchor` is about to be overwritten by the text
     * fallback, and the two questions are different: "where does history stop" tolerates a guess,
     * "is this the person's own message" should not make one when an exact answer exists.
     */
    const anchoredById = anchor >= 0;
    if (anchor < 0 && bound.senderArn && currentMessage.trim()) {
      for (let i = listed.length - 1; i >= 0; i--) {
        const m = listed[i];
        if (m.Sender?.Arn === bound.senderArn && decodeContent(m.Content || '').trim() === currentMessage.trim()) {
          anchor = i;
          break;
        }
      }
    }
    const excluded = new Set(bound.excludeIds ?? []);
    // A SUBJECT MOVED TO ANOTHER CONVERSATION IS NOT THIS ONE'S CONTEXT. The exchange that carried it stays
    // readable here, and the turn is answered without it (`lib/moved-subject.ts`).
    const transcript = listed.map((m) => ({
      id: m.MessageId, fromAssistant: (m.Sender?.Arn || '').includes('/bot/'), content: m.Content,
    }));
    for (const id of movedMessageIds(transcript)) excluded.add(id);
    // WHAT THE INPUT GUARDRAIL REFUSED IS NOT CONTEXT EITHER: it scores this turn's text alone, so a refused message read back
    // from the conversation would reach the model unscored (`lib/refused-message.ts`).
    for (const id of refusedMessageIds(transcript)) excluded.add(id);
    const reader = privateReaderOf(anchor >= 0 ? listed[anchor] : undefined, bound);
    const messages = (anchor >= 0 ? listed.slice(0, anchor) : listed)
      .filter((m) => !m.MessageId || !excluded.has(m.MessageId))
      .filter((m) => historyMessageReaches(m, reader));
    if (anchor < 0 && (bound.currentMessageId || bound.senderArn)) {
      // Not an error - the message may be older than the window - but it means only the queue
      // exclusion bounds this history, and a missing bound is exactly the defect this bound prevents.
      console.warn('[AsyncProcessor] could not find this turn\'s own message in history; bounding by the queue only', {
        hadId: !!bound.currentMessageId, excluded: excluded.size,
      });
    }

    const history: ConversationMessage[] = [];

    for (const msg of messages) {
      const senderArn = msg.Sender?.Arn || '';
      const rawContent = msg.Content || '';
      const content = decodeContent(rawContent);

      if (!content.trim()) continue;

      const isBot = senderArn.includes('/bot/') || senderArn === botArn;
      // Perspective-based role: assistants are first-class PEERS, so from the model's own vantage only
      // ITS OWN prior turns are `assistant`; every OTHER participant - the human AND any other assistant
      // (e.g. a battle rival) - is the `user` side. This is what lets another assistant's image ride a
      // valid `user` turn (Bedrock permits image blocks only on user turns) and be perceived naturally,
      // rather than being an invalid image block on an `assistant` turn.
      const isSelfBot = senderArn === botArn;

      // ── SKIP THIS TURN'S OWN MESSAGE: BY ID, AND ONLY BY TEXT WHEN THERE IS NO ID ───────────────
      //
      // It is added to the prompt separately, so leaving it here sends it to the model twice.
      //
      // MATCHING ON WORDS WAS THE WEAK PART. Identical text is not identity: a person who asks the
      // same thing twice has the earlier one dropped out of its own history, and any change that
      // altered the string on one side of the comparison but not the other silently stopped skipping
      // anything - which is exactly what stamping the inbound id would have done had this stayed a
      // text compare. The anchor above has read the id first since it was added; this line had not
      // caught up, so one function asked the same question two ways.
      //
      // The text path remains for the turns that genuinely have no id to use - a Lex turn before the
      // flow stamped one, a proactive turn, a message older than the listed window - because the
      // alternative there is not a better match but no skip at all.
      if (anchoredById) {
        if (msg.MessageId === bound.currentMessageId) continue;
      } else if (!isBot && content.trim() === currentMessage.trim()) continue;

      // Skip placeholder messages (see isPlaceholderMessage: matched on the `corr` marker every
      // placeholder carries, NOT on its punctuation).
      if (isBot && isPlaceholderMessage(content)) continue;

      // Vision-through-conversation: capture an IMAGE attachment carried on this message (from the
      // message Metadata's `attachment` - the same shape a generated image rides on, see
      // buildImageGenAttachment). Metadata-only here (no S3 fetch): a later bounded step resolves the
      // bytes. Non-image attachments (documents) are ignored. Best-effort - a parse miss just omits it.
      // The key is user-controlled Metadata, so it is kept only when it belongs to this conversation
      // and to the message's sender (`conversationHoldsHistoryImageKey`), the check the current-turn
      // and battle vision paths make with `senderOwnsAttachmentKey`.
      const att = extractAttachment(msg.Metadata);
      const images =
        att && imageFormatFromContentType(att.contentType) && conversationHoldsHistoryImageKey(att.fileKey, channelArn, senderArn)
          ? [{ fileKey: att.fileKey, contentType: att.contentType }]
          : undefined;

      // ADR-027 part 1: keep the identity this loop already resolved. `isBot` and `isSelfBot` were
      // both computed and then thrown away, which is why a peer assistant reached the model shaped
      // exactly like a human instruction. The display name is the one the channel already returns on
      // the message - no extra lookup, and no IdP call on the hot path.
      const speaker: Speaker = {
        // The PRINCIPAL id, not the raw ARN: this and the current turn's speaker are read from
        // different places and are compared for equality, so they must be the same shape by
        // construction rather than by coincidence.
        id: speakerIdFrom(senderArn),
        name: msg.Sender?.Name,
        kind: speakerKindFor(senderArn, botArn),
      };

      history.push({
        role: isSelfBot ? 'assistant' : 'user',
        content,
        speaker,
        isSelf: isSelfBot,
        ...(images && { images }),
      });
    }

    const maxItems = MAX_HISTORY_PAIRS * 2;
    if (history.length > maxItems) {
      return history.slice(-maxItems);
    }

    return history;
  } catch (error) {
    console.error('[AsyncProcessor] Error loading channel history:', error);
    return [];
  }
}


/**
 * Vision-through-conversation: resolve image attachments carried on RECENT history messages into
 * Converse image blocks, by fetching their bytes from the attachments bucket. This is how an assistant
 * perceives an image shared earlier in the SHARED channel (e.g. a rival's round-1 generated image in an
 * /battle round-2 rebuttal) - the image is read straight from the conversation, not an out-of-band side
 * channel. Mutates the passed messages in place (sets `bytes` on each resolved image entry) so
 * buildConverseMessages then renders them.
 *
 * Bounded for cost/latency: only the last `windowSize` messages are considered and at most `maxImages`
 * images are attached, newest-first (so the most recent images - the rival's round-1 output - win the
 * cap). Each fetch is guarded: a miss is skipped, never thrown, so a fetch failure degrades to a
 * text-only turn rather than crashing. Returns the number of images actually attached.
 *
 * An image over what the model can take (`attachment-budget.ts`: the byte budget or the pixel edge) is
 * skipped SILENTLY, which is what stops one oversize upload from failing every later turn in the
 * conversation. Only the turn that carried the file tells the person about it.
 */
export async function resolveHistoryImageBlocks(args: {
  messages: ConversationMessage[];
  s3: S3GetClient;
  bucket: string;
  /** How many trailing messages to scan for images. Default 6. */
  windowSize?: number;
  /** Hard cap on images attached (cost/latency guard). Default 2. */
  maxImages?: number;
}): Promise<number> {
  const { messages, s3, bucket } = args;
  if (!bucket) return 0;
  const windowSize = args.windowSize ?? 6;
  const maxImages = args.maxImages ?? 2;
  const start = Math.max(0, messages.length - windowSize);
  let attached = 0;
  // Newest-first so the most recent images win the cap.
  for (let i = messages.length - 1; i >= start && attached < maxImages; i--) {
    for (const img of messages[i].images ?? []) {
      if (attached >= maxImages) break;
      if (img.bytes) continue; // already resolved
      if (!imageFormatFromContentType(img.contentType)) continue; // unusable format
      try {
        const bytes = await fetchAttachmentBytes(s3, bucket, img.fileKey);
        // ONE OVERSIZE IMAGE USED TO POISON EVERY LATER TURN. This path re-offers images from the last
        // few messages, so an image too large for the model was fetched and attached again on turn
        // after turn, and each of those turns died at Bedrock on a ValidationException - long after the
        // turn that carried it had been dealt with. The limits are the same ones the current-turn path
        // uses - byte budget and pixel edges both - read from `attachment-budget.ts`.
        //
        // SKIPPED IN SILENCE, deliberately. The turn that carried the file said so, once. Repeating
        // that on every subsequent turn tells the person nothing they do not know and gives them
        // nothing to do about it; the counter below is where an operator sees it instead.
        const fit = attachmentFitsModelLimits(bytes);
        if (!fit.fits) {
          recordAttachmentOverBudget({
            path: 'history',
            byteLength: bytes.byteLength,
            reason: fit.reason,
            dimensions: fit.dimensions,
            contentType: img.contentType,
          });
          continue;
        }
        img.bytes = bytes;
        attached++;
      } catch (err) {
        console.warn('[AsyncProcessor] history image fetch failed (skipping):', err);
      }
    }
  }
  return attached;
}
