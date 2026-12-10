/**
 * User Profile Client (SPEC-USER-PROFILE-AND-ONBOARDING.md)
 *
 * A durable per-END-USER record (onboarded flag + collected onboarding facts), keyed by the person id
 * (their AppInstanceUser id, never a token `sub`).
 * "User profile" here is the per-user context record — NOT the assistant capability-"profile" of
 * SPEC-PER-PROFILE-OWNERSHIP.
 *
 * This is a REFERENCE STAND-IN, not a system of record. Two backends behind one interface:
 *   - Built-in (default): a DynamoDB table named by USER_PROFILE_TABLE.
 *   - Implementer's own: when USER_PROFILE_SERVICE_ARN is set, calls are delegated to that Lambda
 *     ({ operation, params } → { success, data }), so a deployment points AgentEchelon at its existing
 *     profile store without a code change. The built-in table then goes unused.
 *
 * The interface is intentionally tiny (read + mark-onboarded). The router uses it to make onboarding
 * fire ONCE per user: gate the intake on `onboardedAt`, and set it (plus facts) when the intake
 * completes. All reads FAIL OPEN (return null) so a store outage degrades to "start the intake"
 * rather than erroring the turn.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { BOUNDED_REQUEST_HANDLER } from './bounded-request-handler.js';
import { sessionClient, sessionDocumentClient } from './assistant-session.js';

export interface UserProfile {
  /** The person id: their AppInstanceUser id (partition key). */
  personId: string;
  /** ISO timestamp; PRESENCE means "already onboarded". Absent ⇒ never onboarded. */
  onboardedAt?: string;
  /** Collected onboarding answers, keyed by the intake field key (e.g. company, role). */
  facts?: Record<string, string>;
  /**
   * What the person asked for about how they are answered, as REGISTRY VALUE KEYS
   * (`lib/config/reply-preferences.ts`), never as their own words. Applied to every reply.
   */
  preferences?: Record<string, string>;
  /**
   * THE VISIT THIS PERSON CAME FROM (DESIGN-PROCESSES section 14.3): written by the claim or the bind when a visit becomes this
   * new account, before either asks for the `new-person` hand-off, and claimed for one onboarding process by the receiving
   * router. It is the reference to the original conversation, never a copy of it: erasure and export follow it.
   */
  visit?: PersonVisit;
  updatedAt?: string;
}

/** The reference a visit leaves on the person it became: the visitor's conversation and AppInstanceUser, by ARN. */
export interface PersonVisit {
  /** The visitor's conversation (its ARN). */
  conversation: string;
  /** The visitor's AppInstanceUser (its ARN); on a bind, the person's own. */
  visitor: string;
  /** When the visit became this account (ISO). */
  at: string;
  /** The classification the account was made at: the one whose router alone may claim the visit. */
  classification: string;
  /** The onboarding process the hand-off of this visit belongs to, set once by the receiving router's claim. */
  process?: string;
}

/** How long after the visit becomes an account its hand-off may claim it: the hand-off is asked for within the same call. */
export const VISIT_CLAIM_WINDOW_MS = 60 * 60_000;

/** A store the visit writes reach: the document client's send and the table, for a test to stand in for. */
export interface VisitStore { send?: (command: unknown) => Promise<unknown>; table?: string }

const USER_PROFILE_TABLE = process.env.USER_PROFILE_TABLE || '';
/**
 * THE FIELDS OF A PERSON'S RECORD THIS FUNCTION MAY READ AND WRITE, where its stack names them (`USER_PROFILE_FIELDS`): a visitor
 * classification's router names the onboarding mark and the reply preferences alone, and IAM allows it those fields and no other
 * (`assistant-profile-stack.ts`), so a member's registered facts or visit never reach it. Unset, the whole record is read.
 */
const USER_PROFILE_FIELDS = (process.env.USER_PROFILE_FIELDS || '').split(',').map((f) => f.trim()).filter((f) => /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(f));
/** Whether this function may read and write a field of the record: every field where its stack names none. */
const holdsField = (field: string): boolean => !USER_PROFILE_FIELDS.length || USER_PROFILE_FIELDS.includes(field);
const USER_PROFILE_SERVICE_ARN = process.env.USER_PROFILE_SERVICE_ARN || '';

let _ddb: DynamoDBDocumentClient | null = null;
function ddb(): DynamoDBDocumentClient {
  if (!_ddb) _ddb = sessionDocumentClient({ requestHandler: BOUNDED_REQUEST_HANDLER });
  return _ddb;
}

let _lambda: LambdaClient | null = null;
function lambda(): LambdaClient {
  if (!_lambda) _lambda = sessionClient(LambdaClient, {});
  return _lambda;
}

// Cache of person ids known to be onboarded, held for a BOUNDED time rather than for the container's whole
// warm life. Only the POSITIVE result is cached; a not-yet-onboarded person is deliberately not, since the
// user may complete onboarding during that life.
//
// The original reasoning was that onboarding is monotonic - once true, always true - so a positive entry
// could never go stale in a way that matters. That holds only while nothing ever un-onboards a user, and
// things do: an operator resetting a profile, an erasure request, or a test restoring its precondition.
// This store is explicitly a stand-in for an implementer's own (SPEC-USER-PROFILE-AND-ONBOARDING), and a
// real one has deletion. With an unbounded entry the deletion is invisible for hours: the user is never
// re-onboarded, and nothing in the logs explains why - the handler simply reports "already onboarded"
// about a profile that no longer exists. That was observed directly, as a re-onboarding e2e that could
// only pass against a cold container.
//
// A TTL keeps the point of the cache (no repeat reads inside a burst of turns) while bounding how long
// a deletion can go unseen.
const ONBOARDED_CACHE_TTL_MS = 5 * 60_000;
/** person id -> epoch ms when the cached "onboarded" fact expires. */
const onboardedCache = new Map<string, number>();

/** True iff this person is cached as onboarded AND that entry has not expired. */
function cachedAsOnboarded(personId: string, now: number): boolean {
  const expiresAt = onboardedCache.get(personId);
  if (expiresAt === undefined) return false;
  if (expiresAt > now) return true;
  onboardedCache.delete(personId); // expired — re-read the store rather than trusting a stale yes
  return false;
}

/** Test hook: clear the warm onboarded cache. */
export function __clearUserProfileCache(): void {
  onboardedCache.clear();
}

/**
 * Delegate to an implementer's profile service when USER_PROFILE_SERVICE_ARN is set.
 * Returns `{ handled: false }` when no external service is configured, so the caller runs the built-in
 * DynamoDB path. Any delegation error is treated as fail-open by the caller.
 */
async function delegate<T>(operation: string, params: Record<string, unknown>): Promise<{ handled: boolean; data?: T }> {
  if (!USER_PROFILE_SERVICE_ARN) return { handled: false };
  const resp = await lambda().send(new InvokeCommand({
    FunctionName: USER_PROFILE_SERVICE_ARN,
    Payload: Buffer.from(JSON.stringify({ operation, params })),
  }));
  if (resp.FunctionError) {
    throw new Error(`user-profile-service ${operation} error: ${resp.FunctionError}`);
  }
  const raw = resp.Payload ? new TextDecoder().decode(resp.Payload) : '';
  const parsed = raw ? (JSON.parse(raw) as { success?: boolean; data?: T; error?: string }) : {};
  if (parsed.success === false) throw new Error(parsed.error || `user-profile-service ${operation} failed`);
  return { handled: true, data: parsed.data };
}

/**
 * Fetch a user's profile, or null when there is none / the store is unavailable.
 * Fail-open: any store error returns null (⇒ the caller treats the user as not-yet-onboarded).
 */
export async function getUserProfile(personId: string): Promise<UserProfile | null> {
  if (!personId) return null;
  try {
    const ext = await delegate<UserProfile | null>('getUserProfile', { personId });
    if (ext.handled) return ext.data ?? null;

    if (!USER_PROFILE_TABLE) return null;
    // THE NAMED FIELDS ALONE, where the stack names them: the projection IAM allows this function, and nothing more.
    const projection = USER_PROFILE_FIELDS.length ? {
      ProjectionExpression: ['personId', ...USER_PROFILE_FIELDS].map((_, i) => `#f${i}`).join(', '),
      ExpressionAttributeNames: Object.fromEntries(['personId', ...USER_PROFILE_FIELDS].map((f, i) => [`#f${i}`, f])),
    } : {};
    const res = await ddb().send(new GetCommand({ TableName: USER_PROFILE_TABLE, Key: { personId }, ...projection }));
    return (res.Item as UserProfile | undefined) ?? null;
  } catch (err) {
    console.warn('[user-profile] getUserProfile failed (fail-open → null):', (err as Error).name);
    return null;
  }
}

/**
 * True iff the user has completed onboarding. Fail-open: on any store error returns false so the
 * onboarding intake still runs (today's behavior) rather than being wrongly skipped.
 */
export async function hasOnboarded(personId: string): Promise<boolean> {
  return (await onboardingStatus(personId)).onboarded;
}

/**
 * The once-per-user gate's answer, plus the stored facts the same read already returned.
 *
 * The welcome needs both: whether to run an intake at all, and - when it does - which fields the
 * person's stored profile already answers (`assertedBy: ['profile']`). One read serves both, so the
 * profile check costs nothing the gate was not already paying. `facts` is null whenever the answer
 * came from the positive cache, because an onboarded person is asked nothing and needs none.
 */
export async function onboardingStatus(
  personId: string,
): Promise<{ onboarded: boolean; facts: Record<string, string> | null; preferences?: Record<string, string> | null }> {
  if (!personId) return { onboarded: false, facts: null };
  const now = Date.now();
  if (cachedAsOnboarded(personId, now)) return { onboarded: true, facts: null };
  const profile = await getUserProfile(personId);
  const done = !!profile?.onboardedAt;
  if (done) onboardedCache.set(personId, now + ONBOARDED_CACHE_TTL_MS);
  else onboardedCache.delete(personId); // the store says no — drop any entry that says otherwise
  const facts = profile?.facts && typeof profile.facts === 'object' ? profile.facts : null;
  // The same read answers which preferences are already chosen, so a welcome does not offer one again.
  const preferences = profile?.preferences && typeof profile.preferences === 'object' ? profile.preferences : null;
  return { onboarded: done, facts, preferences };
}

/**
 * Record that a user finished onboarding, persisting the collected facts. Idempotent (last-write-wins).
 * Best-effort: a write failure is logged and swallowed — the intake already completed for THIS
 * conversation via sessionAttributes; the only cost of a lost write is a possible re-onboard next
 * conversation, which is strictly better than failing the user's turn.
 */
export async function markOnboarded(
  personId: string,
  facts: Record<string, string> = {},
  preferences: Record<string, string> = {},
): Promise<void> {
  if (!personId) return;
  const now = new Date().toISOString();
  try {
    const ext = await delegate('markOnboarded', { personId, facts, preferences, onboardedAt: now });
    if (!ext.handled) {
      if (!USER_PROFILE_TABLE) {
        console.warn('[user-profile] markOnboarded skipped: USER_PROFILE_TABLE unset and no service ARN');
        return;
      }
      // FACTS ONLY WHEN THERE ARE SOME. An onboarding that collected only a preference must not replace
      // the facts an earlier intake stored with an empty map.
      const hasFacts = Object.keys(facts).length > 0 && holdsField('facts');
      await ddb().send(new UpdateCommand({
        TableName: USER_PROFILE_TABLE,
        Key: { personId },
        UpdateExpression: hasFacts
          ? 'SET onboardedAt = if_not_exists(onboardedAt, :now), facts = :facts, updatedAt = :now'
          : 'SET onboardedAt = if_not_exists(onboardedAt, :now), updatedAt = :now',
        ExpressionAttributeValues: hasFacts ? { ':now': now, ':facts': facts } : { ':now': now },
      }));
      // Preferences are MERGED, one key at a time, never replaced as a map: a person may have set one
      // with the update tool before this intake completed, and a whole-map write would erase it.
      for (const [key, value] of Object.entries(preferences)) {
        await writePreference(personId, key, value, now);
      }
    }
    onboardedCache.set(personId, Date.now() + ONBOARDED_CACHE_TTL_MS);
    if (Object.keys(preferences).length) preferencesCache.delete(personId);
  } catch (err) {
    console.warn('[user-profile] markOnboarded failed (non-fatal):', (err as Error).name);
  }
}

// ── REPLY PREFERENCES ──────────────────────────────────────────────────────────────────────────────
//
// Read on EVERY turn (the router attaches them to the dispatch), so a short cache keeps a burst of turns
// to one read. Short, because a person who changes a preference expects the next reply to follow it; the
// writer below clears this container's entry, and another container's entry ages out within the TTL.
const PREFERENCES_CACHE_TTL_MS = 30_000;
const preferencesCache = new Map<string, { at: number; value: Record<string, string> }>();

/** Test hook. */
export function __clearPreferencesCache(): void {
  preferencesCache.clear();
}

/**
 * The person's stored reply preferences, as stored (registry keys). Fail-open: a store error answers
 * `{}`, so a reply is never refused for want of a preference.
 */
export async function getReplyPreferences(personId: string): Promise<Record<string, string>> {
  if (!personId) return {};
  const hit = preferencesCache.get(personId);
  if (hit && Date.now() - hit.at < PREFERENCES_CACHE_TTL_MS) return hit.value;
  const profile = await getUserProfile(personId);
  const value = profile?.preferences && typeof profile.preferences === 'object' ? { ...profile.preferences } : {};
  preferencesCache.set(personId, { at: Date.now(), value });
  return value;
}

/** One preference, written as a nested map path so the rest of the record is never touched. */
async function writePreference(personId: string, key: string, value: string, now: string): Promise<void> {
  // Two writes because DynamoDB cannot SET a path under a map that does not exist yet: the first creates
  // the map only when absent, the second sets the one key. Both name only `preferences` and `updatedAt`,
  // which is all the assistant's write grant allows (`dynamodb:Attributes`).
  await ddb().send(new UpdateCommand({
    TableName: USER_PROFILE_TABLE,
    Key: { personId },
    UpdateExpression: 'SET preferences = if_not_exists(preferences, :empty), updatedAt = :now',
    ExpressionAttributeValues: { ':empty': {}, ':now': now },
  }));
  await ddb().send(new UpdateCommand({
    TableName: USER_PROFILE_TABLE,
    Key: { personId },
    UpdateExpression: 'SET preferences.#k = :v, updatedAt = :now',
    ExpressionAttributeNames: { '#k': key },
    ExpressionAttributeValues: { ':v': value, ':now': now },
  }));
}

/**
 * RECORD THE VISIT A NEW ACCOUNT CAME FROM (DESIGN-PROCESSES section 14.3), on that person's record and nothing else of it: the
 * write names `visit` and `updatedAt` on the record keyed by `personId`, which is all the writer's grant allows. A later visit
 * replaces an earlier one, each one's process unclaimed. It names the account's classification, so only that classification's
 * router claims it. Not best-effort: the hand-off that follows is refused without it, so a
 * failure is the caller's to see. False where no store is configured.
 */
export async function recordVisit(personId: string, visit: { conversation: string; visitor: string; classification: string }, now: Date = new Date(), deps: VisitStore = {}): Promise<boolean> {
  if (!personId || typeof visit?.conversation !== 'string' || typeof visit?.visitor !== 'string' || typeof visit?.classification !== 'string' || !visit.classification) return false;
  const record: PersonVisit = { conversation: visit.conversation, visitor: visit.visitor, at: now.toISOString(), classification: visit.classification };
  if (!deps.send) {
    const ext = await delegate('recordVisit', { personId, visit: record });
    if (ext.handled) return true;
  }
  const table = deps.table ?? USER_PROFILE_TABLE;
  if (!table) return false;
  // A VISIT ALREADY CLAIMED IS NEVER REWRITTEN: a retried claim or bind records again only a visit no router has taken, so a
  // second hand-off can never be claimed into a second onboarding.
  try {
    await (deps.send ?? ((c: unknown) => ddb().send(c as UpdateCommand)))(new UpdateCommand({
      TableName: table,
      Key: { personId },
      UpdateExpression: 'SET #visit = :visit, #updatedAt = :now',
      ConditionExpression: 'attribute_not_exists(#visit.#process)',
      ExpressionAttributeNames: { '#visit': 'visit', '#updatedAt': 'updatedAt', '#process': 'process' },
      ExpressionAttributeValues: { ':visit': record, ':now': now.toISOString() },
    }));
  } catch (err) {
    if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') throw err;
  }
  return true;
}

/**
 * CLAIM A PERSON'S VISIT FOR ONE ONBOARDING PROCESS (DESIGN-PROCESSES section 14.3), the receiving router's check before any
 * lookup or creation: one conditional write sets the visit's process where the person holds a visit written within
 * `VISIT_CLAIM_WINDOW_MS`, made at the claiming router's own classification, of the very conversation the hand-off was put from
 * (`from`, which the sending router writes, never a workflow), whose process is unset or is this one, so a redelivered hand-off is the same claim. Anything else is
 * refused: no record, an older one, another classification's, another conversation's, or one another process claimed. A store that cannot be reached is refused too, and the
 * caller says so; nothing is ever claimed on a failure.
 */
export async function claimVisit(
  personId: string, processId: string, bound: { classification: string; from: string }, now: Date = new Date(), deps: VisitStore = {},
): Promise<'claimed' | 'refused'> {
  if (!personId || !/^[a-f0-9]{12}$/.test(processId) || !bound?.classification || !bound?.from) return 'refused';
  const table = deps.table ?? USER_PROFILE_TABLE;
  if (!table) return 'refused';
  try {
    await (deps.send ?? ((c: unknown) => ddb().send(c as UpdateCommand)))(new UpdateCommand({
      TableName: table,
      Key: { personId },
      UpdateExpression: 'SET #visit.#process = :process',
      ConditionExpression: 'attribute_exists(#visit.#at) AND #visit.#at >= :since AND #visit.#cls = :mine AND #visit.#conv = :from'
        + ' AND (attribute_not_exists(#visit.#process) OR #visit.#process = :process)',
      ExpressionAttributeNames: { '#visit': 'visit', '#process': 'process', '#at': 'at', '#cls': 'classification', '#conv': 'conversation' },
      ExpressionAttributeValues: {
        ':process': processId, ':since': new Date(now.getTime() - VISIT_CLAIM_WINDOW_MS).toISOString(), ':mine': bound.classification, ':from': bound.from,
      },
    }));
    return 'claimed';
  } catch (err) {
    if ((err as { name?: string })?.name !== 'ConditionalCheckFailedException') console.warn('[user-profile] a visit could not be claimed', { err: (err as Error)?.name });
    return 'refused';
  }
}

/**
 * Set one reply preference for the person, as asked for in a conversation. The CALLER validates the key
 * and value against the registry; this writes what it is given. Returns false on failure so the caller
 * can say the change did not take rather than claim it did.
 */
export async function setReplyPreference(personId: string, key: string, value: string): Promise<boolean> {
  if (!personId || !key || !value) return false;
  try {
    const ext = await delegate('setReplyPreference', { personId, key, value });
    if (!ext.handled) {
      if (!USER_PROFILE_TABLE) return false;
      await writePreference(personId, key, value, new Date().toISOString());
    }
    preferencesCache.delete(personId);
    return true;
  } catch (err) {
    console.warn('[user-profile] setReplyPreference failed:', (err as Error).name);
    return false;
  }
}
