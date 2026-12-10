/**
 * THE MEETING RUNTIME OF A SIGNED-IN WIDGET SESSION: the shared meeting provider and its signals
 * (`@ae/shared/meeting`), the meeting routes called as this session's person, and the room's adapter filled from the
 * widget (`MeetingSurface`).
 *
 * It sits above the panel's views, so a meeting stays connected while the person reads another conversation, goes back
 * to the list or closes the panel: the frame keeps running when it is minimized to its launcher, and so does the meeting.
 *
 * Only a signed-in session holds one, and only where the deployment serves meetings. A guest's conversation type has
 * meetings off (SPEC-EMBEDDABLE-WIDGET FR11), and a host-assertion session joins as the person its host named, which
 * this runtime does not serve yet.
 */
import { useEffect, useMemo, useRef, type ReactNode } from 'react';
import { MeetingProvider, useMeeting } from '@ae/shared/meeting/providers/MeetingProvider.tsx';
import { MeetingSignalsProvider } from '@ae/shared/meeting/providers/meetingSignals.tsx';
import { setMeetingBearer } from '@ae/shared/meeting/services/meetingService.ts';
import { widgetServesMeetings } from './servesMeetings';
import { useConversationMeetingOf } from '@ae/shared/meeting/hooks/useConversationMeeting.ts';
import { MeetingSurfaceProvider, type MeetingRingInputs, type MeetingSurface } from '@ae/shared/meeting/surface.tsx';
import type { Message } from '@ae/shared';
import type { WidgetSession } from '../session/widgetSession';

/**
 * WHAT THE WIDGET'S MESSAGING SESSION TELLS THE MEETING STATUS READ. The widget hears no ring yet (the incoming ring is
 * its own step), so a status read follows the room's own refresh key (its meeting's state) and the conversation's cards.
 */
const WIDGET_RING_INPUTS: MeetingRingInputs = {
  sessionVersion: 0,
  incomingRing: null,
  ringHeard: null,
  ringLate: () => undefined,
  localTimeOf: (serverTime) => serverTime,
};

function useWidgetConversationMeeting(channelArn: string | undefined, messages: readonly Message[], opts?: { ringLate?: boolean; refresh?: unknown }) {
  return useConversationMeetingOf(WIDGET_RING_INPUTS, channelArn, messages, { ...opts, ringLate: false });
}

/** THE RUNTIME GOING AWAY (a sign-out, a refusal, a pop-out) takes this person out of the meeting, never leaves them in it unseen. */
function LeaveOnUnmount() {
  const meeting = useMeeting();
  const ref = useRef(meeting);
  ref.current = meeting;
  useEffect(() => () => {
    const m = ref.current;
    if (m.status === 'joined' || m.status === 'reconnecting' || m.status === 'joining') m.leave();
  }, []);
  return null;
}

function Runtime({ session, children }: { session: WidgetSession; children: ReactNode }) {
  const bearer = session.bearer;
  // THE MEETING ROUTES ARE CALLED AS THIS SESSION'S PERSON, never with a token another surface stored. Kept when the
  // meeting closes: the widget has no other bearer to fall back to, and a ring's outcome is still reported as this person.
  useEffect(() => {
    if (bearer) setMeetingBearer(bearer);
  }, [bearer]);
  const surface = useMemo<MeetingSurface>(() => ({
    viewerArn: session.userArn,
    useConversationMeeting: useWidgetConversationMeeting,
  }), [session.userArn]);
  return (
    <MeetingProvider>
      <MeetingSignalsProvider>
        <LeaveOnUnmount />
        <MeetingSurfaceProvider value={surface}>{children}</MeetingSurfaceProvider>
      </MeetingSignalsProvider>
    </MeetingProvider>
  );
}

export function WidgetMeetingRuntime({ session, children }: { session: WidgetSession; children: ReactNode }) {
  return widgetServesMeetings(session) ? <Runtime session={session}>{children}</Runtime> : <>{children}</>;
}
