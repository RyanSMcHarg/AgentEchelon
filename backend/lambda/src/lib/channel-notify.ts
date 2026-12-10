/**
 * Conversation → transport notification fan-out (SPEC-NOTIFICATION-BRIDGE Phase 1, outbound).
 *
 * A channel message tagged with a `notify` directive in its Metadata is fanned out to the
 * conversation's MEMBERS over the requested transport (email in v1; SMS/voice are the same fan-out
 * later).
 *
 * WHO is decided by live channel MEMBERSHIP (`ListChannelMemberships`). It used to be decided by the
 * `{sub,iss,role}[]` roster stamped into channel Metadata, and that was a member-controlled recipient
 * list: Metadata is writable by any channel moderator — including a user in their own conversation —
 * so a member could add a sub and have the assistant's messages emailed to that person. Membership is
 * not forgeable that way.
 *
 * CONTACT DETAILS are resolved by person at send time, never stored: `Directory.contactFor`
 * (`lib/membership-source.ts`) finds the person's issuer subjects through `Identities` and asks that
 * issuer's directory. Nothing here reads an id's shape or a stored issuer hint, so a person of any
 * trusted issuer is reached the same way. Best-effort: reuses `lib/notification.sendEmailNotifications`;
 * failures are collected, never thrown.
 *
 * THE ONE FAN-OUT. A path that emails people it names directly (the share invitation, the briefing, an
 * alarm) calls `emailPeople` with their AppInstanceUser ARNs, so every email the platform sends resolves
 * its recipients the same way, and the directive that asks the bridge for one is built once
 * (`notifyDirective`).
 *
 * CLEARED, NOT ONLY A MEMBER. Every recipient's current clearance reaches the conversation's
 * classification, read from its immutable tag (`lib/email-clearance.ts`); a recipient it does not reach,
 * or a conversation whose classification cannot be read, is emailed nothing.
 *
 * The on-channel message stays in the conversation (the in-app surface); this just adds the
 * out-of-band transport for members who aren't watching it.
 */
import type { EmailAttachment } from './email-message.js';
import { ChimeSDKMessagingClient, DescribeChannelCommand, ListChannelMembershipsCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { sendEmailNotifications, escapeHtml, type EmailRecipient, type NotificationResult } from './notification.js';
import { isAdminNotificationChannel } from './admin-channel-kind.js';
import { BOUNDED_REQUEST_HANDLER } from './bounded-request-handler.js';
import { sessionClient } from './assistant-session.js';
import { addressesTheRoom, delimitedMentionTokens, stripRoomAddress } from './flow-bypass.js';
import { appInstanceArnOf, isPersonArn, personIdFromArn, rosterOf, userArnFor } from './person-arn.js';
import { defaultDirectory, type Directory } from './membership-source.js';
import { conversationDeepLink, isDirectiveNoticeKind, meetingDeepLink, notifyDirective, type DirectiveLink, type DirectiveNoticeKind } from './notify-directive.js';
import { vendorJoinLink } from './connectors/vendors.js';
import { randomUUID } from 'crypto';
import { isTransactional, mayNotify, type NoticeKind } from './notice-preferences.js';
import { defaultEmailConsent, type EmailConsent } from './email-consent.js';
import { defaultEmailVoice, emailLine, emailVoiceForRoom, type EmailVoice } from './email-copy.js';
import { conversationClassificationOf, personReaches } from './email-clearance.js';
import { relayMembership } from './relayed-message.js';

export { conversationDeepLink, notifyDirective };

const AWS_REGION = process.env.AWS_REGION || 'us-east-1';
/** The chat app's origin, for a link into a conversation. Absent ⇒ the email carries no link. */
const APP_URL = process.env.APP_URL || '';

export interface NotifyOptions {
  email?: boolean;
  /** Text the members a person's own message mentions (`textChannelNotification`). */
  sms?: boolean;
  /** Call the one member a person's own message mentions (`callChannelNotification`). */
  call?: boolean;
}

/**
 * A delivery target: a PERSON, by AppInstanceUser ARN (or a bare person id in the channel's app
 * instance). Who they are on an issuer, and where to reach them, is resolved at send time by the
 * directory; a target carries no subject, issuer or address.
 */
export interface NotifyTarget {
  person: string;
}

/** A notify directive parsed off a channel message's Metadata. */
export interface NotifyDirective {
  notify: NotifyOptions;
  /** Email subject; a sensible default is used when absent. */
  subject?: string;
  /**
   * The email's own body (`notifyBody`), the template's `email.body` section, for a message whose chat words are not the
   * words its email carries. Absent, the email carries the message text.
   */
  body?: string;
  /** Limit delivery to these people (e.g. a task assignee, or a just-shared member); omit ⇒ all
   *  participants. */
  targets?: NotifyTarget[];
  /** The channel id of a conversation the email should link INTO (`notifyConversationId`). Only an id:
   *  the link is built by {@link conversationDeepLink} from this deployment's own app origin. */
  conversationId?: string;
  /** The kind an addressed email is sent as (`notifyKind`), read with `targets` only; absent is `conversation`. */
  kind?: DirectiveNoticeKind;
  /** Where the email's button leads (`notifyLink`), with `conversationId`: the conversation's meeting window, or a call's join link. */
  link?: DirectiveLink;
  /** The call's join link a `join` button opens (`notifyJoinUrl`), of a vendor's join-link shape alone (`vendorJoinLink`). */
  joinUrl?: string;
  /** People a membership-wide email leaves out (`notifyExclude`), by AppInstanceUser id: it only ever narrows who is emailed. */
  exclude?: string[];
}

/**
 * Parse a notify directive from a channel message's Metadata string. Returns null when there is no
 * actionable directive (no metadata, bad JSON, or no transport requested) — the common case, so the
 * channel flow skips the fan-out cheaply.
 */
export function parseNotifyDirective(metadata?: string): NotifyDirective | null {
  if (!metadata) return null;
  try {
    const m = JSON.parse(metadata) as Record<string, unknown>;
    const n = m.notify as { email?: unknown; sms?: unknown; call?: unknown } | undefined;
    if (!n || (!n.email && n.sms !== true && n.call !== true)) return null;
    // notifyTargets = [{person}], each a person ARN (or a bare person id in the channel's instance).
    let targets: NotifyTarget[] | undefined;
    if (Array.isArray(m.notifyTargets)) {
      targets = (m.notifyTargets as unknown[])
        .map((t) => (t && typeof t === 'object' ? (t as Record<string, unknown>) : {}))
        .filter((t) => typeof t.person === 'string' && t.person)
        .map((t) => ({ person: t.person as string }));
    }
    return {
      notify: { email: !!n.email, ...(n.sms === true ? { sms: true } : {}), ...(n.call === true ? { call: true } : {}) },
      subject: typeof m.notifySubject === 'string' ? (m.notifySubject as string) : undefined,
      ...(typeof m.notifyBody === 'string' && m.notifyBody.trim() ? { body: m.notifyBody } : {}),
      ...(targets && targets.length ? { targets } : {}),
      ...(typeof m.notifyConversationId === 'string' && m.notifyConversationId
        ? { conversationId: m.notifyConversationId as string } : {}),
      // A kind outside the directive's set (a transactional one, a typo) is ignored, never honored.
      ...(targets && targets.length && isDirectiveNoticeKind(m.notifyKind) ? { kind: m.notifyKind } : {}),
      // A link outside the directive's set is ignored: the email opens the conversation.
      ...(m.notifyLink === 'meeting' ? { link: 'meeting' as const } : {}),
      // A CALL'S JOIN LINK is admitted only of a vendor's join-link shape: any other URL is ignored, and the email opens the conversation.
      ...(m.notifyLink === 'join' && vendorJoinLink(m.notifyJoinUrl) ? { link: 'join' as const, joinUrl: m.notifyJoinUrl as string } : {}),
      ...(Array.isArray(m.notifyExclude) && m.notifyExclude.some((p) => typeof p === 'string' && p)
        ? { exclude: (m.notifyExclude as unknown[]).filter((p): p is string => typeof p === 'string' && !!p).slice(0, 50) } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The people a message @mentions by id, in order, once each. Only the delimited `@<Name|id>` the
 * composer writes counts: a bare `@Name` names nobody this can resolve without guessing, and an email
 * sent on a guess goes to the wrong person.
 */
export function mentionedMemberIds(text: string): string[] {
  const seen = new Set<string>();
  return delimitedMentionTokens(text || '').tokens
    .map((t) => t.id || '')
    .filter((id) => id && !seen.has(id) && seen.add(id));
}

/** The text as a reader sees it: `@<Name|id>` becomes `@Name`. An email has no mention chip to render
 *  the token into, so the raw grammar would reach the reader as punctuation and an opaque id. */
export function readableMentions(text: string): string {
  let out = text || '';
  for (const t of [...delimitedMentionTokens(out).tokens].reverse()) {
    out = `${out.slice(0, t.at)}@${t.name}${out.slice(t.at + t.raw.length + 3)}`;
  }
  return out;
}

/**
 * The channel's HUMAN members, from live membership. This is the authority on WHO gets notified.
 *
 * WHY NOT THE METADATA ROSTER, WHICH THIS REPLACED. Channel Metadata is member-WRITABLE: a channel's
 * creator is a moderator of their own channel and holds `chime:UpdateChannel`, which rewrites Name and
 * Metadata in ONE call that IAM cannot split. Deriving the recipient list from it let any member add a
 * `sub` to their own conversation's roster and have the assistant's messages emailed to that person -
 * a member-controlled path to sending someone else conversation content out of band. Membership cannot
 * be forged that way: adding a member is `CreateChannelMembership`, a separate, moderated operation
 * that shows up in the conversation.
 *
 * Bots are excluded - they have no IdP identity and nothing to email.
 */
async function readMemberIds(
  chime: ChimeSDKMessagingClient,
  channelArn: string,
  bearerArn: string,
): Promise<string[]> {
  try {
    // PAGINATED. One 50-member page silently dropped everyone past it, and because this read is the
    // AUTHORITY for who gets notified, the omission was invisible downstream: the recipients simply
    // did not exist as far as the rest of the function was concerned. A conversation of 60 people
    // notified 50 of them and reported success.
    const ids: string[] = [];
    let nextToken: string | undefined;
    do {
      const r = await chime.send(new ListChannelMembershipsCommand({
        ChannelArn: channelArn,
        ChimeBearer: bearerArn,
        MaxResults: 50,
        ...(nextToken ? { NextToken: nextToken } : {}),
      }));
      ids.push(...rosterOf(r.ChannelMemberships).filter((m) => m.kind === 'person').map((m) => m.id));
      nextToken = r.NextToken;
    } while (nextToken);
    return ids;
  } catch (err) {
    console.warn('[channel-notify] failed to list memberships:', err);
    return [];
  }
}


/** A target as an AppInstanceUser ARN in the channel's instance, or null when it names nobody. */
function targetArn(person: string, channelArn: string): string | null {
  if (isPersonArn(person)) return person;
  const app = appInstanceArnOf(channelArn);
  return app && person && !person.includes('/') ? userArnFor(app, person) : null;
}

/**
 * THE FAN-OUT, for a path that names its recipients: email each person, resolved by the directory at
 * send time. Who could not be reached is returned by person id in `skipped`, never dropped silently.
 *
 * EVERY MAIL NAMES ITS KIND (B9, `lib/notice-preferences.ts`). A kind outside the transactional set goes
 * only to a person whose preferences allow it, and only with its unsubscribe headers: a person who muted
 * it, a preference that cannot be read, or a link that cannot be minted sends nothing to that person, and
 * they are counted in `skipped` and `muted`. A mail about a conversation (`channelArn`) carries the
 * person's own reply address when the deployment takes replies (M-8).
 *
 * A person offboarded, or disabled at their issuer's pool, receives nothing: `Directory.contactFor`
 * answers no address for them.
 */
export async function emailPeople(args: {
  personArns: string[];
  /** What kind of notice this is, which decides whether a person can stop it. */
  kind: NoticeKind;
  subject: string;
  bodyText: string;
  bodyHtml?: string;
  /** A conversation to link into, by channel id; the link is built from this deployment's origin. */
  conversationId?: string;
  /** Link into the conversation's meeting window, or a call's join link (`joinUrl`), rather than the conversation. */
  link?: DirectiveLink;
  /** The call's join link a `join` button opens, of a vendor's join-link shape (`vendorJoinLink`); without one the mail opens the conversation. */
  joinUrl?: string;
  /** The conversation the mail is about, for its reply address and its assistant's voice. */
  channelArn?: string;
  appUrl?: string;
  /** Whose words wrap the mail. Default: the voice of `channelArn`'s assistant, or the stand-in copy. */
  voice?: EmailVoice;
  /** Files every recipient's mail carries, such as a meeting's calendar invitation. */
  attachments?: EmailAttachment[];
  deps?: { directory?: Directory; send?: typeof sendEmailNotifications; consent?: EmailConsent; surfaceLink?: SurfaceLinkFor };
}): Promise<{ emailed: string[]; skipped: string[]; failed: string[]; muted: string[]; notSentBecause?: string }> {
  const directory = args.deps?.directory ?? defaultDirectory();
  const send = args.deps?.send ?? sendEmailNotifications;
  const consent = args.deps?.consent ?? defaultEmailConsent();
  const voice = args.voice ?? (args.channelArn ? await emailVoiceForRoom(args.channelArn) : defaultEmailVoice());
  const { copy } = voice;
  const transactional = isTransactional(args.kind);
  const noticeId = randomUUID();
  const toSend: EmailRecipient[] = [];
  const toSendArns: string[] = [];
  const skipped: string[] = [];
  const muted: string[] = [];
  const seen = new Set<string>();
  for (const arn of args.personArns) {
    if (!arn || seen.has(arn)) continue;
    seen.add(arn);
    const who = personIdFromArn(arn) || arn;
    const contact = await directory.contactFor(arn, 'email');
    if (!contact) { skipped.push(who); continue; }
    let unsubscribeUrl: string | undefined;
    if (!transactional) {
      const allowed = mayNotify(await consent.preferences(arn), 'email', args.kind);
      if (!allowed.ok) {
        console.log('[channel-notify] not emailed: the person has not consented to this kind', { kind: args.kind, reason: allowed.reason });
        skipped.push(who);
        muted.push(who);
        continue;
      }
      const url = await consent.unsubscribeUrl({ personArn: arn, kind: args.kind, ...(args.channelArn ? { channelArn: args.channelArn } : {}), copy });
      if (!url) {
        console.warn('[channel-notify] not emailed: no unsubscribe link could be minted, and this kind needs one', { kind: args.kind });
        skipped.push(who);
        continue;
      }
      unsubscribeUrl = url;
    }
    const replyTo = args.channelArn
      ? await consent.replyAddress({ personArn: arn, channelArn: args.channelArn, noticeId, kind: args.kind })
      : null;
    toSend.push({
      email: contact.address,
      name: contact.name || '',
      ...(replyTo ? { replyTo } : {}),
      ...(unsubscribeUrl ? { unsubscribeUrl } : {}),
    });
    toSendArns.push(arn);
  }
  if (!toSend.length) return { emailed: [], skipped, failed: [], muted };

  // THE CONVERSATION'S SURFACE CHANNEL, FOR A PERSON WHO WORKS THERE (integrated edition PLAN, "Where a participant still leaves
  // Slack", item 7): where the conversation is bound to a surface channel and this person has linked their account on that surface,
  // their email opens the channel instead of the chat app, its words the template's (`openOnSurface`, `viewItOnSurface`). The URL is
  // the surface's own, built from the conversation's own binding (`SurfaceLinkFor`), never from the message. Anyone else, or a read
  // that fails, gets the chat app's link. One send: each recipient's mail carries where it opens.
  if (args.deps?.surfaceLink && args.conversationId && args.link === undefined) {
    for (const [i, arn] of toSendArns.entries()) {
      const s = await args.deps.surfaceLink(arn, args.conversationId).catch(() => null);
      // THE LINK'S SHAPE IS THE ADAPTER'S, held by `surfaceLinkFor`; a mail's button opens an https URL alone, whatever names it.
      if (!s?.surface || !/^https:\/\/[^\s<>"']+$/.test(s.url)) continue;
      toSend[i] = { ...toSend[i], open: { url: s.url, label: emailLine(voice, 'openOnSurface', { surface: s.surface }), line: emailLine(voice, 'viewItOnSurface', { link: s.url, surface: s.surface }) } };
    }
  }
  const once = await sendOnce(args, toSend, voice, send);
  return { emailed: once.emailed, skipped, failed: once.failed, muted, ...(once.notSentBecause ? { notSentBecause: once.notSentBecause } : {}) };
}

/**
 * A conversation's surface channel link for one person, where they work there: the URL is the surface's own link to the channel the
 * conversation is bound to, and `surface` the surface's product name. Null where it is not bound, or they have no linked account there.
 */
export type SurfaceLinkFor = (personArn: string, conversationId: string) => Promise<{ url: string; surface: string } | null>;

/** One send of one email to its recipients, opening the chat app's conversation or its meeting window, or where a recipient's own mail opens. */
async function sendOnce(
  args: { subject: string; bodyText: string; bodyHtml?: string; conversationId?: string; link?: DirectiveLink; joinUrl?: string; appUrl?: string; attachments?: EmailAttachment[] },
  toSend: EmailRecipient[], voice: EmailVoice, send: typeof sendEmailNotifications,
): Promise<{ emailed: string[]; failed: string[]; notSentBecause?: string }> {
  const { copy } = voice;

  // THE DEEP LINK, when the caller names a conversation and the deployment knows its own origin. One
  // link, worded and styled the same, everywhere an email opens a conversation.
  // A CALL'S JOIN LINK, held to a vendor's join-link shape again here, opens the call itself; anything else opens the chat app.
  const joinLink = args.link === 'join' && vendorJoinLink(args.joinUrl) ? args.joinUrl : undefined;
  const link = joinLink ?? (args.link === 'meeting' ? meetingDeepLink : conversationDeepLink)(args.appUrl ?? APP_URL, args.conversationId);
  if (args.conversationId && !link) {
    console.warn('[channel-notify] a conversation link was asked for and cannot be built; sending without it', {
      hasAppUrl: Boolean(args.appUrl ?? APP_URL),
    });
  }
  const res: NotificationResult = await send(toSend, {
    subject: args.subject,
    bodyText: args.bodyText,
    ...(args.bodyHtml ? { bodyHtml: args.bodyHtml } : {}),
    ...(link ? { open: { url: link, label: args.link === 'meeting' || joinLink ? copy.joinMeeting : copy.openConversation, line: emailLine(voice, 'viewItHere', { link }) } } : {}),
    ...(args.attachments?.length ? { attachments: args.attachments } : {}),
    voice,
  });
  return { emailed: res.sent, failed: res.failed.map((f) => f.email), ...(res.skipped ? { notSentBecause: res.skipped } : {}) };
}

/**
 * Fan a channel notification out to the conversation's participants over the requested transports.
 * Email is the one transport. Best-effort; returns who was reached/skipped/failed, by person id.
 */
export async function fanOutChannelNotification(args: {
  channelArn: string;
  bearerArn: string;
  messageText: string;
  directive: NotifyDirective;
  /**
   * A PERSON wrote the message, not an assistant. Their directive is member-writable Metadata, so it
   * may reach only the members they @mention, or everyone by `@all` or `@humans` as a token of its own:
   * its `notifyTargets` are ignored (they bypass membership).
   */
  personSent?: boolean;
  /** The message is Targeted: only its target reads it, so only a platform target list may email it. */
  privateMessage?: boolean;
  /** Who wrote it, so mentioning yourself does not email you. */
  senderArn?: string;
  /** The chat app's origin for a conversation link. Defaults to `APP_URL`. */
  appUrl?: string;
  deps?: {
    chime?: ChimeSDKMessagingClient;
    directory?: Directory;
    send?: typeof sendEmailNotifications;
    isEmailConversation?: (chime: ChimeSDKMessagingClient, channelArn: string) => Promise<boolean>;
    consent?: EmailConsent;
    voice?: EmailVoice;
    /** A person's link to the conversation's surface channel, where they work there (`SurfaceLinkFor`). */
    surfaceLink?: SurfaceLinkFor;
  };
}): Promise<{ emailed: string[]; skipped: string[]; failed: string[]; emailOff?: boolean }> {
  const { channelArn, bearerArn, messageText, directive } = args;
  const chime = args.deps?.chime ?? sessionClient(ChimeSDKMessagingClient, { region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });

  if (!directive.notify.email) return { emailed: [], skipped: [], failed: [] };

  // ── ONLY THE ADMIN CONVERSATION SENDS EMAIL ──────────────────────────────────
  //
  // A `notify` directive asks for email; whether the conversation sends any is decided from the live
  // channel, by the immutable `aeChannelKind` tag its provisioner stamps at creation - never from a
  // copy, and never from Metadata, which members can write. A tag that cannot be read is not the admin
  // conversation: an unreadable answer must not become an email to every member.
  //
  // THE EMAIL GOES TO WHOEVER THE MESSAGE ADDRESSES: `@all` and `@humans` are the live membership, a mention is that member, for a person and
  // an assistant alike, each through the same clearance check and preferences. "Email only when the recipient is not connected
  // when the message is sent" is roadmap.
  // ── THE GATE IS ABOUT A BROADCAST, SO IT GATES THE BROADCAST (review, 2026-09-17) ───────────────
  //
  // Applied to EVERY directive, this also blocked the one notification that is not a broadcast at
  // all: a host's add-member (`membershipHandler`) posts a `notify.email` with an explicit `notifyTargets` into the
  // conversation it just created, and that is the invitation - the one email an invited person cannot
  // discover any other way. The gate silently dropped it, because a new conversation is not the admin
  // conversation.
  //
  // The risk this gate names is "an unreadable answer must not become an email to every member", and
  // an explicit server-side target list is not that. It also cannot be forged: `decideNotify` fans out
  // only a message whose sender ARN carries `/bot/`, so a person's hand-crafted Metadata never reaches
  // here. So the membership-derived fan-out stays admin-only and an addressed notification is allowed
  // through, which keeps both halves of the 2026-09-15 decision rather than trading one for the other.
  //
  // ── A MENTION ADDRESSES ITS EMAIL ───────────────────────────────────────────
  //
  // "The single recipient email should be message with mention triggering single email" - and only
  // when the directive asks for email, so a mention alone sends nothing. Anyone's mention may, people
  // included. It is addressed rather than a broadcast, so it passes the gate above for the same reason
  // an explicit target list does, and it is bounded by live MEMBERSHIP below: a mention of somebody who
  // is not in the room reaches nobody, because the id in the token is text the writer chose.
  const senderId = personIdFromArn(args.senderArn) || '';
  const mentioned = mentionedMemberIds(messageText).filter((id) => id !== senderId);
  const explicitlyTargeted = !args.personSent && Boolean(directive.targets && directive.targets.length);
  const toEveryone = !explicitlyTargeted && !args.privateMessage && addressesTheRoom(messageText);
  const mentionTargeted = !explicitlyTargeted && !args.privateMessage && !toEveryone && mentioned.length > 0;
  if ((args.personSent || args.privateMessage) && !explicitlyTargeted && !mentionTargeted && !toEveryone) {
    console.log('[channel-notify] a person\'s email reaches only the members they address; not sending', { channelArn });
    return { emailed: [], skipped: [], failed: [], emailOff: true };
  }
  const isEmailConversation = args.deps?.isEmailConversation ?? isAdminNotificationChannel;
  if (!explicitlyTargeted && !mentionTargeted && !toEveryone && !(await isEmailConversation(chime, channelArn).catch(() => false))) {
    console.log('[channel-notify] a membership-wide email is sent only in the admin conversation; not sending', {
      channelArn,
    });
    return { emailed: [], skipped: [], failed: [], emailOff: true };
  }

  // Recipients: explicit `targets` resolve DIRECTLY (a targeted recipient — e.g. a just-shared
  // member — may not be in the channel membership yet, which is the whole point of a share
  // notification). Those come from the CALLER, server-side, not from channel Metadata.
  //
  // Otherwise the recipient set is the channel's live MEMBERSHIP. It used to be the Metadata roster,
  // which a member could rewrite to have conversation content emailed to someone of their choosing —
  // see `readMemberIds`.
  let personArns: string[];
  // ACCOUNTED FOR, NOT JUST LOGGED (review, 2026-09-17). A dropped recipient that appeared in neither
  // `emailed` nor `failed` nor `skipped` let the caller's own record - which `notify-on-delivery` logs
  // and turns into a metric - say the fan-out reached everyone it could.
  const notReached: string[] = [];
  if (explicitlyTargeted && directive.targets) {
    personArns = [];
    for (const t of directive.targets) {
      const arn = targetArn(t.person, channelArn);
      if (arn) personArns.push(arn);
      else notReached.push(t.person);
    }
  } else {
    const memberIds = await readMemberIds(chime, channelArn, bearerArn);
    // The person who wrote to everyone is not emailed their own message.
    let reachable = toEveryone && args.personSent ? memberIds.filter((id) => id !== senderId) : memberIds;
    // AN ASSISTANT'S ROOM-WIDE NOTICE LEAVES OUT WHOM IT NAMES (`notifyExclude`): the person who started a meeting is not told it started.
    if (!args.personSent && directive.exclude?.length) reachable = reachable.filter((id) => !directive.exclude!.includes(id));
    if (mentionTargeted) {
      reachable = memberIds.filter((id) => mentioned.includes(id));
      const notMembers = mentioned.filter((id) => !memberIds.includes(id));
      if (notMembers.length) {
        // Accounted for in `skipped`: a mention that emailed nobody must not read as a fan-out that
        // reached everyone it could.
        notReached.push(...notMembers);
        console.log('[channel-notify] mentioned but not a member of this conversation; not emailed', {
          channelArn, count: notMembers.length,
        });
      }
    }
    personArns = reachable.map((id) => targetArn(id, channelArn)).filter((a): a is string => Boolean(a));
  }
  if (!personArns.length) return { emailed: [], skipped: [...notReached], failed: [] };

  // ── EVERY RECIPIENT IS CLEARED FOR THE CONVERSATION NOW (`lib/email-clearance.ts`) ─────────────
  //
  // The email carries the conversation's words, so each recipient's current clearance must reach the
  // conversation's classification, whichever path named them: a mention, an explicit target or the
  // membership. A recipient it does not reach is counted in `skipped`, and a conversation whose
  // classification cannot be read emails nobody.
  const directory = args.deps?.directory ?? defaultDirectory();
  const classification = await conversationClassificationOf(chime, channelArn, '[channel-notify]');
  if (!classification) {
    console.warn('[channel-notify] the conversation\'s classification cannot be read; nobody is emailed', { channelArn });
    return { emailed: [], skipped: [...notReached, ...personArns.map((arn) => personIdFromArn(arn) || arn)], failed: [] };
  }
  const cleared: string[] = [];
  for (const arn of personArns) {
    const answer = await personReaches(directory, arn, classification);
    if (answer === 'cleared') {
      cleared.push(arn);
      continue;
    }
    notReached.push(personIdFromArn(arn) || arn);
    console.warn('[channel-notify][SecurityEvent] a recipient\'s clearance does not reach the conversation; not emailed', {
      channelArn, classification, reason: answer, personId: personIdFromArn(arn),
    });
  }
  personArns = cleared;
  if (!personArns.length) return { emailed: [], skipped: [...notReached], failed: [] };

  // ONE FAN-OUT. Each person's contact is resolved by the directory, through `Identities`, whichever
  // trusted issuer they sign in with; the deep link is built there from the directive's channel id.
  // In the words of the conversation's assistant, and replyable as the person (M-8).
  const voice = args.deps?.voice ?? await emailVoiceForRoom(channelArn);
  // THE DIRECTIVE NAMES THE KIND ONLY WHEN IT ADDRESSES ITS RECIPIENTS: the welcome to a person just added
  // to a conversation is `conversation-shared`, so muting that kind stops it. A broadcast or a mention is
  // always `conversation`.
  const kind: NoticeKind = explicitlyTargeted && directive.kind ? directive.kind : 'conversation';
  const res = await emailPeople({
    personArns,
    kind,
    // A PERSON'S METADATA IS THEIRS TO WRITE, so the subject line of what the platform sends for them is the platform's.
    subject: (!args.personSent && directive.subject) || voice.copy.defaultSubject,
    // THE BODY IS THE PLATFORM'S TOO: an assistant's message may carry its email's own words (`notifyBody`); a person's
    // email is always what they wrote.
    bodyText: !args.personSent && directive.body
      ? readableMentions(directive.body)
      : readableMentions(toEveryone ? stripRoomAddress(messageText) : messageText),
    channelArn,
    voice,
    // THE LINK IS THE PLATFORM'S TOO: a person's Metadata does not choose where an email the platform sends for them leads.
    ...(!args.personSent && directive.conversationId ? { conversationId: directive.conversationId, ...(directive.link ? { link: directive.link } : {}), ...(directive.joinUrl ? { joinUrl: directive.joinUrl } : {}) } : {}),
    ...(args.appUrl !== undefined ? { appUrl: args.appUrl } : {}),
    deps: { directory, send: args.deps?.send, consent: args.deps?.consent, ...(args.deps?.surfaceLink ? { surfaceLink: args.deps.surfaceLink } : {}) },
  });
  return { emailed: res.emailed, skipped: [...notReached, ...res.skipped], failed: res.failed };
}

/**
 * THE SMS SELECTOR (SPEC-NOTIFICATION-BRIDGE FR16; DESIGN-TELEPHONY section 3): a person's own message that asks for SMS is texted
 * to the live members it mentions, each cleared for the conversation's classification, through `textPeople`, which checks each
 * one's consent for the number they are texted at and texts them from the pool number the conversation holds for them.
 *
 * ONLY A PERSON'S OWN MESSAGE SENDS A TEXT (FR9). An assistant's message never does: an assistant proposes a text, and the person
 * who confirms it sends their own message. A text is addressed by delimited mention alone: never `@all`, never a target list,
 * never a recipient outside the live membership, and never the writer.
 */
export async function textChannelNotification(args: {
  channelArn: string;
  bearerArn: string;
  senderArn: string;
  messageText: string;
  directive: NotifyDirective;
  personSent: boolean;
  privateMessage?: boolean;
  deps?: {
    chime?: ChimeSDKMessagingClient;
    directory?: Directory;
    consent?: EmailConsent;
    text?: typeof import('./telephony/sms-fan-out.js').textPeople;
    released?: (room: string) => Promise<boolean>;
  };
}): Promise<{ texted: string[]; skipped: string[]; failed: string[]; refused?: string }> {
  const none = (refused: string) => ({ texted: [], skipped: [], failed: [], refused });
  if (!args.directive.notify.sms) return none('no-sms');
  if (!args.personSent || args.senderArn.includes('/bot/')) return none('not-a-persons-message');
  if (args.privateMessage) return none('private-message');
  const senderId = personIdFromArn(args.senderArn) || '';
  const mentioned = mentionedMemberIds(args.messageText).filter((id) => id !== senderId);
  if (!mentioned.length) return none('mentions-no-one');
  const chime = args.deps?.chime ?? sessionClient(ChimeSDKMessagingClient, { region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });
  const directory = args.deps?.directory ?? defaultDirectory();
  const classification = await conversationClassificationOf(chime, args.channelArn, '[channel-notify]');
  if (!classification) return { texted: [], skipped: mentioned, failed: [], refused: 'classification-unreadable' };
  // EACH MENTIONED MEMBER'S MEMBERSHIP NOW, read bearing the classification's relay (`relayMembership`), never bearing the writer
  // or anyone else: the SMS path holds no person's bearer. A conversation without its relay texts nobody.
  const cleared: string[] = [];
  const skipped: string[] = [];
  for (const id of mentioned) {
    const arn = targetArn(id, args.channelArn);
    const membership = arn ? await relayMembership(chime, { channelArn: args.channelArn, classification, memberArn: arn }).catch(() => 'unread' as const) : 'not-a-member';
    if (arn && membership === 'member' && (await personReaches(directory, arn, classification)) === 'cleared') cleared.push(arn);
    else skipped.push(id);
  }
  if (!cleared.length) return { texted: [], skipped, failed: [] };
  const consent = args.deps?.consent ?? defaultEmailConsent();
  const text = args.deps?.text ?? (await import('./telephony/sms-fan-out.js')).textPeople;
  const released = args.deps?.released ?? (await import('./telephony/route-liveness.js')).roomReleasedKey;
  const res = await text(
    { channelArn: args.channelArn, classification, personArns: cleared, text: readableMentions(args.messageText), kind: 'conversation' },
    { directory, preferences: (arn) => consent.preferences(arn), released },
  );
  return { texted: res.texted, skipped: [...skipped, ...res.skipped], failed: res.failed, ...(res.refused ? { refused: res.refused } : {}) };
}

/** Why a call was not placed, or the legs it was placed as. */
export type CallNotification =
  | { placed: true; legs: [string, string] }
  | { placed: false; refused: string };

/**
 * THE CALL SELECTOR (SPEC-TELEPHONY FR1, FR9; DESIGN-TELEPHONY section 4): a person's own message whose directive asks for a call
 * places one call, between its writer and the ONE member it mentions, through `placeCall`, which checks each party's membership,
 * the number each one's issuer holds now and each one's consent to calls at that number before it dials.
 *
 * ONLY A PERSON'S OWN MESSAGE PLACES A CALL (FR9). An assistant's message never does: an assistant proposes a call, and the person
 * who confirms it sends their own message with this directive. A call names exactly one other member by delimited mention: never
 * `@all`, never a target list, never two members, never a private message, never the writer. A conversation whose type does not
 * relay `call` places nothing, and so does one without its relay.
 */
export async function callChannelNotification(args: {
  channelArn: string;
  senderArn: string;
  messageText: string;
  directive: NotifyDirective;
  personSent: boolean;
  privateMessage?: boolean;
  deps?: {
    chime?: ChimeSDKMessagingClient;
    directory?: Directory;
    /** Whether the conversation's type, from the store no member writes, relays `call`. */
    relaysCall?: (channelArn: string) => Promise<boolean>;
    /** Place the call; the deployed one is `placeCall` with the bridge's dependencies, or null where nothing is configured. */
    place?: (a: { room: string; callerArn: string; calleeArn: string }) => Promise<{ ok: true; legs: [string, string] } | { ok: false; reason: string; limit?: string } | null>;
    /** Tell the person, and the operators, that a spend limit refused the call; the deployed one is `tellCallLimit`. */
    overLimit?: (a: { classification: string; room: string; personArn: string; limit: string }) => Promise<void>;
  };
}): Promise<CallNotification> {
  const none = (refused: string): CallNotification => ({ placed: false, refused });
  if (!args.directive.notify.call) return none('no-call');
  if (!args.personSent || args.senderArn.includes('/bot/') || !isPersonArn(args.senderArn)) return none('not-a-persons-message');
  if (args.privateMessage || args.directive.targets?.length) return none('addressed-privately');
  if (addressesTheRoom(args.messageText)) return none('addresses-the-room');
  const senderId = personIdFromArn(args.senderArn) || '';
  const mentioned = mentionedMemberIds(args.messageText).filter((id) => id !== senderId);
  if (mentioned.length !== 1) return none(mentioned.length ? 'mentions-more-than-one' : 'mentions-no-one');
  const calleeArn = targetArn(mentioned[0], args.channelArn);
  if (!calleeArn) return none('mentions-no-one');
  const chime = args.deps?.chime ?? sessionClient(ChimeSDKMessagingClient, { region: AWS_REGION, requestHandler: BOUNDED_REQUEST_HANDLER });
  const directory = args.deps?.directory ?? defaultDirectory();
  const classification = await conversationClassificationOf(chime, args.channelArn, '[channel-notify]');
  if (!classification) return none('classification-unreadable');
  const relaysCall = args.deps?.relaysCall ?? (await import('./telephony/call-leg-deps.js')).typeRelaysCall;
  if (!(await relaysCall(args.channelArn))) return none('type-relays-no-call');
  // BOTH PARTIES ARE MEMBERS NOW, CLEARED FOR THE CLASSIFICATION, each read bearing the classification's relay and never a person.
  for (const arn of [args.senderArn, calleeArn]) {
    const membership = await relayMembership(chime, { channelArn: args.channelArn, classification, memberArn: arn }).catch(() => 'unread' as const);
    if (membership !== 'member') return none('not-a-member');
    if ((await personReaches(directory, arn, classification)) !== 'cleared') return none('not-cleared');
  }
  const place = args.deps?.place ?? (async (a: { room: string; callerArn: string; calleeArn: string }) => {
    const legs = await import('./telephony/call-legs.js');
    const deps = await (await import('./telephony/call-leg-deps.js')).placeCallDepsFromEnv(classification, { directory, preferences: (arn) => defaultEmailConsent().preferences(arn) });
    return deps ? legs.placeCall(a, deps) : null;
  });
  const out = await place({ room: args.channelArn, callerArn: args.senderArn, calleeArn });
  if (!out) return none('not-configured');
  // A SPEND LIMIT REFUSED IT: the person who asked is told from a template, and the operators by the admin notice path.
  if (!out.ok && out.reason === 'over-limit') {
    await (args.deps?.overLimit ?? (await import('./telephony/call-limit-notices.js')).tellCallLimit)({ classification, room: args.channelArn, personArn: args.senderArn, limit: out.limit ?? 'unreadable' })
      .catch((err) => console.warn('[channel-notify] the call limit could not be told', { err: (err as Error)?.name }));
  }
  return out.ok ? { placed: true, legs: out.legs } : none(out.reason);
}
