/**
 * A CLIENT SURFACE IS A GENERIC LAYER (integrated edition PLAN, Phase 4a): a connector that is a whole place
 * people work (Slack now, Teams next) is one adapter and one registry entry (`CLIENT_SURFACES`). Everything else is here, and the
 * same for every surface:
 *
 *  - MEMBERSHIP: a conversation's members and the surface channel's members, read live, both directions; a surface member who is
 *    not a linked member of the conversation is removed, and nothing is mirrored while one remains (`mirrorDecision`);
 *  - BINDING: a conversation of a type a connector declares is bound to its surface channel on its first stored message, an
 *    existing one or a new private one the connector creates, written as the channel's watch and the conversation's `surfaces`;
 *  - TARGETED MESSAGES (ADR-034): a `Target`ed message reaches each addressed member alone, in a private thread per conversation
 *    headed with the conversation's channel, never the shared channel; a reply there is a targeted message back;
 *  - EPHEMERAL NOTICES: a short-lived private notice to one member in a shared channel (`noticeCall`), which a surface without one
 *    sends as a private thread message; a private card goes to the private thread, with an ephemeral pointer in the channel;
 *  - CARDS: a task card whose choices move the task through the same transition check as the chat app's (`cardCall`,
 *    `cardPressOf`);
 *  - MULTI-PART MESSAGES: a response in parts is one surface message, edited in place as each part arrives, in part order, and
 *    continued in exactly one threaded message past the surface's limit;
 *  - EDITS, DELETES AND REDACTIONS: the surface message follows the conversation's, by an index key that holds no content;
 *  - ROUTING: a surface channel, its threads and a direct message reach the conversation the channel is bound to (the vend's watch);
 *  - REFUSALS: from a message template (ADR-062), never fixed English.
 *
 * An adapter supplies only the vendor's calls (post, update, delete, invite, remove, members, open a private thread, send an
 * ephemeral notice, render a card), how it reads an answer and an interaction, and how a member's account is keyed; its signature
 * check is the vend's. No call carries a URL, a host or a header: the adapter builds the request on its one fixed origin.
 */

import { createHash } from 'crypto';
import { stripMessageMarkers } from '../message-markers.js';
import { wholeCodePoints } from '../chime/send.js';
import { CONVERSATION_ID } from '../dashboard-keys.js';
import { parentArnOf } from '../related-conversations.js';
import { FORM_FIELD_NAME, MAX_FORM_FIELDS } from '../task-step.js';
import { SURFACE_BIND_REFUSED, SURFACE_DELETE_NOT_QUEUED } from './surface-audit.js';
import { VENDOR_RECORD_LINKS, VENDOR_SAID_LINKS, vendorJoinLink } from '../connectors/vendors.js';
import { conversationRef } from '../notify-directive.js';
import { delimitedMentionTokens } from '../flow-bypass.js';
import { appInstanceArnOf, botArnFor, userArnFor } from '../person-arn.js';
import { mapBounded } from '../bounded-map.js';

/** A conversation's channel on a surface: the connector, the channel's workspace and the channel. */
/** The tag naming the surface direct conversation a 1:1 answers: `<connector id>/<workspace>/<direct channel>/<surface user>`. */
export const SURFACE_DIRECT_TAG = 'surfaceDirect';
/** The tag naming the person that 1:1 was opened for. */
export const SURFACE_DIRECT_PERSON_TAG = 'surfaceDirectPerson';

export interface SurfaceBinding {
  connectorId: string;
  vendor: string;
  teamId: string;
  channelId: string;
  /** A direct channel's one surface user, the account its person linked, recorded on its watch when it was bound. */
  user?: string;
  /**
   * A direct binding that ENDED (its account unlinked, or its person no longer a member): its watch is kept, marked, so a delete or a
   * redaction of what was said there still reaches the surface copy, and nothing else is said there until the binding holds again.
   */
  ended?: boolean;
}

/** The members of a surface channel that are the connector's own app, never a person. */
export interface SurfaceSelf {
  /** The app's own user ids in that workspace, which a channel's member list includes. */
  selfUserIds: readonly string[];
}

/** The closed set of calls a surface takes. Each names ids and text; none carries a URL, a host or a header. */
/**
 * EACH CALL MAY NAME THE APP IT IS MADE AS (`app`): an assistant's own app, or the platform's. Its sender holds each app's credential
 * and uses that one, never another's.
 */
export type SurfaceCall = (
  /** `markdownLinks`: the text is an assistant's, whose markdown links of the safe link shape are said as the surface's own links. */
  /** `mentions`: each member address (`@<Name|id>`) in the text whose member has a user on this surface, said as the surface's own mention. */
  /** `join`: the message starts a call, and the surface shows it as a card whose one primary button opens the call's join link. */
  | { op: 'post'; channel: string; text: string; thread?: string; author?: string; links?: ReadonlyArray<SurfaceLink>; markdownLinks?: true; mentions?: ReadonlyArray<SurfaceMention>; join?: SurfaceJoin }
  | { op: 'update'; channel: string; messageRef: string; text: string; author?: string; thread?: string; links?: ReadonlyArray<SurfaceLink>; markdownLinks?: true; mentions?: ReadonlyArray<SurfaceMention>; join?: SurfaceJoin }
  | { op: 'delete'; channel: string; messageRef: string; thread?: string }
  /**
   * ONE PART OF A RESPONSE, said in its place in a member's copy: the sender reads that copy (and its continuation, `spill`) as the
   * app that posted it, through the surface itself, and says the part where its number puts it, in place of the words it said there
   * before, or among the other parts, opening the continuation where the copy is full. A part already said as it stands says
   * nothing, so a retry is harmless. No conversation message is read back to say it. `author` heads part 1 alone.
   */
  | { op: 'append'; channel: string; messageRef: string; thread?: string; spill?: string; part: number; text: string; author?: string; markdownLinks?: true }
  /** THE SENDER'S OWN READ of a message its app posted, for an `append`: never a caller's op (it is outside `SURFACE_OPS`). */
  | { op: 'read'; channel: string; messageRef: string; thread?: string }
  /** THE SENDER'S OWN UPDATE with words it rendered itself, for an `append`: never a caller's op (it is outside `SURFACE_OPS`). */
  | { op: 'update-said'; channel: string; messageRef: string; thread?: string; said: string; layout?: SurfacePartLayout }
  /** THE SENDER'S OWN CONTINUATION, opened with words it rendered itself, for an `append`: never a caller's op either. */
  | { op: 'post-said'; channel: string; thread: string; said: string; layout?: SurfacePartLayout }
  /** A short-lived notice to one member in a channel; `link` is a surface's own permalink, `signIn` adds the app's link button. */
  | { op: 'ephemeral'; channel: string; user: string; text: string; link?: string; signIn?: string; thread?: string }
  /**
   * A message in the app's own private conversation with a member; `channelRef` names the channel it is about; `signIn` as above;
   * `offer` adds one button that opens a vendor link offer, whose URL the sender admits only as `PersonApi`'s offer route; `join` adds
   * one that opens a call's join link (a ring), which the sender admits only of a declared vendor's join-link shape.
   */
  | { op: 'private-thread'; user: string; text: string; channelRef?: string; signIn?: string; offer?: { label: string; url: string }; join?: SurfaceJoin }
  /**
   * A pending vendor link's confirmation, in the app's own private conversation with the member it is for: its words, and the two
   * buttons that confirm it or discard it, each carrying the pending link's id and its connector.
   */
  | { op: 'link-confirm'; user: string; text: string; pending: string; connector: string; confirm: string; discard: string }
  | { op: 'invite'; channel: string; user: string }
  | { op: 'remove'; channel: string; user: string }
  | { op: 'members'; channel: string }
  | { op: 'card'; channel: string; card: SurfaceCard; messageRef?: string; thread?: string }
  /** A new private channel, named from declared fields alone. */
  | { op: 'create-channel'; name: string }
  /** The app's own user id in the workspace. */
  | { op: 'whoami' }
  /** A message's own permalink on the surface. */
  | { op: 'permalink'; channel: string; messageRef: string; thread?: string }
  /** The app's home for one member: words from a template, and the app's link button or the chat app's account screen. */
  | { op: 'home'; user: string; home: SurfaceHome }
  /** What the surface says of a channel: whether it is private, the workspaces it is shared with, and a direct channel's one user. Read by the sender alone. */
  | { op: 'info'; channel: string }
  /** A member's display name, shown to the person a link offer asks to confirm it. */
  | { op: 'user-info'; user: string }
  /**
   * Pin a message in its channel: the conversation's one status message alone, which the sender confirms from the conversation's
   * own row and the index before it pins anything.
   */
  | { op: 'pin'; channel: string; messageRef: string }
  /**
   * A CHANNEL BOOKMARK BESIDE THE CONVERSATION'S STATUS MESSAGE (`messageRef`, which the sender confirms as it does a pin): one per
   * kind, added, edited in place by its surface id (`bookmark`), or removed. `url` is the conversation's own dashboard link
   * (`?conversation=<id>&view=dashboard`, said under the deployment's app origin) or a declared vendor link of the kind's shape.
   */
  | { op: 'bookmark'; channel: string; messageRef: string; kind: SurfaceBookmarkKind; action: 'add' | 'edit' | 'remove'; bookmark?: string; title?: string; url?: string }
  /**
   * A MODAL, opened for the one member whose press handed over its `trigger` (the surface's own single-use, short-lived token), or
   * rewritten in place by its `viewId`: what a card with a form or a document shows (`SurfaceModal`), every word plain text.
   */
  | { op: 'modal-open'; trigger: string; modal: SurfaceModal }
  | { op: 'modal-update'; viewId: string; modal: SurfaceModal }
) & { app?: string };

/**
 * WHAT A MODAL SHOWS: its title, its close and submit labels, its words as plain text blocks (never markup, a mention or a link), a
 * form's fields, the card's choices, and its own metadata (`meta`), which the surface hands back with a submission and the vend never
 * trusts for anything it does not check again.
 */
export interface SurfaceModal {
  title: string;
  close: string;
  /** Present only where the modal takes an answer: a field or a choice. */
  submit?: string;
  text: string[];
  fields?: ReadonlyArray<{ name: string; label: string; type: 'text' | 'number' | 'yes-no'; required: boolean }>;
  /** The labels of a yes-no field's two answers. */
  yesNo?: { yes: string; no: string };
  choices?: ReadonlyArray<{ choice: string; label: string }>;
  choiceLabel?: string;
  /** What the modal was opened for (`SurfaceModalMeta`), as `modalMetaOf` writes it. */
  meta?: string;
  /**
   * THE DOCUMENT'S DOWNLOAD: a button's label and the task service's short-lived presigned link to the one version the approval binds
   * to (`isDocumentLink`), so a modal links to that object and nowhere else.
   */
  open?: { label: string; url: string };
}

/** A modal's caps: a title, close and submit label each (Slack's own 24), its blocks, each text block, and its metadata. */
export const SURFACE_MODAL_LABEL_MAX = 24;
export const SURFACE_MODAL_BLOCKS_MAX = 90;
export const SURFACE_MODAL_TEXT_BLOCK_MAX = 3000;
export const SURFACE_MODAL_META_MAX = 3000;
/** The most a modal's words carry in all, in UTF-8 bytes, well inside a view's own limit (Slack: 250 kB). */
export const SURFACE_MODAL_TEXT_BYTES_MAX = 120_000;
/** The longest label of a button or a choice (Slack's own 75). */
export const SURFACE_BUTTON_LABEL_MAX = 75;

/**
 * WHAT A MODAL WAS OPENED FOR, carried in its metadata and handed back with its submission: the channel, the thread, the task and the
 * state, and the document version and hash an approval names. One shape, written by `modalMetaOf` and read by `modalMetaFrom`, so the
 * vend that opens a modal and the adapter that reads its submission never name the keys apart. Nothing in it is trusted for anything
 * it names: the vend checks each again.
 */
export interface SurfaceModalMeta {
  channelId: string;
  threadTs?: string;
  taskId: string;
  state: string;
  document?: { key: string; sha256: string };
}
const MODAL_META_KEYS = ['c', 'th', 't', 's', 'd', 'h'];
/** A modal's metadata, from what it was opened for. */
export const modalMetaOf = (m: SurfaceModalMeta): string => JSON.stringify({
  c: m.channelId, ...(m.threadTs ? { th: m.threadTs } : {}), t: m.taskId, s: m.state, ...(m.document ? { d: m.document.key, h: m.document.sha256 } : {}),
});
/** What a submitted modal's metadata says it was opened for, held to the adapter's id shapes, or null for anything else. */
export function modalMetaFrom(raw: string, ids: { channel: RegExp; messageRef: RegExp }): SurfaceModalMeta | null {
  let meta: Record<string, unknown>;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    meta = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  if (Object.keys(meta).some((k) => !MODAL_META_KEYS.includes(k)) || Object.values(meta).some((v) => typeof v !== 'string')) return null;
  const s = (k: string) => (meta[k] as string | undefined) ?? '';
  const [channelId, threadTs, taskId, state, key, sha256] = ['c', 'th', 't', 's', 'd', 'h'].map(s);
  if (!ids.channel.test(channelId) || !TASK_ID.test(taskId) || !TOKEN.test(state) || (threadTs && !ids.messageRef.test(threadTs))) return null;
  if (!!key !== !!sha256 || (key && (key.length > 300 || !/^[0-9a-f]{64}$/.test(sha256)))) return null;
  return { channelId, taskId, state, ...(threadTs ? { threadTs } : {}), ...(key ? { document: { key, sha256 } } : {}) };
}

/**
 * A LINK TO ANOTHER CONVERSATION'S SURFACE CHANNEL, said in place of the chat app's link to it: `ref` is the platform's own relative
 * link to that conversation (`?conversation=<id>`, `conversationRef`), and `teamId` and `channelId` the channel that conversation is
 * bound to, from its binding, never from any text. The adapter builds the surface's own link to it (`SurfaceAdapter.channelLink`).
 */
export interface SurfaceLink {
  ref: string;
  teamId: string;
  channelId: string;
}
/** The platform's own relative link to one conversation, as a message carries it (`conversationRef`): an id of the platform's rule (`CONVERSATION_ID`). */
export const CONVERSATION_REF = new RegExp(`^\\?conversation=${CONVERSATION_ID.source.replace(/^\^|\$$/g, '')}$`);
/** The most conversation links one message carries onto a surface. */
export const SURFACE_LINKS_MAX = 3;

/**
 * A MEMBER'S ADDRESS SAID AS THE SURFACE'S OWN MENTION: `id` is the member's id as the conversation's address carries it (`@<Name|id>`,
 * the last segment of their AppInstanceUser or AppInstanceBot ARN), and `user` the surface user the platform's own records name for
 * that member on this connector (a linked person's account, an assistant's app's own user), never anything the text says. The adapter
 * says only an address carrying that id as the mention, after the rest of the text is escaped.
 */
export interface SurfaceMention {
  id: string;
  user: string;
}
/** A member id as an address carries it: an AppInstanceUser or AppInstanceBot id. */
export const SURFACE_MEMBER_ID = /^[A-Za-z0-9][A-Za-z0-9:_.@-]{0,63}$/;
/** The most member addresses one message says as the surface's own mentions; past it, an address is said as its name. */
export const SURFACE_MENTIONS_MAX = 20;


export interface SurfaceHome {
  text: string;
  /** The label of the app's link button, for a member not yet linked. */
  signIn?: string;
  /** The chat app's account screen, for a linked member: its label and its URL (the sender's own configured app origin alone). */
  open?: { label: string; url: string };
  /** For a linked member: one button per vendor they may link from here, its label and its connector (a declared linkable one alone). */
  connect?: ReadonlyArray<{ label: string; connector: string }>;
}

export type SurfaceOp = SurfaceCall['op'];
export const SURFACE_OPS: readonly SurfaceOp[] = ['post', 'update', 'append', 'delete', 'ephemeral', 'private-thread', 'invite', 'remove', 'members', 'card', 'create-channel', 'whoami', 'permalink', 'home', 'info', 'user-info', 'pin', 'bookmark', 'link-confirm', 'modal-open', 'modal-update'];

/** A connector id as a call carries it (`connectors.ts`'s entry id). */
export const SURFACE_CONNECTOR_ID = /^[a-z][a-z0-9-]{0,31}$/;
/** A pending vendor link's id, 32 random bytes in base64url. */
export const SURFACE_PENDING_ID = /^[A-Za-z0-9_-]{43}$/;
/** The most vendor buttons an app home carries. */
export const SURFACE_HOME_CONNECT_MAX = 5;

/**
 * A task card: the task, the state it shows, its title, and the choices that state offers; or, for a card with a form or a document
 * to read first, no choices and one button that opens it (`open`, its label), whose modal shows the record's own words.
 */
export interface SurfaceCard {
  taskId: string;
  state: string;
  title: string;
  choices: ReadonlyArray<{ choice: string; label: string }>;
  open?: string;
  /** When the card stops offering anything (epoch seconds), with the words before it (`openUntil`); the surface says the time. */
  until?: { at: number; label: string };
}

export type SurfaceAnswer =
  | { ok: true; messageRef?: string; members?: string[]; /** The channel a call landed in (a private thread's, a created one). */ channel?: string; /** The app's own user id. */ self?: string; url?: string;
      /** A channel's privacy, and every workspace it is shared with. */ private?: boolean; teams?: string[]; /** A member's display name. */ name?: string; /** The member is an app's bot user. */ bot?: true;
      /** A direct channel's one user besides the app, as the surface itself answers for it. */ user?: string;
      /** A modal the surface opened, by its own id. */ viewId?: string; /** A channel bookmark the surface added or edited, by its own id. */ bookmark?: string;
      /** A message's words as the surface shows them, and the app that posted it (a `read`). */ text?: string; app?: string;
      /** Which part spans which of those words, where the app laid the message out part by part (a `read`). */ layout?: SurfacePartLayout;
      /** The copy's continuation after an `append`, where it has one. */ spill?: string }
  | { ok: false; error: string; /** A rate-limited call (`SURFACE_RATE_LIMITED`): the seconds the surface asked to wait, within the cap. */ retryAfter?: number;
      /** The request may have reached the surface and its answer was lost (a timeout, a dropped connection): what it did is unknown. */ outcomeUnknown?: true };

/**
 * HOW ONE SURFACE MESSAGE HOLDS A RESPONSE'S PARTS, in the order they stand: each part's number and the length of its words, the words
 * of one part after another's on a line of their own; `full` where the message holds no more. It names no words.
 */
export interface SurfacePartLayout {
  parts: Array<[number, number]>;
  full?: true;
}

/**
 * A CALL THE SURFACE RATE-LIMITED (HTTP 429, or Slack's `ratelimited` answer): never a final refusal and never skipped. Its caller
 * retries it after the delay the surface asked for (`Retry-After`), through the retry seam it already has: the deletes queue's and
 * the vend's queue's visibility timeout, and the mirror's retry queue. No caller sleeps.
 */
export const SURFACE_RATE_LIMITED = 'rate-limited';
/** The longest a rate-limited call waits before its retry: SQS's own longest message delay. A longer ask is retried at the cap. */
export const SURFACE_RETRY_AFTER_MAX_SECONDS = 900;
/** The wait where the surface names none, or one that cannot be read. */
export const SURFACE_RETRY_AFTER_DEFAULT_SECONDS = 30;

/** An HTTP date as `Retry-After` carries it (RFC 9110's IMF-fixdate): `Sun, 06 Nov 1994 08:49:37 GMT`. */
const HTTP_DATE = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * The wait a `Retry-After` value asks for, in whole seconds within [1, the cap]: delta seconds (any number of digits, a longer ask
 * waiting the cap), or an IMF-fixdate measured from `nowMs`; the default where it is absent or anything else.
 */
export function retryAfterSeconds(header: string | null | undefined, nowMs = Date.now()): number {
  const clamp = (n: number) => Math.min(SURFACE_RETRY_AFTER_MAX_SECONDS, Math.max(1, Math.ceil(n)));
  const v = String(header ?? '').trim();
  if (/^\d+$/.test(v)) return clamp(Number(v));
  const at = HTTP_DATE.test(v) ? Date.parse(v) : NaN;
  if (Number.isFinite(at)) return clamp((at - nowMs) / 1000);
  return SURFACE_RETRY_AFTER_DEFAULT_SECONDS;
}

/** Whether an answer is the surface's rate limit, and the wait it asked for. */
/** The surface's answer to removing someone no longer in the channel (Slack's `conversations.kick`: `not_in_channel`). */
export const SURFACE_NOT_IN_CHANNEL = 'not_in_channel';

export const rateLimitOf = (a: SurfaceAnswer | null | undefined): number | undefined =>
  a && !a.ok && a.error === SURFACE_RATE_LIMITED ? (a.retryAfter ?? SURFACE_RETRY_AFTER_DEFAULT_SECONDS) : undefined;

/** A queue's URL from its ARN (`arn:aws:sqs:<region>:<account>:<name>`), or undefined for anything else. */
export function queueUrlOf(arn: string | undefined): string | undefined {
  const m = /^arn:aws:sqs:([a-z0-9-]+):(\d{12}):([A-Za-z0-9_.-]{1,80})$/.exec(String(arn ?? ''));
  return m ? `https://sqs.${m[1]}.amazonaws.com/${m[2]}/${m[3]}` : undefined;
}

/**
 * THE LINKS A DEPLOYMENT DECLARES, which a surface says under an assistant's label: those of the vendors it declares a connector of
 * (`VENDOR_SAID_LINKS`), and those on its own chat app's origin. Set by the sender from its own configuration, never by a call.
 */
export interface SurfaceSaidLinks {
  vendors: readonly string[];
  appUrl?: string;
}

/**
 * A CALL'S JOIN BUTTON: its label, from the mirror's own template, and the call's join link, which a surface opens only where it is of the
 * join-link shape of a vendor the deployment declares a connector of (`declaredJoinLink`).
 */
export interface SurfaceJoin { label: string; url: string }

/** Whether a link is a call's join link the deployment declares: of the join-link shape of a vendor it declares a connector of. */
export function declaredJoinLink(target: string, links: SurfaceSaidLinks | undefined): boolean {
  return !!links && !!vendorJoinLink(target, links.vendors);
}

/** Whether a link is one the deployment declares (`SurfaceSaidLinks`): of a declared vendor's own shape, or on the app's own origin. */
export function declaredLink(target: string, links: SurfaceSaidLinks | undefined): boolean {
  if (!links) return false;
  if (links.vendors.some((v) => (VENDOR_SAID_LINKS[v] ?? []).some((shape) => shape.test(target)))) return true;
  const origin = (u: string): string | undefined => { try { return new URL(u).origin; } catch { return undefined; } };
  const app = links.appUrl ? origin(links.appUrl) : undefined;
  return !!app && app.startsWith('https://') && origin(target) === app;
}

/**
 * THE CHANNEL BOOKMARKS BESIDE A CONVERSATION'S STATUS MESSAGE (integrated edition PLAN, Phase 4b step 7a), one of each kind at most:
 * its own dashboard, always; the record its status links (the PagerDuty incident); and the call its status says (the Zoom call).
 */
export const SURFACE_BOOKMARK_KINDS = ['dashboard', 'record', 'call'] as const;
export type SurfaceBookmarkKind = typeof SURFACE_BOOKMARK_KINDS[number];
/** The longest link a bookmark carries. */
export const SURFACE_BOOKMARK_LINK_MAX = 512;

/**
 * A CONVERSATION'S OWN DASHBOARD LINK by its id, as the chat app opens it and the status message says it (`conversationDashboardLink`,
 * `router/status-message.ts`, which forms the same link from the conversation's ARN): undefined for an id of another shape.
 */
export function dashboardLinkOf(conversationId: string): string | undefined {
  return /^[A-Za-z0-9._:-]{1,200}$/.test(conversationId) ? `?${conversationRef(conversationId)}&view=dashboard` : undefined;
}

/**
 * Whether a bookmark's link is one the deployment declares for its kind: the bound conversation's own dashboard link where the
 * deployment declares its app origin, the record link shape of a vendor it declares a connector of (`VENDOR_RECORD_LINKS`), or that
 * vendor's call join-link shape (`vendorJoinLink`). Each kind takes its own shape alone.
 */
export function bookmarkLinkDeclared(kind: SurfaceBookmarkKind, link: string, conversationId: string, links: SurfaceSaidLinks | undefined): boolean {
  if (!links || typeof link !== 'string' || link.length > SURFACE_BOOKMARK_LINK_MAX) return false;
  if (kind === 'dashboard') return !!links.appUrl && /^https:\/\/[^\s<>|]+$/.test(links.appUrl) && link === dashboardLinkOf(conversationId);
  if (kind === 'record') return links.vendors.some((v) => !!VENDOR_RECORD_LINKS[v]?.test(link));
  return !!vendorJoinLink(link, links.vendors);
}

/** A request on the adapter's one origin: a path and a form body, the credential added by the sender alone. */
export interface SurfaceRequest {
  path: string;
  form: Record<string, string>;
}

/** What a verified interaction asks: a press of a task card's choice, or a link of the presser's account. */
export type SurfaceInteraction = (
  | { kind: 'card-press'; teamId: string; userTeam: string; userId: string; channelId: string; taskId: string; state: string; choice: string; threadTs?: string; /** The pressed card's own message, where the surface names it. */ messageTs?: string }
  | { kind: 'link-request'; teamId: string; userTeam: string; userId: string; channelId?: string }
  /** A press of the app home's button for one vendor: link the presser's account of that connector. */
  | { kind: 'vendor-link-request'; teamId: string; userTeam: string; userId: string; connectorId: string; channelId?: string }
  /** A press of a pending vendor link's card: confirm it ("Link it") or discard it ("This isn't me"). */
  | { kind: 'vendor-link-decision'; teamId: string; userTeam: string; userId: string; connectorId: string; pendingId: string; decision: 'confirm' | 'discard'; channelId?: string }
  /** A press of a card's open button: its modal is opened for the presser alone, by the surface's single-use `trigger`. */
  | { kind: 'card-open'; teamId: string; userTeam: string; userId: string; channelId: string; taskId: string; state: string; trigger: string; threadTs?: string }
  /**
   * A modal submitted: the channel, thread, task and state it was opened for (its own metadata, checked again in full), the choice
   * and the answers the member gave, and the version and hash an approval names. None of it is trusted for anything it names: the
   * conversation is the channel's watch, the person is `Identities`, and the task service holds the rest to the record.
   */
  | {
      kind: 'card-submit'; teamId: string; userTeam: string; userId: string; channelId: string; taskId: string; state: string; choice: string;
      answers: Record<string, string | number | boolean>; document?: string; documentSha256?: string; threadTs?: string;
    }
) & { /** The app the interaction was delivered to, which the connector must declare. */ appId?: string };

/** A verified message from a person, as the adapter reads it from the vendor's body: who, where, and the message's own id. */
export interface SurfaceInbound {
  /** The workspace the delivery came from, and the app it was delivered to. */
  teamId: string;
  appId: string;
  /** The user's own workspace (a shared channel's other organization), else `teamId`. */
  userTeam: string;
  userId: string;
  channelId: string;
  /** The message's own id in its channel, which every app and connector that delivers it shares. */
  messageTs: string;
  /** The thread it was posted in, where it is a reply. */
  threadTs?: string;
}

/** A person's own message changed on the surface: edited (its new words are the extractor's), or deleted. */
export interface SurfaceChange {
  kind: 'edit' | 'delete';
  teamId: string;
  appId: string;
  /** The message's author, as the surface says: the only account whose change is followed. */
  userTeam: string;
  userId: string;
  channelId: string;
  /** The changed message's own id. */
  messageTs: string;
  /** An edit's own instant, as the surface stamps it: an edit older than one already applied is dropped. */
  editedAt?: string;
  /** The thread the changed message is a reply in, where it is one (a member's private thread is bound thread by thread). */
  threadTs?: string;
}

/** A member joined a channel (any channel the app is in). */
export interface SurfaceJoined {
  teamId: string;
  appId: string;
  userTeam: string;
  userId: string;
  channelId: string;
}

/** A member opened the app's home. */
export interface SurfaceHomeOpened {
  teamId: string;
  appId: string;
  userTeam: string;
  userId: string;
}

export interface SurfaceAdapter {
  vendor: string;
  /** The vendor's signature check over the raw bytes, before anything is parsed, with the tolerance measured at `nowMs`. */
  verify(d: { kind: string; body: string; signature: string; timestamp: string }, secret: string, nowMs: number): { verified: true } | { verified: false; reason: string };
  /** A verified body's message from a person, or why it is not one (a refusal the vend counts). */
  messageOf(rawBody: string): SurfaceInbound | { refused: string };
  /** A verified body's words, read in the extractor alone, or null. */
  textOf(kind: string, rawBody: string): string | null;
  /** A verified body that says a member opened the app's home, or null. */
  homeOf(rawBody: string): SurfaceHomeOpened | null;
  /** A verified body that says a member joined a channel, or null. */
  joinedOf(rawBody: string): SurfaceJoined | null;
  /** A verified body that says a person's own message was edited or deleted, or null. */
  changeOf(rawBody: string): SurfaceChange | null;
  /**
   * The app a verified body names (Slack's `api_app_id`), for a surface whose apps each sign with a secret of their own: the vend refuses
   * a body naming another app than the one whose secret verified it. Absent: the surface's connector holds one app's secret alone.
   */
  appOf?(kind: string, rawBody: string): string | undefined;
  /**
   * Whether a channel is the app's own private conversation with one member (where a thread names its conversation). A surface with
   * direct channels answers `info` on one with its member (`user`), or the sender says nothing there.
   */
  isDirect(channelId: string): boolean;
  /** The most text one surface message holds (UNVERIFIED against the vendor at build); past it, one threaded message continues it. */
  messageMax: number;
  /** The one origin every call goes to: https, no path. */
  origin: string;
  /**
   * The request one call makes, or undefined for a call this surface cannot make (then the layer falls back, or sends nothing). An
   * assistant's markdown link is said as the surface's own labelled link only where `links` declares it (`SurfaceSaidLinks`).
   */
  request(call: SurfaceCall, links?: SurfaceSaidLinks): SurfaceRequest | undefined;
  /** The answer to one call, from the vendor's status and body. */
  answer(call: SurfaceCall, status: number, body: unknown): SurfaceAnswer;
  /**
   * ONE PART'S WORDS IN THE SURFACE'S OWN MARKUP (`append`), rendered as any text of its kind is; the words the message already shows
   * are said as the surface answered them. A surface without it says no part in place.
   */
  partWords?(part: { text: string; author?: string; markdownLinks?: true }, links?: SurfaceSaidLinks): string;
  /** Whether this surface shows a notice to one member in a shared channel; without it, a notice is a private thread message. */
  ephemeral: boolean;
  /** The subject a member's account is linked under (`<connector id>|<subject>`): their own workspace and their id. */
  subjectOf(teamId: string, userId: string): string;
  /** What a verified interaction body asks, or null for anything else. */
  interactionOf(rawBody: string): SurfaceInteraction | null;
  /** The shape of the surface's ids, for a channel, a user and a message reference. */
  ids: { channel: RegExp; user: RegExp; team: RegExp; messageRef: RegExp; channelName: RegExp; permalink: RegExp; trigger?: RegExp; view?: RegExp; channelLink?: RegExp; /** A channel bookmark's own id; absent where the surface has none. */ bookmark?: RegExp };
  /** The surface's own https link that opens one channel in one workspace, or absent where it has none. */
  channelLink?(teamId: string, channelId: string): string;
  /** The surface's product name, as a notice names it ("Open in {surface}"). */
  displayName?: string;
  /**
   * Each mention of a surface user in a message's text as the surface sent it (Slack's `<@U...>` and `<@U...|label>`), in order: the
   * markup itself and the user it names. Absent: the surface's text carries no mention markup.
   */
  mentionsOf?(text: string): Array<{ raw: string; user: string }>;
}

/** The caps on what a call carries. */
export const SURFACE_TEXT_MAX = 39_000;
export const SURFACE_CARD_CHOICES_MAX = 5;
export const SURFACE_AUTHOR_MAX = 80;
/** The highest part number a response's part is said under. */
export const SURFACE_PART_MAX = 9999;
const TOKEN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TASK_ID = /^[A-Za-z0-9_.:#-]{1,128}$/;

/**
 * A CALL HELD TO ITS SHAPE before it reaches a vendor: an op of the closed set, ids of the adapter's own shapes, text within its
 * cap, and a card with a declared number of choices whose ids are tokens. Returns why it is refused, or undefined.
 */
export function surfaceCallMisfit(adapter: SurfaceAdapter, call: SurfaceCall): string | undefined {
  if (!call || !SURFACE_OPS.includes(call.op)) return 'an op outside the closed set';
  const c = call as Record<string, unknown>;
  const id = (k: string, re: RegExp) => typeof c[k] === 'string' && re.test(c[k] as string);
  if ('channel' in c && !id('channel', adapter.ids.channel)) return 'a channel of the wrong shape';
  if ('user' in c && !id('user', adapter.ids.user)) return 'a user of the wrong shape';
  if ('messageRef' in c && c.messageRef !== undefined && !id('messageRef', adapter.ids.messageRef)) return 'a message reference of the wrong shape';
  if ('thread' in c && c.thread !== undefined && !id('thread', adapter.ids.messageRef)) return 'a thread of the wrong shape';
  if ('text' in c && (typeof c.text !== 'string' || !c.text.trim() || c.text.length > SURFACE_TEXT_MAX)) return 'text that is empty or over its cap';
  // WHO SAID IT, as their display name: one line, within its cap, no control character.
  if ('author' in c && c.author !== undefined && (typeof c.author !== 'string' || !c.author.trim() || c.author.length > SURFACE_AUTHOR_MAX || /[\u0000-\u001f\u007f]/.test(c.author))) return 'an author of the wrong shape';
  if ('channelRef' in c && c.channelRef !== undefined && !id('channelRef', adapter.ids.channel)) return 'a channel reference of the wrong shape';
  if ('link' in c && c.link !== undefined && !id('link', adapter.ids.permalink)) return 'a link that is not the surface\'s own permalink';
  if ('signIn' in c && c.signIn !== undefined && !buttonLabel(c.signIn)) return 'a sign-in label of the wrong shape';
  if (call.op === 'create-channel' && !id('name', adapter.ids.channelName)) return 'a channel name of the wrong shape';
  if (call.op === 'home') {
    const h = call.home;
    if (!h || typeof h.text !== 'string' || !h.text.trim() || h.text.length > 3000) return 'a home of the wrong shape';
    if (h.signIn !== undefined && !buttonLabel(h.signIn)) return 'a home button of the wrong shape';
    if (h.open !== undefined && (!buttonLabel(h.open?.label) || !/^https:\/\/[^\s]+$/.test(String(h.open?.url)))) return 'a home link of the wrong shape';
    if (h.connect !== undefined && (!Array.isArray(h.connect) || !h.connect.length || h.connect.length > SURFACE_HOME_CONNECT_MAX
      || h.connect.some((x) => !buttonLabel(x?.label) || !SURFACE_CONNECTOR_ID.test(String(x?.connector)))
      || new Set(h.connect.map((x) => x.connector)).size !== h.connect.length)) return 'a home vendor button of the wrong shape';
  }
  if ((call.op === 'post' || call.op === 'update' || call.op === 'append') && call.markdownLinks !== undefined && call.markdownLinks !== true) return 'a markdown link flag of the wrong shape';
  if (call.op === 'append' && call.spill !== undefined && !id('spill', adapter.ids.messageRef)) return 'a continuation of the wrong shape';
  if (call.op === 'append' && !(Number.isInteger(call.part) && call.part >= 1 && call.part <= SURFACE_PART_MAX)) return 'a part number of the wrong shape';
  if ((call.op === 'post' || call.op === 'update') && call.links !== undefined) {
    if (!Array.isArray(call.links) || call.links.length > SURFACE_LINKS_MAX || !adapter.channelLink
      || call.links.some((l) => !CONVERSATION_REF.test(String(l?.ref)) || !adapter.ids.team.test(String(l?.teamId)) || !adapter.ids.channel.test(String(l?.channelId))
        || adapter.isDirect(String(l?.channelId)))) return 'a conversation link of the wrong shape';
  }
  if ((call.op === 'post' || call.op === 'update') && call.mentions !== undefined) {
    if (!Array.isArray(call.mentions) || call.mentions.length > SURFACE_MENTIONS_MAX
      || call.mentions.some((x) => !SURFACE_MEMBER_ID.test(String(x?.id)) || !adapter.ids.user.test(String(x?.user)))) return 'a mention of the wrong shape';
  }
  // A CALL'S JOIN BUTTON: a label of a button's shape and an https link with no space or markup character; its vendor shape is the sender's.
  if ((call.op === 'post' || call.op === 'update' || call.op === 'private-thread') && call.join !== undefined) {
    const j = call.join;
    if (!j || !buttonLabel(j.label) || typeof j.url !== 'string' || j.url.length > 512 || !/^https:\/\/[^\s<>|]+$/.test(j.url)) return 'a join button of the wrong shape';
    if (call.op === 'private-thread' && call.offer !== undefined) return 'a private message with two buttons';
  }
  if (call.op === 'private-thread' && call.offer !== undefined) {
    const o = call.offer;
    if (!o || !buttonLabel(o.label) || typeof o.url !== 'string' || !/^https:\/\/[^\s<>|]+$/.test(o.url)) return 'an offer of the wrong shape';
  }
  if (call.op === 'link-confirm') {
    if (!SURFACE_PENDING_ID.test(String(call.pending)) || !SURFACE_CONNECTOR_ID.test(String(call.connector))) return 'a confirmation of the wrong shape';
    if (!buttonLabel(call.confirm) || !buttonLabel(call.discard)) return 'a confirmation button of the wrong shape';
  }
  if (call.op === 'card') {
    const k = call.card;
    if (!k || !TASK_ID.test(String(k.taskId)) || !TOKEN.test(String(k.state)) || typeof k.title !== 'string' || !k.title.trim() || k.title.length > SURFACE_TEXT_MAX) return 'a card of the wrong shape';
    // A CARD THAT OPENS ITS MODAL carries its one button's label and no choice.
    if (k.open !== undefined) {
      if (!buttonLabel(k.open) || (Array.isArray(k.choices) && k.choices.length)) return 'a card button of the wrong shape';
    } else {
      if (!Array.isArray(k.choices) || !k.choices.length || k.choices.length > SURFACE_CARD_CHOICES_MAX) return 'a card with no choice, or too many';
      if (k.choices.some((x) => !TOKEN.test(String(x?.choice)) || !buttonLabel(x?.label))) return 'a card choice of the wrong shape';
    }
    // WHEN IT ENDS: a whole number of epoch seconds before 2100, and plain words of a button's length, since the surface writes its own
    // date markup around them.
    if (k.until !== undefined && (!k.until || !Number.isInteger(k.until.at) || k.until.at <= 0 || k.until.at >= 4_102_444_800 || !buttonLabel(k.until.label))) return 'a card end of the wrong shape';
  }
  // A BOOKMARK: a declared kind and action; an add names a title and a link and no id, an edit all three, a removal its id alone. The
  // link is an https link or the app-relative dashboard link, with no space or markup character; its declared shape is the sender's.
  if (call.op === 'bookmark') {
    if (!(SURFACE_BOOKMARK_KINDS as readonly string[]).includes(call.kind) || !['add', 'edit', 'remove'].includes(call.action)) return 'a bookmark of the wrong shape';
    const named = call.bookmark !== undefined;
    if (named && !(adapter.ids.bookmark && id('bookmark', adapter.ids.bookmark))) return 'a bookmark id of the wrong shape';
    if (named !== (call.action !== 'add')) return 'a bookmark of the wrong shape';
    const says = call.action !== 'remove';
    if (says !== (call.title !== undefined) || says !== (call.url !== undefined)) return 'a bookmark of the wrong shape';
    if (says && !buttonLabel(call.title)) return 'a bookmark title of the wrong shape';
    if (says && (typeof call.url !== 'string' || call.url.length > SURFACE_BOOKMARK_LINK_MAX
      || !(/^https:\/\/[^\s<>|]+$/.test(call.url) || /^\?conversation=[A-Za-z0-9._:%-]{1,200}&view=dashboard$/.test(call.url)))) return 'a bookmark link of the wrong shape';
  }
  if (call.op === 'modal-open' && !(adapter.ids.trigger && id('trigger', adapter.ids.trigger))) return 'a trigger of the wrong shape';
  if (call.op === 'modal-update' && !(adapter.ids.view && id('viewId', adapter.ids.view))) return 'a view of the wrong shape';
  if (call.op === 'modal-open' || call.op === 'modal-update') return modalMisfit(call.modal);
  return undefined;
}

/** A label a surface shows on one line: a string, not blank, within its cap, with no control character. */
function buttonLabel(s: unknown, max = SURFACE_BUTTON_LABEL_MAX): boolean {
  return typeof s === 'string' && !!s.trim() && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
}

/**
 * A MODAL'S DOCUMENT LINK: an Amazon S3 presigned GET (https, an S3 host, a SigV4 signature) and nothing else, within the 3,000
 * characters a Slack button's URL holds. The task service signs it (`documentDownloadUrl`); a link of any other shape is not drawn.
 */
export const DOCUMENT_LINK = /^https:\/\/[a-z0-9.-]+\.s3(?:[.-][a-z0-9-]+)*\.amazonaws\.com\/[^\s<>|"#]*[?&]X-Amz-Signature=[0-9a-f]{64}(?:&[^\s<>|"#]*)?$/;
export const DOCUMENT_LINK_MAX = 3000;
/** Whether a string is a document link a modal may draw. */
export const isDocumentLink = (u: unknown): u is string => typeof u === 'string' && u.length <= DOCUMENT_LINK_MAX && DOCUMENT_LINK.test(u);

/** Why a modal may not be shown, or undefined: its labels, its words, its fields and choices, and its metadata, each in its caps. */
function modalMisfit(m: SurfaceModal | undefined): string | undefined {
  const title = (s: unknown) => buttonLabel(s, SURFACE_MODAL_LABEL_MAX);
  if (!m || !title(m.title) || !title(m.close) || (m.submit !== undefined && !title(m.submit))) return 'a modal label of the wrong shape';
  if (!Array.isArray(m.text) || m.text.some((t) => typeof t !== 'string' || !t.trim() || t.length > SURFACE_MODAL_TEXT_BLOCK_MAX)) return 'a modal text block of the wrong shape';
  if (Buffer.byteLength(m.text.join(''), 'utf8') > SURFACE_MODAL_TEXT_BYTES_MAX) return 'modal words over their cap';
  const fields = m.fields ?? [];
  const choices = m.choices ?? [];
  if (m.text.length + fields.length + (choices.length ? 1 : 0) > SURFACE_MODAL_BLOCKS_MAX || fields.length > MAX_FORM_FIELDS) return 'a modal with too many blocks';
  if (fields.some((f) => !FORM_FIELD_NAME.test(String(f?.name)) || !buttonLabel(f?.label) || !['text', 'number', 'yes-no'].includes(String(f?.type)) || typeof f?.required !== 'boolean')) return 'a modal field of the wrong shape';
  if (fields.some((f) => f.type === 'yes-no') && !(m.yesNo && buttonLabel(m.yesNo.yes) && buttonLabel(m.yesNo.no))) return 'a yes-no field with no answers';
  if (choices.length > SURFACE_CARD_CHOICES_MAX || choices.some((x) => !TOKEN.test(String(x?.choice)) || !buttonLabel(x?.label)) || (choices.length && !buttonLabel(m.choiceLabel))) return 'a modal choice of the wrong shape';
  if ((fields.length || choices.length) && m.submit === undefined) return 'a modal that takes an answer has a submit';
  if (m.meta !== undefined && (typeof m.meta !== 'string' || m.meta.length > SURFACE_MODAL_META_MAX)) return 'modal metadata of the wrong shape';
  if (m.open !== undefined && !(buttonLabel(m.open?.label) && isDocumentLink(m.open?.url))) return 'a modal link of the wrong shape';
  if (m.open !== undefined && m.text.length + fields.length + (choices.length ? 1 : 0) + 1 > SURFACE_MODAL_BLOCKS_MAX) return 'a modal with too many blocks';
  return undefined;
}

// ── MIRRORING: the conversation's record, onto its surface channels ─────────────────────────────────────────────────────────

/** One stored conversation event, as the stream carries it: a message, or a change of the conversation's membership. */
export interface MirroredMessage {
  event: 'CREATE_CHANNEL_MESSAGE' | 'UPDATE_CHANNEL_MESSAGE' | 'DELETE_CHANNEL_MESSAGE' | 'REDACT_CHANNEL_MESSAGE'
    | 'CREATE_CHANNEL_MEMBERSHIP' | 'DELETE_CHANNEL_MEMBERSHIP';
  channelArn: string;
  messageId: string;
  senderArn: string;
  /** The sender's display name as the conversation shows it, said beside a mirrored message so its readers see who said it. */
  senderName?: string;
  /** The stored text, decoded. */
  text: string;
  /** The members a targeted message was addressed to (ADR-034). Empty for a message to the room. */
  targets: string[];
  /** When the message was last edited (ISO), where the record names it: an edit no newer than the one the index applied says nothing. */
  editedAt?: string;
  /** A continuation of a response in parts: its group, its part, and the message holding part 1. */
  responseGroup?: string;
  part?: number;
  parentMessageId?: string;
  /** The task card the message carries, where its choices can be pressed on a surface (no form, no versions to read). */
  /** A task card; `opens` where it carries a form or a document to read first, which a surface opens in a modal. */
  card?: { taskId: string; state: string; choices: string[]; opens?: true; /** Epoch seconds: the card offers nothing after it. */ expiresAt?: number };
  /**
   * An assistant's message that starts a call (`join` in its Metadata): its join link, of a vendor's join-link shape, which a surface
   * shows as the message's join button, and `ring` where the app rings each linked human member with the same button in a private message.
   */
  join?: { url: string; ring?: true };
  /**
   * An assistant's message that says it is its conversation's status message (a Metadata hint, which anyone could write): the mirror
   * pins it only where the conversation's own row names it (`isStatusMessage`).
   */
  statusHint?: boolean;
}

/** A binding a connector declares for a conversation, before its channel exists or is known. */
export interface DeclaredBinding {
  connectorId: string;
  vendor: string;
  teamId: string;
  channelId?: string;
  create?: { prefix: string };
  /** A person's 1:1 with an assistant, bound to their direct conversation with its app: the surface user and the person it is opened for. */
  direct?: { user: string; person: string };
}

/** What the index holds for a conversation message, a response group, or a member's private thread: ids alone, never content. */
export interface SurfaceRef {
  messageRef?: string;
  /** The channel the surface message is in, where it is not the bound channel (a private thread's). */
  channel?: string;
  /** A response group's parts, by part number, and the one threaded message that continues it. */
  parts?: Array<{ id: string; part: number }>;
  spill?: string;
  /** A response group waiting for the message that holds its part 1; on a part's own row, the group it is a part of. */
  group?: string;
  /** On a part's own row, its number in its group, so an edit of it is said in its place. */
  part?: number;
  /** The private thread a message is in, which a direct channel's binding is keyed by. */
  thread?: string;
  /** Who posted the conversation message, so only its own sender's continuations ever edit it. */
  by?: string;
  /** The conversation message came from the surface (a person vend's post): its edits and deletes happened there first. */
  fromSurface?: boolean;
  /** The app that posted the surface message, the only one that may edit or delete it. */
  app?: string;
  /** The surface message is pinned in its channel: the conversation's status message, pinned once. */
  pinned?: boolean;
  /**
   * A BOUND CHANNEL'S BOOKMARKS ROW (`bookmarksKey`): each bookmark beside the status message by its kind, with the surface's id for it
   * and the link and title it says, so a changed link or title edits that one bookmark and nothing is added twice.
   */
  bookmarks?: SurfaceBookmarks;
  /** A surface message its author removed on the surface (the vend saw it deleted there): nothing of it stands there. */
  removedOnSurface?: boolean;
  /** The grant that posted a surface message here, which every part of it names. */
  grant?: string;
  /** The edit instant (ISO) the surface message last took: an older edit, arriving late, never stands over it. */
  editedAt?: string;
  /**
   * A TARGETED MESSAGE TO SEVERAL MEMBERS is one private copy per member, each in that member's own thread: every copy is listed here
   * (the first also at the top level), so an edit, a card update or a continuation reaches each copy, each held to its own member.
   */
  copies?: SurfaceCopy[];
}

/**
 * One member's private copy of a targeted message: where it is, and its own continuation. It names no account: the member a private
 * thread is addressed to is read from that thread's own watch (`threadUser`), which offboarding strips, so an index row never
 * attributes a copy to anyone.
 */
export interface SurfaceCopy {
  messageRef: string;
  channel: string;
  thread: string;
  spill?: string;
}

/** Each bookmark a bound channel holds beside its status message, by kind: the surface's id for it, and the link and title it says. */
export type SurfaceBookmarks = Partial<Record<SurfaceBookmarkKind, { id: string; link: string; title: string }>>;

/**
 * WHAT A CONVERSATION'S STATUS RECORD HOLDS FOR ITS BOOKMARKS, from its own row while the row names that status message: its own
 * dashboard link, the record's link and number, and the call's join link, each of the shape the status keeps (`statusLinks`).
 */
export interface SurfaceStatusLinks {
  dashboard?: string;
  record?: string;
  recordNumber?: string;
  call?: string;
}

/** Every place a conversation message stands on the surface: each member's copy, or the one message the index names. */
const placesOf = (ref: SurfaceRef): SurfaceRef[] =>
  ref.copies?.length ? ref.copies.map((c) => ({ ...c, ...(ref.app ? { app: ref.app } : {}) })) : [ref];

/** What the layer reads and writes, each injected, so it runs whole in a test with any adapter. */
export interface MirrorDeps {
  /** The conversation's surface channels, each agreeing with its own watch (the channel binds back to this conversation). */
  bindingsOf(channelArn: string): Promise<Array<SurfaceBinding & SurfaceSelf>>;
  /** The bindings the connectors declare for this conversation (by its type and classification), or none. */
  declaredBindings?(channelArn: string): Promise<DeclaredBinding[]>;
  /**
   * WHAT THE PLATFORM SET THE CONVERSATION'S SUBJECT TO AT CREATION, which a channel created for it is named from: the name a confirmed
   * vendor record gave it (`recordName`: the alarm the record was raised from in words, else the record's title), else the alarm it
   * watches (`watchedAlarm`). Both are server-only fields of its context row, written once by the canonical creator, so a rename and
   * anything a person wrote never reach it. Undefined where neither is recorded or the row is unread.
   */
  createdChannelSubject?(channelArn: string): Promise<string | undefined>;
  /**
   * Claim the right to bind one conversation to one connector, once: false where another delivery holds it. A claim that records no
   * channel and is older than `SURFACE_CLAIM_STALE_MS` (a delivery that stopped mid-bind) is taken over.
   */
  claimBinding?(binding: DeclaredBinding, channelArn: string): Promise<boolean>;
  /** The channel a held bind claim records, the one its delivery created, or null where it records none yet. */
  claimedChannel?(binding: DeclaredBinding, channelArn: string): Promise<string | null>;
  /** Record on the bind claim the channel its delivery created, before anything else is written, so no later delivery creates another. */
  recordClaimedChannel?(binding: DeclaredBinding, channelArn: string, channelId: string): Promise<void>;
  /** Give back a bind claim whose delivery created no channel, so a later delivery binds the conversation. */
  releaseClaim?(binding: DeclaredBinding, channelArn: string): Promise<void>;
  /** Write a channel's watch (bound to this conversation) and add it to the conversation's `surfaces`; false where the channel is bound elsewhere. */
  writeBinding?(binding: SurfaceBinding & SurfaceSelf, channelArn: string): Promise<boolean>;
  /**
   * Tell the operators a message removed here still stands on the surface it came from, once per surface message (`ref`, the index row
   * of the part removed), and never where its author already removed it on the surface.
   */
  originalRemains?(binding: SurfaceBinding, channelArn: string, ref: SurfaceRef): Promise<void>;
  /**
   * End a binding. A direct one keeps its watch, marked `ended`, and its entry in `surfaces`, so narrowing events still reach its
   * copies and the binding can hold again; any other loses its watch, its entry and its bind claim, so it can be bound anew.
   */
  unbind?(binding: SurfaceBinding, channelArn: string): Promise<void>;
  /**
   * Write the watch of a member's private thread, bound to this conversation: the surface `user` it is addressed to, which the sender
   * checks live before anything but a delete is said there, and its replies addressed to `target` (an assistant's message), or the
   * target an earlier write named (a person's message never redirects the replies).
   */
  bindThread?(binding: SurfaceBinding, directChannel: string, threadRef: string, channelArn: string, user: string, target?: string): Promise<void>;
  /** End a member's private thread for this conversation by a mark on its watch: a delete still reaches what was said there. */
  endThread?(binding: SurfaceBinding, directChannel: string, threadRef: string, channelArn: string): Promise<void>;
  /**
   * The surface user a member's private thread is addressed to, from that thread's own watch while it binds this conversation, or
   * null: the one record of who a private thread's messages are for.
   */
  threadUser?(binding: SurfaceBinding, directChannel: string, threadRef: string, channelArn: string): Promise<string | null>;
  /** The conversation's members now (person ARNs), read live as the service admin (tenet D7). */
  conversationMembers(channelArn: string): Promise<string[]>;
  /** The person a surface account is linked to, through `Identities` alone, or null. */
  personOf(binding: SurfaceBinding, userId: string): Promise<string | null>;
  /** A person's linked account on this connector, as the surface's user id, or null. */
  accountOf(binding: SurfaceBinding, personArn: string): Promise<string | null>;
  /**
   * Whether a member is admitted at the binding's classification now: their account active and their clearance reaching it, the
   * rule the vend applies to a joiner. A member who is not is removed and never invited; one who cannot be read is neither removed
   * nor invited, and nothing is mirrored on this message. Every deployed mirror reads it (`mirrorDeps`); a mirror without it admits
   * nobody, so a member is never kept, invited or said to on membership alone.
   */
  admits?(binding: SurfaceBinding, personArn: string): Promise<'admitted' | 'refused' | 'undetermined'>;
  /**
   * One call, through the connector's own sender, which alone holds its credential. A `bestEffort` call (a pin, a card's pointer) that
   * the surface rate-limits is not retried: what it would add is tried again with the message's next change, or not at all.
   */
  call(binding: SurfaceBinding, call: SurfaceCall, opts?: { bestEffort?: boolean }): Promise<SurfaceAnswer>;
  /**
   * Mirror this message again at a binding after `seconds`, as a rate limit does: a binding another delivery is making, or a message
   * another delivery is posting, is said once that delivery is done.
   */
  later?(binding: Pick<SurfaceBinding, 'connectorId' | 'channelId'>, seconds: number): void;
  /** The index from a conversation message, a response group or a private thread to its surface message: ids alone. */
  refs: {
    get(key: string): Promise<SurfaceRef | null>;
    /** Write a row whole (a response group's, a private thread's, a waiting part's). */
    put(key: string, value: SurfaceRef): Promise<void>;
    /**
     * Set these fields of a message's index row and leave the rest as they stand, creating the row where it is absent: a later write
     * never rolls back an edit's instant or a pin another delivery recorded meanwhile. A row that names its copy (`messageRef`) is no
     * longer a claim, so the claim's instant goes.
     */
    set(key: string, fields: SurfaceRef): Promise<void>;
    /** Records the instant an edit took on a message's index row, only forward: a row that names a later instant keeps it. Whether it was recorded. */
    edited(key: string, editedAt: string): Promise<boolean>;
    /**
     * Claim a message's index row before its first post, once: false where another delivery is posting it or posted it. A claim no
     * post recorded, older than `SURFACE_CLAIM_STALE_MS`, is taken over.
     */
    claim(key: string): Promise<boolean>;
    /** Give back a claim no post recorded, so a later delivery of the message posts it. */
    release(key: string): Promise<void>;
  };
  /**
   * The stored text of one conversation message (a response group's earlier parts), read as the service admin. Throws where it cannot
   * be read. A targeted response's parts are never read back: each is said after its message through the surface (`append`).
   */
  textOf(channelArn: string, messageId: string): Promise<string | null>;
  /** Whether the message is one a person vend posted from this surface (from its grant record), which is never mirrored back. */
  cameFromSurface(message: MirroredMessage, binding: SurfaceBinding): Promise<boolean>;
  /** A line of the mirror's own words, from its message template (ADR-062): never fixed English. */
  lineOf?(form: 'dmHeader' | 'pointer' | 'directEnded' | 'open' | 'openUntil' | 'join' | 'ring'): string;
  /** A card choice's button label, as the chat app labels it, from the `surface-mirror` template's `label.choice.<choice>` section; '' where it names none. */
  choiceLabelOf?(choice: string): string;
  /** The conversation that opened this one, by the parent its own row records (`parentRef`), or undefined. */
  parentOf?(channelArn: string): Promise<string | undefined>;
  /**
   * Whether a message is its conversation's one status message, as the conversation's own row names it (never its Metadata), read
   * again for a moment where the row does not name it yet (the router records it just after posting it).
   */
  isStatusMessage?(channelArn: string, messageId: string): Promise<boolean>;
  /**
   * THE STATUS RECORD'S LINKS (`SurfaceStatusLinks`), from the conversation's own row and only while that row names this message as its
   * status message (never its Metadata); null otherwise. What the channel's bookmarks say.
   */
  statusLinksOf?(channelArn: string, messageId: string): Promise<SurfaceStatusLinks | null>;
  /**
   * A bookmark's title, from the `surface-mirror` template's `label.bookmark.*` sections (ADR-062): the dashboard's, a record's by its
   * vendor and number (or its unnumbered form), a call's by its vendor. '' where the template names none, and that bookmark is not said.
   */
  bookmarkTitleOf?(kind: SurfaceBookmarkKind, vendor?: string, number?: string): string;
  /**
   * A BOUND CHANNEL'S BOOKMARKS ROW, held by one delivery at a time: `claim` takes it where no claim stands or the one standing is older
   * than `SURFACE_CLAIM_STALE_MS`, and answers the holder token it wrote (null where it is held); `record` writes its bookmarks while the
   * claim is held; `release` gives back the claim that token holds, and only that one, so a claim another delivery took over stands.
   * Read by `refs.get`.
   */
  bookmarkRow?: {
    claim(key: string): Promise<string | null>;
    record(key: string, bookmarks: SurfaceBookmarks): Promise<void>;
    release(key: string, holder: string): Promise<void>;
  };
  /**
   * Told once, by the deps, that the surface refused a call for a scope its app was not granted (`missing_scope`), so an operator
   * finds it; the layer tries that op again no sooner than `SURFACE_SCOPE_RECHECK_MS` later.
   */
  scopeMissing?(binding: SurfaceBinding, op: SurfaceOp): void;
  /** The app a message is said as: its assistant's (by the bot's own `assistant` tag), else the platform's; undefined for one app. */
  appFor?(binding: SurfaceBinding, senderArn: string): Promise<string | undefined>;
  /**
   * THE SURFACE USER AN ASSISTANT'S OWN APP IS, for the assistant a bot is (by the bot's own `assistant` tag, the app the connector maps
   * it to, and that app's own user as the surface answers `whoami`): null for a bot that is no assistant of this connector, or whose
   * app's user cannot be read. A mention of the assistant is said as a mention of that user.
   */
  assistantUserOf?(binding: SurfaceBinding, botArn: string): Promise<string | null>;
  /**
   * A MEMBER THE PLATFORM CANNOT NAME, a security event: a surface user in a bound channel who is no linked account of the platform's
   * (`user`), or a conversation member with no identity on the surface (`member`, their id), and what was done (`removed`, a removal
   * the surface refused, or `reported` where there is nothing to remove). Logged as a security event and told to the operators by the
   * always-on `surface-member-unidentified` notice, once per connector, channel and member for the container. Never throws.
   */
  unidentified?(binding: SurfaceBinding, channelArn: string, who: { user?: string; member?: string; action: UnidentifiedAction }): Promise<void>;
  /**
   * A delete that must land: queued durably (a queue with its dead-letter queue and alarm), and retried until the surface confirms
   * it or says the message is gone. Without it, the call is made at once.
   */
  durable?(binding: SurfaceBinding, call: Extract<SurfaceCall, { op: 'delete' }>): Promise<void>;
}

/** What was done about a member the platform cannot name. */
export type UnidentifiedAction = 'removed' | 'removal-refused' | 'reported';

export type MirrorOutcome =
  | { binding: string; mirrored: SurfaceOp | 'nothing' | 'bound' | 'reconciled'; reason?: string }
  | { binding: string; mirrored: 'refused'; reason: string };

/**
 * HOW LONG A MESSAGE'S INDEX ROW LIVES (`surface-ref#`, `surface-group#`, `surface-wait#`): a day past the deployment's live message
 * window (`MESSAGE_RETENTION_DAYS`, 90). The row exists to carry an edit, a delete or a redaction of a conversation message to its
 * surface copy, and once the Amazon Chime SDK has pruned that message nothing can change it, so the row expires on the table's `ttl`
 * (tenet D15: the index says who deletes it).
 */
export const SURFACE_INDEX_DAYS = 91;
/** The `ttl` a message's index row is written with, from the moment it is written. */
export const surfaceIndexExpiry = (now = Date.now()): number => Math.floor(now / 1000) + SURFACE_INDEX_DAYS * 86_400;
/**
 * Whether a row's `ttl` has passed. DynamoDB removes an expired row some time after its `ttl`, not at it, so every reader of a
 * row that expires treats a passed one as gone.
 */
export const isExpired = (row: { ttl?: unknown } | null | undefined, now = Date.now()): boolean =>
  typeof row?.ttl === 'number' && row.ttl <= Math.floor(now / 1000);
/** Whether an index key is a message's (which expires with the live window), rather than a binding's or a private thread's. */
export const isMessageIndexKey = (key: string): boolean => /^surface-(ref|group|wait)#/.test(key);
/**
 * How long a claim (a bind's, a first post's) that recorded nothing stands before another delivery may take it over: well past the
 * notification bridge's own timeout, so only a delivery that stopped mid-way leaves one this old.
 */
export const SURFACE_CLAIM_STALE_MS = 2 * 60_000;

/**
 * A MESSAGE'S MARK (`surface-mark#<conversation>#<message>`), written by the mirror for every removal and edit it is told of, whether or
 * not a copy was said yet: `removed`, the latest `editedAt`, and the members (`targets`) a queued targeted retry is for. A targeted
 * retry, which carries its words, reads it before and after it says them, so redacted words never reach a surface. Its grant names these.
 */
export const SURFACE_MARK_ATTRIBUTES = ['channelArn', 'removed', 'editedAt', 'targets', 'ttl'] as const;
export const markKey = (channelArn: string, messageId: string): string => `surface-mark#${channelArn.split('/').pop()}#${messageId}`;
/**
 * THE FIELDS A MESSAGE'S INDEX ROW IS WRITTEN BY, ONE AT A TIME (`refs.set`, `refs.edited`): its key, its ids, its pin, an edit's instant and
 * its expiry, a part's group and number, the instant of the claim a first post takes (`refs.claim`), which the row naming its copy removes,
 * and the holder token a bound channel's bookmarks row is claimed by (`claimedBy`, `bookmarkRow.claim`). The mirror's grant names these and
 * no other (`dynamodb:Attributes`), the key included, as every attribute list must.
 */
export const SURFACE_INDEX_ROW_ATTRIBUTES = ['channelArn', 'messageRef', 'channel', 'thread', 'copies', 'app', 'by', 'spill', 'group', 'part', 'pinned', 'bookmarks', 'editedAt', 'ttl', 'claimedAt', 'claimedBy'] as const;
export const refKey = (b: Pick<SurfaceBinding, 'connectorId'>, messageId: string): string => `surface-ref#${b.connectorId}#${messageId}`;
/**
 * A BOUND CHANNEL'S BOOKMARKS ROW: its connector and its channel, in the message index's own key family (`surface-ref#`), which no
 * conversation message's id reaches (an Amazon Chime SDK message id holds no `#`).
 */
export const bookmarksKey = (b: Pick<SurfaceBinding, 'connectorId' | 'channelId'>): string => `surface-ref#${b.connectorId}#bookmarks#${b.channelId}`;
/** A response group's key: its connector, its conversation and its id, so a group named in another conversation is another group. */
export const groupKey = (b: Pick<SurfaceBinding, 'connectorId'>, responseGroup: string, channelArn = ''): string =>
  `surface-group#${b.connectorId}#${channelArn.split('/').pop()}#${responseGroup}`;
export const waitKey = (b: Pick<SurfaceBinding, 'connectorId'>, parentMessageId: string): string => `surface-wait#${b.connectorId}#${parentMessageId}`;
/**
 * A RESPONSE'S PARTS CLAIM, by the message that holds its part 1, in the message index's own key family: one delivery at a time says a
 * part, or an edit of one, in that response's copies, so two never read a copy and write it over each other.
 */
export const partsKey = (b: Pick<SurfaceBinding, 'connectorId'>, partOneId: string): string => `surface-ref#${b.connectorId}#parts#${partOneId}`;
export const dmKey = (b: Pick<SurfaceBinding, 'connectorId'>, channelArn: string, user: string, app = ''): string =>
  `surface-dm#${b.connectorId}#${channelArn.split('/').pop()}#${user}${app ? `#${app}` : ''}`;

/** A binding not made yet, as a retry names it: its connector, and in place of a channel this mark, which no surface channel id is. */
export const PENDING_BINDING = '_bind';
/** A binding as an outcome and a retry name it: `<connector id>/<channel id>`, or `<connector id>/_bind` before its channel is known. */
export const bindingLabel = (b: Pick<SurfaceBinding, 'connectorId' | 'channelId'>): string => `${b.connectorId}/${b.channelId || PENDING_BINDING}`;
/**
 * Whether a retry that names `only` is for this binding: by its own label, or as its connector's binding that was not made yet when
 * the message was limited (nothing was said at any of that connector's channels then).
 */
export const retryNames = (only: readonly string[], b: Pick<SurfaceBinding, 'connectorId' | 'channelId'>): boolean =>
  only.includes(bindingLabel(b)) || only.includes(`${b.connectorId}/${PENDING_BINDING}`);

/** The longest a created channel's name is (Slack's channel name limit), and the longest its words from the conversation's subject are. */
export const CREATED_CHANNEL_NAME_MAX = 80;
const CREATED_CHANNEL_WORDS_MAX = 40;

/**
 * A CONVERSATION'S SUBJECT AS A CHANNEL NAME'S WORDS: Latin letters without their marks and digits, lowercased, every other run of
 * characters one hyphen, cut to `max` and never ending on a hyphen. Empty where nothing of that alphabet is left, so no character the
 * subject holds beyond it reaches a surface.
 */
export function channelNameWords(name: string | undefined, max = CREATED_CHANNEL_WORDS_MAX): string {
  const words = String(name ?? '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return words.slice(0, Math.max(0, max)).replace(/-+$/, '');
}

/**
 * THE CONVERSATION'S OWN ID, AS A CHANNEL NAME CARRIES IT: the twelve hex characters every conversation id the platform mints ends in (its
 * random part, `conv-<type>-<ms>-<12 hex>`), so the channel's name holds a literal piece of the conversation's id and a search for the id
 * finds the channel. An id that does not end in them (none the platform mints) is carried as the first twelve hex characters of its
 * SHA-256, which is a valid channel name all the same.
 */
export function conversationIdSuffix(conversationId: string): string {
  const own = /-([0-9a-f]{12})$/.exec(conversationId)?.[1];
  return own ?? createHash('sha256').update(conversationId).digest('hex').slice(0, 12);
}

/**
 * A CREATED CHANNEL'S NAME: the binding's declared prefix, the conversation's subject in a channel name's words (`channelNameWords`),
 * and the conversation's own id suffix (`conversationIdSuffix`). The id keeps every conversation's name its own (two incidents with one
 * title share no name) and names the conversation it is for; the words say what it is for. It is a valid channel name on any surface the layer serves:
 * lowercase letters, digits and hyphens, within {@link CREATED_CHANNEL_NAME_MAX} characters. A conversation whose subject leaves no
 * words is named by its prefix and id alone.
 *
 * THE WORDS ARE ONLY WHAT THE PLATFORM SET AT CREATION (`createdChannelSubject`): the deployment's watched alarm or the confirmed vendor
 * record's name, never the conversation's name as a member renamed it and never text a person wrote. The name is fixed when the channel
 * is created; a later rename of the conversation leaves it as it is.
 */
export const createdChannelName = (prefix: string, channelArn: string, subject?: string): string => {
  const id = conversationIdSuffix(String(channelArn.split('/').pop() ?? ''));
  const words = channelNameWords(subject, Math.min(CREATED_CHANNEL_WORDS_MAX, CREATED_CHANNEL_NAME_MAX - prefix.length - id.length - 2));
  return words ? `${prefix}-${words}-${id}` : `${prefix}-${id}`;
};

/**
 * THE MEMBERSHIP RULE, both directions (fails closed): every member of the surface channel but the connector's own apps is a linked
 * member of the conversation admitted at its classification now (`admits`), or nothing is mirrored and each such member is removed;
 * each admitted linked member of the conversation not in the channel is invited. The connector's own apps (each declared app's own user, read from the surface by `whoami`, never from
 * input) are expected members: never removed, and each one missing is invited, so an assistant's app can post where its messages
 * are said. A member list the surface cannot give is a refusal. An invite the surface rate-limits is retried with the message
 * (the retry finds the message said and reconciles again).
 */
export async function reconcileMembers(binding: SurfaceBinding & SurfaceSelf, members: string[], deps: MirrorDeps, channelArn?: string): Promise<{ ok: boolean; removed: number; invited: number }> {
  // A DIRECT CONVERSATION is one person's with the app: said to only while its user is still that person's linked account and the
  // person still a member. Otherwise nothing is said there, and the binding ends.
  if (/^D[A-Z0-9]{2,31}$/.test(binding.channelId)) return reconcileDirect(binding, members, deps, channelArn);
  const listed = await deps.call(binding, { op: 'members', channel: binding.channelId });
  if (!listed.ok || !Array.isArray(listed.members)) return { ok: false, removed: 0, invited: 0 };
  const inConversation = new Set(members);
  // A MEMBER IS ADMITTED BY THE RULE THE VEND APPLIES TO A JOINER: their account active and their clearance reaching the binding's
  // classification now, so a person de-cleared or disabled while still a member is neither kept nor invited back.
  const admitted = new Map<string, 'admitted' | 'refused' | 'undetermined'>();
  const admits = async (person: string) => {
    // NO RULE TO READ IS NO ADMISSION: a mirror wired without one keeps nobody, invites nobody and says nothing on this message.
    if (!deps.admits) return 'undetermined' as const;
    if (!admitted.has(person)) admitted.set(person, await deps.admits(binding, person));
    return admitted.get(person)!;
  };
  let removed = 0;
  let outsiders = 0;
  let unread = 0;
  const present = new Set<string>();
  for (const user of listed.members) {
    if (binding.selfUserIds.includes(user)) continue;
    present.add(user);
    // A LINK THAT CANNOT BE READ NAMES NOBODY: the member is one the platform cannot name, as an unlinked one is.
    const person = await deps.personOf(binding, user).then((p) => p, () => null);
    if (person && inConversation.has(person)) {
      const state = await admits(person);
      if (state === 'admitted') continue;
      // NOT READ: kept for now, and nothing is mirrored on this message.
      if (state === 'undetermined') { unread++; continue; }
    }
    outsiders++;
    const out = await deps.call(binding, { op: 'remove', channel: binding.channelId, user });
    if (out.ok) removed++;
    // A MEMBER THE PLATFORM CANNOT NAME (no linked account here, or one whose link cannot be read) is a security event: logged and told
    // to the operators with what was done. A removal the surface refused is told too, never skipped; one it rate-limited is asked
    // again with the message's retry, and one that finds the member gone already removed nothing to tell.
    const refused = !out.ok && rateLimitOf(out) === undefined && out.error !== SURFACE_NOT_IN_CHANNEL;
    if (!person && (out.ok || refused)) await deps.unidentified?.(binding, channelArn ?? '', { user, action: out.ok ? 'removed' : 'removal-refused' });
    else if (refused) await deps.unidentified?.(binding, channelArn ?? '', { user, action: 'removal-refused' });
  }
  let invited = 0;
  // THE CONNECTOR'S OWN APPS, each invited where it is missing (a private channel refuses a post by an app that is not in it).
  const listedNow = new Set(listed.members);
  for (const self of binding.selfUserIds) {
    if (listedNow.has(self)) continue;
    const out = await deps.call(binding, { op: 'invite', channel: binding.channelId, user: self });
    if (out.ok) invited++;
  }
  for (const person of members) {
    const user = await deps.accountOf(binding, person);
    if (!user || present.has(user)) continue;
    // ONLY AN ADMITTED MEMBER IS INVITED: one refused or not read stays out, and the next message asks again.
    if ((await admits(person)) !== 'admitted') continue;
    const out = await deps.call(binding, { op: 'invite', channel: binding.channelId, user });
    if (out.ok) invited++;
  }
  // A CHANNEL THAT HELD AN OUTSIDER, OR A MEMBER IN IT WHOSE ADMISSION COULD NOT BE READ, IS NOT MIRRORED TO ON THIS MESSAGE, even once
  // the removal was asked: the next message is.
  return { ok: outsiders === 0 && unread === 0, removed, invited };
}

/**
 * A DIRECT CONVERSATION HOLDS while its user is its person's linked account and the person a member; otherwise it ends, and holds
 * again once both are true again (a relink of the same account). Only a definite answer ends it: a read that fails refuses this
 * message and ends nothing. A binding written before its user was recorded takes the user its creator's tags name, where that is
 * still the linked account of the person they name, rather than ending. A person still linked and no longer a member is told, in the
 * direct conversation itself, that it no longer mirrors, and the binding ends once that is said: a notice the surface rate-limits
 * ends nothing, and is said with the message's retry.
 */
async function reconcileDirect(binding: SurfaceBinding & SurfaceSelf, members: string[], deps: MirrorDeps, channelArn?: string): Promise<{ ok: boolean; removed: number; invited: number }> {
  const no = { ok: false, removed: 0, invited: 0 };
  let b = binding;
  try {
    if (!b.user) {
      // THE USER THE CREATOR'S TAGS NAME, still the linked account of the person they name, recorded on the watch.
      const declared = channelArn && deps.declaredBindings ? await deps.declaredBindings(channelArn) : [];
      const d = declared.find((x) => x.direct && x.connectorId === b.connectorId && x.teamId === b.teamId && x.channelId === b.channelId);
      if (!d?.direct || !channelArn || !deps.writeBinding || (await deps.accountOf(b, d.direct.person)) !== d.direct.user) return no;
      b = { ...b, user: d.direct.user, ended: false };
      if (!(await deps.writeBinding(b, channelArn))) return no;
    }
    const person = await deps.personOf(b, b.user!);
    // A MEMBER WHOSE ADMISSION CANNOT BE READ IS NOT SAID TO on this message; one no longer admitted is not a member here.
    const state = person && members.includes(person) ? (deps.admits ? await deps.admits(b, person) : 'undetermined') : 'refused';
    if (state === 'undetermined') return no;
    if (person && members.includes(person) && state === 'admitted') {
      // HOLDS AGAIN: the watch is written anew, without its mark, while it still names this conversation.
      if (b.ended && (!channelArn || !deps.writeBinding || !(await deps.writeBinding({ ...b, ended: false }, channelArn)))) return no;
      return { ok: true, removed: 0, invited: 0 };
    }
    if (!b.ended && channelArn) {
      if (person && deps.lineOf) {
        const text = deps.lineOf('directEnded');
        const told = text ? await deps.call(b, { op: 'post', channel: b.channelId, text }).catch(() => undefined) : undefined;
        if (rateLimitOf(told) !== undefined) return no;
      }
      await deps.unbind?.(b, channelArn);
    }
    return no;
  } catch {
    // UNREAD IS NOT UNLINKED: this message is refused, and the binding stands as it was.
    return no;
  }
}

/**
 * BIND A CONVERSATION THE CONNECTORS DECLARE (PLAN Phase 4b step 4), once: claimed per connector and conversation so two deliveries
 * never create two channels; an existing channel is taken as declared, a new private one is created and named from its declared
 * prefix, the subject the platform set at its creation and its id (`createdChannelName`), and recorded on the claim before anything else is written; the app's own user is learned from
 * the surface; then the channel's watch and the conversation's `surfaces` are written. A channel already bound to another conversation
 * binds nothing.
 *
 * NO BINDING IS STRANDED: a claim whose delivery created no channel (refused, rate-limited, or stopped) is given back; a delivery that
 * finds the claim held binds the channel its holder recorded (each write is idempotent), and where none is recorded yet, its message
 * is retried once the holder is done (`pending`). A channel the surface refuses to create is counted (`SURFACE_BIND_REFUSED`).
 */
export async function bindConversation(channelArn: string, adapters: Readonly<Record<string, SurfaceAdapter>>, deps: MirrorDeps): Promise<{ bound: Array<SurfaceBinding & SurfaceSelf>; pending: string[] }> {
  const bound: Array<SurfaceBinding & SurfaceSelf> = [];
  const pending: string[] = [];
  if (!deps.declaredBindings || !deps.claimBinding || !deps.writeBinding) return { bound, pending };
  for (const d of await deps.declaredBindings(channelArn)) {
    const adapter = adapters[d.vendor];
    if (!adapter) continue;
    const before: SurfaceBinding = { connectorId: d.connectorId, vendor: d.vendor, teamId: d.teamId, channelId: d.channelId ?? '' };
    // A 1:1 IS BOUND ONLY TO THE ACCOUNT ITS PERSON LINKED, which is the user its tags name.
    if (d.direct && (await deps.accountOf(before, d.direct.person).catch(() => null)) !== d.direct.user) continue;
    let claimed = false;
    let recorded = false;
    let created: string | undefined;
    try {
      claimed = await deps.claimBinding(d, channelArn);
      // THE PLATFORM'S APP creates and binds: no assistant authored the binding.
      const platform = await deps.appFor?.(before, '');
      const as = platform ? { app: platform } : {};
      let channelId = d.channelId;
      let self: string | undefined;
      if (!claimed) {
        // ANOTHER DELIVERY HOLDS THE CLAIM: the channel it recorded is bound here too, or this message waits for it.
        channelId ??= (await deps.claimedChannel?.(d, channelArn)) ?? undefined;
        if (!channelId) {
          deps.later?.(before, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
          pending.push(bindingLabel(before));
          continue;
        }
      } else if (!channelId && d.create) {
        // NAMED FOR THE SUBJECT THE PLATFORM SET AT CREATION, never a rename; a subject that cannot be read leaves the prefix and id.
        const named = await deps.createdChannelSubject?.(channelArn).catch(() => undefined);
        const made = await deps.call(before, { op: 'create-channel', name: createdChannelName(d.create.prefix, channelArn, named), ...as });
        if (!made.ok || !made.channel) {
          await deps.releaseClaim?.(d, channelArn);
          // RATE-LIMITED: the message is retried for this connector's binding (the call's own limit asked for it). REFUSED: counted.
          if (rateLimitOf(made) !== undefined) pending.push(bindingLabel(before));
          else console.log(JSON.stringify({ _auditEvent: SURFACE_BIND_REFUSED, binding: bindingLabel(before), reason: made.ok ? 'no-channel' : made.error }));
          continue;
        }
        channelId = made.channel;
        self = made.self;
        created = channelId;
        recorded = await recordCreated(d, channelArn, channelId, deps);
      }
      if (!channelId) continue;
      if (!self) {
        const who = await deps.call({ ...before, channelId }, { op: 'whoami', ...as });
        self = who.ok ? who.self : undefined;
      }
      const b = { ...before, channelId, selfUserIds: self ? [self] : [], ...(d.direct ? { user: d.direct.user } : {}) };
      if (await deps.writeBinding(b, channelArn)) bound.push(b);
    } catch (err) {
      // A BIND THAT STOPPED MID-WAY is retried: its claim is given back where it created no channel, and kept (naming that channel,
      // which the retry binds) where it did. A channel created and not yet recorded is recorded once more, so the retry binds it
      // rather than creating a second one.
      console.warn('[surface-mirror] a binding could not be made now; it is retried', { binding: bindingLabel(before), err: (err as Error)?.name });
      if (claimed && !created && !d.channelId) await deps.releaseClaim?.(d, channelArn).catch(() => undefined);
      if (created && !recorded) await recordCreated(d, channelArn, created, deps);
      deps.later?.(before, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
      pending.push(bindingLabel(before));
    }
  }
  return { bound, pending };
}

/**
 * A CREATED CHANNEL IS RECORDED ON ITS BIND CLAIM, tried twice, and answers whether it was. One that cannot be recorded is logged with the channel's
 * id, and its claim is kept, so no delivery creates a second channel while it stands and the binding written next names this one.
 */
async function recordCreated(d: DeclaredBinding, channelArn: string, channelId: string, deps: MirrorDeps): Promise<boolean> {
  if (!deps.recordClaimedChannel) return false;
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await deps.recordClaimedChannel(d, channelArn, channelId);
      return true;
    } catch (err) {
      last = err;
    }
  }
  console.warn(JSON.stringify({ _auditEvent: 'surface_bind_channel_unrecorded', binding: `${d.connectorId}/${channelId}`, err: (last as Error)?.name || 'error' }));
  return false;
}

/**
 * Mirror one stored conversation event onto each of the conversation's surface channels. Never throws. A retry of a message the surface
 * rate-limited names the bindings it is for (only, each `bindingLabel`), and the others, already said, are left alone.
 */
export async function mirrorMessage(m: MirroredMessage, adapters: Readonly<Record<string, SurfaceAdapter>>, deps: MirrorDeps, opts: { only?: readonly string[] } = {}): Promise<MirrorOutcome[]> {
  const out: MirrorOutcome[] = [];
  let bindings: Array<SurfaceBinding & SurfaceSelf> = [];
  let fresh = false;
  try {
    bindings = await deps.bindingsOf(m.channelArn);
    // A DECLARED CONVERSATION IS BOUND ON ITS FIRST STORED MESSAGE.
    if (!bindings.length && m.event === 'CREATE_CHANNEL_MESSAGE') {
      const made = await bindConversation(m.channelArn, adapters, deps);
      for (const label of made.pending) if (!opts.only || opts.only.includes(label)) out.push({ binding: label, mirrored: 'refused', reason: 'binding-pending' });
      fresh = made.bound.length > 0;
      // READ BACK AS ANY BINDING IS READ: each agreeing with its watch, with every one of the connector's apps' own users.
      if (fresh) bindings = await deps.bindingsOf(m.channelArn);
    }
  } catch {
    // UNREAD BINDINGS ARE A REFUSAL, so a delete that was not queued is counted.
    return [{ binding: '*', mirrored: 'refused', reason: 'bindings-unread' }];
  }
  for (const b of bindings) {
    if (opts.only && !retryNames(opts.only, b)) continue;
    const adapter = adapters[b.vendor];
    if (!adapter) {
      out.push({ binding: bindingLabel(b), mirrored: 'refused', reason: 'no-adapter' });
      continue;
    }
    try {
      if (fresh) out.push({ binding: bindingLabel(b), mirrored: 'bound' });
      out.push(await mirrorOne(m, b, adapter, deps));
    } catch (err) {
      out.push({ binding: bindingLabel(b), mirrored: 'refused', reason: (err as Error)?.name || 'error' });
    }
  }
  return out;
}

/**
 * A COPY JUST SAID IS INDEXED, OR TAKEN BACK AT ONCE: a later edit, delete or redaction finds a surface copy only through its index
 * row, so a copy whose row could not be written is deleted (durably, where the mirror has the durable path) and never left standing.
 * A withdrawal that cannot be made either is counted (`SURFACE_DELETE_NOT_QUEUED`), as a delete not queued is: the copy may stand.
 */
async function indexOrWithdraw(
  key: string, value: SurfaceRef, place: { channel: string; messageRef: string; thread?: string; app?: string }, b: SurfaceBinding, deps: MirrorDeps,
): Promise<boolean> {
  try {
    await deps.refs.set(key, value);
    return true;
  } catch (err) {
    const del = { op: 'delete' as const, ...place };
    let withdrawn = false;
    try {
      if (deps.durable) { await deps.durable(b, del); withdrawn = true; } else withdrawn = (await deps.call(b, del)).ok;
    } catch {
      withdrawn = false;
    }
    console.log(JSON.stringify({ _auditEvent: withdrawn ? 'surface_copy_withdrawn' : SURFACE_DELETE_NOT_QUEUED, binding: bindingLabel(b), err: (err as Error)?.name || 'error' }));
    return false;
  }
}

/** Whether a message is a continuation of an assistant's response in parts (a person's Metadata can name any group, so never theirs). */
const isContinuation = (m: MirroredMessage): boolean => !!(m.responseGroup && m.parentMessageId && (m.part ?? 0) > 1 && m.senderArn.includes('/bot/'));

async function mirrorOne(m: MirroredMessage, b: SurfaceBinding & SurfaceSelf, adapter: SurfaceAdapter, deps: MirrorDeps): Promise<MirrorOutcome> {
  const done = (mirrored: SurfaceOp | 'nothing' | 'reconciled', reason?: string): MirrorOutcome => ({ binding: bindingLabel(b), mirrored, ...(reason ? { reason } : {}) });
  const refused = (reason: string): MirrorOutcome => ({ binding: bindingLabel(b), mirrored: 'refused', reason });

  // A MEMBER ADDED OR REMOVED in the conversation is invited to or removed from the channel at once.
  if (m.event === 'CREATE_CHANNEL_MEMBERSHIP' || m.event === 'DELETE_CHANNEL_MEMBERSHIP') {
    if (!b.selfUserIds.length) return refused('no-app-user');
    const r = await reconcileMembers(b, await deps.conversationMembers(m.channelArn), deps, m.channelArn);
    return done('reconciled', r.ok ? undefined : 'surface-member-not-in-conversation');
  }
  // A BINDING WHOSE APP USER COULD NOT BE READ says nothing: only a delete or a redaction, which needs none, lands.
  const narrows = m.event === 'DELETE_CHANNEL_MESSAGE' || m.event === 'REDACT_CHANNEL_MESSAGE';
  // AN ENDED DIRECT BINDING takes a delete or a redaction of what was said there, and an edit says nothing there; a new message holds
  // it again only where its account and its person do (`reconcileDirect`).
  if (b.ended && m.event === 'UPDATE_CHANNEL_MESSAGE') return refused('binding-ended');
  if (!b.selfUserIds.length && !narrows) return refused('no-app-user');
  const text = stripForSurface(m.text);

  // EDITS, DELETES AND REDACTIONS FOLLOW the surface message the index names, and only it, in its own channel.
  if (m.event !== 'CREATE_CHANNEL_MESSAGE') {
    const ref = await deps.refs.get(refKey(b, m.messageId));
    // AN EDIT OF A TARGETED MESSAGE THAT REACHED NO MEMBER YET (its post was rate-limited, and its queued words are now stale) is said
    // to its members as the message now stands, as a new targeted message is.
    if (!ref?.messageRef && m.event === 'UPDATE_CHANNEL_MESSAGE' && m.targets.length) return editTargeted(m, b, adapter, deps, done, undefined);
    if (!ref?.messageRef) return done('nothing', 'not-mirrored');
    // A CHANGE THAT CAME FROM THE SURFACE happened there first: nothing is said back. A removal here of a person's own surface
    // message cannot reach its original, which the app cannot delete, so the operators are told it stands.
    if (ref.fromSurface) {
      if (m.event !== 'UPDATE_CHANNEL_MESSAGE' && !ref.removedOnSurface) await deps.originalRemains?.(b, m.channelArn, ref).catch(() => undefined);
      return done('nothing', 'came-from-surface');
    }
    // EACH PLACE THE MESSAGE STANDS: every member's private copy of a targeted message, or its one surface message.
    const places = placesOf(ref);
    const at = (p: SurfaceRef) => ({ channel: p.channel ?? b.channelId, messageRef: p.messageRef!, ...(p.thread ? { thread: p.thread } : {}), ...(ref.app ? { app: ref.app } : {}) });
    if (m.event === 'UPDATE_CHANNEL_MESSAGE') {
      if (!text) return done('nothing', 'empty');
      // AN EDIT OLDER THAN THE ONE THE SURFACE MESSAGE ALREADY TOOK says nothing: the newer words stand.
      if (m.editedAt && ref.editedAt && Date.parse(m.editedAt) < Date.parse(ref.editedAt)) return done('nothing', 'stale-edit');
      // AN EDIT IS SAID WHERE A NON-MEMBER COULD READ IT ONLY ONCE THE CHANNEL HOLDS MEMBERS ALONE, as a new message is.
      if (!ref.channel) {
        const reconciled = await reconcileMembers(b, await deps.conversationMembers(m.channelArn), deps, m.channelArn);
        if (!reconciled.ok) return refused('surface-member-not-in-conversation');
      }
      const card = cardOf(m, text, deps);
      // A PART OF A RESPONSE IN PARTS IN THE CHANNEL is said as its group is rendered, every part in its place, so an edit that lands
      // after later parts were said leaves them standing.
      if (!card && !ref.channel && ref.group) {
        const group = await deps.refs.get(groupKey(b, ref.group, m.channelArn));
        if (group?.messageRef && group.by === m.senderArn) {
          const rendered = await renderGroup(m.channelArn, ref.group, group, b, adapter, deps, m);
          if (rendered !== true) return refused(rendered);
          if (m.editedAt) await deps.refs.edited(refKey(b, m.messageId), m.editedAt);
          return done('update');
        }
      }
      // AN ASSISTANT'S PRIVATE COPY IS SAID PART BY PART (`append`): an edit replaces its own part's words in each copy and leaves the
      // parts said after it standing, one delivery at a time per response (`partsKey`).
      const byParts = !card && !!ref.channel && m.senderArn.includes('/bot/');
      const part = ref.part ?? 1;
      const claim = byParts ? partsKey(b, part === 1 ? m.messageId : await partOneOf(b, ref, m, deps)) : undefined;
      if (claim && !(await deps.refs.claim(claim))) {
        deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
        return refused('being-mirrored');
      }
      let said = 0;
      let why: string | undefined;
      try {
        for (const p of places) {
          // AN EDIT IN A MEMBER'S PRIVATE THREAD is said only while that member is still a linked member of this conversation, each
          // copy held to its own member.
          if (p.channel) {
            const held = await privateThreadHolds(b, p, m.channelArn, deps);
            if (held !== true) { why ??= held; continue; }
          }
          const links = card || p.channel ? [] : await conversationLinksOf(m, text, b, adapter, deps);
          const mentions = card || p.channel ? [] : await memberMentionsOf(m, text, b, deps);
          const a = card
            ? await deps.call(b, { op: 'card', ...at(p), card })
            : byParts
              ? await deps.call(b, { op: 'append', ...at(p), ...(p.spill ? { spill: p.spill } : {}), part, text: capped(text, adapter), ...(part === 1 ? authored(m) : {}), ...markdownOf(m) })
              : await deps.call(b, { op: 'update', ...at(p), text: capped(text, adapter), ...authored(m), ...markdownOf(m), ...(links.length ? { links } : {}), ...(mentions.length ? { mentions } : {}), ...(p.channel ? {} : joinOf(m, deps)) });
          if (a.ok) said++;
          else why ??= a.error;
        }
      } finally {
        if (claim) await deps.refs.release(claim).catch(() => undefined);
      }
      if (said && !card && !ref.channel) {
        await pinStatus(m, b, ref, deps);
        await bookmarkStatus(m, b, ref, deps);
      }
      // THE INSTANT IT TOOK IS RECORDED on its index row, ids and a time alone, and only forward: a newer edit that landed meanwhile
      // keeps its instant, so a later stale edit is measured against it.
      if (said && m.editedAt) await deps.refs.edited(refKey(b, m.messageId), m.editedAt);
      // A TARGETED MESSAGE'S MEMBERS WHO HAVE NO COPY YET (theirs was rate-limited) get the edited words as their copy.
      if (m.targets.length && ref.channel) {
        const rest = await editTargeted(m, b, adapter, deps, done, ref);
        if (!said) return rest;
      }
      return said ? done(card ? 'card' : 'update') : refused(why ?? 'refused');
    }
    // A DELETE OR A REDACTION REDUCES WHAT IS EXPOSED: it is made durable, and lands whatever else is paused, in every copy and every
    // copy's continuation (the threaded message that holds a long message's words past the surface's limit).
    let why: string | undefined;
    for (const p of places) {
      for (const messageRef of [p.messageRef!, ...(p.spill ? [p.spill] : [])]) {
        const del = { op: 'delete' as const, ...at(p), messageRef };
        if (deps.durable) { await deps.durable(b, del); continue; }
        const a = await deps.call(b, del);
        if (!a.ok) why ??= a.error;
      }
    }
    return why ? refused(why) : done('delete');
  }

  if (!text) return done('nothing', 'empty');
  // THE APP IT IS SAID AS: the assistant's own, else the platform's.
  const app = m.senderArn ? await deps.appFor?.(b, m.senderArn) : undefined;
  const as = app ? { app } : {};
  // ONCE: a stream record delivered again, or a message a person vend posted (whose own index it wrote), is not posted again. A
  // TARGETED message already in some members' private threads goes on to the members it has not reached (a retry after a rate limit),
  // each copy once.
  const key = refKey(b, m.messageId);
  const before = await deps.refs.get(key);
  if (before?.messageRef && (!m.targets.length || before.fromSurface || !before.channel)) {
    if (m.targets.length || before.fromSurface || before.channel) return done('nothing', 'already-mirrored');
    return followUp(m, b, before, adapter, deps, done, refused);
  }
  if (await deps.cameFromSurface(m, b)) return done('nothing', 'came-from-surface');
  // ONE DELIVERY POSTS IT: the index row is claimed before the first post, so a delivery beside it (the stream's retry beside the
  // mirror's own) never posts a second copy that no row names. One that finds the claim held is retried once the holder is done.
  const first = !before?.messageRef;
  if (first && !(await deps.refs.claim(key))) {
    deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    return refused('being-mirrored');
  }
  let outcome: MirrorOutcome;
  try {
    outcome = await mirrorNew(m, text, b, adapter, deps, done, refused, as, before ?? undefined);
  } catch (err) {
    // A READ OR A WRITE THAT FAILED UNDER THE CLAIM (a throttle) gives back a claim nothing was indexed under, and the message is
    // retried at this binding, so it is said once the store answers.
    if (first) await deps.refs.release(key).catch(() => undefined);
    deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    return refused((err as Error)?.name || 'error');
  }
  // A CLAIM NOTHING WAS INDEXED UNDER is given back (the row is kept where a copy was indexed), so a retry posts the message.
  if (first && (outcome.mirrored === 'refused' || outcome.mirrored === 'nothing')) await deps.refs.release(key).catch(() => undefined);
  return outcome;
}

/** A targeted message's edited words, said as a copy to each addressed linked member who has none (`mirrorTargeted`), each copy once. */
async function editTargeted(
  m: MirroredMessage, b: SurfaceBinding & SurfaceSelf, adapter: SurfaceAdapter, deps: MirrorDeps,
  done: (mirrored: SurfaceOp | 'nothing', reason?: string) => MirrorOutcome, before?: SurfaceRef,
): Promise<MirrorOutcome> {
  const text = stripForSurface(m.text);
  if (!text) return done('nothing', 'empty');
  const app = before?.app ?? (m.senderArn ? await deps.appFor?.(b, m.senderArn) : undefined);
  return mirrorTargeted(m, text, await deps.conversationMembers(m.channelArn), b, adapter, deps, done, app, before);
}

/** A new message, said once the binding's members are the conversation's linked members alone. */
async function mirrorNew(
  m: MirroredMessage, text: string, b: SurfaceBinding & SurfaceSelf, adapter: SurfaceAdapter, deps: MirrorDeps,
  done: (mirrored: SurfaceOp | 'nothing', reason?: string) => MirrorOutcome, refused: (reason: string) => MirrorOutcome,
  as: { app?: string }, before?: SurfaceRef,
): Promise<MirrorOutcome> {
  // MEMBERSHIP, LIVE, BOTH DIRECTIONS, before anything is said where a non-member could read it.
  const members = await deps.conversationMembers(m.channelArn);

  // A CONTINUATION OF A TARGETED RESPONSE carries its part 1's Target: once part 1 is in its members' private threads, the part
  // continues each copy there (each held to its own member) rather than starting new messages.
  if (m.targets.length && isContinuation(m)) {
    const parent = await deps.refs.get(refKey(b, m.parentMessageId!));
    if (parent?.messageRef && parent.channel) return mirrorPart(m, b, adapter, deps, done, refused);
  }
  if (m.targets.length) return mirrorTargeted(m, text, members, b, adapter, deps, done, as.app, before);

  const reconciled = await reconcileMembers(b, members, deps, m.channelArn);
  if (!reconciled.ok) return refused('surface-member-not-in-conversation');

  // A CONTINUATION OF A RESPONSE IN PARTS edits the one surface message part 1 became, or waits for it.
  if (isContinuation(m)) return mirrorPart(m, b, adapter, deps, done, refused);

  const card = cardOf(m, text, deps);
  const links = card ? [] : await conversationLinksOf(m, text, b, adapter, deps);
  const mentions = card ? [] : await memberMentionsOf(m, text, b, deps, members);
  const a = card
    ? await deps.call(b, { op: 'card', channel: b.channelId, card, ...as })
    : await deps.call(b, { op: 'post', channel: b.channelId, text: capped(text, adapter), ...authored(m), ...markdownOf(m), ...as, ...(links.length ? { links } : {}), ...(mentions.length ? { mentions } : {}), ...joinOf(m, deps) });
  if (!a.ok || !a.messageRef) return refused(a.ok ? 'no-message-ref' : a.error);
  // AN ASSISTANT'S MESSAGE RECORDS ITS SENDER, so only its own continuations edit it; a person's records nobody.
  const posted: SurfaceRef = { messageRef: a.messageRef, ...as, ...(m.senderArn.includes('/bot/') ? { by: m.senderArn } : {}) };
  if (!(await indexOrWithdraw(refKey(b, m.messageId), posted, { channel: b.channelId, messageRef: a.messageRef, ...as }, b, deps))) return refused('index-unwritten');
  if (!card) {
    await pinStatus(m, b, posted, deps);
    await bookmarkStatus(m, b, posted, deps);
  }
  await renderWaiting(m, b, posted, adapter, deps);
  if (!card) await ringMembers(m, members, b, deps, as);
  return done(card ? 'card' : 'post');
}

/** A call's join button for a message that starts one (`MirroredMessage.join`), labelled from the mirror's template; none without a label. */
function joinOf(m: MirroredMessage, deps: Pick<MirrorDeps, 'lineOf'>): { join?: SurfaceJoin } {
  const label = m.join && m.senderArn.includes('/bot/') ? (deps.lineOf?.('join') ?? '').trim() : '';
  return m.join && label ? { join: { label, url: m.join.url } } : {};
}

/**
 * A CALL'S RING ON A SURFACE THAT CANNOT PLACE A CALL: once the message that starts it is posted in the channel, each human member of the
 * conversation now (`conversationMembers`, people alone), admitted at the classification and with a linked account on this connector,
 * gets a private message from the app with the call's join button, which the surface notifies them of. Nobody else gets anything: an
 * assistant has no account to ring and is never one of the people read. Said once, on the message's first post; best effort, so a ring
 * the surface limits is not retried and the channel's card still stands.
 *
 * EVERY MEMBER'S RING IS SENT AT ONCE, `RING_CONCURRENCY` at a time (`mapBounded`), so a large room's ring does not hold the mirror for a round
 * trip per member; each member's admission, account read and message is its own, and one that fails rings nobody else less.
 */
async function ringMembers(m: MirroredMessage, members: readonly string[], b: SurfaceBinding & SurfaceSelf, deps: MirrorDeps, as: { app?: string }): Promise<void> {
  const join = joinOf(m, deps).join;
  const text = m.join?.ring ? (deps.lineOf?.('ring') ?? '').trim() : '';
  if (!join || !text) return;
  await mapBounded(members.filter((person) => person.includes('/user/')), RING_CONCURRENCY, async (person) => {
    try {
      if (!deps.admits || (await deps.admits(b, person).catch(() => 'undetermined' as const)) !== 'admitted') return;
      const user = await deps.accountOf(b, person).catch(() => null);
      if (!user || b.selfUserIds.includes(user)) return;
      await deps.call(b, { op: 'private-thread', user, text, channelRef: b.channelId, join, ...as }, { bestEffort: true });
    } catch {
      // ONE MEMBER'S RING THAT FAILS is that member's alone; the rest are still sent theirs.
    }
  });
}
/** The most members a call's ring reaches at once. */
export const RING_CONCURRENCY = 4;

/**
 * A TOP-LEVEL MESSAGE SAID ALREADY (delivered again, or retried because a call after its post was rate-limited): what follows its post
 * is done again, each step as it would have been: its channel's members reconciled (an invite the surface limited), its continuation
 * rendered (an update or a continuation message the surface limited), its status pinned and its channel's bookmarks said, and the parts waiting for it applied. Each
 * step is idempotent, so nothing is said twice.
 */
async function followUp(
  m: MirroredMessage, b: SurfaceBinding & SurfaceSelf, before: SurfaceRef, adapter: SurfaceAdapter, deps: MirrorDeps,
  done: (mirrored: SurfaceOp | 'nothing', reason?: string) => MirrorOutcome, refused: (reason: string) => MirrorOutcome,
): Promise<MirrorOutcome> {
  const reconciled = await reconcileMembers(b, await deps.conversationMembers(m.channelArn), deps, m.channelArn);
  if (!reconciled.ok) return refused('surface-member-not-in-conversation');
  if (isContinuation(m)) {
    const rendered = await mirrorPart(m, b, adapter, deps, done, refused);
    return rendered.mirrored === 'refused' ? rendered : done('nothing', 'already-mirrored');
  }
  await pinStatus(m, b, before, deps);
  await bookmarkStatus(m, b, before, deps);
  await renderWaiting(m, b, before, adapter, deps);
  return done('nothing', 'already-mirrored');
}

/** The parts that arrived before this message and wait for it as their part 1, applied once it is said, when they are its own sender's. */
async function renderWaiting(m: MirroredMessage, b: SurfaceBinding, said: SurfaceRef, adapter: SurfaceAdapter, deps: MirrorDeps): Promise<void> {
  const waiting = await deps.refs.get(waitKey(b, m.messageId));
  if (!waiting?.group || waiting.by !== m.senderArn || !said.messageRef) return;
  const group = await deps.refs.get(groupKey(b, waiting.group, m.channelArn));
  await renderGroup(m.channelArn, waiting.group, {
    ...group, messageRef: said.messageRef, ...(said.app ? { app: said.app } : {}),
    parts: [{ id: m.messageId, part: 1 }, ...(group?.parts ?? []).filter((p) => p.part !== 1 && p.id !== m.messageId)],
  }, b, adapter, deps, m);
}

/**
 * A TARGETED MESSAGE (ADR-034; PLAN Phase 4b step 6, hybrid): each addressed member who is a member, admitted and linked gets it in their
 * private thread for this conversation, headed once with the conversation's channel, whose replies come back as targeted messages
 * to its sender. A card goes there too, with a short ephemeral pointer to it in the channel. Nobody else gets anything.
 */
async function mirrorTargeted(
  m: MirroredMessage, text: string, members: string[], b: SurfaceBinding & SurfaceSelf, adapter: SurfaceAdapter, deps: MirrorDeps,
  done: (mirrored: SurfaceOp | 'nothing', reason?: string) => MirrorOutcome, app?: string, before?: SurfaceRef,
): Promise<MirrorOutcome> {
  let sent = 0;
  const as = app ? { app } : {};
  const card = cardOf(m, text, deps);
  // THE COPIES ALREADY SAID (a retry of a message the surface rate-limited for some members): each member's own, never said twice.
  const copies: SurfaceCopy[] = before?.messageRef && before.channel && before.thread
    ? (before.copies?.length ? [...before.copies] : [{ messageRef: before.messageRef, channel: before.channel, thread: before.thread, ...(before.spill ? { spill: before.spill } : {}) }])
    : [];
  for (const person of m.targets) {
    if (!members.includes(person)) continue;
    // ONLY A MEMBER ADMITTED AT THE CLASSIFICATION NOW, as the channel's members are (`reconcileMembers`).
    if (!deps.admits || (await deps.admits(b, person)) !== 'admitted') continue;
    const user = await deps.accountOf(b, person);
    if (!user) continue;
    // EACH APP HAS ITS OWN PRIVATE CONVERSATION WITH A MEMBER, so a thread is per conversation, member and app.
    let thread = await deps.refs.get(dmKey(b, m.channelArn, user, app));
    if (!thread?.messageRef || !thread.channel) {
      const header = await deps.call(b, { op: 'private-thread', user, text: deps.lineOf?.('dmHeader') || text.slice(0, 200), channelRef: b.channelId, ...as });
      if (!header.ok || !header.messageRef || !header.channel) continue;
      thread = { messageRef: header.messageRef, channel: header.channel };
      await deps.refs.put(dmKey(b, m.channelArn, user, app), thread);
    }
    // A REPLY IN THE THREAD IS A TARGETED MESSAGE BACK TO THE ASSISTANT THAT LAST SPOKE IN IT through the thread's app, in this
    // conversation. A person's targeted message names no reply target: another member never redirects the reply.
    // EVERY TARGETED SEND WRITES THE THREAD'S WATCH naming its user, so the sender checks that account's link live before anything
    // but a delete is said there.
    if (copies.some((x) => x.channel === thread!.channel && x.thread === thread!.messageRef)) { sent++; continue; }
    await deps.bindThread?.(b, thread.channel!, thread.messageRef!, m.channelArn, user, m.senderArn.includes('/bot/') ? m.senderArn : undefined);
    const a = card
      ? await deps.call(b, { op: 'card', channel: thread.channel!, thread: thread.messageRef!, card, ...as })
      : await deps.call(b, { op: 'post', channel: thread.channel!, thread: thread.messageRef!, text: capped(text, adapter), ...authored(m), ...markdownOf(m), ...as });
    if (!a.ok || !a.messageRef) continue;
    sent++;
    // EVERY MEMBER'S COPY IS INDEXED, so a change reaches each of them, not only the last one sent.
    copies.push({ messageRef: a.messageRef, channel: thread.channel!, thread: thread.messageRef! });
    // AN ASSISTANT'S MESSAGE RECORDS ITS SENDER, so its own continuations edit each copy; a person's records nobody.
    const indexed = await indexOrWithdraw(
      refKey(b, m.messageId), { ...copies[0], ...as, ...(copies.length > 1 ? { copies: [...copies] } : {}), ...(m.senderArn.includes('/bot/') ? { by: m.senderArn } : {}) },
      { channel: thread.channel!, messageRef: a.messageRef, thread: thread.messageRef!, ...as }, b, deps,
    );
    if (!indexed) return { binding: bindingLabel(b), mirrored: 'refused', reason: 'index-unwritten' };
    if (card) {
      // THE POINTER: short-lived, in the channel, to the member alone, linking to the durable card. Best effort: a pointer the surface
      // limits is not retried, and the card it points to stands.
      const link = await deps.call(b, { op: 'permalink', channel: thread.channel!, messageRef: a.messageRef, thread: thread.messageRef, ...as }, { bestEffort: true });
      const pointer = deps.lineOf?.('pointer');
      if (pointer && adapter.ephemeral) {
        await deps.call(b, { op: 'ephemeral', channel: b.channelId, user, text: pointer, ...(link.ok && link.url ? { link: link.url } : {}), ...as }, { bestEffort: true });
      }
    }
  }
  return done(sent ? (card ? 'card' : 'private-thread') : 'nothing', sent ? undefined : 'no-linked-target');
}

/** A continuation part: applied to its group's one surface message in part order, or held until part 1 is there. */
async function mirrorPart(
  m: MirroredMessage, b: SurfaceBinding & SurfaceSelf, adapter: SurfaceAdapter, deps: MirrorDeps,
  done: (mirrored: SurfaceOp | 'nothing', reason?: string) => MirrorOutcome, refused: (reason: string) => MirrorOutcome,
): Promise<MirrorOutcome> {
  const key = groupKey(b, m.responseGroup!, m.channelArn);
  let group = await deps.refs.get(key);
  if (group?.by && group.by !== m.senderArn) return refused('another-senders-group');
  const parts = [...(group?.parts ?? []).filter((p) => p.id !== m.messageId), { id: m.messageId, part: m.part! }];
  if (!group?.messageRef) {
    const parent = await deps.refs.get(refKey(b, m.parentMessageId!));
    if (!parent?.messageRef) {
      // PART 1 IS NOT ON THE SURFACE YET: this part waits for it, and is applied when it is.
      await deps.refs.put(key, { ...group, parts, by: m.senderArn });
      await deps.refs.put(waitKey(b, m.parentMessageId!), { group: m.responseGroup, by: m.senderArn });
      return done('nothing', 'waiting-for-part-1');
    }
    // PART 1 MUST BE THIS SENDER'S OWN MESSAGE.
    if (parent.by !== m.senderArn) return refused('another-senders-message');
    // THE PARTS THAT WAITED FOR PART 1 are kept, so a part that arrives once part 1 is said continues them rather than dropping them.
    group = {
      messageRef: parent.messageRef, ...(parent.channel ? { channel: parent.channel } : {}), ...(parent.thread ? { thread: parent.thread } : {}),
      ...(parent.app ? { app: parent.app } : {}), ...(parent.copies?.length ? { copies: parent.copies } : {}),
      parts: [{ id: m.parentMessageId!, part: 1 }, ...(group?.parts ?? []).filter((p) => p.part !== 1 && p.id !== m.parentMessageId)], by: m.senderArn,
    };
  }
  // A CONTINUATION IN A MEMBER'S PRIVATE THREAD is said only while that member is still a linked member of this conversation: each
  // member's copy is held to its own member, and only the copies that hold are continued.
  // A COPY WHOSE MEMBER COULD NOT BE READ NOW misses this part until its retry, which says it there in its place.
  let held: SurfaceRef[] | undefined;
  let unread = false;
  if (group.channel) {
    held = [];
    let why: string | undefined;
    for (const p of placesOf(group)) {
      const h = await privateThreadHolds(b, p, m.channelArn, deps);
      if (h === true) held.push(p);
      else {
        why ??= h;
        if (h === 'private-thread-unread') unread = true;
      }
    }
    if (!held.length) {
      if (unread) deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
      return refused(why ?? 'private-thread-ended');
    }
  }
  const merged = [...(group.parts ?? []).filter((p) => p.id !== m.messageId && p.part !== m.part), { id: m.messageId, part: m.part! }];
  const ok = await renderGroup(m.channelArn, m.responseGroup!, { ...group, parts: merged }, b, adapter, deps, m, held, unread);
  return ok === true ? done('update') : refused(ok || 'refused');
}

/** The message that holds a part's response's part 1: as its group lists it, else the message the part continues, else the part itself. */
async function partOneOf(b: SurfaceBinding, ref: SurfaceRef, m: MirroredMessage, deps: MirrorDeps): Promise<string> {
  const group = ref.group ? await deps.refs.get(groupKey(b, ref.group, m.channelArn)).catch(() => null) : null;
  return group?.parts?.find((p) => p.part === 1)?.id ?? m.parentMessageId ?? m.messageId;
}

/**
 * RENDER A RESPONSE GROUP: its parts in part order, as far as they run without a gap (a refused part ends the surface where the
 * record ends), as one surface message edited in place; text past the surface's limit continues in exactly one threaded message.
 * Its conversation links are said as their channels in both, as part 1's post said them. Rendering again says the same words, and
 * posts the continuation only where none is recorded, so a retry finishes what a rate limit left.
 */
async function renderGroup(channelArn: string, responseGroup: string, group: SurfaceRef, b: SurfaceBinding, adapter: SurfaceAdapter, deps: MirrorDeps, m: MirroredMessage, held?: SurfaceRef[], unread = false): Promise<true | string> {
  const sorted = [...(group.parts ?? [])].sort((x, y) => x.part - y.part);
  const run: typeof sorted = [];
  for (const p of sorted) if (p.part === run.length + 1) run.push(p); else break;
  if (m.targets.length) return sayTargetedPart(channelArn, responseGroup, group, b, adapter, deps, m, held, unread);
  // THE EARLIER PARTS are read as the service admin. A part that cannot be read says nothing, and the message is retried at this binding.
  const texts: string[] = [];
  try {
    for (const p of run) texts.push(p.id === m.messageId ? stripForSurface(m.text) : stripForSurface((await deps.textOf(channelArn, p.id)) ?? ''));
  } catch (err) {
    console.warn('[surface-mirror] a response group\'s earlier part could not be read; it is retried', { binding: bindingLabel(b), err: (err as Error)?.name });
    deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    return 'part-unread';
  }
  const whole = texts.filter(Boolean).join('\n');
  // CUT ON A WHOLE CHARACTER: a surrogate pair is never split between the message and its continuation.
  const cut = wholeCodePoints(whole, Math.min(adapter.messageMax, whole.length));
  const first = whole.slice(0, cut);
  const rest = whole.slice(cut);
  const as = group.app ? { app: group.app } : {};
  const places = held ?? placesOf(group);
  // THE LINKS ARE SAID ONLY WHERE A NON-MEMBER COULD NOT READ THEM MORE THAN THE MESSAGE: in the bound channel, never a private thread.
  const links = places.some((p) => !p.channel) ? await conversationLinksOf(m, whole, b, adapter, deps) : [];
  // THE MEMBERS' MENTIONS LIKEWISE: in the bound channel, never a private thread, where each address is said as its name.
  const mentions = places.some((p) => !p.channel) ? await memberMentionsOf(m, whole, b, deps) : [];
  // EACH PLACE THE GROUP STANDS (every member's copy that still holds, or its one surface message), with its own continuation.
  const spills = new Map<string, string>();
  let rendered = 0;
  let why: string | undefined;
  for (const place of places) {
    const channel = place.channel ?? b.channelId;
    // IN A PRIVATE THREAD every call names its thread, so the sender holds it to that thread's own watch.
    const inThread = place.thread ? { thread: place.thread } : {};
    const linked = { ...(!place.channel && links.length ? { links } : {}), ...(!place.channel && mentions.length ? { mentions } : {}) };
    const a = await deps.call(b, { op: 'update', channel, messageRef: place.messageRef!, text: first, ...authored(m), ...markdownOf(m), ...as, ...inThread, ...linked });
    if (!a.ok) { why ??= a.error; continue; }
    rendered++;
    let spill = place.spill;
    if (rest) {
      const s = spill
        ? await deps.call(b, { op: 'update', channel, messageRef: spill, text: capped(rest, adapter), ...markdownOf(m), ...as, ...inThread, ...linked })
        : await deps.call(b, { op: 'post', channel, thread: place.thread ?? place.messageRef, text: capped(rest, adapter), ...markdownOf(m), ...as, ...linked });
      if (s.ok && !spill && s.messageRef) spill = s.messageRef;
    }
    if (spill) spills.set(place.messageRef!, spill);
  }
  if (!rendered) return why ?? 'refused';
  // EVERY COPY STAYS INDEXED, each with its own continuation, whether or not it held this time.
  const copies = group.copies?.length ? group.copies.map((c) => ({ ...c, ...(spills.has(c.messageRef) ? { spill: spills.get(c.messageRef) } : {}) })) : undefined;
  const spill = spills.get(group.messageRef!) ?? group.spill;
  const where = { ...(group.channel ? { channel: group.channel } : {}), ...(group.thread ? { thread: group.thread } : {}), ...(copies ? { copies } : {}) };
  await deps.refs.put(groupKey(b, responseGroup, channelArn), { messageRef: group.messageRef, ...where, parts: sorted, ...(spill ? { spill } : {}), by: m.senderArn, ...as });
  // EACH PART'S ROW NAMES THE CONTINUATION TOO, so a delete or a redaction of any part removes every message the words stand in, and
  // its group and number, so an edit of any part renders the group again.
  for (const p of run) await deps.refs.set(refKey(b, p.id), { messageRef: group.messageRef, ...where, ...as, ...(spill ? { spill } : {}), group: responseGroup, part: p.part });
  return true;
}

/**
 * A TARGETED RESPONSE'S PART, said in its place in each member's copy (`append`): the surface sender reads that copy, as the app that
 * posted it, through the surface itself, so no conversation message is read back and no role reads a targeted message as anyone. The
 * copy itself holds which part stands where, so a part said already says nothing again, and one that arrives before the part ahead of
 * it is still said in its place. One delivery at a time says a response's parts (`partsKey`).
 *
 * A COPY THAT MISSED THE PART for a reason that can pass (the surface limited it, its answer was lost, the sender failed, its member
 * could not be read now) is retried at its binding, and the retry says it there; the copies that took it say nothing more. A part's row
 * is written once the part stands in a copy, never before.
 */
async function sayTargetedPart(
  channelArn: string, responseGroup: string, group: SurfaceRef, b: SurfaceBinding, adapter: SurfaceAdapter, deps: MirrorDeps,
  m: MirroredMessage, held: SurfaceRef[] | undefined, unread: boolean,
): Promise<true | string> {
  const part = m.part ?? 0;
  const text = stripForSurface(m.text);
  if (!text.trim()) return true;
  const as = group.app ? { app: group.app } : {};
  const claim = partsKey(b, group.parts?.find((p) => p.part === 1)?.id ?? m.parentMessageId ?? m.messageId);
  if (!(await deps.refs.claim(claim))) {
    deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    return 'being-mirrored';
  }
  try {
    // A COPY IS KNOWN BY ITS CHANNEL AND ITS MESSAGE together: a surface's message reference is unique within one channel alone.
    const copyOf = (c: { channel?: string; messageRef?: string }) => `${c.channel ?? b.channelId} ${c.messageRef}`;
    const spills = new Map<string, string | undefined>();
    let said = 0;
    let retry = unread;
    let why: string | undefined;
    for (const place of held ?? placesOf(group)) {
      const a = await deps.call(b, {
        op: 'append', channel: place.channel ?? b.channelId, messageRef: place.messageRef!, ...(place.thread ? { thread: place.thread } : {}),
        ...(place.spill ? { spill: place.spill } : {}), part, text: capped(text, adapter), ...markdownOf(m), ...as,
      });
      if (!a.ok) {
        why ??= a.error;
        if (partMayPass(a)) retry = true;
        continue;
      }
      said++;
      if (a.spill !== place.spill) spills.set(copyOf(place), a.spill);
    }
    if (retry) deps.later?.(b, SURFACE_RETRY_AFTER_DEFAULT_SECONDS);
    if (!said) return why ?? 'refused';
    // EVERY COPY STAYS INDEXED with its own continuation, whether or not it held this time.
    const withSpill = <T extends { spill?: string }>(c: T, key: string): T => {
      if (!spills.has(key)) return c;
      const { spill: _was, ...rest } = c;
      const now = spills.get(key);
      return (now ? { ...rest, spill: now } : rest) as T;
    };
    const copies = group.copies?.length ? group.copies.map((c) => withSpill(c, copyOf(c))) : undefined;
    const spill = withSpill({ spill: group.spill }, copyOf(group)).spill;
    const parts = [...(group.parts ?? []).filter((p) => p.part !== part && p.id !== m.messageId), { id: m.messageId, part }].sort((x, y) => x.part - y.part);
    const where = { ...(group.channel ? { channel: group.channel } : {}), ...(group.thread ? { thread: group.thread } : {}), ...(copies ? { copies } : {}) };
    await deps.refs.put(groupKey(b, responseGroup, channelArn), { messageRef: group.messageRef, ...where, parts, ...(spill ? { spill } : {}), by: m.senderArn, ...as });
    // EACH SAID PART'S ROW NAMES THE CONTINUATIONS TOO, so a delete or a redaction of any part removes every message the words stand in,
    // and its group and number, so an edit of it is said in its place.
    for (const p of parts) await deps.refs.set(refKey(b, p.id), { messageRef: group.messageRef, ...where, ...as, ...(spill ? { spill } : {}), group: responseGroup, part: p.part });
    return true;
  } finally {
    await deps.refs.release(claim).catch(() => undefined);
  }
}

/** The refusals an `append` gives for good: the copy is not the app's own, or the sender cannot say a part in place there. */
const PART_REFUSED_FOR_GOOD: ReadonlySet<string> = new Set(['not-own-message', 'not-supported', 'malformed', 'message_not_found', 'cant_update_message', 'edit_window_closed']);
/** Whether a part a copy missed is said there on a retry: anything but a refusal for good, or a binding that no longer holds. */
const partMayPass = (a: { error: string; outcomeUnknown?: true }): boolean =>
  !!a.outcomeUnknown || !(PART_REFUSED_FOR_GOOD.has(a.error) || SENDER_BINDING_REFUSALS.has(a.error));
/** The sender's refusals of a call where the binding, its account or its member no longer holds: a retry says nothing more. */
const SENDER_BINDING_REFUSALS: ReadonlySet<string> = new Set(['unbound-channel', 'binding-ended', 'unlinked-account', 'not-the-channels-user', 'not-private', 'shared-with-undeclared', 'paused']);

/**
 * A MEMBER'S PRIVATE THREAD HOLDS while the surface user it is addressed to is still the linked account of a person who is still a
 * member of this conversation. That user is read from the thread's own watch (`threadUser`), never from the index row, so the index
 * names no account. Where it does not hold, the thread's binding ends (a delete still reaches what was said there) and nothing is said.
 * A thread whose watch names no user (offboarding stripped it) is refused. A read that fails refuses this message and ends nothing. Membership is read
 * here, at the check, and the sender then re-reads the link alone: a member removed between the two receives at most this one change
 * to a message they could already read, and nothing after it.
 */
async function privateThreadHolds(b: SurfaceBinding, ref: SurfaceRef, channelArn: string, deps: MirrorDeps): Promise<true | string> {
  if (!ref.channel || !ref.thread || !deps.threadUser) return 'private-thread-unaddressed';
  let holds: boolean;
  try {
    const user = await deps.threadUser(b, ref.channel, ref.thread, channelArn);
    if (!user) return 'private-thread-unaddressed';
    const person = await deps.personOf(b, user);
    holds = !!person && (await deps.conversationMembers(channelArn)).includes(person) && (await deps.accountOf(b, person)) === user;
  } catch {
    return 'private-thread-unread';
  }
  if (holds) return true;
  if (ref.channel && ref.thread) await deps.endThread?.(b, ref.channel, ref.thread, channelArn).catch(() => undefined);
  return 'private-thread-ended';
}

/** The text a surface shows: the platform's hidden markers stripped (`stripMessageMarkers`), as every reader without the chat app reads it. */
export const stripForSurface = (text: string): string => stripMessageMarkers(text);
/** Who said a mirrored message, where the stream names them, within its cap. */
const authored = (m: MirroredMessage): { author?: string } => {
  const name = String(m.senderName ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, SURFACE_AUTHOR_MAX);
  return name ? { author: name } : {};
};
/**
 * AN ASSISTANT'S MARKDOWN LINKS are said as the surface's own links (`markdownLinks`), each of the one safe link shape a status message
 * holds (`RECORD_LINK`) and of a host the deployment declares (`SurfaceSaidLinks`); a person's words are said as they wrote them, a
 * link's target always visible.
 */
const markdownOf = (m: MirroredMessage): { markdownLinks?: true } => (m.senderArn.includes('/bot/') ? { markdownLinks: true } : {});
const capped = (t: string, adapter?: SurfaceAdapter) => {
  const max = Math.min(adapter?.messageMax ?? SURFACE_TEXT_MAX, SURFACE_TEXT_MAX);
  return t.length > max ? `${t.slice(0, wholeCodePoints(t, max - 1))}…` : t;
};

/**
 * THE CONVERSATION'S STATUS MESSAGE IS PINNED, once, in its bound channel (integrated edition PLAN, Phase 4b step 7): only an
 * assistant's message that hints it, only where the conversation's own row names that message, and only its one copy in the
 * channel, as the app that posted it. The sender confirms the same again before it pins. A pin that does not land is tried again
 * with the message's next change (best effort: a limited pin queues no retry); it never says anything. The pin is recorded by that
 * one field, so an edit's instant recorded meanwhile stands.
 */
async function pinStatus(m: MirroredMessage, b: SurfaceBinding, ref: SurfaceRef, deps: MirrorDeps): Promise<void> {
  if (!m.statusHint || ref.pinned || !ref.messageRef || ref.channel || !m.senderArn.includes('/bot/') || !deps.isStatusMessage) return;
  if (!(await deps.isStatusMessage(m.channelArn, m.messageId).catch(() => false))) return;
  const a = await deps.call(b, { op: 'pin', channel: b.channelId, messageRef: ref.messageRef, ...(ref.app ? { app: ref.app } : {}) }, { bestEffort: true });
  if (a.ok) await deps.refs.set(refKey(b, m.messageId), { pinned: true });
}

/** The surface's answer for a scope its app was not granted (Slack's `missing_scope`). */
export const SURFACE_MISSING_SCOPE = 'missing_scope';
/** How long the layer waits, once a surface said an app lacks a scope, before it tries that op again as that app at that connector. */
export const SURFACE_SCOPE_RECHECK_MS = 60 * 60_000;
/** Each op a surface refused for a missing scope, by connector and app, and when it is tried again (per container). */
const scopeRecheckAt = new Map<string, number>();
/** For a test: forget each missing scope the surface named. */
export function _resetSurfaceScopeChecks(): void { scopeRecheckAt.clear(); }

/** The bookmarks a status message's channel holds now: each kind its record names, titled from the template, and said in its words. */
function bookmarksWanted(status: SurfaceStatusLinks, text: string, deps: MirrorDeps): Partial<Record<SurfaceBookmarkKind, { link: string; title: string }>> {
  const titled = (title: string | undefined) => (title ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, SURFACE_BUTTON_LABEL_MAX).trim();
  const out: Partial<Record<SurfaceBookmarkKind, { link: string; title: string }>> = {};
  // THE DASHBOARD, ALWAYS: the conversation's own, from its own id.
  const dashboard = titled(deps.bookmarkTitleOf?.('dashboard'));
  if (status.dashboard && dashboard) out.dashboard = { link: status.dashboard, title: dashboard };
  // THE RECORD AND THE CALL, while the status says each: a stage whose words leave a link out (the call, once resolved) takes its
  // bookmark down, so the channel's header never holds a link the status no longer gives.
  const recordVendor = status.record ? Object.keys(VENDOR_RECORD_LINKS).find((v) => VENDOR_RECORD_LINKS[v].test(status.record!)) : undefined;
  const record = recordVendor ? titled(deps.bookmarkTitleOf?.('record', recordVendor, status.recordNumber)) : '';
  if (status.record && record && text.includes(status.record)) out.record = { link: status.record, title: record };
  const callVendor = status.call ? vendorJoinLink(status.call)?.vendor : undefined;
  const call = callVendor ? titled(deps.bookmarkTitleOf?.('call', callVendor)) : '';
  if (status.call && call && text.includes(status.call)) out.call = { link: status.call, title: call };
  return out;
}

/**
 * THE CONVERSATION'S STATUS MESSAGE HAS ITS CHANNEL'S BOOKMARKS BESIDE IT (integrated edition PLAN, Phase 4b step 7a), said with every
 * post and rewrite of it, as its pin is: only for an assistant's message that hints it, only where the conversation's own row names
 * that message (`statusLinksOf`), only its one copy in the bound channel and never a direct one, as the app that posted it. The sender
 * confirms the same again, and each link's declared shape, before it says anything.
 *
 *  - ONE OF EACH KIND PER CHANNEL: the channel's bookmarks row (`bookmarksKey`) records each by the surface's id, so a delivery again or a
 *    rewrite that changes nothing says nothing, a changed link or title edits that one bookmark, and a bookmark the status no longer
 *    says is removed. One delivery holds the row at a time (`bookmarkRow.claim`), and each change is recorded as it lands.
 *  - BEST EFFORT: a bookmark that does not land is said with the status message's next change. A rate limit queues no retry, and a
 *    scope the app was not granted is told to the operators once (`scopeMissing`) and tried again after `SURFACE_SCOPE_RECHECK_MS`. It
 *    never says anything in the channel.
 */
async function bookmarkStatus(m: MirroredMessage, b: SurfaceBinding, ref: SurfaceRef, deps: MirrorDeps): Promise<void> {
  if (!m.statusHint || !ref.messageRef || ref.channel || b.user !== undefined || !m.senderArn.includes('/bot/')) return;
  if (!deps.statusLinksOf || !deps.bookmarkRow || !deps.bookmarkTitleOf) return;
  // PER APP: an app the surface said lacks the scope waits; every other app of the connector goes on.
  const scope = `${b.connectorId}#${ref.app ?? ''}#bookmark`;
  if ((scopeRecheckAt.get(scope) ?? 0) > Date.now()) return;
  const status = await deps.statusLinksOf(m.channelArn, m.messageId).catch(() => null);
  if (!status) return;
  const wanted = bookmarksWanted(status, m.text, deps);
  const key = bookmarksKey(b);
  const same = (have: SurfaceBookmarks[SurfaceBookmarkKind], want: { link: string; title: string } | undefined) =>
    have && want ? have.link === want.link && have.title === want.title : !have && !want;
  const settled = (row: SurfaceBookmarks) => SURFACE_BOOKMARK_KINDS.every((k) => same(row[k], wanted[k]));
  if (settled((await deps.refs.get(key).catch(() => null))?.bookmarks ?? {})) return;
  // A CLAIM THAT FAILED (a write the grant refused, a throttle) is logged for the operators, and the bookmarks are said with the
  // status message's next change.
  const holder = await deps.bookmarkRow.claim(key).catch((err: unknown) => {
    console.warn(JSON.stringify({ _auditEvent: 'surface_bookmark_unclaimed', binding: bindingLabel(b), err: (err as Error)?.name || 'error' }));
    return null;
  });
  if (!holder) return;
  try {
    // READ AGAIN UNDER THE CLAIM: what the delivery before this one recorded is the row this one changes.
    const held: SurfaceBookmarks = { ...((await deps.refs.get(key))?.bookmarks ?? {}) };
    for (const kind of SURFACE_BOOKMARK_KINDS) {
      const want = wanted[kind];
      const have = held[kind];
      if (same(have, want)) continue;
      const at = { op: 'bookmark' as const, channel: b.channelId, messageRef: ref.messageRef, kind, ...(ref.app ? { app: ref.app } : {}) };
      let a: SurfaceAnswer;
      if (!want) {
        a = await deps.call(b, { ...at, action: 'remove', bookmark: have!.id }, { bestEffort: true });
        if (a.ok) delete held[kind];
      } else {
        a = have ? await deps.call(b, { ...at, action: 'edit', bookmark: have.id, title: want.title, url: want.link }, { bestEffort: true }) : { ok: false, error: 'not_found' };
        // A BOOKMARK REMOVED ON THE SURFACE (or never added) is added anew, once.
        if (!a.ok && a.error === 'not_found') a = await deps.call(b, { ...at, action: 'add', title: want.title, url: want.link }, { bestEffort: true });
        if (a.ok && a.bookmark) held[kind] = { id: a.bookmark, ...want };
        else if (a.ok) continue;
      }
      if (!a.ok) {
        if (a.error === SURFACE_MISSING_SCOPE) {
          scopeRecheckAt.set(scope, Date.now() + SURFACE_SCOPE_RECHECK_MS);
          deps.scopeMissing?.(b, 'bookmark');
          return;
        }
        if (a.error === SURFACE_RATE_LIMITED) return;
        continue;
      }
      await deps.bookmarkRow.record(key, held);
    }
  } finally {
    await deps.bookmarkRow.release(key, holder).catch(() => undefined);
  }
}

/**
 * THE LINKS TO OTHER CONVERSATIONS AN ASSISTANT'S MESSAGE CARRIES, as their surface channels (integrated edition PLAN, "Where a
 * participant still leaves Slack", items 5): for an assistant's message alone (a person's words are theirs), each platform link
 * to a conversation (`(?conversation=<id>)`, which the platform writes and nobody else's text decides, read by the one parse of that
 * link, `parentArnOf`), where that conversation of the same app instance is bound to a channel at the same connector and workspace,
 * by its own row and its channel's watch (`bindingsOf`), or binds now, as its declared type says (`bindConversation`). The link names
 * the binding's workspace and channel alone, and the adapter builds the surface's own link from them (`channelLink`). A conversation
 * not bound stays the chat app's link. Best effort: a read that fails leaves the link as it was.
 */
async function conversationLinksOf(m: MirroredMessage, text: string, b: SurfaceBinding, adapter: SurfaceAdapter, deps: MirrorDeps): Promise<SurfaceLink[]> {
  if (!adapter.channelLink || !m.senderArn.includes('/bot/')) return [];
  const refs = [...new Set([...text.matchAll(/\]\((\?conversation=[^)\s]{1,160})\)/g)].map((x) => x[1]))].filter((r) => CONVERSATION_REF.test(r)).slice(0, SURFACE_LINKS_MAX);
  const out: SurfaceLink[] = [];
  for (const ref of refs) {
    const target = parentArnOf(m.channelArn, ref);
    if (!target || target === m.channelArn) continue;
    try {
      let bound: SurfaceBinding | undefined = (await deps.bindingsOf(target)).find((x) => x.connectorId === b.connectorId && x.teamId === b.teamId);
      // BOUND NOW ONLY WHERE THIS CONVERSATION OPENED IT, by the parent the target's own row records: a link never makes a channel
      // for any other conversation an assistant's words name.
      if (!bound && deps.parentOf && (await deps.parentOf(target)) === m.channelArn) {
        bound = (await bindConversation(target, { [b.vendor]: adapter }, deps)).bound.find((x) => x.connectorId === b.connectorId && x.teamId === b.teamId);
      }
      if (bound?.channelId && adapter.ids.channel.test(bound.channelId) && !adapter.isDirect(bound.channelId)) out.push({ ref, teamId: bound.teamId, channelId: bound.channelId });
    } catch (err) {
      console.warn('[surface-mirror] a conversation link could not be read; the chat app link stands', { err: (err as Error)?.name });
    }
  }
  return out;
}

/**
 * THE MEMBERS A MESSAGE ADDRESSES WHO HAVE A USER ON THIS SURFACE, so each address (`@<Name|id>`, `delimitedMentionTokens`) is said as
 * the surface's own mention of them. The id in the address is only looked up, in this conversation's app instance: a person who is a
 * member of this conversation now (`conversationMembers`) is said as the account their link on this connector records (`accountOf`),
 * and an assistant's bot as its own app's user (`assistantUserOf`). The surface user always comes from the platform's records, never
 * from the text, so no text names who is mentioned; an address of anyone else is said as its name. Best effort: a read that fails says
 * the address as its name.
 */
async function memberMentionsOf(m: MirroredMessage, text: string, b: SurfaceBinding, deps: MirrorDeps, members?: string[]): Promise<SurfaceMention[]> {
  const ids = [...new Set(delimitedMentionTokens(text).tokens.map((t) => t.id).filter((id): id is string => !!id && SURFACE_MEMBER_ID.test(id)))].slice(0, SURFACE_MENTIONS_MAX);
  const app = appInstanceArnOf(m.channelArn);
  if (!ids.length || !app) return [];
  const out: SurfaceMention[] = [];
  try {
    const people = members ?? await deps.conversationMembers(m.channelArn);
    for (const id of ids) {
      const person = userArnFor(app, id);
      if (people.includes(person)) {
        const user = await deps.accountOf(b, person);
        if (user) { out.push({ id, user }); continue; }
        // A MEMBER OF THE CONVERSATION WITH NO IDENTITY ON A SURFACE IT IS BOUND TO: a security event, told to the operators.
        await deps.unidentified?.(b, m.channelArn, { member: id, action: 'reported' });
        continue;
      }
      const user = deps.assistantUserOf ? await deps.assistantUserOf(b, botArnFor(app, id)) : null;
      if (user) out.push({ id, user });
    }
  } catch (err) {
    console.warn('[surface-mirror] a member address could not be read; it is said as its name', { err: (err as Error)?.name });
  }
  return out;
}

/**
 * A message's task card as a surface card: its text is the title, each choice labelled from the template as the chat app labels it
 * (`choiceLabelOf`), and a choice the template names no label for said as its own words.
 */
function cardOf(m: MirroredMessage, text: string, deps?: Pick<MirrorDeps, 'lineOf' | 'choiceLabelOf'>): SurfaceCard | undefined {
  if (!m.card || !m.card.choices.length) return undefined;
  // A CARD THAT ENDS SAYS WHEN, as the chat app's card counts down to it: an epoch time within a year, and the template's words.
  const label = m.card.expiresAt !== undefined ? deps?.lineOf?.('openUntil') : undefined;
  const until = label && Number.isInteger(m.card.expiresAt) && m.card.expiresAt! > 0 && m.card.expiresAt! < 4_102_444_800 ? { until: { at: m.card.expiresAt!, label: label.slice(0, 75) } } : {};
  // A CARD WITH A FORM OR A DOCUMENT TO READ FIRST opens its modal, where the record's own words are shown; it offers no choice here.
  if (m.card.opens) {
    const open = deps?.lineOf?.('open');
    return open ? { taskId: m.card.taskId, state: m.card.state, title: text.slice(0, wholeCodePoints(text, Math.min(3000, text.length))), choices: [], open: open.slice(0, 75), ...until } : undefined;
  }
  return {
    taskId: m.card.taskId, state: m.card.state, title: text.slice(0, wholeCodePoints(text, Math.min(3000, text.length))),
    choices: m.card.choices.slice(0, SURFACE_CARD_CHOICES_MAX).map((choice) => ({ choice, label: (deps?.choiceLabelOf?.(choice) || choice.replace(/_/g, ' ')).slice(0, 75) })),
    ...until,
  };
}

// ── NOTICES AND CARDS ───────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * A PRIVATE NOTICE TO ONE MEMBER (a refusal, a link offer): an ephemeral notice in the channel where the surface has one, and a
 * private thread message where it does not. The text is a rendered template line; the layer adds nothing but the app's link
 * button (`signIn`, its label from the same template) where the member is not linked yet.
 */
export function noticeCall(adapter: SurfaceAdapter, to: { channelId?: string; userId: string; threadTs?: string }, text: string, signIn?: string): SurfaceCall {
  return adapter.ephemeral && to.channelId
    ? { op: 'ephemeral', channel: to.channelId, user: to.userId, text, ...(signIn ? { signIn } : {}), ...(to.threadTs ? { thread: to.threadTs } : {}) }
    : { op: 'private-thread', user: to.userId, text, ...(signIn ? { signIn } : {}) };
}

/** A task card in a channel, posted, or updated in place where it was posted before. */
export function cardCall(channelId: string, card: SurfaceCard, messageRef?: string): SurfaceCall {
  return { op: 'card', channel: channelId, card, ...(messageRef ? { messageRef } : {}) };
}
