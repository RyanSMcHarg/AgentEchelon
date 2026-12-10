/**
 * WHETHER A CONVERSATION STILL HOLDS ITS TELEPHONY KEYS (DESIGN-TELEPHONY section 7): a route or a leg is valid only while its
 * conversation is open. A conversation that is gone, archived, or whose tags cannot be read as its own classification is open to
 * nothing, so a key it held may be claimed by another conversation, and a text or a call that resolves to it posts nothing.
 */
import { chimeMessagingClient } from '../chime/clients.js';
import { CLASSIFICATION_TAG, conversationClosedTo, readChannelTags, type TagReader } from '../channel-classification.js';

let client: TagReader | undefined;

/** Why a conversation is closed to telephony, or undefined while it is open in `classification`. */
export async function closedToTelephony(room: string, classification: string, reader?: TagReader): Promise<'gone' | 'unreadable' | 'classification' | 'archived' | undefined> {
  try {
    const tags = await readChannelTags(reader ?? (client ??= chimeMessagingClient({}) as unknown as TagReader), room);
    return conversationClosedTo(tags, classification);
  } catch (err) {
    const name = (err as Error)?.name;
    return name === 'NotFoundException' || name === 'ResourceNotFoundException' ? 'gone' : 'unreadable';
  }
}

/**
 * Whether a room that holds a key has released it: gone or archived. A room whose tags cannot be read has NOT released it, so an
 * unanswered read never moves a key from a live conversation to another.
 */
export async function roomReleasedKey(room: string, reader?: TagReader): Promise<boolean> {
  try {
    const tags = await readChannelTags(reader ?? (client ??= chimeMessagingClient({}) as unknown as TagReader), room);
    const classification = tags[CLASSIFICATION_TAG];
    return !!classification && conversationClosedTo(tags, classification) === 'archived';
  } catch (err) {
    const name = (err as Error)?.name;
    return name === 'NotFoundException' || name === 'ResourceNotFoundException';
  }
}
