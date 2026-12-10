import React, { useCallback, useEffect, useState } from 'react';
import ConfirmAction from './ConfirmAction';
import { useTranslation } from 'react-i18next';
import { ApiError } from '@ae/shared';
import { useCan } from '../../capabilities';
import { adminRequest } from '../../services/sigv4Fetch';
import { adminApiConfigured, adminUrl } from '../../services/adminApi';
import { registrationFromUrl } from './registrationLink';
import DataTable from './DataTable';

/**
 * THE REGISTRATIONS WAITING FOR AN OPERATOR (B6, P-12), on a deployment whose guest issuer declares
 * `guest.registration.approval: 'admin'`: what each visitor registered and the address their sign-in link
 * goes to, and Approve, which emails that link (`approve-registrations`, `GET /users/guest/registrations`,
 * `POST /users/guest/registrations/{registrationId}/approve`).
 *
 * Approve names the `revision` the row was listed with, so it approves the fields and the address on screen and
 * no others: a visitor who registered again since is refused (`REGISTRATION_CHANGED`), and the section says so
 * and reads the list again, showing the record as it now is.
 *
 * The routes exist only where approval is declared, so a deployment that sends each link straight away
 * answers the listing with a 404, and the section says so rather than showing an empty queue.
 */
export interface WaitingRegistration {
  registrationId: string;
  fields: { name: string; company?: string; role?: string; note?: string; kind?: string; reason?: string };
  deliverTo: string;
  /** The number the visitor gave, not verified: it reaches their account only once they verify it. */
  phone?: string;
  /** The assistant's account of the visit when they registered. */
  /** What the approval names: this row's fields and address, as listed. */
  revision: string;
  createdAt: string;
}

export interface RegistrationsApi {
  list: () => Promise<{ registrations: WaitingRegistration[] }>;
  approve: (registrationId: string, revision: string) => Promise<unknown>;
  /** Declines it (D4): nothing is sent, and its address is forgotten. */
  reject: (registrationId: string, revision: string) => Promise<unknown>;
}

const deployedApi: RegistrationsApi = {
  list: () => adminRequest('GET', adminUrl('user-management', '/users/guest/registrations')),
  approve: (registrationId, revision) => adminRequest('POST', adminUrl('user-management', `/users/guest/registrations/${encodeURIComponent(registrationId)}/approve`), { body: { revision } }),
  reject: (registrationId, revision) => adminRequest('POST', adminUrl('user-management', `/users/guest/registrations/${encodeURIComponent(registrationId)}/reject`), { body: { revision } }),
};

type State =
  | { kind: 'loading' }
  | { kind: 'unreadable' }
  | { kind: 'straight-through' }
  | { kind: 'ready'; registrations: WaitingRegistration[] };

/** The line each unsettled state says, by locale key. */
const STATE_LINE: Record<Exclude<State['kind'], 'ready'>, { key: string; role?: 'status' | 'alert' }> = {
  loading: { key: 'admin.guestFunnel.registrations.loading', role: 'status' },
  unreadable: { key: 'admin.guestFunnel.registrations.unreadable', role: 'alert' },
  'straight-through': { key: 'admin.guestFunnel.registrations.straightThrough' },
};
const BUTTON_CLASS = ['btn', 'btn-secondary'].join(' ');

const GuestRegistrations: React.FC<{ api?: RegistrationsApi; marked?: string | null }> = ({ api, marked = registrationFromUrl() }) => {
  const { t } = useTranslation();
  const can = useCan();
  const mayApprove = can('approve-registrations');
  const source = api ?? (adminApiConfigured() ? deployedApi : null);
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!source) return;
    try {
      const { registrations } = await source.list();
      setState({ kind: 'ready', registrations: registrations ?? [] });
    } catch (err) {
      setState(err instanceof ApiError && err.status === 404 ? { kind: 'straight-through' } : { kind: 'unreadable' });
    }
  }, [source]);

  useEffect(() => {
    if (mayApprove) void load();
  }, [mayApprove, load]);

  if (!mayApprove || !source) return null;

  // ONE DECISION AT A TIME, at the revision the row was listed with: approve it (its link is emailed), or decline it.
  const decide = async (decision: 'approve' | 'reject', registrationId: string, revision: string) => {
    setBusy(registrationId);
    setNotice(null);
    try {
      await (decision === 'approve' ? source.approve : source.reject)(registrationId, revision);
      setNotice(t(decision === 'approve' ? 'admin.guestFunnel.registrations.approved' : 'admin.guestFunnel.registrations.rejected'));
      await load();
    } catch (err) {
      const code = err instanceof ApiError ? String((err.body as { code?: string } | undefined)?.code || err.status) : 'unknown';
      setNotice(code === 'REGISTRATION_CHANGED'
        ? t('admin.guestFunnel.registrations.changed')
        : t(decision === 'approve' ? 'admin.guestFunnel.registrations.approveFailed' : 'admin.guestFunnel.registrations.rejectFailed', { code }));
      // THE LIST AS IT NOW IS: a changed record shows its current fields and address, a sent one is gone.
      await load();
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="admin-section" data-testid="guest-registrations">
      <h2>{t('admin.guestFunnel.registrations.title')}</h2>
      <p className="admin-tab-description">{t('admin.guestFunnel.registrations.help')}</p>
      {notice && <p className="admin-tab-description" role="status">{notice}</p>}
      {state.kind !== 'ready' && (
        <p className="admin-tab-description" role={STATE_LINE[state.kind].role}>{t(STATE_LINE[state.kind].key)}</p>
      )}
      {state.kind === 'ready' && (
        <p className="admin-tab-description" data-testid="registrations-waiting">
          {t('admin.guestFunnel.registrations.waiting', { count: state.registrations.length })}
        </p>
      )}
      {state.kind === 'ready' && marked && !state.registrations.some((r) => r.registrationId === marked) && (
        <p className="admin-tab-description" role="status" data-testid="registration-marked-gone">{t('admin.guestFunnel.registrations.markedGone')}</p>
      )}
      {state.kind === 'ready' && (
        <DataTable
          rowKey={(row) => String(row.registrationId)}
          focusKey={marked}
          rowClassName={(row) => (row.registrationId === marked ? 'registration-marked' : undefined)}
          columns={[
            { key: 'name', label: t('admin.guestFunnel.registrations.name') },
            { key: 'company', label: t('admin.guestFunnel.registrations.company') },
            { key: 'role', label: t('admin.guestFunnel.registrations.role') },
            { key: 'kind', label: t('admin.guestFunnel.registrations.kind') },
            { key: 'reason', label: t('admin.guestFunnel.registrations.reason') },
            { key: 'note', label: t('admin.guestFunnel.registrations.note') },
            { key: 'deliverTo', label: t('admin.guestFunnel.registrations.deliverTo') },
            { key: 'phone', label: t('admin.guestFunnel.registrations.phone') },
            { key: 'createdAt', label: t('admin.guestFunnel.registrations.registeredAt') },
            {
              key: 'registrationId',
              label: '',
              render: (v, row) => (
                <div className="admin-config-actions">
                  <button type="button" className={BUTTON_CLASS} disabled={busy !== null} aria-busy={busy === v} onClick={() => void decide('approve', String(v), String(row.revision))}>
                    {busy === v ? t('admin.guestFunnel.registrations.approving') : t('admin.guestFunnel.registrations.approve')}
                  </button>
                  <ConfirmAction testId={`registration-reject-${String(v)}`} className="btn-ghost" disabled={busy !== null}
                    label={t('admin.guestFunnel.registrations.reject')}
                    title={t('admin.guestFunnel.registrations.rejectConfirmTitle')} body={t('admin.guestFunnel.registrations.rejectConfirmBody')}
                    confirmLabel={t('admin.guestFunnel.registrations.reject')} cancelLabel={t('admin.guestFunnel.registrations.cancel')}
                    onConfirm={() => void decide('reject', String(v), String(row.revision))} />
                </div>
              ),
            },
          ]}
          data={state.registrations.map((r) => ({
            registrationId: r.registrationId,
            revision: r.revision,
            name: r.fields?.name ?? '',
            company: r.fields?.company ?? '',
            role: r.fields?.role ?? '',
            kind: r.fields?.kind ?? '',
            reason: r.fields?.reason ?? '',
            note: r.fields?.note ?? '',
            deliverTo: r.deliverTo,
            phone: r.phone ?? '',
            createdAt: r.createdAt,
          }))}
          emptyMessage={t('admin.guestFunnel.registrations.none')}
        />
      )}
    </div>
  );
};

export default GuestRegistrations;
