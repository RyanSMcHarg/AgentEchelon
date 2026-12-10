/**
 * The widget is keyboard operable, its transcript is an ARIA live region, and focus returns to the
 * launcher when the panel closes (E12).
 */
import { useEffect } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WidgetApp } from './WidgetApp';
import { Transcript } from './Transcript';
import { Composer } from './Composer';
import { renderWidget } from '../test/render';
import type { WidgetMessage } from '../messaging/messageFormat';
import { GuestVisit } from '../session/refreshLeader';
import { SignInTokenInbox } from '../session/signIn';
import en from '../locales/en.json';

const USER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/visitor';
const CHANNEL = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1';

const memoryStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

/** A visit already open in this tab, so the widget goes straight to the conversation. */
function openVisit(): GuestVisit {
  const visit = new GuestVisit('test', { refresh: vi.fn(), channel: null, locks: null, storage: memoryStorage() });
  const now = Math.floor(Date.now() / 1000);
  visit.open({ guestToken: 'g', guestTokenExpiresAt: now + 600, refreshToken: 'r', sessionEndsAt: now + 86400, channelArn: CHANNEL, userArn: USER });
  return visit;
}

function FakeConversation() {
  return (
    <>
      <Transcript messages={[]} status="live" />
      <Composer onSend={() => undefined} />
    </>
  );
}

const msg = (id: string, text: string, extra: Partial<WidgetMessage> = {}): WidgetMessage => ({
  id,
  content: text,
  sender: { arn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/assistant', name: '' },
  timestamp: new Date('2026-11-09T10:00:00Z'),
  isBot: true,
  mine: false,
  inFlight: false,
  targeted: false,
  status: 'sent',
  ...extra,
});

beforeEach(() => {
  vi.stubEnv('VITE_GUEST_CAPTCHA_SITE_KEY', '1x00000000000000000000AA');
  vi.stubEnv('VITE_GUEST_NOTICE_VERSION', 'sample-1');
});
afterEach(() => vi.unstubAllEnvs());

describe('the launcher and the panel', () => {
  it('opens a labelled dialog from the launcher and moves focus into it', async () => {
    const user = userEvent.setup();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: FakeConversation }} />);
    const launcher = screen.getByRole('button', { name: 'Open the assistant' });
    expect(launcher).toHaveAttribute('aria-expanded', 'false');
    await user.click(launcher);
    const dialog = await screen.findByRole('dialog', { name: 'Assistant' });
    expect(launcher).toHaveAttribute('aria-expanded', 'true');
    expect(launcher).toHaveAttribute('aria-controls', dialog.id);
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
  });

  it('returns focus to the launcher when the close button closes the panel', async () => {
    const user = userEvent.setup();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: FakeConversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    const dialog = await screen.findByRole('dialog');
    const close = screen.getAllByRole('button', { name: 'Close the assistant' }).find((b) => dialog.contains(b))!;
    await user.click(close);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open the assistant' }));
  });

  it('is operable from the keyboard alone, and Escape returns focus to the launcher', async () => {
    const user = userEvent.setup();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: FakeConversation }} />);
    await user.keyboard('{Tab}');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.keyboard('{Enter}');
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open the assistant' }));
  });

  it('tells the parent page whether it is open, so the loader sizes the frame', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), onOpenChange, Conversation: FakeConversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.keyboard('{Escape}');
    expect(onOpenChange.mock.calls.map((c) => c[0])).toEqual([false, true, false]);
  });
});

describe('the transcript', () => {
  it('is a polite live log, so each new message is announced without moving focus', () => {
    renderWidget(<Transcript messages={[]} status="live" />);
    const log = screen.getByRole('log', { name: 'Conversation' });
    expect(log).toHaveAttribute('aria-live', 'polite');
    expect(log).toHaveAttribute('aria-relevant', 'additions text');
  });

  it('keeps the connection state in a status region of its own, outside the log', () => {
    renderWidget(<Transcript messages={[msg('1', 'Hello')]} status="reconnecting" />);
    const status = screen.getByRole('status');
    expect(status).toHaveTextContent('Reconnecting');
    expect(screen.getByRole('log').contains(status)).toBe(false);
  });

  it('names who said each message: the visitor, the assistant, or another member', () => {
    renderWidget(<Transcript messages={[msg('1', 'Hi', { mine: true, isBot: false, sender: { arn: USER, name: '' } }), msg('2', 'Hello'), msg('3', 'Joining', { isBot: false, sender: { arn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/dana', name: 'Dana' } })]} status="live" />);
    const log = screen.getByRole('log');
    expect(log).toHaveTextContent('You');
    expect(log).toHaveTextContent('Assistant');
    expect(log).toHaveTextContent('Dana');
  });

  it('adds a live message inside the same region the screen reader is watching', () => {
    const { rerenderWidget } = renderWidget(<Transcript messages={[]} status="live" />);
    const log = screen.getByRole('log');
    rerenderWidget(<Transcript messages={[msg('a', 'An answer')]} status="live" />);
    expect(screen.getByRole('log')).toBe(log);
    expect(log).toHaveTextContent('An answer');
  });

  it('asks for older messages from the button, and offers it only when there are more', async () => {
    const user = userEvent.setup();
    const onLoadOlder = vi.fn();
    const { rerenderWidget } = renderWidget(<Transcript messages={[msg('a', 'x')]} status="live" hasOlder onLoadOlder={onLoadOlder} />);
    await user.click(screen.getByRole('button', { name: en.widget.older.load }));
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    rerenderWidget(<Transcript messages={[msg('a', 'x')]} status="live" />);
    expect(screen.queryByRole('button', { name: en.widget.older.load })).toBeNull();
  });

  it('marks where new messages begin, and groups a continuation under the message it continues', () => {
    const at = (s: string) => new Date(`2026-11-09T${s}:00Z`);
    const { container } = renderWidget(
      <Transcript
        status="live"
        lastReadAt={at('10:00')}
        messages={[
          msg('a', 'old', { timestamp: at('09:00') }),
          msg('b', 'first part', { timestamp: at('11:00'), responseGroup: 'g' }),
          msg('c', 'second part', { timestamp: at('11:05'), responseGroup: 'g', continuation: true }),
        ]}
      />,
    );
    expect(screen.getByRole('separator')).toHaveTextContent(en.widget.newMessages);
    expect(container.querySelectorAll('.aeaw__meta')).toHaveLength(2);
  });

  it('shows the typing indicator with the assistant\'s name', () => {
    renderWidget(<Transcript messages={[]} status="live" typingName="Atlas" />);
    expect(screen.getByRole('status', { name: 'Atlas is typing' })).toBeInTheDocument();
  });
});

describe('the launcher\'s dot, minimizing, and the window controls', () => {
  function Unreading({ visible, onUnread }: { visible?: boolean; onUnread?: () => void }) {
    return <button type="button" onClick={() => onUnread?.()}>{visible ? 'shown' : 'hidden'}-arrival</button>;
  }

  it('shows the dot when a message arrives while minimized, names it, and clears it on opening', async () => {
    const user = userEvent.setup();
    const { container } = renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: Unreading }} />);
    fireEvent.click(await screen.findByText('hidden-arrival'));
    const launcher = await screen.findByRole('button', { name: en.widget.launcherUnread });
    expect(container.querySelector('.aeaw__unread-badge')).toBeTruthy();
    await user.click(launcher);
    expect(container.querySelector('.aeaw__unread-badge')).toBeNull();
    expect(await screen.findByText('shown-arrival')).toBeInTheDocument();
  });

  it('keeps the conversation mounted while minimized, so what was typed is not lost', async () => {
    const user = userEvent.setup();
    let mounts = 0;
    function Typed() {
      useEffect(() => { mounts += 1; }, []);
      return <input aria-label="typed" />;
    }
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: Typed }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.type(await screen.findByLabelText('typed'), 'draft');
    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    expect((screen.getByLabelText('typed') as HTMLInputElement).value).toBe('draft');
    expect(mounts).toBe(1);
  });

  it('tells the loader when the panel expands', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), onOpenChange, Conversation: FakeConversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.expand }));
    expect(onOpenChange).toHaveBeenLastCalledWith(true, true, false);
    expect(screen.getByRole('button', { name: en.widget.window.shrink })).toHaveAttribute('aria-pressed', 'true');
  });
});

describe('popping out', () => {
  afterEach(() => vi.restoreAllMocks());

  it('hands the conversation to its own window, and brings it back', async () => {
    const user = userEvent.setup();
    const popup = { postMessage: vi.fn(), close: vi.fn() };
    vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: FakeConversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    expect(await screen.findByText(en.widget.window.poppedTitle)).toBeInTheDocument();
    expect(screen.queryByRole('log')).toBeNull();
    expect(vi.mocked(window.open).mock.calls[0][0]).toContain('popout=1');
    await user.click(screen.getByRole('button', { name: en.widget.window.bringBack }));
    // Asked to close, so it hands back the meeting it is in; the conversation is back here at once.
    expect(popup.postMessage).toHaveBeenCalledWith({ type: 'ae:popout-close' }, window.location.origin);
    expect(await screen.findByRole('log')).toBeInTheDocument();
  });

  it('stays in the panel when the browser refuses the window', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'open').mockReturnValue(null);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: openVisit(), Conversation: FakeConversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    expect(screen.getByRole('log')).toBeInTheDocument();
  });
});

describe('signed-in mode', () => {
  it('waits for the host, then exchanges its token', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com/');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ userArn: USER, credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't' } }), { status: 200 })));
    const listeners = new Set<(e: MessageEvent) => void>();
    const parent = { postMessage: vi.fn() };
    const win = { parent, addEventListener: (_: 'message', l: (e: MessageEvent) => void) => void listeners.add(l), removeEventListener: () => undefined };
    const inbox = new SignInTokenInbox(new Set(['https://www.example.com']), win);
    function Home() {
      return <p>home</p>;
    }
    renderWidget(<WidgetApp mode="signed-in" deps={{ signIn: inbox, Conversation: Home }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    expect(await screen.findByText(en.widget.waitingForHost)).toBeInTheDocument();
    await act(async () => {
      for (const l of listeners) l({ data: { type: 'ae:sign-in-token', token: 'a.b.c' }, origin: 'https://www.example.com', source: parent } as unknown as MessageEvent);
    });
    await waitFor(() => expect(screen.queryByText(en.widget.waitingForHost)).toBeNull());
    expect(vi.mocked(fetch).mock.calls[0][0]).toContain('/exchange-credentials');
    vi.unstubAllGlobals();
  });

  it('a host sign-out closes the popped-out window, so it is served nothing of the signed-out person', async () => {
    const user = userEvent.setup();
    vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com/');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ userArn: USER, credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't' } }), { status: 200 })));
    const popup = { postMessage: vi.fn(), close: vi.fn() };
    const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window);
    Object.defineProperty(window.screen, 'width', { value: 1280, configurable: true });
    const listeners = new Set<(e: MessageEvent) => void>();
    const parent = { postMessage: vi.fn() };
    const win = { parent, addEventListener: (_: 'message', l: (e: MessageEvent) => void) => void listeners.add(l), removeEventListener: () => undefined };
    const post = (data: unknown) => { for (const l of listeners) l({ data, origin: 'https://www.example.com', source: parent } as unknown as MessageEvent); };
    const inbox = new SignInTokenInbox(new Set(['https://www.example.com']), win);
    renderWidget(<WidgetApp mode="signed-in" deps={{ signIn: inbox, Conversation: FakeConversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await act(async () => post({ type: 'ae:sign-in-token', token: 'a.b.c' }));
    await user.click(await screen.findByRole('button', { name: en.widget.window.popOut }));
    expect(await screen.findByText(en.widget.window.poppedTitle)).toBeInTheDocument();
    await act(async () => post({ type: 'ae:sign-out' }));
    expect(popup.close).toHaveBeenCalled();
    open.mockRestore();
    vi.unstubAllGlobals();
  });
});
