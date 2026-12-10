/**
 * Retrieval + drift DATA-PLANE Lambda (ADR-013).
 *
 * The Aurora-and-Bedrock work for the live request path lives here, in one
 * VPC-attached Lambda, so the Lex-facing agent handler can stay OUT of the VPC
 * (it would otherwise hang on SSM / Cognito / Lambda-invoke calls that have no
 * endpoint in the isolated subnets). The non-VPC handler invokes this Lambda
 * synchronously via `lib/data-plane-client.ts`.
 *
 * This module adds only a dispatch entry point; the underlying functions
 * (`retrieveContext`, `detectDrift`, `recordDriftFire`, `recordDriftOutcome`)
 * are the existing, unchanged implementations that talk to Aurora through
 * `db-client.ts` (RDS Proxy, IAM auth). Because THIS Lambda is VPC-attached with
 * DB env + Titan-embed IAM, `pg` and the DB client are bundled here (and only
 * here) — the caller bundle stays free of them via `import type`.
 */

import { ensureSchema } from './db-client.js';
import { isWarmUp } from '../lib/warm-up.js';
import { retrieveContext } from './document-retrieval.js';
import {
  detectDrift,
  resolveDriftRival,
  recordDriftFire,
  recordDriftOutcome,
  getLatestSummary,
  adoptOfferedTopic,
} from './drift-detection.js';
// The first-turn summary seed. Runs HERE because the write, the Bedrock summarization, and the
// embedding are all Aurora-side work; the non-VPC caller only supplies the exchange text.
import { seedSummaryFromExchange, seedSummaryFromDriftTopic } from './summary-updater.js';
// One-time analytics maintenance (placeholder->final historical reconciliation)
// also runs here — it is Aurora work, and this is the only VPC-attached seam.
import {
  backfillPlaceholders,
  type BackfillOptions,
} from './placeholder-backfill.js';
import { backfillProfileAttribution, type ProfileBackfillInput } from './profile-backfill.js';
// The exchange pairing pass, exported from the archival module so the backfill runs the SAME
// statement the hot path does rather than a second copy of "what counts as an answer".
import { backfillExchangePairings } from './kinesis-archival.js';
// Turn-event ledger: the backfill that proves the event shape against real history, and the
// derivation comparison the rollout's go/no-go depends on. Aurora work, so it belongs on this seam.
import {
  backfillTurnEvents,
  compareLatencyDerivations,
  queueAcknowledgementSample,
  type TurnEventsBackfillOptions,
} from './turn-events-backfill.js';
// Admin Conversations read path (Aurora): the Athena archive query is too slow
// (15-27s > API Gateway's 29s cap), so in Aurora mode the admin handler reads
// these via this Lambda instead. Aurora work → runs here (ADR-013). See BUG #21.
import {
  adminListConversations,
  adminListMessages,
  adminFanOutExchange,
  adminMembershipHistory,
} from './admin-conversations-aurora.js';
// Client-events ingest (Aurora mode has no Firehose pipeline; /events writes here
// via the data-plane so the Overview session/user/WebSocket rollups populate). #A.
import { ingestClientEvents, type ClientEventRecord } from './client-events-ingest.js';
// The classification shadow gate (DESIGN §5): its READS only. A run is opened and executed by the replay
// function of its own classification (`classifier-replay-handler.ts`), whose role can invoke only that
// classification's models; this shared function holds no such reach and runs no replay (tenet D12).
import {
  listReplayLabels,
  adjudicateReplayLabel,
  getReplayRun,
  listReplayRuns,
  type AdjudicateInput,
} from './classifier-replay.js';
// ADR-028. The classification a channel carries is an Amazon Chime SDK tag, and this VPC has no route
// to Chime (natGateways: 0, and no Chime endpoint) - so the read happens outside and lands here.
// `verifyClassificationBoundary` is the ADR's owed proof, run against the real database because that
// is the only place FORCE ROW LEVEL SECURITY and `current_user` actually mean anything.
import { recordChannelClassifications, type ChannelClassificationRecord } from './channel-classification.js';
import { verifyClassificationBoundary } from './classification-boundary-verify.js';
import { bindTurnRequest } from './turn-data-plane-binding.js';
import { complianceAgreement } from './compliance-agreement.js';
import { cleanCopyPending, cleanCopySource, cleanCopyWrite, cleanCopyRecordRun, adminCleanConversation } from './clean-copy.js';
import { erasePersonProjection } from './person-erasure.js';
import { ingestMeetingEvents, type MeetingEventRecord } from './meeting-events-ingest.js';
import { readMeetingEvents, type MeetingEventsQuery } from './meeting-events-read.js';
// The RAG sync's read of which corpus objects hold chunks (rag-coverage.ts): Aurora work, so it rides this seam.
import { ragSourceCoverage, type RagSourceCoverageInput } from './rag-coverage.js';
import { loadProfileRegistry } from '../../../lib/profile-registry';
import { sharedDataPlaneServes } from '../lib/data-plane-aliases.js';
import { invokedAliasOf } from '../lib/profile-direct-callers.js';

/** The request envelope the client sends. `input` is the op's own input type. */
export interface DataPlaneRequest {
  op:
    | 'retrieve'
    | 'detectDrift'
    | 'resolveDriftRival'
    | 'recordDriftFire'
    | 'recordDriftOutcome'
    | 'adoptOfferedTopic'
    | 'getSummary'
    | 'seedSummary'
    | 'seedDriftTopic'
    | 'backfillPlaceholders'
    | 'backfillProfileAttribution'
    | 'backfillTurnEvents'
    | 'backfillExchangePairings'
    | 'queueAcknowledgementSample'
    | 'compareLatencyDerivations'
    | 'complianceAgreement'
    | 'adminListConversations'
    | 'adminListMessages'
    | 'adminFanOutExchange'
    | 'adminMembershipHistory'
    | 'ingestClientEvents'
    | 'listClassifierReplays'
    | 'getClassifierReplay'
    | 'setChannelClassifications'
    | 'verifyClassificationBoundary'
    | 'listClassifierReplayLabels'
    | 'adjudicateClassifierLabel'
    // The de-identified copy (clean-copy.ts): the batch's reads and writes, and the console's read.
    | 'cleanCopyPending'
    | 'cleanCopySource'
    | 'cleanCopyWrite'
    | 'cleanCopyRecordRun'
    | 'adminCleanConversation'
    // Offboarding's erasure of the person's own rows (person-erasure.ts), asked from outside the VPC.
    | 'erasePerson'
    | 'ingestMeetingEvents'
    // The meeting figures' read, one classification at a time as its reader role (meeting-events-read.ts).
    | 'readMeetingEvents'
    // Which corpus objects under a rag/ prefix hold chunks (rag-coverage.ts), for the RAG sync.
    | 'ragSourceCoverage';
  input: unknown;
  /** The routing record of the turn this call serves; a classification's turn data plane requires it. */
  routeId?: string;
}

/**
 * Dispatch. Returns the underlying function's result as-is (serialized by the
 * Lambda runtime). A thrown error surfaces to the caller as a Lambda
 * FunctionError, which the client treats as an infra failure and degrades from
 * (honest-empty retrieval, no-fire drift). Keep this thin: no business logic.
 */
export async function handler(incoming: DataPlaneRequest, context?: { invokedFunctionArn?: string }): Promise<unknown> {
  // A VISITOR'S PATH WARMED (lib/warm-up.ts): the instance opens its database connection, the slow part of its first
  // call, by the same schema check every cold start makes, and returns. No row is read or written.
  if (isWarmUp(incoming)) {
    await ensureSchema();
    return { warmed: true };
  }
  // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
  await loadProfileRegistry();
  // A CLASSIFICATION'S TURN DATA PLANE serves only a turn routed to that classification, at that
  // classification, in the conversation the turn names (`turn-data-plane-binding.ts`). Checked before
  // any database work, so a refused call costs nothing. The shared data plane passes through unchanged.
  const req = await bindTurnRequest(incoming);
  // THE SHARED DATA PLANE SERVES EACH CALLER ITS OWN OPERATIONS (`data-plane-aliases.ts`): an operation outside the alias it was
  // invoked through is refused before any database work. A turn data plane was bound above, to its classification's turns alone.
  if (!(process.env.DATA_PLANE_CLASSIFICATION || '').trim()) {
    const alias = invokedAliasOf(context?.invokedFunctionArn) || undefined;
    if (!sharedDataPlaneServes(alias, String(req?.op ?? ''))) {
      console.warn(JSON.stringify({ _auditEvent: 'data_plane_op_refused', op: String(req?.op ?? '').slice(0, 64), alias: alias ?? 'unqualified' }));
      throw new Error(`the shared data plane does not serve '${String(req?.op ?? '').slice(0, 64)}' through ${alias ? `its '${alias}' alias` : 'the unqualified function'}`);
    }
  }
  // Apply any pending migration before dispatching, exactly as the other two DB Lambdas do
  // (`analytics-query.ts`, `kinesis-archival.ts`). Memoized per instance, so this is one no-op check
  // per cold start on the hot path.
  //
  // WITHOUT THIS, A MIGRATION NEVER REACHES THIS PATH. `schema-init` bootstraps on Create only and can
  // never reconnect afterwards, so runtime application is the ONLY way a new `schema/NNN-*.sql` lands
  // on an existing cluster - and it happens where `ensureSchema` is called, not where the file is
  // bundled. This Lambda bundles the schema and had no call, so a data-plane op that needed a new
  // table failed with `relation "..." does not exist` on a deploy that reported complete success.
  // Observed exactly that way with `turn_events` (migration 019).
  await ensureSchema();
  switch (req?.op) {
    case 'retrieve':
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return retrieveContext(req.input as any);
    case 'detectDrift': {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const input = req.input as any;
      // ADR-028: keep the classification projection fresh from the one caller that knows the answer
      // authoritatively. The router resolved this channel's classification from its immutable Chime
      // tag on the way in; nothing inside this VPC can, so without a live turn writing it down the
      // projection would only ever be as current as the last bulk backfill.
      //
      // HERE AND NOT INSIDE `detectDrift`, because a detector that writes to a table as a side effect
      // is a detector nobody expects to have written anything. Recorded before the detection runs so
      // a drift failure does not also cost the classification. Best-effort: this is a cache refresh,
      // and failing it must not fail the turn.
      if (input?.channelArn && input?.classification) {
        try {
          await recordChannelClassifications([
            { channelArn: input.channelArn, classification: input.classification, source: 'router' },
          ]);
        } catch (err) {
          console.warn('[data-plane] channel classification refresh failed (non-fatal):', err);
        }
      }
      return detectDrift(input);
    }
    case 'resolveDriftRival':
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return resolveDriftRival(req.input as any);
    case 'recordDriftFire':
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return recordDriftFire(req.input as any);
    case 'recordDriftOutcome':
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      await recordDriftOutcome(req.input as any);
      return { ok: true };
    case 'adoptOfferedTopic':
      return adoptOfferedTopic(req.input as { channelArn: string; correlationId: string });
    case 'getSummary':
      return getLatestSummary((req.input as { channelArn: string }).channelArn);
    case 'seedSummary':
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return seedSummaryFromExchange(req.input as any);
    case 'seedDriftTopic':
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return seedSummaryFromDriftTopic(req.input as any);
    case 'backfillPlaceholders':
      return backfillPlaceholders((req.input as BackfillOptions) || {});
    // The mention-marker pairing only ever reached turns arriving after it shipped, because the hot
    // path is scoped to the current batch's channels and the last 24 hours. This re-runs that exact
    // statement over a wider window so the answers it already knows how to pair stop being invisible.
    case 'backfillExchangePairings':
      return backfillExchangePairings((req.input as { days?: number }) || {});
    case 'backfillTurnEvents':
      return backfillTurnEvents((req.input as TurnEventsBackfillOptions) || {});
    case 'queueAcknowledgementSample':
      return queueAcknowledgementSample((req.input as { limit?: number })?.limit);
    case 'complianceAgreement':
      // Pass C Step 3. Read through the existing seam rather than a new endpoint (tenet D8).
      return complianceAgreement((req.input as { days?: number })?.days ?? 30);
    case 'compareLatencyDerivations':
      return compareLatencyDerivations((req.input as { days?: number })?.days ?? 7);
    case 'backfillProfileAttribution':
      return backfillProfileAttribution((req.input as ProfileBackfillInput) || { attribution: {} });
    case 'adminListConversations': {
      const i = (req.input as { limit?: number; offset?: number; allowedClassifications?: string[] | null; channelArn?: string | null; memberArns?: string[] | null }) || {};
      return adminListConversations(i.limit, i.offset, i.allowedClassifications ?? null, i.channelArn ?? null, i.memberArns ?? null);
    }
    case 'adminListMessages':
      return adminListMessages((req.input as { channelArn: string }).channelArn);
    case 'adminFanOutExchange': {
      const { channelArn, fanOutId } = req.input as { channelArn: string; fanOutId: string };
      return adminFanOutExchange(channelArn, fanOutId);
    }
    case 'adminMembershipHistory':
      return adminMembershipHistory((req.input as { channelArn: string }).channelArn);
    case 'cleanCopyPending':
      return cleanCopyPending(req.input as Parameters<typeof cleanCopyPending>[0]);
    case 'cleanCopySource':
      return cleanCopySource(req.input as Parameters<typeof cleanCopySource>[0]);
    case 'cleanCopyWrite':
      return cleanCopyWrite(req.input as Parameters<typeof cleanCopyWrite>[0]);
    case 'cleanCopyRecordRun':
      return cleanCopyRecordRun(req.input as Parameters<typeof cleanCopyRecordRun>[0]);
    case 'adminCleanConversation':
      return adminCleanConversation(req.input as Parameters<typeof adminCleanConversation>[0]);
    case 'ingestClientEvents':
      return ingestClientEvents((req.input as { records: ClientEventRecord[] }).records);
    case 'ingestMeetingEvents':
      return ingestMeetingEvents((req.input as { records: MeetingEventRecord[] }).records);
    case 'readMeetingEvents':
      return readMeetingEvents(req.input as MeetingEventsQuery);
    case 'erasePerson':
      return erasePersonProjection(req.input as { personId?: unknown });
    case 'ragSourceCoverage':
      return ragSourceCoverage(req.input as RagSourceCoverageInput);
    case 'listClassifierReplays':
      return listReplayRuns((req.input as { experimentId?: string })?.experimentId);
    case 'getClassifierReplay':
      return getReplayRun((req.input as { runId: string }).runId);
    case 'listClassifierReplayLabels': {
      const i = req.input as { runId: string; pendingOnly?: boolean; limit?: number; offset?: number };
      return listReplayLabels(i.runId, { pendingOnly: i.pendingOnly, limit: i.limit, offset: i.offset });
    }
    case 'setChannelClassifications': {
      const i = req.input as { records: ChannelClassificationRecord[] };
      return recordChannelClassifications(i?.records ?? []);
    }
    case 'verifyClassificationBoundary':
      return verifyClassificationBoundary();
    case 'adjudicateClassifierLabel':
      return adjudicateReplayLabel(req.input as AdjudicateInput);
    default:
      throw new Error(`[data-plane] unknown op: ${String(req?.op)}`);
  }
}
