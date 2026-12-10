/**
 * What a turn says back on its entry: a reply through Amazon Lex, split into parts rather than refused when it is
 * longer than Amazon Lex carries, and on a bypass the assistant's own post of the turn's acknowledgment.
 */
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { sendInParts } from '../chime/send.js';
import { claimPlaceholderMapping } from '../abuse-controls.js';
import { correlationMarkerOf } from '../correlation.js';
import { botMessageMetadata, type BotMessageAttribution } from '../bot-message-attribution.js';
import { chimeClient } from './router-env.js';
import { type LexEvent, type LexResponse, formatLexSilentResponse, formatLexNothingToPost } from '../lex-envelope.js';
import { BYPASS_TARGETED_ATTR } from './turn-request.js';


/**
 * THE LONGEST MESSAGE AMAZON LEX CARRIES. Amazon Lex V2 refuses a fulfillment message whose `content` is over 1000
 * characters, so a reply Amazon Chime SDK would post from it never reaches the room.
 */
export const LEX_MESSAGE_MAX = 1000;


/**
 * A REPLY ON THE AMAZON LEX ENTRY IS SPLIT, NEVER REFUSED. A reply that fits goes back through Amazon Lex as it always
 * has. A longer one is posted as the assistant in parts (`sendInParts`), as every long message is, and Amazon Lex is
 * handed the one message the channel flow denies (`formatLexNothingToPost`), so the room holds the parts alone.
 *
 * WHO READS IT. Amazon Lex carries only a targeted message and the room's welcome (ADR-036: every assistant is created
 * with `StandardMessages: NONE` and `TargetedMessages: ALL`, and the channel flow dispatches every untargeted turn). So
 * a reply on this entry answers a message said privately to the assistant, and its parts are addressed to the person
 * who spoke, as Amazon Lex's own reply would be. The room's welcome (`WelcomeIntent` with no transcript, the assistant
 * joining) is said to the room. Only if the post is refused is the reply cut to one Amazon Lex message, because one
 * message is all that entry can carry.
 */
export async function replyThroughLex(event: LexEvent, response: LexResponse, spoke: SpokenAs): Promise<LexResponse> {
  const messages = response.messages ?? [];
  if (!messages.some((m) => (m.content ?? '').length > LEX_MESSAGE_MAX)) return response;
  const channelArn = event.requestAttributes?.['CHIME.channel.arn'] || '';
  const senderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
  const roomWelcome = event.sessionState.intent.name === 'WelcomeIntent' && !(event.inputTranscript && event.inputTranscript.trim());
  const toSender = !roomWelcome && !!senderArn;
  const text = messages.map((m) => m.content ?? '').filter(Boolean).join('\n\n');
  if (channelArn && spoke.botArn) {
    try {
      await sendInParts(chimeClient, {
        ChannelArn: channelArn,
        text,
        Type: ChannelMessageType.STANDARD,
        Persistence: ChannelMessagePersistenceType.PERSISTENT,
        ChimeBearer: spoke.botArn,
        Metadata: botMessageMetadata(spoke.attribution, toSender ? { targetedSender: senderArn } : undefined),
        ...(toSender && { Target: [{ MemberArn: senderArn }] }),
      });
      return formatLexNothingToPost(event);
    } catch (err) {
      console.warn('[Router] a reply over the Amazon Lex message cap could not be posted in parts; cut to one message', {
        errName: (err as Error)?.name, err: (err as Error)?.message,
      });
    }
  }
  return {
    ...response,
    messages: messages.map((m) => (m.content && m.content.length > LEX_MESSAGE_MAX ? { ...m, content: cutForLex(m.content) } : m)),
  };
}


/** `text` cut to one Amazon Lex message, whole code points only, marked as cut. */
function cutForLex(text: string): string {
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > LEX_MESSAGE_MAX - 1) break;
    out += ch;
  }
  return `${out}…`;
}


/**
 * What the turn did, reported back to the entry wrapper.
 *
 * `botArn` is filled once the turn has resolved and VALIDATED its identity, so the send can never post
 * as a bot the turn itself rejected. `dispatched` says a worker was invoked, which is what makes it safe
 * for this entry to stay quiet and let the processor finish.
 */
export interface SpokenAs {
  botArn?: string;
  dispatched?: boolean;
  /**
   * WHO THIS TURN IS, for the metadata of anything it posts.
   *
   * Published beside `botArn` and for the same reason: the acknowledgment this handler posts on a
   * bypass carries the turn's `<!--corr:-->` marker, so it COUNTS as an assistant turn - and it used
   * to declare nothing, which reported an unknown assistant, an unknown role and an unknown version
   * on every flow-dispatched turn. Flow dispatch is the standard path, so that was most of the
   * traffic (`lib/bot-message-attribution.ts`).
   *
   * Set where the identity is validated, never derived at the send: the send has only an ARN, and
   * reading an assistant's name back off an ARN is the guess the archival deliberately removed.
   */
  attribution?: BotMessageAttribution;
}


/**
 * Post the turn's own output on a bypass, and tell the caller there is nothing left to post.
 *
 * An empty `messages` array in means a silent turn (a duplicate fulfillment that lost its correlation
 * claim), so it stays silent and nothing is invented here.
 *
 * A send failure is NOT swallowed into silence: the caller is handed the message back so it can post
 * it the old way. That keeps a Chime hiccup from turning into a turn that answered and showed nothing,
 * which is the failure mode this whole path exists to avoid.
 */
export async function postAsAssistant(
  event: LexEvent,
  response: LexResponse,
  spoke: SpokenAs,
): Promise<LexResponse> {
  const content = response.messages?.[0]?.content;
  if (!content) return response;

  const channelArn = event.requestAttributes?.['CHIME.channel.arn'] || '';
  if (!channelArn || !spoke.botArn) {
    console.warn('[Router] cannot post as the assistant (no channel or unresolved identity); handing the message back', {
      hasChannel: !!channelArn, hasBot: !!spoke.botArn,
    });
    return { ...response, ...(spoke.attribution && { aeAttribution: spoke.attribution }) };
  }

  // ── A PRIVATE REQUEST STARTS WITH A PRIVATE ACKNOWLEDGMENT ────────────────
  //
  // "Targeted messages ... always generate a private response that starts with a private placeholder.
  // Any other message has a broadcast placeholder and broadcast message even in a 1:1."
  //
  // THIS POSTED UNTARGETED ALWAYS, and the cost was a whole mechanism built to work around it. A
  // private task answered onto a public acknowledgment cannot be answered in place, so
  // `planResumedChainDelivery` posted the answer as a SECOND, targeted message and turned this one
  // into the line "I have replied to you privately." That receipt is the visible half of the
  // workaround: measured four times in one two-person conversation, where it reads as the assistant
  // announcing a privacy nobody asked for.
  //
  // Targeted from the start, the answer simply updates this message, `placeholderIsTargeted` is true,
  // and no receipt is posted at all.
  //
  // DECLARED BY THE FLOW, NOT INFERRED HERE. `AE.turn.targeted` is set only by the `.<assistant>`
  // dispatch (`requestWasPrivate`), so an ordinary turn - including every 1:1 - is untargeted, which
  // is what it would have been had Amazon Lex carried it.
  const senderArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
  const privateRequest = event.requestAttributes?.[BYPASS_TARGETED_ATTR] === '1' && !!senderArn;
  try {
    // ONE RESPONSE, IN AS MANY PARTS AS IT NEEDS (`sendInParts`): a placeholder is one part, and a long DIRECT answer
    // is split, its markers riding the first part, which is the message the correlation names.
    const sent = await sendInParts(chimeClient, {
      ChannelArn: channelArn,
      text: content,
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: spoke.botArn,
      // Matches what the channel flow stamped, so the frontend cannot tell which component sent it.
      //
      // AND IT SAYS WHICH ASSISTANT SENT IT. This message carries the turn's `<!--corr:-->` marker, so
      // it is counted as an assistant turn; declaring nothing made every flow-dispatched turn report
      // an unknown assistant and an unknown role.
      Metadata: botMessageMetadata(
        spoke.attribution,
        privateRequest ? { targetedSender: senderArn } : undefined,
      ),
      ...(privateRequest && { Target: [{ MemberArn: senderArn }] }),
    });

    // ── THE SENDER RECORDS THE MAPPING, BECAUSE IT IS THE ONE THAT KNOWS IT ──────────────────────
    //
    // MEASURED, 2026-09-21, dev, three days: 127 of 270 turns (47%) entered
    // `pollForPlaceholderMessage`, and NONE of them gave up - 116 found the mapping on the second
    // read, about 150ms after the first miss. So the mapping was never absent, only late, and the
    // lateness is one fixed thing: the round trip this id was taking to get here.
    //
    // It used to travel Chime send -> message event -> channel flow invocation -> DynamoDB write,
    // and the worker waited on the far end of that. `MessageId` is in THIS response, and it was
    // being discarded. Writing it here removes the round trip from the wait; the ~150ms was the
    // round trip.
    //
    // WRITE-ONCE, AND THE FLOW STILL CLAIMS. `claimPlaceholderMapping` returns the owner, and the
    // flow denies only a DIFFERENT message holding the same correlation
    // (`channel-flow-processor.ts:539`). This claim names the same message the flow will see, so the
    // flow's claim returns this id, matches, and allows it. The flow's claim is NOT redundant: it
    // still covers placeholders Amazon Chime SDK materializes from a Lex fulfillment, which this
    // function never posts (it is bypass-only), and it is the duplicate guard ADR-022 specifies.
    //
    // NOT AWAITED INTO THE REPLY PATH'S FAILURE MODE. A mapping that does not get written costs the
    // poll that is being paid today, so it degrades to the current behavior rather than breaking the
    // turn - and the function already fails open for the same reason.
    const corr = correlationMarkerOf(content);
    if (corr && sent.MessageId) {
      try {
        const owner = await claimPlaceholderMapping(corr, sent.MessageId);
        if (owner !== sent.MessageId) {
          // Someone else already owns this correlation. The flow would deny this message as a
          // duplicate placeholder, so say so here rather than leaving it to be inferred downstream.
          console.warn('[Router] correlation already mapped to another message', {
            correlationId: corr, messageId: sent.MessageId, owner,
          });
        }
      } catch (err) {
        console.warn('[Router] recording the placeholder mapping failed; the worker will poll for it', err);
      }
    }
  } catch (err) {
    console.error('[Router] posting the assistant acknowledgment failed; handing it back to the caller', err);
    return { ...response, ...(spoke.attribution && { aeAttribution: spoke.attribution }) };
  }
  return formatLexSilentResponse(event);
}
