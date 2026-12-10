/**
 * A CONVERSATION'S FILES ARE REACHED ONLY AT THEIR OWN CLASSIFICATION (tenets D13, D15; SPEC-CONVERSATION-SECURITY, "A
 * conversation's files are keyed by its classification").
 *
 * A member's upload is `attachments/<classification>/<conversation>/<person>/<file>` and an assistant's deliverable is
 * `generated-docs/<classification>/<conversation>/<file>` (`conversation-files.ts`). So IAM can refuse the crossing case:
 *
 * DENY, policy shape: a classification's acting role and its permissions boundary name only their own classification's
 * uploads and deliverables, never either family whole, so a session at one classification is refused another's attachment
 * and generated document.
 * DENY, unit: the processor's read, the task service's checks, the archive's copy and the presigner's key parse refuse another
 * classification's key, and an upload under another person's segment, as before; a key of the earlier layout, which names no
 * classification, is nothing.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { assistantsOf, assistantsStackId } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import {
  conversationDeliverablesPrefix, isConversationDeliverable, isPersonUpload, parseConversationFileKey, personUploadsPrefix, uploadConversationPrefixes,
} from '../lambda/src/lib/conversation-files';
import { senderOwnsAttachmentKey } from '../lambda/src/lib/attachment-bytes';
import { isAssistantDocumentKey, isOwnMarkdownUpload } from '../lambda/src/lib/task-documents';

type Statement = { Sid?: string; Effect?: string; Action: unknown; Resource: unknown };
type Resource = { Type: string; Properties?: Record<string, any> };
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v]);
const text = (v: unknown): string => JSON.stringify(v) ?? '';

const I = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
const MARIA = `${I}/user/p-maria`;

/** Every S3 statement on the acting role, inline or attached, and in its permissions boundary. */
function actingS3(classification: string): Statement[] {
  const app = new cdk.App();
  const r = (Template.fromStack(assistantsOf(classification)(app, assistantsStackId(classification), CLASSIFICATION_TEST_PROPS as never)).toJSON() as { Resources: Record<string, Resource> }).Resources;
  const role = Object.keys(r).find((id) => r[id].Type === 'AWS::IAM::Role' && /^AssistantActingRole[0-9A-F]{8}$/.test(id))!;
  expect(role).toBeDefined();
  const out: Statement[] = [];
  for (const pol of r[role].Properties?.Policies ?? []) out.push(...pol.PolicyDocument.Statement);
  for (const x of Object.values(r)) {
    if ((x.Type === 'AWS::IAM::Policy' || x.Type === 'AWS::IAM::ManagedPolicy') && text(x.Properties?.Roles).includes(role)) out.push(...(x.Properties?.PolicyDocument?.Statement ?? []));
  }
  const boundary = Object.keys(r).find((id) => r[id].Type === 'AWS::IAM::ManagedPolicy' && /^AssistantBoundary[0-9A-F]{8}$/.test(id))!;
  expect(boundary).toBeDefined();
  out.push(...r[boundary].Properties!.PolicyDocument.Statement);
  return out.filter((s) => (s.Effect ?? 'Allow') === 'Allow' && list(s.Action).some((a) => typeof a === 'string' && a.startsWith('s3:')));
}

/** Each resource of a statement that names a conversation-file family, as text. */
const familyResources = (s: Statement[]): string[] => s.flatMap((x) => list(x.Resource).map(text)).filter((t) => /\/(attachments|generated-docs)\//.test(t));

describe('a conversation file is reached only at its own classification', () => {
  describe.each(['standard', 'premium'])('the %s acting role and its boundary', (own) => {
    const statements = actingS3(own);
    const resources = familyResources(statements);

    it('name their own classification\'s uploads and deliverables', () => {
      expect(resources.some((t) => t.includes(`/attachments/${own}/*`))).toBe(true);
      expect(resources.some((t) => t.includes(`/generated-docs/${own}/*`))).toBe(true);
    });

    it('DENY: name neither family whole, and no other classification\'s files', () => {
      for (const t of resources) {
        expect(t).not.toMatch(/\/attachments\/\*/);
        expect(t).not.toMatch(/\/generated-docs\/\*/);
        expect(t).toMatch(new RegExp(`/(attachments|generated-docs)/${own}/\\*`));
      }
    });
  });

  it('DENY: the processor reads no upload of another classification, another conversation or another person', () => {
    const channel = `${I}/channel/conv-1`;
    const own = personUploadsPrefix('standard', 'conv-1', 'p-maria')!;
    expect(senderOwnsAttachmentKey(`${own}1795-photo.png`, channel, MARIA, 'standard')).toBe(true);
    expect(senderOwnsAttachmentKey(`attachments/premium/conv-1/p-maria/1795-photo.png`, channel, MARIA, 'standard')).toBe(false);
    expect(senderOwnsAttachmentKey(`attachments/standard/conv-2/p-maria/1795-photo.png`, channel, MARIA, 'standard')).toBe(false);
    expect(senderOwnsAttachmentKey(`attachments/standard/conv-1/p-chris/1795-photo.png`, channel, MARIA, 'standard')).toBe(false);
    // The earlier layout, which named no classification, is never read.
    expect(senderOwnsAttachmentKey(`attachments/conv-1/p-maria/1795-photo.png`, channel, MARIA, 'standard')).toBe(false);
    expect(senderOwnsAttachmentKey(`${own}1795-photo.png`, channel, MARIA, '')).toBe(false);
  });

  it('DENY: a deliverable of another classification is no document of this conversation', () => {
    const own = conversationDeliverablesPrefix('field', 'ws-1')!;
    expect(isConversationDeliverable(`${own}report.md`, 'field', 'ws-1')).toBe(true);
    expect(isConversationDeliverable('generated-docs/premium/ws-1/report.md', 'field', 'ws-1')).toBe(false);
    expect(isAssistantDocumentKey('generated-docs/premium/ws-1/report.md', 'field', 'ws-1')).toBe(false);
    expect(isAssistantDocumentKey('generated-docs/ws-1/report.md', 'field', 'ws-1')).toBe(false);
    expect(isOwnMarkdownUpload('attachments/premium/ws-1/p-maria/notes.md', 'field', 'ws-1', 'p-maria')).toBe(false);
    expect(isOwnMarkdownUpload('attachments/field/ws-1/p-chris/notes.md', 'field', 'ws-1', 'p-maria')).toBe(false);
  });

  it('parses a key only where every segment is one, with no path tricks', () => {
    expect(parseConversationFileKey('attachments/field/ws-1/p-maria/1-a.md')).toEqual({ family: 'upload', classification: 'field', conversationId: 'ws-1', personId: 'p-maria' });
    expect(parseConversationFileKey('generated-docs/field/ws-1/report.md')).toEqual({ family: 'deliverable', classification: 'field', conversationId: 'ws-1' });
    for (const bad of ['attachments/field/ws-1/p-maria/', 'attachments/field/../p-maria/x.md', 'generated-docs/ws-1/report.md', 'generated-docs/Field/ws-1/x.md', 'attachments//ws-1/p/x', 'battle-images/ws-1/x.png']) {
      expect(parseConversationFileKey(bad)).toBeNull();
    }
    expect(isPersonUpload('attachments/field/ws-1/p-maria/x.md', 'field', 'ws-1', 'p-maria')).toBe(true);
  });

  it('lists every conversation\'s uploads one classification at a time, for the export and the erasure', async () => {
    const tree: Record<string, string[]> = {
      'attachments/': ['attachments/field/', 'attachments/shared/'],
      'attachments/field/': ['attachments/field/ws-1/'],
      'attachments/shared/': ['attachments/shared/visit-1/', 'attachments/shared/visit-2/'],
    };
    expect(await uploadConversationPrefixes(async (p) => tree[p] ?? [])).toEqual(['attachments/field/ws-1/', 'attachments/shared/visit-1/', 'attachments/shared/visit-2/']);
  });
});
