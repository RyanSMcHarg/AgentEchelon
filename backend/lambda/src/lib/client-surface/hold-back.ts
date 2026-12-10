/**
 * A QUEUED RECORD HELD BACK FOR THE WAIT A SURFACE ASKED FOR (its `Retry-After`): the record's visibility timeout on its own queue, set
 * by the receipt its delivery carried, so its retry comes after that wait and no function sleeps. The one way every consumer of a
 * surface's retry seam (the mirror's retries, the durable deletes, the person vend) holds a rate-limited record back.
 */
import { ChangeMessageVisibilityCommand } from '@aws-sdk/client-sqs';
import { queueUrlOf } from './surface.js';

/**
 * Hold `record` back for `seconds`. Whether it was held: a record with no receipt or queue, or a change SQS refuses, is retried after
 * its queue's own visibility timeout instead, which is logged and never thrown, so the batch's other records are still answered.
 */
export async function holdBack(
  sqs: { send(command: unknown): Promise<unknown> } | undefined, record: { receiptHandle?: string; eventSourceARN?: string }, seconds: number, who: string,
): Promise<boolean> {
  const url = queueUrlOf(record.eventSourceARN);
  if (!sqs || !url || !record.receiptHandle) return false;
  try {
    await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: url, ReceiptHandle: record.receiptHandle, VisibilityTimeout: seconds }));
    return true;
  } catch (err) {
    console.warn(`[${who}] a rate-limited record could not be held back; its queue's own timeout applies`, { err: (err as Error)?.name });
    return false;
  }
}
