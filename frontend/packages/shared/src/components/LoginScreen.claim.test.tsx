// @vitest-environment jsdom

/**
 * OPENED FROM A CLAIM LINK (`LoginScreen`, `onRequestOneTimePassword`): a person approved from the widget may have no account, so the
 * screen says their conversation is waiting and offers a one-time password emailed to the address in the form.
 *
 *  - The address in the form is the one the password goes to, and the screen says where it went.
 *  - An address that already has an account is told to sign in with it.
 *  - A refusal is shown in the person's words, never the server's.
 *  - Without a claim, the screen offers no one-time password.
 */
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import '../i18n';

vi.mock('../services/eventTrackingService', () => ({ setAuthToken: vi.fn(), trackEvent: vi.fn() }));

import { LoginScreen } from './LoginScreen';
import { ClaimAccountError } from '../services/claimAccount';

afterEach(cleanup);

const typeEmail = (v: string) => fireEvent.change(screen.getByLabelText(/email/i), { target: { value: v } });

describe('a sign-in opened from a claim link', () => {
  it('emails a one-time password to the address in the form, and says where it went', async () => {
    const request = vi.fn(async () => 'created' as const);
    render(<LoginScreen onLogin={vi.fn()} onRequestOneTimePassword={request} />);
    expect(screen.getByTestId('claim-intro')).toBeTruthy();
    typeEmail(' ada@example.com ');
    fireEvent.click(screen.getByTestId('one-time-password'));
    await waitFor(() => expect(screen.getByTestId('one-time-sent').textContent).toContain('ada@example.com'));
    expect(request).toHaveBeenCalledWith('ada@example.com');
    expect(screen.queryByTestId('one-time-password')).toBeNull();
  });

  it('asks for the address before sending anything', async () => {
    const request = vi.fn();
    render(<LoginScreen onLogin={vi.fn()} onRequestOneTimePassword={request} />);
    fireEvent.click(screen.getByTestId('one-time-password'));
    await waitFor(() => expect(screen.getByText('Enter your email address first.')).toBeTruthy());
    expect(request).not.toHaveBeenCalled();
  });

  it('tells an address that already has an account to sign in with it', async () => {
    render(<LoginScreen onLogin={vi.fn()} onRequestOneTimePassword={async () => 'exists'} />);
    typeEmail('ada@example.com');
    fireEvent.click(screen.getByTestId('one-time-password'));
    await waitFor(() => expect(screen.getByTestId('one-time-sent').textContent).toContain('already an account'));
  });

  it('shows a refusal in the person\'s words', async () => {
    render(<LoginScreen onLogin={vi.fn()} onRequestOneTimePassword={async () => { throw new ClaimAccountError('CLAIM_EXPIRED'); }} />);
    typeEmail('ada@example.com');
    fireEvent.click(screen.getByTestId('one-time-password'));
    await waitFor(() => expect(screen.getByText('This link has expired.')).toBeTruthy());
  });

  it('offers no one-time password without a claim', () => {
    render(<LoginScreen onLogin={vi.fn()} />);
    expect(screen.queryByTestId('one-time-password')).toBeNull();
    expect(screen.queryByTestId('claim-intro')).toBeNull();
  });
});

describe('a refused email and password', () => {
  it('is shown from the locale, the same words whether or not the account exists', async () => {
    const refused = Object.assign(new Error('User does not exist.'), { name: 'InvalidCredentialsError' });
    render(<LoginScreen onLogin={async () => { throw refused; }} />);
    typeEmail('ada@example.com');
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await waitFor(() => expect(screen.getByText('Invalid email or password')).toBeTruthy());
    expect(screen.queryByText('User does not exist.')).toBeNull();
  });
});
