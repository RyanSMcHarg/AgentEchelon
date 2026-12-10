/**
 * ONE CONVERSATION, LIVE: the newest page loaded on open and on every (re)connect, older pages on request,
 * and the shared WebSocket session's events in between.
 *
 * The transcript changes only on CREATE, UPDATE, DELETE and REDACT events (tenet D6), upserted by message
 * id, so a placeholder the async processor UPDATEs in place re-renders the same bubble.
 *
 * A message a person sends shows at once under a temporary id and takes its real id from the send or from its
 * own CREATE event, whichever comes first (`temporaryId`, in the message's Metadata). When the socket
 * cannot start, the widget says so and tries again after a growing delay. That timer is armed in the
 * failure branch only: a recovery, never a poll.
 *
 * The typing indicator is local: it shows the moment a person sends in a conversation where only assistants
 * could answer, and clears on the assistant's first event, on a roster change, or after a safety timeout.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ChannelMember } from '@ae/shared/types';
import { orderContinuations } from '@ae/shared/utils/continuationOrder.ts';
import { REGION } from '@ae/shared/platform/config.ts';
import type { WidgetSession } from '../session/widgetSession';
import { acquireMessagingSocket, RECONNECT_DELAYS_MS, type SocketEvent } from './messagingSession';
import { clientFor, editChannelMessage, listMembers, listMessagesPage, markRead, redactChannelMessage, sendChannelMessage } from './chimeApi';
import { byTimestamp, parseMetadata, toWidgetMessage, type WidgetMessage } from './messageFormat';

export type ChannelStatus = 'connecting' | 'live' | 'reconnecting' | 'sendFailed';

/** The safety timeout: long enough for a cold start and the model, cleared by the first assistant event. */
export const TYPING_TIMEOUT_MS = 15_000;

export interface SendOptions {
  metadata?: Record<string, unknown>;
  targetArn?: string;
  mentionArns?: string[];
  attachment?: WidgetMessage['attachment'];
}

export interface ConversationState {
  messages: WidgetMessage[];
  status: ChannelStatus;
  members: ChannelMember[];
  /** The first read of the conversation's newest page has answered, empty or not: what is on screen then is its history. */
  loaded: boolean;
  hasOlder: boolean;
  loadingOlder: boolean;
  loadOlder: () => Promise<void>;
  typing: boolean;
  send: (text: string, options?: SendOptions) => Promise<void>;
  retry: (message: WidgetMessage) => void;
  edit: (messageId: string, content: string) => Promise<boolean>;
  remove: (messageId: string) => Promise<boolean>;
}

const uid = () => (typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`);

export function useConversation(
  session: WidgetSession,
  conversationArn: string,
  opts: {
    /** Whether the person can see this conversation now, so an arrival counts as read. */
    visible?: boolean;
    /** An inbound message arrived while the conversation was not visible. */
    onUnread?: () => void;
  } = {},
): ConversationState {
  const { visible = true, onUnread } = opts;
  const userArn = session.userArn;
  const [messages, setMessages] = useState<WidgetMessage[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [status, setStatus] = useState<ChannelStatus>('connecting');
  const [members, setMembers] = useState<ChannelMember[]>([]);
  const [olderToken, setOlderToken] = useState<string | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [typing, setTyping] = useState(false);
  const client = useMemo(() => clientFor(session), [session]);
  const connectedRef = useRef(false);
  const visibleRef = useRef(visible);
  const onUnreadRef = useRef(onUnread);
  const typingTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const membersRef = useRef<ChannelMember[]>([]);
  /**
   * What each message was sent with, by its temporary id and, once the send returns, by its server id too, so a retry
   * repeats it exactly, also after the service reports a send it accepted as failed.
   */
  const sentOptions = useRef(new Map<string, SendOptions>());
  /** The server id each temporary id was renamed to, so a later send failure finds the renamed message. */
  const sentIds = useRef(new Map<string, string>());

  useEffect(() => {
    visibleRef.current = visible;
    onUnreadRef.current = onUnread;
  });

  const stopTyping = useCallback(() => {
    setTyping(false);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = null;
  }, []);

  const startTyping = useCallback(() => {
    // Assistants answer here only when no other person is present; among people, a person answers.
    const otherPeople = membersRef.current.some((m) => !m.isBot && m.userArn !== userArn);
    if (otherPeople) return;
    setTyping(true);
    if (typingTimer.current) clearTimeout(typingTimer.current);
    typingTimer.current = setTimeout(() => setTyping(false), TYPING_TIMEOUT_MS);
  }, [userArn]);

  useEffect(() => () => {
    if (typingTimer.current) clearTimeout(typingTimer.current);
  }, []);

  const upsert = useCallback((incoming: WidgetMessage) => {
    setMessages((cur) => {
      // A TEMPORARY ID IS READ ONLY FROM THIS PERSON'S OWN MESSAGE, and replaces only their own unsent copy: Metadata is member-writable,
      // so another member's message naming an id replaces nothing.
      const temp = incoming.temporaryId && incoming.mine ? cur.findIndex((x) => x.id === incoming.temporaryId && x.mine && x.status !== 'sent') : -1;
      if (temp >= 0) {
        const next = cur.slice();
        next[temp] = incoming;
        return next.sort(byTimestamp);
      }
      const i = cur.findIndex((x) => x.id === incoming.id);
      if (i >= 0) {
        const next = cur.slice();
        next[i] = incoming;
        return next;
      }
      return [...cur, incoming].sort(byTimestamp);
    });
  }, []);

  const refreshMembers = useCallback(async () => {
    const m = await listMembers(client, conversationArn, userArn);
    membersRef.current = m;
    setMembers(m);
  }, [client, conversationArn, userArn]);

  /** The newest page is authoritative for what it holds; a live message it does not list yet stays. */
  const loadNewest = useCallback(async () => {
    const { messages: page, nextToken } = await listMessagesPage(client, { channelArn: conversationArn, userArn });
    const next = page.map((m) => toWidgetMessage(m, userArn)).filter((m): m is WidgetMessage => !!m);
    setOlderToken(nextToken);
    setMessages((cur) => {
      const ids = new Set(next.map((m) => m.id));
      return [...next, ...cur.filter((m) => !ids.has(m.id))].sort(byTimestamp);
    });
    setLoaded(true);
  }, [client, conversationArn, userArn]);

  const loadOlder = useCallback(async () => {
    if (!olderToken || loadingOlder) return;
    setLoadingOlder(true);
    try {
      const { messages: page, nextToken } = await listMessagesPage(client, { channelArn: conversationArn, userArn, nextToken: olderToken });
      const older = page.map((m) => toWidgetMessage(m, userArn)).filter((m): m is WidgetMessage => !!m);
      setOlderToken(nextToken);
      setMessages((cur) => {
        const ids = new Set(cur.map((m) => m.id));
        return [...older.filter((m) => !ids.has(m.id)), ...cur].sort(byTimestamp);
      });
    } catch {
      /* the person can ask again */
    } finally {
      setLoadingOlder(false);
    }
  }, [client, conversationArn, userArn, olderToken, loadingOlder]);

  useEffect(() => {
    let cancelled = false;
    let release: (() => void) | null = null;
    let retry: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    setMessages([]);
    setLoaded(false);
    setOlderToken(undefined);
    setStatus('connecting');
    setMembers([]);
    membersRef.current = [];

    const onEvent = (e: SocketEvent) => {
      if (e.channelArn !== conversationArn) return;
      // A CONTROL MESSAGE (a meeting's ring) is never a message of the conversation: it is not shown, and marks nothing read.
      if (e.kind === 'message' && e.message.control) return;
      if (e.kind === 'message') {
        const m = toWidgetMessage({
          id: e.message.messageId,
          content: e.message.content,
          contentType: e.message.contentType,
          metadata: e.message.metadata,
          senderArn: e.message.senderArn,
          senderName: e.message.senderName,
          createdAt: e.message.createdTimestamp,
          targetArns: e.message.targetArns,
        }, userArn);
        if (m) upsert(m);
        if (m?.isBot) stopTyping();
        if (e.created && !m?.mine) {
          if (visibleRef.current) void markRead(client, conversationArn, userArn);
          else onUnreadRef.current?.();
        }
      } else if (e.kind === 'delete') {
        setMessages((cur) => cur.filter((m) => m.id !== e.messageId));
      } else if (e.kind === 'send-failed') {
        // THE FAILED MESSAGE IS FOUND BY EITHER ID it has carried: its temporary id, or the server id a send renamed it to.
        const temp = parseMetadata(e.metadata).temporaryId;
        if (typeof temp === 'string') {
          const sentAs = sentIds.current.get(temp);
          setMessages((cur) => cur.map((m) => (m.mine && (m.id === temp || (sentAs !== undefined && m.id === sentAs)) ? { ...m, status: 'failed' } : m)));
        }
      } else if (e.kind === 'membership') {
        stopTyping();
        void refreshMembers();
      }
    };

    const connect = async () => {
      try {
        const handle = await acquireMessagingSocket({
          userArn,
          region: REGION,
          credentials: session.credentials,
          listener: {
            onEvent,
            onConnected: () => {
              connectedRef.current = true;
              setStatus('live');
              void loadNewest().catch(() => undefined);
            },
            onDisconnected: () => {
              connectedRef.current = false;
              setStatus('reconnecting');
            },
          },
        });
        if (cancelled) {
          handle.release();
          return;
        }
        release = handle.release;
        connectedRef.current = handle.isConnected();
        await Promise.all([loadNewest(), refreshMembers()]);
        // THE BACKOFF RESETS ONLY ONCE THE CONVERSATION IS READ, so a read that keeps failing waits longer each time.
        attempt = 0;
        if (!cancelled) setStatus(handle.isConnected() ? 'live' : 'reconnecting');
      } catch {
        // THE HANDLE THIS ATTEMPT HOLDS IS LET GO before the retry acquires another, so a failed read never stacks a second
        // listener on the shared socket. A cancelled run's handle is the cleanup's to release, once.
        if (cancelled) return;
        release?.();
        release = null;
        // THE ONE TIMER: armed only because the socket did not start.
        setStatus('reconnecting');
        const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
        attempt += 1;
        retry = setTimeout(() => void connect(), delay);
      }
    };
    void connect();
    return () => {
      cancelled = true;
      if (retry) clearTimeout(retry);
      release?.();
    };
  }, [session, conversationArn, userArn, client, upsert, loadNewest, refreshMembers, stopTyping]);

  /** A conversation the person is looking at is read. */
  useEffect(() => {
    if (visible) void markRead(client, conversationArn, userArn);
  }, [visible, client, conversationArn, userArn]);

  const deliver = useCallback(async (local: WidgetMessage, text: string, options: SendOptions) => {
    try {
      const metadata = { ...options.metadata, temporaryId: local.id, ...(options.attachment ? { attachment: options.attachment } : {}) };
      const { messageId } = await sendChannelMessage(client, {
        channelArn: conversationArn,
        userArn,
        content: text,
        metadata,
        targetArn: options.targetArn,
        mentionArns: options.mentionArns,
        clientRequestToken: local.id,
      });
      if (messageId && messageId !== local.id) {
        sentOptions.current.set(messageId, options);
        sentOptions.current.delete(local.id);
        sentIds.current.set(local.id, messageId);
      }
      setMessages((cur) => {
        if (!cur.some((m) => m.id === local.id)) return cur;
        // The echo may have landed already, carrying the real id; the local copy then has nothing to add.
        // A RETRY UNDER THE SERVER ID is its own bubble, never an echo of itself.
        if (messageId && messageId !== local.id && cur.some((m) => m.id === messageId)) return cur.filter((m) => m.id !== local.id);
        return cur.map((m) => (m.id === local.id ? { ...m, id: messageId ?? m.id, status: 'sent' } : m));
      });
      // The socket echoes the message. Without a socket, history is read once so the message shows.
      if (!connectedRef.current) void loadNewest().catch(() => undefined);
      setStatus((s) => (s === 'sendFailed' ? (connectedRef.current ? 'live' : 'reconnecting') : s));
      startTyping();
    } catch {
      setMessages((cur) => cur.map((m) => (m.id === local.id ? { ...m, status: 'failed' } : m)));
      setStatus('sendFailed');
    }
  }, [client, conversationArn, userArn, loadNewest, startTyping]);

  const send = useCallback(async (text: string, options: SendOptions = {}) => {
    const t = text.trim();
    if (!t) return;
    const local: WidgetMessage = {
      id: uid(),
      content: t,
      sender: { arn: userArn, name: '' },
      timestamp: new Date(),
      isBot: false,
      mine: true,
      inFlight: false,
      targeted: false,
      status: 'sending',
      attachment: options.attachment,
    };
    sentOptions.current.set(local.id, options);
    setMessages((cur) => [...cur, local]);
    await deliver(local, t, options);
  }, [deliver, userArn]);

  /**
   * A retry sends exactly what the first attempt sent: the same Target, mentions, metadata and attachment, under
   * the same request token. A private message stays private, and a send whose answer was lost is not posted twice.
   */
  const retry = useCallback((message: WidgetMessage) => {
    const options = sentOptions.current.get(message.id);
    if (!options) return;
    setMessages((cur) => cur.map((m) => (m.id === message.id ? { ...m, status: 'sending' } : m)));
    void deliver(message, message.content, options);
  }, [deliver]);

  const edit = useCallback(async (messageId: string, content: string) => {
    try {
      await editChannelMessage(client, { channelArn: conversationArn, userArn, messageId, content });
      return true;
    } catch {
      return false;
    }
  }, [client, conversationArn, userArn]);

  const remove = useCallback(async (messageId: string) => {
    try {
      await redactChannelMessage(client, { channelArn: conversationArn, userArn, messageId });
      setMessages((cur) => cur.filter((m) => m.id !== messageId));
      return true;
    } catch {
      return false;
    }
  }, [client, conversationArn, userArn]);

  return {
    messages: useMemo(() => orderContinuations(messages), [messages]),
    status,
    members,
    loaded,
    hasOlder: !!olderToken,
    loadingOlder,
    loadOlder,
    typing,
    send,
    retry,
    edit,
    remove,
  };
}
