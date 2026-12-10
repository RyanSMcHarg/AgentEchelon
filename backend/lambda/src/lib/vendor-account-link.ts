/**
 * A PERSON LINKS THEIR OWN VENDOR ACCOUNT (P-13, PLAN 6.2 C9, C10, C15): the row `<connector id>|<vendor user id>` in `Identities`,
 * which a connector reads to name that person when the vendor names the account (`connector-participants.ts`), is written only
 * here, only for the person whose own session asks, and only for the account the vendor itself says that session authorized.
 *
 * ── THE FLOW ─────────────────────────────────────────────────────────────────────────────────────
 *
 *  1. START, on the person's pinned session: the client sends the S256 challenge of a PKCE verifier it keeps. A fresh `state`
 *     (32 random bytes) is stored by its hash with the person, the connector and the challenge, for `LINK_STATE_TTL_SECONDS` at
 *     most, and the answer is the vendor's fixed authorize URL with the connector's client id, the declared redirect URI, the
 *     scopes, the state and the challenge.
 *  2. The vendor returns the person's browser to the declared redirect URI with `code` and `state`.
 *  3. COMPLETE, on the person's pinned session, with `code`, `state` and the verifier:
 *      - the state is taken once (a delete returning what it held), so a second use finds nothing;
 *      - it must be unexpired, and name this person and this connector;
 *      - the verifier's S256 must equal the stored challenge, before the vendor is asked anything;
 *      - the code is exchanged at the vendor's fixed token URL with the verifier, the declared redirect URI and the client;
 *      - the vendor's own "who am I" names the account; nothing from the browser does;
 *      - the token is revoked at the vendor and never stored or logged (outbound calls run as the integration, ADR-069 decision 12);
 *      - the row is written by a conditional put, refused when the account is another person's, was offboarded, or the person
 *        already holds a row of this connector;
 *      - an access record `vendor_account_linked` is written; a link whose record cannot be written is taken back and refused.
 *  4. UNLINK, on the person's pinned session: the person's own rows of the connector are deleted, each conditioned on still naming
 *     them, with a `vendor_account_unlinked` record.
 *
 * ── WHO MAY WRITE A LINK ─────────────────────────────────────────────────────────────────────────
 *
 * `writeLink` is the one writer of `<connector id>|<vendor user id>`, and three callers reach it:
 *  - A PERSON'S OWN SESSION (start, complete, a link token, unlink): a person the edge resolved through an active `Identities` row
 *    (`callerPerson`, source `edge`), never a guest, a host assertion, a console session or an IAM principal, and never a person named
 *    in the body.
 *  - THE CONFIRM ROUTE (`confirmSurfaceVendorLink`), IAM-authorized: a session of one classification's vendor-link role, which the
 *    person vend mints for one verified press and whose grant admits the path only for the person and the pending link its tags name.
 *    The person written is the pending link's, recorded when an offer minted from a verified press was returned; never the body's.
 *  - THE IDENTITY PROVIDER'S LINKER (`idp-account-linker.ts`), with no session: the person it resolved from the provider's own record
 *    of the assignment, for a connector that provider provisions alone.
 *
 * The link routes' role writes `Identities` rows only under the linking connectors' own namespaces (`VendorAccountLinkBoundary`,
 * `lib/constructs/vendor-account-link.ts`), and the linker's role only under its provisioned connectors' (`lib/constructs/idp-account-linker.ts`).
 */
import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import {
  TOKEN_LINK_VENDORS, VENDORS, VENDOR_OFFER_PREFIX, VENDOR_PENDING_PREFIX, connectorVendorLinkRoleName, surfaceLinkableConnectors, vendorSignedInUriOf,
  type RuntimeConnector, type VendorLinkEndpoints,
} from '../../../lib/config/connectors';
import { IDENTITIES_BY_PERSON, issuerSubjectKey, parseIssuerSubjectKey, revokedMarkerKey, type IdentityRow } from './person-identity.js';
import type { AccessAuditLine } from './access-log.js';
import { assumedRoleOf, personIdFromArn } from './person-arn.js';
import { INVISIBLE } from './relay-file-read.js';
import { stripMessageMarkers } from './message-markers.js';
import { slackSubjectOf } from './connectors/slack-keys.js';
import { SlackSignInRefused, slackAuthorizeUrl, slackIdTokenFor, verifySlackIdToken } from './connectors/slack-sign-in.js';

type Sender = { send(command: unknown): Promise<any> };
type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body?: URLSearchParams; signal?: AbortSignal; redirect?: 'error' }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** How long a started link waits for its callback. */
export const LINK_STATE_TTL_SECONDS = 600;
export const VENDOR_TIMEOUT_MS = 5_000;
/** A PKCE verifier (RFC 7636 4.1) and an S256 challenge (43 base64url characters). */
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const STATE = /^[A-Za-z0-9_-]{43}$/;
const MAX_CODE = 2048;

export const LINK_REFUSALS = {
  /** No person's own session, or one that may not link. */
  LINK_NOT_SIGNED_IN: 401,
  LINK_NOT_SUPPORTED: 403,
  /** No declared connector a person may link by that id. */
  UNKNOWN_CONNECTOR: 404,
  BAD_REQUEST: 400,
  /** The state is unknown, used, expired, or bound to another person or connector. */
  LINK_STATE_REFUSED: 400,
  /** The PKCE verifier does not answer the challenge the link started with. */
  LINK_VERIFIER_REFUSED: 400,
  /** The vendor refused the code, or its answer names no account. */
  VENDOR_REFUSED: 502,
  VENDOR_UNAVAILABLE: 503,
  /** The vendor account is another person's, or was offboarded. */
  ACCOUNT_ALREADY_LINKED: 409,
  /** The account that signed in to the vendor is not the one the link offer was made for. */
  LINK_ACCOUNT_MISMATCH: 403,
  /** The person already holds an account of this connector: unlink it first. */
  PERSON_ALREADY_LINKED: 409,
  LINK_UNAVAILABLE: 503,
} as const;
export type LinkRefusalCode = keyof typeof LINK_REFUSALS;

export class VendorLinkRefused extends Error {
  readonly status: number;
  constructor(readonly code: LinkRefusalCode, detail: string) {
    super(detail);
    this.name = 'VendorLinkRefused';
    this.status = LINK_REFUSALS[code];
  }
}

/** The person a pinned session names: resolved by the edge, never read from a request body. */
export interface PinnedPerson {
  personId: string;
  personArn: string;
  /** The registry issuer the session was signed by. */
  issuerId: string;
}

export interface LinkStateItem {
  pk: string;
  personId: string;
  connectorId: string;
  challenge: string;
  expiresAt: number;
  ttl: number;
  /** Sign in with Slack: the nonce its id_token must echo, and the key of the link offer it completes. */
  nonce?: string;
  offer?: string;
  /**
   * A vendor link started from a client surface's app home (`surface`): completed on its return route alone, with the PKCE verifier
   * generated here and held in this row, since no client holds it.
   */
  via?: 'surface' | 'surface-sign-in';
  verifier?: string;
  /** A surface link: the hash of the binding the browser that opened its offer holds in its cookie. */
  browser?: string;
  /** A surface link's Sign in with Slack leg: the offer's surface connector and Slack account, which the `id_token` must name. */
  surfaceConnectorId?: string;
  userTeam?: string;
  userId?: string;
}

export interface VendorLinkDeps {
  doc: Sender;
  stateTable: string;
  identitiesTable: string;
  connectors: readonly RuntimeConnector[];
  oauthClient(connectorId: string): Promise<{ clientId: string; clientSecret: string }>;
  /** Writes one access record; throws when it cannot (`recordAccess`). */
  audit(line: AccessAuditLine): Promise<unknown>;
  /** Writes one refusal record; never throws (`recordRefusal`). */
  refusal?(line: AccessAuditLine): Promise<unknown>;
  /** Removes an unlinked client surface account from the bound channels of the person's conversations. */
  onUnlinked?(pinned: PinnedPerson, connector: RuntimeConnector, subject: string): Promise<unknown>;
  /** Tells the person, out of band, that an account was linked to them (a transactional email). */
  notifyLinked?(pinned: PinnedPerson, connector: RuntimeConnector): Promise<unknown>;
  /** The link token table, where a connector links by one. */
  surfaceLinkTable?: string;
  /**
   * Sends a pending vendor link's confirmation card to the client surface account it is for, through that connector's sender
   * (its `link-confirm` alias); resolves false where it was not sent.
   */
  sendLinkConfirm?(card: LinkConfirmCard): Promise<boolean>;
  /** The deployment's resource prefix, which names the vendor-link role a confirmation must come from. */
  resourcePrefix?: string;
  fetch?: FetchLike;
  now?: () => Date;
  random?: (n: number) => Buffer;
}

/**
 * A PENDING LINK'S CARD, as the routes hand it to the surface sender. The vendor account is named twice, by two fields the card keeps
 * apart: its id, of the vendor's own id shape (`accountId`), which decides what "Link it" writes and which nothing the vendor's
 * display name carries can change, and its display name (`accountName`), shown beside it as data. `teamId` is the workspace the card is
 * posted through: the presser's own, which their linked account is keyed by and a press of the card comes from.
 */
export interface LinkConfirmCard {
  surfaceConnectorId: string;
  teamId: string;
  userId: string;
  pendingId: string;
  connectorId: string;
  vendor: string;
  accountId: string;
  accountName?: string;
}

const b64url = (b: Buffer) => b.toString('base64url');
/** C0 and C1 controls, DEL, and the line and paragraph separators: each would break a line or carry nothing a person can read. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
/** Half of a surrogate pair, which a cut can leave and no surface renders. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;
/**
 * A DISPLAY NAME AS SHOWN TO A PERSON, which decides nothing: one line, with no control, invisible or direction-changing character
 * (`INVISIBLE`, the one class `relay-file-read.ts` keeps), no internal marker and no half of one (`stripMessageMarkers`, a bare
 * `NAVIGATE_CHANNEL:` and an unpaired comment delimiter), at most `max` whole characters; '' for none. Cut by code point, so no
 * surrogate pair is split.
 */
export function displayNameOf(v: unknown, max = 80): string {
  if (typeof v !== 'string') return '';
  const flat = v.replace(CONTROL, ' ').replace(INVISIBLE, '').replace(LONE_SURROGATE, '');
  const inert = stripMessageMarkers(flat).replace(/NAVIGATE_CHANNEL:/g, '').replace(/<!--|-->/g, '');
  return [...inert.replace(/\s+/g, ' ').trim()].slice(0, max).join('').trim();
}
const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest();
const stateKey = (state: string) => `link-state#${b64url(sha256(state))}`;
const fetchOf = (d: VendorLinkDeps): FetchLike => d.fetch ?? (globalThis.fetch as unknown as FetchLike);
const nowOf = (d: { now?: () => Date }) => d.now?.() ?? new Date();

/** The connector, when it is declared AND a person may link an account of it, with its vendor's fixed endpoints. */
export function linkConnector(connectors: readonly RuntimeConnector[], connectorId: string): { connector: RuntimeConnector & { link: NonNullable<RuntimeConnector['link']> }; endpoints: VendorLinkEndpoints } | null {
  const connector = connectors.find((c) => c.id === connectorId && c.link);
  const endpoints = connector ? (VENDORS as Record<string, { link?: VendorLinkEndpoints }>)[connector.vendor]?.link : undefined;
  // A ROW UNDER THE CONNECTOR'S OWN ID ALONE: a namespace that is an issuer's would let a link write a sign-in.
  if (!connector?.link || !endpoints || connector.namespace !== connector.id) return null;
  return { connector: connector as RuntimeConnector & { link: NonNullable<RuntimeConnector['link']> }, endpoints };
}

function requireConnector(deps: VendorLinkDeps, connectorId: string) {
  const found = linkConnector(deps.connectors, connectorId);
  if (!found) throw new VendorLinkRefused('UNKNOWN_CONNECTOR', 'no declared connector links an account by that id');
  return found;
}

/**
 * WRITE A SINGLE-USE ROW ONCE: a put that holds only where no row of its key exists, so no row is ever written over. A put that cannot
 * be made is the link unavailable, named for what was being stored (`what`).
 */
async function putOnce(deps: { doc: Sender }, table: string, item: { pk: string } & Record<string, unknown>, what: string): Promise<void> {
  try {
    await deps.doc.send(new PutCommand({ TableName: table, Item: item, ConditionExpression: 'attribute_not_exists(pk)' }));
  } catch (err) {
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `${what} could not be stored: ${(err as Error)?.name || 'error'}`);
  }
}

/** TAKE A SINGLE-USE ROW ONCE: a delete that answers what it held, so a second take of the same key finds nothing. */
async function takeOnce<T>(deps: { doc: Sender }, table: string, pk: string, what: string): Promise<T | null> {
  try {
    return ((await deps.doc.send(new DeleteCommand({ TableName: table, Key: { pk }, ReturnValues: 'ALL_OLD' })))?.Attributes as T | undefined) ?? null;
  } catch (err) {
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `${what} could not be read: ${(err as Error)?.name || 'error'}`);
  }
}

/** A link refusal, recorded (the record never throws) and thrown, every record of the one shape: the refusal's fields over `base`. */
type Refuse = (code: LinkRefusalCode, detail: string, extra?: Record<string, unknown>) => Promise<never>;
function refusalOf(deps: Pick<VendorLinkDeps, 'refusal' | 'now'>, base: Record<string, unknown>): Refuse {
  return async (code, detail, extra = {}) => {
    // THE DETAIL IS RECORDED, so an operator can tell which step refused (the vendor's token answer, its "who am I", a read): it is
    // this module's own text and a vendor status code, never a code, token or secret.
    await deps.refusal?.({ _auditEvent: 'vendor_account_link_refused', timestamp: nowOf(deps).toISOString(), ...base, code, status: LINK_REFUSALS[code], detail, ...extra });
    throw new VendorLinkRefused(code, detail);
  };
}

/** The vendor's fixed authorize URL for one leg: its client, the redirect the leg returns to, the scopes, the state and the S256 challenge. */
function vendorAuthorizeUrl(
  endpoints: VendorLinkEndpoints, connector: RuntimeConnector & { link: NonNullable<RuntimeConnector['link']> }, clientId: string, redirectUri: string, state: string, challenge: string,
): string {
  const url = new URL(endpoints.authorizeUrl);
  url.search = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: redirectUri, scope: connector.link.scopes.join(' '), state, code_challenge: challenge, code_challenge_method: 'S256',
  }).toString();
  return url.toString();
}

function requirePinned(pinned: PinnedPerson | null): PinnedPerson {
  if (!pinned?.personId || !pinned.personArn || personIdFromArn(pinned.personArn) !== pinned.personId) {
    throw new VendorLinkRefused('LINK_NOT_SIGNED_IN', 'a vendor account is linked only from the person\'s own session');
  }
  return pinned;
}

// ── START ──────────────────────────────────────────────────────────────────────────────────────

export interface StartedLink {
  authorizeUrl: string;
  expiresAt: string;
}

export async function startLink(pinnedOrNull: PinnedPerson | null, connectorId: string, codeChallenge: unknown, deps: VendorLinkDeps): Promise<StartedLink> {
  const pinned = requirePinned(pinnedOrNull);
  const { connector, endpoints } = requireConnector(deps, connectorId);
  if (typeof codeChallenge !== 'string' || !CHALLENGE.test(codeChallenge)) throw new VendorLinkRefused('BAD_REQUEST', 'codeChallenge is the S256 challenge of a PKCE verifier');
  const client = await clientOf(deps, connector.id);
  const state = b64url((deps.random ?? randomBytes)(32));
  const now = nowOf(deps).getTime();
  const expiresAt = now + LINK_STATE_TTL_SECONDS * 1000;
  const item: LinkStateItem = {
    pk: stateKey(state), personId: pinned.personId, connectorId: connector.id, challenge: codeChallenge, expiresAt, ttl: Math.ceil(expiresAt / 1000),
  };
  await putOnce(deps, deps.stateTable, item as LinkStateItem & Record<string, unknown>, 'the link');
  return { authorizeUrl: vendorAuthorizeUrl(endpoints, connector, client.clientId, connector.link.redirectUri, state, codeChallenge), expiresAt: new Date(expiresAt).toISOString() };
}

async function clientOf(deps: VendorLinkDeps, connectorId: string) {
  try {
    return await deps.oauthClient(connectorId);
  } catch (err) {
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the connector's OAuth client could not be read: ${(err as Error)?.name || 'error'}`);
  }
}

// ── COMPLETE ───────────────────────────────────────────────────────────────────────────────────

export interface Linked {
  connectorId: string;
  /** False when the account was already this person's. */
  created: boolean;
}

/** Take a state once: whatever it held is gone after this, whoever presented it. */
function takeState(state: string, deps: VendorLinkDeps): Promise<LinkStateItem | null> {
  return takeOnce<LinkStateItem>(deps, deps.stateTable, stateKey(state), 'the link state');
}

export async function completeLink(
  pinnedOrNull: PinnedPerson | null,
  connectorId: string,
  input: { code?: unknown; state?: unknown; codeVerifier?: unknown },
  deps: VendorLinkDeps,
): Promise<Linked> {
  const pinned = requirePinned(pinnedOrNull);
  // A CLIENT SURFACE'S ACCOUNT RETURNS FROM SIGN IN WITH SLACK, its own way.
  if (tokenLinkConnector(deps.connectors, connectorId)) return completeSurfaceLink(pinned, requireTokenConnector(deps, connectorId), input, deps);
  const { connector, endpoints } = requireConnector(deps, connectorId);
  const refuse = refusalOf(deps, { personId: pinned.personId, actorArn: pinned.personArn, connectorId: connector.id });

  if (typeof input.state !== 'string' || !STATE.test(input.state)) return refuse('LINK_STATE_REFUSED', 'the link state is missing or malformed');
  // TAKEN ONCE, before anything else is checked: a state presented with a wrong verifier, by another person or for another
  // connector is spent all the same, so it can never be tried again.
  const held = await takeState(input.state, deps);
  if (!held) return refuse('LINK_STATE_REFUSED', 'the link state is unknown or already used');
  if (held.expiresAt <= nowOf(deps).getTime()) return refuse('LINK_STATE_REFUSED', 'the link state expired');
  if (held.personId !== pinned.personId) return refuse('LINK_STATE_REFUSED', 'the link was started by another person', { reason: 'state-of-another-person' });
  if (held.connectorId !== connector.id) return refuse('LINK_STATE_REFUSED', 'the link was started for another connector', { reason: 'state-of-another-connector' });
  // A STATE STARTED FROM A CLIENT SURFACE completes on its own return route alone, never on a person's session.
  if (held.via !== undefined) return refuse('LINK_STATE_REFUSED', 'the link was started from a client surface', { reason: 'state-of-a-surface-link' });

  if (typeof input.codeVerifier !== 'string' || !VERIFIER.test(input.codeVerifier)) return refuse('LINK_VERIFIER_REFUSED', 'the PKCE verifier is missing or malformed');
  if (b64url(sha256(input.codeVerifier)) !== held.challenge) return refuse('LINK_VERIFIER_REFUSED', 'the PKCE verifier does not answer the challenge');
  if (typeof input.code !== 'string' || !input.code || input.code.length > MAX_CODE) return refuse('BAD_REQUEST', 'code is the vendor\'s authorization code');

  const account = await vendorAccountOf(connector, endpoints, input.code, input.codeVerifier, deps).catch((err) => {
    if (err instanceof VendorLinkRefused) return refuse(err.code, err.message);
    throw err;
  });
  const linked = await writeLink(pinned, connector, account.id, deps, refuse);
  // EVERY NEW LINK IS TOLD TO ITS PERSON, as on every other link path: a link nobody is told of is one a person cannot notice.
  if (linked.created) await deps.notifyLinked?.(pinned, connector).catch((e: unknown) => console.warn('[VendorLink] the link notice could not be sent', (e as Error)?.name));
  return linked;
}

/**
 * Exchange the code, ask the vendor who the token's user is, and revoke the token. The id is the vendor's answer alone; its display
 * name, where the vendor gives one (`userNameAt`), is answered as data to show, never to decide by. `redirectUri` is the one the
 * authorization was started with: the connector's own (`link.redirectUri`), or its surface return (`link.surfaceRedirectUri`).
 */
async function vendorAccountOf(
  connector: RuntimeConnector & { link: NonNullable<RuntimeConnector['link']> },
  endpoints: VendorLinkEndpoints,
  code: string,
  codeVerifier: string,
  deps: VendorLinkDeps,
  redirectUri: string = connector.link.redirectUri,
): Promise<{ id: string; name?: string }> {
  const client = await clientOf(deps, connector.id);
  const call = async (url: string, init: Parameters<FetchLike>[1]) => {
    try {
      // NO REDIRECT IS FOLLOWED: the call reaches the fixed vendor host or fails.
      return await fetchOf(deps)(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(VENDOR_TIMEOUT_MS) });
    } catch (err) {
      throw new VendorLinkRefused('VENDOR_UNAVAILABLE', `the vendor could not be reached: ${(err as Error)?.name || 'error'}`);
    }
  };
  // THE CONNECTOR'S OAUTH CLIENT, as the vendor takes it: in the form, or as HTTP Basic (`clientAuth: 'http-basic'`, Zoom), never both.
  const httpBasic = endpoints.clientAuth === 'http-basic';
  const clientHeaders: Record<string, string> = httpBasic ? { Authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`, 'utf8').toString('base64')}` } : {};
  const clientForm: Record<string, string> = httpBasic ? {} : { client_id: client.clientId, client_secret: client.clientSecret };
  const tokenAnswer = await call(endpoints.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...clientHeaders },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, redirect_uri: redirectUri, code_verifier: codeVerifier, ...clientForm,
    }),
  });
  if (!tokenAnswer.ok) {
    // THE VENDOR'S OWN REASON, as OAuth names it (`error`, e.g. `invalid_grant`) and Zoom adds (`reason`): a short code that tells a
    // redirect mismatch from a spent code, kept to letters, digits, spaces and a little punctuation, and to its cap. Never the body.
    const said = (await tokenAnswer.json().catch(() => ({}))) as { error?: unknown; reason?: unknown };
    const why = [said.error, said.reason].filter((v): v is string => typeof v === 'string').join(': ').replace(/[^A-Za-z0-9 _.,:'()-]/g, '').slice(0, 120);
    throw new VendorLinkRefused('VENDOR_REFUSED', `the vendor refused the code (${tokenAnswer.status}${why ? `: ${why}` : ''})`);
  }
  const token = (await tokenAnswer.json().catch(() => ({})) as { access_token?: unknown }).access_token;
  if (typeof token !== 'string' || !token) throw new VendorLinkRefused('VENDOR_REFUSED', 'the vendor issued no access token');
  try {
    const me = await call(endpoints.whoAmIUrl, { method: 'GET', headers: { Accept: endpoints.whoAmIAccept, Authorization: `Bearer ${token}` } });
    if (!me.ok) throw new VendorLinkRefused('VENDOR_REFUSED', `the vendor would not say whose account it is (${me.status})`);
    const answer: unknown = await me.json().catch(() => null);
    const read = (path: readonly string[]) => path.reduce<unknown>((v, k) => (v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined), answer);
    const at = read(endpoints.userIdAt);
    if (typeof at !== 'string' || !endpoints.userId.test(at)) throw new VendorLinkRefused('VENDOR_REFUSED', 'the vendor\'s answer names no account');
    // A DISPLAY NAME IS SHOWN, NEVER TRUSTED: one line, no control or direction character, within its cap.
    const name = endpoints.userNameAt ? displayNameOf(read(endpoints.userNameAt)) : '';
    return { id: at, ...(name ? { name } : {}) };
  } finally {
    // THE TOKEN IS NEVER KEPT: revoked at the vendor whatever "who am I" answered. A revocation that fails leaves a token that
    // nothing holds, expiring at the vendor; it is logged, never retried with the token stored.
    await call(endpoints.revokeUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', ...clientHeaders },
      body: new URLSearchParams({ token, ...clientForm }),
    }).then((r) => {
      if (!r.ok) console.warn('[VendorLink] the vendor did not confirm the link token\'s revocation', { connectorId: connector.id, status: r.status });
    }, () => console.warn('[VendorLink] the link token\'s revocation could not reach the vendor', { connectorId: connector.id }));
  }
}

// ── A SURFACE ACCOUNT, BY A LINK TOKEN (integrated edition PLAN, Phase 4a item 3) ───────────────────────────────────────────
//
// A client surface (Slack) attests its user in a signed interaction, which only its person vend verifies. The vend mints a link
// token there, bound to the connector, the user's own workspace and the user (`mintSurfaceLinkToken`), and gives it to that user
// alone. The person signs in to AgentEchelon with their own issuer, and the session pinned to them spends the token once
// (`spendLinkToken`): taken by a delete that returns what it held, so a second spend finds nothing; unexpired; for the connector
// the request names; and only then is `<connector id>|<team id>:<user id>` written, with its access record, by the same write the
// OAuth link uses. Unlinking is the same `unlink`. Slack attests the account and the issuer attests the person; neither alone
// binds anything.

/** How long a minted link token waits to be spent. */
export const SURFACE_LINK_TTL_SECONDS = 600;
/** The query a link offer carries its connector and token in: `<app>?linkAccount=<connector id>.<token>`. */
export const SURFACE_LINK_QUERY = 'linkAccount';
/** The key family of a minted link token in its table. */
export const SURFACE_LINK_PREFIX = 'surface-link#';
const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;
const SURFACE_ID = /^[A-Z0-9]{2,32}$/;

/** The surface account a link token is bound to. */
export interface SurfaceAccount {
  connectorId: string;
  /** The user's own workspace (`user_team`, else `team_id`), verified. */
  teamId: string;
  vendorUserId: string;
}

export interface SurfaceLinkItem extends SurfaceAccount {
  pk: string;
  /** The account's display name as its vendor gave it at mint, shown on the confirmation the link asks for. */
  accountName?: string;
  expiresAt: number;
  ttl: number;
}

/** A link token's key: the hash of the token, never the token. */
export const surfaceLinkKey = (token: string): string => `${SURFACE_LINK_PREFIX}${b64url(sha256(token))}`;

/** The connector, when it is declared AND its accounts are linked by a link token, under its own namespace alone. */
export function tokenLinkConnector(connectors: readonly RuntimeConnector[], connectorId: string): RuntimeConnector | null {
  const c = connectors.find((x) => x.id === connectorId && TOKEN_LINK_VENDORS.includes(x.vendor));
  return c && c.namespace === c.id ? c : null;
}

/**
 * MINT A LINK TOKEN for a surface account its vendor attested (the person vend, after the interaction's signature verifies). The
 * token is answered once and stored by its hash alone, for `SURFACE_LINK_TTL_SECONDS`.
 */
export async function mintSurfaceLinkToken(
  account: SurfaceAccount & { accountName?: string },
  deps: { doc: Sender; table: string; now?: () => number; random?: (n: number) => Buffer },
): Promise<{ token: string; expiresAt: number }> {
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(account.connectorId) || !SURFACE_ID.test(account.teamId) || !SURFACE_ID.test(account.vendorUserId)) {
    throw new VendorLinkRefused('BAD_REQUEST', 'a link token is minted for a connector, a workspace and a user of fixed shape');
  }
  const token = b64url((deps.random ?? randomBytes)(32));
  const expiresAt = (deps.now?.() ?? Date.now()) + SURFACE_LINK_TTL_SECONDS * 1000;
  // SHOWN ON THE CONFIRMATION, NEVER DECIDING: the same one-line, inert display name a vendor's is.
  const accountName = displayNameOf(account.accountName);
  const item: SurfaceLinkItem = {
    pk: surfaceLinkKey(token), connectorId: account.connectorId, teamId: account.teamId, vendorUserId: account.vendorUserId,
    ...(accountName ? { accountName } : {}), expiresAt, ttl: Math.ceil(expiresAt / 1000),
  };
  await putOnce(deps, deps.table, item as SurfaceLinkItem & Record<string, unknown>, 'the link token');
  return { token, expiresAt };
}

/** A held link token, read without spending it, or the refusal; checked for its connector, its expiry and a declared workspace. */
async function heldToken(
  connector: RuntimeConnector, token: unknown, deps: VendorLinkDeps & { surfaceLinkTable?: string }, take: boolean,
): Promise<SurfaceLinkItem | { refused: string }> {
  if (typeof token !== 'string' || !LINK_TOKEN.test(token)) return { refused: 'the link token is missing or malformed' };
  let held: SurfaceLinkItem | null;
  const pk = surfaceLinkKey(token);
  if (take) {
    held = await takeOnce<SurfaceLinkItem>(deps, deps.surfaceLinkTable!, pk, 'the link token');
  } else {
    try {
      held = ((await deps.doc.send(new GetCommand({ TableName: deps.surfaceLinkTable!, Key: { pk }, ConsistentRead: true })))?.Item as SurfaceLinkItem | undefined) ?? null;
    } catch (err) {
      throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link token could not be read: ${(err as Error)?.name || 'error'}`);
    }
  }
  if (!held) return { refused: 'the link token is unknown or already used' };
  if (!(typeof held.expiresAt === 'number' && held.expiresAt > nowOf(deps).getTime())) return { refused: 'the link token expired' };
  if (held.connectorId !== connector.id) return { refused: 'the link token was minted for another connector' };
  if (!SURFACE_ID.test(String(held.teamId)) || !SURFACE_ID.test(String(held.vendorUserId)) || !(connector.slack?.teamIds ?? []).includes(held.teamId)) {
    return { refused: 'the link token names no account of a declared workspace' };
  }
  return held;
}

function requireTokenConnector(deps: VendorLinkDeps & { surfaceLinkTable?: string }, connectorId: string): RuntimeConnector & { slack: NonNullable<RuntimeConnector['slack']> } {
  const connector = tokenLinkConnector(deps.connectors, connectorId);
  if (!connector?.slack || !deps.surfaceLinkTable) throw new VendorLinkRefused('UNKNOWN_CONNECTOR', 'no declared connector links an account by a link token by that id');
  return connector as RuntimeConnector & { slack: NonNullable<RuntimeConnector['slack']> };
}

/**
 * WHAT A LINK OFFER IS FOR, read on the person's own session and never spent: the workspace and the account its vendor
 * attested when it was minted, so the page can ask the person to confirm it before anything is linked.
 */
export async function peekLinkToken(pinnedOrNull: PinnedPerson | null, connectorId: string, input: { token?: unknown }, deps: VendorLinkDeps & { surfaceLinkTable?: string }): Promise<{ teamId: string; accountName?: string; expiresAt: string }> {
  requirePinned(pinnedOrNull);
  const connector = requireTokenConnector(deps, connectorId);
  const held = await heldToken(connector, input.token, deps, false);
  if ('refused' in held) throw new VendorLinkRefused('LINK_STATE_REFUSED', held.refused);
  return { teamId: held.teamId, ...(typeof held.accountName === 'string' ? { accountName: held.accountName } : {}), expiresAt: new Date(held.expiresAt).toISOString() };
}

/** "THIS ISN'T ME": the offer is spent and nothing is linked. */
export async function discardLinkToken(pinnedOrNull: PinnedPerson | null, connectorId: string, input: { token?: unknown }, deps: VendorLinkDeps & { surfaceLinkTable?: string }): Promise<void> {
  const pinned = requirePinned(pinnedOrNull);
  const connector = requireTokenConnector(deps, connectorId);
  await heldToken(connector, input.token, deps, true);
  await deps.refusal?.({ _auditEvent: 'vendor_account_link_discarded', timestamp: nowOf(deps).toISOString(), personId: pinned.personId, actorArn: pinned.personArn, connectorId: connector.id, via: 'link-token' });
}

/**
 * CONFIRMED: SIGN IN WITH SLACK. The offer is read, not spent; a state bound to this person, this connector and
 * this offer is stored with a nonce and the PKCE challenge, and the answer is Slack's authorize URL for the offer's workspace.
 */
export async function startSurfaceSignIn(
  pinnedOrNull: PinnedPerson | null, connectorId: string, input: { token?: unknown; codeChallenge?: unknown }, deps: VendorLinkDeps & { surfaceLinkTable?: string },
): Promise<StartedLink> {
  const pinned = requirePinned(pinnedOrNull);
  const connector = requireTokenConnector(deps, connectorId);
  const redirectUri = connector.slack.signIn?.redirectUri;
  if (!redirectUri) throw new VendorLinkRefused('LINK_NOT_SUPPORTED', 'the connector declares no Sign in with Slack redirect');
  if (typeof input.codeChallenge !== 'string' || !CHALLENGE.test(input.codeChallenge)) throw new VendorLinkRefused('BAD_REQUEST', 'codeChallenge is the S256 challenge of a PKCE verifier');
  const held = await heldToken(connector, input.token, deps, false);
  if ('refused' in held) throw new VendorLinkRefused('LINK_STATE_REFUSED', held.refused);
  const client = await clientOf(deps, connector.id);
  const random = deps.random ?? randomBytes;
  const state = b64url(random(32));
  const nonce = b64url(random(32));
  const expiresAt = nowOf(deps).getTime() + LINK_STATE_TTL_SECONDS * 1000;
  const item: LinkStateItem = {
    pk: stateKey(state), personId: pinned.personId, connectorId: connector.id, challenge: input.codeChallenge, expiresAt, ttl: Math.ceil(expiresAt / 1000),
    nonce, offer: held.pk,
  };
  await putOnce(deps, deps.stateTable, item as LinkStateItem & Record<string, unknown>, 'the link');
  return {
    authorizeUrl: slackAuthorizeUrl({ clientId: client.clientId, redirectUri, state, nonce, codeChallenge: input.codeChallenge, teamId: held.teamId }),
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

/**
 * SLACK'S RETURN: the state taken once and held to this person and connector, the PKCE verifier to its challenge, the code exchanged
 * for an `id_token` verified against Slack's keys, and the link written only where the account Slack says signed in is the account
 * the offer was minted for, in a declared workspace. The offer is spent whatever the answer.
 */
async function completeSurfaceLink(
  pinned: PinnedPerson, connector: RuntimeConnector & { slack: NonNullable<RuntimeConnector['slack']> },
  input: { code?: unknown; state?: unknown; codeVerifier?: unknown }, deps: VendorLinkDeps & { surfaceLinkTable?: string },
): Promise<Linked> {
  const refuse = refusalOf(deps, { personId: pinned.personId, actorArn: pinned.personArn, connectorId: connector.id, via: 'slack-sign-in' });
  if (typeof input.state !== 'string' || !STATE.test(input.state)) return refuse('LINK_STATE_REFUSED', 'the link state is missing or malformed');
  const held = await takeState(input.state, deps);
  if (!held) return refuse('LINK_STATE_REFUSED', 'the link state is unknown or already used');
  if (held.expiresAt <= nowOf(deps).getTime()) return refuse('LINK_STATE_REFUSED', 'the link state expired');
  if (held.personId !== pinned.personId) return refuse('LINK_STATE_REFUSED', 'the link was started by another person', { reason: 'state-of-another-person' });
  if (held.connectorId !== connector.id || !held.nonce || !held.offer) return refuse('LINK_STATE_REFUSED', 'the link was started for another connector', { reason: 'state-of-another-connector' });
  // A STATE STARTED FROM A CLIENT SURFACE'S VENDOR OFFER completes on its own routes alone, never on a person's session.
  if (held.via !== undefined) return refuse('LINK_STATE_REFUSED', 'the link was started from a client surface', { reason: 'state-of-a-surface-link' });
  if (typeof input.codeVerifier !== 'string' || !VERIFIER.test(input.codeVerifier)) return refuse('LINK_VERIFIER_REFUSED', 'the PKCE verifier is missing or malformed');
  if (b64url(sha256(input.codeVerifier)) !== held.challenge) return refuse('LINK_VERIFIER_REFUSED', 'the PKCE verifier does not answer the challenge');
  if (typeof input.code !== 'string' || !input.code || input.code.length > MAX_CODE) return refuse('BAD_REQUEST', 'code is the vendor\'s authorization code');
  // THE OFFER IS SPENT NOW, whatever Slack answers.
  const offer = await takeOnce<SurfaceLinkItem>(deps, deps.surfaceLinkTable!, held.offer, 'the link token');
  if (!offer || !(offer.expiresAt > nowOf(deps).getTime()) || offer.connectorId !== connector.id) return refuse('LINK_STATE_REFUSED', 'the link offer is unknown, used or expired');
  const client = await clientOf(deps, connector.id);
  let account: { teamId: string; userId: string };
  try {
    const { idToken, keys } = await slackIdTokenFor({
      code: input.code, codeVerifier: input.codeVerifier, redirectUri: connector.slack.signIn!.redirectUri, clientId: client.clientId, clientSecret: client.clientSecret,
    }, fetchOf(deps) as never);
    account = verifySlackIdToken(idToken, { clientId: client.clientId, nonce: held.nonce, nowMs: nowOf(deps).getTime() }, keys);
  } catch (err) {
    if (err instanceof SlackSignInRefused) return refuse('VENDOR_REFUSED', err.message, { reason: err.reason });
    throw new VendorLinkRefused('VENDOR_UNAVAILABLE', `Slack could not be reached: ${(err as Error)?.name || 'error'}`);
  }
  // THE ACCOUNT SLACK SAYS SIGNED IN must be the one the offer was minted for, in a workspace the connector declares.
  if (account.teamId !== offer.teamId || account.userId !== offer.vendorUserId || !connector.slack.teamIds.includes(account.teamId)) {
    return refuse('LINK_ACCOUNT_MISMATCH', 'the Slack account that signed in is not the one the link offer was made for', { reason: 'another-slack-account' });
  }
  const linked = await writeLink(pinned, connector, slackSubjectOf(account.teamId, account.userId), deps, refuse, { via: 'slack-sign-in' });
  if (linked.created) await deps.notifyLinked?.(pinned, connector).catch((e: unknown) => console.warn('[VendorLink] the link notice could not be sent', (e as Error)?.name));
  return linked;
}

/**
 * WRITE ONE LINK, the one writer of `<connector id>|<vendor user id>` every link runs through: a person's own (OAuth, a link token, a
 * confirmation on a surface) and the identity provider's (`idp-account-linker.ts`). Refused when the account is another person's or was
 * offboarded, or the person already holds an account of the connector; recorded as `vendor_account_linked` with `recorded`, and taken
 * back when that record cannot be written. `rowFields` marks the row with how it was made (an identity provider's `via`).
 */
export async function writeLink(
  pinned: PinnedPerson,
  connector: RuntimeConnector,
  vendorUserId: string,
  deps: Pick<VendorLinkDeps, 'doc' | 'identitiesTable' | 'audit' | 'now'> & { stateTable?: string },
  refuse: (code: LinkRefusalCode, detail: string, extra?: Record<string, unknown>) => Promise<never>,
  recorded: Record<string, unknown> = {},
  rowFields: Record<string, string> = {},
): Promise<Linked> {
  const table = deps.identitiesTable;
  const key = issuerSubjectKey(connector.namespace, vendorUserId);
  const get = async (k: string) => (await deps.doc.send(new GetCommand({ TableName: table, Key: { issuerSubject: k }, ConsistentRead: true })))?.Item as IdentityRow | undefined;
  const existing = await get(key);
  if (existing) {
    if (existing.personArn === pinned.personArn && existing.status === 'active') return { connectorId: connector.id, created: false };
    return refuse('ACCOUNT_ALREADY_LINKED', 'that vendor account is already linked to a person', { reason: 'account-of-another-person' });
  }
  if (await get(revokedMarkerKey(connector.namespace, vendorUserId))) return refuse('ACCOUNT_ALREADY_LINKED', 'that vendor account was offboarded', { reason: 'account-offboarded' });
  // ONE LINK OF A CONNECTOR AT A TIME PER PERSON: the person's own rows are read from the `byPerson` index, which lags its table, so two
  // links of different accounts written together could each miss the other. A link claims the person's hold on the connector first,
  // and holds it until the index has caught up (`LINK_SETTLE_SECONDS`), so a second link within that window is refused and asked again.
  if (deps.stateTable && !(await claimLinkHold(deps.doc, deps.stateTable, connector.namespace, pinned.personId, (deps.now?.() ?? new Date()).getTime()))) {
    return refuse('LINK_UNAVAILABLE', 'another link of this connector is being written for this person: try again shortly', { reason: 'link-in-progress' });
  }
  if ((await ownRows(pinned.personArn, connector.namespace, deps)).length) return refuse('PERSON_ALREADY_LINKED', 'unlink the account already linked first');

  const at = (deps.now?.() ?? new Date()).toISOString();
  const row: IdentityRow & { linkedBy: string } = {
    ...rowFields, issuerSubject: key, personArn: pinned.personArn, issuer: connector.namespace, status: 'active', createdAt: at, linkedBy: pinned.issuerId,
  };
  try {
    await deps.doc.send(new PutCommand({ TableName: table, Item: row, ConditionExpression: 'attribute_not_exists(issuerSubject)' }));
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return refuse('ACCOUNT_ALREADY_LINKED', 'that vendor account became linked meanwhile');
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link could not be written: ${(err as Error)?.name || 'error'}`);
  }
  // EVERY LINK HAS ITS RECORD: one whose record cannot be written is taken back, and refused.
  try {
    await deps.audit({
      _auditEvent: 'vendor_account_linked', timestamp: at, personId: pinned.personId, actorArn: pinned.personArn, personArn: pinned.personArn,
      issuer: connector.namespace, connectorId: connector.id, linkedBy: pinned.issuerId, ...recorded,
    });
  } catch (err) {
    await deps.doc.send(new DeleteCommand({
      TableName: table, Key: { issuerSubject: key }, ConditionExpression: 'personArn = :me', ExpressionAttributeValues: { ':me': pinned.personArn },
    })).catch((e: unknown) => console.error('[VendorLink][SecurityEvent] a link with no access record could not be taken back', { connectorId: connector.id, err: (e as Error)?.name }));
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link's access record could not be written: ${(err as Error)?.name || 'error'}`);
  }
  return { connectorId: connector.id, created: true };
}

/** How long a link holds its person's hold on its connector: longer than the `byPerson` index takes to show the row it wrote. */
export const LINK_SETTLE_SECONDS = 30;
/** The hold's key in the link state table: the connector's namespace and the person, never a vendor id. */
export const LINK_HOLD_FAMILY = 'link-hold#';
export const linkHoldKey = (namespace: string, personId: string): string => `${LINK_HOLD_FAMILY}${namespace}#${personId}`;

/** Claim the person's hold on a connector, where no other link holds it now: true where claimed. Never released; it expires. */
async function claimLinkHold(doc: Sender, stateTable: string, namespace: string, personId: string, nowMs: number): Promise<boolean> {
  const expiresAt = nowMs + LINK_SETTLE_SECONDS * 1000;
  try {
    await doc.send(new PutCommand({
      TableName: stateTable, Item: { pk: linkHoldKey(namespace, personId), expiresAt, ttl: Math.ceil(expiresAt / 1000) },
      ConditionExpression: 'attribute_not_exists(pk) OR expiresAt <= :now', ExpressionAttributeValues: { ':now': nowMs },
    }));
    return true;
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return false;
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link could not be written: ${(err as Error)?.name || 'error'}`);
  }
}

/** The person's own rows under one connector's namespace. */
export async function ownRows(personArn: string, namespace: string, deps: Pick<VendorLinkDeps, 'doc' | 'identitiesTable'>): Promise<IdentityRow[]> {
  const out: IdentityRow[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const r = await deps.doc.send(new QueryCommand({
      TableName: deps.identitiesTable,
      IndexName: IDENTITIES_BY_PERSON,
      KeyConditionExpression: 'personArn = :p',
      // THE TWO ATTRIBUTES THE LINK READS, and its grant allows no other (`dynamodb:Attributes`, `vendor-account-link.ts` construct).
      Select: 'SPECIFIC_ATTRIBUTES',
      ProjectionExpression: 'issuerSubject, personArn',
      ExpressionAttributeValues: { ':p': personArn },
      ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
    }));
    for (const item of (r?.Items ?? []) as IdentityRow[]) {
      if (item.personArn === personArn && parseIssuerSubjectKey(item.issuerSubject)?.issuer === namespace) out.push(item);
    }
    ExclusiveStartKey = r?.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  return out;
}

// ── A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME (integrated edition PLAN, Phase 4b step 1) ───────────────────────
//
// The person presses Connect on the app home. There is no AgentEchelon session in their browser, so the person is bound by the
// surface instead, and the account by the vendor, and nothing is linked until the person confirms, on the surface, the account the
// vendor named:
//
//  1. OFFER (the person vend, after the press's signature verifies, for a surface account linked and admitted at its classification):
//     an opaque token, stored by its hash under `vendor-offer#` with that person, the connector and the surface account, single use,
//     for `VENDOR_OFFER_TTL_SECONDS`, its URL sent to the presser alone (`mintVendorOffer`).
//  2. START (`GET /connectors/{id}/link/offer?offer=<token>`, unauthenticated): the offer is marked started, once, while unexpired.
//     The browser that opened it gets a binding: 32 random bytes in an HttpOnly, Secure, SameSite=Lax `__Host-` cookie named for this
//     connector (`vendorLinkCookie`), whose hash alone is stored. A Sign in with Slack state bound to the offer, the
//     binding and the offer's Slack account is stored by its hash with a nonce and a server-held PKCE verifier, and the browser is
//     sent to Slack's authorize URL for the presser's own workspace (`startSurfaceVendorLink`).
//  3. SIGNED IN (`GET /connectors/{id}/link/signed-in`, Slack's redirect, unauthenticated): the Slack state taken once; the browser
//     must hold its binding; Slack's `id_token`, verified against Slack's keys, the surface app's own client and this flow's nonce
//     (`verifySlackIdToken`), must name the offer's own Slack user in the offer's own workspace. Anything else spends the offer and
//     writes nothing. Only then is the offer marked verified, once, a vendor state bound to the offer and the same binding is stored
//     with its own server-held PKCE verifier, and the browser is sent to the vendor's authorize URL with the connector's surface
//     redirect (`completeSurfaceSignIn`). Whoever holds a forwarded URL is not the presser at Slack, and does not hold the binding.
//  4. RETURN (`GET /connectors/{id}/link/return`, the vendor's redirect, unauthenticated): the state taken once, the offer taken once,
//     each unexpired and bound to the other, the offer verified by Slack, and the browser holding the binding the Slack leg proved;
//     the code exchanged with the verifier; the vendor's "who am I" names the account; the token revoked. NOTHING IS WRITTEN TO
//     `Identities`: a pending link names the person, the vendor account and the surface account, for `VENDOR_PENDING_TTL_SECONDS`, and
//     a private card naming the vendor account goes to that surface account alone (`completeSurfaceVendorLink`).
//  5. CONFIRM (`POST /surface/{classification}/people/{personId}/vendor-links/{linkId}`, IAM): the person vend verifies the card's
//     press, resolves the presser through `Identities`, admitted now, and calls this route on a session of its classification's
//     vendor-link role pinned to that person and that pending link. The pending link is decided once, by its first press, and held to
//     the person, the surface account and workspace that pressed, and the surface account must still be linked to that person; only
//     "Link it" writes `<connector id>|<vendor user id>` (`writeLink`), and "This isn't me" discards it (`confirmSurfaceVendorLink`). The
//     same press retried answers the same again, and the decided link expires with its TTL.

/** How long a vendor link offer waits to be started and returned, and how long a pending link waits to be confirmed. */
export const VENDOR_OFFER_TTL_SECONDS = 600;
export const VENDOR_PENDING_TTL_SECONDS = 600;
const CONNECTOR_ID = /^[a-z][a-z0-9-]{0,31}$/;
const CLASSIFICATION_ID = /^[a-z][a-z0-9-]{0,31}$/;
const PERSON_ID = /^[A-Za-z0-9-]{1,64}$/;
const LINK_ID = /^[A-Za-z0-9_-]{43}$/;

/** A vendor link offer's key: the hash of its token, never the token. */
export const vendorOfferKey = (token: string): string => `${VENDOR_OFFER_PREFIX}${b64url(sha256(token))}`;
/** A pending link's id as the confirm route names it: the hash of the id its card carries. */
export const vendorLinkIdOf = (pendingId: string): string => b64url(sha256(pendingId));
export const vendorPendingKey = (linkId: string): string => `${VENDOR_PENDING_PREFIX}${linkId}`;

/** The surface account an offer and a pending link name: the connector, the workspace the press came from, the user's own workspace and the user. */
interface SurfaceAccountOf {
  surfaceConnectorId: string;
  classification: string;
  teamId: string;
  userTeam: string;
  userId: string;
}

export interface VendorOfferItem extends SurfaceAccountOf {
  pk: string;
  personId: string;
  personArn: string;
  connectorId: string;
  expiresAt: number;
  ttl: number;
  /** When it was opened: an offer starts once. */
  started?: number;
  /** When Slack's verified `id_token` said the presser's own account signed in, in the browser that opened it: once. */
  verified?: number;
}

export interface VendorPendingItem extends SurfaceAccountOf {
  pk: string;
  personId: string;
  personArn: string;
  connectorId: string;
  vendorUserId: string;
  /** The vendor account's display name as the vendor's "who am I" gave it, shown on the card alone. */
  accountName?: string;
  expiresAt: number;
  ttl: number;
  /** When its first press decided it, the decision, and everything that pressed: only the same again decides it again. */
  decidedAt?: number;
  decision?: 'confirm' | 'discard';
  decidedBy?: string;
}

/**
 * The connector, when it is one the app home offers (`surfaceLinkableConnectors`, the one rule the vend's buttons and the construct's
 * routes are built from) and links by its vendor's OAuth, with its surface redirect and its Sign in with Slack redirect.
 */
export function surfaceVendorLinkConnector(
  connectors: readonly RuntimeConnector[], connectorId: string,
): (NonNullable<ReturnType<typeof linkConnector>> & { redirectUri: string; signInRedirectUri: string }) | null {
  if (!surfaceLinkableConnectors(connectors).some((c) => c.id === connectorId)) return null;
  const found = linkConnector(connectors, connectorId);
  const redirectUri = found?.connector.link.surfaceRedirectUri;
  if (!found || !redirectUri) return null;
  return { ...found, redirectUri, signInRedirectUri: vendorSignedInUriOf(redirectUri, found.connector.id) };
}

/**
 * THE BROWSER BINDING of a vendor link started from a client surface: a cookie the start sets in the browser that opened the offer,
 * HttpOnly, Secure, SameSite=Lax (sent on the top-level redirects back from Slack and the vendor, never on a cross-site subrequest).
 * It is `__Host-` prefixed, so the browser accepts it only from `PersonApi`'s own host, Secure, with `Path=/` and no `Domain`: no
 * sibling host of a custom domain can set or overwrite it. The prefix requires `Path=/`, so the cookie is bound to its connector by
 * its NAME (`__Host-ae-vendor-link-<connector id>`), and only that connector's routes read it; its value is 32 random bytes, of which
 * only the hash is stored, in the one state it was issued for.
 */
export const VENDOR_LINK_COOKIE_PREFIX = '__Host-ae-vendor-link-';
/** The binding cookie's name for one connector. */
export function vendorLinkCookieName(connectorId: string): string {
  if (!CONNECTOR_ID.test(connectorId)) throw new VendorLinkRefused('BAD_REQUEST', 'a binding is named for a connector of fixed shape');
  return `${VENDOR_LINK_COOKIE_PREFIX}${connectorId}`;
}
/** The `Set-Cookie` value that sets a binding for `LINK_STATE_TTL_SECONDS`, or clears it (`null`). */
export function vendorLinkCookie(connectorId: string, value: string | null): string {
  if (!CONNECTOR_ID.test(connectorId) || (value !== null && !LINK_TOKEN.test(value))) throw new VendorLinkRefused('BAD_REQUEST', 'a binding is set for a connector and a value of fixed shape');
  return `${vendorLinkCookieName(connectorId)}=${value ?? ''}; Path=/; Max-Age=${value === null ? 0 : LINK_STATE_TTL_SECONDS}; HttpOnly; Secure; SameSite=Lax`;
}
/**
 * Whether the browser presented the binding a state holds the hash of: exactly one value under the cookie's name, and that value. A
 * name sent more than once holds no binding, whichever of its values is the real one: another host could have planted the other.
 */
function holdsBinding(held: unknown, presented: unknown): boolean {
  if (typeof held !== 'string' || !LINK_TOKEN.test(held) || !Array.isArray(presented) || presented.length !== 1) return false;
  const [v] = presented;
  return typeof v === 'string' && LINK_TOKEN.test(v) && timingSafeEqual(sha256(v), Buffer.from(held, 'base64url'));
}

/**
 * MINT A VENDOR LINK OFFER for a person a surface's signed press named (the person vend, after the signature, the workspace, the app,
 * the limits and the person's admission): the token is answered once and stored by its hash alone, for `VENDOR_OFFER_TTL_SECONDS`.
 */
export async function mintVendorOffer(
  offer: SurfaceAccountOf & { personArn: string; connectorId: string },
  deps: { doc: Sender; table: string; now?: () => number; random?: (n: number) => Buffer },
): Promise<{ token: string; expiresAt: number }> {
  const personId = personIdFromArn(offer.personArn);
  if (!personId || !PERSON_ID.test(personId) || !CONNECTOR_ID.test(offer.connectorId) || !CONNECTOR_ID.test(offer.surfaceConnectorId) || !CLASSIFICATION_ID.test(offer.classification)
    || ![offer.teamId, offer.userTeam, offer.userId].every((v) => SURFACE_ID.test(v))) {
    throw new VendorLinkRefused('BAD_REQUEST', 'a vendor link offer is minted for a person, a connector and a surface account of fixed shape');
  }
  const token = b64url((deps.random ?? randomBytes)(32));
  const expiresAt = (deps.now?.() ?? Date.now()) + VENDOR_OFFER_TTL_SECONDS * 1000;
  const item: VendorOfferItem = {
    pk: vendorOfferKey(token), personId, personArn: offer.personArn, connectorId: offer.connectorId, surfaceConnectorId: offer.surfaceConnectorId,
    classification: offer.classification, teamId: offer.teamId, userTeam: offer.userTeam, userId: offer.userId, expiresAt, ttl: Math.ceil(expiresAt / 1000),
  };
  await putOnce(deps, deps.table, item as VendorOfferItem & Record<string, unknown>, 'the vendor link offer');
  return { token, expiresAt };
}

/** A refusal of a surface vendor link, recorded (never throwing) and thrown. */
const surfaceRefusal = (deps: VendorLinkDeps, connectorId: string, via: string): Refuse => refusalOf(deps, { connectorId, via });

/** The surface connector an offer names, when it is declared with Slack, at the offer's classification, for the offer's workspaces. */
function offerSurface(deps: VendorLinkDeps, o: Pick<SurfaceAccountOf, 'surfaceConnectorId' | 'classification' | 'teamId' | 'userTeam'>) {
  const surface = tokenLinkConnector(deps.connectors, String(o.surfaceConnectorId));
  if (!surface?.slack || surface.slack.classification !== o.classification || !surface.slack.teamIds.includes(o.teamId) || !surface.slack.teamIds.includes(o.userTeam)) return null;
  return surface as RuntimeConnector & { slack: NonNullable<RuntimeConnector['slack']> };
}

/** An offer spent on a refusal, so nothing can finish it: a delete, whatever it held. */
async function spendOffer(deps: VendorLinkDeps, pk: unknown): Promise<void> {
  if (typeof pk !== 'string' || !pk.startsWith(VENDOR_OFFER_PREFIX) || !deps.surfaceLinkTable) return;
  await deps.doc.send(new DeleteCommand({ TableName: deps.surfaceLinkTable, Key: { pk } })).catch((e: unknown) => console.warn('[VendorLink] a refused offer could not be spent', (e as Error)?.name));
}

/** A surface vendor link's start: where the browser goes next, and the binding its cookie holds. */
export interface StartedSurfaceLink extends StartedLink {
  connectorId: string;
  /** The cookie value that binds the browser that opened the offer: answered once, its hash alone stored. */
  binding: string;
}

/**
 * OPEN AN OFFER: the offer is marked started once, while unexpired and for this connector. The browser that opened it is bound by a
 * fresh value its cookie carries, and the answer is Sign in with Slack for the offer's own Slack account, through the surface app's
 * own client: a state bound to the offer, the binding's hash, the offer's Slack account, a nonce and a PKCE verifier generated and
 * held here. The vendor's sign-in starts only after Slack says the presser signed in, in this browser (`completeSurfaceSignIn`).
 */
export async function startSurfaceVendorLink(connectorId: string, input: { offer?: unknown }, deps: VendorLinkDeps): Promise<StartedSurfaceLink> {
  const found = surfaceVendorLinkConnector(deps.connectors, connectorId);
  if (!found || !deps.surfaceLinkTable) throw new VendorLinkRefused('UNKNOWN_CONNECTOR', 'no declared connector links an account from a client surface by that id');
  const { connector, signInRedirectUri } = found;
  const refuse = surfaceRefusal(deps, connector.id, 'surface-offer');
  if (typeof input.offer !== 'string' || !LINK_TOKEN.test(input.offer)) return refuse('LINK_STATE_REFUSED', 'the link offer is missing or malformed');
  const now = nowOf(deps).getTime();
  let offer: VendorOfferItem | undefined;
  try {
    // STARTED ONCE: a second start of the same offer, an expired one, or one for another connector changes nothing.
    offer = (await deps.doc.send(new UpdateCommand({
      TableName: deps.surfaceLinkTable, Key: { pk: vendorOfferKey(input.offer) },
      UpdateExpression: 'SET started = :now',
      ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(started) AND expiresAt > :now AND connectorId = :c',
      ExpressionAttributeValues: { ':now': now, ':c': connector.id }, ReturnValues: 'ALL_NEW',
    })))?.Attributes as VendorOfferItem | undefined;
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return refuse('LINK_STATE_REFUSED', 'the link offer is unknown, started, expired or for another connector');
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link offer could not be read: ${(err as Error)?.name || 'error'}`);
  }
  if (!offer || !PERSON_ID.test(String(offer.personId)) || personIdFromArn(String(offer.personArn)) !== offer.personId
    || ![offer.teamId, offer.userTeam, offer.userId].every((v) => SURFACE_ID.test(String(v)))) {
    await spendOffer(deps, offer?.pk);
    return refuse('LINK_STATE_REFUSED', 'the link offer names no person or Slack account');
  }
  const surface = offerSurface(deps, offer);
  if (!surface) {
    await spendOffer(deps, offer.pk);
    return refuse('UNKNOWN_CONNECTOR', 'the link offer names no declared surface connector or workspace', { personId: offer.personId });
  }
  const client = await clientOf(deps, surface.id);
  const random = deps.random ?? randomBytes;
  const state = b64url(random(32));
  const nonce = b64url(random(32));
  // THE VERIFIER IS GENERATED AND KEPT HERE: no client holds it, and only the S256 challenge leaves.
  const verifier = b64url(random(32));
  const binding = b64url(random(32));
  const challenge = b64url(sha256(verifier));
  const expiresAt = now + LINK_STATE_TTL_SECONDS * 1000;
  const item: LinkStateItem = {
    pk: stateKey(state), personId: offer.personId, connectorId: connector.id, challenge, verifier, nonce, offer: offer.pk, via: 'surface-sign-in',
    browser: b64url(sha256(binding)), surfaceConnectorId: surface.id, userTeam: offer.userTeam, userId: offer.userId, expiresAt, ttl: Math.ceil(expiresAt / 1000),
  };
  await putOnce(deps, deps.stateTable, item as LinkStateItem & Record<string, unknown>, 'the link');
  return {
    authorizeUrl: slackAuthorizeUrl({ clientId: client.clientId, redirectUri: signInRedirectUri, state, nonce, codeChallenge: challenge, teamId: offer.userTeam }),
    expiresAt: new Date(expiresAt).toISOString(), connectorId: connector.id, binding,
  };
}

/**
 * SLACK'S RETURN, THE FIRST LEG: the Slack state taken once; this browser must hold the binding the offer was opened with; Slack's
 * `id_token`, verified against Slack's keys, the surface app's own client and this flow's nonce, must name the offer's own Slack user
 * in its own workspace. Any refusal spends the offer and writes nothing. Then the offer is marked verified, once, while unexpired and
 * still naming that person and that account, and the answer is the vendor's authorize URL: a vendor state bound to the offer and the
 * same binding, with its own PKCE verifier held here.
 */
export async function completeSurfaceSignIn(
  connectorId: string, input: { code?: unknown; state?: unknown; error?: unknown; binding?: unknown }, deps: VendorLinkDeps,
): Promise<StartedLink> {
  const found = surfaceVendorLinkConnector(deps.connectors, connectorId);
  if (!found || !deps.surfaceLinkTable) throw new VendorLinkRefused('UNKNOWN_CONNECTOR', 'no declared connector links an account from a client surface by that id');
  const { connector, endpoints, redirectUri, signInRedirectUri } = found;
  const refuse = surfaceRefusal(deps, connector.id, 'surface-sign-in');
  if (typeof input.state !== 'string' || !STATE.test(input.state)) return refuse('LINK_STATE_REFUSED', 'the link state is missing or malformed');
  // TAKEN ONCE, before anything else is checked: a state presented from another browser is spent all the same.
  const held = await takeState(input.state, deps);
  if (!held) return refuse('LINK_STATE_REFUSED', 'the link state is unknown or already used');
  const now = nowOf(deps).getTime();
  if (held.via !== 'surface-sign-in' || held.connectorId !== connector.id || typeof held.offer !== 'string' || !held.offer.startsWith(VENDOR_OFFER_PREFIX)
    || typeof held.nonce !== 'string' || !held.nonce || typeof held.verifier !== 'string' || !VERIFIER.test(held.verifier) || b64url(sha256(held.verifier)) !== held.challenge
    || typeof held.surfaceConnectorId !== 'string' || !SURFACE_ID.test(String(held.userTeam)) || !SURFACE_ID.test(String(held.userId))) {
    return refuse('LINK_STATE_REFUSED', 'the link state was not started as a Sign in with Slack for this connector', { reason: 'state-not-a-surface-sign-in' });
  }
  const spentRefusal = async (code: LinkRefusalCode, detail: string, extra: Record<string, unknown> = {}): Promise<never> => {
    await spendOffer(deps, held.offer);
    return refuse(code, detail, { personId: held.personId, ...extra });
  };
  if (!(held.expiresAt > now)) return spentRefusal('LINK_STATE_REFUSED', 'the link state expired');
  // THE BROWSER THAT OPENED THE OFFER, and no other: a forwarded URL opened elsewhere holds no binding.
  if (!holdsBinding(held.browser, input.binding)) return spentRefusal('LINK_STATE_REFUSED', 'the browser does not hold the binding the offer was opened with', { reason: 'another-browser' });
  if (input.error !== undefined || typeof input.code !== 'string' || !input.code || input.code.length > MAX_CODE) return spentRefusal('VENDOR_REFUSED', 'Slack returned no authorization code');
  const surface = tokenLinkConnector(deps.connectors, held.surfaceConnectorId);
  if (!surface?.slack) return spentRefusal('UNKNOWN_CONNECTOR', 'the link state names no declared surface connector');
  const slackClient = await clientOf(deps, surface.id);
  let account: { teamId: string; userId: string };
  try {
    const { idToken, keys } = await slackIdTokenFor({
      code: input.code, codeVerifier: held.verifier, redirectUri: signInRedirectUri, clientId: slackClient.clientId, clientSecret: slackClient.clientSecret,
    }, fetchOf(deps) as never);
    account = verifySlackIdToken(idToken, { clientId: slackClient.clientId, nonce: held.nonce, nowMs: now }, keys);
  } catch (err) {
    if (err instanceof SlackSignInRefused) return spentRefusal('VENDOR_REFUSED', err.message, { reason: err.reason });
    await spendOffer(deps, held.offer);
    throw new VendorLinkRefused('VENDOR_UNAVAILABLE', `Slack could not be reached: ${(err as Error)?.name || 'error'}`);
  }
  // THE PRESSER, AND NO ONE ELSE: the Slack account that signed in in this browser is the one whose signed press minted the offer.
  if (account.teamId !== held.userTeam || account.userId !== held.userId || !surface.slack.teamIds.includes(account.teamId)) {
    return spentRefusal('LINK_ACCOUNT_MISMATCH', 'the Slack account that signed in is not the one that pressed Connect', { reason: 'another-slack-account' });
  }
  try {
    // VERIFIED ONCE, while the offer is opened, unexpired and still names this person and this Slack account.
    await deps.doc.send(new UpdateCommand({
      TableName: deps.surfaceLinkTable, Key: { pk: held.offer },
      UpdateExpression: 'SET verified = :now',
      ConditionExpression: 'attribute_exists(pk) AND attribute_exists(started) AND attribute_not_exists(verified) AND expiresAt > :now AND connectorId = :c AND personId = :p AND userTeam = :t AND userId = :u',
      ExpressionAttributeValues: { ':now': now, ':c': connector.id, ':p': held.personId, ':t': account.teamId, ':u': account.userId }, ReturnValues: 'NONE',
    }));
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return spentRefusal('LINK_STATE_REFUSED', 'the link offer is unknown, verified, expired or another account\'s');
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link offer could not be read: ${(err as Error)?.name || 'error'}`);
  }
  const client = await clientOf(deps, connector.id);
  const random = deps.random ?? randomBytes;
  const state = b64url(random(32));
  const verifier = b64url(random(32));
  const challenge = b64url(sha256(verifier));
  const expiresAt = now + LINK_STATE_TTL_SECONDS * 1000;
  const item: LinkStateItem = {
    pk: stateKey(state), personId: held.personId, connectorId: connector.id, challenge, verifier, offer: held.offer, via: 'surface', browser: held.browser,
    expiresAt, ttl: Math.ceil(expiresAt / 1000),
  };
  try {
    await putOnce(deps, deps.stateTable, item as LinkStateItem & Record<string, unknown>, 'the link');
  } catch (err) {
    await spendOffer(deps, held.offer);
    throw err;
  }
  return { authorizeUrl: vendorAuthorizeUrl(endpoints, connector, client.clientId, redirectUri, state, challenge), expiresAt: new Date(expiresAt).toISOString() };
}

/**
 * THE VENDOR'S RETURN: the state taken once, the offer taken once, each unexpired and bound to the other; the offer verified by Sign in
 * with Slack as the presser's own account, and this browser holding the binding that leg proved; the vendor names the account; a
 * pending link is written and its card sent to the offer's surface account alone. Nothing is written to `Identities`.
 */
export async function completeSurfaceVendorLink(
  connectorId: string, input: { code?: unknown; state?: unknown; error?: unknown; binding?: unknown }, deps: VendorLinkDeps,
): Promise<{ pending: true }> {
  const found = surfaceVendorLinkConnector(deps.connectors, connectorId);
  if (!found || !deps.surfaceLinkTable || !deps.sendLinkConfirm) throw new VendorLinkRefused('UNKNOWN_CONNECTOR', 'no declared connector links an account from a client surface by that id');
  const { connector, endpoints, redirectUri } = found;
  const refuse = surfaceRefusal(deps, connector.id, 'surface-return');
  if (typeof input.state !== 'string' || !STATE.test(input.state)) return refuse('LINK_STATE_REFUSED', 'the link state is missing or malformed');
  // TAKEN ONCE, before anything else is checked.
  const held = await takeState(input.state, deps);
  if (!held) return refuse('LINK_STATE_REFUSED', 'the link state is unknown or already used');
  const now = nowOf(deps).getTime();
  if (held.via !== 'surface' || held.connectorId !== connector.id || typeof held.offer !== 'string' || !held.offer.startsWith(VENDOR_OFFER_PREFIX)
    || typeof held.verifier !== 'string' || !VERIFIER.test(held.verifier) || b64url(sha256(held.verifier)) !== held.challenge) {
    return refuse('LINK_STATE_REFUSED', 'the link state was not started from a client surface for this connector', { reason: 'state-not-a-surface-link' });
  }
  // THE OFFER IS TAKEN NOW, whatever the vendor answers.
  const offer = await takeOnce<VendorOfferItem>(deps, deps.surfaceLinkTable, held.offer, 'the link offer');
  if (!(held.expiresAt > now)) return refuse('LINK_STATE_REFUSED', 'the link state expired', { personId: held.personId });
  if (!offer || typeof offer.started !== 'number' || !(offer.expiresAt > now) || offer.connectorId !== connector.id || offer.personId !== held.personId) {
    return refuse('LINK_STATE_REFUSED', 'the link offer is unknown, used or expired', { personId: held.personId });
  }
  // NO VENDOR LEG WITHOUT THE SLACK LEG: the offer must have been verified as the presser's own Slack account signing in.
  if (typeof offer.verified !== 'number') return refuse('LINK_STATE_REFUSED', 'the link offer was never verified by Sign in with Slack', { personId: held.personId, reason: 'no-slack-sign-in' });
  // THE BROWSER THE SLACK LEG PROVED, and no other: a vendor sign-in finished in another browser links nothing.
  if (!holdsBinding(held.browser, input.binding)) return refuse('LINK_STATE_REFUSED', 'the browser does not hold the binding the offer was opened with', { personId: held.personId, reason: 'another-browser' });
  if (input.error !== undefined || typeof input.code !== 'string' || !input.code || input.code.length > MAX_CODE) return refuse('VENDOR_REFUSED', 'the vendor returned no authorization code', { personId: held.personId });
  const account = await vendorAccountOf(connector, endpoints, input.code, held.verifier, deps, redirectUri).catch((err) => {
    if (err instanceof VendorLinkRefused) return refuse(err.code, err.message, { personId: held.personId });
    throw err;
  });
  const pendingId = b64url((deps.random ?? randomBytes)(32));
  const expiresAt = now + VENDOR_PENDING_TTL_SECONDS * 1000;
  const pending: VendorPendingItem = {
    pk: vendorPendingKey(vendorLinkIdOf(pendingId)), personId: offer.personId, personArn: offer.personArn, connectorId: connector.id, vendorUserId: account.id,
    ...(account.name ? { accountName: account.name } : {}), surfaceConnectorId: offer.surfaceConnectorId, classification: offer.classification,
    // THE CARD'S WORKSPACE IS THE PRESSER'S OWN (`userTeam`): their linked account is keyed by it, and a press of the card comes from it.
    teamId: offer.userTeam, userTeam: offer.userTeam, userId: offer.userId, expiresAt, ttl: Math.ceil(expiresAt / 1000),
  };
  await putOnce(deps, deps.surfaceLinkTable, pending as VendorPendingItem & Record<string, unknown>, 'the pending link');
  // THE CARD GOES TO THE OFFER'S SURFACE ACCOUNT ALONE, naming the account the vendor said signed in by two fields kept apart: its id,
  // which decides what "Link it" writes and which no display name can change, and its display name beside it, as data.
  const sent = await deps.sendLinkConfirm({
    surfaceConnectorId: offer.surfaceConnectorId, teamId: pending.teamId, userId: offer.userId, pendingId, connectorId: connector.id,
    vendor: endpoints.name, accountId: account.id, ...(account.name ? { accountName: account.name } : {}),
  }).catch(() => false);
  if (!sent) {
    await deps.doc.send(new DeleteCommand({ TableName: deps.surfaceLinkTable, Key: { pk: pending.pk } })).catch(() => undefined);
    return refuse('LINK_UNAVAILABLE', 'the confirmation could not be sent', { personId: offer.personId });
  }
  console.log(JSON.stringify({ _auditEvent: 'vendor_account_link_pending', connectorId: connector.id, personId: offer.personId, surfaceConnectorId: offer.surfaceConnectorId }));
  return { pending: true };
}

/** The confirm route's request: its path, as IAM pinned it, the caller, and what the vend verified of the press. */
export interface SurfaceVendorLinkDecision {
  classification: string;
  personId: string;
  linkId: string;
  /** The caller's ARN as the gateway's IAM authorizer gave it. */
  callerArn: string;
  body: { decision?: unknown; connectorId?: unknown; surfaceConnectorId?: unknown; teamId?: unknown; userTeam?: unknown; userId?: unknown };
}

/**
 * CONFIRM OR DISCARD A PENDING LINK, called by a session of the classification's vendor-link role alone, whose IAM grant admits this
 * path for its tagged person and pending link alone. The pending link is DECIDED ONCE, before anything else is checked: the first press
 * marks it with its decision and with everything that pressed (`decidedBy`), and no other decision or presser can mark it again. Only
 * then is it held to the person, the classification, the connector and the surface account and workspace that pressed, and that surface
 * account must still be linked to that person. "Link it" writes the link with its record and its email; "This isn't me" writes nothing.
 *
 * THE SAME PRESS AGAIN (the vend's retry of a call whose answer it never read) is decided again from the same record, and answers what
 * the first did: the link is the person's already, so `writeLink` writes nothing and no second email goes. A pending link stays decided
 * until it expires (`VENDOR_PENDING_TTL_SECONDS`), so a retry never finds it gone and tells the person a link that was made was refused.
 */
export async function confirmSurfaceVendorLink(req: SurfaceVendorLinkDecision, deps: VendorLinkDeps): Promise<{ decision: 'confirm' | 'discard'; created?: boolean }> {
  const { classification, personId, linkId } = req;
  if (!CLASSIFICATION_ID.test(classification) || !PERSON_ID.test(personId) || !LINK_ID.test(linkId)) throw new VendorLinkRefused('BAD_REQUEST', 'the path names no classification, person or pending link');
  // THE CALLER IS A SESSION OF THIS CLASSIFICATION'S VENDOR-LINK ROLE, whose policy admits this path for its tags alone.
  if (!deps.resourcePrefix || assumedRoleOf(req.callerArn) !== connectorVendorLinkRoleName(deps.resourcePrefix, classification)) {
    throw new VendorLinkRefused('LINK_NOT_SUPPORTED', 'a pending link is decided by its vendor-link session alone');
  }
  const b = req.body ?? {};
  const decision = b.decision === 'confirm' || b.decision === 'discard' ? b.decision : null;
  const ids = [b.teamId, b.userTeam, b.userId];
  if (!decision || typeof b.connectorId !== 'string' || !CONNECTOR_ID.test(b.connectorId) || typeof b.surfaceConnectorId !== 'string' || !CONNECTOR_ID.test(b.surfaceConnectorId)
    || !ids.every((v) => typeof v === 'string' && SURFACE_ID.test(v))) throw new VendorLinkRefused('BAD_REQUEST', 'the decision names no connector or surface account of fixed shape');
  if (!deps.surfaceLinkTable) throw new VendorLinkRefused('UNKNOWN_CONNECTOR', 'no declared connector links an account from a client surface');
  const refuse = refusalOf(deps, { personId, connectorId: b.connectorId, via: 'surface-confirm' });
  const now = nowOf(deps).getTime();
  // DECIDED ONCE, before anything else is checked: a press by another account, a stale person or a discard marks it all the same, and
  // only the same decision by the same presser decides it again.
  const decidedBy = [personId, classification, b.connectorId, b.surfaceConnectorId, b.teamId, b.userTeam, b.userId].join('|');
  let pending: VendorPendingItem | undefined;
  try {
    pending = (await deps.doc.send(new UpdateCommand({
      TableName: deps.surfaceLinkTable, Key: { pk: vendorPendingKey(linkId) },
      UpdateExpression: 'SET decidedAt = if_not_exists(decidedAt, :now), decision = :d, decidedBy = :by',
      ConditionExpression: 'attribute_exists(pk) AND (attribute_not_exists(decidedAt) OR (decision = :d AND decidedBy = :by))',
      ExpressionAttributeValues: { ':now': now, ':d': decision, ':by': decidedBy }, ReturnValues: 'ALL_NEW',
    })))?.Attributes as VendorPendingItem | undefined;
  } catch (err) {
    if ((err as { name?: string })?.name === 'ConditionalCheckFailedException') return refuse('LINK_STATE_REFUSED', 'the pending link is unknown or already decided');
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the pending link could not be read: ${(err as Error)?.name || 'error'}`);
  }
  if (!pending) return refuse('LINK_STATE_REFUSED', 'the pending link is unknown or already decided');
  if (!(typeof pending.expiresAt === 'number' && pending.expiresAt > now)) return refuse('LINK_STATE_REFUSED', 'the pending link expired');
  if (pending.personId !== personId || pending.classification !== classification || personIdFromArn(String(pending.personArn)) !== personId) {
    return refuse('LINK_STATE_REFUSED', 'the pending link is another person\'s', { reason: 'pending-of-another-person' });
  }
  if (pending.connectorId !== b.connectorId || pending.surfaceConnectorId !== b.surfaceConnectorId || pending.teamId !== b.teamId || pending.userTeam !== b.userTeam || pending.userId !== b.userId) {
    return refuse('LINK_ACCOUNT_MISMATCH', 'the pending link was pressed by another surface account', { reason: 'another-surface-account' });
  }
  // THE SAME ADMISSION AN OFFER HAD: a declared Slack surface at this classification, for both workspaces it names.
  const found = surfaceVendorLinkConnector(deps.connectors, pending.connectorId);
  const surface = offerSurface(deps, pending);
  if (!found || !surface) return refuse('UNKNOWN_CONNECTOR', 'the pending link names no declared connector or workspace');
  // THE SURFACE ACCOUNT THAT PRESSED IS STILL LINKED TO THIS PERSON, read now.
  let row: IdentityRow | undefined;
  try {
    row = (await deps.doc.send(new GetCommand({ TableName: deps.identitiesTable, Key: { issuerSubject: issuerSubjectKey(surface.namespace, slackSubjectOf(pending.userTeam, pending.userId)) }, ConsistentRead: true })))?.Item as IdentityRow | undefined;
  } catch (err) {
    throw new VendorLinkRefused('LINK_UNAVAILABLE', `the surface account's link could not be read: ${(err as Error)?.name || 'error'}`);
  }
  if (!row || row.status !== 'active' || row.personArn !== pending.personArn) return refuse('LINK_ACCOUNT_MISMATCH', 'the surface account is no longer linked to this person', { reason: 'surface-account-unlinked' });
  if (decision === 'discard') {
    await deps.refusal?.({ _auditEvent: 'vendor_account_link_discarded', timestamp: nowOf(deps).toISOString(), personId, actorArn: pending.personArn, connectorId: pending.connectorId, via: 'surface-confirm' });
    return { decision };
  }
  if (!found.endpoints.userId.test(String(pending.vendorUserId))) return refuse('VENDOR_REFUSED', 'the pending link names no vendor account');
  const pinned: PinnedPerson = { personId, personArn: pending.personArn, issuerId: surface.id };
  const linked = await writeLink(pinned, found.connector, pending.vendorUserId, deps, refuse, { via: 'surface-confirm', surfaceConnectorId: surface.id });
  if (linked.created) await deps.notifyLinked?.(pinned, found.connector).catch((e: unknown) => console.warn('[VendorLink] the link notice could not be sent', (e as Error)?.name));
  return { decision, created: linked.created };
}

// ── UNLINK AND READ ────────────────────────────────────────────────────────────────────────────

/** Delete the person's own rows of the connector. Each delete holds only while the row still names them. Answers how many. */
export async function unlink(pinnedOrNull: PinnedPerson | null, connectorId: string, deps: VendorLinkDeps): Promise<number> {
  const pinned = requirePinned(pinnedOrNull);
  // An account linked by the vendor's OAuth or by a link token is unlinked the same way.
  const connector = tokenLinkConnector(deps.connectors, connectorId) ?? requireConnector(deps, connectorId).connector;
  return unlinkRows(pinned, connector, deps);
}

/**
 * DELETE THE PERSON'S ROWS OF ONE CONNECTOR, the one removal every unlink runs: the person's own (`unlink`), and the identity provider's
 * (`idp-account-linker.ts`), which names the person it resolved from the provider's own record and records how (`recorded`). Each
 * delete holds only while the row still names the person; a client surface account leaves the person's bound channels at once; each
 * removal has its `vendor_account_unlinked` record. `only` narrows which rows go. Answers how many.
 */
export async function unlinkRows(
  pinned: PinnedPerson,
  connector: RuntimeConnector,
  deps: Pick<VendorLinkDeps, 'doc' | 'identitiesTable' | 'connectors' | 'audit' | 'onUnlinked' | 'now'>,
  recorded: Record<string, unknown> = {},
  only: (subject: string) => boolean = () => true,
): Promise<number> {
  let removed = 0;
  for (const row of await ownRows(pinned.personArn, connector.namespace, deps)) {
    if (!only(parseIssuerSubjectKey(row.issuerSubject)?.subject ?? '')) continue;
    try {
      await deps.doc.send(new DeleteCommand({
        TableName: deps.identitiesTable,
        Key: { issuerSubject: row.issuerSubject },
        ConditionExpression: 'personArn = :me',
        ExpressionAttributeValues: { ':me': pinned.personArn },
      }));
    } catch (err) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') continue;
      throw new VendorLinkRefused('LINK_UNAVAILABLE', `the link could not be removed: ${(err as Error)?.name || 'error'}`);
    }
    removed++;
    // A CLIENT SURFACE ACCOUNT LEAVES THE PERSON'S BOUND CHANNELS AT ONCE, not at each conversation's next message.
    const subject = parseIssuerSubjectKey(row.issuerSubject)?.subject;
    if (subject && tokenLinkConnector(deps.connectors, connector.id)) {
      await deps.onUnlinked?.(pinned, connector, subject).catch((e: unknown) => console.warn('[VendorLink] an unlinked account could not be removed from its channels', (e as Error)?.name));
    }
    const line: AccessAuditLine = {
      _auditEvent: 'vendor_account_unlinked', timestamp: (deps.now?.() ?? new Date()).toISOString(), personId: pinned.personId, actorArn: pinned.personArn,
      personArn: pinned.personArn, issuer: connector.namespace, connectorId: connector.id, ...recorded,
    };
    try {
      await deps.audit(line);
    } catch (err) {
      // THE ROW IS GONE EITHER WAY: an unlink narrows what the person is named for, so it is never put back for want of a record.
      console.error('[VendorLink][SecurityEvent] an unlink could not be written to the access log', JSON.stringify(line), (err as Error)?.name);
    }
  }
  return removed;
}

/** Each connector the person may link an account of, and whether they have. No vendor id is answered. */
export async function linksOf(pinnedOrNull: PinnedPerson | null, deps: VendorLinkDeps): Promise<Array<{ connectorId: string; vendor: string; linked: boolean }>> {
  const pinned = requirePinned(pinnedOrNull);
  const out: Array<{ connectorId: string; vendor: string; linked: boolean }> = [];
  for (const c of deps.connectors) {
    if (!linkConnector(deps.connectors, c.id) && !tokenLinkConnector(deps.connectors, c.id)) continue;
    out.push({ connectorId: c.id, vendor: c.vendor, linked: (await ownRows(pinned.personArn, c.namespace, deps)).length > 0 });
  }
  return out;
}
