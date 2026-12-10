/**
 * THE ADMIN NOTICES GROUP (DESIGN-EVENT-TARGETS 13.5, 13.6): under the admin assistant, one row per notice type with the workflow
 * the admin notice run runs for it, and that workflow's one trigger line.
 *
 * A security notice's workflow is the platform's for good: it carries the platform badge and no Copy. An operational notice's
 * runs the version's own where the version declares one, else the shipped `notice-<key>`, which a draft copies in to start
 * from. The notices' state is read once for the whole group (`useAdminNotices`), never on a timer.
 */
import React from 'react';
import { useTranslation } from 'react-i18next';
import EventWorkflowSummary from './EventWorkflowSummary';
import { AdminNoticeTriggerLine, useAdminNotices } from './EventTriggerPanel';
import { adminNoticeWorkflowRows } from './assistantSections';
import type { ProfileDefinitionBody } from '../../services/profileService';

const cx = (...names: Array<string | false | null | undefined>): string => names.filter(Boolean).join(' ');

export interface AdminNoticeWorkflowsProps {
  /** The version shown: the active one, or the draft while editing. */
  body: Partial<ProfileDefinitionBody> | null;
  /** The assistant's name, as its chips say it. */
  name: string;
  /** Whether the page shows the draft, where a shipped operational workflow may be copied in. */
  editing: boolean;
  canEdit: boolean;
  /** Whether the draft can be opened to edit the version's own workflow. */
  canOpenDraft: boolean;
  busy: boolean;
  /** Copy an operational notice's shipped workflow into the draft. */
  onCopy: (key: string) => void;
  /** Open the draft's editor on one of the version's own workflows. */
  onEdit: (workflow: string) => void;
}

export const AdminNoticeWorkflows: React.FC<AdminNoticeWorkflowsProps> = ({ body, name, editing, canEdit, canOpenDraft, busy, onCopy, onEdit }) => {
  const { t } = useTranslation();
  const state = useAdminNotices();
  const rows = adminNoticeWorkflowRows(body);
  return (
    <section data-testid="workflows-group-admin-notices">
      <h4>{t('admin.adminNotices.title')}</h4>
      <p className="admin-field-hint">{t('admin.adminNotices.help')}</p>
      <ul className="admin-workflow-list" data-testid="admin-notice-workflows">
        {rows.map((r) => (
          <li key={r.key} className={cx('admin-workflow-item', !r.own && 'admin-workflow-item-platform')} data-testid={`admin-notice-workflow-${r.key}`}>
            <div className="admin-workflow-item-head">
              <code>{r.name}</code>
              {r.fixed
                ? <span className="admin-badge" data-testid={`admin-notice-workflow-${r.key}-platform`}>{t('admin.assistantPage.platform.badge')}</span>
                : <span className={cx('admin-chip', r.own ? 'admin-chip-own' : 'admin-chip-platform')}>{r.own ? t('admin.assistantPage.ownedBy', { name }) : t('admin.assistantPage.platformChip')}</span>}
              {!r.fixed && !r.own && editing && canEdit && (
                <button type="button" className="btn-secondary" disabled={busy} data-testid={`admin-notice-workflow-${r.key}-copy`} onClick={() => onCopy(r.key)}>
                  {t('admin.assistantPage.copyTo', { name })}
                </button>
              )}
              {r.own && canOpenDraft && (
                <button type="button" className={cx('btn-secondary', 'btn-sm')} disabled={busy} data-testid={`admin-notice-workflow-${r.key}-edit`}
                  aria-label={t('admin.eventWorkflows.editLabel', { name: r.name })} onClick={() => onEdit(r.name)}>
                  {t('admin.eventWorkflows.edit')}
                </button>
              )}
            </div>
            <ul className="admin-event-trigger-list">
              <AdminNoticeTriggerLine noticeKey={r.key} state={state} />
            </ul>
            <details data-testid={`admin-notice-workflow-${r.key}-details`}>
              <summary>{t('admin.workflowsList.details')}</summary>
              <EventWorkflowSummary name={r.name} workflow={r.workflow} />
            </details>
          </li>
        ))}
      </ul>
      {state.error && <span className="error-message" role="alert" data-testid="admin-notices-error">{state.error}</span>}
    </section>
  );
};

export default AdminNoticeWorkflows;
