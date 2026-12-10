/**
 * THE HOSTS THE CHAT APP LOADS IMAGES FROM, GENERATED FROM THE DEPLOYMENT, NEVER A WILDCARD.
 *
 * The app shows one kind of remote image: an attachment, through the presigned URL the presigner signs on the
 * deployment's attachments bucket (`AttachmentDisplay`). A message's text loads no image (`CollapsibleText`). So the
 * Content-Security-Policy's `img-src` names `'self'`, `data:` and that bucket's own origin, which the Conversations
 * stack publishes as `AttachmentImageOrigins` and `gen-frontend-env.mjs` writes as `VITE_ATTACHMENT_IMAGE_ORIGINS`.
 * The build replaces the placeholder in `index.html` with it (`vite.config.ts`).
 *
 * An origin that is not an exact `https://<host>.amazonaws.com` (or the China partition's suffix) is refused, so a
 * wildcard or an arbitrary host never reaches the policy. Absent, the app loads no remote image and an attachment
 * shows its open chip instead.
 */

/** What `index.html` carries in `img-src` until the build names the origins. */
export const IMAGE_ORIGINS_PLACEHOLDER = '__ATTACHMENT_IMAGE_ORIGINS__';

/** One exact S3 origin: a scheme, a host of letters, digits, dots and dashes, and the AWS suffix. No wildcard, no path. */
const EXACT_AWS_ORIGIN = /^https:\/\/[a-z0-9][a-z0-9.-]{0,250}\.amazonaws\.com(\.cn)?$/;

/** The origins a value names, each checked. Throws on one that is not an exact AWS origin. */
export function attachmentImageOrigins(raw: string | undefined): string[] {
  const origins = (raw ?? '').split(/[\s,]+/).filter(Boolean);
  for (const o of origins) {
    if (!EXACT_AWS_ORIGIN.test(o)) {
      throw new Error(`VITE_ATTACHMENT_IMAGE_ORIGINS names "${o}", which is not one exact https://<host>.amazonaws.com origin`);
    }
  }
  return [...new Set(origins)];
}

/** The document with the placeholder replaced by the checked origins. A document without the placeholder is unchanged. */
export function withAttachmentImageOrigins(html: string, raw: string | undefined): string {
  if (!html.includes(IMAGE_ORIGINS_PLACEHOLDER)) return html;
  return html.split(IMAGE_ORIGINS_PLACEHOLDER).join(attachmentImageOrigins(raw).join(' ')).replace(/data: +;/g, 'data:;');
}
