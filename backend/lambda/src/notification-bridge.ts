/**
 * THE EMAIL BRIDGE: the notification fan-out, as its own consumer on the message stream.
 *
 * An assistant message whose `Metadata` carries a `notify` directive reaches the members who are not in
 * the room, over email (`lib/notify-on-delivery.ts`, SPEC-NOTIFICATION-BRIDGE). It is a side effect of a
 * message delivery already routed, so it runs after delivery, on the stream, and never in front of the
 * channel flow's callback (ADR-041 decision 7).
 *
 * WHY ITS OWN CONSUMER, IN THE NOTIFICATIONS STACK. Email is the `notifications` capability: this
 * function and the deployment's only SES send grant exist when the deployment declares it, and not
 * otherwise. Post-processing (`message-post-processing.ts`) reads the same stream for the rules that act
 * on a message delivery did not route, and holds no grant to send mail.
 *
 * THE CONTRACT: it never throws. A handler that throws on a Kinesis stream stalls its shard until the
 * retries are exhausted. `notifyOnDelivery` counts its own failures and returns.
 */

import type { KinesisStreamEvent } from 'aws-lambda';
import { parseStreamRecord } from './lib/message-stream-event.js';
import { notifyOnDelivery } from './lib/notify-on-delivery.js';
import { emailPeople } from './lib/channel-notify.js';
import { stepUpLinkDepsFromEnv, stepUpLinkOnDelivery } from './lib/step-up-link-delivery.js';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { surfaceLinkFor, surfaceMirrorOnDelivery, surfaceMirrorRetries } from './lib/client-surface/mirror-on-delivery.js';

/**
 * THE SIGN-IN LINK AN EMAIL REPLY'S DECISION ASKS FOR (`step-up-link-delivery.ts`), mailed through this bridge's own fan-out to the
 * person's address on record, as a `step-up` notice. Absent its table, nothing is sent.
 */
const stepUpLinks = stepUpLinkDepsFromEnv(async (a) =>
  (await emailPeople({ personArns: [a.personArn], kind: 'step-up', subject: a.subject, bodyText: a.body })).emailed.length > 0);

/**
 * A PERSON'S LINK TO A CONVERSATION'S SURFACE CHANNEL, for a notice to a person who works there: built once per function instance, as
 * the step-up links are, and absent where no surface connector is declared.
 */
const surfaceLink = surfaceLinkFor();

/** A batch from the surface mirror's retry queue (its one other event source), rather than the message stream. */
type MirrorRetryBatch = { Records: Array<{ eventSource?: string; messageId: string; body: string; receiptHandle?: string; eventSourceARN?: string }> };
const isRetryBatch = (e: unknown): e is MirrorRetryBatch =>
  Array.isArray((e as MirrorRetryBatch)?.Records) && (e as MirrorRetryBatch).Records.length > 0 && (e as MirrorRetryBatch).Records.every((r) => r?.eventSource === 'aws:sqs');

export const handler = async (event: KinesisStreamEvent | MirrorRetryBatch, context?: { getRemainingTimeInMillis?: () => number }): Promise<void | { batchItemFailures: Array<{ itemIdentifier: string }> }> => {
  // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
  await loadProfileRegistry();
  // THE TIME THIS INVOCATION HAS LEFT, so the mirror starts no surface call it could not see answered.
  const run = typeof context?.getRemainingTimeInMillis === 'function' ? { remainingMs: () => context.getRemainingTimeInMillis!() } : {};
  // THE MIRROR'S RETRIES (a message the surface rate-limited, after the wait it asked for): mirrored again, and nothing else runs.
  if (isRetryBatch(event)) return surfaceMirrorRetries(event, undefined, undefined, run);
  for (const record of (event as KinesisStreamEvent).Records || []) {
    const message = parseStreamRecord(record.kinesis.data);
    // A record this consumer cannot read is not a notification it can send. The archival consumer on the
    // same stream reports parse failures; duplicating that here would double-count it.
    if (!message) continue;
    // A NOTICE TO A PERSON WHO WORKS ON A CLIENT SURFACE opens the conversation's bound channel there; absent a surface, the chat app.
    await notifyOnDelivery(message, surfaceLink ? { surfaceLink } : {});
    // THE SURFACE MIRROR (Phase 4a item 4): a conversation's record onto its bound client surface channels. Absent its
    // configuration (no surface connector declared), nothing is read.
    await surfaceMirrorOnDelivery(message, undefined, undefined, run);
    await stepUpLinkOnDelivery(message, stepUpLinks);
  }
};
