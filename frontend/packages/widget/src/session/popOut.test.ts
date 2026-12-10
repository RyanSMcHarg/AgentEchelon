/**
 * Pop-out: the frame keeps the session and serves the popped-out window, and only that window.
 */
import { describe, it, expect, vi } from 'vitest';
import { announceClosed, POPOUT_CLOSE_WAIT_MS, servePopOut, sessionFromOpener } from './popOut';
import { WidgetRefusal } from './personApi';
import type { WidgetSession } from './widgetSession';

const ORIGIN = 'https://widget.example.com';

function target() {
  const listeners = new Set<(e: MessageEvent) => void>();
  return {
    addEventListener: (_: string, l: EventListenerOrEventListenerObject) => void listeners.add(l as (e: MessageEvent) => void),
    removeEventListener: (_: string, l: EventListenerOrEventListenerObject) => void listeners.delete(l as (e: MessageEvent) => void),
    fire: (data: unknown, source: unknown, origin = ORIGIN) => { for (const l of [...listeners]) l({ data, source, origin } as unknown as MessageEvent); },
    size: () => listeners.size,
  };
}

const session: WidgetSession = {
  kind: 'guest',
  userArn: 'arn:user/visitor',
  channelArn: 'arn:channel/c1',
  credentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' }),
  bearer: async () => 'guest-token',
};

/** A frame and a popped-out window wired to each other, as a browser would for one origin. */
function pair() {
  const frameSide = target();
  const popupSide = target();
  const opener = { postMessage: vi.fn((m: unknown) => frameSide.fire(m, popup)) };
  const popup = { postMessage: vi.fn((m: unknown) => popupSide.fire(m, opener)), close: vi.fn() };
  return { frameSide, popupSide, popup, opener };
}

describe('pop-out', () => {
  it('gives the popped-out window the session, and credentials and a bearer on demand', async () => {
    const { frameSide, popupSide, popup, opener } = pair();
    servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN });
    const joined = await sessionFromOpener(opener, vi.fn(), { target: popupSide, origin: ORIGIN });
    expect(joined).toMatchObject({ kind: 'guest', userArn: 'arn:user/visitor', channelArn: 'arn:channel/c1' });
    await expect(joined.credentials()).resolves.toMatchObject({ accessKeyId: 'a' });
    await expect(joined.bearer!()).resolves.toBe('guest-token');
  });

  it('answers only the window it opened, on its own origin', () => {
    const { frameSide, popup } = pair();
    servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN });
    frameSide.fire({ type: 'ae:popout-hello' }, { postMessage() {} });
    frameSide.fire({ type: 'ae:popout-hello' }, popup, 'https://evil.example.com');
    expect(popup.postMessage).not.toHaveBeenCalled();
  });

  it('carries a refusal to the popped-out window', async () => {
    const { frameSide, popupSide, popup, opener } = pair();
    const failing = { ...session, credentials: async () => { throw new WidgetRefusal('ended', 401); } };
    servePopOut(popup, failing, vi.fn(), { target: frameSide, origin: ORIGIN });
    const onRefused = vi.fn();
    const joined = await sessionFromOpener(opener, onRefused, { target: popupSide, origin: ORIGIN });
    await expect(joined.credentials()).rejects.toMatchObject({ code: 'ended' });
    expect(onRefused).toHaveBeenCalledTimes(1);
  });

  it('hears the window closing and stops serving it', () => {
    const { frameSide, popup } = pair();
    const onClosed = vi.fn();
    servePopOut(popup, session, onClosed, { target: frameSide, origin: ORIGIN });
    frameSide.fire({ type: 'ae:popout-closed' }, popup);
    expect(onClosed).toHaveBeenCalledTimes(1);
    expect(frameSide.size()).toBe(0);
  });

  it('settles as ended with no opener', async () => {
    await expect(sessionFromOpener(null, vi.fn())).rejects.toMatchObject({ code: 'ended' });
  });

  describe('a meeting goes with the window', () => {
    const MEETING_ARN = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/meeting-1';
    const handoff = { channelArn: MEETING_ARN, title: 'Project', muted: true, cameraOn: false };

    it('the frame hands the meeting it left to the window it opens', async () => {
      const { frameSide, popupSide, popup, opener } = pair();
      servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN, meeting: handoff });
      const onMeeting = vi.fn();
      await sessionFromOpener(opener, vi.fn(), { target: popupSide, origin: ORIGIN, onMeeting });
      expect(onMeeting).toHaveBeenCalledWith(handoff);
    });

    it('the window hands it back as it closes', () => {
      const { frameSide, popup, opener } = pair();
      const onClosed = vi.fn();
      servePopOut(popup, session, onClosed, { target: frameSide, origin: ORIGIN });
      announceClosed(opener, ORIGIN, handoff);
      expect(onClosed).toHaveBeenCalledWith(handoff);
    });

    it('DENY: a malformed meeting is none, either way', async () => {
      const { frameSide, popupSide, popup, opener } = pair();
      const onClosed = vi.fn();
      const bad = { channelArn: 'https://evil.example.com/channel/x', muted: false, cameraOn: true };
      servePopOut(popup, session, onClosed, { target: frameSide, origin: ORIGIN, meeting: bad });
      const onMeeting = vi.fn();
      await sessionFromOpener(opener, vi.fn(), { target: popupSide, origin: ORIGIN, onMeeting });
      expect(onMeeting).not.toHaveBeenCalled();
      frameSide.fire({ type: 'ae:popout-closed', meeting: { ...handoff, muted: 'yes' } }, popup);
      expect(onClosed).toHaveBeenCalledWith(null);
    });

    it('asked to close, the window hands the meeting back before the frame stops listening', () => {
      vi.useFakeTimers();
      try {
        const { frameSide, popupSide, popup, opener } = pair();
        const onClosed = vi.fn();
        const handle = servePopOut(popup, session, onClosed, { target: frameSide, origin: ORIGIN });
        // The window answers a close by handing back its meeting, as PopOutApp does.
        void sessionFromOpener(opener, vi.fn(), { target: popupSide, origin: ORIGIN, onCloseAsked: () => announceClosed(opener, ORIGIN, handoff) });
        handle.close();
        expect(onClosed).toHaveBeenCalledWith(handoff);
        expect(frameSide.size()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    });

    it('a window that never answers the close is closed once the wait is over, and the frame is told it closed with no meeting', () => {
      vi.useFakeTimers();
      try {
        const { frameSide, popup } = pair();
        const onClosed = vi.fn();
        const handle = servePopOut(popup, session, onClosed, { target: frameSide, origin: ORIGIN });
        popup.postMessage.mockImplementation(() => undefined);
        handle.close();
        expect(popup.close).not.toHaveBeenCalled();
        vi.advanceTimersByTime(POPOUT_CLOSE_WAIT_MS);
        expect(popup.close).toHaveBeenCalled();
        expect(frameSide.size()).toBe(0);
        // The frame's own cleanup runs on this path too, so nothing still records the window as popped out.
        expect(onClosed).toHaveBeenCalledTimes(1);
        expect(onClosed).toHaveBeenCalledWith(null);
      } finally {
        vi.useRealTimers();
      }
    });

    it('an ended session closes the window at once, and hears nothing it hands back', () => {
      const { frameSide, popup, opener } = pair();
      const onClosed = vi.fn();
      const handle = servePopOut(popup, session, onClosed, { target: frameSide, origin: ORIGIN });
      popup.postMessage.mockImplementation(() => undefined);
      handle.end();
      expect(popup.close).toHaveBeenCalled();
      announceClosed(opener, ORIGIN, handoff);
      expect(onClosed).not.toHaveBeenCalled();
    });
  });

  describe('the host page loading another page', () => {
    /** The next page's frame: its own listener, wired to the same popped-out window. */
    function nextFrame(popupSide: ReturnType<typeof target>, popup: { postMessage: ReturnType<typeof vi.fn> }) {
      const frameSide = target();
      const frame = { postMessage: vi.fn((m: unknown) => frameSide.fire(m, popup)) };
      popup.postMessage.mockImplementation((m: unknown) => popupSide.fire(m, frame));
      return { frameSide, frame };
    }

    it('the window keeps what it holds and waits, then the same person\'s next frame serves it again', async () => {
      const { frameSide, popupSide, popup, opener } = pair();
      const handle = servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN });
      const onRefused = vi.fn();
      const onOpenerChange = vi.fn();
      const joined = await sessionFromOpener(opener, onRefused, { target: popupSide, origin: ORIGIN, waitMs: 50, onOpenerChange });
      handle.release();
      expect(onOpenerChange).toHaveBeenLastCalledWith(null);
      // Asked while the frame is gone: held, not refused, however long the ordinary wait is.
      const asked = joined.bearer!();
      await new Promise((r) => setTimeout(r, 80));
      expect(onRefused).not.toHaveBeenCalled();
      const next = nextFrame(popupSide, popup);
      servePopOut(popup, session, vi.fn(), { target: next.frameSide, origin: ORIGIN, reattach: true });
      await expect(asked).resolves.toBe('guest-token');
      expect(onOpenerChange).toHaveBeenLastCalledWith(next.frame);
    });

    it('DENY: another person\'s frame asking to re-attach is served nothing, and the window keeps waiting', async () => {
      const { frameSide, popupSide, popup, opener } = pair();
      const handle = servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN });
      const onRefused = vi.fn();
      const joined = await sessionFromOpener(opener, onRefused, { target: popupSide, origin: ORIGIN, waitMs: 50 });
      handle.release();
      const asked = joined.credentials();
      const other = nextFrame(popupSide, popup);
      const otherPerson = { ...session, userArn: 'arn:user/someone-else', credentials: vi.fn(async () => ({ accessKeyId: 'theirs', secretAccessKey: 's', sessionToken: 't' })) };
      servePopOut(popup, otherPerson, vi.fn(), { target: other.frameSide, origin: ORIGIN, reattach: true });
      await new Promise((r) => setTimeout(r, 80));
      expect(otherPerson.credentials).not.toHaveBeenCalled();
      expect(onRefused).not.toHaveBeenCalled();
      // The person's own next frame is still taken up.
      const own = nextFrame(popupSide, popup);
      servePopOut(popup, session, vi.fn(), { target: own.frameSide, origin: ORIGIN, reattach: true });
      await expect(asked).resolves.toMatchObject({ accessKeyId: 'a' });
    });

    it('DENY: a frame asking to re-attach while the window\'s own frame is there is ignored', async () => {
      const { frameSide, popupSide, popup, opener } = pair();
      servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN });
      const onOpenerChange = vi.fn();
      await sessionFromOpener(opener, vi.fn(), { target: popupSide, origin: ORIGIN, onOpenerChange });
      const stranger = { postMessage: vi.fn() };
      popupSide.fire({ type: 'ae:popout-reattach' }, stranger);
      expect(stranger.postMessage).not.toHaveBeenCalled();
      expect(onOpenerChange).not.toHaveBeenCalled();
    });

    it('no frame coming back within the wait ends the session', async () => {
      const { frameSide, popupSide, popup, opener } = pair();
      const handle = servePopOut(popup, session, vi.fn(), { target: frameSide, origin: ORIGIN });
      const onRefused = vi.fn();
      const joined = await sessionFromOpener(opener, onRefused, { target: popupSide, origin: ORIGIN, reattachWaitMs: 30 });
      handle.release();
      const asked = joined.bearer!();
      await expect(asked).rejects.toMatchObject({ code: 'ended' });
      expect(onRefused).toHaveBeenCalled();
    });
  });
});
