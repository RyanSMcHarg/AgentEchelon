/**
 * WHAT THE PANEL HOLDS ONCE THERE IS A SESSION.
 *
 * A session that names one conversation shows it directly, with no list: a guest has exactly one. A signed-in session
 * shows the conversation list, opens a conversation in place with a way back, and opens the only one by itself.
 *
 * The tab row is where other views of the panel sit: the conversations and, for an administrator, every membership.
 *
 * A CONVERSATION'S MEETING (`meeting/WidgetMeeting.tsx`) opens in the panel in place of the conversation. The meeting
 * runtime sits above every view, so the person may go back to the conversations while the meeting goes on, and a bar
 * returns them to it; leaving or ending the meeting closes it.
 */
import { openOwnConversation } from '../session/personApi';
import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ComponentType } from 'react';
import { useTranslation } from 'react-i18next';
import { useConversationList, type ConversationRow } from '../messaging/useConversationList';
import type { RegistrationState } from '../session/useRegistration';
import type { WidgetSession } from '../session/widgetSession';
import { AllMemberships, ConversationList } from './ConversationList';
import { ConversationView, type ConversationProps, type FirstTurnRequest } from './ConversationView';
import { widgetServesMeetings } from '../meeting/servesMeetings';
import type { MeetingView, MeetingWindow } from '../meeting/MeetingLayer';
import type { MeetingHandoff } from '../meeting/handoff';

/** The meeting client loads only when a person first opens a meeting. */
const MeetingLayer = lazy(() => import('../meeting/MeetingLayer'));
export type { FirstTurnRequest };

export type ConversationComponent = ComponentType<ConversationProps>;

/** A conversation a person has opened, with the marker read as it opened. */
interface OpenConversation {
  arn: string;
  title?: string;
  lastReadAt?: Date;
}

interface HomeProps {
  session: WidgetSession;
  visible: boolean;
  onUnreadChange?: (unread: boolean) => void;
  Conversation?: ConversationComponent;
  registration?: RegistrationState;
  /** A conversation asked for from outside the list (the host's `open`). */
  openRequest?: { conversationArn: string; nonce: number } | null;
  /** The host's first turn, for the conversation on screen. */
  firstTurn?: FirstTurnRequest | null;
  onFirstTurnSent?: (nonce: number) => void;
  /** A meeting opened in the panel, or its view closed: the panel takes more room for one. */
  onMeetingView?: (open: boolean) => void;
  /** How the meeting sits in the host page (full screen), and the meeting this person is in now. */
  meetingWindow?: MeetingWindow;
  /** A meeting handed to this window (from a popped-out window, or the page before): opened and joined at once. */
  resumeMeeting?: { handoff: MeetingHandoff; nonce: number } | null;
  /** A meeting to open, at its pre-join check: one the person answered the ring of. */
  openMeeting?: { channelArn: string; nonce: number } | null;
  /** The hand-off with this nonce is taken: the holder clears it, so a later mount of the list never acts on it again. */
  onResumeMeetingTaken?: (nonce: number) => void;
  /** The ring answer with this nonce is taken, and cleared the same way. */
  onOpenMeetingTaken?: (nonce: number) => void;
}


type Tab = 'conversations' | 'all';

function SignedInHome({ session, visible, onUnreadChange, Conversation = ConversationView, openRequest, firstTurn, onFirstTurnSent, onMeetingView, meetingWindow, resumeMeeting, openMeeting, onResumeMeetingTaken, onOpenMeetingTaken }: HomeProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState<OpenConversation | null>(null);
  const [meetingView, setMeetingView] = useState<MeetingView | null>(null);
  const meetings = widgetServesMeetings(session);
  const showMeeting = useCallback((view: MeetingView | null) => {
    setMeetingView(view);
    onMeetingView?.(!!view?.shown);
  }, [onMeetingView]);
  // A MEETING HANDED TO THIS WINDOW opens shown, and joins as it came. Each hand-off is taken once: it is handed back
  // as taken, so a later mount of this list (after a pop-out, or another sign-in) never rejoins it.
  const resumeNonce = resumeMeeting?.nonce;
  useEffect(() => {
    if (!resumeMeeting) return;
    onResumeMeetingTaken?.(resumeMeeting.nonce);
    if (!meetings) return;
    const { handoff } = resumeMeeting;
    showMeeting({ arn: handoff.channelArn, title: handoff.title, shown: true, resume: { muted: handoff.muted, cameraOn: handoff.cameraOn } });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per hand-off
  }, [resumeNonce]);
  // A RING ANSWERED opens its meeting, at the pre-join check, unless the person is in it here already. Taken once, the same way.
  const openNonce = openMeeting?.nonce;
  useEffect(() => {
    if (!openMeeting) return;
    onOpenMeetingTaken?.(openMeeting.nonce);
    if (!meetings) return;
    showMeeting({ arn: openMeeting.channelArn, shown: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per answer
  }, [openNonce]);
  const [tab, setTab] = useState<Tab>('conversations');
  const list = useConversationList(session, open?.arn ?? null, { visible });
  const autoOpened = useRef(false);
  const isAdmin = session.consoleRole === 'admins';

  useEffect(() => onUnreadChange?.(list.anyUnread), [list.anyUnread, onUnreadChange]);

  const openRow = useCallback((row: Pick<ConversationRow, 'channelArn' | 'name' | 'readMarkerAt'>) => {
    list.markOpened(row.channelArn);
    setOpen({ arn: row.channelArn, title: row.name, lastReadAt: row.readMarkerAt });
    setTab('conversations');
  }, [list]);

  // The one conversation a person has opens by itself, once: when the first full read says it is the only one.
  useEffect(() => {
    if (autoOpened.current || !list.loaded) return;
    autoOpened.current = true;
    if (!open && list.rows.length === 1) openRow(list.rows[0]);
  }, [list.loaded, list.rows, open, openRow]);

  const navigate = useCallback((conversationArn: string, name?: string) => {
    list.markOpened(conversationArn);
    setOpen({ arn: conversationArn, title: name });
    setTab('conversations');
  }, [list]);

  // "START A CONVERSATION" OPENS THE PERSON'S OWN (DESIGN-EVENT-TARGETS 14.5): one per person, found where it stands, for the person
  // their own sign-in names. A session that carries no bearer (a guest's conversation is its token's) offers no start.
  const start = useCallback(async (): Promise<boolean> => {
    if (session.kind !== 'signed-in' || !session.bearer) return false;
    const arn = await openOwnConversation(await session.bearer()).catch(() => null);
    if (!arn) return false;
    navigate(arn);
    return true;
  }, [session, navigate]);

  // A PERSON ALWAYS BEGINS IN THEIR OWN CONVERSATION (DESIGN-EVENT-TARGETS 14.6): one with none yet, once the first full read says
  // so, has it opened or found for them, with nothing to press. Only an administrator is offered a start by hand.
  const [opening, setOpening] = useState<'idle' | 'opening' | 'failed'>('idle');
  const ownAsked = useRef(false);
  useEffect(() => {
    if (ownAsked.current || !list.loaded || list.rows.length || open || openRequest) return;
    if (session.kind !== 'signed-in' || !session.bearer) return;
    ownAsked.current = true;
    setOpening('opening');
    void start().then((opened) => setOpening(opened ? 'idle' : 'failed'));
  }, [list.loaded, list.rows.length, open, openRequest, session, start]);

  useEffect(() => {
    if (openRequest) navigate(openRequest.conversationArn);
    // Only a new request, not a re-render with the same one.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openRequest?.nonce]);

  const liveTitle = open && (list.allRows.find((r) => r.channelArn === open.arn)?.name || open.title);

  return (
    <div className="aeaw__home">
      {meetingView && (
        // MOUNTED WHILE THE MEETING GOES ON, hidden while the person reads elsewhere: its video and its chat stay as they were.
        <Suspense fallback={<p className="aeaw__hint" role="status">{t('widget.status.connecting')}</p>}>
          <MeetingLayer session={session} view={meetingView} onChange={showMeeting} frame={meetingWindow} />
        </Suspense>
      )}
      {!meetingView?.shown && isAdmin && (
        <div className="aeaw__tabs" role="tablist" aria-label={t('widget.tabs.label')}>
          {(['conversations', 'all'] as const).map((key) => (
            <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? 'aeaw__tab aeaw__tab--active' : 'aeaw__tab'} onClick={() => { setTab(key); setOpen(null); }}>
              {t(`widget.tabs.${key}`)}
            </button>
          ))}
        </div>
      )}
      {meetingView?.shown ? null : open ? (
        <Conversation
          key={open.arn}
          session={session}
          conversationArn={open.arn}
          title={liveTitle || undefined}
          onBack={() => setOpen(null)}
          visible={visible}
          lastReadAt={open.lastReadAt}
          onNavigate={navigate}
          firstTurn={firstTurn}
          onFirstTurnSent={onFirstTurnSent}
          onMeeting={meetings ? () => showMeeting({ arn: open.arn, title: liveTitle || undefined, shown: true }) : undefined}
          onJoinMeeting={meetings ? (arn) => showMeeting({ arn, title: liveTitle || undefined, shown: true }) : undefined}
        />
      ) : tab === 'all' ? (
        <AllMemberships rows={list.allRows} onOpen={openRow} />
      ) : (
        <ConversationList rows={list.rows} loading={list.loading} truncated={list.truncated} error={list.error} onOpen={openRow} opening={opening} onStart={isAdmin && session.kind === 'signed-in' && session.bearer ? start : undefined} />
      )}
    </div>
  );
}

function OneConversation({ session, conversationArn, visible, onUnreadChange, Conversation = ConversationView, registration, firstTurn, onFirstTurnSent }: HomeProps & { conversationArn: string }) {
  const [unread, setUnread] = useState(false);
  useEffect(() => {
    if (visible) setUnread(false);
  }, [visible]);
  useEffect(() => onUnreadChange?.(unread), [unread, onUnreadChange]);
  const onUnread = useCallback(() => setUnread(true), []);
  return (
    <div className="aeaw__home">
      <Conversation session={session} conversationArn={conversationArn} visible={visible} onUnread={onUnread} registration={registration} firstTurn={firstTurn} onFirstTurnSent={onFirstTurnSent} />
    </div>
  );
}

export function ConversationHome(props: HomeProps) {
  const { session } = props;
  return session.channelArn
    ? <OneConversation {...props} conversationArn={session.channelArn} />
    : <SignedInHome {...props} />;
}
