/**
 * The linked accounts section of Account settings (P-13): each linkable vendor account with whether it is linked and the one
 * control that links or unlinks it; linking sends the browser to the vendor with only a PKCE challenge having left the tab,
 * and the return completes the link this tab started alone. A refusal is said in the client's own words (tenet D11), and a
 * deployment with nothing to link shows no section.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import '@ae/shared/i18n';
import LinkedAccounts from './LinkedAccounts';
import { VendorLinkError, completeLink, linkReturnOf, pkcePair, startLink } from '../services/vendorLinkService';

const PD = { connectorId: 'pagerduty', vendor: 'pagerduty', linked: false };

describe('the linked accounts section', () => {
  it('lists the vendor by name with its state, and links by sending the browser to the vendor', async () => {
    const user = userEvent.setup();
    const go = vi.fn();
    const start = vi.fn().mockResolvedValue('https://identity.pagerduty.com/oauth/authorize?state=s');
    render(<LinkedAccounts deps={{ load: async () => [PD], start, go }} />);
    expect(await screen.findByText('PagerDuty')).toBeInTheDocument();
    expect(screen.getByText('Not linked')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Link your PagerDuty account' }));
    expect(start).toHaveBeenCalledWith('pagerduty');
    expect(go).toHaveBeenCalledWith('https://identity.pagerduty.com/oauth/authorize?state=s');
  });

  it('unlinks a linked account and says so', async () => {
    const user = userEvent.setup();
    const unlink = vi.fn().mockResolvedValue(undefined);
    const load = vi.fn().mockResolvedValueOnce([{ ...PD, linked: true }]).mockResolvedValueOnce([PD]);
    render(<LinkedAccounts deps={{ load, unlink }} />);
    await user.click(await screen.findByRole('button', { name: 'Unlink your PagerDuty account' }));
    expect(unlink).toHaveBeenCalledWith('pagerduty');
    expect(await screen.findByText('Your PagerDuty account is unlinked.')).toBeInTheDocument();
    expect(screen.getByText('Not linked')).toBeInTheDocument();
  });

  it('says what a completed return came to, and a refusal in its own words', async () => {
    const { unmount } = render(<LinkedAccounts outcome="linked" deps={{ load: async () => [{ ...PD, linked: true }] }} />);
    expect(await screen.findByText('Your account is linked.')).toBeInTheDocument();
    unmount();
    render(<LinkedAccounts outcome="ACCOUNT_ALREADY_LINKED" deps={{ load: async () => [PD] }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('That account is already linked to someone else.');
  });

  it('says a failed read, never shown as nothing linked', async () => {
    render(<LinkedAccounts deps={{ load: async () => { throw new VendorLinkError('HTTP_500', 'raw server text'); } }} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Your linked accounts could not be loaded or changed. Try again shortly.');
    expect(screen.queryByText('raw server text')).toBeNull();
  });

  it('shows nothing where no connector may be linked', async () => {
    const load = vi.fn().mockResolvedValue([]);
    const { container } = render(<LinkedAccounts deps={{ load }} />);
    await vi.waitFor(() => expect(load).toHaveBeenCalled());
    await vi.waitFor(() => expect(container.querySelector('section')).toBeNull());
  });
});

describe('the link flow in the tab', () => {
  beforeEach(() => {
    sessionStorage.clear();
    localStorage.setItem('idToken', 'id-token');
    vi.stubEnv('VITE_PERSON_API_URL', 'https://person.example.com');
  });

  it('makes an S256 pair: a 43-character verifier and its SHA-256, base64url', async () => {
    const { verifier, challenge } = await pkcePair();
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    expect(challenge).toBe(btoa(String.fromCharCode(...digest)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  });

  it('sends only the challenge to start, keeps the verifier under the answered state, and sends it once to complete', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ authorizeUrl: 'https://identity.pagerduty.com/oauth/authorize?state=st-1' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ linked: true }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    await startLink('pagerduty', { pkce: async () => ({ verifier: 'the-verifier', challenge: 'the-challenge' }) });
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ codeChallenge: 'the-challenge' });
    expect(fetchMock.mock.calls[0][0]).toBe('https://person.example.com/connectors/pagerduty/link');
    expect(fetchMock.mock.calls[0][1].headers.Authorization).toBe('Bearer id-token');

    await expect(completeLink('code-1', 'st-1')).resolves.toEqual({ connectorId: 'pagerduty' });
    expect(fetchMock.mock.calls[1][0]).toBe('https://person.example.com/connectors/pagerduty/link/callback');
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ code: 'code-1', state: 'st-1', codeVerifier: 'the-verifier' });
    // TAKEN ONCE: a second completion with the same state finds nothing this tab started, and asks nobody.
    await expect(completeLink('code-1', 'st-1')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });

  it('a return to a state this tab never started is refused before anything is sent', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(completeLink('code-1', 'forged')).rejects.toMatchObject({ code: 'LINK_STATE_REFUSED' });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it('reads the vendor\'s return only on the link page', () => {
    expect(linkReturnOf({ pathname: '/connectors/link', search: '?code=c&state=s' })).toEqual({ code: 'c', state: 's' });
    expect(linkReturnOf({ pathname: '/connectors/link', search: '?error=access_denied&state=s' })).toEqual({ error: 'access_denied' });
    expect(linkReturnOf({ pathname: '/', search: '?code=c&state=s' })).toBeNull();
  });
});
