/**
 * THE WIDGET'S SESSION: one AppInstanceUser and a credential provider that renews.
 *
 * There are four ways in, and each ends at the one credential exchange (SPEC-EMBEDDABLE-WIDGET):
 *
 *  - **Guest.** Guest start vends the first session. After that the provider asks the visit's refresh
 *    leader (`refreshLeader.ts`) for a live guest token and exchanges it.
 *  - **Host.** The host's posted assertion (`hostAssertion.ts`) is exchanged once. To renew, the widget
 *    asks the host for a new assertion; an assertion is never presented twice.
 *  - **Link.** A `link` invitation's landing page (`invite.html`) redeems the invitation once and is
 *    vended one session for the invited conversation (`invitationApi.ts`). It is never renewed: when it
 *    ends, the page shows `ended` (M-10).
 *  - **Signed in.** The host posts the person's sign-in token (`signIn.ts`), exchanged with no conversation
 *    named, so the session is the person's own and lists their conversations. Fresh tokens come from the host.
 *
 * A guest, host or link session names its one conversation (`channelArn`); a signed-in session names none.
 * Only the code that picks what to show reads it: every conversation component takes the conversation as a
 * parameter. `bearer` is the token for the person routes the session may call: a guest's route set and a
 * person's, and absent for a host or link session, which reach none (`edge-authorizer.ts`).
 *
 * The provider is what the Amazon Chime SDK clients are built with, so every call renews the session
 * credential shortly before it expires. A refusal while renewing is handed to `onRefused`, which shows its
 * settled state.
 *
 * THE VISIT CARRYING OVER (path A bind, path B claim) is not a session call: the visitor signs in at the
 * chat app, or registers for an emailed sign-in link (`upgrade.ts`, `CarryOver.tsx`).
 */
import { exchange, WidgetRefusal, type GuestStart, type SessionCredentials } from './personApi';
import type { GuestVisit } from './refreshLeader';
import type { HostAssertionInbox, PostedAssertion, PostedCredentialInbox } from './hostAssertion';
import { tokenExpiry, type SignInTokenInbox } from './signIn';

/** The AWS SDK credential provider shape. */
export type CredentialProvider = () => Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}>;

export interface WidgetSession {
  kind: 'guest' | 'host' | 'link' | 'signed-in';
  userArn: string;
  /** The one conversation a guest, host or link session names. Absent on a signed-in session. */
  channelArn?: string;
  credentials: CredentialProvider;
  /** A live token for the person routes this session may call. Absent when it may call none. */
  bearer?: () => Promise<string>;
  /** Whether the exchange says this person holds a console role. A display hint; it grants nothing. */
  consoleRole?: 'admins' | 'team-members' | null;
}

/** A sign-in token this close to its expiry is replaced before it is used. */
export const TOKEN_MARGIN_S = 60;

/** A session credential this close to its expiry is renewed before it is used. */
export const RENEW_MARGIN_MS = 2 * 60 * 1000;
/** How long the widget waits for a host to answer its request for a new assertion. */
export const HOST_RENEW_WAIT_MS = 15_000;

/**
 * A provider over a renew function: answers the current credential while it has more than
 * `RENEW_MARGIN_MS` left, renews once (callers in flight share it) when it does not.
 */
export function renewingProvider(
  initial: SessionCredentials | null,
  renew: () => Promise<SessionCredentials>,
  onRefused: (refusal: WidgetRefusal) => void,
  now: () => number = Date.now,
): CredentialProvider {
  let current = initial;
  let inFlight: Promise<SessionCredentials> | null = null;
  const live = (c: SessionCredentials | null): c is SessionCredentials =>
    !!c && (!c.expiration || Date.parse(c.expiration) - now() > RENEW_MARGIN_MS);
  return async () => {
    if (!live(current)) {
      inFlight ??= renew()
        .then((c) => {
          current = c;
          return c;
        })
        .catch((err: unknown) => {
          if (err instanceof WidgetRefusal) onRefused(err);
          throw err;
        })
        .finally(() => {
          inFlight = null;
        });
      current = await inFlight;
    }
    const c = current;
    return {
      accessKeyId: c.accessKeyId,
      secretAccessKey: c.secretAccessKey,
      sessionToken: c.sessionToken,
      ...(c.expiration ? { expiration: new Date(c.expiration) } : {}),
    };
  };
}

/** A guest session: from guest start's answer, or a visit joined from another tab (no session yet). */
export function guestSession(
  visit: GuestVisit,
  start: Pick<GuestStart, 'userArn' | 'channelArn'> & { credentials?: SessionCredentials },
  onRefused: (refusal: WidgetRefusal) => void,
): WidgetSession {
  return {
    kind: 'guest',
    userArn: start.userArn,
    channelArn: start.channelArn,
    credentials: renewingProvider(
      start.credentials ?? null,
      async () => (await exchange(await visit.guestToken())).credentials,
      onRefused,
    ),
    bearer: () => visit.guestToken(),
  };
}

/** The host's next credential within `ms`; a take that runs out is withdrawn from the inbox, so it swallows no later post. */
function takeWithin(inbox: PostedCredentialInbox, ms: number): Promise<PostedAssertion> {
  const giveUp = new AbortController();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      giveUp.abort();
      reject(new WidgetRefusal('unavailable', 0));
    }, ms);
    inbox.take(giveUp.signal).then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/**
 * A host session: the first accepted assertion is exchanged for the conversation the host names. Throws
 * the exchange's refusal (an unprovisioned subject among them), or `refused` when the host names no
 * conversation, since starting one from inside the widget is **NOT BUILT**.
 */
export async function hostSession(
  inbox: HostAssertionInbox,
  onRefused: (refusal: WidgetRefusal) => void,
  /** Aborted when the run that asked is cancelled, so its first take leaves the inbox. */
  signal?: AbortSignal,
): Promise<WidgetSession> {
  const first = await inbox.take(signal);
  if (!first.conversationArn) throw new WidgetRefusal('refused', 0);
  const channelArn = first.conversationArn;
  const answer = await exchange(first.assertion, channelArn);
  const renew = async () => {
    if (!inbox.request()) throw new WidgetRefusal('unavailable', 0);
    const next = await takeWithin(inbox, HOST_RENEW_WAIT_MS);
    return (await exchange(next.assertion, channelArn)).credentials;
  };
  return {
    kind: 'host',
    userArn: answer.userArn,
    channelArn,
    credentials: renewingProvider(answer.credentials, renew, onRefused),
  };
}

/**
 * A signed-in session: the host's posted token, exchanged with no conversation named. The token is held in
 * memory only. A live one is reused for the person routes; one near its expiry is replaced by asking the host.
 */
export async function signedInSession(
  inbox: SignInTokenInbox,
  onRefused: (refusal: WidgetRefusal) => void,
  now: () => number = () => Math.floor(Date.now() / 1000),
  /** Aborted when the run that asked is cancelled, so its first take leaves the inbox. */
  signal?: AbortSignal,
): Promise<WidgetSession> {
  let token = (await inbox.take(signal)).assertion;
  const answer = await exchange(token);
  let inFlight: Promise<string> | null = null;
  const bearer = (): Promise<string> => {
    const exp = tokenExpiry(token);
    if (exp === null || exp - now() > TOKEN_MARGIN_S) return Promise.resolve(token);
    if (!inFlight) {
      if (!inbox.request()) return Promise.reject(new WidgetRefusal('unavailable', 0));
      inFlight = takeWithin(inbox, HOST_RENEW_WAIT_MS)
        .then((next) => {
          token = next.assertion;
          return token;
        })
        .finally(() => {
          inFlight = null;
        });
    }
    return inFlight;
  };
  return {
    kind: 'signed-in',
    userArn: answer.userArn,
    credentials: renewingProvider(answer.credentials, async () => (await exchange(await bearer())).credentials, onRefused),
    bearer,
    consoleRole: answer.consoleRole,
  };
}

/**
 * A link session: the one credential a `link` invitation's redemption vended. Nothing renews it, so the
 * first call after it ends is refused `ended`, and the landing page shows that state.
 */
export function linkSession(
  redeemed: { userArn: string; channelArn: string; credentials: SessionCredentials },
  onRefused: (refusal: WidgetRefusal) => void,
): WidgetSession {
  return {
    kind: 'link',
    userArn: redeemed.userArn,
    channelArn: redeemed.channelArn,
    credentials: renewingProvider(redeemed.credentials, async () => { throw new WidgetRefusal('ended', 0); }, onRefused),
  };
}
