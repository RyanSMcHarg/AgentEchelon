import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  fetchNoticePreferences, setNoticeMuted, setSmsConsent, setCallConsent, NoticePreferencesError, type NoticePreferencesView,
} from '../services/noticePreferencesService';

/**
 * THE EMAIL SECTION OF ACCOUNT SETTINGS (B9, M-7).
 *
 * Two groups, because they are two different things to a reader: OPTIONAL emails, each with its state said
 * in words and a switch, and REQUIRED emails (an invitation, a claim, a reply receipt), listed with why they
 * cannot be turned off. The bulk action opts out of, or back in to, the optional ones. It lives in Account
 * settings rather than the header: a preference is not navigation.
 *
 * A read that fails is said, never shown as nothing muted: a person who opted out must not see it on.
 */
interface Props {
  /** Injected for tests. */
  deps?: { load?: typeof fetchNoticePreferences; set?: typeof setNoticeMuted; setSms?: typeof setSmsConsent; setCalls?: typeof setCallConsent };
}

const EmailPreferences: React.FC<Props> = ({ deps }) => {
  const { t } = useTranslation();
  const load = deps?.load ?? fetchNoticePreferences;
  const set = deps?.set ?? setNoticeMuted;
  const setSms = deps?.setSms ?? setSmsConsent;
  const setCalls = deps?.setCalls ?? setCallConsent;
  const [view, setView] = useState<NoticePreferencesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const say = useCallback((err: unknown) => {
    const code = err instanceof NoticePreferencesError ? err.code : '';
    setError(t(`emailPreferences.error.${code}`, { defaultValue: t('emailPreferences.error.generic') }));
  }, [t]);

  useEffect(() => {
    setError(null);
    setSaved(false);
    setView(null);
    load().then(setView, say);
  }, [load, say]);

  const change = async (kind: string, muted: boolean) => {
    setSaving(kind);
    setError(null);
    setSaved(false);
    try {
      setView(await set(kind, muted));
      setSaved(true);
    } catch (err) {
      say(err);
    } finally {
      setSaving(null);
    }
  };

  // TEXTS: the person's own consent at the number their account holds, given or withdrawn here. The number is never shown.
  const changeSms = async (consent: boolean, route: 'sms' | 'calls' = 'sms') => {
    setSaving(route);
    setError(null);
    setSaved(false);
    try {
      setView(await (route === 'sms' ? setSms : setCalls)(consent));
      setSaved(true);
    } catch (err) {
      const code = err instanceof NoticePreferencesError ? err.code : '';
      setError(t(`smsPreferences.error.${code}`, { defaultValue: t('emailPreferences.error.generic') }));
    } finally {
      setSaving(null);
    }
  };

  const kindLabel = (kind: string) => t(`emailPreferences.kind.${kind}`, { defaultValue: kind });
  const optional = view?.kinds.filter((k) => !k.transactional) ?? [];
  const required = view?.kinds.filter((k) => k.transactional) ?? [];

  return (
    <section className="settings-section" aria-labelledby="settings-email-title" id="settings-email">
      <h3 id="settings-email-title" className="settings-section-title">{t('emailPreferences.title')}</h3>
      <p className="settings-section-intro">{t('emailPreferences.intro')}</p>
      {!view && !error && <p role="status" className="settings-muted">{t('emailPreferences.loading')}</p>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {saved && <div className="alert alert-success" role="status">{t('emailPreferences.saved')}</div>}

      {view && optional.length > 0 && (
        <>
          <h4 className="settings-group-title">{t('emailPreferences.optionalTitle')}</h4>
          <ul className="settings-list">
            {optional.map((k) => {
              const on = !k.muted;
              return (
                <li key={k.kind} className="settings-row">
                  <span className="settings-row-label">{kindLabel(k.kind)}</span>
                  <span className={`settings-row-state ${on ? 'is-on' : 'is-off'}`}>
                    {t(on ? 'emailPreferences.sending' : 'emailPreferences.optedOut')}
                  </span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={kindLabel(k.kind)}
                    className="settings-switch"
                    disabled={saving !== null}
                    onClick={() => change(k.kind, on)}
                  >
                    <span className="settings-switch-knob" aria-hidden="true" />
                  </button>
                </li>
              );
            })}
          </ul>
          <button
            type="button"
            className="btn btn-secondary settings-bulk"
            disabled={saving !== null}
            onClick={() => change('*', !view.allMuted)}
          >
            {view.allMuted ? t('emailPreferences.optInAll') : t('emailPreferences.optOutAll')}
          </button>
        </>
      )}

      {view?.sms && (
        <>
          <h4 className="settings-group-title">{t('smsPreferences.title')}</h4>
          {view.sms.available ? (
            <ul className="settings-list">
              <li className="settings-row">
                <span className="settings-row-label">{t('smsPreferences.consent')}</span>
                <span className={`settings-row-state ${view.sms.consented ? 'is-on' : 'is-off'}`}>
                  {t(view.sms.consented ? 'smsPreferences.on' : 'smsPreferences.off')}
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={view.sms.consented}
                  aria-label={t('smsPreferences.consent')}
                  className="settings-switch"
                  disabled={saving !== null}
                  onClick={() => changeSms(!view.sms!.consented)}
                >
                  <span className="settings-switch-knob" aria-hidden="true" />
                </button>
              </li>
            </ul>
          ) : (
            <p className="settings-muted">{t('smsPreferences.noNumber')}</p>
          )}
        </>
      )}

      {/* CALLS: the person's own consent to be called from a conversation at the same number, apart from texts. */}
      {view?.calls?.available && (
        <>
          <h4 className="settings-group-title">{t('smsPreferences.callsTitle')}</h4>
          <ul className="settings-list">
            <li className="settings-row">
              <span className="settings-row-label">{t('smsPreferences.callConsent')}</span>
              <span className={`settings-row-state ${view.calls.consented ? 'is-on' : 'is-off'}`}>
                {t(view.calls.consented ? 'smsPreferences.callsOn' : 'smsPreferences.callsOff')}
              </span>
              <button
                type="button"
                role="switch"
                aria-checked={view.calls.consented}
                aria-label={t('smsPreferences.callConsent')}
                className="settings-switch"
                disabled={saving !== null}
                onClick={() => changeSms(!view.calls!.consented, 'calls')}
              >
                <span className="settings-switch-knob" aria-hidden="true" />
              </button>
            </li>
          </ul>
        </>
      )}

      {view && required.length > 0 && (
        <>
          <h4 className="settings-group-title">{t('emailPreferences.requiredTitle')}</h4>
          <p className="settings-muted">{t('emailPreferences.requiredNote')}</p>
          <ul className="settings-list">
            {required.map((k) => (
              <li key={k.kind} className="settings-row">
                <span className="settings-row-label">{kindLabel(k.kind)}</span>
                <span className="settings-row-state is-fixed">{t('emailPreferences.alwaysSent')}</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
};

export default EmailPreferences;
