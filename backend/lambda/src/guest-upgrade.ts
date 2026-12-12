/**
 * PATH B: A VISITOR REGISTERS, AND THE ACCOUNT THAT SIGNS IN FROM THE EMAILED LINK CARRIES THE VISIT OVER
 * (PLAN §16.6, P-12, B6, FR26).
 *
 * Two routes on `PersonApi` and two operations for the admin console, one function in `Conversations`, the
 * writer of the `registration` and `claim` kinds in `Tokens` (A8: its grant carries `dynamodb:LeadingKeys`
 * on those two kinds alone). A visitor never opts in to keeping their visit: registering is the whole act,
 * and the sign-in from the link carries it over with nothing else to click.
 *
 * ── `POST /guest/register` (a guest token) ───────────────────────────────────────────────────────
 *
 * The edge admits a guest token here (`GUEST_ROUTES`) and this handler admits a guest and nobody else.
 * The visitor's conversation is the one their signed token names (`ch`), never the body's. The body's
 * structured fields (`lib/upgrade.ts`) are written to the visitor's one registration record, with the
 * address its sign-in link goes to, which is a delivery route and never a key (K2). Then, as the guest
 * issuer declares (`guest.registration.approval`, `lib/config/issuers.ts`):
 *
 *  - `none`: a fresh claim token is issued, any claim issued for the visit before is revoked, and the claim
 *    email is sent at once (the transactional `claim` kind, in the visit's assistant's words): its link is
 *    the chat app's sign-in carrying the token in its fragment. The address is not stored.
 *  - `admin`: the registration waits, holding the address, until an operator approves it (below); no claim
 *    exists yet.
 *
 * The answer never carries the claim token: the token is the link, and the link goes only to the address.
 * Refused once the registration is claimed.
 *
 * ── `POST /upgrade/claim` (a signed-in person) ───────────────────────────────────────────────────
 *
 * Made by the chat app on its own once a person signs in from the link (`settlePendingUpgrade`). An
 * ordinary person: the edge and `callerPerson` refuse a guest and a host
 * assertion. Never answered from the authorizer cache (`UNCACHED_ROUTES`), since it consumes a single-use
 * token. The claim is found by its token's hash and nothing else, never by an email. In this order:
 *
 *  1. The claim and its registration are read: the claim unconsumed and unexpired, the registration open,
 *     unexpired, and naming this claim as its current one.
 *  2. The account's clearance reaches the classification of the person's own type a visit lands in (`claimTargetOf`):
 *     refused otherwise, with nothing consumed, since that conversation would be one they could not read.
 *  3. The claim is redeemed (one conditional update).
 *  4. A NEW PERSON (DESIGN-PROCESSES section 14.2): the claim link made this account (`claimAccount`), for the address the
 *     caller signed in with. Their record names the visit (`recordVisit`), what they registered is written to their profile
 *     as its facts, and the visitor classification's creator names `visit-became-person` to its router, whose
 *     `chat-onboarding` workflow hands the onboarding off into the person's own conversation. A hand-off refused or not put
 *     is logged, and the claim goes on. AN EXISTING PERSON carries nothing over: nothing is written and nothing is named.
 *  5. The registration is marked `claimed` and names the account.
 *  6. The visitor's conversation is deleted (`retireVisit`). The visitor's AppInstanceUser is untouched: it
 *     lapses on its own expiration (P-12).
 *
 * The answer names the person's own conversation at that classification, which the hand-off opens for a new person.
 *
 * ── THE CONSOLE'S TWO OPERATIONS (`op`), invoked by the admin backend ────────────────────────────
 *
 * `admin-list-registrations` and `admin-approve-registration` are direct invocations, never a gateway
 * request: the admin backend's function (`admin-registrations.ts`) is the one principal granted the invoke,
 * behind its own IAM-authorized `AdminApi` routes (`approve-registrations`).
 *
 * A waiting registration carries a `revision`, fresh on every write of it, so a visitor who registers again
 * while it waits changes it. The listing returns it, and an approval names the revision the operator saw: an
 * approval of fields or an address the operator was not shown is refused (`REGISTRATION_CHANGED`) and sends
 * nothing. Approving runs in this order, so two approvals at once send one link:
 *
 *  1. One conditional update moves the record from `awaiting-approval` to `approving`, matching its id and
 *     revision, under a lease (`APPROVING_LEASE_SECONDS`) and an attempt id. Only one approval wins it.
 *  2. The claim is issued and the email sent to the address the registration held.
 *  3. Sent: the record opens, naming its claim, and the address is forgotten (conditional on the attempt).
 *     Not sent: the claim is revoked and the record returns to `awaiting-approval` (conditional on the
 *     attempt), so it can be approved again (`CLAIM_EMAIL_UNSENT`).
 *
 * A record whose lease lapsed (the function stopped between 1 and 3) counts as waiting again: a claim issued
 * under it never redeems, since the registration does not name it.
 *
 * ── THE REGISTERED NUMBER, VERIFIED ON THE ACCOUNT (`guest.registration.phoneVerification`) ─────────────
 *
 * A number a visitor registered with is never trusted as given: it reaches the account that claimed the
 * registration only once that account proves it holds the phone. Both routes are a signed-in person's, and act
 * only on a registration that person claimed (`claimedBy`), found
 * by its visit (the claim's `sourceChannelArn`), while it is unexpired and its number is not yet verified.
 *
 *  - `POST /upgrade/phone/call` issues a one-time code (`issueStepUpCode`: six digits, a salted hash under a
 *    TTL, at most `MAX_CODES_PER_WINDOW` a window) and calls the number the registration holds and says the code,
 *    from a number that carries no conversation: an AWS End User Messaging voice number (`SendVoiceMessage`, at most
 *    `VERIFY_CALLS_PER_NUMBER_PER_DAY` calls a number a day, counted here), or a twilio connector's verification number
 *    through its sender's `verify` alias, which reads the number itself and counts its own calls.
 *  - `POST /upgrade/phone/text`, where the End User Messaging number is declared to text (`text: true`), issues the same code
 *    and texts it from that number (`SendTextMessage`, transactional) instead, under the same caps, so the person chooses a text
 *    or a call. The claim's answer names the ways the deployment offers (`phoneBy`).
 *  - `POST /upgrade/phone/confirm` checks the code (`verifyStepUpCode`: counted before compared, constant
 *    time, burned after `MAX_CODE_ATTEMPTS`). The right one writes the number to the account's own Cognito pool
 *    as `phone_number` with `phone_number_verified`, the one place a number on record is read from
 *    (`Directory.contactFor`), and then removes it from the registration. The platform keeps no copy.
 *
 * CONSENT RIDES WITH THE NUMBER. A visitor who gives a number may tick, per channel the deployment offers (texts, calls),
 * that it may reach them; nothing is ticked for them and nothing requires it. The registration keeps which channels and the
 * version of the declared wording (`phoneConsent`), never the words themselves from the request, and once the number is
 * verified on the account each channel's consent is recorded on the account's preferences for that number
 * (`recordSmsConsent`, surface `widget-registration`, wording `widget.contact.consent.<route>@<version>`), at the time the
 * visitor gave it. Where the deployment has no number salt to key a consent by, nothing is recorded and the number is still
 * verified. The consent goes with the number: declined, expired or erased, it goes too.
 *
 * An account whose issuer is not a Cognito pool has nowhere its number can be kept, and is refused
 * (`NO_POOL_FOR_NUMBER`) before anything is called.
 */
import { poolAdapter } from './lib/issuer-seams.js';
import { resolveConversationCreatorArn } from './lib/conversation-creator-arn.js';
import { randomUUID } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { recordVisit } from './lib/user-profile-client.js';
import { ownConversationArnOf } from './lib/visit-landing.js';
import { personIdFromArn } from './lib/person-arn.js';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { defaultProfileRegistry as profiles } from '../../lib/profile-registry';
import { claimTargetOf, GUEST_VISITOR_TYPE, typeAdmitsIssuers } from '../../lib/config/conversation-types';
import { isGuestIssuer, type RegistrationApproval } from '../../lib/config/issuers';
import { callerHolder, callerPerson, edgeCallerOf } from './lib/auth.js';
import { callerStillCleared } from './lib/conversation-access.js';
import { newPlatformToken, putToken, readTokenRecord, redeemToken, sha256Hex, tokenKey, tokenRecordOf, type TokenRecord } from './lib/tokens.js';
import {
  APPROVAL_QUEUE_ATTRIBUTE, nameVisitEvent, visitEventOutcome, REGISTRATIONS_AWAITING_APPROVAL, AWAITING_APPROVAL_QUEUE, isRegistrationWaiting, REGISTRATION_DAYS, registrationAddressOf, registrationFieldsOf, registrationPhoneOf, registrationKeyOf, retireVisit,
  type RegistrationFields,
} from './lib/upgrade.js';
import { responder, type HttpResult } from './lib/http-response.js';
import { recordFunnelStage, type FunnelSink } from './lib/funnel.js';
import { invokeTransactionalMail, type TransactionalMail } from './lib/transactional-mail.js';
import { userArnFor } from './lib/person-arn.js';
import { postAdminNotice, type AdminNotice } from './lib/admin-notice.js';
import { registrationNoticeOf } from './lib/registration-notice.js';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { AdminCreateUserCommand, AdminUpdateUserAttributesCommand, CognitoIdentityProviderClient } from '@aws-sdk/client-cognito-identity-provider';
import { abuseTableStepUpStore, issueStepUpCode, verifyStepUpCode, type StepUpRoute, type StepUpStore } from './lib/relayed-step-up.js';
import { callToVerify, TwilioCallFailed } from './lib/telephony/twilio-rest.js';
import { VERIFY_CALLS_PER_NUMBER_PER_DAY, verifyCallsKey } from './lib/telephony/twilio-sender-callers.js';
import { PinpointSMSVoiceV2Client, SendTextMessageCommand, SendVoiceMessageCommand } from '@aws-sdk/client-pinpoint-sms-voice-v2';
import { createHash } from 'crypto';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { readSecret } from './lib/guest-abuse.js';
import { recordSmsConsent, type PhoneRoute } from './lib/notice-preferences.js';
import { numberHash } from './lib/telephony/telephony-keys.js';
import { bySubjectOrUsername } from './lib/cognito-pool-directory.js';
import { templateLine } from './lib/message-lines.js';

type Sender = { send(command: unknown): Promise<any> };

const http = responder({ origin: { fixed: '*' }, allowHeaders: '*' });

/** How many times one visit may register (each one a sign-in link emailed, now or on approval). */
export const MAX_CLAIM_EMAILS_PER_VISIT = 5;

export const REGISTER_ROUTE = '/guest/register';
export const CLAIM_ROUTE = '/upgrade/claim';
export const CLAIM_ACCOUNT_ROUTE = '/upgrade/claim/account';
/** How many one-time passwords one claim may ask for: each is an email, so a link cannot be used to mail anyone at will. */
export const MAX_ACCOUNT_REQUESTS_PER_CLAIM = 3;
export const PHONE_CALL_ROUTE = '/upgrade/phone/call';
export const PHONE_CONFIRM_ROUTE = '/upgrade/phone/confirm';
export const PHONE_TEXT_ROUTE = '/upgrade/phone/text';
/** How a verification code reaches a registered number. */
export type CodeBy = 'call' | 'text';
/** The transport a phone verification code's route is keyed under: its own, so it releases nothing a text or call would. */
export const PHONE_VERIFY_VIA = 'phone-verify';

const AWAITING = AWAITING_APPROVAL_QUEUE;

/**
 * How long an approval holds a registration in `approving`: longer than the function's own timeout (28 s,
 * `conversations-stack.ts`), so a hold lapses only once the approval that took it can no longer act.
 */
export const APPROVING_LEASE_SECONDS = 120;

export interface UpgradeDeps {
  doc?: Sender;
  lambda?: Sender;
  tokensTable?: string;
  appInstanceArn?: string;
  /** A classification's creator, by classification. */
  creators?: Record<string, string>;
  /** The guest classification's creator, which names the visit's events and retires the visitor's conversation. */
  guestCreator?: string;
  /** The guest classification, which that creator serves. */
  guestClassification?: string;
  /** Whether a registration waits for an operator (`guest.registration.approval`). Default the env. */
  approval?: RegistrationApproval;
  /** The chat app's origin, where the sign-in link lands. */
  appUrl?: string;
  /** The claim email's hand-off to `Notifications`, which sends it. Default `invokeTransactionalMail`. */
  mail?: (m: TransactionalMail) => Promise<boolean>;
  now?: () => number;
  /** Where the funnel's stages are archived (B12). Default the archive. */
  funnel?: FunnelSink;
  /** Raises an admin notice on the admin notice bus (DESIGN-EVENT-TARGETS 13.11). Default `postAdminNotice`. */
  raise?: (notice: AdminNotice) => Promise<boolean>;
  /** The one country a registered number may be in, and is read in without a country code (`REGISTRATION_PHONE_COUNTRY`, ISO 3166 alpha-2). */
  phoneCountry?: string;
  /** What rings a registered number (`PHONE_VERIFICATION`): an End User Messaging number, or a twilio connector's sender. Absent: no verification. */
  phoneVerification?: PhoneVerifier | null;
  /** The phone verification codes' store. Default the abuse-controls table (`ABUSE_CONTROLS_TABLE`). */
  codes?: StepUpStore;
  /** Has a twilio connector's sender ring the registration's number with its line. Default `callToVerify`. */
  ring?: (account: { accountSid: string; sender: string }, a: { visit: string; member: string; line: string }) => Promise<string>;
  /** Says the line in a call from an End User Messaging number to a number. Default `SendVoiceMessage`. */
  speak?: (from: string, to: string, line: string) => Promise<string>;
  /** Texts the line from an End User Messaging number to a number. Default `SendTextMessage`. */
  text?: (from: string, to: string, line: string) => Promise<string>;
  /** The ways the claim's answer offers to send a code (`PHONE_VERIFICATION_OFFER`). Default the env, else what `phoneVerification` sends. */
  phoneOffer?: CodeBy[];
  /** The consent the deployment declares (`REGISTRATION_CONSENT`): a registration's consent names this version and these channels. */
  declaredConsent?: PhoneConsent | null;
  /** The preferences table a registered consent is recorded on (`NOTICE_PREFERENCES_TABLE`). */
  preferencesTable?: string;
  /** The salt numbers are keyed by on a person's preferences (`SMS_CONSENT`); null where the deployment keys none. */
  consentSalt?: () => Promise<string | null>;
  /** Writes a verified number to the account's own pool subject. Default `AdminUpdateUserAttributes`. */
  writeNumber?: (poolId: string, subject: string, number: string) => Promise<void>;
  /** The pools a claim may make an account in (`PASSWORD_ACCOUNT_POOLS`): another pool's issuers that declare `signIn.password`. */
  accountPools?: AccountPool[];
  /** Makes the account, its one-time password emailed by the pool. Default `createPoolAccount`. */
  createAccount?: (pool: string, email: string, name: string) => Promise<'created' | 'exists'>;
  /** Whether a pool already holds a person with this address, however they signed up there. Default `poolHoldsEmail`. */
  holdsEmail?: (pool: string, email: string) => Promise<boolean>;
  /** Records the visit on a new person's record. Default `recordVisit`. */
  recordVisit?: typeof recordVisit;
  /** The user-profile table a new person's registered fields are written to (`USER_PROFILE_TABLE`). */
  profileTable?: string;
}

let defaultDoc: Sender | null = null;
let defaultLambda: Sender | null = null;
const docOf = (d: UpgradeDeps): Sender => d.doc ?? (defaultDoc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } }));
const lambdaOf = (d: UpgradeDeps): Sender => d.lambda ?? (defaultLambda ??= new LambdaClient({}));
const tableOf = (d: UpgradeDeps): string => d.tokensTable ?? process.env.TOKENS_TABLE ?? '';
const instanceOf = (d: UpgradeDeps): string => d.appInstanceArn ?? process.env.APP_INSTANCE_ARN ?? '';
const approvalOf = (d: UpgradeDeps): RegistrationApproval => d.approval ?? (process.env.REGISTRATION_APPROVAL === 'admin' ? 'admin' : 'none');
const appUrlOf = (d: UpgradeDeps): string => (d.appUrl ?? process.env.APP_URL ?? '').replace(/\/+$/, '');
const guestClassificationOf = (d: UpgradeDeps): string => d.guestClassification ?? process.env.GUEST_CLASSIFICATION ?? '';
/**
 * WHAT RINGS A REGISTERED NUMBER: an AWS End User Messaging voice number by its id, or a twilio connector's sender by its `verify`
 * alias. Either way a number that carries no conversation, so a code call is never mistaken for the conversation's line.
 */
export type PhoneVerifier = ({ via: 'end-user-messaging'; from: string; text?: boolean } | { via?: 'twilio'; accountSid: string; sender: string })
  & { destinations?: string[]; callsPerDay?: number };
/** A verification call's caps beside the deployment's own: one number, and one account, a day. */
export const VERIFY_CALLS_PER_ACCOUNT_PER_DAY = 3;
function phoneVerificationOf(d: UpgradeDeps): PhoneVerifier | null {
  if (d.phoneVerification !== undefined) return d.phoneVerification;
  try {
    const c = JSON.parse(process.env.PHONE_VERIFICATION || '') as { via?: unknown; from?: unknown; text?: unknown; accountSid?: unknown; sender?: unknown; destinations?: unknown; callsPerDay?: unknown };
    // NO DESTINATIONS, NO CALLS: a declaration that names none reaches nobody rather than everybody.
    const destinations = Array.isArray(c.destinations) ? c.destinations.filter((p): p is string => typeof p === 'string' && /^\+[1-9]\d{0,5}$/.test(p)) : [];
    if (!destinations.length) return null;
    const reach = { destinations, callsPerDay: Number.isInteger(c.callsPerDay) && (c.callsPerDay as number) > 0 ? (c.callsPerDay as number) : 20 };
    if (c.via === 'end-user-messaging') return typeof c.from === 'string' && c.from ? { via: 'end-user-messaging', from: c.from, ...(c.text === true ? { text: true } : {}), ...reach } : null;
    return typeof c.accountSid === 'string' && typeof c.sender === 'string' && c.accountSid && c.sender ? { via: 'twilio', accountSid: c.accountSid, sender: c.sender, ...reach } : null;
  } catch {
    return null;
  }
}
/**
 * THE WAYS A CLAIM'S ANSWER OFFERS TO SEND A CODE: the claim function holds no sender, so it reads the ways alone
 * (`PHONE_VERIFICATION_OFFER`). None declared: no offer, and the number goes with the registration.
 */
function phoneOfferOf(d: UpgradeDeps): CodeBy[] {
  if (d.phoneOffer) return d.phoneOffer;
  if (d.phoneVerification !== undefined) {
    const v = d.phoneVerification;
    return !v ? [] : v.via === 'end-user-messaging' && v.text ? ['text', 'call'] : ['call'];
  }
  try {
    const ways = JSON.parse(process.env.PHONE_VERIFICATION_OFFER || '') as unknown;
    return Array.isArray(ways) ? (['text', 'call'] as const).filter((w) => ways.includes(w)) : [];
  } catch {
    return [];
  }
}

/** A classification's creator, from the caller's deps or found by its key at call time (`resolveConversationCreatorArn`). */
async function creatorOf(d: UpgradeDeps, classification: string): Promise<string> {
  if (d.creators) return d.creators[classification] ?? '';
  return (await resolveConversationCreatorArn(classification)) ?? '';
}
/** The visitor classification's creator, which names the visit's events and retires the visit. */
async function guestCreatorOf(d: UpgradeDeps): Promise<string> {
  if (d.guestCreator !== undefined) return d.guestCreator;
  const visitor = guestClassificationOf(d);
  return visitor ? creatorOf({ ...d, creators: undefined }, visitor) : '';
}

const refuse = (status: number, code: string, message: string): HttpResult => http.error(status, message, undefined, code);

function bodyOf(event: any): Record<string, unknown> | null {
  try {
    const parsed = event?.body ? JSON.parse(event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : {};
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const nameOf = (err: unknown): string => (err as { name?: string })?.name || '';

// ── THE CLAIM AND ITS EMAIL ──────────────────────────────────────────────────────────────────────

/** The sign-in link a claim rides in: the chat app, with the token in the fragment no server receives. */
export function claimLinkOf(appUrl: string, claimToken: string): string {
  return `${appUrl}/#claim=${encodeURIComponent(claimToken)}`;
}

/**
 * THE ONE EMAIL: the account's sign-in link, to the address the visitor registered, as the transactional
 * `claim` kind, in the words of the visit's assistant. No reply address: a reply would post as the visitor.
 * Handed to `Notifications`, which sends it (`lib/transactional-mail.ts`). True when it was sent.
 */
function sendClaimEmail(
  args: { personArn: string; channelArn: string; address: string; name: string; link: string },
  d: UpgradeDeps,
): Promise<boolean> {
  return (d.mail ?? invokeTransactionalMail)({ mail: 'claim', ...args });
}

/** Revoke a claim shown before, so only the latest redeems. A claim already used or revoked is left alone. */
async function revokeClaim(doc: Sender, table: string, claimKey: unknown, now: number, why: string): Promise<void> {
  if (typeof claimKey !== 'string' || !claimKey) return;
  await doc.send(new UpdateCommand({
    TableName: table,
    Key: { pk: claimKey },
    UpdateExpression: 'SET consumedAt = :now, revokedBy = :why',
    ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(consumedAt)',
    ExpressionAttributeValues: { ':now': now, ':why': why },
  })).catch((err: unknown) => {
    if (nameOf(err) !== 'ConditionalCheckFailedException') throw err;
  });
}

interface RegistrationFacts { pk: string; channelArn: string; personArn: string; issuer: string; expiresAt: number; fields: RegistrationFields }

/**
 * The key of the address a claim's link was sent to: a hash, so the claim holds no address, and an account is made from the claim
 * only for the inbox that received its link (`claimAccount`).
 */
export const claimAddressKeyOf = (address: string): string => sha256Hex(`claim-address
${address.trim().toLowerCase()}`);

/** A fresh claim for a registration, written to the store, bound to the address its link goes to. The token is returned once. */
async function issueClaim(doc: Sender, table: string, reg: RegistrationFacts, address: string): Promise<{ claimToken: string; claimKey: string }> {
  const claimToken = newPlatformToken();
  const record = tokenRecordOf('claim', claimToken, { channelArn: reg.channelArn, personArn: reg.personArn, issuer: reg.issuer, expiresAt: reg.expiresAt, registrationKey: reg.pk, addressKey: claimAddressKeyOf(address) });
  await putToken(doc, table, record);
  return { claimToken, claimKey: record.pk };
}

/** The claim's email, to the registered address. */
function sendClaimFor(reg: RegistrationFacts, address: string, claimToken: string, d: UpgradeDeps): Promise<boolean> {
  return sendClaimEmail({ personArn: reg.personArn, channelArn: reg.channelArn, address, name: reg.fields.name, link: claimLinkOf(appUrlOf(d), claimToken) }, d);
}

// ── REGISTER ─────────────────────────────────────────────────────────────────────────────────────

export async function register(event: any, d: UpgradeDeps = {}): Promise<HttpResult> {
  const caller = await callerPerson(event, { guest: true });
  if (!caller || !isGuestIssuer(caller.issuer)) return refuse(403, 'GUEST_ONLY', 'a registration is made from a visitor\'s own conversation');
  const target = claimTargetOf(GUEST_VISITOR_TYPE, (c) => profiles.grantsFor(c));
  if (!target) return refuse(403, 'CLAIM_NOT_DECLARED', 'this deployment declares no registration for a visitor');
  const table = tableOf(d);
  const appInstanceArn = instanceOf(d);
  if (!table || !appInstanceArn || !appUrlOf(d)) return refuse(500, 'SERVER_MISCONFIG', 'the token store or the chat app is not configured');
  const channelId = typeof edgeCallerOf(event)?.claims?.ch === 'string' ? String(edgeCallerOf(event)!.claims.ch) : '';
  if (!channelId || !/^[A-Za-z0-9_-]{1,64}$/.test(channelId)) return refuse(403, 'GUEST_NO_CONVERSATION', 'the guest token names no conversation');
  const channelArn = `${appInstanceArn}/channel/${channelId}`;
  const personArn = caller.personArn ?? userArnFor(appInstanceArn, caller.personId);
  const body = bodyOf(event);
  const fields = registrationFieldsOf(body?.fields);
  const address = registrationAddressOf(body?.email);
  if (!fields || !address) return refuse(400, 'REGISTRATION_INVALID', 'a registration carries a name, and the address its sign-in link is sent to');
  // A NUMBER IS OPTIONAL, and one given that is not a number is refused rather than dropped, so the visitor can correct it.
  const givenPhone = typeof body?.phone === 'string' && body.phone.trim() ? body.phone : undefined;
  const phone = givenPhone === undefined ? null : registrationPhoneOf(givenPhone, d.phoneCountry ?? process.env.REGISTRATION_PHONE_COUNTRY);
  if (givenPhone !== undefined && !phone) return refuse(400, 'REGISTRATION_PHONE_INVALID', 'the phone number is not a valid number in the country the deployment declares, or, with none declared, one international number');
  // A CONSENT NEEDS A NUMBER, names only the channels a number can be reached on, and the declared wording's version.
  const phoneConsent = phoneConsentOf(body?.phoneConsent);
  // THE WORDING ITS VERSION NAMES IS THE DEPLOYMENT'S DECLARED ONE, on channels it declares: a consent never cites words nobody was shown.
  const declared = declaredConsentOf(d);
  const asDeclared = !!phoneConsent && !!declared && phoneConsent.version === declared.version && phoneConsent.routes.every((r) => declared.routes.includes(r));
  if (body?.phoneConsent !== undefined && (!phone || !phoneConsent || !asDeclared)) {
    return refuse(400, 'REGISTRATION_CONSENT_INVALID', 'a consent names its channels (sms, call) and its wording\'s version, beside a phone number');
  }

  const doc = docOf(d);
  const now = Math.floor((d.now ?? Date.now)() / 1000);
  const expiresAt = now + REGISTRATION_DAYS * 86_400;
  const regKey = registrationKeyOf(channelArn);
  const approval = approvalOf(d);
  try {
    const existing = await readTokenRecord(doc, table, regKey);
    if (existing && existing.personArn !== personArn) return refuse(403, 'REGISTRATION_NOT_YOURS', 'this conversation was registered by somebody else');
    if (existing?.status === 'claimed') return refuse(409, 'REGISTRATION_CLAIMED', 'this registration was already claimed');
    // A DECLINED REGISTRATION STAYS DECLINED for this visit: registering again would put it back before the administrator who declined it.
    if (existing?.status === 'rejected') return refuse(409, 'REGISTRATION_REJECTED', 'this registration was declined');
    // AN ANONYMOUS VISITOR TYPES THE ADDRESS, so one visit sends a bounded number of emails: the route is not a
    // relay to arbitrary inboxes. Each visit is already behind the captcha and the per-address start limit.
    const sends = Number(existing?.sends || 0);
    if (sends >= MAX_CLAIM_EMAILS_PER_VISIT) return refuse(429, 'REGISTRATION_LIMIT', 'this visit has sent as many sign-in links as it may');
    const registrationId = typeof existing?.registrationId === 'string' ? existing.registrationId : randomUUID();
    const base: TokenRecord = {
      ...tokenRecordOf('registration', channelArn, { channelArn, personArn, issuer: caller.issuer!.id, expiresAt }),
      registrationId,
      // FRESH ON EVERY WRITE: an approval names the revision its operator saw, so it approves these fields and
      // this address only when they are what the operator was shown.
      revision: randomUUID(),
      fields,
      // KEPT UNTIL THE PERSON VERIFIES IT ON THEIR ACCOUNT, or the record expires, is declined or is erased.
      ...(phone ? { phone } : {}),
      ...(phone && phoneConsent?.routes.length ? { phoneConsent: { ...phoneConsent, at: now } } : {}),
      sourceType: GUEST_VISITOR_TYPE,
      sends: sends + 1,
    };
    // THE VISITOR'S OWN, AND NOT YET CLAIMED: written over only by the visitor who wrote it, and not while an
    // operator's approval holds it to send its link (unless that hold lapsed).
    const put = (item: TokenRecord) => doc.send(new PutCommand({
      TableName: table,
      Item: item,
      ConditionExpression: 'attribute_not_exists(pk) OR (personArn = :p AND (#s IN (:open, :awaiting) OR (#s = :approving AND approvingUntil < :now)))',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ':p': personArn, ':open': 'open', ':awaiting': 'awaiting-approval', ':approving': 'approving', ':now': now },
    }));

    if (approval === 'admin') {
      // HELD FOR AN OPERATOR, with the address the link will go to. No claim exists until it is approved.
      await put({ ...base, status: 'awaiting-approval', deliverTo: address, [APPROVAL_QUEUE_ATTRIBUTE]: AWAITING });
      await revokeClaim(doc, table, existing?.claimKey, now, 're-registered');
      await nameRegistered(channelArn, personArn, d);
      // ONE NOTICE PER ENTRY INTO THE WAIT (13.11): only where the record read before this write was not waiting by the list's own
      // predicate. A visitor registering again while it waits rewrites it and raises nothing.
      if (!existing || !isWaiting(existing, now)) {
        await raiseRegistrationNotice({ registrationId, issuer: caller.issuer!.id, into: target.typeKey, expiresAt }, now, d);
      }
      return http.respond(200, { registrationId, status: 'awaiting-approval', into: target.typeKey });
    }

    // THE CLAIM, THEN THE RECORD NAMING IT, THEN THE EMAIL: a link that arrives always redeems.
    const facts: RegistrationFacts = { pk: regKey, channelArn, personArn, issuer: caller.issuer!.id, expiresAt, fields };
    const { claimToken, claimKey } = await issueClaim(doc, table, facts, address);
    await put({ ...base, status: 'open', claimKey });
    // THE CLAIM ISSUED BEFORE NO LONGER REDEEMS.
    await revokeClaim(doc, table, existing?.claimKey, now, 're-registered');
    // THE LINK IS SENT BEFORE THE EVENT IS NAMED, so a slow run never costs the person their link.
    if (!(await sendClaimFor(facts, address, claimToken, d))) {
      return refuse(503, 'CLAIM_EMAIL_UNSENT', 'the registration is kept, and its sign-in link could not be emailed; register again to resend it');
    }
    await nameRegistered(channelArn, personArn, d);
    // THE FUNNEL (B12): the claim is issued, on the visitor and their conversation's journey.
    await recordFunnelStage({ stage: 'claim_sent', personArn, journeyChannelArn: channelArn }, d.funnel);
    return http.respond(200, { registrationId, status: 'sent', into: target.typeKey });
  } catch (err) {
    if (nameOf(err) === 'ConditionalCheckFailedException') return refuse(409, 'REGISTRATION_CLAIMED', 'this registration changed meanwhile');
    console.error('[GuestUpgrade] registration failed', { err: nameOf(err) });
    return refuse(503, 'REGISTRATION_UNAVAILABLE', 'the registration could not be written');
  }
}

/**
 * THE VISIT'S `registered` EVENT (DESIGN-PROCESSES section 14.1), named by the visitor classification's creator to its router once the
 * registration is written, so the visitor assistant's `chat-onboarding` workflow on it starts the onboarding at the create-account
 * action. Best effort (tenet D5): the registration stands whether or not a run starts, and a repeat registration of one visit is the
 * run it started (its run is keyed by the conversation).
 */
async function nameRegistered(channelArn: string, personArn: string, d: UpgradeDeps): Promise<void> {
  const [guestCreator, guestClassification] = [await guestCreatorOf(d), guestClassificationOf(d)];
  if (!guestCreator || !guestClassification) return;
  await nameVisitEvent(lambdaOf(d), guestCreator, { kind: 'registered', classification: guestClassification, channelArn, personArn, path: 'registered' });
}

/**
 * THE REGISTRATION NOTICE, BEST EFFORT (13.11, tenet D5): the registration stands whether or not the notice is raised. A raise the bus
 * refuses is alarmed by `postAdminNotice` (`admin_notice_unraised`), and a notice the builder refuses is logged by the field's name;
 * the console's Registrations view lists every waiting registration either way.
 */
async function raiseRegistrationNotice(
  fields: { registrationId: string; issuer: string; into: string; expiresAt: number }, now: number, d: UpgradeDeps,
): Promise<void> {
  try {
    const notice = registrationNoticeOf(fields, { guestIssuers: [fields.issuer], conversationTypes: [fields.into], raisedAt: now });
    await (d.raise ?? postAdminNotice)(notice);
  } catch (err) {
    console.warn(JSON.stringify({ _event: 'registration_notice_unbuilt', registrationId: fields.registrationId, reason: (err as Error)?.message }));
  }
}

// ── CLAIM ────────────────────────────────────────────────────────────────────────────────────────

export async function claim(event: any, d: UpgradeDeps = {}): Promise<HttpResult> {
  // A GUEST, A ONE-CONVERSATION PERSON AND A HOST ASSERTION RESOLVE TO NOBODY HERE.
  const caller = await callerPerson(event);
  if (!caller) return refuse(401, 'UNAUTHENTICATED', 'a claim is redeemed by a signed-in account');
  const table = tableOf(d);
  const appInstanceArn = instanceOf(d);
  if (!table || !appInstanceArn) return refuse(500, 'SERVER_MISCONFIG', 'the token store is not configured');
  const personArn = caller.personArn ?? userArnFor(appInstanceArn, caller.personId);
  const body = bodyOf(event);
  const token = typeof body?.claimToken === 'string' ? body.claimToken : '';
  if (!token || token.length > 128) return refuse(400, 'CLAIM_INVALID', 'claimToken is required');
  const target = claimTargetOf(GUEST_VISITOR_TYPE, (c) => profiles.grantsFor(c));
  if (!target) return refuse(403, 'CLAIM_NOT_DECLARED', 'this deployment declares no registration claim');

  const doc = docOf(d);
  const now = Math.floor((d.now ?? Date.now)() / 1000);
  const claimPk = tokenKey('claim', token);

  // 1. THE CLAIM AND ITS REGISTRATION, read before anything is consumed.
  const claimRecord = await readTokenRecord(doc, table, claimPk);
  if (!claimRecord || claimRecord.kind !== 'claim') return refuse(404, 'CLAIM_UNKNOWN', 'no such claim');
  if (claimRecord.consumedAt !== undefined) return refuse(409, 'CLAIM_USED', 'this claim was already used');
  if (!(claimRecord.expiresAt > now)) return refuse(410, 'CLAIM_EXPIRED', 'this claim has expired');
  const registration = await readTokenRecord(doc, table, String(claimRecord.registrationKey || ''));
  if (!registration || registration.kind !== 'registration' || registration.claimKey !== claimPk) return refuse(409, 'CLAIM_USED', 'this claim no longer redeems its registration');
  if (registration.status !== 'open') return refuse(409, 'REGISTRATION_CLAIMED', 'this registration was already claimed');
  if (!(registration.expiresAt > now)) return refuse(410, 'CLAIM_EXPIRED', 'this registration has expired');
  if (registration.personArn === personArn) return refuse(403, 'CLAIM_BY_THE_VISITOR', 'a visitor\'s own session cannot claim their registration');

  // 2. THE ACCOUNT MUST REACH WHAT IT IS ABOUT TO BE GIVEN.
  if (!profiles.holderReaches(callerHolder(event), target.classification)) {
    console.warn('[GuestUpgrade][SecurityEvent] a claim by an account whose clearance does not reach the target; nothing consumed', { target: target.classification });
    return refuse(403, 'NOT_CLEARED_FOR_TARGET', 'this account cannot hold the conversation this claim opens');
  }
  // A claim opens a conversation as the create route does, so it answers to the person's current clearance too.
  const stillCleared = await callerStillCleared(target.classification, personArn);
  if (stillCleared === 'unavailable') return refuse(503, 'UNAVAILABLE', 'your clearance could not be read just now');
  if (stillCleared === 'not-cleared') return refuse(403, 'NOT_CLEARED_FOR_TARGET', 'this account cannot hold the conversation this claim opens');
  // 2b. AND THE TARGET TYPE ADMITS THE ISSUER THEY SIGNED IN THROUGH (T1, FR23), after the clearance check.
  if (!typeAdmitsIssuers(target.typeKey, caller.issuer ? [caller.issuer.id] : [])) {
    console.warn('[GuestUpgrade] a claim by an account of an issuer the target type does not admit; nothing consumed', { target: target.typeKey });
    return refuse(403, 'ISSUER_NOT_ADMITTED', 'conversations of this kind do not admit people who sign in this way');
  }
  const personId = personIdFromArn(personArn) ?? '';
  const ownConversation = personId ? ownConversationArnOf(appInstanceArn, target.classification, personId) : undefined;

  // 3. REDEEMED ONCE. Only a new person's redemption names them on the claim: an account that already existed is joined to nothing of
  // the visit, so nothing of it is left behind that their erasure would not find.
  const newPerson = claimMadeThisAccount(claimRecord, caller.contact.email, caller.issuer?.id);
  const redeemed = await redeemToken(doc, table, 'claim', token, { now, ...(newPerson ? { extra: { claimedBy: personArn } } : {}) });
  if (!redeemed.ok) return refuse(redeemed.reason === 'expired' ? 410 : 409, redeemed.reason === 'expired' ? 'CLAIM_EXPIRED' : 'CLAIM_USED', 'this claim cannot be redeemed');

  // 4. A NEW PERSON'S VISIT CARRIES OVER (DESIGN-PROCESSES section 14.2): only where the claim link made this account, for the
  // address this caller signed in with. Anyone else already had an account, and carries nothing over.
  const lambda = lambdaOf(d);
  const guestCreator = await guestCreatorOf(d);
  const guestClassification = guestClassificationOf(d);
  let handedOff = false;
  let carryFailed = false;
  if (newPerson && personId) {
    // THE RECORD FIRST, so the hand-off never arrives before the reference it is checked against. A record that cannot be
    // written asks for no hand-off: the claim goes on, and nothing crosses.
    const recorded = await (d.recordVisit ?? recordVisit)(personId, { conversation: registration.channelArn, visitor: registration.personArn, classification: target.classification }, new Date(now * 1000))
      .catch((err: unknown) => { console.error('[GuestUpgrade] the visit could not be recorded on the person; nothing crosses', { err: nameOf(err) }); return false; });
    await writeRegisteredFacts(personId, (registration.fields as RegistrationFields | undefined) ?? null, now, d);
    if (guestClassification && !guestCreator) {
      // A DECLARED VISITOR CLASSIFICATION WHOSE CREATOR COULD NOT BE FOUND (its parameter unread or empty) has carried nothing
      // over: the claim is given back, as for any hand-off that did not answer, so the same call carries the visit over on a retry.
      console.error('[GuestUpgrade] the visitor classification\'s creator could not be found; the visit is not carried over', { classification: guestClassification });
      carryFailed = true;
    } else if (guestCreator && guestClassification) {
      const outcome = recorded
        ? await visitEventOutcome(lambda, guestCreator, { kind: 'became-person', classification: guestClassification, channelArn: registration.channelArn, personArn, path: 'registered' })
        : 'failed';
      handedOff = outcome === 'ran';
      carryFailed = outcome === 'failed';
    }
  }
  // A CARRY-OVER THAT FAILED IS NOT SPENT: the claim is given back and the visitor's conversation kept, so the same call carries the
  // visit over on a retry. Only a router that answered (a run, or no workflow attached) settles it.
  if (carryFailed) {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { pk: claimPk },
      UpdateExpression: 'REMOVE consumedAt, claimedBy',
      ConditionExpression: 'claimedBy = :me',
      ExpressionAttributeValues: { ':me': personArn },
    })).catch((err: unknown) => console.error('[GuestUpgrade] a claim whose visit did not carry over could not be given back', { err: nameOf(err) }));
    return refuse(503, 'UNAVAILABLE', 'the visit could not be carried over just now; try the same claim again');
  }

  // 5. THE REGISTRATION IS CLAIMED. A person who already had an account carries nothing over (section 14.2): what the visitor
  // registered, the number and its consent included, is removed from the registration as it is claimed, and the registration does
  // not name them, so it reaches neither their account nor a later call to verify a number, and nothing joins them to the visit.
  await doc.send(new UpdateCommand({
    TableName: table,
    Key: { pk: registration.pk },
    UpdateExpression: newPerson ? 'SET #s = :claimed, claimedAt = :now, claimedBy = :me' : 'SET #s = :claimed, claimedAt = :now REMOVE #fields, #phone, #consent',
    ConditionExpression: '#s = :open',
    ExpressionAttributeNames: { '#s': 'status', ...(newPerson ? {} : { '#fields': 'fields', '#phone': 'phone', '#consent': 'phoneConsent' }) },
    ExpressionAttributeValues: { ':claimed': 'claimed', ':open': 'open', ':now': now, ...(newPerson ? { ':me': personArn } : {}) },
  })).catch((err: unknown) => console.error('[GuestUpgrade] the registration could not be marked claimed', { err: nameOf(err) }));
  // 6. THE VISITOR'S CONVERSATION GOES. Best-effort: it lapses on its own otherwise.
  if (guestCreator && guestClassification) await retireVisit(lambda, guestCreator, { classification: guestClassification, channelArn: registration.channelArn });
  console.log(JSON.stringify({ _auditEvent: 'claim_redeemed', personArn, sourceChannelArn: registration.channelArn, newPerson, handedOff }));
  // THE FUNNEL (B12): on the account, and on the visitor's journey, which the person's visit record names too, so path B is joined
  // by the conversation and never by an address.
  await recordFunnelStage({ stage: 'claim_redeemed', personArn, journeyChannelArn: registration.channelArn }, d.funnel);
  // A REGISTERED NUMBER WAITS FOR THE ACCOUNT TO VERIFY IT, where the deployment sends a code: the answer says so with the last two
  // digits alone and the ways a code can come, so the app can offer them without the number ever leaving the registration.
  const phone = typeof registration.phone === 'string' ? registration.phone : '';
  const offer = phoneOfferOf(d);
  const phoneToVerify = newPerson && phone && offer.length ? { phoneEnding: phone.slice(-2), phoneBy: offer } : {};
  // THE PERSON'S OWN CONVERSATION IS NAMED ONLY WHERE THE HAND-OFF OPENS IT: nothing else opens it, so an account that already
  // existed, or a visit no workflow takes, lands as any sign-in does.
  return http.respond(200, { ...(ownConversation && handedOff ? { conversationArn: ownConversation } : {}), type: target.typeKey, sourceChannelArn: registration.channelArn, carriedOver: newPerson, ...phoneToVerify });
}


/**
 * WHETHER THE CLAIM LINK MADE THE ACCOUNT REDEEMING IT: the claim records that its link made an account and in which issuer
 * (`claimAccount`), and the caller signed in through that issuer with the address the link was sent to. The same address at another
 * issuer is another account, one that already existed. A caller whose session names no address is taken as one who already had an account.
 */
function claimMadeThisAccount(claimRecord: TokenRecord, email: string | null, callerIssuer: string | undefined): boolean {
  if (claimRecord.accountMade !== true || typeof claimRecord.addressKey !== 'string') return false;
  if (typeof claimRecord.accountIssuer !== 'string' || !callerIssuer || callerIssuer !== claimRecord.accountIssuer) return false;
  // THE ADDRESS THE RESOLVER READ for the caller (`callerPerson`), never one read off the token here.
  return typeof email === 'string' && !!email && claimAddressKeyOf(email) === claimRecord.addressKey;
}

/**
 * WHAT A NEW PERSON REGISTERED, WRITTEN TO THEIR OWN PROFILE (DESIGN-PROCESSES section 14.2, decision b): the registered fields as the
 * profile's facts, only where the profile holds none, so the account assistant reads them as it reads any member's profile and asks
 * nothing twice. Best effort (tenet D5): a profile that cannot be written is logged, and the claim goes on.
 */
async function writeRegisteredFacts(personId: string, fields: RegistrationFields | null, now: number, d: UpgradeDeps): Promise<void> {
  const table = d.profileTable ?? process.env.USER_PROFILE_TABLE ?? '';
  if (!fields || !table) return;
  const facts = Object.fromEntries(Object.entries(fields).filter(([, v]) => typeof v === 'string' && v));
  await docOf(d).send(new UpdateCommand({
    TableName: table,
    Key: { personId },
    UpdateExpression: 'SET #facts = :facts, #updatedAt = :now',
    ConditionExpression: 'attribute_not_exists(#facts)',
    ExpressionAttributeNames: { '#facts': 'facts', '#updatedAt': 'updatedAt' },
    ExpressionAttributeValues: { ':facts': facts, ':now': new Date(now * 1000).toISOString() },
  })).catch((err: unknown) => {
    if (nameOf(err) !== 'ConditionalCheckFailedException') console.error('[GuestUpgrade] the registered fields could not be written to the profile', { err: nameOf(err) });
  });
}

// ── AN ACCOUNT FOR A PERSON WHO HAS NONE, FROM THEIR CLAIM LINK ─────────────────────────────────

/** A pool a claim may make an account in, and the issuer its people sign in through. */
export interface AccountPool { issuerId: string; pool: string }

function accountPoolsOf(d: UpgradeDeps): AccountPool[] {
  if (d.accountPools) return d.accountPools;
  try {
    const v = JSON.parse(process.env.PASSWORD_ACCOUNT_POOLS || '[]');
    return Array.isArray(v) ? v.filter((e) => e && typeof e.issuerId === 'string' && typeof e.pool === 'string') : [];
  } catch { return []; }
}

// No quote or backslash: the address is placed in a ListUsers filter string.
const EMAIL = /^[^\s@"\\]{1,64}@[^\s@"\\]{1,190}\.[^\s@"\\]{2,}$/;

/**
 * Whether the pool holds anyone with this address: a password account, or a person who signed up through one of the pool's own
 * providers (LinkedIn, say), whose username is the provider's and not the address, so creating by address would not collide with it.
 */
async function poolHoldsEmail(pool: string, email: string): Promise<boolean> {
  const client = (cognitoClient ??= new CognitoIdentityProviderClient({}));
  // THROUGH THE POOL ADAPTER, the one reader of a pool (`lib/cognito-pool-directory.ts`): every page, so a federated account is found.
  return (await poolAdapter(pool, client).byEmail(email)).length > 0;
}

/**
 * Creates the account in the pool, which emails its one-time password to the address. The address is marked verified because that
 * password reaches only its inbox, and nobody signs in without it. An address the pool already holds is left exactly as it is.
 */
async function createPoolAccount(pool: string, email: string, name: string): Promise<'created' | 'exists'> {
  const client = (cognitoClient ??= new CognitoIdentityProviderClient({}));
  try {
    await client.send(new AdminCreateUserCommand({
      UserPoolId: pool,
      Username: email,
      DesiredDeliveryMediums: ['EMAIL'],
      UserAttributes: [{ Name: 'email', Value: email }, { Name: 'email_verified', Value: 'true' }, { Name: 'name', Value: name }],
    }));
    return 'created';
  } catch (err) {
    if (nameOf(err) === 'UsernameExistsException' || nameOf(err) === 'AliasExistsException') return 'exists';
    throw err;
  }
}

/**
 * `POST /upgrade/claim/account`, unauthenticated: THE CLAIM LINK IS THE CREDENTIAL. A person approved from the widget has no account
 * yet, and the link that opens their conversation asks them to sign in. This answers with an account: one in the pool the claim's
 * conversation admits (`PASSWORD_ACCOUNT_POOLS`), for the address the claim's link was sent to and no other (`addressKey`), whose one-time
 * password the pool emails there. They sign in with it, choose their own password, and the claim is redeemed as before
 * (`POST /upgrade/claim`), by that account.
 *
 * Nothing is consumed: the claim still redeems once, by whoever signs in. Because the address must be the link's own, a link cannot make
 * an account in a stranger's name, mail a stranger, or ask whether a stranger has an account. Each claim asks at most
 * `MAX_ACCOUNT_REQUESTS_PER_CLAIM` times. An address the pool already holds is told to
 * sign in (`exists`), and its account is left as it is.
 */
export async function claimAccount(event: any, d: UpgradeDeps = {}): Promise<HttpResult> {
  const table = tableOf(d);
  if (!table) return refuse(500, 'SERVER_MISCONFIG', 'the token store is not configured');
  const body = bodyOf(event);
  const token = typeof body?.claimToken === 'string' ? body.claimToken : '';
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  if (!token || token.length > 128) return refuse(400, 'CLAIM_INVALID', 'claimToken is required');
  if (!EMAIL.test(email) || email.length > 254) return refuse(400, 'EMAIL_INVALID', 'an email address is required');
  const target = claimTargetOf(GUEST_VISITOR_TYPE, (c) => profiles.grantsFor(c));
  if (!target) return refuse(403, 'CLAIM_NOT_DECLARED', 'this deployment declares no registration claim');
  // EVERY POOL THE CONVERSATION ADMITS, in the order the registry declares them. A new account is made in the first; the person is
  // looked for in all of them, so one who signed up in another, or through any provider of one, is told to sign in rather than
  // given a second account.
  const admitted = accountPoolsOf(d).filter((p) => typeAdmitsIssuers(target.typeKey, [p.issuerId]));
  const pool = admitted[0];
  if (!pool) return refuse(404, 'NO_ACCOUNT_POOL', 'this deployment makes no account from a claim; sign in instead');

  const doc = docOf(d);
  const now = Math.floor((d.now ?? Date.now)() / 1000);
  const claimPk = tokenKey('claim', token);
  // THE CLAIM AND ITS REGISTRATION, as a redemption reads them: a claim that would not redeem makes no account.
  const claimRecord = await readTokenRecord(doc, table, claimPk);
  if (!claimRecord || claimRecord.kind !== 'claim') return refuse(404, 'CLAIM_UNKNOWN', 'no such claim');
  if (claimRecord.consumedAt !== undefined) return refuse(409, 'CLAIM_USED', 'this claim was already used');
  if (!(claimRecord.expiresAt > now)) return refuse(410, 'CLAIM_EXPIRED', 'this claim has expired');
  // ONLY THE INBOX THAT RECEIVED THE LINK: an account is made for the address the claim was sent to and no other, so a link cannot
  // make an account in a stranger's name or ask whether a stranger has one. A claim bound to no address makes none.
  if (typeof claimRecord.addressKey !== 'string' || claimRecord.addressKey !== claimAddressKeyOf(email)) {
    return refuse(403, 'NOT_THE_CLAIMS_ADDRESS', 'use the address this link was sent to');
  }
  const registration = await readTokenRecord(doc, table, String(claimRecord.registrationKey || ''));
  if (!registration || registration.kind !== 'registration' || registration.claimKey !== claimPk || registration.status !== 'open') return refuse(409, 'CLAIM_USED', 'this claim no longer redeems its registration');
  if (!(registration.expiresAt > now)) return refuse(410, 'CLAIM_EXPIRED', 'this registration has expired');
  const name = ((registration.fields as RegistrationFields | undefined)?.name || '').trim();
  if (!name) return refuse(409, 'CLAIM_INVALID', 'this registration holds no name for the account');

  // COUNTED BEFORE ANY EMAIL, in one conditional update.
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { pk: claimPk },
      UpdateExpression: 'ADD accountRequests :one',
      ConditionExpression: 'attribute_not_exists(consumedAt) AND (attribute_not_exists(accountRequests) OR accountRequests < :max)',
      ExpressionAttributeValues: { ':one': 1, ':max': MAX_ACCOUNT_REQUESTS_PER_CLAIM },
    }));
  } catch (err) {
    if (nameOf(err) === 'ConditionalCheckFailedException') return refuse(429, 'TOO_MANY_ACCOUNT_REQUESTS', 'this link has asked for a password too many times; sign in or reset your password');
    throw err;
  }

  let outcome: 'created' | 'exists';
  try {
    const holds = d.holdsEmail ?? poolHoldsEmail;
    const held = await Promise.all(admitted.map((p) => holds(p.pool, email)));
    outcome = held.some(Boolean) ? 'exists' : await (d.createAccount ?? createPoolAccount)(pool.pool, email, name.slice(0, 256));
  } catch (err) {
    console.error('[GuestUpgrade] an account for a claim could not be made', { err: nameOf(err) });
    return refuse(503, 'ACCOUNT_UNAVAILABLE', 'the account could not be made just now');
  }
  // THE CLAIM RECORDS THAT ITS LINK MADE AN ACCOUNT, AND IN WHICH ISSUER, so its redemption by that account, signed in through that
  // issuer, carries the visit over as a new person's.
  if (outcome === 'created') {
    await doc.send(new UpdateCommand({
      TableName: table, Key: { pk: claimPk }, UpdateExpression: 'SET accountMade = :yes, accountIssuer = :issuer', ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':yes': true, ':issuer': pool.issuerId },
    })).catch((err: unknown) => console.error('[GuestUpgrade] the claim could not record the account its link made', { err: nameOf(err) }));
  }
  console.log(JSON.stringify({ _auditEvent: 'claim_account', outcome, issuer: pool.issuerId }));
  return http.respond(200, { status: outcome });
}

// ── THE REGISTERED NUMBER, VERIFIED ON THE ACCOUNT ───────────────────────────────────────────────

/** Every phone verification step's preamble: the caller, their pool subject, and the registration they claimed that holds a number. */
async function claimedNumberOf(event: any, d: UpgradeDeps): Promise<
  { ok: true; personArn: string; poolId: string; subject: string; route: StepUpRoute; registration: TokenRecord; account: PhoneVerifier; body: Record<string, unknown> }
  | { ok: false; result: HttpResult }> {
  const caller = await callerPerson(event);
  if (!caller) return { ok: false, result: refuse(401, 'UNAUTHENTICATED', 'a number is verified by a signed-in account') };
  const table = tableOf(d);
  const appInstanceArn = instanceOf(d);
  if (!table || !appInstanceArn) return { ok: false, result: refuse(500, 'SERVER_MISCONFIG', 'the token store is not configured') };
  const account = phoneVerificationOf(d);
  if (!account) return { ok: false, result: refuse(404, 'PHONE_VERIFICATION_NOT_DECLARED', 'this deployment does not verify a registered number') };
  const personArn = caller.personArn ?? userArnFor(appInstanceArn, caller.personId);
  // THE NUMBER'S ONE HOME IS THE ACCOUNT'S OWN POOL: an account of any other issuer has nowhere to keep it.
  const edge = edgeCallerOf(event);
  const poolId = edge?.issuer?.directory === 'cognito' ? edge.issuer.pool : undefined;
  if (!edge || !poolId || !edge.subject) return { ok: false, result: refuse(409, 'NO_POOL_FOR_NUMBER', 'this account\'s sign-in has nowhere to keep a phone number') };
  const body = bodyOf(event);
  const visit = typeof body?.visit === 'string' ? body.visit : '';
  if (!visit.startsWith(`${appInstanceArn}/channel/`) || visit.length > 256) return { ok: false, result: refuse(400, 'VISIT_INVALID', 'visit is the conversation the registration was made in') };
  const registration = await readTokenRecord(docOf(d), table, registrationKeyOf(visit));
  const now = Math.floor((d.now ?? Date.now)() / 1000);
  if (!registration || registration.kind !== 'registration' || registration.status !== 'claimed' || registration.claimedBy !== personArn
    || !(registration.expiresAt > now) || typeof registration.phone !== 'string' || !registration.phone) {
    return { ok: false, result: refuse(404, 'NO_NUMBER_TO_VERIFY', 'no registered number waits for this account') };
  }
  const route: StepUpRoute = { via: PHONE_VERIFY_VIA, room: visit, member: personArn };
  return { ok: true, personArn, poolId, subject: edge.subject, route, registration, account, body: body ?? {} };
}

function codesOf(d: UpgradeDeps): StepUpStore | null {
  if (d.codes) return d.codes;
  const table = process.env.ABUSE_CONTROLS_TABLE || '';
  return table ? abuseTableStepUpStore(table, docOf(d)) : null;
}

/** The code as a voice reads it: each digit on its own. */
const spokenDigits = (code: string): string => code.split('').join(' ');

/** `POST /upgrade/phone/call`: ring the claimed registration's number and say a fresh code. */
export function callToVerifyPhone(event: any, d: UpgradeDeps = {}): Promise<HttpResult> {
  return sendVerificationCode(event, d, 'call');
}

/** `POST /upgrade/phone/text`: text a fresh code to the claimed registration's number, where the deployment's number texts. */
export function textToVerifyPhone(event: any, d: UpgradeDeps = {}): Promise<HttpResult> {
  return sendVerificationCode(event, d, 'text');
}

async function sendVerificationCode(event: any, d: UpgradeDeps, by: CodeBy): Promise<HttpResult> {
  const found = await claimedNumberOf(event, d);
  if (!found.ok) return found.result;
  const v = found.account;
  if (by === 'text' && !(v.via === 'end-user-messaging' && v.text)) return refuse(404, 'TEXT_NOT_OFFERED', 'this deployment does not text a verification code');
  const codes = codesOf(d);
  if (!codes) return refuse(500, 'SERVER_MISCONFIG', 'the code store is not configured');
  const number = String(found.registration.phone);
  // A CODE IS SENT AT A VISITOR'S WORD TO A NUMBER THEY TYPED, so where it may go and how often is bounded before a code exists:
  // the deployment's destinations, then the number's, the account's and the deployment's sends today, each counted once here
  // whichever way the code is sent, a text or a call. A code is issued only for a send that will be made, so a refused one buys no guesses.
  if (!(v.destinations ?? []).some((p) => number.startsWith(p))) {
    return refuse(403, 'DESTINATION_NOT_ALLOWED', 'this deployment does not call numbers in that country or region');
  }
  const nowMs = (d.now ?? Date.now)();
  const ttl = Math.floor(nowMs / 1000) + 2 * 86_400;
  const caps: Array<[string, number]> = [
    [verifyCallsKey(PHONE_VERIFY_VIA, `n-${numberKeyOf(number)}`, nowMs), VERIFY_CALLS_PER_NUMBER_PER_DAY],
    [verifyCallsKey(PHONE_VERIFY_VIA, `a-${numberKeyOf(found.personArn)}`, nowMs), VERIFY_CALLS_PER_ACCOUNT_PER_DAY],
    [verifyCallsKey(PHONE_VERIFY_VIA, 'deployment', nowMs), v.callsPerDay ?? 20],
  ];
  for (const [key, max] of caps) {
    if ((await codes.count(key, ttl)) > max) {
      return by === 'text'
        ? refuse(429, 'TOO_MANY_TEXTS', 'too many verification codes today; try again tomorrow')
        : refuse(429, 'TOO_MANY_CALLS', 'too many verification calls today; try again tomorrow');
    }
  }
  const code = await issueStepUpCode(codes, found.route, nowMs);
  if (!code) return refuse(429, 'TOO_MANY_CODES', 'too many codes were asked for just now; try again later');
  const line = by === 'text'
    ? templateLine('step-up-code', {}, { form: 'verifyText', values: { code } })
    : templateLine('step-up-code', {}, { form: 'verify', values: { code: spokenDigits(code) } });
  if (!line) return refuse(500, 'SERVER_MISCONFIG', 'the code\'s words could not be rendered');
  try {
    if (v.via === 'end-user-messaging') await (by === 'text' ? (d.text ?? textFromEndUserMessaging) : (d.speak ?? speakFromEndUserMessaging))(v.from, number, line);
    else await (d.ring ?? callToVerify)(v, { visit: found.route.room, member: found.personArn, line });
  } catch (err) {
    console.warn(`[GuestUpgrade] a verification ${by} was not sent`, { status: err instanceof TwilioCallFailed ? err.status : nameOf(err) });
    return by === 'text'
      ? refuse(503, 'TEXT_NOT_SENT', 'the text could not be sent just now; try again later')
      : refuse(503, 'CALL_NOT_PLACED', 'the call could not be placed just now; try again later');
  }
  console.log(JSON.stringify({ _auditEvent: by === 'text' ? 'phone_verification_texted' : 'phone_verification_called' }));
  return http.respond(202, by === 'text' ? { texted: true } : { called: true });
}

/** `POST /upgrade/phone/confirm`: the right code writes the number to the account's own pool, verified, and takes it off the registration. */
export async function confirmPhone(event: any, d: UpgradeDeps = {}): Promise<HttpResult> {
  const found = await claimedNumberOf(event, d);
  if (!found.ok) return found.result;
  const codes = codesOf(d);
  if (!codes) return refuse(500, 'SERVER_MISCONFIG', 'the code store is not configured');
  const entered = typeof found.body.code === 'string' ? found.body.code.trim() : '';
  if (!/^\d{6}$/.test(entered)) return refuse(400, 'CODE_INVALID', 'code is the six digits the text or the call gave');
  const checked = await verifyStepUpCode(codes, found.route, entered, (d.now ?? Date.now)());
  console.log(JSON.stringify({ _auditEvent: 'phone_verification_confirm', outcome: checked.outcome }));
  if (checked.outcome === 'wrong') return refuse(400, 'CODE_WRONG', 'that code is not right');
  if (checked.outcome === 'burned') return refuse(429, 'CODE_BURNED', 'that code was tried too many times; ask for a new call');
  if (checked.outcome !== 'stepped-up') return refuse(410, 'CODE_EXPIRED', 'no code is waiting; ask for a new call');
  const number = String(found.registration.phone);
  // READ BEFORE THE REGISTRATION LETS GO OF THEM: the consent goes from the registration with the number.
  const consent = found.registration.phoneConsent;
  try {
    await (d.writeNumber ?? writeVerifiedNumber)(found.poolId, found.subject, number);
  } catch (err) {
    console.error('[GuestUpgrade] a verified number could not be written to the account\'s pool', { err: nameOf(err) });
    return refuse(503, 'NUMBER_NOT_SAVED', 'the number could not be saved just now; ask for a new call');
  }
  // THE POOL NOW HOLDS IT: the registration's copy goes, conditional on the same account's claim.
  await docOf(d).send(new UpdateCommand({
    TableName: tableOf(d),
    Key: { pk: found.registration.pk },
    UpdateExpression: 'REMOVE phone, phoneConsent SET phoneVerifiedAt = :now',
    ConditionExpression: 'claimedBy = :me',
    ExpressionAttributeValues: { ':me': found.personArn, ':now': Math.floor((d.now ?? Date.now)() / 1000) },
  })).catch((err: unknown) => console.error('[GuestUpgrade] the verified number could not be removed from the registration', { err: nameOf(err) }));
  await recordRegisteredConsent(found.personArn, number, consent, d);
  return http.respond(200, { verified: true });
}

/** The channels a registered number may be reached on, as the visitor ticked them, and the declared wording's version. */
export interface PhoneConsent { routes: PhoneRoute[]; version: string }
const CONSENT_ROUTES: readonly PhoneRoute[] = ['sms', 'call'];
/** The consent the deployment declares to its widget (`REGISTRATION_CONSENT`): its version and channels. Absent: none is taken. */
function declaredConsentOf(d: UpgradeDeps): PhoneConsent | null {
  if (d.declaredConsent !== undefined) return d.declaredConsent;
  try { return phoneConsentOf(JSON.parse(process.env.REGISTRATION_CONSENT || '')); } catch { return null; }
}
/** The surface a registration's consent is recorded under. */
export const REGISTRATION_CONSENT_SURFACE = 'widget-registration';
function phoneConsentOf(v: unknown): PhoneConsent | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v as { routes?: unknown; version?: unknown };
  if (Object.keys(c).some((k) => k !== 'routes' && k !== 'version')) return null;
  if (!Array.isArray(c.routes) || c.routes.length > CONSENT_ROUTES.length || new Set(c.routes).size !== c.routes.length) return null;
  if (!c.routes.every((r) => (CONSENT_ROUTES as readonly unknown[]).includes(r))) return null;
  if (typeof c.version !== 'string' || !/^[a-z0-9][a-z0-9.-]{0,31}$/.test(c.version)) return null;
  return { routes: c.routes as PhoneRoute[], version: c.version };
}

/**
 * THE CONSENT THE VISITOR GAVE, recorded on the account for the number now verified: one per channel, at the time it was given.
 * A consent that cannot be recorded is logged and never undoes the verification: no consent is the safe default for a send.
 */
async function recordRegisteredConsent(personArn: string, number: string, raw: unknown, d: UpgradeDeps): Promise<void> {
  const consent = phoneConsentOf(raw && typeof raw === 'object' ? { routes: (raw as PhoneConsent).routes, version: (raw as PhoneConsent).version } : raw);
  if (!consent?.routes.length) return;
  const given = Number((raw as { at?: unknown }).at);
  const table = d.preferencesTable ?? process.env.NOTICE_PREFERENCES_TABLE ?? '';
  const salt = await (d.consentSalt ?? consentSaltFromEnv)().catch(() => null);
  if (!table || !salt) {
    console.warn('[GuestUpgrade] a registered consent was not recorded: the deployment keys no consent', { table: !!table, salt: !!salt });
    return;
  }
  for (const route of consent.routes) {
    await recordSmsConsent(docOf(d), table, {
      personArn, numberHash: numberHash(salt, number), surface: REGISTRATION_CONSENT_SURFACE,
      wording: `widget.contact.consent.${route}@${consent.version}`, route, now: Number.isFinite(given) && given > 0 ? new Date(given * 1000) : undefined,
    }).catch((err: unknown) => console.error('[GuestUpgrade] a registered consent could not be recorded', { route, err: nameOf(err) }));
  }
  console.log(JSON.stringify({ _auditEvent: 'registered_consent_recorded', routes: consent.routes, version: consent.version }));
}

let secretsClient: SecretsManagerClient | undefined;
/** `SMS_CONSENT`: the twilio connector's salt, the one numbers are keyed by on a person's preferences. */
async function consentSaltFromEnv(): Promise<string | null> {
  let saltSecret: unknown;
  try { saltSecret = (JSON.parse(process.env.SMS_CONSENT || '') as { saltSecret?: unknown }).saltSecret; } catch { return null; }
  if (typeof saltSecret !== 'string' || !saltSecret) return null;
  return readSecret({ secretId: saltSecret }, { secrets: (secretsClient ??= new SecretsManagerClient({})), now: Date.now() });
}

/**
 * A number (or an account) as its daily count is keyed: hashed, so the row does not show it in the clear. The hash is not a secret
 * against someone who reads the abuse table, who could test every number against it; the row lives two days.
 */
const numberKeyOf = (number: string): string => createHash('sha256').update(`phone-verify\n${number}`).digest('hex').slice(0, 32);

let smsVoiceClient: PinpointSMSVoiceV2Client | undefined;
/** One transactional text from the End User Messaging number carrying the line; its message id. */
async function textFromEndUserMessaging(from: string, to: string, line: string): Promise<string> {
  const out = await (smsVoiceClient ??= new PinpointSMSVoiceV2Client({})).send(new SendTextMessageCommand({
    OriginationIdentity: from, DestinationPhoneNumber: to, MessageBody: line, MessageType: 'TRANSACTIONAL',
  }));
  return out.MessageId ?? '';
}

/** One call from the End User Messaging number that says the line and ends; its message id. */
async function speakFromEndUserMessaging(from: string, to: string, line: string): Promise<string> {
  const out = await (smsVoiceClient ??= new PinpointSMSVoiceV2Client({})).send(new SendVoiceMessageCommand({
    OriginationIdentity: from, DestinationPhoneNumber: to, MessageBody: line, MessageBodyTextType: 'TEXT',
  }));
  return out.MessageId ?? '';
}

let cognitoClient: CognitoIdentityProviderClient | undefined;
/**
 * THE ACCOUNT'S OWN POOL RECORD GAINS THE NUMBER, VERIFIED: both attributes in one call, so a pool that verifies numbers
 * itself sends nothing. Found by subject, as every pool read is (`bySubjectOrUsername`).
 */
async function writeVerifiedNumber(poolId: string, subject: string, number: string): Promise<void> {
  const client = (cognitoClient ??= new CognitoIdentityProviderClient({}));
  await bySubjectOrUsername(client as never, poolId, subject, (Username) => client.send(new AdminUpdateUserAttributesCommand({
    UserPoolId: poolId, Username,
    UserAttributes: [{ Name: 'phone_number', Value: number }, { Name: 'phone_number_verified', Value: 'true' }],
  })));
}

// ── THE CONSOLE: REGISTRATIONS WAITING FOR AN OPERATOR ───────────────────────────────────────────

/** What the console is shown of a waiting registration: what the visitor registered, and when. */
export interface RegistrationView {
  registrationId: string;
  fields: RegistrationFields;
  /** The address the sign-in link will go to, shown so the operator knows whom they approve. */
  deliverTo: string;
  /** The number the visitor gave, if any. Not verified: it reaches their account only once they verify it. */
  phone?: string;
  /** The record's revision, which an approval names: these fields and this address, and no others. */
  revision: string;
  createdAt: string;
  expiresAt: number;
}

export type AdminRegistrationOp =
  | { op: 'admin-list-registrations' }
  | { op: 'admin-approve-registration'; registrationId: string; revision: string; actor: string }
  | { op: 'admin-reject-registration'; registrationId: string; revision: string; actor: string };

const answer = (status: number, body: unknown) => ({ status, body });

async function awaitingRegistrations(doc: Sender, table: string): Promise<TokenRecord[]> {
  const out: TokenRecord[] = [];
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await doc.send(new QueryCommand({
      TableName: table,
      IndexName: REGISTRATIONS_AWAITING_APPROVAL,
      KeyConditionExpression: '#q = :awaiting',
      ExpressionAttributeNames: { '#q': APPROVAL_QUEUE_ATTRIBUTE },
      ExpressionAttributeValues: { ':awaiting': AWAITING },
      ExclusiveStartKey,
    }));
    out.push(...((page?.Items ?? []) as TokenRecord[]));
    ExclusiveStartKey = page?.LastEvaluatedKey;
  } while (ExclusiveStartKey && out.length < 500);
  return out;
}

/** Waiting for an operator: awaiting approval, or held by an approval whose hold lapsed. */
const isWaiting = (r: TokenRecord, now: number): boolean => isRegistrationWaiting(r, now);

const IDENTIFIER = /^[0-9a-f-]{36}$/i;

/**
 * A REGISTRATION DECLINED (D4): a waiting registration, at the revision its administrator saw, leaves the wait as `rejected`, under
 * the administrator's id, by one conditional update. No claim exists for it and none is issued, nothing is sent to the address, and
 * the address is forgotten with it, as an approval forgets it once its one email is sent. The visit may not register again.
 */
async function rejectRegistration(
  doc: Sender, table: string, reg: TokenRecord, actor: string, now: number, changed: () => { status: number; body: unknown },
): Promise<{ status: number; body: unknown }> {
  const audit = (outcome: 'rejected' | 'changed' | 'unavailable') =>
    console.log(JSON.stringify({ _auditEvent: 'registration_rejected', outcome, actor, registrationId: reg.registrationId, revision: reg.revision, journeyChannelArn: reg.channelArn }));
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { pk: reg.pk },
      UpdateExpression: `SET #s = :rejected, rejectedAt = :now, rejectedBy = :actor REMOVE deliverTo, phone, phoneConsent, approvingUntil, approvalAttempt, ${APPROVAL_QUEUE_ATTRIBUTE}`,
      ConditionExpression: 'registrationId = :id AND revision = :rev AND (#s = :awaiting OR (#s = :approving AND approvingUntil < :now))',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: {
        ':rejected': 'rejected', ':awaiting': 'awaiting-approval', ':approving': 'approving', ':now': now, ':actor': actor,
        ':id': reg.registrationId, ':rev': reg.revision,
      },
    }));
  } catch (err) {
    if (nameOf(err) === 'ConditionalCheckFailedException') return changed();
    console.error('[GuestUpgrade] a rejection failed', { err: nameOf(err) });
    audit('unavailable');
    return answer(503, { error: 'the rejection could not be written', code: 'REGISTRATION_UNAVAILABLE' });
  }
  audit('rejected');
  return answer(200, { registrationId: reg.registrationId, status: 'rejected' });
}

export async function adminOperation(req: AdminRegistrationOp, d: UpgradeDeps = {}): Promise<{ status: number; body: unknown }> {
  if (approvalOf(d) !== 'admin') return answer(404, { error: 'this deployment approves no registration', code: 'APPROVAL_NOT_DECLARED' });
  const table = tableOf(d);
  if (!table || !appUrlOf(d)) return answer(500, { error: 'the token store or the chat app is not configured', code: 'SERVER_MISCONFIG' });
  const doc = docOf(d);
  const now = Math.floor((d.now ?? Date.now)() / 1000);
  const waiting = (await awaitingRegistrations(doc, table)).filter((r) => isWaiting(r, now));
  if (req.op === 'admin-list-registrations') {
    const registrations: RegistrationView[] = waiting.map((r) => ({
      registrationId: String(r.registrationId), fields: r.fields as RegistrationFields, deliverTo: String(r.deliverTo || ''),
      ...(typeof r.phone === 'string' && r.phone ? { phone: r.phone } : {}),
      revision: String(r.revision || ''), createdAt: r.createdAt, expiresAt: r.expiresAt,
    }));
    return answer(200, { registrations });
  }
  const id = typeof req.registrationId === 'string' ? req.registrationId : '';
  const revision = typeof req.revision === 'string' ? req.revision : '';
  if (!IDENTIFIER.test(id) || !IDENTIFIER.test(revision) || !req.actor) {
    return answer(400, { error: 'an approval or a rejection names one registration and the revision its operator saw, and is made by a person', code: 'REGISTRATION_INVALID' });
  }
  const reg = waiting.find((r) => r.registrationId === id);
  if (!reg) return answer(404, { error: 'no registration is waiting under that id', code: 'REGISTRATION_UNKNOWN' });
  // ONE AUDIT LINE PER APPROVAL, naming what came of it.
  const audit = (outcome: 'sent' | 'changed' | 'unsent' | 'unavailable' | 'superseded') =>
    console.log(JSON.stringify({ _auditEvent: 'registration_approved', outcome, actor: req.actor, registrationId: id, revision, journeyChannelArn: reg.channelArn }));
  const changed = () => {
    audit('changed');
    return answer(409, { error: 'the registration changed since it was shown; read it again', code: 'REGISTRATION_CHANGED' });
  };
  if (reg.revision !== revision) return changed();
  if (req.op === 'admin-reject-registration') return rejectRegistration(doc, table, reg, req.actor, now, changed);
  const address = registrationAddressOf(reg.deliverTo);
  if (!address) return answer(409, { error: 'the registration holds no address to send its link to', code: 'REGISTRATION_INVALID' });
  const attempt = randomUUID();
  const held = { ':approving': 'approving', ':attempt': attempt };

  // 1. ONE APPROVAL HOLDS IT: waiting to approving, for the revision the operator saw, before anything is sent.
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { pk: reg.pk },
      UpdateExpression: 'SET #s = :approving, approvingUntil = :until, approvalAttempt = :attempt',
      ConditionExpression: 'registrationId = :id AND revision = :rev AND (#s = :awaiting OR (#s = :approving AND approvingUntil < :now))',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ...held, ':awaiting': 'awaiting-approval', ':until': now + APPROVING_LEASE_SECONDS, ':now': now, ':id': id, ':rev': revision },
    }));
  } catch (err) {
    if (nameOf(err) === 'ConditionalCheckFailedException') return changed();
    console.error('[GuestUpgrade] an approval failed', { err: nameOf(err) });
    audit('unavailable');
    return answer(503, { error: 'the approval could not be written', code: 'REGISTRATION_UNAVAILABLE' });
  }

  // 2. THE CLAIM AND ITS EMAIL, once the record is this approval's alone.
  const facts: RegistrationFacts = { pk: reg.pk, channelArn: reg.channelArn, personArn: reg.personArn, issuer: reg.issuer, expiresAt: reg.expiresAt, fields: reg.fields as RegistrationFields };
  let issued: { claimToken: string; claimKey: string } | null = null;
  let sent = false;
  try {
    issued = await issueClaim(doc, table, facts, address);
    sent = await sendClaimFor(facts, address, issued.claimToken, d);
  } catch (err) {
    console.error('[GuestUpgrade] an approval could not issue or send its claim', { err: nameOf(err) });
  }

  if (!issued || !sent) {
    // 3b. NOT SENT: the claim never redeems, and the registration waits again, approvable once more.
    if (issued) {
      await revokeClaim(doc, table, issued.claimKey, now, 'unsent')
        .catch((err: unknown) => console.error('[GuestUpgrade] an unsent claim could not be revoked', { err: nameOf(err) }));
    }
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { pk: reg.pk },
      UpdateExpression: 'SET #s = :awaiting REMOVE approvingUntil, approvalAttempt',
      ConditionExpression: '#s = :approving AND approvalAttempt = :attempt',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ...held, ':awaiting': 'awaiting-approval' },
    })).catch((err: unknown) => console.error('[GuestUpgrade] an unsent approval could not release its registration; it waits again once its hold lapses', { err: nameOf(err) }));
    audit(issued ? 'unsent' : 'unavailable');
    return issued
      ? answer(503, { error: 'the sign-in link could not be emailed; the registration still waits', code: 'CLAIM_EMAIL_UNSENT' })
      : answer(503, { error: 'the approval could not be written', code: 'REGISTRATION_UNAVAILABLE' });
  }

  // 3a. SENT: open, naming its claim, and the address forgotten: it was a route for this one email.
  try {
    await doc.send(new UpdateCommand({
      TableName: table,
      Key: { pk: reg.pk },
      UpdateExpression: `SET #s = :open, claimKey = :k, approvedAt = :now, approvedBy = :actor REMOVE deliverTo, approvingUntil, approvalAttempt, ${APPROVAL_QUEUE_ATTRIBUTE}`,
      ConditionExpression: '#s = :approving AND approvalAttempt = :attempt',
      ExpressionAttributeNames: { '#s': 'status' },
      ExpressionAttributeValues: { ...held, ':open': 'open', ':k': issued.claimKey, ':now': now, ':actor': req.actor },
    }));
  } catch (err) {
    // Reached only when this approval's hold lapsed and another took the record: the link just sent names a
    // claim the registration does not, so it never redeems, and the approval holding the record sends the one that does.
    console.error('[GuestUpgrade] a sent approval could not open its registration', { err: nameOf(err) });
    audit('superseded');
    return answer(409, { error: 'the registration changed while its link was sent; read it again', code: 'REGISTRATION_CHANGED' });
  }
  audit('sent');
  await recordFunnelStage({ stage: 'claim_sent', personArn: reg.personArn, journeyChannelArn: reg.channelArn }, d.funnel);
  return answer(200, { registrationId: id, status: 'sent' });
}

export const handler = async (event: any): Promise<HttpResult | { status: number; body: unknown }> => {
  // The deployment's set, read at runtime from the rows its stacks publish (lib/profile-registry.ts).
  await loadProfileRegistry();
  // A DIRECT INVOCATION from the admin backend: never a gateway request, which always carries a route.
  if (event?.op === 'admin-list-registrations' || event?.op === 'admin-approve-registration' || event?.op === 'admin-reject-registration') return adminOperation(event as AdminRegistrationOp);
  if (event?.httpMethod === 'OPTIONS') return http.empty(204);
  const route = String(event?.resource || event?.path || '');
  if (route === REGISTER_ROUTE) return register(event);
  if (route === CLAIM_ROUTE) return claim(event);
  if (route === CLAIM_ACCOUNT_ROUTE) return claimAccount(event);
  // THE PHONE ROUTES ARE SERVED BY `phone-verification.ts` alone: this function, which anonymous visitors reach, holds none of their grants.
  return refuse(404, 'NOT_FOUND', 'no such route');
};
