import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '@ae/shared';
import ConfirmAction from './ConfirmAction';
import DataTable from './DataTable';
import { useCan } from '../../capabilities';
import { adminRequest } from '../../services/sigv4Fetch';
import { adminApiConfigured, adminApiServes, adminUrl } from '../../services/adminApi';

/**
 * THE MEETING REQUESTS WAITING FOR AN ANSWER (`answer-meeting-requests`, DESIGN-MEETING-REQUESTS 3): when, how long, and what
 * for in the customer's words, with Accept and Decline (`GET /admin/meeting-requests`,
 * `POST /admin/meeting-requests/{requestId}/accept` and `/decline`); and the accepted meetings ahead, each with Cancel
 * (`/cancel`, DESIGN-MEETING-REQUESTS 4), which tells the customer and cancels the calendar event for both sides, and Move, to one
 * of the owner's free starts (`/starts`, then `/move`), which tells the customer and moves the same calendar event.
 *
 * Each answer names the `revision` the row was listed with. An accept on a time the calendar no longer shows free is refused
 * (`NO_LONGER_FREE`) and changes nothing; the section says so and reads the list again.
 */
export interface WaitingMeetingRequest {
  requestId: string;
  start: string;
  /** The start in the owner's time zone, as the scheduler words it. */
  local: string;
  length: number;
  purpose: string;
  revision: string;
  createdAt: string;
  /** The accepted meeting this request moves, where it is a move: accepting it cancels that one. */
  replaces?: string;
}

export interface MeetingRequestsApi {
  list: () => Promise<{ timeZone?: string; requests: WaitingMeetingRequest[]; accepted?: WaitingMeetingRequest[] }>;
  answer: (requestId: string, decision: 'accept' | 'decline' | 'cancel', revision: string) => Promise<unknown>;
  /** The owner's free starts for a meeting of this length, as the person's turn reads them. */
  starts: (length: number) => Promise<{ starts: Array<{ start: string; local: string }> }>;
  /** Moves an accepted meeting to a start, at the revision shown. */
  move: (requestId: string, start: string, revision: string) => Promise<unknown>;
}

const deployedApi: MeetingRequestsApi = {
  list: () => adminRequest('GET', adminUrl('admin-conversations', '/admin/meeting-requests')),
  answer: (requestId, decision, revision) => adminRequest('POST', adminUrl('admin-conversations', `/admin/meeting-requests/${encodeURIComponent(requestId)}/${decision}`), { body: { revision } }),
  starts: (length) => adminRequest('GET', adminUrl('admin-conversations', `/admin/meeting-requests/starts?length=${encodeURIComponent(String(length))}`)),
  move: (requestId, start, revision) => adminRequest('POST', adminUrl('admin-conversations', `/admin/meeting-requests/${encodeURIComponent(requestId)}/move`), { body: { revision, start } }),
};

/** Whether this deployment serves meeting requests, so the console offers the tab. */
export function meetingRequestsAvailable(): boolean {
  return adminApiServes('meeting-requests');
}

/** The request a notice named: `?request=<id>`, a request id's shape alone. */
export function meetingRequestFromUrl(search: string = typeof window === 'undefined' ? '' : window.location.search): string | null {
  const id = new URLSearchParams(search).get('request');
  return id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(id) ? id : null;
}

type State = { kind: 'loading' } | { kind: 'unreadable' } | { kind: 'ready'; timeZone?: string; requests: WaitingMeetingRequest[]; accepted: WaitingMeetingRequest[] };
const BUTTON_CLASS = ['btn', 'btn-secondary'].join(' ');
const GHOST_CLASS = ['btn', 'btn-ghost'].join(' ');

/** The line an answer that was refused says, by its code. */
const REFUSAL_KEY: Record<string, string> = {
  NO_LONGER_FREE: 'admin.meetingRequests.noLongerFree',
  REQUEST_CHANGED: 'admin.meetingRequests.changed',
  REQUEST_ANSWERED: 'admin.meetingRequests.alreadyAnswered',
  REQUEST_PAST: 'admin.meetingRequests.past',
  ANSWER_UNSENT: 'admin.meetingRequests.unsent',
  MOVE_UNRETIRED: 'admin.meetingRequests.moveUnretired',
};

const MeetingRequests: React.FC<{ api?: MeetingRequestsApi; marked?: string | null }> = ({ api, marked = meetingRequestFromUrl() }) => {
  const { t } = useTranslation();
  const can = useCan();
  const mayAnswer = can('answer-meeting-requests');
  const source = api ?? (adminApiConfigured() ? deployedApi : null);
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // THE MEETING BEING MOVED and the free starts read for it; one at a time.
  const [moving, setMoving] = useState<{ requestId: string; revision: string; starts: Array<{ start: string; local: string }> | null; chosen: string } | null>(null);

  const load = useCallback(async () => {
    if (!source) return;
    try {
      const { timeZone, requests, accepted } = await source.list();
      setState({ kind: 'ready', timeZone, requests: requests ?? [], accepted: accepted ?? [] });
    } catch {
      setState({ kind: 'unreadable' });
    }
  }, [source]);

  useEffect(() => {
    if (mayAnswer) void load();
  }, [mayAnswer, load]);

  if (!mayAnswer || !source) return null;

  const openMove = async (requestId: string, revision: string, length: number) => {
    setNotice(null);
    setMoving({ requestId, revision, starts: null, chosen: '' });
    // A LATE ANSWER FOR ANOTHER ROW is dropped: the form only ever holds the row last chosen.
    const stillThis = (m: typeof moving) => m?.requestId === requestId && m.revision === revision;
    try {
      const { starts } = await source.starts(length);
      setMoving((m) => (stillThis(m) ? { requestId, revision, starts: starts ?? [], chosen: starts?.[0]?.start ?? '' } : m));
    } catch {
      setMoving((m) => (stillThis(m) ? null : m));
      setNotice(t('admin.meetingRequests.startsUnreadable'));
    }
  };

  const decide = async (decision: 'accept' | 'decline' | 'cancel' | 'move', requestId: string, revision: string, start?: string) => {
    setBusy(requestId);
    setNotice(null);
    // THE MEETINGS AN ANSWER DECIDES: the one answered, and the meeting an accepted move replaces. A move form open on either
    // closes once it is answered, so it never offers a start for a meeting already cancelled or replaced.
    const replaced = decision === 'accept' && state.kind === 'ready' ? state.requests.find((r) => r.requestId === requestId)?.replaces : undefined;
    const decided = (m: typeof moving) => !!m && (m.requestId === requestId || (replaced !== undefined && m.requestId === replaced));
    try {
      await (start !== undefined ? source.move(requestId, start, revision) : source.answer(requestId, decision as 'accept' | 'decline' | 'cancel', revision));
      if (decision === 'move') setMoving(null);
      else setMoving((m) => (decided(m) ? null : m));
      setNotice(t(decision === 'accept' ? 'admin.meetingRequests.accepted' : decision === 'decline' ? 'admin.meetingRequests.declined'
        : decision === 'move' ? 'admin.meetingRequests.moved' : 'admin.meetingRequests.cancelled'));
    } catch (err) {
      const code = err instanceof ApiError ? String((err.body as { code?: string } | undefined)?.code || err.status) : 'unknown';
      setNotice(REFUSAL_KEY[code] ? t(REFUSAL_KEY[code]) : t('admin.meetingRequests.answerFailed', { code }));
      // A REFUSED MOVE closes its form: its revision and free starts are stale; Move on the row reads them again.
      if (decision === 'move') setMoving(null);
    } finally {
      // THE LIST AS IT NOW IS: an answered request is gone, a changed one shows as it now is.
      await load();
      setBusy(null);
    }
  };

  // A STATE LINE, worded by the locale file: loading, or the list could not be read.
  const stateLine = state.kind === 'loading' ? { role: 'status', key: 'admin.meetingRequests.loading' }
    : state.kind === 'unreadable' ? { role: 'alert', key: 'admin.meetingRequests.unreadable' }
      : null;

  return (
    <div className="admin-section" data-testid="meeting-requests">
      <h2>{t('admin.meetingRequests.title')}</h2>
      <p className="admin-tab-description">{t('admin.meetingRequests.help')}</p>
      {notice && <p className="admin-tab-description" role="status">{notice}</p>}
      {stateLine && <p className="admin-tab-description" role={stateLine.role}>{t(stateLine.key)}</p>}
      {state.kind === 'ready' && (
        <p className="admin-tab-description" data-testid="meeting-requests-waiting">
          {t('admin.meetingRequests.waiting', { count: state.requests.length, timeZone: state.timeZone ?? '' })}
        </p>
      )}
      {state.kind === 'ready' && marked && ![...state.requests, ...state.accepted].some((r) => r.requestId === marked) && (
        <p className="admin-tab-description" role="status" data-testid="meeting-request-marked-gone">{t('admin.meetingRequests.markedGone')}</p>
      )}
      {state.kind === 'ready' && (
        <DataTable
          rowKey={(row) => String(row.requestId)}
          focusKey={marked}
          rowClassName={(row) => (row.requestId === marked ? 'registration-marked' : undefined)}
          columns={[
            { key: 'local', label: t('admin.meetingRequests.when') },
            { key: 'length', label: t('admin.meetingRequests.length') },
            { key: 'purpose', label: t('admin.meetingRequests.purpose') },
            { key: 'createdAt', label: t('admin.meetingRequests.askedAt') },
            {
              key: 'requestId',
              label: '',
              render: (v, row) => (
                <div className="admin-config-actions">
                  <button type="button" className={BUTTON_CLASS} disabled={busy !== null} aria-busy={busy === v}
                    data-testid={`meeting-request-accept-${String(v)}`} onClick={() => void decide('accept', String(v), String(row.revision))}>
                    {busy === v ? t('admin.meetingRequests.accepting') : t('admin.meetingRequests.accept')}
                  </button>
                  <ConfirmAction testId={`meeting-request-decline-${String(v)}`} className="btn-ghost" disabled={busy !== null}
                    label={t('admin.meetingRequests.decline')}
                    title={t('admin.meetingRequests.declineConfirmTitle')} body={t('admin.meetingRequests.declineConfirmBody')}
                    confirmLabel={t('admin.meetingRequests.decline')} cancelLabel={t('admin.meetingRequests.cancel')}
                    onConfirm={() => void decide('decline', String(v), String(row.revision))} />
                </div>
              ),
            },
          ]}
          data={state.requests.map((r) => ({
            requestId: r.requestId,
            revision: r.revision,
            local: r.local,
            length: t('admin.meetingRequests.minutes', { count: r.length }),
            // A MOVE SAYS SO, with the time it moves, so an accept is never mistaken for a second meeting.
            purpose: r.replaces
              ? `${r.purpose} (${t('admin.meetingRequests.movesMeeting', { was: state.accepted.find((a) => a.requestId === r.replaces)?.local ?? '' })})`
              : r.purpose,
            createdAt: r.createdAt,
          }))}
          emptyMessage={t('admin.meetingRequests.none')}
        />
      )}
      {state.kind === 'ready' && (
        <>
          <h3>{t('admin.meetingRequests.acceptedTitle')}</h3>
          <DataTable
            rowKey={(row) => String(row.requestId)}
            focusKey={marked}
            rowClassName={(row) => (row.requestId === marked ? 'registration-marked' : undefined)}
            columns={[
              { key: 'local', label: t('admin.meetingRequests.when') },
              { key: 'length', label: t('admin.meetingRequests.length') },
              { key: 'purpose', label: t('admin.meetingRequests.purpose') },
              {
                key: 'requestId',
                label: '',
                render: (v, row) => (
                  <>
                    <button type="button" className={BUTTON_CLASS} data-testid={`meeting-request-move-${String(v)}`} disabled={busy !== null}
                      onClick={() => void openMove(String(v), String(row.revision), Number(row.minutes))}>
                      {t('admin.meetingRequests.move')}
                    </button>
                    <ConfirmAction testId={`meeting-request-cancel-${String(v)}`} className="btn-ghost" disabled={busy !== null}
                      label={t('admin.meetingRequests.cancelMeeting')}
                      title={t('admin.meetingRequests.cancelConfirmTitle')} body={t('admin.meetingRequests.cancelConfirmBody')}
                      confirmLabel={t('admin.meetingRequests.cancelMeeting')} cancelLabel={t('admin.meetingRequests.keep')}
                      onConfirm={() => void decide('cancel', String(v), String(row.revision))} />
                  </>
                ),
              },
            ]}
            data={state.accepted.map((r) => ({
              requestId: r.requestId,
              revision: r.revision,
              minutes: r.length,
              local: r.local,
              length: t('admin.meetingRequests.minutes', { count: r.length }),
              purpose: r.purpose,
            }))}
            emptyMessage={t('admin.meetingRequests.acceptedNone')}
          />
          {moving && (
            <div className="admin-tab-description" data-testid="meeting-request-move-form" style={{ display: 'flex', gap: '0.5rem', alignItems: 'center', flexWrap: 'wrap' }}>
              {moving.starts === null && <p role="status">{t('admin.meetingRequests.loadingStarts')}</p>}
              {moving.starts !== null && moving.starts.length === 0 && <p role="status">{t('admin.meetingRequests.noStarts')}</p>}
              {moving.starts !== null && moving.starts.length > 0 && (
                <label style={{ display: 'flex', gap: '0.5rem', alignItems: 'center' }}>
                  {t('admin.meetingRequests.newTime')}
                  <select data-testid="meeting-request-move-start" value={moving.chosen} onChange={(e) => setMoving({ ...moving, chosen: e.target.value })}>
                    {moving.starts.map((s) => <option key={s.start} value={s.start}>{s.local}</option>)}
                  </select>
                </label>
              )}
              <button type="button" className={BUTTON_CLASS} data-testid="meeting-request-move-confirm" disabled={busy !== null || !moving.chosen}
                onClick={() => void decide('move', moving.requestId, moving.revision, moving.chosen)}>
                {t('admin.meetingRequests.moveConfirm')}
              </button>
              <button type="button" className={GHOST_CLASS} onClick={() => setMoving(null)}>{t('admin.meetingRequests.keep')}</button>
            </div>
          )}
        </>
      )}
    </div>
  );
};

export default MeetingRequests;
