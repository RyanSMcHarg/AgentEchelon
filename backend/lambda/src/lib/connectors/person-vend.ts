/**
 * THE PERSON VEND'S DECISION FOR ONE QUEUED SLACK DELIVERY (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-PERSON-MESSAGES
 * sections 4, 6.2 to 6.4 and 8). The handler (`connector-person-vend.ts`) supplies the effects; this module decides, in this order,
 * and nothing after a refusal runs:
 *
 *  1. THE QUEUE IS THE CONNECTOR, AND IT IS NOT PAUSED. The connector is the one whose queue the message came from; a
 *     `connectorId` the message carries that differs is refused (`connector-mismatch`). The connector's kill switch, the one that
 *     pauses its ingress, pauses its posts too: a delivery read while it is on is refused (`paused`), and an unreadable switch
 *     leaves the delivery for its retry. The message's `kind`, `connectorId` and `receivedAt` are the ingress's, not Slack's: the
 *     queue's policy admits the ingress role alone as a producer, and whoever else supplies a `receivedAt` (a direct invoke) is held
 *     to the same window a queued one has: one older than the queue's retention plus the retry budget (`VEND_MAX_AGE_MS`), or in
 *     the future, is refused.
 *  2. THE SIGNATURE, over the raw bytes as queued, with the connector's signing secret and the timestamp tolerance measured at
 *     `receivedAt` (`verifySlackDelivery`), before a byte is parsed. A delivery that does not verify is DELETED, never retried,
 *     so a forgery cannot hold its FIFO group and age the real deliveries behind it into staleness.
 *  3. THE VERIFIED FIELDS ALONE, read by the vendor's adapter (`SurfaceAdapter.messageOf`; Slack's in `client-surface/slack.ts`): the
 *     workspace and app the connector declares, for Slack the Events API's `event_id`, a plain message from a person (no subtype,
 *     no bot), its user, its channel and its `ts`. Any other kind or shape posts nothing. A verified interaction is decided on its
 *     own path (`decideInteraction`). A `url_verification`
 *     that reaches the queue is never answered from it: the handshake is the vend's synchronous `handshake` alias.
 *  4. THE LIMITS ON VERIFIED IDENTITY, per workspace and per Slack user, each failing closed.
 *  5. THE CONVERSATION, from the Slack channel the verified delivery names, through the conversation's Slack watch
 *     (`watch#slack#<classification>#<connector id>#<team id>#<Slack channel id>`), a key family of its own that no other watch
 *     writer's grant reaches, at this vend's classification and the verified workspace alone. Nothing the connector or the queue
 *     says names a conversation.
 *  6. THE PERSON, through `Identities` alone (`<connector id>|<team id>:<Slack user id>`, the user's own workspace, written from a
 *     pinned session), admitted against the conversation's classification (`resolveParticipant`): unlinked, pending, refused or
 *     undetermined posts nothing. A user whose own workspace (`user_team`, a Slack Connect channel's other organization) the
 *     connector does not declare is refused before any lookup.
 *  7. MEMBERSHIP: the person is a member of that conversation now, read live.
 *  8. THE TEXT, from the extractor, a function with no grants, accepted only as a string within the Amazon Chime SDK's limit, each
 *     mention the surface marked up said as the conversation writes one (`sayMentions`): an assistant's app, or a linked person who is
 *     a member, as `@<their name here|their id>`; anyone else as their surface display name, with no `@`.
 *  9. THE GRANT RECORD, the permanent replay guard: a conditional put keyed by the Slack message itself (its channel and `ts`),
 *     with no TTL, so one message posts once at a classification however many declared apps or connectors deliver it. A key
 *     already posted posts nothing, whenever it arrives; a key claimed and not yet posted (a retry after a failure) posts again
 *     under the same `ClientRequestToken`, which the Amazon Chime SDK keeps to one message, and only as the person and into the
 *     conversation the claim recorded: a retry that now resolves elsewhere is refused (`grant-mismatch`).
 * 10. THE POST, AS THE PERSON: a session the vend mints for this one message, on `connector-person-<classification>`, tagged
 *     with the person, the classification, the conversation and the via, never cached and never returned.
 *
 * A refusal deletes the message (nothing in it can become postable by retrying). A store, a secret, STS or the post failing
 * leaves the message for its retry, and its grant claimed but not posted, so the retry posts once.
 */
import { createHash } from 'crypto';
import { appInstanceArnOf, botIdFromArn, personIdFromArn } from '../person-arn.js';
import { appSecretsOf, sharesASecret, verifyAsOneApp, verifySlackDelivery, type SlackQueuedDelivery } from './slack-delivery.js';
import type { ParticipantOutcome } from '../connector-participants.js';
import { CHIME_CONTENT_MAX, isFinalChimeRefusal, responseParts, wholeCodePoints } from '../chime/send.js';
import { CLIENT_SURFACES } from '../client-surface/registry.js';
import {
  SURFACE_BUTTON_LABEL_MAX, SURFACE_CARD_CHOICES_MAX, SURFACE_HOME_CONNECT_MAX, SURFACE_NOT_IN_CHANNEL, isDocumentLink, modalMetaOf, noticeCall,
  type SurfaceAdapter, type SurfaceModalMeta, type SurfaceCall, type SurfaceChange, type SurfaceInteraction,
} from '../client-surface/surface.js';
import { surfaceWatchKey } from './slack-keys.js';
import { templateLine } from '../message-lines.js';
import { FORM_FIELD_NAME, MAX_FORM_FIELDS } from '../task-step.js';

/**
 * The longest message the vend posts: one Amazon Chime SDK message, measured encoded as every message is sent (`CHIME_CONTENT_MAX`).
 * A longer one is refused until the inbound splitter posts it in parts (Phase 4b, step 9).
 */
export const PERSON_MESSAGE_MAX = CHIME_CONTENT_MAX;

/**
 * The longest text the vend posts as one turn (PLAN Phase 4b step 9): past one Amazon Chime SDK message it is posted in ordered parts
 * sharing one response group, as a long reply is (`responseParts`), so it reads as one turn.
 */
export const PERSON_TEXT_MAX = 40_000;

/** How long a Slack delivery waits in its queue at most (the queue's retention), in days. */
export const SLACK_QUEUE_RETENTION_DAYS = 1;

/** The oldest delivery the vend posts: the queue's retention plus the retry budget (five receives a minute apart, and slack). */
export const VEND_MAX_AGE_MS = SLACK_QUEUE_RETENTION_DAYS * 86_400_000 + 10 * 60_000;

/** The one connector a vend reads a queue for, from its configuration. */
export interface VendConnector {
  connectorId: string;
  /** The connector's vendor, a client surface (`CLIENT_SURFACES`); a person vend's connectors are `slack` where none is named. */
  vendor?: string;
  classification: string;
  teamIds: readonly string[];
  appIds: readonly string[];
  /** Each assistant id's app (`SlackSettings.assistants`): a top-level direct message to one opens a 1:1 with that assistant. */
  assistants?: Readonly<Record<string, string>>;
  /**
   * The connectors a linked person may link a vendor account of from the app home (`surfaceLinkableConnectors`), from the vend's
   * configuration: an app home button and its press name one of these, or nothing is offered.
   */
  linkable?: ReadonlyArray<VendLinkable>;
}

/** One connector a person may link from the app home: its id, and its vendor's name as the button and the card say it. */
export interface VendLinkable {
  connectorId: string;
  /** The vendor's product name (`VENDORS`, `link.name`). */
  name: string;
}

/** The lines of a vendor link started from the app home (the shipped `surface-vendor-link` template). */
export type VendorLinkForm = 'connect' | 'offer' | 'open' | 'linked' | 'discarded' | 'refused';

/** Why a delivery posts nothing. Each is counted; none is retried. */
export type VendRefusal =
  | 'connector-mismatch' | 'undecodable' | 'unsigned' | 'malformed' | 'stale' | 'bad-signature' | 'future'
  | 'url-verification-on-queue' | 'kind-not-built' | 'unreadable' | 'undeclared-workspace' | 'undeclared-app' | 'no-event-id'
  | 'not-a-person-message' | 'rate_limited' | 'unlinked' | 'pending' | 'not-admitted' | 'unresolved-conversation'
  | 'other-classification' | 'not-a-member' | 'not-text' | 'too-long' | 'replay' | 'expired' | 'paused' | 'grant-mismatch' | 'no-message-ts'
  | 'not-an-interaction' | 'no-link' | 'press-refused' | 'notice-refused' | 'not-a-followed-message' | 'not-the-author' | 'stale-edit' | 'change-refused'
  | 'app-mismatch' | 'ambiguous-app' | 'undeclared-connector' | 'vendor-link-refused' | 'already-removed' | 'remove-refused' | 'grows-a-private-message';

export type VendOutcome =
  | { disposition: 'posted'; messageId: string; key: string }
  /** A person's own message, posted through the vend, followed: edited or redacted as they changed it on the surface. */
  | { disposition: 'changed'; messageId: string; kind: 'edit' | 'redact' }
  /** A verified interaction was answered: a card's choice taken as the person, or a link offered to the presser alone. */
  | { disposition: 'answered'; action: 'card-press' | 'link-offer' | 'joiner-removed' | 'joiner-a-member' | 'joiner-an-app' | 'home' | 'vendor-offer' | 'vendor-link-confirmed' | 'vendor-link-discarded' | 'card-opened' | 'card-submitted' }
  | { disposition: 'refused'; reason: VendRefusal }
  /**
   * A store, a secret, STS or the post could not answer: the message is left for its retry. A notice the surface rate-limited
   * carries the wait it asked for (retryAfter, seconds within the cap), and the message is held back that long.
   */
  | { disposition: 'retry'; step: string; retryAfter?: number; error?: string };

/**
 * A NOTICE THE SURFACE RATE-LIMITED (its Retry-After): thrown by the notice effect, never caught as a refusal or a best-effort miss,
 * so the delivery is retried after the wait rather than decided without its notice.
 */
export class SurfaceRateLimited extends Error {
  constructor(readonly retryAfter: number) {
    super('rate-limited');
    this.name = 'SurfaceRateLimited';
  }
}
const isLimited = (err: unknown): err is SurfaceRateLimited => err instanceof SurfaceRateLimited;
/**
 * WHAT FAILED, FOR THE OPERATOR: the error's name and the start of its message (an AWS error code and its reason, or the surface's
 * error code), never a request body, a token or a secret, none of which an error here carries. Without it a retried delivery says
 * only which step failed, and an operator cannot tell a refused invoke from a surface error. The bound holds a whole IAM refusal:
 * its principal and resource ARNs come first and the policy type that refused (`because no ... policy allows`, `with an explicit
 * deny in ...`) last, so a shorter bound keeps the ARNs and drops the one clause that says where to look.
 */
export const ERROR_SUMMARY_MAX = 800;
export const errorSummary = (err: unknown): string => {
  const e = err as { name?: string; message?: string } | null;
  return `${e?.name ?? 'Error'}: ${String(e?.message ?? err ?? '').slice(0, ERROR_SUMMARY_MAX)}`;
};
/** The retry an error leaves: its step, and a rate limit's wait, or what failed. */
const retryOf = (err: unknown): VendOutcome => ({
  disposition: 'retry', step: (err as { step?: string })?.step ?? (err as Error)?.name ?? 'error',
  ...(isLimited(err) ? { retryAfter: err.retryAfter } : { error: errorSummary(err) }),
});

/** The effects the decision runs on, each injected so a test runs it whole. */
export interface VendDeps {
  now: () => number;
  /** Whether the connector's kill switch is on. Throws when it cannot be read. */
  paused: (connectorId: string) => Promise<boolean>;
  /** The connector's signing secret. Throws when it cannot be read. */
  signingSecret: (connectorId: string) => Promise<string>;
  /** Count one delivery against a verified subject's window; resolves false over the limit. Throws when the store cannot answer. */
  underLimit: (scope: 'workspace' | 'user', subject: string) => Promise<boolean>;
  /** The person a Slack user is, admitted against `classification` (`resolveParticipant`). */
  person: (connectorId: string, slackUserId: string, classification: string) => Promise<ParticipantOutcome>;
  /** The conversation that watches a Slack channel, or null. Throws when the store cannot answer. */
  conversationOf: (watchKey: string) => Promise<{ room: string; classification: string; target?: string } | null>;
  /** Whether the person is a member of the conversation now. Throws when it cannot be read. */
  isMember: (channelArn: string, personArn: string) => Promise<boolean>;
  /** The extractor's answer for the verified raw body: anything, which only a string within the limit passes. */
  extract: (kind: string, rawBody: string) => Promise<unknown>;
  /** The grant record's conditional claim: `new` (now claimed), `posted`, or `pending` (claimed, not posted) with what it recorded. */
  claimGrant: (key: string, record: GrantRecord) => Promise<GrantClaim>;
  /** Record the post on the grant, with its message id and instant. */
  recordPosted: (key: string, messageId: string, postedAt: number, parts?: readonly string[]) => Promise<void>;
  /** Post as the person through a session minted for this one message; resolves the message id. */
  postAsPerson: (post: PersonPost) => Promise<string | { messageId: string; parts: string[] }>;
  /** A private notice to one surface member, through the connector's sender (`surface-sender.ts`, its `vend` alias). Throws on failure. */
  notice: (teamId: string, call: SurfaceCall) => Promise<void>;
  /** A notice's words, from its message template (ADR-062): never fixed English. */
  noticeText: (form: NoticeForm) => string;
  /**
   * Take an edit's instant on its grant, for one delivery (`delivery`, its identity): false where a newer edit was applied already, or
   * this same edit by another delivery (a second app's copy); true for the same delivery retried. Throws when it cannot be written.
   */
  takeEdit?: (key: string, editedAt: string, delivery: string) => Promise<boolean>;
  /** The chat app's account screen (`<app>?settings=accounts`), which a linked member's app home links to; null with no app origin. */
  accountUrl?: () => string | null;
  /** Mint a link token for the account and answer the sign-in link that carries it, or null where none can be made. */
  mintLink: (account: { teamId: string; vendorUserId: string }) => Promise<string | null>;
  /** The grant record of one surface message (its key): who it was posted as, where, and its message id; null where none. */
  grantOf?: (key: string) => Promise<{ state?: unknown; person?: unknown; conversation?: unknown; messageId?: unknown } | null>;
  /**
   * EDIT THE PERSON'S OWN MESSAGE, in one part or several, the one writer of every edit: the new words split as a post splits them
   * (`responseParts`), each live part updated in order, a part the new words need beyond them posted as a continuation of the same
   * group (under a token derived from the grant key and the edit), and a live part they no longer need redacted, on a session pinned to
   * the person and the conversation and narrowed to the actions this edit needs. Resolves the live parts after it, in part order, and
   * hands each new part to `onPosted` as it is posted, before the next.
   */
  editInParts?: (e: {
    personArn: string; channelArn: string; key: string; editedAt: string; live: readonly string[]; text: string; classification: string; via: string;
    target?: string; onPosted: (messageId: string) => Promise<void>;
  }) => Promise<string[]>;
  /** Record a message's live parts after an edit, and every part ever posted (archival reads each part's arrival from the grant). */
  recordParts?: (key: string, live: readonly string[], all: readonly string[]) => Promise<void>;
  /**
   * List one part an edit just posted on the grant, among every part posted and among the live parts (starting from `live`, those the
   * edit began with), at once, so archival, a later delete and a later edit reach it however the edit ends. Throws when it cannot.
   */
  addPart?: (key: string, messageId: string, live: readonly string[]) => Promise<void>;
  /**
   * REDACT THE PERSON'S OWN MESSAGE, every live part of it, on a session minted for it on the posting role, bearing that person in that
   * conversation and narrowed to the redaction: never a delete, which no person path holds. A part the Amazon Chime SDK refuses for
   * good is passed over and answered among the refused; the others are redacted all the same. Throws when it cannot be done for now.
   */
  redactAsPerson?: (r: { personArn: string; channelArn: string; messageIds: readonly string[]; classification: string; via: string }) => Promise<readonly string[] | void>;
  /**
   * WRITE A REMOVAL'S RECORD BEFORE THE REDACTION, one per part, keyed by the part's message id (`removal#<id>`): which connector and
   * which surface removed it and how (`removedBy`), and no actor. Archival reads it for the redaction's row, so it exists whenever that
   * redaction is archived. Throws when it cannot be written.
   */
  claimRemoval?: (r: SurfaceRemoval) => Promise<void>;
  /** Take a removal's records back where the redaction was refused for good, so no later redaction is filed as this one. */
  dropRemoval?: (r: SurfaceRemoval) => Promise<void>;
  /** Record the redaction on the grant once, with where and how it was removed, no actor: false where it was recorded already. */
  recordRedacted?: (r: SurfaceRemoval) => Promise<boolean>;
  /** Index the surface message a post came from (`surface-ref#`), so the mirror never posts it back and an edit can follow it. */
  indexPost?: (messageId: string, at: { channel: string; messageTs: string; thread?: string; grant?: string }) => Promise<void>;
  /** Mark each conversation message a grant posted as removed by its author on the surface, so no operator is told it stands there. */
  markRemovedOnSurface?: (messageIds: readonly string[]) => Promise<void>;
  /**
   * Open (or find) the person's 1:1 with an assistant for one surface direct conversation, through its classification's creator;
   * resolves the conversation, or null where the creator opened none. Throws when it cannot be asked.
   */
  openDirect?: (open: { personArn: string; assistant: string; connectorId: string; teamId: string; channelId: string; userId: string }) => Promise<string | null>;
  /**
   * Move a task as the person, through a session on the card-press role pinned to them and the conversation. A modal's press carries
   * its form's answers, and an approval the version it showed (its key and hash), each held to the record by the task service.
   */
  pressTask: (press: {
    personArn: string; channelArn: string; taskId: string; state: string; choice: string;
    answers?: Record<string, string | number | boolean>; document?: string; documentSha256?: string;
  }) => Promise<{ ok: boolean; code?: string }>;
  /** What a card with a form or a document shows, read as the person through the same session and route (`view`). */
  viewTask?: (v: { personArn: string; channelArn: string; taskId: string; state: string }) => Promise<{ ok: boolean; view?: CardView; code?: string }>;
  /** Open a modal by the surface's trigger, through the connector's sender: its view id, or null where it did not open. */
  openModal?: (teamId: string, call: SurfaceCall) => Promise<{ viewId?: string; error?: string }>;
  /** A line of a vendor link started from the app home, from the shipped `surface-vendor-link` template (ADR-062): never fixed English. */
  vendorLine?: (form: VendorLinkForm, values: { vendor: string }) => string;
  /**
   * Mint a vendor link offer for this admitted person and this linkable connector, and answer the offer route's URL that carries it
   * (`PersonApi`'s `/connectors/<id>/link/offer?offer=<token>`), or null where none can be made.
   */
  mintVendorOffer?: (offer: { personArn: string; connectorId: string; teamId: string; userTeam: string; userId: string }) => Promise<string | null>;
  /**
   * Confirm or discard a pending vendor link as the person, through a session on the vendor-link role pinned to them and the pending
   * link; the confirm route holds it to the pending link's own record. Throws when it cannot be asked.
   */
  decideVendorLink?: (d: { personArn: string; connectorId: string; pendingId: string; decision: 'confirm' | 'discard'; teamId: string; userTeam: string; userId: string }) => Promise<{ ok: boolean; code?: string }>;
  /**
   * THE SURFACE USER AN APP'S OWN BOT IS in a workspace, as the surface answers for that app's token (`whoami`, Slack's `auth.test`):
   * null where it cannot be read. The decision keeps a found one for the container (`appUserOf`); it never keeps a miss.
   */
  appUser?: (teamId: string, app: string) => Promise<string | null>;
  /**
   * AN ASSISTANT'S IDENTITY AS A MEMBER OF THIS CONVERSATION: its `botArn` and the name it carries here, the two halves of the address
   * the conversation resolves it by (`@<Name|id>`). Null where it is not a member; throws where it cannot be read.
   */
  assistantMember?: (assistant: string, channelArn: string) => Promise<{ name: string; arn: string } | null>;
  /** THE NAME A PERSON CARRIES AS A MEMBER OF THIS CONVERSATION: null where they are not a member; throws where it cannot be read. */
  memberName?: (channelArn: string, memberArn: string) => Promise<string | null>;
  /**
   * A SURFACE USER THE PLATFORM CANNOT NAME, FOUND IN A BOUND CHANNEL, a security event: logged as one and told to the operators by the
   * always-on `surface-member-unidentified` notice, with what was done.
   */
  unidentified?: (e: { connectorId: string; teamId: string; channelId: string; user: string; action: 'removed' | 'removal-refused' }) => Promise<void>;
  /** A surface user's display name, and whether they are an app's bot user (`user-info`): null where it cannot be read. */
  surfaceUser?: (teamId: string, user: string) => Promise<{ name: string; bot?: boolean } | null>;
}

export type GrantClaim = { state: 'new' } | { state: 'posted' } | { state: 'pending'; person: unknown; conversation: unknown };

/** The lines the vend says, each a section of its `surface-refusal` template, named by the decision (data), never by any text. */
export type NoticeForm = 'unlinked' | 'notMember' | 'linkOffer' | 'signIn' | 'removed' | 'home' | 'homeLinked' | 'openAccount'
  | 'modalTitle' | 'modalClose' | 'modalSubmit' | 'modalLoading' | 'modalChoice' | 'modalYes' | 'modalNo' | 'documentRead' | 'documentOpen' | 'documentUnrecorded'
  | 'pressRefused' | 'pressMoved' | 'pressAgain' | 'pressEnded';

/** What a card with a form or a document shows, as the task service reads it from the record (`taskCardView`). */
export interface CardView {
  taskId: string;
  state: string;
  choices: string[];
  fields?: Array<{ name: string; type: 'text' | 'number' | 'yes-no'; required?: boolean }>;
  /** The version an approval would approve now; `url`, a short-lived download of it, signed by the task service after its check. */
  document?: { key: string; name: string; sha256?: string; url?: string; unrecorded?: true };
}

/** The approval a version binds to: a press of this choice names the version shown, by its key and its recorded hash. */
export const APPROVAL_CHOICE = 'approved';

/** What the grant record holds: who, where and when, never the text. */
export interface GrantRecord {
  connectorId: string;
  /** The surface the message came from (its vendor). */
  via: string;
  person: string;
  conversation: string;
  classification: string;
  /** The instants of the inbound leg (DESIGN-CONNECTOR-PERSON-MESSAGES 4.1). */
  vendorSent: number;
  ingressReceived: number;
  vendStarted: number;
  evidenceVerified: number;
  /** A private thread's reply target (ADR-034), so an edit that grows the message keeps every part as private as its first. */
  target?: string;
}

export interface PersonPost {
  personArn: string;
  channelArn: string;
  classification: string;
  text: string;
  /** The grant key, which is also the post's `ClientRequestToken`. */
  clientRequestToken: string;
  via: string;
  /** A reply in a member's private thread is a targeted message to whoever spoke last there (ADR-034). */
  target?: string;
  connectorId: string;
  /** Called as each part is posted, before the next: each part is indexed as soon as it exists, so the mirror never says it back. */
  onPosted?: (messageId: string) => Promise<void>;
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * The grant key for one surface message: its surface, its channel and its own id there (Slack's `ts`), which name the message
 * itself whichever app or connector delivered it, as a token the Amazon Chime SDK accepts.
 */
export const grantKeyOf = (channelId: string, messageTs: string, vendor = 'slack'): string =>
  createHash('sha256').update(`${vendor}\n${channelId}\n${messageTs}`).digest('hex');

export { SLACK_WATCH_FAMILY, slackChannelWatchKey, slackSubjectOf } from './slack-keys.js';

/** The conversation's channel ARN from the watch item's room (a channel ARN, or an id under the app instance). */
const channelArnOf = (room: string, appInstanceArn: string): string => (room.startsWith('arn:') ? room : `${appInstanceArn}/channel/${room}`);

/** Each declared app's own bot user, per connector, workspace and app, as `appUser` found it: kept for the container once found. */
const appUsers = new Map<string, string>();
/** For a test: forget every app's bot user. */
export function _resetAppUsers(): void { appUsers.clear(); }

/** The most distinct users one message's mentions are resolved for; a mention past it stays as the surface sent it. */
export const MENTIONS_RESOLVED_MAX = 20;

/** An app's own bot user, kept once found. A lookup that fails or finds none is asked again on the next message. */
async function appUserOf(deps: VendDeps, connectorId: string, teamId: string, app: string): Promise<string | null> {
  const key = `${connectorId}#${teamId}#${app}`;
  const kept = appUsers.get(key);
  if (kept) return kept;
  const found = await deps.appUser!(teamId, app).catch(() => null);
  if (typeof found === 'string' && found) appUsers.set(key, found);
  return found || null;
}

/**
 * A MENTION TYPED ON THE SURFACE, SAID AS AGENTECHELON WRITES ONE. The surface sends a mention typed in its UI as its own markup naming
 * a surface user (Slack's `<@U...>`), and the conversation addresses a member by the token its own composer writes, `@<Name|id>`, which
 * `resolveMentionedMember` resolves by the id first (the last segment of the member's ARN). Names are not unique; ids are. So before the
 * person's words are posted, each mention is said in the conversation's terms:
 *  - A MENTION OF AN ASSISTANT'S OWN APP (its bot user, as the surface answers `whoami` for the app `assistants` maps the assistant to),
 *    where that assistant's identity is a member here, becomes `@<the name it carries here|its AppInstanceBot id>`.
 *  - A MENTION OF A PERSON WHOSE SURFACE ACCOUNT IS LINKED (`deps.person`, the vend's own resolution of a sender), admitted at this
 *    classification and a member here, becomes `@<the name they carry here|their AppInstanceUser id>`.
 *  - ANYONE ELSE (an unlinked person, one who is not a member here, another app's bot) becomes their display name on the surface with
 *    no `@` before it, so the transcript reads as the person wrote it and no `@` token exists for a name scan to match: a person named
 *    on the surface never addresses a member of the conversation by a coincidence of names. A name that carries `@`, `<` or `>`, or
 *    that would follow an `@` the person typed, is left as the surface sent it.
 *  - A LOOKUP THAT FAILS leaves its mention as the surface sent it, is never kept, and never holds the post back, except a mentioned
 *    person's own resolution: one that cannot be read now (it throws, or answers undetermined) retries the delivery, since an
 *    unidentified mention removes its user from the channel and only a definite answer does that.
 * Each mention becomes an address only of whom the person mentioned, by an id read from the platform's own records, and nothing else in
 * the text changes.
 */
export async function sayMentions(
  text: string,
  at: { connector: VendConnector; teamId: string; channelArn: string; appInstanceArn: string; channelId?: string },
  deps: VendDeps,
  adapter: SurfaceAdapter,
): Promise<string> {
  const mentions = adapter.mentionsOf?.(text) ?? [];
  if (!mentions.length) return text;
  const users = [...new Set(mentions.map((m) => m.user))].slice(0, MENTIONS_RESOLVED_MAX);
  const assistants = Object.entries(at.connector.assistants ?? {});
  // EACH ASSISTANT'S APP'S BOT USER, found once per container.
  const assistantOf = new Map<string, string>();
  if (deps.appUser) {
    for (const [assistant, app] of assistants) {
      const user = await appUserOf(deps, at.connector.connectorId, at.teamId, app);
      if (user) assistantOf.set(user, assistant);
    }
  }
  const said = new Map<string, string>();
  for (const user of users) {
    // 1. AN ASSISTANT'S OWN APP, by its identity as a member here. A read that fails leaves the mention as sent.
    const assistant = assistantOf.get(user);
    if (assistant && deps.assistantMember) {
      const member = await deps.assistantMember(assistant, at.channelArn).then((v) => ({ v }), () => null);
      if (!member) continue;
      const token = member.v ? addressOf(member.v.name, member.v.arn, at.appInstanceArn, 'assistant') : null;
      if (token) { said.set(user, token); continue; }
    }
    // 2. A LINKED PERSON, through the vend's own resolution of an account, as a member here. A person with no account the platform can
    // name (unlinked, or a link pending) is UNIDENTIFIED: where they are in the channel, a security event. A resolution that cannot be
    // read now (it throws, or answers undetermined) is no answer: the delivery is retried, and nobody is removed on it.
    let unidentified = false;
    if (!assistant && deps.memberName) {
      const who = await deps.person(at.connector.connectorId, adapter.subjectOf(at.teamId, user), at.connector.classification);
      if (who.state === 'undetermined') throw Object.assign(new Error('a mentioned member could not be resolved now'), { step: 'clearance' });
      unidentified = who.state === 'unresolved' || who.state === 'pending';
      if (who?.state === 'admitted' && who.personArn) {
        const name = await deps.memberName(at.channelArn, who.personArn).then((v) => ({ v }), () => null);
        if (!name) continue;
        const token = typeof name.v === 'string' ? addressOf(name.v, who.personArn, at.appInstanceArn, 'person') : null;
        if (token) { said.set(user, token); continue; }
      }
    }
    // 3. ANYONE ELSE: their display name on the surface, with no `@`.
    const shown = deps.surfaceUser ? await deps.surfaceUser(at.teamId, user).catch(() => null) : null;
    // AN UNIDENTIFIED PERSON IN THE CHANNEL is removed by the channel's membership rule and told to the operators (another app's bot,
    // or someone not in the channel, is neither).
    if (unidentified && !shown?.bot && at.channelId && !adapter.isDirect(at.channelId)) await removeUnidentified(deps, at.connector, at.teamId, at.channelId, user);
    const name = typeof shown?.name === 'string' ? shown.name.trim() : '';
    if (!name || /[@<>\n\r]/.test(name)) continue;
    said.set(user, name);
  }
  if (!said.size) return text;
  let out = '';
  let from = 0;
  for (const m of mentions) {
    const pos = text.indexOf(m.raw, from);
    if (pos < 0) continue;
    out += text.slice(from, pos);
    const instead = said.get(m.user);
    // A PLAIN NAME NEVER FOLLOWS AN `@` the person typed, which would make it a name to scan for.
    out += instead && (instead.startsWith('@<') || !out.endsWith('@')) ? instead : m.raw;
    from = pos + m.raw.length;
  }
  return out + text.slice(from);
}

/** Each unidentified member already removed or told, per connector, channel and user, so one is acted on once per container. */
const unidentifiedSeen = new Set<string>();
/** For a test: forget which unidentified members were acted on. */
export function _resetUnidentifiedSeen(): void { unidentifiedSeen.clear(); }

/**
 * A SURFACE USER THE PLATFORM CANNOT NAME, MENTIONED IN A BOUND CHANNEL: the channel's membership rule holds there only the linked
 * accounts of the conversation's members, so they are removed (through the sender's `remove`, the joiner rule's own call, which never
 * removes one of the connector's own apps), and, where they were in the channel, it is a security event told to the operators
 * (`unidentified`) with what was done: `removed`, or `removal-refused` where the surface refused it. Someone not in the channel is
 * neither; a removal the surface rate-limited is tried again on the next mention. Once per connector, channel and user for the
 * container. Never throws.
 */
async function removeUnidentified(deps: VendDeps, k: VendConnector, teamId: string, channelId: string, user: string): Promise<void> {
  const key = `${k.connectorId}#${channelId}#${user}`;
  if (unidentifiedSeen.has(key)) return;
  let action: 'removed' | 'removal-refused' | null = 'removed';
  try {
    await deps.notice(teamId, { op: 'remove', channel: channelId, user });
  } catch (err) {
    const why = (err as Error)?.message;
    if (why === 'own-app' || why === SURFACE_NOT_IN_CHANNEL) action = null;
    else if (isLimited(err)) return;
    else action = 'removal-refused';
  }
  unidentifiedSeen.add(key);
  if (!action) return;
  await deps.unidentified?.({ connectorId: k.connectorId, teamId, channelId, user, action }).catch(() => undefined);
}

/**
 * A MEMBER'S ADDRESS AS THE CONVERSATION'S COMPOSER WRITES IT (`@<Name|id>`, `delimitedMentionTokens`): the name they carry here and the
 * id their ARN names, which must be an identity of this app instance of the kind expected (`kind`). Null where the name cannot
 * be carried in the token (a `<`, `>` or line break in it, or a token past its 128 characters).
 */
function addressOf(name: string, arn: string, appInstanceArn: string, kind: 'person' | 'assistant'): string | null {
  const trimmed = typeof name === 'string' ? name.trim() : '';
  if (!trimmed || typeof arn !== 'string' || appInstanceArnOf(arn) !== appInstanceArn) return null;
  const id = (kind === 'person' ? personIdFromArn(arn) : botIdFromArn(arn)) ?? '';
  if (!id || /[/|<>\s]/.test(id) || /[<>\n\r]/.test(trimmed)) return null;
  const inner = `${trimmed}|${id}`;
  return inner.length <= 128 ? `@<${inner}>` : null;
}

export async function decideQueuedDelivery(
  message: unknown,
  queueConnector: VendConnector,
  appInstanceArn: string,
  deps: VendDeps,
  /** The client surfaces (`CLIENT_SURFACES`): the connector's vendor's adapter reads its signature, its message and its interaction. */
  surfaces: Readonly<Record<string, SurfaceAdapter>> = CLIENT_SURFACES,
): Promise<VendOutcome> {
  const vendStarted = deps.now();
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  const m = obj(message) as Partial<SlackQueuedDelivery>;
  const vendor = queueConnector.vendor ?? 'slack';
  const adapter = Object.prototype.hasOwnProperty.call(surfaces, vendor) ? surfaces[vendor] : undefined;
  // 1. The connector is the queue's, of a vendor that is a client surface.
  if (m.connectorId !== queueConnector.connectorId) return refuse('connector-mismatch');
  if (!adapter) return refuse('unreadable');
  if (m.kind !== 'events' && m.kind !== 'interactions') return refuse(m.kind === 'commands' ? 'kind-not-built' : 'unreadable');
  if (typeof m.body !== 'string' || typeof m.receivedAt !== 'number' || !Number.isFinite(m.receivedAt)) return refuse('unreadable');
  if (m.receivedAt > vendStarted + 60_000) return refuse('future');
  if (vendStarted - m.receivedAt > VEND_MAX_AGE_MS) return refuse('expired');
  try {
    if (await deps.paused(queueConnector.connectorId)) return refuse('paused');
  } catch {
    return { disposition: 'retry', step: 'kill-switch' };
  }

  // 2. The signature, before anything is parsed, against the instant the ingress received it.
  // EACH DECLARED APP'S OWN SECRET (Slack issues one per app): every one tried, exactly one must verify, and that app is the delivery's.
  let secrets: Record<string, string> | null;
  try {
    secrets = appSecretsOf(await deps.signingSecret(queueConnector.connectorId), queueConnector.appIds);
  } catch {
    return { disposition: 'retry', step: 'signing-secret' };
  }
  if (!secrets) return refuse('bad-signature');
  // ONE SECRET STORED FOR TWO APPS tells no app apart: a configuration fault, refused by its own reason so the operator sees it.
  if (sharesASecret(secrets)) {
    console.warn('[person-vend] two declared Slack apps share one signing secret; store each app\'s own', { connectorId: queueConnector.connectorId });
    return refuse('ambiguous-app');
  }
  const signed = verifyAsOneApp(secrets, (secret) => adapter.verify({ kind: m.kind as string, body: m.body as string, signature: String(m.signature ?? ''), timestamp: String(m.timestamp ?? '') }, secret, m.receivedAt as number));
  if ('refused' in signed) return refuse(signed.refused as VendRefusal);
  const evidenceVerified = deps.now();
  const raw = Buffer.from(m.body, 'base64').toString('utf8');
  // THE APP THE BODY NAMES IS THE APP WHOSE SECRET SIGNED IT: a delivery signed by one app and naming another is refused.
  // A BODY THAT NAMES NO APP (a handshake, a body of another kind) is taken only where the connector holds one app's secret alone.
  const named = adapter.appOf?.(m.kind as string, raw);
  if (named !== undefined ? named !== signed.app : Object.keys(secrets).length !== 1) return refuse('app-mismatch');
  // A VERIFIED INTERACTION (a card's choice, the app's link button) is decided on its own path, after the same signature.
  if (m.kind === 'interactions') return decideInteraction(raw, queueConnector, appInstanceArn, deps, adapter);

  // A PERSON'S OWN MESSAGE CHANGED ON THE SURFACE: followed, for their own message alone.
  const change = adapter.changeOf(raw);
  if (change) return decideChange(change, raw, m.kind, queueConnector, appInstanceArn, deps, adapter);

  // A MEMBER OPENED THE APP'S HOME (Phase 4b step 1): it shows Sign in until they are linked, their account screen once they are.
  const home = adapter.homeOf(raw);
  if (home) return decideHome(home, queueConnector, deps, adapter);

  // A MEMBER JOINED A CHANNEL: one who is not a linked member of its conversation is removed at once.
  const joined = adapter.joinedOf(raw);
  if (joined) return decideJoin(joined, queueConnector, appInstanceArn, deps, adapter);

  // 3. The verified fields alone, read by the vendor's adapter: a message from a person, or why it is not one.
  const inbound = adapter.messageOf(raw);
  if ('refused' in inbound) return refuse(inbound.refused as VendRefusal);
  const { teamId, appId, userTeam, userId: user, channelId: channel, messageTs: ts } = inbound;
  if (!queueConnector.teamIds.includes(teamId) || !queueConnector.teamIds.includes(userTeam)) return refuse('undeclared-workspace');
  if (!queueConnector.appIds.includes(appId)) return refuse('undeclared-app');
  const subject = adapter.subjectOf(userTeam, user);

  const key = grantKeyOf(channel, ts, vendor);
  try {
    // 4. The limits, on the verified workspace and person, spent by a message whose grant is not claimed yet. A delivery of one whose
    // grant is claimed (a retry after its claim, or a second app's copy) was counted with that claim, so it spends nothing more and a
    // claimed message is never dropped by the limits.
    const prior = deps.grantOf ? await deps.grantOf(key) : null;
    if (prior?.state !== 'pending' && prior?.state !== 'posted') {
      if (!(await deps.underLimit('workspace', teamId))) return refuse('rate_limited');
      if (!(await deps.underLimit('user', subject))) return refuse('rate_limited');
    }

    // 5. The conversation the verified channel is bound to, at this vend's classification and the verified workspace alone.
    // A MEMBER'S PRIVATE THREAD with the app belongs to its conversation; a channel and its threads to the channel's.
    // A TOP-LEVEL DIRECT MESSAGE belongs to the person's 1:1 with the app's assistant, opened on the first one (below).
    const topLevelDirect = adapter.isDirect(channel) && !inbound.threadTs;
    let watch = await deps.conversationOf(surfaceWatchKey(vendor, queueConnector.classification, queueConnector.connectorId, teamId, watchedWhere(adapter, channel, inbound.threadTs)));
    // ONLY TO AN ASSISTANT'S OWN APP: a direct message to the platform's app, or with no 1:1 to open, posts nothing.
    const assistant = Object.entries(queueConnector.assistants ?? {}).find(([, app]) => app === appId)?.[0];
    if (!watch && !(topLevelDirect && assistant && deps.openDirect)) return refuse('unresolved-conversation');
    if (watch && watch.classification !== queueConnector.classification) return refuse('other-classification');
    // A PRIVATE THREAD'S REPLY IS ALWAYS TARGETED: a thread with no reply target posts nothing to the conversation.
    if (watch && adapter.isDirect(channel) && inbound.threadTs && !watch.target) return refuse('unresolved-conversation');

    // 6. The person, through Identities alone, admitted against that classification.
    const who = await deps.person(queueConnector.connectorId, subject, queueConnector.classification);
    // THE SENDER IS TOLD, PRIVATELY, WHY NOTHING WAS POSTED: an unlinked account, or not a member (a template's words).
    const tell = (form: 'unlinked' | 'notMember') => tellPrivately(deps, adapter, teamId, { channelId: channel, userId: user, app: appId }, form);
    if (who.state === 'unresolved') return (await tell('unlinked'), refuse('unlinked'));
    if (who.state === 'pending') return refuse('pending');
    if (who.state === 'undetermined') return { disposition: 'retry', step: 'clearance' };
    if (who.state !== 'admitted' || !who.personArn) return refuse('not-admitted');

    // 6b. THE FIRST TOP-LEVEL DIRECT MESSAGE of a linked person cleared for this classification opens their 1:1 with the assistant.
    if (!watch) {
      const room = await deps.openDirect!({ personArn: who.personArn, assistant: assistant!, connectorId: queueConnector.connectorId, teamId, channelId: channel, userId: user });
      if (!room) return refuse('unresolved-conversation');
      watch = { room, classification: queueConnector.classification };
    }
    const channelArn = channelArnOf(watch.room, appInstanceArn);

    // 7. A member of that conversation now, and so is a private thread's reply target.
    if (!(await deps.isMember(channelArn, who.personArn))) return (await tell('notMember'), refuse('not-a-member'));
    if (watch.target && !(await deps.isMember(channelArn, watch.target))) return (await tell('notMember'), refuse('not-a-member'));

    // 8. The text, from the function with no grants, accepted as text alone, its mentions said as the conversation reads one.
    const extracted = await deps.extract(m.kind, raw);
    if (typeof extracted !== 'string' || !extracted.trim()) return refuse('not-text');
    const text = await sayMentions(extracted, { connector: queueConnector, teamId, channelArn, appInstanceArn, channelId: channel }, deps, adapter);
    if (text.length > PERSON_TEXT_MAX) return refuse('too-long');

    // 9. The grant record, the permanent replay guard.
    const vendorSent = Number(m.timestamp) * 1000;
    const claimed = await deps.claimGrant(key, {
      connectorId: queueConnector.connectorId, via: vendor, person: who.personArn, conversation: channelArn, classification: queueConnector.classification,
      vendorSent: Number.isFinite(vendorSent) ? vendorSent : 0, ingressReceived: m.receivedAt, vendStarted, evidenceVerified,
      ...(watch.target ? { target: watch.target } : {}),
    });
    if (claimed.state === 'posted') return refuse('replay');
    // A RETRY POSTS ONLY WHERE ITS CLAIM SAID: as the same person, into the same conversation.
    if (claimed.state === 'pending' && (claimed.person !== who.personArn || claimed.conversation !== channelArn)) return refuse('grant-mismatch');

    // 10. The post, as the person, through a session minted for this message.
    const out = await deps.postAsPerson({
      personArn: who.personArn, channelArn, classification: queueConnector.classification, text, clientRequestToken: key, via: vendor, connectorId: queueConnector.connectorId,
      ...(watch.target ? { target: watch.target } : {}),
      // EVERY PART OF A LONG MESSAGE IS THE GRANT'S, each indexed as it is posted, so none is said back to the surface.
      onPosted: async (part) => {
        await deps.indexPost?.(part, { channel, messageTs: ts, grant: key, ...(adapter.isDirect(channel) && inbound.threadTs ? { thread: inbound.threadTs } : {}) })
          .catch((err) => console.warn('[person-vend] a post could not be indexed', { err: (err as Error)?.name }));
      },
    });
    const messageId = typeof out === 'string' ? out : out.messageId;
    const parts = typeof out === 'string' ? [out] : out.parts;
    await deps.recordPosted(key, messageId, deps.now(), parts);
    return { disposition: 'posted', messageId, key };
  } catch (err) {
    return retryOf(err);
  }
}

/**
 * A NOTICE SENT BEST EFFORT, the one place the rule lives: a notice the surface rate-limited is thrown (`SurfaceRateLimited`), so the
 * delivery waits and is retried rather than decided without it, unless the caller says a limited notice is final (`limitIsFinal`: a
 * notice whose retry would tell the presser something no longer true); any other miss is logged and answers false.
 */
async function noticeBestEffort(deps: VendDeps, teamId: string, call: SurfaceCall, what: string, o: { limitIsFinal?: boolean } = {}): Promise<boolean> {
  try {
    await deps.notice(teamId, call);
    return true;
  } catch (err) {
    if (isLimited(err) && !o.limitIsFinal) throw err;
    console.warn(`[person-vend] ${what} could not be sent`, { err: (err as Error)?.name });
    return false;
  }
}

/** A private notice to one member, best effort: a notice that cannot be sent never changes what was decided. */
async function tellPrivately(deps: VendDeps, adapter: SurfaceAdapter, teamId: string, to: { channelId?: string; userId: string; app?: string; threadTs?: string }, form: 'unlinked' | 'notMember' | 'removed' | 'pressEnded' | 'pressMoved' | 'pressRefused'): Promise<void> {
  // FROM THE APP THE DELIVERY REACHED, where it is a declared one.
  const as = to.app ? { app: to.app } : {};
  const text = deps.noticeText(form);
  if (!text) return;
  // AN UNLINKED SENDER IS ANSWERED WITH THE SIGN IN BUTTON (Phase 4b step 1).
  const signIn = form === 'unlinked' ? deps.noticeText('signIn') || undefined : undefined;
  if (await noticeBestEffort(deps, teamId, { ...noticeCall(adapter, to, text, signIn), ...as }, `a ${form} notice`)) return;
  // A MEMBER NOT IN THE CHANNEL CANNOT SEE AN EPHEMERAL NOTICE: they get it in their private conversation with the app.
  if (to.channelId) await noticeBestEffort(deps, teamId, { ...noticeCall(adapter, { userId: to.userId }, text, signIn), ...as }, `a private ${form} notice`);
}

/**
 * AN EDIT OR A DELETE MADE ON THE SURFACE (owner, "Follow, own messages only"), for a message the vend posted (its grant record, by
 * the message's channel and id), only where the person the verified author resolves to is the grant's person, an admitted member
 * of the grant's conversation now, and the channel's own watch (a private thread's, for a reply in one) still binds it to the grant's
 * conversation. A message removed here once follows nothing after: a delete delivered again, or an edit arriving after the delete.
 *  - AN EDIT its author made follows, newer than any applied before it (a second app's copy of the same edit is not newer), across
 *    every part (`editInParts`): the new words are split as a post splits them, and the parts follow in order, on a session pinned to
 *    that person and that conversation and narrowed to what the edit needs. A part beyond the live ones is posted only where it can be
 *    as private as the first: a private thread's reply grows only where its grant recorded its target. A part the new words no longer
 *    need was edited away on the surface, so its index row says so before it is redacted. The archive keeps the original.
 *  - A DELETE ON THE SURFACE IS FOLLOWED, AS A REDACTION (owner, "Redact automatically": the surface is the source of truth for its
 *    own messages). Every live part is redacted on a session of the posting role pinned to the grant's person and narrowed to the
 *    redaction, once (`redactedAt`), and nobody is told anything. Slack's `message_deleted` names the message's author, never who
 *    deleted it, so what is recorded is where and how it was removed (the connector, the surface's registry kind, `surface-delete`),
 *    never who removed it, on the grant and, through a removal record written before the redaction, on the archive's redaction row.
 *    A part the Amazon Chime SDK refuses for good (one an admin already removed) is passed over, and the others are still redacted.
 *    A delete is a redaction in AgentEchelon, never a delete; the archive keeps what the message said.
 */
async function decideChange(c: SurfaceChange, raw: string, kind: string, k: VendConnector, appInstanceArn: string, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  if (!k.teamIds.includes(c.teamId) || !k.teamIds.includes(c.userTeam)) return refuse('undeclared-workspace');
  if (!k.appIds.includes(c.appId)) return refuse('undeclared-app');
  const follows = c.kind === 'edit' ? !!(deps.editInParts && deps.takeEdit) : !!(deps.redactAsPerson && deps.recordRedacted && deps.claimRemoval);
  if (!deps.grantOf || !follows) return refuse('not-a-followed-message');
  const subject = adapter.subjectOf(c.userTeam, c.userId);
  try {
    const key = grantKeyOf(c.channelId, c.messageTs, adapter.vendor);
    const grant = await deps.grantOf(key);
    if (!grant || grant.state !== 'posted' || typeof grant.messageId !== 'string' || typeof grant.person !== 'string' || typeof grant.conversation !== 'string') return refuse('not-a-followed-message');
    // REMOVED ONCE, FOLLOWED NO MORE: a delete delivered again, or by a second app, and an edit that arrives after the delete, change
    // nothing, read from the grant before anyone is resolved.
    if ((grant as { redactedAt?: unknown }).redactedAt) return refuse('already-removed');
    // THE LIMITS, spent by an edit this delivery has not taken yet. An edit this same delivery took (`takeEdit`, a retry after it) was
    // counted then, so it spends nothing more and is never dropped by them. A delete spends nothing: it is followed once per message
    // the vend posted (`redactedAt`), each counted when it was posted, and it reduces what the conversation exposes.
    const g = grant as { lastEdit?: unknown; lastEditDelivery?: unknown };
    const taken = c.kind === 'edit' && !!c.editedAt && g.lastEdit === c.editedAt && g.lastEditDelivery === deliveryOf(raw);
    if (c.kind === 'edit' && !taken) {
      if (!(await deps.underLimit('workspace', c.teamId))) return refuse('rate_limited');
      if (!(await deps.underLimit('user', subject))) return refuse('rate_limited');
    }
    const who = await deps.person(k.connectorId, subject, k.classification);
    if (who.state === 'undetermined') return { disposition: 'retry', step: 'clearance' };
    // THE AUTHOR'S OWN MESSAGE ALONE: the grant's person must be the person the verified author is.
    if (who.state !== 'admitted' || who.personArn !== grant.person) return refuse('not-the-author');
    if (!(await deps.isMember(grant.conversation, who.personArn))) return refuse('not-a-member');
    // THE CHANNEL'S OWN WATCH binds it to the grant's conversation, at this vend's classification and the verified workspace, for an
    // edit and a delete alike.
    const watch = await deps.conversationOf(surfaceWatchKey(adapter.vendor, k.classification, k.connectorId, c.teamId, watchedWhere(adapter, c.channelId, c.threadTs)));
    if (!watch || watch.classification !== k.classification || channelArnOf(watch.room, appInstanceArn) !== grant.conversation) return refuse('unresolved-conversation');
    const live = livePartsOf(grant as Record<string, unknown>);
    if (c.kind === 'delete') return await followDelete(key, grant as { messageId: string; person: string; conversation: string }, live, k, deps, adapter);

    const extracted = await deps.extract(kind, raw);
    if (typeof extracted !== 'string' || !extracted.trim()) return refuse('not-text');
    // AN EDIT'S MENTIONS ARE SAID AS ITS POST'S WERE, so editing a message never turns an address back into the surface's markup.
    const t = await sayMentions(extracted, { connector: k, teamId: c.teamId, channelArn: grant.conversation, appInstanceArn, channelId: c.channelId }, deps, adapter);
    // ONE TURN'S WORDS, as a post takes them: within the longest turn, in as many parts as a post would split them into.
    if (t.length > PERSON_TEXT_MAX) return refuse('too-long');
    const words = responseParts(t).length;
    // A PRIVATE THREAD'S REPLY GROWS ONLY AS PRIVATE AS IT IS: a part beyond the live ones carries the target its grant recorded.
    const target = typeof (grant as { target?: unknown }).target === 'string' ? (grant as { target: string }).target : undefined;
    if (words > live.length && adapter.isDirect(c.channelId) && c.threadTs && !target) return refuse('grows-a-private-message');
    // NEWER THAN ANY EDIT APPLIED: a delayed earlier edit never restores older words, and a second app's copy of this one is not newer.
    if (!c.editedAt || !(await deps.takeEdit!(key, c.editedAt, deliveryOf(raw)))) return refuse('stale-edit');
    // A PART EDITED AWAY ON THE SURFACE is marked removed there before it is redacted here, so no operator is told its original stands.
    const editedAway = live.slice(words);
    if (editedAway.length) await deps.markRemovedOnSurface?.(editedAway).catch((err) => console.warn('[person-vend] a part edited away on the surface could not be recorded', { err: (err as Error)?.name }));
    try {
      const all = Array.isArray((grant as { parts?: unknown }).parts) ? ((grant as { parts: unknown[] }).parts.filter((p): p is string => typeof p === 'string')) : [grant.messageId];
      const posted: string[] = [];
      const after = await deps.editInParts!({
        personArn: who.personArn, channelArn: grant.conversation, key, editedAt: c.editedAt, live, text: t, classification: k.classification, via: adapter.vendor,
        ...(target ? { target } : {}),
        // EACH NEW PART IS THE GRANT'S AS SOON AS IT IS POSTED: listed on the grant (archival reads its arrival there, and a later delete
        // or edit reaches it, however this edit ends), then indexed, so the mirror never says it back.
        onPosted: async (id) => {
          posted.push(id);
          await deps.addPart?.(key, id, live);
          await deps.indexPost?.(id, { channel: c.channelId, messageTs: c.messageTs, grant: key }).catch((err) => console.warn('[person-vend] a part could not be indexed', { err: (err as Error)?.name }));
        },
      });
      await deps.recordParts?.(key, after, [...all, ...posted.filter((id) => !all.includes(id))]);
    } catch (err) {
      // A CHANGE THE AMAZON CHIME SDK REFUSES FOR GOOD (an archived conversation, a message gone) is refused, never retried.
      if (isFinalChimeRefusal(err)) return refuse('change-refused');
      throw err;
    }
    return { disposition: 'changed', messageId: grant.messageId, kind: 'edit' };
  } catch (err) {
    return retryOf(err);
  }
}

/**
 * A DELETE ON THE SURFACE, FOLLOWED: the parts marked removed there, a removal record per part claimed before anything is redacted, every
 * live part redacted as the grant's person, and the redaction recorded on the grant once. A part the Amazon Chime SDK refuses for good
 * has its record taken back and the others are redacted all the same; where every part is refused, nothing is recorded.
 */
async function followDelete(
  key: string, grant: { messageId: string; person: string; conversation: string }, live: string[], k: VendConnector, deps: VendDeps, adapter: SurfaceAdapter,
): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  // REMOVED THERE: the index says so, so removing it here tells no operator that the surface copy stands.
  await deps.markRemovedOnSurface?.(live).catch((err) => console.warn('[person-vend] a removal on the surface could not be recorded', { err: (err as Error)?.name }));
  // WHAT IS KNOWN, AND NO MORE, FROM DATA: the connector and the surface (the adapter's own registry kind) it was removed on, and
  // how (`surface-delete`); no actor, since the surface names none. Written before the redaction, so its archive row finds it.
  const removal: SurfaceRemoval = {
    key, connectorId: k.connectorId, surface: adapter.vendor, removedBy: SURFACE_REMOVED_BY, person: grant.person, conversation: grant.conversation, parts: live,
  };
  await deps.claimRemoval!(removal);
  const takeBack = (parts: readonly string[]) => deps.dropRemoval?.({ ...removal, parts }).catch((e) => console.warn('[person-vend] a refused removal could not be taken back', { err: (e as Error)?.name }));
  let refused: readonly string[];
  try {
    // AS THE GRANT'S PERSON, the bearer the posting role pins; the session's one action is the redaction.
    refused = (await deps.redactAsPerson!({ personArn: grant.person, channelArn: grant.conversation, messageIds: live, classification: k.classification, via: adapter.vendor })) ?? [];
  } catch (err) {
    if (!isFinalChimeRefusal(err)) throw err;
    refused = live;
  }
  const redacted = live.filter((id) => !refused.includes(id));
  if (refused.length) await takeBack(refused);
  if (!redacted.length) return refuse('remove-refused');
  await deps.recordRedacted!({ ...removal, parts: redacted });
  console.log(JSON.stringify({ _auditEvent: 'surface_message_redacted', connectorId: k.connectorId, surface: adapter.vendor, removedBy: SURFACE_REMOVED_BY, parts: redacted.length, ...(refused.length ? { refused: refused.length } : {}) }));
  return { disposition: 'changed', messageId: grant.messageId, kind: 'redact' };
}

/** One delivery's identity, the same for the same delivery retried and different for a second app's copy: the hash of its raw body. */
const deliveryOf = (raw: string): string => createHash('sha256').update(raw, 'utf8').digest('hex');

/**
 * WHERE A SURFACE MESSAGE IS WATCHED: a reply in a member's private thread with the app (a direct channel's thread) by its thread's own
 * watch (`<channel>:<thread>`), and anything else by its channel's. The one selector every reader of a watch uses.
 */
export const watchedWhere = (adapter: Pick<SurfaceAdapter, 'isDirect'>, channelId: string, threadTs?: string): string =>
  adapter.isDirect(channelId) && threadTs ? `${channelId}:${threadTs}` : channelId;

/** The parts a message stands in now: the live parts an edit recorded, else every part posted, else its one message. */
function livePartsOf(grant: Record<string, unknown>): string[] {
  const ids = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : []);
  const live = ids(grant.liveParts);
  if (live.length) return live;
  const parts = ids(grant.parts);
  return parts.length ? parts : typeof grant.messageId === 'string' ? [grant.messageId] : [];
}

/**
 * HOW A MESSAGE REMOVED ON A CLIENT SURFACE IS RECORDED, the same for every surface: removed by a delete there (`surface-delete`, a
 * platform value that names no actor, since no surface's delete says who made it), on the connector and the surface (its registry kind)
 * the delete came from.
 */
export const SURFACE_REMOVED_BY = 'surface-delete';
export interface SurfaceRemoval {
  /** The grant key of the surface message. */
  key: string;
  connectorId: string;
  /** The surface's registry kind (`CLIENT_SURFACES`), its adapter's `vendor`. */
  surface: string;
  removedBy: typeof SURFACE_REMOVED_BY;
  person: string;
  conversation: string;
  /** Every live part redacted. */
  parts: readonly string[];
}

/**
 * THE APP'S HOME FOR ONE MEMBER (Phase 4b step 1), published for them alone: an unlinked member sees the template's words and the
 * app's link button, and nothing else; a linked one sees the words that say so and a link to their own account screen in the chat app,
 * and, admitted at this classification, a **Connect** button for each connector the vend declares linkable from here.
 */
async function decideHome(h: { teamId: string; appId: string; userTeam: string; userId: string }, k: VendConnector, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  if (!k.teamIds.includes(h.teamId) || !k.teamIds.includes(h.userTeam)) return refuse('undeclared-workspace');
  if (!k.appIds.includes(h.appId)) return refuse('undeclared-app');
  try {
    if (!(await deps.underLimit('user', adapter.subjectOf(h.userTeam, h.userId)))) return refuse('rate_limited');
    const who = await deps.person(k.connectorId, adapter.subjectOf(h.userTeam, h.userId), k.classification);
    if (who.state === 'undetermined') return { disposition: 'retry', step: 'clearance' };
    const url = deps.accountUrl?.() ?? null;
    const linked = who.state !== 'unresolved';
    // ONE BUTTON PER VENDOR THIS VEND DECLARES LINKABLE, for a person linked and admitted at its classification alone; each label is
    // the shipped template's line with the vendor's name.
    const connect = who.state === 'admitted' && deps.vendorLine
      ? (k.linkable ?? []).slice(0, SURFACE_HOME_CONNECT_MAX).map((l) => ({ label: deps.vendorLine!('connect', { vendor: l.name }), connector: l.connectorId })).filter((b) => b.label)
      : [];
    const view = linked
      ? { text: deps.noticeText('homeLinked'), ...(url ? { open: { label: deps.noticeText('openAccount'), url } } : {}), ...(connect.length ? { connect } : {}) }
      : { text: deps.noticeText('home'), signIn: deps.noticeText('signIn') };
    // PUBLISHED AS THE APP WHOSE HOME WAS OPENED: a call that names no app is made as the platform's (`surface-sender.ts`), which
    // would publish the view to the platform app's tab and leave this app's empty (an assistant app's home showed Slack's
    // placeholder on dev, 2026-12-01).
    await deps.notice(h.teamId, { op: 'home', app: h.appId, user: h.userId, home: view });
    return { disposition: 'answered', action: 'home' };
  } catch (err) {
    return retryOf(err);
  }
}

/**
 * A MEMBER JOINED A BOUND CHANNEL: kept only where they are a linked, admitted member of its conversation now, or one of the
 * connector's own apps (which the sender refuses to remove, `own-app`); anyone else is removed at once and told why in their
 * private conversation with the app. A channel no conversation of this classification
 * binds is not this vend's to police.
 */
async function decideJoin(j: { teamId: string; appId: string; userTeam: string; userId: string; channelId: string }, k: VendConnector, appInstanceArn: string, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  if (!k.teamIds.includes(j.teamId)) return refuse('undeclared-workspace');
  if (!k.appIds.includes(j.appId)) return refuse('undeclared-app');
  try {
    const watch = await deps.conversationOf(surfaceWatchKey(adapter.vendor, k.classification, k.connectorId, j.teamId, j.channelId));
    if (!watch || watch.classification !== k.classification) return refuse('unresolved-conversation');
    const channelArn = channelArnOf(watch.room, appInstanceArn);
    const who = k.teamIds.includes(j.userTeam) ? await deps.person(k.connectorId, adapter.subjectOf(j.userTeam, j.userId), k.classification) : { state: 'unresolved' as const };
    if (who.state === 'undetermined') return { disposition: 'retry', step: 'clearance' };
    if (who.state === 'admitted' && who.personArn && await deps.isMember(channelArn, who.personArn)) return { disposition: 'answered', action: 'joiner-a-member' };
    try {
      await deps.notice(j.teamId, { op: 'remove', channel: j.channelId, user: j.userId });
    } catch (err) {
      // ONE OF THE CONNECTOR'S OWN APPS (the mirror invites each), which the sender never removes: it stays, and nobody is told.
      if ((err as Error)?.message === 'own-app') return { disposition: 'answered', action: 'joiner-an-app' };
      // ALREADY OUT OF THE CHANNEL (this delivery retried after its removal, or a second app's copy of the join): the removal stands, so
      // the decision goes on to tell the joiner, never back to the queue.
      if ((err as Error)?.message !== SURFACE_NOT_IN_CHANNEL) throw err;
    }
    await tellPrivately(deps, adapter, j.teamId, { userId: j.userId }, 'removed');
    return { disposition: 'answered', action: 'joiner-removed' };
  } catch (err) {
    return retryOf(err);
  }
}

/**
 * A VERIFIED INTERACTION (integrated edition PLAN, Phase 4a items 2 and 3), after the same signature check as a message:
 *  - the workspace, the presser's own workspace and the app are the connector's; the limits on verified identity hold;
 *  - THE APP'S LINK BUTTON mints a link token for the presser's account (`mintLink`) and offers the sign-in link to them alone;
 *  - THE APP HOME'S VENDOR BUTTON AND A PENDING VENDOR LINK'S CARD (Phase 4b step 1) are decided by `decideVendorLink`, for a connector
 *    the vend's configuration declares linkable alone;
 *  - A CARD'S CHOICE resolves the conversation from the channel's own Slack watch and the person through `Identities` alone, admitted
 *    and a member now, exactly as a message does, and moves the task through a session on the card-press role pinned to that
 *    person and that conversation (`pressTask`). The task, the state the card showed and the choice are re-checked against the
 *    task's own row by its task service; nothing in the press names a person or a conversation.
 */
async function decideInteraction(raw: string, k: VendConnector, appInstanceArn: string, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  const i = adapter.interactionOf(raw);
  if (!i) return refuse('not-an-interaction');
  if (!k.teamIds.includes(i.teamId) || !k.teamIds.includes(i.userTeam)) return refuse('undeclared-workspace');
  if (!k.appIds.includes(i.appId ?? '')) return refuse('undeclared-app');
  const subject = adapter.subjectOf(i.userTeam, i.userId);
  try {
    if (!(await deps.underLimit('workspace', i.teamId))) return refuse('rate_limited');
    if (!(await deps.underLimit('user', subject))) return refuse('rate_limited');
    if (i.kind === 'link-request') return await offerSurfaceLink(i, deps, adapter);
    if (i.kind === 'vendor-link-request' || i.kind === 'vendor-link-decision') return await decideVendorLink(i, k, deps, adapter);
    if (i.kind === 'card-open') return await decideCardOpen(i, k, appInstanceArn, deps, adapter);
    if (i.kind === 'card-submit') return await decideCardSubmit(i, k, appInstanceArn, deps, adapter);
    // THE PRESSER, exactly as a modal's open and submit resolve them (`cardPresser`), told privately why nothing was taken.
    const who = await cardPresser(i, k, appInstanceArn, deps, adapter);
    if ('retry' in who) return { disposition: 'retry', step: 'clearance' };
    if ('refused' in who) {
      // FROM THE APP THAT WAS PRESSED, as every answer to a press is.
      if (who.form) await tellPrivately(deps, adapter, i.teamId, { channelId: i.channelId, userId: i.userId, ...(i.appId ? { app: i.appId } : {}), ...(i.threadTs ? { threadTs: i.threadTs } : {}) }, who.form);
      return refuse(who.refused);
    }
    const pressed = await deps.pressTask({ personArn: who.personArn, channelArn: who.channelArn, taskId: i.taskId, state: i.state, choice: i.choice });
    // A PRESS THAT WAS TAKEN SAYS NOTHING MORE: its card is rewritten in place where it was pressed (the mirror follows the task's
    // message), and what the choice starts is said in the same conversation, so a separate line would only repeat it out of place.
    if (pressed.ok) return { disposition: 'answered', action: 'card-press' };
    // A PRESS THAT TOOK NOTHING IS ANSWERED, privately, where the presser reads it: a card that ended (its time ran out, or it was
    // decided) says so, one whose task moved on says to look again, and anything else says it could not be taken. A card in the
    // person's own conversation with the app has no channel an ephemeral notice lands in, so the answer falls back to a private one.
    // A CARD IN A THREAD IS ANSWERED IN THAT THREAD, where the presser is reading, never at the channel's top level.
    const ended = pressed.code === 'SETTLED' || pressed.code === 'NOT_FOUND';
    const form = ended ? 'pressEnded' : pressed.code === 'STATE_MOVED' ? 'pressMoved' : 'pressRefused';
    await tellPrivately(deps, adapter, i.teamId, { channelId: i.channelId, userId: i.userId, ...(i.appId ? { app: i.appId } : {}), ...(i.threadTs ? { threadTs: i.threadTs } : {}) }, form);
    return refuse('press-refused');
  } catch (err) {
    return retryOf(err);
  }
}

/**
 * THE PRESSER'S CONVERSATION AND PERSON FOR A CARD, exactly as a card's press resolves them: the conversation from the channel's own
 * watch (a private thread's from its thread), at this vend's classification and the verified workspace; the person through
 * `Identities`, admitted at that classification and a member now. Never from anything the card or a modal's metadata names.
 */
async function cardPresser(
  i: { teamId: string; userTeam: string; userId: string; channelId: string; threadTs?: string }, k: VendConnector, appInstanceArn: string, deps: VendDeps, adapter: SurfaceAdapter,
): Promise<{ personArn: string; channelArn: string } | { refused: VendRefusal; form?: 'unlinked' | 'notMember' } | { retry: true }> {
  // A CARD IN A MEMBER'S PRIVATE THREAD belongs to that thread's conversation; a press naming no channel, to none.
  if (!i.channelId) return { refused: 'unresolved-conversation' };
  const watch = await deps.conversationOf(surfaceWatchKey(adapter.vendor, k.classification, k.connectorId, i.teamId, watchedWhere(adapter, i.channelId, i.threadTs)));
  if (!watch) return { refused: 'unresolved-conversation' };
  if (watch.classification !== k.classification) return { refused: 'other-classification' };
  const channelArn = channelArnOf(watch.room, appInstanceArn);
  const who = await deps.person(k.connectorId, adapter.subjectOf(i.userTeam, i.userId), k.classification);
  if (who.state === 'unresolved') return { refused: 'unlinked', form: 'unlinked' };
  if (who.state === 'pending') return { refused: 'pending' };
  if (who.state === 'undetermined') return { retry: true };
  if (who.state !== 'admitted' || !who.personArn) return { refused: 'not-admitted' };
  if (!(await deps.isMember(channelArn, who.personArn))) return { refused: 'not-a-member', form: 'notMember' };
  return { personArn: who.personArn, channelArn };
}

/**
 * A CARD WITH A FORM OR A DOCUMENT, OPENED ON THE SURFACE (integrated edition PLAN, Phase 4b): Slack's trigger lives about three
 * seconds, so the modal opens at once with the template's loading line and names nothing; then the presser is resolved exactly as a
 * press is (`cardPresser`), the task service is asked, as them, what the card shows (`viewTask`: only for a person who may press it,
 * from the record), and the modal is rewritten with it. A document's words are the text recorded at delivery, as plain text; one too
 * long to show whole, or with no recorded text, is named and not offered for approval, and the modal says so. The modal's metadata
 * carries the channel, thread, task and state, and the shown version's key and recorded hash, each checked again on submit.
 */
/** A choice as a card's button says it (`surface-mirror`'s `label.choice.<choice>`, as the chat app labels it), else its own words. */
const choiceLabel = (choice: string): string => templateLine('surface-mirror', {}, { section: `label.choice.${choice}` }) || choice.replace(/_/g, ' ');

async function decideCardOpen(i: Extract<SurfaceInteraction, { kind: 'card-open' }>, k: VendConnector, appInstanceArn: string, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  if (!deps.openModal || !deps.viewTask) return refuse('not-an-interaction');
  const as = i.appId ? { app: i.appId } : {};
  const title = deps.noticeText('modalTitle');
  const close = deps.noticeText('modalClose');
  const opened = await deps.openModal(i.teamId, { op: 'modal-open', trigger: i.trigger, modal: { title, close, text: [deps.noticeText('modalLoading')] }, ...as });
  if (!opened.viewId) {
    // THE TRIGGER LAPSED (or the surface refused it): the presser is told, privately, to press again; nothing else is shown.
    await noticeBestEffort(deps, i.teamId, { op: 'private-thread', user: i.userId, text: deps.noticeText('pressAgain'), ...as }, 'a card notice');
    return refuse('press-refused');
  }
  const say = async (line: string, reason: VendRefusal): Promise<VendOutcome> => {
    await deps.notice(i.teamId, { op: 'modal-update', viewId: opened.viewId!, modal: { title, close, text: [line] }, ...as });
    return refuse(reason);
  };
  const who = await cardPresser(i, k, appInstanceArn, deps, adapter);
  if ('retry' in who) return { disposition: 'retry', step: 'clearance' };
  if ('refused' in who) return say(deps.noticeText(who.form ?? 'pressRefused'), who.refused);
  const seen = await deps.viewTask({ personArn: who.personArn, channelArn: who.channelArn, taskId: i.taskId, state: i.state });
  if (!seen.ok || !seen.view) return say(deps.noticeText(seen.code === 'STATE_MOVED' ? 'pressMoved' : 'pressRefused'), 'press-refused');
  const v = seen.view;
  const text: string[] = [];
  let approvable = false;
  let bound: SurfaceModalMeta['document'];
  if (v.document) {
    // ITS NAME, where it has one to show: a blank name is left out, never a block a modal refuses.
    const name = v.document.name.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (name) text.push(name.slice(0, wholeCodePoints(name, Math.min(200, name.length))));
    // A VERSION THAT CANNOT BE READ HERE IS NOT APPROVED HERE: one with no recorded hash, or no download link of the shape a modal
    // draws, is named and said so, and approval is not offered for it, so no one approves from the surface a version they could not open.
    if (v.document.unrecorded || typeof v.document.sha256 !== 'string' || !isDocumentLink(v.document.url)) {
      text.push(deps.noticeText('documentUnrecorded'));
    } else {
      // THE DOCUMENT IS DOWNLOADED FROM THE MODAL: the task service's short-lived link to the one version the approval binds to, so
      // the person reads it without leaving the surface. The modal's own words are its name alone. An approval names that version's
      // key and recorded hash, and the task service refuses it on submit where a newer version has arrived since.
      text.push(deps.noticeText('documentRead'));
      approvable = true;
      bound = { key: v.document.key, sha256: v.document.sha256 };
    }
  }
  const open = approvable && isDocumentLink(v.document?.url) ? { label: deps.noticeText('documentOpen'), url: v.document!.url! } : undefined;
  const choices = v.choices.filter((c) => /^[a-z0-9][a-z0-9_-]{0,63}$/.test(c) && (c !== APPROVAL_CHOICE || !v.document || approvable))
    .slice(0, SURFACE_CARD_CHOICES_MAX).map((choice) => ({ choice, label: choiceLabel(choice).slice(0, SURFACE_BUTTON_LABEL_MAX) }));
  const fields = (v.fields ?? []).filter((f) => FORM_FIELD_NAME.test(f.name) && ['text', 'number', 'yes-no'].includes(f.type))
    .slice(0, MAX_FORM_FIELDS).map((f) => ({ name: f.name, label: f.name.replace(/_/g, ' '), type: f.type, required: f.required === true }));
  if (!choices.length) return say(deps.noticeText('pressRefused'), 'press-refused');
  const meta = modalMetaOf({ channelId: i.channelId, ...(i.threadTs ? { threadTs: i.threadTs } : {}), taskId: v.taskId, state: v.state, ...(bound ? { document: bound } : {}) });
  await deps.notice(i.teamId, {
    op: 'modal-update', viewId: opened.viewId,
    modal: {
      title, close, submit: deps.noticeText('modalSubmit'), text, choices, choiceLabel: deps.noticeText('modalChoice'), meta, ...(open ? { open } : {}),
      ...(fields.length ? { fields, yesNo: { yes: deps.noticeText('modalYes'), no: deps.noticeText('modalNo') } } : {}),
    },
    ...as,
  });
  return { disposition: 'answered', action: 'card-opened' };
}

/**
 * A CARD'S MODAL SUBMITTED: the same verified interaction and the same presser as a press (`cardPresser`), from the channel and thread
 * the modal's metadata names, then the same press route and role (`pressTask`), carrying the choice, the form's answers and, for an
 * approval, the version and hash the modal showed. The task service holds the answers to the form's own fields and the version to the
 * latest one and its recorded hash; a refusal is told to the presser privately, its words a template's.
 */
async function decideCardSubmit(i: Extract<SurfaceInteraction, { kind: 'card-submit' }>, k: VendConnector, appInstanceArn: string, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  const tell = (form: NoticeForm) => noticeBestEffort(deps, i.teamId, { op: 'private-thread', user: i.userId, text: deps.noticeText(form), ...(i.appId ? { app: i.appId } : {}) }, 'a card notice');
  // AN APPROVAL NAMES THE VERSION IT SHOWED, or it is not taken here.
  if (i.choice === APPROVAL_CHOICE && !!i.document !== !!i.documentSha256) return refuse('press-refused');
  const who = await cardPresser(i, k, appInstanceArn, deps, adapter);
  if ('retry' in who) return { disposition: 'retry', step: 'clearance' };
  if ('refused' in who) {
    if (who.form) await tell(who.form);
    return refuse(who.refused);
  }
  const pressed = await deps.pressTask({
    personArn: who.personArn, channelArn: who.channelArn, taskId: i.taskId, state: i.state, choice: i.choice,
    ...(Object.keys(i.answers).length ? { answers: i.answers } : {}), ...(i.document && i.documentSha256 ? { document: i.document, documentSha256: i.documentSha256 } : {}),
  });
  if (!pressed.ok) {
    await tell(pressed.code === 'DOCUMENT_MOVED' || pressed.code === 'STATE_MOVED' ? 'pressMoved' : 'pressRefused');
    return refuse('press-refused');
  }
  return { disposition: 'answered', action: 'card-submitted' };
}

/** THE APP'S LINK OFFER: a link token minted for the presser's own account, and the sign-in link offered to them alone. */
async function offerSurfaceLink(i: { teamId: string; userTeam: string; userId: string; channelId?: string; appId?: string }, deps: VendDeps, adapter: SurfaceAdapter): Promise<VendOutcome> {
  const link = await deps.mintLink({ teamId: i.userTeam, vendorUserId: i.userId });
  if (!link) return { disposition: 'refused', reason: 'no-link' };
  // A REFUSED NOTICE IS FINAL: a retry would mint another token for the same press. A RATE-LIMITED one is retried after the wait, with
  // a token of its own (this one was never sent, and expires unspent). OFFERED AS THE APP THAT WAS PRESSED: a call naming no app is
  // made as the platform's, which is not a member of another app's conversation with the presser.
  const sent = await noticeBestEffort(deps, i.teamId, { ...noticeCall(adapter, { channelId: i.channelId, userId: i.userId }, `${deps.noticeText('linkOffer')}\n${link}`), ...(i.appId ? { app: i.appId } : {}) }, 'a link offer');
  return sent ? { disposition: 'answered', action: 'link-offer' } : { disposition: 'refused', reason: 'notice-refused' };
}

/**
 * A VENDOR ACCOUNT LINKED FROM THE APP HOME (integrated edition PLAN, Phase 4b step 1), after the interaction's signature, workspace,
 * app and limits, for a connector this vend's configuration declares linkable alone:
 *  - THE APP HOME'S BUTTON: an unlinked presser gets the app's own link offer (a link token for their surface account), never a vendor
 *    link; a presser linked and admitted at this classification gets a vendor link offer minted for their person alone (single use,
 *    ten minutes, stored by its token's hash), its URL sent to them alone in their private conversation with the app.
 *  - A PENDING LINK'S CARD ("Link it" or "This isn't me"): the presser, linked and admitted now, decides it through a session on the
 *    vendor-link role pinned to their person and that pending link; the confirm route takes the pending link once and holds it to the
 *    person, the Slack account and the workspace it names. The presser is told privately what happened.
 */
async function decideVendorLink(
  i: Extract<SurfaceInteraction, { kind: 'vendor-link-request' | 'vendor-link-decision' }>, k: VendConnector, deps: VendDeps, adapter: SurfaceAdapter,
): Promise<VendOutcome> {
  const refuse = (reason: VendRefusal): VendOutcome => ({ disposition: 'refused', reason });
  const linkable = (k.linkable ?? []).find((l) => l.connectorId === i.connectorId);
  if (!linkable || !deps.vendorLine) return refuse('undeclared-connector');
  const who = await deps.person(k.connectorId, adapter.subjectOf(i.userTeam, i.userId), k.classification);
  if (who.state === 'undetermined') return { disposition: 'retry', step: 'clearance' };
  // TOLD PRIVATELY, in the app's own conversation with the presser, never in a channel.
  // A RATE-LIMITED OFFER IS RETRIED (its offer expires unsent); what a decision is told after it was taken never is, since a retry
  // would find the pending link taken and tell the presser it was refused.
  const tell = async (text: string, offer?: { label: string; url: string }): Promise<boolean> =>
    !!text && noticeBestEffort(deps, i.teamId, { op: 'private-thread', user: i.userId, text, ...(offer ? { offer } : {}), ...(i.appId ? { app: i.appId } : {}) }, 'a vendor link notice', { limitIsFinal: !offer });
  if (i.kind === 'vendor-link-request') {
    // AN UNLINKED PRESSER IS OFFERED THE APP'S OWN LINK, never a vendor link.
    if (who.state === 'unresolved') return offerSurfaceLink(i, deps, adapter);
    if (who.state === 'pending') return refuse('pending');
    if (who.state !== 'admitted' || !who.personArn || !deps.mintVendorOffer) return refuse('not-admitted');
    const url = await deps.mintVendorOffer({ personArn: who.personArn, connectorId: linkable.connectorId, teamId: i.teamId, userTeam: i.userTeam, userId: i.userId });
    if (!url) return refuse('no-link');
    // A REFUSED OFFER IS FINAL: a retry would mint another for the same press; this one expires unspent.
    const sent = await tell(deps.vendorLine('offer', { vendor: linkable.name }), { label: deps.vendorLine('open', { vendor: linkable.name }), url });
    return sent ? { disposition: 'answered', action: 'vendor-offer' } : refuse('notice-refused');
  }
  if (who.state === 'unresolved') return (await tellPrivately(deps, adapter, i.teamId, { userId: i.userId }, 'unlinked'), refuse('unlinked'));
  if (who.state === 'pending') return refuse('pending');
  if (who.state !== 'admitted' || !who.personArn || !deps.decideVendorLink) return refuse('not-admitted');
  const out = await deps.decideVendorLink({
    personArn: who.personArn, connectorId: linkable.connectorId, pendingId: i.pendingId, decision: i.decision, teamId: i.teamId, userTeam: i.userTeam, userId: i.userId,
  });
  if (!out.ok) {
    await tell(deps.vendorLine('refused', { vendor: linkable.name }));
    return refuse('vendor-link-refused');
  }
  await tell(deps.vendorLine(i.decision === 'confirm' ? 'linked' : 'discarded', { vendor: linkable.name }));
  return { disposition: 'answered', action: i.decision === 'confirm' ? 'vendor-link-confirmed' : 'vendor-link-discarded' };
}

/**
 * THE HANDSHAKE (Slack's `url_verification`), answered by the holder of the signing secret alone, synchronously, through the vend's
 * `handshake` alias, which the connector's ingress alone may invoke: the challenge is returned only for a delivery whose signature
 * verifies, at the instant the vend reads it, for a declared connector; anything else is `null`, and there is no other path that
 * answers a handshake.
 */
export async function answerHandshake(
  request: unknown,
  connector: Pick<VendConnector, 'connectorId' | 'appIds'>,
  deps: Pick<VendDeps, 'now' | 'signingSecret'>,
): Promise<string | null> {
  const r = obj(request);
  if (r.connectorId !== connector.connectorId || typeof r.body !== 'string') return null;
  let secrets: Record<string, string> | null;
  try {
    secrets = appSecretsOf(await deps.signingSecret(connector.connectorId), connector.appIds);
  } catch {
    return null;
  }
  if (!secrets || sharesASecret(secrets)) return null;
  // THE HANDSHAKE NAMES NO APP: answered only where exactly one declared app's secret signed it.
  const signed = verifyAsOneApp(secrets, (secret) => verifySlackDelivery({ kind: 'events', body: r.body as string, signature: String(r.signature ?? ''), timestamp: String(r.timestamp ?? '') }, secret, deps.now()));
  return 'refused' in signed || !signed.result.verified ? null : (signed.result as { challenge?: string }).challenge ?? null;
}
