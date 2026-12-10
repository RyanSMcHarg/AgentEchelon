// @vitest-environment jsdom

/**
 * THE EMAIL FORM SIGNS A PERSON IN WHEREVER THEIR ACCOUNT IS (`AuthProvider`, `signInAtTheAccountsPool`): the deployment's own
 * pool first, then each other pool whose issuer declares `signIn.password`. Nobody chooses a pool.
 *
 *  - A person whose account is in another pool is signed in there, and the session is recorded under that pool's issuer.
 *  - A person whose account is in the deployment's pool is signed in there, and the other pool is never asked.
 *  - DENY: a password no pool holds is refused, after every pool said no.
 *  - A password reset is asked of every pool, and confirmed at the one that sent the code.
 */
import { render, act } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { send, InitiateAuthCommand, ForgotPasswordCommand, ConfirmForgotPasswordCommand } = vi.hoisted(() => {
  const cmd = (name: string) => class { readonly name = name; input: Record<string, unknown>; constructor(input: Record<string, unknown>) { this.input = input; } };
  return {
    send: vi.fn(),
    InitiateAuthCommand: cmd('InitiateAuth'),
    ForgotPasswordCommand: cmd('ForgotPassword'),
    ConfirmForgotPasswordCommand: cmd('ConfirmForgotPassword'),
  };
});

vi.mock('@aws-sdk/client-cognito-identity-provider', () => ({
  CognitoIdentityProviderClient: class { send = send; },
  InitiateAuthCommand,
  ForgotPasswordCommand,
  ConfirmForgotPasswordCommand,
  SignUpCommand: class {},
  ConfirmSignUpCommand: class {},
  RespondToAuthChallengeCommand: class {},
  ResendConfirmationCodeCommand: class {},
  GlobalSignOutCommand: class {},
  RevokeTokenCommand: class {},
}));

vi.mock('../platform/config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../platform/config')>()),
  USER_POOL_CLIENT_ID: 'own-client',
  SIGN_IN_ISSUERS_JSON: JSON.stringify([{
    id: 'site-pool', kind: 'cognito-pool', displayName: { en: 'site-pool' },
    discoveryUrl: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_site/.well-known/openid-configuration',
    issuer: 'https://cognito-idp.us-east-1.amazonaws.com/us-east-1_site', clientId: 'site-client',
    providers: [{ name: 'LinkedIn', displayName: { en: 'LinkedIn' } }], password: true,
  }]),
}));

vi.mock('../services/eventTrackingService', () => ({ setAuthToken: vi.fn(), trackEvent: vi.fn() }));
const { exchange } = vi.hoisted(() => ({ exchange: vi.fn() }));
vi.mock('../services/credentialExchange', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/credentialExchange')>()),
  exchangeCredentials: exchange,
}));

import { AuthProvider, useAuth } from './AuthProvider';
import { endSessionEpoch } from '../services/sessionEpoch';
import { sessionIssuerId } from '../services/redirectSignIn';

const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const idToken = `h.${b64({ sub: 's', email: 'ada@example.com', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const signedIn = { AuthenticationResult: { AccessToken: 'a', IdToken: idToken, RefreshToken: 'r' } };
const no = (name: string) => Object.assign(new Error(name), { name });

type Auth = ReturnType<typeof useAuth>;
function mountAuth(): () => Auth {
  let ctx: Auth | null = null;
  const Probe = () => { ctx = useAuth(); return null; };
  render(<AuthProvider><Probe /></AuthProvider>);
  return () => ctx!;
}

/** The client each call of one kind went to, in order. */
const clientsAsked = (kind: string) => send.mock.calls.map(([c]) => c).filter((c) => c.name === kind).map((c) => c.input.ClientId);

beforeEach(() => {
  send.mockReset();
  exchange.mockReset().mockResolvedValue({
    credentials: { accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' },
    userArn: 'arn:aws:chime:us-east-1:111:app-instance/i/user/0192f3a4-5b6c-7d8e-9f01-23456789abcd',
    tier: 'customer',
    consoleRole: null,
  });
  endSessionEpoch();
  localStorage.clear();
  sessionStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('the email form', () => {
  it('signs in a person whose account is in another pool there, and records the session under that pool', async () => {
    send.mockImplementation(async (c: { name: string; input: { ClientId: string } }) => {
      if (c.name !== 'InitiateAuth') return {};
      if (c.input.ClientId === 'own-client') throw no('NotAuthorizedException');
      return signedIn;
    });
    const auth = mountAuth();
    await act(async () => { await auth().login('ada@example.com', 'pw'); });
    expect(clientsAsked('InitiateAuth')).toEqual(['own-client', 'site-client']);
    expect(sessionIssuerId()).toBe('site-pool');
  });

  it('signs in a person whose account is in the deployment\'s pool there, and asks no other pool', async () => {
    send.mockImplementation(async (c: { name: string }) => (c.name === 'InitiateAuth' ? signedIn : {}));
    const auth = mountAuth();
    await act(async () => { await auth().login('ada@example.com', 'pw'); });
    expect(clientsAsked('InitiateAuth')).toEqual(['own-client']);
    expect(sessionIssuerId()).toBeNull();
  });

  it('DENY: refuses a password no pool holds, once every pool said no', async () => {
    send.mockImplementation(async (c: { name: string }) => {
      if (c.name === 'InitiateAuth') throw no('NotAuthorizedException');
      return {};
    });
    const auth = mountAuth();
    await expect(act(async () => { await auth().login('ada@example.com', 'wrong'); })).rejects.toThrow('Invalid email or password');
    expect(clientsAsked('InitiateAuth')).toEqual(['own-client', 'site-client']);
    expect(localStorage.getItem('idToken')).toBeNull();
  });

  it('DENY: a wrong password at one pool and no account at a later one is the same refusal, never "User does not exist"', async () => {
    send.mockImplementation(async (c: { name: string; input: { ClientId: string } }) => {
      if (c.name !== 'InitiateAuth') return {};
      throw no(c.input.ClientId === 'own-client' ? 'NotAuthorizedException' : 'UserNotFoundException');
    });
    const auth = mountAuth();
    let refused: unknown;
    await act(async () => { refused = await auth().login('ada@example.com', 'wrong').then(() => undefined, (e: Error) => e); });
    expect(refused).toBeInstanceOf(Error);
    expect((refused as Error).name).toBe('InvalidCredentialsError');
    expect((refused as Error).message).toBe('Invalid email or password');
  });

  it('DENY: an email no pool holds is refused exactly as a wrong password is, so the form never says whether an account exists', async () => {
    send.mockImplementation(async (c: { name: string; input: { ClientId: string } }) => {
      if (c.name !== 'InitiateAuth') return {};
      throw no(c.input.ClientId === 'own-client' ? 'UserNotFoundException' : 'InvalidParameterException');
    });
    const auth = mountAuth();
    let refused: unknown;
    await act(async () => { refused = await auth().login('nobody@example.com', 'pw').then(() => undefined, (e: Error) => e); });
    expect((refused as Error).name).toBe('InvalidCredentialsError');
  });

  it('asks every pool for a password reset, and confirms it at the pool that sent the code', async () => {
    send.mockImplementation(async (c: { name: string; input: { ClientId: string } }) => {
      if (c.name === 'ForgotPassword') return c.input.ClientId === 'site-client' ? { CodeDeliveryDetails: {} } : Promise.reject(no('UserNotFoundException'));
      if (c.name === 'ConfirmForgotPassword' && c.input.ClientId === 'own-client') throw no('CodeMismatchException');
      return {};
    });
    const auth = mountAuth();
    await act(async () => { await auth().forgotPassword('ada@example.com'); });
    expect(clientsAsked('ForgotPassword')).toEqual(['own-client', 'site-client']);
    await act(async () => { await auth().confirmForgotPassword('ada@example.com', '123456', 'new-password-1'); });
    expect(clientsAsked('ConfirmForgotPassword')).toEqual(['own-client', 'site-client']);
  });
});
