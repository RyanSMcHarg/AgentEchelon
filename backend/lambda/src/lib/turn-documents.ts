/**
 * The turn's generated documents: whether a request or a reply is a document, whether a reply asks for input
 * rather than delivering, and the one writer of `generated-docs/<classification>/<channelId>/` objects, on the
 * session the turn acts as (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 8).
 */
import { conversationDeliverablesPrefix } from './conversation-files.js';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { documentSha256 } from './delivered-document.js';
import { sessionClient } from './assistant-session.js';
import { AWS_REGION } from './turn-identity.js';


// ============================================================
// Document Generation
// ============================================================

/**
 * Detect if user explicitly asked for a document/file attachment.
 */
export function isDocumentRequest(userMessage: string): boolean {
  const lower = userMessage.toLowerCase();
  const patterns = [
    'write this as a document',
    'save as a file',
    'save this as a file',
    'save as a document',
    'create a document',
    'create a file',
    'generate a document',
    'generate a report',
    'write a report',
    'as a markdown file',
    'as an md file',
    'as a .md file',
    'export as',
    'download as',
    'save to file',
    'write to a file',
    'attach as a file',
    'provide as an attachment',
    'as an attachment',
    'give me a file',
  ];
  return patterns.some(p => lower.includes(p));
}


/**
 * Deterministic check: is THIS assistant response an actual deliverable document (a finished report
 * or a formatted data extraction) — as opposed to a short clarifying question or an outline-for-approval?
 *
 * File delivery for document-producing tasks (report_generation, data_extraction) is gated on THIS
 * (the output), not on the task's machine state, because the model reliably PRODUCES the deliverable
 * but does NOT reliably advance the state machine to its delivery state on the turn it writes it
 * (verified live: reports frequently emit in full while the task is still in `drafting_outline`, so a
 * start-state gate silently dropped the file). Keying on the output makes delivery reliable. A short
 * clarifying/outline turn fails the substance+structure bar, so a few-line follow-up is never turned
 * into a file (the originally reported bug).
 *
 * A deliverable document is SUBSTANTIAL (a clarifying question is never this long) AND STRUCTURED like a
 * document: a markdown heading, a markdown table (an extraction's natural shape), or several list items
 * in a long body — AND it must not be SOLICITING input (see solicitsInput).
 */
export function isDeliverableDocument(response: string | null | undefined): boolean {
  const text = (response || '').trim();
  if (text.length < 500) return false; // a clarifying question / one-liner never reaches this
  const hasHeading = /(^|\n)#{1,6}\s+\S/.test(text); // "# Title" / "## Section"
  const hasTable = /(^|\n)\s*\|.+\|\s*\n\s*\|[-:\s|]+\|/.test(text); // markdown table w/ header rule
  const listItems = (text.match(/(^|\n)\s*(?:[-*]\s+|\d+\.\s+)\S/g) || []).length;
  // A requirements-gathering turn is ASKING, never delivering, however long and tidy it looks.
  // Length + structure alone cannot tell the two apart, so veto on intent first.
  if (solicitsInput(text)) return false;
  // A heading or a table is a strong document signal; a plain list needs several items AND a long
  // body so a 3-bullet answer doesn't masquerade as a deliverable.
  return hasHeading || hasTable || (listItems >= 4 && text.length >= 800);
}


// Phrases a requirements-gathering turn opens with. Matched only in the OPENING window: a turn that
// asks for input announces it up front ("to get started, please provide the following details"),
// whereas a delivered report may legitimately use the same words deep in its body (a recommendations
// section saying "let me know"), so an anywhere-match would suppress real deliverables.
const SOLICITATION_OPENERS = [
  'please provide', 'please share', 'please confirm', 'please specify', 'please answer',
  'could you provide', 'could you share', 'could you confirm', 'could you clarify',
  'can you provide', 'can you share', 'can you confirm', 'can you clarify',
  'let me know', 'to get started', 'before i can', 'before i begin', 'before i start',
  'i need the following', "i'll need", 'i will need', 'i need a few', 'need some details',
  'gathering the requirements', 'gather the requirements', 'a few questions', 'some questions',
  'the following details', 'the following information', 'to tailor', 'to better tailor',
];

const SOLICITATION_WINDOW = 400;


/**
 * Is THIS response asking the user for information rather than delivering content?
 *
 * The structural bar (substantial + structured) cannot separate a finished report from a long,
 * well-formatted questionnaire: a verbose model answering a `collecting_requirements` turn writes
 * "Please provide the following details:" followed by a numbered list, which clears both the length
 * and the list-item bar. Live-verified on the standard classification, where such a turn was uploaded
 * as `report-*.md` AND completed the task while it was still asking (the completion gate keys on
 * isDeliverableDocument, so a false positive here both attaches the wrong thing and closes the task).
 *
 * Two signals, each scoped to keep real deliverables safe:
 *  1. A solicitation phrase in the opening window (see SOLICITATION_OPENERS).
 *  2. Two or more questions in a body with NO heading and NO table. A heading or a table is a strong
 *     document signal, so this only ever vetoes the WEAK list-only branch — which is precisely the
 *     shape a requirements questionnaire takes.
 */
export function solicitsInput(response: string | null | undefined): boolean {
  const text = (response || '').trim();
  if (!text) return false;
  const opening = text.slice(0, SOLICITATION_WINDOW).toLowerCase();
  if (SOLICITATION_OPENERS.some(p => opening.includes(p))) return true;
  const hasHeading = /(^|\n)#{1,6}\s+\S/.test(text);
  const hasTable = /(^|\n)\s*\|.+\|\s*\n\s*\|[-:\s|]+\|/.test(text);
  if (!hasHeading && !hasTable && (text.match(/\?/g) || []).length >= 2) return true;
  return false;
}


export interface GeneratedDocument {
  fileKey: string;
  name: string;
  size: number;
  type: string;
  /**
   * SHA-256 of the bytes uploaded, set by `generateAndUploadDocument` and by nothing else, so its
   * presence is what marks an attachment as a document the turn generated rather than a generated image
   * (`lib/delivered-document.ts`).
   */
  sha256?: string;
}


const s3Client = sessionClient(S3Client, { region: AWS_REGION });


/**
 * Generate a markdown document from content and upload to S3.
 * Used by standard/premium processors for report_generation tasks.
 */
export async function generateAndUploadDocument(
  content: string,
  channelArn: string,
  taskType: string,
  bucketName: string,
  /**
   * What the file holds and is called, from the intent's answer guidance (`fileForAnswer` in
   * `intent-answer.ts`): a code answer becomes its code, named by its language. Absent is the Markdown
   * answer, exactly as before.
   */
  file?: { content: string; extension: string; contentType: string },
): Promise<GeneratedDocument> {
  const channelId = channelArn.split('/').pop() || 'unknown';
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
  // Name the file for the task that produced it (report-*, extract-*, code-*, design-*), else document-*.
  const prefix = taskType === 'data_extraction' ? 'extract'
    : taskType === 'report_generation' ? 'report'
      : taskType === 'code_delivery' ? 'code'
        : taskType === 'technical_design' ? 'design'
          : 'document';
  const fileName = `${prefix}-${timestamp}.${file?.extension || 'md'}`;
  if (file) content = file.content;
  // UNDER THIS PROCESSOR'S OWN CLASSIFICATION (`conversation-files.ts`): its acting role writes only there, so a document is
  // never stored where another classification's grant reaches it.
  const deliverables = conversationDeliverablesPrefix(process.env.CLASSIFICATION ?? '', channelId);
  if (!deliverables) throw new Error('the deliverable has no key: no classification or conversation id');
  const fileKey = `${deliverables}${fileName}`;

  const bodyBuffer = Buffer.from(content, 'utf-8');

  await s3Client.send(new PutObjectCommand({
    Bucket: bucketName,
    Key: fileKey,
    Body: bodyBuffer,
    // The charset is declared, or a viewer decodes these UTF-8 bytes as windows-1252 and every
    // em-dash renders as mojibake (reported live 2026-08-18 on a delivered report).
    ContentType: file?.contentType || 'text/markdown; charset=utf-8',
    ServerSideEncryption: 'AES256',
    Metadata: {
      channelArn,
      taskType,
      generatedAt: new Date().toISOString(),
    },
  }));

  console.log('[AsyncProcessor] Document uploaded:', fileKey);

  return {
    fileKey,
    name: fileName,
    size: bodyBuffer.length,
    type: (file?.contentType || 'text/markdown').split(';')[0],
    sha256: documentSha256(bodyBuffer),
  };
}
