/**
 * A ZOOM TRANSCRIPT IS FETCHED ONLY FROM ZOOM (integrated edition PLAN, Phase 5; section 6, C11 and C13; tenet D15).
 *
 *  - when Zoom says a meeting's transcript is ready (an event, never a poll), its one transcript file is fetched over https from a
 *    host that is `zoom.us` or under it, each redirect's target checked the same way before it is asked, at most three of them;
 *    Zoom's download token goes to the first request alone; the body is refused past its cap (declared or read); the fetch is timed;
 *  - DENY: another host (a look-alike, a userinfo trick, a port, plain http, an IP), a redirect off Zoom, a fourth redirect, a body
 *    over the cap, and an answer that fails each keep nothing and post nothing;
 *  - it is kept under the conversation's classification-keyed attachment prefix with the relay's own id as its third segment, never
 *    a member's, so it can never be read as a member's upload (`senderOwnsAttachmentKey` refuses it for every member), and posted by
 *    the relay with the file attached and a line saying it is the vendor's text;
 *  - DENY: no line or file is made from a transcript event without Zoom's download token, a transcript file or a watched meeting.
 */
import { fetchFromZoom, isZoomUrl, relayZoomEvent, ZoomFetchRefused, type ZoomRelayDeps } from '../../lambda/src/lib/connectors/zoom-events';
import { personUploadsPrefix, parseConversationFileKey } from '../../lambda/src/lib/conversation-files';
import { senderOwnsAttachmentKey } from '../../lambda/src/lib/attachment-bytes';
import { relayArnFor } from '../../lambda/src/lib/relayed-message';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { zoomMeetingTopic } from '../../lambda/src/lib/connectors/zoom-topic';
import { handleZoomTranscriptJob, zoomJobMac, type ZoomIngressConfig } from '../../lambda/src/zoom-ingress';
import { __resetKillSwitchCacheForTests, __resetSecretCacheForTests } from '../../lambda/src/lib/guest-abuse';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const TOKEN = 'zoom-download-token-abcdefghij';
const URL0 = 'https://us06web.zoom.us/rec/download/abc123';

type Answer = { status: number; headers?: Record<string, string>; body?: string };
function zoomFetch(answers: Record<string, Answer>) {
  const asked: Array<{ url: string; auth?: string; redirect: string }> = [];
  const fn = async (url: string, init: { headers: Record<string, string>; redirect: 'manual' }) => {
    asked.push({ url, auth: init.headers.Authorization, redirect: init.redirect });
    const a = answers[url];
    if (!a) throw new Error('unreachable');
    const bytes = new TextEncoder().encode(a.body ?? '');
    let sent = false;
    return {
      status: a.status, ok: a.status >= 200 && a.status < 300,
      headers: { get: (n: string) => (a.headers ?? {})[n.toLowerCase()] ?? null },
      body: { getReader: () => ({ read: async () => (sent ? { done: true } : (sent = true, { done: false, value: bytes })), cancel: async () => undefined }) },
    };
  };
  return { fn, asked };
}

describe('a transcript is fetched only from Zoom', () => {
  it.each([
    ['https://zoom.us/rec/download/x', true],
    ['https://us06web.zoom.us/rec/download/x', true],
    ['https://ssrweb.zoom.us:443/x', true],
    ['http://us06web.zoom.us/x', false],
    ['https://zoom.us.evil.example/x', false],
    ['https://evilzoom.us/x', false],
    ['https://zoom.us@evil.example/x', false],
    ['https://user:pw@us06web.zoom.us/x', false],
    ['https://us06web.zoom.us:8443/x', false],
    ['https://10.0.0.1/x', false],
    ['https://169.254.169.254/latest/meta-data', false],
    ['not a url', false],
  ])('%s is Zoom\'s: %s', (url, ok) => {
    expect(isZoomUrl(url)).toBe(ok);
  });

  it('fetches from Zoom, following a redirect to another Zoom host, presenting the download token to the first host alone', async () => {
    const z = zoomFetch({
      [URL0]: { status: 302, headers: { location: 'https://ssrweb.zoom.us/file/t.vtt?sig=1' } },
      'https://ssrweb.zoom.us/file/t.vtt?sig=1': { status: 200, headers: { 'content-length': '13' }, body: 'WEBVTT\n\n1\nhi' },
    });
    const bytes = await fetchFromZoom(URL0, TOKEN, z.fn as never);
    expect(new TextDecoder().decode(bytes)).toBe('WEBVTT\n\n1\nhi');
    expect(z.asked).toEqual([
      { url: URL0, auth: `Bearer ${TOKEN}`, redirect: 'manual' },
      { url: 'https://ssrweb.zoom.us/file/t.vtt?sig=1', auth: undefined, redirect: 'manual' },
    ]);
  });

  it.each<[string, string, Record<string, Answer>, string]>([
    ['a download URL off Zoom', 'https://files.example.com/t.vtt', {}, 'not-zoom'],
    ['a redirect off Zoom', URL0, { [URL0]: { status: 302, headers: { location: 'https://files.example.com/t.vtt' } } }, 'not-zoom'],
    ['a redirect to plain http on Zoom', URL0, { [URL0]: { status: 301, headers: { location: 'http://ssrweb.zoom.us/t.vtt' } } }, 'not-zoom'],
    ['a redirect to the metadata address', URL0, { [URL0]: { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } } }, 'not-zoom'],
    ['a fourth redirect', 'https://a.zoom.us/1', {
      'https://a.zoom.us/1': { status: 302, headers: { location: 'https://a.zoom.us/2' } }, 'https://a.zoom.us/2': { status: 302, headers: { location: 'https://a.zoom.us/3' } },
      'https://a.zoom.us/3': { status: 302, headers: { location: 'https://a.zoom.us/4' } }, 'https://a.zoom.us/4': { status: 302, headers: { location: 'https://a.zoom.us/5' } },
    }, 'redirects'],
    ['a declared length over the cap', URL0, { [URL0]: { status: 200, headers: { 'content-length': '5000000' }, body: 'x' } }, 'too-large'],
    ['a body over the cap, whatever its declared length', URL0, { [URL0]: { status: 200, headers: { 'content-length': '10' }, body: 'x'.repeat(1_000_001) } }, 'too-large'],
    ['an answer that failed', URL0, { [URL0]: { status: 403 } }, 'status'],
    ['a redirect with no target', URL0, { [URL0]: { status: 302 } }, 'status'],
  ])('DENY: %s keeps nothing', async (_why, url, answers, reason) => {
    const z = zoomFetch(answers);
    await expect(fetchFromZoom(url, TOKEN, z.fn as never)).rejects.toEqual(expect.objectContaining({ name: 'ZoomFetchRefused', reason }));
    // NOTHING OFF ZOOM IS EVER ASKED.
    expect(z.asked.every((a) => isZoomUrl(a.url))).toBe(true);
  });
});

describe('a transcript\'s own step takes only the job its webhook made (P5B-L2)', () => {
  const SECRET = 'zoom-webhook-secret-token';
  const CONFIG: ZoomIngressConfig = {
    connectorId: 'zoom-premium', accountIds: ['AbCdEfGhIjKl'], webhookSecret: 'ae/connector/zoom-premium/webhook-secret',
    killSwitchParameter: '/ae/connectors/zoom-premium/ingress-kill-switch', abuseTableParameter: '/ae/shared/abuse-controls',
    saltSecret: 'salt', perIpLimit: { max: 3, windowMinutes: 1 }, maxBodyBytes: 32768, replayWindowSeconds: 600,
  };
  const ONCE = 'a'.repeat(64);
  const body = (event = 'recording.transcript_completed', account = 'AbCdEfGhIjKl') => ({
    event, download_token: TOKEN,
    payload: { account_id: account, object: { id: 85012345678, topic: zoomMeetingTopic('zoom-premium', 'inc-1'), recording_files: [{ file_type: 'TRANSCRIPT', download_url: URL0 }] } },
  });
  function run(job: Record<string, unknown>, o: { paused?: boolean } = {}) {
    const fetched: string[] = [];
    const relay: ZoomRelayDeps = {
      room: async () => ROOM, personOf: async () => null, isMember: async () => false, admits: async () => 'refused' as const, post: async () => undefined, line: () => 'x',
      topicFor: (room) => zoomMeetingTopic('zoom-premium', room.split('/channel/')[1]),
      fetchTranscript: async (url) => { fetched.push(url); return new TextEncoder().encode('WEBVTT'); },
      store: async (_r, name, b) => ({ fileKey: `k/${name}`, name, size: b.byteLength, type: 'text/vtt' }),
    };
    const ssm = { send: async () => ({ Parameter: { Value: JSON.stringify({ paused: !!o.paused }) } }) };
    const secrets = { send: async () => ({ SecretString: SECRET }) };
    __resetKillSwitchCacheForTests(); __resetSecretCacheForTests();
    return { fetched, out: handleZoomTranscriptJob({ zoomTranscriptJob: job } as never, { config: CONFIG, ssm, secrets, doc: { send: async () => ({}) }, now: () => 1_800_000_000_000, relay }) };
  }

  it('a job carrying the MAC its webhook made fetches the transcript', async () => {
    const b = body();
    const r = run({ body: b, once: ONCE, mac: zoomJobMac(SECRET, b, ONCE) });
    expect(await r.out).toEqual({ outcome: 'posted' });
    expect(r.fetched).toEqual([URL0]);
  });

  it.each<[string, () => Record<string, unknown>, { paused?: boolean }]>([
    ['no MAC', () => ({ body: body(), once: ONCE }), {}],
    ['a MAC under another key', () => ({ body: body(), once: ONCE, mac: zoomJobMac('another-secret', body(), ONCE) }), {}],
    ['a body changed after its MAC', () => ({ body: { ...body(), download_token: 'another-token-abcdef' }, once: ONCE, mac: zoomJobMac(SECRET, body(), ONCE) }), {}],
    ['an event that is not a transcript', () => ({ body: body('meeting.started'), once: ONCE, mac: zoomJobMac(SECRET, body('meeting.started'), ONCE) }), {}],
    ['an undeclared account', () => ({ body: body(undefined, 'OtherAccount1'), once: ONCE, mac: zoomJobMac(SECRET, body(undefined, 'OtherAccount1'), ONCE) }), {}],
    ['a paused connector', () => ({ body: body(), once: ONCE, mac: zoomJobMac(SECRET, body(), ONCE) }), { paused: true }],
  ])('DENY: %s fetches nothing', async (_why, job, o) => {
    const r = run(job(), o);
    expect(await r.out).toEqual({ outcome: 'refused' });
    expect(r.fetched).toEqual([]);
  });

  it('a secret that cannot be read throws, so the step is retried and then dead-lettered, never dropped as refused', async () => {
    const b = body();
    __resetKillSwitchCacheForTests(); __resetSecretCacheForTests();
    const ssm = { send: async () => ({ Parameter: { Value: JSON.stringify({ paused: false }) } }) };
    const secrets = { send: async () => { throw Object.assign(new Error('throttled'), { name: 'ThrottlingException' }); } };
    await expect(handleZoomTranscriptJob({ zoomTranscriptJob: { body: b, once: ONCE, mac: zoomJobMac(SECRET, b, ONCE) } } as never, { config: CONFIG, ssm, secrets, doc: { send: async () => ({}) }, now: () => 1_800_000_000_000, relay: null })).rejects.toThrow();
  });
});

describe('a ready transcript is kept as the relay\'s file and posted', () => {
  const relayId = relayArnFor(APP, 'premium').split('/user/')[1];
  const ready = (over: Record<string, unknown> = {}) => ({
    event: 'recording.transcript_completed', download_token: TOKEN,
    payload: { account_id: 'AbCdEfGhIjKl', object: { id: 85012345678, topic: zoomMeetingTopic('zoom-premium', 'inc-1'), recording_files: [{ file_type: 'MP4', download_url: 'https://us06web.zoom.us/rec/download/video' }, { file_type: 'TRANSCRIPT', download_url: URL0 }] } },
    ...over,
  });
  function deps(o: { fetch?: (url: string, token: string) => Promise<Uint8Array>; defer?: boolean } = {}) {
    const posts: any[] = [];
    const released: string[] = [];
    const deferred: string[] = [];
    const stored: Array<{ room: string; fileName: string; key: string }> = [];
    const fetched: string[] = [];
    const d: ZoomRelayDeps = {
      room: async () => ROOM, personOf: async () => null, isMember: async () => false, admits: async () => 'refused' as const,
      post: async (a) => { posts.push(a); }, line: (form) => templateLine('zoom-meeting', {}, { form }),
      topicFor: (room) => zoomMeetingTopic('zoom-premium', room.split('/channel/')[1]),
      release: async (meeting, room) => { released.push(`${meeting}@${room}`); },
      ...(o.defer ? { deferTranscript: async () => { deferred.push('job'); } } : {}),
      fetchTranscript: o.fetch ?? (async (url) => { fetched.push(url); return new TextEncoder().encode('WEBVTT'); }),
      store: async (room, fileName, bytes) => {
        const key = `${personUploadsPrefix('premium', room.split('/channel/')[1], relayId)}${fileName}`;
        stored.push({ room, fileName, key });
        return { fileKey: key, name: fileName, size: bytes.byteLength, type: 'text/vtt' };
      },
    };
    return { d, posts, stored, fetched, released, deferred };
  }

  it('fetches the one transcript file, keeps it under the relay\'s own segment, and posts it with a line saying it is the vendor\'s text', async () => {
    const t = deps();
    expect(await relayZoomEvent(ready(), 'once-1', t.d)).toEqual({ outcome: 'posted', form: 'transcript', attributed: false });
    expect(t.fetched).toEqual([URL0]);
    expect(t.stored[0].key).toMatch(/^attachments\/premium\/inc-1\/ae-transcriber-premium\/zoom-transcript-85012345678-[0-9a-f]{12}\.vtt$/);
    expect(t.posts).toEqual([expect.objectContaining({ room: ROOM, text: templateLine('zoom-meeting', {}, { form: 'transcript' }), attachment: expect.objectContaining({ fileKey: t.stored[0].key, type: 'text/vtt' }) })]);
    expect(t.posts[0].speakerArn).toBeUndefined();
    // THE MEETING IS DONE WITH: its watch ends once its transcript is kept (P5-L1).
    expect(t.released).toEqual([`85012345678@${ROOM}`]);
  });

  it('on the webhook, a transcript is handed to its own step and fetched there, so Zoom is answered within its deadline', async () => {
    const t = deps({ defer: true });
    expect(await relayZoomEvent(ready(), 'once-1', t.d)).toEqual({ outcome: 'deferred' });
    expect(t.deferred).toEqual(['job']);
    expect(t.fetched).toEqual([]);
    expect(await relayZoomEvent(ready(), 'once-1', t.d, { transcriptNow: true })).toMatchObject({ outcome: 'posted', form: 'transcript' });
    expect(t.fetched).toEqual([URL0]);
  });

  it('DENY (P5-L1): a transcript of another meeting under a number this conversation watches is not fetched, kept or posted', async () => {
    const t = deps();
    const other = ready({ payload: { account_id: 'AbCdEfGhIjKl', object: { id: 85012345678, topic: zoomMeetingTopic('zoom-premium', 'inc-2'), recording_files: [{ file_type: 'TRANSCRIPT', download_url: URL0 }] } } });
    expect(await relayZoomEvent(other, 'once-1', t.d)).toEqual({ outcome: 'not-its-meeting' });
    expect([t.fetched, t.stored, t.posts, t.released]).toEqual([[], [], [], []]);
  });

  it('DENY (P5-L3): a key nested under a member\'s folder is nobody\'s upload, a relay-shaped one included', () => {
    expect(parseConversationFileKey('attachments/premium/inc-1/person-jordan/ae-transcriber-premium/zoom-transcript-latest.txt')).toBeNull();
    expect(parseConversationFileKey('attachments/premium/inc-1/person-jordan/x/notes.txt')).toBeNull();
    expect(senderOwnsAttachmentKey('attachments/premium/inc-1/person-jordan/ae-transcriber-premium/x.vtt', ROOM, JORDAN, 'premium')).toBe(false);
  });

  it('DENY (D15): the transcript\'s key is never a member\'s upload, so no member\'s turn ever reads it as theirs', async () => {
    const t = deps();
    await relayZoomEvent(ready(), 'once-1', t.d);
    const key = t.stored[0].key;
    expect(parseConversationFileKey(key)).toEqual({ family: 'upload', classification: 'premium', conversationId: 'inc-1', personId: relayId });
    expect(senderOwnsAttachmentKey(key, ROOM, JORDAN, 'premium')).toBe(false);
    // The relay is no person: a person id never takes the relay's.
    expect(relayId).toMatch(/^ae-transcriber-/);
  });

  it.each([
    ['no download token', ready({ download_token: undefined })],
    ['a download token of another shape', ready({ download_token: 'a b' })],
    ['no transcript file', ready({ payload: { account_id: 'AbCdEfGhIjKl', object: { id: 85012345678, topic: zoomMeetingTopic('zoom-premium', 'inc-1'), recording_files: [{ file_type: 'MP4', download_url: URL0 }] } } })],
  ])('DENY: %s keeps and posts nothing', async (_why, body) => {
    const t = deps();
    expect(await relayZoomEvent(body, 'once-1', t.d)).toEqual({ outcome: 'no-transcript' });
    expect(t.fetched).toEqual([]);
    expect(t.posts).toEqual([]);
  });

  it('DENY: a transcript Zoom cannot serve from its own hosts keeps and posts nothing, and is not retried', async () => {
    const t = deps({ fetch: async () => { throw new ZoomFetchRefused('not-zoom'); } });
    expect(await relayZoomEvent(ready(), 'once-1', t.d)).toEqual({ outcome: 'no-transcript' });
    expect(t.stored).toEqual([]);
    expect(t.posts).toEqual([]);
  });
});
