/**
 * THE HOST-PAGE LOADER (`embed.js`), served from the widget's own origin beside the frame.
 *
 * A host page includes it with one script tag and calls `AEWidget.mount(options)`. It creates the frame
 * (an iframe with a title, in the person's language once the frame reports it), keeps it in the corner,
 * sizes it when the panel opens, closes and expands, and, for a host that signs its people in, relays the
 * host's assertion or sign-in token into the frame. It bundles no framework and reads nothing of the host page.
 *
 *  - **Messages from the frame** are read only when `event.origin` is the widget's origin and
 *    `event.source` is this loader's own frame.
 *  - **A credential is posted only to the widget's origin** (the `targetOrigin` of `postMessage`), so a
 *    frame navigated elsewhere never receives it. The frame checks the other direction: its origin is a
 *    declared host and its source is the frame's own parent (`session/hostAssertion.ts`, `session/signIn.ts`).
 *  - **The sandbox keeps popups**, and lets them escape it (`allow-popups`, `allow-popups-to-escape-sandbox`),
 *    because pop-out is a top-level window on the widget's own origin with the frame as its opener.
 *
 * The widget's origin is the origin this script was loaded from, unless `options.src` names the frame.
 */

const FRAME_READY = 'ae:widget-ready';
const FRAME_OPEN = 'ae:widget-open';
const ASSERTION_MESSAGE = 'ae:host-assertion';
const ASSERTION_REQUEST = 'ae:host-assertion-request';
const SIGN_IN_TOKEN = 'ae:sign-in-token';
const SIGN_IN_TOKEN_REQUEST = 'ae:sign-in-token-request';
const SIGN_OUT = 'ae:sign-out';
const FRAME_COMMAND = 'ae:widget-command';

export interface MountOptions {
  /** The frame document. Default: `index.html` beside this script. */
  src?: string;
  /**
   * `guest` (the default): an anonymous visitor. `host`: the host posts an assertion for its signed-in person.
   * `signed-in`: the host posts the person's sign-in token, and the widget lists their conversations.
   */
  mode?: 'guest' | 'host' | 'signed-in';
  /** The person's language, as a BCP 47 tag. */
  lang?: string;
  /**
   * Where a visitor goes when the assistant is paused or unavailable: an https:, mailto: or tel: URL. The
   * frame shows it in those refusals, and drops any other scheme.
   */
  contact?: string;
  /** `light` or `dark`. Absent: the person's `prefers-color-scheme`. */
  theme?: 'light' | 'dark';
  /** `--accent-500`, a hex color. */
  accent?: string;
  /** The radius scale, in px (0 to 24). */
  radius?: number;
  /** The font family. Fonts load only from the widget's own origin or `data:`. */
  font?: string;
  /** The frame's accessible name until the frame reports its own, localized one. */
  title?: string;
  /** Where the frame goes. Default: fixed to the page's bottom-right corner. */
  container?: HTMLElement;
  /** Host mode: called when the frame needs a fresh assertion; answer with `postAssertion`. */
  onAssertionRequest?: () => void;
  /** Signed-in mode: called when the frame needs a fresh token; answer with `postSignInToken`. */
  onSignInTokenRequest?: () => void;
}

export interface OpenOptions {
  /** A first message for the person, such as a homepage button's request. Plain text, at most 500 characters. */
  firstTurn?: string;
}

export interface WidgetHandle {
  /** Host mode: post the host's signed assertion, naming the conversation the person opened. */
  postAssertion(assertion: string, conversationArn?: string): void;
  /** Signed-in mode: post the signed-in person's token. */
  postSignInToken(token: string): void;
  /** Signed-in mode: the person signed out on the host page. */
  signOut(): void;
  /**
   * Open the panel, on a conversation when one is named. `firstTurn` is sent as the person's message once their
   * conversation is ready (after a visitor accepts the notice), and only when this page is one the deployment declares.
   */
  open(conversationArn?: string, options?: OpenOptions): void;
  unmount(): void;
}

const CLOSED = { width: '68px', height: '68px' };
const OPEN = { width: 'min(420px, calc(100vw - 16px))', height: 'min(640px, calc(100vh - 16px))' };
const EXPANDED = { width: 'min(760px, calc(100vw - 16px))', height: 'min(860px, calc(100vh - 16px))' };
/** Full screen: the whole viewport, while the person stays on the host page. */
const FULL = { width: '100vw', height: '100vh' };
/** A phone's panel is the whole screen. */
const PHONE = { width: '100vw', height: '100vh' };
const isPhoneViewport = (): boolean => typeof window.matchMedia === 'function' && window.matchMedia('(max-width: 768px)').matches;

const scriptSrc: string | undefined = typeof document !== 'undefined'
  ? (document.currentScript as HTMLScriptElement | null)?.src
  : undefined;

export function mount(options: MountOptions = {}): WidgetHandle {
  const src = new URL(options.src ?? 'index.html', scriptSrc ?? window.location.href);
  const widgetOrigin = src.origin;
  const params = src.searchParams;
  params.set('mode', options.mode === 'host' || options.mode === 'signed-in' ? options.mode : 'guest');
  if (options.lang) params.set('lang', options.lang);
  if (options.contact) params.set('contact', options.contact);
  if (options.theme) params.set('theme', options.theme);
  if (options.accent) params.set('accent', options.accent);
  if (options.radius !== undefined) params.set('radius', String(options.radius));
  if (options.font) params.set('font', options.font);
  // THE HOST PAGE IS A PHONE'S: the frame cannot see the page's size (closed, its own viewport is the launcher), and an open
  // panel there is the whole screen, so the frame starts a new page with it closed (meeting/frameMemory.ts).
  if (isPhoneViewport()) params.set('phone', '1');

  const frame = document.createElement('iframe');
  frame.src = src.toString();
  frame.title = options.title ?? '';
  frame.setAttribute('referrerpolicy', 'strict-origin-when-cross-origin');
  frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox');
  // A MEETING IN THE FRAME uses the camera, the microphone, screen capture and full screen, delegated here to the widget's
  // origin alone. The frame's own `Permissions-Policy` still decides: it allows them only where the deployment serves meetings.
  frame.setAttribute('allow', `camera ${widgetOrigin}; microphone ${widgetOrigin}; display-capture ${widgetOrigin}; fullscreen ${widgetOrigin}; autoplay ${widgetOrigin}`);
  frame.setAttribute('allowfullscreen', '');
  Object.assign(frame.style, {
    border: '0',
    background: 'transparent',
    // THE FRAME STAYS TRANSPARENT around the launcher and the panel. A browser paints an opaque backdrop behind a frame whose
    // document's color scheme differs from the frame element's, so the element takes the scheme the frame's document will use:
    // the host's choice, or else the person's preference, which the frame's own stylesheet follows too.
    colorScheme: options.theme ?? 'light dark',
    ...CLOSED,
    ...(options.container ? {} : { position: 'fixed', right: '8px', bottom: '8px', zIndex: '2147483000' }),
  });

  let ready = false;
  const queued: Array<Record<string, unknown>> = [];
  const post = (message: Record<string, unknown>) => {
    if (ready) frame.contentWindow?.postMessage(message, widgetOrigin);
    else queued.push(message);
  };

  const onMessage = (event: MessageEvent) => {
    if (event.origin !== widgetOrigin || event.source !== frame.contentWindow) return;
    const data = event.data as { type?: unknown; open?: unknown; expanded?: unknown; full?: unknown; title?: unknown } | null;
    if (!data) return;
    if (data.type === FRAME_READY) {
      ready = true;
      if (typeof data.title === 'string' && data.title) frame.title = data.title;
      for (const message of queued.splice(0)) frame.contentWindow?.postMessage(message, widgetOrigin);
    } else if (data.type === FRAME_OPEN) {
      const open = data.open === true;
      frame.dataset.open = String(open);
      frame.dataset.expanded = String(data.expanded === true);
      const full = open && data.full === true;
      frame.dataset.full = String(full);
      const phone = open && isPhoneViewport();
      Object.assign(frame.style, !open ? CLOSED : full ? FULL : phone ? PHONE : data.expanded === true ? EXPANDED : OPEN);
      if (phone || full) Object.assign(frame.style, { right: '0', bottom: '0' });
      else if (!options.container) Object.assign(frame.style, { right: '8px', bottom: '8px' });
    } else if (data.type === ASSERTION_REQUEST) {
      options.onAssertionRequest?.();
    } else if (data.type === SIGN_IN_TOKEN_REQUEST) {
      options.onSignInTokenRequest?.();
    }
  };
  window.addEventListener('message', onMessage);
  (options.container ?? document.body).appendChild(frame);

  return {
    postAssertion(assertion, conversationArn) {
      post({ type: ASSERTION_MESSAGE, assertion, ...(conversationArn ? { conversationArn } : {}) });
    },
    postSignInToken(token) {
      post({ type: SIGN_IN_TOKEN, token });
    },
    signOut() {
      post({ type: SIGN_OUT });
    },
    open(conversationArn, openOptions) {
      const firstTurn = openOptions?.firstTurn?.trim();
      post({ type: FRAME_COMMAND, ...(conversationArn ? { conversationArn } : {}), ...(firstTurn ? { firstTurn } : {}) });
    },
    unmount() {
      window.removeEventListener('message', onMessage);
      frame.remove();
    },
  };
}

if (typeof window !== 'undefined') {
  (window as unknown as { AEWidget?: { mount: typeof mount } }).AEWidget = { mount };
}
