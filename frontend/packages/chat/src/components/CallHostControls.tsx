/**
 * THE CALL VIEW'S HOST CONTROLS (SPEC-TELEPHONY FR21): a host of the conversation lists its phone participants and mutes or
 * unmutes one; each toggle opens on the mute the connector holds for that leg now. Shown to a moderator where the conversation's type relays `call`; the server decides who is a host (a moderator
 * who is one of the deployment's own people, never a customer) and refuses anyone else, and the refusal is said here.
 */
import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { listCallLegs, muteCallLeg, type LiveCallLeg } from '../services/conversationManagementService';

export interface CallHostControlsProps {
  conversationArn: string;
  /** The name each member is shown under, by AppInstanceUser ARN. */
  nameOf(memberArn: string): string;
}

export const CallHostControls: React.FC<CallHostControlsProps> = ({ conversationArn, nameOf }) => {
  const { t } = useTranslation();
  const [legs, setLegs] = useState<LiveCallLeg[] | null>(null);
  const [muted, setMuted] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refusal = (err: unknown) => {
    const code = (err as Error)?.message ?? '';
    setError(code === 'NOT_A_HOST' || code === 'A_CUSTOMER_HOSTS_NOTHING' ? t('membersPanel.callHost.refused') : t('membersPanel.callHost.failed'));
  };

  const load = async () => {
    setError(null);
    try {
      const listed = await listCallLegs(conversationArn);
      // THE TOGGLES OPEN ON THE CALL AS IT IS: each leg's mute as the connector holds it now, read with the listing.
      setMuted(Object.fromEntries(listed.map((leg) => [leg.callSid, leg.muted === true])));
      setLegs(listed);
    } catch (err) {
      refusal(err);
    }
  };

  const toggle = async (leg: LiveCallLeg) => {
    const next = !muted[leg.callSid];
    setBusy(leg.callSid);
    setError(null);
    try {
      await muteCallLeg(conversationArn, leg.callSid, next);
      setMuted((m) => ({ ...m, [leg.callSid]: next }));
    } catch (err) {
      refusal(err);
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="channel-members-panel-call-host" aria-label={t('membersPanel.callHost.title')}>
      <h3>{t('membersPanel.callHost.title')}</h3>
      <button type="button" onClick={() => void load()} title={t('membersPanel.callHost.help')}>
        {t('membersPanel.callHost.load')}
      </button>
      {error && <p role="alert">{error}</p>}
      {legs && legs.length === 0 && <p>{t('membersPanel.callHost.none')}</p>}
      {legs && legs.length > 0 && (
        <ul>
          {legs.map((leg) => {
            const name = nameOf(leg.member);
            const isMuted = !!muted[leg.callSid];
            return (
              <li key={leg.callSid}>
                <span>{name}</span>
                <button
                  type="button"
                  disabled={busy === leg.callSid}
                  aria-label={t(isMuted ? 'membersPanel.callHost.unmuteLabel' : 'membersPanel.callHost.muteLabel', { name })}
                  onClick={() => void toggle(leg)}
                >
                  {t(isMuted ? 'membersPanel.callHost.unmute' : 'membersPanel.callHost.mute')}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
};

export default CallHostControls;
