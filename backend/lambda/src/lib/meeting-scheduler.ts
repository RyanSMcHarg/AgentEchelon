/**
 * THE MEETING SCHEDULER (DESIGN-MEETING-REQUESTS): the one function that holds the declared owner's calendar grant and the meeting
 * requests. Its effects are injected, so every rule here is tested without AWS.
 *
 * WHO MAY ASK WHAT, BY THE QUALIFIER (the pattern of `task-service-callers.ts`): a turn's processor invokes the unqualified function
 * and is served `availability` and `request` alone; the console's meeting requests route invokes the `console` alias, granted to it
 * alone, and is served `list` and `answer` alone. Any other qualifier is served nothing. IAM cannot limit an invoke to one op, and
 * the qualifier is what Lambda names in `invokedFunctionArn`, so a processor cannot answer a request.
 */
import { MEETING_PURPOSE_MAX, type MeetingRequestsConfig } from '../../../lib/config/meeting-requests';
import { freeStarts, isFreeStart, zonedInstant, type BusyInterval } from './meeting-availability.js';
import { MEETING_CONSOLE_OPS, MEETING_SCHEDULER_CONSOLE_ALIAS, MEETING_TURN_OPS } from './meeting-tools.js';
import { meetingCustomerCancelledNoticeOf, meetingRequestNoticeOf, meetingWithdrawnNoticeOf, ownerTime } from './meeting-request-notice.js';
import type { AdminNotice } from './admin-notice.js';
import { userArnFor } from './person-arn.js';

const MINUTE = 60_000;
/** The most starts one availability answer carries. */
export const MAX_STARTS_ANSWERED = 40;
export const MAX_DAYS_ASKED = 14;

/** `withdrawn`: cancelled while it still waited; `cancelled`: cancelled once accepted (DESIGN-MEETING-REQUESTS 4). */
export type MeetingRequestStatus = 'waiting' | 'accepted' | 'declined' | 'withdrawn' | 'cancelled';

/** One accepted meeting's time on the owner's bookings record (`MeetingStore.bookings`). */
export interface MeetingBooking { requestId: string; start: string; end: string }

export interface MeetingRequest {
  /** The answer is recorded and its hand-off to the customer's conversation (`onAnswered`) has not been made yet. */
  untold?: true;
  requestId: string;
  personId: string;
  channelArn: string;
  classification: string;
  /** The deployment's owner, who answers it (`meetingRequests.owner`). */
  owner?: string;
  /** The assistant whose turn asked, which says the answer in the conversation and opens the meeting there. */
  assistantArn: string;
  /** The owner's time zone when it was asked, which the answer is said in. */
  timeZone: string;
  /** The states the person's task moves to on an answer (`meetingRequests.taskStates`). */
  taskStates: { accepted: string; declined: string; cancelled?: string };
  /** How long before the start the meeting is opened, in minutes. */
  openMinutesBefore: number;
  /** Minutes before the start both sides are reminded; 0 sends none. Absent on a request made before reminders: the default. */
  reminderMinutesBefore?: number;
  /** Minutes after the start a person who never joined is reported. Absent on a request made before: the default. */
  noShowMinutesAfter?: number;
  /** ISO instant. */
  start: string;
  length: number;
  /** The customer's own words, bounded, shown to the owner in the console alone. */
  purpose: string;
  status: MeetingRequestStatus;
  /** Changes when the request does; an answer names the one it was given for. */
  revision: string;
  createdAt: string;
  answeredBy?: string;
  answeredAt?: string;
  /** Who cancelled or withdrew it: the person who asked, or the owner from the console. */
  cancelledBy?: string;
  cancelledAt?: string;
  /** A reschedule: the accepted request this one would move, which stands until this one is accepted. */
  replaces?: string;
  /** The request that moved this one, once accepted: this one was retired without a word or a mail. */
  replacedBy?: string;
  /** The calendar event's UID, the first request's id: a moved meeting keeps it, so each calendar moves its event. Absent: this request's id. */
  calendarUid?: string;
  /** How many times the meeting was moved: the event's SEQUENCE. Absent: 0. */
  sequence?: number;
}

export interface MeetingStore {
  /** Records the request and the person's open marker together; false when the person already holds an open request. */
  open(request: MeetingRequest, openUntil: number, opts?: { marker?: boolean }): Promise<boolean>;
  get(requestId: string): Promise<MeetingRequest | null>;
  waiting(): Promise<MeetingRequest[]>;
  /** The accepted requests, from the same listing index. */
  accepted(): Promise<MeetingRequest[]>;
  /** One person's requests, from the person index. */
  mine(personId: string): Promise<MeetingRequest[]>;
  /** Records a cancel or a withdraw on the condition the request is still at its status and revision; false when it is not. */
  cancel(request: MeetingRequest, status: 'withdrawn' | 'cancelled', actor: string, at: string, revision: string, replacedBy?: string): Promise<boolean>;
  /**
   * Records the answer, marked `untold` until its hand-off is made, on the condition the request still waits at this revision; false
   * when it does not. An accept passes the owner's bookings as it read them and the times they hold now: the two are written in one
   * transaction, on the condition the bookings are still at the revision read, so of two accepts read together only one lands.
   */
  answer(request: MeetingRequest, status: Exclude<MeetingRequestStatus, 'waiting'>, actor: string, at: string, revision: string,
    booked?: { revision?: string; next: string; times: MeetingBooking[] }): Promise<boolean>;
  /** The owner's accepted times ahead, read consistently, and the revision they were read at (none before the first accept). */
  bookings(): Promise<{ revision?: string; times: MeetingBooking[] }>;
  /** The answer's hand-off was made: its `untold` mark is removed. */
  told(request: MeetingRequest): Promise<void>;
}

export interface SchedulerDeps {
  cfg: Required<MeetingRequestsConfig> & { taskStates: { accepted: string; declined: string; cancelled: string } };
  /** The owner's busy times in [from, to); throws when the calendar cannot be read. */
  busy: (from: Date, to: Date) => Promise<BusyInterval[]>;
  store: MeetingStore;
  /** Puts a notice on the admin notice bus; false when it could not. */
  raise: (notice: AdminNotice) => Promise<boolean>;
  consoleOrigin: string;
  now: () => Date;
  newId: () => string;
  /** What an answer sets moving in the customer's conversation (the task, the confirmation, the join card, the invitation). */
  onAnswered?: (request: MeetingRequest) => Promise<void>;
  /**
   * Whether each of these is a member of the conversation now, read live (never remembered); false when any is not or the read
   * failed. Absent: no request is taken, since nothing can prove whose turn it was.
   */
  members?: (channelArn: string, memberArns: string[]) => Promise<boolean>;
  /**
   * The conversation's `classification` tag, read live; undefined when it is missing, unknown or unreadable. Absent: no turn is
   * served, since the classification names the router an answer goes through and nothing would prove it is the conversation's.
   */
  classificationOf?: (channelArn: string) => Promise<string | undefined>;
}

const PERSON_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const CHANNEL_ARN = /^arn:aws[a-z-]*:chime:[a-z0-9-]+:\d{12}:app-instance\/[A-Za-z0-9-]+\/channel\/[A-Za-z0-9._-]+$/;
const CLASSIFICATION = /^[a-z][a-z0-9-]{0,30}$/;
const ASSISTANT_ARN = /^arn:aws[a-z-]*:chime:[a-z0-9-]+:\d{12}:app-instance\/[A-Za-z0-9-]+\/bot\/[A-Za-z0-9._-]+$/;
/** The app instance an ARN names, so an assistant and a conversation of different instances are refused together. */
const instanceOf = (arn: string): string => arn.split('/').slice(0, 2).join('/');
const ID = /^[0-9a-f-]{36}$/i;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The purpose as the owner reads it: the person's words, without control characters, bounded. */
export function cleanPurpose(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const text = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim();
  return text && text.length <= MEETING_PURPOSE_MAX ? text : null;
}

/**
 * The busy times with one meeting's own time taken out. A move's start is read against the owner's calendar, where the meeting it
 * moves already sits (its invitation is there), so the time that meeting leaves is free to the move and to nothing else.
 */
export function withoutOwnTime(busy: readonly BusyInterval[], own?: Pick<MeetingRequest, 'start' | 'length'>): BusyInterval[] {
  if (!own) return [...busy];
  const s = Date.parse(own.start);
  const e = s + own.length * MINUTE;
  if (!Number.isFinite(s)) return [...busy];
  const out: BusyInterval[] = [];
  for (const b of busy) {
    const bs = Date.parse(b.start);
    const be = Date.parse(b.end);
    if (!(bs < e && be > s)) { out.push(b); continue; }
    if (bs < s) out.push({ start: b.start, end: new Date(s).toISOString() });
    if (be > e) out.push({ start: new Date(e).toISOString(), end: b.end });
  }
  return out;
}

/** The owner's busy times around a start, read fresh; a move names the meeting it moves, whose own time is not counted busy. */
const busyAround = async (deps: SchedulerDeps, start: Date, length: number, moves?: MeetingRequest) =>
  withoutOwnTime(await deps.busy(new Date(start.getTime() - MINUTE), new Date(start.getTime() + (length + 1) * MINUTE)), moves);

async function availability(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const length = Number(input.length);
  if (!deps.cfg.lengths.includes(length)) return { error: `a meeting is ${deps.cfg.lengths.join(', ')} minutes long` };
  const now = deps.now();
  const day = typeof input.from === 'string' ? DAY.exec(input.from) : null;
  const from = day ? zonedInstant(Number(day[1]), Number(day[2]), Number(day[3]), 0, deps.cfg.timeZone) : now;
  const days = Math.min(MAX_DAYS_ASKED, Math.max(1, Number.isInteger(Number(input.days)) ? Number(input.days) : MAX_DAYS_ASKED));
  const to = new Date(Math.max(from.getTime(), now.getTime()) + days * 24 * 60 * MINUTE);
  const lo = new Date(Math.max(from.getTime(), now.getTime() + deps.cfg.leadMinutes * MINUTE));
  const hi = new Date(Math.min(to.getTime(), now.getTime() + deps.cfg.horizonDays * 24 * 60 * MINUTE));
  if (hi <= lo) return { timeZone: deps.cfg.timeZone, length, starts: [], note: 'that is outside the times a meeting may be offered' };
  const starts = freeStarts(await deps.busy(lo, hi), deps.cfg, length, { from: lo, to: hi, now }).slice(0, MAX_STARTS_ANSWERED);
  return { timeZone: deps.cfg.timeZone, length, starts: starts.map((s) => ({ start: s.toISOString(), local: ownerTime(s, deps.cfg.timeZone) })) };
}

/** The turn's own person, conversation, classification and assistant, each checked, and both read live as the conversation's members. */
async function turnOf(input: Record<string, unknown>, deps: SchedulerDeps): Promise<{ personId: string; channelArn: string; classification: string; assistantArn: string } | null> {
  const personId = String(input.personId ?? '');
  const channelArn = String(input.channelArn ?? '');
  const classification = String(input.classification ?? '');
  // THE TURN'S OWN, from the processor: a request names the person and the conversation it came from, never another.
  const assistantArn = String(input.assistantArn ?? '');
  if (!PERSON_ID.test(personId) || !CHANNEL_ARN.test(channelArn) || !CLASSIFICATION.test(classification)
    || !ASSISTANT_ARN.test(assistantArn) || instanceOf(assistantArn) !== instanceOf(channelArn)) return null;
  // THE PERSON AND THE ASSISTANT ARE THE CONVERSATION'S MEMBERS, read live here and not taken on the processor's word (tenet D3):
  // a request names no one outside the conversation it came from, so its invitation reaches no one else.
  const personArn = userArnFor(instanceOf(channelArn), personId);
  if (!deps.members || !(await deps.members(channelArn, [personArn, assistantArn]))) {
    console.warn(JSON.stringify({ _event: 'meeting_request_refused_not_members', channelArn }));
    return null;
  }
  // THE CLASSIFICATION IS THE CONVERSATION'S OWN, read from its tag: it names the router every answer goes through, so a turn
  // naming another is refused, as is one whose tag cannot be read.
  if (!deps.classificationOf || (await deps.classificationOf(channelArn)) !== classification) {
    console.warn(JSON.stringify({ _event: 'meeting_request_refused_classification', channelArn }));
    return null;
  }
  return { personId, channelArn, classification, assistantArn };
}

async function request(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const turn = await turnOf(input, deps);
  if (!turn) return { error: 'this conversation cannot ask for a meeting' };
  const { personId, channelArn, classification, assistantArn } = turn;
  const length = Number(input.length);
  if (!deps.cfg.lengths.includes(length)) return { refused: 'LENGTH', error: `a meeting is ${deps.cfg.lengths.join(', ')} minutes long` };
  const purpose = cleanPurpose(input.purpose);
  if (!purpose) return { refused: 'PURPOSE', error: `say what the meeting is for in at most ${MEETING_PURPOSE_MAX} characters` };
  const start = new Date(String(input.start ?? ''));
  if (!Number.isFinite(start.getTime())) return { refused: 'START', error: 'name a start read_owner_availability offered' };
  const now = deps.now();
  // A FRESH READ: the model cannot book a busy time by naming it, nor one outside the hours, lead or horizon.
  if (!isFreeStart(start, length, await busyAround(deps, start, length), deps.cfg, now)) {
    return { refused: 'NOT_FREE', error: 'that time is not free; read the availability again and offer another' };
  }
  const r: MeetingRequest = {
    requestId: deps.newId(), personId, channelArn, classification, owner: deps.cfg.owner, assistantArn, timeZone: deps.cfg.timeZone,
    taskStates: { ...deps.cfg.taskStates }, openMinutesBefore: deps.cfg.openMinutesBefore,
    reminderMinutesBefore: deps.cfg.reminderMinutesBefore, noShowMinutesAfter: deps.cfg.noShowMinutesAfter, start: start.toISOString(), length, purpose,
    status: 'waiting', revision: deps.newId(), createdAt: now.toISOString(),
  };
  // ONE OPEN REQUEST PER PERSON, until it is answered or its time has passed.
  if (!(await deps.store.open(r, Math.floor(start.getTime() / 1000) + length * 60))) {
    return { refused: 'ALREADY_OPEN', error: 'this person already has a request waiting for an answer; ask them to wait for it' };
  }
  const raised = await deps.raise(meetingRequestNoticeOf({ requestId: r.requestId, start, length }, deps.cfg.timeZone, deps.consoleOrigin));
  if (!raised) console.error(JSON.stringify({ _event: 'meeting_request_unraised', requestId: r.requestId }));
  console.log(JSON.stringify({ _auditEvent: 'meeting_requested', requestId: r.requestId, personId, channelArn, start: r.start, length }));
  return { requestId: r.requestId, status: 'waiting', start: r.start, local: ownerTime(start, deps.cfg.timeZone), length };
}

/** A request as the console shows it. */
export const consoleView = (r: MeetingRequest, timeZone: string) => ({
  requestId: r.requestId, start: r.start, local: ownerTime(new Date(r.start), timeZone), length: r.length, purpose: r.purpose,
  status: r.status, revision: r.revision, createdAt: r.createdAt, channelArn: r.channelArn, ...(r.replaces ? { replaces: r.replaces } : {}),
});

async function list(deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const now = deps.now().getTime();
  const ahead = (rs: MeetingRequest[], status: MeetingRequestStatus) => rs.filter((r) => r.status === status && Date.parse(r.start) > now).sort((a, b) => a.start.localeCompare(b.start));
  const [waiting, accepted] = await Promise.all([deps.store.waiting(), deps.store.accepted()]);
  return { status: 200, body: {
    timeZone: deps.cfg.timeZone,
    requests: ahead(waiting, 'waiting').map((r) => consoleView(r, deps.cfg.timeZone)),
    accepted: ahead(accepted, 'accepted').map((r) => consoleView(r, deps.cfg.timeZone)),
  } };
}

/** THE PERSON'S OWN REQUESTS STILL AHEAD, for their turn: never another person's, and never the owner's identity. */
async function mine(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  // THE TURN'S OWN PERSON, a member of the conversation the turn came from, read live as a request's is.
  const turn = await turnOf(input, deps);
  if (!turn) return { error: 'this conversation cannot read meetings' };
  const { personId } = turn;
  const now = deps.now().getTime();
  const own = (await deps.store.mine(personId)).filter((r) => r.personId === personId && (r.status === 'waiting' || r.status === 'accepted') && Date.parse(r.start) > now);
  own.sort((a, b) => a.start.localeCompare(b.start));
  return { timeZone: deps.cfg.timeZone, meetings: own.map((r) => ({ requestId: r.requestId, status: r.status, start: r.start, local: ownerTime(new Date(r.start), deps.cfg.timeZone), length: r.length, purpose: r.purpose })) };
}

/**
 * A CANCEL OR A WITHDRAW, by whoever may make it: a waiting request is withdrawn, an accepted one still ahead is cancelled. The
 * same move again changes nothing and says what it was. The conversation is told, and an accepted meeting's calendar event is
 * cancelled for both sides, by the same hand-off an answer takes (`onAnswered`).
 */
async function cancelRequest(r: MeetingRequest, actor: string, revision: string, deps: SchedulerDeps): Promise<{ status: number; body: Record<string, unknown> }> {
  if (r.status === 'withdrawn' || r.status === 'cancelled') return { status: 200, body: { request: consoleView(r, deps.cfg.timeZone), repeated: true } };
  if (r.status !== 'waiting' && r.status !== 'accepted') return { status: 409, body: { error: `the request was ${r.status}`, code: 'REQUEST_ANSWERED' } };
  if (r.revision !== revision) return { status: 409, body: { error: 'the request changed since it was shown; read it again', code: 'REQUEST_CHANGED' } };
  if (Date.parse(r.start) <= deps.now().getTime()) return { status: 409, body: { error: 'the request\'s time has passed', code: 'REQUEST_PAST' } };
  const status = r.status === 'waiting' ? 'withdrawn' : 'cancelled';
  const at = deps.now().toISOString();
  const nextRevision = deps.newId();
  if (!(await deps.store.cancel(r, status, actor, at, nextRevision))) return { status: 409, body: { error: 'the request changed since it was shown; read it again', code: 'REQUEST_CHANGED' } };
  const changed: MeetingRequest = { ...r, status, cancelledBy: actor, cancelledAt: at, revision: nextRevision };
  console.log(JSON.stringify({ _auditEvent: status === 'withdrawn' ? 'meeting_request_withdrawn' : 'meeting_request_cancelled', requestId: r.requestId, actor, start: r.start }));
  // A CANCELLED MEETING TAKES ITS WAITING MOVES WITH IT, so an owner's later accept of one cannot book the meeting again. The cancel's
  // own notice says it; the move is withdrawn without one of its own.
  if (status === 'cancelled') await withdrawMovesOf(r, actor, at, deps);
  // THE OWNER IS TOLD WHEN THE CUSTOMER WITHDRAWS OR CANCELS, from values the scheduler makes; the owner's own cancel needs no notice.
  if (actor === r.personId) {
    const notice = status === 'withdrawn' ? meetingWithdrawnNoticeOf({ requestId: r.requestId, start: new Date(r.start) }, deps.cfg.timeZone, deps.consoleOrigin)
      : meetingCustomerCancelledNoticeOf({ requestId: r.requestId, start: new Date(r.start) }, deps.cfg.timeZone, deps.consoleOrigin);
    if (!(await deps.raise(notice))) console.error(JSON.stringify({ _event: 'meeting_cancel_unraised', requestId: r.requestId }));
  }
  if (deps.onAnswered) {
    try {
      await deps.onAnswered(changed);
    } catch (err) {
      console.error(JSON.stringify({ _event: 'meeting_cancel_unsent', requestId: r.requestId, name: (err as Error)?.name }));
      return { status: 502, body: { request: consoleView(changed, deps.cfg.timeZone), error: 'the cancel is recorded, and the customer could not be told yet', code: 'ANSWER_UNSENT' } };
    }
  }
  return { status: 200, body: { request: consoleView(changed, deps.cfg.timeZone) } };
}

/**
 * A MEETING THAT IS CANCELLED OR MOVED TAKES ITS WAITING MOVES WITH IT: each waiting request naming it in `replaces` is withdrawn,
 * without a notice of its own, so an accept of one never books a meeting that no longer stands.
 */
async function withdrawMovesOf(meeting: MeetingRequest, actor: string, at: string, deps: SchedulerDeps): Promise<void> {
  for (const move of (await deps.store.mine(meeting.personId)).filter((w) => w.status === 'waiting' && w.replaces === meeting.requestId)) {
    if (!(await deps.store.cancel(move, 'withdrawn', actor, at, deps.newId()))) {
      console.error(JSON.stringify({ _event: 'meeting_move_unwithdrawn', requestId: move.requestId, replaces: meeting.requestId }));
    }
  }
}

/** The owner's cancel, from the console, at the revision it was shown. */
async function consoleCancel(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const requestId = String(input.requestId ?? '');
  const revision = String(input.revision ?? '');
  const actor = String(input.actor ?? '');
  if (!ID.test(requestId) || !ID.test(revision) || !PERSON_ID.test(actor)) {
    return { status: 400, body: { error: 'a cancel names one request, the revision shown, and is made by a person', code: 'ANSWER_INVALID' } };
  }
  const r = await deps.store.get(requestId);
  if (!r) return { status: 404, body: { error: 'no meeting request has that id', code: 'REQUEST_UNKNOWN' } };
  return cancelRequest(r, actor, revision, deps);
}

/**
 * THE PERSON'S OWN CANCEL, from their turn: the request must be theirs and of this conversation (the processor names both, never
 * the model), else it is refused exactly as an unknown id is, so a guessed id says nothing about another person's request.
 */
async function ownCancel(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const requestId = String(input.requestId ?? '');
  const unknown = { error: 'no meeting of this person has that id; read my_meetings and name one it answered' };
  // THE TURN'S OWN PERSON AND CONVERSATION, each read live as a request's are.
  const turn = await turnOf(input, deps);
  if (!turn || !ID.test(requestId)) return unknown;
  const { personId, channelArn } = turn;
  const r = await deps.store.get(requestId);
  if (!r || r.personId !== personId || r.channelArn !== channelArn) {
    if (r) console.warn(JSON.stringify({ _event: 'meeting_cancel_refused_not_theirs', requestId }));
    return unknown;
  }
  const out = await cancelRequest(r, personId, r.revision, deps);
  const view = out.body.request as { status?: string; local?: string } | undefined;
  return out.status === 200 ? { requestId, status: view?.status, local: view?.local } : { error: String(out.body.error ?? 'it could not be cancelled'), code: out.body.code };
}

/**
 * AN ANSWER'S HAND-OFF to the customer's conversation (`onAnswered`), its `untold` mark removed once it is made. One that cannot be made
 * keeps the mark, and answering the same way again hands it off again, so a customer is never left untold by a passing failure.
 */
async function tell(r: MeetingRequest, deps: SchedulerDeps, opts: { repeated?: true } = {}): Promise<{ status: number; body: Record<string, unknown> }> {
  const { untold: _untold, ...told } = r;
  if (deps.onAnswered) {
    try {
      await deps.onAnswered(told);
    } catch (err) {
      console.error(JSON.stringify({ _event: 'meeting_answer_unsent', requestId: r.requestId, name: (err as Error)?.name }));
      return { status: 502, body: { request: consoleView(told, deps.cfg.timeZone), error: 'the answer is recorded, and the customer could not be told yet', code: 'ANSWER_UNSENT' } };
    }
  }
  await deps.store.told(r).catch((err) => console.warn(JSON.stringify({ _event: 'meeting_untold_mark_kept', requestId: r.requestId, name: (err as Error)?.name })));
  return { status: 200, body: { request: consoleView(told, deps.cfg.timeZone), ...(opts.repeated ? { repeated: true } : {}) } };
}

async function answer(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const requestId = String(input.requestId ?? '');
  const revision = String(input.revision ?? '');
  const decision = input.decision;
  const actor = String(input.actor ?? '');
  if (!ID.test(requestId) || !ID.test(revision) || (decision !== 'accept' && decision !== 'decline') || !PERSON_ID.test(actor)) {
    return { status: 400, body: { error: 'an answer names one request, the revision shown, accept or decline, and is made by a person', code: 'ANSWER_INVALID' } };
  }
  const r = await deps.store.get(requestId);
  if (!r) return { status: 404, body: { error: 'no meeting request has that id', code: 'REQUEST_UNKNOWN' } };
  const status = decision === 'accept' ? 'accepted' : 'declined';
  // IDEMPOTENT ON THE REQUEST: the same answer again changes nothing and says what it was. AN ANSWER THE CUSTOMER WAS NOT TOLD (its
  // hand-off could not be made, `untold`) is handed off again, so answering again is how the owner finishes it.
  if (r.status === status) {
    if (!r.untold) return { status: 200, body: { request: consoleView(r, deps.cfg.timeZone), repeated: true } };
    return tell(r, deps, { repeated: true });
  }
  if (r.status !== 'waiting') return { status: 409, body: { error: `the request was already ${r.status}`, code: 'REQUEST_ANSWERED' } };
  if (r.revision !== revision) return { status: 409, body: { error: 'the request changed since it was shown; read it again', code: 'REQUEST_CHANGED' } };
  const start = new Date(r.start);
  let booked: { revision?: string; next: string; times: MeetingBooking[] } | undefined;
  if (start.getTime() <= deps.now().getTime()) return { status: 409, body: { error: 'the request\'s time has passed', code: 'REQUEST_PAST' } };
  if (status === 'accepted') {
    // A MOVE IS ACCEPTED ONLY WHILE THE MEETING IT MOVES STILL STANDS: one already cancelled or moved is booked again by nothing.
    const replaced = r.replaces ? await deps.store.get(r.replaces) : undefined;
    if (r.replaces && (!replaced || replaced.status !== 'accepted' || replaced.personId !== r.personId)) {
      return { status: 409, body: { error: 'the meeting this moves was cancelled or moved since it was asked for; decline it', code: 'REQUEST_CHANGED' } };
    }
    // THE TIME MAY HAVE GONE since it was asked for: an accept on a time that is no longer free changes nothing. A move's own
    // meeting is on the calendar, and its time is not counted against it.
    const busy = await busyAround(deps, start, r.length, replaced ?? undefined);
    const end = start.getTime() + r.length * MINUTE;
    if (busy.some((b) => Date.parse(b.start) < end && Date.parse(b.end) > start.getTime())) {
      return { status: 409, body: { error: 'that time is no longer free on the calendar; decline it, and the customer may ask for another', code: 'NO_LONGER_FREE' } };
    }
    // NOR MAY IT OVERLAP A MEETING ALREADY ACCEPTED whose invitation the calendar does not show yet: the owner's bookings record holds
    // every accepted time ahead, and the accept is written with it, so two overlapping accepts made together never both land.
    const bookings = await deps.store.bookings();
    const times: MeetingBooking[] = [];
    for (const s of bookings.times) {
      if (s.requestId === r.replaces || Date.parse(s.end) <= deps.now().getTime()) continue;
      const overlaps = Date.parse(s.start) < end && Date.parse(s.end) > start.getTime();
      // A BOOKING WHOSE MEETING WAS CANCELLED OR MOVED SINCE holds its time no longer, read from its own request.
      if (overlaps && (await deps.store.get(s.requestId))?.status !== 'accepted') continue;
      if (overlaps) return { status: 409, body: { error: 'that time is no longer free on the calendar; decline it, and the customer may ask for another', code: 'NO_LONGER_FREE' } };
      times.push(s);
    }
    times.push({ requestId: r.requestId, start: r.start, end: new Date(end).toISOString() });
    booked = { ...(bookings.revision ? { revision: bookings.revision } : {}), next: deps.newId(), times };
  }
  const at = deps.now().toISOString();
  const nextRevision = deps.newId();
  if (!(await deps.store.answer(r, status, actor, at, nextRevision, booked))) {
    return { status: 409, body: { error: 'the request changed since it was shown; read it again', code: 'REQUEST_CHANGED' } };
  }
  const answered: MeetingRequest = { ...r, status, answeredBy: actor, answeredAt: at, revision: nextRevision, untold: true };
  console.log(JSON.stringify({ _auditEvent: status === 'accepted' ? 'meeting_request_accepted' : 'meeting_request_declined', requestId, actor, start: r.start }));
  const retired = status === 'accepted' ? await retireReplaced(answered, actor, at, deps) : true;
  const told = await tell(answered, deps);
  if (told.status !== 200) return told;
  if (!retired) {
    return { status: 502, body: { request: consoleView(answered, deps.cfg.timeZone), error: 'the new time is accepted, and the meeting it moves could not be cancelled; cancel that one from the list', code: 'MOVE_UNRETIRED' } };
  }
  return { status: 200, body: { request: consoleView(answered, deps.cfg.timeZone) } };
}

/**
 * A MOVE ACCEPTED RETIRES THE MEETING IT MOVES: the old request is cancelled on the condition it is still accepted, naming the one
 * that moved it, and nothing is said or mailed for it, since the new invitation moves the same calendar event. Every other move of
 * the old meeting still waiting is withdrawn with it.
 */
async function retireReplaced(moved: MeetingRequest, actor: string, at: string, deps: SchedulerDeps): Promise<boolean> {
  if (!moved.replaces) return true;
  // READ AGAIN ON A REFUSED CANCEL: a revision that changed between the read and the write is retired at its new revision, once.
  for (let attempt = 0; attempt < 2; attempt++) {
    const old = await deps.store.get(moved.replaces);
    if (!old || old.status !== 'accepted' || old.personId !== moved.personId) return true;
    if (await deps.store.cancel(old, 'cancelled', actor, at, deps.newId(), moved.requestId)) {
      console.log(JSON.stringify({ _auditEvent: 'meeting_moved', from: old.requestId, to: moved.requestId, actor, start: moved.start }));
      // ANY OTHER MOVE OF THE OLD MEETING STILL WAITING is withdrawn with it, so no second accept books the same calendar event.
      await withdrawMovesOf(old, actor, at, deps);
      return true;
    }
  }
  console.error(JSON.stringify({ _event: 'meeting_move_unretired', requestId: moved.replaces, movedTo: moved.requestId }));
  return false;
}

/** A new request that moves `old` to `start`: the same person, conversation, length and purpose, and the same calendar event. */
function movedRequest(old: MeetingRequest, start: Date, assistantArn: string, deps: SchedulerDeps): MeetingRequest {
  return {
    ...old, requestId: deps.newId(), assistantArn, start: start.toISOString(), status: 'waiting', revision: deps.newId(), createdAt: deps.now().toISOString(),
    replaces: old.requestId, calendarUid: old.calendarUid ?? old.requestId, sequence: (old.sequence ?? 0) + 1,
    answeredBy: undefined, answeredAt: undefined, cancelledBy: undefined, cancelledAt: undefined, replacedBy: undefined,
  };
}

/** Hands a recorded withdrawal to the conversation once more, read back from the store; true once it is handed on. */
async function retellWithdrawal(requestId: string, deps: SchedulerDeps): Promise<boolean> {
  if (!deps.onAnswered) return true;
  const withdrawn = await deps.store.get(requestId);
  if (!withdrawn || withdrawn.status !== 'withdrawn') return false;
  try {
    await deps.onAnswered(withdrawn);
    return true;
  } catch (err) {
    console.error(JSON.stringify({ _event: 'meeting_cancel_unsent', requestId, name: (err as Error)?.name, retold: true }));
    return false;
  }
}

/**
 * THE PERSON ASKS TO MOVE THEIR ACCEPTED MEETING (DESIGN-MEETING-REQUESTS 4): a new waiting request at a start that is free on a
 * fresh read, naming the one it moves, which stands until the owner accepts the new time. Any other request of theirs still waiting
 * is withdrawn first, so they hold one open request, this one.
 */
async function ownReschedule(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const turn = await turnOf(input, deps);
  if (!turn) return { error: 'this conversation cannot ask for a meeting' };
  const requestId = String(input.requestId ?? '');
  const unknown = { error: 'no meeting of this person has that id; read my_meetings and name one it answered' };
  const old = ID.test(requestId) ? await deps.store.get(requestId) : null;
  if (!old || old.personId !== turn.personId || old.channelArn !== turn.channelArn) return unknown;
  const now = deps.now();
  if (old.status !== 'accepted' || Date.parse(old.start) <= now.getTime()) return { refused: 'NOT_ACCEPTED', error: 'only an accepted meeting still ahead is moved; ask for a new one instead' };
  const start = new Date(String(input.start ?? ''));
  if (!Number.isFinite(start.getTime())) return { refused: 'START', error: 'name a start read_owner_availability offered' };
  if (!isFreeStart(start, old.length, await busyAround(deps, start, old.length, old), deps.cfg, now)) {
    return { refused: 'NOT_FREE', error: 'that time is not free; read the availability again and offer another' };
  }
  // ONLY THIS CONVERSATION'S WAITING REQUESTS STILL AHEAD are withdrawn; one waiting in another conversation stands, and this move
  // is refused before anything is withdrawn, as a second request is. A waiting request whose time has passed can no longer be
  // answered (`REQUEST_PAST`), so it neither blocks the move nor is withdrawn.
  const waiting = (await deps.store.mine(turn.personId))
    .filter((w) => w.status === 'waiting' && w.personId === turn.personId && Date.parse(w.start) > now.getTime());
  if (waiting.some((w) => w.channelArn !== turn.channelArn)) {
    return { refused: 'ALREADY_OPEN', error: 'this person already has a request waiting for an answer; ask them to wait for it' };
  }
  for (const w of waiting) {
    const out = await cancelRequest(w, turn.personId, w.revision, deps);
    // A WITHDRAWAL THE CONVERSATION WAS NOT TOLD OF IS TOLD AGAIN, once; until it is, no move is opened, and the turn may ask again.
    if (out.status === 502 && !(await retellWithdrawal(w.requestId, deps))) {
      return { refused: 'WITHDRAWAL_UNSENT', error: 'a waiting request of theirs was withdrawn and the conversation could not be told yet; ask for the move again shortly' };
    }
    if (out.status >= 400 && out.status !== 502) return { refused: 'REQUEST_CHANGED', error: 'a request of theirs changed while it was withdrawn; read my_meetings again' };
  }
  const r = movedRequest(old, start, turn.assistantArn, deps);
  if (!(await deps.store.open(r, Math.floor(start.getTime() / 1000) + r.length * 60))) {
    return { refused: 'ALREADY_OPEN', error: 'this person already has a request waiting for an answer; ask them to wait for it' };
  }
  const raised = await deps.raise(meetingRequestNoticeOf({ requestId: r.requestId, start, length: r.length }, deps.cfg.timeZone, deps.consoleOrigin));
  if (!raised) console.error(JSON.stringify({ _event: 'meeting_request_unraised', requestId: r.requestId }));
  console.log(JSON.stringify({ _auditEvent: 'meeting_move_requested', requestId: r.requestId, replaces: old.requestId, start: r.start }));
  return { requestId: r.requestId, status: 'waiting', start: r.start, local: ownerTime(start, deps.cfg.timeZone), length: r.length, replaces: old.requestId };
}

/** The owner's free starts, for the console's move: the turn's availability, answered as a console route. */
async function consoleStarts(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const body = await availability(input, deps);
  return typeof body.error === 'string' ? { status: 400, body: { error: body.error, code: 'STARTS_INVALID' } } : { status: 200, body };
}

/**
 * THE OWNER MOVES AN ACCEPTED MEETING from the console, to a start free on a fresh read: the moved request is recorded accepted, the
 * old one retired, and the person told and mailed the moved invitation, in one step.
 */
async function consoleMove(input: Record<string, unknown>, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const requestId = String(input.requestId ?? '');
  const revision = String(input.revision ?? '');
  const actor = String(input.actor ?? '');
  const start = new Date(String(input.start ?? ''));
  if (!ID.test(requestId) || !ID.test(revision) || !PERSON_ID.test(actor) || !Number.isFinite(start.getTime())) {
    return { status: 400, body: { error: 'a move names one request, the revision shown, a start, and is made by a person', code: 'ANSWER_INVALID' } };
  }
  const old = await deps.store.get(requestId);
  if (!old) return { status: 404, body: { error: 'no meeting request has that id', code: 'REQUEST_UNKNOWN' } };
  if (old.status !== 'accepted') return { status: 409, body: { error: `the request is ${old.status}`, code: 'REQUEST_ANSWERED' } };
  if (old.revision !== revision) return { status: 409, body: { error: 'the request changed since it was shown; read it again', code: 'REQUEST_CHANGED' } };
  const now = deps.now();
  if (Date.parse(old.start) <= now.getTime()) return { status: 409, body: { error: 'the request\'s time has passed', code: 'REQUEST_PAST' } };
  if (!isFreeStart(start, old.length, await busyAround(deps, start, old.length, old), deps.cfg, now)) {
    return { status: 409, body: { error: 'that time is not free on the calendar; choose another', code: 'NO_LONGER_FREE' } };
  }
  const r = movedRequest(old, start, old.assistantArn, deps);
  // NO OPEN MARKER: the person asked for nothing, so a request of theirs still waiting stands.
  if (!(await deps.store.open(r, Math.floor(start.getTime() / 1000) + r.length * 60, { marker: false }))) {
    return { status: 409, body: { error: 'the request changed since it was shown; read it again', code: 'REQUEST_CHANGED' } };
  }
  // THE MOVED REQUEST IS WITHDRAWN IF THE ACCEPT IS NOT RECORDED, so no request the owner never meant to leave waits in the list.
  let out: { status: number; body: Record<string, unknown> } | null = null;
  try {
    out = await answer({ requestId: r.requestId, revision: r.revision, decision: 'accept', actor }, deps) as { status: number; body: Record<string, unknown> };
    return out;
  } finally {
    if (!out || (out.status >= 400 && out.status !== 502)) {
      const stray = await deps.store.get(r.requestId);
      if (stray?.status === 'waiting' && !(await deps.store.cancel(stray, 'withdrawn', actor, deps.now().toISOString(), deps.newId()))) {
        console.error(JSON.stringify({ _event: 'meeting_move_unwithdrawn', requestId: r.requestId }));
      }
    }
  }
}

/** The scheduler's answer to one invoke, by the qualifier it came through. */
export async function handleScheduler(event: Record<string, unknown>, alias: string | undefined, deps: SchedulerDeps): Promise<Record<string, unknown>> {
  const op = String(event?.op ?? '');
  const served = alias === undefined ? MEETING_TURN_OPS : alias === MEETING_SCHEDULER_CONSOLE_ALIAS ? MEETING_CONSOLE_OPS : [];
  if (!served.includes(op)) {
    console.warn(JSON.stringify({ _event: 'meeting_scheduler_refused', op: op.slice(0, 40), alias: alias ?? '(unqualified)' }));
    return { error: 'not served through this qualifier', code: 'OP_REFUSED' };
  }
  try {
    if (op === 'availability') return await availability(event, deps);
    if (op === 'request') return await request(event, deps);
    if (op === 'list') return await list(deps);
    if (op === 'mine') return await mine(event, deps);
    if (op === 'cancel-own') return await ownCancel(event, deps);
    if (op === 'cancel') return await consoleCancel(event, deps);
    if (op === 'reschedule-own') return await ownReschedule(event, deps);
    if (op === 'move') return await consoleMove(event, deps);
    if (op === 'starts') return await consoleStarts(event, deps);
    return await answer(event, deps);
  } catch (err) {
    if ((err as Error)?.name === 'CalendarUnavailable') {
      console.error(JSON.stringify({ _event: 'meeting_calendar_unavailable', op, code: (err as { code?: string }).code }));
      const body = { error: 'the calendar cannot be read right now', code: 'CALENDAR_UNAVAILABLE' };
      return MEETING_CONSOLE_OPS.includes(op) ? { status: 503, body } : body;
    }
    throw err;
  }
}
