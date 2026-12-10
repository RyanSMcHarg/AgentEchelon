/**
 * FAIL-SOFT COLLATION (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.2 and 9): every leaf's terminal result, completed or
 * not, becomes ONE reply the orchestrating assistant posts as itself.
 *
 *   every leaf completed      -> the assistant writes the reply from the drafts
 *   some leaves did not       -> the same, and the reply says it is partial and how many parts did not finish
 *   no leaf completed         -> no model call; the reply says nothing finished
 *
 * The lines that say a reply is partial or that nothing finished are message templates (`fanOutPartial`,
 * `fanOutNothingFinished`), said in the assistant's own words and language (ADR-062, tenets P5 and D11); nothing here is
 * fixed English a person reads. The prompt the assistant's model reads is the platform's instruction, not copy.
 *
 * The reply passes the output guardrail and marker stripping a second time, on the consolidated text (section 7): a
 * leaf's words reach the room only through the collation.
 */
import { noticeLine } from './assistant-notice.js';
import { applyOutputGuardrail } from './turn-guardrails.js';
import { stripMessageMarkers, stripReasoningTags } from './message-markers.js';
import type { LeafResult } from './fan-out-delegation.js';

export type CollationKind = 'complete' | 'partial' | 'nothing-finished';

export interface CollationPlan {
  kind: CollationKind;
  total: number;
  finished: number;
  /** The instruction the assistant's model answers, absent when no leaf finished. */
  prompt?: string;
}

/** Whether a leaf finished with something the reply can use. `partial` counts: it has a draft or a summary to say. */
const finished = (r: LeafResult | undefined): r is LeafResult => !!r && (r.status === 'completed' || r.status === 'partial');

/** The plan for a fan-out's reply, from each sub-task key's result (undefined where the leaf reported none). */
export function collationPlan(purpose: string, keys: readonly string[], results: ReadonlyMap<string, LeafResult | undefined>): CollationPlan {
  const total = keys.length;
  const done = keys.filter((k) => finished(results.get(k)));
  const fullyDone = keys.filter((k) => results.get(k)?.status === 'completed');
  if (!done.length) return { kind: 'nothing-finished', total, finished: 0 };
  const lines = keys.map((k) => {
    const r = results.get(k);
    if (!finished(r)) return `- ${k}: did not finish`;
    return `- ${k} (${r.status}): ${r.summary}${r.draft?.text ? `\n  ${r.draft.text.replace(/\n/g, '\n  ')}` : ''}`;
  });
  const prompt = [
    `You ran ${total} parallel subtasks for: ${purpose || 'the request above'}.`,
    'Their results follow. Write the one reply to the person, in your own voice and in the language of the conversation, '
      + 'from these results only. Do not invent results for a subtask that did not finish; do not mention subtasks, '
      + 'keys or tools. Any proposals are shown to the person separately for confirmation; do not claim they were carried out.',
    '',
    ...lines,
  ].join('\n');
  return { kind: fullyDone.length === total ? 'complete' : 'partial', total, finished: done.length, prompt };
}

/**
 * The reply a person reads, from the plan and the assistant's text. `copy` is the turn's words (its message templates),
 * so the partial and nothing-finished lines are the assistant's own.
 */
export async function composeReply(args: {
  plan: CollationPlan;
  modelText?: string;
  copy?: object;
  guardrailId?: string;
}): Promise<string> {
  const { plan } = args;
  if (plan.kind === 'nothing-finished') return noticeLine(args.copy, 'fanOutNothingFinished');
  const body = stripMessageMarkers(stripReasoningTags(args.modelText ?? ''));
  const notFinished = plan.total - plan.finished;
  // A part that did not finish is named by count; a leaf that finished partly says so in its own draft.
  const partialLine = notFinished > 0 ? noticeLine(args.copy, 'fanOutPartial', { failed: notFinished, total: plan.total }) : '';
  const text = [body, partialLine].filter(Boolean).join('\n\n');
  if (!text) return noticeLine(args.copy, 'fanOutNothingFinished');
  return applyOutputGuardrail(text, args.guardrailId);
}
