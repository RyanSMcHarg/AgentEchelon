/**
 * THE PANEL'S MEETING LAYER, loaded only when a signed-in person first opens a meeting (`ConversationHome.tsx` imports it
 * lazily), so a visitor who never holds one never downloads the meeting client.
 *
 * It holds the meeting runtime (`WidgetMeetingRuntime.tsx`) and the meeting view. The view stays mounted while the meeting
 * goes on and the person reads elsewhere, hidden, and a bar returns them to it; leaving or ending closes the layer.
 */
import { useTranslation } from 'react-i18next';
import { useMeeting } from '@ae/shared/meeting/providers/MeetingProvider.tsx';
import type { WidgetSession } from '../session/widgetSession';
import { WidgetMeetingRuntime } from './WidgetMeetingRuntime';
import { WidgetMeeting } from './WidgetMeeting';
import type { LiveMeeting } from './handoff';
import type { MeetingJoinAs } from '@ae/shared/meeting/providers/MeetingProvider.tsx';

/**
 * The meeting the panel holds, by the conversation it was entered from; `shown` false while the person reads elsewhere.
 * `resume` is a meeting handed to this window, joined at once.
 */
export interface MeetingView { arn: string; title?: string; shown: boolean; resume?: MeetingJoinAs }

/** How the meeting sits in the host page, and what it tells the panel around it. */
export interface MeetingWindow {
  full?: boolean;
  onToggleFull?: () => void;
  onLive?: (live: LiveMeeting | null) => void;
}

/** A meeting that goes on while the panel shows something else: one bar, returning to it. */
function MeetingBar({ onReturn }: { onReturn: () => void }) {
  const { t } = useTranslation();
  const meeting = useMeeting();
  if (meeting.status !== 'joined' && meeting.status !== 'reconnecting') return null;
  return (
    <div className="aeaw__meeting-bar" role="status">
      <span>{t('widget.meeting.inMeeting')}</span>
      <button type="button" className="aeaw__link-button" onClick={onReturn}>{t('widget.meeting.return')}</button>
    </div>
  );
}

export default function MeetingLayer({ session, view, onChange, frame = {} }: {
  session: WidgetSession;
  view: MeetingView;
  frame?: MeetingWindow;
  /** The view changed: shown, hidden while the meeting goes on, or closed (null). */
  onChange: (view: MeetingView | null) => void;
}) {
  return (
    <WidgetMeetingRuntime session={session}>
      <div className="aeaw__meeting-view" hidden={!view.shown}>
        <WidgetMeeting
          session={session}
          channelArn={view.arn}
          title={view.title}
          onClose={() => onChange(null)}
          onMinimize={() => onChange({ ...view, shown: false })}
          resume={view.resume}
          full={frame.full}
          onToggleFull={frame.onToggleFull}
          onLive={frame.onLive}
        />
      </div>
      {!view.shown && <MeetingBar onReturn={() => onChange({ ...view, shown: true })} />}
    </WidgetMeetingRuntime>
  );
}
