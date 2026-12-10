/**
 * THE IDENTITY PROVIDER LINKS THE VENDOR ACCOUNTS IT PROVISIONS (SPEC-CONNECTORS, "Linking from the identity provider's assignment"):
 * the identity provider is the source of truth for whose vendor account it is. The one generic linker. An adapter per provider (`idp-provisioning/`) reads its events and its API; this
 * module decides everything else.
 *
 * ── WHAT IT DECIDES ──────────────────────────────────────────────────────────────────────────────
 *
 *  1. AN EVENT IS A HINT. Its source and `detail-type` must be the issuer's declared ones; the adapter reads which user and which app it
 *     names, and nothing from it is written. An app no connector declares is skipped before the provider is asked anything.
 *  2. THE PERSON is the active `<issuer>|<subject>` row the credential exchange recorded for that user (tenet D14). No row, a `pending`
 *     one or an offboarded marker: skipped, nothing written, a refusal recorded (`no-person`). Never an email or a name.
 *  3. THE PROVIDER'S OWN RECORD, read now with the deployment's credential, decides: the user `active` and the assignment `active` with
 *     an id of the vendor's shape in the declared field links; the user `inactive` or `gone`, or the assignment `absent` or `inactive`,
 *     unlinks every row the person holds at that connector; anything else changes nothing. So a replayed, reordered or forged event
 *     converges to what the provider says now. A user the provider no longer has is `gone` only once the adapter confirmed the app and
 *     its own reach over users, and is unlinked at every provisioned connector, as a deactivation is, whether its lifecycle event or
 *     one app's event found it (each other app confirms it again). An answer the adapter calls
 *     `unclear` (a not-found it could not confirm, a refusal of scope) changes nothing and is told to the admins (`idp-answer-unclear`,
 *     always on). Where it is the user that could not be read clearly, the notice names the person by id and the connector, with the
 *     command that unlinks them, once per person, connector and reason in a run, at most
 *     `UNCLEAR_PERSON_NOTICES` persons a run, then once per connector and reason. A notice that could not be told marks its outcome
 *     `untold`, and the handler fails the invocation after it, so an event is retried and kept in the dead-letter queue, which alarms.
 *  4. A CONFLICT IS REFUSED: the account's row names another person, or the person holds another account of the connector by proof.
 *     Nothing is written; a `vendor_account_link_conflict` record and an `idp-link-conflict` notice (always on) go out. Another account
 *     this same issuer and app provisioned for the same person is replaced. Only the operator's explicit override (`preferIdp`) removes
 *     another person's row for an account, and only that account's.
 *  5. EVERY WRITE GOES THROUGH `writeLink` AND `unlinkRows` (`vendor-account-link.ts`), with their access records, `via: idp-provisioning`,
 *     and every new link's `account-linked` email.
 *  6. THE OPERATOR'S UNLINK (`{ op: 'unlink', issuer, person, callerProof }`, `npm run idp-links -- unlink`) removes every row a person
 *     the issuer knows holds at its provisioned connectors, the remedy an `idp-answer-unclear` notice names. Its operator is proven by
 *     STS as an override's is, and recorded (`via: idp-provisioning-operator`).
 */
import { createHash } from 'crypto';
import { GetCommand, PutCommand, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { IDP_PROVISIONING, PROVISIONED_ACCOUNT_SHAPES, type RuntimeIdpProvisioning } from '../../../lib/config/idp-provisioning';
import type { RuntimeConnector } from '../../../lib/config/connectors';
import { IDENTITIES_BY_ISSUER, IDENTITIES_BY_PERSON, issuerSubjectKey, parseIssuerSubjectKey, revokedMarkerKey, type IdentityRow } from './person-identity.js';
import { personIdFromArn, userArnFor } from './person-arn.js';
import { slackSubjectOf } from './connectors/slack-keys.js';
import { ownRows, unlinkRows, writeLink, VendorLinkRefused, type PinnedPerson, type VendorLinkDeps, type LinkRefusalCode } from './vendor-account-link.js';
import { adminNotice, type AdminNotice } from './admin-notice.js';
import type { AccessAuditLine } from './access-log.js';
import type { IdpApiDeps, IdpAssignment, IdpProvisioningAdapter, IdpUnclearReason } from './idp-provisioning/adapter.js';

type Sender = { send(command: unknown): Promise<any> };

/** How a row the identity provider wrote is marked, and what its records say. */
export const IDP_VIA = 'idp-provisioning';
export const IDP_OVERRIDE_VIA = 'idp-provisioning-override';
export const IDP_OPERATOR_VIA = 'idp-provisioning-operator';
/** How many persons a run names in an `idp-answer-unclear` notice before it tells each connector and reason once, with no person. */
export const UNCLEAR_PERSON_NOTICES = 20;

export interface LinkerDeps {
  doc: Sender;
  identitiesTable: string;
  /** The vendor link's state table, whose per-person, per-connector hold every link claims (`writeLink`). Absent: no person links their own. */
  stateTable?: string;
  /** The issuers whose provisioning links something, and the connectors they provision. */
  provisioning: readonly RuntimeIdpProvisioning[];
  connectors: readonly RuntimeConnector[];
  adapters: Readonly<Record<string, IdpProvisioningAdapter>>;
  /** The API dependencies for one issuer: the network, its one secret, the clock. */
  api(issuerId: string): IdpApiDeps;
  /** Writes one access record; throws when it cannot (`recordAccess`). */
  audit(line: AccessAuditLine): Promise<unknown>;
  /** Writes one refusal record; never throws (`recordRefusal`). */
  refusal(line: AccessAuditLine): Promise<unknown>;
  /** Tells the admins (`postAdminNotice`). */
  notice(n: AdminNotice): Promise<boolean>;
  /** Tells the person a new link was made to them (the `account-linked` email). */
  notifyLinked?(person: PinnedPerson, connector: RuntimeConnector): Promise<unknown>;
  /** A removed client surface account leaves the person's bound channels (`removeUnlinkedAccount`). */
  onUnlinked?: VendorLinkDeps['onUnlinked'];
  /** The ARN STS proves signed an override's `callerProof`, bound to its digest, or null (`callerArnFromSts`). Absent: no override. */
  callerArn?(proof: unknown, digest: string): Promise<string | null>;
  /** The deployment's app instance, which an operator's unlink names its person in. Absent: no unlink. */
  appInstanceArn?: string;
  /** Spends a proven `callerProof` once: whether it had not been spent before (`spendCallerProof`). Absent: no operator action. */
  spendProof?(proof: unknown): Promise<boolean>;
  now?: () => Date;
}

export type LinkResult =
  | 'linked' | 'already-linked' | 'replaced' | 'unlinked' | 'unchanged'
  | 'no-person' | 'no-account-id' | 'conflict' | 'account-offboarded' | 'undeclared-app' | 'not-provisioned';

export interface LinkOutcome {
  issuerId: string;
  userId: string;
  connectorId?: string;
  result: LinkResult;
  removed?: number;
  reason?: string;
  /** A notice this outcome raised could not be told to the admins: the handler fails the invocation after it. */
  untold?: true;
  /** The catch-up could not finish this part (the provider or a table did not answer, or the run reached its deadline): run it again. */
  failed?: true;
}

export interface ReconcileOptions {
  /** `<connector id>:<vendor user id>` accounts whose existing link to another person the operator chose to replace. */
  preferIdp?: ReadonlySet<string>;
  /** The operator's principal, as STS proved it for this override (`callerArn`), recorded on it; never what a payload names. */
  actor?: string;
  /** The unclear answers already told in this run, by connector and reason, so a catch-up tells each once. */
  told?: Set<string>;
  /** When the invocation ends (epoch ms): a catch-up stops taking on users `CATCH_UP_MARGIN_MS` before it. */
  deadline?: number;
}

const nowOf = (d: LinkerDeps) => d.now?.() ?? new Date();

/** The connector an issuer's app provisions, only where its declaration and the connector's agree and its rows are its own. */
function provisionedConnector(p: RuntimeIdpProvisioning, app: RuntimeIdpProvisioning['apps'][number], d: LinkerDeps): RuntimeConnector | null {
  const c = d.connectors.find((x) => x.id === app.connectorId);
  const by = (c as (RuntimeConnector & { provisionedBy?: { issuer: string; app: string } }) | undefined)?.provisionedBy;
  if (!c || !by || by.issuer !== p.issuerId || by.app !== app.app || c.namespace !== c.id || !PROVISIONED_ACCOUNT_SHAPES[c.vendor]) return null;
  return c;
}

async function personOf(p: RuntimeIdpProvisioning, userId: string, d: LinkerDeps): Promise<PinnedPerson | null> {
  const row = (await d.doc.send(new GetCommand({ TableName: d.identitiesTable, Key: { issuerSubject: issuerSubjectKey(p.issuerId, userId) }, ConsistentRead: true })))?.Item as IdentityRow | undefined;
  if (!row || row.status !== 'active' || typeof row.personArn !== 'string') return null;
  const personId = personIdFromArn(row.personArn);
  return personId ? { personId, personArn: row.personArn, issuerId: p.issuerId } : null;
}

const recordedOf = (p: RuntimeIdpProvisioning, app: string, userId: string) => ({ via: IDP_VIA, actorArn: `idp:${p.issuerId}`, idpIssuer: p.issuerId, idpApp: app, idpUser: userId });

async function conflict(
  p: RuntimeIdpProvisioning, app: RuntimeIdpProvisioning['apps'][number], userId: string, person: PinnedPerson, connector: RuntimeConnector,
  account: string, reason: 'account-of-another-person' | 'person-has-another-account', d: LinkerDeps,
): Promise<LinkOutcome> {
  const line: AccessAuditLine = {
    _auditEvent: 'vendor_account_link_conflict', timestamp: nowOf(d).toISOString(), personId: person.personId, personArn: person.personArn,
    issuer: connector.namespace, connectorId: connector.id, account, reason, ...recordedOf(p, app.app, userId),
  };
  await d.audit(line).catch((e: unknown) => console.error('[IdpLinker][SecurityEvent] a conflict could not be written to the access log', JSON.stringify(line), (e as Error)?.name));
  // THE ADMINS ARE TOLD, ALWAYS: a security notice no switch turns off.
  // EACH REASON ITS OWN REMEDY: a person's own other account is never moved by an override, so its notice names the person to unlink.
  const told = await d.notice(adminNotice({
    name: 'idp-link-conflict', values: { issuer: p.issuerId, connector: connector.id, account, reason, person: person.personId },
    ...(reason === 'person-has-another-account' ? { form: 'personHasAnother' } : {}),
  }, 'idp-link-conflict'));
  if (!told) console.error('[IdpLinker][SecurityEvent] a conflict could not be told to the admins', JSON.stringify({ connectorId: connector.id, reason }));
  return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'conflict', reason, ...(told ? {} : { untold: true as const }) };
}

/**
 * AN UNCLEAR ANSWER CHANGES NOTHING AND IS TOLD: the admins learn the issuer, the connector, the reason and, where there is one, the
 * person by their id (never an email or a name), with the command that unlinks them. Once per person, connector and reason in a run;
 * past `UNCLEAR_PERSON_NOTICES` persons in a run, once per connector and reason, naming no person.
 */
async function unclear(
  p: RuntimeIdpProvisioning, userId: string, connector: { id: string }, reason: IdpUnclearReason, d: LinkerDeps, opts: ReconcileOptions, person?: PinnedPerson,
): Promise<LinkOutcome> {
  const told = opts.told ?? new Set<string>();
  const named = person ? [...told].filter((k) => k.startsWith('person#')).length < UNCLEAR_PERSON_NOTICES : false;
  const key = named ? `person#${connector.id}#${reason}#${person!.personId}` : `${connector.id}#${reason}`;
  let untold = false;
  if (!told.has(key)) {
    told.add(key);
    const values = { issuer: p.issuerId, connector: connector.id, reason, ...(named ? { person: person!.personId } : {}) };
    const ok = await d.notice(adminNotice({ name: 'idp-answer-unclear', values, ...(named ? { form: 'person' } : {}) }, 'idp-answer-unclear'));
    if (!ok) {
      untold = true;
      console.error('[IdpLinker][SecurityEvent] an unclear answer could not be told to the admins', JSON.stringify({ connectorId: connector.id, reason }));
    }
  }
  return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'unchanged', reason: `unclear-${reason}`, ...(untold ? { untold: true as const } : {}) };
}

async function removeAll(p: RuntimeIdpProvisioning, app: RuntimeIdpProvisioning['apps'][number], userId: string, person: PinnedPerson, connector: RuntimeConnector, why: string, d: LinkerDeps): Promise<LinkOutcome> {
  const removed = await unlinkRows(person, connector, { ...d, connectors: d.connectors, now: d.now }, { ...recordedOf(p, app.app, userId), reason: why });
  return { issuerId: p.issuerId, userId, connectorId: connector.id, result: removed ? 'unlinked' : 'unchanged', removed, reason: why };
}

/**
 * What one reconcile already knows, so a user's several apps read the same thing once: the person's row, and a user state the provider
 * answered with a record of the user (200), which does not depend on the app it was read for. A `gone` or an unclear user is read again
 * for each app, because each is confirmed against that app.
 */
interface Known {
  person?: PinnedPerson | null;
  user?: 'active' | 'inactive' | 'other';
}

/** An offboarded account: refused, and recorded. */
async function offboarded(p: RuntimeIdpProvisioning, app: RuntimeIdpProvisioning['apps'][number], userId: string, person: PinnedPerson, connector: RuntimeConnector, d: LinkerDeps): Promise<LinkOutcome> {
  await d.refusal({
    _auditEvent: 'vendor_account_link_refused', timestamp: nowOf(d).toISOString(), outcome: 'refused', reason: 'account-offboarded',
    personId: person.personId, issuer: connector.namespace, connectorId: connector.id, ...recordedOf(p, app.app, userId),
  });
  return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'account-offboarded' };
}

/**
 * `Identities` as `writeLink` reads it, less the rows this reconcile removed and confirmed gone by a consistent read: the `byPerson`
 * index is eventually consistent, so a row deleted a moment ago can still be listed there, and would refuse the link that replaces it.
 */
function withoutRemoved(doc: Sender, removed: ReadonlySet<string>): Sender {
  if (!removed.size) return doc;
  return {
    async send(command: unknown) {
      const out = await doc.send(command);
      const input = (command as { input?: { IndexName?: string } }).input;
      if (!(command instanceof QueryCommand) || input?.IndexName !== IDENTITIES_BY_PERSON || !Array.isArray(out?.Items)) return out;
      return { ...out, Items: (out.Items as IdentityRow[]).filter((r) => !removed.has(r.issuerSubject)) };
    },
  };
}

/**
 * RECONCILE ONE USER'S ASSIGNMENT OF ONE APP against the provider's own record now. `assignment` is one the caller already read from
 * the provider in this run (the catch-up's listing); `known` carries what a user's other apps already read.
 */
export async function reconcileAssignment(
  p: RuntimeIdpProvisioning, app: RuntimeIdpProvisioning['apps'][number], userId: string, d: LinkerDeps, opts: ReconcileOptions = {},
  listed?: IdpAssignment, known: Known = {},
): Promise<LinkOutcome> {
  const def = IDP_PROVISIONING[p.adapter];
  const adapter = d.adapters[p.adapter];
  if (!def || !adapter || !def.userId.test(userId)) return { issuerId: p.issuerId, userId, result: 'unchanged', reason: 'unreadable' };
  const connector = provisionedConnector(p, app, d);
  if (!connector) return { issuerId: p.issuerId, userId, connectorId: app.connectorId, result: 'not-provisioned' };

  // THE PERSON: the issuer's own row for this user, active. Nothing is held for a person who has not signed in.
  if (known.person === undefined) known.person = await personOf(p, userId, d);
  const person = known.person;
  if (!person) {
    await d.refusal({
      _auditEvent: 'vendor_account_link_refused', timestamp: nowOf(d).toISOString(), outcome: 'refused', reason: 'no-person',
      issuer: connector.namespace, connectorId: connector.id, ...recordedOf(p, app.app, userId),
    });
    return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'no-person' };
  }

  // THE PROVIDER'S RECORD NOW, never the event's.
  const api = d.api(p.issuerId);
  // THE APP IT IS READ FOR is named, so a user the provider no longer has is `gone` only once that app is confirmed.
  const user = known.user ?? await adapter.user(p, userId, api, app.app);
  if (user === 'active' || user === 'inactive' || user === 'other') known.user = user;
  // WHETHER THE USER STILL EXISTS IS UNCLEAR: the person is named, so an admin can unlink them where they were removed.
  if (typeof user === 'object') return unclear(p, userId, connector, user.reason, d, opts, person);
  if (user === 'inactive' || user === 'gone') return removeAll(p, app, userId, person, connector, `user-${user}`, d);
  if (user !== 'active') {
    // A USER IN ANOTHER STATE (locked out, password expired, in recovery) links nothing new, and its assignment is still read: an
    // unassignment is a clear no, followed whatever state the user is in.
    if (user === 'other') {
      const was = listed ?? await adapter.assignment(p, app.app, userId, api);
      if (was.state === 'absent' || was.state === 'inactive') return removeAll(p, app, userId, person, connector, `assignment-${was.state}`, d);
    }
    return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'unchanged', reason: 'user-state' };
  }
  const assignment = listed ?? await adapter.assignment(p, app.app, userId, api);
  // THE USER STANDS: an assignment read the provider could not answer clearly is the declaration's or the API client's, told once per
  // connector and reason, naming the person only where it is the user that could not be found.
  if (assignment.state === 'unclear') return unclear(p, userId, connector, assignment.reason, d, opts, assignment.reason === 'user-not-found' ? person : undefined);
  if (assignment.state === 'absent' || assignment.state === 'inactive') return removeAll(p, app, userId, person, connector, `assignment-${assignment.state}`, d);
  if (assignment.state !== 'active') return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'unchanged', reason: 'assignment-state' };
  const fields = assignment.fields;

  // THE ACCOUNT: the declared field, of the vendor's own shape. Not yet provisioned at the vendor: nothing changes.
  const raw = fields[app.field];
  if (typeof raw !== 'string' || !PROVISIONED_ACCOUNT_SHAPES[connector.vendor].test(raw)) {
    return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'no-account-id' };
  }
  const subject = connector.vendor === 'slack' ? slackSubjectOf(app.teamId ?? '', raw) : raw;
  if (connector.vendor === 'slack' && !(app.teamId && connector.slack?.teamIds.includes(app.teamId))) {
    return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'no-account-id' };
  }
  const account = `${connector.id}:${subject}`;
  const row = async (k: string) => (await d.doc.send(new GetCommand({ TableName: d.identitiesTable, Key: { issuerSubject: k }, ConsistentRead: true })))?.Item as
    (IdentityRow & { via?: string; provisionedFrom?: string }) | undefined;

  // EVERYTHING THAT COULD REFUSE THE LINK IS DECIDED BEFORE ANYTHING IS REMOVED, so a refusal leaves every row as it was.
  // THE ACCOUNT'S ROW: the person's already, or another person's (a conflict, unless the operator chose the provider's).
  const key = issuerSubjectKey(connector.namespace, subject);
  const existing = await row(key);
  if (existing?.personArn === person.personArn && existing.status === 'active') return { issuerId: p.issuerId, userId, connectorId: connector.id, result: 'already-linked' };
  let holder: PinnedPerson | null = null;
  if (existing) {
    const holderId = typeof existing.personArn === 'string' ? personIdFromArn(existing.personArn) : null;
    if (!opts.preferIdp?.has(account) || !holderId || !opts.actor) return conflict(p, app, userId, person, connector, subject, 'account-of-another-person', d);
    holder = { personId: holderId, personArn: existing.personArn, issuerId: p.issuerId };
  }
  // THE PERSON'S OTHER ACCOUNTS OF THE CONNECTOR: one this issuer and app provisioned is replaced; one made by proof is a conflict.
  const replace: string[] = [];
  for (const own of await ownRows(person.personArn, connector.namespace, d)) {
    const other = parseIssuerSubjectKey(own.issuerSubject)?.subject;
    if (!other || other === subject) continue;
    const full = await row(own.issuerSubject);
    if (!full) continue;
    if (full.via !== IDP_VIA || full.provisionedFrom !== `${p.issuerId}#${app.app}`) return conflict(p, app, userId, person, connector, subject, 'person-has-another-account', d);
    replace.push(other);
  }
  // AN OFFBOARDED ACCOUNT is refused before anything is removed.
  if (await row(revokedMarkerKey(connector.namespace, subject))) return offboarded(p, app, userId, person, connector, d);

  // THE CHANGES: the other person's row for this account (the operator's override), then the person's replaced accounts.
  if (holder) {
    await unlinkRows(holder, connector, d,
      { via: IDP_OVERRIDE_VIA, actorArn: opts.actor, actorProvenBy: 'sts:GetCallerIdentity', reason: 'operator-preferred-the-identity-provider', idpIssuer: p.issuerId, idpApp: app.app }, (s) => s === subject);
  }
  const removed = new Set<string>();
  for (const other of replace) {
    await unlinkRows(person, connector, d, { ...recordedOf(p, app.app, userId), reason: 'replaced' }, (s) => s === other);
    const k = issuerSubjectKey(connector.namespace, other);
    if (!(await row(k))) removed.add(k);
  }

  const refuse = async (code: LinkRefusalCode, detail: string, extra: Record<string, unknown> = {}): Promise<never> => {
    // THE REASON IS CARRIED AS DATA, never read back out of the message.
    throw Object.assign(new VendorLinkRefused(code, detail), { reason: typeof extra.reason === 'string' ? extra.reason : undefined });
  };
  try {
    const linked = await writeLink(person, connector, subject, { ...d, doc: withoutRemoved(d.doc, removed) }, refuse, recordedOf(p, app.app, userId),
      { via: IDP_VIA, provisionedFrom: `${p.issuerId}#${app.app}` });
    if (linked.created) await d.notifyLinked?.(person, connector).catch((e: unknown) => console.warn('[IdpLinker] the link notice could not be sent', (e as Error)?.name));
    return { issuerId: p.issuerId, userId, connectorId: connector.id, result: replace.length ? 'replaced' : linked.created ? 'linked' : 'already-linked' };
  } catch (err) {
    if (!(err instanceof VendorLinkRefused) || err.code === 'LINK_UNAVAILABLE') throw err;
    if ((err as VendorLinkRefused & { reason?: string }).reason === 'account-offboarded') return offboarded(p, app, userId, person, connector, d);
    // LINKED MEANWHILE, TO SOMEONE: the same as finding it so.
    return conflict(p, app, userId, person, connector, subject, err.code === 'PERSON_ALREADY_LINKED' ? 'person-has-another-account' : 'account-of-another-person', d);
  }
}

/** Every declared app of the issuer, for one user: a user's lifecycle event, or an event naming no single app. */
export async function reconcileUser(p: RuntimeIdpProvisioning, userId: string, d: LinkerDeps, opts: ReconcileOptions = {}): Promise<LinkOutcome[]> {
  const out: LinkOutcome[] = [];
  // THE PERSON'S ROW AND THE USER'S RECORD ARE READ ONCE for all of the user's apps.
  const known: Known = {};
  for (const app of p.apps) out.push(await reconcileAssignment(p, app, userId, d, opts, undefined, known));
  return out;
}

/** An EventBridge event: which issuer it is from, and the hints it names. Anything else changes nothing. */
export async function reconcileEvent(event: { source?: unknown; 'detail-type'?: unknown; detail?: unknown }, d: LinkerDeps): Promise<LinkOutcome[]> {
  // THE SOURCE CHECKED AGAIN, behind the rule that matched it: exactly one declared issuer's (synth refuses two issuers sharing one).
  const matching = d.provisioning.filter((x) => x.eventSource === event.source);
  const p = matching.length === 1 ? matching[0] : undefined;
  const def = p ? IDP_PROVISIONING[p.adapter] : undefined;
  const adapter = p ? d.adapters[p.adapter] : undefined;
  if (!p || !def || !adapter || event['detail-type'] !== def.eventSource.detailType) {
    console.error('[IdpLinker][SecurityEvent] an event from no declared provisioning source was refused', JSON.stringify({ source: String(event.source).slice(0, 200), issuers: matching.length }));
    return [];
  }
  const out: LinkOutcome[] = [];
  // AN EVENT'S NOTICES ARE TOLD ONCE EACH, as a catch-up's are.
  const run: ReconcileOptions = { told: new Set() };
  for (const hint of adapter.hintsOf(event.detail)) {
    if (!hint.appId) { out.push(...await reconcileUser(p, hint.userId, d, run)); continue; }
    const app = p.apps.find((a) => a.app === hint.appId);
    // AN APP NO CONNECTOR DECLARES: the provider is not asked, and nothing is written.
    if (!app) { out.push({ issuerId: p.issuerId, userId: hint.userId, result: 'undeclared-app' }); continue; }
    const one = await reconcileAssignment(p, app, hint.userId, d, run);
    out.push(one);
    // A USER THE PROVIDER NO LONGER HAS, OR HAS DEACTIVATED, read at one app's event, is unlinked at every connector the issuer
    // provisions, as its lifecycle event would unlink it: each other app reads the user again (a `gone` is confirmed against that app).
    if (one.reason === 'user-gone' || one.reason === 'user-inactive') {
      for (const other of p.apps) if (other !== app) out.push(await reconcileAssignment(p, other, hint.userId, d, run));
    }
  }
  return out;
}

/** How long before its deadline a catch-up stops taking on another user, so it ends with its outcomes rather than a timeout. */
export const CATCH_UP_MARGIN_MS = 30_000;

/**
 * THE OPERATOR'S CATCH-UP, on demand and never on a schedule (tenet D6):
 *
 *  1. each declared app's current assignments are listed. An app whose listing the provider could not give clearly, or at all, is
 *     reconciled not at all in this run: the admins are told (unclear), or the outcome is marked failed (unavailable);
 *  2. every person a listed app's connector links is reconciled first, so an assignment removed while its event was lost is removed
 *     before anything new is linked, and a run cut short has done its removals;
 *  3. then each current assignment, from the listing itself.
 *
 * One user the provider could not answer is marked failed and the run goes on. Past its deadline, the run stops with an outcome that
 * says so. The operator's script exits non-zero on either, and the run is repeated: every step converges, so a repeat is safe.
 */
export async function catchUp(p: RuntimeIdpProvisioning, d: LinkerDeps, opts: ReconcileOptions = {}): Promise<LinkOutcome[]> {
  const adapter = d.adapters[p.adapter];
  if (!adapter) return [];
  const out: LinkOutcome[] = [];
  const done = new Set<string>();
  const run: ReconcileOptions = { ...opts, told: opts.told ?? new Set() };
  const late = () => opts.deadline !== undefined && Date.now() > opts.deadline - CATCH_UP_MARGIN_MS;
  const stopped = (): LinkOutcome => ({ issuerId: p.issuerId, userId: '', result: 'unchanged', reason: 'stopped-at-deadline', failed: true });
  const once = async (app: RuntimeIdpProvisioning['apps'][number], userId: string, listed?: IdpAssignment): Promise<LinkOutcome> => {
    try {
      return await reconcileAssignment(p, app, userId, d, run, listed);
    } catch (err) {
      // ONE USER THE PROVIDER OR THE TABLE COULD NOT ANSWER: marked failed, and the run goes on.
      console.error('[IdpLinker] a user could not be reconciled in the catch-up', JSON.stringify({ connectorId: app.connectorId, err: (err as Error)?.name }));
      return { issuerId: p.issuerId, userId, connectorId: app.connectorId, result: 'unchanged', reason: 'unavailable', failed: true };
    }
  };

  const listings = new Map<string, Array<{ userId: string; assignment: IdpAssignment }>>();
  for (const app of p.apps) {
    try {
      listings.set(app.app, await adapter.assignments(p, app.app, d.api(p.issuerId)));
    } catch (err) {
      // A LISTING THE PROVIDER COULD NOT GIVE CLEARLY: nothing of this app is reconciled, and the admins are told.
      if ((err as Error)?.name === 'IdpUnclear') out.push(await unclear(p, '', { id: app.connectorId }, (err as { reason: IdpUnclearReason }).reason, d, run));
      else if ((err as Error)?.name === 'IdpUnavailable') out.push({ issuerId: p.issuerId, userId: '', connectorId: app.connectorId, result: 'unchanged', reason: 'listing-unavailable', failed: true });
      else throw err;
    }
  }

  // THE PERSON'S USERS AT THIS ISSUER, read once per person in a run (the linker never writes an issuer's row, so it cannot change).
  const usersOf = new Map<string, string[]>();
  for (const app of p.apps) {
    const listing = listings.get(app.app);
    const connector = provisionedConnector(p, app, d);
    if (!listing || !connector) continue;
    const assigned = new Map(listing.map((a) => [a.userId, a.assignment]));
    for (const personArn of await personsLinkedAt(connector, d)) {
      let users = usersOf.get(personArn);
      if (!users) {
        users = (await ownRows(personArn, p.issuerId, d)).map((r) => parseIssuerSubjectKey(r.issuerSubject)?.subject).filter((s): s is string => !!s);
        usersOf.set(personArn, users);
      }
      for (const userId of users) {
        if (done.has(`${app.app}#${userId}`)) continue;
        if (late()) return [...out, stopped()];
        done.add(`${app.app}#${userId}`);
        out.push(await once(app, userId, assigned.get(userId)));
      }
    }
  }
  for (const app of p.apps) {
    for (const { userId, assignment } of listings.get(app.app) ?? []) {
      if (done.has(`${app.app}#${userId}`)) continue;
      if (late()) return [...out, stopped()];
      done.add(`${app.app}#${userId}`);
      out.push(await once(app, userId, assignment));
    }
  }
  return out;
}

/**
 * The persons a connector's rows name: its own namespace alone, by the `byIssuer` index with the namespace as its leading key (which
 * IAM holds the linker to: its provisioned connectors' namespaces), the key and person alone. Never a Scan, which no key bounds.
 */
async function personsLinkedAt(connector: RuntimeConnector, d: LinkerDeps): Promise<string[]> {
  const out = new Set<string>();
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  for (let page = 0; page < 1000; page++) {
    const r = await d.doc.send(new QueryCommand({
      TableName: d.identitiesTable, IndexName: IDENTITIES_BY_ISSUER,
      KeyConditionExpression: 'issuer = :ns',
      Select: 'SPECIFIC_ATTRIBUTES',
      ProjectionExpression: 'issuerSubject, personArn',
      ExpressionAttributeValues: { ':ns': connector.namespace },
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }));
    for (const item of (r?.Items ?? []) as IdentityRow[]) {
      if (typeof item.personArn === 'string' && parseIssuerSubjectKey(item.issuerSubject)?.issuer === connector.namespace) out.add(item.personArn);
    }
    ExclusiveStartKey = r?.LastEvaluatedKey;
    if (!ExclusiveStartKey) break;
  }
  return [...out];
}

const OVERRIDE = /^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9:_-]{1,80}$/;
/** How many accounts one override may name. The operator's script refuses more before it signs. */
export const MAX_OVERRIDES = 100;
const PERSON_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * WHO ASKED FOR AN OVERRIDE, PROVEN BY AWS, never by the payload. A Lambda invoke carries no caller identity the function can read, so
 * the operator's script sends a SigV4-signed `sts:GetCallerIdentity` request whose signed headers include `x-ae-override-digest`, the
 * hash of the exact override it asks for (`overrideDigest`). The linker sends that request to its own region's STS endpoint, never to
 * a URL the payload names; STS checks the signature (and its fifteen-minute window) and answers the signer's ARN, which is what is
 * recorded. The signer must be a principal of the linker's own AWS account, and a proof is spent once: the hash of its signature is
 * written to the access log by a conditional put that expires a minute after the five minutes a proof is accepted for
 * (`spendCallerProof`). A proof of another shape, for another override, of another account, already spent, or that STS refuses, and
 * the override is refused whole.
 */
export const OVERRIDE_DIGEST_HEADER = 'x-ae-override-digest';
/** The one request a proof may be: the body the operator's script signs and the linker sends to STS. */
export const STS_PROOF_BODY = 'Action=GetCallerIdentity&Version=2011-06-15';
const PROOF_HEADERS = new Set(['host', 'x-amz-date', 'x-amz-security-token', 'x-amz-content-sha256', 'content-type', 'authorization', OVERRIDE_DIGEST_HEADER]);
const PROOF_AGE_MS = 5 * 60_000;
const CALLER_ARN = /<Arn>(arn:aws[a-z-]*:(?:iam|sts)::(\d{12}):[A-Za-z0-9+=,.@_/:-]{1,512})<\/Arn>/;
/** A spent proof's key family in the access log, its own beside the records' day partitions: the hash of its signature alone. */
export const SPENT_PROOF_FAMILY = 'override-proof#';

/** The digest an override's proof is bound to: the issuer and the accounts exactly as sent, in order. */
export function overrideDigest(issuer: string, preferIdp: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify({ op: 'reconcile', issuer, preferIdp })).digest('hex');
}

/** The digest an operator's unlink is bound to: the issuer and the person exactly as sent. */
export function unlinkDigest(issuer: string, person: unknown): string {
  return createHash('sha256').update(JSON.stringify({ op: 'unlink', issuer, person })).digest('hex');
}

/**
 * THE PROOF IN THE ONE FORM BOTH CHECKS READ: its body and headers, each header name lower-cased and named once. A name that appears
 * twice in any case is refused, so the request sent to STS and the signature spent are the same request. Its signature and the time it
 * was signed are read from that form alone; anything else is null.
 */
function canonicalProof(proof: unknown): { headers: Record<string, string>; signature: string; signedAt: number } | null {
  const p = (proof ?? {}) as { headers?: unknown; body?: unknown };
  if (p.body !== STS_PROOF_BODY || !p.headers || typeof p.headers !== 'object' || Array.isArray(p.headers)) return null;
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(p.headers as Record<string, unknown>)) {
    const name = k.toLowerCase();
    if (!PROOF_HEADERS.has(name) || Object.prototype.hasOwnProperty.call(headers, name) || typeof v !== 'string' || v.length > 4096) return null;
    headers[name] = v;
  }
  const auth = /^AWS4-HMAC-SHA256 Credential=[A-Za-z0-9/_-]{1,200}, SignedHeaders=([a-z0-9;-]{1,500}), Signature=([0-9a-f]{64})$/.exec(headers.authorization ?? '');
  const signed = auth?.[1].split(';') ?? [];
  if (!auth || !signed.includes('host') || !signed.includes(OVERRIDE_DIGEST_HEADER) || !signed.includes('x-amz-date')) return null;
  const at = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(headers['x-amz-date'] ?? '');
  const signedAt = at ? Date.UTC(+at[1], +at[2] - 1, +at[3], +at[4], +at[5], +at[6]) : NaN;
  if (!Number.isFinite(signedAt)) return null;
  return { headers, signature: auth[2], signedAt };
}

/** The proof's headers, lower-cased, where it is a signed GetCallerIdentity bound to `digest` and signed in the last five minutes; else null. */
export function callerProofHeaders(proof: unknown, region: string, digest: string, now = Date.now()): Record<string, string> | null {
  const c = canonicalProof(proof);
  if (!c || c.headers.host !== `sts.${region}.amazonaws.com` || c.headers[OVERRIDE_DIGEST_HEADER] !== digest) return null;
  if (Math.abs(now - c.signedAt) > PROOF_AGE_MS) return null;
  return c.headers;
}

/**
 * Send a checked proof to the region's own STS endpoint, and answer the signer's ARN, or null where STS does not prove one. The signer
 * must be a principal of the linker's own AWS account (`account`): a proof signed with another account's credentials is refused.
 */
export async function callerArnFromSts(
  proof: unknown, digest: string, region: string,
  fetchFn: (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: 'error'; signal: AbortSignal }) => Promise<{ status: number; text(): Promise<string> }>,
  account: string,
): Promise<string | null> {
  if (!/^\d{12}$/.test(account)) return null;
  const headers = callerProofHeaders(proof, region, digest);
  if (!headers) return null;
  const r = await fetchFn(`https://sts.${region}.amazonaws.com/`, { method: 'POST', headers, body: STS_PROOF_BODY, redirect: 'error', signal: AbortSignal.timeout(5_000) });
  if (r.status !== 200) return null;
  const said = CALLER_ARN.exec(await r.text());
  return said && said[2] === account ? said[1] : null;
}

/**
 * SPEND A PROVEN PROOF ONCE: the hash of the signature STS verifies (read from the same canonical form `callerProofHeaders` sends, so a
 * second header of the same name is refused rather than spent in its place) written to the access log by a conditional put, kept a
 * minute past the last moment the proof is accepted (`expiresAt`, the table's TTL: five minutes after the later of its signing time and
 * now). A proof already spent, one of another shape, or one whose spend cannot be written is refused (false): the same signed request
 * never moves anything twice.
 */
export async function spendCallerProof(proof: unknown, deps: { doc: Sender; table: string; now?: () => Date }): Promise<boolean> {
  const c = canonicalProof(proof);
  if (!c || !deps.table) return false;
  const at = deps.now?.() ?? new Date();
  const acceptedUntil = Math.max(at.getTime(), c.signedAt) + PROOF_AGE_MS;
  try {
    await deps.doc.send(new PutCommand({
      TableName: deps.table,
      Item: {
        pk: `${SPENT_PROOF_FAMILY}${createHash('sha256').update(c.signature).digest('hex')}`, sk: 'spent', event: 'idp_override_proof_spent',
        at: at.toISOString(), expiresAt: Math.floor(acceptedUntil / 1000) + 60,
      },
      ConditionExpression: 'attribute_not_exists(pk)',
    }));
    return true;
  } catch (err) {
    if ((err as Error)?.name !== 'ConditionalCheckFailedException') console.error('[IdpLinker][SecurityEvent] a proof could not be spent, so its action is refused', (err as Error)?.name);
    return false;
  }
}

/**
 * THE LINKER'S INPUT: an EventBridge event from the issuer's rule, or the operator's call (`{ op: 'reconcile', issuer, preferIdp?,
 * callerProof? }` or `{ op: 'unlink', issuer, person, callerProof }`), which only a principal granted `lambda:InvokeFunction` makes. An
 * override (`preferIdp`) and an unlink each need a `callerProof` STS accepts, and record the ARN STS answered; an `actor` in the
 * payload is never read. Any other shape changes nothing.
 */
export async function handleLinkerInput(input: unknown, d: LinkerDeps, opts: Pick<ReconcileOptions, 'deadline'> = {}): Promise<LinkOutcome[]> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const i = input as Record<string, unknown>;
  if (typeof i.source === 'string' || 'detail-type' in i) return reconcileEvent(i as { source?: unknown; 'detail-type'?: unknown; detail?: unknown }, d);
  if (i.op !== 'reconcile' && i.op !== 'unlink') return [];
  const p = d.provisioning.find((x) => x.issuerId === i.issuer);
  if (!p) return [];
  if (i.op === 'unlink') return operatorUnlink(p, i, d);
  const asked = Array.isArray(i.preferIdp) ? (i.preferIdp as unknown[]) : [];
  // AT MOST `MAX_OVERRIDES` ACCOUNTS AN OVERRIDE: more is refused whole, before its proof is read, as the script refuses it.
  if (asked.length > MAX_OVERRIDES) return [{ issuerId: p.issuerId, userId: '', result: 'unchanged', reason: 'override-too-many' }];
  const prefer = asked.filter((s): s is string => typeof s === 'string' && OVERRIDE.test(s));
  if (!prefer.length) return catchUp(p, d, opts);
  // THE OPERATOR, AS STS PROVES THEM, bound to this exact override, and the proof spent once.
  const actor = await provenOperator(i.callerProof, overrideDigest(p.issuerId, asked), p, IDP_OVERRIDE_VIA, d);
  if (typeof actor !== 'string') return [actor];
  return catchUp(p, d, { ...opts, preferIdp: new Set(prefer), actor });
}

/**
 * THE OPERATOR AN ACTION'S PROOF NAMES, or the refusal it is: STS must prove the signer, of the linker's own account, for this exact
 * digest, and the proof must not have been spent before. A refusal is recorded and logged as a security event, and moves nothing.
 */
async function provenOperator(proof: unknown, digest: string, p: RuntimeIdpProvisioning, via: string, d: LinkerDeps): Promise<string | LinkOutcome> {
  const actor = d.callerArn ? await d.callerArn(proof, digest).catch(() => null) : null;
  const fresh = actor && d.spendProof ? await d.spendProof(proof).catch(() => false) : false;
  if (actor && fresh) return actor;
  const reason = actor ? 'override-proof-spent' : 'override-caller-unproven';
  console.error('[IdpLinker][SecurityEvent] an operator action AWS did not prove, or whose proof was spent, was refused', JSON.stringify({ issuer: p.issuerId, reason }));
  await d.refusal({
    _auditEvent: 'vendor_account_link_refused', timestamp: nowOf(d).toISOString(), outcome: 'refused', reason, issuer: p.issuerId, via,
  });
  return { issuerId: p.issuerId, userId: '', result: 'unchanged', reason };
}

/**
 * THE OPERATOR'S UNLINK: every row a person the issuer knows holds at the issuer's provisioned connectors removed, each recorded with
 * the operator STS proves signed this exact unlink (`via: idp-provisioning-operator`). The remedy an `idp-answer-unclear` notice names
 * for a person the identity provider no longer shows. A person of another shape, or one with no row at the issuer, moves nothing.
 */
async function operatorUnlink(p: RuntimeIdpProvisioning, i: Record<string, unknown>, d: LinkerDeps): Promise<LinkOutcome[]> {
  const personId = typeof i.person === 'string' && PERSON_ID.test(i.person) ? i.person : '';
  const personArn = personId && d.appInstanceArn ? userArnFor(d.appInstanceArn, personId) : '';
  if (!personArn || personIdFromArn(personArn) !== personId) return [{ issuerId: p.issuerId, userId: '', result: 'unchanged', reason: 'unlink-person-unreadable' }];
  const actor = await provenOperator(i.callerProof, unlinkDigest(p.issuerId, i.person), p, IDP_OPERATOR_VIA, d);
  if (typeof actor !== 'string') return [actor];
  // A PERSON THE ISSUER KNOWS: one row of theirs at the issuer, whatever its state.
  if (!(await ownRows(personArn, p.issuerId, d)).length) {
    await d.refusal({
      _auditEvent: 'vendor_account_link_refused', timestamp: nowOf(d).toISOString(), outcome: 'refused', reason: 'not-the-issuers-person',
      personId, issuer: p.issuerId, via: IDP_OPERATOR_VIA, actorArn: actor,
    });
    return [{ issuerId: p.issuerId, userId: '', result: 'no-person', reason: 'not-the-issuers-person' }];
  }
  const person: PinnedPerson = { personId, personArn, issuerId: p.issuerId };
  const out: LinkOutcome[] = [];
  for (const app of p.apps) {
    const connector = provisionedConnector(p, app, d);
    if (!connector) continue;
    const removed = await unlinkRows(person, connector, d, {
      via: IDP_OPERATOR_VIA, actorArn: actor, actorProvenBy: 'sts:GetCallerIdentity', reason: 'operator-unlinked', idpIssuer: p.issuerId, idpApp: app.app,
    });
    out.push({ issuerId: p.issuerId, userId: '', connectorId: connector.id, result: removed ? 'unlinked' : 'unchanged', removed, reason: 'operator-unlinked' });
  }
  return out;
}
