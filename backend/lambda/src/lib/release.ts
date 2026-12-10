/**
 * A PERSON-APPROVED RELEASE ACROSS CLASSIFICATIONS (DESIGN-PROCESSES section 13).
 *
 * A hand-off carries typed values and references, never content (SPEC-PROCESSES P5). One shape moves content, and only this
 * one: a person cleared for both classifications approves exact text in the releasing classification, its task service records
 * that text as a release item, its router puts the hand-off carrying the item's reference alone, and the receiving
 * classification's router posts the text verbatim. For example, a summary drafted and approved in a
 * team's own classification is posted verbatim in a conversation at a shared classification.
 *
 * What this module guarantees, and the router and the stacks rely on:
 *  - THE KEY NAMES ITS OWNER, ITS CONVERSATION AND WHERE IT IS RELEASED TO (tenet D15): `release#<to>#<from>#<watch kind>#<watch
 *    key>#<release id>`. The releasing classification is the owner; the conversation is named by the watch key both sides'
 *    conversations record (the visit's id); `to` is the shared classification it is released to. IAM pins the writer, the
 *    releasing classification's task service, to `release#<to>#<own>#*` and the reader, the shared classification's router, to
 *    `release#<own>#*` (`releaseWriterLeadingKeys`, `releaseReaderLeadingKeys`).
 *  - ONLY AFTER A PERSON'S APPROVAL (`approvalRefusal`): the approving task is an `approval` the run's own step opened, settled
 *    `approved` by a card press, which alone records the approved version's key, its SHA-256 and the person who pressed
 *    (`APPROVED_DOCUMENT_KEY_VALUE`, `APPROVED_DOCUMENT_SHA256_VALUE`, `APPROVED_BY_VALUE`, written by the task service and by no
 *    turn), and that version is still the task's latest.
 *  - ONLY THE DRAFTING ASSISTANT'S DOCUMENT (`releasableKey`): a file an assistant delivered in the releasing conversation, whose
 *    text the task service recorded at delivery; never a person's upload. Markdown, UTF-8, and short enough to post as one
 *    message (`MAX_RELEASE_ENCODED`).
 *  - ONE ITEM PER APPROVAL: written with a conditional put keyed by the approving task, never overwritten.
 *  - THE TEXT AS APPROVED: the item carries the text and its SHA-256, and a read whose text does not match its hash, or whose
 *    key segments are not the ones the reader composed, is refused (`releaseReadRefusal`).
 *
 * Pure except `writeRelease` and `readRelease`, which take their client.
 */
import { createHash } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { RECLAIM_AFTER_SECONDS } from './tokens.js';
import { MESSAGE_MARKER_PATTERNS } from './message-markers.js';
import { isAssistantDocumentKey } from './task-documents.js';
import { RELEASE_SOURCE_PREFIX, RELEASE_STORE } from './release-names.js';
import { INVISIBLE } from './relay-file-read.js';

type Sender = { send(command: unknown): Promise<any> };

export { RELEASE_SOURCE_PREFIX, RELEASE_STORE };
/**
 * The longest text a release carries: its encoded form fits one chat message (the Amazon Chime SDK's content, URI-encoded as
 * every message is, within the 3,600 the platform posts in one part), so it is posted as one message, never split.
 */
export const MAX_RELEASE_ENCODED = 3500;
/** How long a release item is kept. */
export const RELEASE_DAYS = 30;
/**
 * The run value a received hand-off names its sending classification in, one per field the attached rule declares a release
 * reference: `rule:releaseFrom:<field>`, set from the rule's exact source and never from the event. A hand-off field name
 * (`HANDOFF_FIELD_NAME`) holds no `:`, so no field the event carries can take it, and a send can read a release only through a
 * field its attached rule declares one (`releasedText`).
 */
export const RELEASE_FROM_PREFIX = 'rule:releaseFrom:';
export const releaseFromValue = (field: string): string => `${RELEASE_FROM_PREFIX}${field}`;
/**
 * The run values the task service records on an approval press: the approved version's key and who pressed. Their `press:`
 * prefix is one no other run value takes (a hand-off field, an event value or a task's recorded `task:value:`), so no event and no
 * turn writes them.
 */
export const APPROVED_DOCUMENT_KEY_VALUE = 'press:approvedDocumentKey';
export const APPROVED_BY_VALUE = 'press:approvedBy';
/** The SHA-256 of the approved version's text, as the task service recorded it at delivery, written by the same press. */
export const APPROVED_DOCUMENT_SHA256_VALUE = 'press:approvedDocumentSha256';

/** One key segment: no separator, nothing empty, bounded. */
const SEGMENT = /^[A-Za-z0-9._:/-]{1,256}$/;

export interface ReleaseAddress {
  /** The shared classification it is released to. */
  to: string;
  /** The releasing classification, its owner. */
  from: string;
  /** The watch kind and key both conversations record: the conversation it is for. */
  kind: string;
  key: string;
  /** The release's id: the approving task's id. */
  id: string;
}

/** The item's key, or undefined where a segment is not one. */
export function releaseKey(a: ReleaseAddress): string | undefined {
  const parts = [a.to, a.from, a.kind, a.key, a.id];
  if (parts.some((p) => typeof p !== 'string' || !SEGMENT.test(p) || p.includes('#'))) return undefined;
  if (a.to === a.from) return undefined;
  return `release#${parts.join('#')}`;
}

/** The keys a releasing router may write: its own releases, to each shared classification it grants. */
export function releaseWriterLeadingKeys(from: string, to: readonly string[]): string[] {
  return to.filter((t) => t !== from).map((t) => `release#${t}#${from}#*`);
}

/** The keys a shared classification's router may read: the releases addressed to it, and nothing else in the table. */
export function releaseReaderLeadingKeys(to: string): string[] {
  return [`release#${to}#*`];
}

/** The task a release reads, as far as the approval goes. */
export interface ApprovalTask {
  taskId?: string;
  channelArn?: string;
  taskType?: string;
  taskState?: string;
  status?: string;
  workflowRun?: { runKey?: string; step?: string; values?: Record<string, string> };
}

/**
 * WHY A TASK IS NO APPROVAL TO RELEASE, or undefined: the run's own `approval` task at the named step, in this conversation,
 * settled `approved` by a card press (which alone records the approved version and who pressed), and that version still its
 * latest.
 */
export function approvalRefusal(task: ApprovalTask | null | undefined, expect: { channelArn: string; runKey: string; step: string; latestKey: string | undefined }): string | undefined {
  if (!task) return 'no approval task';
  if (task.channelArn !== expect.channelArn || task.workflowRun?.runKey !== expect.runKey || task.workflowRun?.step !== expect.step) return 'the task is not this run\'s approval';
  if (task.taskType !== 'approval') return 'the task is not an approval';
  if (task.taskState !== 'approved') return 'the task is not approved';
  const key = task.workflowRun?.values?.[APPROVED_DOCUMENT_KEY_VALUE];
  if (!key || !task.workflowRun?.values?.[APPROVED_BY_VALUE]) return 'no press recorded the approved version';
  if (key !== expect.latestKey) return 'the approved version is not the task\'s latest';
  return undefined;
}

/**
 * Whether a key is a Markdown file an assistant delivered in the releasing conversation (`isAssistantDocumentKey`). A person's
 * upload is never released: only the drafting assistant's document, approved by its approver, crosses.
 */
export function releasableKey(fileKey: string, classification: string, conversationId: string): boolean {
  return isAssistantDocumentKey(fileKey, classification, conversationId);
}

/**
 * Every character a reader cannot see that a model still reads (`INVISIBLE`, the one rule the relayed-file read strips by):
 * bidirectional controls, zero-width characters, the tag block, variation selectors, the soft hyphen and the Hangul fillers. Each
 * changes what a reader sees, or hides text, without being seen itself, so a text that carries one is never posted as approved.
 */
const INVISIBLE_CONTROLS = new RegExp(INVISIBLE.source, INVISIBLE.flags.replace('g', ''));

/** Whether a text carries a platform marker (`MESSAGE_MARKER_PATTERNS`), which `stripMessageMarkers` would remove. */
const carriesMarker = (text: string): boolean => MESSAGE_MARKER_PATTERNS.some((p) => new RegExp(p.source, p.flags.replace('g', '')).test(text));

/**
 * The document's bytes as the text released, or why not: UTF-8 that decodes back to the same bytes, at most the bound, with no
 * platform marker and no character a reader cannot see (`INVISIBLE_CONTROLS`), so what the approver saw is what is posted.
 */
export function releaseText(bytes: Uint8Array): { text: string } | { refused: string } {
  if (!bytes.length) return { refused: 'the document is empty' };
  const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
  if (!Buffer.from(text, 'utf8').equals(Buffer.from(bytes))) return { refused: 'the document is not UTF-8' };
  if (encodeURIComponent(text).length > MAX_RELEASE_ENCODED) return { refused: 'the document is longer than one message carries' };
  if (carriesMarker(text)) return { refused: 'the document carries a platform marker' };
  if (INVISIBLE_CONTROLS.test(text)) return { refused: 'the document carries a character a reader cannot see' };
  return { text };
}

export const sha256Of = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** The item a release writes. */
export function releaseRecord(a: ReleaseAddress, fields: { text: string; fromConversation: string; approvedBy: string; now: number }): Record<string, unknown> | undefined {
  const pk = releaseKey(a);
  if (!pk) return undefined;
  const expiresAt = Math.floor(fields.now / 1000) + RELEASE_DAYS * 86_400;
  return {
    pk, kind: 'release', redemption: 'bounded', to: a.to, from: a.from, watchKind: a.kind, watchKey: a.key, releaseId: a.id,
    text: fields.text, sha256: sha256Of(fields.text), fromConversation: fields.fromConversation, approvedBy: fields.approvedBy,
    createdAt: new Date(fields.now).toISOString(), expiresAt, reclaimAt: expiresAt + RECLAIM_AFTER_SECONDS,
  };
}

/** Write a release once: `written`, `exists` where this approval's release is already there, else `failed`. */
export async function writeRelease(doc: Sender, table: string, item: Record<string, unknown>): Promise<'written' | 'exists' | 'failed'> {
  try {
    await doc.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
    return 'written';
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return 'exists';
    console.warn('[release] the release could not be written', { err: (err as Error)?.name });
    return 'failed';
  }
}

/** Read a release by the key the reader composed. Null where there is none or it could not be read. */
export async function readRelease(doc: Sender, table: string, pk: string): Promise<Record<string, unknown> | null> {
  try {
    const out = await doc.send(new GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true }));
    return out?.Item ?? null;
  } catch (err) {
    console.warn('[release] the release could not be read', { err: (err as Error)?.name });
    return null;
  }
}

/** Why a read item is not the release the reader asked for, or undefined: every segment its own, unexpired, its text its hash. */
export function releaseReadRefusal(item: Record<string, unknown> | null, a: ReleaseAddress, nowSeconds: number): string | undefined {
  if (!item) return 'no such release';
  if (item.kind !== 'release' || item.pk !== releaseKey(a)) return 'the item is not this release';
  if (item.to !== a.to || item.from !== a.from || item.watchKind !== a.kind || item.watchKey !== a.key || item.releaseId !== a.id) return 'the item is addressed elsewhere';
  if (typeof item.expiresAt !== 'number' || item.expiresAt <= nowSeconds) return 'the release has expired';
  if (typeof item.text !== 'string' || item.sha256 !== sha256Of(item.text)) return 'the text is not the text released';
  return undefined;
}
