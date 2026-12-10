/**
 * A CONVERSATION CALL THE CLASSIFICATION BOUNDARY REFUSED IS SENT ONCE MORE.
 *
 * Every grant on a conversation is conditioned on the channel's `classification` tag, which a conversation receives just after
 * its create (`lib/channel-creation.ts`). The service has been seen to evaluate a channel as untagged for one call minutes after
 * the tag landed, while the calls either side by the same role on the same channel are allowed: on dev, a workflow step's
 * membership listing, a vend's membership read and a run's send, each once, two to four minutes after the create.
 *
 * So a call that names a channel and is refused with `AccessDeniedException` is sent once more after `REFUSED_ONCE_RETRY_MS`.
 * A second refusal stands, and is the caller's to handle as before: a call outside the caller's classification is refused
 * twice, so the boundary holds, and a caller that expects a refusal sees it `REFUSED_ONCE_RETRY_MS` later.
 *
 * It is installed by the two factories every messaging client comes from (`chimeMessagingClient`, `messagingClientAsAssistant`),
 * so each call site is covered without its own retry.
 */
import type { ChimeSDKMessagingClient } from '@aws-sdk/client-chime-sdk-messaging';

/** How long a refused conversation call waits before it is sent once more. */
export const REFUSED_ONCE_RETRY_MS = 1_500;

const NAME = 'aeConversationCallRefusedOnce';

type Wait = (ms: number) => Promise<void>;
const sleep: Wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** True for a call the retry covers: one that names a channel, refused by IAM. */
export function isARefusedConversationCall(input: unknown, err: unknown): boolean {
  const channelArn = (input as { ChannelArn?: unknown } | undefined)?.ChannelArn;
  return typeof channelArn === 'string' && channelArn.includes('/channel/') && (err as { name?: string } | undefined)?.name === 'AccessDeniedException';
}

/** Installs the retry on a messaging client, once, and returns it. */
export function sendARefusedConversationCallOnceMore<C extends Pick<ChimeSDKMessagingClient, 'middlewareStack'>>(client: C, wait: Wait = sleep): C {
  // A client with no middleware stack (a stand-in) is returned as it is.
  if (typeof client?.middlewareStack?.add !== 'function' || client.middlewareStack.identify().some((m) => m.startsWith(NAME))) return client;
  client.middlewareStack.add(
    (next, context) => async (args) => {
      try {
        return await next(args);
      } catch (err) {
        if (!isARefusedConversationCall(args.input, err)) throw err;
        console.warn('[chime] a conversation call was refused; it is sent once more', {
          command: (context as { commandName?: string }).commandName,
          message: String((err as Error)?.message ?? '').slice(0, 300),
        });
        await wait(REFUSED_ONCE_RETRY_MS);
        return next(args);
      }
    },
    { step: 'initialize', name: NAME },
  );
  return client;
}
