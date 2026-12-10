/**
 * A conversation's recent messages, and the one decode of a message's content.
 *
 * Every reader of a conversation's history lists it here: the turn's prompt history
 * (`loadChannelHistory`), the placeholder scan, the inbound-message match (`findInboundMessage`) and
 * the router's attachment read-back. Each applies its own filter to what is listed; the listing, its
 * order and its bound are the same for all of them.
 */
import { ListChannelMessagesCommand, type ChannelMessageSummary } from '@aws-sdk/client-chime-sdk-messaging';

type MessageLister = {
  send: (cmd: ListChannelMessagesCommand) => Promise<{ ChannelMessages?: ChannelMessageSummary[]; NextToken?: string }>;
};

/** The most a single listing returns (the Amazon Chime SDK limit). */
export const MAX_LISTED_MESSAGES = 50;

/**
 * The channel's newest messages, newest first, as `bearer` sees them. Throws when the read fails: a
 * caller decides whether an unreadable history is an empty one.
 */
export async function recentChannelMessages(
  client: MessageLister,
  channelArn: string,
  bearer: string,
  maxResults = 20,
): Promise<ChannelMessageSummary[]> {
  const res = await client.send(new ListChannelMessagesCommand({
    ChannelArn: channelArn,
    ChimeBearer: bearer,
    MaxResults: Math.min(maxResults, MAX_LISTED_MESSAGES),
    SortOrder: 'DESCENDING',
  }));
  return res?.ChannelMessages || [];
}

/**
 * HOW MANY MESSAGES THE CHANNEL HOLDS, as `bearer` sees them, counted page by page up to `max` and never past it. Throws when a
 * read fails: a caller decides whether an uncounted history is an empty one.
 */
export async function countChannelMessages(client: MessageLister, channelArn: string, bearer: string, max: number): Promise<number> {
  let counted = 0;
  let NextToken: string | undefined;
  do {
    const res = await client.send(new ListChannelMessagesCommand({ ChannelArn: channelArn, ChimeBearer: bearer, MaxResults: MAX_LISTED_MESSAGES, NextToken }));
    counted += res?.ChannelMessages?.length ?? 0;
    NextToken = res?.NextToken;
  } while (NextToken && counted < max);
  return Math.min(counted, max);
}

/**
 * EVERY message of the channel, page by page, as `bearer` sees them: for erasure, which must reach the
 * oldest message as well as the newest (`lib/offboarding.ts`). Throws when a read fails.
 */
export async function everyChannelMessage(client: MessageLister, channelArn: string, bearer: string): Promise<ChannelMessageSummary[]> {
  const out: ChannelMessageSummary[] = [];
  let NextToken: string | undefined;
  do {
    const res = await client.send(new ListChannelMessagesCommand({ ChannelArn: channelArn, ChimeBearer: bearer, MaxResults: MAX_LISTED_MESSAGES, NextToken }));
    out.push(...(res?.ChannelMessages || []));
    NextToken = res?.NextToken;
  } while (NextToken);
  return out;
}

/**
 * The channel's messages, newest first, page by page as `bearer` sees them: at most `maxPages` pages of fifty, and no
 * further once `enough` says the messages read hold what the caller needs. Throws when a read fails.
 */
export async function newestChannelMessages(
  client: MessageLister, channelArn: string, bearer: string,
  opts: { maxPages: number; enough?: (read: readonly ChannelMessageSummary[]) => boolean },
): Promise<ChannelMessageSummary[]> {
  const out: ChannelMessageSummary[] = [];
  let NextToken: string | undefined;
  let pages = 0;
  do {
    const res = await client.send(new ListChannelMessagesCommand({
      ChannelArn: channelArn, ChimeBearer: bearer, MaxResults: MAX_LISTED_MESSAGES, SortOrder: 'DESCENDING', ...(NextToken ? { NextToken } : {}),
    }));
    out.push(...(res?.ChannelMessages || []));
    NextToken = res?.NextToken;
  } while (NextToken && ++pages < opts.maxPages && !opts.enough?.(out));
  return out;
}

/** Amazon Chime SDK may carry content URL-encoded. Content that will not decode is returned as sent. */
export function decodeContent(content: string): string {
  try {
    return decodeURIComponent(content);
  } catch {
    return content;
  }
}
