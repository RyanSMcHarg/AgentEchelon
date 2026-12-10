/**
 * THE CHAT APP'S MEETING CHAT PANEL: the shared panel (`@ae/shared/meeting/components/meeting/MeetingChatPanel.tsx`), its
 * provider given the open conversation's messages and the viewer from this app's providers.
 */
import { useMemo, type ReactNode } from 'react';
import { useConversations } from '../../providers/ConversationProvider.chime';
import { useAwsClient } from '../../providers/AwsClientProvider';
import { MeetingSurfaceProvider, type MeetingSurface } from '@ae/shared/meeting/surface.tsx';
import { MeetingChatProvider as SharedMeetingChatProvider } from '@ae/shared/meeting/components/meeting/MeetingChatPanel.tsx';

export * from '@ae/shared/meeting/components/meeting/MeetingChatPanel.tsx';

export function MeetingChatProvider(props: { children: ReactNode; initiallyOpen?: boolean }) {
  const { activeConversation, messages, isLoadingMessages } = useConversations();
  const { userArn } = useAwsClient();
  const conversationArn = activeConversation?.conversationArn;
  const value = useMemo<MeetingSurface>(() => ({
    viewerArn: userArn,
    chat: { conversationArn, messages: messages ?? [], loading: !!isLoadingMessages },
  }), [userArn, conversationArn, messages, isLoadingMessages]);
  return <MeetingSurfaceProvider value={value}><SharedMeetingChatProvider {...props} /></MeetingSurfaceProvider>;
}
