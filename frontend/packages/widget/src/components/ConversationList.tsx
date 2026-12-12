/**
 * THE CONVERSATION LIST: a signed-in person's conversations by category, newest first, with unread state. The sections
 * are the categories the deployment declares and the default one (`sectionOrder`), each labelled by its own key.
 *
 * Each section is an accordion whose header is a button with `aria-expanded`, and each conversation is a button of
 * its own, so the list is usable from the keyboard alone. The unread dot has a text equivalent.
 */
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { sectionOrder, type ConversationCategory, type ConversationRow } from '../messaging/useConversationList';

function RowTime({ at }: { at: Date }) {
  const { i18n } = useTranslation();
  return <span className="aeaw__row-time">{at.toLocaleString(i18n.language, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</span>;
}

export function ConversationList({
  rows,
  loading,
  truncated,
  error,
  onOpen,
  onStart,
  opening = 'idle',
}: {
  rows: ConversationRow[];
  loading: boolean;
  truncated: boolean;
  error: boolean;
  onOpen: (row: ConversationRow) => void;
  /** The empty state's way to begin. Answers whether a conversation opened. */
  onStart?: () => Promise<boolean>;
  /** The person's own conversation being opened for them, or that it could not be. */
  opening?: 'idle' | 'opening' | 'failed';
}) {
  const { t } = useTranslation();
  const [collapsed, setCollapsed] = useState<Set<ConversationCategory>>(new Set());
  const [startFailed, setStartFailed] = useState(false);
  const sections = useMemo(() => sectionOrder(), []);

  if (loading) return <p className="aeaw__hint" role="status">{t('widget.list.loading')}</p>;
  if (error && !rows.length) return <p className="aeaw__hint" role="alert">{t('widget.list.error')}</p>;
  if (!rows.length && opening === 'opening') return <p className="aeaw__hint" role="status">{t('widget.list.opening')}</p>;
  if (!rows.length) {
    return (
      <div className="aeaw__empty">
        {opening === 'failed' ? <p className="aeaw__field-error" role="alert">{t('widget.list.openFailed')}</p> : <p>{t('widget.list.empty')}</p>}
        {onStart && (
          <button type="button" className="aeaw__action" onClick={() => void onStart().then((opened) => setStartFailed(!opened))}>
            {t('widget.list.start')}
          </button>
        )}
        {startFailed && <p className="aeaw__field-error" role="alert">{t('widget.list.startUnavailable')}</p>}
      </div>
    );
  }

  const toggle = (c: ConversationCategory) => setCollapsed((cur) => {
    const next = new Set(cur);
    if (next.has(c)) next.delete(c);
    else next.add(c);
    return next;
  });

  return (
    <nav className="aeaw__list" aria-label={t('widget.list.label')}>
      {sections.map((category) => {
        const items = rows.filter((r) => r.category === category);
        if (!items.length) return null;
        const open = !collapsed.has(category);
        return (
          <section key={category} className="aeaw__section">
            <button type="button" className="aeaw__section-header" aria-expanded={open} onClick={() => toggle(category)}>
              <span>{t(`widget.list.category.${category}`)}</span>
              <span className="aeaw__section-meta">
                <span>{items.length}</span>
                <svg className={open ? 'aeaw__chevron aeaw__chevron--open' : 'aeaw__chevron'} viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
              </span>
            </button>
            {open && (
              <ul className="aeaw__list-items">
                {items.map((row) => (
                  <li key={row.channelArn}>
                    <button type="button" className={row.unread ? 'aeaw__list-item aeaw__list-item--unread' : 'aeaw__list-item'} onClick={() => onOpen(row)}>
                      <span className="aeaw__list-name">
                        {row.unread && <span className="aeaw__unread-dot" aria-hidden="true" />}
                        {row.name || t('widget.list.untitled')}
                        {row.unread && <span className="aeaw__visually-hidden">{t('widget.list.unread')}</span>}
                      </span>
                      {row.lastMessageAt && <RowTime at={row.lastMessageAt} />}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        );
      })}
      {truncated && <p className="aeaw__hint" role="status">{t('widget.list.truncated')}</p>}
    </nav>
  );
}

/** The administrator's view of every membership, the ones the list does not draw included. */
export function AllMemberships({ rows, onOpen }: { rows: ConversationRow[]; onOpen: (row: ConversationRow) => void }) {
  const { t } = useTranslation();
  return (
    <div className="aeaw__list">
      <p className="aeaw__section-note">{t('widget.all.subtitle', { count: rows.length })}</p>
      <ul className="aeaw__list-items">
        {rows.map((row) => (
          <li key={row.channelArn}>
            <button type="button" className="aeaw__list-item" onClick={() => onOpen(row)}>
              <span className="aeaw__list-name">{row.name || t('widget.list.untitled')}</span>
              <span className="aeaw__row-id">{row.channelArn.split('/').pop()}</span>
              {row.lastMessageAt && <RowTime at={row.lastMessageAt} />}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
