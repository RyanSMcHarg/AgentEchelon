/**
 * A CONVERSATION CALL THE CLASSIFICATION BOUNDARY REFUSED IS SENT AGAIN, FOR AS LONG AS THE TAG MAY STILL BE ARRIVING.
 *
 * Every grant on a conversation is conditioned on the channel's `classification` tag, which a conversation receives just after
 * its create (`lib/channel-creation.ts`). The service evaluates that tag eventually, not at once: calls by the same session on
 * the same channel are allowed and refused within one second of each other for the first seconds after the tag lands (dev,
 * 2026-12-11: eleven refusals in one end-to-end run fell 0 to 10 seconds after their channel's tag, and one in the next run at 14), and
 * a single refusal has also been seen minutes later, with the calls either side allowed (dev, 2026-12-09).
 *
 * So a call that names a channel and is refused with `AccessDeniedException` is sent again:
 *
 * - **A young conversation** (its id says it was created under `YOUNG_CONVERSATION_MS` ago, `createdAtOfChannel`) is retried
 *   with a doubling wait from `YOUNG_FIRST_RETRY_MS` until it is that old, and the refusal after that stands.
 * - **Any other conversation** is sent once more after `REFUSED_ONCE_RETRY_MS`, and a second refusal stands.
 *
 * A refusal that stands is the caller's to handle as before (ADR-045, amended 2026-12-11): a call outside the caller's
 * classification is refused every time, so the boundary holds, and a caller that expects a refusal sees it later, not never. A
 * call that is allowed the first time is never delayed.
 *
 * Installed by every factory a messaging client comes from (`chimeMessagingClient`, `messagingClientAsAssistant`, and
 * `sessionClient` for both its ambient client and each session's), so each call site is covered without its own retry.
 */
import type { ChimeSDKMessagingClient } from '@aws-sdk/client-chime-sdk-messaging';

/** How long a refused call on a conversation that is not young waits before it is sent once more. */
export const REFUSED_ONCE_RETRY_MS = 1_500;
/** How long after its create a conversation's tag may still be arriving: a refusal inside this window is retried. */
export const YOUNG_CONVERSATION_MS = 20_000;
/** The first wait for a young conversation; each later wait doubles. */
export const YOUNG_FIRST_RETRY_MS = 500;
/** The most a young conversation's refused call is sent again, whatever the clocks say: a second bound beside its age. */
export const YOUNG_MAX_RETRIES = 6;

const NAME = 'aeConversationCallRefusedOnce';

type Wait = (ms: number) => Promise<void>;
const sleep: Wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * When a conversation was created, read from its channel id, or undefined for an id that does not carry it. Matches the ids
 * the platform itself writes (`newConversationChannelId`, `newDriftChannelId`, `newTypedChannelId` in `lib/channel-creation.ts`):
 * `conv-<ms>-<12 hex>` and `conv-<slug>-<ms>-<12 hex>`. A named channel (a team room, the admin notices channel) carries no
 * time, is created once, and takes the single retry.
 */
export function createdAtOfChannel(channelArn: string): number | undefined {
  const m = /\/channel\/conv-(?:[A-Za-z0-9_-]*?-)?(\d{13})-[0-9a-f]{12}$/.exec(channelArn);
  return m ? Number(m[1]) : undefined;
}

/** True for a call the retry covers: one that names a channel, refused by IAM. */
export function isARefusedConversationCall(input: unknown, err: unknown): boolean {
  const channelArn = (input as { ChannelArn?: unknown } | undefined)?.ChannelArn;
  return typeof channelArn === 'string' && channelArn.includes('/channel/') && (err as { name?: string } | undefined)?.name === 'AccessDeniedException';
}

/** Installs the retry on a messaging client, once, and returns it. */
export function sendARefusedConversationCallOnceMore<C extends Pick<ChimeSDKMessagingClient, 'middlewareStack'>>(
  client: C,
  wait: Wait = sleep,
  now: () => number = Date.now,
): C {
  // A client with no middleware stack (a stand-in) is returned as it is.
  if (typeof client?.middlewareStack?.add !== 'function' || client.middlewareStack.identify().some((m) => m.startsWith(NAME))) return client;
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (err) {
        if (!isARefusedConversationCall(args.input, err)) throw err;
        const channelArn = String((args.input as { ChannelArn: string }).ChannelArn);
        const createdAt = createdAtOfChannel(channelArn);
        // A CREATION TIME AHEAD OF THIS CLOCK IS SKEW, NOT A NEW CONVERSATION: only an age from 0 up to the window counts as young.
        const young = createdAt !== undefined && now() - createdAt >= 0 && now() - createdAt < YOUNG_CONVERSATION_MS;
        console.warn('[chime] a conversation call was refused; it is sent again', {
          command: (context as { commandName?: string }).commandName,
          young,
          ...(createdAt !== undefined ? { ageMs: now() - createdAt } : {}),
          message: String((err as Error)?.message ?? '').slice(0, 300),
        });
        if (!young) {
          await wait(REFUSED_ONCE_RETRY_MS);
          return next(args);
        }
        // A YOUNG CONVERSATION: a doubling wait until it is `YOUNG_CONVERSATION_MS` old, then one last call whose refusal stands.
        let delay = YOUNG_FIRST_RETRY_MS;
        for (let attempt = 1; ; attempt++) {
          const left = createdAt + YOUNG_CONVERSATION_MS - now();
          await wait(Math.max(0, Math.min(delay, left)));
          try {
            return await next(args);
          } catch (again) {
            if (!isARefusedConversationCall(args.input, again) || now() - createdAt >= YOUNG_CONVERSATION_MS || attempt >= YOUNG_MAX_RETRIES) throw again;
            delay *= 2;
          }
        }
      }
    },
    { step: 'initialize', name: NAME },
  );
  return client;
}
