/**
 * The router's reads of a conversation: its classification, its metadata, its members and their names.
 *
 * The classification is read from the conversation's immutable tag on the router's own role, and a
 * read the router was refused is recorded for the turn rather than cached, so a refusal never becomes
 * a confident empty answer for the container's warm life.
 */
import { DescribeChannelCommand, ListChannelMembershipsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { isAccessDenial } from '../access-denial.js';
import { isAssistantArn } from '../assistant-handover.js';
import { defaultDirectory } from '../membership-source.js';
import { defaultProfileRegistry as profiles } from '../../../../lib/profile-registry';
import { CLASSIFICATION_TAG, conversationClosedTo, readChannelClassificationTag, readChannelTags } from '../channel-classification.js';
import { type WaitingWorkDecision, classifierPlacement } from '../task-continuity.js';
import { getParticipantContext } from '../channel-context-client.js';
import { type RoomNamingMemory } from '../room-naming.js';
import { participantContextFor, type ParticipantContext } from '../participant-shape.js';
import { isPersonArn, personIdFromArn } from '../person-arn.js';
import { parseChannelMetadata } from '../chime/channel-meta.js';
import { STATIC_CLASSIFICATION, chimeClient, routerRoleChimeClient, channelClassificationCache } from './router-env.js';

/**
 * Channels THIS TURN has been refused on.
 *
 * NOT a cache. `resolveChannelMetadata` and `getMemberArns` return a default on failure; if they
 * cached it, a refusal would become a confident empty document for the container's whole warm life.
 * So they do NOT cache on refusal, and record it here instead, where it means "refused" rather than
 * "empty".
 *
 * ── IT IS CLEARED EVERY INVOCATION, AND THE REASONING THAT SAID OTHERWISE WAS WRONG ──────────────
 *
 * This was kept for the container's life, on the grounds that both operands are immutable: the
 * channel's `classification` tag cannot be changed by `UpdateChannel`, and this handler's own
 * classification is fixed at deploy. Both facts are true and the conclusion still does not follow,
 * because the INPUT is not the tag comparison, it is `isAccessDenial`, which matches any 403 or
 * `ForbiddenException` - and Amazon Chime SDK raises `ForbiddenException` for membership propagation
 * lag, a genuinely transient condition (review, 2026-09-17).
 *
 * So one racy first read after a bot is added would have silenced the assistant in that conversation
 * for the container's whole warm life, every later turn short-circuiting to silence and emitting a
 * SecurityEvent that names a boundary violation which is not happening. A sticky wrong answer, and
 * the kind that looks like the product is broken rather than like a bug.
 *
 * Per-invocation costs nothing worth having: the reads that populate it happen on the turn anyway,
 * a genuine refusal still ends THIS turn, and the next turn simply asks again. It also bounds the
 * set, which had no eviction.
 */
export const refusedChannelReads = new Set<string>();

/** Whether the classification boundary has refused this container a read of this channel. */
/**
 * What the intent classification COST, for the analytics record.
 *
 * Captured by `intent-classifier.ts` since it was written, read by this handler, and until now
 * written to a console.log and nowhere else - so the cost surface covered the ANSWER and could not
 * have covered more. Most turns pay for this call; on a deployment with heavy fast-path coverage most
 * do not, and the difference is exactly what an operator comparing two intents needs to see.
 *
 * ALL THREE OR NONE. A token count without the model that consumed it cannot be priced, because the
 * classifier is per-profile configurable - two deployments with identical counts can pay ten times
 * differently. Emitting tokens alone would put an unpriceable number in a cost column.
 *
 * ABSENT, NOT ZERO, on a turn that asked no model. Zero would make the classifier look cheaper the
 * more often it is skipped rather than rarer, which is the defect `classifier_ms` already documents.
 */
export function classifierSpendFields(classification: {
  classifierTokensIn?: number;
  classifierTokensOut?: number;
  classifierModelId?: string;
}): Record<string, number | string> {
  const { classifierTokensIn: tin, classifierTokensOut: tout, classifierModelId: model } = classification;
  if (typeof tin !== 'number' || typeof tout !== 'number' || !model) return {};
  return { classifierTokensIn: tin, classifierTokensOut: tout, classifierModel: model };
}

export function channelReadWasRefused(channelArn: string): boolean {
  return refusedChannelReads.has(channelArn);
}

export async function resolveChannelClassification(channelArn: string, botArn: string): Promise<string> {
  // THE VALUE IS STILL THIS HANDLER'S OWN, AND THAT IS NOW CORRECT BY CONSTRUCTION RATHER THAN BY
  // FAITH. The old comment here said "the handler IS the classification - no discovery needed", which
  // was true only if membership is perfectly enforced. It is not: the app-instance administrator can
  // put any assistant in any room, and on 2026-09-17 doing exactly that let a premium router run a
  // full turn in a basic-tagged conversation.
  //
  // What makes the value right is not a discovery, it is a REFUSAL. This performs the channel read
  // that a flow-entry turn might otherwise never make before the model runs, so that IAM gets to
  // decide first. If the boundary allows the read, this handler's classification and the room's agree
  // - that is what being allowed means, since the grant is exactly-own on the room's tag. If it
  // refuses, the caller ends the turn.
  //
  // NO NEW API CALL. `resolveChannelMetadata` is already a `DescribeChannel`, already exactly-own,
  // and already memoized per channel per container, so on every path that reads metadata this is
  // free, and on the flow path it is the one read that was missing.
  if (STATIC_CLASSIFICATION) {
    await resolveChannelMetadata(channelArn, botArn);
    return STATIC_CLASSIFICATION;
  }
  if (channelClassificationCache.has(channelArn)) return channelClassificationCache.get(channelArn)!;
  const classification = await resolveChannelClassificationTag(channelArn);
  if (classification === undefined) {
    // Not cached: an unreadable tag is a condition of this moment, and caching it would make one
    // throttled read decide every later turn in this channel for the container's whole life. The
    // caller refuses this turn through the same path a denial takes.
    refusedChannelReads.add(channelArn);
    // The value is never used: the caller checks `channelReadWasRefused` on the next line and ends
    // the turn. Returning this handler's own classification rather than a floor keeps the type honest
    // without inventing a room classification nobody read.
    return STATIC_CLASSIFICATION;
  }
  channelClassificationCache.set(channelArn, classification);
  return classification;
}

/**
 * The served classification keys on the channel's IMMUTABLE `classification` TAG — the same
 * signal the IAM Layer-1 boundary enforces (agent-classification-common.classificationChannelScopedAllow,
 * `aws:ResourceTag/classification`). We deliberately do NOT trust `metadata.modelTier`:
 * channel Metadata is mutable via `chime:UpdateChannel` (the owner `rename` cap), so
 * keying the served classification on it would let a channel moderator raise the classification a
 * FEDERATED user is served at (the federated path takes `userClearance = channelClassification` with no min-cap).
 * The `classification` tag cannot be changed by UpdateChannel, so it is tamper-proof.
 * Returns `undefined` when the tag is absent, invalid, or unreadable - it does NOT fail closed to the
 * floor any more (ADR-045 decision 2). On this handler the floor is not a safe answer: it is another
 * classification's value, and serving a turn at it is the defect rather than the mitigation. The only
 * caller is `resolveChannelClassification`, which is reached solely on a deployment that does not set
 * `CLASSIFICATION`, and it refuses on `undefined`.
 */
export async function resolveChannelClassificationTag(channelArn: string): Promise<string | undefined> {
  return readChannelClassificationTag(routerRoleChimeClient, channelArn, '[Router]');
}

/**
 * WHETHER THE CLASSIFIER'S DECISION SETS A WAITING TASK ASIDE, where it was offered the task (`classifierPlacement`), or
 * undefined where it was not and the structural rule decides. A placement elsewhere that names the waiting task's own work
 * is that task: the classifier answered with the work's label rather than its place, and the task is continued rather than
 * a second one of its kind opened beside it. Only where it named no place: a message the classifier placed in one offered
 * task is that task's, never another of its kind.
 */
export function placementSetsAside(
  decision: WaitingWorkDecision, task: { taskId?: string; taskType?: string }, turn: { opens?: string; keptHere: string },
): boolean | undefined {
  const placed = classifierPlacement(decision, task.taskId);
  if (!placed) return undefined;
  const sameWork = !decision.continuesTask && !!task.taskType && (turn.opens === task.taskType || turn.keptHere === task.taskType);
  return placed === 'elsewhere' && !sameWork;
}

/**
 * A conversation's classification by its immutable tag, read as the router's own role, for a caller that is retried: a
 * read that fails throws, and undefined means only that the tag names no known classification.
 */
export async function classificationTagOf(channelArn: string): Promise<string | undefined> {
  const tag = (await readChannelTags(routerRoleChimeClient, channelArn))[CLASSIFICATION_TAG];
  return profiles.isKnownClassification(tag) ? profiles.resolveClassification(tag) : undefined;
}

/** Pull the channel's full Metadata JSON (modelTier, topic, triggerContext,
 *  createdBy, etc.). Cached per-channel for the Lambda's warm life so the
 *  WelcomeIntent path doesn't double the Chime calls already done for
 *  classification resolution. Returns {} on error -- the caller must default. */
const channelMetaCache = new Map<string, Record<string, unknown>>();

/**
 * The channel's NAME as the same read saw it, per channel per container. Read only to skip asking a room's assistant to
 * name a room that already has a name: a name never returns to the placeholder, so a stale read can cost one claim and
 * never a rename (the rename reads the name itself before it writes). A claim taken over after a lapse reads it again
 * (`currentName` below), so the cache follows the rename that run made.
 */
export const channelNameCache = new Map<string, string>();

/** What this container knows about each room's naming (`room-naming.ts`): named, or in hand until its claim lapses. */
export const roomNamingMemory: RoomNamingMemory = new Map();

export async function resolveChannelMetadata(channelArn: string, botArn: string, forceRefresh = false): Promise<Record<string, unknown>> {
  if (!forceRefresh && channelMetaCache.has(channelArn)) return channelMetaCache.get(channelArn)!;
  try {
    const resp = await chimeClient.send(new DescribeChannelCommand({
      ChannelArn: channelArn,
      ChimeBearer: botArn,
    }));
    const meta = parseChannelMetadata(resp.Channel?.Metadata);
    if (!meta) console.warn('[Router] Failed to read channel metadata: it is not a JSON object');
    channelMetaCache.set(channelArn, meta ?? {});
    if (typeof resp.Channel?.Name === 'string') channelNameCache.set(channelArn, resp.Channel.Name);
    return meta ?? {};
  } catch (err) {
    // A REFUSAL IS NOT AN EMPTY METADATA DOCUMENT, and it must not be cached as one. Caching `{}`
    // here would make the refusal sticky for the container's whole warm life, so every later turn in
    // this channel would read a confident empty document instead of probing the boundary again
    // (ADR-045 decision 1). The caller learns about it from `channelReadWasRefused`.
    if (isAccessDenial(err)) {
      console.error('[Router][SecurityEvent] DescribeChannel REFUSED by the channel classification boundary', {
        channelArn, assistant: STATIC_CLASSIFICATION, bot: botArn.split('/').pop(), error: (err as { name?: string })?.name,
      });
      refusedChannelReads.add(channelArn);
      return {};
    }
    // A READ THAT FAILED FOR ANY OTHER REASON IS NOT CACHED EITHER: this read is the classification boundary's probe, so the next
    // turn in this channel probes again rather than skipping the boundary on a remembered empty document.
    console.warn('[Router] Failed to read channel metadata:', err);
    return {};
  }
}

/** ALL of the channel's member ARNs, read live from Chime membership - the authoritative source,
 *  not a copy in channel metadata. Cached for the Lambda's warm life. Returns [] on error.
 *
 *  ONE READ SERVES BOTH SHAPES. Humans carry `/user/` and app-instance bots carry `/bot/`, and this
 *  used to discard the bots at read time. `/stop` needs to know how many assistants share the room
 *  before it can say which one a stop was aimed at, and paying a second `ListChannelMemberships` for
 *  a discriminator the first response already carried would be a new Chime call on the escape hatch's
 *  own path. Cache the response, filter at the call site. */
const memberArnsCache = new Map<string, string[]>();

async function getMemberArns(channelArn: string, bearerArn: string): Promise<string[]> {
  if (memberArnsCache.has(channelArn)) return memberArnsCache.get(channelArn)!;
  try {
    const arns: string[] = [];
    let nextToken: string | undefined;
    do {
      const resp = await chimeClient.send(new ListChannelMembershipsCommand({
        ChannelArn: channelArn,
        ChimeBearer: bearerArn,
        MaxResults: 50,
        NextToken: nextToken,
      }));
      for (const m of resp.ChannelMemberships || []) {
        const arn = m.Member?.Arn || '';
        if (arn) arns.push(arn);
      }
      nextToken = resp.NextToken;
    } while (nextToken);
    memberArnsCache.set(channelArn, arns);
    return arns;
  } catch (err) {
    // As above: an empty roster and a refused one mean opposite things. `[]` says "nobody is in this
    // room", which every caller reads as a fact about the conversation rather than as a fact about
    // this assistant's right to be in it.
    if (isAccessDenial(err)) {
      console.error('[Router][SecurityEvent] ListChannelMemberships REFUSED by the channel classification boundary', {
        channelArn, assistant: STATIC_CLASSIFICATION,
      });
      refusedChannelReads.add(channelArn);
      return [];
    }
    console.warn('[Router] Failed to list channel members:', err);
    return [];
  }
}

/** The channel's HUMAN member ARNs. */
export async function getHumanMemberArns(channelArn: string, bearerArn: string): Promise<string[]> {
  return (await getMemberArns(channelArn, bearerArn)).filter(isPersonArn);
}

/** How many assistants share this conversation. See `lib/stop-target.ts` for why `/stop` asks. */
export async function countAssistantsInChannel(channelArn: string, bearerArn: string): Promise<number> {
  return (await getMemberArns(channelArn, bearerArn)).filter(isAssistantArn).length;
}

/** Count of human members. Used by the WelcomeIntent path to greet gracefully: a fresh
 *  1:1 (owner only) gets a name-personalised welcome; a multi-member channel gets a
 *  generic welcome, since the system WelcomeIntent event names no joiner. */
async function countHumanMembers(channelArn: string, bearerArn: string): Promise<number> {
  return (await getHumanMemberArns(channelArn, bearerArn)).length;
}

/** The sub of the SOLE human member (a 1:1 channel's owner), read from Chime membership
 *  — the authoritative "who owns this channel", replacing the metadata `createdBy` copy.
 *  Returns '' unless there is exactly one human member (so a shared channel never
 *  personalises to the wrong person). */
async function soleHumanMemberSub(channelArn: string, bearerArn: string): Promise<string> {
  const arns = await getHumanMemberArns(channelArn, bearerArn);
  return arns.length === 1 ? (personIdFromArn(arns[0]) || '') : '';
}

/**
 * The conversation's participant SHAPE for the once-per-user onboarding gate
 * (SPEC-USER-PROFILE-AND-ONBOARDING §2).
 *
 * Read from the server-only context store, which the creating path wrote BEFORE the channel existed. That
 * ordering is what makes this answer trustworthy at `WelcomeIntent`: the assistant is added to the channel BY
 * creation (it is the acting bearer), so there is no window afterwards, and a strongly consistent read of a
 * completed write cannot miss it.
 *
 * This REPLACES a five-attempt retry loop over two eventually-consistent Chime reads. That loop existed
 * because a single read missed the creator roughly 30% of the time inside the WelcomeIntent window, and a
 * miss fell open to starting the intake - RE-ONBOARDING a user who had already completed it, which is the
 * precise defect the gate exists to prevent. There is nothing left to retry across.
 *
 * Returns null when NOTHING was recorded (a legacy channel, or a failed write), which is deliberately
 * distinct from a recorded `none`. Null means "fall back and read live membership"; `none` is a positive
 * statement that the conversation has no human members, which is the steady state for an alert-initiated
 * conversation and not a race to wait out.
 */
export async function resolveParticipants(
  channelArn: string,
  bearerArn: string,
): Promise<{ ctx: ParticipantContext; source: 'pre-creation' | 'live-membership' }> {
  const recorded = await getParticipantContext(channelArn);
  if (recorded) return { ctx: recorded, source: 'pre-creation' };

  // Legacy channel: no pre-creation row. Live membership is correct for these - their welcome fired long ago,
  // so nothing is racing now.
  const arns = await getHumanMemberArns(channelArn, bearerArn);
  return {
    ctx: participantContextFor(arns.map((a) => personIdFromArn(a) || '')),
    source: 'live-membership',
  };
}

/**
 * A person's display name, for a greeting: through the one directory (`Directory.displayNameFor`,
 * `lib/membership-source.ts`), which reaches the person's subject in whichever trusted directory holds
 * it through `Identities`. Cached there per warm container. 'there' when nobody names them, which the
 * processor treats as "no name"; never throws, so a directory blip costs a greeting nothing worse.
 */
export async function resolveUserName(personArn: string): Promise<string> {
  if (!personArn) return 'there';
  return (await defaultDirectory().displayNameFor(personArn)) || 'there';
}

/**
 * Display name for ONE conversation member, for the participant roster the prompt grounds on.
 *
 * Undefined rather than a placeholder: an unresolved member still belongs in the roster (they ARE in
 * the conversation), and a name of 'there' or 'Member' rendered into the system prompt would be the
 * assistant stating something about a person that nobody told it.
 */
export async function resolveMemberName(memberArn: string): Promise<string | undefined> {
  if (!memberArn) return undefined;
  return (await defaultDirectory().displayNameFor(memberArn)) || undefined;
}


/**
 * WHY THE ROUTER ACTS IN NO CONVERSATION BUT THIS CLASSIFICATION'S OPEN ONES (`conversationClosedTo`, the one rule), in the
 * words a refusal logs: tags that could not be read, another classification, or archived. Undefined where it may act.
 */
export function roomRefusal(tags: Record<string, string | undefined> | null | undefined, noun: 'conversation' | 'room' = 'conversation'): string | undefined {
  return closedRefusal(conversationClosedTo(tags, STATIC_CLASSIFICATION), noun);
}


/** The refusal a conversation's closed reason (`conversationClosedTo`) is logged as; undefined where it is open. */
export function closedRefusal(closed: ReturnType<typeof conversationClosedTo>, noun: 'conversation' | 'room' = 'conversation'): string | undefined {
  if (closed === 'unreadable') return `the ${noun} could not be read`;
  if (closed === 'classification') return 'not this classification';
  if (closed === 'archived') return `the ${noun} is archived`;
  return undefined;
}

/**
 * A CONVERSATION'S TAGS, OR NULL WHERE IT IS GONE: a deleted conversation answers this classification's tag read with NotFound,
 * or with Forbidden where the grant's tag condition has no tags left to match, and either way nothing here may act in it. A read
 * that fails for any other reason throws, so the event is delivered again.
 */
export async function standingRoomTags(channelArn: string): Promise<Record<string, string | undefined> | null> {
  try {
    return await readChannelTags(chimeClient, channelArn);
  } catch (err) {
    const name = (err as { name?: string })?.name;
    if (name === 'NotFoundException' || name === 'ResourceNotFoundException' || name === 'ForbiddenException') return null;
    throw err;
  }
}
