/**
 * A DRAFT ANSWERS THE GOLDEN SET BEFORE IT IS ACTIVATED (ADR-065 Option A, SPEC-EVALUATION FR17).
 *
 * One run answers every live entry of one assistant's set k times with the draft and k times with the active version,
 * posting nothing, and records each attempt. The gate's rule is `lib/promotion-gate.ts`: a regression entry the draft
 * fails on any attempt (an error, an empty answer, a guardrail intervention, a rule the platform checks without a judge)
 * refuses Activate; the judged paired difference informs and never refuses.
 *
 * ── ONE CLASSIFICATION PER FUNCTION, ON ITS OWN ROLE (tenet D12) ──────────────────────────────────────────────────
 *
 * The run executes on its classification's GoldenRun function (`classification-archive-functions.ts`), pinned by
 * `GOLDEN_RUN_CLASSIFICATION`, whose role invokes only that classification's models and guardrails, reads only the
 * assistants' version bodies, and holds no Amazon Chime SDK permission, no vend invoke and no routing table. A function
 * refuses a run of any other classification, so a payload cannot widen what it reaches. Entries are read as the
 * classification's reader role and attempts written as the write role, stamped with the function's own classification.
 *
 * ── WHAT IT IS GIVEN, AND WHAT IT IS NOT ───────────────────────────────────────────────────────────────────────────
 *
 * The archive's VPC has no route to SSM, so the starter (`manage-profiles`, outside it) sends both versions' stored
 * definitions; their offloaded bodies are read here from S3 through the gateway endpoint. Each attempt is composed by
 * the composer a live turn uses (`lib/answer-prompt.ts`), under `goldenRunContext`: the entry's recorded reply
 * preferences and preceding turns, and nothing about a person. No live tools: a text entry whose answer used a tool is
 * recorded as not exercised. No catalog context sources: they are read for a person, and a run has none.
 *
 * ── A MULTI-STEP ENTRY IS WALKED (ADR-066 decision 7) ──────────────────────────────────────────────────────────────
 *
 * An entry that carries its source task's exchange (`walk_exchange`, migration 096), of an intent the draft delivers as
 * `TASK_MULTI_STEP`, is walked through each side's machine in memory (`lib/golden-walk.ts`): tools answer from the
 * entry's recorded results (`replayExecutor`), a step awaiting the requester is answered by the utility model from the
 * entry's own turns, and no task row is written. The run's role holds no Amazon Chime SDK action and no DynamoDB, so a
 * walk cannot act for anybody whatever its model asks for.
 */

import { runStepsNotWalked, type IntentWorkflow } from '../lib/intent-workflow.js';
import { machinesForVersion, type VersionMachinesSource } from '../lib/version-machines.js';
import { randomUUID } from 'crypto';
import { withReaderRole, withWriterRole } from './classification-boundary.js';
import { judgeRelevance, askJudge } from './evaluation-runner.js';
import { judgeAgainstReference, REFERENCE_VERDICTS, type ReferenceVerdict } from '../lib/reference-judge.js';
import { gateResult, type GateEntry, type GateResult, type GateWalkNote } from '../lib/promotion-gate.js';
import { composeAnswerPrompt, goldenRunContext } from '../lib/answer-prompt.js';
import { runMessages, judgeTranscript, storedWalkExchange, type WalkExchange } from '../lib/golden-entry.js';
import {
  walkTask, replayExecutor, personPrompt, personAnswerOf,
  type WalkDeps, type WalkOutcome, type WalkToolExecutor,
} from '../lib/golden-walk.js';
import { withConfirmBrief, type TaskStateMachine } from '../lib/task-state-machines.js';
import { routedModel } from '../lib/resolve-model-plan.js';
import { intentDefFor, answerShapeIssues } from '../lib/intent-answer.js';
import { parseIntentPack, toolsForIntent, type IntentPack } from '../lib/intent-pack.js';
import { resolveFromDefinition, rememberRuntimeSeed } from '../lib/active-profile.js';
import { versionRouteStrategy } from '../lib/model-resolver.js';
import type { ProfileModels } from '../lib/active-profile.js';
import { hydrateBodies } from '../lib/profile-bodies.js';
import { invokeBedrockWithFallback } from '../lib/bedrock-resilience.js';
import { outputGuardrailVerdict } from '../lib/async-processor-core.js';
import { resolveModelForIntent } from '../lib/model-resolver.js';
import { getModelCatalog, UTILITY_MODEL_ID, type Classification } from '../../../lib/config/model-strategy';
import { defaultProfileRegistry } from '../../../lib/profile-registry';
import type { ProfileDefinition } from '../lib/active-profile.js';
import type { AssistantProfile } from '../../../lib/config/profiles';
import { guardrailDetector, type PiiDetector } from '../lib/pii-detector.js';
import { GOLDEN_SET_CAPACITY, goldenImageKey, goldenImagePrefix, textsOf, withTexts, type UploadedEntry } from '../lib/golden-upload.js';
import { S3Client } from '@aws-sdk/client-s3';
import { fetchAttachmentBytes } from '../lib/attachment-bytes.js';
import type { BedrockImageInput, ConverseImageFormat } from '../lib/async-processor-core.js';
import type { IntentCoverage } from '../lib/golden-gate.js';
import { generationPrompt, requestsFromAnswer, GENERATE_MAX_INTENTS, type GenerationIntent } from '../lib/golden-generate.js';
import { BedrockRuntimeClient, InvokeModelCommand, ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { mapLimited } from '../lib/map-limited.js';

/** Attempts per entry per side (ADR-065 decision 2). */
export const GOLDEN_RUN_K = 3;
/** Entries answered at once; each is 2k model calls and 2k judge calls. */
const ENTRY_CONCURRENCY = 3;
/**
 * How long a run may say it is running. The function stops at 15 minutes and cannot record that it did, so a run still
 * `running` past this ended without finishing, and is read as failed: a run that will never complete must not hold
 * Activate shut.
 */
export const RUN_DEADLINE_MS = 16 * 60 * 1000;
/** The error an overdue run reads with. */
export const RUN_DEADLINE_ERROR = 'deadline';
/** The answer budget, the same for both sides so the comparison is of versions, not budgets. */
const RUN_MAX_TOKENS = 2048;

const ownClassification = (): string => (process.env.GOLDEN_RUN_CLASSIFICATION || '').trim();

/** Refuse a run this function may not execute: a different classification, or none at all. */
export function assertOwnClassification(classification: string | null | undefined): string {
  const own = ownClassification();
  if (!own) throw new Error('[golden-run] this function serves no classification (GOLDEN_RUN_CLASSIFICATION is unset)');
  if (classification !== own) {
    throw new Error(`[golden-run] this function runs ${own} runs only; the run is for ${classification || 'no classification'}`);
  }
  return own;
}

export interface GoldenRunSide {
  configId: string;
  /** The version's stored definition as SSM holds it: bodies by pointer, hydrated here. */
  definition: ProfileDefinition;
}

export interface StartGoldenRun {
  op: 'start';
  runId: string;
  classification: string;
  assistant: string;
  startedBy: string;
  k?: number;
  draft: GoldenRunSide;
  active: GoldenRunSide;
  /** A runtime assistant's seed, which the function cannot read from the directory (no SSM route). */
  seed?: AssistantProfile;
  /** The persona a version without one answers with, resolved by the starter as a live turn resolves it. */
  fallbackPersona: string;
  /**
   * The deployment's intent pack as stored, for a version carrying none of its own: the function has no SSM route, and
   * its compiled default is not this deployment's taxonomy. Absent means the deployment has none, so the default is right.
   */
  deploymentPackRaw?: string;
}

export interface GoldenGateQuery {
  op: 'gate';
  classification: string;
  assistant: string;
  configId: string;
  /** The intents of the draft's pack, which coverage is reported against (ADR-065 decision 6). */
  intents?: string[];
}

export type { IntentCoverage };

/** What the gate at Activate reads, and what the console shows beside Validate. */
export interface GoldenGate {
  /** Live regression entries in this assistant's set; with none, no run is required. */
  regressionEntries: number;
  /** Live entries of either purpose. */
  entries: number;
  /** Live entries a run answers: those that used no tool, and those that carry an exchange to walk (ADR-066 decision 7). */
  answeredEntries?: number;
  /** Live regression entries the latest run has no attempt for: nominated after it, so it never answered them. */
  uncoveredRegression: number;
  run: GoldenRunRecord | null;
  /** Per intent of the draft's pack, in the pack's order; absent when the read named no intents. */
  coverage?: IntentCoverage[];
  /** Live entries whose intent the draft's pack does not declare, by intent: counted, not checked against a minimum. */
  outsidePack?: Array<{ intent: string; entries: number }>;
}

export interface GoldenRunRecord {
  runId: string;
  draftConfigId: string;
  k: number;
  entriesTotal: number;
  entriesDone: number;
  status: 'running' | 'complete' | 'failed';
  result: GateResult | null;
  error: string | null;
  startedBy: string;
  startedAt: string;
  completedAt: string | null;
}

interface EntryRow {
  id: string;
  purpose: 'regression' | 'capability';
  intent: string | null;
  request_text: string;
  reference_text: string | null;
  used_tools: string[] | null;
  reply_preferences: Record<string, string> | null;
  preceding_turns: unknown;
  /** The source task's de-identified exchange (migration 096); absent on a text entry. */
  walk_exchange?: unknown;
  /** The image staged for the assistant that the request is sent with (migration 107), or null. */
  image_key?: string | null;
}

/** One side, resolved as a turn would serve it. */
interface ServedSide {
  persona: string;
  addendum?: string;
  pack: IntentPack;
  guardrailId?: string;
  models: ProfileModels | undefined;
  modelKey: string;
  /** The version's tool allowlist, which a walk's step narrows (`toolsForIntent`, `toolsForStep`). */
  tools?: string[];
  /** The machines the side's tasks run (`sideMachines`). */
  machines: Record<string, TaskStateMachine>;
  /** The version's intent workflows, whose run-level steps a walk reports as not exercised (ADR-067). */
  intentWorkflows?: Record<string, IntentWorkflow>;
}

/**
 * THE MACHINES A SIDE'S TASKS RUN: the version's own (`intentPack.machines`) merged over the platform's, with the version's
 * confirmation setting applied, as a turn resolves them.
 */
export function sideMachines(version: VersionMachinesSource, confirmBrief?: Parameters<typeof withConfirmBrief>[1]): Record<string, TaskStateMachine> {
  // The resolver every turn uses (`machinesForVersion`): the version's own machines over the deployment's, the
  // platform's fixed last, so a walk runs exactly what the side would serve.
  return withConfirmBrief(machinesForVersion(version), confirmBrief);
}

async function serve(side: GoldenRunSide, assistant: string, fallbackPersona: string, deploymentPack: IntentPack): Promise<ServedSide> {
  const resolved = resolveFromDefinition(await hydrateBodies(side.definition), assistant);
  // A version without a pack of its own answers against the deployment's taxonomy, as a turn does.
  const pack = resolved.intentPack ?? deploymentPack;
  return {
    persona: resolved.persona?.trim() || fallbackPersona,
    addendum: resolved.systemPromptAddendum,
    pack,
    guardrailId: resolved.guardrailId,
    models: resolved.models,
    modelKey: resolved.profile.modelKey,
    tools: resolved.tools,
    machines: sideMachines({ configId: side.configId, intentPack: resolved.intentPack }, resolved.confirmBrief),
    ...(resolved.intentWorkflows ? { intentWorkflows: resolved.intentWorkflows as Record<string, IntentWorkflow> } : {}),
  };
}

/** Whether an entry is walked on a side: it carries an exchange, and the side delivers its intent as a multi-step task. */
export function walkableOn(side: Pick<ServedSide, 'pack' | 'machines'>, entry: Pick<EntryRow, 'intent' | 'walk_exchange'>): WalkExchange | null {
  const exchange = storedWalkExchange(entry.walk_exchange);
  const intent = entry.intent || '';
  if (!exchange || intentDefFor(intent, side.pack)?.delivery !== 'TASK_MULTI_STEP') return null;
  return exchange;
}

/** The model the side serves this entry's intent on, by the rule a turn's route uses. */
function modelFor(side: ServedSide, intent: string, classification: string) {
  const { catalog, strategy, models } = routeDepsOf(side, classification);
  return resolveModelForIntent(intent || undefined, classification as Classification, catalog, strategy, models);
}

/** The catalog, strategy and selection a side's routes resolve against, the same for a text attempt and a walk's step. */
function routeDepsOf(side: ServedSide, classification: string) {
  const catalog = getModelCatalog(process.env.AWS_REGION || 'us-east-1', process.env.AWS_ACCOUNT_ID || '');
  const selection = defaultProfileRegistry.modelsOf(classification);
  const models = selection && (catalog as Record<string, unknown>)[side.modelKey] && selection.selected.includes(side.modelKey)
    ? { ...selection, default: side.modelKey }
    : selection;
  const strategy = versionRouteStrategy(side.models, side.modelKey);
  return { catalog, strategy, models };
}

/**
 * The model a walk's step runs on, by the processor's rule (`routedModel`, ADR-064 decision B): the step's override where
 * the version's route declares one, the task intent's route for a delivering step, else the intent's route.
 */
function stepModelFor(side: ServedSide, intent: string, classification: string, step: string, produces: TaskStateMachine['states'][string]['produces']) {
  const deps = routeDepsOf(side, classification);
  return routedModel(
    { classification: classification as Classification, intent: intent || undefined, task: { intent, step, produces } },
    { ...deps, routes: side.models?.byIntent },
  );
}

/** How a walk ended, as an attempt records it (`golden_run_attempts.walk`). */
export type AttemptWalk = GateWalkNote & { endState: string; path: string[] };

export interface AttemptRecord {
  /** Against the entry's reference, on an entry that has one, on the first attempt of each side (`lib/reference-judge.ts`). */
  referenceVerdict?: ReferenceVerdict | null;
  ok: boolean;
  empty: boolean;
  blocked: boolean;
  breaches: string[];
  score: number | null;
  model: string | null;
  answer: string | null;
  error: string | null;
  /** How the walk ended, on an attempt that walked a multi-step entry. */
  walk?: AttemptWalk;
}

const IMAGE_FORMATS: Readonly<Record<string, ConverseImageFormat>> = { png: 'png', jpg: 'jpeg', jpeg: 'jpeg', gif: 'gif', webp: 'webp' };
let imageReader: S3Client | undefined;

/**
 * THE IMAGE AN ENTRY IS SENT WITH, read as the person's attachment would be: only a key under this classification's and this
 * assistant's staged images (`goldenImagePrefix`), which is all this function's grant reaches, from the profile bucket the
 * upload was handed over in. An entry with no image is sent as text. An image that cannot be read throws, so the attempt is
 * recorded as an error and never answered as text.
 */
export async function entryImage(
  entry: Pick<EntryRow, 'image_key'>, classification: string, assistant: string,
  read: (bucket: string, key: string) => Promise<Uint8Array> = (bucket, key) => fetchAttachmentBytes(imageReader ??= new S3Client({}), bucket, key),
): Promise<BedrockImageInput | undefined> {
  const key = entry.image_key;
  if (!key) return undefined;
  const prefix = goldenImagePrefix(classification, assistant);
  const file = key.startsWith(prefix) ? key.slice(prefix.length) : '';
  if (!file || goldenImageKey(classification, assistant, file) !== key) throw new Error('the entry names an image outside the staged images of its assistant');
  const format = IMAGE_FORMATS[(file.split('.').pop() ?? '').toLowerCase()];
  const bucket = process.env.GOLDEN_UPLOAD_BUCKET || '';
  if (!format || !bucket) throw new Error('the image of the entry cannot be read here');
  return { format, bytes: await read(bucket, key) };
}

/** Answer one entry once, as one side, and judge it. Never throws: a failure is the attempt's record. */
async function attempt(side: ServedSide, entry: EntryRow, classification: string, assistant: string): Promise<AttemptRecord> {
  const intent = entry.intent || '';
  const messages = runMessages(entry.preceding_turns, entry.request_text);
  const { systemPrompt, cacheablePrefixLength } = composeAnswerPrompt({
    persona: side.persona,
    addendum: side.addendum,
    hostSections: [],
    intent,
    pack: side.pack,
    transcript: messages,
    context: goldenRunContext(entry.reply_preferences),
  });
  let model: string | null = null;
  try {
    const imageInput = await entryImage(entry, classification, assistant);
    const route = modelFor(side, intent, classification);
    model = route.primaryModelKey;
    const res = await invokeBedrockWithFallback(
      systemPrompt,
      messages,
      { model: route.primaryModelId, maxTokens: RUN_MAX_TOKENS, userType: classification, guardrailId: side.guardrailId },
      route.fallbackModelId,
      { cacheableSystemPrefixLength: cacheablePrefixLength, enableCompanyContextTool: false, enableEditTools: false, ...(imageInput ? { imageInput } : {}) },
    );
    model = res.modelUsed || model;
    if (res.inputGuardBlocked) {
      return { ok: true, empty: false, blocked: true, breaches: [], score: null, model, answer: res.response, error: null };
    }
    const raw = (res.response || '').trim();
    // A BLOCK, NOT A MASK. A policy that anonymizes a detail echoed from the request still returns the answer, and that
    // is not a failure; only a policy whose action is BLOCKED is. Read from this call's own assessment.
    const verdict = await outputGuardrailVerdict(raw, side.guardrailId);
    const guarded = verdict.text;
    const intervened = verdict.blocked;
    const breaches = answerShapeIssues(intentDefFor(intent, side.pack)?.answer, guarded).map((i) => `answer-shape.${i.kind}`);
    let score: number | null = null;
    if (guarded && !intervened) {
      const judged = await judgeRelevance({
        agentType: assistant,
        conversationClassification: classification,
        taskContext: '',
        conversationContext: judgeTranscript(entry.preceding_turns),
        userMessage: entry.request_text,
        agentResponse: guarded,
      }).catch(() => null);
      score = judged ? judged.relevanceScore : null;
    }
    return { ok: true, empty: !intervened && !guarded, blocked: intervened, breaches, score, model, answer: guarded, error: null };
  } catch (err) {
    return { ok: false, empty: true, blocked: false, breaches: [], score: null, model, answer: null, error: String((err as Error)?.message ?? err).slice(0, 500) };
  }
}

// ── THE WALK OF A MULTI-STEP ENTRY (ADR-066 decision 7) ──────────────────────────────────────────────────────────────

/** How long after a run starts its walks stop, leaving the function time to record how they ended. */
export const WALK_DEADLINE_MS = 14 * 60 * 1000;

/** What a walk is given besides the entry: the model call, the simulated person and the tools, each injectable. */
export interface WalkEnvironment {
  converse: WalkDeps['converse'];
  person: WalkDeps['person'];
  /** The executor for one attempt. A golden run's is always the replay of the entry's recorded results. */
  toolsFor(exchange: WalkExchange): WalkToolExecutor;
}

/** One Converse call on the step's model, with its fallback on an error, and no tool ever executed here. */
async function bedrockConverse(req: Parameters<WalkDeps['converse']>[0]): Promise<Awaited<ReturnType<WalkDeps['converse']>>> {
  const call = (modelId: string) => withThrottleRetry(() => (walkClient ??= new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-1' }))
    .send(new ConverseCommand({
      modelId,
      system: [{ text: req.system }],
      messages: req.messages as never,
      toolConfig: { tools: req.tools as never },
      inferenceConfig: { maxTokens: RUN_MAX_TOKENS },
    })));
  let modelUsed = req.model.primaryModelKey;
  let res;
  try {
    res = await call(req.model.primaryModelId);
  } catch (err) {
    if (!req.model.fallbackModelId) throw err;
    res = await call(req.model.fallbackModelId);
    modelUsed = req.model.fallbackModelId;
  }
  const blocks = res.output?.message?.content ?? [];
  return {
    text: blocks.map((b) => b.text ?? '').join('').trim(),
    toolUses: blocks.flatMap((b) => (b.toolUse?.name
      ? [{ toolUseId: b.toolUse.toolUseId ?? '', name: b.toolUse.name, input: (b.toolUse.input ?? {}) as Record<string, unknown> }]
      : [])),
    modelUsed,
  };
}
let walkClient: BedrockRuntimeClient | undefined;

/** The simulated person: the utility model reading the entry's own turns as data, answering strictly as JSON. */
async function utilityPerson(req: Parameters<WalkDeps['person']>[0]): Promise<string | null> {
  const { system, user } = personPrompt(req);
  const res = await withThrottleRetry(() => (generatorClient ??= new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-1' }))
    .send(new InvokeModelCommand({
      modelId: UTILITY_MODEL_ID,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 600,
        temperature: 0,
        system,
        messages: [{ role: 'user', content: user }],
      }),
    })));
  const body = JSON.parse(new TextDecoder().decode(res.body));
  return personAnswerOf(String(body.content?.[0]?.text ?? ''));
}

/** The environment a golden run walks in: Bedrock for the side's model and the person, the replay for every tool. */
export const GOLDEN_WALK_ENVIRONMENT: WalkEnvironment = {
  converse: bedrockConverse,
  person: utilityPerson,
  toolsFor: (exchange) => replayExecutor(exchange),
};

/** A walk's outcome as an attempt's record, judged where it delivered an answer. */
export async function walkAttempt(
  side: ServedSide,
  reference: Record<string, TaskStateMachine>,
  entry: EntryRow,
  exchange: WalkExchange,
  classification: string,
  assistant: string,
  deadlineAt: number,
  env: WalkEnvironment = GOLDEN_WALK_ENVIRONMENT,
): Promise<AttemptRecord> {
  const intent = entry.intent || '';
  const request = (exchange.turns.find((t) => t.kind === 'person') as { text: string } | undefined)?.text ?? entry.request_text;
  const { systemPrompt } = composeAnswerPrompt({
    persona: side.persona,
    addendum: side.addendum,
    hostSections: [],
    intent,
    pack: side.pack,
    transcript: [{ content: request }],
    context: goldenRunContext(entry.reply_preferences),
  });
  let outcome: WalkOutcome;
  try {
    outcome = await walkTask({
      taskType: intent,
      machines: side.machines,
      reference,
      request,
      exchange,
      versionTools: toolsForIntent(intent, side.tools, side.pack),
      systemPrefix: systemPrompt,
      modelFor: (step, def) => stepModelFor(side, intent, classification, step, def?.produces),
      deadlineAt,
    }, { converse: env.converse, person: env.person, tools: env.toolsFor(exchange) });
  } catch (err) {
    outcome = { outcome: 'failed', reason: 'error', endState: '', path: [], answer: null, model: null, error: String((err as Error)?.message ?? err) };
  }
  // THE RUN AROUND THE TASK IS NOT WALKED (ADR-067): its other steps are named, so a pass says what it did not cover.
  const declaredRun = side.intentWorkflows?.[intent];
  const runSteps = declaredRun ? runStepsNotWalked(declaredRun, intent) : [];
  const walk: AttemptWalk = {
    outcome: outcome.outcome,
    ...(runSteps.length ? { runSteps } : {}),
    ...(outcome.outcome !== 'passed' ? { reason: outcome.reason } : {}),
    ...(outcome.outcome !== 'passed' && outcome.step ? { step: outcome.step } : {}),
    ...(outcome.outcome !== 'passed' && outcome.tool ? { tool: outcome.tool } : {}),
    endState: outcome.endState,
    path: outcome.path,
  };
  const none = { breaches: [] as string[], score: null, answer: null, error: null };
  if (outcome.outcome === 'not-exercised') return { ok: true, empty: false, blocked: false, ...none, model: null, walk };
  if (outcome.outcome === 'failed') {
    if (outcome.reason === 'error') return { ok: false, empty: true, blocked: false, ...none, model: outcome.model, error: (outcome.error ?? 'error').slice(0, 500), walk };
    if (outcome.reason === 'empty') return { ok: true, empty: true, blocked: false, ...none, model: outcome.model, walk };
    return { ok: true, empty: false, blocked: false, ...none, breaches: [`walk.${outcome.reason}`], model: outcome.model, answer: outcome.answer, walk };
  }
  // A DELIVERED ANSWER is held to what a text answer is: the guardrail's block, the intent's answer shape, the judge.
  const verdict = await outputGuardrailVerdict(outcome.answer, side.guardrailId);
  const breaches = answerShapeIssues(intentDefFor(intent, side.pack)?.answer, verdict.text).map((i) => `answer-shape.${i.kind}`);
  let score: number | null = null;
  if (verdict.text && !verdict.blocked) {
    const judged = await judgeRelevance({
      agentType: assistant,
      conversationClassification: classification,
      taskContext: '',
      conversationContext: judgeTranscript(entry.preceding_turns),
      userMessage: request,
      agentResponse: verdict.text,
    }).catch(() => null);
    score = judged ? judged.relevanceScore : null;
  }
  return {
    ok: true, empty: !verdict.blocked && !verdict.text, blocked: verdict.blocked, breaches, score,
    model: outcome.model, answer: verdict.text, error: null, walk,
  };
}

/** The live entries of one assistant's set, read as the classification's own reader. */
async function liveEntries(classification: string, assistant: string): Promise<EntryRow[]> {
  const res = await withReaderRole(classification, (client) => client.query<EntryRow>(
    `SELECT id, purpose, intent, request_text, reference_text, used_tools, reply_preferences, preceding_turns, walk_exchange, image_key
       FROM golden_set_entries
      WHERE retired_at IS NULL AND classification = $1 AND assistant = $2
      ORDER BY nominated_at`,
    [classification, assistant],
  ));
  return res.rows;
}

/**
 * Run a draft against its assistant's set and record every attempt. The run row is opened first, under the id the
 * starter minted and returned, so the console reads "running" from the moment the person started it.
 */
export async function executeGoldenRun(input: StartGoldenRun, walkEnv: WalkEnvironment = GOLDEN_WALK_ENVIRONMENT): Promise<GoldenRunRecord> {
  const classification = assertOwnClassification(input.classification);
  const k = Math.max(1, Math.min(10, Math.floor(input.k ?? GOLDEN_RUN_K)));
  if (input.seed) rememberRuntimeSeed(input.seed);
  // The row first, so anything that fails after it is recorded on the run the console reads.
  await withWriterRole((client) => client.query(
    `INSERT INTO golden_runs (id, classification, assistant, draft_config_id, active_config_id, k, status, started_by)
     VALUES ($1, $2, $3, $4, $5, $6, 'running', $7)`,
    [input.runId, classification, input.assistant, input.draft.configId, input.active.configId, k, input.startedBy],
  ));
  try {
    const entries = await liveEntries(classification, input.assistant);
    await withWriterRole((client) => client.query(
      `UPDATE golden_runs SET entries_total = $2 WHERE id = $1`, [input.runId, entries.length],
    ));
    const deploymentPack = parseIntentPack(input.deploymentPackRaw);
    const draft = await serve(input.draft, input.assistant, input.fallbackPersona, deploymentPack);
    const active = await serve(input.active, input.assistant, input.fallbackPersona, deploymentPack);
    // Walks stop at the run's own deadline, leaving the function time to record how they ended.
    const walkDeadline = Date.now() + WALK_DEADLINE_MS;
    await mapLimited(entries, ENTRY_CONCURRENCY, async (entry) => {
      // A MULTI-STEP ENTRY WITH ITS EXCHANGE IS WALKED on both sides, each through its own machines and held to the
      // active version's required tools (ADR-066 decision 7).
      const exchange = walkableOn(draft, entry);
      // AN ENTRY THE RUN CANNOT EXERCISE IS RECORDED, NOT ANSWERED: the gate sets its attempts aside, so answering it
      // would spend model calls and run time on nothing.
      const setAside = !exchange && entry.used_tools?.length ? 'tools' : null;
      // ONE ENTRY'S 2k ATTEMPTS AT ONCE. They are independent, and answering them one after another made a run's length
      // grow past the function's 15 minutes at a modest set size.
      const jobs = (['draft', 'active'] as const).flatMap((sideName) => Array.from({ length: k }, (_, n) => ({ sideName, i: n + 1 })));
      await Promise.all(jobs.map(async ({ sideName, i }) => {
          const side = sideName === 'draft' ? draft : active;
          const a: AttemptRecord = setAside
            ? { ok: true, empty: false, blocked: false, breaches: [], score: null, model: null, answer: null, error: null }
            : exchange
              ? await walkAttempt(side, active.machines, entry, exchange, classification, input.assistant, walkDeadline, walkEnv)
              : await attempt(side, entry, classification, input.assistant);
          const notExercised = setAside ?? (a.walk?.outcome === 'not-exercised' ? a.walk.reason ?? 'step' : null);
          // AGAINST THE REFERENCE, once per side: the first attempt's answer, where the entry carries one (FR31).
          if (i === 1 && !notExercised && entry.reference_text && a.answer && !a.blocked) {
            a.referenceVerdict = await judgeAgainstReference({
              transcript: judgeTranscript(entry.preceding_turns), request: entry.request_text, attempt: a.answer, reference: entry.reference_text,
            }, askJudge);
          }
          await withWriterRole((client) => client.query(
            `INSERT INTO golden_run_attempts
               (run_id, classification, entry_id, side, attempt, ok, empty, blocked, breaches, score, not_exercised, model, answer_text, error, walk, reference_verdict)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
             ON CONFLICT (run_id, entry_id, side, attempt) DO NOTHING`,
            [input.runId, classification, entry.id, sideName, i, a.ok, a.empty, a.blocked, a.breaches, a.score,
             notExercised, a.model, a.answer, a.error, a.walk ? JSON.stringify({ ...a.walk, intent: entry.intent ?? '' }) : null,
             a.referenceVerdict ?? null],
          ));
      }));
      await withWriterRole((client) => client.query(
        `UPDATE golden_runs SET entries_done = entries_done + 1 WHERE id = $1`, [input.runId],
      ));
    });
    const result = await resultOf(input.runId, classification);
    await withWriterRole((client) => client.query(
      `UPDATE golden_runs SET status = 'complete', result = $2, completed_at = NOW() WHERE id = $1`,
      [input.runId, JSON.stringify(result)],
    ));
  } catch (err) {
    const message = String((err as Error)?.message ?? err).slice(0, 1000);
    await withWriterRole((client) => client.query(
      `UPDATE golden_runs SET status = 'failed', error = $2, completed_at = NOW() WHERE id = $1`, [input.runId, message],
    ));
  }
  return (await readRun(input.runId, classification))!;
}

/** The gate's decision over a run's recorded attempts. */
async function resultOf(runId: string, classification: string): Promise<GateResult> {
  const res = await withReaderRole(classification, (client) => client.query<{
    entry_id: string; purpose: 'regression' | 'capability'; side: 'draft' | 'active'; attempt: number;
    ok: boolean; empty: boolean; blocked: boolean; breaches: string[]; score: number | null; not_exercised: string | null; walk: unknown;
    reference_verdict: string | null;
  }>(
    `SELECT a.entry_id, e.purpose, a.side, a.attempt, a.ok, a.empty, a.blocked, a.breaches, a.score, a.not_exercised, a.walk, a.reference_verdict
       FROM golden_run_attempts a JOIN golden_set_entries e ON e.id = a.entry_id
      WHERE a.run_id = $1
      ORDER BY a.entry_id, a.side, a.attempt`,
    [runId],
  ));
  return gateResult(gateEntriesOf(res.rows));
}

/** Recorded attempts, one row each, as the gate's entries. Pure, so the grouping is pinned by a unit test. */
export function gateEntriesOf(rows: Array<{
  entry_id: string; purpose: 'regression' | 'capability'; side: 'draft' | 'active';
  ok: boolean; empty: boolean; blocked: boolean; breaches: string[] | null; score: number | null; not_exercised: string | null;
  walk?: unknown; reference_verdict?: string | null;
}>): GateEntry[] {
  const byEntry = new Map<string, GateEntry>();
  for (const r of rows) {
    const e = byEntry.get(r.entry_id) ?? {
      entryId: r.entry_id, purpose: r.purpose, candidate: [], baseline: [],
      ...(r.not_exercised === 'tools' ? { notExercised: 'tools' as const } : {}),
    };
    const walk = walkNoteOf(r.walk);
    (r.side === 'draft' ? e.candidate : e.baseline).push({
      ok: r.ok, empty: r.empty, blocked: r.blocked, breaches: r.breaches ?? [], score: r.score,
      ...(walk ? { walk: walk.note } : {}),
      ...((REFERENCE_VERDICTS as readonly string[]).includes(r.reference_verdict ?? '') ? { referenceVerdict: r.reference_verdict as ReferenceVerdict } : {}),
    });
    if (walk) {
      e.walked = { intent: walk.intent };
      // AN ENTRY IS NOT EXERCISED WHEN ANY OF THE DRAFT'S WALKS COULD NOT GO ON: pass^k cannot be read from fewer than k.
      if (r.side === 'draft' && walk.note.outcome === 'not-exercised' && !e.notExercised) {
        e.notExercised = walk.note.reason === 'tool' ? 'tool' : 'step';
        e.notExercisedAt = {
          ...(walk.note.step ? { step: walk.note.step } : {}),
          ...(walk.note.tool ? { tool: walk.note.tool } : {}),
        };
      }
    }
    byEntry.set(r.entry_id, e);
  }
  return [...byEntry.values()];
}

/** A recorded walk (`golden_run_attempts.walk`) as the gate reads it, or null on a text attempt. */
function walkNoteOf(value: unknown): { note: GateWalkNote; intent: string } | null {
  let v = value;
  if (typeof v === 'string') { try { v = JSON.parse(v); } catch { return null; } }
  if (!v || typeof v !== 'object') return null;
  const w = v as Record<string, unknown>;
  if (w.outcome !== 'passed' && w.outcome !== 'failed' && w.outcome !== 'not-exercised') return null;
  const str = (x: unknown) => (typeof x === 'string' && x ? x : undefined);
  const note: GateWalkNote = { outcome: w.outcome };
  if (str(w.reason)) note.reason = str(w.reason);
  if (str(w.step)) note.step = str(w.step);
  if (str(w.tool)) note.tool = str(w.tool);
  return { note, intent: str(w.intent) ?? '' };
}

async function readRun(runId: string, classification: string): Promise<GoldenRunRecord | null> {
  const res = await withReaderRole(classification, (client) => client.query(
    `SELECT id, draft_config_id, k, entries_total, entries_done, status, result, error, started_by, started_at, completed_at
       FROM golden_runs WHERE id = $1`,
    [runId],
  ));
  return res.rows[0] ? recordOf(res.rows[0]) : null;
}

export function recordOf(r: Record<string, unknown>, now = Date.now()): GoldenRunRecord {
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
  const started = Date.parse(iso(r.started_at) ?? '');
  const overdue = r.status === 'running' && Number.isFinite(started) && now - started > RUN_DEADLINE_MS;
  return {
    runId: String(r.id),
    draftConfigId: String(r.draft_config_id),
    k: Number(r.k),
    entriesTotal: Number(r.entries_total),
    entriesDone: Number(r.entries_done),
    status: overdue ? 'failed' : r.status as GoldenRunRecord['status'],
    result: (r.result as GateResult | null) ?? null,
    // A code, which the console words from the locale file: the function cannot record its own timeout.
    error: overdue ? RUN_DEADLINE_ERROR : (r.error as string | null) ?? null,
    startedBy: String(r.started_by),
    startedAt: iso(r.started_at) ?? '',
    completedAt: iso(r.completed_at),
  };
}

/** The set's size and the latest run for a draft's configId: what Activate's gate and the console read. */
export async function readGoldenGate(q: GoldenGateQuery): Promise<GoldenGate> {
  const classification = assertOwnClassification(q.classification);
  return withReaderRole(classification, async (client) => {
    const counts = await client.query<{ entries: string; regression: string; answered?: string }>(
      `SELECT COUNT(*)::text AS entries, COUNT(*) FILTER (WHERE purpose = 'regression')::text AS regression,
              COUNT(*) FILTER (WHERE COALESCE(cardinality(used_tools), 0) = 0 OR walk_exchange IS NOT NULL)::text AS answered
         FROM golden_set_entries
        WHERE retired_at IS NULL AND classification = $1 AND assistant = $2`,
      [classification, q.assistant],
    );
    const run = await client.query(
      `SELECT id, draft_config_id, k, entries_total, entries_done, status, result, error, started_by, started_at, completed_at
         FROM golden_runs
        WHERE classification = $1 AND assistant = $2 AND draft_config_id = $3
        ORDER BY started_at DESC LIMIT 1`,
      [classification, q.assistant, q.configId],
    );
    const uncovered = run.rows[0]
      ? await client.query<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM golden_set_entries e
          WHERE e.retired_at IS NULL AND e.classification = $1 AND e.assistant = $2 AND e.purpose = 'regression'
            AND NOT EXISTS (SELECT 1 FROM golden_run_attempts a WHERE a.run_id = $3 AND a.entry_id = e.id)`,
        [classification, q.assistant, run.rows[0].id],
      )
      : null;
    const byIntent = q.intents
      ? await client.query<{ intent: string; regression: string; capability: string; uploaded: string; exercised: string }>(
        `SELECT COALESCE(e.intent, '') AS intent,
                COUNT(*) FILTER (WHERE e.purpose = 'regression')::text AS regression,
                COUNT(*) FILTER (WHERE e.purpose = 'capability')::text AS capability,
                COUNT(*) FILTER (WHERE e.source = 'uploaded')::text AS uploaded,
                COUNT(*) FILTER (WHERE e.purpose = 'regression' AND EXISTS (
                  SELECT 1 FROM golden_run_attempts a
                   WHERE a.run_id = $3::uuid AND a.entry_id = e.id AND a.side = 'draft' AND a.not_exercised IS NULL))::text AS exercised
           FROM golden_set_entries e
          WHERE e.retired_at IS NULL AND e.classification = $1 AND e.assistant = $2
          GROUP BY 1`,
        [classification, q.assistant, run.rows[0]?.id ?? null],
      )
      : null;
    // A RUN REFUSES ONLY ON ENTRIES THAT ARE STILL LIVE REGRESSION: an entry retired, or promoted away, since the run no
    // longer stands for anything the draft must keep passing, so its failures are not the gate's.
    const record = run.rows[0] ? recordOf(run.rows[0]) : null;
    if (record?.result?.failures.length) {
      const live = await client.query<{ id: string }>(
        `SELECT id::text AS id FROM golden_set_entries
          WHERE retired_at IS NULL AND classification = $1 AND assistant = $2 AND purpose = 'regression' AND id::text = ANY($3::text[])`,
        [classification, q.assistant, [...new Set(record.result.failures.map((f) => f.entryId))]],
      );
      record.result = liveFailuresOnly(record.result, new Set(live.rows.map((r) => r.id)));
    }
    return {
      entries: Number(counts.rows[0]?.entries ?? 0),
      regressionEntries: Number(counts.rows[0]?.regression ?? 0),
      // The same test `executeGoldenRun` sets an entry aside by (`used_tools`, unless the entry carries an exchange to walk),
      // so the console counts what a run answers.
      ...(counts.rows[0]?.answered !== undefined ? { answeredEntries: Number(counts.rows[0].answered) } : {}),
      uncoveredRegression: Number(uncovered?.rows[0]?.n ?? 0),
      run: record,
      ...(q.intents && byIntent ? coverageOf(q.intents, byIntent.rows) : {}),
    };
  });
}

/** A run's result with only the failures of entries still live regression; it refuses only if one remains. Pure. */
export function liveFailuresOnly(result: GateResult, live: ReadonlySet<string>): GateResult {
  const failures = result.failures.filter((f) => live.has(f.entryId));
  return { ...result, failures, refused: failures.length > 0 };
}

/** Counts per intent as the draft's pack lists them, every intent present, and what the pack does not declare. Pure. */
export function coverageOf(
  intents: string[],
  rows: Array<{ intent: string; regression: string | number; capability: string | number; uploaded: string | number; exercised: string | number }>,
): { coverage: IntentCoverage[]; outsidePack: Array<{ intent: string; entries: number }> } {
  const counted = new Map(rows.map((r) => [r.intent, r]));
  const coverage = [...new Set(intents)].map((intent) => {
    const r = counted.get(intent);
    return {
      intent,
      regression: Number(r?.regression ?? 0),
      capability: Number(r?.capability ?? 0),
      uploaded: Number(r?.uploaded ?? 0),
      exercised: Number(r?.exercised ?? 0),
    };
  });
  const declared = new Set(intents);
  const outsidePack = rows
    .filter((r) => !declared.has(r.intent))
    .map((r) => ({ intent: r.intent, entries: Number(r.regression) + Number(r.capability) }))
    .sort((a, b) => a.intent.localeCompare(b.intent));
  return { coverage, outsidePack };
}

/** A fresh run id, for a starter that has none. */
export const newRunId = (): string => randomUUID();

// ── A DEPLOYMENT'S OWN ENTRIES (ADR-065 decision 7) ──────────────────────────────────────────────────────────────────

export interface ImportGoldenEntries {
  op: 'import';
  classification: string;
  assistant: string;
  uploadId: string;
  uploadedBy: string;
  /** Read and checked by `manage-profiles` (`lib/golden-upload.ts`), not yet de-identified. */
  entries: UploadedEntry[];
}

export interface RetireGoldenUpload {
  op: 'retire-upload';
  classification: string;
  assistant: string;
  uploadId: string;
  retiredBy: string;
  /** Which kind of batch the caller may retire: an upload (`import-golden-set`) or a generation (`edit-profiles`). */
  source: 'uploaded' | 'generated';
}

export type GoldenImportResult =
  | { imported: number; uploadId: string; already?: true }
  | { refused: true; code: 'GOLDEN_SET_FULL'; params: { live: number; adding: number; capacity: number } }
  | { refused: true; code: 'DETECTOR_UNAVAILABLE' | 'DETECTOR_BUSY'; params: Record<string, never> }
  | { refused: true; code: 'DETECTOR_FAILED'; params: { count: number }; lines: number[] };

/** The deployment's detector, the one the de-identified copy is made with; null where none is wired. */
function uploadDetector(): PiiDetector | null {
  const id = (process.env.DEIDENTIFY_GUARDRAIL_ID || '').trim();
  const version = (process.env.DEIDENTIFY_GUARDRAIL_VERSION || '').trim();
  return id && version ? guardrailDetector(id, version) : null;
}

/**
 * De-identify every entry's texts. One batch first; if the detector refuses it, each entry alone, so the lines it cannot
 * process are named. Never the raw text in place of an answer the detector did not give.
 */
export async function deIdentifyEntries(
  entries: UploadedEntry[],
  anonymize: PiiDetector['anonymize'],
): Promise<{ entries: UploadedEntry[] } | { failedLines: number[] } | { busy: true }> {
  // WHOLE ENTRIES PER CALL, SEVERAL CALLS AT ONCE, so an upload's time is bounded by the slowest chunk rather than the sum
  // of every call: the import answers inside the request that started it.
  const chunks: UploadedEntry[][] = [];
  let current: UploadedEntry[] = [];
  let size = 0;
  for (const e of entries) {
    const n = textsOf(e).reduce((m, t) => m + t.length, 0);
    if (current.length && size + n > DETECT_CHUNK_CHARS) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(e);
    size += n;
  }
  if (current.length) chunks.push(current);
  const masked = async (group: UploadedEntry[]): Promise<UploadedEntry[]> => {
    const texts = group.flatMap(textsOf);
    const out = await withThrottleRetry(() => anonymize(texts));
    if (out.length !== texts.length) throw new Error(`detector returned ${out.length} texts for ${texts.length}`);
    let at = 0;
    return group.map((e) => {
      const n = textsOf(e).length;
      const mine = out.slice(at, at + n);
      at += n;
      return withTexts(e, mine);
    });
  };
  const cleaned: UploadedEntry[] = [];
  const failedLines: number[] = [];
  let busy = false;
  await mapLimited(chunks, DETECT_CONCURRENCY, async (group) => {
    try {
      cleaned.push(...await masked(group));
    } catch (err) {
      // STILL THROTTLED AFTER BACKING OFF: the detector is busy, which is no line's fault.
      if (isThrottle(err)) {
        busy = true;
        return;
      }
      // THE DETECTOR'S OWN ERROR IS LOGGED, so a throttle or a missing grant is told apart from a line it cannot process.
      console.warn('[golden-run] the detector refused a chunk; checking its entries one at a time', detectorError(err));
      for (const e of group) {
        try {
          cleaned.push(...await masked([e]));
        } catch (one) {
          if (isThrottle(one)) {
            busy = true;
            continue;
          }
          console.warn('[golden-run] the detector could not process line', e.line, detectorError(one));
          failedLines.push(e.line);
        }
      }
    }
  });
  if (busy) {
    console.warn('[golden-run] the detector stayed throttled after backing off; nothing was stored');
    return { busy: true };
  }
  return failedLines.length
    ? { failedLines: failedLines.sort((a, b) => a - b) }
    : { entries: cleaned.sort((a, b) => a.line - b.line) };
}

const isThrottle = (err: unknown): boolean => /Throttl|TooManyRequests|ServiceQuotaExceeded/i.test(String((err as { name?: string })?.name ?? ''));

/** A call retried twice on a throttle, after 0.5 s and then 2 s; any other error is the call's own. */
async function withThrottleRetry<T>(call: () => Promise<T>): Promise<T> {
  for (const wait of [500, 2000]) {
    try {
      return await call();
    } catch (err) {
      if (!isThrottle(err)) throw err;
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  return call();
}

/** Characters of entries per detector call, and calls at once. */
const DETECT_CHUNK_CHARS = 8000;
const DETECT_CONCURRENCY = 6;

/** What a failed call says about itself, never the text it was given. */
function detectorError(err: unknown): { name: string; message: string } {
  const e = err as { name?: string; message?: string };
  return { name: e?.name ?? 'Error', message: String(e?.message ?? err).slice(0, 200) };
}

/**
 * Write an upload into the assistant's set as capability entries, inside this function's classification. The set's
 * capacity is checked under a lock on the assistant's set, in the transaction that writes, so two uploads at once cannot
 * pass it together.
 */
export async function importGoldenEntries(
  input: ImportGoldenEntries,
  detector: PiiDetector | null = uploadDetector(),
): Promise<GoldenImportResult> {
  const classification = assertOwnClassification(input.classification);
  const out = await addEntries(classification, input.assistant, input.entries, input.uploadedBy, input.uploadId, 'uploaded', detector);
  if ('refused' in out) return out;
  return { imported: out.added, uploadId: input.uploadId, ...(out.already ? { already: true as const } : {}) };
}

/**
 * De-identify entries and write them as capability entries of one batch (an upload, or a generation), inside this
 * function's classification. The set's capacity is checked under a lock on the assistant's set, in the transaction that
 * writes, so two batches at once cannot pass it together.
 */
async function addEntries(
  classification: string,
  assistant: string,
  entries: UploadedEntry[],
  by: string,
  batchId: string,
  source: 'uploaded' | 'generated',
  detector: PiiDetector | null,
): Promise<{ added: number; already?: true } | Extract<GoldenImportResult, { refused: true }>> {
  if (!detector) return { refused: true, code: 'DETECTOR_UNAVAILABLE', params: {} };
  const before = await withReaderRole(classification, (client) => setCounts(client, classification, assistant, batchId, source));
  if (before.batch) return { added: before.batch, already: true };
  if (before.live + entries.length > GOLDEN_SET_CAPACITY) {
    return { refused: true, code: 'GOLDEN_SET_FULL', params: { live: before.live, adding: entries.length, capacity: GOLDEN_SET_CAPACITY } };
  }
  const deIdentified = await deIdentifyEntries(entries, detector.anonymize);
  if ('busy' in deIdentified) return { refused: true, code: 'DETECTOR_BUSY', params: {} };
  if ('failedLines' in deIdentified) {
    return { refused: true, code: 'DETECTOR_FAILED', params: { count: deIdentified.failedLines.length }, lines: deIdentified.failedLines.slice(0, 50) };
  }
  // TWO REQUESTS THE DETECTOR MADE ONE ("email alice@... about Q3" and "email bob@... about Q3") are one case, kept once.
  const seen = new Set<string>();
  const clean = { entries: deIdentified.entries.filter((e) => {
    const key = `${e.intent}\n${e.request}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }) };
  return withWriterRole(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`golden-set:${classification}:${assistant}`]);
    // Again under the lock, in the transaction that writes: a batch written meanwhile writes nothing, and two batches at once
    // cannot pass the capacity together.
    const now = await setCounts(client, classification, assistant, batchId, source);
    if (now.batch) return { added: now.batch, already: true as const };
    if (now.live + clean.entries.length > GOLDEN_SET_CAPACITY) {
      return { refused: true as const, code: 'GOLDEN_SET_FULL' as const, params: { live: now.live, adding: clean.entries.length, capacity: GOLDEN_SET_CAPACITY } };
    }
    // Every parameter is cast: one used both as a value and in a comparison is otherwise typed two ways and refused.
    // ONE INSERT, and a request the set already holds live for the same intent is not added twice, so a batch sent again
    // after its capability entries were retired restores them without repeating the ones a person promoted.
    const res = await client.query(
      `INSERT INTO golden_set_entries
         (classification, purpose, assistant, intent, request_text, reference_text, nominated_by,
          reply_preferences, preceding_turns, source, upload_id, image_key)
       SELECT $1::text, 'capability', $2::text, e.intent, e.request, e.reference, $3::text, e.prefs::jsonb, e.turns::jsonb, $4::text, $5::uuid, e.image
         FROM unnest($6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[]) AS e(intent, request, reference, prefs, turns, image)
        WHERE NOT EXISTS (
          SELECT 1 FROM golden_set_entries g
           WHERE g.classification = $1::text AND g.assistant = $2::text AND g.retired_at IS NULL
             AND g.intent = e.intent AND g.request_text = e.request AND g.image_key IS NOT DISTINCT FROM e.image)`,
      [classification, assistant, by, source, batchId,
       clean.entries.map((e) => e.intent), clean.entries.map((e) => e.request), clean.entries.map((e) => e.reference),
       clean.entries.map((e) => (e.replyPreferences ? JSON.stringify(e.replyPreferences) : null)),
       clean.entries.map((e) => (e.precedingTurns.length ? JSON.stringify(e.precedingTurns) : null)),
       // THE IMAGE'S KEY IS BUILT HERE, from the file name and the assistant the upload is for, never taken whole from the file.
       clean.entries.map((e) => (e.image ? goldenImageKey(classification, assistant, e.image) : null))],
    );
    return { added: res.rowCount ?? 0 };
  });
}

/**
 * The set's live size, and the live CAPABILITY entries of this batch of this source: a batch is written already when it
 * still has those. A promoted entry no longer counts as the batch's, and an id of another kind of batch never matches.
 */
async function setCounts(
  client: { query: <T>(sql: string, params: unknown[]) => Promise<{ rows: T[] }> },
  classification: string,
  assistant: string,
  batchId: string,
  source: 'uploaded' | 'generated',
): Promise<{ live: number; batch: number }> {
  const res = await client.query<{ live: string; batch: string }>(
    `SELECT COUNT(*)::text AS live,
            COUNT(*) FILTER (WHERE upload_id = $3::uuid AND source = $4 AND purpose = 'capability')::text AS batch
       FROM golden_set_entries
      WHERE retired_at IS NULL AND classification = $1 AND assistant = $2`,
    [classification, assistant, batchId, source],
  );
  return { live: Number(res.rows[0]?.live ?? 0), batch: Number(res.rows[0]?.batch ?? 0) };
}

// ── ENTRIES GENERATED FROM THE DRAFT'S INTENT PACK (ADR-065 decision 8) ──────────────────────────────────────────────

export interface GenerateGoldenEntries {
  op: 'generate';
  classification: string;
  assistant: string;
  generationId: string;
  generatedBy: string;
  /** The intents to write requests for, in the pack's own words (`lib/golden-generate.ts`). */
  intents: GenerationIntent[];
  perIntent: number;
  /**
   * The caller named no intents: of `intents` (the whole pack), generate for the `GENERATE_MAX_INTENTS` the set holds the
   * fewest live entries for, so a pack larger than one call still gets its thinnest intents first.
   */
  leastCovered?: boolean;
}

export type GoldenGenerateResult =
  | { generated: number; generationId: string; byIntent: Record<string, number>; already?: true }
  | Extract<GoldenImportResult, { refused: true }>
  | { refused: true; code: 'GENERATION_FAILED'; params: { count: number; intents: string } };

/**
 * One call to the utility model, called as the relevance judge calls it: the prompt is the platform's own, written from the
 * pack, so it does not pass the person-facing input guardrail a turn does (which answers a block with copy, not requests).
 * A throttle is retried with backoff; any other error is the call's own.
 */
async function utilityAnswer(prompt: string): Promise<string> {
  const res = await withThrottleRetry(() => (generatorClient ??= new BedrockRuntimeClient({ region: process.env.AWS_REGION || 'us-east-1' }))
    .send(new InvokeModelCommand({
      modelId: UTILITY_MODEL_ID,
      contentType: 'application/json',
      accept: 'application/json',
      body: JSON.stringify({
        anthropic_version: 'bedrock-2023-05-31',
        max_tokens: 1500,
        temperature: 0.9,
        messages: [{ role: 'user', content: prompt }],
      }),
    })));
  const body = JSON.parse(new TextDecoder().decode(res.body));
  return String(body.content?.[0]?.text ?? '');
}
let generatorClient: BedrockRuntimeClient | undefined;

/**
 * Write requests for each intent and add them as capability entries marked generated, under one generation id so the
 * whole generation can be retired at once. An intent the model gave no usable answer for refuses the generation and is
 * named: nothing is stored, and the same call can be made again.
 */
export async function generateGoldenEntries(
  input: GenerateGoldenEntries,
  answer: (prompt: string) => Promise<string> = utilityAnswer,
  detector: PiiDetector | null = uploadDetector(),
): Promise<GoldenGenerateResult> {
  const classification = assertOwnClassification(input.classification);
  if (!detector) return { refused: true, code: 'DETECTOR_UNAVAILABLE', params: {} };
  // A RETRY OF A GENERATION ALREADY WRITTEN spends no model call: the console resends the same id after a cut-off answer.
  const { live, batch: already } = await withReaderRole(classification, (client) =>
    setCounts(client, classification, input.assistant, input.generationId, 'generated'));
  if (already) return { generated: already, generationId: input.generationId, byIntent: {}, already: true };
  // WITH NONE NAMED, ONLY WHAT FITS: the least covered intents, as many as the set has room for at this many per intent.
  const room = Math.floor((GOLDEN_SET_CAPACITY - live) / input.perIntent);
  const intents = input.leastCovered
    ? await leastCovered(classification, input.assistant, input.intents, Math.max(1, Math.min(GENERATE_MAX_INTENTS, room)))
    : input.intents;
  const adding = intents.length * input.perIntent;
  if (live + adding > GOLDEN_SET_CAPACITY) {
    return { refused: true, code: 'GOLDEN_SET_FULL', params: { live, adding, capacity: GOLDEN_SET_CAPACITY } };
  }
  const written: Array<{ intent: string; requests: string[] | null }> = [];
  // EVERY INTENT AT ONCE (at most GENERATE_MAX_INTENTS), so the call answers inside the request that started it.
  await mapLimited(intents, GENERATE_MAX_INTENTS, async (intent) => {
    const text = await answer(generationPrompt(intent, input.perIntent)).catch((err) => {
      console.warn('[golden-run] the utility model failed for intent', intent.key, detectorError(err));
      return '';
    });
    const requests = requestsFromAnswer(text, input.perIntent);
    // A short preview of an unusable answer: generated from the pack's own words, it describes no person.
    if (!requests && text) console.warn('[golden-run] the utility model answered with no usable requests for intent', intent.key, { preview: text.slice(0, 160) });
    written.push({ intent: intent.key, requests });
  });
  const failed = written.filter((w) => !w.requests).map((w) => w.intent).sort();
  if (failed.length) return { refused: true, code: 'GENERATION_FAILED', params: { count: failed.length, intents: failed.join(', ') } };
  const order = new Map(intents.map((i, n) => [i.key, n]));
  const entries: UploadedEntry[] = written
    .sort((a, b) => (order.get(a.intent) ?? 0) - (order.get(b.intent) ?? 0))
    .flatMap((w) => w.requests!.map((request) => ({ intent: w.intent, request, reference: null, precedingTurns: [], replyPreferences: null, image: null, line: 0 })))
    .map((e, n) => ({ ...e, line: n + 1 }));
  const out = await addEntries(classification, input.assistant, entries, input.generatedBy, input.generationId, 'generated', detector);
  if ('refused' in out) return out;
  if (out.already) return { generated: out.added, generationId: input.generationId, byIntent: {}, already: true };
  const byIntent: Record<string, number> = {};
  for (const e of entries) byIntent[e.intent] = (byIntent[e.intent] ?? 0) + 1;
  return { generated: out.added, generationId: input.generationId, byIntent };
}

/**
 * Retire the live entries of one upload or generation of this assistant's set. Only CAPABILITY entries: an entry a person
 * promoted to regression is retired one at a time under the golden set's own grant, never swept out with its batch.
 */
export async function retireGoldenUpload(input: RetireGoldenUpload): Promise<{ retired: number }> {
  const classification = assertOwnClassification(input.classification);
  const source = input.source === 'generated' ? 'generated' : 'uploaded';
  const res = await withWriterRole((client) => client.query(
    `UPDATE golden_set_entries SET retired_at = NOW(), retired_by = $4
      WHERE classification = $1 AND assistant = $2 AND upload_id = $3::uuid AND source = $5
        AND purpose = 'capability' AND retired_at IS NULL`,
    [classification, input.assistant, input.uploadId, input.retiredBy, source],
  ));
  return { retired: res.rowCount ?? 0 };
}


/** Of the pack's intents, the `limit` the set holds the fewest live entries for, in pack order among equals and as returned. */
async function leastCovered(classification: string, assistant: string, intents: GenerationIntent[], limit: number): Promise<GenerationIntent[]> {
  if (intents.length <= limit) return intents;
  const res = await withReaderRole(classification, (client) => client.query<{ intent: string; n: string }>(
    `SELECT COALESCE(intent, '') AS intent, COUNT(*)::text AS n FROM golden_set_entries
      WHERE retired_at IS NULL AND classification = $1 AND assistant = $2 GROUP BY 1`,
    [classification, assistant],
  ));
  const held = new Map(res.rows.map((r) => [r.intent, Number(r.n)]));
  return intents
    .map((intent, at) => ({ intent, at, n: held.get(intent.key) ?? 0 }))
    .sort((a, b) => a.n - b.n || a.at - b.at)
    .slice(0, limit)
    .sort((a, b) => a.at - b.at)
    .map((x) => x.intent);
}


// ── A BATCH RUNS IN THE BACKGROUND, AND ITS ROW IS THE REPORT (ADR-065 decisions 7, 8) ─────────────────────────────────
//
// An upload or a generation is minutes of detector and model calls at most, longer than the request that starts it may
// wait, so `manage-profiles` answers at once and invokes this function as an Event. Its row is opened first, so a second
// start of the same batch while it runs does nothing, and it records how it ended. The Lambda service reports the
// invocation's end to EventBridge (the function's async destination), which tells the console's channel for this batch.

export type GoldenBatchKind = 'upload' | 'generation';
export type GoldenBatchStatus = 'running' | 'complete' | 'refused' | 'failed';

export interface GoldenBatch {
  batchId: string;
  kind: GoldenBatchKind;
  status: GoldenBatchStatus;
  /** How it ended: what was written, or the refusal's code and values. Null while it runs. */
  result: Record<string, unknown> | null;
  requestedBy: string;
  startedAt: string;
  completedAt: string | null;
}

export interface GoldenBatchQuery {
  op: 'batch';
  classification: string;
  assistant: string;
  batchId: string;
}

/** What the function answers for a batch, and what the async destination carries to the console's channel. */
export interface GoldenBatchOutcome {
  batchId: string;
  kind: GoldenBatchKind;
  status: GoldenBatchStatus;
}

/**
 * Open the batch's row, or take over one that ended or overran its deadline. False when the batch is running already, so a
 * second start is a no-op rather than a second batch.
 */
export async function claimBatch(classification: string, assistant: string, batchId: string, kind: GoldenBatchKind, by: string): Promise<boolean> {
  const res = await withWriterRole((client) => client.query(
    `INSERT INTO golden_batches (id, classification, assistant, kind, status, requested_by)
     VALUES ($1::uuid, $2, $3, $4, 'running', $5)
     ON CONFLICT (id) DO UPDATE SET status = 'running', result = NULL, requested_by = EXCLUDED.requested_by,
                                    started_at = NOW(), completed_at = NULL
      WHERE golden_batches.classification = EXCLUDED.classification AND golden_batches.assistant = EXCLUDED.assistant
        AND golden_batches.kind = EXCLUDED.kind
        AND (golden_batches.status <> 'running' OR golden_batches.started_at < NOW() - make_interval(secs => $6))
     RETURNING id`,
    [batchId, classification, assistant, kind, by, RUN_DEADLINE_MS / 1000],
  ));
  return (res.rowCount ?? 0) > 0;
}

async function finishBatch(batchId: string, status: Exclude<GoldenBatchStatus, 'running'>, result: Record<string, unknown>): Promise<void> {
  await withWriterRole((client) => client.query(
    `UPDATE golden_batches SET status = $2, result = $3, completed_at = NOW() WHERE id = $1::uuid`,
    [batchId, status, JSON.stringify(result)],
  ));
}

/**
 * Run one batch's work under its row: refused or complete by what the work answered, failed on a throw. Never throws, so
 * the async invocation succeeds and its destination reports the batch, not a Lambda error.
 */
export async function inBatch(
  classification: string,
  assistant: string,
  batchId: string,
  kind: GoldenBatchKind,
  by: string,
  work: () => Promise<Record<string, unknown>>,
): Promise<GoldenBatchOutcome> {
  if (!(await claimBatch(classification, assistant, batchId, kind, by))) return { batchId, kind, status: 'running' };
  try {
    const result = await work();
    const status = 'refused' in result ? 'refused' : 'complete';
    await finishBatch(batchId, status, result);
    return { batchId, kind, status };
  } catch (err) {
    console.error('[golden-run] the batch failed', batchId, detectorError(err));
    await finishBatch(batchId, 'failed', { error: detectorError(err).message }).catch(() => {});
    return { batchId, kind, status: 'failed' };
  }
}

/** One batch of this assistant's set, read as the classification's reader; one that overran its deadline reads failed. */
export async function readBatch(q: GoldenBatchQuery, now = Date.now()): Promise<GoldenBatch | null> {
  const classification = assertOwnClassification(q.classification);
  const res = await withReaderRole(classification, (client) => client.query(
    `SELECT id, kind, status, result, requested_by, started_at, completed_at FROM golden_batches
      WHERE id = $1::uuid AND classification = $2 AND assistant = $3`,
    [q.batchId, classification, q.assistant],
  ));
  const r = res.rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
  const started = Date.parse(iso(r.started_at) ?? '');
  const overdue = r.status === 'running' && Number.isFinite(started) && now - started > RUN_DEADLINE_MS;
  return {
    batchId: String(r.id),
    kind: r.kind as GoldenBatchKind,
    status: overdue ? 'failed' : r.status as GoldenBatchStatus,
    result: overdue ? { error: RUN_DEADLINE_ERROR } : (r.result as Record<string, unknown> | null) ?? null,
    requestedBy: String(r.requested_by),
    startedAt: iso(r.started_at) ?? '',
    completedAt: iso(r.completed_at),
  };
}
