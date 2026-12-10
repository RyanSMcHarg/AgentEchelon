/**
 * THE TWO SCHEDULING TOOLS (DESIGN-MEETING-REQUESTS): `read_owner_availability` offers the declared owner's free starts, and
 * `request_meeting` asks for one. Each is answered by the meeting scheduler, which holds the owner's grant; the turn names no owner
 * and sees no calendar, only free starts and the request's outcome.
 */
export const READ_OWNER_AVAILABILITY_TOOL = 'read_owner_availability';
export const REQUEST_MEETING_TOOL = 'request_meeting';
/** The person's own requests and meetings (DESIGN-MEETING-REQUESTS 4). */
export const MY_MEETINGS_TOOL = 'my_meetings';
/** Cancels the person's own accepted meeting, or withdraws their waiting request (DESIGN-MEETING-REQUESTS 4). */
export const CANCEL_MEETING_TOOL = 'cancel_meeting';
/** Asks to move the person's own accepted meeting to another free start (DESIGN-MEETING-REQUESTS 4). */
export const RESCHEDULE_MEETING_TOOL = 'reschedule_meeting';
export const MEETING_TOOLS: readonly string[] = [READ_OWNER_AVAILABILITY_TOOL, REQUEST_MEETING_TOOL, MY_MEETINGS_TOOL, CANCEL_MEETING_TOOL, RESCHEDULE_MEETING_TOOL];

/** The scheduler's fixed function name, from the deployment's function prefix, which every processor already carries. */
export const meetingSchedulerName = (deploymentPrefix: string): string => `${deploymentPrefix}MeetingRequests-Scheduler`;
/** The scheduler's alias the console asks through, the only one that lists and answers requests. */
export const MEETING_SCHEDULER_CONSOLE_ALIAS = 'console';
/** The ops a turn asks, through the unqualified function. */
export const MEETING_TURN_OPS: readonly string[] = ['availability', 'request', 'mine', 'cancel-own', 'reschedule-own'];
/** The ops the console asks, through the `console` alias alone. */
export const MEETING_CONSOLE_OPS: readonly string[] = ['list', 'answer', 'cancel', 'move', 'starts'];

export const readOwnerAvailabilitySpec = () => ({
  toolSpec: {
    name: READ_OWNER_AVAILABILITY_TOOL,
    description: 'The free start times for a meeting with the person this deployment books time with, in their time zone. '
      + 'Answers start times only, never what makes a time busy. Offer two or three of them.',
    inputSchema: {
      json: {
        type: 'object',
        properties: {
          length: { type: 'number', description: 'The meeting length in minutes, one of the lengths the deployment allows (often 15, 30 or 60).' },
          from: { type: 'string', description: 'Optional: the earliest date to look from, YYYY-MM-DD.' },
          days: { type: 'number', description: 'Optional: how many days to look across from there, 1 to 14. Default 14.' },
        },
        required: ['length'],
      },
    },
  },
});

/** The specs of the scheduling tools a version lists, in a fixed order. */
export function meetingToolSpecs(offered: readonly string[]): unknown[] {
  return [
    ...(offered.includes(READ_OWNER_AVAILABILITY_TOOL) ? [readOwnerAvailabilitySpec()] : []),
    ...(offered.includes(REQUEST_MEETING_TOOL) ? [requestMeetingSpec()] : []),
    ...(offered.includes(MY_MEETINGS_TOOL) ? [myMeetingsSpec()] : []),
    ...(offered.includes(CANCEL_MEETING_TOOL) ? [cancelMeetingSpec()] : []),
    ...(offered.includes(RESCHEDULE_MEETING_TOOL) ? [rescheduleMeetingSpec()] : []),
  ];
}

export const rescheduleMeetingSpec = () => ({
  toolSpec: {
    name: RESCHEDULE_MEETING_TOOL,
    description: 'Asks to move one of this person\'s accepted meetings to another free start, which the person this deployment books time with accepts or declines; the meeting stands at its time until then. '
      + 'Call it only after the person confirmed which meeting (an id my_meetings answered) and the new start (one read_owner_availability offered).',
    inputSchema: { json: { type: 'object', properties: {
      requestId: { type: 'string', description: 'The accepted meeting\'s request id, exactly as my_meetings answered it.' },
      start: { type: 'string', description: 'The new start, exactly as read_owner_availability answered it (an ISO time).' },
    }, required: ['requestId', 'start'] } },
  },
});

export const myMeetingsSpec = () => ({
  toolSpec: {
    name: MY_MEETINGS_TOOL,
    description: 'The meetings this person asked for that are still ahead: each one\'s id, when it is, how long, and whether it waits for an answer or is accepted.',
    inputSchema: { json: { type: 'object', properties: {}, required: [] } },
  },
});

export const cancelMeetingSpec = () => ({
  toolSpec: {
    name: CANCEL_MEETING_TOOL,
    description: 'Cancels one of this person\'s accepted meetings, or withdraws a request still waiting for an answer. Call it only after the person confirmed which one, by an id my_meetings answered.',
    inputSchema: { json: { type: 'object', properties: { requestId: { type: 'string', description: 'The request id, exactly as my_meetings answered it.' } }, required: ['requestId'] } },
  },
});

export const requestMeetingSpec = () => ({
  toolSpec: {
    name: REQUEST_MEETING_TOOL,
    description: 'Asks the person this deployment books time with for a meeting at one free start, which they accept or decline. '
      + 'Call it only after the person confirmed the time, the length and the purpose. The start must be one read_owner_availability offered.',
    inputSchema: {
      json: {
        type: 'object',
        properties: {
          start: { type: 'string', description: 'The start, exactly as read_owner_availability answered it (an ISO time).' },
          length: { type: 'number', description: 'The meeting length in minutes.' },
          purpose: { type: 'string', description: 'What the meeting is for, in the person\'s own words.' },
        },
        required: ['start', 'length', 'purpose'],
      },
    },
  },
});
