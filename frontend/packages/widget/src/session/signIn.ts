/**
 * THE SIGNED-IN SESSION: a person already signed in on the host page.
 *
 * The host posts its sign-in token into the frame (the loader's `postSignInToken`). The frame accepts it
 * only under the checks a host assertion gets (`hostAssertion.ts`): the posting origin is exactly one of the
 * deployment's declared hosts for this mode (`VITE_WIDGET_SIGN_IN_HOSTS`), and the source is this frame's own
 * parent. An accepted token is held in memory only and goes to the ordinary `POST /exchange-credentials`.
 * The session this vends is the person's own: it lists their conversations through the Amazon Chime SDK
 * membership list and is not pinned to one.
 *
 * When a token is near its expiry the widget asks the parent for a fresh one, only at the origin the
 * accepted one came from. A host that says it signed out (`SIGN_OUT_MESSAGE`) ends the session, and every token
 * the frame holds from before the sign-out is discarded unused.
 */
import { idTokenExpiry } from '@ae/shared/services/idTokenClaims.ts';
import { PostedCredentialInbox, type FrameWindow } from './hostAssertion';

/** The message a host posts into the frame, carrying the signed-in person's token. */
export const SIGN_IN_TOKEN_MESSAGE = 'ae:sign-in-token';
/** The message the frame posts to its parent to ask for a fresh token. */
export const SIGN_IN_TOKEN_REQUEST = 'ae:sign-in-token-request';
/** The message a host posts when the person signs out on the host page. */
export const SIGN_OUT_MESSAGE = 'ae:sign-out';

/** Receives the host's sign-in tokens for one frame; `take` resolves with the next accepted one. */
export class SignInTokenInbox extends PostedCredentialInbox {
  private signedOut: (() => void) | null = null;

  constructor(hosts: ReadonlySet<string>, win: FrameWindow = window as unknown as FrameWindow) {
    super(hosts, SIGN_IN_TOKEN_MESSAGE, 'token', SIGN_IN_TOKEN_REQUEST, win, (event) => {
      if (event.origin && hosts.has(event.origin) && event.source === win.parent && (event.data as { type?: unknown } | null)?.type === SIGN_OUT_MESSAGE) {
        // A token posted before the sign-out belongs to the person who signed out; none is ever taken again.
        this.discard();
        this.signedOut?.();
      }
    });
  }

  /** Called when the host says the person signed out. */
  onSignedOut(handler: () => void): void {
    this.signedOut = handler;
  }
}

/** Seconds since the epoch at which a token expires, or null when it cannot be read: the client's one token decode. */
export function tokenExpiry(token: string): number | null {
  return idTokenExpiry(token);
}
