/**
 * A RELAYED TURN DECIDES NOTHING WITHOUT A STEP-UP (DESIGN-CONNECTOR-PERSON-MESSAGES section 7; SPEC-NOTIFICATION-BRIDGE FR14).
 *
 * A text, a call line or an email reply reaches its conversation as a relayed message attributed to the member a route, a leg or
 * a reply token names (`relayed-message.ts`), and the channel flow reads it as that member's turn. The words are the member's; a
 * DECISION is not taken on them. A relayed turn that tries one (`DECISIONS`) is applied only where its route is stepped up now:
 *
 *  (a) A SIGN-IN LINK, for every transport and the only one for email: a single-use, short-lived token bound to the pending
 *      decision, the conversation and the person (`mintStepUpLink`). It is spent once, and only by that same person after their
 *      own issuer sign-in (`consumeStepUpLink`); the decision is then made in the app, as the person.
 *  (b) A ONE-TIME CODE, for a text or a call: six digits from crypto randomness, sent outbound to the member's number on record
 *      through the route and never to the inbound From (`issueStepUpCode`), in a text that names the one decision it approves. It
 *      is bound to that one pending decision (a text's command, or a call's own id), kept only as a salted hash under a TTL,
 *      compared in constant time, and burned after `MAX_CODE_ATTEMPTS` wrong attempts. A correct code is spent once and releases
 *      that decision alone, once (`verifyStepUpCode`, `spendDecisionRelease`). It opens no window: another text on the same
 *      route, in any minute after, needs its own code.
 *
 * An email reply never gets a code: a forwarded email carries any code with it. A release on one route is never another's: it is
 * keyed by the transport, the conversation, the member and the decision together. A spent sign-in link releases nothing on the
 * route: its decision is made in the app, as the person.
 *
 * Every row lives in the abuse-controls table (a pk + `ttl` store) under its own key prefix (`STEP_UP_ROW_PREFIXES`: a code, a
 * sign-in link and a release), and an unanswered read refuses. Each stack grants the rows by the same constant.
 */
import { createHash, randomBytes, randomInt, timingSafeEqual } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { isPersonCommand, manualStageCommand } from './stop-target.js';
import type { RelayVia } from './relay-vias.js';

/** THE DECISIONS A RELAYED TURN TAKES ONLY STEPPED UP. Each names one kind; the router and the press APIs refuse each. */
export const DECISIONS = [
  'person',            // the `/person` block
  'manual-stage',      // a declared type's manual stages (`manualStages`), each `/<stage>`
  'proposal-confirm',  // `request_call`, `request_person`, `meeting_offer`, an approval, the release approval
  'resolve-confirm',   // an incident's resolve confirm
  'consent-on-behalf', // consent given for someone else
  'task-advance',      // a task advance a step's deciders take (`decidedBy`)
] as const;
export type Decision = (typeof DECISIONS)[number];

/** The assurance a stepped-up relayed message carries, in its metadata and in analytics. */
export const STEPPED_UP = 'stepped-up' as const;
/** A relayed turn's assurance: `relayed` (the vendor's evidence alone) or `stepped-up` (its route proved since). */
export const RELAYED_ASSURANCES = ['relayed', STEPPED_UP] as const;
export type RelayedAssurance = (typeof RELAYED_ASSURANCES)[number];
/** How a route was stepped up: a one-time code, or a sign-in link the person spent after their own sign-in. */
export const STEP_UP_METHODS = ['code', 'link'] as const;
export type StepUpMethod = (typeof STEP_UP_METHODS)[number];
/** A step-up method read from a record, or undefined for anything else. */
export const stepUpMethodOf = (raw: unknown): StepUpMethod | undefined =>
  typeof raw === 'string' && (STEP_UP_METHODS as readonly string[]).includes(raw) ? (raw as StepUpMethod) : undefined;
/** A relayed assurance read from a record, or undefined for anything else. */
export const relayedAssuranceOf = (raw: unknown): RelayedAssurance | undefined =>
  typeof raw === 'string' && (RELAYED_ASSURANCES as readonly string[]).includes(raw) ? (raw as RelayedAssurance) : undefined;

/** How long a released decision waits for its own post to reach the router, once. */
export const RELEASE_TTL_SECONDS = 120;
/** How long a code may be entered. */
export const CODE_TTL_SECONDS = 600;
/** How long a sign-in link may be opened. */
export const LINK_TTL_SECONDS = 900;
/** Wrong attempts that burn a code. */
export const MAX_CODE_ATTEMPTS = 3;
/** The most codes a route is issued in one window, so the guesses a member's route can be given are bounded too. */
export const MAX_CODES_PER_WINDOW = 5;
export const CODE_WINDOW_SECONDS = 3600;

/** A route a relayed message arrived on: the transport, the conversation and the member it is attributed to. */
export interface StepUpRoute { via: RelayVia; room: string; member: string }

/** The step-up rows, in a pk + `ttl` store. Each method throws where the store cannot answer. */
export interface StepUpStore {
  get(pk: string): Promise<Record<string, unknown> | undefined>;
  /** Write the row, replacing any. */
  put(item: { pk: string; ttl: number } & Record<string, unknown>): Promise<void>;
  /** Mark the row spent once, where it is live, unspent and (with `match`) its field holds the value; false otherwise. */
  spend(pk: string, nowSeconds: number, match?: { field: string; value: string }): Promise<boolean>;
  /** Count one attempt on a live, unspent row; the new count, or undefined where no such row is. */
  miss(pk: string, nowSeconds: number): Promise<number | undefined>;
  /** Count one on the row, creating it with `ttl` where it is absent; the new count. Atomic, so two writers never both read 0. */
  count(pk: string, ttl: number): Promise<number>;
}

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
const seconds = (now: number): number => Math.floor(now / 1000);

/** The route's key: one hash of the transport, the conversation and the member together, so no step-up carries to another. */
export function routeKeyOf(r: StepUpRoute): string {
  return sha256(`${r.via}\n${r.room}\n${r.member}`);
}
/** A decision as compared: its words trimmed, its spaces collapsed and its case folded, so a release names the command, not its typing. */
export const decisionKeyOf = (text: string): string => sha256(String(text ?? '').trim().replace(/\s+/g, ' ').toLowerCase());
/**
 * THE STEP-UP ROWS' KEY PREFIXES: a route's one-time code, a sign-in link, and the one release a correct code writes. Every row the
 * step-up writes starts with one of these, and each grant of the rows names them from here (`connectors-stack.ts`).
 */
export const STEP_UP_ROW_PREFIXES = { code: 'step-up-code#', link: 'step-up-link#', release: 'step-up-release#', issued: 'step-up-issued#' } as const;
/** The one release of one decision on one route. */
export const releasePk = (r: StepUpRoute, text: string): string => `${STEP_UP_ROW_PREFIXES.release}${routeKeyOf(r)}#${decisionKeyOf(text)}`;
export const codePk = (r: StepUpRoute): string => `${STEP_UP_ROW_PREFIXES.code}${routeKeyOf(r)}`;
/** The count of codes a route was issued in the window `nowS` falls in. */
export const issuedPk = (r: StepUpRoute, nowS: number): string => `${STEP_UP_ROW_PREFIXES.issued}${routeKeyOf(r)}#${Math.floor(nowS / CODE_WINDOW_SECONDS)}`;
export const linkPk = (token: string): string => `${STEP_UP_ROW_PREFIXES.link}${sha256(token)}`;

/**
 * Release one decision on its route, once, for `RELEASE_TTL_SECONDS`, naming the code that released it by its salt. An email route
 * is never released.
 */
async function releaseDecision(store: StepUpStore, route: StepUpRoute, text: string, nowS: number, salt: string): Promise<boolean> {
  if (route.via === 'email' || !route.room || !route.member || !String(text ?? '').trim()) return false;
  await store.put({ pk: releasePk(route, text), route: routeKeyOf(route), decision: decisionKeyOf(text), salt, ttl: nowS + RELEASE_TTL_SECONDS });
  return true;
}

/**
 * SPEND THE RELEASE OF THIS DECISION ON THIS ROUTE, once: true only where a correct code released exactly this decision, on this
 * transport, conversation and member, and nothing has spent it. A different decision, a second post of the same one, and every
 * other route answer false.
 */
export async function spendDecisionRelease(store: StepUpStore, route: StepUpRoute, text: string, now: number): Promise<boolean> {
  if (route.via === 'email' || !route.room || !route.member || !String(text ?? '').trim()) return false;
  const pk = releasePk(route, text);
  const row = await store.get(pk);
  if (!row || row.route !== routeKeyOf(route) || row.decision !== decisionKeyOf(text)) return false;
  return store.spend(pk, seconds(now), { field: 'decision', value: decisionKeyOf(text) });
}

/**
 * WHETHER A TURN MAY TAKE A DECISION: a typed turn (no `via`) always may; a relayed one only where a correct code released this
 * very decision on its route, which the turn spends (`spendDecisionRelease`). No store, or a store that cannot answer, refuses.
 */
export async function relayedDecisionAllowed(
  store: StepUpStore | undefined,
  a: { via?: RelayVia; room: string; member: string; text: string },
  now: number,
): Promise<boolean> {
  if (!a.via) return true;
  if (!store) return false;
  try {
    return await spendDecisionRelease(store, { via: a.via, room: a.room, member: a.member }, a.text, now);
  } catch {
    return false;
  }
}

/** A hash of the code under its salt. */
const codeHash = (salt: string, code: string): string => sha256(`${salt}:${code}`);

/**
 * ISSUE A ONE-TIME CODE for a text or call route: six digits from crypto randomness, kept as a salted hash under `CODE_TTL_SECONDS`,
 * replacing any earlier code of the route, so a code sent for one decision never releases another. `pending` is the one decision it
 * releases: a text's command as the person sent it, or a call's own id. An email route gets none. The caller sends the code to the
 * member's number on record, and to nothing else. A route is issued at most `MAX_CODES_PER_WINDOW` codes in a window, counted
 * atomically before the code is made, so asking for a fresh code never resets the guesses a route is given; past it, none is issued.
 */
export async function issueStepUpCode(
  store: StepUpStore,
  route: StepUpRoute,
  now: number,
  opts: { pending?: string; digits?: () => number } = {},
): Promise<string | undefined> {
  if (route.via === 'email' || !route.room || !route.member) return undefined;
  const nowS = seconds(now);
  const issued = await store.count(issuedPk(route, nowS), (Math.floor(nowS / CODE_WINDOW_SECONDS) + 1) * CODE_WINDOW_SECONDS + 60);
  if (issued > MAX_CODES_PER_WINDOW) return undefined;
  const code = String((opts.digits ?? (() => randomInt(0, 1_000_000)))()).padStart(6, '0');
  if (!/^\d{6}$/.test(code)) return undefined;
  const salt = randomBytes(16).toString('hex');
  await store.put({
    pk: codePk(route), route: routeKeyOf(route), salt, hash: codeHash(salt, code), attempts: 0, ttl: seconds(now) + CODE_TTL_SECONDS,
    ...(opts.pending ? { pending: opts.pending } : {}),
  });
  return code;
}

export type CodeOutcome =
  | { outcome: 'stepped-up'; pending?: string }
  | { outcome: 'wrong' | 'burned' | 'none' };

/**
 * CHECK A CODE ENTERED ON ITS ROUTE. Every entry is counted atomically before it is compared, so concurrent entries cannot exceed
 * `MAX_CODE_ATTEMPTS` between them; an entry past it burns the code, and a wrong `MAX_CODE_ATTEMPTS`th burns it too. Compared in
 * constant time against the salted hash. A correct one is spent once and returns the one decision it releases. On a text route that
 * decision is released for its own post alone (`spendDecisionRelease`); a call's code releases its own call (`pending` is the call's
 * id, which its caller compares). Nothing else on the route is stepped up. A route with no live code answers `none`.
 */
export async function verifyStepUpCode(
  store: StepUpStore,
  route: StepUpRoute,
  attempt: string,
  now: number,
): Promise<CodeOutcome> {
  if (route.via === 'email') return { outcome: 'none' };
  const pk = codePk(route);
  const nowS = seconds(now);
  const row = await store.get(pk);
  if (!row || row.spent !== undefined || Number(row.ttl) < nowS || row.route !== routeKeyOf(route)) return { outcome: 'none' };
  if (Number(row.attempts ?? 0) >= MAX_CODE_ATTEMPTS) return { outcome: 'burned' };
  // COUNTED BEFORE IT IS COMPARED: the count is the store's atomic answer, never this read's.
  // EVERY SPEND IS OF THE CODE THIS READ SAW, named by its salt: a code issued in between replaces the row under a new salt, and an
  // entry checked against the old row neither burns nor spends the new one. (A count may land on the new row; it only spends one of
  // its guesses, never releases anything.)
  const salt = String(row.salt ?? '');
  const thisCode = { field: 'salt', value: salt };
  const counted = await store.miss(pk, nowS);
  if (counted === undefined) return { outcome: 'none' };
  if (counted > MAX_CODE_ATTEMPTS) {
    await store.spend(pk, nowS, thisCode);
    return { outcome: 'burned' };
  }
  const entered = String(attempt ?? '').trim();
  const expected = Buffer.from(String(row.hash ?? ''), 'hex');
  const given = Buffer.from(codeHash(salt, /^\d{6}$/.test(entered) ? entered : 'x'), 'hex');
  const right = expected.length === given.length && expected.length > 0 && salt.length > 0 && timingSafeEqual(expected, given);
  if (!right) {
    if (counted >= MAX_CODE_ATTEMPTS) {
      await store.spend(pk, nowS, thisCode);
      return { outcome: 'burned' };
    }
    return { outcome: 'wrong' };
  }
  // THE RELEASE IS WRITTEN BEFORE THE CODE IS SPENT: a release that cannot be written throws with the code still live, so a code is
  // never spent without its release. Where another entry of the same correct code spends it first, the release this one wrote names
  // the same decision on the same route, which that entry released too.
  const pending = typeof row.pending === 'string' ? row.pending : undefined;
  const released = !!pending && route.via !== 'call' && (await releaseDecision(store, route, pending, nowS, salt));
  if (!(await store.spend(pk, nowS, thisCode))) {
    // A CODE REPLACED SINCE THIS READ releases nothing: the release this entry wrote is spent unused, unless the code that now holds
    // the row wrote its own over it. One spent by another entry of this same code keeps the release both entries wrote.
    const current = await store.get(pk);
    if (released && pending && String(current?.salt ?? '') !== salt) await store.spend(releasePk(route, pending), nowS, thisCode);
    return { outcome: 'none' };
  }
  return { outcome: 'stepped-up', ...(pending ? { pending } : {}) };
}

/** What a code entry that found no live code answers about the route's code it followed (`codeAfterSpend`). */
export interface CodeAfterSpend {
  /** The route holds a code issued within `CODE_TTL_SECONDS`, live or spent: six digits sent now are an entry, never words. */
  recent: boolean;
  /** The decision a correct entry of this same code released and nothing has spent yet: a redelivered entry posts it again. */
  pending?: string;
}

/**
 * THE ROUTE'S CODE, READ AFTER AN ENTRY `verifyStepUpCode` ANSWERED `none`. Six digits that follow a code issued on the route are an
 * entry of it, so the caller consumes them rather than posts them as the member's words. Where this same code was spent correctly
 * (its release names its salt) and the release is still unspent, the entry is a redelivery of the one that spent it, and the
 * decision it released is answered, so its post is made again; nothing new is released. A read that fails throws.
 */
export async function codeAfterSpend(store: StepUpStore, route: StepUpRoute, attempt: string, now: number): Promise<CodeAfterSpend> {
  if (route.via === 'email') return { recent: false };
  const nowS = seconds(now);
  const row = await store.get(codePk(route));
  if (!row || row.route !== routeKeyOf(route) || Number(row.ttl) < nowS) return { recent: false };
  const salt = String(row.salt ?? '');
  const pending = typeof row.pending === 'string' ? row.pending : undefined;
  const entered = String(attempt ?? '').trim();
  if (row.spent === undefined || !pending || !salt || !/^\d{6}$/.test(entered)) return { recent: true };
  const expected = Buffer.from(String(row.hash ?? ''), 'hex');
  const given = Buffer.from(codeHash(salt, entered), 'hex');
  if (!(expected.length === given.length && expected.length > 0 && timingSafeEqual(expected, given))) return { recent: true };
  const release = await store.get(releasePk(route, pending));
  if (!release || release.salt !== salt || release.spent !== undefined || Number(release.ttl) < nowS) return { recent: true };
  return { recent: true, pending };
}

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

/** The longest pending decision a link keeps: one whole-message command. */
const PENDING_MAX = 200;

/**
 * MINT A SIGN-IN LINK'S TOKEN, bound to the conversation, the person and the pending decision, live for `LINK_TTL_SECONDS`.
 * `via` is the transport the refused turn arrived by and `pending` the decision as the person sent it; both ride the row alone.
 */
export async function mintStepUpLink(
  store: StepUpStore,
  a: { room: string; person: string; decision: Decision; via?: RelayVia; pending?: string },
  now: number,
): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const pending = typeof a.pending === 'string' ? a.pending.trim().slice(0, PENDING_MAX) : '';
  await store.put({
    pk: linkPk(token), room: a.room, person: a.person, decision: a.decision, ttl: seconds(now) + LINK_TTL_SECONDS,
    ...(a.via ? { via: a.via } : {}), ...(pending ? { pending } : {}),
  });
  return token;
}

/** What a spent link answers: the conversation, the decision's kind and, where the turn carried it, the decision as sent. */
export interface SpentLink { room: string; decision: Decision; pending?: string; via?: RelayVia }

/**
 * SPEND A SIGN-IN LINK, once, for its own person: `callerPersonArn` is who the caller's own issuer sign-in proved. Another person,
 * a spent link and an expired one answer null, and another person's attempt leaves the link unspent.
 */
export async function consumeStepUpLink(
  store: StepUpStore,
  token: string,
  callerPersonArn: string,
  now: number,
): Promise<SpentLink | null> {
  const link = await readStepUpLink(store, token, callerPersonArn, now);
  if (!link) return null;
  return (await store.spend(linkPk(token), seconds(now), { field: 'person', value: callerPersonArn })) ? link : null;
}

/**
 * READ A SIGN-IN LINK WITHOUT SPENDING IT, for its own person: what `consumeStepUpLink` would answer, so the spend route checks the
 * person still reaches the conversation the link names before the link is spent. Another person, a spent link and an expired one
 * answer null.
 */
export async function readStepUpLink(
  store: StepUpStore,
  token: string,
  callerPersonArn: string,
  now: number,
): Promise<SpentLink | null> {
  if (!TOKEN.test(token ?? '') || !callerPersonArn) return null;
  const row = await store.get(linkPk(token));
  if (!row || row.person !== callerPersonArn || row.spent !== undefined || Number(row.ttl) < seconds(now)) return null;
  if (!(DECISIONS as readonly unknown[]).includes(row.decision) || typeof row.room !== 'string') return null;
  // NOTHING ON THE ROUTE IS RELEASED: the decision is made in the app, as the person, so a text that follows on the route still
  // needs its own code.
  const via = typeof row.via === 'string' && row.via ? row.via : undefined;
  return {
    room: row.room, decision: row.decision as Decision,
    ...(typeof row.pending === 'string' && row.pending ? { pending: row.pending } : {}),
    ...(via ? { via } : {}),
  };
}

/** The query a sign-in link carries its token in: `<app>?stepUp=<token>`. */
export const STEP_UP_QUERY = 'stepUp';

/**
 * THE SIGN-IN LINK: this deployment's own app origin carrying the token alone, or undefined without an origin. It names no
 * conversation: the spend answers which (`consumeStepUpLink`), after the person's own sign-in, so a text or a mail that carries it
 * carries nothing of the conversation.
 */
export function stepUpDeepLink(appUrl: string, token: string): string | undefined {
  const origin = (appUrl ?? '').replace(/\/+$/, '');
  return /^https?:\/\/[^\s?#]+$/.test(origin) && TOKEN.test(token) ? `${origin}?${STEP_UP_QUERY}=${token}` : undefined;
}

/**
 * THE DECISION A RELAYED MESSAGE TRIES, or undefined: a whole-message command (`/person`, a declared manual stage), never a
 * phrase (D11). The relay's edges read it to send the step-up; the router reads the same commands to refuse it.
 */
export function decisionOfText(text: string | undefined | null): Decision | undefined {
  if (isPersonCommand(text)) return 'person';
  if (manualStageCommand(text) !== undefined) return 'manual-stage';
  return undefined;
}

/**
 * THE DECISION AS THE PLATFORM NAMES IT, or undefined: `/person`, or `/<stage>` for a stage the deployment declares
 * (`manualStageNames`). Built from the declared set alone, so no word of the inbound text beyond the declared command reaches
 * what the member is sent.
 */
export function decisionCommandOf(text: string | undefined | null): string | undefined {
  if (isPersonCommand(text)) return '/person';
  const stage = manualStageCommand(text);
  return stage !== undefined ? `/${stage}` : undefined;
}

/**
 * MINT A SIGN-IN LINK AND BUILD IT: the token recorded (`mintStepUpLink`) and the link carrying it (`stepUpDeepLink`), or undefined
 * where the deployment has no app origin, so no row is written for a link nobody could open.
 */
export async function mintStepUpDeepLink(
  store: StepUpStore,
  a: { room: string; person: string; decision: Decision; via?: RelayVia; pending?: string; appUrl: string },
  now: number,
): Promise<string | undefined> {
  if (!stepUpDeepLink(a.appUrl, 'A'.repeat(43))) return undefined;
  const token = await mintStepUpLink(store, a, now);
  return stepUpDeepLink(a.appUrl, token);
}

type Sender = { send(command: unknown): Promise<any> };

/** THE STEP-UP ROWS IN THE ABUSE-CONTROLS TABLE, read consistently. */
export function abuseTableStepUpStore(table: string, doc?: Sender): StepUpStore {
  let client: Sender | undefined = doc;
  const send = (c: unknown): Promise<any> => (client = client ?? (DynamoDBDocumentClient.from(new DynamoDBClient({})) as unknown as Sender)).send(c);
  const conditional = async (c: unknown): Promise<any> => {
    try { return await send(c); } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
      throw err;
    }
  };
  return {
    get: async (pk) => (await send(new GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true })))?.Item,
    put: async (item) => { await send(new PutCommand({ TableName: table, Item: item })); },
    spend: async (pk, nowSeconds, match) => {
      const out = await conditional(new UpdateCommand({
        TableName: table,
        Key: { pk },
        UpdateExpression: 'SET #spent = :now',
        ConditionExpression: `attribute_exists(pk) AND #ttl >= :now AND attribute_not_exists(#spent)${match ? ' AND #f = :v' : ''}`,
        ExpressionAttributeNames: { '#spent': 'spent', '#ttl': 'ttl', ...(match ? { '#f': match.field } : {}) },
        ExpressionAttributeValues: { ':now': nowSeconds, ...(match ? { ':v': match.value } : {}) },
      }));
      return out !== undefined;
    },
    miss: async (pk, nowSeconds) => {
      const out = await conditional(new UpdateCommand({
        TableName: table,
        Key: { pk },
        UpdateExpression: 'ADD #attempts :one',
        ConditionExpression: 'attribute_exists(pk) AND #ttl >= :now AND attribute_not_exists(#spent)',
        ExpressionAttributeNames: { '#attempts': 'attempts', '#ttl': 'ttl', '#spent': 'spent' },
        ExpressionAttributeValues: { ':one': 1, ':now': nowSeconds },
        ReturnValues: 'UPDATED_NEW',
      }));
      return out === undefined ? undefined : Number(out.Attributes?.attempts ?? 0);
    },
    count: async (pk, ttl) => {
      const out = await send(new UpdateCommand({
        TableName: table,
        Key: { pk },
        UpdateExpression: 'ADD #n :one SET #ttl = if_not_exists(#ttl, :ttl)',
        ExpressionAttributeNames: { '#n': 'n', '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':one': 1, ':ttl': ttl },
        ReturnValues: 'UPDATED_NEW',
      }));
      return Number(out?.Attributes?.n ?? 0);
    },
  };
}

/** An in-memory store with the same conditions, for a test and for nothing else. */
export function memoryStepUpStore(): StepUpStore & { rows: Map<string, Record<string, unknown>> } {
  const rows = new Map<string, Record<string, unknown>>();
  const live = (pk: string, nowSeconds: number) => {
    const r = rows.get(pk);
    return r && Number(r.ttl) >= nowSeconds && r.spent === undefined ? r : undefined;
  };
  return {
    rows,
    get: async (pk) => (rows.has(pk) ? { ...rows.get(pk) } : undefined),
    put: async (item) => { rows.set(item.pk, { ...item }); },
    spend: async (pk, nowSeconds, match) => {
      const r = live(pk, nowSeconds);
      if (!r || (match && r[match.field] !== match.value)) return false;
      r.spent = nowSeconds;
      return true;
    },
    miss: async (pk, nowSeconds) => {
      const r = live(pk, nowSeconds);
      if (!r) return undefined;
      r.attempts = Number(r.attempts ?? 0) + 1;
      return r.attempts as number;
    },
    count: async (pk, ttl) => {
      const r = rows.get(pk) ?? { pk, ttl, n: 0 };
      r.n = Number(r.n ?? 0) + 1;
      rows.set(pk, r);
      return r.n as number;
    },
  };
}
