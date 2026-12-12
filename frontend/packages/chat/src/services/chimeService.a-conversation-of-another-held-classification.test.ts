/**
 * A PERSON WHO HOLDS SEVERAL CLASSIFICATIONS ACTS IN A CONVERSATION THROUGH A SESSION VENDED FOR IT (ADR-073). The default session
 * acts in the person's default classification; a call naming a conversation that IAM refuses on it is retried once through a
 * session vended for that conversation, which is kept for the conversation's later calls. Any other failure, and any call
 * naming no conversation, is answered as before.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const vendedFor: unknown[] = [];
const conversationSend = vi.fn();
vi.mock('@aws-sdk/client-chime-sdk-messaging', async (importOriginal) => {
  const real = await importOriginal<typeof import('@aws-sdk/client-chime-sdk-messaging')>();
  return {
    ...real,
    // The refused-call retry installs itself on the stack; this client answers from conversationSend alone.
    ChimeSDKMessagingClient: vi.fn().mockImplementation(function () { return { send: conversationSend, middlewareStack: { identify: () => [] as string[], add: () => undefined } }; }),
  };
});
vi.mock('@ae/shared', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@ae/shared')>()),
  trackEvent: vi.fn(),
  exchangeCredentialsProvider: vi.fn((_token: string, body?: unknown) => { vendedFor.push(body); return async () => ({}); }),
}));

import { chimeService } from './chimeService';

const USER = 'arn:aws:chime:us-east-1:1:app-instance/i/user/u1';
const CHANNEL = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/c1';
const denied = () => Object.assign(new Error('not authorized'), { name: 'AccessDeniedException' });

function withDefaultSession(send: ReturnType<typeof vi.fn>) {
  const svc = chimeService as unknown as { messagingClient: unknown; userArn: string | null; idToken: string | null; conversationClients: Map<string, unknown> };
  svc.messagingClient = { send };
  svc.userArn = USER;
  svc.idToken = 'id-token';
  svc.conversationClients.clear();
}

describe('a conversation of another held classification', () => {
  beforeEach(() => { vendedFor.length = 0; conversationSend.mockReset(); });

  it('is retried once through a session vended for that conversation, and keeps it', async () => {
    const defaultSend = vi.fn().mockRejectedValue(denied());
    withDefaultSession(defaultSend);
    conversationSend.mockResolvedValue({ MessageId: 'm1' });

    await chimeService.sendMessage(CHANNEL, 'hi');
    expect(vendedFor).toEqual([{ channelArn: CHANNEL }]);
    expect(conversationSend).toHaveBeenCalledTimes(1);

    await chimeService.sendMessage(CHANNEL, 'again');
    expect(defaultSend).toHaveBeenCalledTimes(1);
    expect(conversationSend).toHaveBeenCalledTimes(2);
    expect(vendedFor).toHaveLength(1);
  });

  it('answers through the default session when it reaches the conversation, vending nothing', async () => {
    const defaultSend = vi.fn().mockResolvedValue({ MessageId: 'm1' });
    withDefaultSession(defaultSend);
    await chimeService.sendMessage(CHANNEL, 'hi');
    expect(vendedFor).toEqual([]);
    expect(conversationSend).not.toHaveBeenCalled();
  });

  it('passes on a failure that is not a refusal, vending nothing', async () => {
    withDefaultSession(vi.fn().mockRejectedValue(Object.assign(new Error('throttled'), { name: 'ThrottledClientException' })));
    await expect(chimeService.sendMessage(CHANNEL, 'hi')).rejects.toThrow('throttled');
    expect(vendedFor).toEqual([]);
  });

  it('passes on the refusal when the conversation session is refused too, keeping nothing', async () => {
    withDefaultSession(vi.fn().mockRejectedValue(denied()));
    conversationSend.mockRejectedValue(denied());
    await expect(chimeService.sendMessage(CHANNEL, 'hi')).rejects.toThrow('not authorized');
    const svc = chimeService as unknown as { conversationClients: Map<string, unknown> };
    expect(svc.conversationClients.has(CHANNEL)).toBe(false);
  });
});
