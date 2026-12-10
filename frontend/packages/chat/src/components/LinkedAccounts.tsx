import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchLinks, startLink, unlinkAccount, VendorLinkError, type LinkableConnector } from '../services/vendorLinkService';

/**
 * THE LINKED ACCOUNTS SECTION OF ACCOUNT SETTINGS (P-13): each vendor account this person may link (a connector that
 * declares `link`), whether they have, and the one control that links or unlinks it, on their own session.
 *
 * Linking sends the browser to the vendor, which returns it to the link page; the app completes the link there and opens
 * this section with the outcome (`outcome`). The vendor account's id is never shown or sent: the vendor names it.
 * A deployment where no connector declares `link` lists none, and the section is not shown. A read that fails is said.
 */
interface Props {
  /** What completing a link the vendor returned from came to: `linked`, or a refusal's code. */
  outcome?: string | null;
  /** Injected for tests. */
  deps?: { load?: typeof fetchLinks; start?: typeof startLink; unlink?: typeof unlinkAccount; go?: (url: string) => void };
}

const LinkedAccounts: React.FC<Props> = ({ outcome, deps }) => {
  const { t } = useTranslation();
  const load = deps?.load ?? fetchLinks;
  const start = deps?.start ?? startLink;
  const unlink = deps?.unlink ?? unlinkAccount;
  const go = deps?.go ?? ((url: string) => window.location.assign(url));
  const [links, setLinks] = useState<LinkableConnector[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const say = useCallback((err: unknown) => {
    const code = err instanceof VendorLinkError ? err.code : '';
    setError(t(`linkedAccounts.error.${code}`, { defaultValue: t('linkedAccounts.error.generic') }));
  }, [t]);

  useEffect(() => {
    setError(null);
    load().then(setLinks, say);
  }, [load, say]);

  useEffect(() => {
    if (!outcome) return;
    if (outcome === 'linked') setNotice(t('linkedAccounts.linked'));
    else setError(t(`linkedAccounts.error.${outcome}`, { defaultValue: t('linkedAccounts.error.generic') }));
  }, [outcome, t]);

  if (!error && links !== null && links.length === 0) return null;

  const vendorName = (c: LinkableConnector) => t(`linkedAccounts.vendor.${c.vendor}`, { defaultValue: c.connectorId });

  const link = async (c: LinkableConnector) => {
    setBusy(c.connectorId);
    setError(null);
    setNotice(null);
    try {
      go(await (c.kind ? start(c.connectorId, { kind: c.kind }) : start(c.connectorId)));
    } catch (err) {
      say(err);
      setBusy(null);
    }
  };

  const remove = async (c: LinkableConnector) => {
    setBusy(c.connectorId);
    setError(null);
    setNotice(null);
    try {
      await (c.kind ? unlink(c.connectorId, c.kind) : unlink(c.connectorId));
      setLinks((await load()));
      setNotice(t('linkedAccounts.unlinked', { vendor: vendorName(c) }));
    } catch (err) {
      say(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="settings-section" aria-labelledby="settings-linked-title" id="settings-linked-accounts">
      <h3 id="settings-linked-title" className="settings-section-title">{t('linkedAccounts.title')}</h3>
      <p className="settings-section-intro">{t('linkedAccounts.intro')}</p>
      {links === null && !error && <p role="status" className="settings-muted">{t('linkedAccounts.loading')}</p>}
      {error && <div className="alert alert-error" role="alert">{error}</div>}
      {notice && <div className="alert alert-success" role="status">{notice}</div>}
      {links && links.length > 0 && (
        <ul className="settings-list">
          {links.map((c) => (
            <li key={c.connectorId} className="settings-row">
              <span className="settings-row-label">{vendorName(c)}</span>
              <span className={`settings-row-state ${c.linked ? 'is-on' : 'is-off'}`}>
                {t(c.linked ? 'linkedAccounts.isLinked' : 'linkedAccounts.notLinked')}
              </span>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy !== null}
                aria-label={t(c.linked ? 'linkedAccounts.unlinkLabel' : 'linkedAccounts.linkLabel', { vendor: vendorName(c) })}
                onClick={() => (c.linked ? remove(c) : link(c))}
              >
                {t(c.linked ? 'linkedAccounts.unlink' : 'linkedAccounts.link')}
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
};

export default LinkedAccounts;
