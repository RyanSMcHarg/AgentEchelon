/**
 * THE POPPED-OUT WINDOW: the same conversation surface as the panel, in a top-level window on the widget's origin.
 * Its session is asked of the frame that opened it (`session/popOut.ts`). Bringing it back, or closing the window,
 * tells the frame, which takes the conversation back up.
 *
 * A MEETING COMES WITH IT and goes back with it (`meeting/handoff.ts`): joined here as it was in the panel, and on the
 * way back left here before the frame joins it.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { LiveMeeting, MeetingHandoff } from '../meeting/handoff';
import { useTranslation } from 'react-i18next';
import { announceClosed, sessionFromOpener } from '../session/popOut';
import { WidgetRefusal, type RefusalCode } from '../session/personApi';
import { useRegistration } from '../session/useRegistration';
import type { WidgetSession } from '../session/widgetSession';
import { ConversationHome } from './ConversationHome';
import { PanelHeader } from './PanelHeader';
import { Refusal } from './Refusal';

export function PopOutApp({ opener }: { opener: Window | null }) {
  const { t, i18n } = useTranslation();
  const [session, setSession] = useState<WidgetSession | null>(null);
  const [refused, setRefused] = useState<RefusalCode | null>(null);
  const registration = useRegistration(session, undefined, (r) => setRefused(r.code));
  const [resumeMeeting, setResumeMeeting] = useState<{ handoff: MeetingHandoff; nonce: number } | null>(null);
  const resumeMeetingTaken = useCallback((nonce: number) => setResumeMeeting((cur) => (cur?.nonce === nonce ? null : cur)), []);
  const liveRef = useRef<LiveMeeting | null>(null);
  const onLive = useCallback((live: LiveMeeting | null) => { liveRef.current = live; }, []);
  const meetingWindow = useMemo(() => ({ onLive }), [onLive]);
  // THE FRAME THIS WINDOW ANSWERS TO: the one that popped it out, none while the host page loads another, then that
  // page's frame once it re-attaches (`session/popOut.ts`).
  const openerRef = useRef<Pick<Window, 'postMessage'> | null>(opener);
  const [openerGone, setOpenerGone] = useState(false);
  // HANDED BACK ONCE: this window leaves the meeting, then tells the frame, which joins it. With no frame to tell, the
  // meeting is left.
  const handedBack = useRef(false);
  const handBack = useCallback(() => {
    if (handedBack.current) return;
    handedBack.current = true;
    const live = liveRef.current;
    live?.leave();
    announceClosed(openerRef.current, undefined, live?.handoff ?? null);
  }, []);

  useEffect(() => {
    sessionFromOpener(opener, (r) => setRefused(r.code), {
      onMeeting: (handoff) => setResumeMeeting({ handoff, nonce: 1 }),
      onCloseAsked: () => { handBack(); window.close(); },
      onOpenerChange: (next) => {
        openerRef.current = next;
        setOpenerGone(!next);
      },
    }).then(
      setSession,
      (err: unknown) => setRefused(err instanceof WidgetRefusal ? err.code : 'ended'),
    );
    window.addEventListener('pagehide', handBack);
    return () => window.removeEventListener('pagehide', handBack);
  }, [opener, handBack]);

  return (
    <div className="aeaw aeaw--popout" lang={i18n.language}>
      <section className="aeaw__window aeaw__window--popout" aria-labelledby="aeaw-title">
        <PanelHeader
          titleId="aeaw-title"
          title={t('widget.panelTitle')}
          onReturn={() => {
            handBack();
            window.close();
          }}
        />
        <div className="aeaw__body">
          {refused && <Refusal code={refused} />}
          {!refused && openerGone && <p className="aeaw__hint" role="status">{t('widget.window.openerGone')}</p>}
          {!refused && !session && <p className="aeaw__hint" role="status">{t('widget.status.connecting')}</p>}
          {!refused && session && <ConversationHome session={session} visible registration={session.kind === 'guest' ? registration : undefined} meetingWindow={meetingWindow} resumeMeeting={resumeMeeting} onResumeMeetingTaken={resumeMeetingTaken} />}
        </div>
      </section>
    </div>
  );
}
