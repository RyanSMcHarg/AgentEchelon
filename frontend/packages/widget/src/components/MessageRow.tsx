/**
 * ONE MESSAGE: the sender's own name, the time, the body in Markdown, and what the platform asked to draw beside it.
 *
 * Every assistant is labeled by its own `Sender.Name`, a person by "You" or their name. The address and mention tokens
 * the composer writes (`@<Sam|id>`, `.<Sam|id>`) display as the member's current roster name, looked up by the id the
 * token carries, and as the name the token was written with where the roster has none. An assistant's message still being written shows its
 * interim text with animated dots, and the answer that UPDATEs it replaces both in place.
 *
 * The action bar is a row of real buttons: it appears on hover and on keyboard focus, and stays in the tab order.
 */
import { memo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { botMessageLabel } from '@ae/shared/utils/senderLabel.ts';
import type { ApprovalAction } from '@ae/shared/utils/messageParser.ts';
import type { MemberNameResolver } from '@ae/shared/utils/addressTokens.ts';
import { renderMarkdown } from '../messaging/markdown';
import { readableContent, type WidgetMessage } from '../messaging/messageFormat';
import type { ApprovalOutcome } from '../session/approval';
import type { RegistrationState } from '../session/useRegistration';
import { ContactForm } from './ContactForm';
import { ApprovalControl } from './ApprovalControl';
import { TaskCardControl } from './TaskCardControl';
import type { TaskCardOnMessage } from '@ae/shared/services/taskCard.ts';
import { AttachmentChip } from './AttachmentChip';
import { TypingDots } from './TypingIndicator';

export type FeedbackValue = 'up' | 'down';

/** What a message can do. Each is absent where the session has no way to do it. */
export interface MessageHandlers {
  onRetry?: (m: WidgetMessage) => void;
  /** Answers whether the vote was recorded. */
  onFeedback?: (m: WidgetMessage, value: FeedbackValue) => Promise<boolean>;
  onEdit?: (m: WidgetMessage, content: string) => Promise<boolean>;
  onDelete?: (m: WidgetMessage) => Promise<boolean>;
  onApprove?: (a: ApprovalAction) => Promise<ApprovalOutcome>;
  /** Take one choice on a task card, as the signed-in person. Rejects with the server's `TaskCardError`. */
  onTaskChoice?: (card: TaskCardOnMessage, choice: string) => Promise<unknown>;
  /** Open a started meeting, by its own conversation's id, where the session holds meetings. */
  onJoinMeeting?: (conversationId: string) => void;
  attachmentLink?: (fileKey: string) => Promise<string>;
  /** The visit's registration, when this session can register. */
  registration?: RegistrationState;
}

function SenderLabel({ m }: { m: WidgetMessage }) {
  const { t } = useTranslation();
  if (m.mine) return <>{t('widget.you')}</>;
  if (m.isBot) return <>{botMessageLabel({ senderName: m.sender.name, fallback: t('widget.assistant') })}</>;
  return <>{m.sender.name || t('widget.someone')}</>;
}

export const MessageRow = memo(function MessageRow({ message: m, showHeader, handlers = {}, resolveName }: {
  message: WidgetMessage;
  showHeader: boolean;
  handlers?: MessageHandlers;
  /** The conversation's roster names by member id (`memberNameResolver`), so a mention shows the member's current name. */
  resolveName?: MemberNameResolver;
}) {
  const { t, i18n } = useTranslation();
  const [vote, setVote] = useState<FeedbackValue | null>(m.feedback ?? null);
  const [voteUnrecorded, setVoteUnrecorded] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(m.content);
  const [actionFailed, setActionFailed] = useState<'edit' | 'delete' | null>(null);
  const time = m.timestamp.toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
  const shown = readableContent(m.content, m.isBot, resolveName);
  const canVote = m.isBot && !m.inFlight && !m.contactForm && !m.approval && !m.taskCard && !!handlers.onFeedback;
  const canChange = m.mine && m.status === 'sent' && !editing;

  const castVote = async (value: FeedbackValue) => {
    if (vote || !handlers.onFeedback) return;
    setVote(value);
    const recorded = await handlers.onFeedback(m, value);
    if (!recorded) {
      setVote(null);
      setVoteUnrecorded(true);
    }
  };

  const saveEdit = async () => {
    setActionFailed(null);
    if (await handlers.onEdit?.(m, draft)) setEditing(false);
    else setActionFailed('edit');
  };

  const remove = async () => {
    setActionFailed(null);
    if (!(await handlers.onDelete?.(m))) setActionFailed('delete');
  };

  return (
    <div
      id={`aeaw-msg-${m.id}`}
      className={`aeaw__row${m.mine ? ' aeaw__row--mine' : ' aeaw__row--other'}${m.targeted ? ' aeaw__row--targeted' : ''}`}
    >
      {showHeader && (
        <div className="aeaw__meta">
          <span className={m.isBot ? 'aeaw__sender aeaw__sender--assistant' : 'aeaw__sender'}><SenderLabel m={m} /></span>
          <span className="aeaw__time">{time}</span>
          {m.targeted && <span className="aeaw__private">{t('widget.message.private')}</span>}
        </div>
      )}
      <div className={`aeaw__msg ${m.mine ? 'aeaw__msg--mine' : 'aeaw__msg--other'}`}>
        {editing ? (
          <div className="aeaw__edit">
            <label className="aeaw__visually-hidden" htmlFor={`aeaw-edit-${m.id}`}>{t('widget.message.editLabel')}</label>
            <textarea id={`aeaw-edit-${m.id}`} className="aeaw__input" value={draft} onChange={(e) => setDraft(e.target.value)} rows={2} autoFocus />
            <div className="aeaw__edit-actions">
              <button type="button" className="aeaw__action" onClick={() => void saveEdit()}>{t('widget.message.save')}</button>
              <button type="button" className="aeaw__secondary" onClick={() => setEditing(false)}>{t('widget.message.cancel')}</button>
            </div>
          </div>
        ) : m.inFlight ? (
          <span className="aeaw__inflight" role="status">
            <span>{m.content.replace(/\.{2,}\s*$/, '') || t('widget.message.working')}</span>
            <TypingDots />
          </span>
        ) : (
          m.content && renderMarkdown(shown)
        )}
        {m.activeTask && !editing && <div className="aeaw__task" data-status={m.activeTask.status}>{m.activeTask.label}</div>}
        {m.attachment && <AttachmentChip attachment={m.attachment} link={handlers.attachmentLink} />}
        {m.contactForm && handlers.registration && <ContactForm kind={m.contactForm} registration={handlers.registration} />}
        {m.approval && handlers.onApprove && <ApprovalControl action={m.approval} onApprove={handlers.onApprove} />}
        {m.taskCard && handlers.onTaskChoice && !m.inFlight && <TaskCardControl card={m.taskCard} onChoose={handlers.onTaskChoice} />}
        {m.meetingCard?.event === 'meeting-started' && m.meetingCard.conversationId && handlers.onJoinMeeting && (
          // JOIN OPENS THE MEETING at its pre-join check, which says whether it is still running.
          <div className="aeaw__meeting-card">
            <button type="button" className="aeaw__action" onClick={() => handlers.onJoinMeeting!(m.meetingCard!.conversationId!)}>{t('meeting.join')}</button>
          </div>
        )}
      </div>
      {m.status === 'sending' && <div className="aeaw__delivery" role="status">{t('widget.message.sending')}</div>}
      {m.status === 'failed' && (
        <div className="aeaw__delivery aeaw__delivery--failed" role="alert">
          <span>{t('widget.message.failed')}</span>
          {handlers.onRetry && <button type="button" className="aeaw__link-button" onClick={() => handlers.onRetry?.(m)}>{t('widget.message.retry')}</button>}
        </div>
      )}
      {(canVote || vote || (canChange && (handlers.onEdit || handlers.onDelete))) && (
        <div className="aeaw__actions">
          {canChange && handlers.onEdit && (
            <button type="button" className="aeaw__icon-btn" aria-label={t('widget.message.edit')} title={t('widget.message.edit')} onClick={() => { setDraft(m.content); setEditing(true); }}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 1 1 3 3L7 19l-4 1 1-4Z" /></svg>
            </button>
          )}
          {canChange && handlers.onDelete && (
            <button type="button" className="aeaw__icon-btn" aria-label={t('widget.message.delete')} title={t('widget.message.delete')} onClick={() => void remove()}>
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M3 6h18" /><path d="M8 6V4h8v2" /><path d="M19 6l-1 14H6L5 6" /></svg>
            </button>
          )}
          {canVote && !vote && (
            <>
              <button type="button" className="aeaw__icon-btn" aria-label={t('widget.message.helpful')} title={t('widget.message.helpful')} onClick={() => void castVote('up')}>
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 10v11" /><path d="M15 5l-1 5h6a2 2 0 0 1 2 2l-1 7a2 2 0 0 1-2 2H7V10l5-8a2.5 2.5 0 0 1 3 3Z" /></svg>
              </button>
              <button type="button" className="aeaw__icon-btn" aria-label={t('widget.message.notHelpful')} title={t('widget.message.notHelpful')} onClick={() => void castVote('down')}>
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17 14V3" /><path d="M9 19l1-5H4a2 2 0 0 1-2-2l1-7a2 2 0 0 1 2-2h12v11l-5 8a2.5 2.5 0 0 1-3-3Z" /></svg>
              </button>
            </>
          )}
          {vote && <span className="aeaw__voted" role="status">{t(vote === 'up' ? 'widget.message.votedUp' : 'widget.message.votedDown')}</span>}
          {voteUnrecorded && <span className="aeaw__voted">{t('widget.message.voteNotRecorded')}</span>}
        </div>
      )}
      {actionFailed && <p className="aeaw__field-error" role="alert">{t(actionFailed === 'edit' ? 'widget.message.editFailed' : 'widget.message.deleteFailed')}</p>}
    </div>
  );
});
