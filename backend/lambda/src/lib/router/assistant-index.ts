/**
 * The router's index of the assistants it serves, and the async processor each one's turn goes to.
 *
 * A Lex turn names only the Lex bot it arrived on, so the router reads which assistant, role and alt
 * that bot serves from the assignment records here, cached for a minute so a runtime assistant's
 * assignment converges without a deploy.
 */
import { GetParametersByPathCommand } from '@aws-sdk/client-ssm';
import { defaultProfileRegistry as profiles } from '../../../../lib/profile-registry';
import { turnAssistantProfile, type TurnAssistantProfile } from '../turn-assistant.js';
import { isServingRecord, runtimeSeedFor, type AssignmentRecord } from '../runtime-assistant.js';
import type { AssistantProfile } from '../../../../lib/config/profiles';
import { classificationEnvName } from '../classification-env.js';
import { rememberRuntimeSeed } from '../active-profile.js';
import { SSM_ROOT, STATIC_CLASSIFICATION, ssmClient, getSsmValue } from './router-env.js';

/**
 * THE ASSISTANT SERVED BY A GIVEN AMAZON LEX BOT, from the assignment records.
 *
 * WHY THIS EXISTS: a Lex turn does not say which assistant was addressed, so the only thing that can
 * is the Lex bot the turn arrived on. Each additional role owns one, and its record names it.
 *
 * Returns '' for the classification's primary, which owns the shared Lex bot and needs no lookup, and
 * for any Lex bot no record claims. The caller then uses the classification's own bot, which is every
 * deployment that hosts one assistant per classification.
 *
 * CACHED FOR A MINUTE (`ASSISTANT_INDEX_TTL_MS`), with the rest of the assistant index: a Lex bot's assistant changes
 * only on a deploy, but a runtime assistant (ADR-048) is assigned and retired without one.
 */
const botArnByLexBot = new Map<string, string>();

/**
 * Which assistant a given bot answers as, from the same records. Read for the welcome and for the turn's
 * assistant profile (`turnAssistantProfile`), which every per-assistant setting of the turn comes from.
 */
export const assistantByBotArn = new Map<string, string>();

/**
 * Which ROLE a given bot holds, from the same records.
 *
 * The assignment record carries `role` in its value as well as in its parameter path, so this costs
 * nothing beyond a second `set` in the loop that already parses it. Read by the welcome, to pick the
 * per-role template a conversation TYPE declares (the role the room was opened for says what
 * happened, the primary says it has arrived), and by the turn's attribution.
 */
export const roleByBotArn = new Map<string, string>();

/**
 * The bots whose record is an `alt` occupancy (a duel's challenger). Its assistant is
 * `alt-{role}-{classification}` with a profile of its own (ADR-050), which `turnAssistantProfile` names from the
 * record's role. Read from the record's occupancy and not its assistant name, because that name is written when an
 * experiment arms; whether an alt bot may take a turn is decided by the battle sanction and the vend, which
 * serves the alt only while an experiment holds it. Its record also names its own Amazon Lex bot, so a
 * reply a person targets at the alt arrives here on that Lex bot and resolves to the alt like any addressed
 * assistant (`resolveBotArnForLexBot`).
 */
export const altBotArns = new Set<string>();

/** The seed of each runtime assistant's bot, built from its own record (`runtimeSeedFor`, ADR-048). */
export const runtimeSeedByBotArn = new Map<string, AssistantProfile>();

/** When the assistant index was last read completely; 0 before the first read. */
let assistantIndexLoadedAt = 0;

/**
 * How long a complete read of the records serves. A runtime assistant is assigned or retired without a
 * deploy, so a container-lifetime cache would admit a retired assistant until the container recycled.
 */
const ASSISTANT_INDEX_TTL_MS = 60_000;

export async function resolveBotArnForLexBot(lexBotId: string | undefined): Promise<string> {
  if (!lexBotId || !STATIC_CLASSIFICATION) return '';
  if (!(await loadAssistantIndex())) return '';
  return botArnByLexBot.get(lexBotId) || '';
}

/**
 * Loads the assistant index above from the assignment records, once per container. True when it is loaded.
 *
 * Called for a Lex turn (to find the addressed bot) and for EVERY turn before the assistant profile is
 * resolved, because a turn the channel flow hands over carries no Lex bot id: it names its bot in
 * `AE.bot.arn`, and the assistant of that bot is still read from this index.
 */
export async function loadAssistantIndex(): Promise<boolean> {
  if (!STATIC_CLASSIFICATION) return false;
  if (assistantIndexLoadedAt && Date.now() - assistantIndexLoadedAt < ASSISTANT_INDEX_TTL_MS) return true;
  try {
    // PAGED, because the service default page size is TEN and a classification's assignments are not
    // bounded: each role contributes a live and an alt record, so a classification declaring four
    // roles silently truncates this index. A Lex bot that falls off the end resolves to no assistant, and
    // the turn answers as the classification's primary - with the primary's profile, bearer and
    // attribution - which is the exact failure this index was added to prevent, reappearing only at
    // scale and with no symptom.
    const params: Array<{ Value?: string }> = [];
    let token: string | undefined;
    do {
      const res = await ssmClient.send(new GetParametersByPathCommand({
        Path: `${SSM_ROOT}/assistant-assignments/${STATIC_CLASSIFICATION}`,
        Recursive: true,
        MaxResults: 10,
        NextToken: token,
      }));
      params.push(...(res.Parameters || []));
      token = res.NextToken;
    } while (token);
    // REBUILT WHOLE, then swapped in, so a retired assistant leaves the index and a failed read keeps the
    // last complete one rather than a half-built one.
    const next = {
      lex: new Map<string, string>(), assistant: new Map<string, string>(), role: new Map<string, string>(),
      alt: new Set<string>(), runtime: new Map<string, AssistantProfile>(),
    };
    for (const p of params) {
      const parsed = JSON.parse(p.Value || '{}') as AssignmentRecord;
      // A retiring or provisioning runtime assistant reads as absent (ADR-048).
      if (!isServingRecord(parsed)) continue;
      if (parsed.lexBotId && parsed.botArn) next.lex.set(parsed.lexBotId, parsed.botArn);
      if (parsed.botArn && parsed.occupancy === 'alt') next.alt.add(parsed.botArn);
      // AND WHICH ASSISTANT IT IS, so the welcome can come from that assistant's own profile.
      // The welcome is an intent and therefore the assistant's, not the room's.
      if (parsed.botArn && parsed.assistant) next.assistant.set(parsed.botArn, parsed.assistant);
      if (parsed.botArn && parsed.role) next.role.set(parsed.botArn, parsed.role);
      const seed = parsed.botArn && parsed.source === 'runtime' ? runtimeSeedFor(parsed, profiles) : undefined;
      if (seed && parsed.botArn) next.runtime.set(parsed.botArn, seed);
    }
    const swap = <K, V>(into: Map<K, V>, from: Map<K, V>) => { into.clear(); for (const [k, v] of from) into.set(k, v); };
    swap(botArnByLexBot, next.lex);
    swap(assistantByBotArn, next.assistant);
    swap(roleByBotArn, next.role);
    swap(runtimeSeedByBotArn, next.runtime);
    altBotArns.clear();
    for (const b of next.alt) altBotArns.add(b);
    assistantIndexLoadedAt = Date.now();
  } catch (err) {
    // The caller decides from `false`: a classification that has one assistant answers (its primary
    // IS that assistant), and one that has several declines, because the addressed assistant is
    // unknown (`turnAssistantProfile`).
    console.warn('[Router] could not index the assignment records by Lex bot; the addressed assistant '
      + 'cannot be resolved from them this turn',
      { err: err instanceof Error ? err.message : String(err) });
    // A RE-READ THAT FAILS KEEPS THE LAST COMPLETE INDEX: a throttled read is not a classification that
    // lost its assistants, and declining every multi-assistant turn for it would be.
    return assistantIndexLoadedAt > 0;
  }
  return true;
}

/**
 * THE ASSISTANT OF A BOT: which assistant's profile everything it says comes from. One resolution for a
 * turn and for a notice, so the two cannot describe different assistants (`turnAssistantProfile`).
 */
export async function assistantOfBot(botArn: string, classification: string, classificationBotArn: string): Promise<TurnAssistantProfile> {
  const assistantIndexLoaded = await loadAssistantIndex();
  const runtimeSeed = runtimeSeedByBotArn.get(botArn);
  const assistant = turnAssistantProfile({
    classification,
    assistantIndexLoaded,
    assignedAssistant: assistantByBotArn.get(botArn),
    runtimeSeed,
    isAltAssistant: altBotArns.has(botArn),
    altRole: roleByBotArn.get(botArn),
    primaryBot: botArn === classificationBotArn,
    registry: profiles,
  });
  // A runtime assistant's versions resolve under its own name, from the seed its own record produced.
  if (assistant.decision === 'answer' && runtimeSeed && assistant.profile === runtimeSeed) rememberRuntimeSeed(runtimeSeed);
  return assistant;
}

/**
 * The classification's OWN processor from the environment (`classificationEnvName(c,
 * 'ASYNC_PROCESSOR_ARN')`, the one naming rule the stack sets it by), or empty. Never another classification's processor (ADR-046): a value this
 * deployment does not declare has no processor, and the caller's empty-ARN path declines the turn.
 * Read per call, so a test or a classification added in `config/profiles.ts` needs no edit here.
 */
function envAsyncProcessorArn(classification: string): string {
  const declared = profiles.resolveClassification(classification);
  if (!declared) return '';
  return (process.env[classificationEnvName(declared, 'ASYNC_PROCESSOR_ARN')] || '').trim();
}

// Resolved classification → processor ARN (only SSM hits are cached, so once a classification
// resolves to its per-classification processor it stays cached for the life of the warm
// container; a classification without a published SSM param re-checks SSM each turn and
// thus picks up its AgentEchelonAssistants-* processor the moment that stack is
// deployed — no router redeploy).
const processorArnCache = new Map<string, string>();

/**
 * Resolve the classification's async-processor ARN, preferring the per-classification stack's
 * SSM-published value (/agent-echelon/assistant/{classification}/processor-arn) and then the same
 * classification's `{CLASSIFICATION}_ASYNC_PROCESSOR_ARN` env var. Both name that classification's own
 * processor. A value this deployment does not declare resolves to empty without a read, and the
 * caller declines the turn: no classification's turn runs on another classification's processor.
 */
export async function resolveAsyncProcessorArn(classification: string): Promise<string> {
  if (!profiles.resolveClassification(classification)) {
    console.warn('[Router][SecurityEvent] no processor for an undeclared classification; the turn is declined', { classification });
    return '';
  }
  const cached = processorArnCache.get(classification);
  if (cached) return cached;

  const fromSsm = await getSsmValue(`${SSM_ROOT}/assistant/${classification}/processor-arn`);
  if (fromSsm) {
    processorArnCache.set(classification, fromSsm);
    return fromSsm;
  }
  return envAsyncProcessorArn(classification);
}
