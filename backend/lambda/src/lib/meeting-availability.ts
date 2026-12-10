/**
 * THE OWNER'S FREE STARTS (DESIGN-MEETING-REQUESTS 1): busy intervals in, the starts a meeting of a given length may take out.
 *
 * Pure. The reader gives busy times and nothing about them (no title, attendee or place reaches here), and this turns them into
 * starts on 15-minute boundaries inside the deployment's working hours and days, in its time zone, no sooner than the lead time
 * and no later than the horizon. A start is free when the whole meeting fits before the working day ends and overlaps no busy time.
 */
import { MEETING_STEP_MINUTES, type MeetingRequestsConfig } from '../../../lib/config/meeting-requests';

export interface BusyInterval { start: string; end: string }

const MINUTE = 60_000;

/** The wall-clock parts of an instant in a time zone. */
export function zonedParts(at: Date, timeZone: string): { year: number; month: number; day: number; hour: number; minute: number; weekday: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', weekday: 'short',
  }).formatToParts(at).map((p) => [p.type, p.value]));
  const weekday = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(parts.weekday) + 1;
  return { year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute), weekday };
}

/** The instant a wall-clock time in a time zone names (the earlier one where a clock change repeats it). */
export function zonedInstant(year: number, month: number, day: number, minutesOfDay: number, timeZone: string): Date {
  const wall = Date.UTC(year, month - 1, day, 0, minutesOfDay);
  let guess = wall;
  // Two corrections settle the offset either side of a clock change.
  for (let i = 0; i < 2; i++) {
    const p = zonedParts(new Date(guess), timeZone);
    const seen = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    guess += wall - seen;
  }
  return new Date(guess);
}

const minutesOf = (hhmm: string): number => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Whether a meeting from `start` for `length` minutes overlaps any busy interval. */
export function overlapsBusy(start: Date, length: number, busy: readonly BusyInterval[]): boolean {
  const s = start.getTime();
  const e = s + length * MINUTE;
  return busy.some((b) => Date.parse(b.start) < e && Date.parse(b.end) > s);
}

/**
 * Every free start in [from, to) for a meeting of `length` minutes. `from` and `to` are clamped to the lead time and the horizon,
 * so a caller cannot widen either.
 */
export function freeStarts(
  busy: readonly BusyInterval[],
  cfg: Required<MeetingRequestsConfig>,
  length: number,
  window: { from: Date; to: Date; now: Date },
): Date[] {
  if (!cfg.lengths.includes(length)) return [];
  const earliest = Math.max(window.from.getTime(), window.now.getTime() + cfg.leadMinutes * MINUTE);
  const latest = Math.min(window.to.getTime(), window.now.getTime() + cfg.horizonDays * 24 * 60 * MINUTE);
  if (latest <= earliest) return [];
  const open = minutesOf(cfg.hours.start);
  const close = minutesOf(cfg.hours.end);
  const out: Date[] = [];
  // Walk each calendar day in the time zone from the earliest instant's day to the latest's.
  const first = zonedParts(new Date(earliest), cfg.timeZone);
  for (let d = 0; ; d++) {
    const dayStart = zonedInstant(first.year, first.month, first.day + d, 0, cfg.timeZone);
    if (dayStart.getTime() >= latest) break;
    const day = zonedParts(zonedInstant(first.year, first.month, first.day + d, 12 * 60, cfg.timeZone), cfg.timeZone);
    if (!cfg.days.includes(day.weekday)) continue;
    for (let m = open; m + length <= close; m += MEETING_STEP_MINUTES) {
      const start = zonedInstant(day.year, day.month, day.day, m, cfg.timeZone);
      const t = start.getTime();
      if (t < earliest || t >= latest) continue;
      if (!overlapsBusy(start, length, busy)) out.push(start);
    }
    if (d > 400) break;
  }
  return out;
}

/** Whether one start is free: it is among the free starts of its own day, on a fresh read of busy times. */
export function isFreeStart(start: Date, length: number, busy: readonly BusyInterval[], cfg: Required<MeetingRequestsConfig>, now: Date): boolean {
  const from = new Date(start.getTime() - MINUTE);
  const to = new Date(start.getTime() + MINUTE);
  return freeStarts(busy, cfg, length, { from, to, now }).some((s) => s.getTime() === start.getTime());
}
