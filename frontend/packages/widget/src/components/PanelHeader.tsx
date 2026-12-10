/**
 * The panel's title bar and window controls: minimize, expand, pop out to a window of its own. A phone has only
 * minimize, since the panel fills the screen. Only the button set differs in a popped-out window, whose one control
 * brings the conversation back.
 */
import { useTranslation } from 'react-i18next';

const iconProps = { viewBox: '0 0 24 24', width: 16, height: 16, fill: 'none', stroke: 'currentColor', strokeWidth: 2, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true } as const;

/** Whether this device is a phone. The screen, not the window: a frame's own width is the loader's choice. */
export function isPhone(): boolean {
  return typeof window !== 'undefined' && window.screen.width > 0 && window.screen.width <= 768;
}

export function PanelHeader({
  titleId,
  title,
  onMinimize,
  expanded,
  onToggleExpand,
  onPopOut,
  onReturn,
}: {
  titleId: string;
  title: string;
  onMinimize?: () => void;
  expanded?: boolean;
  onToggleExpand?: () => void;
  onPopOut?: () => void;
  onReturn?: () => void;
}) {
  const { t } = useTranslation();
  const phone = isPhone();
  return (
    <header className="aeaw__header">
      <h2 id={titleId} className="aeaw__title">{title}</h2>
      <div className="aeaw__controls">
        {onReturn && (
          <button type="button" className="aeaw__ctrl" onClick={onReturn} aria-label={t('widget.window.return')} title={t('widget.window.return')}>
            <svg {...iconProps}><polyline points="9 21 3 21 3 15" /><line x1="14" y1="10" x2="3" y2="21" /><path d="M3 10V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-5" /></svg>
          </button>
        )}
        {onPopOut && !phone && (
          <button type="button" className="aeaw__ctrl" onClick={onPopOut} aria-label={t('widget.window.popOut')} title={t('widget.window.popOut')}>
            <svg {...iconProps}><polyline points="15 3 21 3 21 9" /><line x1="10" y1="14" x2="21" y2="3" /><path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" /></svg>
          </button>
        )}
        {onToggleExpand && !phone && (
          <button type="button" className="aeaw__ctrl" onClick={onToggleExpand} aria-pressed={expanded} aria-label={t(expanded ? 'widget.window.shrink' : 'widget.window.expand')} title={t(expanded ? 'widget.window.shrink' : 'widget.window.expand')}>
            {expanded
              ? <svg {...iconProps}><path d="M8 3v5H3M21 8h-5V3M3 16h5v5M16 21v-5h5" /></svg>
              : <svg {...iconProps}><path d="M3 8V3h5M16 3h5v5M21 16v5h-5M8 21H3v-5" /></svg>}
          </button>
        )}
        {onMinimize && (
          <button type="button" className="aeaw__ctrl" onClick={onMinimize} aria-label={t('widget.close')} title={t('widget.minimize')}>
            <svg {...iconProps}><line x1="5" y1="12" x2="19" y2="12" /></svg>
          </button>
        )}
      </div>
    </header>
  );
}
