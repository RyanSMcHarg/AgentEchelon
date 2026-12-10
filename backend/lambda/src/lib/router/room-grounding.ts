/**
 * WHAT A ROOM GROUNDS A TURN THE ROUTER DISPATCHES ON: the fields a pickup turn and a run's agent step carry for the processor.
 * Its own module so the turn function reaches no workflow engine (DESIGN-ROUTER-DECOMPOSITION section 6).
 */
import { threadRelatives, type RelatedConversation } from '../related-conversations.js';
import { getChannelContext } from '../channel-context-client.js';

/**
 * WHAT THE ROOM'S SERVER-SIDE ROW GROUNDS A TURN IN that the router hands the processor outside a person's turn (an agent step, a
 * task the assistant takes up), as host grounding carries it on a person's turn: the alarm the room watches, which an
 * incident's or an incident watch's first look starts from (SPEC-WORKFLOWS-AND-TASKS WT120), and the conversations it
 * threads with, unchecked, which the processor checks before reading (DESIGN-WORKFLOWS-AND-TASKS section 6). One read; a row
 * that cannot be read gives neither.
 */
export async function roomGroundingFields(channelArn: string): Promise<{ watchedAlarm?: string; threadRelatives?: RelatedConversation[]; userLanguage?: string }> {
  const row = await getChannelContext(channelArn).catch(() => null);
  const name = row?.watchedAlarm;
  // AND, FROM THE SAME READ, THE CONVERSATIONS THIS ONE THREADS WITH, unchecked; the processor checks them (section 6).
  const relatives = threadRelatives(channelArn, row);
  return {
    ...(typeof name === 'string' && name ? { watchedAlarm: name } : {}),
    ...(relatives.length ? { threadRelatives: relatives } : {}),
    // THE ROOM'S LANGUAGE, so a turn no person asked for reads and renders as a person's turn in this room does.
    ...(typeof row?.userLanguage === 'string' && row.userLanguage ? { userLanguage: row.userLanguage } : {}),
  };
}
