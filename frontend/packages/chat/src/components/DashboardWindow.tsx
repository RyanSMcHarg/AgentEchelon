/**
 * A CONVERSATION'S DASHBOARD, ALONE IN THE WINDOW (`?conversation=<id>&view=dashboard`): what a link from a client surface opens, so a
 * person reading the incident in Slack sees its dashboard without the app around it. It is read exactly as the dashboard card reads
 * it, with the member's own session for this one conversation (`readDashboardSnapshot`), so a person not in the conversation reads
 * nothing; a page dashboard goes to its five-minute member link. One link back opens the conversation itself.
 *
 * IT SHOWS THE LATEST WHEN THE PERSON COMES BACK TO IT: the dashboard is read again each time the window is shown again, so an open
 * tab follows the incident on the person's own return, and nothing polls.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { APP_INSTANCE_ARN } from '@ae/shared';
import { DashboardError, dashboardDocument, dashboardPageLink, readDashboardSnapshot } from '../services/dashboardService';

/** The view a link names: the dashboard of the conversation it names. */
export const DASHBOARD_VIEW = 'dashboard';
const CONVERSATION_ID = /^[A-Za-z0-9._:-]{1,200}$/;

/** The address of a conversation's dashboard, relative to the app: what the card opens and a client surface links to. */
export function dashboardHref(conversationId: string): string {
  return `?conversation=${encodeURIComponent(conversationId)}&view=${DASHBOARD_VIEW}`;
}

/** The conversation whose dashboard the address asks for alone, or null. */
export function dashboardWindowRequest(search: string = window.location.search): string | null {
  const params = new URLSearchParams(search);
  const id = params.get('conversation');
  return params.get('view') === DASHBOARD_VIEW && id && CONVERSATION_ID.test(id) ? id : null;
}

type View = { kind: 'loading' } | { kind: 'open'; html: string } | { kind: 'error'; code: string };

export default function DashboardWindow({ conversationId, read = readDashboardSnapshot, link = dashboardPageLink }: {
  conversationId: string;
  read?: typeof readDashboardSnapshot;
  link?: typeof dashboardPageLink;
}) {
  const { t, i18n } = useTranslation();
  const [view, setView] = useState<View>({ kind: 'loading' });

  // READ AGAIN EACH TIME THE WINDOW IS SHOWN AGAIN, never on a timer.
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const onShow = () => { if (document.visibilityState === 'visible') setShown((n) => n + 1); };
    document.addEventListener('visibilitychange', onShow);
    return () => document.removeEventListener('visibilitychange', onShow);
  }, []);

  useEffect(() => {
    let live = true;
    read(`${APP_INSTANCE_ARN}/channel/${conversationId}`)
      .then((html) => { if (live) setView({ kind: 'open', html }); })
      .catch(async (err: unknown) => {
        const code = err instanceof DashboardError ? err.code : 'UNAVAILABLE';
        // A PAGE DASHBOARD PUBLISHES NO SNAPSHOT: its member link is asked for instead, and the window goes to it.
        if (code === 'NOT_PUBLISHED') {
          try {
            const url = await link(conversationId);
            if (live) window.location.replace(url);
            return;
          } catch { /* the snapshot's own answer is said */ }
        }
        if (live) setView({ kind: 'error', code });
      });
    return () => { live = false; };
  }, [conversationId, read, link, shown]);

  const title = t('dashboard.label');
  useEffect(() => { document.title = title; }, [title]);
  const back = `${window.location.pathname}?conversation=${encodeURIComponent(conversationId)}`;

  return (
    <div className="dashboard-window">
      <header className="dashboard-window-header">
        <h1 className="dashboard-window-title">{title}</h1>
        <a className="dashboard-window-back" href={back}>{t('dashboard.openConversation')}</a>
      </header>
      {view.kind === 'open' ? (
        <iframe
          className="dashboard-window-frame"
          title={title}
          // NO SCRIPT, NO SAME ORIGIN, NO NAVIGATION OF THIS WINDOW: only a link's new tab, which leaves the sandbox as the app itself.
          sandbox="allow-popups allow-popups-to-escape-sandbox"
          srcDoc={dashboardDocument(view.html, i18n.language || 'en', `${window.location.origin}${window.location.pathname}`)}
        />
      ) : (
        <p role="status" className="dashboard-window-status">
          {view.kind === 'loading' ? t('dashboard.loading') : t(`dashboard.error.${view.code}`, { defaultValue: t('dashboard.error.UNAVAILABLE') })}
        </p>
      )}
    </div>
  );
}
