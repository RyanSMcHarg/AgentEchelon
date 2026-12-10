/**
 * THE WIDGET'S HALF OF THE HOST ASSERTION (A9), and the checks every credential a host posts passes.
 *
 * A host that already knows who the person is (a Salesforce org, through its Lightning component) signs
 * a short-lived assertion and posts it into the widget's frame. The server checks the assertion itself:
 * the pinned key, `aud`, `exp`, the `jti` spent once, the mapped permission set and a provisioned
 * subject (`backend/lambda/src/lib/host-assertion-exchange.ts`). What only the frame can check is who
 * posted it, so a posted credential is accepted only when BOTH hold:
 *
 *  - `event.origin` is exactly one of the origins the deployment declares for this mode, compared as a
 *    whole string, never as a prefix or a pattern;
 *  - `event.source` is this frame's own parent window, so another frame on a declared host's page, a
 *    popup, or this frame's own children cannot hand the widget a credential.
 *
 * An accepted credential is held in memory only, taken once, and sent once to the exchange. Nothing is
 * written to storage. When the session needs renewing, the widget asks the parent for a new one, and
 * only at the origin the accepted one came from. `signIn.ts` receives a signed-in host's token the same way.
 */

/** The message a host posts into the frame. */
export const ASSERTION_MESSAGE = 'ae:host-assertion';
/** The message the frame posts to its parent to ask for a fresh assertion. */
export const ASSERTION_REQUEST = 'ae:host-assertion-request';

export interface PostedAssertion {
  /** The host's signed JWT. */
  assertion: string;
  /** The conversation the host opened the widget on, when it names one. */
  conversationArn?: string;
}

export type AssertionCheck =
  | { ok: true; value: PostedAssertion; origin: string }
  | { ok: false; reason: 'origin' | 'source' | 'shape' };

/** Whether a posted message is a credential of `messageType` this frame accepts, and why not when it is not. */
export function checkPostedCredential(
  event: Pick<MessageEvent, 'origin' | 'source' | 'data'>,
  hosts: ReadonlySet<string>,
  parent: unknown,
  messageType: string,
  field: 'assertion' | 'token',
): AssertionCheck {
  if (!event.origin || !hosts.has(event.origin)) return { ok: false, reason: 'origin' };
  // A frame with no parent (opened on its own) has nobody to accept a credential from.
  if (!parent || event.source !== parent) return { ok: false, reason: 'source' };
  const d = event.data as ({ type?: unknown; conversationArn?: unknown } & Record<string, unknown>) | null;
  const credential = d?.[field];
  if (!d || d.type !== messageType || typeof credential !== 'string' || !credential || credential.length > 8192) {
    return { ok: false, reason: 'shape' };
  }
  const conversationArn = typeof d.conversationArn === 'string' && d.conversationArn ? d.conversationArn : undefined;
  return { ok: true, value: { assertion: credential, ...(conversationArn ? { conversationArn } : {}) }, origin: event.origin };
}

/** Whether a posted message is an assertion this frame accepts, and why not when it is not. */
export function checkPostedAssertion(
  event: Pick<MessageEvent, 'origin' | 'source' | 'data'>,
  hosts: ReadonlySet<string>,
  parent: unknown,
): AssertionCheck {
  return checkPostedCredential(event, hosts, parent, ASSERTION_MESSAGE, 'assertion');
}

/** The window surface the inbox uses: the frame's own window. */
export interface FrameWindow {
  parent: unknown;
  addEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
  removeEventListener(type: 'message', listener: (event: MessageEvent) => void): void;
}

/** The refusal a take rejects with once its caller has given up on it. */
function abandoned(): Error {
  return Object.assign(new Error('the take was abandoned by its caller'), { name: 'AbortError' });
}

/**
 * Receives one kind of host-posted credential for one frame. `take()` resolves with the next accepted one
 * and forgets it; `request()` asks the parent for another, at the origin the last accepted one came from.
 */
export class PostedCredentialInbox {
  private pending: PostedAssertion | null = null;
  private origin: string | null = null;
  private waiting: Array<(a: PostedAssertion) => void> = [];
  private readonly listener: (event: MessageEvent) => void;
  private readonly win: FrameWindow;
  private readonly requestType: string;

  /** Every refused post, by reason, for the frame's own diagnostics. */
  readonly refused: Record<'origin' | 'source' | 'shape', number> = { origin: 0, source: 0, shape: 0 };

  constructor(
    hosts: ReadonlySet<string>,
    messageType: string,
    field: 'assertion' | 'token',
    requestType: string,
    win: FrameWindow = window as unknown as FrameWindow,
    /** Reads every message first, for a kind of post that is not a credential. */
    onAnyMessage?: (event: MessageEvent) => void,
  ) {
    this.win = win;
    this.requestType = requestType;
    this.listener = (event) => {
      onAnyMessage?.(event);
      const check = checkPostedCredential(event, hosts, win.parent === win ? null : win.parent, messageType, field);
      if (!check.ok) {
        // A post that is not this credential at all (another script's message) is not worth counting.
        if (check.reason !== 'shape' || (event.data as { type?: unknown } | null)?.type === messageType) this.refused[check.reason] += 1;
        return;
      }
      this.origin = check.origin;
      const next = this.waiting.shift();
      if (next) next(check.value);
      else this.pending = check.value;
    };
    win.addEventListener('message', this.listener);
  }

  /**
   * The next accepted credential, taken once. A take whose caller gives up (a renewal that timed out, a sign-in run its
   * effect cancelled) aborts its signal and leaves the queue, so the next credential the host posts reaches a caller still
   * waiting for it rather than one that left.
   */
  take(signal?: AbortSignal): Promise<PostedAssertion> {
    if (signal?.aborted) return Promise.reject(abandoned());
    if (this.pending) {
      const a = this.pending;
      this.pending = null;
      return Promise.resolve(a);
    }
    return new Promise((resolve, reject) => {
      const waiter = (a: PostedAssertion) => {
        signal?.removeEventListener('abort', onAbort);
        resolve(a);
      };
      const onAbort = () => {
        this.waiting = this.waiting.filter((w) => w !== waiter);
        reject(abandoned());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.push(waiter);
    });
  }

  /** Ask the parent for a fresh credential. Only once one was accepted, and only at its origin. */
  request(): boolean {
    const parent = this.win.parent as { postMessage?: (m: unknown, origin: string) => void } | null;
    if (!this.origin || !parent || parent === (this.win as unknown) || typeof parent.postMessage !== 'function') return false;
    parent.postMessage({ type: this.requestType }, this.origin);
    return true;
  }

  /**
   * Forget every credential held and every take still waiting. After this, only a credential posted later is
   * ever taken, so a session that ended cannot be reopened from one posted before it ended.
   */
  discard(): void {
    this.waiting = [];
    this.pending = null;
  }

  close(): void {
    this.win.removeEventListener('message', this.listener);
    this.discard();
  }
}

/** The inbox a host assertion arrives at. */
export class HostAssertionInbox extends PostedCredentialInbox {
  constructor(hosts: ReadonlySet<string>, win: FrameWindow = window as unknown as FrameWindow) {
    super(hosts, ASSERTION_MESSAGE, 'assertion', ASSERTION_REQUEST, win);
  }
}
