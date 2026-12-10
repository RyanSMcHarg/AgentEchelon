/**
 * A CONVERSATION'S DASHBOARD MESSAGE (DESIGN-CONVERSATION-DASHBOARDS section 4): its card, and the link to the dashboard.
 *
 * The dashboard has an address of its own (`?conversation=<id>&view=dashboard`, `dashboardHref`), the same one a client surface's
 * copy of this message links to, so the chat app, Slack and any other client open it the same way: in a tab of its own, where the
 * dashboard window reads it with the member's own credentials (`DashboardWindow`). Nothing is read here, and a person who is not in
 * the conversation who follows the address is refused there by the exchange.
 */
import { useTranslation } from 'react-i18next';
import type { DashboardOnMessage } from '../services/dashboardService';
import { dashboardHref } from './DashboardWindow';

export interface DashboardCardProps {
  dashboard: DashboardOnMessage;
  /** The conversation's channel. The card opens the dashboard by its conversation id, which the message names. */
  channelArn: string;
  conversationName?: string;
}

export function DashboardCard({ dashboard, compact = false }: DashboardCardProps & { compact?: boolean }) {
  const { t, i18n } = useTranslation();
  const when = new Intl.DateTimeFormat(i18n.language || undefined, { timeStyle: 'short' }).format(new Date(dashboard.updatedAt));
  const stateLabel = dashboard.state ? t(`dashboard.state.${dashboard.state}`) : '';

  return (
    <div className={`proposal-card dashboard-card${compact ? ' dashboard-card--compact' : ''}`} role="group" aria-label={t('dashboard.label')}>
      <div className="dashboard-card-summary">
        {stateLabel && !compact && <span className={`dashboard-card-state dashboard-card-state-${dashboard.state}`}>{stateLabel}</span>}
        <span className="proposal-card-help">{t('dashboard.updated', { time: when })}</span>
      </div>
      <div className="proposal-card-actions">
        {/* A LINK, NOT A SCRIPTED TAB: the address can be opened, copied and shared, and the new tab cannot reach this one. */}
        <a className="btn btn-primary" href={dashboardHref(dashboard.conversationId)} target="_blank" rel="noopener noreferrer">
          {dashboard.kind === 'page' ? t('dashboard.openPage') : t('dashboard.open')}
        </a>
      </div>
      {!compact && <span className="proposal-card-help">{t('dashboard.tabHelp')}</span>}
    </div>
  );
}
