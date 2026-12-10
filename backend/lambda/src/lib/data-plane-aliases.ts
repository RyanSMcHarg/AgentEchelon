/**
 * THE SHARED DATA PLANE SERVES EACH CALLER ITS OWN OPERATIONS, BY ALIAS.
 *
 * The shared data plane (`ArchiveStack`'s `DataPlaneLambda`) runs on a role that reaches every classification's projection, and a
 * Lambda invoke carries no caller identity. So each operation a deployed function sends belongs to exactly one alias, the client
 * invokes that alias (`data-plane-client.ts`), the handler refuses any operation outside the alias it was invoked through
 * (`data-plane-handler.ts`), and each role is granted the aliases of the operations it sends and nothing else
 * (`archive-stack-aurora.ts`, `server-event-writer.ts`, the admin, identity and meetings stacks). A function that appends events
 * reads no archived message, and one that reads meeting events erases no person.
 *
 * The unqualified function serves the operator's maintenance alone (backfills, the classification boundary's backfill and check,
 * the classifier replays), invoked with an operator's own credentials: no deployed role is granted it. A turn operation is never
 * served here; it runs on its classification's turn data plane (`turn-data-plane-binding.ts`).
 *
 * Verified by: `backend/test/lib/the-shared-data-plane-serves-each-caller-its-own-operations.test.ts`.
 */

export const DATA_PLANE_ALIASES = {
  /** Appending the platform's own events: the client events route, the funnels, offboarding's record, the meeting writers. */
  events: ['ingestClientEvents', 'ingestMeetingEvents'],
  /** Removing a person's rows from the projection: offboarding alone. */
  erase: ['erasePerson'],
  /** Reading meeting events: a meeting's summary and the console's meetings view. */
  'meeting-read': ['readMeetingEvents'],
  /** The console's archive reads: conversations, messages, membership history, a fan-out and a clean copy. */
  'admin-read': ['adminListConversations', 'adminListMessages', 'adminFanOutExchange', 'adminMembershipHistory', 'adminCleanConversation'],
  /** The clean-copy batch's reads and writes. */
  'clean-copy': ['cleanCopyPending', 'cleanCopySource', 'cleanCopyWrite', 'cleanCopyRecordRun'],
} as const;

export type DataPlaneAlias = keyof typeof DATA_PLANE_ALIASES;

/** Every alias the shared data plane carries. */
export const DATA_PLANE_ALIAS_NAMES = Object.keys(DATA_PLANE_ALIASES) as DataPlaneAlias[];

/** The operator's maintenance, served by the unqualified function alone. */
export const DATA_PLANE_OPERATOR_OPS: ReadonlySet<string> = new Set([
  'backfillPlaceholders',
  'backfillExchangePairings',
  'backfillTurnEvents',
  'backfillProfileAttribution',
  'queueAcknowledgementSample',
  'complianceAgreement',
  'compareLatencyDerivations',
  'ragSourceCoverage',
  'listClassifierReplays',
  'getClassifierReplay',
  'listClassifierReplayLabels',
  'adjudicateClassifierLabel',
  'setChannelClassifications',
  'verifyClassificationBoundary',
]);

/** The alias an operation is sent through, or undefined for one no deployed caller sends to the shared data plane. */
export function dataPlaneAliasOf(op: string): DataPlaneAlias | undefined {
  return DATA_PLANE_ALIAS_NAMES.find((a) => (DATA_PLANE_ALIASES[a] as readonly string[]).includes(op));
}

/**
 * Whether the shared data plane serves `op` when invoked through `alias` (undefined: the unqualified function). An alias serves
 * its own operations and nothing else; the unqualified function serves the operator's maintenance and nothing else.
 */
export function sharedDataPlaneServes(alias: string | undefined, op: string): boolean {
  if (!alias) return DATA_PLANE_OPERATOR_OPS.has(op);
  return (DATA_PLANE_ALIAS_NAMES as string[]).includes(alias) && dataPlaneAliasOf(op) === alias;
}
