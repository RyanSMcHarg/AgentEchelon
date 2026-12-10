/**
 * POP-OUT: the conversation in a top-level window of its own, on the widget's own origin.
 *
 * The window that popped it out (the frame) stays the holder of the session. Storage and the tab channels
 * are partitioned by the page a frame sits in, so a top-level window cannot share them; instead it asks its
 * opener, over `postMessage`, for what it needs, when it needs it: the session's short-lived credential and
 * a bearer for the person routes. The refresh credential and the host's token never leave the frame, and the
 * frame stops running the conversation while it is popped out, so one socket and one refresher serve the visit.
 *
 * Every message is checked both ways: `event.source` is the one window on the other end, and `event.origin` is
 * this origin. Every answer is posted to this origin only.
 *
 * A MEETING GOES WITH THE WINDOW (`meeting/handoff.ts`): the frame leaves it before it serves the popped-out window,
 * which joins with the microphone and camera as they were; closing that window hands it back the same way.
 *
 * THE HOST PAGE LOADING ANOTHER PAGE takes the frame away: it tells the window (`release`), which keeps what it holds
 * (a meeting goes on) and waits, asking nothing. The next page's frame finds the window by its name on the person's
 * click and re-attaches (`reattach`). The window takes a new opener only while its own is gone, and uses it only once
 * that opener's session is the same person's: any frame of the widget's origin may ask, and only the person's own is
 * served.
 */
import { handoffFrom, type MeetingHandoff } from '../meeting/handoff';
import { WidgetRefusal, type RefusalCode } from './personApi';
import type { CredentialProvider, WidgetSession } from './widgetSession';

const HELLO = 'ae:popout-hello';
const SESSION = 'ae:popout-session';
const CALL = 'ae:popout-call';
const ANSWER = 'ae:popout-answer';
const CLOSED = 'ae:popout-closed';
const CLOSE = 'ae:popout-close';
const OPENER_GONE = 'ae:popout-opener-gone';
const REATTACH = 'ae:popout-reattach';

export const POPOUT_WINDOW = 'ae-widget-popout';
/** How long the popped-out window waits for its opener before it says the session ended. */
export const POPOUT_WAIT_MS = 15_000;
/** How long a frame that asked its popped-out window to close listens for the meeting it hands back. */
export const POPOUT_CLOSE_WAIT_MS = 3_000;
/** How long a window whose frame went away waits for the next page's frame before it says the session ended. */
export const POPOUT_REATTACH_WAIT_MS = 10 * 60_000;

type CallWhat = 'credentials' | 'bearer';

export interface PopOutHandle {
  /** Ask the popped-out window to close, handing back the meeting it is in. */
  close(): void;
  /** Close it now and serve it nothing more: the session it was served has ended. */
  end(): void;
  /** This frame is going away with its page: the window keeps what it holds and waits for the next page's frame. */
  release(): void;
  stop(): void;
}

/** Serve one popped-out window from the frame that holds the session. */
export function servePopOut(
  popup: Pick<Window, 'postMessage' | 'close'>,
  session: WidgetSession,
  /** The window closed; `meeting` is the meeting it was in, which this frame takes back up. */
  onClosed: (meeting: MeetingHandoff | null) => void,
  opts: {
    target?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
    origin?: string;
    /** The meeting this frame just left, for the popped-out window to join. */
    meeting?: MeetingHandoff | null;
    /** A window an earlier page popped out, found again by its name: ask it to take this frame as its opener. */
    reattach?: boolean;
  } = {},
): PopOutHandle {
  const target = opts.target ?? window;
  const origin = opts.origin ?? window.location.origin;
  const reply = (message: unknown) => popup.postMessage(message, origin);
  const onMessage = (e: MessageEvent) => {
    if (e.source !== (popup as unknown as MessageEventSource) || e.origin !== origin) return;
    const d = e.data as { type?: unknown; id?: unknown; what?: unknown; meeting?: unknown } | null;
    if (!d) return;
    if (d.type === HELLO) {
      reply({
        type: SESSION, kind: session.kind, userArn: session.userArn, channelArn: session.channelArn, hasBearer: !!session.bearer, consoleRole: session.consoleRole,
        ...(opts.meeting ? { meeting: opts.meeting } : {}),
      });
    } else if (d.type === CALL && (d.what === 'credentials' || d.what === 'bearer')) {
      const id = d.id;
      const run: Promise<unknown> = d.what === 'credentials'
        ? session.credentials()
        : (session.bearer ? session.bearer() : Promise.reject(new WidgetRefusal('refused', 0)));
      run.then(
        (value) => reply({ type: ANSWER, id, value }),
        (err: unknown) => reply({ type: ANSWER, id, code: err instanceof WidgetRefusal ? err.code : 'unavailable' }),
      );
    } else if (d.type === CLOSED) {
      stop();
      onClosed(handoffFrom(d.meeting));
    }
  };
  target.addEventListener('message', onMessage as EventListener);
  if (opts.reattach) popup.postMessage({ type: REATTACH }, origin);
  let closeWait: ReturnType<typeof setTimeout> | null = null;
  function stop() {
    if (closeWait) { clearTimeout(closeWait); closeWait = null; }
    target.removeEventListener('message', onMessage as EventListener);
  }
  return {
    // ASKED, NOT FORCED: the window hands back the meeting it is in as it closes, so this frame listens a moment longer.
    close() {
      popup.postMessage({ type: CLOSE }, origin);
      // A window that never answers is closed once the wait is over, and the frame takes the conversation back with no meeting.
      closeWait = setTimeout(() => {
        stop();
        popup.close();
        onClosed(null);
      }, POPOUT_CLOSE_WAIT_MS);
    },
    end() {
      stop();
      popup.postMessage({ type: CLOSE }, origin);
      popup.close();
    },
    release() {
      stop();
      popup.postMessage({ type: OPENER_GONE }, origin);
    },
    stop,
  };
}

/** The popped-out window's session: everything asked of the opener. Rejects `ended` when no opener answers. */
export function sessionFromOpener(
  opener: Pick<Window, 'postMessage'> | null,
  onRefused: (r: WidgetRefusal) => void,
  opts: {
    target?: Pick<Window, 'addEventListener' | 'removeEventListener'>;
    origin?: string;
    waitMs?: number;
    /** The meeting the frame left for this window to join, told before the session resolves. */
    onMeeting?: (meeting: MeetingHandoff) => void;
    /** The frame asked this window to close: hand the meeting back, then close. Default: close. */
    onCloseAsked?: () => void;
    /** The frame went away with its page (null), or the next page's frame took its place. */
    onOpenerChange?: (opener: Pick<Window, 'postMessage'> | null) => void;
    reattachWaitMs?: number;
  } = {},
): Promise<WidgetSession> {
  const target = opts.target ?? window;
  const origin = opts.origin ?? window.location.origin;
  const waitMs = opts.waitMs ?? POPOUT_WAIT_MS;
  const reattachWaitMs = opts.reattachWaitMs ?? POPOUT_REATTACH_WAIT_MS;
  if (!opener) return Promise.reject(new WidgetRefusal('ended', 0));

  // THE OPENER NOW: the frame that popped this window out, then the frame of each page after it that re-attaches.
  let current: Pick<Window, 'postMessage'> = opener;
  // The frame went away; a candidate is a frame that asked to re-attach, not used until its session is this person's.
  let gone = false;
  let candidate: Pick<Window, 'postMessage'> | null = null;
  let goneTimer: ReturnType<typeof setTimeout> | null = null;
  let person: { kind: WidgetSession['kind']; userArn: string } | null = null;

  let nextId = 1;
  type Call = { what: CallWhat; resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> | null };
  const pending = new Map<number, Call>();
  return new Promise<WidgetSession>((resolve, reject) => {
    const ended = setTimeout(() => {
      target.removeEventListener('message', onMessage as EventListener);
      reject(new WidgetRefusal('ended', 0));
    }, waitMs);

    function endAll() {
      const refusal = new WidgetRefusal('ended', 0);
      for (const [id, call] of pending) {
        if (call.timer) clearTimeout(call.timer);
        pending.delete(id);
        call.reject(refusal);
      }
      onRefused(refusal);
    }

    // SENT NOW, or held while the frame is gone: a call is never posted to a window that is not this person's opener.
    function send(id: number, call: Call) {
      if (gone) return;
      call.timer = setTimeout(() => {
        pending.delete(id);
        const refusal = new WidgetRefusal('ended', 0);
        onRefused(refusal);
        call.reject(refusal);
      }, waitMs);
      current.postMessage({ type: CALL, id, what: call.what }, origin);
    }

    function ask<T>(what: CallWhat): Promise<T> {
      return new Promise<T>((res, rej) => {
        const id = nextId++;
        const call: Call = { what, resolve: res as (v: unknown) => void, reject: rej, timer: null };
        pending.set(id, call);
        send(id, call);
      });
    }

    function onMessage(e: MessageEvent) {
      if (e.origin !== origin) return;
      // A FRAME ASKING TO RE-ATTACH is heard only while this window's own frame is gone, and is not yet trusted.
      if (gone && (e.data as { type?: unknown } | null)?.type === REATTACH && e.source) {
        candidate = e.source as unknown as Pick<Window, 'postMessage'>;
        candidate.postMessage({ type: HELLO }, origin);
        return;
      }
      const fromCandidate = !!candidate && e.source === (candidate as unknown as MessageEventSource);
      if (!fromCandidate && e.source !== (current as unknown as MessageEventSource)) return;
      if (fromCandidate) {
        const d = e.data as { type?: unknown; kind?: unknown; userArn?: unknown } | null;
        if (d?.type !== SESSION) return;
        // THE SAME PERSON'S FRAME, or none: another person's frame is told nothing and serves nothing here.
        if (!person || d.kind !== person.kind || d.userArn !== person.userArn) {
          candidate = null;
          return;
        }
        current = candidate!;
        candidate = null;
        gone = false;
        if (goneTimer) { clearTimeout(goneTimer); goneTimer = null; }
        opts.onOpenerChange?.(current);
        for (const [id, call] of pending) send(id, call);
        return;
      }
      const d = e.data as {
        type?: unknown; id?: number; value?: unknown; code?: RefusalCode; kind?: WidgetSession['kind'];
        userArn?: string; channelArn?: string; hasBearer?: boolean; consoleRole?: WidgetSession['consoleRole']; meeting?: unknown;
      } | null;
      if (!d) return;
      if (d.type === OPENER_GONE) {
        // HELD, NOT ENDED: what this window holds goes on, and what it asks waits for the next page's frame.
        gone = true;
        for (const call of pending.values()) {
          if (call.timer) { clearTimeout(call.timer); call.timer = null; }
        }
        // Re-sent once a frame re-attaches: an answer the old frame never gave is asked again.
        goneTimer = setTimeout(endAll, reattachWaitMs);
        opts.onOpenerChange?.(null);
        return;
      }
      if (d.type === SESSION && d.kind && d.userArn) {
        if (person) return;
        person = { kind: d.kind, userArn: d.userArn };
        clearTimeout(ended);
        const meeting = handoffFrom(d.meeting);
        if (meeting) opts.onMeeting?.(meeting);
        resolve({
          kind: d.kind,
          userArn: d.userArn,
          ...(d.channelArn ? { channelArn: d.channelArn } : {}),
          credentials: (() => ask('credentials')) as CredentialProvider,
          ...(d.hasBearer ? { bearer: () => ask<string>('bearer') } : {}),
          consoleRole: d.consoleRole,
        });
      } else if (d.type === ANSWER && d.id !== undefined) {
        const call = pending.get(d.id);
        if (!call) return;
        pending.delete(d.id);
        if (call.timer) clearTimeout(call.timer);
        if (d.code) {
          const refusal = new WidgetRefusal(d.code, 0);
          onRefused(refusal);
          call.reject(refusal);
        } else {
          call.resolve(d.value);
        }
      } else if (d.type === CLOSE) {
        (opts.onCloseAsked ?? (() => window.close()))();
      }
    }
    target.addEventListener('message', onMessage as EventListener);
    opener.postMessage({ type: HELLO }, origin);
  });
}

/** Tell the frame this window is going away, so it picks the conversation back up, and the meeting this window was in. */
export function announceClosed(opener: Pick<Window, 'postMessage'> | null, origin: string = window.location.origin, meeting: MeetingHandoff | null = null): void {
  opener?.postMessage({ type: CLOSED, ...(meeting ? { meeting } : {}) }, origin);
}
