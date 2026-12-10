/**
 * WHERE A VISIT'S PERSON LANDS (DESIGN-PROCESSES section 14): the person's own conversation at the account's classification, the
 * conversation of the type whose pattern names `{person}` alone there (`ownConversationTypeOf`). Its id follows from the
 * classification, the type and the person, so a claim and a bind answer with it before the hand-off opens it, and the app opens
 * the one conversation the person has.
 */
import { CONVERSATION_TYPES, ownConversationTypeOf, resolveConversationPattern } from '../../../lib/config/conversation-types';
import { patternChannelId } from './channel-creation.js';

/** The ARN of a person's own conversation at a classification, or undefined where the classification declares none. */
export function ownConversationArnOf(appInstanceArn: string, classification: string, personId: string): string | undefined {
  const type = ownConversationTypeOf(classification);
  const pattern = type ? CONVERSATION_TYPES[type]?.conversationPattern : undefined;
  const resolved = pattern ? resolveConversationPattern(pattern, { person: personId }) : undefined;
  return type && resolved && appInstanceArn ? `${appInstanceArn}/channel/${patternChannelId(classification, type, resolved)}` : undefined;
}
