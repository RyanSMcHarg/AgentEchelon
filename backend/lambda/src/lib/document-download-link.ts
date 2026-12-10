/**
 * A DOCUMENT A CARD APPROVES, DOWNLOADED FROM A CLIENT SURFACE (integrated edition PLAN, Phase 4b): a presigned GET for the one version a
 * card's modal binds its approval to, signed by the task service only after the caller passed the check a press passes
 * (`taskCardView`), so only whoever may decide the card holds a link. The link names that version's key alone, lives
 * `DOCUMENT_LINK_SECONDS`, and is minted afresh each time the modal opens, so a modal left open past it is opened again rather
 * than served an older grant.
 *
 * The signer reaches only its own classification's documents: the key must be a deliverable or an upload of the task's own
 * conversation in the service's own classification, and the role's `s3:GetObject` names those two prefixes alone, so IAM refuses
 * the crossing case even where this check were missed (tenet D3).
 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { parseConversationFileKey } from './conversation-files.js';

/** How long a document link lives: long enough to read before deciding, short enough that a forwarded link lapses. */
export const DOCUMENT_LINK_SECONDS = 900;

let s3: S3Client | undefined;

/** A file name as a download names it: the document's own name, with nothing a header could carry over. */
export function downloadName(name: string, key: string): string {
  const own = String(name || key.split('/').pop() || 'document').replace(/[^\w .()-]/g, '_').trim().slice(0, 120);
  return own || 'document';
}

/**
 * The link, or undefined where there is none to give: no bucket configured, or a key that is not a document of this conversation
 * in this classification. A signing failure is the same undefined, so the modal shows the document's name and no link rather than
 * failing to open.
 */
export async function documentDownloadUrl(
  args: { bucket?: string; key: string; name: string; classification: string; conversationId: string },
  deps: { sign?: (bucket: string, key: string, fileName: string) => Promise<string> } = {},
): Promise<string | undefined> {
  if (!args.bucket) return undefined;
  const parsed = parseConversationFileKey(args.key);
  if (!parsed || (parsed.family !== 'deliverable' && parsed.family !== 'upload')) return undefined;
  if (parsed.classification !== args.classification || parsed.conversationId !== args.conversationId) return undefined;
  const fileName = downloadName(args.name, args.key);
  const sign = deps.sign ?? ((bucket: string, key: string, file: string) => getSignedUrl(s3 ??= new S3Client({}), new GetObjectCommand({
    Bucket: bucket, Key: key, ResponseContentDisposition: `attachment; filename="${file}"`,
  }), { expiresIn: DOCUMENT_LINK_SECONDS }));
  try {
    return await sign(args.bucket, args.key, fileName);
  } catch (err) {
    console.warn('[TaskService] a document link could not be signed', { message: String((err as Error)?.message ?? '').slice(0, 300) });
    return undefined;
  }
}
