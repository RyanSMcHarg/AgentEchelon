/**
 * THE CHAT APP'S CONVERSATION-MEETING HOOK: the shared hook (`@ae/shared/meeting/hooks/useConversationMeeting.ts`) bound to
 * this app's messaging session, its version and the rings it heard.
 */
import type { Message } from '@ae/shared';
import { useMessaging } from '../providers/MessagingProvider';
import { useConversationMeetingOf, type ConversationMeeting } from '@ae/shared/meeting/hooks/useConversationMeeting.ts';

export * from '@ae/shared/meeting/hooks/useConversationMeeting.ts';

export function useConversationMeeting(
  channelArn: string | undefined, messages: readonly Message[], opts: { ringLate?: boolean; refresh?: unknown } = {},
): ConversationMeeting {
  return useConversationMeetingOf(useMessaging(), channelArn, messages, opts);
}
