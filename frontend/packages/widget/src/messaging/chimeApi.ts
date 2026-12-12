/**
 * The Amazon Chime SDK calls the widget makes, each bearing the session's own AppInstanceUser.
 *
 * A session credential reaches what its role allows: a guest's its one conversation, a signed-in person's
 * their own (the person exchange's `view` and `participate` set). A person's conversation list is the
 * membership list, the same read the chat app makes (`chimeService.listConversations`), and access is the
 * IAM decision on the conversation's classification tag.
 */
import {
  ChannelMessagePersistenceType,
  ChannelMessageType,
  ChimeSDKMessagingClient,
  ListChannelMembershipsCommand,
  ListChannelMembershipsForAppInstanceUserCommand,
  ListChannelMessagesCommand,
  RedactChannelMessageCommand,
  SendChannelMessageCommand,
  UpdateChannelMessageCommand,
  UpdateChannelReadMarkerCommand,
  type ChannelMembershipForAppInstanceUserSummary,
} from '@aws-sdk/client-chime-sdk-messaging';
import { REGION } from '@ae/shared/platform/config.ts';
import { sendARefusedConversationCallAgain } from '@ae/shared/services/refusedConversationCall.ts';
import type { ChannelMember } from '@ae/shared/types';
import { isAssistantArn, isTranscriberArn } from '@ae/shared/utils/principalArn.ts';
import type { WidgetSession } from '../session/widgetSession';
import type { RawChannelMessage } from './messageFormat';

/** One page of history. Enough to fill the panel, and older pages are a scroll away. */
export const HISTORY_PAGE_SIZE = 50;
/** The longest message Amazon Chime SDK takes after encoding, with room for what travels beside it. */
export const MAX_MESSAGE_LENGTH = 3500;

/** A visitor's client waits out a tag still arriving in a new conversation, as the chat app's does (`@ae/shared/services/refusedConversationCall.ts`). */
export function clientFor(session: Pick<WidgetSession, 'credentials'>): ChimeSDKMessagingClient {
  return sendARefusedConversationCallAgain(new ChimeSDKMessagingClient({ region: REGION, credentials: session.credentials }));
}

/** The newest page of a conversation, or the page before `nextToken`, newest first as the service answers. */
export async function listMessagesPage(
  client: Pick<ChimeSDKMessagingClient, 'send'>,
  args: { channelArn: string; userArn: string; nextToken?: string },
): Promise<{ messages: RawChannelMessage[]; nextToken?: string }> {
  const r = await client.send(new ListChannelMessagesCommand({
    ChannelArn: args.channelArn,
    ChimeBearer: args.userArn,
    SortOrder: 'DESCENDING',
    MaxResults: HISTORY_PAGE_SIZE,
    ...(args.nextToken ? { NextToken: args.nextToken } : {}),
  }));
  return {
    messages: (r.ChannelMessages ?? [])
      .filter((m) => m.MessageId && !m.Redacted)
      .map((m) => ({
        id: m.MessageId!,
        content: m.Content,
        contentType: m.ContentType,
        metadata: m.Metadata,
        senderArn: m.Sender?.Arn,
        senderName: m.Sender?.Name,
        createdAt: m.CreatedTimestamp,
        targetArns: (m as { Target?: Array<{ MemberArn?: string }> }).Target?.map((t) => t.MemberArn).filter((a): a is string => !!a),
      })),
    nextToken: r.NextToken,
  };
}

export interface MembershipRow {
  channelArn: string;
  name: string;
  metadata?: string;
  lastMessageAt?: Date;
  readMarkerAt?: Date;
}

function toRow(m: ChannelMembershipForAppInstanceUserSummary): MembershipRow | null {
  const c = m.ChannelSummary;
  if (!c?.ChannelArn) return null;
  return {
    channelArn: c.ChannelArn,
    name: c.Name ?? '',
    metadata: c.Metadata,
    lastMessageAt: c.LastMessageTimestamp ? new Date(c.LastMessageTimestamp) : undefined,
    readMarkerAt: m.AppInstanceUserMembershipSummary?.ReadMarkerTimestamp
      ? new Date(m.AppInstanceUserMembershipSummary.ReadMarkerTimestamp)
      : undefined,
  };
}

/** How many pages of memberships are read before the list says it stopped short. */
export const MAX_MEMBERSHIP_PAGES = 20;

/**
 * Every conversation this person is a member of, handed over page by page so the list renders the first
 * page at once and grows. `truncated` is true when the read stopped with more to come.
 */
export async function listMemberships(
  client: Pick<ChimeSDKMessagingClient, 'send'>,
  userArn: string,
  onPage: (rowsSoFar: MembershipRow[]) => void,
): Promise<{ rows: MembershipRow[]; truncated: boolean }> {
  const rows: MembershipRow[] = [];
  const seen = new Set<string>();
  let nextToken: string | undefined;
  let pages = 0;
  do {
    const r = await client.send(new ListChannelMembershipsForAppInstanceUserCommand({
      AppInstanceUserArn: userArn,
      ChimeBearer: userArn,
      ...(nextToken ? { NextToken: nextToken } : {}),
    }));
    for (const m of r.ChannelMemberships ?? []) {
      const row = toRow(m);
      if (row && !seen.has(row.channelArn)) {
        seen.add(row.channelArn);
        rows.push(row);
      }
    }
    onPage([...rows]);
    nextToken = r.NextToken && r.NextToken !== nextToken ? r.NextToken : undefined;
    pages += 1;
  } while (nextToken && pages < MAX_MEMBERSHIP_PAGES);
  return { rows, truncated: !!nextToken };
}

/** Who is in a conversation. An empty roster when it cannot be read: a list to mention from, never a decision. */
export async function listMembers(
  client: Pick<ChimeSDKMessagingClient, 'send'>,
  channelArn: string,
  userArn: string,
): Promise<ChannelMember[]> {
  try {
    const r = await client.send(new ListChannelMembershipsCommand({ ChannelArn: channelArn, ChimeBearer: userArn }));
    // A classification's transcriber is no member: it posts a meeting's lines, and the roster lists people and assistants.
    return (r.ChannelMemberships ?? []).filter((m) => !isTranscriberArn(m.Member?.Arn)).map((m) => ({
      userArn: m.Member?.Arn ?? '',
      name: m.Member?.Name ?? '',
      isBot: isAssistantArn(m.Member?.Arn),
    }));
  } catch {
    return [];
  }
}

export interface OutgoingMessage {
  channelArn: string;
  userArn: string;
  /** Sent as written: mention and address tokens are read by the channel flow from the text. */
  content: string;
  metadata?: Record<string, unknown>;
  /** Set only by a `.` private address. It is what makes the message readable by that member alone. */
  targetArn?: string;
  /** `CHIME.mentions`, which notifies the members named and routes an `@` assistant. */
  mentionArns?: string[];
  /** The idempotency token: a send repeated with the same token posts one message. */
  clientRequestToken?: string;
}

export async function sendChannelMessage(client: Pick<ChimeSDKMessagingClient, 'send'>, m: OutgoingMessage): Promise<{ messageId?: string }> {
  const r = await client.send(new SendChannelMessageCommand({
    ChannelArn: m.channelArn,
    ChimeBearer: m.userArn,
    Content: m.content,
    Type: ChannelMessageType.STANDARD,
    Persistence: ChannelMessagePersistenceType.PERSISTENT,
    ...(m.metadata ? { Metadata: JSON.stringify(m.metadata) } : {}),
    ...(m.targetArn ? { Target: [{ MemberArn: m.targetArn }] } : {}),
    ...(m.mentionArns?.length ? { MessageAttributes: { 'CHIME.mentions': { StringValues: m.mentionArns } } } : {}),
    ...(m.clientRequestToken ? { ClientRequestToken: m.clientRequestToken } : {}),
  }));
  return { messageId: r.MessageId };
}

/** Mark a conversation read up to now. A stale marker keeps it flagged until the next call, nothing worse. */
export async function markRead(client: Pick<ChimeSDKMessagingClient, 'send'>, channelArn: string, userArn: string): Promise<void> {
  try {
    await client.send(new UpdateChannelReadMarkerCommand({ ChannelArn: channelArn, ChimeBearer: userArn }));
  } catch {
    /* the next open marks it */
  }
}

/** Edit a person's own message. */
export async function editChannelMessage(client: Pick<ChimeSDKMessagingClient, 'send'>, args: { channelArn: string; userArn: string; messageId: string; content: string }): Promise<void> {
  await client.send(new UpdateChannelMessageCommand({ ChannelArn: args.channelArn, ChimeBearer: args.userArn, MessageId: args.messageId, Content: args.content }));
}

/** Remove a person's own message. */
export async function redactChannelMessage(client: Pick<ChimeSDKMessagingClient, 'send'>, args: { channelArn: string; userArn: string; messageId: string }): Promise<void> {
  await client.send(new RedactChannelMessageCommand({ ChannelArn: args.channelArn, ChimeBearer: args.userArn, MessageId: args.messageId }));
}
