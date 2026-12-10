/**
 * A LINK OFFER FROM A CLIENT SURFACE IS NEVER SPENT BY OPENING IT (`useSurfaceLink.ts`).
 *
 *  - the token leaves the address at once, before the person is even signed in, and the page sends no referrer;
 *  - once signed in, the offer is read, never spent, and the account it names is put to the person to confirm;
 *  - DENY: a page load spends nothing and links nothing; a malformed offer is never sent;
 *  - "This isn't me" discards the offer; "Sign in with Slack" starts the sign-in, keeping the PKCE verifier in this tab alone.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { useSurfaceLink } from './useSurfaceLink';
import * as service from '../services/surfaceLinkService';

const TOKEN = 'A'.repeat(43);
let seen: Array<ReturnType<typeof useSurfaceLink>> = [];
function Linker({ ready }: { ready: boolean }) {
  seen.push(useSurfaceLink(ready));
  return null;
}
const fetchMock = vi.fn();

beforeEach(() => {
  window.history.replaceState({}, '', `/?linkAccount=slack-premium.${TOKEN}`);
  seen = [];
  sessionStorage.clear();
  localStorage.setItem('idToken', 'id-token');
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); document.head.querySelectorAll('meta[name="referrer"]').forEach((m) => m.remove()); });

describe('a link offer from a client surface', () => {
  it('takes the token off the address at once and sends no referrer, before the person is signed in, and spends nothing', () => {
    render(<Linker ready={false} />);
    expect(window.location.search).not.toContain('linkAccount');
    expect(document.head.querySelector('meta[name="referrer"]')?.getAttribute('content')).toBe('no-referrer');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('once signed in, reads the offer and puts the account it names to the person, spending nothing', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200, json: async () => ({ teamId: 'T0STRATUM', accountName: 'Jordan Lee', expiresAt: '2026-11-24T12:10:00Z' }) });
    render(<Linker ready />);
    await waitFor(() => expect(seen.some((s) => s.pending)).toBe(true));
    expect(seen.find((s) => s.pending)!.pending).toEqual({ connectorId: 'slack-premium', token: TOKEN, teamId: 'T0STRATUM', accountName: 'Jordan Lee' });
    // DENY: the one call is the peek; nothing is spent or linked by opening the page.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/connectors\/slack-premium\/link\/token\/peek$/);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST', referrerPolicy: 'no-referrer' });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ token: TOKEN });
  });

  it('says so when the offer cannot be read', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 400, json: async () => ({ code: 'LINK_STATE_REFUSED' }) });
    render(<Linker ready />);
    await waitFor(() => expect(seen.some((s) => s.error === 'LINK_STATE_REFUSED')).toBe(true));
  });

  it('"This isn\'t me" discards the offer; confirming starts Sign in with Slack and keeps the verifier in this tab', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 204, json: async () => ({}) });
    await service.discardSurfaceLink({ connectorId: 'slack-premium', token: TOKEN });
    expect(String(fetchMock.mock.calls[0][0])).toMatch(/\/link\/token\/discard$/);
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ authorizeUrl: 'https://slack.com/openid/connect/authorize?state=st-1&nonce=n' }) });
    const url = await service.startSurfaceSignIn({ connectorId: 'slack-premium', token: TOKEN }, { pkce: async () => ({ verifier: 'v'.repeat(43), challenge: 'c'.repeat(43) }) });
    expect(url).toMatch(/^https:\/\/slack\.com\//);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ token: TOKEN, codeChallenge: 'c'.repeat(43) });
    expect(JSON.parse(sessionStorage.getItem('ae.vendorLink.st-1')!)).toEqual({ connectorId: 'slack-premium', verifier: 'v'.repeat(43) });
  });

  it('DENY: a sign-in URL to anywhere but Slack is refused', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ authorizeUrl: 'https://evil.example/authorize?state=st-1' }) });
    await expect(service.startSurfaceSignIn({ connectorId: 'slack-premium', token: TOKEN }, { pkce: async () => ({ verifier: 'v'.repeat(43), challenge: 'c'.repeat(43) }) })).rejects.toMatchObject({ code: 'BAD_ANSWER' });
  });

  it('reads only a well-formed offer', () => {
    expect(service.surfaceLinkOf(`?linkAccount=slack-premium.${TOKEN}`)).toEqual({ connectorId: 'slack-premium', token: TOKEN });
    expect(service.surfaceLinkOf(`?linkAccount=.${TOKEN}`)).toBeNull();
    expect(service.surfaceLinkOf('?linkAccount=slack-premium.short')).toBeNull();
    expect(service.surfaceLinkOf('?stepUp=x')).toBeNull();
  });
});
