/**
 * A SIGNED-IN PERSON'S CONVERSATIONS: the Amazon Chime SDK membership list, kept current by the shared socket.
 *
 * The list is read once and again on every (re)connect, and otherwise changes on the socket's events: a message
 * moves a conversation up and marks it unread, a new membership or a rename re-reads, and a removal drops it
 * (tenet D6). Unread is the service's own per-member read marker beside a local record of what was opened in
 * this frame, because the marker is eventually consistent.
 *
 * Categories are display only. They come from channel Metadata, which members can write, so they decide where a
 * row is drawn and nothing about access: the list holds exactly the memberships the person's bearer returned.
 * Which categories exist is the deployment's declaration (`conversationCategories` in `config.ts`); with none
 * declared every conversation is drawn in the one default section.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { REGION } from '@ae/shared/platform/config.ts';
import type { WidgetSession } from '../session/widgetSession';
import { DEFAULT_CATEGORY, conversationCategories, type ConversationCategoryDeclaration } from '../config';
import { acquireMessagingSocket, type SocketEvent } from './messagingSession';
import { clientFor, listMemberships, type MembershipRow } from './chimeApi';
import { parseMetadata } from './messageFormat';

/** A section id: `conversations` (the default) or a category the deployment declares. */
export type ConversationCategory = string;

export interface ConversationRow extends MembershipRow {
  /** `null` is a conversation the list does not draw: an archived one, or one a declared category hides. */
  category: ConversationCategory | null;
  unread: boolean;
  archived: boolean;
}

/** Whether a declared category's match holds for this Metadata. */
function matches(match: NonNullable<ConversationCategoryDeclaration['match']>, m: Record<string, unknown>): boolean {
  const value = m[match.field];
  if (match.present) return value !== undefined && value !== null && value !== '';
  const wanted = Array.isArray(match.equals) ? match.equals : [match.equals];
  return wanted.some((w) => w === value);
}

/**
 * Where a conversation is drawn, from its Metadata: the first declared category whose match holds, `null` where that
 * category hides it, and the default section where none matches. An archived conversation is never drawn.
 */
export function categoryOf(
  metadataRaw: string | undefined,
  declared: readonly ConversationCategoryDeclaration[] = conversationCategories(),
): ConversationCategory | null {
  const m = parseMetadata(metadataRaw);
  if (m.archived === true) return null;
  for (const c of declared) {
    if (c.match && matches(c.match, m)) return c.hide ? null : c.id;
  }
  return DEFAULT_CATEGORY;
}

/**
 * The sections in the order they are drawn: each declared category that is drawn, in declaration order, with the
 * default section where the declaration places it (an entry `conversations` with no match) and last otherwise.
 */
export function sectionOrder(declared: readonly ConversationCategoryDeclaration[] = conversationCategories()): ConversationCategory[] {
  const ids = [...new Set(declared.filter((c) => !c.hide).map((c) => c.id))];
  return ids.includes(DEFAULT_CATEGORY) ? ids : [...ids, DEFAULT_CATEGORY];
}

/** Whether a conversation has something the person has not seen, by the read marker and what was opened here. */
export function isUnread(row: Pick<MembershipRow, 'lastMessageAt' | 'readMarkerAt'>, openedAt?: number): boolean {
  const last = row.lastMessageAt?.getTime();
  if (!last) return false;
  if (openedAt && last <= openedAt) return false;
  if (!row.readMarkerAt) return true;
  return last > Math.max(row.readMarkerAt.getTime(), openedAt ?? 0);
}

export interface ConversationListState {
  rows: ConversationRow[];
  /** Every membership, the ones the list does not draw included, for the administrator's view. */
  allRows: ConversationRow[];
  loading: boolean;
  /** Every page has been read at least once. */
  loaded: boolean;
  truncated: boolean;
  /** The person opened this conversation here. */
  markOpened: (channelArn: string) => void;
  anyUnread: boolean;
  error: boolean;
}

export function useConversationList(session: WidgetSession, openArn: string | null, opts: { visible: boolean }): ConversationListState {
  const { visible } = opts;
  const [memberships, setMemberships] = useState<MembershipRow[]>([]);
  const [opened, setOpened] = useState<Map<string, number>>(new Map());
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState(false);
  const client = useMemo(() => clientFor(session), [session]);
  const openRef = useRef(openArn);
  const visibleRef = useRef(visible);

  useEffect(() => {
    openRef.current = openArn;
    visibleRef.current = visible;
  });

  const reload = useCallback(async () => {
    try {
      const { truncated: more } = await listMemberships(client, session.userArn, (rows) => {
        setMemberships(rows);
        setLoading(false);
      });
      setTruncated(more);
      setLoaded(true);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setLoading(false);
    }
  }, [client, session.userArn]);

  useEffect(() => {
    let release: (() => void) | null = null;
    let cancelled = false;
    const onEvent = (e: SocketEvent) => {
      // A CONTROL MESSAGE (a meeting's ring) is not the conversation's latest message: it marks nothing unread.
      if (e.kind === 'message' && e.created && !e.message.control) {
        const { channelArn } = e;
        const at = e.message.createdTimestamp ? new Date(e.message.createdTimestamp) : new Date();
        setMemberships((cur) => cur.map((m) => (m.channelArn === channelArn ? { ...m, lastMessageAt: at } : m)));
        if (e.message.senderArn === session.userArn || (channelArn === openRef.current && visibleRef.current)) {
          setOpened((cur) => new Map(cur).set(channelArn, at.getTime()));
        }
      } else if (e.kind === 'channel-updated') {
        setMemberships((cur) => cur.map((m) => (m.channelArn === e.channelArn ? { ...m, ...(e.name ? { name: e.name } : {}), ...(e.metadata !== undefined ? { metadata: e.metadata } : {}) } : m)));
      } else if (e.kind === 'membership') {
        if (e.added) void reload();
        else if (e.memberArn === session.userArn) setMemberships((cur) => cur.filter((m) => m.channelArn !== e.channelArn));
      } else if (e.kind === 'channel-deleted') {
        setMemberships((cur) => cur.filter((m) => m.channelArn !== e.channelArn));
      }
    };
    void acquireMessagingSocket({
      userArn: session.userArn,
      region: REGION,
      credentials: session.credentials,
      listener: { onEvent, onConnected: () => void reload() },
    }).then((handle) => {
      if (cancelled) handle.release();
      else release = handle.release;
    }).catch(() => undefined);
    void reload();
    return () => {
      cancelled = true;
      release?.();
    };
  }, [session, reload]);

  const markOpened = useCallback((channelArn: string) => {
    setOpened((cur) => new Map(cur).set(channelArn, Date.now()));
  }, []);

  const declared = useMemo(() => conversationCategories(), []);
  const allRows = useMemo(() => memberships
    .map((m): ConversationRow => ({
      ...m,
      category: categoryOf(m.metadata, declared),
      unread: isUnread(m, opened.get(m.channelArn)),
      archived: parseMetadata(m.metadata).archived === true,
    }))
    .sort((a, b) => (b.lastMessageAt?.getTime() ?? 0) - (a.lastMessageAt?.getTime() ?? 0)), [memberships, opened, declared]);

  const rows = useMemo(() => allRows.filter((r) => r.category !== null), [allRows]);
  const anyUnread = useMemo(() => rows.some((r) => r.unread && r.channelArn !== (visible ? openArn : null)), [rows, openArn, visible]);

  return { rows, allRows, loading, loaded, truncated, markOpened, anyUnread, error };
}
