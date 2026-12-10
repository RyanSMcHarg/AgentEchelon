/**
 * Read an S3 attachment object's bytes (Phase-3 vision-in: the user's
 * uploaded image on a `/battle` turn → Converse image block).
 *
 * The S3 client is passed in (structurally typed) so this is
 * unit-testable without standing up the SDK, and so the caller reuses
 * its already-constructed client.
 */
import { GetObjectCommand } from '@aws-sdk/client-s3';
import { personIdFromArn } from './person-arn.js';
import { isPersonUpload, parseConversationFileKey } from './conversation-files.js';

/**
 * Object-level authorization for attachment-in reads. The fileKey arrives on user-controlled message Metadata, so a caller
 * MUST gate the S3 GetObject on this before reading. Uploads are keyed
 * `attachments/<classification>/<conversationId>/<senderSub>/...` (`conversation-files.ts`, signed by the presigner), and the
 * acting role's grant reaches only its own classification's uploads, so IAM refuses another classification's file. This check
 * is the second layer: the key's classification is this processor's own, its conversation is the one being answered, and its
 * person segment is the sender's own id, so a sender's upload in another conversation, or another member's upload, is never
 * read and described here.
 */
export function senderOwnsAttachmentKey(
  fileKey: string | undefined,
  channelArn: string | undefined,
  senderArn: string | undefined,
  classification: string = process.env.CLASSIFICATION ?? '',
): boolean {
  const senderSub = personIdFromArn(senderArn) || '';
  const conversationId = (channelArn || '').split('/channel/')[1] || '';
  if (!senderSub || !conversationId || conversationId.includes('/') || !classification) return false;
  return isPersonUpload(fileKey, classification, conversationId, senderSub);
}

/**
 * Object-level authorization for an image re-read from conversation HISTORY (the round-2 rebuttal's
 * vision path). Every message in the window carries its own user-controlled Metadata, so the key on
 * each is checked against the message that carried it and the conversation being answered:
 *  - `attachments/<classification>/<conversationId>/<senderSub>/...` - the message's sender uploaded it here;
 *  - `battle-images/<classification>/<conversationId>/...` - generated for this conversation (persistImageGenOutput),
 *    so it belongs to the conversation rather than to one sender, as the presigned-url download allows.
 * A key naming another conversation, or another member's upload, is refused: without this a forged
 * history message got the rebuttal to describe an image from a conversation the asker cannot read.
 */
export function conversationHoldsHistoryImageKey(
  fileKey: string | undefined,
  channelArn: string | undefined,
  senderArn: string | undefined,
): boolean {
  const conversationId = (channelArn || '').split('/').pop() || '';
  if (!conversationId) return false;
  const parts = (fileKey || '').split('/');
  if (parts[0] === 'battle-images') {
    const image = parseConversationFileKey(fileKey);
    return !!image && image.family === 'image' && image.conversationId === conversationId;
  }
  return senderOwnsAttachmentKey(fileKey, channelArn, senderArn);
}

export interface S3GetClient {
  send(command: unknown): Promise<{
    Body?: { transformToByteArray?: () => Promise<Uint8Array> } | undefined;
  }>;
}

export async function fetchAttachmentBytes(
  s3: S3GetClient,
  bucket: string,
  key: string,
): Promise<Uint8Array> {
  if (!bucket || !key) {
    throw new Error('fetchAttachmentBytes: bucket and key are required');
  }
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = res.Body;
  if (!body || typeof body.transformToByteArray !== 'function') {
    throw new Error(`fetchAttachmentBytes: object ${key} has no readable body`);
  }
  return body.transformToByteArray();
}
