/**
 * WHAT A VOTE COUNTS TOWARD, READ FROM THE VOTED MESSAGE ITSELF.
 *
 * A thumbs vote is attributed to the model, intent, experiment and variant that served the message, and those
 * come from the message's own Metadata, which the processor writes on the assistant's message
 * (`FRONTEND_METADATA_KEYS`, `lib/analytics-metadata.ts`). Only an assistant can post as an assistant, so the
 * fields are the platform's record of the turn, never the voter's. The client sends a message id and a vote,
 * and nothing it says about attribution is read.
 *
 * The message is read in the conversation the voter's access check named, bearing the service admin, so a
 * message id from any other conversation is not found and the vote is refused.
 */
import { GetChannelMessageCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { isAssistantArn } from './person-arn.js';

/** The attribution a vote carries: each field the served message recorded, or null when it recorded none. */
export interface VoteAttribution {
  modelId: string | null;
  intent: string | null;
  experimentId: string | null;
  variantId: string | null;
  assignmentMode: string | null;
}

export type VotedMessage =
  | { ok: true; attribution: VoteAttribution }
  | { ok: false; status: 403 | 404 | 503; error: string };

/** Message ids the Amazon Chime SDK issues: letters, digits and dashes, bounded. Anything else is not a message. */
const MESSAGE_ID = /^[A-Za-z0-9-]{1,128}$/;

const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 && v.length <= 256 ? v : null);

/** The attribution an assistant message's Metadata records. Unparseable Metadata records none. */
export function attributionOfMetadata(raw: string | undefined): VoteAttribution {
  let m: Record<string, unknown> = {};
  try {
    const parsed = raw ? JSON.parse(raw) : {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) m = parsed as Record<string, unknown>;
  } catch {
    m = {};
  }
  return {
    modelId: text(m.bedrockModel),
    intent: text(m.intent),
    experimentId: text(m.experimentId),
    variantId: text(m.variantId),
    assignmentMode: text(m.assignmentMode),
  };
}

type MessagingSender = { send: (cmd: GetChannelMessageCommand) => Promise<{ ChannelMessage?: { Sender?: { Arn?: string }; Metadata?: string } }> };

/**
 * The voted message, in this conversation, as an assistant's turn. Refused when the id is malformed (404), the
 * message is not in this conversation (404), its sender is not an assistant (403), or the read fails (503).
 */
export async function votedAssistantMessage(
  client: MessagingSender,
  channelArn: string,
  messageId: string,
  bearer: string,
): Promise<VotedMessage> {
  if (!MESSAGE_ID.test(messageId)) return { ok: false, status: 404, error: 'Message not found in this conversation' };
  if (!bearer) return { ok: false, status: 503, error: 'Feedback is unavailable' };
  let message: { Sender?: { Arn?: string }; Metadata?: string } | undefined;
  try {
    const res = await client.send(new GetChannelMessageCommand({ ChannelArn: channelArn, MessageId: messageId, ChimeBearer: bearer }));
    message = res.ChannelMessage;
  } catch (err) {
    const name = (err as Error).name;
    if (name === 'NotFoundException' || name === 'BadRequestException') {
      return { ok: false, status: 404, error: 'Message not found in this conversation' };
    }
    console.error('[vote-attribution] the voted message could not be read', { channelArn, err: name });
    return { ok: false, status: 503, error: 'Feedback is unavailable' };
  }
  if (!message) return { ok: false, status: 404, error: 'Message not found in this conversation' };
  if (!isAssistantArn(message.Sender?.Arn)) {
    return { ok: false, status: 403, error: 'Only an assistant reply takes a vote' };
  }
  return { ok: true, attribution: attributionOfMetadata(message.Metadata) };
}
