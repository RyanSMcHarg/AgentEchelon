/**
 * THE CHAT APP'S MEETING ROOM: the shared room (`@ae/shared/meeting/components/meeting/MeetingRoom.tsx`), reading whether a
 * conversation's meeting runs through this app's messaging session.
 */
import type { ComponentProps } from 'react';
import { useConversationMeeting } from '../../hooks/useConversationMeeting';
import { MeetingSurfaceProvider, type MeetingSurface } from '@ae/shared/meeting/surface.tsx';
import SharedMeetingRoom from '@ae/shared/meeting/components/meeting/MeetingRoom.tsx';

const CHAT_SURFACE: MeetingSurface = { useConversationMeeting };

export default function MeetingRoom(props: ComponentProps<typeof SharedMeetingRoom>) {
  return <MeetingSurfaceProvider value={CHAT_SURFACE}><SharedMeetingRoom {...props} /></MeetingSurfaceProvider>;
}
