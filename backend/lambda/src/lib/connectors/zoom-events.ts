/**
 * A ZOOM MEETING'S EVENTS, RELAYED INTO THE CONVERSATION THAT WATCHES IT (integrated edition PLAN, Phase 5): what the Zoom route does
 * with an event once its signature has verified and its claim is taken (`zoom-ingress.ts`).
 *
 *  - THE MEETING RESOLVES THROUGH ITS WATCH: the meeting's number names a watched key of the connector's own kind at its own
 *    classification (`watch#ref#<classification>#<connector>#<meeting>`), recorded by the router when the meeting was created for that
 *    conversation (`sendConnectorEvent`). A meeting no conversation watches posts nothing.
 *  - A PARTICIPANT IS ATTRIBUTED ONLY THROUGH THEIR LINKED ACCOUNT: Zoom's user id for a participant signed in to Zoom (`participant.id`)
 *    names a person only through an `Identities` row `<connector id>|<Zoom user id>` the person wrote from their own pinned session
 *    after Zoom attested the account (`vendor-account-link.ts`), and only while that person is a member of the conversation now. Anyone
 *    else is "unattributed": their line names nobody. A name, an email address or any other field Zoom sends about a participant is
 *    never read.
 *  - EVERY LINE IS THE RELAY'S, from a template, and the record's: posted by the classification's relay (`relayed-message.ts`), an
 *    attributed line carrying the relay's marker with its person, an unattributed one carrying none, and none of them a turn (`zoom` is
 *    a record transport). Each is posted under a request token derived from the delivery's own claim, so a delivery taken twice posts
 *    once.
 *  - A TRANSCRIPT IS FETCHED ONLY FROM ZOOM (`fetchFromZoom`): https, a host that is `zoom.us` or under it, every redirect checked the
 *    same way, Zoom's download token presented to the first host alone, a size cap, and a timeout. It is stored under the conversation's
 *    classification-keyed attachment prefix with the relay's own id as its third segment, never a member's (tenet D15), and posted by
 *    the relay with the file attached, its latest copy kept beside it at the one key a review step names (`relay-file-read.ts`). Its
 *    words are not read here; a model reads them only through that step, wrapped as untrusted vendor content.
 */
import { createHash } from 'crypto';
import { ZOOM_MEETING_ID, ZOOM_USER_ID } from './outbound.js';

/** The events a claimed delivery is relayed for. Every other event is counted and acted on nowhere. */
export const ZOOM_RELAYED_EVENTS = ['meeting.started', 'meeting.ended', 'meeting.participant_joined', 'meeting.participant_left', 'recording.transcript_completed'] as const;
export type ZoomRelayedEvent = typeof ZOOM_RELAYED_EVENTS[number];

/** The forms of the `zoom-meeting` template a line is said in. */
export type ZoomLineForm = 'started' | 'ended' | 'joined' | 'left' | 'joinedUnattributed' | 'leftUnattributed' | 'transcript';

/** A transcript's limits: the bytes kept, the redirects followed, and how long Zoom is given. */
export const ZOOM_TRANSCRIPT_LIMITS = { maxBytes: 1_000_000, maxRedirects: 3, timeoutMs: 4_000 } as const;

export interface ZoomRelayDeps {
  /** The conversation the meeting's watched key names at the connector's classification, or null where none watches it. */
  room(meetingId: string): Promise<string | null>;
  /** The person a Zoom user id is linked to, through the connector's own `Identities` row alone, or null. */
  personOf(zoomUserId: string): Promise<string | null>;
  /** Whether the person is a member of the conversation now. */
  isMember(room: string, personArn: string): Promise<boolean>;
  /**
   * Whether the person is admitted at the connector's classification now (`admitPerson`): an account active at an issuer and a
   * clearance that reaches it. Only `admitted` attributes a line; `refused` and `undetermined` leave it unattributed.
   */
  admits(personArn: string): Promise<'admitted' | 'refused' | 'undetermined'>;
  /** One line, as the relay: attributed to `speakerArn` where given, carrying `attachment` where given. */
  post(a: { room: string; text: string; requestToken: string; speakerArn?: string; attachment?: { fileKey: string; name: string; size: number; type: string } }): Promise<void>;
  /** A line of the `zoom-meeting` template. */
  line(form: ZoomLineForm): string;
  /** The transcript's bytes, fetched only from Zoom (`fetchFromZoom`). Absent: a transcript is not fetched. */
  fetchTranscript?(url: string, downloadToken: string): Promise<Uint8Array>;
  /** Keep the transcript as the relay's file of the conversation; its attachment, or null. */
  store?(room: string, fileName: string, bytes: Uint8Array): Promise<{ fileKey: string; name: string; size: number; type: string } | null>;
  /** The topic a meeting created for this conversation carries (`zoomMeetingTopic`): the check that the watch names its own meeting. */
  topicFor(room: string): string;
  /** End the meeting's watch once its transcript is kept, while it names this conversation. */
  release?(meetingId: string, room: string): Promise<void>;
  /** Hand a transcript event to its own step, off the webhook's answer. Absent: the transcript is fetched in this call. */
  deferTranscript?(): Promise<void>;
}

export type ZoomRelayOutcome =
  | { outcome: 'posted'; form: ZoomLineForm; attributed: boolean }
  | { outcome: 'ignored' | 'unwatched' | 'no-transcript' | 'not-its-meeting' | 'deferred' };

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** Zoom's download token: an opaque bearer token. */
const DOWNLOAD_TOKEN = /^[A-Za-z0-9._-]{16,4096}$/;

/** A request token for one line of one delivery: 64 hex characters from the delivery's claim and the line's kind. */
export const zoomLineToken = (once: string, kind: string): string => createHash('sha256').update(`${once}#${kind}`).digest('hex');

/** RELAY ONE CLAIMED ZOOM EVENT into the conversation that watches its meeting. Throws only where a read or a post failed, for a retry. */
export async function relayZoomEvent(body: unknown, once: string, d: ZoomRelayDeps, opts: { transcriptNow?: boolean } = {}): Promise<ZoomRelayOutcome> {
  const b = obj(body);
  const event = typeof b.event === 'string' ? b.event : '';
  if (!(ZOOM_RELAYED_EVENTS as readonly string[]).includes(event)) return { outcome: 'ignored' };
  const object = obj(obj(b.payload).object);
  const meetingId = typeof object.id === 'number' && Number.isSafeInteger(object.id) ? String(object.id) : typeof object.id === 'string' ? object.id : '';
  if (!ZOOM_MEETING_ID.test(meetingId)) return { outcome: 'ignored' };
  const room = await d.room(meetingId);
  if (!room) return { outcome: 'unwatched' };
  // THE WATCH NAMES THIS VERY MEETING: Zoom's event carries the topic the create set for this conversation (only the host, who never
  // joins, could change it). A meeting number watched for another meeting posts, attributes and attaches nothing.
  if (typeof object.topic !== 'string' || object.topic !== d.topicFor(room)) return { outcome: 'not-its-meeting' };
  const token = zoomLineToken(once, event);

  if (event === 'meeting.started' || event === 'meeting.ended') {
    const form: ZoomLineForm = event === 'meeting.started' ? 'started' : 'ended';
    await d.post({ room, text: d.line(form), requestToken: token });
    return { outcome: 'posted', form, attributed: false };
  }

  if (event === 'meeting.participant_joined' || event === 'meeting.participant_left') {
    // ZOOM'S USER ID ALONE, and only of its shape: blank for a participant not signed in to Zoom, who is then unattributed.
    const zoomUserId = obj(object.participant).id;
    let speakerArn: string | undefined;
    if (typeof zoomUserId === 'string' && ZOOM_USER_ID.test(zoomUserId)) {
      const person = await d.personOf(zoomUserId);
      // A MEMBER WHOSE ACCOUNT AND CLEARANCE ADMIT THEM NOW, as a Slack mirror and a text are: membership alone is a record that can
      // outlive an offboarding or a downgrade, so a line is said in their name only where the directory admits them too.
      if (person && (await d.isMember(room, person)) && (await d.admits(person).catch(() => 'undetermined' as const)) === 'admitted') speakerArn = person;
    }
    const joined = event === 'meeting.participant_joined';
    const form: ZoomLineForm = speakerArn ? (joined ? 'joined' : 'left') : (joined ? 'joinedUnattributed' : 'leftUnattributed');
    await d.post({ room, text: d.line(form), requestToken: token, ...(speakerArn ? { speakerArn } : {}) });
    return { outcome: 'posted', form, attributed: !!speakerArn };
  }

  // THE TRANSCRIPT, WHEN ZOOM SAYS IT IS READY (an event, never a poll): its one transcript file, fetched only from Zoom.
  const file = (Array.isArray(object.recording_files) ? object.recording_files : []).map(obj).find((f) => f.file_type === 'TRANSCRIPT');
  const url = typeof file?.download_url === 'string' ? file.download_url : '';
  const downloadToken = typeof b.download_token === 'string' && DOWNLOAD_TOKEN.test(b.download_token) ? b.download_token : '';
  if (!url || !downloadToken || !d.fetchTranscript || !d.store) return { outcome: 'no-transcript' };
  // ITS OWN STEP, off the webhook's answer, so Zoom is answered within its deadline whatever the fetch takes.
  if (!opts.transcriptNow && d.deferTranscript) {
    await d.deferTranscript();
    return { outcome: 'deferred' };
  }
  let bytes: Uint8Array;
  try {
    bytes = await d.fetchTranscript(url, downloadToken);
  } catch (err) {
    // A TRANSCRIPT ZOOM CANNOT SERVE FROM ITS OWN HOSTS, OR OVER ITS CAP, is not kept; nothing else is said.
    if (err instanceof ZoomFetchRefused) return { outcome: 'no-transcript' };
    throw err;
  }
  const attachment = await d.store(room, `zoom-transcript-${meetingId}-${token.slice(0, 12)}.vtt`, bytes);
  if (!attachment) return { outcome: 'no-transcript' };
  await d.post({ room, text: d.line('transcript'), requestToken: token, attachment });
  // THE MEETING IS DONE WITH: its watch ends, so its number reaches this conversation no more.
  await d.release?.(meetingId, room).catch(() => undefined);
  return { outcome: 'posted', form: 'transcript', attributed: false };
}

/** A fetch refused before or while it ran: a host that is not Zoom's, a redirect too many, a body over its cap, an answer that failed. */
export class ZoomFetchRefused extends Error {
  constructor(readonly reason: 'not-zoom' | 'redirects' | 'too-large' | 'status' | 'unreachable') { super(`a Zoom download was refused: ${reason}`); this.name = 'ZoomFetchRefused'; }
}

/** Whether a URL is Zoom's to serve: https on the default port, a host that is `zoom.us` or under it, and no credentials. */
export function isZoomUrl(raw: string | URL): boolean {
  let u: URL;
  try { u = typeof raw === 'string' ? new URL(raw) : raw; } catch { return false; }
  const host = u.hostname.toLowerCase();
  return u.protocol === 'https:' && (u.port === '' || u.port === '443') && !u.username && !u.password
    && (host === 'zoom.us' || (host.endsWith('.zoom.us') && /^[a-z0-9.-]+$/.test(host)));
}

type FetchLike = (url: string, init: { method: 'GET'; headers: Record<string, string>; redirect: 'manual'; signal: AbortSignal }) => Promise<{
  status: number; ok: boolean; headers: { get(name: string): string | null }; body?: { getReader(): { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> } } | null;
}>;

/**
 * FETCH A FILE ONLY FROM ZOOM: the URL and every redirect's target must be Zoom's (`isZoomUrl`), checked before each request, at most
 * `maxRedirects` of them; Zoom's download token goes to the first request alone; the body is read up to `maxBytes` and refused past
 * it, a declared length over it refused before reading; the whole fetch within `timeoutMs`.
 */
export async function fetchFromZoom(url: string, downloadToken: string, fetchFn: FetchLike, limits = ZOOM_TRANSCRIPT_LIMITS): Promise<Uint8Array> {
  const signal = AbortSignal.timeout(limits.timeoutMs);
  let current = url;
  for (let hop = 0; hop <= limits.maxRedirects; hop++) {
    if (!isZoomUrl(current)) throw new ZoomFetchRefused('not-zoom');
    let res: Awaited<ReturnType<FetchLike>>;
    try {
      res = await fetchFn(current, { method: 'GET', headers: hop === 0 ? { Authorization: `Bearer ${downloadToken}` } : {}, redirect: 'manual', signal });
    } catch {
      throw new ZoomFetchRefused('unreachable');
    }
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const location = res.headers.get('location');
      if (!location) throw new ZoomFetchRefused('status');
      let next: URL;
      try { next = new URL(location, current); } catch { throw new ZoomFetchRefused('not-zoom'); }
      current = next.toString();
      continue;
    }
    if (!res.ok || !res.body) throw new ZoomFetchRefused('status');
    const declared = Number(res.headers.get('content-length') ?? '');
    if (Number.isFinite(declared) && declared > limits.maxBytes) throw new ZoomFetchRefused('too-large');
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value?.byteLength ?? 0;
      if (size > limits.maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new ZoomFetchRefused('too-large');
      }
      if (value) chunks.push(value);
    }
    const out = new Uint8Array(size);
    let at = 0;
    for (const c of chunks) { out.set(c, at); at += c.byteLength; }
    return out;
  }
  throw new ZoomFetchRefused('redirects');
}
