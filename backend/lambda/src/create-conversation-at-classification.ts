/**
 * A CLASSIFICATION'S CONVERSATION CREATOR.
 *
 * One deployed per conversational classification, and the classification is the FUNCTION's
 * (`CREATOR_CLASSIFICATION`), never the request's. Its role can create, tag and assemble a conversation
 * of that classification only, as the service admin, so a request that names another classification is
 * refused here and would be refused by IAM besides.
 *
 * Invoked directly by the person-facing API (`create-conversation.ts`), which has already authenticated
 * the person, refused an admin-plane classification, bounded the TTL and checked the person's reach, and
 * which holds no Amazon Chime SDK grant on a conversation. This function decides nothing about the person; it
 * refuses only what is not its own to create.
 *
 * ── A PERSON'S CONVERSATION ───────────────────────────────────────────────────────────────────────
 *
 * The typed request the person-facing API sends: a new room with a generated id, with only that person in it.
 *
 * ── AND A VISITOR'S ───────────────────────────────────────────────────────────────────────────────
 *
 * A second request, `kind: 'guest'`, opens an anonymous visitor's conversation (`guest-visitor`). It is
 * sent by guest start, in the credential exchange, never by the person-facing API, and it is served only
 * by the creator of an outside classification (the guest's), the one whose stack grants that exchange
 * the invoke.
 *
 * ── AND THE VISITOR'S CONVERSATION'S EVENTS, AND ITS DELETION (DESIGN-PROCESSES section 14.2) ─────
 *
 * Three more, served only by an outside classification's creator, on a visitor's conversation of its own
 * classification (`isVisitorConversation`), and sent by a caller with a channel ARN and a person that caller read
 * from its own records, never from a body:
 *
 *  - `kind: 'registered'` names the visit's `registered` event to this classification's router, once the visitor
 *    registered (`guest-upgrade.ts`), with the visitor as its person.
 *  - `kind: 'became-person'` names `visit-became-person`, where the visit became a new account (a bind, or a claim
 *    whose account the claim link made), with that account as its person, after the person's record names the visit.
 *    Synchronous: the router's run, and any hand-off it puts, finish before this answers.
 *  - `kind: 'retire'` deletes the visitor's conversation.
 *
 * Each event carries platform values alone: the person, the path, when the visit started and how many messages it
 * holds, counted as the service admin up to a bound.
 */
import { SSMClient, GetParameterCommand } from '@aws-sdk/client-ssm';
import { isWarmUp, warmNext, type WarmUp } from './lib/warm-up.js';
import type { ExpirationCriterion } from '../../lib/config/conversation-types';
import type { Classification } from '../../lib/config/model-strategy';
import { defaultProfileRegistry as profiles } from '../../lib/profile-registry';
import {
  completeBoundContinuation,
  createConversationForGuest,
  createConversationForPerson,
  createConversationForSurfaceDirect,
  surfaceDirectChannelIdOf,
  SURFACE_DIRECT_PERSON_TAG,
  SURFACE_DIRECT_TAG,
  isVisitorConversation,
  retireVisitorConversation,
} from './lib/channel-creation.js';
import { creatorDirectAliasRefusal } from './lib/creator-callers.js';
import { DescribeChannelCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { countChannelMessages } from './lib/chime/history.js';
import { nameEventThroughRouter } from './lib/say-through-router.js';
import { MAX_VISIT_MESSAGES_COUNTED, VISIT_PATHS } from './lib/event-workflow.js';
import { primaryAssignmentOf } from './lib/conversation-primary.js';
import { conversationNameFor, conversationNameText, PLACEHOLDER_TITLE, type ConversationNameKind } from './lib/conversation-name.js';
import { loadMessageTemplateSet } from './lib/message-template-selection.js';
import { resolveServiceAdminBearer } from './lib/service-admin-bearer.js';
import { userArnFor } from './lib/person-arn.js';
import { chimeMessagingClient } from './lib/chime/clients.js';
import { GUEST_VISITOR_TYPE } from '../../lib/config/conversation-types';
import { type VisitRequest } from './lib/upgrade.js';
import { readChannelTags } from './lib/channel-classification.js';
import { loadProfileRegistry, useProfileRegistrySsmClient } from '../../lib/profile-registry';
import { BOUNDED_REQUEST_HANDLER } from './lib/bounded-request-handler.js';
import { useDefaultAgentsSsmClient } from './lib/default-agents.js';
import { useServiceAdminBearerSsmClient } from './lib/service-admin-bearer.js';
import { useChannelCreationMessagingClient } from './lib/channel-creation.js';
import { logPhaseTiming, phaseTimer, PrimedRead, runsInLambda, type PhaseTimer } from './lib/cold-path.js';
import { defaultDirectory } from './lib/membership-source.js';
import { personReaches } from './lib/email-clearance.js';

// ── ONE CLIENT PER SERVICE, SHARED BY EVERY MODULE THIS FUNCTION READS THROUGH ──────────────────────
//
// A cold container pays each client's first-call setup (middleware, endpoint rules, credentials, TLS) once
// per client, so the registry, the assignment records, the service admin's parameter and the channel flow
// are all read through this one SSM client, and the conversation is assembled through this one messaging
// client. Bounded, like the clients those modules build for themselves, and with the registry's adaptive
// retry, so the cold starts of a burst back off together.
const ssmClient = new SSMClient({ requestHandler: BOUNDED_REQUEST_HANDLER, retryMode: 'adaptive', maxAttempts: 6 });
const messaging = chimeMessagingClient({ requestHandler: BOUNDED_REQUEST_HANDLER });
useProfileRegistrySsmClient(ssmClient);
useDefaultAgentsSsmClient(ssmClient);
useServiceAdminBearerSsmClient(ssmClient);
useChannelCreationMessagingClient(messaging);
const APP_INSTANCE_ARN = process.env.APP_INSTANCE_ARN || '';
const CHANNEL_FLOW_ARN_PARAM = process.env.CHANNEL_FLOW_ARN_PARAM || '';
const CLASSIFICATION = (process.env.CREATOR_CLASSIFICATION || '').trim();

/** What the API hands over. `classification` is checked against this function's own, never adopted. */
export interface CreateAtClassificationRequest {
  kind?: 'typed';
  classification: string;
  userArn: string;
  /** What the person called it. Absent: the room opens unnamed, with the placeholder its first message replaces. */
  title?: string;
  modelId: string;
  modelName?: string;
  topic?: string;
  triggerContext?: string;
  expirationOverride?: { days: number; criterion: ExpirationCriterion };
}

/** A visitor's conversation, requested by guest start for the visitor it minted. */
export interface CreateGuestAtClassificationRequest {
  kind: 'guest';
  classification: string;
  userArn: string;
}

/**
 * A PERSON'S 1:1 WITH AN ASSISTANT, requested by a connector's person vend on that person's first top-level direct message to the
 * assistant's app, after it verified the message and admitted the person at this classification. The assistant must be this
 * classification's primary.
 */
export interface CreateDirectAtClassificationRequest {
  kind: 'direct';
  classification: string;
  userArn: string;
  assistant: string;
  surface: { connectorId: string; teamId: string; channelId: string; userId: string };
}

/** Why a direct request opens nothing, or null when its shape is one this creator serves. */
export function directRequestProblem(req: CreateDirectAtClassificationRequest, appInstanceArn: string): string | null {
  const s = req?.surface;
  if (!req?.userArn?.startsWith(userArnFor(appInstanceArn, '')) || !/^[a-z0-9][a-z0-9-]{0,47}$/.test(String(req.assistant ?? ''))) return 'userArn and assistant are required';
  if (!s || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(String(s.connectorId)) || !/^[TE][A-Z0-9]{2,31}$/.test(String(s.teamId))
    || !/^D[A-Z0-9]{2,31}$/.test(String(s.channelId)) || !/^[UW][A-Z0-9]{2,31}$/.test(String(s.userId))) return 'the surface conversation is named by its connector, workspace, direct channel and user';
  return null;
}

/** The visitor's conversation: a visit's event named, or the conversation retired (`lib/upgrade.ts`). */
export type VisitAtClassificationRequest = VisitRequest;

export type VisitAtClassificationResult =
  | { ok: true; /** A visit's event: whether the router ran a workflow on it. */ ran?: boolean }
  | { ok: false; code: 'CLASSIFICATION_MISMATCH' | 'SERVER_MISCONFIG' | 'INVALID_REQUEST' | 'NOT_A_VISIT' | 'NOT_NAMED' | 'RETIRE_FAILED'; error: string };

export type CreateAtClassificationResult =
  | { ok: true; channelArn: string; channelId: string; /** The name the room was created with, where the creator chose it. */ title?: string }
  | { ok: false; code: 'CLASSIFICATION_MISMATCH' | 'SERVER_MISCONFIG' | 'INVALID_REQUEST' | 'CONVERSATION_CREATION_FAILED' | 'NOT_THE_VEND' | 'DIRECT_ONLY' | 'NOT_CLEARED'; error: string };

let cachedFlowArn: string | null = null;

async function flowArn(): Promise<string> {
  if (cachedFlowArn !== null) return cachedFlowArn;
  if (!CHANNEL_FLOW_ARN_PARAM) return (cachedFlowArn = '');
  try {
    cachedFlowArn = (await ssmClient.send(new GetParameterCommand({ Name: CHANNEL_FLOW_ARN_PARAM }))).Parameter?.Value || '';
  } catch (err) {
    console.warn('[CreateConversationAtClassification] could not read the channel flow', { message: (err as Error)?.message });
    return '';
  }
  return cachedFlowArn;
}

// ── STARTED WHILE THE MODULE LOADS (lib/cold-path.ts) ───────────────────────────────────────────────
//
// Every creation needs the same three reads before it can act: the classification's primary assistant, the
// channel flow and the service admin. A cold container starts all three, and the registry the assignment
// records are parsed against, during Init, and the first request takes what is already in flight. The
// assignment read waits for the registry because a runtime assistant's record is read against it; the
// other two do not, so they run beside it. Each is taken once and only while fresh, then read through its
// own cache as before, and a priming that failed or found nothing is read again once.
const primedPrimary = new PrimedRead('primary assistant', async () => {
  await loadProfileRegistry();
  return primaryAssignmentOf(CLASSIFICATION);
});
const primedFlowArn = new PrimedRead('channel flow', flowArn, { unusable: (arn) => !arn });
const primedBearer = new PrimedRead('service admin', resolveServiceAdminBearer, { unusable: (arn) => !arn });

/** Start the reads every creation needs. Run at module load in a deployed function; exported for tests. */
export function primeColdPath(): void {
  if (!CLASSIFICATION || !APP_INSTANCE_ARN) return;
  primedPrimary.prime();
  primedFlowArn.prime();
  primedBearer.prime();
}
if (runsInLambda()) primeColdPath();

/**
 * The three reads every creation needs, each timed, and the room's name where the room is opened for a purpose. A
 * primary that cannot be read is `null`. The name's template read follows the primary (it is worded by the primary's
 * own templates) and runs beside the channel flow and service admin reads, so it adds no step of its own.
 */
function creationReads(timer: PhaseTimer, naming?: { kind: ConversationNameKind; typeKey: string }) {
  const primary = timer.time('primaryAssistant', () => primedPrimary.get()).catch(() => null);
  return Promise.all([
    primary,
    timer.time('channelFlow', () => primedFlowArn.get()),
    timer.time('serviceAdmin', () => primedBearer.get()),
    naming ? primary.then((p) => roomName(naming.kind, naming.typeKey, p?.assistant, timer)) : Promise.resolve(''),
  ]);
}

/**
 * THE NAME A ROOM THIS CREATOR OPENS FOR A PURPOSE IS CREATED WITH (`conversation-name.ts`): the type's own `name`, else
 * the `conversation-name` template's section for the kind of room, worded by the room's assistant's templates, then the
 * classification's, then the shipped one. A store that cannot be read leaves the shipped wording, never the creation.
 */
async function roomName(kind: ConversationNameKind, typeKey: string, assistant: string | undefined, timer: PhaseTimer): Promise<string> {
  const templates = await timer.time('nameTemplates', () => loadMessageTemplateSet({ classification: CLASSIFICATION, ...(assistant ? { assistant } : {}) }))
    .catch((err) => {
      console.warn('[CreateConversationAtClassification] the room\'s name templates could not be read; the shipped wording names it', { err: (err as Error)?.name });
      return undefined;
    });
  return conversationNameFor({ kind, typeKey, ...(templates ? { words: { templates } } : {}) });
}

/** True until this container has served its first request. */
let coldContainer = true;

type InvokeContext = { invokedFunctionArn?: string };
export function handler(req: CreateGuestAtClassificationRequest, context?: InvokeContext): Promise<CreateAtClassificationResult>;
export function handler(req: CreateDirectAtClassificationRequest, context?: InvokeContext): Promise<CreateAtClassificationResult>;
export function handler(req: VisitAtClassificationRequest, context?: InvokeContext): Promise<VisitAtClassificationResult>;
export function handler(req: CreateAtClassificationRequest, context?: InvokeContext): Promise<CreateAtClassificationResult>;
export function handler(req: WarmUp, context?: InvokeContext): Promise<{ warmed: true }>;
export async function handler(
  req: WarmUp | CreateAtClassificationRequest | CreateGuestAtClassificationRequest | CreateDirectAtClassificationRequest | VisitAtClassificationRequest,
  context?: InvokeContext,
): Promise<CreateAtClassificationResult | VisitAtClassificationResult | { warmed: true }> {
  // A VISITOR'S PATH WARMED (lib/warm-up.ts): the registry a creation reads first is loaded, and the warm-up goes on to
  // this classification's assistant's handler. Nothing is created, and nothing about a person is read.
  if (isWarmUp(req)) {
    coldContainer = false;
    await loadProfileRegistry().catch(() => undefined);
    await warmNext(process.env.WARM_UP_TARGET);
    return { warmed: true };
  }
  const timer = phaseTimer();
  const cold = coldContainer;
  coldContainer = false;
  let result: CreateAtClassificationResult | VisitAtClassificationResult | undefined;
  try {
    // A 1:1 OPEN COMES THROUGH THE DIRECT-OPEN ALIAS, WHICH SERVES NOTHING ELSE (`creator-callers.ts`): the person vend's role is granted
    // that alias alone, so a vend asks for a 1:1 and no other operation. Refused before anything is read.
    const aliasRefusal = creatorDirectAliasRefusal(req?.kind === 'direct', context?.invokedFunctionArn);
    if (aliasRefusal) {
      console.error('[CreateConversationAtClassification][SecurityEvent] refused an invoke through the wrong alias', { kind: req?.kind ?? 'typed', refusal: aliasRefusal });
      result = { ok: false, code: aliasRefusal, error: aliasRefusal === 'NOT_THE_VEND' ? 'a 1:1 is opened through the direct-open alias alone' : 'the direct-open alias opens a 1:1 alone' };
      return result;
    }
    // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
    await timer.time('registry', async () => { await loadProfileRegistry(); });
    result = await dispatch(req, timer);
    return result;
  } finally {
    logPhaseTiming('conversation-creator', timer, {
      cold,
      kind: req?.kind ?? 'typed',
      classification: CLASSIFICATION,
      ok: result?.ok ?? false,
      ...(result && !result.ok ? { code: result.code } : {}),
    });
  }
}

async function dispatch(
  req: CreateAtClassificationRequest | CreateGuestAtClassificationRequest | CreateDirectAtClassificationRequest | VisitAtClassificationRequest,
  timer: PhaseTimer,
): Promise<CreateAtClassificationResult | VisitAtClassificationResult> {
  // A FUNCTION WITH NO CLASSIFICATION, OR AN ADMIN-PLANE ONE, CREATES NOTHING. The stack builds one per
  // conversational classification, so either is a deployment fault.
  if (!CLASSIFICATION || !profiles.isConversational(CLASSIFICATION) || !APP_INSTANCE_ARN) {
    console.error('[CreateConversationAtClassification] not configured', { classification: CLASSIFICATION });
    return { ok: false, code: 'SERVER_MISCONFIG', error: 'this creator is not configured for a conversational classification' };
  }
  // THE REQUEST NAMES THE CLASSIFICATION IT WANTS, AND IT MUST BE THIS ONE. Dispatch chose this function
  // by that value, so a mismatch is a dispatch fault or a forged call; either way nothing is created.
  if (req?.classification !== CLASSIFICATION) {
    console.error('[CreateConversationAtClassification][SecurityEvent] refused a request for another classification', {
      own: CLASSIFICATION, requested: req?.classification,
    });
    return { ok: false, code: 'CLASSIFICATION_MISMATCH', error: `this creator creates ${CLASSIFICATION} conversations only` };
  }
  if (req.kind === 'guest') return createGuestConversation(req, timer);
  if (req.kind === 'direct') return createDirectConversation(req, timer);
  if (req.kind === 'registered' || req.kind === 'became-person' || req.kind === 'retire') return visitRequest(req);
  // AN ORDINARY CREATE NAMES NO KIND, so a kind this creator does not serve opens nothing.
  if ((req as { kind?: unknown }).kind !== undefined) return { ok: false, code: 'INVALID_REQUEST', error: 'this creator does not serve that kind of request' };
  return createTypedConversation(req as CreateAtClassificationRequest, timer);
}

// ── THE VISITOR'S CONVERSATION: ITS EVENTS, AND ITS DELETION ─────────────────────────────────────

/**
 * WHAT A VISIT'S EVENT CARRIES BESIDE ITS PERSON AND PATH, read as the service admin: when the visitor's conversation was created,
 * and how many messages it holds, counted up to `MAX_VISIT_MESSAGES_COUNTED`. Either that cannot be read is left out (tenet D5).
 */
async function visitFacts(channelArn: string, bearerArn: string): Promise<{ visitStartedAt?: string; messages?: number }> {
  const started = await messaging.send(new DescribeChannelCommand({ ChannelArn: channelArn, ChimeBearer: bearerArn }))
    .then((r) => r.Channel?.CreatedTimestamp?.toISOString(), () => undefined);
  const messages = await countChannelMessages(messaging, channelArn, bearerArn, MAX_VISIT_MESSAGES_COUNTED).catch(() => undefined);
  return { ...(started ? { visitStartedAt: started } : {}), ...(messages !== undefined ? { messages } : {}) };
}

async function visitRequest(req: VisitAtClassificationRequest): Promise<VisitAtClassificationResult> {
  const channelArn = String(req.channelArn || '');
  if (!channelArn.startsWith(`${APP_INSTANCE_ARN}/channel/`)) return { ok: false, code: 'INVALID_REQUEST', error: 'channelArn names a conversation of this instance' };
  // ONLY AN OUTSIDE CLASSIFICATION'S CREATOR, ON A VISITOR'S CONVERSATION OF ITS OWN CLASSIFICATION.
  if (!profiles.outsideClassificationValues().includes(CLASSIFICATION)) {
    console.error('[CreateConversationAtClassification][SecurityEvent] a visit request reached a members classification\'s creator', { classification: CLASSIFICATION, kind: req.kind });
    return { ok: false, code: 'CLASSIFICATION_MISMATCH', error: 'this creator holds no visitor\'s conversation' };
  }
  const naming = req.kind === 'registered' || req.kind === 'became-person';
  if (naming && (typeof req.personArn !== 'string' || !req.personArn.startsWith(userArnFor(APP_INSTANCE_ARN, '')) || !(VISIT_PATHS as readonly unknown[]).includes(req.path))) {
    return { ok: false, code: 'INVALID_REQUEST', error: 'a visit\'s event names its person, an AppInstanceUser of this instance, and its path' };
  }
  try {
    const bearerArn = await resolveServiceAdminBearer();
    if (!bearerArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no service admin is configured' };
    if (req.kind === 'retire') {
      await retireVisitorConversation(messaging, { appInstanceArn: APP_INSTANCE_ARN, channelArn, classification: CLASSIFICATION, bearerArn });
      console.log(JSON.stringify({ _auditEvent: 'visitor_conversation_retired', channelArn, classification: CLASSIFICATION }));
      return { ok: true };
    }
    if (!(await isVisitorConversation(messaging, { appInstanceArn: APP_INSTANCE_ARN, channelArn, classification: CLASSIFICATION }))) {
      console.error('[CreateConversationAtClassification][SecurityEvent] a visit\'s event was asked of a conversation that is not a visit of this classification', { channelArn, kind: req.kind });
      return { ok: false, code: 'NOT_A_VISIT', error: 'only a visitor\'s conversation of this classification names a visit\'s event' };
    }
    const facts = await visitFacts(channelArn, bearerArn);
    const out = await nameEventThroughRouter(CLASSIFICATION, {
      event: req.kind === 'registered' ? 'registered' : 'visit-became-person', channelArn, personArn: req.personArn!, path: req.path!, ...facts,
    });
    console.log(JSON.stringify({ _auditEvent: 'visit_event_named', kind: req.kind, channelArn, classification: CLASSIFICATION, ran: out.ran, ...(out.reason ? { reason: out.reason } : {}) }));
    return { ok: true, ran: out.ran };
  } catch (err) {
    console.warn('[CreateConversationAtClassification] the visit request could not be served', { kind: req.kind, err: (err as Error)?.name || (err as Error)?.message });
    return req.kind === 'retire'
      ? { ok: false, code: 'RETIRE_FAILED', error: (err as Error)?.message || 'the conversation could not be deleted' }
      : { ok: false, code: 'NOT_NAMED', error: (err as Error)?.message || 'the visit\'s event could not be named' };
  }
}

async function createTypedConversation(req: CreateAtClassificationRequest, timer: PhaseTimer): Promise<CreateAtClassificationResult> {
  // The person is an AppInstanceUser of this instance; the API composed the ARN from the JWT's `sub`.
  if (!req.userArn?.startsWith(userArnFor(APP_INSTANCE_ARN, '')) || !req.modelId) {
    return { ok: false, code: 'INVALID_REQUEST', error: 'userArn and modelId are required' };
  }
  // A ROOM ASKED FOR WITH NO TITLE OPENS UNNAMED: the server writes the platform's placeholder, which the first message
  // replaces (`conversation-name.ts`). A client never sends the placeholder itself, so its language cannot decide it.
  const title = conversationNameText(typeof req.title === 'string' ? req.title : '') || PLACEHOLDER_TITLE;
  try {
    const [primary, channelFlowArn, creatorBearerArn] = await creationReads(timer);
    const botArn = primary?.botArn || '';
    if (!botArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no assistant is published for this classification' };
    // NO SERVICE ADMIN, NO CONVERSATION (step 33): never created as an assistant instead.
    if (!creatorBearerArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no service admin is configured to create conversations' };
    const created = await createConversationForPerson({
      appInstanceArn: APP_INSTANCE_ARN,
      botArn,
      userArn: req.userArn,
      classification: CLASSIFICATION as Classification,
      title,
      modelId: String(req.modelId),
      modelName: req.modelName,
      topic: req.topic,
      triggerContext: req.triggerContext,
      channelFlowArn,
      expirationOverride: req.expirationOverride,
      creatorBearerArn,
      timer,
    });
    return { ok: true, channelArn: created.channelArn, channelId: created.channelId, title };
  } catch (err) {
    console.error('[CreateConversationAtClassification] creation failed', { message: (err as Error)?.message });
    return { ok: false, code: 'CONVERSATION_CREATION_FAILED', error: (err as Error)?.message || 'creation failed' };
  }
}

// ── A VISITOR'S CONVERSATION ─────────────────────────────────────────────────────────────────────

async function createGuestConversation(req: CreateGuestAtClassificationRequest, timer: PhaseTimer): Promise<CreateAtClassificationResult> {
  // ONLY AN OUTSIDE CLASSIFICATION'S CREATOR OPENS A VISITOR'S CONVERSATION.
  if (!profiles.outsideClassificationValues().includes(CLASSIFICATION)) {
    console.error('[CreateConversationAtClassification][SecurityEvent] a visitor request reached a members classification\'s creator', { classification: CLASSIFICATION });
    return { ok: false, code: 'CLASSIFICATION_MISMATCH', error: `this creator does not open visitors' conversations` };
  }
  if (!req.userArn?.startsWith(userArnFor(APP_INSTANCE_ARN, ''))) return { ok: false, code: 'INVALID_REQUEST', error: 'userArn is required' };
  try {
    const [primary, channelFlowArn, creatorBearerArn, name] = await creationReads(timer, { kind: 'visitor', typeKey: GUEST_VISITOR_TYPE });
    const botArn = primary?.botArn || '';
    if (!botArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no assistant is published for this classification' };
    if (!creatorBearerArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no service admin is configured to create conversations' };
    if (!channelFlowArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no channel flow is published, so the conversation could not be addressed' };
    const modelId = profiles.profileFor(CLASSIFICATION)?.modelKey || '';
    const created = await createConversationForGuest({
      name,
      appInstanceArn: APP_INSTANCE_ARN,
      botArn,
      userArn: req.userArn,
      classification: CLASSIFICATION as Classification,
      modelId,
      channelFlowArn,
      creatorBearerArn,
      timer,
    });
    return { ok: true, channelArn: created.channelArn, channelId: created.channelId };
  } catch (err) {
    console.error('[CreateConversationAtClassification] the visitor\'s conversation could not be created', { message: (err as Error)?.message });
    return { ok: false, code: 'CONVERSATION_CREATION_FAILED', error: (err as Error)?.message || 'creation failed' };
  }
}

// ── A PERSON'S 1:1 FROM A CLIENT SURFACE ────────────────────────────────────────────────────────

async function createDirectConversation(req: CreateDirectAtClassificationRequest, timer: PhaseTimer): Promise<CreateAtClassificationResult> {
  // A MEMBERS CLASSIFICATION ALONE: a visitor's conversation is opened by guest start.
  if (profiles.outsideClassificationValues().includes(CLASSIFICATION)) return { ok: false, code: 'CLASSIFICATION_MISMATCH', error: 'this creator does not open direct conversations' };
  const problem = directRequestProblem(req, APP_INSTANCE_ARN);
  if (problem) return { ok: false, code: 'INVALID_REQUEST', error: problem };
  const s = req.surface;
  const channelId = surfaceDirectChannelIdOf(s.connectorId, s.teamId, s.channelId);
  const channelArn = `${APP_INSTANCE_ARN}/channel/${channelId}`;
  try {
    const [primary, channelFlowArn, creatorBearerArn] = await creationReads(timer);
    const botArn = primary?.botArn || '';
    if (!botArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no assistant is published for this classification' };
    // THE CLASSIFICATION'S PRIMARY ALONE holds a 1:1: a direct message to another assistant's app opens nothing.
    if (primary?.assistant !== req.assistant) return { ok: false, code: 'INVALID_REQUEST', error: 'only the classification\'s primary assistant opens a direct conversation' };
    if (!creatorBearerArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no service admin is configured to create conversations' };
    if (!channelFlowArn) return { ok: false, code: 'SERVER_MISCONFIG', error: 'no channel flow is published, so the conversation could not be addressed' };
    // CLEARED HERE, read now, not only where the caller admitted the person: a person whose clearance does not reach this
    // classification, or cannot be read, is never added.
    const reach = await personReaches(defaultDirectory(), req.userArn, CLASSIFICATION).catch(() => 'clearance-unresolved' as const);
    if (reach !== 'cleared') return { ok: false, code: 'NOT_CLEARED', error: 'the person is not cleared for this classification' };
    try {
      const created = await createConversationForSurfaceDirect({
        appInstanceArn: APP_INSTANCE_ARN, botArn, userArn: req.userArn, classification: CLASSIFICATION as Classification, surface: s,
        title: PLACEHOLDER_TITLE, modelId: profiles.profileFor(CLASSIFICATION)?.modelKey || '', channelFlowArn, creatorBearerArn, timer,
      });
      return { ok: true, channelArn: created.channelArn || channelArn, channelId };
    } catch (err) {
      if ((err as { name?: string }).name !== 'ConflictException') throw err;
    }
    // IT EXISTS: a retried request. Re-opened only when its tags, which only a creator writes, name this surface conversation and person.
    const tags = await readChannelTags(messaging, channelArn);
    if (tags[SURFACE_DIRECT_TAG] !== `${s.connectorId}/${s.teamId}/${s.channelId}/${s.userId}` || tags[SURFACE_DIRECT_PERSON_TAG] !== req.userArn) {
      console.error('[CreateConversationAtClassification][SecurityEvent] a direct channel id names a conversation that is not this one', { channelArn });
      return { ok: false, code: 'CONVERSATION_CREATION_FAILED', error: 'the direct channel names another conversation' };
    }
    await completeBoundContinuation({ channelArn, botArn, userArn: req.userArn, bearerArn: creatorBearerArn, channelFlowArn });
    return { ok: true, channelArn, channelId };
  } catch (err) {
    console.error('[CreateConversationAtClassification] a direct conversation could not be opened', { message: (err as Error)?.message });
    return { ok: false, code: 'CONVERSATION_CREATION_FAILED', error: (err as Error)?.message || 'creation failed' };
  }
}
