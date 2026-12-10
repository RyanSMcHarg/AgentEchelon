/**
 * WHETHER A JOIN RECAP'S TURN MAY RUN (the share flow's router turn): read by the turn before it answers. Its own module so the
 * turn function reaches no workflow engine (DESIGN-ROUTER-DECOMPOSITION section 6).
 */
import { resolveChannelSize } from '../channel-size.js';
import { isPersonArn } from '../person-arn.js';
import { chimeClient } from './router-env.js';
import { type LexEvent } from '../lex-envelope.js';
import { BYPASS_BOT_ARN_ATTR } from './turn-request.js';

/**
 * Why a join recap is refused, or `undefined` when it may run.
 *
 * The payload arrives from another component, so it is checked against the conversation rather than
 * believed, the same way a handover is checked against its message and a notice against its
 * classification:
 *   - the speaker is the room's primary, which the router resolved itself. A payload naming a bot is
 *     refused rather than honored, because a recap is the room speaking, not a sanctioned side;
 *   - the turn is for a PERSON, and that person is a member of the conversation now, read live as this
 *     assistant. A recap is never posted to somebody outside the room.
 * Targeting is not checked here because it is not optional: the turn sets it once this passes.
 */
export async function joinRecapRefusal(event: LexEvent, channelArn: string, botArn: string): Promise<string | undefined> {
  if (event.requestAttributes?.[BYPASS_BOT_ARN_ATTR]) return 'the recap named a speaker; the room\'s primary speaks';
  const memberArn = event.requestAttributes?.['CHIME.sender.arn'] || '';
  if (!channelArn || !isPersonArn(memberArn)) return 'the recap names no conversation or no person';
  const size = await resolveChannelSize(chimeClient, channelArn, botArn);
  if (size.refused || size.unknown) return 'the conversation\'s members could not be read';
  if (!size.members.some((m) => m.arn === memberArn && !m.isBot)) return 'the person is not a member of the conversation';
  return undefined;
}
