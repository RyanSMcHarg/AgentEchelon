/**
 * THE CHAT APP'S MEETING ROSTER: the shared roster (`@ae/shared/meeting/components/meeting/MeetingRoster.tsx`), given the
 * open conversation's members, the viewer and this app's composer.
 */
import { useMemo } from 'react';
import { useConversations } from '../../providers/ConversationProvider.chime';
import { chimeService } from '../../services/chimeService';
import { requestComposerAddress } from '../../utils/composerRequests';
import { MeetingSurfaceProvider, type MeetingSurface } from '@ae/shared/meeting/surface.tsx';
import SharedMeetingRoster from '@ae/shared/meeting/components/meeting/MeetingRoster.tsx';

export * from '@ae/shared/meeting/components/meeting/MeetingRoster.tsx';

export default function MeetingRoster() {
  const { channelMembers } = useConversations();
  const viewerArn = chimeService.getUserArn();
  const value = useMemo<MeetingSurface>(() => ({
    viewerArn,
    members: channelMembers,
    addressInComposer: (request) => { requestComposerAddress(request); },
  }), [viewerArn, channelMembers]);
  return <MeetingSurfaceProvider value={value}><SharedMeetingRoster /></MeetingSurfaceProvider>;
}
