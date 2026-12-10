/**
 * WHAT THE FRAME REMEMBERS ACROSS THE HOST SITE'S PAGES. The frame's storage is the widget origin's, partitioned by the
 * host site: every page of that site sees it, no other site does, and a popped-out window (top level on the widget's
 * origin) does not either, which is why a pop-out is handed its meeting over `postMessage` (`session/popOut.ts`).
 *
 *  - THE MEETING THIS PERSON IS IN (localStorage, so every tab of the site sees whose it is): recorded while they are in
 *    it and refreshed every minute; released as the page unloads, which leaves the meeting. The next page in the same
 *    tab, within ten minutes and for the same person, rejoins it with the microphone, camera and window as they were.
 *    A record another tab holds is that tab's: no other tab rejoins it.
 *  - THE TAB (sessionStorage): which tab a record is, kept through the tab's page loads.
 *  - THE PANEL (sessionStorage): open and expanded, so it stays as the person left it from page to page of one tab. On a
 *    phone the panel is the whole screen, so a new page always starts with it closed: the person sees the page they came to.
 *  - A POPPED-OUT WINDOW (sessionStorage): this tab popped one out, so the next page offers to reconnect to it.
 *
 * Storage can be refused (a private window, blocked third-party storage): every read and write is guarded, and the
 * widget then simply remembers nothing across pages. A record that is malformed is none.
 */
import { handoffFrom, type MeetingHandoff } from './handoff';

/** How long after a page unloads its meeting is rejoined by the next page, and a popped-out window looked for. */
export const RESUME_WITHIN_MS = 10 * 60_000;
/** How often a meeting's record is refreshed while the person is in it. */
export const RECORD_BEAT_MS = 60_000;

const MEETING_KEY = 'ae.widget.meeting';
const TAB_KEY = 'ae.widget.tab';
const PANEL_KEY = 'ae.widget.panel';
const POPPED_KEY = 'ae.widget.popped';

export interface WindowState { open: boolean; expanded: boolean; full: boolean }

interface MeetingRecord {
  userArn: string;
  tab: string;
  handoff: MeetingHandoff;
  window: WindowState;
  beatAt: number;
  released: boolean;
}

export interface FrameStores { local: Storage | null; session: Storage | null }

function stores(): FrameStores {
  const get = (which: 'localStorage' | 'sessionStorage') => {
    try { return typeof window !== 'undefined' ? window[which] : null; } catch { return null; }
  };
  return { local: get('localStorage'), session: get('sessionStorage') };
}

function read(store: Storage | null, key: string): unknown {
  try {
    const raw = store?.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}
function write(store: Storage | null, key: string, value: unknown): void {
  try { store?.setItem(key, JSON.stringify(value)); } catch { /* remembered for this page only */ }
}
function remove(store: Storage | null, key: string): void {
  try { store?.removeItem(key); } catch { /* nothing to forget */ }
}

/** This tab's id, kept through its page loads. */
export function thisTab(s: FrameStores = stores()): string {
  const kept = read(s.session, TAB_KEY);
  if (typeof kept === 'string' && kept) return kept;
  const id = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  write(s.session, TAB_KEY, id);
  return id;
}

function windowFrom(v: unknown): WindowState {
  const w = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  return { open: w.open === true, expanded: w.expanded === true, full: w.full === true };
}

function meetingRecord(s: FrameStores): MeetingRecord | null {
  const v = read(s.local, MEETING_KEY) as Record<string, unknown> | null;
  if (!v || typeof v !== 'object') return null;
  const handoff = handoffFrom(v.handoff);
  if (!handoff || typeof v.userArn !== 'string' || typeof v.tab !== 'string' || typeof v.beatAt !== 'number') return null;
  return { userArn: v.userArn, tab: v.tab, handoff, window: windowFrom(v.window), beatAt: v.beatAt, released: v.released === true };
}

/** This tab's person is in this meeting now, in this window. */
export function recordMeeting(userArn: string, handoff: MeetingHandoff, window: WindowState, now = Date.now(), s: FrameStores = stores()): void {
  write(s.local, MEETING_KEY, { userArn, tab: thisTab(s), handoff, window, beatAt: now, released: false });
}

/** The page is unloading, which leaves the meeting: the next page of this tab may rejoin it. */
export function releaseMeeting(now = Date.now(), s: FrameStores = stores()): void {
  const rec = meetingRecord(s);
  if (!rec || rec.tab !== thisTab(s)) return;
  write(s.local, MEETING_KEY, { ...rec, beatAt: now, released: true });
}

/** The person left the meeting here (or it went to a popped-out window): nothing to rejoin. Only this tab's is forgotten. */
export function forgetMeeting(s: FrameStores = stores()): void {
  const rec = meetingRecord(s);
  if (rec && rec.tab === thisTab(s)) remove(s.local, MEETING_KEY);
}

/**
 * The meeting this tab's page before left as it unloaded, for this person, within the window to rejoin it; null for
 * anything else. A record past the window is forgotten.
 */
export function meetingToResume(userArn: string, now = Date.now(), s: FrameStores = stores()): { handoff: MeetingHandoff; window: WindowState } | null {
  const rec = meetingRecord(s);
  if (!rec) return null;
  if (now - rec.beatAt > RESUME_WITHIN_MS) {
    remove(s.local, MEETING_KEY);
    return null;
  }
  if (!rec.released || rec.tab !== thisTab(s) || rec.userArn !== userArn) return null;
  return { handoff: rec.handoff, window: rec.window };
}

/**
 * Whether the person is on a phone, where the open panel fills the screen. The frame's own viewport is only the launcher's
 * size while it is closed, so the loader says so, from the host page's width (`phone=1`, `embed.ts`).
 */
export function onAPhone(): boolean {
  try { return typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('phone') === '1'; } catch { return false; }
}

/** The panel as this tab's last page left it, closed on a phone. */
export function rememberedPanel(s: FrameStores = stores(), phone = onAPhone()): { open: boolean; expanded: boolean } | null {
  const v = read(s.session, PANEL_KEY);
  if (!v || typeof v !== 'object') return null;
  const w = windowFrom(v);
  return { open: w.open && !phone, expanded: w.expanded };
}
export function rememberPanel(panel: { open: boolean; expanded: boolean }, s: FrameStores = stores()): void {
  write(s.session, PANEL_KEY, panel);
}

/** This tab popped a window out for this person. */
export function rememberPoppedOut(userArn: string, now = Date.now(), s: FrameStores = stores()): void {
  write(s.session, POPPED_KEY, { userArn, at: now });
}
export function forgetPoppedOut(s: FrameStores = stores()): void {
  remove(s.session, POPPED_KEY);
}
/** Whether this tab's page before popped a window out for this person, recently enough to look for it. */
export function poppedOutToFind(userArn: string, now = Date.now(), s: FrameStores = stores()): boolean {
  const v = read(s.session, POPPED_KEY) as { userArn?: unknown; at?: unknown } | null;
  if (!v || v.userArn !== userArn || typeof v.at !== 'number') return false;
  if (now - v.at > RESUME_WITHIN_MS) {
    remove(s.session, POPPED_KEY);
    return false;
  }
  return true;
}
