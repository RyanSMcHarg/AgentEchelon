/**
 * A MANUAL STAGE (`manualStages` on a conversation type): a participant's `/<stage>` puts the one event the type declares for it,
 * about the subject the conversation watches, on the deployment's own bus, as its declared publisher. A visit's
 * `/arrived` and `/leaving` are an example: the same events a tracker would put, for a participant who gave no location consent.
 *
 * Every check reads the platform's own records, never the message beyond the command itself:
 *  - the conversation is this classification's and not archived (its tags);
 *  - its type declares the stage (`manualStagesOf`, read from the server-side row's type, never member-writable Metadata);
 *  - the sender holds the declaration's `role` on that row, so anyone else is refused;
 *  - the row lists exactly one `<kind>#<id>` key, and that key's watch item names this conversation.
 *
 * Only then is one event put, carrying the deployment's instance and the subject's id at the path the type's opener reads it
 * from. A refusal puts nothing and says why in the log; the sender is told from a template.
 */
import { CONVERSATION_TYPES, manualStageDetailType, manualStagesOf } from '../../../lib/config/conversation-types';
import { refId } from '../../../lib/config/event-openers';
import { personIdFromArn } from './person-arn.js';

/** What the manual stage reads and puts through, supplied by the router. */
export interface ManualStageDeps {
  /** The deployment's instance the event names (`detail.instance`). */
  instance: string;
  /** An own bus's name by how a type names it (`ae:<key>`), or undefined where this router names none. */
  busName(eventBus: string): string | undefined;
  /** Why the conversation is closed to this classification, or undefined while it is open in it. */
  closed(room: string): Promise<string | undefined>;
  /** The conversation's server-side row. */
  row(room: string): Promise<{ conversationType?: string; participantRoles?: Record<string, Record<string, unknown>>; watchedRefs?: string[] } | null>;
  /** Whether the key's watch item at this classification names this conversation, and its row lists the key under this type. */
  watches(room: string, kind: string, id: string, type: string): Promise<boolean>;
  /** Put one entry; true once EventBridge accepted it. */
  put(entry: { EventBusName: string; Source: string; DetailType: string; Detail: string }): Promise<boolean>;
}

export type ManualStageOutcome = { sent: true; detailType: string } | { sent: false; reason: string };

/** The field of `detail` an opener of the type reads the watched kind's id from (`$.detail.<field>`), or undefined. */
export function subjectIdField(typeKey: string, kind: string): string | undefined {
  const path = (CONVERSATION_TYPES[typeKey]?.openedBy ?? []).find((o) => o.watches?.kind === kind)?.watches?.path;
  const m = path ? /^\$\.detail\.([A-Za-z0-9_-]+)$/.exec(path) : null;
  return m?.[1];
}

/** Send one manual stage for the sender in the conversation, or refuse with the reason; nothing is put on a refusal. */
export async function sendManualStage(
  args: { room: string; senderArn: string; stage: string },
  deps: ManualStageDeps,
): Promise<ManualStageOutcome> {
  const refuse = (reason: string): ManualStageOutcome => ({ sent: false, reason });
  const closed = await deps.closed(args.room);
  if (closed) return refuse(`conversation-${closed}`);
  const row = await deps.row(args.room);
  const type = row?.conversationType;
  const declared = manualStagesOf(type);
  if (!row || !type || !declared) return refuse('type-takes-no-stages');
  if (!Object.prototype.hasOwnProperty.call(declared.stages, args.stage)) return refuse('stage-not-declared');
  const busName = deps.busName(declared.eventBus);
  if (!deps.instance || !busName) return refuse('no-own-bus');
  const sender = personIdFromArn(args.senderArn);
  const holders = row.participantRoles?.[declared.role];
  if (!sender || !holders || !Object.prototype.hasOwnProperty.call(holders, sender)) return refuse('not-the-role-holder');
  const keys = (row.watchedRefs ?? []).filter((k) => k.startsWith(`${declared.kind}#`));
  if (keys.length !== 1) return refuse('no-single-subject');
  const id = refId(keys[0].slice(declared.kind.length + 1));
  const field = subjectIdField(type, declared.kind);
  if (!id || !field || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) return refuse('subject-id-not-sendable');
  if (!(await deps.watches(args.room, declared.kind, id, type))) return refuse('subject-not-watched-here');
  const detailType = manualStageDetailType(declared.stages[args.stage]);
  if (!detailType) return refuse('stage-not-declared');
  const ok = await deps.put({ EventBusName: busName, Source: declared.source, DetailType: detailType, Detail: JSON.stringify({ instance: deps.instance, [field]: id }) });
  return ok ? { sent: true, detailType } : refuse('put-failed');
}
