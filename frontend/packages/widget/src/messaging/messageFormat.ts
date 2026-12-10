/**
 * WHAT A MESSAGE IS, from the raw Amazon Chime SDK fields, on both paths.
 *
 * The history read and the live socket event pass through `toWidgetMessage`, so a message cannot be
 * parsed one way live and another on reload. Everything that decides a meaning comes from `@ae/shared`:
 * the Lex envelope rule, the platform's markers (`parseMessageContent`), the action names
 * (`parseMessageActions`) and the placeholder lifecycle (`isAnswerInFlight`). Those read what the platform
 * wrote, never what a person or a model said (tenet D11).
 */
import { taskCardFromMetadata, type TaskCardOnMessage } from '@ae/shared/services/taskCard.ts';
import { meetingCardFromMetadata } from '@ae/shared/meeting/services/meetingService.ts';
import type { Message } from '@ae/shared/types';
import {
  decodeMessageText,
  isAnswerInFlight,
  isEmptyLexEnvelope,
  parseActiveTaskFromMetadata,
  parseMessageActions,
  parseMessageContent,
  parseMessageFeedbackFromMetadata,
  stripActionMarkers,
  unwrapLexEnvelope,
  type ApprovalAction,
  type ContactFormKind,
} from '@ae/shared/utils/messageParser.ts';
import { liftTurnStateFields } from '@ae/shared/services/turnStateFields.ts';
import { isAssistantArn } from '@ae/shared/utils/principalArn.ts';
import { withoutMarkdownPrefix } from '@ae/shared/utils/markdownPrefix.ts';
import { readableAddressText, shownAssistantText, type MemberNameResolver } from '@ae/shared/utils/addressTokens.ts';
import { contactKinds } from '../config';

/**
 * Structurally unwrap a Lex fulfillment envelope (`{"Messages":[{"Content":...}]}`) when no ContentType says
 * what the message is: only an object whose only key is a non-empty `Messages` array of `{Content}` is
 * unwrapped, so a prose answer that happens to contain JSON is untouched.
 */
export function unwrapLexStructural(s: string): string {
  if (!s.startsWith('{') || !s.includes('"Messages"')) return s;
  try {
    const p = JSON.parse(s) as { Messages?: Array<{ Content?: string }> };
    if (p && Array.isArray(p.Messages) && p.Messages.length > 0 && typeof p.Messages[0]?.Content === 'string' && Object.keys(p).length === 1) {
      return p.Messages.map((m) => m.Content ?? '').join('\n');
    }
  } catch {
    /* not an envelope */
  }
  return s;
}

const withoutComments = (s: string): string => s.replace(/<!--[\s\S]*?-->/g, '').trim();

/**
 * A message's words as a person reads them: every mention and private address by name, and on a message an
 * assistant sent, the `@humans` address at its front not shown, as in the chat app (`shownAssistantText`).
 *
 * Given the conversation's roster (`memberNameResolver`), a token shows the member's current name, looked up by the id
 * it carries: a person's is the name their identity provider gave at sign-in, an assistant's is its display name. An id
 * the roster does not name shows the name the token was written with.
 */
export function readableContent(content: string, fromAssistant = false, resolveName?: MemberNameResolver): string {
  return readableAddressText(fromAssistant ? shownAssistantText(content) : content, resolveName);
}

/**
 * The text a bubble shows: decoded, unwrapped, every marker stripped (and any remaining HTML comment), mentions by
 * name, and an assistant's leading `@humans` not shown.
 */
export function displayText(rawContent: string | undefined, fromAssistant = false): string {
  const unwrapped = unwrapLexStructural(decodeMessageText(rawContent ?? ''));
  return readableContent(withoutComments(stripActionMarkers(parseMessageContent(unwrapped).content)), fromAssistant).trim();
}

export interface WidgetMessage extends Pick<Message,
  | 'id' | 'content' | 'sender' | 'timestamp' | 'isBot' | 'status' | 'attachment' | 'activeTask' | 'feedback'
  | 'modelId' | 'intent' | 'experimentId' | 'variantId' | 'assignmentMode' | 'responsePhase'
  | 'responseGroup' | 'continuation' | 'parentMessageId' | 'part' | 'totalParts' | 'navigateChannel'> {
  /** Sent by the person in this frame. */
  mine: boolean;
  /** The assistant is still writing this message. */
  inFlight: boolean;
  /** Addressed privately to the person reading it. */
  targeted: boolean;
  /** The contact form this message asks for, when an assistant wrote it. */
  contactForm?: ContactFormKind;
  /** The action an assistant's message offers. */
  approval?: ApprovalAction;
  /**
   * A TASK A WORKFLOW ASSIGNED THIS PERSON (ADR-063 decision 2), read only from an assistant's message addressed to them:
   * Metadata is member-writable, so a person's message never offers a card.
   */
  taskCard?: TaskCardOnMessage;
  /**
   * THE PLATFORM'S MEETING CARD (`meetingCardFromMetadata`): a meeting started or ended, and the meeting's own
   * conversation. Read only from an assistant's message; a phone call's card is not one.
   */
  meetingCard?: { event: 'meeting-started' | 'meeting-ended'; conversationId?: string };
  /** The local id a message in this frame carries until the server's id replaces it. */
  temporaryId?: string;
}

/** The raw fields one message arrives with on either path. */
export interface RawChannelMessage {
  id: string;
  content?: string;
  contentType?: string;
  metadata?: string;
  senderArn?: string;
  senderName?: string;
  /** A Date on the history path, ISO 8601 on the socket. */
  createdAt?: Date | string;
  targetArns?: string[];
}

export function parseMetadata(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * A message's file, only where its Metadata holds one of the right shape: Metadata is member-writable, so a value of any other shape
 * is no file, rather than one the transcript cannot draw.
 */
export function attachmentOf(raw: unknown): Message['attachment'] {
  const a = raw as Record<string, unknown> | null;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return undefined;
  if (typeof a.fileKey !== 'string' || !a.fileKey || typeof a.name !== 'string' || typeof a.type !== 'string') return undefined;
  if (typeof a.size !== 'number' || !Number.isFinite(a.size) || a.size < 0) return undefined;
  return { fileKey: a.fileKey, name: a.name, size: a.size, type: a.type };
}

function withMeetingCard(metadata: Record<string, unknown>, senderArn: string | undefined): { meetingCard?: WidgetMessage['meetingCard'] } {
  const card = meetingCardFromMetadata(metadata, senderArn);
  if (!card || card.call) return {};
  return { meetingCard: { event: card.event, ...(card.conversationId ? { conversationId: card.conversationId } : {}) } };
}

function withTaskCard(metadata: Record<string, unknown>): { taskCard?: TaskCardOnMessage } {
  const card = taskCardFromMetadata(metadata);
  return card ? { taskCard: card } : {};
}

/** One raw message as the transcript draws it, or null when it is nothing a person should see. */
export function toWidgetMessage(raw: RawChannelMessage, userArn: string): WidgetMessage | null {
  if (!raw.content) return null;
  if (isEmptyLexEnvelope(raw.content, raw.contentType)) return null;
  const metadata = parseMetadata(raw.metadata);
  const isBot = isAssistantArn(raw.senderArn) || metadata.botResponse === true;
  // WHAT ONLY AN ASSISTANT'S MESSAGE MAY CARRY is read only from a message an assistant sent: Metadata and markers are
  // member-writable, so a person's message never moves the reader, offers an action, or joins an answer as one of its parts.
  const fromAssistant = isAssistantArn(raw.senderArn);
  const unwrapped = raw.contentType !== undefined
    ? unwrapLexEnvelope(raw.content, raw.contentType)
    : unwrapLexStructural(raw.content);
  const decoded = decodeMessageText(unwrapped);
  const actions = parseMessageActions(decoded, metadata, fromAssistant, new Set(contactKinds().map((k) => k.id)));
  const parsed = parseMessageContent(actions.content);
  const lifted = liftTurnStateFields(metadata);
  const targeted = (raw.targetArns ?? []).includes(userArn) || metadata.targetedSender === userArn;
  return {
    id: raw.id,
    content: withoutMarkdownPrefix(withoutComments(parsed.content)),
    sender: { arn: raw.senderArn ?? '', name: raw.senderName ?? '' },
    timestamp: raw.createdAt ? new Date(raw.createdAt) : new Date(),
    isBot,
    mine: raw.senderArn === userArn,
    inFlight: isBot && isAnswerInFlight(raw.content, lifted.responsePhase),
    targeted,
    status: 'sent',
    attachment: attachmentOf(metadata.attachment),
    activeTask: fromAssistant ? parsed.activeTask ?? parseActiveTaskFromMetadata(metadata) ?? undefined : undefined,
    feedback: parseMessageFeedbackFromMetadata(metadata),
    modelId: typeof metadata.bedrockModel === 'string' ? metadata.bedrockModel : undefined,
    intent: typeof metadata.intent === 'string' ? metadata.intent : undefined,
    experimentId: typeof metadata.experimentId === 'string' ? metadata.experimentId : undefined,
    variantId: typeof metadata.variantId === 'string' ? metadata.variantId : undefined,
    assignmentMode: typeof metadata.assignmentMode === 'string' ? metadata.assignmentMode : undefined,
    responsePhase: lifted.responsePhase,
    responseGroup: fromAssistant && typeof metadata.responseGroup === 'string' ? metadata.responseGroup : undefined,
    continuation: fromAssistant && metadata.continuation === true,
    parentMessageId: fromAssistant && typeof metadata.parentMessageId === 'string' ? metadata.parentMessageId : undefined,
    part: fromAssistant && typeof metadata.part === 'number' ? metadata.part : undefined,
    totalParts: fromAssistant && typeof metadata.totalParts === 'number' ? metadata.totalParts : undefined,
    navigateChannel: fromAssistant ? parsed.navigateChannel ?? undefined : undefined,
    ...(actions.contactForm ? { contactForm: actions.contactForm } : {}),
    ...(actions.approval ? { approval: actions.approval } : {}),
    ...(fromAssistant && targeted ? withTaskCard(metadata) : {}),
    ...(fromAssistant ? withMeetingCard(metadata, raw.senderArn) : {}),
    ...(typeof metadata.temporaryId === 'string' ? { temporaryId: metadata.temporaryId } : {}),
  };
}

/** Oldest first, with a message that has no timestamp yet last. */
export function byTimestamp(a: WidgetMessage, b: WidgetMessage): number {
  return a.timestamp.getTime() - b.timestamp.getTime();
}
