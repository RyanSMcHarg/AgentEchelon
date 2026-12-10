/**
 * THE GUEST-START CAPTCHA: Cloudflare Turnstile, verified server-side by guest start (L16).
 *
 * The widget renders the challenge into a container it owns and resolves with the response token. The
 * challenge is ALWAYS DRAWN, as its own accessible widget (WCAG 2.2 SC 3.3.8): it shows its own progress, a box to tick
 * when it needs one, and its own failure, so a visitor is never left waiting on a check they cannot see. Drawn only when
 * it needed an interaction, a check that stalled in the background left the panel on "Starting" with nothing to act on.
 *
 * EVERY WAY IT CAN END SETTLES: a token, an error, an expiry, an interaction that timed out, a browser Turnstile does not
 * support, or no answer within `CAPTCHA_WAIT_MS`. A refusal is the caller's `captcha_failed`, with its way to try again. The script loads from `challenges.cloudflare.com` only, which the frame's
 * Content-Security-Policy names.
 */

/** Renders a challenge into `container` and resolves with its response token. */
export type CaptchaSolver = (container: HTMLElement, siteKey: string, lang: string) => Promise<string>;

export interface Turnstile {
  render(container: HTMLElement, options: Record<string, unknown>): string;
  remove(widgetId: string): void;
}

const SCRIPT = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
let loading: Promise<Turnstile> | null = null;

/**
 * How long a challenge may take before the widget stops waiting on it: long enough for a slow background check (a visitor
 * behind a private relay or a VPN gives Cloudflare no address reputation to lean on) and a person ticking the box after it.
 */
export const CAPTCHA_WAIT_MS = 90_000;

function loadTurnstile(): Promise<Turnstile> {
  const existing = (window as unknown as { turnstile?: Turnstile }).turnstile;
  if (existing) return Promise.resolve(existing);
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SCRIPT;
    s.async = true;
    s.onload = () => {
      const t = (window as unknown as { turnstile?: Turnstile }).turnstile;
      if (t) resolve(t);
      else reject(new Error('turnstile did not load'));
    };
    s.onerror = () => {
      loading = null;
      reject(new Error('turnstile did not load'));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/**
 * Starts loading the challenge's script while the visitor reads the notice, so a slow load overlaps their reading rather
 * than following their click. A failed load is retried by the solver.
 */
export function preloadCaptcha(): void {
  void loadTurnstile().catch(() => undefined);
}

export const turnstileSolver = async (container: HTMLElement, siteKey: string, lang: string, waitMs = CAPTCHA_WAIT_MS, load: () => Promise<Turnstile> = loadTurnstile): Promise<string> => {
  const turnstile = await load();
  return new Promise((resolve, reject) => {
    let id = '';
    let settled = false;
    const settle = (done: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      done();
      setTimeout(() => { try { turnstile.remove(id); } catch { /* already gone */ } }, 0);
    };
    const fail = (why: string) => () => settle(() => reject(new Error(why)));
    const timer = setTimeout(fail('captcha took too long'), waitMs);
    id = turnstile.render(container, {
      sitekey: siteKey,
      language: lang,
      appearance: 'always',
      callback: (token: string) => settle(() => resolve(token)),
      'error-callback': fail('captcha error'),
      'expired-callback': fail('captcha expired'),
      'timeout-callback': fail('captcha interaction timed out'),
      'unsupported-callback': fail('captcha unsupported'),
    });
  });
};
