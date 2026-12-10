/**
 * ONE CONVERSATION ON SCREEN, for whichever session reaches it. The conversation is a parameter: a guest's is the
 * one its session names, and a signed-in person's is the one they opened from the list.
 *
 * What a session can do decides which controls it gets. A guest reaches the credential exchange, its registration and a
 * rating (`GUEST_ROUTES`), so a guest rates a reply as a signed-in person does; attachments are a signed-in person's. A host
 * session's assertion is a bearer on the exchange alone, so it rates nothing. Assistants answer with whatever intents the
 * deployment declares, so the view assumes none: it draws what the platform writes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ChannelMember, StickyMentionTarget } from '@ae/shared/types';
import { submitMessageFeedback } from '@ae/shared/services/feedbackService.ts';
import { advanceTask } from '@ae/shared/services/taskCard.ts';
import { attachmentDownloadUrl, uploadAttachment } from '@ae/shared/services/attachments.ts';
import { personIdFromArn } from '@ae/shared/utils/principalArn.ts';
import { botMessageLabel } from '@ae/shared/utils/senderLabel.ts';
import { memberNameResolver } from '@ae/shared/utils/addressTokens.ts';
import { useConversation } from '../messaging/useConversation';
import type { WidgetMessage } from '../messaging/messageFormat';
import type { RegistrationState } from '../session/useRegistration';
import type { WidgetSession } from '../session/widgetSession';
import { approveRegistration } from '../session/approval';
import { Transcript } from './Transcript';
import { Composer } from './Composer';
import type { FeedbackValue, MessageHandlers } from './MessageRow';

export interface ConversationProps {
  session: WidgetSession;
  conversationArn: string;
  title?: string;
  /** Back to the list, for a session that has one. */
  onBack?: () => void;
  /** Whether the person can see the conversation now. */
  visible?: boolean;
  /** The read marker when this conversation opened. */
  lastReadAt?: Date;
  onUnread?: () => void;
  /** The platform moved this conversation elsewhere. */
  onNavigate?: (conversationArn: string, name?: string) => void;
  /** The visit's registration, when this session can register. */
  registration?: RegistrationState;
  /** The host's first turn: sent as the person's message once the conversation is live, once per request. */
  firstTurn?: FirstTurnRequest | null;
  /** The first turn was sent: it is used up, and no other conversation sends it. */
  onFirstTurnSent?: (nonce: number) => void;
  /** Open this conversation's meeting, where the session holds meetings (`meeting/WidgetMeetingRuntime.tsx`). */
  onMeeting?: () => void;
  /** Open a meeting a card in the transcript announced, by its own conversation's ARN. */
  onJoinMeeting?: (meetingArn: string) => void;
  /** Told the conversation's messages and members as they change: a meeting's chat feeds its roster and unread count. */
  onState?: (state: { messages: readonly WidgetMessage[]; members: ChannelMember[] }) => void;
}

/**
 * A host's first turn (the loader's `open`), numbered so a repeat of the same text is a new request. It belongs to the
 * conversation the same command named; with none named, only to a session's one conversation (a guest's visit).
 */
export interface FirstTurnRequest {
  text: string;
  nonce: number;
  conversationArn?: string;
}

/** Whether this conversation is the one a first turn was asked for. A signed-in list never takes an unnamed one. */
export function firstTurnIsFor(firstTurn: FirstTurnRequest, conversationArn: string, sessionConversation: string | undefined): boolean {
  return firstTurn.conversationArn ? firstTurn.conversationArn === conversationArn : sessionConversation === conversationArn;
}

/** How long an empty conversation shows its assistant writing the welcome before it stops saying so. */
export const FIRST_MESSAGE_WAIT_MS = 20_000;

/** How long a redirect's announcement stays on screen before the conversation changes. */
export const NAVIGATE_AFTER_MS = 1500;

export function ConversationView({ session, conversationArn, title, onBack, visible = true, lastReadAt, onUnread, onNavigate, registration, firstTurn, onFirstTurnSent, onMeeting, onJoinMeeting, onState }: ConversationProps) {
  const { t } = useTranslation();
  const conversation = useConversation(session, conversationArn, { visible, onUnread });
  const { messages, members, send, retry, edit, remove, typing } = conversation;
  useEffect(() => onState?.({ messages, members }), [messages, members, onState]);

  // ── The host's first turn, sent once the conversation is live ────────────────────────────────────
  const sentFirstTurn = useRef(0);
  useEffect(() => {
    if (!firstTurn || firstTurn.nonce <= sentFirstTurn.current || conversation.status !== 'live') return;
    if (!firstTurnIsFor(firstTurn, conversationArn, session.channelArn)) return;
    sentFirstTurn.current = firstTurn.nonce;
    onFirstTurnSent?.(firstTurn.nonce);
    void send(firstTurn.text);
  }, [firstTurn, conversation.status, send, onFirstTurnSent, conversationArn, session.channelArn]);
  const [sticky, setSticky] = useState<StickyMentionTarget | null>(null);
  const signedIn = session.kind === 'signed-in';
  const conversationId = conversationArn.split('/').pop() ?? '';
  const userId = personIdFromArn(session.userArn) ?? '';
  const bearer = session.bearer;

  // ── The assistant moved the person elsewhere, and addressed them privately ─────────────────────
  // THE HISTORY IS FIXED ONCE, when the first read answers, empty or not: everything after it is live, so the first
  // message of an empty conversation acts like any other live one.
  const seen = useRef<Set<string> | null>(null);
  const historyRead = conversation.loaded;
  useEffect(() => {
    if (seen.current === null) {
      if (!historyRead) return;
      seen.current = new Set(messages.map((m) => m.id));
      return;
    }
    for (const m of messages) {
      if (seen.current.has(m.id)) continue;
      seen.current.add(m.id);
      if (m.navigateChannel && onNavigate) {
        const { channelArn, channelName } = m.navigateChannel;
        setTimeout(() => onNavigate(channelArn, channelName), NAVIGATE_AFTER_MS);
      }
      if (m.targeted && m.isBot) {
        const member = members.find((x) => x.userArn === m.sender.arn);
        if (member) setSticky(member);
      }
    }
  }, [historyRead, messages, members, onNavigate]);

  // A mention shows the member's current name, looked up by the id its token carries, as in the chat app. The roster is
  // the conversation's memberships (`listMembers`), each named by its identity: a person's from their identity provider
  // at sign-in, an assistant's its display name.
  const resolveName = useMemo(() => memberNameResolver(members), [members]);

  // A CONVERSATION WITH NOTHING IN IT YET is waiting on its assistant's welcome, which the assistant writes as it joins: the
  // panel says the assistant is writing rather than showing an empty transcript, for as long as a welcome takes at most.
  const [awaitingFirst, setAwaitingFirst] = useState(true);
  useEffect(() => {
    const timer = setTimeout(() => setAwaitingFirst(false), FIRST_MESSAGE_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  const welcomePending = awaitingFirst && conversation.status === 'live' && messages.length === 0;

  const typingName = useMemo(() => {
    if (!typing && !welcomePending) return null;
    const assistants = members.filter((m) => m.isBot);
    return assistants.length === 1 ? botMessageLabel({ senderName: assistants[0].name, fallback: t('widget.assistant') }) : t('widget.assistant');
  }, [typing, welcomePending, members, t]);

  const onFeedback = useCallback(async (m: WidgetMessage, value: FeedbackValue): Promise<boolean> => {
    if (!bearer || (session.kind !== 'signed-in' && session.kind !== 'guest')) return false;
    try {
      await submitMessageFeedback({
        messageId: m.id,
        channelArn: conversationArn,
        feedback: value,
      }, await bearer());
      return true;
    } catch {
      return false;
    }
  }, [session.kind, bearer, conversationArn]);

  const handlers = useMemo<MessageHandlers>(() => ({
    onRetry: retry,
    onFeedback,
    ...(signedIn ? {
      onEdit: (m: WidgetMessage, content: string) => edit(m.id, content),
      onDelete: (m: WidgetMessage) => remove(m.id),
      onApprove: approveRegistration,
    } : {}),
    ...(bearer && signedIn ? {
      // A TASK IS A SIGNED-IN PERSON'S: the server takes the choice only for the task's assignee, named by this bearer.
      onTaskChoice: async (card, choice) => advanceTask(await bearer(), { channelArn: conversationArn, taskId: card.id, state: card.state, choice }),
      attachmentLink: async (fileKey: string) => attachmentDownloadUrl(fileKey, { conversationId, userId, token: await bearer() }),
    } : {}),
    registration,
    // A MEETING'S OWN CONVERSATION is in this conversation's app instance.
    ...(onJoinMeeting ? { onJoinMeeting: (id: string) => onJoinMeeting(conversationArn.replace(/[^/]+$/, id)) } : {}),
  }), [retry, onFeedback, signedIn, edit, remove, bearer, conversationId, userId, registration, conversationArn, onJoinMeeting]);

  const onUpload = useMemo(() => (
    signedIn && bearer ? async (file: File) => uploadAttachment(file, { conversationId, userId, token: await bearer() }) : undefined
  ), [signedIn, bearer, conversationId, userId]);

  return (
    <div className="aeaw__conversation">
      {onBack && (
        <div className="aeaw__conversation-head">
          <button type="button" className="aeaw__back" onClick={onBack} aria-label={t('widget.back')}>
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M15 18l-6-6 6-6" /></svg>
          </button>
          <span className="aeaw__conversation-name">{title || t('widget.list.untitled')}</span>
          {onMeeting && (
            <button type="button" className="aeaw__ctrl aeaw__meeting-open" onClick={onMeeting} aria-label={t('widget.meeting.open')} title={t('widget.meeting.open')}>
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polygon points="23 7 16 12 23 17 23 7" /><rect x="1" y="5" width="15" height="14" rx="2" ry="2" /></svg>
            </button>
          )}
        </div>
      )}
      <Transcript
        messages={messages}
        status={conversation.status}
        conversationKey={conversationArn}
        hasOlder={conversation.hasOlder}
        loadingOlder={conversation.loadingOlder}
        onLoadOlder={() => void conversation.loadOlder()}
        typingName={typingName}
        lastReadAt={lastReadAt}
        handlers={handlers}
        resolveName={resolveName}
      />
      <Composer
        onSend={(text, options) => void send(text, options)}
        draftKey={conversationArn}
        members={members}
        currentUserArn={session.userArn}
        onUpload={onUpload}
        sticky={sticky}
        onStickyChange={setSticky}
      />
    </div>
  );
}
