/**
 * A CONVERSATION'S MEETING IN THE WIDGET: the shared meeting room (`@ae/shared/meeting`), as the chat app's meeting window
 * shows it, inside the panel.
 *
 * It is entered from a conversation. Once a start or a join answers, the room is the meeting's own conversation (FR27):
 * its chat beside the video is that conversation, read with the widget's own conversation view, and its roster is that
 * conversation's members. After the meeting ends for this person it still shows that meeting and its chat, never the
 * conversation it was entered from.
 *
 * `onMinimize` returns the person to the panel's other views while the meeting goes on (the runtime above keeps it);
 * leaving or ending the meeting closes the view (`onClose`).
 *
 * A MEETING HANDED TO THIS WINDOW (`resume`, `handoff.ts`) is joined at once, with the microphone and camera it came
 * with and no pre-join check. While this person is in the meeting the view tells the panel what it would hand on
 * (`onLive`), so popping out, or the host page loading another page, carries it.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { APP_INSTANCE_ARN, type ChannelMember, type Message } from '@ae/shared';
import { useMeeting } from '@ae/shared/meeting/providers/MeetingProvider.tsx';
import { MeetingSurfaceProvider, type MeetingSurface } from '@ae/shared/meeting/surface.tsx';
import { MeetingChatProvider } from '@ae/shared/meeting/components/meeting/MeetingChatPanel.tsx';
import MeetingRoom from '@ae/shared/meeting/components/meeting/MeetingRoom.tsx';
import MeetingRoster from '@ae/shared/meeting/components/meeting/MeetingRoster.tsx';
import '@ae/shared/meeting/components/meeting/MeetingRoom.css';
import type { WidgetSession } from '../session/widgetSession';
import type { LiveMeeting } from './handoff';
import type { MeetingJoinAs } from '@ae/shared/meeting/providers/MeetingProvider.tsx';
import type { WidgetMessage } from '../messaging/messageFormat';
import { ConversationView } from '../components/ConversationView';

/** The ARN of a conversation in this deployment's app instance, by its id. */
function conversationArnOf(id: string, fallback: string): string {
  return APP_INSTANCE_ARN ? `${APP_INSTANCE_ARN}/channel/${id}` : fallback.replace(/[^/]+$/, id);
}

/** What the meeting's chat holds now: its messages, for the unread count, and its members, for the roster. */
interface ChatState { messages: readonly WidgetMessage[]; members: ChannelMember[] }

export function WidgetMeeting({ session, channelArn, title, onClose, onMinimize, resume, full, onToggleFull, onLive }: {
  session: WidgetSession;
  /** The conversation the meeting was entered from. */
  channelArn: string;
  /** That conversation's name. */
  title?: string;
  onClose: () => void;
  onMinimize?: () => void;
  /** A meeting handed to this window: joined at once, as it came. */
  resume?: MeetingJoinAs;
  /** The frame fills the host page's viewport. */
  full?: boolean;
  onToggleFull?: () => void;
  /** The meeting this person is in now, or null once they are not. */
  onLive?: (live: LiveMeeting | null) => void;
}) {
  const { t } = useTranslation();
  const meeting = useMeeting();
  // THE MEETING'S OWN CONVERSATION, kept once a start or a join names it, so the view stays on it after the meeting ends.
  const [kept, setKept] = useState<string | undefined>();
  useEffect(() => {
    if (meeting.conversationId) setKept(meeting.conversationId);
  }, [meeting.conversationId]);
  const roomArn = kept ? conversationArnOf(kept, channelArn) : channelArn;

  // A HAND-OFF JOINS ONCE, as the view first shows it.
  const resumed = useRef(false);
  useEffect(() => {
    if (!resume || resumed.current) return;
    resumed.current = true;
    if (meeting.status === 'idle' || meeting.status === 'error') void meeting.join(channelArn, resume);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, for the hand-off this view was opened with
  }, []);

  const connected = meeting.status === 'joined' || meeting.status === 'reconnecting';
  const leaveRef = useRef(meeting.leave);
  leaveRef.current = meeting.leave;
  useEffect(() => {
    if (!onLive) return;
    onLive(connected ? { handoff: { channelArn: roomArn, title, muted: meeting.muted, cameraOn: meeting.cameraOn }, leave: () => leaveRef.current() } : null);
  }, [onLive, connected, roomArn, title, meeting.muted, meeting.cameraOn]);
  useEffect(() => () => onLive?.(null), [onLive]);
  const [chatState, setChatState] = useState<ChatState>({ messages: [], members: [] });

  const surface = useMemo<MeetingSurface>(() => ({
    members: chatState.members,
    chat: kept ? { conversationArn: roomArn, messages: chatState.messages as unknown as readonly Message[], loading: false } : undefined,
  }), [chatState, kept, roomArn]);
  const names = useMemo(() => new Map(chatState.members.map((m) => [m.userArn.split('/').pop() || m.userArn, m.name])), [chatState.members]);

  const chat = kept ? (
    <div className="ae-meeting-chat-column ae-meeting-chat-thread">
      <ConversationView session={session} conversationArn={roomArn} visible onState={setChatState} />
    </div>
  ) : undefined;

  return (
    <MeetingSurfaceProvider value={surface}>
      <MeetingChatProvider initiallyOpen={false}>
        <div className="ae-meeting-window aeaw__meeting" data-testid="widget-meeting">
          {(onMinimize || onToggleFull) && (
            <div className="aeaw__meeting-bar-top">
              {onMinimize && (
                <button type="button" className="aeaw__link-button aeaw__meeting-minimize" onClick={onMinimize}>
                  {t('widget.meeting.minimize')}
                </button>
              )}
              {onToggleFull && (
                <button type="button" className="aeaw__link-button aeaw__meeting-full" onClick={onToggleFull} aria-pressed={!!full}>
                  {t(full ? 'widget.meeting.exitFullScreen' : 'widget.meeting.fullScreen')}
                </button>
              )}
            </div>
          )}
          <MeetingRoom
            channelArn={roomArn}
            title={title ? t('meeting.inRoom', { room: title }) : undefined}
            nameOf={(personId) => names.get(personId)}
            onLeave={onClose}
            chat={chat}
            roster={kept ? <MeetingRoster /> : undefined}
          />
        </div>
      </MeetingChatProvider>
    </MeetingSurfaceProvider>
  );
}
