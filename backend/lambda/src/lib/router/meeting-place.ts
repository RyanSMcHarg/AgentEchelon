/**
 * A TURN'S MEETING PLACE (`aeMeetingPlace`): the processor asks, mid-turn, where the conversation's meeting is, and the turn
 * function answers from its role. Its own module so the turn function reaches no workflow engine
 * (DESIGN-ROUTER-DECOMPOSITION section 6); meeting starts and ends are the workflows function's.
 */
import { meetingPlaceFields, meetingRunsFor as meetingPlaceOfTurn, type MeetingPlace } from '../meeting-invite-offer.js';
import { readChannelContext } from '../channel-context-client.js';
import { STATIC_CLASSIFICATION } from './router-env.js';
import { resolveChannelClassificationTag } from './channel-lookup.js';

/**
 * A TURN'S MEETING PLACE, ASKED BY THIS CLASSIFICATION'S PROCESSOR for `propose_meeting_invites` (SPEC-ASSISTANT-MEETINGS
 * FR42): whether the conversation's meeting runs and takes people from outside, and the meeting and room rows that say so,
 * their meeting attributes alone (`meetingPlaceFields`).
 *
 * The router reads them because the conversation is its own: every row it reads must belong to a conversation whose
 * immutable classification tag is this router's (`STATIC_CLASSIFICATION`), and a conversation of another classification,
 * or one whose tag cannot be read, answers no place. The assistant's session holds no read of the context table, so a
 * turn cannot read another classification's meeting (tenets D1, D12).
 */
export async function handleMeetingPlaceRead(raw: unknown): Promise<{ place?: MeetingPlace; reason?: string }> {
  const channelArn = raw && typeof raw === 'object' ? (raw as { channelArn?: unknown }).channelArn : undefined;
  if (typeof channelArn !== 'string' || !/^arn:aws[a-z-]*:chime:[a-z0-9-]+:\d{12}:app-instance\/[^/]+\/channel\/[^/]+$/.test(channelArn)) return { reason: 'malformed' };
  if (!STATIC_CLASSIFICATION) return { reason: 'no classification' };
  const appInstance = channelArn.split('/channel/')[0];
  let crossed = false;
  const readRow = async (arn: string) => {
    if (!arn.startsWith(`${appInstance}/channel/`) || (await resolveChannelClassificationTag(arn)) !== STATIC_CLASSIFICATION) {
      crossed = true;
      return null;
    }
    return meetingPlaceFields(await readChannelContext(arn, { consistent: true }));
  };
  const place = await meetingPlaceOfTurn(channelArn, readRow);
  if (crossed) {
    console.warn('[Router][meeting][SecurityEvent] a meeting place names a conversation of another classification; answering none', { channelArn, classification: STATIC_CLASSIFICATION });
    return { reason: 'not this classification' };
  }
  return place ? { place } : { reason: 'no meeting runs here' };
}
