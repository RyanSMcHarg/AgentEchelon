/**
 * A CARD'S DOCUMENT DOWNLOADS FROM THE SURFACE (integrated edition PLAN, Phase 4b): the task service signs a short-lived GET for the one
 * version an approval binds to, only for a document of the task's own conversation in its own classification, and its role reads only
 * those prefixes, so a link it signs reaches nothing else.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { DOCUMENT_LINK_SECONDS, documentDownloadUrl, downloadName } from '../../lambda/src/lib/document-download-link';

const ARGS = { bucket: 'docs-bucket', key: 'generated-docs/premium/cm-1/initial-notice.md', name: 'initial-notice.md', classification: 'premium', conversationId: 'cm-1' };

describe('a card\'s document is signed for download', () => {
  it('signs the version\'s own key, named as the document, for fifteen minutes', async () => {
    const signed: unknown[] = [];
    const url = await documentDownloadUrl(ARGS, { sign: async (b, k, f) => { signed.push([b, k, f]); return 'https://signed'; } });
    expect(url).toBe('https://signed');
    expect(signed).toEqual([['docs-bucket', ARGS.key, 'initial-notice.md']]);
    expect(DOCUMENT_LINK_SECONDS).toBe(900);
  });

  it('signs a person\'s own upload of the same conversation, the version an approver attached', async () => {
    const key = 'attachments/premium/cm-1/person-maria/edited.md';
    expect(await documentDownloadUrl({ ...ARGS, key }, { sign: async () => 'https://signed' })).toBe('https://signed');
  });

  it.each([
    ['another classification\'s document', { key: 'generated-docs/standard/cm-1/initial-notice.md' }],
    ['another conversation\'s document', { key: 'generated-docs/premium/cm-2/initial-notice.md' }],
    ['a generated image', { key: 'battle-images/premium/cm-1/1800000000-1.png' }],
    ['a key outside the conversation families', { key: 'dashboards/premium/cm-1/x.json' }],
    ['a traversal', { key: 'generated-docs/premium/cm-1/../cm-2/x.md' }],
    ['no configured bucket', { bucket: undefined }],
  ])('DENY: %s is never signed', async (_why, over) => {
    const sign = jest.fn(async () => 'https://signed');
    expect(await documentDownloadUrl({ ...ARGS, ...over }, { sign })).toBeUndefined();
    expect(sign).not.toHaveBeenCalled();
  });

  it('a signing failure is no link, not a modal that fails to open', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    expect(await documentDownloadUrl(ARGS, { sign: async () => { throw new Error('no credentials'); } })).toBeUndefined();
    warn.mockRestore();
  });

  it('a download name carries nothing a header could carry over', () => {
    expect(downloadName('notice "final"\r\n.md', ARGS.key)).toBe('notice _final___.md');
    expect(downloadName('', ARGS.key)).toBe('initial-notice.md');
  });

  it('DENY: the task service reads its own classification\'s deliverables and uploads alone', () => {
    const stack = readFileSync(join(__dirname, '../../lib/stacks/assistant-profile-stack.ts'), 'utf8');
    const grant = stack.slice(stack.indexOf("sid: 'SignItsOwnDocumentDownloads'"), stack.indexOf("taskService.addEnvironment('DOCUMENTS_BUCKET'"));
    expect(grant).toContain("actions: ['s3:GetObject']");
    expect(grant).toContain('resources: [`${props.attachmentsBucketArn}/${deliverablesPrefix(classification)}*`, `${props.attachmentsBucketArn}/${uploadsPrefix(classification)}*`]');
  });
});

describe('a card view waits out a cold start', () => {
  const vend = readFileSync(join(__dirname, '../../lambda/src/connector-person-vend.ts'), 'utf8');
  it('reads a card view for up to twenty seconds, inside API Gateway\'s 29 and the vend\'s own 30', () => {
    expect(vend).toContain('export const CARD_VIEW_TIMEOUT_MS = 20_000;');
    expect(vend).toContain("const res = await pressRoute(v, { taskId: v.taskId, state: v.state, view: true }, CARD_VIEW_TIMEOUT_MS);");
  });
  it('DENY: every other route call keeps its five-second bound', () => {
    expect(vend).toContain('const ROUTE_TIMEOUT_MS = 5_000;');
    expect(vend.match(/CARD_VIEW_TIMEOUT_MS/g)).toHaveLength(2);
    expect(vend).toContain("signal: AbortSignal.timeout(timeoutMs)");
  });
});

