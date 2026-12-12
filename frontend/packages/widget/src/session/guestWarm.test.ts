/**
 * The guest frame's warm-up (`personApi.guestWarm`): one body-less POST to the person API's `/guest/warm`, which costs no
 * preflight, is never awaited, and never fails the widget.
 */
import { describe, it, expect, vi } from 'vitest';
import { guestWarm } from './personApi';

// The person API's base, which a deployment's own .env names and CI has none of.
vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com');

describe('the guest warm-up', () => {
  it('posts to /guest/warm with no body, and does not outlive a navigation', () => {
    const fetchFn = vi.fn(async () => new Response(null, { status: 204 }));
    guestWarm(fetchFn as unknown as typeof fetch);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as unknown as [string, RequestInit];
    expect(url.endsWith('/guest/warm')).toBe(true);
    expect(init).toEqual({ method: 'POST', keepalive: true });
  });

  it('a network that refuses it, or a fetch that throws, never fails the widget', async () => {
    expect(() => guestWarm((() => Promise.reject(new TypeError('offline'))) as unknown as typeof fetch)).not.toThrow();
    expect(() => guestWarm((() => { throw new TypeError('no url'); }) as unknown as typeof fetch)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });
});
