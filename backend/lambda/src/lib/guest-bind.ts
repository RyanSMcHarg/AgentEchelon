/**
 * PATH A, THE BIND: a visitor signs in while their guest session is live, and the guest AppInstanceUser
 * becomes the account (PLAN §16.5 P-11, B6).
 *
 * One call presents both: the sign-in token on `Authorization`, which the edge verified and found no
 * `Identities` row for (a first sign-in), and the visit's sign-in hand-off in the body: its nonce and its
 * secret. The hand-off (`guest-bind` in `Tokens`) is minted by the guest refresh the widget makes as the
 * visitor signs in, single-use and ten minutes long; it names the refresh credential that refresh issued,
 * which is what proves the guest session is live (single-use, server-side and bound to the visitor's
 * AppInstanceUser and conversation, `lib/tokens.ts`), and the hash of a secret the widget keeps in the page.
 *
 * ── THE SIGN-IN STARTS FROM THE WIDGET SESSION THAT OWNS THE VISIT ──────────────────────────────
 *
 * The link the widget opens carries the nonce alone (`#bindNonce=`). The secret goes only to the chat app
 * tab the widget itself opened, over `postMessage` between the two windows, after the widget has checked
 * the tab's origin and that it is the window it opened. So a link copied out of the address bar or
 * forwarded to anybody, opened in another browser or another tab, carries no secret and binds nothing: the
 * secret's hash must match the record's, and the record is consumed by the bind. The refresh credential
 * never leaves the widget.
 *
 * ── IN THIS ORDER ────────────────────────────────────────────────────────────────────────────────
 *
 *  1. The deployment declares a guest issuer and the visitor's conversation type declares `bind` (T2).
 *     Nothing else is asked of the visitor: signing in from the widget is the whole act (the owner's
 *     decision that a guest never opts in to keeping their visit). The refusals below are what make an
 *     unasked bind safe.
 *  2. The signing-in subject has no `Identities` row and no revoked marker. A subject with a row is an
 *     existing account, which is path B: refused, which also closes login CSRF (an attacker's sign-in
 *     cannot be bound to a victim's visit, nor a victim's account to an attacker's visit).
 *  3. The refresh credential is unconsumed and unexpired, its visit has not ended, its family is active,
 *     and its subject's guest row is active and names the same AppInstanceUser.
 *  4. The AppInstanceUser's expiration is removed (`PutAppInstanceUserExpirationSettings` with no
 *     `ExpirationSettings`): a visitor expires `GUEST_LIFETIME_DAYS` after creation, and a customer must not.
 *  5. ONE TRANSACTION: the refresh credential is consumed, the family is revoked (so every credential in
 *     it, the latest included, is refused at its next refresh), the signing-in subject's row is written
 *     naming the guest AppInstanceUser, and the guest issuer's row is deleted, so the guest credential
 *     ends. Any condition failing cancels all four, and the expiration is put back.
 *  6. The bind is written to the access log (actor, issuer, AppInstanceUser ARN, time).
 *  7. THE VISIT BECAME A NEW PERSON (`continueBoundVisit`, DESIGN-PROCESSES section 14.2). The account is vended at its own
 *     classification, which never includes the visitor's, so the visitor's conversation is out of its reach and stays so. The
 *     person's record names the visit (`recordVisit`), then the visitor classification's creator names `visit-became-person` to
 *     its router, whose `chat-onboarding` workflow hands the onboarding off, as typed fields, into the person's own conversation
 *     at that classification (`bindTargetOf`), and the visitor's conversation is deleted (`retireVisit`). The exchange answers
 *     with the person's own conversation, which the hand-off opens. A hand-off refused or not put is logged, and the sign-in goes
 *     on. The same call retried (`boundVisitOf` recognizes it) writes and names nothing again. Erasure and export follow the
 *     record (`lib/offboarding.ts`, `lib/person-export.ts`).
 *
 * The visitor's guest-session AWS credential, vended before the bind, lasts out its own 15 minutes; it
 * reaches the one conversation it always did, as the same AppInstanceUser.
 *
 * ── THE O13 ANSWER IS OWED ───────────────────────────────────────────────────────────────────────
 *
 * Whether `PutAppInstanceUserExpirationSettings` with no settings removes an existing expiration is the
 * open question O13, probed live in W18. If it cannot, the fallback is to create visitors
 * without an expiration and sweep the unbound ones; that fallback is **NOT BUILT**.
 */
import { TransactWriteCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { GUEST_LIFETIME_DAYS } from '../../../lib/config/issuers';
import { PutAppInstanceUserExpirationSettingsCommand } from '@aws-sdk/client-chime-sdk-identity';
import { bindTargetOf, upgradePathsOf, GUEST_VISITOR_TYPE } from '../../../lib/config/conversation-types';
import { defaultProfileRegistry } from '../../../lib/profile-registry';
import { identityStateOf, issuerSubjectKey, revokedMarkerKey, type IdentityRow, type MintedPerson } from './person-identity.js';
import { personIdFromArn } from './person-arn.js';
import { readTokenRecord, tokenKey, type TokenRecord } from './tokens.js';
import { createHash, timingSafeEqual } from 'crypto';
import { recordAccess, type AccessAuditLine } from './access-log.js';
import { recordFunnelStage, type FunnelSink } from './funnel.js';
import { familyKey, guestConfigFromEnv, guestCreatorOf, guestProfileTable, type GuestConfig, guestTokensTable } from '../guest-session.js';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { visitEventOutcome, retireVisit } from './upgrade.js';
import { recordVisit } from './user-profile-client.js';
import { ownConversationArnOf } from './visit-landing.js';

type Sender = { send(command: unknown): Promise<any> };

/** Why a bind was refused, with the status the exchange answers. Nothing was changed for any of them. */
export const BIND_REFUSALS = {
  /** No guest issuer, or the visitor's conversation type declares no `bind`. */
  BIND_NOT_DECLARED: 403,
  /** The sign-in's issuer never mints on a first sign-in (a provisioned-only host): it cannot become a visitor's account. */
  BIND_NOT_SUPPORTED: 403,
  /** The signing-in subject already has an `Identities` row: an existing account, which is path B. */
  SUBJECT_ALREADY_BOUND: 409,
  /** The refresh credential, its family or the visitor's row is not live. */
  GUEST_SESSION_NOT_LIVE: 401,
  /** No live hand-off answers to the nonce and secret: a forwarded or copied link, or one already used. */
  BIND_NOT_HANDED_OFF: 403,
  /** The expiration could not be removed, or a store could not answer. */
  BIND_UNAVAILABLE: 503,
} as const;
export type BindRefusalCode = keyof typeof BIND_REFUSALS;

export class BindRefused extends Error {
  readonly status: number;
  constructor(readonly code: BindRefusalCode, detail: string) {
    super(detail);
    this.name = 'BindRefused';
    this.status = BIND_REFUSALS[code];
  }
}

/**
 * What the body of an exchange call asks for when it binds: `{ bindGuest: { nonce, secret } }`, the visit's
 * sign-in hand-off. A refresh credential is never accepted here: one that travelled in a link could be
 * forwarded, so a body naming `refreshToken` is malformed.
 */
export interface BindRequest {
  nonce: string;
  secret: string;
}

const isBounded = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 128;

/** The bind a request body asks for, or null when it asks for none. A malformed one is refused, not ignored. */
export function bindRequestOf(body: unknown): BindRequest | null | 'malformed' {
  const b = (body && typeof body === 'object' ? (body as Record<string, unknown>).bindGuest : undefined) as Record<string, unknown> | undefined;
  if (b === undefined) return null;
  if (!b || typeof b !== 'object' || b.refreshToken !== undefined || !isBounded(b.nonce) || !isBounded(b.secret)) return 'malformed';
  return { nonce: b.nonce, secret: b.secret };
}

/** The base64url SHA-256 of a hand-off secret, as the guest refresh stored it. */
export function bindSecretHashOf(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('base64url');
}

/**
 * The hand-off a nonce names, when its secret matches: the record, or null for a nonce nobody minted, another
 * issuer's, or a secret that is not its own. Live or not is the caller's question.
 */
async function handOffOf(doc: Sender, tokensTable: string, issuerId: string, request: BindRequest): Promise<TokenRecord | null> {
  const record = await readTokenRecord(doc, tokensTable, tokenKey('guest-bind', request.nonce));
  if (!record || record.kind !== 'guest-bind' || record.issuer !== issuerId || typeof record.secretHash !== 'string' || typeof record.refreshPk !== 'string') return null;
  const want = Buffer.from(record.secretHash, 'utf8');
  const got = Buffer.from(bindSecretHashOf(request.secret), 'utf8');
  return want.length === got.length && timingSafeEqual(want, got) ? record : null;
}

export interface BindDeps {
  config?: GuestConfig | null;
  doc?: Sender;
  chime?: Sender;
  identitiesTable?: string;
  tokensTable?: string;
  appInstanceArn?: string;
  now?: () => number;
  identityState?: typeof identityStateOf;
  audit?: (line: AccessAuditLine) => Promise<unknown>;
  /** Where the funnel's stages are archived (B12). Default the archive. */
  funnel?: FunnelSink;
}

export interface BoundPerson extends MintedPerson {
  /** The visitor's conversation, which the account keeps as the same AppInstanceUser. */
  guestChannelArn: string;
}

const nameOf = (err: unknown): string => (err as { name?: string })?.name || '';

/**
 * Bind the visitor whose refresh credential this is to the signing-in subject `(issuer, subject)`.
 * Throws `BindRefused`; on success the subject signs in as the visitor's AppInstanceUser from now on.
 */
export async function bindGuestPerson(
  input: { issuer: string; subject: string; request: BindRequest },
  deps: BindDeps & { doc: Sender; chime: Sender },
): Promise<BoundPerson> {
  const c = deps.config === undefined ? guestConfigFromEnv() : deps.config;
  if (!c || !upgradePathsOf(GUEST_VISITOR_TYPE).includes('bind')) throw new BindRefused('BIND_NOT_DECLARED', 'this deployment binds no visitor');
  if (input.issuer === c.issuerId) throw new BindRefused('BIND_NOT_SUPPORTED', 'a guest token is not an account');
  const identitiesTable = deps.identitiesTable ?? process.env.IDENTITIES_TABLE ?? '';
  if (!identitiesTable) throw new BindRefused('BIND_UNAVAILABLE', 'IDENTITIES_TABLE is not set');
  const nowMs = (deps.now ?? Date.now)();
  const now = Math.floor(nowMs / 1000);
  const doc = deps.doc;

  // 2. AN EXISTING ACCOUNT IS PATH B. Read consistently, whatever the edge's cached answer said.
  const key = issuerSubjectKey(input.issuer, input.subject);
  const readItem = async (k: string) => (await doc.send(new GetCommand({ TableName: identitiesTable, Key: { issuerSubject: k }, ConsistentRead: true })))?.Item as IdentityRow | undefined;
  // A PERSON MADE KNOWN BEFORE THEY SIGNED IN (`awaitingFirstSignIn`, written by the deployment's own app) IS STILL NEW: this sign-in
  // is their first, so the visit carries over as it would for a subject with no row. The visitor's AppInstanceUser becomes the account
  // and the row is taken over in the same transaction, only while it still awaits its first sign-in and names the person read here.
  const existing = await readItem(key);
  const early = existing && existing.status === 'active' && existing.awaitingFirstSignIn === true ? existing.personArn : null;
  if (existing && !early) throw new BindRefused('SUBJECT_ALREADY_BOUND', 'this sign-in already has an account; a registration claim carries the visit into it');
  if (await readItem(revokedMarkerKey(input.issuer, input.subject))) throw new BindRefused('SUBJECT_ALREADY_BOUND', 'this sign-in was offboarded');

  // 3. THE GUEST SESSION IS LIVE.
  let tokensTable: string;
  try {
    tokensTable = deps.tokensTable ?? await guestTokensTable(c);
  } catch (err) {
    throw new BindRefused('BIND_UNAVAILABLE', `the token store could not be found: ${nameOf(err) || 'error'}`);
  }
  // THE HAND-OFF: the nonce with its own secret, unused and unexpired. Anything else is a link that did not
  // come from the widget session that owns the visit.
  const handOff = await handOffOf(doc, tokensTable, c.issuerId, input.request);
  if (!handOff || handOff.consumedAt !== undefined || !(handOff.expiresAt > now)) {
    throw new BindRefused('BIND_NOT_HANDED_OFF', 'this sign-in did not start from the visit\'s own widget, or its hand-off was used or has expired');
  }
  const handOffPk = handOff.pk;
  const refreshPk = String(handOff.refreshPk);
  const refresh = await readTokenRecord(doc, tokensTable, refreshPk);
  const notLive = (why: string) => new BindRefused('GUEST_SESSION_NOT_LIVE', why);
  if (refresh && refresh.personArn !== handOff.personArn) throw notLive('the hand-off names another visit');
  if (!refresh || refresh.kind !== 'guest-refresh' || refresh.issuer !== c.issuerId) throw notLive('no such guest session');
  if (refresh.consumedAt !== undefined) throw notLive('the refresh credential was already used');
  if (!(refresh.expiresAt > now) || !(Number(refresh.sessionEndsAt) > now)) throw notLive('the guest session has ended');
  const family = await readTokenRecord(doc, tokensTable, familyKey(String(refresh.familyId)));
  if (!family || family.status !== 'active') throw notLive('the guest session was revoked');
  const guestSubject = String(refresh.subject || '');
  const guestState = await (deps.identityState ?? identityStateOf)(c.issuerId, guestSubject, { doc, table: identitiesTable, appInstanceArn: deps.appInstanceArn });
  if (guestState.state !== 'active' || guestState.personArn !== refresh.personArn) throw notLive('the visitor is no longer active');
  const personArn = refresh.personArn;
  const personId = personIdFromArn(personArn);
  if (!personId) throw notLive('the guest session names no AppInstanceUser');

  // 4. A CUSTOMER DOES NOT EXPIRE. Removed before the transaction, so a failure here changes nothing.
  try {
    await deps.chime.send(new PutAppInstanceUserExpirationSettingsCommand({ AppInstanceUserArn: personArn }));
  } catch (err) {
    throw new BindRefused('BIND_UNAVAILABLE', `the visitor's expiration could not be removed: ${nameOf(err) || 'error'}`);
  }

  // 5. ONE TRANSACTION, or nothing.
  const at = new Date(nowMs).toISOString();
  const row: IdentityRow & { boundFrom: string } = {
    issuerSubject: key, personArn, issuer: input.issuer, status: 'active', createdAt: at, boundFrom: c.issuerId,
  };
  try {
    await doc.send(new TransactWriteCommand({
      TransactItems: [
        { Update: {
          TableName: tokensTable,
          Key: { pk: refreshPk },
          UpdateExpression: 'SET consumedAt = :now',
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(consumedAt) AND expiresAt > :now',
          ExpressionAttributeValues: { ':now': now },
        } },
        { Update: {
          TableName: tokensTable,
          Key: { pk: familyKey(String(refresh.familyId)) },
          UpdateExpression: 'SET #s = :revoked, revokedAt = :now, revokedBy = :bind',
          ConditionExpression: '#s = :active',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':revoked': 'revoked', ':active': 'active', ':now': now, ':bind': 'bind' },
        } },
        { Put: early
          ? { TableName: identitiesTable, Item: row, ConditionExpression: 'awaitingFirstSignIn = :t AND personArn = :early',
              ExpressionAttributeValues: { ':t': true, ':early': early } }
          : { TableName: identitiesTable, Item: row, ConditionExpression: 'attribute_not_exists(issuerSubject)' } },
        { Delete: {
          TableName: identitiesTable,
          Key: { issuerSubject: issuerSubjectKey(c.issuerId, guestSubject) },
          ConditionExpression: 'personArn = :p AND #s = :active',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':p': personArn, ':active': 'active' },
        } },
        // THE HAND-OFF IS SPENT WITH THE BIND: presented again, it binds nothing.
        { Update: {
          TableName: tokensTable,
          Key: { pk: handOffPk },
          UpdateExpression: 'SET consumedAt = :now',
          ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(consumedAt) AND expiresAt > :now',
          ExpressionAttributeValues: { ':now': now },
        } },
      ],
    }));
  } catch (err) {
    // PUT THE EXPIRATION BACK, ONLY ON A VISITOR WHO IS STILL ONE. A concurrent bind of the same hand-off (a
    // retry while the first call still runs) may have committed and deleted the guest row: restoring the
    // expiration then would expire the customer it just bound. So the guest row is read again, consistently,
    // and the expiration goes back only while it still names this AppInstanceUser.
    try {
      const guestRow = await readItem(issuerSubjectKey(c.issuerId, guestSubject));
      if (guestRow && guestRow.personArn === personArn && guestRow.status === 'active') {
        await deps.chime.send(new PutAppInstanceUserExpirationSettingsCommand({
          AppInstanceUserArn: personArn, ExpirationSettings: { ExpirationDays: GUEST_LIFETIME_DAYS, ExpirationCriterion: 'CREATED_TIMESTAMP' },
        }));
      }
    } catch (restoreErr) {
      console.error('[GuestBind][SecurityEvent] a refused bind could not restore the visitor\'s expiration', { personArn, err: nameOf(restoreErr) });
    }
    if (nameOf(err) === 'TransactionCanceledException') {
      const reasons = ((err as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons ?? []).map((r) => r?.Code);
      if (reasons[2] === 'ConditionalCheckFailed') throw new BindRefused('SUBJECT_ALREADY_BOUND', 'this sign-in was bound by another call');
      throw notLive('the guest session changed while it was being bound');
    }
    throw new BindRefused('BIND_UNAVAILABLE', `the bind could not be written: ${nameOf(err) || 'error'}`);
  }

  // 6. THE RECORD. Best-effort, as every Identities write's is: the bind has happened.
  const line: AccessAuditLine = {
    _auditEvent: 'identity_bound_guest', timestamp: at, personId: 'credential-exchange', issuer: input.issuer, personArn, fromIssuer: c.issuerId,
  };
  console.log(JSON.stringify(line));
  try {
    await (deps.audit ?? ((l: AccessAuditLine) => recordAccess(l)))(line);
  } catch (err) {
    console.error('[GuestBind][SecurityEvent] the bind could not be written to the access log', { personArn, err: nameOf(err) });
  }
  // THE PERSON THE APP MADE KNOWN IS NO ONE'S NOW: no row names them, so nothing signs in as them, and they lapse in a day rather than
  // stand. Best-effort: a failure leaves an AppInstanceUser that reaches nothing.
  if (early) {
    try {
      await deps.chime.send(new PutAppInstanceUserExpirationSettingsCommand({
        AppInstanceUserArn: early, ExpirationSettings: { ExpirationDays: 1, ExpirationCriterion: 'CREATED_TIMESTAMP' },
      }));
    } catch (err) {
      console.warn('[GuestBind] the person made known before this sign-in could not be set to lapse', { err: nameOf(err) });
    }
  }
  // THE FUNNEL (B12): under path A the visitor's AppInstanceUser is the account, so the journey is theirs.
  await recordFunnelStage({ stage: 'guest_bound', personArn, journeyChannelArn: refresh.channelArn }, deps.funnel);
  return { personId, personArn, created: false, guestChannelArn: refresh.channelArn };
}

/**
 * A RETRIED BIND: the signing-in subject is already this visit's account. True of a refresh credential of
 * the visit whose family a bind revoked, presented by the AppInstanceUser it names. The visitor's
 * conversation, or null for anything else (which the exchange refuses as an existing account's, path B).
 */
export async function boundVisitOf(
  input: { personId: string; request: BindRequest },
  deps: { config?: GuestConfig | null; doc: Sender; tokensTable?: string },
): Promise<string | null> {
  const c = deps.config === undefined ? guestConfigFromEnv() : deps.config;
  if (!c) return null;
  try {
    const tokensTable = deps.tokensTable ?? await guestTokensTable(c);
    // THE SAME HAND-OFF, its own secret, already spent by the bind this call retries.
    const handOff = await handOffOf(deps.doc, tokensTable, c.issuerId, input.request);
    if (!handOff || handOff.consumedAt === undefined) return null;
    const refresh = await readTokenRecord(deps.doc, tokensTable, String(handOff.refreshPk));
    if (!refresh || refresh.kind !== 'guest-refresh' || refresh.issuer !== c.issuerId || refresh.consumedAt === undefined) return null;
    if (personIdFromArn(refresh.personArn) !== input.personId || typeof refresh.channelArn !== 'string') return null;
    const family = await readTokenRecord(deps.doc, tokensTable, familyKey(String(refresh.familyId)));
    if (!family || family.status !== 'revoked' || family.revokedBy !== 'bind') return null;
    return refresh.channelArn;
  } catch (err) {
    console.error('[GuestBind] a retried bind could not be read; answered as an existing account', { err: nameOf(err) });
    return null;
  }
}

let defaultLambda: Sender | null = null;

/**
 * A BIND REFUSED AS AN EXISTING ACCOUNT'S (`SUBJECT_ALREADY_BOUND`, DESIGN-PROCESSES section 14.2): an existing person's visit is dropped,
 * so the visitor's conversation is deleted at once and nothing of it carries over. Only the conversation the presented hand-off names,
 * its own secret proving it the visitor's. Best effort (tenet D5): the refusal stands either way, and the conversation lapses on its own.
 */
export async function dropRefusedVisit(
  request: BindRequest,
  deps: { config?: GuestConfig | null; doc: Sender; tokensTable?: string; lambda?: Sender; guestCreator?: string; now?: () => number },
): Promise<boolean> {
  const now = Math.floor((deps.now ?? Date.now)() / 1000);
  const c = deps.config === undefined ? guestConfigFromEnv() : deps.config;
  if (!c) return false;
  try {
    const tokensTable = deps.tokensTable ?? await guestTokensTable(c);
    const handOff = await handOffOf(deps.doc, tokensTable, c.issuerId, request);
    // ONLY A LIVE, UNUSED HAND-OFF DROPS ITS VISIT, as only one binds (`bindGuestPerson`): a hand-off a new person already bound keeps
    // the visit its carry-over retries, whoever signs in with it next.
    if (!handOff || typeof handOff.channelArn !== 'string' || handOff.consumedAt !== undefined || !(handOff.expiresAt > now)) return false;
    const guestCreator = deps.guestCreator ?? await guestCreatorOf(c);
    if (!guestCreator) return false;
    const retired = await retireVisit(deps.lambda ?? (defaultLambda ??= new LambdaClient({})), guestCreator, { classification: c.classification, channelArn: handOff.channelArn });
    console.log(JSON.stringify({ _auditEvent: 'guest_bind_refused_visit_dropped', sourceChannelArn: handOff.channelArn, retired }));
    return retired;
  } catch (err) {
    console.error('[GuestBind] the visit of a refused bind could not be dropped; it lapses on its own', { err: nameOf(err) });
    return false;
  }
}

/**
 * 7. THE VISIT BECAME A NEW PERSON: the record names the visit, the visitor classification's creator names `visit-became-person`, and
 * the visitor's conversation is deleted. The answer names the person's own conversation at their classification, which the
 * hand-off opens, where the classification declares one. Never the visitor's classification: `bindTargetOf` refuses it. A retried
 * bind (`replay`) writes and names nothing again: the visit was carried over by the call it retries.
 */
export async function continueBoundVisit(
  input: { personArn: string; guestChannelArn: string; classification: string; replay?: boolean },
  deps: { config?: GuestConfig | null; lambda?: Sender; guestCreator?: string; appInstanceArn?: string; recordVisit?: typeof recordVisit; now?: () => number },
): Promise<{ ok: true; conversationArn?: string; handedOff: boolean } | { ok: false; why: string }> {
  const c = deps.config === undefined ? guestConfigFromEnv() : deps.config;
  if (!c) return { ok: false, why: 'this deployment binds no visitor' };
  const target = bindTargetOf(GUEST_VISITOR_TYPE, input.classification, (c) => defaultProfileRegistry.grantsFor(c));
  if (!target) return { ok: false, why: `no visit continues at "${input.classification}"` };
  const personId = personIdFromArn(input.personArn);
  if (!personId) return { ok: false, why: 'the bind names no AppInstanceUser' };
  const appInstanceArn = deps.appInstanceArn ?? process.env.APP_INSTANCE_ARN ?? '';
  const conversationArn = ownConversationArnOf(appInstanceArn, input.classification, personId);
  const lambda = deps.lambda ?? (defaultLambda ??= new LambdaClient({}));
  const guestCreator = await Promise.resolve(deps.guestCreator ?? guestCreatorOf(c)).catch(() => '');
  let handedOff = false;
  let gone = false;
  if (guestCreator) {
    // THE RECORD FIRST, so the hand-off never arrives before the reference it is checked against. On a bind the visitor's
    // AppInstanceUser is the account, so the record names the same person twice. A replay records and names again: the record
    // never rewrites a visit a router has claimed (`recordVisit`), and a visit already carried over answers `gone`.
    const table = deps.recordVisit ? '' : await guestProfileTable(c).catch(() => '');
    const recorded = await (deps.recordVisit ?? recordVisit)(personId, { conversation: input.guestChannelArn, visitor: input.personArn, classification: input.classification }, new Date((deps.now ?? Date.now)()), table ? { table } : {})
      .catch((err: unknown) => { console.error('[GuestBind] the visit could not be recorded on the person', { err: nameOf(err) }); return false; });
    const outcome = recorded
      ? await visitEventOutcome(lambda, guestCreator, { kind: 'became-person', classification: c.classification, channelArn: input.guestChannelArn, personArn: input.personArn, path: 'signed-up' })
      : 'failed';
    console.log(JSON.stringify({ _auditEvent: 'guest_bind_continued', personArn: input.personArn, sourceChannelArn: input.guestChannelArn, outcome, replay: !!input.replay }));
    // A CARRY-OVER THAT FAILED KEEPS THE VISIT: the conversation is not deleted, and the exchange asks for the same call again.
    if (outcome === 'failed') return { ok: false, why: 'the visit could not be carried over just now' };
    handedOff = outcome === 'ran';
    gone = outcome === 'gone';
    // THE VISITOR'S CONVERSATION GOES once the router has answered. Best-effort: it lapses on its own otherwise.
    if (outcome !== 'gone') await retireVisit(lambda, guestCreator, { classification: c.classification, channelArn: input.guestChannelArn });
  }
  // THE PERSON'S OWN CONVERSATION IS NAMED ONLY WHERE THE HAND-OFF OPENS IT, or opened it on the call this one replays.
  return { ok: true, ...(conversationArn && (handedOff || (input.replay && gone)) ? { conversationArn } : {}), handedOff };
}
