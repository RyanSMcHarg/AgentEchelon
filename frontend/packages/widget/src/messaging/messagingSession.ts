/**
 * ONE SHARED AMAZON CHIME SDK MESSAGING SESSION PER APPINSTANCEUSER, for the widget's frame.
 *
 * One `DefaultMessagingSession` (amazon-chime-sdk-js) per person, reused across listeners and kept on
 * `window` so a remount converges on one socket. The session is app-level, so every listener sees every
 * channel's events and decides what is relevant from the event's `channelArn`. UPDATE is how the async
 * processor replaces a placeholder in place, so a listener upserts by message id.
 *
 * A backgrounded tab's socket can be severed silently: when the tab returns and no frame has arrived for
 * five minutes, the session is restarted and its listeners re-read what they hold. A drop while the tab is
 * visible restarts the session after a growing delay. The delay is armed in that failure path only, a
 * recovery and never a poll (tenet D6). A hidden tab is left alone until it returns.
 *
 * The credentials are a provider (`WidgetSession.credentials`), so the SDK asks again near expiry and a
 * restart always connects with a fresh session credential.
 */
import { ChimeSDKMessagingClient, GetMessagingSessionEndpointCommand } from '@aws-sdk/client-chime-sdk-messaging';
import {
  ConsoleLogger,
  DefaultMessagingSession,
  LogLevel,
  MessagingSessionConfiguration,
  type MessagingSession,
} from 'amazon-chime-sdk-js';
import type { CredentialProvider } from '../session/widgetSession';

/** A channel-message event, normalized from the raw WebSocket payload. */
export interface IncomingChannelMessage {
  messageId: string;
  /** Raw Content, still URI-encoded where the sender encoded it. */
  content: string;
  contentType?: string;
  metadata?: string;
  senderArn?: string;
  senderName?: string;
  createdTimestamp?: string;
  targetArns?: string[];
  /**
   * A CONTROL message (a meeting's ring, its ring-off): delivered on the socket, never stored, and never a message of
   * the conversation. Only the meeting ring reads it (`meeting/useWidgetRing.ts`).
   */
  control?: boolean;
}

export type SocketEvent =
  | { kind: 'message'; channelArn: string; created: boolean; message: IncomingChannelMessage }
  | { kind: 'delete'; channelArn: string; messageId: string }
  | { kind: 'send-failed'; channelArn: string; metadata?: string }
  | { kind: 'membership'; channelArn: string; memberArn?: string; added: boolean }
  | { kind: 'channel-updated'; channelArn: string; name?: string; metadata?: string }
  | { kind: 'channel-deleted'; channelArn: string };

export interface SocketListener {
  onEvent?: (event: SocketEvent) => void;
  /** Every (re)connect. A listener re-reads what the socket would have pushed while it was down. */
  onConnected?: () => void;
  onDisconnected?: () => void;
}

const STALE_MS = 5 * 60 * 1000;
/** The delays before each restart of a dropped socket, in milliseconds; the last repeats. */
export const RECONNECT_DELAYS_MS = [2_000, 5_000, 10_000, 30_000];

class SharedMessagingSession {
  readonly userArn: string;
  refCount = 0;
  private session: MessagingSession | null = null;
  private starting: Promise<void> | null = null;
  private connected = false;
  private lastFrameAt = 0;
  private stopping = false;
  private drops = 0;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly listeners = new Set<SocketListener>();
  private readonly client: ChimeSDKMessagingClient;
  private visibilityHandler: (() => void) | null = null;

  constructor(userArn: string, region: string, credentials: CredentialProvider) {
    this.userArn = userArn;
    this.client = new ChimeSDKMessagingClient({ region, credentials });
  }

  async ensureStarted(): Promise<void> {
    if (this.connected) return;
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  private async start(): Promise<void> {
    const ep = await this.client.send(new GetMessagingSessionEndpointCommand({}));
    const configuration = new MessagingSessionConfiguration(this.userArn, null, ep.Endpoint?.Url, this.client);
    const session = new DefaultMessagingSession(configuration, new ConsoleLogger('AEWidgetMessaging', LogLevel.WARN));
    session.addObserver({
      messagingSessionDidStart: () => {
        this.connected = true;
        this.drops = 0;
        this.lastFrameAt = Date.now();
        this.listeners.forEach((l) => l.onConnected?.());
      },
      messagingSessionDidStop: () => {
        this.connected = false;
        this.listeners.forEach((l) => l.onDisconnected?.());
        if (this.stopping) {
          this.stopping = false;
          return;
        }
        this.scheduleRestart();
      },
      messagingSessionDidReceiveMessage: (message) => {
        this.lastFrameAt = Date.now();
        this.dispatch(message as unknown as RawFrame);
      },
    });
    await session.start();
    this.session = session;
    this.installVisibilityReconnect();
  }

  private scheduleRestart(): void {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    const delay = RECONNECT_DELAYS_MS[Math.min(this.drops, RECONNECT_DELAYS_MS.length - 1)];
    this.drops += 1;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      void this.restart().catch(() => this.scheduleRestart());
    }, delay);
  }

  private dispatch(frame: RawFrame): void {
    const type = frame?.type;
    if (!type || !frame.payload) return;
    let payload: RawPayload;
    try {
      payload = JSON.parse(frame.payload) as RawPayload;
    } catch {
      return;
    }
    const channelArn = payload.ChannelArn;
    if (!channelArn) return;
    const event = this.toEvent(type, channelArn, payload);
    if (event) this.listeners.forEach((l) => l.onEvent?.(event));
  }

  private toEvent(type: string, channelArn: string, p: RawPayload): SocketEvent | null {
    switch (type) {
      case 'CREATE_CHANNEL_MESSAGE':
      case 'UPDATE_CHANNEL_MESSAGE':
        if (!p.MessageId) return null;
        return {
          kind: 'message',
          channelArn,
          created: type === 'CREATE_CHANNEL_MESSAGE',
          message: {
            messageId: p.MessageId,
            content: p.Content ?? '',
            contentType: p.ContentType,
            metadata: p.Metadata,
            senderArn: p.Sender?.Arn,
            senderName: p.Sender?.Name,
            createdTimestamp: p.CreatedTimestamp,
            targetArns: p.Target?.map((t) => t.MemberArn).filter((a): a is string => !!a),
            ...(p.Type === 'CONTROL' ? { control: true } : {}),
          },
        };
      case 'DELETE_CHANNEL_MESSAGE':
      case 'REDACT_CHANNEL_MESSAGE':
        return p.MessageId ? { kind: 'delete', channelArn, messageId: p.MessageId } : null;
      case 'FAILED_CREATE_CHANNEL_MESSAGE':
      case 'DENIED_CREATE_CHANNEL_MESSAGE':
        return { kind: 'send-failed', channelArn, metadata: p.Metadata };
      case 'CREATE_CHANNEL_MEMBERSHIP':
      case 'DELETE_CHANNEL_MEMBERSHIP':
        return { kind: 'membership', channelArn, memberArn: p.Member?.Arn, added: type === 'CREATE_CHANNEL_MEMBERSHIP' };
      case 'UPDATE_CHANNEL':
        return { kind: 'channel-updated', channelArn, name: p.Name, metadata: p.Metadata };
      case 'DELETE_CHANNEL':
        return { kind: 'channel-deleted', channelArn };
      default:
        return null;
    }
  }

  add(listener: SocketListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  isConnected(): boolean {
    return this.connected;
  }

  private installVisibilityReconnect(): void {
    if (this.visibilityHandler || typeof document === 'undefined') return;
    this.visibilityHandler = () => {
      if (document.visibilityState !== 'visible') return;
      if (!this.connected || Date.now() - this.lastFrameAt > STALE_MS) void this.restart().catch(() => this.scheduleRestart());
    };
    document.addEventListener('visibilitychange', this.visibilityHandler);
  }

  async restart(): Promise<void> {
    this.stopSocket();
    await this.ensureStarted();
  }

  private stopSocket(): void {
    try {
      if (this.session) {
        this.stopping = true;
        this.session.stop();
      }
    } catch {
      this.stopping = false;
    }
    this.session = null;
    this.connected = false;
  }

  stop(): void {
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = null;
    }
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.stopSocket();
    this.listeners.clear();
  }
}

interface RawFrame {
  type?: string;
  payload?: string;
}
interface RawPayload {
  ChannelArn?: string;
  Type?: string;
  MessageId?: string;
  Content?: string;
  ContentType?: string;
  Metadata?: string;
  Name?: string;
  CreatedTimestamp?: string;
  Sender?: { Arn?: string; Name?: string };
  Target?: Array<{ MemberArn?: string }>;
  Member?: { Arn?: string };
}

interface SessionWindow {
  __aeWidgetMessagingSession?: SharedMessagingSession;
}

/**
 * Listen on the person's shared session, starting it on first use. Throws when the socket cannot start;
 * the caller retries. `release()` removes the listener and stops the socket with its last listener.
 */
export async function acquireMessagingSocket(args: {
  userArn: string;
  region: string;
  credentials: CredentialProvider;
  listener: SocketListener;
}): Promise<{ release: () => void; isConnected: () => boolean }> {
  const w = window as unknown as SessionWindow;
  let shared = w.__aeWidgetMessagingSession;
  if (shared && shared.userArn !== args.userArn) {
    shared.stop();
    shared = undefined;
  }
  if (!shared) {
    shared = new SharedMessagingSession(args.userArn, args.region, args.credentials);
    w.__aeWidgetMessagingSession = shared;
  }
  const session = shared;
  session.refCount += 1;
  const remove = session.add(args.listener);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    remove();
    session.refCount -= 1;
    if (session.refCount <= 0) {
      session.stop();
      if (w.__aeWidgetMessagingSession === session) w.__aeWidgetMessagingSession = undefined;
    }
  };
  try {
    await session.ensureStarted();
  } catch (err) {
    release();
    throw err;
  }
  return { release, isConnected: () => session.isConnected() };
}
