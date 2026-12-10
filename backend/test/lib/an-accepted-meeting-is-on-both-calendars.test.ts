/**
 * AN ACCEPTED MEETING'S CALENDAR INVITATION (DESIGN-MEETING-REQUESTS decision 1): both sides get one email at their addresses on
 * record, worded by the template, with one RFC 5545 event attached whose values cannot add a property; the mail is taken only in
 * its validated shape; and SES receives the file as an attachment of the one send path.
 */
import { meetingInvitationIcs, icsText, foldLine } from '../../lambda/src/lib/meeting-invitation-ics';
import { transactionalMailOf, sendTransactionalMail } from '../../lambda/src/lib/transactional-mail';
import { sendEmailInput } from '../../lambda/src/lib/email-message';
import { NOTICE_KINDS } from '../../lambda/src/lib/notice-preferences';

const APP = 'arn:aws:chime:us-east-1:123456789012:app-instance/inst-1';
const CHANNEL = `${APP}/channel/chan-1`;
const ID = '0192f3a4-5b6c-4d8e-9f01-23456789abcd';
const mail = (over: Record<string, unknown> = {}) => ({
  mail: 'meeting-invitation', personArns: [`${APP}/user/customer-1`, `${APP}/user/owner-1`], channelArn: CHANNEL,
  requestId: ID, start: '2026-12-07T21:00:00.000Z', length: 30, timeZone: 'America/Los_Angeles', ...over,
});

describe('the calendar event', () => {
  const ics = meetingInvitationIcs({
    requestId: ID, start: new Date('2026-12-07T21:00:00Z'), length: 30, summary: 'Meeting confirmed: Mon, Dec 7', now: new Date('2026-12-06T10:00:00Z'),
    description: 'Line one\nLINE;two,three\\', url: 'https://app.example.com/?conversation=chan-1',
  });

  it('is one published event at the request\'s own UID, in UTC, as long as the meeting', () => {
    expect(ics.startsWith('BEGIN:VCALENDAR\r\n')).toBe(true);
    expect(ics.endsWith('END:VCALENDAR\r\n')).toBe(true);
    expect(ics).toContain('METHOD:PUBLISH\r\n');
    expect(ics).toContain(`UID:${ID}@meeting-requests\r\n`);
    expect(ics).toContain('DTSTART:20261207T210000Z\r\n');
    expect(ics).toContain('DTEND:20261207T213000Z\r\n');
    expect(ics).toContain('URL:https://app.example.com/?conversation=chan-1\r\n');
    // No organizer or attendee: a calendar sends no reply anywhere.
    expect(ics).not.toMatch(/ORGANIZER|ATTENDEE/);
  });

  it('DENY: a value\'s line break, semicolon or comma adds no property', () => {
    expect(icsText('a\r\nEND:VEVENT;x,y\\')).toBe('a\\nEND:VEVENT\\;x\\,y\\\\');
    const unfolded = ics.replace(/\r\n /g, '');
    expect(unfolded.split('\r\n').filter((l) => l.startsWith('END:VEVENT'))).toHaveLength(1);
    expect(unfolded).toContain('DESCRIPTION:Line one\\nLINE\\;two\\,three\\\\');
  });

  it('folds every line at 75 octets without splitting a character', () => {
    const long = `SUMMARY:${'é'.repeat(80)}`;
    const folded = foldLine(long);
    for (const line of folded.split('\r\n')) expect(Buffer.byteLength(line, 'utf8')).toBeLessThanOrEqual(75);
    expect(folded.replace(/\r\n /g, '')).toBe(long);
  });
});

describe('a cancelled meeting', () => {
  it('is the same event at its UID, a later sequence, cancelled, so each calendar removes the one it added', () => {
    const cancel = meetingInvitationIcs({ requestId: ID, start: new Date('2026-12-07T21:00:00Z'), length: 30, summary: 's', description: 'd', now: new Date('2026-12-06T11:00:00Z'), method: 'CANCEL' });
    expect(cancel).toContain('METHOD:CANCEL\r\n');
    expect(cancel).toContain(`UID:${ID}@meeting-requests\r\n`);
    expect(cancel).toContain('SEQUENCE:1\r\n');
    expect(cancel).toContain('STATUS:CANCELLED\r\n');
    expect(meetingInvitationIcs({ requestId: ID, start: new Date('2026-12-07T21:00:00Z'), length: 30, summary: 's', description: 'd', now: new Date() })).toContain('SEQUENCE:0\r\n');
  });

  it('is mailed to both sides as a cancellation, transactional, with its cancel attached', async () => {
    expect(NOTICE_KINDS['meeting-cancellation']).toEqual({ transactional: true });
    const email = jest.fn(async () => ({ emailed: ['customer-1'], skipped: [], failed: [], muted: [] }));
    const m = transactionalMailOf(mail({ mail: 'meeting-cancellation' }))!;
    expect(m).toMatchObject({ mail: 'meeting-cancellation' });
    expect(await sendTransactionalMail(m, { email: email as never, voice: async () => ({ copy: {}, assistantName: 'Assistant' } as never) })).toBe(true);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const args = (email.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(args).toMatchObject({ kind: 'meeting-cancellation', subject: 'Meeting cancelled: Mon, Dec 7, 2026, 1:00 PM PST' });
    expect(args.attachments[0]).toMatchObject({ contentType: 'text/calendar; charset=UTF-8; method=CANCEL' });
    expect(args.attachments[0].content).toContain('METHOD:CANCEL');
  });
});

describe('the mail', () => {
  it('is transactional, and is taken only in its validated shape', () => {
    expect(NOTICE_KINDS['meeting-invitation']).toEqual({ transactional: true });
    expect(transactionalMailOf(mail())).toMatchObject({ mail: 'meeting-invitation', length: 30 });
    for (const bad of [
      mail({ personArns: [] }),
      mail({ personArns: ['a', 'b', 'c'] }),
      mail({ personArns: ['arn:aws:chime:us-east-1:123456789012:app-instance/other/user/x'] }),
      mail({ channelArn: `${APP}/user/not-a-channel` }),
      mail({ requestId: 'x' }),
      mail({ start: 'not a time' }),
      mail({ length: 1000 }),
      mail({ timeZone: 'Not/AZone' }),
    ]) expect(transactionalMailOf(bad)).toBeNull();
  });

  it('goes to both sides at their addresses on record, worded by the template, with the event attached', async () => {
    const email = jest.fn(async () => ({ emailed: ['customer-1', 'owner-1'], skipped: [], failed: [], muted: [] }));
    const sent = await sendTransactionalMail(transactionalMailOf(mail())!, {
      email: email as never,
      voice: async () => ({ copy: {}, assistantName: 'Assistant' } as never),
    });
    expect(sent).toBe(true);
    const args = (email.mock.calls[0] as unknown as [Record<string, any>])[0];
    expect(args).toMatchObject({ personArns: [`${APP}/user/customer-1`, `${APP}/user/owner-1`], kind: 'meeting-invitation', conversationId: 'chan-1' });
    // No channel: the owner is not a member of the conversation, so no reply address is minted for them.
    expect(args.channelArn).toBeUndefined();
    expect(args.subject).toBe('Meeting confirmed: Mon, Dec 7, 2026, 1:00 PM PST');
    expect(args.bodyText).toContain('30-minute meeting on Mon, Dec 7, 2026, 1:00 PM PST is confirmed');
    expect(args.attachments).toEqual([expect.objectContaining({ fileName: 'meeting.ics', contentType: expect.stringContaining('text/calendar') })]);
    expect(args.attachments[0].content).toContain('DTSTART:20261207T210000Z');
  });

  it('reaches SES as an attachment, its file name held to a safe alphabet', () => {
    const input = sendEmailInput({ from: 'a@example.com', to: 'b@example.com', subject: 's', text: 't', html: 'h', attachments: [{ fileName: 'meet\r\ning/../x.ics', contentType: 'text/calendar', content: 'BEGIN:VCALENDAR' }] });
    const [att] = input.Content!.Simple!.Attachments!;
    expect(att.FileName).toBe('meet_ing_.._x.ics');
    expect(att.ContentDisposition).toBe('ATTACHMENT');
    expect(Buffer.from(att.RawContent!).toString('utf8')).toBe('BEGIN:VCALENDAR');
  });
});
