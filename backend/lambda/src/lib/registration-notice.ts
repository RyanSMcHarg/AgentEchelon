/**
 * A REGISTRATION AWAITS APPROVAL (DESIGN-EVENT-TARGETS 13.11): the notice the registration writer raises when a registration
 * enters the wait, and the field check its builder and the admin notice run both apply.
 *
 * THE NOTICE CARRIES IDENTIFIERS THE PLATFORM HOLDS, AND NOTHING A VISITOR TYPED. Its values are the registration's own id, the
 * guest issuer, the conversation type the claim opens, and when the registration lapses. The name, the note, the company, the
 * role and the address are never in it: the builder has no input for them, and the run checks each carried value's shape again
 * before it renders, so a notice with any other value runs nothing. The console shows the rest in its Registrations view, under
 * `approve-registrations`.
 *
 * PURE: no AWS call, so the writer, the run and the tests share it.
 */
import { adminNotice, type AdminNotice } from './admin-notice.js';
import { REGISTRATION_DAYS } from './registration-window.js';

/** The notice type's catalog key, its `messageType` and its `detail-type` alike. */
export const REGISTRATION_NOTICE = 'registration-awaiting-approval';
/** The one notice the run posts in place of every registration notice past the hour's limit. */
export const REGISTRATION_NOTICES_COALESCED = 'registration-notices-coalesced';
/** The registration notices the run posts individually in one clock hour, across the deployment. */
export const REGISTRATION_NOTICES_PER_HOUR = 20;

/** What the notice carries: identifiers and a time, every one the platform's. */
export interface RegistrationNoticeFields {
  registrationId: string;
  issuer: string;
  into: string;
  /** Epoch seconds. */
  expiresAt: number;
}

/** What the check compares against: the deployment's declarations, and the time the notice was raised. */
export interface RegistrationNoticeScope {
  /** The guest issuers the deployment declares, by id. */
  guestIssuers: readonly string[];
  /** The conversation types the deployment declares, by key. */
  conversationTypes: readonly string[];
  /** When the notice was raised, in epoch seconds: the event's `time` at the run. */
  raisedAt: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const KEYS = ['expiresAt', 'into', 'issuer', 'registrationId'];

/**
 * THE FIELD CHECK, the builder's and the run's alike. Returns the name of the first field that fails, or null when every field is
 * one the table in 13.11 allows. A value outside that table (any other key) fails as `unexpected`. Never returns a value.
 */
export function registrationNoticeFieldError(values: unknown, scope: RegistrationNoticeScope): string | null {
  if (!values || typeof values !== 'object' || Array.isArray(values)) return 'values';
  const v = values as Record<string, unknown>;
  if (Object.keys(v).sort().join(',') !== KEYS.join(',')) return 'unexpected';
  if (typeof v.registrationId !== 'string' || !UUID.test(v.registrationId)) return 'registrationId';
  if (typeof v.issuer !== 'string' || !scope.guestIssuers.includes(v.issuer)) return 'issuer';
  if (typeof v.into !== 'string' || !scope.conversationTypes.includes(v.into)) return 'into';
  const expiresAt = Number(v.expiresAt);
  if (!Number.isInteger(expiresAt) || expiresAt <= scope.raisedAt || expiresAt > scope.raisedAt + REGISTRATION_DAYS * 86_400) return 'expiresAt';
  return null;
}

/**
 * THE NOTICE, from the registration's own fields. Throws where a field fails the check: the writer catches it, logs the field's
 * name, and the registration stands (a notice is best effort; the Registrations view is the backstop).
 */
export function registrationNoticeOf(fields: RegistrationNoticeFields, scope: RegistrationNoticeScope): AdminNotice {
  const values = { registrationId: fields.registrationId, issuer: fields.issuer, into: fields.into, expiresAt: fields.expiresAt };
  const failed = registrationNoticeFieldError(values, scope);
  if (failed) throw new Error(`a registration notice's ${failed} is not one the platform holds`);
  // The words carry the four values as strings, as every template field is, and nothing else; the run checks them again from
  // these and adds the console link itself. The carried `content` and `subject` (the log line's) say the view, with no link.
  // The type is named as a literal, as every raiser names it (`every-admin-notice-type-is-catalogued`).
  return adminNotice({ name: REGISTRATION_NOTICE, values: { ...values, expiresAt: String(values.expiresAt) } }, 'registration-awaiting-approval');
}

/**
 * THE VALUES THE RUN RENDERS FROM: the carried identifiers, the lapse as a UTC time, and where to act. The console link is the run's
 * own, built from the console's origin and the registration's id; with no origin the notice names the view instead.
 */
export function registrationNoticeValues(values: RegistrationNoticeFields, consoleOrigin: string, viewName: string): Record<string, string> {
  const origin = consoleOrigin.replace(/\/+$/, '');
  const link = origin ? `${origin}/?admin=users&registration=${encodeURIComponent(values.registrationId)}` : '';
  return {
    registrationId: values.registrationId,
    issuer: values.issuer,
    into: values.into,
    expiresAt: new Date(values.expiresAt * 1000).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC'),
    console: link || viewName,
  };
}
