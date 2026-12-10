import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { discardSurfaceLink, startSurfaceSignIn } from '../services/surfaceLinkService';
import type { PendingSurfaceLink } from '../hooks/useSurfaceLink';

/**
 * THE CONFIRMATION A LINK OFFER ASKS FOR: it names the Slack account and workspace the offer was made for, and links
 * nothing itself. "Sign in with Slack" proves the person holds that account (the server links it only if Slack says so); "This
 * isn't me" discards the offer.
 */
export default function SurfaceLinkConfirm({ pending, onDone }: { pending: PendingSurfaceLink; onDone: (outcome: string) => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const account = pending.accountName || t('linkedAccounts.confirm.unnamed');
  const fail = (e: { code?: string }) => { setBusy(false); onDone(e?.code || 'generic'); };
  return (
    <div className="modal-overlay">
      <div className="modal-content" role="dialog" aria-modal="true" aria-labelledby="surface-link-title">
        <h2 id="surface-link-title">{t('linkedAccounts.confirm.title')}</h2>
        <p>{t('linkedAccounts.confirm.body', { account, team: pending.teamId })}</p>
        <div className="modal-actions">
          <button
            type="button" className="btn btn-primary" disabled={busy}
            onClick={() => { setBusy(true); startSurfaceSignIn(pending).then((url) => { window.location.assign(url); }, fail); }}
          >{t('linkedAccounts.confirm.link')}</button>
          <button
            type="button" className="btn btn-secondary" disabled={busy}
            onClick={() => { setBusy(true); discardSurfaceLink(pending).then(() => onDone('discarded'), fail); }}
          >{t('linkedAccounts.confirm.notMe')}</button>
        </div>
      </div>
    </div>
  );
}
