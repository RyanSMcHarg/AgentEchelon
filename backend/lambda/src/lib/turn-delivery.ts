/**
 * The turn's delivery: the message an answer lands in, found by its id or by a scan for the turn's placeholder,
 * the update that writes the answer into it, and a long answer posted as one response in parts, every post and
 * update on the session the turn acts as (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 4).
 */
import { GetChannelMessageCommand, UpdateChannelMessageCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { type ResponsePhase } from './analytics-metadata.js';
import type { AssistantCopy } from './active-profile.js';
import { noticeLine } from './assistant-notice.js';
import { readPlaceholderMapping } from './abuse-controls.js';
import { resolvePlaceholderTarget } from './placeholder-target.js';
import { recentChannelMessages, decodeContent } from './chime/history.js';
import { CHIME_CONTENT_MAX, CHIME_CONTENT_SAFE, continuationMetadata, cutIndexByEncoded, newResponseGroup, PartRefused, sendChannelMessage, sendContinuations, splitIntoChunks } from './chime/send.js';
import type { LongResponseResult } from './turn-contract.js';
import { messagingClient } from './turn-identity.js';
import { safeMetadataString } from './turn-record.js';

// CHUNK0_MARKER_HEADROOM reserves room for the battlestats/ACTIVE_TASK marker finalize appends to
// chunk[0] after the split.
const CHUNK0_MARKER_HEADROOM = 700;


export function encodedLen(s: string): number {
  return encodeURIComponent(s).length;
}


// ============================================================
// Placeholder Resolution
// ============================================================

/**
 * THERE IS NO POLL HERE ANY MORE, and the section is named for what it does rather than for how it
 * used to do it.
 *
 * Resolving a placeholder is a deterministic handoff, not a search and not a wait. Every bot message
 * entering the channel passes through the channel flow, which parses its `<!--corr:{id}-->` marker
 * and records `corr#<id> -> MessageId` (`claimPlaceholderMapping`) before releasing it. That
 * includes placeholders Amazon Chime SDK materializes from a Lex fulfillment return: verified live
 * 2026-08-06, where the flow was invoked for the exact MessageId of a Lex-created placeholder 62ms
 * before the processor resolved it.
 *
 * So the id is found by READING that mapping (`resolveDeliveryMessageId`), and when the mapping was
 * never written the fallback is `scanForPlaceholderMessage` - asking the system that actually holds
 * the message, rather than asking the same absent key again on a timer.
 *
 * WHAT WAS REMOVED, AND THE MEASUREMENT THAT REMOVED IT. `pollForPlaceholderMessage` retried the
 * mapping read on a 1.5x backoff, first before inference and later only at delivery. Over seven days
 * across the three live processors, 230 polls resolved: 7 on the first read, 212 on the second
 * (~150ms), and none at all after the sixth - while 27 never resolved. Every one of those
 * populations was better served without the wait:
 *
 *   - a flow-dispatched turn is handed `placeholderMessageId` from the send and never reached it;
 *   - a reading opens no placeholder ever;
 *   - a Lex turn's mapping lands ~150ms after dispatch, which is thousands of milliseconds before
 *     any answer is ready - so by DELIVERY, the time this now runs, one read always finds it;
 *   - and the turns that still miss are the ones whose mapping is never written at all, for which
 *     every extra attempt was always going to come back empty.
 *
 * An earlier version also slept after its FINAL read, so a give-up paid one whole extra backoff
 * step - 2000ms at the cap - waiting for a read that was never going to happen.
 */

/**
 * The message a turn's output (or error notice) should land on: the claimed mapping wins, the
 * dispatched placeholder id is the resolver's own fallback. ONE definition, because the success path
 * and the error path used to carry copy-pasted variants of this - each with a dead ternary that
 * re-tested a fallback the resolver had already applied - and an error notice must land on the same
 * message the answer would have.
 *
 * ONE READ, AND NO WAITING. There was a poll behind this read, and it had no population left to
 * serve. This runs AFTER inference, so the placeholder has had the entire model call to be created
 * and its mapping written; if a point read misses it here, waiting two more seconds does not change
 * that. Measured: the mapping lands about 150ms after dispatch, thousands of milliseconds before any
 * answer is ready - and the turns that miss it at delivery are the ones whose mapping is never
 * written at all, for which every attempt was always going to come back empty.
 *
 * A miss returns null, and the caller falls back to `scanForPlaceholderMessage` - a real lookup
 * against the channel rather than another timer. That is the correct shape for "the mapping was
 * never written": ask the system that actually holds the message.
 */
export async function resolveDeliveryMessageId(
  correlationId: string,
  dispatchedPlaceholderId?: string,
): Promise<string | null> {
  const target = resolvePlaceholderTarget(await readPlaceholderMapping(correlationId), dispatchedPlaceholderId);
  return target.messageId || null;
}


/**
 * LAST RESORT: find the placeholder by scanning the channel.
 *
 * `ListChannelMessages` is a billed API call, so this runs only when the mapping never appeared AND
 * the answer is ready to deliver - never on the happy path, and never before the model call. By then
 * the placeholder has had the whole inference window to land, so a single pass is enough; the old
 * 15-attempt loop existed to cover a race that the mapping now settles.
 *
 * Returns null when the placeholder genuinely does not exist, which the caller reports rather than
 * papering over.
 */
export async function scanForPlaceholderMessage(
  channelArn: string,
  correlationId: string,
  botArn: string
): Promise<string | null> {
  try {
    for (const message of await recentChannelMessages(messagingClient, channelArn, botArn)) {
      const messageId = message.MessageId || '';
      const content = message.Content || '';
      if (decodeContent(content).includes(`<!--corr:${correlationId}-->`)) return messageId;

      // A placeholder Chime materialized from a Lex return carries the marker INSIDE the envelope.
      try {
        const inner = JSON.parse(content)?.Messages?.[0]?.Content || '';
        if (decodeContent(inner).includes(`<!--corr:${correlationId}-->`)) return messageId;
      } catch {
        // Not JSON - not an envelope-wrapped placeholder.
      }
    }
  } catch (error) {
    console.error('[AsyncProcessor] Placeholder scan failed:', error);
  }
  return null;
}


// ============================================================
// Long Response Handling
// ============================================================

/**
 * Handle long responses by splitting into multiple messages.
 * Returns the first chunk (for updating placeholder), sends additional chunks as new messages.
 */
// When the full deliverable is delivered as an ATTACHMENT, the inline
// message must NOT duplicate the whole report (Chime multi-chunk wall +
// an unreadable side-by-side). Show only a concise lede: the model's
// lead approach summary (the long-form prompt instructs it to open with
// a 1-2 sentence summary), bounded so a non-compliant model still can
// not wall the channel. The full content is verifiably in the attachment.
//
// THE LEDE IS THE FIRST PARAGRAPH THAT SAYS SOMETHING. A report that opens with a thematic break
// (`---`, a common document preamble) made that rule the whole lede: the message rendered as a bare
// horizontal line with no text beside the file, so the delivery read as an empty reply. Rule-only
// lines are skipped wherever they sit in a paragraph, and the first paragraph with text left is the
// lede.
const THEMATIC_BREAK_LINE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;

export function buildAttachmentLede(response: string): string {
  const paragraphs = response
    .split(/\n\s*\n/)
    .map((p) => p.split('\n').filter((line) => !THEMATIC_BREAK_LINE.test(line)).join('\n').trim());
  const firstPara = paragraphs.find((p) => p.length > 0) ?? response.trim();
  const MAX = 400;
  if (firstPara.length <= MAX) return firstPara;
  const cut = firstPara.slice(0, MAX);
  const stop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf(' '));
  return (stop > MAX * 0.5 ? cut.slice(0, stop + 1) : cut).trim() + '...';
}


export async function handleLongResponse(
  response: string,
  channelArn?: string,
  botArn?: string,
  parentMessageId?: string,
  /**
   * The addressing of the message these chunks hang off, when the caller already established it.
   *
   * The caller always has: it reads the placeholder's `Target` to set `replyIsTargeted` and passes that
   * into `planResumedChainDelivery` a few lines before calling this. Re-reading the same message here was
   * a second `GetChannelMessage` for a field already in hand, paid on every answer long enough to chunk.
   *
   * Undefined means the caller did not establish it, and the read below still happens. That is the
   * safe direction: this decides whether a long answer's tail stays private, and defaulting to
   * untargeted on a targeted reply would publish its tail.
   */
  parentTarget?: { MemberArn: string }[],
  /**
   * The work was stopped before this answer was delivered, so the continuations are not sent.
   *
   * THE LAST SUPPRESSIBLE INSTANT IS HERE, not after. The stop check used to run further down, by
   * which point chunks 2..N were already separate persistent messages in the room: a mid-turn
   * `/stop` on any answer longer than one Chime content budget rewrote the placeholder to "Stopped -
   * I did not finish that." with the rest of the answer sitting underneath it.
   *
   * The response is still SPLIT and chunk[0] still returned, so what the caller parses - the triage
   * contract, a battle clarification, another-pass - is exactly what it would have been.
   */
  suppressContinuations?: boolean,
  /** The assistant's copy, so a truncation note is said in its words. */
  copy?: AssistantCopy,
): Promise<LongResponseResult> {
  // chunk[0] is the placeholder UPDATE; finalize appends the
  // battlestats/ACTIVE_TASK marker to it AFTER this split, so its budget
  // is the safe Content budget minus reserved marker headroom.
  const firstBudget = CHIME_CONTENT_SAFE - CHUNK0_MARKER_HEADROOM;
  if (encodedLen(response) <= firstBudget) {
    return { content: response };
  }

  const chunks = splitIntoChunks(response, firstBudget, CHIME_CONTENT_SAFE);
  console.log(`Long response split into ${chunks.length} chunks`);

  // ONE MESSAGE IS ALL THERE IS ROOM FOR: with no conversation and no bearer there is nowhere to post a further
  // part, so the reply is cut to one message and says so.
  if (!channelArn || !botArn) {
    const note = '\n\n*(Response truncated due to length)*';
    const cut = cutIndexByEncoded(response, firstBudget - encodedLen(note));
    return { content: response.slice(0, cut).trim() + note };
  }

  const responseGroup = newResponseGroup();

  // Mirror the placeholder's ACTUAL visibility onto the continuation chunks.
  // The placeholder's `Target` is what Chime set based on whether the inbound
  // was targeted (an `@assistant`/`@human` message) or a broadcast (1:1, `@all`).
  // Reading it here - rather than trusting a caller-passed target - keeps a
  // broadcast reply's tail public (so every member, including anyone added
  // later, sees the whole answer) and a targeted reply's tail private.
  //
  // EVERY PART GOES TO THE AUDIENCE THE PLACEHOLDER HAS, AND AN UNKNOWN AUDIENCE SENDS NO PART. A read that answers with
  // no Target is a public reply, and its tail is public. A read that fails leaves the audience unknown, and a private
  // reply's tail posted to the room is a leak no later step can take back, so the continuations are withheld and the
  // first part says the answer was cut short.
  let chunkTarget: { MemberArn: string }[] | undefined = parentTarget?.length ? parentTarget : undefined;
  let audienceKnown = Boolean(chunkTarget) || !parentMessageId;
  if (!chunkTarget && parentMessageId) {
    try {
      const ph = await messagingClient.send(new GetChannelMessageCommand({
        ChannelArn: channelArn,
        MessageId: parentMessageId,
        ChimeBearer: botArn,
      }));
      const t = ph.ChannelMessage?.Target;
      audienceKnown = true;
      if (Array.isArray(t) && t.length > 0) {
        chunkTarget = t
          .filter((x) => x.MemberArn)
          .map((x) => ({ MemberArn: x.MemberArn as string }));
      }
    } catch (err) {
      console.error('[AsyncProcessor] the audience of the placeholder could not be read; its continuations are withheld:', err);
    }
  }
  if (!audienceKnown && !suppressContinuations && chunks.length > 1) {
    return { content: chunks[0] + '\n\n' + noticeLine(copy, 'answerTruncated') };
  }

  if (suppressContinuations && chunks.length > 1) {
    console.log('[AsyncProcessor] the work was stopped before delivery; the continuations are not sent', {
      channelArn, withheld: chunks.length - 1,
    });
  }
  // THE PARTS AFTER THE FIRST ARE POSTED ONCE THE FIRST IS IN ITS MESSAGE (`postContinuations`), by the caller, right
  // after the update that writes it, so every reader, live or reading later, receives the head before the tail.
  const postContinuations = suppressContinuations ? undefined : async (): Promise<void> => {
    try {
      // THE SAME CONTINUATIONS EVERY LONG POST SENDS (`sendContinuations`), with the placeholder's visibility.
      await sendContinuations(messagingClient, {
        ChannelArn: channelArn,
        ChimeBearer: botArn,
        ...(chunkTarget ? { Target: chunkTarget } : {}),
        parentMessageId,
        responseGroup,
        parts: chunks,
      });
    } catch (error) {
      const refusedPart = (error as PartRefused)?.part;
      console.error(`Failed to send continuation message ${refusedPart ?? '?'}:`, (error as PartRefused)?.refusal ?? error);
      // THE ANSWER SAYS IT STOPS SHORT, as its last part, to the same audience: the first part is already written.
      await sendChannelMessage(messagingClient, {
        ChannelArn: channelArn,
        ChimeBearer: botArn,
        Content: encodeURIComponent(noticeLine(copy, 'answerTruncated')),
        ...(chunkTarget ? { Target: chunkTarget } : {}),
        Metadata: continuationMetadata({ parentMessageId, responseGroup, part: refusedPart ?? chunks.length, totalParts: chunks.length }),
      }).catch((err: unknown) => console.error('[AsyncProcessor] the truncation note could not be posted either:', err));
    }
  };

  return {
    content: chunks[0],
    responseGroup,
    totalParts: chunks.length,
    ...(postContinuations ? { postContinuations } : {}),
  };
}


// ============================================================
// Message Updates
// ============================================================

/**
 * Update the placeholder message with actual response.
 */
export async function updateMessage(
  channelArn: string,
  messageId: string,
  content: string,
  botArn: string,
  /**
   * WHICH STEP OF THE ANSWER THIS UPDATE IS, and it is REQUIRED.
   *
   * Required rather than defaulted, because the whole point is that a future update path cannot
   * forget to say. A default would be a second inference wearing a different name: whichever value it
   * carried would silently become the claim for every path nobody thought about, which is exactly how
   * `total_ms IS NOT NULL` came to mean "this is the final answer".
   *
   * Only `final` closes the turn. Archival gates `agent_final_at` on it, so an interim update that
   * happens to carry telemetry no longer freezes the completion instant at the wrong moment.
   */
  phase: ResponsePhase,
  metadata?: Record<string, unknown>
): Promise<void> {
  // NOTHING TO UPDATE IS NOT A REASON TO WEDGE THE CONVERSATION.
  //
  // A reading has no placeholder and posts its own message; if that post fails, the id stays empty
  // and every write below it would throw. That throw would leave the turn without clearing the queue
  // or releasing the lock, which costs the room every later turn - a far worse outcome than a lost
  // proposal. So an empty id is loud and inert, and the caller carries on to clear and release.
  if (!messageId) {
    console.error(
      '[AsyncProcessor] asked to update a message with no id; nothing written',
      { channelArn, phase, contentLength: content.length },
    );
    return;
  }

  const encodedContent = encodeURIComponent(content);

  // Belt-and-suspenders: callers size Content via handleLongResponse, but
  // a marker-augmented chunk[0] should still never exceed the hard cap.
  if (encodedContent.length > CHIME_CONTENT_MAX) {
    console.error(
      '[AsyncProcessor] encoded Content ' + encodedContent.length + ' over ' +
        CHIME_CONTENT_MAX + ' for message ' + messageId +
        ' - this should not happen after handleLongResponse sizing',
    );
  }

  // A MESSAGE JUST POSTED INTO A FLOW-ASSOCIATED CHANNEL CANNOT BE UPDATED YET. It is `PENDING` until
  // the channel flow returns its callback, and Amazon Chime SDK refuses the update outright:
  // `BadRequestException: No operations allowed for messages in processing`. Every channel here has a
  // flow, so any post-then-update - the broadcast answer is the first - hits this on the first try and
  // would otherwise lose the answer entirely, leaving the placeholder reading "...".
  //
  // Bounded, and only for THAT condition: anything else throws on the first attempt as before.
  // THE PHASE IS MERGED HERE, not at the call sites, so it cannot be lost by one of them assembling
  // its metadata differently - and so it is stamped exactly once, on the same call that performs the
  // update it describes. It is deliberately outside `METADATA_SHED_ORDER`: shedding it would turn a
  // heavy turn into an unclosable one, silently.
  const declaredMetadata = { ...(metadata ?? {}), respPhase: phase };

  const startedAt = Date.now();
  for (let attempt = 1; ; attempt++) {
    try {
      await messagingClient.send(new UpdateChannelMessageCommand({
        ChannelArn: channelArn,
        MessageId: messageId,
        Content: encodedContent,
        ChimeBearer: botArn,
        Metadata: safeMetadataString(declaredMetadata),
      }));
      return;
    } catch (err) {
      const inProcessing = /No operations allowed for messages in processing/i.test(
        (err as Error)?.message ?? '',
      );
      if (!inProcessing || Date.now() - startedAt > 10_000) throw err;
      console.log('[AsyncProcessor] message still in flow processing; retrying the update', {
        messageId, attempt,
      });
      await new Promise((r) => setTimeout(r, 400 * attempt));
    }
  }
}
