/**
 * The deployment's privacy notice, shown before the first message (A7). Guest start records which
 * version was shown; the version comes from the deployment (`GuestNoticeVersion`), the words from the
 * deployment's `widgetGuestNotice` where it declares them (`config.ts`), and the widget's sample otherwise.
 */
import { useTranslation } from 'react-i18next';
import { guestNotice, type GuestNoticeDeclaration } from '../config';

export function Notice({ version, onAccept, busy, declared = guestNotice() }: {
  version: string;
  onAccept: () => void;
  busy: boolean;
  /** The deployment's notice, read from the build's env unless a test passes its own. */
  declared?: GuestNoticeDeclaration | null;
}) {
  const { t } = useTranslation();
  // A DECLARED NOTICE SAYS WHAT IT DECLARES: a body only if it words one, its points in order, then its links. Undeclared, the
  // widget's sample body shows.
  const showBody = !declared || !!declared.body;
  return (
    // The version is the server's record of what was shown (`guest_notice_shown`), not the visitor's to read: it rides on the
    // element for tests and tooling.
    <div className="aeaw__notice" data-notice-version={version}>
      <h3 className="aeaw__notice-title">{t('widget.notice.heading')}</h3>
      {showBody && <p className="aeaw__notice-body">{t('widget.notice.body')}</p>}
      {!!declared?.points.length && (
        <ul className="aeaw__notice-points">
          {declared.points.map((_, i) => <li key={i}>{t(`widget.notice.point${i}`)}</li>)}
        </ul>
      )}
      <button type="button" className="aeaw__action" onClick={onAccept} disabled={busy} aria-busy={busy}>
        {busy ? t('widget.starting') : t('widget.notice.accept')}
      </button>
      {!!declared?.links.length && (
        <p className="aeaw__notice-links">
          {declared.links.map((l, i) => (
            <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">{t(`widget.notice.link${i}`)}</a>
          ))}
        </p>
      )}
      {busy && <p className="aeaw__notice-check" role="status">{t('widget.startingCheck')}</p>}
    </div>
  );
}
