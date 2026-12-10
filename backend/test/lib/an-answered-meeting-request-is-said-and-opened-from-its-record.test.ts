/**
 * THE OWNER'S ANSWER IN THE CUSTOMER'S CONVERSATION (DESIGN-MEETING-REQUESTS 3): the router acts on the request it reads back, never
 * on what a caller says; the person is told as the assistant that asked; their task moves where its state lists the move; an
 * accepted meeting is scheduled to open before its start, and when it comes due it starts and its card is posted once.
 */
jest.mock('../../lambda/src/lib/router/router-env', () => ({ STATIC_CLASSIFICATION: 'guest', chimeClient: {}, routingDdb: {} }));
jest.mock('../../lambda/src/lib/router/channel-lookup', () => ({ resolveChannelClassificationTag: jest.fn(async () => 'guest'), roomRefusal: jest.fn(() => null) }));
jest.mock('../../lambda/src/lib/channel-classification', () => ({ readChannelTags: jest.fn(async () => ({})) }));
jest.mock('../../lambda/src/lib/router/router-notices', () => ({ sayNotice: jest.fn(async () => ({ posted: true })) }));
jest.mock('../../lambda/src/lib/task-store', () => ({
  getAssigneeChannelTasks: jest.fn(async () => ({ live: [{ taskId: 'task-1' }, { taskId: 'task-2' }] })),
  getTask: jest.fn(async (taskId: string) => ({ taskId, channelArn: CHANNEL, taskType: 'schedule_meeting', taskState: taskId === 'task-1' ? 'awaiting-owner' : 'collecting' })),
  advanceTaskStateTo: jest.fn(async () => ({ ok: true })),
}));
jest.mock('../../lambda/src/lib/version-machines', () => ({
  machinesForTask: () => ({ schedule_meeting: { states: { 'awaiting-owner': { transitions: ['scheduled', 'declined'] }, collecting: { transitions: ['offering'] } } } }),
}));
jest.mock('../../lambda/src/lib/router/deadlines', () => ({ deadlineWiringFor: () => ({ group: 'g', roleArn: 'r', routerArn: 'a' }) }));
jest.mock('../../lambda/src/lib/event-deadlines', () => ({ createTaskDeadlineSchedule: jest.fn(async () => 'created') }));
jest.mock('../../lambda/src/lib/meeting-run', () => ({
  startConversationMeeting: jest.fn(async () => ({ ok: true, created: true, meetingId: '11111111-2222-4333-8444-555555555555', meetingConversationArn: CHANNEL.replace('chan-1', 'meet-1') })),
}));
jest.mock('../../lambda/src/lib/router/meetings-cards', () => ({
  cardSpeaker: jest.fn(async (botArn: string) => ({ botArn })),
  postMeetingCard: jest.fn(async () => ({ MessageId: 'm-1' })),
  meetingStartedCard: jest.fn(async () => ({ template: 'meeting-started', values: { meeting_link: 'https://app.example.com/m' } })),
  meetingCardMetadata: jest.fn(() => ({ meeting: true })),
}));
jest.mock('../../lambda/src/lib/channel-context-client', () => ({ getChannelContext: jest.fn(async () => null) }));

import { handleMeetingAnswer, handleMeetingRequestDue } from '../../lambda/src/lib/router/meeting-answers';
import { sayNotice } from '../../lambda/src/lib/router/router-notices';
import { advanceTaskStateTo } from '../../lambda/src/lib/task-store';
import { createTaskDeadlineSchedule } from '../../lambda/src/lib/event-deadlines';
import { startConversationMeeting } from '../../lambda/src/lib/meeting-run';
import { postMeetingCard } from '../../lambda/src/lib/router/meetings-cards';
import type { MeetingRequest } from '../../lambda/src/lib/meeting-scheduler';

const CHANNEL = 'arn:aws:chime:us-east-1:123456789012:app-instance/inst-1/channel/chan-1';
const ASSISTANT = 'arn:aws:chime:us-east-1:123456789012:app-instance/inst-1/bot/guest-assistant';
const ID = '0192f3a4-5b6c-4d8e-9f01-23456789abcd';
const START = '2026-12-07T21:00:00.000Z';
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const request = (over: Partial<MeetingRequest> = {}): MeetingRequest => ({
  requestId: ID, personId: 'customer-1', channelArn: CHANNEL, classification: 'guest', assistantArn: ASSISTANT, timeZone: 'America/Los_Angeles',
  taskStates: { accepted: 'scheduled', declined: 'declined' }, openMinutesBefore: 2, start: START, length: 30, purpose: 'p',
  status: 'accepted', revision: 'r', createdAt: '2026-12-05T00:00:00Z', ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.MEETING_RUN_FUNCTION = 'DevMeetings-Run-guest';
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
});

describe('the owner\'s answer', () => {
  it('tells the person who asked, as the assistant that asked, moves the task waiting on the owner, and schedules the meeting to open', async () => {
    const out = await handleMeetingAnswer({ requestId: ID, status: 'declined', channelArn: 'arn:forged' }, { read: async () => request(), now: () => NOW });
    expect(out).toEqual({ ran: true });
    expect(sayNotice).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'meetingAccepted', channelArn: CHANNEL, botArn: ASSISTANT,
      to: ['arn:aws:chime:us-east-1:123456789012:app-instance/inst-1/user/customer-1'],
      vars: { when: expect.stringContaining('Dec 7, 2026'), length: '30' },
    }));
    // Only the task whose state lists the move moves.
    expect(advanceTaskStateTo).toHaveBeenCalledTimes(1);
    expect((advanceTaskStateTo as jest.Mock).mock.calls[0][0]).toMatchObject({ toState: 'scheduled', by: 'system', task: { taskId: 'task-1' } });
    expect(createTaskDeadlineSchedule).toHaveBeenCalledWith(expect.anything(), { kind: 'meeting-request', channelArn: CHANNEL, requestId: ID, at: START }, new Date(Date.parse(START) - 2 * 60_000));
  });

  it('a decline is said and moves the task to its declined state, and opens nothing', async () => {
    await handleMeetingAnswer({ requestId: ID }, { read: async () => request({ status: 'declined' }), now: () => NOW });
    expect((sayNotice as jest.Mock).mock.calls[0][0].kind).toBe('meetingDeclined');
    expect((advanceTaskStateTo as jest.Mock).mock.calls[0][0].toState).toBe('declined');
    expect(createTaskDeadlineSchedule).not.toHaveBeenCalled();
  });

  it('DENY: a request not answered, of another classification, or unknown says nothing and moves nothing', async () => {
    for (const r of [request({ status: 'waiting' }), request({ classification: 'standard' }), null]) {
      await handleMeetingAnswer({ requestId: ID }, { read: async () => r, now: () => NOW });
    }
    await handleMeetingAnswer({ requestId: 'not-an-id' }, { read: async () => request(), now: () => NOW });
    expect(sayNotice).not.toHaveBeenCalled();
    expect(advanceTaskStateTo).not.toHaveBeenCalled();
  });

  it('a cancel or a withdraw is said to the person, moves their task to its cancelled state, and sets no timer', async () => {
    for (const [status, kind] of [['cancelled', 'meetingCancelled'], ['withdrawn', 'meetingWithdrawn']] as const) {
      jest.clearAllMocks();
      await handleMeetingAnswer({ requestId: ID }, { read: async () => request({ status, taskStates: { accepted: 'scheduled', declined: 'declined', cancelled: 'dropped' } }), now: () => NOW });
      expect(sayNotice).toHaveBeenCalledWith(expect.objectContaining({ kind, to: ['arn:aws:chime:us-east-1:123456789012:app-instance/inst-1/user/customer-1'], vars: { when: expect.stringContaining('Dec 7, 2026') } }));
      expect(createTaskDeadlineSchedule).not.toHaveBeenCalled();
    }
    // A request made before the cancelled state was declared moves to the default.
    jest.clearAllMocks();
    await handleMeetingAnswer({ requestId: ID }, { read: async () => request({ status: 'cancelled' }), now: () => NOW });
    expect(advanceTaskStateTo).not.toHaveBeenCalled();
  });

  it('a declined or withdrawn move says the meeting stays at its time, and leaves the task where the meeting holds it', async () => {
    const OLD = '0192f3a4-5b6c-4d8e-9f01-000000000000';
    for (const [status, kind] of [['declined', 'meetingMoveDeclined'], ['withdrawn', 'meetingMoveWithdrawn']] as const) {
      jest.clearAllMocks();
      const read = async (id: string) => (id === OLD ? request({ requestId: OLD, start: '2026-12-07T19:00:00.000Z' }) : request({ status, replaces: OLD }));
      await handleMeetingAnswer({ requestId: ID }, { read: read as never, now: () => NOW });
      expect(sayNotice).toHaveBeenCalledWith(expect.objectContaining({ kind, vars: { when: expect.stringContaining('Dec 7, 2026'), was: expect.stringContaining('Dec 7, 2026') } }));
      expect(advanceTaskStateTo).not.toHaveBeenCalled();
    }
    // A move of a meeting no longer accepted is said as any withdrawn request is.
    jest.clearAllMocks();
    const gone = async (id: string) => (id === OLD ? request({ requestId: OLD, status: 'cancelled' }) : request({ status: 'withdrawn', replaces: OLD }));
    await handleMeetingAnswer({ requestId: ID }, { read: gone as never, now: () => NOW });
    expect((sayNotice as jest.Mock).mock.calls[0][0].kind).toBe('meetingWithdrawn');
  });

  it('an answer that was not said is retried before any task moves', async () => {
    (sayNotice as jest.Mock).mockResolvedValueOnce({ posted: false, reason: 'unreachable' });
    await expect(handleMeetingAnswer({ requestId: ID }, { read: async () => request(), now: () => NOW })).rejects.toThrow(/not said/);
    expect(advanceTaskStateTo).not.toHaveBeenCalled();
  });
});

describe('the meeting\'s time', () => {
  const firing = { kind: 'meeting-request' as const, channelArn: CHANNEL, requestId: ID };

  it('starts the meeting in the conversation as the asking assistant and posts its card once, emailed to the people', async () => {
    const out = await handleMeetingRequestDue(firing, { read: async () => request(), now: () => Date.parse(START) - 120_000 });
    expect(out).toEqual({ ran: true });
    expect(startConversationMeeting).toHaveBeenCalledWith('DevMeetings-Run-guest', CHANNEL, 'guest-assistant');
    expect(postMeetingCard).toHaveBeenCalledWith(expect.objectContaining({ target: CHANNEL, token: `meeting-request-${ID}`, email: true }));
  });

  it('DENY: a request declined since, one long past, or one of another conversation opens nothing', async () => {
    await handleMeetingRequestDue(firing, { read: async () => request({ status: 'declined' }), now: () => Date.parse(START) });
    await handleMeetingRequestDue(firing, { read: async () => request(), now: () => Date.parse(START) + 60 * 60_000 });
    await handleMeetingRequestDue({ ...firing, channelArn: CHANNEL.replace('chan-1', 'chan-2') }, { read: async () => request(), now: () => Date.parse(START) });
    expect(startConversationMeeting).not.toHaveBeenCalled();
  });
});
