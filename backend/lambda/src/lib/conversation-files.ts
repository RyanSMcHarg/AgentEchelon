/**
 * THE THREE KEY FAMILIES A CONVERSATION'S FILES LIVE UNDER, and the one place they are spelled (tenets D13, D15). The presigner
 * that signs an upload and a download, the processor that delivers a document and reads an upload, the task service, the
 * archive, the evaluation runner, the admin read and the offboarding erasure all name their objects through here, so a writer
 * and a reader can never name different keys.
 *
 *  - A person's upload: `attachments/<classification>/<conversation id>/<person id>/<file>`, the person being the uploader's
 *    AppInstanceUser id, from the signed caller and never the request.
 *  - An assistant's deliverable: `generated-docs/<classification>/<conversation id>/<file>`.
 *  - An image an assistant generated: `battle-images/<classification>/<conversation id>/<timestamp>-<n>.png`.
 *
 * The classification is the conversation's own, so a grant names it: an acting role reaches only its own classification's
 * objects (`uploadsPrefix(classification)`, `deliverablesPrefix(classification)`, `generatedImagesPrefix(classification)`), and IAM refuses the crossing case the way it
 * refuses another classification's dashboard (`dashboard-keys.ts`). Objects under the earlier layout, which named no
 * classification, are never read.
 */

/** The families' roots, which the lifecycle rules and the platform-wide grants are scoped to. */
export const UPLOADS_FAMILY = 'attachments/';
export const DELIVERABLES_FAMILY = 'generated-docs/';
export const GENERATED_IMAGES_FAMILY = 'battle-images/';

/** A classification as a key segment. */
const CLASSIFICATION = /^[a-z0-9-]{1,32}$/;
/** A conversation id: the alphabet the platform mints channel ids in. */
const CONVERSATION_ID = /^[A-Za-z0-9_-]{1,128}$/;
/** A person id segment: an AppInstanceUser id, with no separator. */
const PERSON_ID = /^[A-Za-z0-9_.@:+=-]{1,128}$/;
/** A generated image's file name: the shape `persistImageGenOutput` writes, with no separator or path trick. */
const IMAGE_FILE = /^[A-Za-z0-9-]{1,80}\.png$/;

/** A classification's uploads, the prefix its grants on people's uploads are scoped to. */
export const uploadsPrefix = (classification: string): string => `${UPLOADS_FAMILY}${classification}/`;
/** A classification's deliverables, the prefix its grants on assistants' documents are scoped to. */
export const deliverablesPrefix = (classification: string): string => `${DELIVERABLES_FAMILY}${classification}/`;
/** A classification's generated images, the prefix its grants on images assistants generate are scoped to. */
export const generatedImagesPrefix = (classification: string): string => `${GENERATED_IMAGES_FAMILY}${classification}/`;

/** The prefix one person's uploads in one conversation sit under, or null when a segment is not one. */
export function personUploadsPrefix(classification: string, conversationId: string, personId: string): string | null {
  if (!CLASSIFICATION.test(classification) || !CONVERSATION_ID.test(conversationId) || !PERSON_ID.test(personId)) return null;
  return `${uploadsPrefix(classification)}${conversationId}/${personId}/`;
}

/** The prefix one conversation's deliverables sit under, or null when a segment is not one. */
export function conversationDeliverablesPrefix(classification: string, conversationId: string): string | null {
  if (!CLASSIFICATION.test(classification) || !CONVERSATION_ID.test(conversationId)) return null;
  return `${deliverablesPrefix(classification)}${conversationId}/`;
}

/** The prefix one conversation's generated images sit under, or null when a segment is not one. */
export function conversationImagesPrefix(classification: string, conversationId: string): string | null {
  if (!CLASSIFICATION.test(classification) || !CONVERSATION_ID.test(conversationId)) return null;
  return `${generatedImagesPrefix(classification)}${conversationId}/`;
}

/** A conversation file's key, parsed: its family, classification, conversation, and for an upload its uploader. */
export interface ConversationFileKey {
  family: 'upload' | 'deliverable' | 'image';
  classification: string;
  conversationId: string;
  /** The uploader's AppInstanceUser id, for an upload. */
  personId?: string;
}

/**
 * A key of either family, parsed, or null: every segment one of its shape, a file name after them, and no path tricks. A key
 * under the earlier layout, which names no classification, parses as nothing.
 */
export function parseConversationFileKey(key: unknown): ConversationFileKey | null {
  if (typeof key !== 'string' || key.length > 1024 || key.includes('..') || key.includes('//')) return null;
  const parts = key.split('/');
  if (parts[0] === 'attachments') {
    // EXACTLY ITS FIVE SEGMENTS: a key nested deeper under a person's folder is nobody's upload.
    if (parts.length !== 5 || !parts[4] || !CLASSIFICATION.test(parts[1]) || !CONVERSATION_ID.test(parts[2]) || !PERSON_ID.test(parts[3])) return null;
    return { family: 'upload', classification: parts[1], conversationId: parts[2], personId: parts[3] };
  }
  if (parts[0] === 'generated-docs') {
    if (parts.length < 4 || !parts[3] || !CLASSIFICATION.test(parts[1]) || !CONVERSATION_ID.test(parts[2])) return null;
    return { family: 'deliverable', classification: parts[1], conversationId: parts[2] };
  }
  if (parts[0] === 'battle-images') {
    // EXACTLY ITS FOUR SEGMENTS, the last the file name the writer mints.
    if (parts.length !== 4 || !CLASSIFICATION.test(parts[1]) || !CONVERSATION_ID.test(parts[2]) || !IMAGE_FILE.test(parts[3])) return null;
    return { family: 'image', classification: parts[1], conversationId: parts[2] };
  }
  return null;
}

/** Whether a key is an upload of this person in this conversation of this classification. */
export function isPersonUpload(key: unknown, classification: string, conversationId: string, personId: string): boolean {
  const k = parseConversationFileKey(key);
  return !!k && k.family === 'upload' && k.classification === classification && k.conversationId === conversationId && k.personId === personId;
}

/** Whether a key is a deliverable of this conversation of this classification. */
export function isConversationDeliverable(key: unknown, classification: string, conversationId: string): boolean {
  const k = parseConversationFileKey(key);
  return !!k && k.family === 'deliverable' && k.classification === classification && k.conversationId === conversationId;
}

/**
 * EVERY CONVERSATION'S UPLOADS PREFIX (`attachments/<classification>/<conversation id>/`), listed one level at a time through
 * the lister handed in (a delimited S3 listing of one prefix's child prefixes). A person's uploads across every conversation
 * are each of these followed by their id, which is how the export and the erasure find them.
 */
export async function uploadConversationPrefixes(childPrefixes: (prefix: string) => Promise<string[]>): Promise<string[]> {
  const out: string[] = [];
  for (const classification of await childPrefixes(UPLOADS_FAMILY)) out.push(...(await childPrefixes(classification)));
  return out;
}

/**
 * WRITE ONE FILE OF A PERSON IN A CONVERSATION, through the attachment path: under their own upload prefix, keyed by the
 * conversation's classification, so IAM scopes it as it scopes their own uploads, and a channel message references it as the
 * file's one record. Used where the platform keeps a file a person made elsewhere (a voicemail they left, `call-leg-deps.ts`).
 * Returns the key, or null when a segment is not one.
 */
export async function putPersonFile(
  s3: { send(command: unknown): Promise<unknown> },
  a: { bucket: string; classification: string; conversationId: string; personId: string; fileName: string; body: Uint8Array; contentType: string },
): Promise<string | null> {
  const prefix = personUploadsPrefix(a.classification, a.conversationId, a.personId);
  if (!prefix || !/^[A-Za-z0-9._-]{1,128}$/.test(a.fileName) || !a.bucket) return null;
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const key = `${prefix}${a.fileName}`;
  await s3.send(new PutObjectCommand({ Bucket: a.bucket, Key: key, Body: a.body, ContentType: a.contentType }));
  return key;
}
