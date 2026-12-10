/**
 * The conversation, as an ARIA live region: `role="log"` with `aria-live="polite"`, so a screen reader
 * announces each new message (the assistant's answer included) without moving focus, and the status
 * line beside it is a `role="status"` region of its own.
 *
 * It scrolls by the chat app's rule (`useFollowBottom`): at the bottom it follows new messages and any
 * message that grows, and scrolled up it stays where the visitor is and offers a jump to the newest.
 * Older messages load from the top on request, by scrolling there or with the button, and the
 * reader's place holds while they arrive.
 *
 * A header shows where it says something the previous message did not: a part of a multi-part answer, or a
 * message in the same `responseGroup` or from the same sender within a minute, continues the one above.
 */
import { useLayoutEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useFollowBottom } from '@ae/shared/hooks/useFollowBottom.ts';
import type { MemberNameResolver } from '@ae/shared/utils/addressTokens.ts';
import type { ChannelStatus } from '../messaging/useConversation';
import type { WidgetMessage } from '../messaging/messageFormat';
import { MessageRow, type MessageHandlers } from './MessageRow';
import { TypingIndicator } from './TypingIndicator';

const SAME_SENDER_WINDOW_MS = 60_000;

function continuesPrevious(m: WidgetMessage, prev: WidgetMessage | undefined): boolean {
  if (m.continuation) return true;
  if (!prev) return false;
  if (m.responseGroup && m.responseGroup === prev.responseGroup) return true;
  return m.sender.arn === prev.sender.arn && m.timestamp.getTime() - prev.timestamp.getTime() <= SAME_SENDER_WINDOW_MS;
}

const sameDay = (a: Date, b: Date) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function Transcript({
  messages,
  status,
  conversationKey = 'conversation',
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  typingName,
  lastReadAt,
  handlers,
  resolveName,
}: {
  messages: WidgetMessage[];
  status: ChannelStatus;
  /** Changes when another conversation opens. */
  conversationKey?: string;
  hasOlder?: boolean;
  loadingOlder?: boolean;
  onLoadOlder?: () => void;
  /** Names who is typing, while an assistant is. */
  typingName?: string | null;
  /** The read marker when this conversation opened: where the "new messages" line goes. */
  lastReadAt?: Date;
  handlers?: MessageHandlers;
  /** The conversation's roster names by member id, so each mention shows the member's current name. */
  resolveName?: MemberNameResolver;
}) {
  const { t, i18n } = useTranslation();
  const listRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const { showJump, jumpToBottom, onScroll } = useFollowBottom({ containerRef: listRef, contentRef, changeKey: messages, resetKey: conversationKey });

  // Keeps the reader in place when an older page arrives above them.
  const heightBeforeOlder = useRef<number | null>(null);
  const askOlder = () => {
    if (!hasOlder || loadingOlder) return;
    heightBeforeOlder.current = listRef.current?.scrollHeight ?? null;
    onLoadOlder?.();
  };
  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && heightBeforeOlder.current !== null && !loadingOlder) {
      el.scrollTop += el.scrollHeight - heightBeforeOlder.current;
      heightBeforeOlder.current = null;
    }
  }, [messages, loadingOlder]);

  const statusText = status === 'connecting'
    ? t('widget.status.connecting')
    : status === 'reconnecting'
      ? t('widget.status.reconnecting')
      : status === 'sendFailed'
        ? t('widget.status.sendFailed')
        : '';

  const dayLabel = (d: Date): string => {
    const now = new Date();
    const yesterday = new Date(now);
    yesterday.setDate(now.getDate() - 1);
    if (sameDay(d, now)) return t('widget.today');
    if (sameDay(d, yesterday)) return t('widget.yesterday');
    return d.toLocaleDateString(i18n.language, { month: 'short', day: 'numeric', year: 'numeric' });
  };

  const readMarker = lastReadAt?.getTime();

  return (
    <>
      <div
        ref={listRef}
        className="aeaw__messages"
        role="log"
        aria-live="polite"
        aria-relevant="additions text"
        aria-label={t('widget.transcript')}
        tabIndex={0}
        onScroll={() => {
          onScroll();
          if ((listRef.current?.scrollTop ?? 1) < 48) askOlder();
        }}
      >
        <div ref={contentRef} className="aeaw__messages-content">
          {hasOlder && (
            <button type="button" className="aeaw__older" onClick={askOlder} disabled={loadingOlder}>
              {loadingOlder ? t('widget.older.loading') : t('widget.older.load')}
            </button>
          )}
          {messages.map((m, i) => {
            const prev = messages[i - 1];
            const isNew = readMarker !== undefined && !m.mine && m.timestamp.getTime() > readMarker && (!prev || prev.timestamp.getTime() <= readMarker);
            const showDay = i > 0 ? !sameDay(m.timestamp, prev.timestamp) : messages.some((x) => !sameDay(x.timestamp, new Date()));
            return (
              <div key={m.id} className="aeaw__group">
                {showDay && <div className="aeaw__day">{dayLabel(m.timestamp)}</div>}
                {isNew && <div className="aeaw__new-line" role="separator"><span>{t('widget.newMessages')}</span></div>}
                <MessageRow message={m} showHeader={!continuesPrevious(m, prev)} handlers={handlers} resolveName={resolveName} />
              </div>
            );
          })}
          {typingName && <TypingIndicator name={typingName} />}
        </div>
      </div>
      {showJump && (
        <button type="button" className="aeaw__jump" onClick={jumpToBottom}>
          {t('widget.jumpToNewest')}
        </button>
      )}
      <div className="aeaw__status" role="status">{statusText}</div>
    </>
  );
}
