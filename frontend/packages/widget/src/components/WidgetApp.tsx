/**
 * THE WIDGET: a launcher with an unread dot, and a panel holding a person's conversations.
 *
 * Keyboard operable throughout: the launcher is a button (`aria-expanded`, `aria-controls`), the panel
 * is a labelled dialog that takes focus into its composer when it opens, Escape closes it, and closing
 * returns focus to the launcher. The transcript is an ARIA live region (`Transcript.tsx`).
 *
 * The panel stays mounted once a session exists, hidden when minimized, so an arriving message reaches
 * the launcher's dot and nothing typed in the panel is lost.
 *
 * What the panel holds is a state machine over the session:
 *
 *  - guest: `notice` (the privacy notice, before the first message), then `starting` (captcha and guest
 *    start), then `ready`. A visit already open on this origin (a reload, another tab) is joined.
 *  - host: `waiting` for the host's assertion, then `ready`.
 *  - signed-in: `waiting` for the host's sign-in token, then `ready`, on the person's own conversations.
 *  - any: `refused`, the settled state of the refusal, with its way forward (and, when paused or
 *    unavailable, the host's declared contact route, `contactRoute`).
 *
 * THE VISIT CARRIES OVER WITH NOTHING TO CLICK (`CarryOver.tsx`, `session/upgrade.ts`): a ready guest
 * session shows, under the conversation, what the deployment declares and the chat app it names allow.
 * "Sign in" (path A) opens the chat app's sign-in in a new tab and hands the visit off to that tab alone
 * (`session/upgrade.ts`: a nonce in its link, the secret over `postMessage` to the window it opened), and
 * `continued` says the visit continues there, with "Back to the conversation" to the same session. The
 * registration form (path B) registers the visit with the address its sign-in link is emailed to, and says
 * where the link went; the conversation goes on beside it. Nothing asks the visitor to keep anything.
 */
import { useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { contactRoute, guestNoticeVersion, guestCaptchaSiteKey, guestSignInUrl, guestStartOffered, guestUpgradePaths } from '../config';
import { answerHandOff, bindDestination, handOffSecretHash, HANDOFF_WINDOW, newHandOffSecret } from '../session/upgrade';
import { CarryOverBar, SigningIn } from './CarryOver';
import { guestRefresh, guestStart as defaultGuestStart, WidgetRefusal, type GuestStart, type RefusalCode } from '../session/personApi';
import { GuestVisit } from '../session/refreshLeader';
import { guestSession, hostSession, signedInSession, type WidgetSession } from '../session/widgetSession';
import { preloadCaptcha, turnstileSolver, type CaptchaSolver } from '../session/captcha';
import type { HostAssertionInbox } from '../session/hostAssertion';
import type { SignInTokenInbox } from '../session/signIn';
import { POPOUT_WINDOW, servePopOut, type PopOutHandle } from '../session/popOut';
import type { LiveMeeting, MeetingHandoff } from '../meeting/handoff';
import { widgetServesMeetings } from '../meeting/servesMeetings';
import { useWidgetRing } from '../meeting/useWidgetRing';
import { ringInOneTab } from '@ae/shared/meeting/services/meetingPresence.ts';
import { startRingTone } from '@ae/shared/meeting/services/ringTone.ts';
import { onAPhone,
  forgetMeeting, forgetPoppedOut, meetingToResume, poppedOutToFind, recordMeeting, RECORD_BEAT_MS, releaseMeeting,
  rememberedPanel, rememberPanel, rememberPoppedOut,
} from '../meeting/frameMemory';
import { useRegistration, type RegisterFn } from '../session/useRegistration';
import { ConversationHome, type ConversationComponent, type FirstTurnRequest } from './ConversationHome';
import { PanelHeader } from './PanelHeader';
import { Refusal } from './Refusal';
import { Notice } from './Notice';

export interface WidgetDeps {
  /** Default: Turnstile. */
  captcha?: CaptchaSolver;
  /** Default: `POST /guest/start`. */
  guestStart?: (captchaToken: string, noticeVersion: string) => Promise<GuestStart>;
  /** Default: the visit shared by this origin's tabs. */
  visit?: GuestVisit;
  /** The host's inbox, in host mode. */
  inbox?: HostAssertionInbox;
  /** The host's inbox for its sign-in token, in signed-in mode. */
  signIn?: SignInTokenInbox;
  /** Render the conversation for a session. Default: the live conversation. A test passes its own. */
  Conversation?: ConversationComponent;
  /** Tells the parent page whether the panel is open and expanded, so the loader sizes the frame. */
  /** `full`: the frame fills the host page's viewport, for a meeting. */
  onOpenChange?: (open: boolean, expanded: boolean, full: boolean) => void;
  /** Default: `POST /guest/register`. */
  register?: RegisterFn;
  /** The host's `open`: opens the panel, on a conversation when it names one the person is in. */
  commands?: (handler: (conversationArn?: string, firstTurn?: string) => void) => () => void;
  /**
   * Opens (or reuses) the sign-in tab at `url`, and answers with it. Default: `window.open` into the named
   * `HANDOFF_WINDOW`, KEEPING the opener: the tab asks this widget for the hand-off's secret through it.
   */
  openTab?: (url: string) => Window | null;
  /** The host's contact route. Default: the frame's `?contact=`. */
  contact?: string | null;
}

type Panel =
  | { kind: 'loading' }
  | { kind: 'notice' }
  | { kind: 'starting' }
  | { kind: 'waiting' }
  | { kind: 'unavailable' }
  | { kind: 'ready'; session: WidgetSession }
  | { kind: 'continued'; session: WidgetSession; destination: string }
  /** `lost`: an earlier page of this tab popped it out, and this frame has not found it yet. */
  | { kind: 'poppedOut'; session: WidgetSession; lost?: boolean }
  | { kind: 'refused'; code: RefusalCode; retryAfterSeconds?: number };

/** The endings of a guest visit that only mean it is over: a fresh one starts in their place. Opened elsewhere is not one of them. */
const OVER: ReadonlySet<RefusalCode> = new Set(['expired', 'ended']);
/** Where the frame remembers the notice version this visitor accepted, so a visit that ran out starts again without asking twice. */
const ACCEPTED_NOTICE_KEY = 'ae-widget-guest-notice';
function acceptedNotice(): string | null {
  try { return typeof localStorage !== 'undefined' ? localStorage.getItem(ACCEPTED_NOTICE_KEY) : null; } catch { return null; }
}
function rememberNotice(version: string): void {
  try { if (typeof localStorage !== 'undefined') localStorage.setItem(ACCEPTED_NOTICE_KEY, version); } catch { /* the visit still starts; the next one asks */ }
}

function refusalOf(err: unknown): Panel {
  if (err instanceof WidgetRefusal) return { kind: 'refused', code: err.code, retryAfterSeconds: err.retryAfterSeconds };
  return { kind: 'refused', code: 'unavailable' };
}

export function WidgetApp({ mode, deps = {} }: { mode: 'guest' | 'host' | 'signed-in'; deps?: WidgetDeps }) {
  const { t, i18n } = useTranslation();
  // THE PANEL AS THIS TAB'S LAST PAGE LEFT IT (`meeting/frameMemory.ts`).
  const [open, setOpen] = useState(() => rememberedPanel()?.open ?? false);
  const [expanded, setExpanded] = useState(() => rememberedPanel()?.expanded ?? false);
  const [full, setFull] = useState(false);
  useEffect(() => rememberPanel({ open, expanded }), [open, expanded]);
  // THE MEETING THIS PERSON IS IN, while they are: the launcher says so, a pop-out carries it, and the next page rejoins it.
  const liveRef = useRef<LiveMeeting | null>(null);
  const [live, setLive] = useState<LiveMeeting | null>(null);
  const inMeeting = !!live;
  const onLive = useCallback((next: LiveMeeting | null) => {
    liveRef.current = next;
    setLive(next);
  }, []);
  const toggleFull = useCallback(() => setFull((f) => !f), []);
  const meetingWindow = useMemo(() => ({ full, onToggleFull: toggleFull, onLive }), [full, toggleFull, onLive]);
  // A MEETING HANDED BACK, held until the conversation list takes it, then cleared: a later mount of the list (after a
  // pop-out, or another person's sign-in) never acts on it again. The count keeps every hand-off a new one.
  const handoffCount = useRef(0);
  const [resumeMeeting, setResumeMeeting] = useState<{ handoff: MeetingHandoff; nonce: number } | null>(null);
  const takeBack = useCallback((handoff: MeetingHandoff | null) => {
    if (handoff) setResumeMeeting({ handoff, nonce: ++handoffCount.current });
  }, []);
  const resumeMeetingTaken = useCallback((nonce: number) => setResumeMeeting((cur) => (cur?.nonce === nonce ? null : cur)), []);
  // A RING ANSWERED, held and cleared the same way.
  const [openMeeting, setOpenMeeting] = useState<{ channelArn: string; nonce: number } | null>(null);
  const openMeetingTaken = useCallback((nonce: number) => setOpenMeeting((cur) => (cur?.nonce === nonce ? null : cur)), []);

  const [unread, setUnread] = useState(false);
  const [openRequest, setOpenRequest] = useState<{ conversationArn: string; nonce: number } | null>(null);
  const [firstTurn, setFirstTurn] = useState<FirstTurnRequest | null>(null);
  // Counts every first turn this frame has been asked for, so a request after one is used up is still a new one.
  const firstTurnCount = useRef(0);
  const firstTurnSent = useCallback((nonce: number) => setFirstTurn((cur) => (cur?.nonce === nonce ? null : cur)), []);
  const [signInEpoch, setSignInEpoch] = useState(0);
  const [panel, setPanel] = useState<Panel>({ kind: 'loading' });
  // THE CHECK'S SCRIPT LOADS WHILE THE NOTICE IS READ (`preloadCaptcha`), not after the click. A test's solver loads nothing.
  useEffect(() => {
    if (panel.kind === 'notice' && !deps.captcha) preloadCaptcha();
  }, [panel.kind, deps.captcha]);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLElement | null>(null);
  const captchaRef = useRef<HTMLDivElement | null>(null);
  const wasOpen = useRef(false);
  const visitRef = useRef<GuestVisit | null>(deps.visit ?? null);
  const popOutRef = useRef<PopOutHandle | null>(null);
  // A GUEST VISIT THAT RAN OUT STARTS AGAIN BY ITSELF: a visitor who accepted this notice is not shown "ended" and a button. The new
  // visit starts once the panel is open (its check may need to be seen), at most once per page, so a start the server keeps refusing
  // settles on its refusal instead of looping. A changed notice is shown again, because accepting it is the visitor's to do.
  const restartPending = useRef(false);
  const restartedOnce = useRef(false);
  const restartsInstead = useCallback((code: RefusalCode): boolean => {
    if (mode !== 'guest' || !OVER.has(code) || restartedOnce.current || acceptedNotice() !== guestNoticeVersion()) return false;
    restartedOnce.current = true;
    restartPending.current = true;
    visitRef.current?.forget();
    setPanel({ kind: 'starting' });
    return true;
  }, [mode]);
  const onRefused = useCallback((r: WidgetRefusal) => {
    if (restartsInstead(r.code)) return;
    setPanel({ kind: 'refused', code: r.code, retryAfterSeconds: r.retryAfterSeconds });
  }, [restartsInstead]);

  // ── the session ───────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    let cancelled = false;
    // A NEW SESSION STARTS WITH NO MEETING HANDED TO IT: what the session before was handed is never this one's.
    setResumeMeeting(null);
    setOpenMeeting(null);
    // ONLY THE CURRENT SESSION'S REFUSALS ARE SHOWN: a session this run replaced may still fail to renew, and its
    // refusal never takes the panel from the session that replaced it.
    const refused = (r: WidgetRefusal) => { if (!cancelled) onRefused(r); };
    // A CANCELLED RUN WITHDRAWS ITS TAKE, so the credential the host posts next reaches the run that replaced it.
    const run = new AbortController();
    if (mode === 'signed-in') {
      if (!deps.signIn) {
        setPanel({ kind: 'unavailable' });
        return;
      }
      setPanel({ kind: 'waiting' });
      deps.signIn.onSignedOut(() => {
        // A popped-out window is served the signed-out person's credentials; it closes with their session.
        popOutRef.current?.end();
        popOutRef.current = null;
        setSignInEpoch((n) => n + 1);
      });
      signedInSession(deps.signIn, refused, undefined, run.signal).then(
        (session) => !cancelled && setPanel({ kind: 'ready', session }),
        (err: unknown) => !cancelled && setPanel(refusalOf(err)),
      );
      return () => {
        cancelled = true;
        run.abort();
      };
    }
    if (mode === 'host') {
      if (!deps.inbox) {
        setPanel({ kind: 'unavailable' });
        return;
      }
      setPanel({ kind: 'waiting' });
      hostSession(deps.inbox, refused, run.signal).then(
        (session) => !cancelled && setPanel({ kind: 'ready', session }),
        (err: unknown) => !cancelled && setPanel(refusalOf(err)),
      );
      return () => {
        cancelled = true;
        run.abort();
      };
    }
    if (!guestStartOffered()) {
      setPanel({ kind: 'unavailable' });
      return;
    }
    const visit = visitRef.current ?? new GuestVisit('ae-widget-guest', { refresh: guestRefresh });
    visitRef.current = visit;
    const offEnded = visit.onEnded((code) => { if (!restartsInstead(code)) setPanel({ kind: 'refused', code }); });
    visit.join().then((joined) => {
      if (cancelled) return;
      setPanel(joined ? { kind: 'ready', session: guestSession(visit, joined, onRefused) } : { kind: 'notice' });
    });
    return () => {
      cancelled = true;
      offEnded();
    };
  }, [mode, deps.inbox, deps.signIn, onRefused, restartsInstead, signInEpoch]);

  useEffect(() => () => {
    if (deps.visit) return;
    visitRef.current?.close();
    visitRef.current = null;
  }, [deps.visit]);

  const startGuest = useCallback(async () => {
    const visit = visitRef.current;
    if (!visit) return;
    setPanel({ kind: 'starting' });
    let captchaToken: string;
    try {
      captchaToken = await (deps.captcha ?? turnstileSolver)(captchaRef.current!, guestCaptchaSiteKey(), i18n.language);
    } catch {
      setPanel({ kind: 'refused', code: 'captcha_failed' });
      return;
    }
    try {
      const started = await (deps.guestStart ?? defaultGuestStart)(captchaToken, guestNoticeVersion());
      visit.open(started);
      rememberNotice(guestNoticeVersion());
      setPanel({ kind: 'ready', session: guestSession(visit, started, onRefused) });
    } catch (err) {
      setPanel(refusalOf(err));
    }
  }, [deps.captcha, deps.guestStart, i18n.language, onRefused]);

  // ── the visit carrying over ───────────────────────────────────────────────────────────────────
  const paths = mode === 'guest' ? guestUpgradePaths() : new Set<'bind' | 'claim'>();
  const contact = deps.contact === undefined ? contactRoute() : deps.contact;
  const sessionNow = panel.kind === 'ready' || panel.kind === 'continued' ? panel.session : null;
  const registration = useRegistration(sessionNow, deps.register, onRefused);
  // THE HAND-OFF (path A). The tab is opened at once, inside the click, so no popup blocker stands in the
  // way; it is sent to the sign-in once the refresh has minted the nonce. The secret stays in this closure
  // and goes only to that tab, when it asks (`answerHandOff`).
  const tabRef = useRef<Window | null>(null);
  const stopAnswering = useRef<(() => void) | null>(null);
  useEffect(() => () => stopAnswering.current?.(), []);
  const openTab = useCallback((url: string) => (deps.openTab ?? ((u: string) => window.open(u, HANDOFF_WINDOW)))(url), [deps.openTab]);
  const signIn = useCallback((session: WidgetSession) => {
    const visit = visitRef.current;
    if (!visit?.current()?.refreshToken) {
      setPanel({ kind: 'refused', code: 'ended' });
      return;
    }
    tabRef.current = openTab('about:blank');
    void (async () => {
      try {
        const secret = newHandOffSecret();
        const nonce = await visit.handOff(await handOffSecretHash(secret));
        const destination = bindDestination(guestSignInUrl(), nonce);
        stopAnswering.current?.();
        stopAnswering.current = answerHandOff(() => tabRef.current, new URL(guestSignInUrl()).origin, nonce, secret);
        if (tabRef.current) tabRef.current.location.href = destination;
        setPanel({ kind: 'continued', session, destination });
      } catch (err) {
        tabRef.current?.close();
        tabRef.current = null;
        setPanel(refusalOf(err));
      }
    })();
  }, [openTab]);
  const reopenSignIn = useCallback((destination: string) => {
    tabRef.current = openTab(destination);
  }, [openTab]);

  // The popped-out window closed: the conversation is here again, with the meeting it hands back.
  const poppedBack = useCallback((meeting: MeetingHandoff | null) => {
    popOutRef.current = null;
    forgetPoppedOut();
    setPanel((cur) => (cur.kind === 'poppedOut' ? { kind: 'ready', session: cur.session } : cur));
    takeBack(meeting);
  }, [takeBack]);

  // ── pop-out: the frame keeps the session and the popped-out window asks it for what it needs ──
  useEffect(() => () => popOutRef.current?.stop(), []);
  const popOut = useCallback((session: WidgetSession) => {
    const url = new URL(window.location.href);
    url.searchParams.set('popout', '1');
    const current = liveRef.current;
    const popup = window.open(url.toString(), POPOUT_WINDOW, current ? 'popup,width=960,height=720' : 'popup,width=460,height=720');
    if (!popup) return;
    // THE MEETING GOES WITH IT: this frame leaves before the window joins, so the person is never in it twice.
    current?.leave();
    onLive(null);
    setFull(false);
    popOutRef.current = servePopOut(popup, session, poppedBack, { meeting: current?.handoff ?? null });
    rememberPoppedOut(session.userArn);
    setPanel({ kind: 'poppedOut', session });
  }, [onLive, poppedBack]);
  // A WINDOW AN EARLIER PAGE OF THIS TAB POPPED OUT, found by its name on the person's click: re-attached to this frame,
  // or, where it is gone (the browser hands back a new blank window), the conversation is here again.
  const reconnect = useCallback((session: WidgetSession) => {
    const found = window.open('', POPOUT_WINDOW);
    let blank = !found;
    try { blank = blank || found!.location.href === 'about:blank'; } catch { /* not ours to read: it is the window */ }
    if (blank) {
      found?.close();
      forgetPoppedOut();
      setPanel({ kind: 'ready', session });
      return;
    }
    popOutRef.current = servePopOut(found!, session, poppedBack, { reattach: true });
    rememberPoppedOut(session.userArn);
    setPanel({ kind: 'poppedOut', session });
  }, [poppedBack]);
  // ASKED BACK: the window hands back the meeting it is in as it closes (`servePopOut`'s `onClosed`).
  const bringBack = useCallback((session: WidgetSession) => {
    popOutRef.current?.close();
    setPanel({ kind: 'ready', session });
  }, []);

  // ── the meeting across the host site's pages ──────────────────────────────────────────────────
  const sessionArn = panel.kind === 'ready' ? panel.session.userArn : null;
  // RECORDED WHILE THE PERSON IS IN IT, as it is and in the window it is in, and refreshed every minute.
  const forgetSoon = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (!live || !sessionArn) return undefined;
    if (forgetSoon.current) { clearTimeout(forgetSoon.current); forgetSoon.current = null; }
    const beat = () => recordMeeting(sessionArn, live.handoff, { open, expanded, full });
    beat();
    const timer = setInterval(beat, RECORD_BEAT_MS);
    return () => clearInterval(timer);
  }, [live, sessionArn, open, expanded, full]);
  // LEFT HERE, it is forgotten; a beat later, so a page unloading (which leaves too) releases it instead.
  const hadLive = useRef(false);
  useEffect(() => {
    if (live) { hadLive.current = true; return; }
    if (!hadLive.current) return;
    hadLive.current = false;
    forgetSoon.current = setTimeout(() => { forgetSoon.current = null; forgetMeeting(); }, 0);
  }, [live]);
  // THE PAGE UNLOADING: the meeting is released for the next page, and a popped-out window told to wait for it.
  const rememberPoppedOutFor = useRef<(() => void) | null>(null);
  useEffect(() => {
    rememberPoppedOutFor.current = panel.kind === 'poppedOut' ? () => rememberPoppedOut(panel.session.userArn) : null;
  }, [panel]);
  useEffect(() => {
    const onPageHide = () => {
      if (liveRef.current || forgetSoon.current) {
        if (forgetSoon.current) { clearTimeout(forgetSoon.current); forgetSoon.current = null; }
        releaseMeeting();
      }
      if (popOutRef.current) {
        popOutRef.current.release();
        popOutRef.current = null;
        // Remembered as of now, so the window to reconnect to is looked for within the wait from this page load.
        rememberPoppedOutFor.current?.();
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);
  // THE FIRST PAGE AFTER: once the person's session is ready, the meeting their last page left is rejoined, in the window
  // it was in, and a window it popped out is looked for.
  const resumedFor = useRef<string | null>(null);
  useEffect(() => {
    if (panel.kind !== 'ready' || resumedFor.current === panel.session.userArn) return;
    resumedFor.current = panel.session.userArn;
    const session = panel.session;
    if (poppedOutToFind(session.userArn)) {
      setOpen(true);
      setPanel({ kind: 'poppedOut', session, lost: true });
      return;
    }
    if (!widgetServesMeetings(session)) return;
    const resume = meetingToResume(session.userArn);
    if (!resume) return;
    // The meeting rejoins whether or not the panel was open: a closed panel keeps it connected behind the launcher.
    setOpen(resume.window.open);
    setFull(resume.window.full);
    takeBack(resume.handoff);
  }, [panel, takeBack]);

  // ── a meeting ringing for the person ──────────────────────────────────────────────────────────
  // HEARD WHILE THE SESSION IS THIS FRAME'S, popped out included: the frame holds the socket either way.
  const ringSession = panel.kind === 'ready' || panel.kind === 'poppedOut' ? panel.session : null;
  const { ring, answer } = useWidgetRing(ringSession, !!ringSession && widgetServesMeetings(ringSession));
  // AN INCOMING MEETING OPENS THE WIDGET, and one window of the person's rings aloud.
  useEffect(() => {
    if (!ring) return undefined;
    setOpen(true);
    return ringInOneTab(startRingTone);
  }, [ring]);
  const joinRing = useCallback(() => {
    if (!ring || !ringSession) return;
    answer('ringAnswered');
    // A conversation in another window comes back here, where the meeting opens.
    if (panel.kind === 'poppedOut') bringBack(ringSession);
    setExpanded(true);
    setOpenMeeting({ channelArn: ring.channelArn, nonce: ++handoffCount.current });
  }, [ring, ringSession, answer, panel.kind, bringBack]);

  const hostCommands = deps.commands;
  useEffect(() => {
    if (!hostCommands) return;
    return hostCommands((conversationArn, text) => {
      setOpen(true);
      if (conversationArn) setOpenRequest((cur) => ({ conversationArn, nonce: (cur?.nonce ?? 0) + 1 }));
      if (text) setFirstTurn({ text, nonce: ++firstTurnCount.current, ...(conversationArn ? { conversationArn } : {}) });
    });
  }, [hostCommands]);

  useEffect(() => {
    if (!open || panel.kind !== 'starting' || !restartPending.current) return;
    restartPending.current = false;
    void startGuest();
  }, [open, panel.kind, startGuest]);

  const reload = useCallback(() => {
    visitRef.current?.forget();
    setPanel({ kind: 'notice' });
  }, []);

  // ── open and close, and where focus goes ──────────────────────────────────────────────────────
  useEffect(() => {
    if (open) setUnread(false);
  }, [open]);

  useEffect(() => {
    deps.onOpenChange?.(open, expanded, open && full);
    if (open) {
      const target = panelRef.current?.querySelector<HTMLElement>('textarea, button.aeaw__action, [tabindex="0"]');
      (target ?? panelRef.current)?.focus();
    } else if (wasOpen.current) {
      launcherRef.current?.focus();
    }
    wasOpen.current = open;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, expanded, full]);

  const close = useCallback(() => setOpen(false), []);
  const ready = panel.kind === 'ready';
  const launcherLabel = open ? t('widget.close') : ring ? t('widget.launcherRinging') : inMeeting ? t('widget.launcherInMeeting') : unread ? t('widget.launcherUnread') : t('widget.launcher');

  return (
    // ON A PHONE the open panel is the whole screen, edge to edge. The loader says so (`phone=1`): inside the frame a width query
    // reads the frame's own width, which is narrow on every desktop too, and would strip the panel's edge there.
    <div className={onAPhone() ? 'aeaw aeaw--phone' : 'aeaw'} lang={i18n.language}>
      <section
          id="aeaw-panel"
          ref={panelRef}
          className="aeaw__window"
          role="dialog"
          aria-labelledby="aeaw-title"
          hidden={!open}
          tabIndex={-1}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.stopPropagation();
              close();
            }
          }}
        >
          <PanelHeader
            titleId="aeaw-title"
            title={t('widget.panelTitle')}
            onMinimize={close}
            expanded={expanded}
            onToggleExpand={() => setExpanded((e) => !e)}
            onPopOut={ready ? () => popOut(panel.session) : undefined}
          />
          <div className="aeaw__body">
            {ring && (
              <div className="aeaw__ring" role="alertdialog" aria-live="assertive" aria-labelledby="aeaw-ring-text">
                <span id="aeaw-ring-text" className="aeaw__ring-text">{t('widget.meeting.ringing')}</span>
                <div className="aeaw__ring-actions">
                  <button type="button" className="aeaw__action" onClick={joinRing}>{t('meeting.join')}</button>
                  <button type="button" className="aeaw__link-button" onClick={() => answer('ringDismissed')}>{t('meeting.dismiss')}</button>
                </div>
              </div>
            )}
            {panel.kind === 'ready' && (
              <ConversationHome
                session={panel.session}
                visible={open}
                onUnreadChange={setUnread}
                Conversation={deps.Conversation}
                registration={panel.session.kind === 'guest' ? registration : undefined}
                openRequest={openRequest}
                firstTurn={firstTurn}
                onFirstTurnSent={firstTurnSent}
                onMeetingView={(shown) => { if (shown) setExpanded(true); else setFull(false); }}
                meetingWindow={meetingWindow}
                resumeMeeting={resumeMeeting}
                openMeeting={openMeeting}
                onResumeMeetingTaken={resumeMeetingTaken}
                onOpenMeetingTaken={openMeetingTaken}
              />
            )}
            {panel.kind === 'ready' && panel.session.kind === 'guest' && (
              <CarryOverBar paths={paths} onSignIn={() => signIn(panel.session)} register={registration} />
            )}
            {panel.kind === 'poppedOut' && !panel.lost && (
              <section className="aeaw__keep" role="status" aria-labelledby="aeaw-popped-title">
                <h3 id="aeaw-popped-title" className="aeaw__notice-title">{t('widget.window.poppedTitle')}</h3>
                <p className="aeaw__notice-body">{t('widget.window.poppedBody')}</p>
                <button type="button" className="aeaw__action" onClick={() => bringBack(panel.session)}>{t('widget.window.bringBack')}</button>
              </section>
            )}
            {panel.kind === 'poppedOut' && panel.lost && (
              <section className="aeaw__keep" role="status" aria-labelledby="aeaw-lost-title">
                <h3 id="aeaw-lost-title" className="aeaw__notice-title">{t('widget.window.lostTitle')}</h3>
                <p className="aeaw__notice-body">{t('widget.window.lostBody')}</p>
                <button type="button" className="aeaw__action" onClick={() => reconnect(panel.session)}>{t('widget.window.reconnect')}</button>
              </section>
            )}
            {panel.kind === 'continued' && (
              <SigningIn onOpen={() => reopenSignIn(panel.destination)} onBack={() => setPanel({ kind: 'ready', session: panel.session })} />
            )}
            {panel.kind === 'notice' && <Notice version={guestNoticeVersion()} onAccept={() => void startGuest()} busy={false} />}
            {panel.kind === 'starting' && <Notice version={guestNoticeVersion()} onAccept={() => undefined} busy />}
            {panel.kind === 'waiting' && <p className="aeaw__hint" role="status">{t('widget.waitingForHost')}</p>}
            {panel.kind === 'loading' && <p className="aeaw__hint" role="status">{t('widget.status.connecting')}</p>}
            {panel.kind === 'unavailable' && <p className="aeaw__hint">{t('widget.noGuestStart')}</p>}
            {panel.kind === 'refused' && (
              <Refusal
                code={panel.code}
                retryAfterSeconds={panel.retryAfterSeconds}
                onRetry={mode === 'guest' ? () => setPanel({ kind: 'notice' }) : undefined}
                onReload={mode === 'guest' ? reload : undefined}
                contact={contact}
              />
            )}
            {/* The captcha renders here, inside the panel, when Turnstile needs an interaction. */}
            <div ref={captchaRef} className="aeaw__captcha" />
          </div>
        </section>
      <button
        ref={launcherRef}
        type="button"
        className={ring ? 'aeaw__launcher aeaw__launcher--ringing' : inMeeting ? 'aeaw__launcher aeaw__launcher--meeting' : 'aeaw__launcher'}
        aria-expanded={open}
        aria-controls="aeaw-panel"
        aria-label={launcherLabel}
        onClick={() => setOpen((o) => !o)}
      >
        {!open && inMeeting && <span className="aeaw__meeting-badge" aria-hidden="true" />}
        {!open && !inMeeting && unread && <span className="aeaw__unread-badge" aria-hidden="true" />}
        <svg viewBox="0 0 24 24" width="22" height="22" fill="none" aria-hidden="true">
          <path d="M4 5h16v10H8l-4 4V5z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" />
        </svg>
      </button>
    </div>
  );
}
