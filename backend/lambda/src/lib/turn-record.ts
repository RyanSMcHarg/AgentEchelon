/**
 * The turn's record: the message metadata a turn writes onto its answer, shed to fit what the Amazon Chime SDK
 * holds in the order the archive can best spare (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 7).
 */
import { CHIME_METADATA_MAX } from './chime/send.js';
import { encodedLen } from './turn-delivery.js';


// Chime Metadata is capped at 1024 (encoded). The per-message analytics blob
// can exceed that on a heavy turn (e.g. premium experiment + config identity +
// an active task). This SAME Metadata is the single source for BOTH the
// frontend (modelId/intent/feedback + the experiment thumbs-join keys) AND the
// Aurora archival pipeline (kinesis-archival.ts reads Payload.Metadata for
// tokens/intent/experimentId) — there is no separate analytics emission. So
// dropping the whole blob loses everything for both consumers.
//
// Instead we degrade gracefully: shed lower-priority keys (bulky / UX-only /
// secondary-analytics) one at a time until it fits, PRESERVING the small,
// high-value keys both consumers depend on (experiment join + core analytics +
// model/intent). Only if even the preserved core won't fit (effectively
// impossible) do we drop entirely. The battle scorecard + variant name ride
// the Content battlestats marker, not Metadata, so they are unaffected either way.
//
// Shed order: first-listed dropped first. Everything NOT in this list is
// always kept (the must-survive core).
// A GROUPING KEY SHEDS LAST, AND THAT IS THE ORDERING PRINCIPLE HERE.
//
// Losing an ordinary field costs that field. Losing a field the analytics GROUP BY reads costs the
// whole row: it stops being attributable and lands in an `unknown` bucket, taking its latency and its
// counts with it. `deliveryOption` is exactly that - it is a grouping key in `latency_metrics`, and a
// row without one is indistinguishable from a row the fallback pairer reconstructed. Shedding it to
// save a step metric would manufacture the very population the TTFF partition exists to hold out.
//
// So the step-latency diagnostics go FIRST. They are per-turn detail, individually recoverable from
// the next turn, and worth nothing if the row they describe cannot be attributed to a variant.
const METADATA_SHED_ORDER: readonly string[] = [
  // FIRST OF ALL: the router's step instants. Bulkiest field on the blob by some way (an array of
  // objects, where every other entry here is a scalar), and the least costly to lose - it is a
  // breakdown OF routerMs, so shedding it leaves the figure it decomposes intact. In Aurora mode it
  // never reaches the Metadata at all; this ordering is what Athena-mode deployments fall back to.
  'routerSteps',
  // The channel flow's receipt instant, shed with the router's for the same reason.
  'flowReceivedAt',
  // Step-latency diagnostics — the most droppable thing here. One turn's missing breakdown is a gap
  // in a distribution; a missing grouping key is a mis-attributed row.
  'routerMs', 'classifierMs', 'guardMs', 'placeholderResolveMs', 'pollMs',
  // Secondary analytics / config attribution — useful but reconstructable / low-value per-message.
  'systemPromptHash', 'intentPackVersion', 'personaVersion', 'configId',
  'fallbackReason', 'retryCount', 'wasFallback', 'intentConfidence', 'taskResolution', 'routedAs',
  // The delivered document's reference (Athena mode only, SPEC-EVALUATION FR22). An evaluation input:
  // losing it leaves one document ungraded, which is a gap in a measurement, not a wrong row.
  'deliveredDocument',
  // LAST of the secondary group: see the grouping-key note above.
  'deliveryOption',
  // Bulky / UX-degrading-but-not-data-losing (battle metadata is droppable by
  // existing design; activeTask/attachment degrade UI, not the join; without targetedSender the client has no stated
  // recipient to check against the reply's Target, and the Target itself is unchanged).
  'battleContext', 'activeTask', 'attachment', 'targetedSender',
];


export function safeMetadataString(metadata?: Record<string, unknown>): string | undefined {
  if (!metadata) return undefined;
  let json = JSON.stringify(metadata);
  if (encodedLen(json) <= CHIME_METADATA_MAX) return json;

  const shed = { ...metadata };
  const dropped: string[] = [];
  for (const key of METADATA_SHED_ORDER) {
    if (encodedLen(json) <= CHIME_METADATA_MAX) break;
    if (key in shed) {
      delete shed[key];
      dropped.push(key);
      json = JSON.stringify(shed);
    }
  }
  if (encodedLen(json) <= CHIME_METADATA_MAX) {
    console.warn(
      '[AsyncProcessor] message Metadata over ' + CHIME_METADATA_MAX +
        ' encoded chars - shed [' + dropped.join(', ') + '] to fit; ' +
        'experiment join + core analytics preserved',
    );
    return json;
  }
  console.warn(
    '[AsyncProcessor] message Metadata still over ' + CHIME_METADATA_MAX +
      ' after shedding [' + dropped.join(', ') + '] - dropping it for this message ' +
      '(Content + battle markers unaffected)',
  );
  return undefined;
}
