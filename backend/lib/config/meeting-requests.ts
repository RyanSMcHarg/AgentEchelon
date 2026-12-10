/**
 * MEETING REQUESTS (`meetingRequests` in deploy.config.json, the `meeting-requests` capability; DESIGN-MEETING-REQUESTS).
 *
 * A deployment that fronts one person names that person (`owner`, their person id) and the connector that holds their calendar
 * grant (`connector`, a `google-calendar` connector the owner granted from Linked accounts). A customer's assistant offers the
 * owner's free starts and asks for one; the owner accepts or declines it in the console.
 *
 * The owner is declared, never chosen: no turn can name another person, and a deployment that declares none stands up no reader
 * and offers no tool (tenet D10). Working hours, the time zone, the horizon and the lengths are the deployment's (owner decision 4).
 */
import { contextJson } from './context-json';

/** A deployment's meeting requests. */
export interface MeetingRequestsConfig {
  /** The person whose calendar is read and who answers each request: their person id (the AppInstanceUser id). */
  owner: string;
  /** The declared `google-calendar` connector that holds the owner's grant. */
  connector: string;
  /** An IANA time zone, such as `America/Los_Angeles`: working hours and the starts offered are in it. */
  timeZone: string;
  /** Working hours on a working day, `HH:MM` 24-hour, in the time zone. A meeting starts and ends inside them. */
  hours: { start: string; end: string };
  /** Working days, 1 (Monday) to 7 (Sunday). Default Monday to Friday. */
  days?: number[];
  /** How far ahead a start may be offered, in days. Default 60. */
  horizonDays?: number;
  /** The lengths a meeting may be, in minutes, each a multiple of 15. Default 15, 30 and 60. */
  lengths?: number[];
  /** How soon a start may be, in minutes from now. Default 120. */
  leadMinutes?: number;
  /**
   * The states of the customer's own task an answer moves it to, where the task's current state lists the move: `accepted` and
   * `declined`, and `cancelled` for a cancel or a withdraw. Default `scheduled`, `declined` and `cancelled`. A task whose machine lists
   * none is not moved; the person is still told.
   */
  taskStates?: { accepted?: string; declined?: string; cancelled?: string };
  /** How long before the start the meeting is opened in the conversation, in minutes. Default 2. */
  openMinutesBefore?: number;
  /** How long before the start both sides are reminded, in minutes. Default 15; 0 sends no reminder. */
  reminderMinutesBefore?: number;
  /** How long after the start a person who asked and never joined is reported to the owner, in minutes. Default 5. */
  noShowMinutesAfter?: number;
}

export const MEETING_STEP_MINUTES = 15;
export const DEFAULT_WORKING_DAYS = [1, 2, 3, 4, 5];
export const DEFAULT_HORIZON_DAYS = 60;
export const DEFAULT_LENGTHS = [15, 30, 60];
export const DEFAULT_LEAD_MINUTES = 120;
export const DEFAULT_TASK_STATES = { accepted: 'scheduled', declined: 'declined', cancelled: 'cancelled' } as const;
export const DEFAULT_OPEN_MINUTES_BEFORE = 2;
export const DEFAULT_REMINDER_MINUTES_BEFORE = 15;
export const DEFAULT_NO_SHOW_MINUTES_AFTER = 5;
const STATE_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
/** The longest a purpose may be, in characters, in the person's own words. */
export const MEETING_PURPOSE_MAX = 300;

const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function validZone(tz: unknown): boolean {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Every problem with the declaration; empty when it is well formed or absent. */
export function meetingRequestsErrors(raw: unknown, connectors: ReadonlyArray<{ id: string; vendor: string }>): string[] {
  if (raw === undefined || raw === null) return [];
  const at = 'meetingRequests';
  if (typeof raw !== 'object' || Array.isArray(raw)) return [`${at} is an object`];
  const c = raw as Partial<MeetingRequestsConfig>;
  const errors: string[] = [];
  if (typeof c.owner !== 'string' || !PERSON_ID.test(c.owner)) errors.push(`${at}.owner is the owner's person id`);
  const connector = connectors.find((k) => k.id === c.connector);
  if (!connector) errors.push(`${at}.connector names a declared connector`);
  else if (connector.vendor !== 'google-calendar') errors.push(`${at}.connector "${connector.id}" is a ${connector.vendor} connector, not google-calendar`);
  if (!validZone(c.timeZone)) errors.push(`${at}.timeZone is an IANA time zone`);
  if (!c.hours || !HHMM.test(String(c.hours.start)) || !HHMM.test(String(c.hours.end)) || minutesOf(c.hours.end) <= minutesOf(c.hours.start)) {
    errors.push(`${at}.hours is { start, end } as HH:MM, the end after the start`);
  } else if (minutesOf(c.hours.start) % MEETING_STEP_MINUTES || minutesOf(c.hours.end) % MEETING_STEP_MINUTES) {
    errors.push(`${at}.hours start and end on a ${MEETING_STEP_MINUTES}-minute boundary`);
  }
  if (c.days !== undefined && (!Array.isArray(c.days) || !c.days.length || c.days.some((d) => !Number.isInteger(d) || d < 1 || d > 7))) {
    errors.push(`${at}.days lists working days, 1 (Monday) to 7 (Sunday)`);
  }
  if (c.horizonDays !== undefined && (!Number.isInteger(c.horizonDays) || c.horizonDays < 1 || c.horizonDays > 180)) errors.push(`${at}.horizonDays is 1 to 180`);
  if (c.lengths !== undefined && (!Array.isArray(c.lengths) || !c.lengths.length || c.lengths.some((l) => !Number.isInteger(l) || l < MEETING_STEP_MINUTES || l > 240 || l % MEETING_STEP_MINUTES))) {
    errors.push(`${at}.lengths are minutes, each a multiple of ${MEETING_STEP_MINUTES} up to 240`);
  }
  if (c.leadMinutes !== undefined && (!Number.isInteger(c.leadMinutes) || c.leadMinutes < 0 || c.leadMinutes > 10_080)) errors.push(`${at}.leadMinutes is 0 to 10080`);
  if (c.taskStates !== undefined && (typeof c.taskStates !== 'object' || Object.entries(c.taskStates).some(([k, v]) => (k !== 'accepted' && k !== 'declined' && k !== 'cancelled') || typeof v !== 'string' || !STATE_NAME.test(v)))) {
    errors.push(`${at}.taskStates names the accepted, declined and cancelled states by their machine names`);
  }
  if (c.openMinutesBefore !== undefined && (!Number.isInteger(c.openMinutesBefore) || c.openMinutesBefore < 0 || c.openMinutesBefore > 30)) errors.push(`${at}.openMinutesBefore is 0 to 30`);
  if (c.reminderMinutesBefore !== undefined && (!Number.isInteger(c.reminderMinutesBefore) || c.reminderMinutesBefore < 0 || c.reminderMinutesBefore > 1440)) errors.push(`${at}.reminderMinutesBefore is 0 to 1440`);
  if (c.noShowMinutesAfter !== undefined && (!Number.isInteger(c.noShowMinutesAfter) || c.noShowMinutesAfter < 1 || c.noShowMinutesAfter > 60)) errors.push(`${at}.noShowMinutesAfter is 1 to 60`);
  return errors;
}

/** The declaration with its defaults filled. */
/** The requests table's fixed name, so a classification's router reads a request by name with no deploy-time reference. */
export const meetingRequestsTableName = (resourcePrefix: string): string => `${resourcePrefix}-meeting-requests`;

export function meetingRequestsOf(c: MeetingRequestsConfig): Required<MeetingRequestsConfig> & { taskStates: { accepted: string; declined: string; cancelled: string } } {
  return {
    owner: c.owner,
    connector: c.connector,
    timeZone: c.timeZone,
    hours: { start: c.hours.start, end: c.hours.end },
    days: [...(c.days ?? DEFAULT_WORKING_DAYS)],
    horizonDays: c.horizonDays ?? DEFAULT_HORIZON_DAYS,
    lengths: [...(c.lengths ?? DEFAULT_LENGTHS)],
    leadMinutes: c.leadMinutes ?? DEFAULT_LEAD_MINUTES,
    taskStates: { accepted: c.taskStates?.accepted ?? DEFAULT_TASK_STATES.accepted, declined: c.taskStates?.declined ?? DEFAULT_TASK_STATES.declined, cancelled: c.taskStates?.cancelled ?? DEFAULT_TASK_STATES.cancelled },
    openMinutesBefore: c.openMinutesBefore ?? DEFAULT_OPEN_MINUTES_BEFORE,
    reminderMinutesBefore: c.reminderMinutesBefore ?? DEFAULT_REMINDER_MINUTES_BEFORE,
    noShowMinutesAfter: c.noShowMinutesAfter ?? DEFAULT_NO_SHOW_MINUTES_AFTER,
  };
}

/** The declaration from context, where it is a JSON string (`-c meetingRequests=...`) or an object. */
export function parseMeetingRequests(raw: unknown): MeetingRequestsConfig | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  return contextJson(raw) as MeetingRequestsConfig;
}
