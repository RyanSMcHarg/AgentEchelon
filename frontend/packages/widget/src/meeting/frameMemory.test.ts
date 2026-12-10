/**
 * What the frame remembers across the host site's pages: the meeting the person is in, rejoined by the next page of the
 * same tab and by nothing else, the panel as it was, and a popped-out window to look for.
 */
import { describe, it, expect } from 'vitest';
import {
  forgetMeeting, forgetPoppedOut, meetingToResume, poppedOutToFind, recordMeeting, releaseMeeting, rememberedPanel,
  rememberPanel, rememberPoppedOut, RESUME_WITHIN_MS, thisTab, type FrameStores,
} from './frameMemory';

function memory(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
  };
}
/** Two tabs of one host site: one localStorage, a sessionStorage each. */
function site() {
  const local = memory();
  return { tabA: { local, session: memory() } as FrameStores, tabB: { local, session: memory() } as FrameStores };
}

const ALICE = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/alice';
const BOB = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/bob';
const handoff = { channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/meeting-1', title: 'Project', muted: true, cameraOn: false };
const windowState = { open: true, expanded: true, full: true };
const T0 = 1_000_000;

describe('the meeting across pages', () => {
  it('the next page of the same tab rejoins the meeting its last page left as it unloaded, as it was', () => {
    const { tabA } = site();
    recordMeeting(ALICE, handoff, windowState, T0, tabA);
    releaseMeeting(T0 + 1_000, tabA);
    expect(meetingToResume(ALICE, T0 + 5_000, tabA)).toEqual({ handoff, window: windowState });
  });

  it('DENY: a meeting this tab is still in is not rejoined: the page did not unload', () => {
    const { tabA } = site();
    recordMeeting(ALICE, handoff, windowState, T0, tabA);
    expect(meetingToResume(ALICE, T0 + 5_000, tabA)).toBeNull();
  });

  it('DENY: another tab of the site never rejoins it, released or not', () => {
    const { tabA, tabB } = site();
    recordMeeting(ALICE, handoff, windowState, T0, tabA);
    expect(meetingToResume(ALICE, T0 + 5_000, tabB)).toBeNull();
    releaseMeeting(T0 + 1_000, tabA);
    expect(meetingToResume(ALICE, T0 + 5_000, tabB)).toBeNull();
    // Nor does another tab release or forget it.
    forgetMeeting(tabB);
    expect(meetingToResume(ALICE, T0 + 5_000, tabA)).not.toBeNull();
  });

  it('DENY: another person signed in to the same tab is not put in it', () => {
    const { tabA } = site();
    recordMeeting(ALICE, handoff, windowState, T0, tabA);
    releaseMeeting(T0, tabA);
    expect(meetingToResume(BOB, T0 + 5_000, tabA)).toBeNull();
  });

  it('DENY: past the wait it is forgotten, not rejoined', () => {
    const { tabA } = site();
    recordMeeting(ALICE, handoff, windowState, T0, tabA);
    releaseMeeting(T0, tabA);
    expect(meetingToResume(ALICE, T0 + RESUME_WITHIN_MS + 1, tabA)).toBeNull();
    expect(meetingToResume(ALICE, T0 + 1, tabA)).toBeNull();
  });

  it('a meeting left here is forgotten', () => {
    const { tabA } = site();
    recordMeeting(ALICE, handoff, windowState, T0, tabA);
    forgetMeeting(tabA);
    releaseMeeting(T0, tabA);
    expect(meetingToResume(ALICE, T0 + 1, tabA)).toBeNull();
  });

  it('DENY: a malformed record is none', () => {
    const { tabA } = site();
    thisTab(tabA);
    tabA.local!.setItem('ae.widget.meeting', JSON.stringify({ userArn: ALICE, tab: thisTab(tabA), handoff: { ...handoff, channelArn: 'https://evil.example.com' }, beatAt: T0, released: true }));
    expect(meetingToResume(ALICE, T0 + 1, tabA)).toBeNull();
    tabA.local!.setItem('ae.widget.meeting', '{not json');
    expect(meetingToResume(ALICE, T0 + 1, tabA)).toBeNull();
  });

  it('storage refused remembers nothing and breaks nothing', () => {
    const refusing = { getItem: () => { throw new Error('denied'); }, setItem: () => { throw new Error('denied'); }, removeItem: () => { throw new Error('denied'); } } as unknown as Storage;
    const none: FrameStores = { local: refusing, session: refusing };
    expect(() => recordMeeting(ALICE, handoff, windowState, T0, none)).not.toThrow();
    expect(() => releaseMeeting(T0, none)).not.toThrow();
    expect(meetingToResume(ALICE, T0, none)).toBeNull();
    expect(rememberedPanel(none)).toBeNull();
    expect(poppedOutToFind(ALICE, T0, none)).toBe(false);
  });
});

describe('the panel and a popped-out window across pages', () => {
  it('the panel stays as the tab last left it', () => {
    const { tabA, tabB } = site();
    rememberPanel({ open: true, expanded: false }, tabA);
    expect(rememberedPanel(tabA)).toEqual({ open: true, expanded: false });
    expect(rememberedPanel(tabB)).toBeNull();
  });

  it('on a phone, where the open panel is the whole screen, a new page starts with it closed', () => {
    const { tabA } = site();
    rememberPanel({ open: true, expanded: true }, tabA);
    expect(rememberedPanel(tabA, true)).toEqual({ open: false, expanded: true });
    expect(rememberedPanel(tabA, false)).toEqual({ open: true, expanded: true });
  });

  it('a window this tab popped out is looked for by the next page, for the same person, within the wait', () => {
    const { tabA, tabB } = site();
    rememberPoppedOut(ALICE, T0, tabA);
    expect(poppedOutToFind(ALICE, T0 + 1, tabA)).toBe(true);
    expect(poppedOutToFind(ALICE, T0 + 1, tabB)).toBe(false);
    expect(poppedOutToFind(BOB, T0 + 1, tabA)).toBe(false);
    expect(poppedOutToFind(ALICE, T0 + RESUME_WITHIN_MS + 1, tabA)).toBe(false);
    rememberPoppedOut(ALICE, T0, tabA);
    forgetPoppedOut(tabA);
    expect(poppedOutToFind(ALICE, T0 + 1, tabA)).toBe(false);
  });
});
