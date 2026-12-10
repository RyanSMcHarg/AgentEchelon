/**
 * THE GUEST-START CHECK SETTLES, WHATEVER TURNSTILE DOES (`captcha.ts`): it is always drawn, and a token resolves while
 * every other ending - an error, an expiry, an interaction that timed out, an unsupported browser, or no answer at all -
 * rejects, so the panel shows its refusal and a way to try again rather than waiting on a check nobody can see.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { turnstileSolver, type Turnstile } from './captcha';

function fakeTurnstile() {
  let options: Record<string, (arg?: string) => void> & { appearance?: string } = {};
  const remove = vi.fn<(id: string) => void>();
  const t: Turnstile = {
    render: (_el, o) => { options = o as typeof options; return 'w1'; },
    remove,
  };
  return { t, remove, fire: (name: string, arg?: string) => options[name](arg), options: () => options };
}

afterEach(() => vi.useRealTimers());

describe('the guest-start check', () => {
  it('is always drawn, and resolves with its token', async () => {
    const f = fakeTurnstile();
    const solved = turnstileSolver(document.createElement('div'), 'key', 'en', 30_000, async () => f.t);
    await Promise.resolve();
    expect(f.options().appearance).toBe('always');
    f.fire('callback', 'the-token');
    await expect(solved).resolves.toBe('the-token');
  });

  it.each(['error-callback', 'expired-callback', 'timeout-callback', 'unsupported-callback'])('settles as a refusal on %s', async (name) => {
    const f = fakeTurnstile();
    const solved = turnstileSolver(document.createElement('div'), 'key', 'en', 30_000, async () => f.t);
    await Promise.resolve();
    f.fire(name);
    await expect(solved).rejects.toThrow();
  });

  it('settles as a refusal when Turnstile never answers', async () => {
    vi.useFakeTimers();
    const f = fakeTurnstile();
    const solved = turnstileSolver(document.createElement('div'), 'key', 'en', 30_000, async () => f.t);
    const settled = expect(solved).rejects.toThrow(/too long/);
    await vi.advanceTimersByTimeAsync(30_000);
    await settled;
    await vi.advanceTimersByTimeAsync(1);
    expect(f.remove).toHaveBeenCalledWith('w1');
  });
});
