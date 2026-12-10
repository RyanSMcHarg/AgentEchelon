/**
 * THE `meeting-requested` NOTICE (DESIGN-MEETING-REQUESTS 2): built by the meeting scheduler from values it makes itself, and
 * nothing the customer typed. The console link opens the request in the console's Meeting requests view, where the purpose is read
 * and the request is answered.
 */
import { adminNotice, type AdminNotice } from './admin-notice.js';

export const MEETING_REQUEST_NOTICE = 'meeting-requested';
/** The console's view of the waiting requests, by name, where a deployment declares no console origin. */
export const MEETING_REQUESTS_VIEW = 'Meeting requests';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A start as its owner reads it: weekday, date and time in their time zone, with the zone's short name. */
export function ownerTime(at: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone, weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
  }).format(at);
}

/** The console link to one request, or the view's name where no console origin is declared. */
export function meetingRequestLink(requestId: string, consoleOrigin: string): string {
  const origin = consoleOrigin.replace(/\/+$/, '');
  return origin ? `${origin}/?admin=meeting_requests&request=${encodeURIComponent(requestId)}` : MEETING_REQUESTS_VIEW;
}

/** The owner's reminder that an accepted meeting starts in `minutes`. */
export function meetingReminderNoticeOf(r: { requestId: string; start: Date; length: number }, minutes: number, timeZone: string, consoleOrigin: string): AdminNotice {
  if (!UUID.test(r.requestId)) throw new Error('a meeting reminder names a request id the scheduler made');
  return adminNotice({
    name: 'meeting-reminder',
    values: { requestId: r.requestId, start: ownerTime(r.start, timeZone), length: String(r.length), minutes: String(minutes), console: meetingRequestLink(r.requestId, consoleOrigin) },
  }, 'meeting-reminder');
}

/** The owner told the customer never joined the accepted meeting. */
export function meetingNoShowNoticeOf(r: { requestId: string; start: Date }, timeZone: string, consoleOrigin: string): AdminNotice {
  if (!UUID.test(r.requestId)) throw new Error('a no-show names a request id the scheduler made');
  return adminNotice({
    name: 'meeting-no-show',
    values: { requestId: r.requestId, start: ownerTime(r.start, timeZone), console: meetingRequestLink(r.requestId, consoleOrigin) },
  }, 'meeting-no-show');
}

/** The owner told the customer withdrew a waiting request. */
export function meetingWithdrawnNoticeOf(r: { requestId: string; start: Date }, timeZone: string, consoleOrigin: string): AdminNotice {
  if (!UUID.test(r.requestId)) throw new Error('a withdraw names a request id the scheduler made');
  return adminNotice({
    name: 'meeting-withdrawn-by-customer',
    values: { requestId: r.requestId, start: ownerTime(r.start, timeZone), console: meetingRequestLink(r.requestId, consoleOrigin) },
  }, 'meeting-withdrawn-by-customer');
}

/** The owner told the customer cancelled an accepted meeting. */
export function meetingCustomerCancelledNoticeOf(r: { requestId: string; start: Date }, timeZone: string, consoleOrigin: string): AdminNotice {
  if (!UUID.test(r.requestId)) throw new Error('a cancel names a request id the scheduler made');
  return adminNotice({
    name: 'meeting-cancelled-by-customer',
    values: { requestId: r.requestId, start: ownerTime(r.start, timeZone), console: meetingRequestLink(r.requestId, consoleOrigin) },
  }, 'meeting-cancelled-by-customer');
}

export function meetingRequestNoticeOf(r: { requestId: string; start: Date; length: number }, timeZone: string, consoleOrigin: string): AdminNotice {
  if (!UUID.test(r.requestId)) throw new Error('a meeting request notice names a request id the scheduler made');
  // The type is named as a literal, as every raiser names it (`every-admin-notice-type-is-catalogued`).
  return adminNotice({
    name: MEETING_REQUEST_NOTICE,
    values: { requestId: r.requestId, start: ownerTime(r.start, timeZone), length: String(r.length), console: meetingRequestLink(r.requestId, consoleOrigin) },
  }, 'meeting-requested');
}
