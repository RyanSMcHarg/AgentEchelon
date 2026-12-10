import type { Attachment } from '../types';
import { personUrl } from '../platform/config';

/**
 * Files in a conversation, through the presigned routes (`POST /presigned-url`), for every client.
 *
 * The bearer is a parameter: the chat app reads its own id token and the widget holds the one its host
 * posted. The server checks the caller reaches the conversation and that its type allows attachments, and
 * both refusals reach the caller as an `AttachmentRefused` with a `code`, so a client says why in its reader's
 * language. Its `message` is plain English for a client that has no copy of its own.
 */

/** 10 MiB, matching the presigner's `MAX_FILE_BYTES` (`backend/lambda/presigned-url/index.js`). */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const ALLOWED_ATTACHMENT_TYPES: readonly string[] = [
  'text/plain',
  'text/csv',
  'text/html',
  'text/markdown',
  'application/json',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
];

export type AttachmentRefusalCode = 'too_large' | 'empty' | 'unsupported_type' | 'not_authenticated' | 'turned_off' | 'upload_url_failed' | 'upload_failed' | 'download_url_failed';

export class AttachmentRefused extends Error {
  readonly code: AttachmentRefusalCode;
  constructor(code: AttachmentRefusalCode, message: string) {
    super(message);
    this.name = 'AttachmentRefused';
    this.code = code;
  }
}

/**
 * Browsers report `file.type === ''` for extensions they do not know (`.md` on Windows is the common case).
 * The type is inferred from the extension, and a file that is still unknown is refused here, before any upload.
 */
const TYPE_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  html: 'text/html',
  htm: 'text/html',
};

function effectiveFileType(file: File): string {
  if (file.type) return file.type;
  const ext = file.name.split('.').pop()?.toLowerCase() ?? '';
  return TYPE_BY_EXTENSION[ext] ?? '';
}

/** Whether a presigner refusal says this conversation's type has attachments turned off. */
async function turnedOff(response: Response): Promise<boolean> {
  try {
    const body = await response.clone().json() as { code?: unknown };
    return body?.code === 'CAPABILITY_OFF_FOR_TYPE';
  } catch {
    return false;
  }
}

/** Upload one file into a conversation and answer with the reference a message carries in its Metadata. */
export async function uploadAttachment(
  file: File,
  args: { conversationId: string; userId: string; token: string | null | undefined },
): Promise<Attachment> {
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new AttachmentRefused('too_large', `File size exceeds ${MAX_ATTACHMENT_BYTES / (1024 * 1024)}MB limit`);
  }
  // The presigned POST's content-length-range starts at 1 byte, so an empty file would fail at S3 with an
  // opaque policy error. It is refused where the reason can be said.
  if (file.size === 0) throw new AttachmentRefused('empty', 'File is empty');

  const fileType = effectiveFileType(file);
  if (!ALLOWED_ATTACHMENT_TYPES.includes(fileType)) {
    throw new AttachmentRefused('unsupported_type', `File type "${file.type || file.name.split('.').pop() || 'unknown'}" is not supported`);
  }
  if (!args.token) throw new AttachmentRefused('not_authenticated', 'Not authenticated');

  const response = await fetch(personUrl('/presigned-url'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.token}` },
    body: JSON.stringify({ action: 'upload', fileName: file.name, fileType, conversationId: args.conversationId, userId: args.userId }),
  });
  if (!response.ok) {
    if (await turnedOff(response)) throw new AttachmentRefused('turned_off', 'Attachments are turned off for this kind of conversation');
    throw new AttachmentRefused('upload_url_failed', 'Failed to get upload URL');
  }
  const { uploadUrl, fileKey, fields } = await response.json();

  // Presigned POST when the server signed fields: the S3 mechanism whose content-length-range is a true
  // size cap, with the signed fields ahead of the file part, verbatim.
  let uploadResponse: Response;
  if (fields && typeof fields === 'object') {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields as Record<string, string>)) form.append(k, v);
    form.append('file', file);
    uploadResponse = await fetch(uploadUrl, { method: 'POST', body: form });
  } else {
    uploadResponse = await fetch(uploadUrl, { method: 'PUT', headers: { 'Content-Type': fileType }, body: file });
  }
  if (!uploadResponse.ok) throw new AttachmentRefused('upload_failed', 'Failed to upload file');

  return { fileKey, name: file.name, size: file.size, type: fileType };
}

/** A short-lived download link for an attachment, read by the member who opens it. */
export async function attachmentDownloadUrl(
  fileKey: string,
  args: {
    conversationId: string;
    userId: string;
    token: string | null | undefined;
    /** `attachment`: the signed address saves the file under the platform's name for it, rather than showing it. */
    disposition?: 'attachment';
  },
): Promise<string> {
  if (!args.token) throw new AttachmentRefused('not_authenticated', 'Not authenticated');
  const response = await fetch(personUrl('/presigned-url'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${args.token}` },
    body: JSON.stringify({
      action: 'download',
      fileKey,
      conversationId: args.conversationId,
      userId: args.userId,
      ...(args.disposition ? { disposition: args.disposition } : {}),
    }),
  });
  if (!response.ok) throw new AttachmentRefused('download_url_failed', 'Failed to get download URL');
  const { downloadUrl } = await response.json();
  return downloadUrl;
}
