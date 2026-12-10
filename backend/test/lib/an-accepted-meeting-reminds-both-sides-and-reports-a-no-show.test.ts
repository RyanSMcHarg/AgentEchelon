/**
 * AN ACCEPTED MEETING'S TIMERS (DESIGN-MEETING-REQUESTS 4): an accept sets the reminder, the opening and the no-show check, each a
 * one-time schedule naming the start it was set for. The reminder tells the person in their conversation (and by email) and the
 * owner by an admin notice; the no-show check tells the owner where the meeting's own record holds no attendee of the person who
 * asked. Every timer re-reads the request and does nothing for one no longer accepted at its start.
 */
jest.mock('../../lambda/src/lib/router/router-env', () => ({ STATIC_CLASSIFICATION: 'guest', chimeClient: {}, routingDdb: {} }));
jest.mock('../../lambda/src/lib/router/channel-lookup', () => ({ resolveChannelClassificationTag: jest.fn(async () => 'guest'), roomRefusal: jest.fn(() => null) }));
jest.mock('../../lambda/src/lib/channel-classification', () => ({ readChannelTags: jest.fn(async () => ({})) }));
jest.mock('../../lambda/src/lib/router/router-notices', () => ({ sayNotice: jest.fn(async () => ({ posted: true })) }));
jest.mock('../../lambda/src/lib/task-store', () => ({
  getAssigneeChannelTasks: jest.fn(async () => ({ live: [] })), getTask: jest.fn(), advanceTaskStateTo: jest.fn(),
}));
jest.mock('../../lambda/src/lib/version-machines', () => ({ machinesForTask: () => ({}) }));
jest.mock('../../lambda/src/lib/router/deadlines', () => ({ deadlineWiringFor: () => ({ group: 'g', roleArn: 'r', routerArn: 'a' }) }));
jest.mock('../../lambda/src/lib/event-deadlines', () => ({ createTaskDeadlineSchedule: jest.fn(async () => 'created') }));
jest.mock('../../lambda/src/lib/meeting-run', () => ({ startConversationMeeting: jest.fn() }));
jest.mock('../../lambda/src/lib/router/meetings-cards', () => ({ cardSpeaker: jest.fn(), postMeetingCard: jest.fn(), meetingStartedCard: jest.fn(), meetingCardMetadata: jest.fn() }));
jest.mock('../../lambda/src/lib/channel-context-client', () => ({ getChannelContext: jest.fn(async () => null) }));

import { handleMeetingAnswer, handleMeetingRequestDue, personAttended } from '../../lambda/src/lib/router/meeting-answers';
import { sayNotice } from '../../lambda/src/lib/router/router-notices';
import { createTaskDeadlineSchedule } from '../../lambda/src/lib/event-deadlines';
import { startConversationMeeting } from '../../lambda/src/lib/meeting-run';
import { meetingRequestsErrors, meetingRequestsOf } from '../../lib/config/meeting-requests';
import type { MeetingRequest } from '../../lambda/src/lib/meeting-scheduler';
import type { AdminNotice } from '../../lambda/src/lib/admin-notice';

const { meetingRequestFiringOf, taskDeadlineScheduleName } = jest.requireActual('../../lambda/src/lib/event-deadlines') as typeof import('../../lambda/src/lib/event-deadlines');

const APP = 'arn:aws:chime:us-east-1:123456789012:app-instance/inst-1';
const CHANNEL = `${APP}/channel/chan-1`;
const MEETING = `${APP}/channel/meet-1`;
const ASSISTANT = `${APP}/bot/guest-assistant`;
const CUSTOMER = `${APP}/user/customer-1`;
const ID = '0192f3a4-5b6c-4d8e-9f01-23456789abcd';
const START = '2026-12-07T21:00:00.000Z';
const S = Date.parse(START);
const MIN = 60_000;
const request = (over: Partial<MeetingRequest> = {}): MeetingRequest => ({
  requestId: ID, personId: 'customer-1', channelArn: CHANNEL, classification: 'guest', assistantArn: ASSISTANT, timeZone: 'America/Los_Angeles',
  taskStates: { accepted: 'scheduled', declined: 'declined' }, openMinutesBefore: 2, start: START, length: 30, purpose: 'my words, never posted',
  status: 'accepted', revision: 'r', createdAt: '2026-12-05T00:00:00Z', ...over,
});
const timer = (t?: 'reminder' | 'no-show', at = START) => ({ kind: 'meeting-request' as const, channelArn: CHANNEL, requestId: ID, at, ...(t ? { timer: t } : {}) });
const raised: AdminNotice[] = [];
const raise = jest.fn(async (n: AdminNotice) => { raised.push(n); return true; });
/** The booked conversation points to its meeting conversation, whose last meeting holds these attendees. */
const records = (attendees: string[] | null, last: Record<string, unknown> = {}) => async (arn: string) => (arn === CHANNEL
  ? { meetingConversation: attendees ? { channelArn: MEETING, at: START } : undefined }
  : arn === MEETING && attendees ? { lastMeeting: { meetingId: 'm-1', createdAt: new Date(S - 2 * MIN).toISOString(), attendeeKeys: new Set(attendees), ...last } } : null) as never;

beforeEach(() => {
  jest.clearAllMocks();
  raised.length = 0;
  process.env.MEETING_RUN_FUNCTION = 'DevMeetings-Run-guest';
  process.env.MEETING_CONSOLE_ORIGIN = 'https://console.example.com';
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('an accept sets the timers', () => {
  it('the reminder 15 minutes before, the opening 2 before and the no-show check 5 after, each naming the start', async () => {
    await handleMeetingAnswer({ requestId: ID }, { read: async () => request(), now: () => S - 24 * 60 * MIN });
    const set = (createTaskDeadlineSchedule as jest.Mock).mock.calls.map(([, f, at]) => [f.timer ?? 'opening', f.at, (at as Date).getTime() - S]);
    expect(set).toEqual([['reminder', START, -15 * MIN], ['opening', START, -2 * MIN], ['no-show', START, 5 * MIN]]);
  });

  it('a request with its own timings keeps them; a reminder of 0, or one already past, is not set', async () => {
    await handleMeetingAnswer({ requestId: ID }, { read: async () => request({ reminderMinutesBefore: 60, noShowMinutesAfter: 10 }), now: () => S - 24 * 60 * MIN });
    expect((createTaskDeadlineSchedule as jest.Mock).mock.calls.map(([, f, at]) => [f.timer ?? 'opening', (at as Date).getTime() - S])).toEqual([['reminder', -60 * MIN], ['opening', -2 * MIN], ['no-show', 10 * MIN]]);
    for (const [r, now] of [[request({ reminderMinutesBefore: 0 }), S - 24 * 60 * MIN], [request(), S - 10 * MIN]] as const) {
      (createTaskDeadlineSchedule as jest.Mock).mockClear();
      await handleMeetingAnswer({ requestId: ID }, { read: async () => r, now: () => now });
      expect((createTaskDeadlineSchedule as jest.Mock).mock.calls.map(([, f]) => f.timer ?? 'opening')).toEqual(['opening', 'no-show']);
    }
  });

  it('where meetings are not served, only the reminder is set', async () => {
    delete process.env.MEETING_RUN_FUNCTION;
    await handleMeetingAnswer({ requestId: ID }, { read: async () => request(), now: () => S - 24 * 60 * MIN });
    expect((createTaskDeadlineSchedule as jest.Mock).mock.calls.map(([, f]) => f.timer ?? 'opening')).toEqual(['reminder']);
  });

  it('each timer is a schedule of its own, and a firing carries only a known timer and a real start', () => {
    const names = new Set(['', '-reminder', '-no-show'].map((s) => taskDeadlineScheduleName(CHANNEL, `meeting-request-${ID}${s}`)));
    expect(names.size).toBe(3);
    expect(meetingRequestFiringOf({ ...timer('reminder'), extra: 'x' })).toEqual(timer('reminder'));
    expect(meetingRequestFiringOf({ kind: 'meeting-request', channelArn: CHANNEL, requestId: ID })).toEqual({ kind: 'meeting-request', channelArn: CHANNEL, requestId: ID });
    expect(meetingRequestFiringOf({ ...timer(), timer: 'cancel' })).toBeNull();
    expect(meetingRequestFiringOf({ ...timer(), at: 'soon' })).toBeNull();
  });
});

describe('the reminder', () => {
  it('tells the person in their conversation as the asking assistant, emailed to them, and the owner by its notice', async () => {
    const out = await handleMeetingRequestDue(timer('reminder'), { read: async () => request(), now: () => S - 15 * MIN, raise });
    expect(out).toEqual({ ran: true });
    expect(sayNotice).toHaveBeenCalledWith({
      kind: 'meetingReminder', channelArn: CHANNEL, botArn: ASSISTANT, to: [CUSTOMER],
      vars: { when: expect.stringContaining('Dec 7, 2026'), length: '30', minutes: '15', notifyPerson: CUSTOMER },
    });
    expect(raised.map((n) => n.messageType)).toEqual(['meeting-reminder']);
    // The owner's notice carries the request's own values and the console link, never the customer's words.
    expect(JSON.stringify(raised[0])).toContain(`https://console.example.com/?admin=meeting_requests&request=${ID}`);
    expect(JSON.stringify(raised[0])).not.toContain('my words');
    expect(startConversationMeeting).not.toHaveBeenCalled();
  });

  it('a reminder that was not said is retried, and the owner is not told until it is', async () => {
    (sayNotice as jest.Mock).mockResolvedValueOnce({ posted: false, reason: 'refused' });
    await expect(handleMeetingRequestDue(timer('reminder'), { read: async () => request(), now: () => S - 15 * MIN, raise })).rejects.toThrow('not said');
    expect(raise).not.toHaveBeenCalled();
  });
});

describe('the no-show check', () => {
  it('the person joined: nothing is raised', async () => {
    const out = await handleMeetingRequestDue(timer('no-show'), { read: async () => request(), now: () => S + 5 * MIN, raise, context: records(['customer-1 att-1', 'owner-1 att-2']) });
    expect(out).toEqual({ ran: false, reason: 'attended' });
    expect(raise).not.toHaveBeenCalled();
  });

  it('the person never joined: the owner is told once, by the request id and the start', async () => {
    for (const context of [records(['owner-1 att-2']), records(null), records(['customer-1 att-1'], { endedAt: new Date(S - 60 * MIN).toISOString() })]) {
      raised.length = 0;
      expect(await handleMeetingRequestDue(timer('no-show'), { read: async () => request(), now: () => S + 5 * MIN, raise, context })).toEqual({ ran: true });
      expect(raised.map((n) => n.messageType)).toEqual(['meeting-no-show']);
      expect(JSON.stringify(raised[0])).not.toContain('my words');
    }
  });

  it('an attendee is the person\'s only by its key: another person whose id begins with theirs is not them', () => {
    expect(personAttended(request(), { lastMeeting: { meetingId: 'm', createdAt: START, attendeeKeys: ['customer-10 att-1'] } } as never, S + 5 * MIN)).toBe(false);
    expect(personAttended(request(), { lastMeeting: { meetingId: 'm', createdAt: START, attendeeKeys: ['customer-1 att-1'] } } as never, S + 5 * MIN)).toBe(true);
  });

  it('a no-show notice that could not be raised is retried', async () => {
    raise.mockResolvedValueOnce(false);
    await expect(handleMeetingRequestDue(timer('no-show'), { read: async () => request(), now: () => S + 5 * MIN, raise, context: records(null) })).rejects.toThrow('not raised');
  });
});

describe('DENY: a timer acts only on the request as it is now', () => {
  it('a request moved to another start, no longer accepted, or of another conversation: nothing is said, raised or opened', async () => {
    const cases: Array<[ReturnType<typeof timer>, MeetingRequest]> = [];
    for (const t of ['reminder', 'no-show', undefined] as const) {
      cases.push([timer(t, '2026-12-08T21:00:00.000Z'), request()]);
      cases.push([timer(t), request({ status: 'declined' })]);
      cases.push([{ ...timer(t), channelArn: `${APP}/channel/chan-2` }, request()]);
    }
    for (const [f, r] of cases) {
      const out = await handleMeetingRequestDue(f, { read: async () => r, now: () => S - 15 * MIN, raise, context: records(null) });
      expect(out.ran).toBe(false);
    }
    expect(sayNotice).not.toHaveBeenCalled();
    expect(raise).not.toHaveBeenCalled();
    expect(startConversationMeeting).not.toHaveBeenCalled();
  });

  it('a reminder whose start has passed says nothing', async () => {
    expect(await handleMeetingRequestDue(timer('reminder'), { read: async () => request(), now: () => S + MIN, raise })).toEqual({ ran: false, reason: 'past' });
    expect(sayNotice).not.toHaveBeenCalled();
  });
});

describe('the deployment\'s timings', () => {
  const base = { owner: 'owner-1', connector: 'gcal', timeZone: 'America/Los_Angeles', hours: { start: '09:00', end: '17:00' } };
  const connectors = [{ id: 'gcal', vendor: 'google-calendar' }];
  it('default to 15 minutes before and 5 after, and refuse a timing out of bounds', () => {
    expect(meetingRequestsOf(base)).toMatchObject({ reminderMinutesBefore: 15, noShowMinutesAfter: 5 });
    expect(meetingRequestsErrors({ ...base, reminderMinutesBefore: 0, noShowMinutesAfter: 60 }, connectors)).toEqual([]);
    expect(meetingRequestsErrors({ ...base, reminderMinutesBefore: -1, noShowMinutesAfter: 0 }, connectors)).toEqual([
      'meetingRequests.reminderMinutesBefore is 0 to 1440', 'meetingRequests.noShowMinutesAfter is 1 to 60',
    ]);
  });
});
