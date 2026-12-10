/**
 * A CLIENT SURFACE'S SENDER (integrated edition PLAN, Phase 4a; PLAN 6.2 C7, C11): one function per surface connector, the one
 * holder of its bot token, reached through two aliases and no other:
 *
 *  - `mirror`, invoked by the notification bridge alone: the conversation's record onto its bound channels (post, update, delete,
 *    members, invite, remove, a card) and a targeted message into a linked member's private thread;
 *  - `vend`, invoked by the connector's person vend alone: a private notice to one member (a refusal, a link offer, a vendor link
 *    offer whose one button opens `PersonApi`'s offer route alone), as an ephemeral notice or a private thread message, and the reads
 *    a mention typed on the surface is said by (an app's own user, a member's display name);
 *  - `link-confirm`, invoked by the vendor-account link routes alone, only where a connector a person may link from the app home is
 *    declared: a pending vendor link's confirmation card, to a linked account alone.
 *
 * Nothing is sent while the connector's kill switch (the one that pauses its ingress and its vend) is on or cannot be read. Before the
 * token is read, every call is held to its shape (`surfaceCallMisfit`) and to its alias's ops; the workspace must be
 * one the connector declares; a channel must be bound to a conversation of the connector's classification (its Slack watch); a
 * private thread or an invite from the mirror reaches a linked account alone, and anything but a delete in a direct channel (its top
 * level or a thread) reaches only the user its watch names, while that is the channel's own user as the surface answers, that account
 * is still linked and the watch is not ended. The request is the adapter's, on its one origin,
 * with no redirect followed. The token is never returned or logged.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { SSMClient } from '@aws-sdk/client-ssm';
import { SQSClient } from '@aws-sdk/client-sqs';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GuestRefused, laterStackParameter, readSecret, requireNotPaused } from './lib/guest-abuse.js';
import { surfaceOf } from './lib/client-surface/registry.js';
import { holdBack } from './lib/client-surface/hold-back.js';
import { SURFACE_RATE_LIMITED, bookmarkLinkDeclared, declaredJoinLink, isExpired, rateLimitOf, refKey, retryAfterSeconds, surfaceCallMisfit, type SurfaceAnswer, type SurfaceCall, type SurfaceLink, type SurfaceMention, type SurfaceOp, type SurfacePartLayout } from './lib/client-surface/surface.js';
import { wholeCodePoints } from './lib/chime/send.js';
import { statusMessageIndexKey, surfaceWatchKey } from './lib/connectors/slack-keys.js';
import { issuerSubjectKey } from './lib/person-identity.js';
import { PERSON_PAGES_BASE as PAGES_BASE, VENDOR_OFFER_PATH, VENDOR_OFFER_QUERY } from '../../lib/config/connectors';

/** The aliases, and the ops each may ask for. */
export const SURFACE_SENDER_ALIASES = {
  // A PIN, and a bookmark beside it, of the conversation's one status message alone (checked below), are the mirror's too.
  mirror: ['post', 'update', 'append', 'delete', 'members', 'invite', 'remove', 'card', 'private-thread', 'create-channel', 'whoami', 'permalink', 'ephemeral', 'pin', 'bookmark'],
  // The vend: a private notice, the app's home, and the removal of a joiner who is not a linked member; and the two reads a mention
  // typed on the surface is said by (`sayMentions`): an assistant app's own user and a member's display name, each saying nothing.
  vend: ['ephemeral', 'private-thread', 'home', 'remove', 'user-info', 'whoami', 'modal-open', 'modal-update'],
  // The durable path: a delete queued by the mirror, retried until the surface confirms it.
  deletes: ['delete'],
  // The link routes: an unlinked account's removal from the channels of the person's conversations.
  unlink: ['remove'],
  // The link routes: a pending vendor link's confirmation card, to the linked account the offer named alone. Its alias exists only
  // where a connector a person may link from the app home is declared (`connectors-stack.ts`).
  'link-confirm': ['link-confirm'],
} as const satisfies Record<string, readonly SurfaceOp[]>;
export type SurfaceSenderAlias = keyof typeof SURFACE_SENDER_ALIASES;

export interface SurfaceSenderConfig {
  connectorId: string;
  vendor: string;
  classification: string;
  teamIds: string[];
  /** The apps a call may name (`slack.appIds`). */
  appIds?: string[];
  /** The platform's app (`slack.platformAppId`): the app a call that names none is made as, where the connector declares one. */
  platformAppId?: string;
  /** The bot token's secret: one token, or a map of each workspace (`<team>`) or each app in it (`<team>:<app>`) to its token. */
  botTokenSecret: string;
  channelContextParameter: string;
  identitiesTable: string;
  /** The connector's kill switch, the one that pauses its ingress and its vend. */
  killSwitchParameter: string;
  /** The chat app's origin, the one link an app home may carry, and an origin whose links an assistant's message says under its label. */
  appUrl?: string;
  /** The vendors the deployment declares a connector of, whose own links an assistant's message says under its label (`VENDOR_SAID_LINKS`). */
  linkVendors?: string[];
  /**
   * The connectors a person may link from the app home (`surfaceLinkableConnectors`): the one set a home's vendor button, a vendor
   * offer's URL and a pending link's card may name. Absent, none is said.
   */
  linkable?: string[];
  /** The parameter naming the person pages' base URL (`PersonPagesApi`, its stage included), the one base a vendor offer's URL may name (its offer page alone). */
  personPagesUrlParameter?: string;
}

export interface SurfaceSenderDeps {
  /** Whether the connector is paused. Throws when the switch cannot be read. */
  paused(): Promise<boolean>;
  token(teamId: string, app?: string): Promise<string | null>;
  /** The Slack watch of a channel at this connector, or null. */
  watch(key: string): Promise<{ classification?: unknown; user?: unknown; ended?: unknown; ttl?: unknown; room?: unknown } | null>;
  /** The status message id a conversation's router indexed at this connector's classification (`statusMessageIndexKey`); null where none. */
  statusMessageOf?(conversationId: string): Promise<string | null>;
  /** The surface message the index names for a conversation message of this connector (ids alone), or null. */
  surfaceRef?(key: string): Promise<{ messageRef?: unknown; channel?: unknown } | null>;
  /** Whether an `Identities` row is active under the connector's namespace for this subject. */
  linked(subject: string): Promise<boolean>;
  /** The person pages' base URL, read from its parameter. Throws when it cannot be read. */
  personPagesUrl?(): Promise<string>;
  fetch: (url: string, init: { method: string; headers: Record<string, string>; body: string; redirect: 'error'; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;
  /**
   * Hold a queued delete back for `seconds` before its retry (the queue's visibility timeout), where the surface rate-limited it.
   * Absent, the queue's own visibility timeout applies.
   */
  delay?(record: { receiptHandle?: string; eventSourceARN?: string }, seconds: number): Promise<void>;
}

export const SURFACE_TIMEOUT_MS = 5_000;

export async function handleSurfaceCall(
  event: { teamId?: unknown; call?: unknown },
  alias: string,
  c: SurfaceSenderConfig,
  deps: SurfaceSenderDeps,
): Promise<SurfaceAnswer> {
  try {
    return await decideCall(event, alias, c, deps);
  } catch (err) {
    // A CALL THE SURFACE RATE-LIMITED, or a read it rests on, is handed back with its wait: never a refusal.
    if (!(err instanceof SurfaceRateLimited)) throw err;
    console.log(JSON.stringify({ _auditEvent: 'surface_call_rate_limited', connectorId: c.connectorId, alias, retryAfter: err.retryAfter }));
    return { ok: false, error: SURFACE_RATE_LIMITED, retryAfter: err.retryAfter };
  }
}

/**
 * THE SURFACE'S RATE LIMIT ON ANY VENDOR CALL, the call's own or a read it rests on (`vendorCall` throws it), caught once in
 * `handleSurfaceCall`: a read added later cannot turn a limit into a refusal for want of a guard of its own.
 */
class SurfaceRateLimited extends Error {
  constructor(readonly retryAfter: number) {
    super('rate-limited');
    this.name = 'SurfaceRateLimited';
  }
}

async function decideCall(event: { teamId?: unknown; call?: unknown }, alias: string, c: SurfaceSenderConfig, deps: SurfaceSenderDeps): Promise<SurfaceAnswer> {
  const refuse = (error: string): SurfaceAnswer => {
    console.log(JSON.stringify({ _auditEvent: 'surface_call_refused', connectorId: c.connectorId, alias, error }));
    return { ok: false, error };
  };
  const adapter = surfaceOf(c.vendor);
  if (!adapter) return refuse('no-adapter');
  if (!(alias in SURFACE_SENDER_ALIASES)) return refuse('unknown-alias');
  // A CALL THAT NAMES NO APP IS THE PLATFORM'S, where the connector declares one: every call is then made as a named app, with that
  // app's own token alone.
  const asked = event?.call as SurfaceCall;
  let call = (c.platformAppId && asked && typeof asked === 'object' && (asked as { app?: string }).app === undefined ? { ...asked, app: c.platformAppId } : asked) as SurfaceCall;
  const misfit = surfaceCallMisfit(adapter, call);
  if (misfit) return refuse('malformed');
  if (!(SURFACE_SENDER_ALIASES[alias as SurfaceSenderAlias] as readonly string[]).includes(call.op)) return refuse('op-not-for-this-caller');
  const teamId = typeof event.teamId === 'string' && adapter.ids.team.test(event.teamId) ? event.teamId : '';
  if (!c.teamIds.includes(teamId)) return refuse('undeclared-workspace');
  // AN APP THE CONNECTOR DECLARES, OR NONE.
  if (call.app !== undefined && !(c.appIds ?? []).includes(call.app)) return refuse('undeclared-app');
  // ONE SWITCH PAUSES THE CONNECTOR: its ingress, its posts and everything said on its surface. A delete or a removal reduces what
  // is exposed, so it lands whatever the switch says, and so do the reads it rests on (the app's own user, the channel's members),
  // which say nothing on the surface.
  const narrows = call.op === 'delete' || call.op === 'remove';
  const passes = narrows || call.op === 'whoami' || call.op === 'members';
  if (!passes && await deps.paused().catch(() => true)) return refuse('paused');
  /** A channel's watch at this connector: its own key family, classification and workspace (`surfaceWatchKey`). */
  const watchOf = (channel: string) => deps.watch(surfaceWatchKey(c.vendor, c.classification, c.connectorId, teamId, channel));

  // A CHANNEL BOUND TO A CONVERSATION OF THIS CLASSIFICATION, by its own watch, or nothing is said there. A member's private
  // conversation with the app is bound thread by thread, so a call there names its thread.
  let bound: { room?: unknown } | null = null;
  if ('channel' in call) {
    const thread = (call as { thread?: string }).thread;
    // A DIRECT CHANNEL'S TOP LEVEL is a person's 1:1, its threads each a conversation's private thread: each bound on its own. The
    // watch is chosen by the thread the call names, and the mirror, the one caller that names a thread, passes the thread its index
    // recorded with the message it changes.
    const where = adapter.isDirect(call.channel) && thread ? `${call.channel}:${thread}` : call.channel;
    const w = await watchOf(where).catch(() => null);
    // A WATCH PAST ITS `ttl` (a private thread's, once its messages left the live window) binds nothing, read before DynamoDB removes it.
    if (!w || isExpired(w) || w.classification !== c.classification) return refuse('unbound-channel');
    bound = w;
    // A DIRECT CHANNEL, its top level and each of its private threads alike, is said to only while the one user its watch names is a
    // linked account, read live: an account unlinked or offboarded is said nothing more there, an edit or a card update included.
    if (adapter.isDirect(call.channel) && !narrows) {
      // AN ENDED BINDING takes a delete alone, until the mirror finds its account and person hold again.
      if (w.ended) return refuse('binding-ended');
      if (typeof w.user !== 'string') return refuse('unlinked-account');
      // THE WATCH'S USER IS THE DIRECT CHANNEL'S OWN, as the surface answers with this app's own token: a stored row alone never points
      // a person's 1:1, or a thread in it, at another account. Offboarding may write a watch's `user` and `ended` (it strips the one and
      // sets the other, and IAM's `dynamodb:Attributes` cannot tell a REMOVE from a SET), so a row it rewrote re-points nothing, and a
      // mark it cleared still leaves the channel's own user to be linked, read live below.
      const own = await channelInfo(call.channel, teamId, c, deps, call.app);
      if (!own.ok && own.error === 'no-credential') return refuse('no-credential');
      if (!own.ok || own.user !== w.user) return refuse('not-the-channels-user');
      if (!(await deps.linked(adapter.subjectOf(teamId, w.user)).catch(() => false))) return refuse('unlinked-account');
    }
    // A SHARED CHANNEL IS SAID NOTHING: it is private, and shared with no workspace the connector does not declare.
    if (!adapter.isDirect(call.channel) && !narrows) {
      const info = await channelInfo(call.channel, teamId, c, deps, call.app);
      if (!info.ok) return refuse(info.error === 'no-credential' ? 'no-credential' : 'channel-unknown');
      if (info.private !== true) return refuse('not-private');
      if ((info.teams ?? []).some((t) => !c.teamIds.includes(t))) return refuse('shared-with-undeclared');
    }
  }
  // A PIN IS OF THE BOUND CONVERSATION'S ONE STATUS MESSAGE ALONE, in its shared channel: the message its router indexed at this
  // connector's classification (never Metadata), whose one copy in this channel the index names. Anything else is refused, and nothing
  // is pinned in a direct channel. The conversation is the one the channel's watch names (its `room`, an ARN or an id). A BOOKMARK is
  // held to the same status message, so it is said only in the channel where that message stands.
  if (call.op === 'pin' || call.op === 'bookmark') {
    if (adapter.isDirect(call.channel) || !bound || !deps.statusMessageOf || !deps.surfaceRef) return refuse('not-the-status-message');
    const conversationId = typeof bound.room === 'string' ? bound.room.split('/').pop() ?? '' : '';
    const status = conversationId ? await deps.statusMessageOf(conversationId).catch(() => null) : null;
    const ref = status ? await deps.surfaceRef(refKey(c, status)).catch(() => null) : null;
    if (!status || !ref || ref.messageRef !== call.messageRef || ref.channel !== undefined) return refuse('not-the-status-message');
    // A BOOKMARK'S LINK IS ONE THIS DEPLOYMENT DECLARES FOR ITS KIND: that conversation's own dashboard on the declared app origin, the
    // record link shape of a vendor it declares a connector of, or that vendor's call join-link shape (`bookmarkLinkDeclared`).
    if (call.op === 'bookmark' && call.url !== undefined
      && !bookmarkLinkDeclared(call.kind, call.url, conversationId, { vendors: Array.isArray(c.linkVendors) ? c.linkVendors : [], ...(c.appUrl ? { appUrl: c.appUrl } : {}) })) return refuse('foreign-link');
  }
  // THE APP NEVER REMOVES ITSELF, NOR ANY OF THE CONNECTOR'S OWN APPS: each is an expected member of its bound channels.
  if (call.op === 'remove') {
    const self = await vendorCall({ op: 'whoami', ...(call.app ? { app: call.app } : {}) }, teamId, c, deps);
    // AN APP WHOSE OWN USER CANNOT BE READ REMOVES NOBODY; the app itself is one of the connector's own, refused as each of them is.
    if (!self.ok || !self.self) return refuse('not-a-removable-member');
    if (self.self === call.user) return refuse('own-app');
    if ((await ownAppUsers(teamId, c, deps)).includes(call.user)) return refuse('own-app');
  }
  // THE MIRROR SPEAKS PRIVATELY, OR INVITES, ONLY A LINKED ACCOUNT, or invites one of the connector's own apps: a declared app's own
  // user, as the surface itself answers for that app's token (`whoami`), never as the call names it. The vend's notice goes to
  // whoever it verified as the presser.
  if (alias === 'mirror' && (call.op === 'private-thread' || call.op === 'invite')) {
    const ownApp = call.op === 'invite' && (await ownAppUsers(teamId, c, deps)).includes(call.user);
    if (!ownApp && !(await deps.linked(adapter.subjectOf(teamId, call.user)).catch(() => false))) return refuse('unlinked-account');
  }
  // A LINK TO ANOTHER CONVERSATION'S CHANNEL opens only a channel of this workspace, never a direct channel, bound to a conversation of
  // this classification by its own watch: whatever the layer resolved, the sender holds it to the binding again before it is said. A
  // link of another workspace refuses the call; one whose watch is gone or cannot be read now is left out, and its words stay the chat
  // app's link, as the layer leaves a link it cannot read.
  if ((call.op === 'post' || call.op === 'update') && call.links?.length) {
    const kept: SurfaceLink[] = [];
    for (const l of call.links) {
      if (l.teamId !== teamId || adapter.isDirect(l.channelId)) return refuse('foreign-link');
      const w = await watchOf(l.channelId).catch(() => null);
      if (w && !isExpired(w) && w.classification === c.classification) kept.push(l);
    }
    const { links: _asked, ...rest } = call;
    call = (kept.length ? { ...rest, links: kept } : rest) as SurfaceCall;
  }
  // A MENTION NAMES ONLY A LINKED ACCOUNT OR ONE OF THE CONNECTOR'S OWN APPS, held again here as an invite is: one that is neither now
  // is left out, and its address is said as its name.
  if ((call.op === 'post' || call.op === 'update') && call.mentions?.length) {
    const kept: SurfaceMention[] = [];
    for (const x of call.mentions) {
      if ((await ownAppUsers(teamId, c, deps)).includes(x.user) || (await deps.linked(adapter.subjectOf(teamId, x.user)).catch(() => false))) kept.push(x);
    }
    const { mentions: _asked, ...rest } = call;
    call = (kept.length ? { ...rest, mentions: kept } : rest) as SurfaceCall;
  }
  // A VEND'S NOTICE LINKS ONLY INTO THIS DEPLOYMENT'S OWN CHAT APP.
  if (alias === 'vend' && call.op === 'ephemeral' && call.link !== undefined && !(c.appUrl && call.link.startsWith(`${c.appUrl.replace(/\/+$/, '')}/`))) return refuse('foreign-link');
  // THE APP'S HOME LINKS ONLY TO THIS DEPLOYMENT'S OWN ACCOUNT SCREEN.
  if (call.op === 'home' && call.home.open && call.home.open.url !== `${(c.appUrl ?? '').replace(/\/+$/, '')}?settings=accounts`) return refuse('foreign-link');
  // A HOME'S VENDOR BUTTONS, AND A PENDING LINK'S CARD, NAME A CONNECTOR THIS DEPLOYMENT DECLARES LINKABLE FROM THE APP HOME, or none.
  if (call.op === 'home' && call.home.connect?.some((x) => !(c.linkable ?? []).includes(x.connector))) return refuse('undeclared-connector');
  if (call.op === 'link-confirm') {
    if (!(c.linkable ?? []).includes(call.connector)) return refuse('undeclared-connector');
    // ONLY TO A LINKED ACCOUNT: the card goes to the surface account the offer named, which must still be linked.
    if (!(await deps.linked(adapter.subjectOf(teamId, call.user)).catch(() => false))) return refuse('unlinked-account');
  }
  // A CALL'S JOIN BUTTON OPENS A JOIN LINK THIS DEPLOYMENT DECLARES: of the join-link shape of a vendor it declares a connector of.
  if ((call.op === 'post' || call.op === 'update' || call.op === 'private-thread') && call.join !== undefined
    && !declaredJoinLink(call.join.url, { vendors: Array.isArray(c.linkVendors) ? c.linkVendors : [] })) return refuse('foreign-link');
  // A VENDOR LINK OFFER'S BUTTON OPENS ONE URL: the person pages' offer page for a declared linkable connector, carrying its opaque token
  // alone. The vend's notice alone may carry one, and never with any other link.
  if (call.op === 'private-thread' && call.offer !== undefined) {
    if (alias !== 'vend') return refuse('foreign-link');
    const base = c.personPagesUrlParameter && deps.personPagesUrl ? await deps.personPagesUrl().then((u) => u.replace(/\/+$/, ''), () => '') : '';
    if (!base || !vendorOfferUrlOf(base, c.linkable ?? []).test(call.offer.url)) return refuse('foreign-link');
  }
  const answer = call.op === 'append' ? await partInOwn(call, teamId, c, deps) : await vendorCall(call, teamId, c, deps);
  if (!answer.ok) {
    // A REFUSAL THE SENDER MADE ITSELF is audited once, as every refusal above is; any other is the vendor's, and is logged as such.
    if (answer.error === 'no-credential' || answer.error === 'not-supported' || answer.error === 'not-own-message') return refuse(answer.error);
    console.warn('[surface-sender] the vendor refused a call', { connectorId: c.connectorId, op: call.op, error: answer.error });
  }
  return answer;
}

/**
 * THE ONE URL A VENDOR OFFER'S BUTTON MAY OPEN: `<PersonPagesUrl>/connectors/<a declared linkable connector>/link/offer?offer=<token>`,
 * the token 43 base64url characters, nothing before, between or after. The base is an https origin and at most the pages' stage.
 */
export function vendorOfferUrlOf(pagesBase: string, linkable: readonly string[]): RegExp {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const ids = linkable.filter((id) => /^[a-z][a-z0-9-]{0,31}$/.test(id));
  if (!PAGES_BASE.test(pagesBase) || !ids.length) return /(?!)/;
  const route = VENDOR_OFFER_PATH.split('{connectorId}').map(esc).join(`(?:${ids.map(esc).join('|')})`);
  return new RegExp(`^${esc(pagesBase)}${route}\\?${VENDOR_OFFER_QUERY}=[A-Za-z0-9_-]{43}$`);
}

/** A channel's privacy and sharing, read with the connector's own credential and kept a minute. */
const infos = new Map<string, { at: number; answer: SurfaceAnswer }>();
/** Each declared app's own user per workspace, as the surface answers for that app's token. */
const appUsers = new Map<string, string>();
/** For a test: forget what was read of each channel and app. */
export function _resetSurfaceSenderCache(): void { infos.clear(); appUsers.clear(); }

/**
 * The connector's own apps' users in a workspace: each declared app's, from `whoami` with that app's own token, kept per instance. A
 * read the surface rate-limited is the call's own limit (`SurfaceRateLimited`), so no app is taken for a person for want of it.
 */
async function ownAppUsers(teamId: string, c: SurfaceSenderConfig, deps: SurfaceSenderDeps): Promise<string[]> {
  const out: string[] = [];
  for (const app of c.appIds ?? []) {
    const key = `${teamId}#${app}`;
    if (!appUsers.has(key)) {
      const who = await vendorCall({ op: 'whoami', app }, teamId, c, deps);
      if (who.ok && who.self) appUsers.set(key, who.self);
    }
    const self = appUsers.get(key);
    if (self) out.push(self);
  }
  return out;
}
async function channelInfo(channel: string, teamId: string, c: SurfaceSenderConfig, deps: SurfaceSenderDeps, app?: string): Promise<SurfaceAnswer> {
  // KEYED BY THE APP TOO: an answer is the one the calling app's own token read.
  const key = `${teamId}#${app ?? ''}#${channel}`;
  const hit = infos.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.answer;
  // READ WITH THE APP THE CALL IS MADE AS: its token is the one this function may use for the call.
  const answer = await vendorCall({ op: 'info', channel, ...(app ? { app } : {}) }, teamId, c, deps);
  if (answer.ok) infos.set(key, { at: Date.now(), answer });
  return answer;
}

/**
 * ONE PART OF A RESPONSE SAID IN ITS PLACE IN A COPY THE APP POSTED (`append`), with the checks every call that names a channel passed
 * above. The copy, and its continuation where the part is not in the copy, is read through the surface with the app's own token (the
 * app the call names, else the connector's one declared app), and only a message that app posted is changed. Each message holds which
 * part spans which of its words (`SurfacePartLayout`, in its own metadata), so the part replaces the words it said there before, or is
 * said among the other parts in number order; a part already said as it stands says nothing. Each call changes one message: once the
 * copy is full, a part after the copy's last opens its one threaded continuation or is said there, and a part that fits nowhere ends the
 * message it would go in with an ellipsis, which then holds no more. No conversation message is read to say it.
 */
async function partInOwn(call: Extract<SurfaceCall, { op: 'append' }>, teamId: string, c: SurfaceSenderConfig, deps: SurfaceSenderDeps): Promise<SurfaceAnswer> {
  const adapter = surfaceOf(c.vendor)!;
  const own = call.app ?? ((c.appIds ?? []).length === 1 ? c.appIds![0] : undefined);
  if (!adapter.partWords || !own) return { ok: false, error: 'not-supported' };
  const as = call.app ? { app: call.app } : {};
  const max = adapter.messageMax;
  const words = adapter.partWords(
    { text: call.text, ...(call.part === 1 && call.author ? { author: call.author } : {}), ...(call.markdownLinks ? { markdownLinks: true as const } : {}) },
    { vendors: Array.isArray(c.linkVendors) ? c.linkVendors : [], ...(c.appUrl ? { appUrl: c.appUrl } : {}) },
  );
  const said = (spill = call.spill): SurfaceAnswer => ({ ok: true, messageRef: call.messageRef, ...(spill ? { spill } : {}) });
  const read = async (messageRef: string, thread: string | undefined): Promise<Laid | SurfaceAnswer> => {
    const r = await vendorCall({ op: 'read', channel: call.channel, messageRef, ...(thread ? { thread } : {}), ...as }, teamId, c, deps);
    if (!r.ok) return r;
    if (r.app !== own) return { ok: false, error: 'not-own-message' };
    return laidOut(r.text ?? '', r.layout, messageRef === call.messageRef ? 1 : 0, messageRef, thread);
  };
  const write = async (m: Laid, parts: Laid['parts']): Promise<SurfaceAnswer> => {
    const text = parts.map((p) => p.words).join('\n');
    const full = text.length > max;
    const shown = full ? `${text.slice(0, partCutAt(text, max - 1))}…` : text;
    const layout = { parts: parts.map((p) => [p.n, p.words.length] as [number, number]), ...(full ? { full: true as const } : {}) };
    return vendorCall({ op: 'update-said', channel: call.channel, messageRef: m.ref, ...(m.thread ? { thread: m.thread } : {}), said: shown, layout, ...as }, teamId, c, deps);
  };

  const head = await read(call.messageRef, call.thread);
  if (!('parts' in head)) return head;
  const tail = call.spill ? await read(call.spill, call.thread ?? call.messageRef) : undefined;
  if (tail && !('parts' in tail)) return tail;
  // ALREADY SAID THERE: as it stands, or in words no layout can tell apart.
  for (const m of tail ? [head, tail] : [head]) {
    if (!m.exact) {
      if (call.part <= Math.max(0, ...m.parts.map((p) => p.n))) return said();
      continue;
    }
    const at = m.parts.findIndex((p) => p.n === call.part);
    if (at >= 0) {
      if (m.parts[at].words === words || m.full) return said();
      const next = m.parts.map((p, i) => (i === at ? { n: p.n, words } : p));
      const a = await write(m, next);
      return a.ok ? said() : a;
    }
  }
  const placed = (m: Laid) => [...m.parts, { n: call.part, words }].sort((x, y) => x.n - y.n);
  const fits = (parts: Laid['parts']) => parts.reduce((n, p) => n + p.words.length, parts.length - 1) <= max;
  // IN THE COPY while it holds the part; once the copy is continued, only a part that comes before the copy's last goes there, so the
  // parts read in number order from the copy into its continuation.
  const last = Math.max(0, ...head.parts.map((p) => p.n));
  if (!head.full && fits(placed(head)) && (!tail || call.part < last)) {
    const a = await write(head, placed(head));
    return a.ok ? said() : a;
  }
  if (tail) {
    if (tail.full) return said();
    const a = await write(tail, placed(tail));
    return a.ok ? said() : a;
  }
  // THE COPY IS FULL: the part opens its one continuation, in the copy's own thread.
  const full = words.length > max;
  const opened = await vendorCall({
    op: 'post-said', channel: call.channel, thread: call.thread ?? call.messageRef, said: full ? `${words.slice(0, partCutAt(words, max - 1))}…` : words,
    layout: { parts: [[call.part, words.length]], ...(full ? { full: true as const } : {}) }, ...as,
  }, teamId, c, deps);
  if (!opened.ok) return opened;
  return opened.messageRef ? said(opened.messageRef) : { ok: false, error: 'no-continuation' };
}

/** One surface message as its layout reads: each part's words in order, whether the layout matched the words, and whether it is full. */
interface Laid { ref: string; thread?: string; parts: Array<{ n: number; words: string }>; exact: boolean; full: boolean }

/**
 * A MESSAGE'S PARTS FROM ITS LAYOUT, where the lengths it names add up to its words. A message with no layout holds one part: the copy
 * its part 1, as it was posted. A layout that does not match its words (the message was changed some other way) is read as one block of
 * words holding every part it names, so nothing it may hold is said twice.
 */
function laidOut(text: string, layout: SurfacePartLayout | undefined, unlaid: number, ref: string, thread: string | undefined): Laid {
  const base = { ref, ...(thread ? { thread } : {}), full: !!layout?.full };
  if (!layout) return { ...base, parts: [{ n: unlaid, words: text }], exact: unlaid > 0 };
  const total = layout.parts.reduce((n, [, len]) => n + len, Math.max(0, layout.parts.length - 1));
  if (total === text.length && layout.parts.every(([n], i) => i === 0 || n > layout.parts[i - 1][0])) {
    let at = 0;
    const parts = layout.parts.map(([n, len]) => { const words = text.slice(at, at + len); at += len + 1; return { n, words }; });
    return { ...base, parts, exact: true };
  }
  return { ...base, parts: [{ n: Math.max(0, ...layout.parts.map(([n]) => n)), words: text }], exact: false };
}

/**
 * WHERE A MESSAGE'S WORDS ARE CUT TO FIT `max`: at a line's end in the back half, else at a space outside the surface's own markup (a
 * link's `<...>`, whose label may hold spaces), else before that markup, else on a whole character.
 */
export function partCutAt(text: string, max: number): number {
  if (text.length <= max) return text.length;
  const head = text.slice(0, max);
  const markup = head.lastIndexOf('<') > head.lastIndexOf('>') ? head.lastIndexOf('<') : -1;
  const outside = markup >= 0 ? head.slice(0, markup) : head;
  const line = outside.lastIndexOf('\n');
  if (line > max / 2) return line;
  const word = outside.lastIndexOf(' ');
  if (word > max / 2) return word;
  return markup > 0 ? markup : wholeCodePoints(head, max);
}

/**
 * One request on the adapter's origin, the token in its header alone, no redirect followed. The surface's rate limit is thrown
 * (`SurfaceRateLimited`), whatever the op; a request whose answer never came (a timeout, a dropped connection) may have been made, and
 * says so (`outcomeUnknown`).
 */
async function vendorCall(call: SurfaceCall, teamId: string, c: SurfaceSenderConfig, deps: SurfaceSenderDeps): Promise<SurfaceAnswer> {
  const adapter = surfaceOf(c.vendor)!;
  // THE LINKS THIS DEPLOYMENT DECLARES, from the sender's own configuration: an assistant's other links are said with their address shown.
  const request = adapter.request(call, { vendors: Array.isArray(c.linkVendors) ? c.linkVendors : [], ...(c.appUrl ? { appUrl: c.appUrl } : {}) });
  if (!request) return { ok: false, error: 'not-supported' };
  const token = await deps.token(teamId, call.app).catch(() => null);
  if (!token) return { ok: false, error: 'no-credential' };
  let res: { status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } };
  try {
    res = await deps.fetch(`${adapter.origin}${request.path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded; charset=utf-8', Authorization: `Bearer ${token}` },
      body: new URLSearchParams(request.form).toString(),
      redirect: 'error',
      signal: AbortSignal.timeout(SURFACE_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `unreachable-${(err as Error)?.name || 'error'}`, outcomeUnknown: true };
  }
  // THE SURFACE'S RATE LIMIT (HTTP 429, with the wait it asks for in `Retry-After`), whatever the op: handed back, never a refusal.
  const wait = () => retryAfterSeconds(res.headers?.get('retry-after'));
  if (res.status === 429) throw new SurfaceRateLimited(wait());
  const answered = adapter.answer(call, res.status, await res.json().catch(() => null));
  // A RATE LIMIT SAID IN THE BODY, read as the same limit: Slack's `ratelimited`, and the `rate_limited` its posting methods document.
  if (!answered.ok && RATE_LIMIT_ERRORS.has(answered.error)) throw new SurfaceRateLimited(wait());
  return answered;
}
/** The errors a surface names its rate limit by in an answer's body. */
const RATE_LIMIT_ERRORS = new Set(['ratelimited', 'rate_limited']);

/**
 * THE DURABLE DELETES (its `deletes` alias, from the connector's delete queue): each is done, or left for its retry and in the end
 * its dead-letter queue and alarm. A message the surface says is gone is done.
 */
export async function handleDeletes(event: { Records?: Array<{ messageId: string; body: string; receiptHandle?: string; eventSourceARN?: string }> }, c: SurfaceSenderConfig, deps: SurfaceSenderDeps): Promise<{ batchItemFailures: Array<{ itemIdentifier: string }> }> {
  const failures: Array<{ itemIdentifier: string }> = [];
  for (const r of event.Records ?? []) {
    let body: { teamId?: unknown; call?: unknown } = {};
    try { body = JSON.parse(r.body); } catch { body = {}; }
    const a = await handleSurfaceCall(body, 'deletes', c, deps);
    if (a.ok || a.error === 'message_not_found' || a.error === 'channel_not_found' || a.error === 'malformed' || a.error === 'op-not-for-this-caller') continue;
    // RATE-LIMITED: held back for the wait the surface asked for (within the cap), then retried; never dropped.
    const wait = rateLimitOf(a);
    if (wait !== undefined) await deps.delay?.(r, wait);
    failures.push({ itemIdentifier: r.messageId });
  }
  return { batchItemFailures: failures };
}

export function surfaceSenderConfigFromEnv(raw = process.env.SURFACE_SENDER): SurfaceSenderConfig | null {
  try {
    const c = JSON.parse(raw || '') as SurfaceSenderConfig;
    return c?.connectorId && c.vendor && c.classification && Array.isArray(c.teamIds) && c.botTokenSecret && c.channelContextParameter && c.identitiesTable && c.killSwitchParameter ? c : null;
  } catch {
    return null;
  }
}

let deps: SurfaceSenderDeps | null = null;
function defaultDeps(c: SurfaceSenderConfig): SurfaceSenderDeps {
  if (deps) return deps;
  const secrets = new SecretsManagerClient({});
  const ssm = new SSMClient({});
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const sqs = new SQSClient({});
  deps = {
    paused: async () => {
      try {
        await requireNotPaused(ssm, c.killSwitchParameter);
        return false;
      } catch (err) {
        if (err instanceof GuestRefused && err.code === 'paused') return true;
        throw err;
      }
    },
    token: async (teamId, app) => {
      const raw = await readSecret({ secretId: c.botTokenSecret }, { secrets, now: Date.now() });
      // ONE TOKEN FOR A CONNECTOR OF ONE WORKSPACE, or each workspace's own, or each app's in it: a named app's token, or none.
      try {
        const map = JSON.parse(raw) as Record<string, unknown>;
        const v = app ? map?.[`${teamId}:${app}`] : map?.[teamId];
        return typeof v === 'string' ? v : null;
      } catch {
        return c.teamIds.length === 1 && !app ? raw : null;
      }
    },
    watch: async (key) => {
      const table = await laterStackParameter(ssm, c.channelContextParameter);
      return ((await doc.send(new GetCommand({ TableName: table, Key: { channelArn: key }, ConsistentRead: true })))?.Item as { classification?: unknown; user?: unknown; ended?: unknown; ttl?: unknown } | undefined) ?? null;
    },
    statusMessageOf: async (conversationId) => {
      const table = await laterStackParameter(ssm, c.channelContextParameter);
      // THE STATUS MESSAGE INDEX AT ITS OWN CLASSIFICATION (`statusMessageIndexKey`), by a projection its grant requires: the message id
      // alone. Never the conversation's row, whose `statusMessage` carries the stage and the links (a call's join link and passcode).
      if (!conversationId) return null;
      const item = (await doc.send(new GetCommand({
        TableName: table, Key: { channelArn: statusMessageIndexKey(c.classification, conversationId) }, ConsistentRead: true,
        ProjectionExpression: '#m, #ttl', ExpressionAttributeNames: { '#m': 'messageId', '#ttl': 'ttl' },
      })))?.Item as { messageId?: unknown; ttl?: unknown } | undefined;
      return item && !isExpired(item) && typeof item.messageId === 'string' ? item.messageId : null;
    },
    surfaceRef: async (key) => {
      const table = await laterStackParameter(ssm, c.channelContextParameter);
      return ((await doc.send(new GetCommand({ TableName: table, Key: { channelArn: key }, ConsistentRead: true, ProjectionExpression: 'messageRef, #ch', ExpressionAttributeNames: { '#ch': 'channel' } })))?.Item as { messageRef?: unknown; channel?: unknown } | undefined) ?? null;
    },
    linked: async (subject) => {
      const row = (await doc.send(new GetCommand({ TableName: c.identitiesTable, Key: { issuerSubject: issuerSubjectKey(c.connectorId, subject) } })))?.Item;
      return row?.status === 'active';
    },
    // THE PERSON PAGES' BASE URL, the one base a vendor offer may name, from the parameter their stack publishes.
    ...(c.personPagesUrlParameter ? { personPagesUrl: () => laterStackParameter(ssm, c.personPagesUrlParameter!) } : {}),
    fetch: globalThis.fetch as unknown as SurfaceSenderDeps['fetch'],
    // ONLY ITS OWN DELETES QUEUE, which its role alone consumes: the message's visibility, by the receipt the delivery carried.
    delay: async (record, seconds) => { await holdBack(sqs, record, seconds, 'surface-sender'); },
  };
  return deps;
}

export const handler = async (event: { teamId?: unknown; call?: unknown; Records?: Array<{ messageId: string; body: string; receiptHandle?: string; eventSourceARN?: string }> }, context: { invokedFunctionArn?: string }): Promise<unknown> => {
  const c = surfaceSenderConfigFromEnv();
  if (!c) return { ok: false, error: 'not-configured' };
  // THE ALIAS IT WAS INVOKED THROUGH decides what it may do; the unqualified function serves nothing.
  const alias = String(context?.invokedFunctionArn ?? '').split(':')[7] ?? '';
  if (alias === 'deletes' && Array.isArray(event.Records)) return handleDeletes(event, c, defaultDeps(c));
  return handleSurfaceCall(event, alias, c, defaultDeps(c));
};
