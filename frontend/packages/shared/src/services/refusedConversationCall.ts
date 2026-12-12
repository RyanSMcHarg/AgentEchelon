/**
 * A CONVERSATION CALL THE CLASSIFICATION BOUNDARY REFUSED IS SENT AGAIN, FOR AS LONG AS THE TAG MAY STILL BE ARRIVING.
 *
 * The browser's form of `backend/lambda/src/lib/chime/refused-once.ts`, which says why (ADR-045, amended 2026-12-11): a
 * conversation is tagged just after its create and the tag is evaluated eventually, so a correctly classified session is
 * refused, now and then, in a new conversation's first seconds. A backend test holds the two to one another.
 *
 * A young conversation (its id says it was created under `YOUNG_CONVERSATION_MS` ago) is retried with a doubling wait from
 * `YOUNG_FIRST_RETRY_MS` until it is that old; any other conversation once after `REFUSED_ONCE_RETRY_MS`. A refusal that
 * survives stands, and a call allowed the first time is never delayed.
 */
import type { ChimeSDKMessagingClient } from '@aws-sdk/client-chime-sdk-messaging';

export const REFUSED_ONCE_RETRY_MS = 1_500;
export const YOUNG_CONVERSATION_MS = 20_000;
export const YOUNG_FIRST_RETRY_MS = 500;
/** The most a young conversation's refused call is sent again, whatever the clocks say: a second bound beside its age. */
export const YOUNG_MAX_RETRIES = 6;

const NAME = 'aeConversationCallRefusedOnce';

type Wait = (ms: number) => Promise<void>;
const sleep: Wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** When a conversation was created, from the ids the platform writes (`conv-<ms>-<hex>`, `conv-<slug>-<ms>-<hex>`). */
export function createdAtOfChannel(channelArn: string): number | undefined {
  const m = /\/channel\/conv-(?:[A-Za-z0-9_-]*?-)?(\d{13})-[0-9a-f]{12}$/.exec(channelArn);
  return m ? Number(m[1]) : undefined;
}

const refused = (input: unknown, err: unknown): boolean => {
  const channelArn = (input as { ChannelArn?: unknown } | undefined)?.ChannelArn;
  const name = (err as { name?: string } | undefined)?.name;
  return typeof channelArn === 'string' && channelArn.includes('/channel/') && (name === 'AccessDeniedException' || name === 'ForbiddenException');
};

/** Installs the retry on a messaging client, once, and returns it. */
export function sendARefusedConversationCallAgain(client: ChimeSDKMessagingClient, wait: Wait = sleep, now: () => number = Date.now): ChimeSDKMessagingClient {
  if (client.middlewareStack.identify().some((m) => m.startsWith(NAME))) return client;
  client.middlewareStack.add(
    (next) => async (args) => {
      try {
        return await next(args);
      } catch (err) {
        if (!refused(args.input, err)) throw err;
        const createdAt = createdAtOfChannel(String((args.input as { ChannelArn: string }).ChannelArn));
        // A creation time ahead of this clock is skew between the server's clock and this one, not a new conversation.
        if (createdAt === undefined || now() - createdAt < 0 || now() - createdAt >= YOUNG_CONVERSATION_MS) {
          await wait(REFUSED_ONCE_RETRY_MS);
          return next(args);
        }
        let delay = YOUNG_FIRST_RETRY_MS;
        for (let attempt = 1; ; attempt++) {
          await wait(Math.max(0, Math.min(delay, createdAt + YOUNG_CONVERSATION_MS - now())));
          try {
            return await next(args);
          } catch (again) {
            if (!refused(args.input, again) || now() - createdAt >= YOUNG_CONVERSATION_MS || attempt >= YOUNG_MAX_RETRIES) throw again;
            delay *= 2;
          }
        }
      }
    },
    { step: 'initialize', name: NAME },
  );
  return client;
}
