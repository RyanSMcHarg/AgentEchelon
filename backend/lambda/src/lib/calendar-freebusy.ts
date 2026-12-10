/**
 * THE OWNER'S BUSY TIMES, FROM THEIR OWN GRANT (DESIGN-MEETING-REQUESTS 1): the access token refreshed from the sealed refresh token,
 * then Google Calendar's `freeBusy` for the granting account's primary calendar, and nothing else.
 *
 * The grant asks `calendar.freebusy` alone, and freeBusy answers busy intervals alone, so no title, attendee or location exists to
 * leak; this keeps the start and end of each and drops anything else the answer carries. The refreshed access token lives in this
 * function's memory until shortly before it expires, and is never stored.
 */
import type { RuntimeConnector } from '../../../lib/config/connectors';
import type { BusyInterval } from './meeting-availability.js';

export const FREEBUSY_URL = 'https://www.googleapis.com/calendar/v3/freeBusy';
const VENDOR_TIMEOUT_MS = 5_000;

type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string | URLSearchParams; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The owner holds no grant, or the vendor refused it (revoked at Google, say): the owner links their calendar again. */
export class CalendarUnavailable extends Error {
  constructor(readonly code: 'no-grant' | 'grant-refused' | 'vendor-unavailable', detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'CalendarUnavailable';
  }
}

export interface CalendarDeps {
  connector: RuntimeConnector;
  /** The owner's sealed tokens, opened (`openGrant`); null when none is held. */
  tokens: () => Promise<{ refreshToken?: string } | null>;
  oauthClient: () => Promise<{ clientId: string; clientSecret: string }>;
  fetch?: FetchLike;
  now?: () => number;
}

let cached: { token: string; until: number; connectorId: string } | null = null;
export const __resetCalendarTokenForTests = (): void => { cached = null; };

async function accessToken(deps: CalendarDeps): Promise<string> {
  const now = (deps.now ?? Date.now)();
  if (cached && cached.connectorId === deps.connector.id && cached.until > now) return cached.token;
  const tokens = await deps.tokens();
  if (!tokens?.refreshToken) throw new CalendarUnavailable('no-grant', 'the owner holds no calendar grant with a refresh token');
  const client = await deps.oauthClient();
  const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: tokens.refreshToken, client_id: client.clientId, client_secret: client.clientSecret });
  let r: Awaited<ReturnType<FetchLike>>;
  try {
    r = await (deps.fetch ?? (globalThis.fetch as unknown as FetchLike))(deps.connector.grants!.tokenUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' }, body, signal: AbortSignal.timeout(VENDOR_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CalendarUnavailable('vendor-unavailable', (err as Error)?.name || 'error');
  }
  if (!r.ok) throw new CalendarUnavailable(r.status === 400 || r.status === 401 ? 'grant-refused' : 'vendor-unavailable', `the token endpoint answered ${r.status}`);
  const a = (await r.json()) as { access_token?: unknown; expires_in?: unknown };
  if (typeof a.access_token !== 'string' || !a.access_token) throw new CalendarUnavailable('grant-refused', 'no access token was issued');
  const life = typeof a.expires_in === 'number' ? a.expires_in : 3600;
  cached = { token: a.access_token, until: now + Math.max(0, life - 120) * 1000, connectorId: deps.connector.id };
  return a.access_token;
}

/** The owner's busy intervals in [from, to): start and end alone. */
export async function ownerBusy(from: Date, to: Date, deps: CalendarDeps): Promise<BusyInterval[]> {
  const token = await accessToken(deps);
  let r: Awaited<ReturnType<FetchLike>>;
  try {
    r = await (deps.fetch ?? (globalThis.fetch as unknown as FetchLike))(FREEBUSY_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ timeMin: from.toISOString(), timeMax: to.toISOString(), items: [{ id: 'primary' }] }),
      signal: AbortSignal.timeout(VENDOR_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CalendarUnavailable('vendor-unavailable', (err as Error)?.name || 'error');
  }
  if (r.status === 401 || r.status === 403) { cached = null; throw new CalendarUnavailable('grant-refused', `freeBusy answered ${r.status}`); }
  if (!r.ok) throw new CalendarUnavailable('vendor-unavailable', `freeBusy answered ${r.status}`);
  const answer = (await r.json()) as { calendars?: { primary?: { busy?: unknown; errors?: unknown } } };
  const primary = answer.calendars?.primary;
  // A CALENDAR GOOGLE COULD NOT READ is not a free one: refuse rather than offer every time.
  if (!primary || (Array.isArray(primary.errors) && primary.errors.length)) throw new CalendarUnavailable('vendor-unavailable', 'the calendar could not be read');
  return (Array.isArray(primary.busy) ? primary.busy : [])
    .filter((b): b is { start: string; end: string } => !!b && typeof (b as BusyInterval).start === 'string' && typeof (b as BusyInterval).end === 'string')
    .filter((b) => Number.isFinite(Date.parse(b.start)) && Number.isFinite(Date.parse(b.end)))
    .map((b) => ({ start: b.start, end: b.end }));
}
