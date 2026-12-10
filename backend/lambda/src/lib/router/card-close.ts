/**
 * A TASK'S EARLIER CARDS STOP OFFERING CHOICES ONCE IT MOVES ON (dev, 2026-12-01: an incident's lead pressed cards whose task had
 * ended or moved, and each press was refused). A task card is a message whose Metadata names the task, the state it was drawn in and
 * that state's choices (`taskCardOf`). When the task settles, or enters a state with its own card, each card the task's assistant
 * posted for it in an earlier state, or for it at all once it has ended, is edited to offer no choice: its words stay, and its
 * Metadata keeps the task and state it was drawn for. A surface's copy follows the edit (`mirrorOne`: a card with no choice is said
 * as its words alone), so a person on Slack is never handed a button that can only be refused. The chat app reads the same Metadata.
 *
 * Only the assistant's own messages are edited, as that assistant, and only the Metadata's choices: nothing a person wrote is read
 * or changed. The last `CARD_CLOSE_LOOKBACK` messages are read, newest first, which holds a task's cards in any conversation an
 * incident runs in; an older card is left as it was and refused when pressed, as before.
 */
import { UpdateChannelMessageCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { recentChannelMessages } from '../chime/history.js';

/** How many of the conversation's latest messages are read for a task's earlier cards. */
export const CARD_CLOSE_LOOKBACK = 50;

/** The task statuses that end it: no card of it offers anything once it holds one. */
const ENDED = new Set(['completed', 'failed', 'cancelled']);

export interface ListedMessage { MessageId?: string; Content?: string; Metadata?: string; Sender?: { Arn?: string }; Type?: string }

/** Each message to edit, and the Metadata it takes: the task's cards its assistant posted that offer a choice the task no longer has. */
export function cardsToClose(
  messages: readonly ListedMessage[],
  task: { taskId: string; taskState?: string; status?: string },
  botArn: string,
): Array<{ messageId: string; content: string; metadata: string }> {
  const ended = ENDED.has(String(task.status));
  const out: Array<{ messageId: string; content: string; metadata: string }> = [];
  for (const m of messages) {
    if (!m.MessageId || m.Sender?.Arn !== botArn || typeof m.Content !== 'string' || !m.Metadata) continue;
    let meta: Record<string, unknown>;
    try {
      const parsed = JSON.parse(m.Metadata) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      meta = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    const card = meta.task as Record<string, unknown> | undefined;
    if (!card || typeof card !== 'object' || card.id !== task.taskId) continue;
    if (!Array.isArray(card.choices) || !card.choices.length) continue;
    // THE CARD FOR THE STATE THE TASK IS IN NOW, while it is open, stays as it is: it is the one to press.
    if (!ended && card.state === task.taskState) continue;
    out.push({ messageId: m.MessageId, content: m.Content, metadata: JSON.stringify({ ...meta, task: { ...card, choices: [] } }) });
  }
  return out;
}

/**
 * Read the conversation's latest messages as the assistant's bot on the READER (the router's own role, which reads as its
 * classification's bots and posts as none), and edit each of the task's stale cards to offer no choice through `edit`, which runs the
 * edits on the assistant's own session. Nothing is read, and so nothing edited, where there is no stale card.
 */
export async function closeStaleCards(
  reader: { send(command: unknown): Promise<unknown> },
  edit: (send: (writer: { send(command: unknown): Promise<unknown> }) => Promise<number>) => Promise<number>,
  writer: { send(command: unknown): Promise<unknown> },
  channelArn: string, botArn: string, task: { taskId: string; taskState?: string; status?: string },
): Promise<number> {
  const listed = await recentChannelMessages(reader as never, channelArn, botArn, CARD_CLOSE_LOOKBACK) as ListedMessage[];
  const stale = cardsToClose(listed, task, botArn);
  if (!stale.length) return 0;
  return edit(async (client) => {
  let closed = 0;
  for (const s of stale) {
    try {
      await client.send(new UpdateChannelMessageCommand({ ChannelArn: channelArn, MessageId: s.messageId, Content: s.content, Metadata: s.metadata, ChimeBearer: botArn }));
      closed++;
    } catch (err) {
      console.warn('[Router][card-close] a stale card could not be closed', { err: (err as Error)?.name });
    }
  }
  return closed;
  });
}
