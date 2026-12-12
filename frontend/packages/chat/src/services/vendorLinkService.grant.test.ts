/**
 * A PERSON'S OWN GRANT, STARTED AND COMPLETED IN THIS TAB (DESIGN-MEETING-REQUESTS 1): the grant is listed beside the account links,
 * started with a state made here and a verifier kept under it, and completed on the grant page through the grant route alone.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { completeLink, fetchLinks, GRANT_CALLBACK_PATH, linkReturnOf, startLink, unlinkAccount, VendorLinkError } from './vendorLinkService';

// The person API's base, which a deployment's own .env names and CI has none of.
vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com');

type Call = { url: string; method: string; body?: Record<string, unknown> };
let calls: Call[] = [];
let answer: (url: string, method: string, body?: Record<string, unknown>) => { status: number; json?: unknown };

beforeEach(() => {
  calls = [];
  localStorage.setItem('idToken', 'token');
  sessionStorage.clear();
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url, method: String(init.method), body });
    const a = answer(url, String(init.method), body);
    return { ok: a.status < 400, status: a.status, statusText: '', json: async () => a.json ?? {} };
  }));
});
afterEach(() => vi.unstubAllGlobals());

const PKCE = async () => ({ verifier: 'verifier-1', challenge: 'challenge-1' });

describe('the list', () => {
  it('lists each grant beside the account links, marked as a grant', async () => {
    answer = (url) => (url.endsWith('/connectors/grants')
      ? { status: 200, json: { grants: [{ connectorId: 'owner-calendar', vendor: 'google-calendar', granted: false }] } }
      : { status: 200, json: { connectors: [{ connectorId: 'oncall', vendor: 'pagerduty', linked: true }] } });
    expect(await fetchLinks()).toEqual([
      { connectorId: 'oncall', vendor: 'pagerduty', linked: true },
      { connectorId: 'owner-calendar', vendor: 'google-calendar', linked: false, kind: 'grant' },
    ]);
  });

  it('a deployment that serves no grants route offers no grant, and still lists its links', async () => {
    answer = (url) => (url.endsWith('/connectors/grants') ? { status: 404 } : { status: 200, json: { connectors: [] } });
    expect(await fetchLinks()).toEqual([]);
  });
});

describe('a grant, started and completed', () => {
  it('starts with a state made here, keeps the verifier under it, and completes through the grant route', async () => {
    let state = '';
    answer = (url, _m, body) => {
      if (url.endsWith('/grant/start')) {
        state = String(body?.state);
        return { status: 200, json: { authorizeUrl: `https://accounts.example.com/auth?state=${state}` } };
      }
      return { status: 204 };
    };
    const url = await startLink('owner-calendar', { kind: 'grant', pkce: PKCE });
    expect(new URL(url).searchParams.get('state')).toBe(state);
    expect(calls[0].body).toEqual({ codeChallenge: 'challenge-1', state, redirectUri: `${window.location.origin}${GRANT_CALLBACK_PATH}` });

    expect(linkReturnOf({ pathname: GRANT_CALLBACK_PATH, search: `?code=c-1&state=${state}` })).toEqual({ code: 'c-1', state });
    expect(await completeLink('c-1', state)).toEqual({ connectorId: 'owner-calendar' });
    const done = calls[calls.length - 1];
    expect(done.url).toMatch(/\/connectors\/owner-calendar\/grant$/);
    expect(done.body).toEqual({ code: 'c-1', redirectUri: `${window.location.origin}${GRANT_CALLBACK_PATH}`, codeVerifier: 'verifier-1' });
  });

  it('DENY: an answer for another state is refused, and a return this tab did not start completes nothing', async () => {
    answer = () => ({ status: 200, json: { authorizeUrl: 'https://accounts.example.com/auth?state=someone-elses' } });
    await expect(startLink('owner-calendar', { kind: 'grant', pkce: PKCE })).rejects.toBeInstanceOf(VendorLinkError);
    const before = calls.length;
    await expect(completeLink('c-1', 'never-started')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(calls.length).toBe(before);
  });

  it('revokes a grant on the grant route', async () => {
    answer = () => ({ status: 204 });
    await unlinkAccount('owner-calendar', 'grant');
    expect(calls[0]).toMatchObject({ method: 'DELETE' });
    expect(calls[0].url).toMatch(/\/connectors\/owner-calendar\/grant$/);
  });
});
