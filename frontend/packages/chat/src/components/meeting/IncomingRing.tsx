/**
 * A MEETING RINGING FOR THE VIEWER (`MessagingProvider.incomingRing`): which conversation's meeting has started, with
 * Join, which opens its meeting window, and Dismiss. It rings audibly where the browser allows sound, and stops when the
 * ring's time is up, when the viewer answers, or when they dismiss it.
 */
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useMessaging } from '../../providers/MessagingProvider';
import { useConversations } from '../../providers/ConversationProvider.chime';
import { openMeetingWindow } from '../../utils/meetingWindow';
import { ringInOneTab } from '@ae/shared/meeting/services/meetingPresence.ts';
import '@ae/shared/meeting/components/meeting/MeetingRoom.css';

export { startRingTone, UNLOCK_GESTURES } from '@ae/shared/meeting/services/ringTone.ts';
import { startRingTone } from '@ae/shared/meeting/services/ringTone.ts';

export default function IncomingRing() {
  const { t } = useTranslation();
  const { incomingRing, dismissRing } = useMessaging();
  const { conversations } = useConversations();

  // One tab of this person's rings aloud; the others show the ring silently.
  useEffect(() => (incomingRing ? ringInOneTab(startRingTone) : undefined), [incomingRing]);
  if (!incomingRing) return null;

  const conversation = conversations.find((c) => c.conversationArn === incomingRing.channelArn);
  const title = conversation?.title || t('meeting.title');
  return (
    <div className="ae-meeting-ring" role="alertdialog" aria-live="assertive" aria-label={t('meeting.ringing', { title })} data-testid="meeting-ring">
      <span className="ae-meeting-ring-text">{t('meeting.ringing', { title })}</span>
      <button
        type="button"
        className="ae-meeting-join-btn"
        onClick={() => { openMeetingWindow(incomingRing.channelArn); dismissRing('ringAnswered'); }}
      >
        {t('meeting.join')}
      </button>
      <button type="button" className="ae-meeting-join-btn ae-meeting-join-btn--secondary" onClick={() => dismissRing('ringDismissed')}>
        {t('meeting.dismiss')}
      </button>
    </div>
  );
}
