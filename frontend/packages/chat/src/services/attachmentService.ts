import type { Attachment } from '@ae/shared';
import { trackEvent } from '@ae/shared';
import { uploadAttachment, attachmentDownloadUrl } from '@ae/shared/services/attachments.ts';

/**
 * The chat app's attachments: the shared presigned-route client, with the person's stored id token.
 *
 * The 10 MiB cap is knowingly above what an assistant can read. A model takes at most 3,000,000 raw
 * bytes per attachment (`backend/lambda/src/lib/attachment-budget.ts`), so a file between the two is
 * stored and downloadable by everyone in the conversation, and the turn that asks an assistant about it
 * says the file went unread.
 */
export async function uploadFile(
  file: File,
  conversationId: string,
  userId: string,
): Promise<Attachment> {
  const attachment = await uploadAttachment(file, { conversationId, userId, token: localStorage.getItem('idToken') });
  trackEvent('file_uploaded', { size: attachment.size, type: attachment.type, conversationId });
  return attachment;
}

export async function getDownloadUrl(
  fileKey: string,
  conversationId: string,
  userId: string,
  /** `attachment`: the signed address saves the file under the platform's name for it, rather than showing it. */
  opts: { disposition?: 'attachment' } = {},
): Promise<string> {
  return attachmentDownloadUrl(fileKey, { conversationId, userId, token: localStorage.getItem('idToken'), ...opts });
}
