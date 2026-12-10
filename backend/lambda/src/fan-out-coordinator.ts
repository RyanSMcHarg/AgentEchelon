/**
 * THE FAN-OUT COORDINATOR (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 3, 6 and 9): one per classification, in that
 * classification's stack, so no principal ever serves several classifications (tenet D12).
 *
 * `handler` runs a fan-out the processor handed over (an Event invoke carrying `{ fanOutId }`):
 *   1. reads the record, which must be RUNNING;
 *   2. vends the orchestrating assistant's own turn session and adopts it: the guardrail, the reply, the proposal cards
 *      and the template reads go out as the assistant (the collation speaks as the orchestrator, tenet P5);
 *   3. vends the LEAF session, the same session narrowed to the leaf model and read-only tools (`fan-out-leaf-session.ts`);
 *   4. runs the leaves as a Strands Graph on the leaf session (`fan-out-graph.ts`) and records each one, COLLATING;
 *   5. collates every leaf's terminal result, fail-soft, into one reply posted in place of the placeholder;
 *   6. offers each leaf's proposals to the person who asked as cards, applied only on their confirmation;
 *   7. writes the reply's analytics with every leaf (`writeFanOutReplyAnalytics`), COMPLETED;
 *   8. asks the classification's processor to settle the turn lock the fan-out held, by the path every turn uses.
 *
 * `recover` is the coordinator's on-failure destination: a coordinator that crashed, timed out or threw replaces the
 * placeholder with the assistant's fail-soft line (`turnFailed`), records the leaves it knows of (each failed where it has
 * no row), moves the record to RECOVERED and settles the lock, so a placeholder is never left spinning. The fail-soft line
 * is marked posted only once it is posted (`recoveryPostedAt`), so a recovery retried after a failed post posts it again; a
 * terminal fan-out whose settle was never asked for (`lockSettleAskedAt` absent) has it asked for by recovery.
 *
 * Nothing here polls or waits on a timer (tenet D6): the hand-off, the Graph and the destination are each an event.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, InvocationType, LambdaClient } from '@aws-sdk/client-lambda';
import { ConverseCommand } from '@aws-sdk/client-bedrock-runtime';
import { loadProfileRegistry, defaultProfileRegistry } from '../../lib/profile-registry';
import { vendAssistantSession, adoptAssistantSession, releaseAssistantSession, type AssistantSession } from './lib/assistant-session.js';
import { bedrockClient, messagingClient } from './lib/turn-identity.js';
import { readFanOut, moveFanOut, claimFanOutRun, markReplyPosted, type FanOutRecord, type FanOutState } from './lib/fan-out-state.js';
import { leafToolsFor, type LeafResult } from './lib/fan-out-delegation.js';
import { collationPlan, composeReply } from './lib/fan-out-collate.js';
import { archiveFanOut, type FanOutArchiveInput } from './lib/fan-out-archive.js';
import { writeFanOutReplyAnalytics, type FanOutLeaf } from './lib/fan-out-ledger.js';
import { makeConverseStep } from './lib/analytics-metadata.js';
import { offerFanOutProposals } from './lib/fan-out-proposals.js';
import { loadMessageTemplateSet, loadNamedTemplate } from './lib/message-template-selection.js';
import { localizedTemplate, withMessageTemplates } from './lib/message-lines.js';
import { renderMessageTemplate } from './lib/message-template.js';
import { noticeLine } from './lib/assistant-notice.js';
import { handleLongResponse, updateMessage } from './lib/turn-delivery.js';

const REGION = process.env.AWS_REGION || 'us-east-1';
const TABLE = process.env.FAN_OUT_TABLE || '';
/** The classification's processor, which settles the turn lock; named by the stack. */
const PROCESSOR_FUNCTION = process.env.PROCESSOR_FUNCTION || '';
const CONTEXT_BUCKET = process.env.CONTEXT_BUCKET || '';
const TOKENS_TABLE = process.env.TOKENS_TABLE || '';

/** On the coordinator's own role: the record, and the settle it asks the processor for. Never a leaf's session. */
const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }), { marshallOptions: { removeUndefinedValues: true } });
const lambda = new LambdaClient({ region: REGION });
/** The token store's proposal writes, as the assistant: the session-bound client the processor's proposals use. */
let proposalsDocClient: DynamoDBDocumentClient | undefined;
const proposalsDoc = async () => {
  if (!proposalsDocClient) {
    const { sessionDocumentClient } = await import('./lib/assistant-session.js');
    proposalsDocClient = sessionDocumentClient({ region: REGION }, { marshallOptions: { removeUndefinedValues: true } });
  }
  return proposalsDocClient;
};

export interface FanOutEvent { fanOutId: string }

/** The reply's words: the assistant's own message templates, as the processor loads them for a turn. */
async function wordsOf(record: FanOutRecord): Promise<object> {
  return withMessageTemplates<object>(await loadMessageTemplateSet({
    classification: record.classification,
    assistant: record.assistant,
    ...(record.messages ? { messages: record.messages } : {}),
    ...(record.variables ? { variables: record.variables } : {}),
  }));
}

/** Post the reply in place of the placeholder, split as every long reply is. */
async function postReply(record: FanOutRecord, reply: string, words: object): Promise<void> {
  const long = await handleLongResponse(reply, record.channelArn, record.botArn, record.placeholderMessageId, undefined, false, words as never);
  await updateMessage(record.channelArn, record.placeholderMessageId, long.content, record.botArn, 'final', {
    fanOutId: record.fanOutId,
    ...(record.intent ? { intent: record.intent } : {}),
  });
}

/** The coordinator's own markers on the record, each set once: the fail-soft line posted, and the settle asked for. */
type CoordinatorMarks = { recoveryPostedAt?: number; lockSettleAskedAt?: number };
/** The collation's own model call, as the reply's record prices it (`replyAnalytics`). */
type CollateUsage = { inputTokens: number; outputTokens: number; modelMs: number; startedAt?: string; endedAt?: string };
type MarkedRecord = FanOutRecord & CoordinatorMarks & { collateUsage?: CollateUsage };

/**
 * KEEP THE COLLATION'S SPEND ON THE RECORD the moment the model answered, while the fan-out is collating: a coordinator that dies
 * before its reply's record is written leaves it there, and recovery writes the fail-soft reply's record with it, so the fan-out's
 * cost includes a collation that ran. A write that fails is logged; the reply goes on.
 */
async function keepCollateUsage(fanOutId: string, usage: CollateUsage, now = Date.now()): Promise<void> {
  try {
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { fanOutId },
      UpdateExpression: 'SET #f = :usage, #u = :now',
      ConditionExpression: 'attribute_exists(fanOutId) AND #s = :state',
      ExpressionAttributeNames: { '#f': 'collateUsage', '#s': 'state', '#u': 'updatedAt' },
      ExpressionAttributeValues: { ':usage': usage, ':state': 'COLLATING', ':now': now },
    }));
  } catch (err) {
    console.error('[fan-out] the collation\'s spend could not be kept on the record; a recovery would price it at none', { fanOutId, err: (err as Error)?.name });
  }
}

/** What a recovered reply's record prices the collation at: what the record kept of it, or none where none ran. */
const keptCollateUsage = (record: MarkedRecord): CollateUsage => {
  const u = record.collateUsage;
  return u && Number.isFinite(u.inputTokens) && Number.isFinite(u.outputTokens) && Number.isFinite(u.modelMs)
    ? u : { inputTokens: 0, outputTokens: 0, modelMs: 0 };
};

/**
 * Set one of the coordinator's markers, once, while the record is in one of `states`. True when this call set it. A marker is
 * written only after what it records happened, so an absent marker means that step is still to take.
 */
async function markOnce(fanOutId: string, field: keyof CoordinatorMarks, states: readonly FanOutState[], now = Date.now()): Promise<boolean> {
  const values: Record<string, unknown> = { ':now': now };
  states.forEach((st, i) => { values[`:s${i}`] = st; });
  try {
    await doc.send(new UpdateCommand({
      TableName: TABLE,
      Key: { fanOutId },
      UpdateExpression: 'SET #f = :now, #u = :now',
      ConditionExpression: `attribute_exists(fanOutId) AND attribute_not_exists(#f) AND #s IN (${states.map((_, i) => `:s${i}`).join(', ')})`,
      ExpressionAttributeNames: { '#f': field, '#s': 'state', '#u': 'updatedAt' },
      ExpressionAttributeValues: values,
    }));
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
    throw err;
  }
}

/**
 * Ask the classification's processor to settle the lock the fan-out's turn held (`fan-out-settle.ts`). True when the ask was
 * sent. Asking twice settles nothing twice: the task step is claimed once on the record, and the lock is handed on or released
 * only while this fan-out's correlation id still holds it.
 */
async function settleLock(record: FanOutRecord): Promise<boolean> {
  const fn = PROCESSOR_FUNCTION;
  if (!fn) { console.error('[fan-out] no processor to settle the lock with; the next message takes the lock over', { fanOutId: record.fanOutId }); return false; }
  return lambda.send(new InvokeCommand({
    FunctionName: fn,
    InvocationType: InvocationType.Event,
    Payload: Buffer.from(JSON.stringify({ fanOutSettle: { fanOutId: record.fanOutId }, correlationId: record.fanOutId, channelArn: record.channelArn, botArn: record.botArn })),
  })).then(() => true, (err) => {
    console.error('[fan-out] the settle could not be asked for; the next message takes the lock over', { fanOutId: record.fanOutId, err: (err as Error)?.name });
    return false;
  });
}

/** Ask for a terminal fan-out's settle and mark it asked, so a recovery that follows asks only where it was not. */
async function settleTerminal(record: FanOutRecord): Promise<void> {
  if (!(await settleLock(record))) return;
  await markOnce(record.fanOutId, 'lockSettleAskedAt', ['COMPLETED', 'RECOVERED'])
    .catch((err) => console.error('[fan-out] the settle was asked for and not marked; a recovery may ask again, which settles nothing twice', { fanOutId: record.fanOutId, err: (err as Error)?.name }));
}

/**
 * The analytics the reply carries beside its leaves: the orchestrator's and the collation's own model calls, each as a step with its
 * own model, tokens and prompt cache, and the run, asking step and process the turn's own record would have named, so a fanned-out
 * stage is priced and attributed in the process view as a turn that answered itself is.
 */
function replyAnalytics(record: FanOutRecord, collate: { inputTokens: number; outputTokens: number; modelMs: number; startedAt?: string; endedAt?: string }, wallMs: number): Record<string, unknown> {
  const o = record.orchestrator;
  const collateStep = collate.inputTokens || collate.outputTokens
    ? [makeConverseStep({
      stepLabel: 'collate', modelId: record.collate.modelId, startedAt: collate.startedAt ?? new Date().toISOString(), endedAt: collate.endedAt ?? new Date().toISOString(),
      tokensIn: collate.inputTokens, tokensOut: collate.outputTokens,
    })]
    : [];
  return {
    ...(record.attribution ?? {}),
    ...(record.orchestratorSteps?.length || collateStep.length ? { steps: [...(record.orchestratorSteps ?? []), ...collateStep] } : {}),
    bedrockModel: o.model,
    inputTokens: o.inputTokens + collate.inputTokens,
    outputTokens: o.outputTokens + collate.outputTokens,
    modelMs: o.modelMs + collate.modelMs,
    toolMs: o.toolMs,
    latencyMs: o.modelMs + collate.modelMs,
    totalMs: wallMs,
    ...(record.intent ? { intent: record.intent } : {}),
    ...(record.configId ? { configId: record.configId } : {}),
  };
}

export async function handler(event: FanOutEvent): Promise<void> {
  await loadProfileRegistry();
  const fanOutId = typeof event?.fanOutId === 'string' ? event.fanOutId : '';
  const record = fanOutId && TABLE ? await readFanOut(doc, TABLE, fanOutId) : null;
  if (!record || record.state !== 'RUNNING') {
    console.warn('[fan-out] no running fan-out by that id; nothing to do', { fanOutId, state: record?.state });
    return;
  }
  // ONE RUN PER FAN-OUT: a second delivery of this event finds the claim and runs no second set of leaves.
  if (!(await claimFanOutRun(doc, TABLE, fanOutId))) {
    console.warn('[fan-out] this fan-out is already being run; this delivery runs nothing', { fanOutId });
    return;
  }
  const started = Date.now();
  let session: AssistantSession | undefined;
  try {
    // THE ORCHESTRATOR'S OWN SESSION, keyed by the turn's routing record, adopted for the collation and the reply.
    session = await vendAssistantSession(fanOutId);
    adoptAssistantSession(session, 'turn');
    const words = await wordsOf(record);
    // THE LEAF SESSION: the union of the leaves' tools, within the block, the assistant's tools and the read-only set.
    const leafTools = [...new Set(record.subtasks.flatMap((s) => leafToolsFor(record.block, record.profileTools, s.tools)))];
    const leafSession = await vendAssistantSession(fanOutId, { leaf: { modelKey: record.block.leafModelKey, tools: leafTools } });
    const { runLeafGraph } = await import('./lib/fan-out-graph.js');
    const graph = await runLeafGraph({
      purpose: record.purpose,
      subtasks: record.subtasks,
      block: record.block,
      ...(record.profileTools ? { profileTools: record.profileTools } : {}),
      leafModelId: record.leafModelId,
      credentials: leafSession.credentials,
      region: REGION,
      classification: record.classification,
      contextPrefixes: defaultProfileRegistry.contextPrefixesForRole(record.classification, leafSession.role, { reversed: true }),
      contextBucket: CONTEXT_BUCKET,
      ...(record.watchedAlarm ? { watchedAlarm: record.watchedAlarm } : {}),
      ...(record.guardrailId ? { guardrailId: record.guardrailId } : {}),
      copy: words,
    });
    if (!(await moveFanOut(doc, TABLE, fanOutId, 'COLLATING', { leaves: graph.rows }))) {
      console.warn('[fan-out] the record moved while the leaves ran; this run posts nothing', { fanOutId });
      return;
    }
    // THE REPLY'S RECORD IS WRITTEN BEFORE THE REPLY IS POSTED: archival reads it when it archives the reply's edit, so a record
    // written after could miss it, and the stage would lose its leaves, its tokens and its run.
    const collate = await collateAndPost(record, graph.results, words, (c) => writeFanOutReplyAnalytics({
      messageId: record.placeholderMessageId,
      channelArn: record.channelArn,
      analytics: { ...replyAnalytics(record, c, Date.now() - started), fanOutWallMs: graph.wallMs },
      fanOut: { fanOutId, leaves: graph.rows },
    }));
    // THE ANSWER IS DELIVERED: from here a failure (archive, this function's timeout) leaves it in place.
    await markReplyPosted(doc, TABLE, fanOutId).catch((err) => console.error('[fan-out] the posted reply could not be marked; a recovery would replace it', { fanOutId, err: (err as Error)?.name }));
    await offerProposals(record, graph.results, words);
    await moveFanOut(doc, TABLE, fanOutId, 'COMPLETED', { replyMessageId: record.placeholderMessageId });
    // THE SETTLE IS ASKED FOR AS SOON AS THE FAN-OUT IS COMPLETED, before the archive: a run that dies archiving has already
    // asked for its lock's release and its step's move, and recovery asks for any settle a COMPLETED record has not marked.
    await settleTerminal(record);
    // THE EXCHANGE, IN THE ARCHIVE: what each leaf was sent and what it returned, and what the collation read, linked to
    // the reply (`fan-out-archive.ts`). The ledger holds the figures; the archive holds the words.
    await archiveFanOut({
      ...archiveBase(record), briefs: graph.briefs, results: graph.results, rows: graph.rows,
      collate: { kind: collate.kind, ...(collate.prompt ? { prompt: collate.prompt } : {}) }, ending: 'completed',
    });
    console.log('[fan-out] completed', {
      fanOutId, leaves: graph.rows.length, byStatus: countBy(graph.rows), plan: collate.kind, wallMs: Date.now() - started,
    });
  } finally {
    releaseAssistantSession();
  }
}

/** The collation: the assistant's model writes the reply from the results, unless nothing finished. */
async function collateAndPost(
  record: FanOutRecord, results: Map<string, LeafResult | undefined>, words: object,
  beforePost: (collate: { inputTokens: number; outputTokens: number; modelMs: number; startedAt?: string; endedAt?: string }) => Promise<void>,
) {
  const plan = collationPlan(record.purpose, record.subtasks.map((s) => s.key), results);
  let modelText = '';
  let inputTokens = 0; let outputTokens = 0; let modelMs = 0;
  let startedAt: string | undefined; let endedAt: string | undefined;
  if (plan.prompt) {
    const t0 = Date.now();
    startedAt = new Date(t0).toISOString();
    const res = await bedrockClient.send(new ConverseCommand({
      modelId: record.collate.modelId,
      system: [{ text: record.collate.systemPrompt }],
      messages: [{ role: 'user', content: [...(record.userTurnText ? [{ text: record.userTurnText }] : []), { text: plan.prompt }] }],
      inferenceConfig: { maxTokens: 2000, temperature: 0.3 },
    }));
    modelMs = Date.now() - t0;
    endedAt = new Date().toISOString();
    inputTokens = res.usage?.inputTokens ?? 0;
    outputTokens = res.usage?.outputTokens ?? 0;
    await keepCollateUsage(record.fanOutId, { inputTokens, outputTokens, modelMs, startedAt, endedAt });
    modelText = (res.output?.message?.content ?? []).map((b) => (b as { text?: string }).text ?? '').join('').trim();
  }
  const reply = await composeReply({ plan, modelText, copy: words, ...(record.guardrailId ? { guardrailId: record.guardrailId } : {}) });
  await beforePost({ inputTokens, outputTokens, modelMs, ...(startedAt ? { startedAt } : {}), ...(endedAt ? { endedAt } : {}) });
  await postReply(record, reply, words);
  return { kind: plan.kind, ...(plan.prompt ? { prompt: plan.prompt } : {}), inputTokens, outputTokens, modelMs };
}

/** Each leaf's proposals, offered to the person who asked as cards the assistant posts; none acts on its own. */
async function offerProposals(record: FanOutRecord, results: Map<string, LeafResult | undefined>, words: object): Promise<void> {
  if (!record.askerArn || !TOKENS_TABLE) return;
  for (const [leafKey, result] of results) {
    if (!result?.proposals?.length) continue;
    const out = await offerFanOutProposals({
      fanOutId: record.fanOutId, leafKey, channelArn: record.channelArn, classification: record.classification,
      assistantBotArn: record.botArn, addresseeArn: record.askerArn, proposals: result.proposals, copy: words,
    }, {
      messaging: messagingClient,
      doc: await proposalsDoc(),
      table: TOKENS_TABLE,
      // THE CARD'S WORDS ARE A TEMPLATE the assistant can replace (ADR-062), rendered as the processor renders a card.
      cardText: async ({ template, values }) => {
        const card = await loadNamedTemplate({ classification: record.classification, assistant: record.assistant, name: template }, 'message');
        const said = card ? localizedTemplate(card, { copy: words }, 'addressed') : undefined;
        const rendered = said ? renderMessageTemplate(said, values, { refusedValue: 'empty' }) : undefined;
        return rendered?.ok ? (rendered.sections.chat ?? '').trim() : '';
      },
    }).catch((err) => {
      console.error('[fan-out] a leaf\'s proposals could not be offered; none was acted on', { fanOutId: record.fanOutId, leafKey, err: (err as Error)?.name });
      return { offered: [], refused: [] };
    });
    console.log('[fan-out] proposals offered', { fanOutId: record.fanOutId, leafKey, offered: out.offered.length, refused: out.refused.length });
  }
}

/** The parts of the archived exchange the record holds. */
function archiveBase(record: FanOutRecord): Pick<FanOutArchiveInput, 'fanOutId' | 'channelArn' | 'classification' | 'assistant' | 'configId' | 'intent' | 'askerArn' | 'replyMessageId' | 'purpose' | 'subtasks' | 'block'> {
  return {
    fanOutId: record.fanOutId, channelArn: record.channelArn, classification: record.classification, assistant: record.assistant,
    ...(record.configId ? { configId: record.configId } : {}), ...(record.intent ? { intent: record.intent } : {}),
    ...(record.askerArn ? { askerArn: record.askerArn } : {}), replyMessageId: record.placeholderMessageId,
    purpose: record.purpose, subtasks: record.subtasks, block: record.block,
  };
}

const countBy = (rows: FanOutLeaf[]) => rows.reduce<Record<string, number>>((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});

/** What a Lambda on-failure destination receives for an asynchronous invocation. */
export interface FailureDestinationEvent {
  requestPayload?: { fanOutId?: string };
  responseContext?: { functionError?: string; condition?: string };
  requestContext?: { condition?: string; approximateInvokeCount?: number };
}

/**
 * THE COORDINATOR'S ON-FAILURE DESTINATION: the fail-soft reply, the ledger and the lock, for a fan-out the coordinator
 * did not finish. Each step is taken where its marker is absent, so a destination delivered twice, or retried after a step
 * threw, posts the fail-soft line until it has landed and asks for the settle until it was asked for, and repeats no step
 * whose marker is set.
 */
export async function recover(event: FailureDestinationEvent): Promise<void> {
  await loadProfileRegistry();
  const fanOutId = event?.requestPayload?.fanOutId ?? '';
  const record = (fanOutId && TABLE ? await readFanOut(doc, TABLE, fanOutId) : null) as MarkedRecord | null;
  if (!record) return;
  // A COMPLETED FAN-OUT HAS ITS ANSWER, and a RECOVERED one whose fail-soft line landed has its own: only a settle neither
  // asked for (the coordinator or a recovery died before asking) is taken here.
  if (record.state === 'COMPLETED' || (record.state === 'RECOVERED' && record.recoveryPostedAt)) {
    if (!record.lockSettleAskedAt) await settleTerminal(record);
    return;
  }
  const because = event?.requestContext?.condition ?? event?.responseContext?.functionError ?? 'the coordinator failed';
  // A REPLY ALREADY POSTED IS THE ANSWER: the coordinator failed after delivering it, so the fan-out is completed as it stands,
  // its leaves recorded and its lock settled, and the placeholder is not touched again.
  if (record.state === 'COLLATING' && record.replyPostedAt) {
    if (!(await moveFanOut(doc, TABLE, fanOutId, 'COMPLETED', { replyMessageId: record.placeholderMessageId }))) return;
    try {
      // THE REPLY'S RECORD WAS WRITTEN BEFORE THE REPLY WAS POSTED, with the collation's tokens; rewriting it here would replace
      // them with none, so it is left as it is.
      await archiveFanOut({ ...archiveBase(record), rows: record.leaves ?? [], ending: 'completed' });
      console.warn('[fan-out] the coordinator failed after its reply was posted; the reply stands and the fan-out is completed', { fanOutId, because });
    } finally {
      await settleTerminal(record);
    }
    return;
  }
  // CLAIMED FIRST: only the recovery that moves the record posts, so a coordinator still finishing cannot race it. A record
  // already RECOVERED with no fail-soft line marked is one a recovery claimed and could not post to: this retry posts it.
  const leaves: FanOutLeaf[] = record.leaves?.length
    ? record.leaves
    : record.subtasks.map((s) => ({ key: s.key, status: 'failed', error: 'the fan-out did not finish' }));
  if (record.state !== 'RECOVERED'
    && !(await moveFanOut(doc, TABLE, fanOutId, 'RECOVERED', { recoveredBecause: String(because).slice(0, 200), leaves }))) return;
  try {
    adoptAssistantSession(await vendAssistantSession(fanOutId), 'turn');
    const words = await wordsOf(record).catch(() => ({}));
    // ITS RECORD FIRST, as the completed reply's is, so archival finds it when it archives the fail-soft reply.
    await writeFanOutReplyAnalytics({
      messageId: record.placeholderMessageId,
      channelArn: record.channelArn,
      // THE COLLATION, WHERE ONE RAN, PRICED AS THE COMPLETED REPLY'S RECORD PRICES IT: its tokens, its model time and its step.
      analytics: { ...replyAnalytics(record, keptCollateUsage(record), Date.now() - record.createdAt), fanOutRecovered: true },
      fanOut: { fanOutId, leaves },
    });
    await updateMessage(record.channelArn, record.placeholderMessageId, noticeLine(words, 'turnFailed'), record.botArn, 'final', { fanOutId });
    // MARKED ONLY ONCE POSTED: a post that threw leaves no marker, so the retried recovery posts the line again.
    await markOnce(fanOutId, 'recoveryPostedAt', ['RECOVERED']);
    // WHAT IS KNOWN OF A FAN-OUT THAT DID NOT FINISH is archived too: its subtasks and each leaf's row, no briefing or result.
    await archiveFanOut({ ...archiveBase(record), rows: leaves, ending: 'recovered' });
    console.warn('[fan-out] recovered: the fail-soft reply replaced the placeholder', { fanOutId, because });
  } finally {
    releaseAssistantSession();
    if (!record.lockSettleAskedAt) await settleTerminal(record);
  }
}
