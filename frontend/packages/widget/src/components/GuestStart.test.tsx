/**
 * Guest start in the widget: the notice before the first message, the captcha, guest start, and a
 * settled, localized state for every refusal it can give (A7, L16, D-4).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { WidgetApp } from './WidgetApp';
import { Refusal } from './Refusal';
import { renderWidget } from '../test/render';
import { GuestVisit } from '../session/refreshLeader';
import { WidgetRefusal, type GuestStart, type RefusalCode } from '../session/personApi';
import en from '../locales/en.json';

const memoryStorage = () => {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};
const emptyVisit = () => new GuestVisit('test', { refresh: vi.fn(), channel: null, locks: null, storage: memoryStorage() });

const started = (): GuestStart => {
  const now = Math.floor(Date.now() / 1000);
  return {
    guestToken: 'g', guestTokenExpiresAt: now + 600, refreshToken: 'r', sessionEndsAt: now + 86400,
    channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1',
    userArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/visitor',
    credentials: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' },
    noticeVersion: 'sample-1',
  };
};

function Conversation({ conversationArn }: { conversationArn: string }) {
  return <p>conversation {conversationArn.split('/').pop()}</p>;
}

beforeEach(() => {
  vi.stubEnv('VITE_GUEST_CAPTCHA_SITE_KEY', '1x00000000000000000000AA');
  vi.stubEnv('VITE_GUEST_NOTICE_VERSION', 'sample-1');
});
afterEach(() => vi.unstubAllEnvs());

describe('guest start', () => {
  it('shows the notice before the first message, then starts the visit with its version and the captcha token', async () => {
    const user = userEvent.setup();
    const captcha = vi.fn(async () => 'captcha-token');
    const guestStart = vi.fn(async () => started());
    renderWidget(<WidgetApp mode="guest" deps={{ visit: emptyVisit(), captcha, guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    expect(await screen.findByText('Before you start')).toBeInTheDocument();
    // The version is recorded, not shown: it rides on the notice, and no line of the card reads it out.
    expect(document.querySelector('[data-notice-version="sample-1"]')).not.toBeNull();
    expect(screen.queryByText(/sample-1/)).toBeNull();
    expect(screen.queryByText(/conversation c1/)).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Start the conversation' }));
    expect(await screen.findByText('conversation c1')).toBeInTheDocument();
    expect(guestStart).toHaveBeenCalledWith('captcha-token', 'sample-1');
  });

  it('while the check runs, says to complete it, and renders it directly under the button that started it', async () => {
    const user = userEvent.setup();
    let container: HTMLElement | undefined;
    const captcha = vi.fn((el: HTMLElement) => { container = el; return new Promise<string>(() => undefined); });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: emptyVisit(), captcha, guestStart: vi.fn(), Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.click(await screen.findByRole('button', { name: 'Start the conversation' }));
    expect(await screen.findByText(en.widget.startingCheck)).toBeInTheDocument();
    // The check's container follows the notice that holds the button, which the stylesheet relies on to place it there.
    expect(container?.previousElementSibling?.classList.contains('aeaw__notice')).toBe(true);
  });

  it('shows the captcha refusal, and never calls guest start, when the challenge fails', async () => {
    const user = userEvent.setup();
    const guestStart = vi.fn();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: emptyVisit(), captcha: async () => { throw new Error('no'); }, guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.click(await screen.findByRole('button', { name: 'Start the conversation' }));
    expect(await screen.findByRole('alert')).toHaveAttribute('data-code', 'captcha_failed');
    expect(guestStart).not.toHaveBeenCalled();
    await user.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Before you start')).toBeInTheDocument();
  });

  it.each<[RefusalCode, number | undefined, string]>([
    ['paused', undefined, 'The assistant is paused'],
    ['rate_limited', 120, 'Try again in 120 seconds.'],
    ['captcha_failed', undefined, 'The check did not pass'],
    ['unavailable', undefined, 'The assistant is unavailable'],
  ])('settles a %s refusal into its own state', async (code, retry, text) => {
    const user = userEvent.setup();
    const guestStart = vi.fn(async () => { throw new WidgetRefusal(code, 429, retry); });
    renderWidget(<WidgetApp mode="guest" deps={{ visit: emptyVisit(), captcha: async () => 't', guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await user.click(await screen.findByRole('button', { name: 'Start the conversation' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveAttribute('data-code', code);
    expect(alert).toHaveTextContent(text);
  });

  it('says the visitor cannot start here when the deployment declares no guest issuer', async () => {
    vi.stubEnv('VITE_GUEST_CAPTCHA_SITE_KEY', '');
    const user = userEvent.setup();
    renderWidget(<WidgetApp mode="guest" deps={{ visit: emptyVisit(), Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    expect(await screen.findByText(en.widget.noGuestStart)).toBeInTheDocument();
  });

  it('shows "opened elsewhere" with a way to start again when another tab replayed the visit', async () => {
    const user = userEvent.setup();
    const visit = new GuestVisit('test', { refresh: async () => { throw new WidgetRefusal('replayed', 401); }, channel: null, locks: null, storage: memoryStorage() });
    const now = Math.floor(Date.now() / 1000);
    visit.open({ guestToken: 'g', guestTokenExpiresAt: now - 1, refreshToken: 'r', sessionEndsAt: now + 86400, channelArn: started().channelArn, userArn: started().userArn });
    renderWidget(<WidgetApp mode="guest" deps={{ visit, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await expect(visit.guestToken()).rejects.toMatchObject({ code: 'replayed' });
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('This conversation was opened elsewhere');
    await user.click(screen.getByRole('button', { name: 'Start a new conversation' }));
    expect(await screen.findByText('Before you start')).toBeInTheDocument();
  });
});

describe('a guest visit that ran out starts again by itself', () => {
  const lapsed = (code: RefusalCode) => {
    const visit = new GuestVisit('test', { refresh: async () => { throw new WidgetRefusal(code, 401); }, channel: null, locks: null, storage: memoryStorage() });
    const now = Math.floor(Date.now() / 1000);
    visit.open({ guestToken: 'g', guestTokenExpiresAt: now - 1, refreshToken: 'r', sessionEndsAt: now + 86400, channelArn: started().channelArn, userArn: started().userArn });
    return visit;
  };
  beforeEach(() => localStorage.clear());

  it.each(['expired', 'ended'] as const)('a visit that is %s opens a fresh conversation, with no notice and no button, when this notice was accepted', async (code) => {
    localStorage.setItem('ae-widget-guest-notice', 'sample-1');
    const user = userEvent.setup();
    const visit = lapsed(code);
    const guestStart = vi.fn(async () => ({ ...started(), channelArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c2' }));
    renderWidget(<WidgetApp mode="guest" deps={{ visit, captcha: async () => 'captcha-token', guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await expect(visit.guestToken()).rejects.toMatchObject({ code });
    expect(await screen.findByText('conversation c2')).toBeInTheDocument();
    expect(guestStart).toHaveBeenCalledWith('captcha-token', 'sample-1');
    expect(screen.queryByRole('button', { name: 'Start a new conversation' })).toBeNull();
  });

  it('DENY: a notice that changed since it was accepted is shown again, and nothing starts until it is accepted', async () => {
    localStorage.setItem('ae-widget-guest-notice', 'sample-0');
    const user = userEvent.setup();
    const visit = lapsed('expired');
    const guestStart = vi.fn(async () => started());
    renderWidget(<WidgetApp mode="guest" deps={{ visit, captcha: async () => 'captcha-token', guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await expect(visit.guestToken()).rejects.toMatchObject({ code: 'expired' });
    expect(await screen.findByRole('alert')).toHaveAttribute('data-code', 'expired');
    expect(guestStart).not.toHaveBeenCalled();
  });

  it('DENY: a visit opened elsewhere is not restarted: the other window keeps it', async () => {
    localStorage.setItem('ae-widget-guest-notice', 'sample-1');
    const user = userEvent.setup();
    const visit = lapsed('replayed');
    const guestStart = vi.fn(async () => started());
    renderWidget(<WidgetApp mode="guest" deps={{ visit, captcha: async () => 'captcha-token', guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await expect(visit.guestToken()).rejects.toMatchObject({ code: 'replayed' });
    expect(await screen.findByRole('alert')).toHaveTextContent('This conversation was opened elsewhere');
    expect(guestStart).not.toHaveBeenCalled();
  });

  it('DENY: a fresh start that is refused settles on its refusal and does not start again in a loop', async () => {
    localStorage.setItem('ae-widget-guest-notice', 'sample-1');
    const user = userEvent.setup();
    const visit = lapsed('expired');
    const guestStart = vi.fn(async () => { throw new WidgetRefusal('ended', 401); });
    renderWidget(<WidgetApp mode="guest" deps={{ visit, captcha: async () => 'captcha-token', guestStart, Conversation }} />);
    await user.click(screen.getByRole('button', { name: 'Open the assistant' }));
    await expect(visit.guestToken()).rejects.toMatchObject({ code: 'expired' });
    expect(await screen.findByRole('alert')).toHaveAttribute('data-code', 'ended');
    expect(guestStart).toHaveBeenCalledTimes(1);
  });
});

describe('every refusal is localized', () => {
  const CODES: RefusalCode[] = ['paused', 'rate_limited', 'captcha_failed', 'unavailable', 'network', 'invalid_request', 'replayed', 'revoked', 'expired', 'ended', 'not_provisioned', 'refused'];

  it('has a title and a body in English for every code', () => {
    for (const code of CODES) {
      const entry = (en.widget.refused as Record<string, { title?: string; body?: string }>)[code];
      expect({ code, title: !!entry?.title, body: !!entry?.body }).toEqual({ code, title: true, body: true });
    }
  });

  it('renders in a second locale from that locale\'s strings, not fixed English', () => {
    // A test locale with every refusal key, marked so English cannot pass for it.
    const marked = JSON.parse(JSON.stringify(en), (_k, v) => (typeof v === 'string' ? `[xx] ${v}` : v));
    renderWidget(<Refusal code="paused" />, 'xx', { xx: { translation: marked } });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('[xx] The assistant is paused');
    expect(alert.textContent).not.toMatch(/^The assistant/);
  });
});
