/**
 * A signed-in host's token: accepted under the same checks as a host assertion, exchanged with no conversation
 * named, and renewed by asking the host.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { SignInTokenInbox, SIGN_IN_TOKEN_MESSAGE, SIGN_IN_TOKEN_REQUEST, SIGN_OUT_MESSAGE, tokenExpiry } from './signIn';
import { signedInSession } from './widgetSession';
import { signInHosts } from '../config';

const HOST = 'https://www.example.com';

/** A window with a parent, whose `message` listeners the test can drive. */
function frame() {
  const listeners = new Set<(e: MessageEvent) => void>();
  const parent = { postMessage: vi.fn() };
  const win = {
    parent,
    addEventListener: (_: 'message', l: (e: MessageEvent) => void) => void listeners.add(l),
    removeEventListener: (_: 'message', l: (e: MessageEvent) => void) => void listeners.delete(l),
  };
  const post = (data: unknown, origin = HOST, source: unknown = parent) => {
    for (const l of listeners) l({ data, origin, source } as unknown as MessageEvent);
  };
  return { win, parent, post };
}

const jwt = (exp: number) => `h.${btoa(JSON.stringify({ exp }))}.s`;

describe('the sign-in token inbox', () => {
  it('accepts a token from the declared host and its own parent', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 'a.b.c' });
    await expect(inbox.take()).resolves.toMatchObject({ assertion: 'a.b.c' });
  });

  it('refuses another origin, another window on the declared origin, and the wrong shape', () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 't' }, 'https://evil.example.com');
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 't' }, HOST, { postMessage() {} });
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, assertion: 't' });
    expect(inbox.refused).toEqual({ origin: 1, source: 1, shape: 1 });
  });

  it('asks for a fresh token only at the origin the accepted one came from', () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    expect(inbox.request()).toBe(false);
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 't' });
    expect(inbox.request()).toBe(true);
    expect(f.parent.postMessage).toHaveBeenCalledWith({ type: SIGN_IN_TOKEN_REQUEST }, HOST);
  });

  it('hears a sign-out from the declared host alone', () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    const out = vi.fn();
    inbox.onSignedOut(out);
    f.post({ type: SIGN_OUT_MESSAGE }, 'https://evil.example.com');
    expect(out).not.toHaveBeenCalled();
    f.post({ type: SIGN_OUT_MESSAGE });
    expect(out).toHaveBeenCalledTimes(1);
  });

  it('a sign-out discards a token posted before it, so the signed-out person is never signed in again from it', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 'signed-out-person' });
    f.post({ type: SIGN_OUT_MESSAGE });
    const next = inbox.take();
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 'next-person' });
    await expect(next).resolves.toMatchObject({ assertion: 'next-person' });
  });

  it('a sign-out abandons a take still waiting, so the next token goes to the take that asks after it', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    const abandoned = vi.fn();
    void inbox.take().then(abandoned);
    f.post({ type: SIGN_OUT_MESSAGE });
    const next = inbox.take();
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 'next-person' });
    await expect(next).resolves.toMatchObject({ assertion: 'next-person' });
    expect(abandoned).not.toHaveBeenCalled();
  });
});

describe('the session', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com/');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      userArn: 'arn:user/person',
      consoleRole: 'admins',
      credentials: { AccessKeyId: 'a', SecretAccessKey: 's', SessionToken: 't', Expiration: new Date(Date.now() + 900_000).toISOString() },
    }), { status: 200 })));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

  it('exchanges with no conversation named, and carries the display role', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: jwt(9_999_999_999) });
    const session = await signedInSession(inbox, vi.fn());
    const [, init] = vi.mocked(fetch).mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(init.body as string)).toEqual({});
    expect(session).toMatchObject({ kind: 'signed-in', userArn: 'arn:user/person', consoleRole: 'admins' });
    expect(session.channelArn).toBeUndefined();
  });

  it('asks the host for a new token when the one it holds is near its expiry', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    const nowS = 1_000_000;
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: jwt(nowS + 30) });
    const session = await signedInSession(inbox, vi.fn(), () => nowS);
    const next = session.bearer!();
    expect(f.parent.postMessage).toHaveBeenCalledWith({ type: SIGN_IN_TOKEN_REQUEST }, HOST);
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 'renewed' });
    await expect(next).resolves.toBe('renewed');
  });

  it('a renewal that timed out withdraws its take, so the next renewal is answered by the token the host posts for it', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    const nowS = 1_000_000;
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: jwt(nowS + 30) });
    const session = await signedInSession(inbox, vi.fn(), () => nowS);
    vi.useFakeTimers();
    try {
      const late = session.bearer!();
      const lateSettled = expect(late).rejects.toMatchObject({ code: 'unavailable' });
      await vi.runAllTimersAsync();
      await lateSettled;
      const next = session.bearer!();
      f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: 'renewed' });
      await expect(next).resolves.toBe('renewed');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a cancelled sign-in run withdraws its first take, so the token the host posts next reaches the run that replaced it', async () => {
    const f = frame();
    const inbox = new SignInTokenInbox(new Set([HOST]), f.win);
    const cancelledRun = new AbortController();
    const first = signedInSession(inbox, vi.fn(), undefined, cancelledRun.signal);
    cancelledRun.abort();
    await expect(first).rejects.toMatchObject({ name: 'AbortError' });
    const second = signedInSession(inbox, vi.fn());
    f.post({ type: SIGN_IN_TOKEN_MESSAGE, token: jwt(9_999_999_999) });
    await expect(second).resolves.toMatchObject({ kind: 'signed-in' });
  });
});

describe('the declared hosts', () => {
  afterEach(() => vi.unstubAllEnvs());
  it('are exact origins, and nothing when none is declared', () => {
    vi.stubEnv('VITE_WIDGET_SIGN_IN_HOSTS', 'https://a.example.com, https://b.example.com');
    expect([...signInHosts()]).toEqual(['https://a.example.com', 'https://b.example.com']);
    vi.stubEnv('VITE_WIDGET_SIGN_IN_HOSTS', '');
    expect(signInHosts().size).toBe(0);
  });
});

describe('tokenExpiry', () => {
  it('reads exp, and null from anything unreadable', () => {
    expect(tokenExpiry(jwt(1234))).toBe(1234);
    expect(tokenExpiry('not a token')).toBeNull();
  });
});
