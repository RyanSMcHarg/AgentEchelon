import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversations } from '../providers/ConversationProvider.chime';
import { useAwsClient } from '../providers/AwsClientProvider';
import { chimeService } from '../services/chimeService';
import { removeConversationMember } from '../services/conversationManagementService';
import type { ChannelMember } from '@ae/shared';
import { personApiServes, personIdFromArn } from '@ae/shared';
import {
  type ChannelBattleConfig,
  getBattleConfig,
  enableBattle,
  disableBattle,
} from '../services/channelBattleService';
import type { Experiment } from '@ae/shared';
import './ChannelMembersPanel.css';
import CallHostControls from './CallHostControls';

interface ChannelMembersPanelProps {
  isOpen: boolean;
  onClose: () => void;
  /**
   * Called whenever this panel changes the channel's battle config (enable/disable).
   *
   * The panel and `ConversationInterface` each hold their OWN copy of the config: the panel needs it
   * for the toggle, the interface needs it for the battle BRIEFING banner. Without this callback the
   * interface's copy is fetched once when the conversation opens and never again, so a moderator who
   * turned Battle Mode on saw no briefing - no decision line, no prompt chips - until they switched
   * conversations or reloaded. That is the moment the briefing exists to serve.
   */
  onBattleConfigChange?: (config: ChannelBattleConfig | null) => void;
}

type Role = 'moderator' | 'bot' | 'member';

interface DecoratedMember extends ChannelMember {
  role: Role;
  isSelf: boolean;
}

function initialsFrom(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return '?';
  const parts = trimmed.split(/[\s@.]+/).filter(Boolean);
  if (parts.length === 0) return trimmed[0]!.toUpperCase();
  const first = parts[0]![0] ?? '';
  const second = parts.length > 1 ? parts[1]![0] ?? '' : '';
  return (first + second).toUpperCase() || '?';
}

const ChannelMembersPanel: React.FC<ChannelMembersPanelProps> = ({ isOpen, onClose, onBattleConfigChange }) => {
  const { t } = useTranslation();
  const { activeConversation, channelMembers, sendMessage } = useConversations();
  const [callingArn, setCallingArn] = useState<string | null>(null);
  // A CALL IS ASKED FOR BY THE PERSON'S OWN MESSAGE (SPEC-TELEPHONY FR1, FR9): it mentions the one member and carries the call
  // directive, and the notification bridge places the call after its own checks. Shown only where the type relays `call`.
  const callsHere = !!activeConversation && !activeConversation.archived && !!activeConversation.relays?.includes('call');
  const handleCall = async (member: DecoratedMember) => {
    const id = personIdFromArn(member.userArn);
    if (!activeConversation || !id || id.includes('/')) return;
    const name = (member.name || id).replace(/[<>|\n]/g, ' ').trim() || id;
    setCallingArn(member.userArn);
    try {
      await sendMessage(
        t('membersPanel.call.message', { mention: `@<${name}|${id}>`, interpolation: { escapeValue: false } }),
        undefined,
        { notifyCall: true },
        { id: activeConversation.id, conversationArn: activeConversation.conversationArn },
      );
    } finally {
      setCallingArn(null);
    }
  };
  // Canonical caller ARN: AwsClientProvider exposes the reactive
  // chimeService userArn: the person's AppInstanceUser ARN, as the credential exchange returned it.
  // Read from here rather than useAuth().user so every chat surface compares against the one value
  // the messaging client acts as.
  const { userArn: currentUserArn } = useAwsClient();
  const [removingArn, setRemovingArn] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // Moderator status is read from Chime's LIVE moderator list (the source of truth),
  // never inferred from createdBy: an admin-added co-moderator, or a creator who was
  // demoted, must be reflected accurately. Fetched when the panel opens for a channel.
  const [moderators, setModerators] = useState<Set<string>>(new Set());
  useEffect(() => {
    const arn = activeConversation?.conversationArn;
    if (!isOpen || !arn) return;
    let cancelled = false;
    void chimeService.listModerators(arn).then((mods) => {
      if (!cancelled) setModerators(mods);
    });
    return () => { cancelled = true; };
  }, [isOpen, activeConversation?.conversationArn]);
  const isCurrentUserModerator = !!currentUserArn && moderators.has(currentUserArn);

  // /battle (SPEC-BATTLE.md): only premium channels with a
  // moderator caller can toggle Battle Mode. The section is hidden for
  // everyone else; the API enforces the same gates server-side.
  // Loading is gated on the moderator check ALONE, because eligibility is a field on the config we are
  // about to fetch - pre-gating the fetch on a hardcoded premium check is what made `battleEligible`
  // unobservable to this panel. Rendering is gated on the fetched capability below.
  // Battle exists only where the person API serves it (`VITE_PERSON_API_CAPABILITIES` names `battle`).
  const canLoadBattleConfig = isCurrentUserModerator && personApiServes('battle');

  const [battleConfig, setBattleConfig] = useState<ChannelBattleConfig | null>(null);
  // The single battle-enabled experiment for this classification, when we can
  // list it (admins only). Used ONLY to show its name read-only; enable no
  // longer needs an id (the backend auto-resolves the one battle per classification).
  const [battleExperiments, setBattleExperiments] = useState<Experiment[]>([]);
  const [battleBusy, setBattleBusy] = useState(false);
  const [battleError, setBattleError] = useState<string | null>(null);
  // The resolved battle experiment for display, if listing surfaced one.
  const resolvedBattleExperiment = battleExperiments[0] ?? null;

  // The section renders only for a moderator in a conversation whose PROFILE is battle-eligible. Until
  // the config lands `battleConfig` is null and the section stays hidden, which is the same thing the
  // old premium check did for a non-premium channel.
  const showBattleSection = canLoadBattleConfig && battleConfig?.battleEligible === true;

  useEffect(() => {
    if (!canLoadBattleConfig || !activeConversation) {
      setBattleConfig(null);
      setBattleExperiments([]);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        // The experiments API is an admin-console capability, signed with admin credentials the chat app
        // never holds, so the panel reads only the conversation's battle config. The experiment itself is
        // named and managed in the console.
        const config = await getBattleConfig(activeConversation.conversationArn).catch(() => null);
        const experiments: Experiment[] = [];
        if (cancelled) return;
        setBattleConfig(config);
        // Filter to battle-eligible (battleEnabled + active). The server
        // re-checks; this filter just narrows the picker.
        const eligible = experiments.filter(
          (e) => (e as Experiment & { battleEnabled?: boolean }).battleEnabled === true
            && e.status === 'active',
        );
        setBattleExperiments(eligible);
      } catch {
        // Non-fatal; section just shows the off state with no experiments
      }
    })();
    return () => {
      cancelled = true;
    };
    // Depends on the LOAD gate, not the render gate: the render gate flips once this effect sets the
    // config, and depending on it would refetch for no reason.
  }, [activeConversation, canLoadBattleConfig]);

  const handleEnableBattle = async () => {
    if (!activeConversation) return;
    setBattleBusy(true);
    setBattleError(null);
    try {
      // No experiment id: the backend auto-resolves the single active
      // battle-enabled experiment for this channel's classification.
      await enableBattle(activeConversation.conversationArn);
      const refreshed = await getBattleConfig(activeConversation.conversationArn);
      setBattleConfig(refreshed);
      // Tell the conversation view too: its copy is fetched once per conversation, so without this the
      // briefing banner stays hidden for the moderator who just turned battle on.
      onBattleConfigChange?.(refreshed);
    } catch (err) {
      setBattleError(err instanceof Error ? err.message : String(err));
    } finally {
      setBattleBusy(false);
    }
  };

  const handleDisableBattle = async () => {
    if (!activeConversation) return;
    if (!window.confirm(t('membersPanel.battle.confirmDisable', { defaultValue: 'Turn off Battle Mode and remove the alternative assistant?' }))) {
      return;
    }
    setBattleBusy(true);
    setBattleError(null);
    try {
      await disableBattle(activeConversation.conversationArn);
      // ELIGIBILITY IS PRESERVED, not re-derived. `showBattleSection` gates on
      // `battleConfig?.battleEligible === true`, so dropping the flag here made the whole Battle Mode
      // section vanish the instant a moderator turned it off - and with the control gone there was no
      // way back short of a full reload. Eligibility is a property of the channel, not of whether the
      // feature is currently switched on, so turning it off cannot change it.
      const off = { ...battleConfig, channelArn: activeConversation.conversationArn, enabled: false };
      setBattleConfig(off);
      // Symmetric: turning battle OFF must retract the briefing, not leave a stale banner behind.
      onBattleConfigChange?.(off);
    } catch (err) {
      setBattleError(err instanceof Error ? err.message : String(err));
    } finally {
      setBattleBusy(false);
    }
  };

  const decorated: DecoratedMember[] = useMemo(() => {
    return channelMembers
      .map<DecoratedMember>((m) => {
        let role: Role;
        if (m.isBot) role = 'bot';
        else if (moderators.has(m.userArn)) role = 'moderator';
        else role = 'member';
        return { ...m, role, isSelf: m.userArn === currentUserArn };
      })
      .sort((a, b) => {
        // Bot last, moderator first, then alphabetical
        if (a.role === 'bot' && b.role !== 'bot') return 1;
        if (b.role === 'bot' && a.role !== 'bot') return -1;
        if (a.role === 'moderator' && b.role !== 'moderator') return -1;
        if (b.role === 'moderator' && a.role !== 'moderator') return 1;
        return a.name.localeCompare(b.name);
      });
  }, [channelMembers, moderators, currentUserArn]);

  const handleRemove = async (member: DecoratedMember) => {
    if (!activeConversation) return;
    if (member.isBot || member.isSelf) return;
    if (!isCurrentUserModerator) {
      setErrorMessage(t('membersPanel.remove.moderatorOnly'));
      return;
    }

    const confirmed = window.confirm(t('membersPanel.remove.confirm', { name: member.name }));
    if (!confirmed) return;

    setRemovingArn(member.userArn);
    setErrorMessage(null);

    try {
      // Server-side path (SPEC-CONVERSATION-ARCHIVE): a chat-plane removeMember is
      // pinned to the caller's own ARN and would be denied for removing others, so
      // this goes through the moderator-gated backend Lambda (which also refuses the
      // assistant, matching the UI guard above).
      await removeConversationMember(activeConversation.conversationArn, member.userArn);
      // The WebSocket DELETE_CHANNEL_MEMBERSHIP event will refresh channelMembers
      // automatically via MessagingProvider. As a fallback we also optimistically
      // clear below on success.
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setErrorMessage(t('membersPanel.remove.error', { name: member.name, error: message }));
    } finally {
      setRemovingArn(null);
    }
  };

  if (!isOpen || !activeConversation) return null;

  return (
    <aside
      className="channel-members-panel"
      role="complementary"
      aria-label={t('membersPanel.title')}
    >
      <div className="channel-members-panel-header">
        <h3 className="channel-members-panel-title">{t('membersPanel.title')}</h3>
        <span className="channel-members-panel-count">
          {t('membersPanel.memberCount', { count: decorated.length })}
        </span>
        <button
          type="button"
          className="channel-members-panel-close"
          onClick={onClose}
          title={t('membersPanel.toggleClose')}
          aria-label={t('membersPanel.toggleClose')}
        >
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="18" height="18">
            <path fillRule="evenodd" d="M4.293 4.293a1 1 0 011.414 0L10 8.586l4.293-4.293a1 1 0 111.414 1.414L11.414 10l4.293 4.293a1 1 0 01-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 01-1.414-1.414L8.586 10 4.293 5.707a1 1 0 010-1.414z" clipRule="evenodd" />
          </svg>
        </button>
      </div>

      {errorMessage && (
        <div className="channel-members-panel-error" role="alert">
          {errorMessage}
        </div>
      )}

      {showBattleSection && (
        <section className="channel-members-panel-battle" aria-label="Battle Mode">
          <div className="channel-members-panel-battle-header">
            <h4 className="channel-members-panel-battle-title">Battle Mode</h4>
            <span
              className={`status-badge${battleConfig?.enabled ? ' status-badge--live' : ''}`}
            >
              {battleConfig?.enabled ? 'Active' : 'Off'}
            </span>
          </div>
          <p className="channel-members-panel-battle-help">
            {battleConfig?.enabled
              ? 'A second assistant has joined. Type /battle <prompt> to compare both.'
              : 'Add an alternative assistant and compare both with /battle.'}
          </p>
          {battleError && (
            <div className="channel-members-panel-battle-error" role="alert">
              {battleError}
            </div>
          )}
          {battleConfig?.enabled ? (
            <button
              type="button"
              className="channel-members-panel-battle-btn channel-members-panel-battle-btn--disable"
              onClick={handleDisableBattle}
              disabled={battleBusy}
            >
              {battleBusy ? 'Working…' : 'Turn off Battle Mode'}
            </button>
          ) : (
            <div className="channel-members-panel-battle-controls">
              {resolvedBattleExperiment && (
                <p className="channel-members-panel-battle-experiment">
                  Experiment:{' '}
                  <strong>
                    {resolvedBattleExperiment.description || resolvedBattleExperiment.experimentId}
                  </strong>
                </p>
              )}
              <button
                type="button"
                className="channel-members-panel-battle-btn channel-members-panel-battle-btn--enable"
                onClick={handleEnableBattle}
                disabled={battleBusy}
              >
                {battleBusy ? 'Working…' : 'Turn on Battle Mode'}
              </button>
            </div>
          )}
        </section>
      )}

      {/* THE CALL VIEW'S HOST CONTROLS: offered to a moderator where the type relays calls; the server decides who hosts. */}
      {callsHere && isCurrentUserModerator && activeConversation?.conversationArn && (
        <CallHostControls
          conversationArn={activeConversation.conversationArn}
          nameOf={(arn) => decorated.find((m) => m.userArn === arn)?.name ?? personIdFromArn(arn) ?? ''}
        />
      )}

      {decorated.length === 0 ? (
        <p className="channel-members-panel-empty">{t('membersPanel.empty')}</p>
      ) : (
        <ul className="channel-members-panel-list">
          {decorated.map((member) => {
            const canRemove =
              isCurrentUserModerator && !member.isBot && !member.isSelf;
            return (
              <li
                key={member.userArn}
                className={`channel-members-panel-item${member.isSelf ? ' is-self' : ''}`}
                data-role={member.role}
              >
                <div className="channel-members-panel-avatar" aria-hidden="true">
                  {member.isBot ? (
                    <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" width="16" height="16">
                      <path d="M10 2a2 2 0 012 2v1h2a3 3 0 013 3v6a3 3 0 01-3 3H6a3 3 0 01-3-3V8a3 3 0 013-3h2V4a2 2 0 012-2zm-2 9a1 1 0 100-2 1 1 0 000 2zm4 0a1 1 0 100-2 1 1 0 000 2z" />
                    </svg>
                  ) : (
                    initialsFrom(member.name)
                  )}
                </div>
                <div className="channel-members-panel-info">
                  <div className="channel-members-panel-name">
                    {member.name}
                    {member.isSelf && (
                      <span className="channel-members-panel-you">
                        {' '}{t('membersPanel.youSuffix')}
                      </span>
                    )}
                  </div>
                  <div className="channel-members-panel-role">
                    {t(`membersPanel.role.${member.role}`)}
                  </div>
                </div>
                {callsHere && !member.isBot && !member.isSelf && member.userArn.includes('/user/') && (
                  <button
                    type="button"
                    className="channel-members-panel-call"
                    onClick={() => void handleCall(member)}
                    disabled={callingArn === member.userArn}
                    title={t('membersPanel.call.help')}
                    aria-label={t('membersPanel.call.label', { name: member.name })}
                  >
                    {t('membersPanel.call.button')}
                  </button>
                )}
                {canRemove && (
                  <button
                    type="button"
                    className="channel-members-panel-remove"
                    onClick={() => handleRemove(member)}
                    disabled={removingArn === member.userArn}
                    title={t('membersPanel.remove.button')}
                  >
                    {t('membersPanel.remove.button')}
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </aside>
  );
};

export default ChannelMembersPanel;
