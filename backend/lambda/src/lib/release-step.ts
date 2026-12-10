/**
 * THE TWO ENDS OF A PERSON-APPROVED RELEASE (DESIGN-PROCESSES section 13), with every read and write handed in so each refusal is
 * provable without AWS.
 *
 *  - `releaseApproval` runs in the releasing classification's task service, which alone writes a release item. It writes one
 *    only for the run's own approval, settled `approved` by a press that recorded the approved version's key, its SHA-256 and
 *    who pressed; of a document the drafting assistant delivered in this conversation, whose text the task service recorded when
 *    it was delivered (`recordDocumentText`) and whose hash is the one the press recorded; addressed to the one shared
 *    classification this classification declares it releases to, and to the one conversation the router names as watched. It
 *    reads no file: the text is the one recorded. Any refusal writes nothing.
 *  - `releaseHandoffValues` runs in the releasing router before a hand-off whose step reads `release:<approval step>` is put: it
 *    reads its own conversation's one watch, asks the task service to release, and hands the put the item's id, never its text.
 *  - `releasedText` runs on the receiving side, in a run a received hand-off started. It composes the item's key from what the
 *    receiving router knows for itself (its own classification, the sending classification the attached rule's exact source
 *    names, the watch kind and key of the conversation the hand-off reached) and the id the hand-off carried, reads that one
 *    item, and returns its text only where every segment is its own and the text matches its hash.
 */
import { eventTaskId } from './event-task.js';
import { latestDocument } from './task-documents.js';
import {
  APPROVED_BY_VALUE, APPROVED_DOCUMENT_KEY_VALUE, APPROVED_DOCUMENT_SHA256_VALUE, RELEASE_SOURCE_PREFIX, releaseFromValue, approvalRefusal,
  releasableKey, releaseKey, releaseReadRefusal, releaseRecord, releaseText, sha256Of, type ApprovalTask, type ReleaseAddress,
} from './release.js';

/** A delivered document's recorded text: its SHA-256 always, its text where it fits one message. */
export interface RecordedDocument { sha256?: unknown; text?: unknown }

export interface ReleaseApprovalDeps {
  /** The run's task at a step, read consistently. */
  getTask: (taskId: string, channelArn: string) => Promise<(ApprovalTask & { documents?: unknown }) | null>;
  /** The text recorded when the document was delivered in this conversation, or null. */
  readDocument: (fileKey: string, channelArn: string) => Promise<RecordedDocument | null>;
  /** The shared classifications this classification declares it releases to. */
  releasesTo: () => readonly string[];
  /** Whether the person who approved is cleared, now, for the classification the release goes to; false when it cannot be read. */
  approverReaches: (personId: string, classification: string) => Promise<boolean>;
  /** The conditional put of the item. */
  write: (item: Record<string, unknown>) => Promise<'written' | 'exists' | 'failed'>;
  now: () => number;
}

/** The conversation id an Amazon Chime SDK channel ARN ends in. */
const conversationIdOf = (channelArn: string): string => channelArn.split('/').pop() ?? '';

/** The one watch this conversation keeps besides a process's: the conversation a release is for. */
export function releaseWatchOf(refs: readonly string[]): { kind: string; key: string } | undefined {
  const own = refs.filter((r) => typeof r === 'string' && !r.startsWith('process#') && r.indexOf('#') > 0);
  if (own.length !== 1) return undefined;
  const at = own[0].indexOf('#');
  return { kind: own[0].slice(0, at), key: own[0].slice(at + 1) };
}

/**
 * RELEASE ONE APPROVAL (the task service's op): the release's id, which is the approving task's id, or why not. `from` is the
 * task service's own classification, never the caller's word. A release already written for this approval is the same release.
 */
export async function releaseApproval(args: {
  channelArn: string; runKey: string; step: string; from: string; watch: { kind: string; key: string } | undefined;
}, deps: ReleaseApprovalDeps): Promise<{ id: string } | { refused: string }> {
  const taskId = eventTaskId(args.runKey, args.step);
  const task = await deps.getTask(taskId, args.channelArn).catch(() => null);
  const why = approvalRefusal(task, { channelArn: args.channelArn, runKey: args.runKey, step: args.step, latestKey: task ? latestDocument(task as never)?.fileKey : undefined });
  if (why) return { refused: why };
  const values = task!.workflowRun!.values!;
  const fileKey = values[APPROVED_DOCUMENT_KEY_VALUE];
  const approvedBy = values[APPROVED_BY_VALUE];
  const approvedSha = values[APPROVED_DOCUMENT_SHA256_VALUE];
  if (!releasableKey(fileKey, args.from, conversationIdOf(args.channelArn))) return { refused: 'the approved document is not one the drafting assistant delivered in this conversation' };
  if (!approvedSha) return { refused: 'no press recorded the approved text\'s hash' };
  const to = deps.releasesTo();
  if (to.length !== 1) return { refused: 'this classification releases to no single shared classification' };
  if (!args.watch) return { refused: 'this conversation watches no single conversation to release to' };
  // THE APPROVER IS CLEARED FOR BOTH CLASSIFICATIONS: for the releasing one by having pressed in it, for the one it goes to here,
  // read now. A person who cannot read the shared conversation never sends content into it.
  if (!(await deps.approverReaches(approvedBy, to[0]).catch(() => false))) return { refused: 'the approver is not cleared for the classification the release goes to' };
  const doc = await deps.readDocument(fileKey, args.channelArn).catch(() => null);
  if (!doc || typeof doc.text !== 'string') return { refused: 'no text was recorded for the approved document' };
  if (doc.sha256 !== approvedSha || sha256Of(doc.text) !== approvedSha) return { refused: 'the recorded text is not the version approved' };
  const read = releaseText(new Uint8Array(Buffer.from(doc.text, 'utf8')));
  if ('refused' in read) return { refused: read.refused };
  const item = releaseRecord({ to: to[0], from: args.from, kind: args.watch.kind, key: args.watch.key, id: taskId }, {
    text: read.text, fromConversation: args.channelArn, approvedBy, now: deps.now(),
  });
  if (!item) return { refused: 'the release has no key' };
  const wrote = await deps.write(item).catch(() => 'failed' as const);
  if (wrote === 'failed') return { refused: 'the release could not be written' };
  return { id: taskId };
}

export interface ReleaseHandoffDeps {
  /** The watch refs this conversation's row records (`<kind>#<key>`). */
  watchedRefs: (channelArn: string) => Promise<string[]>;
  /** The task service's `releaseApproval`. */
  release: (input: { channelArn: string; runKey: string; step: string; watch: { kind: string; key: string } }) => Promise<{ id: string } | { refused: string }>;
}

/**
 * RELEASE EACH APPROVAL A HAND-OFF STEP NAMES, through the task service, then hand the put the release ids as its values
 * (`release:<step>` to the id). `{ refused }` with the first reason, and nothing asked after it.
 */
export async function releaseHandoffValues(args: {
  fields: Record<string, string>; channelArn: string; runKey: string; values: Readonly<Record<string, string>> | undefined;
}, deps: ReleaseHandoffDeps): Promise<{ values: Record<string, string> } | { refused: string }> {
  const out: Record<string, string> = { ...(args.values ?? {}) };
  for (const src of Object.values(args.fields)) {
    if (!src.startsWith(RELEASE_SOURCE_PREFIX)) continue;
    const watch = releaseWatchOf(await deps.watchedRefs(args.channelArn).catch(() => []));
    if (!watch) return { refused: 'this conversation watches no single conversation to release to' };
    const released = await deps.release({ channelArn: args.channelArn, runKey: args.runKey, step: src.slice(RELEASE_SOURCE_PREFIX.length), watch })
      .catch(() => ({ refused: 'the task service could not be asked' }));
    if ('refused' in released) return released;
    out[src] = released.id;
  }
  return { values: out };
}

export interface ReleaseReadDeps {
  read: (pk: string) => Promise<Record<string, unknown> | null>;
  nowSeconds: () => number;
}

/**
 * THE RELEASED TEXT A RECEIVED HAND-OFF'S FIELD NAMES, or why not. `to` is the receiving router's own classification; `from` is
 * the sending classification the attached rule's exact source names for that field (`releaseFromValue`, present only where the rule declares the field a release reference), and `watch` the kind and key of the
 * conversation the hand-off reached. The id is the only thing the event supplies.
 */
export async function releasedText(args: {
  to: string; values: Readonly<Record<string, string>> | undefined; field: string; watch: { kind: string; key: string } | undefined;
}, deps: ReleaseReadDeps): Promise<{ text: string; address: ReleaseAddress } | { refused: string }> {
  const from = args.values?.[releaseFromValue(args.field)];
  const id = args.values?.[args.field];
  if (!from || !id || !args.watch) return { refused: 'the run names no release' };
  const address: ReleaseAddress = { to: args.to, from, kind: args.watch.kind, key: args.watch.key, id };
  const pk = releaseKey(address);
  if (!pk) return { refused: 'the release has no key' };
  const item = await deps.read(pk).catch(() => null);
  const why = releaseReadRefusal(item, address, deps.nowSeconds());
  if (why) return { refused: why };
  return { text: item!.text as string, address };
}
