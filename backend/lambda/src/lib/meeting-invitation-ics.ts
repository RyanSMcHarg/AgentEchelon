/**
 * AN ACCEPTED MEETING'S CALENDAR INVITATION (DESIGN-MEETING-REQUESTS decision 1): one RFC 5545 event, attached to the confirmation
 * email both sides get, so the meeting is on their calendars without the platform writing to anyone's calendar (the owner's grant
 * reads free/busy alone).
 *
 * `METHOD:PUBLISH`, with no organizer or attendees: a calendar adds it as an event and sends no reply anywhere. The start is UTC, so
 * each reader's calendar shows it in their own time zone. The location is the conversation's link, where the meeting opens.
 * Every text value is escaped (RFC 5545 3.3.11) and every line folded at 75 octets (3.1), so nothing in a value adds a property.
 */

export interface MeetingInvitation {
  /** The request id: the event's UID, so a second send updates the same event rather than adding one. */
  requestId: string;
  start: Date;
  /** Minutes. */
  length: number;
  summary: string;
  description: string;
  /** The conversation's link, where the meeting opens. */
  url?: string;
  /** When the invitation was made. */
  now: Date;
  /** `CANCEL` removes the event the invitation of the same UID added (DESIGN-MEETING-REQUESTS 4). Default `PUBLISH`. */
  method?: 'PUBLISH' | 'CANCEL';
  /** The event's UID where the meeting was moved: the first request's id. Default `requestId`. */
  uid?: string;
  /** The event's version: each move adds one, and a cancel is one past the last. Default 0, or 1 for a cancel. */
  sequence?: number;
}

const CRLF = '\r\n';

/** `YYYYMMDDTHHMMSSZ`. */
const utc = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

/** A TEXT value: backslash, semicolon and comma escaped, any line break written as `\n`. */
export function icsText(v: string): string {
  return String(v ?? '').replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r\n|\r|\n/g, '\\n');
}

/** One content line folded at 75 octets, a continuation starting with one space, never splitting a UTF-8 character. */
export function foldLine(line: string): string {
  const out: string[] = [];
  let cur = '';
  let octets = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (octets + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      octets = 0;
    }
    cur += ch;
    octets += n;
  }
  out.push(cur);
  return out.join(`${CRLF} `);
}

/** The `.ics` text of the invitation. */
export function meetingInvitationIcs(m: MeetingInvitation): string {
  const end = new Date(m.start.getTime() + m.length * 60_000);
  const url = m.url && /^https:\/\/[^\s<>"]+$/.test(m.url) ? m.url : '';
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//AgentEchelon//Meeting requests//EN',
    'CALSCALE:GREGORIAN',
    `METHOD:${m.method === 'CANCEL' ? 'CANCEL' : 'PUBLISH'}`,
    'BEGIN:VEVENT',
    `UID:${icsText(m.uid ?? m.requestId)}@meeting-requests`,
    `DTSTAMP:${utc(m.now)}`,
    // A CANCEL IS A LATER VERSION OF THE SAME EVENT, so each calendar applies it to the one it holds.
    `SEQUENCE:${m.sequence ?? (m.method === 'CANCEL' ? 1 : 0)}`,
    `DTSTART:${utc(m.start)}`,
    `DTEND:${utc(end)}`,
    `SUMMARY:${icsText(m.summary)}`,
    `DESCRIPTION:${icsText(url ? `${m.description}\n\n${url}` : m.description)}`,
    ...(url ? [`LOCATION:${icsText(url)}`, `URL:${url}`] : []),
    m.method === 'CANCEL' ? 'STATUS:CANCELLED' : 'STATUS:CONFIRMED',
    'TRANSP:OPAQUE',
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return lines.map(foldLine).join(CRLF) + CRLF;
}
