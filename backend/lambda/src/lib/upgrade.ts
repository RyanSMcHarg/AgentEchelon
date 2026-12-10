/**
 * THE UPGRADE PATHS' SHARED FACTS (PLAN §16.6, P-11, P-12, DESIGN-PROCESSES section 14): the registration record, the claim, and
 * the visitor classification creator's calls about the visitor's conversation.
 *
 * A registration record is written when a visitor registers (`guest-upgrade.ts`, `POST /guest/register`).
 * It lives in `Tokens` under the `registration` kind, keyed by the hash of the visitor's conversation
 * ARN, so one visit has one registration; it is never keyed or found by an email. It holds the visitor's
 * AppInstanceUser ARN, their conversation's ARN, the structured fields they entered, the key of the one
 * claim currently able to redeem it, and its state (`open`, then `claimed`). It expires 30 days after it
 * was written if nobody claims it.
 *
 * A claim is a `claim` token (`lib/tokens.ts`): 256 bits, single-use, carried only in the sign-in link
 * emailed to the address the visitor registered, and redeemed by the account that signs in from it
 * (`POST /upgrade/claim`).
 *
 * WHERE A VISIT BECOMES A NEW ACCOUNT (a bind, or a claim whose account the claim link made), the visit is a reference on the
 * person's record (`recordVisit`), written before the visitor classification's creator names `visit-became-person` to its router
 * (`nameVisitEvent`). The visitor assistant's `chat-onboarding` workflow on it hands the onboarding off, as typed fields, into
 * the person's own conversation at the account's classification. Nothing of the visit is copied into a conversation. The visitor's
 * conversation is then deleted (`retireVisit`). A person who already had an account carries nothing over: their visit is deleted
 * at once.
 */
import { InvokeCommand } from '@aws-sdk/client-lambda';
import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import { readTokenRecord, tokenKey, type TokenRecord } from './tokens.js';
import type { VisitPath } from './event-workflow.js';

type Sender = { send(command: unknown): Promise<any> };

import { REGISTRATION_DAYS } from './registration-window.js';
export { REGISTRATION_DAYS };

/**
 * The tag a conversation a claim or a bind opened before the person's `visit` record existed carries, naming the visitor's
 * conversation it was opened from. Nothing writes it now; erasure and export still follow it for those conversations.
 */
export const UPGRADE_SOURCE_TAG = 'upgradedFrom';
/** The tag naming the visitor's AppInstanceUser, whose messages erasure removes from that conversation. */
export const UPGRADE_SOURCE_PERSON_TAG = 'upgradedFromPerson';

/**
 * The structured fields a visitor registers, each bounded. A name is required; nothing is an address or a number, because
 * these fields are written to a new person's own profile when their claim is redeemed (DESIGN-PROCESSES section 14.2).
 * `kind` is the contact form's declared kind (`recruiter`, `client`, `general`, as the platform wrote it on the
 * message), and `reason` is why the visitor reached out, in their own words.
 */
export interface RegistrationFields {
  name: string;
  company?: string;
  role?: string;
  note?: string;
  kind?: string;
  reason?: string;
}

type TextField = Exclude<keyof RegistrationFields, 'kind'>;
const LIMITS: Record<TextField, number> = { name: 80, company: 120, role: 80, note: 600, reason: 600 };

/** A contact form's kind: the id the deployment declares (`[a-z][a-z0-9-]*`), never free text. */
const CONTACT_KIND = /^[a-z][a-z0-9-]{0,39}$/;

/** Control characters out, whitespace collapsed, bounded. */
function clean(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  // eslint-disable-next-line no-control-regex
  const out = v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return out || undefined;
}

/** The registration fields a request carries, or null when it carries no usable name. Unknown fields are dropped. */
export function registrationFieldsOf(raw: unknown): RegistrationFields | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const name = clean(r.name, LIMITS.name);
  if (!name) return null;
  const out: RegistrationFields = { name };
  for (const k of ['company', 'role', 'note', 'reason'] as const) {
    const v = clean(r[k], LIMITS[k]);
    if (v) out[k] = v;
  }
  if (typeof r.kind === 'string' && CONTACT_KIND.test(r.kind)) out.kind = r.kind;
  return out;
}

/**
 * THE NUMBER A VISITOR GAVE (a contact route, like the address): its E.164 form, else null. It is kept on the registration record beside the address and never in `fields`, so it
 * never reaches the person's profile as a registered field. It is shown to the operator who
 * approves the registration, and it reaches the customer's account only once the person has verified it.
 */
export function registrationPhoneOf(raw: unknown, country?: string): string | null {
  if (typeof raw !== 'string' || raw.length > 40) return null;
  // READ AS PEOPLE WRITE NUMBERS, by the standard rules (libphonenumber): "(206) 555-0100", "206.555.0100" and
  // "+1 206 555 0100" are each one number. A DECLARED COUNTRY (`guest.registration.phoneCountry`) is the one country a
  // number may be in: a number without + and a country code is read in it, and a number in any other country is refused,
  // one that shares its calling code included (a Canadian number is not a US one). With none declared, any valid
  // international number is one. What is kept is the E.164 form.
  const declared = country && /^[A-Z]{2}$/.test(country) ? (country as CountryCode) : undefined;
  const parsed = parsePhoneNumberFromString(raw, declared);
  if (!parsed?.isValid()) return null;
  if (declared && parsed.country !== declared) return null;
  return /^\+[1-9]\d{6,14}$/.test(parsed.number) ? parsed.number : null;
}

/**
 * THE ADDRESS THE CLAIM EMAIL GOES TO (B6): a delivery route the visitor typed, for that one email, and
 * never a key. Nothing is found or joined by it (K2): the claim token in the email's link is what carries
 * the visit, to whichever account signs in from it. Null when it is not one plausible address.
 */
export function registrationAddressOf(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const v = raw.trim();
  return v.length <= 254 && /^[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+$/.test(v) ? v : null;
}

/** The sparse index of registrations waiting for an operator, on `Tokens` when approval is declared `admin`. */
export const REGISTRATIONS_AWAITING_APPROVAL = 'registrationsAwaitingApproval';
/** The attribute that index is keyed on: set while a registration waits, removed when it is approved. */
export const APPROVAL_QUEUE_ATTRIBUTE = 'approvalQueue';
/** Its one value: the queue a waiting registration is in. */
export const AWAITING_APPROVAL_QUEUE = 'awaiting';

/** Whether a registration on the index still waits: unexpired, and awaiting approval or left by an approval that ran out. */
export const isRegistrationWaiting = (r: { expiresAt?: unknown; status?: unknown; approvingUntil?: unknown }, now: number): boolean =>
  Number(r.expiresAt) > now && (r.status === 'awaiting-approval' || (r.status === 'approving' && Number(r.approvingUntil) < now));

/**
 * WHAT THE ADMIN ASSISTANT MAY READ OF A WAITING REGISTRATION (DESIGN-ADMIN-AGENT-NOTIFICATIONS 5.1): who and what, and the
 * attributes that decide whether it still waits, never `deliverTo` or `phone`. Its role's Query on the index is limited to these
 * by IAM (`dynamodb:Attributes`), and the turn's read names them.
 */
export const ADMIN_ASSISTANT_REGISTRATION_ATTRIBUTES = [
  'pk', APPROVAL_QUEUE_ATTRIBUTE, 'createdAt', 'registrationId', 'fields', 'expiresAt', 'status', 'approvingUntil',
] as const;

/** The registration record's key: one per visitor conversation. */
export const registrationKeyOf = (guestChannelArn: string): string => tokenKey('registration', guestChannelArn);

/** The registration record of the visitor's conversation, or null. Unreadable is a throw. */
export function readVisitRegistration(doc: Sender, tokensTable: string, guestChannelArn: string): Promise<TokenRecord | null> {
  return readTokenRecord(doc, tokensTable, registrationKeyOf(guestChannelArn));
}

// ── THE VISITOR'S CONVERSATION: ITS EVENTS, THEN ITS DELETION ─────────────────────────────────────

/**
 * What the visitor classification's creator is asked about the visitor's conversation (`create-conversation-at-classification.ts`),
 * each on a conversation of its own classification only, of the visitor type:
 *
 *  - `registered` names the `registered` event to its router, the visitor as its person, once the registration is written;
 *  - `became-person` names `visit-became-person`, the new account as its person, where the visit became a new account, after the
 *    person's record names the visit (`recordVisit`), and answers once the router's run returns, so a hand-off is put first;
 *  - `retire` deletes the conversation.
 */
export interface VisitRequest {
  kind: 'registered' | 'became-person' | 'retire';
  classification: string;
  channelArn: string;
  /** `registered` and `became-person`: the event's person, resolved by the caller from its own records, never from a body. */
  personArn?: string;
  /** `registered` and `became-person`: how the visit became a person. */
  path?: VisitPath;
}

async function invokeCreator(lambda: Sender, creator: string, request: unknown): Promise<Record<string, unknown> | null> {
  const invoked = await lambda.send(new InvokeCommand({
    FunctionName: creator,
    InvocationType: 'RequestResponse',
    Payload: new TextEncoder().encode(JSON.stringify(request)),
  }));
  return invoked?.FunctionError ? null : JSON.parse(new TextDecoder().decode(invoked?.Payload));
}

/**
 * NAME A VISIT'S EVENT through the visitor classification's creator: true when the router ran a workflow on it. Never throws, and
 * false never stops a sign-in or a deletion (tenet D5): the refusal is logged by the creator and the router, and nothing crosses.
 */
export async function nameVisitEvent(
  lambda: Sender, guestCreator: string,
  request: { kind: 'registered' | 'became-person'; classification: string; channelArn: string; personArn: string; path: VisitPath },
): Promise<boolean> {
  return (await visitEventOutcome(lambda, guestCreator, request)) === 'ran';
}

/**
 * WHAT NAMING A VISIT'S EVENT CAME TO: `ran`, a run started; `no-run`, the router answered and nothing runs on it (no workflow is
 * attached, which a retry does not change); `gone`, the visitor's conversation is no longer a visit (already carried over and
 * deleted, or lapsed); `failed`, no answer, which the same call may retry.
 */
export async function visitEventOutcome(
  lambda: Sender, guestCreator: string,
  request: { kind: 'registered' | 'became-person'; classification: string; channelArn: string; personArn: string; path: VisitPath },
): Promise<'ran' | 'no-run' | 'gone' | 'failed'> {
  try {
    const answer = await invokeCreator(lambda, guestCreator, request satisfies VisitRequest);
    if (answer?.ok === true) return answer.ran === true ? 'ran' : 'no-run';
    console.warn('[Upgrade] the visit\'s event started no run', { kind: request.kind, why: String(answer?.error || answer?.code || 'no answer') });
    return answer?.code === 'NOT_A_VISIT' ? 'gone' : 'failed';
  } catch (err) {
    console.warn('[Upgrade] the visit\'s event could not be named', { kind: request.kind, why: (err as { name?: string })?.name || 'error' });
    return 'failed';
  }
}

/**
 * DELETE THE VISITOR'S CONVERSATION (P-12) once its visit is a reference on the person, or at once for a person who already had an
 * account. Best-effort: a conversation that cannot be deleted lapses on its own expiration (two days after its last message), so a
 * failure here is logged and never undoes a sign-in. True when it is gone.
 */
export async function retireVisit(lambda: Sender, guestCreator: string, request: { classification: string; channelArn: string }): Promise<boolean> {
  try {
    const answer = await invokeCreator(lambda, guestCreator, { kind: 'retire', ...request } satisfies VisitRequest);
    if (answer?.ok === true) return true;
    console.warn('[Upgrade] the visitor\'s conversation was not deleted; it lapses on its expiration', { why: String(answer?.error || 'no answer') });
    return false;
  } catch (err) {
    console.warn('[Upgrade] the visitor\'s conversation was not deleted; it lapses on its expiration', { why: (err as { name?: string })?.name || 'error' });
    return false;
  }
}
