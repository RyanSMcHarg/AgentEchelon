import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { attachmentImageOrigins, withAttachmentImageOrigins, IMAGE_ORIGINS_PLACEHOLDER } from './imageOrigins';

/**
 * THE CSP THE BUILD WRITES names the deployment's attachments bucket origin in `img-src`, and no wildcard host. The
 * build runs `withAttachmentImageOrigins` over `index.html` (`vite.config.ts`), so these cases read the real document.
 */
const INDEX = readFileSync(resolve(__dirname, '../../index.html'), 'utf8');
const cspOf = (html: string): string => /http-equiv="Content-Security-Policy" content="([^"]+)"/.exec(html)?.[1] ?? '';
const imgSrcOf = (csp: string): string => /img-src ([^;]*);/.exec(csp)?.[1] ?? '';

const BUCKET = 'https://ae-conversations-attachments-abc123.s3.us-east-1.amazonaws.com';

describe('the chat app\'s img-src', () => {
  it('index.html carries the placeholder in img-src and no amazonaws wildcard there', () => {
    expect(imgSrcOf(cspOf(INDEX))).toBe(`'self' data: ${IMAGE_ORIGINS_PLACEHOLDER}`);
  });

  it('the built document names exactly the attachments bucket origin', () => {
    const csp = cspOf(withAttachmentImageOrigins(INDEX, BUCKET));
    expect(imgSrcOf(csp)).toBe(`'self' data: ${BUCKET}`);
    expect(csp).not.toContain(IMAGE_ORIGINS_PLACEHOLDER);
    expect(imgSrcOf(csp)).not.toContain('*');
  });

  it('with no origin declared, the built document loads no remote image', () => {
    const csp = cspOf(withAttachmentImageOrigins(INDEX, undefined));
    expect(imgSrcOf(csp)).toBe(`'self' data:`);
    expect(csp).not.toContain(IMAGE_ORIGINS_PLACEHOLDER);
  });

  it.each([
    'https://*.amazonaws.com',
    'https://*.s3.amazonaws.com',
    'https://attacker.example.com',
    'http://bucket.s3.us-east-1.amazonaws.com',
    'https://bucket.s3.us-east-1.amazonaws.com/path',
    "https://bucket.s3.amazonaws.com; script-src 'unsafe-inline'",
  ])('DENIED: refuses %s rather than writing it into the policy', (raw) => {
    expect(() => attachmentImageOrigins(raw)).toThrow(/not one exact/);
  });

  it('a document with no placeholder (the invitation page) is unchanged', () => {
    expect(withAttachmentImageOrigins('<html></html>', BUCKET)).toBe('<html></html>');
  });
});
