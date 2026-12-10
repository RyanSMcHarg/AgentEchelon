/**
 * NO RUNTIME PATH WRITES INTO A CLASSIFICATION'S CONTEXT OR ITS RETRIEVAL CORPUS (SPEC-CONVERSATION-SECURITY, "The shared
 * audience").
 *
 * Every session at a shared classification reads `context/shared/` and retrieves from the corpus stamped `shared`, and customers
 * hold those sessions. So what lands there must be what is meant for every shared member: the company material an operator
 * seeds (`npm run validate -- --only=seed`, `npm run sync-knowledge`), never something a conversation produced. This pins that:
 *  - no Lambda source writes an object under `context/` or `rag/` (the generated documents, meeting transcripts and
 *    attachments each have their own per-conversation prefix);
 *  - content whose classification cannot be established is never stamped at a shared classification (the fail-closed
 *    stamp), which is what untagged corpus ingestion and an unreadable summary are stamped with.
 * A writer added later fails here and is reviewed for who reads what it writes.
 */
import * as fs from 'fs';
import * as path from 'path';
import { ProfileRegistry } from '../lib/profile-registry';
import { resolveDeploymentProfiles } from '../lib/config/profiles';
import { FIELD_SERVICE_PROFILES } from '../../demo/field-service/deployment-config';

const SRC = path.join(__dirname, '..', 'lambda', 'src');

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sources(full);
    return e.isFile() && e.name.endsWith('.ts') && !e.name.endsWith('.d.ts') ? [full] : [];
  });
}

/** An S3 write whose key is built under `context/` or `rag/`, in one file's text. */
const WRITE = /(PutObjectCommand|CopyObjectCommand|CreateMultipartUploadCommand|Upload\()/;
const CONTEXT_KEY = /Key:\s*[`'"](?:context|rag)\//;

describe('no runtime write reaches a classification\'s context', () => {
  it('no Lambda source writes an object under context/ or rag/', () => {
    const writers = sources(SRC).filter((f) => WRITE.test(fs.readFileSync(f, 'utf8')));
    expect(writers.length).toBeGreaterThan(0);
    const offenders = writers.filter((f) => CONTEXT_KEY.test(fs.readFileSync(f, 'utf8'))).map((f) => path.relative(SRC, f));
    expect(offenders).toEqual([]);
  });

  it('the guard matches the shape it claims to', () => {
    expect(CONTEXT_KEY.test('Key: `context/${classification}/notes.json`')).toBe(true);
    expect(CONTEXT_KEY.test("Key: 'rag/docs/shared/a.md'")).toBe(true);
    expect(CONTEXT_KEY.test('Key: `generated-docs/${channelId}/${fileName}`')).toBe(false);
  });

  it('content that cannot be classified is never stamped where customers read it', () => {
    const registry = new ProfileRegistry(resolveDeploymentProfiles(FIELD_SERVICE_PROFILES));
    expect(registry.failClosedContentValue).not.toBe('shared');
    expect(registry.audienceOf(registry.failClosedContentValue)).toBe('members');
  });
});
