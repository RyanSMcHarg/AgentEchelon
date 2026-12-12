/**
 * THE PANEL AROUND A MEETING: what the launcher says while the person is in one, the frame filling the page for it, and
 * the meeting going with a popped-out window and coming back.
 *
 * The panel's views are faked: they report a meeting as the meeting view does (`meetingWindow.onLive`) and show what
 * was handed to them (`resumeMeeting`). The meeting itself is tested in `meeting/meetingInTheWidget.test.tsx`.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { renderWidget } from '../test/render';
import { GuestVisit } from '../session/refreshLeader';
import { SignInTokenInbox } from '../session/signIn';
import type { WidgetSession } from '../session/widgetSession';
import type { LiveMeeting, MeetingHandoff } from '../meeting/handoff';
import en from '../locales/en.json';

// The person API's base, which a deployment's own .env names and CI has none of.
vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com');

const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1';
const USER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/u1';
const handoff: MeetingHandoff = { channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/meeting-1', title: 'Project', muted: true, cameraOn: false };
const leave = vi.fn();

// WHAT EACH MOUNT OF THE PANEL'S LIST ACTED ON, as the real list does: a hand-off or a ring answer, once per nonce, handed
// back as taken; and the session it was given.
const seen = vi.hoisted(() => ({ resumed: [] as string[], opened: [] as string[], sessions: [] as unknown[] }));
vi.mock('./ConversationHome', async () => {
  const { useEffect, useState } = await import('react');
  return {
    ConversationHome: ({ session, meetingWindow, resumeMeeting, onMeetingView, openMeeting, onResumeMeetingTaken, onOpenMeetingTaken }: {
      session: unknown;
      openMeeting?: { channelArn: string; nonce: number } | null;
      meetingWindow?: { full?: boolean; onToggleFull?: () => void; onLive?: (live: LiveMeeting | null) => void };
      resumeMeeting?: { handoff: MeetingHandoff; nonce: number } | null;
      onMeetingView?: (shown: boolean) => void;
      onResumeMeetingTaken?: (nonce: number) => void;
      onOpenMeetingTaken?: (nonce: number) => void;
    }) => {
      const [resumed, setResumed] = useState<MeetingHandoff | null>(null);
      const [opened, setOpened] = useState<string | null>(null);
      useEffect(() => { seen.sessions.push(session); }, [session]);
      useEffect(() => {
        if (!resumeMeeting) return;
        seen.resumed.push(resumeMeeting.handoff.channelArn);
        setResumed(resumeMeeting.handoff);
        onResumeMeetingTaken?.(resumeMeeting.nonce);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per hand-off, as the real list
      }, [resumeMeeting?.nonce]);
      useEffect(() => {
        if (!openMeeting) return;
        seen.opened.push(openMeeting.channelArn);
        setOpened(openMeeting.channelArn);
        onOpenMeetingTaken?.(openMeeting.nonce);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per answer, as the real list
      }, [openMeeting?.nonce]);
      return (
        <div>
          <button type="button" onClick={() => { onMeetingView?.(true); meetingWindow?.onLive?.({ handoff, leave }); }}>join</button>
          <button type="button" onClick={() => { meetingWindow?.onLive?.(null); onMeetingView?.(false); }}>end</button>
          <button type="button" onClick={meetingWindow?.onToggleFull}>full</button>
          {opened && <p>opened {opened.split('/').pop()}</p>}
          {resumed && <p>resumed {resumed.channelArn.split('/').pop()} muted={String(resumed.muted)}</p>}
        </div>
      );
    },
  };
});

// THE SESSION MAY HOLD A MEETING unless a test says otherwise: the panel's views are faked, whoever the session is.
let serves = true;
vi.mock('../meeting/servesMeetings', () => ({ widgetServesMeetings: () => serves }));

// THE RING, as the socket would deliver it: none unless a test rings.
let ringNow: { channelArn: string; endsAt: number } | null = null;
const answer = vi.fn((_: string) => { ringNow = null; });
vi.mock('../meeting/useWidgetRing', () => ({ useWidgetRing: () => ({ ring: ringNow, answer }) }));

const { WidgetApp } = await import('./WidgetApp');

/** The launcher, which shares its closing name with the panel header's minimize control. */
const launcherButton = () => document.querySelector<HTMLButtonElement>('button.aeaw__launcher')!;

function openVisit(): GuestVisit {
  const storage = new Map<string, string>();
  const visit = new GuestVisit('test', {
    refresh: vi.fn(), channel: null, locks: null,
    storage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v), removeItem: (k: string) => void storage.delete(k) } as unknown as Storage,
  });
  const now = Math.floor(Date.now() / 1000);
  visit.open({ guestToken: 'g', guestTokenExpiresAt: now + 600, refreshToken: 'r', sessionEndsAt: now + 86400, channelArn: CHANNEL, userArn: USER });
  return visit;
}

afterEach(() => {
  serves = true;
  ringNow = null;
  answer.mockClear();
  vi.restoreAllMocks();
  leave.mockClear();
  seen.resumed.length = 0;
  seen.opened.length = 0;
  seen.sessions.length = 0;
});

describe('the launcher while the person is in a meeting', () => {
  it('says so once the panel closes, and stops saying so when the meeting ends', async () => {
    const user = userEvent.setup();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: 'join' }));
    await user.click(launcherButton());
    const launcher = screen.getByRole('button', { name: en.widget.launcherInMeeting });
    expect(launcher).toHaveClass('aeaw__launcher--meeting');
    await user.click(launcher);
    await user.click(screen.getByRole('button', { name: 'end' }));
    await user.click(launcherButton());
    expect(screen.getByRole('button', { name: en.widget.launcher })).not.toHaveClass('aeaw__launcher--meeting');
  });
});

describe('full screen', () => {
  it('tells the loader the frame fills the page, only while the panel is open, and ends with the meeting', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), onOpenChange }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: 'join' }));
    await user.click(screen.getByRole('button', { name: 'full' }));
    expect(onOpenChange).toHaveBeenLastCalledWith(true, true, true);
    await user.click(launcherButton());
    expect(onOpenChange).toHaveBeenLastCalledWith(false, true, false);
    await user.click(screen.getByRole('button', { name: en.widget.launcherInMeeting }));
    expect(onOpenChange).toHaveBeenLastCalledWith(true, true, true);
    await user.click(screen.getByRole('button', { name: 'end' }));
    expect(onOpenChange).toHaveBeenLastCalledWith(true, true, false);
  });
});

describe('a meeting goes with a popped-out window', () => {
  it('the frame leaves before the window opens on it, and hands it the meeting as it was', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn() };
    const order: string[] = [];
    leave.mockImplementation(() => order.push('left'));
    vi.spyOn(window, 'open').mockImplementation((() => { order.push('opened'); return popup; }) as unknown as typeof window.open);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: 'join' }));
    await user.click(screen.getByRole('button', { name: en.widget.window.popOut }));
    // Opened inside the click, so no popup blocker stands in the way, and left before the window can join.
    expect(order).toEqual(['opened', 'left']);
    expect(await screen.findByText(en.widget.window.poppedTitle)).toBeInTheDocument();
    // The window says hello once it loads; the frame answers with the session and the meeting.
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'ae:popout-hello' }, origin: window.location.origin, source: popup as unknown as Window }));
    });
    expect(popup.postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'ae:popout-session', meeting: handoff }), window.location.origin);
  });

  it('the window closing hands the meeting back, and the panel joins it as it came', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    await screen.findByText(en.widget.window.poppedTitle);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'ae:popout-closed', meeting: handoff }, origin: window.location.origin, source: popup as unknown as Window }));
    });
    expect(await screen.findByText('resumed meeting-1 muted=true')).toBeInTheDocument();
  });

  it('DENY: a hand-off is taken once, so the list mounting again after another pop-out rejoins nothing', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    const closed = (meeting: MeetingHandoff | null) => act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'ae:popout-closed', meeting }, origin: window.location.origin, source: popup as unknown as Window }));
    });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    await screen.findByText(en.widget.window.poppedTitle);
    closed(handoff);
    expect(await screen.findByText('resumed meeting-1 muted=true')).toBeInTheDocument();
    // Popped out again with no meeting, and back with none: the list mounts again and is handed nothing.
    await user.click(screen.getByRole('button', { name: en.widget.window.popOut }));
    await screen.findByText(en.widget.window.poppedTitle);
    closed(null);
    await screen.findByRole('button', { name: 'join' });
    expect(screen.queryByText(/resumed/)).toBeNull();
    expect(seen.resumed).toEqual([handoff.channelArn]);
  });
});

describe('across the host site\'s pages', () => {
  /** The host page loads another: this frame's page unloads, and the next page's frame starts from what it remembered. */
  function nextPage(unmount: () => void) {
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    unmount();
  }

  it('the next page rejoins the meeting as it was, in the window it was in', async () => {
    const user = userEvent.setup();
    const first = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: 'join' }));
    nextPage(first.unmount);
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    expect(await screen.findByText('resumed meeting-1 muted=true')).toBeInTheDocument();
    expect(launcherButton()).toHaveAttribute('aria-expanded', 'true');
  });

  it('DENY: a meeting the person left is not rejoined by the next page', async () => {
    const user = userEvent.setup();
    const first = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: 'join' }));
    await user.click(screen.getByRole('button', { name: 'end' }));
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    nextPage(first.unmount);
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await screen.findByRole('button', { name: 'join' });
    expect(screen.queryByText(/resumed/)).toBeNull();
  });

  it('DENY: a session that may hold no meeting rejoins none', async () => {
    const user = userEvent.setup();
    const first = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: 'join' }));
    nextPage(first.unmount);
    serves = false;
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await screen.findByRole('button', { name: 'join' });
    expect(screen.queryByText(/resumed/)).toBeNull();
  });

  it('the panel stays as the person left it, with no meeting', async () => {
    const user = userEvent.setup();
    const first = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    nextPage(first.unmount);
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    expect(launcherButton()).toHaveAttribute('aria-expanded', 'true');
  });

  it('a popped-out window is told to wait, and the next page reconnects to it on the person\'s click', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn(), location: { href: 'https://widget.example.com/?popout=1' } };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    const first = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    await screen.findByText(en.widget.window.poppedTitle);
    nextPage(first.unmount);
    expect(popup.postMessage).toHaveBeenCalledWith({ type: 'ae:popout-opener-gone' }, window.location.origin);
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    expect(await screen.findByText(en.widget.window.lostTitle)).toBeInTheDocument();
    // Looked for only on the click, so no popup blocker stands in the way and no window opens unasked.
    expect(vi.mocked(window.open)).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole('button', { name: en.widget.window.reconnect }));
    expect(vi.mocked(window.open)).toHaveBeenLastCalledWith('', 'ae-widget-popout');
    expect(popup.postMessage).toHaveBeenLastCalledWith({ type: 'ae:popout-reattach' }, window.location.origin);
    expect(await screen.findByText(en.widget.window.poppedTitle)).toBeInTheDocument();
  });

  it('a popped-out window that is gone: the conversation is here again', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn(), location: { href: 'https://widget.example.com/?popout=1' } };
    const blank = { postMessage: vi.fn(), close: vi.fn(), location: { href: 'about:blank' } };
    vi.spyOn(window, 'open').mockReturnValueOnce(popup as unknown as Window).mockReturnValueOnce(blank as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    const first = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(screen.getByRole('button', { name: en.widget.launcher }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    nextPage(first.unmount);
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(await screen.findByRole('button', { name: en.widget.window.reconnect }));
    // The browser handed back a new blank window: it is closed, never left standing, and the panel holds the conversation.
    expect(blank.close).toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'join' })).toBeInTheDocument();
  });
});

describe('a meeting calling the person', () => {
  it('opens the widget, shows the call, and Join opens its meeting at the pre-join check', async () => {
    const user = userEvent.setup();
    const view = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await screen.findByRole('button', { name: en.widget.launcher });
    ringNow = { channelArn: handoff.channelArn, endsAt: Date.now() + 10_000 };
    view.rerenderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    const call = await screen.findByRole('alertdialog');
    expect(call).toHaveTextContent(en.widget.meeting.ringing);
    expect(launcherButton()).toHaveAttribute('aria-expanded', 'true');
    await user.click(screen.getByRole('button', { name: 'Join meeting' }));
    expect(answer).toHaveBeenCalledWith('ringAnswered');
    expect(await screen.findByText('opened meeting-1')).toBeInTheDocument();
  });

  it('DENY: a ring answered is taken once, so the list mounting again opens nothing', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    const view = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await screen.findByRole('button', { name: en.widget.launcher });
    ringNow = { channelArn: handoff.channelArn, endsAt: Date.now() + 10_000 };
    view.rerenderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await user.click(await screen.findByRole('button', { name: 'Join meeting' }));
    expect(await screen.findByText('opened meeting-1')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: en.widget.window.popOut }));
    await screen.findByText(en.widget.window.poppedTitle);
    act(() => {
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'ae:popout-closed', meeting: null }, origin: window.location.origin, source: popup as unknown as Window }));
    });
    await screen.findByRole('button', { name: 'join' });
    expect(screen.queryByText(/opened/)).toBeNull();
    expect(seen.opened).toEqual([handoff.channelArn]);
  });

  it('the launcher says a meeting is calling while the panel is closed, and Dismiss answers it', async () => {
    const user = userEvent.setup();
    const view = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await screen.findByRole('button', { name: en.widget.launcher });
    ringNow = { channelArn: handoff.channelArn, endsAt: Date.now() + 10_000 };
    view.rerenderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit() }} />);
    await screen.findByRole('alertdialog');
    await user.click(launcherButton());
    expect(launcherButton()).toHaveAccessibleName(en.widget.launcherRinging);
    expect(launcherButton()).toHaveClass('aeaw__launcher--ringing');
    await user.click(launcherButton());
    await user.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(answer).toHaveBeenCalledWith('ringDismissed');
  });
});

describe('a session another sign-in replaced', () => {
  it('DENY: its failing renewal never takes the panel from the session that replaced it', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com/');
    let refuse = false;
    // Every credential the exchange vends is already past its renewal, so the next call on a session renews it.
    vi.stubGlobal('fetch', vi.fn(async () => (refuse
      ? new Response(JSON.stringify({}), { status: 403 })
      : new Response(JSON.stringify({ userArn: USER, credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't', Expiration: '2000-01-01T00:00:00Z' } }), { status: 200 }))));
    const listeners = new Set<(e: MessageEvent) => void>();
    const parent = { postMessage: vi.fn() };
    const win = { parent, addEventListener: (_: 'message', l: (e: MessageEvent) => void) => void listeners.add(l), removeEventListener: () => undefined };
    const post = (data: unknown) => { for (const l of listeners) l({ data, origin: 'https://www.example.com', source: parent } as unknown as MessageEvent); };
    const inbox = new SignInTokenInbox(new Set(['https://www.example.com']), win);
    try {
      renderWidget(<WidgetApp mode="signed-in" deps={{ signIn: inbox }} />);
      await user.click(screen.getByRole('button', { name: en.widget.launcher }));
      await act(async () => post({ type: 'ae:sign-in-token', token: 'a.b.c' }));
      await screen.findByRole('button', { name: 'join' });
      const replaced = seen.sessions[0] as WidgetSession;
      await act(async () => post({ type: 'ae:sign-out' }));
      await act(async () => post({ type: 'ae:sign-in-token', token: 'd.e.f' }));
      await waitFor(() => expect(seen.sessions).toHaveLength(2));
      refuse = true;
      await act(async () => { await replaced.credentials().catch(() => undefined); });
      expect(screen.getByRole('button', { name: 'join' })).toBeInTheDocument();
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });
});
