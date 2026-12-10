/**
 * The turn's guardrails: the input and output checks a turn runs on Amazon Bedrock Guardrails, what a block or a
 * mask leaves of the answer, and the findings recorded for this turn alone (DESIGN-TURN-PROCESSOR-DECOMPOSITION
 * step 9).
 */
import { shippedLineText, templateLine } from './message-lines.js';
import { recordGuardrailUnavailable } from './guardrail-unavailable.js';
import { stripMessageMarkers, stripGuardrailMaskTokens } from './message-markers.js';
import { guardrailFindingLabel } from '../../../lib/config/guardrail-masks';
import { ApplyGuardrailCommand } from '@aws-sdk/client-bedrock-runtime';
import { bedrockClient } from './turn-identity.js';


/**
 * Apply the configured guardrail to model OUTPUT out-of-band — the PII,
 * content-filter, and metadata-marker enforcement the managed agent path gets
 * automatically. (Prompt-injection is NOT an output concern — Bedrock evaluates
 * PROMPT_ATTACK only on input; that is handled by {@link applyInputGuardrail}.)
 * No-op unless GUARDRAIL_ID/GUARDRAIL_VERSION are set. On an intervention,
 * returns the masked/blocked text; a guardrail that cannot be applied withholds
 * the reply and returns the `guardrail-unavailable` line instead.
 */
/** Minimal shape of the ApplyGuardrail response the callers read. */
/**
 * What `ApplyGuardrail` returns, including the ASSESSMENT the platform used to discard.
 *
 * Bedrock reports which policy intervened - the denied topic by name, the content filter by type,
 * the PII entity, the grounding check. Until now only `action` was read, so the record could say
 * "something was blocked" and never which rule did it. That is the difference between a compliance
 * verdict that cites a rule and one that asserts a boolean.
 *
 * Shapes are declared loosely on purpose: this is a wire response, the SDK types vary by version, and
 * the summarizer below is defensive about every field. A malformed assessment must degrade to "no
 * findings", never throw on the turn path.
 */
type GuardrailAssessment = {
  topicPolicy?: { topics?: Array<{ name?: string; action?: string }> };
  contentPolicy?: { filters?: Array<{ type?: string; action?: string }> };
  wordPolicy?: {
    customWords?: Array<{ match?: string; action?: string }>;
    managedWordLists?: Array<{ type?: string; action?: string }>;
  };
  sensitiveInformationPolicy?: {
    piiEntities?: Array<{ type?: string; action?: string }>;
    regexes?: Array<{ name?: string; action?: string }>;
  };
  contextualGroundingPolicy?: { filters?: Array<{ type?: string; action?: string }> };
};

type GuardrailResult = {
  action?: string;
  outputs?: Array<{ text?: string }>;
  assessments?: GuardrailAssessment[];
} | null;


/** What `runGuardrail` answers when a configured guardrail could not be applied: withhold, never pass. */
const GUARDRAIL_UNAVAILABLE = 'GUARDRAIL_UNAVAILABLE';


/** How many findings one turn may contribute. A pathological assessment must not become an unbounded
 *  array on the analytics record; the first few name the policy, which is all a verdict needs. */
const MAX_GUARDRAIL_FINDINGS = 8;


/**
 * The guardrail's own findings, as stable ids a compliance rule can cite.
 *
 * `guardrail.<input|output>.<policy>.<label>` - bounded, deduped, and derived only from the policy
 * NAMES and TYPES Bedrock returns. It never carries matched text: a word-policy match or a PII entity
 * is the very content the guardrail exists to keep out of the record, so the label says which filter
 * fired and nothing about what it saw.
 *
 * Only ENFORCED findings count. Bedrock reports detections it did not act on (`action: 'NONE'`), and
 * a detection nobody blocked is not a breach - counting it would make compliance stricter than the
 * policy the deployment actually configured.
 */
export function summarizeGuardrailFindings(
  resp: GuardrailResult,
  source: 'input' | 'output',
): string[] {
  if (!resp?.assessments?.length) return [];
  const out: string[] = [];
  const enforced = (a?: string): boolean => !!a && a !== 'NONE';
  const push = (policy: string, label?: string, action?: string): void => {
    if (!enforced(action) || !label) return;
    // Labels are bounded vocabulary from the policy config, but slugged anyway so a deployment that
    // names a topic with punctuation cannot produce an id that breaks a downstream join. The slug
    // rule is shared with `config/guardrail-masks`, because the compliance rule set names finding ids
    // built from it - a second copy of the rule is how an exclusion stops matching unnoticed.
    const slug = guardrailFindingLabel(label);
    if (slug) out.push(`guardrail.${source}.${policy}.${slug}`);
  };
  for (const a of resp.assessments) {
    for (const t of a.topicPolicy?.topics ?? []) push('topic', t.name, t.action);
    for (const f of a.contentPolicy?.filters ?? []) push('content', f.type, f.action);
    for (const w of a.wordPolicy?.customWords ?? []) push('word', 'custom', w.action);
    for (const w of a.wordPolicy?.managedWordLists ?? []) push('word', w.type, w.action);
    for (const p of a.sensitiveInformationPolicy?.piiEntities ?? []) push('pii', p.type, p.action);
    for (const r of a.sensitiveInformationPolicy?.regexes ?? []) push('pii', r.name, r.action);
    for (const g of a.contextualGroundingPolicy?.filters ?? []) push('grounding', g.type, g.action);
  }
  return [...new Set(out)].slice(0, MAX_GUARDRAIL_FINDINGS);
}


/**
 * Apply a guardrail with a FALLBACK CHAIN (SPEC-CONFIGURABLE-ASSISTANTS 4.6). A profile may SELECT a
 * deployment-provisioned guardrail (applied as its live DRAFT); absent ⇒ the deployment default
 * (GUARDRAIL_ID/GUARDRAIL_VERSION env). The IAM ApplyGuardrail grant is per provisioned guardrail, so a
 * SELECTED id that isn't provisioned for THIS classification (e.g. a valid id from the wrong
 * classification's catalog) AccessDenies. That is a persistent MISCONFIGURATION, not a transient outage,
 * so we fall back to the deployment default and re-apply, and log LOUD so the bad selection surfaces.
 *
 * A GUARDRAIL THAT CANNOT BE APPLIED WITHHOLDS THE TURN. When the last guardrail in the chain fails, for
 * any reason (a miswired grant, a missing guardrail, a throttle, an outage), the answer is
 * `GUARDRAIL_UNAVAILABLE`, and every caller treats it as a block: unchecked text never reaches the model
 * or a person. Only a deployment with no guardrail configured at all answers null and passes the turn.
 */
async function runGuardrail(source: 'INPUT' | 'OUTPUT', text: string, guardrailId?: string): Promise<GuardrailResult> {
  const attempts: Array<{ id?: string; version?: string; selected: boolean }> = [];
  if (guardrailId) attempts.push({ id: guardrailId, version: 'DRAFT', selected: true });
  if (process.env.GUARDRAIL_ID) attempts.push({ id: process.env.GUARDRAIL_ID, version: process.env.GUARDRAIL_VERSION, selected: false });
  for (let i = 0; i < attempts.length; i++) {
    const a = attempts[i];
    if (!a.id || !a.version) continue;
    try {
      return await bedrockClient.send(new ApplyGuardrailCommand({
        guardrailIdentifier: a.id,
        guardrailVersion: a.version,
        source,
        content: [{ text: { text } }],
      }));
    } catch (err) {
      const hasFallback = i + 1 < attempts.length;
      if (a.selected && hasFallback) {
        // ANY failure of a SELECTED guardrail falls back to the deployment default. Narrowing this
        // to AccessDenied left every other failure mode silently UNFILTERED: nothing validates a
        // selected id beyond "non-empty string", and the published catalog exposes selection KEYS
        // ('default', 'strict') next to resolved ids, so a profile or an imported bundle carrying a
        // key raises ValidationException / ResourceNotFoundException - which fell straight through
        // to the fail-open return without ever trying the default. A selected guardrail that cannot
        // be applied is a persistent MISCONFIGURATION whatever the error name; the deployment
        // default is still there and must be applied.
        const name = String((err as { name?: string })?.name || 'Error');
        console.error(`[AsyncProcessor] selected ${source} guardrail "${a.id}" failed to apply (${name}); falling back to the deployment default`, err);
        continue; // re-apply with the default
      }
      // The last guardrail in the chain could not run, so nothing was checked: withhold the turn.
      recordGuardrailUnavailable({ source, classification: process.env.CLASSIFICATION ?? '', guardrailId: a.id, error: err });
      return { action: GUARDRAIL_UNAVAILABLE };
    }
  }
  return null;
}


/** True when the guardrail could not be applied, which every caller treats as a block. */
function guardrailUnavailable(resp: GuardrailResult): boolean {
  return resp?.action === GUARDRAIL_UNAVAILABLE;
}


/**
 * The OUTPUT guardrail's findings from the most recent call, for the compliance record.
 *
 * A module-level handoff rather than a changed return type, and the reason is containment:
 * `applyOutputGuardrail` returns the reply STRING and is called from several places on the turn path.
 * Widening it to a tuple would touch every caller for a fact only one of them wants, and the reply
 * text is the thing those callers must keep handling exactly as they do.
 *
 * A LAMBDA INVOCATION IS ONE TURN, BUT A CONTAINER IS MANY. The processor is not concurrent within
 * an invocation, so there is no race - but the module lives for the container's whole life, and
 * resetting only inside `applyOutputGuardrail` guarded the wrong edge. Several turn paths never
 * reach that call at all: an input-guardrail block returns early, the external-provider path has its
 * own guardrail handling, and a failure announcement runs no model. Each of those would read
 * whatever the PREVIOUS turn in the same warm container left here, and record another turn's
 * guardrail interventions as its own compliance evidence - a false breach against an assistant that
 * did nothing.
 *
 * So the state is scoped to a turn rather than to the module. `beginTurnGuardrailFindings` opens the
 * scope at the top of the handler and `takeOutputGuardrailFindings` drains it; a turn that never ran
 * an output guardrail reads an empty list, and a turn that dies before draining cannot bleed into
 * the next one because the next one opens a fresh scope first.
 */
let lastOutputGuardrailFindings: string[] = [];


/**
 * Open a fresh findings scope for a turn. Called once at the top of the processor handler, BEFORE
 * anything can record a finding, so no path can inherit the previous invocation's.
 */
export function beginTurnGuardrailFindings(): void {
  lastOutputGuardrailFindings = [];
}


/**
 * The output-guardrail findings recorded by THIS turn, draining them as it reads.
 *
 * Draining, not peeking: the name is `take`, the caller stamps them on the turn's analytics, and a
 * value left behind after being consumed is exactly the residue that reaches a turn it does not
 * describe.
 */
export function takeOutputGuardrailFindings(): string[] {
  const findings = lastOutputGuardrailFindings;
  lastOutputGuardrailFindings = [];
  return findings;
}


/**
 * THE OUTPUT GUARDRAIL'S VERDICT ON ONE TEXT, telling a block from a mask (ADR-065). A policy that anonymizes a detail
 * still returns the answer; only a policy whose action is BLOCKED withholds it. Read from this call's own assessment,
 * never from the turn-wide findings list, so concurrent callers cannot see each other's. A guardrail that could not
 * be applied answers blocked, as the turn does.
 */
export async function outputGuardrailVerdict(text: string, guardrailId?: string): Promise<{ blocked: boolean; text: string }> {
  if (!text) return { blocked: false, text };
  const resp = await runGuardrail('OUTPUT', text, guardrailId);
  if (guardrailUnavailable(resp)) return { blocked: true, text: '' };
  if (resp?.action !== 'GUARDRAIL_INTERVENED') return { blocked: false, text };
  const blocked = /"action":"BLOCKED"/.test(JSON.stringify(resp.assessments ?? []));
  const masked = stripGuardrailMaskTokens((resp.outputs ?? []).map((o) => o.text ?? '').join('').trim());
  return { blocked, text: blocked ? '' : masked || text };
}


/**
 * THE INPUT GUARDRAIL'S VERDICT ON ONE VENDOR TEXT (a transcript a step reads): blocked where a policy blocked it or the guardrail could
 * not be applied, and otherwise the text as the guardrail masked it (personal data masked, not dropped). An intervention that leaves no
 * masked text is blocked: the unscreened text is never what comes back from an intervention.
 */
export async function inputGuardrailVerdict(text: string, guardrailId?: string): Promise<{ blocked: boolean; text: string }> {
  if (!text) return { blocked: false, text };
  const resp = await runGuardrail('INPUT', text, guardrailId);
  if (guardrailUnavailable(resp)) return { blocked: true, text: '' };
  if (resp?.action !== 'GUARDRAIL_INTERVENED') return { blocked: false, text };
  const masked = stripGuardrailMaskTokens((resp.outputs ?? []).map((o) => o.text ?? '').join('').trim());
  if (/"action":"BLOCKED"/.test(JSON.stringify(resp.assessments ?? [])) || !masked) return { blocked: true, text: '' };
  return { blocked: false, text: masked };
}

export async function applyOutputGuardrail(text: string, guardrailId?: string): Promise<string> {
  return (await guardOutput(text, guardrailId)).text;
}


/**
 * The output guardrail on one text, saying whether it could be applied at all.
 *
 * `withheld` is true when the guardrail could not run: the text is then the `guardrail-unavailable` line,
 * never the unchecked words, and a caller delivering something other than a reply (the declared document)
 * drops it rather than delivering that line in its place.
 */
export async function guardOutput(text: string, guardrailId?: string): Promise<{ text: string; withheld: boolean }> {
  if (!text) return { text, withheld: false };
  const resp = await runGuardrail('OUTPUT', text, guardrailId);
  if (guardrailUnavailable(resp)) return { text: templateLine('guardrail-unavailable', {}), withheld: true };
  return { text: maskedOrBlocked(text, resp), withheld: false };
}


function maskedOrBlocked(text: string, resp: GuardrailResult): string {
  // ACCUMULATED ACROSS THE TURN, NOT REPLACED PER CALL. A turn can guard more than one piece of
  // output - an extracted document alongside the reply - and each call is a separate guardrail
  // evaluation. Replacing meant the last call silently erased what an earlier one found, so a policy
  // that intervened on the document and not on the reply left no trace at all. Deduped, because the
  // same policy firing on both pieces is one fact about the turn.
  lastOutputGuardrailFindings = [
    ...new Set([...lastOutputGuardrailFindings, ...summarizeGuardrailFindings(resp, 'output')]),
  ];
  if (resp?.action === 'GUARDRAIL_INTERVENED') {
    const masked = (resp.outputs ?? []).map((o) => o.text ?? '').join('').trim();
    // THE MASK IS ITSELF A LEAK when the filter exists to hide an internal marker: Bedrock
    // substitutes `{FILTER_NAME}`, so a masked ACTIVE_TASK/corr marker reaches the human as the
    // literal `{MetadataMarkerFilter}` (live). This is the one point in the system where such a
    // token can be created, so it is where it is removed - before the reply is posted, archived, or
    // scored. PII masks (`{EMAIL}`) are left alone; there the mask is the intended output.
    // AND THE FALLBACK MUST NOT UNDO THE MASK. `masked || text` was safe while the mask token was
    // left in place, because the token itself kept the string non-empty. Stripping it makes an empty
    // result reachable for the first time, and it is reachable in exactly one case: the reply was
    // NOTHING BUT the thing the filter matched. Falling back to `text` there hands back the raw
    // marker the filter exists to hide - a worse outcome than the leak this whole change fixes, since
    // the channel flow reads a `<!--corr:-->` marker back out of posted content.
    //
    // So the fallback strips the markers instead, and a reply that is empty after that gets the
    // block copy, so a block never returns unmasked text.
    const cleaned = stripGuardrailMaskTokens(masked);
    if (cleaned) return cleaned;
    return stripMessageMarkers(text).trim() || GUARDRAIL_BLOCK_FALLBACK;
  }
  return text;
}


/**
 * Apply the configured guardrail to USER INPUT out-of-band, BEFORE the model is
 * called. THIS is what engages the PROMPT_ATTACK (prompt-injection) filter and
 * the input content filters — Bedrock only scores those on input, so
 * {@link applyOutputGuardrail} cannot catch a prompt injection; this closes that
 * gap (docs/IDENTITY-AND-ACCESS-MODEL.md §8). Returns `{ blocked, message }`:
 * on `GUARDRAIL_INTERVENED` the caller must short-circuit and return `message`
 * (the guardrail's blockedInputMessaging) WITHOUT invoking the model. No-op
 * (blocked:false) unless GUARDRAIL_ID/GUARDRAIL_VERSION are set. A guardrail that
 * cannot be applied blocks the turn with the `guardrail-unavailable` line: an input
 * nobody scored never reaches the model.
 */
/**
 * What a blocked turn says when the guardrail supplies no masked output of its own.
 *
 * Exported because a REPLY IS NOT AN ANSWER when it is this, and that distinction has to be
 * assertable. A duel side blocked at input still posts an attributed reply carrying this text, so the
 * duel looks complete - two replies, a scorecard, a countable human pick - while the experiment
 * records a loss against a model that never ran. Tests that check "the side answered" match on this
 * constant rather than re-typing the sentence, so a copy change cannot quietly disarm them.
 */
/** The `input-guardrail-fallback` template's shipped line: what a refusal says when the guardrail gives no message. */
export const GUARDRAIL_BLOCK_FALLBACK = shippedLineText('input-guardrail-fallback');


export async function applyInputGuardrail(
  text: string,
  guardrailId?: string,
  /** The version's `copy`, with the turn's stored templates, which word the fallback. */
  copy?: object | null,
): Promise<{ blocked: boolean; message: string; findings: string[] }> {
  // Profile-selected guardrail (4.6) via the shared fallback chain: a bad SELECTION falls back to the
  // deployment default (never silently unfiltered); a default that cannot be applied withholds the turn.
  if (!text) return { blocked: false, message: '', findings: [] };
  const resp = await runGuardrail('INPUT', text, guardrailId);
  // Could not be scored, so it never reaches the model; the person is told to try again, not to rephrase.
  if (guardrailUnavailable(resp)) return { blocked: true, message: templateLine('guardrail-unavailable', { copy }), findings: [] };
  // The findings are returned whether or not the turn was blocked: a policy that MASKED rather than
  // blocked still intervened, and a compliance record that only saw blocks would miss it.
  const findings = summarizeGuardrailFindings(resp, 'input');
  if (resp?.action === 'GUARDRAIL_INTERVENED') {
    const masked = (resp.outputs ?? []).map((o) => o.text ?? '').join('').trim();
    return { blocked: true, message: masked || templateLine('input-guardrail-fallback', { copy }), findings };
  }
  return { blocked: false, message: '', findings };
}
