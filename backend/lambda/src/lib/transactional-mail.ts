/**
 * THE SIGN-IN MAIL: an invitation's link and a registration's claim link, each to the one address the person gave,
 * in the words of the conversation's assistant, and the reminder of an invitation its inviter confirmed (ADR-061,
 * `send_nudge`), to the one address the inviter typed when they confirmed it.
 *
 * The invitation and the claim are transactional and sent whatever the person muted. The reminder is not: it is the
 * `nudge` kind, sent only while the invitee has not stopped it and carrying the one-click unsubscribe (`emailPeople`
 * checks the preference and mints the link, for the invitee's own AppInstanceUser).
 *
 * Composed and sent in `Notifications`, which holds the deployment's only SES send grant (ADR-055), by the
 * `TransactionalMail` function (`lambda/src/transactional-mail.ts`). The functions in `Conversations` that
 * issue the link (`invitations.ts`, `guest-upgrade.ts`) hand it over with `invokeTransactionalMail`, by the
 * function's fixed name, and hold no SES grant of their own. A deployment that does not declare
 * `notifications` has no such function and no grant to invoke it: the invoke is refused, a warning says the
 * capability is not deployed, nothing is emailed, and each caller says so.
 *
 * Neither mail carries a reply address: a reply would post as a person who has not yet redeemed the link.
 */
import { meetingInvitationIcs } from './meeting-invitation-ics.js';
import { ownerTime } from './meeting-request-notice.js';
import { conversationDeepLink } from './notify-directive.js';
import { conversationKey } from './event-workflow.js';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { emailPeople } from './channel-notify.js';
import { emailLine, emailVoiceForRoom, type EmailVoice } from './email-copy.js';
import { emailButton, escapeHtml } from './notification.js';
import { oneRecipientDirectory } from './one-recipient-directory.js';
import { templateLine } from './message-lines.js';
import { transactionalMailAliasOf } from './transactional-mail-aliases.js';

type Sender = { send(command: unknown): Promise<any> };

/** One mail: whom it goes to, at which address, about which conversation, carrying which link. */
export type TransactionalMail =
  | { mail: 'invitation'; personArn: string; address: string; name: string; channelArn: string; link: string; sender?: string; title?: string }
  | { mail: 'nudge'; personArn: string; address: string; name: string; channelArn: string; link: string; sender?: string; title?: string; note?: string }
  | { mail: 'claim'; personArn: string; address: string; name: string; channelArn: string; link: string }
  /** An account of a vendor was linked to the person (integrated edition PLAN, Phase 4a item 3), to their own address on record. */
  | { mail: 'account-linked'; personArn: string; vendor: string }
  /**
   * An accepted meeting's confirmation with its calendar invitation (DESIGN-MEETING-REQUESTS decision 1), to the person who asked and the
   * owner, at their addresses on record. Ids and times only: the words are the template's.
   */
  | MeetingMail<'meeting-invitation'>
  | MeetingMail<'meeting-cancellation'>;

/** An accepted meeting's invitation, or its cancellation: both sides, one request, its start, length and time zone. */
type MeetingMail<K extends string> = {
  mail: K; personArns: string[]; channelArn: string; requestId: string; start: string; length: number; timeZone: string;
  /** A moved meeting's calendar event: its first request's id and its version. */
  uid?: string; sequence?: number;
};

export interface ComposeDeps {
  /** The fan-out. Default `emailPeople`. */
  email?: typeof emailPeople;
  /** Whose words wrap the mail. Default the conversation's assistant. */
  voice?: (channelArn: string) => Promise<EmailVoice>;
}

const ARN = /^arn:aws:chime:[a-z0-9-]+:\d{1,12}:app-instance\/[^/]+\/(user|channel)\/[^/]+$/;
const ADDRESS = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,253}$/;

/**
 * A LINK INTO THE DEPLOYMENT'S OWN APP, never anywhere else: its origin is the app's (`APP_URL`), https unless the app itself is
 * served over http (a local development server). No app origin known: no link is sent.
 */
export function isAppLink(link: string, appUrl: string = process.env.APP_URL || ''): boolean {
  try {
    const app = new URL(appUrl);
    const url = new URL(link);
    return url.origin === app.origin && (url.protocol === 'https:' || app.protocol === 'http:') && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** The request, when it is one this function sends; null otherwise. */
export function transactionalMailOf(input: unknown): TransactionalMail | null {
  const m = input as Record<string, unknown> | null;
  if (!m || (m.mail !== 'invitation' && m.mail !== 'nudge' && m.mail !== 'claim' && m.mail !== 'account-linked' && m.mail !== 'meeting-invitation' && m.mail !== 'meeting-cancellation')) return null;
  const str = (k: string) => (typeof m[k] === 'string' ? (m[k] as string) : '');
  if (m.mail === 'meeting-invitation' || m.mail === 'meeting-cancellation') return meetingInvitationOf(m, str, m.mail);
  if (m.mail === 'account-linked') return ARN.test(str('personArn')) && /^[a-z][a-z-]{0,31}$/.test(str('vendor')) ? { mail: 'account-linked', personArn: str('personArn'), vendor: str('vendor') } : null;
  if (!ARN.test(str('personArn')) || !ARN.test(str('channelArn')) || !ADDRESS.test(str('address')) || !isAppLink(str('link'))) return null;
  const base = { personArn: str('personArn'), address: str('address'), name: str('name'), channelArn: str('channelArn'), link: str('link') };
  if (m.mail === 'claim') return { mail: 'claim', ...base };
  const named = { ...(str('sender') ? { sender: str('sender') } : {}), ...(str('title') ? { title: str('title') } : {}) };
  return m.mail === 'invitation'
    ? { mail: 'invitation', ...base, ...named }
    : { mail: 'nudge', ...base, ...named, ...(str('note') ? { note: str('note').slice(0, 1000) } : {}) };
}

const USER_ARN = /^arn:aws:chime:[a-z0-9-]+:\d{1,12}:app-instance\/[^/]+\/user\/[^/]+$/;
const CHANNEL_ARN = /^arn:aws:chime:[a-z0-9-]+:\d{1,12}:app-instance\/[^/]+\/channel\/[^/]+$/;
const instanceOf = (arn: string): string => arn.split('/').slice(0, 2).join('/');
const validZone = (tz: string): boolean => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return Boolean(tz); } catch { return false; }
};

/** A meeting invitation: one or two people of the conversation's app instance, a request id, a real start, a length, a time zone. */
function meetingInvitationOf(m: Record<string, unknown>, str: (k: string) => string, mail: 'meeting-invitation' | 'meeting-cancellation'): TransactionalMail | null {
  const people = Array.isArray(m.personArns) ? [...new Set(m.personArns.filter((p): p is string => typeof p === 'string'))] : [];
  const channelArn = str('channelArn');
  if (!CHANNEL_ARN.test(channelArn) || people.length < 1 || people.length > 2) return null;
  if (people.some((p) => !USER_ARN.test(p) || instanceOf(p) !== instanceOf(channelArn))) return null;
  if (!/^[0-9a-f-]{36}$/i.test(str('requestId')) || Number.isNaN(Date.parse(str('start'))) || !validZone(str('timeZone'))) return null;
  const length = m.length;
  if (typeof length !== 'number' || !Number.isInteger(length) || length < 5 || length > 480) return null;
  const uid = m.uid === undefined ? undefined : str('uid');
  if (uid !== undefined && !/^[0-9a-f-]{36}$/i.test(uid)) return null;
  const sequence = m.sequence;
  if (sequence !== undefined && (typeof sequence !== 'number' || !Number.isInteger(sequence) || sequence < 0 || sequence > 1000)) return null;
  const fields = {
    personArns: people, channelArn, requestId: str('requestId'), start: new Date(str('start')).toISOString(), length, timeZone: str('timeZone'),
    ...(uid ? { uid } : {}), ...(typeof sequence === 'number' ? { sequence } : {}),
  };
  return mail === 'meeting-invitation' ? { mail, ...fields } : { mail, ...fields };
}

/** The mail's one button, as every mail that opens something says it (`emailButton`). */
const buttonOf = emailButton;

/** Compose the mail and send it through the one fan-out, to the given address alone. True when it was sent. */
export async function sendTransactionalMail(m: TransactionalMail, d: ComposeDeps = {}): Promise<boolean> {
  // A NEW LINK IS TOLD TO ITS PERSON, at their address on record, in the template's words: never to an address anyone gave.
  if (m.mail === 'account-linked') {
    const values = { values: { vendor: m.vendor } };
    const res = await (d.email ?? emailPeople)({
      personArns: [m.personArn], kind: 'account-linked',
      subject: templateLine('account-linked', {}, { section: 'email', form: 'subject', ...values }),
      bodyText: templateLine('account-linked', {}, { section: 'email', form: 'body', ...values }),
    });
    return res.emailed.length > 0;
  }
  // AN ACCEPTED MEETING, TO BOTH SIDES at their addresses on record, in the conversation assistant's voice, with its calendar event.
  // No `channelArn` to the fan-out: the owner is not a member of the customer's conversation, so no reply address is minted.
  // A CANCELLED MEETING, the same way, its calendar event at `METHOD:CANCEL` with the invitation's UID, so each calendar removes it.
  if (m.mail === 'meeting-invitation' || m.mail === 'meeting-cancellation') {
    const voice = await (d.voice ?? emailVoiceForRoom)(m.channelArn);
    const cancel = m.mail === 'meeting-cancellation';
    const start = new Date(m.start);
    const values = { values: { when: ownerTime(start, m.timeZone), length: String(m.length) } };
    const subject = templateLine(m.mail, {}, { section: 'email', form: 'subject', ...values });
    const bodyText = templateLine(m.mail, {}, { section: 'email', form: 'body', ...values });
    const conversationId = conversationKey(m.channelArn);
    const ics = meetingInvitationIcs({
      requestId: m.requestId, start, length: m.length, summary: subject, description: bodyText, now: new Date(),
      url: conversationDeepLink(process.env.APP_URL || '', conversationId), ...(cancel ? { method: 'CANCEL' as const } : {}),
      ...(m.uid ? { uid: m.uid } : {}), ...(m.sequence !== undefined ? { sequence: m.sequence } : {}),
    });
    const res = await (d.email ?? emailPeople)({
      personArns: m.personArns, kind: m.mail, subject, bodyText, voice, conversationId,
      attachments: [{ fileName: 'meeting.ics', contentType: `text/calendar; charset=UTF-8; method=${cancel ? 'CANCEL' : 'PUBLISH'}`, content: ics }],
    });
    return res.emailed.length > 0;
  }
  const voice = await (d.voice ?? emailVoiceForRoom)(m.channelArn);
  const { copy } = voice;
  const content = m.mail === 'nudge'
    ? (() => {
      // THE REMINDER: its own subject and line, the note the inviter confirmed as its own paragraph, and the fresh link.
      const vars = { sender: m.sender || copy.someone, title: m.title || copy.untitled };
      const text = emailLine(voice, 'nudgeBody', vars);
      const note = m.note ? emailLine(voice, 'nudgeNote', { note: m.note }) : '';
      return {
        subject: emailLine(voice, 'nudgeSubject', vars),
        bodyText: [text, note, emailLine(voice, 'invitationLinkLine', { link: m.link }), copy.invitationOnce].filter(Boolean).join('\n\n'),
        bodyHtml: `<p>${escapeHtml(text)}</p>${note ? `<p>${escapeHtml(note)}</p>` : ''}${buttonOf(m.link, copy.openInvitation)}<p>${escapeHtml(copy.invitationOnce)}</p>`,
      };
    })()
    : m.mail === 'invitation'
    ? (() => {
      const vars = { sender: m.sender || copy.someone, title: m.title || copy.untitled };
      const text = emailLine(voice, 'invitationBody', vars);
      return {
        subject: emailLine(voice, 'invitationSubject', vars),
        bodyText: `${text}\n\n${emailLine(voice, 'invitationLinkLine', { link: m.link })}\n\n${copy.invitationOnce}`,
        bodyHtml: `<p>${escapeHtml(text)}</p>${buttonOf(m.link, copy.openInvitation)}<p>${escapeHtml(copy.invitationOnce)}</p>`,
      };
    })()
    : {
      subject: copy.claimSubject,
      bodyText: `${copy.claimBody}\n\n${emailLine(voice, 'claimLinkLine', { link: m.link })}\n\n${copy.claimOnce}`,
      bodyHtml: `<p>${escapeHtml(copy.claimBody)}</p>${buttonOf(m.link, copy.openClaim)}<p>${escapeHtml(copy.claimOnce)}</p>`,
    };
  // NO `channelArn`: the fan-out mints no reply address for a person who has not redeemed the link.
  const res = await (d.email ?? emailPeople)({
    personArns: [m.personArn],
    // The reminder is the `nudge` kind, which the invitee may stop; the other two are transactional.
    kind: m.mail,
    ...content,
    voice,
    deps: { directory: oneRecipientDirectory(m.personArn, m.address, m.name) },
  });
  return res.emailed.length > 0;
}

let defaultLambda: Sender | null = null;

/**
 * Hand the mail to `Notifications` and answer whether it was sent. False, never a throw, when the
 * deployment sends no email or the send failed: each caller has an answer for an unsent link.
 *
 * A DEPLOYMENT WITHOUT `notifications` names no mail function (`TRANSACTIONAL_MAIL_FUNCTION` is set at synth
 * exactly where the capability is declared), so it sends no email: the answer is false, with no call and no log.
 */
export async function invokeTransactionalMail(m: TransactionalMail, d: { lambda?: Sender; functionName?: string } = {}): Promise<boolean> {
  const functionName = d.functionName ?? process.env.TRANSACTIONAL_MAIL_FUNCTION ?? '';
  if (!functionName) return false;
  const lambda = d.lambda ?? (defaultLambda ??= new LambdaClient({}));
  try {
    // THROUGH THE KIND'S OWN ALIAS, the one this caller is granted (`transactional-mail-aliases.ts`).
    const res = await lambda.send(new InvokeCommand({ FunctionName: functionName, Qualifier: transactionalMailAliasOf(m.mail), Payload: Buffer.from(JSON.stringify(m)) }));
    if (res.FunctionError) {
      console.warn('[TransactionalMail] the send failed', { mail: m.mail, error: res.FunctionError });
      return false;
    }
    const out = JSON.parse(Buffer.from(res.Payload ?? []).toString() || '{}') as { sent?: unknown };
    return out.sent === true;
  } catch (err) {
    const name = (err as { name?: string })?.name || '';
    // A NAMED FUNCTION THAT REFUSES OR IS ABSENT is a fault in a deployment that declares `notifications`: said
    // where an operator reads it.
    console.warn('[TransactionalMail] could not be handed to Notifications', { mail: m.mail, err: name });
    return false;
  }
}
