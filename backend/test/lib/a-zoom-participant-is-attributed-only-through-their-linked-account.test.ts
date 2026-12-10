/**
 * A ZOOM PARTICIPANT IS ATTRIBUTED ONLY THROUGH THEIR LINKED ACCOUNT (integrated edition PLAN, Phase 5; section 6, C9 and C13).
 *
 * A claimed Zoom event is relayed into the conversation that watches its meeting (`relayZoomEvent`, `zoom-events.ts`):
 *  - a participant signed in to Zoom whose Zoom user id has the connector's own `Identities` row, who is a member of the
 *    conversation now, and whom the directory admits at its classification now (`admitPerson`), is the person their join and leave
 *    lines are attributed to;
 *  - DENY: anyone else is unattributed and named by nobody: no row, a row naming a person who is not a member, a participant not
 *    signed in to Zoom (no user id), an id of another shape; a name, an email address or any other field Zoom sends is never read,
 *    and never reaches a line, even where it names a member exactly;
 *  - DENY: a meeting no conversation watches posts nothing, and so does an event of another kind or a meeting id of another shape;
 *  - the meeting's start and end are lines that name nobody; each line is the `zoom-meeting` template's, posted under a request
 *    token derived from the delivery's claim, so a delivery taken twice posts once;
 *  - the ingress relays only after the signature verifies and the claim is taken; a relay that fails for a moment gives the claim
 *    back (500), so Zoom's retry relays it.
 */
import { createHmac } from 'crypto';
import { relayZoomEvent, zoomLineToken, type ZoomRelayDeps } from '../../lambda/src/lib/connectors/zoom-events';
import { handleZoomWebhook, type ZoomIngressConfig } from '../../lambda/src/zoom-ingress';
import { __resetKillSwitchCacheForTests, __resetLaterParametersForTests, __resetSecretCacheForTests } from '../../lambda/src/lib/guest-abuse';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { zoomMeetingTopic } from '../../lambda/src/lib/connectors/zoom-topic';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/inc-1`;
const JORDAN = `${APP}/user/person-jordan`;
const RILEY = `${APP}/user/person-riley`;
const MEETING = '85012345678';
const JORDAN_ZOOM = 'KDcuGIm1QgePTO8WbOqwIQ';
const RILEY_ZOOM = 'Rr2uGIm1QgePTO8WbOqwZZ';

function relay(o: { watched?: boolean; members?: string[]; rows?: Record<string, string>; admission?: Record<string, 'admitted' | 'refused' | 'undetermined' | 'throws'> } = {}) {
  const posts: Array<{ room: string; text: string; requestToken: string; speakerArn?: string }> = [];
  const looked: string[] = [];
  const deps: ZoomRelayDeps = {
    room: async (id) => (o.watched === false || id !== MEETING ? null : ROOM),
    personOf: async (zoomUserId) => { looked.push(zoomUserId); return (o.rows ?? { [JORDAN_ZOOM]: JORDAN, [RILEY_ZOOM]: RILEY })[zoomUserId] ?? null; },
    isMember: async (_room, person) => (o.members ?? [JORDAN]).includes(person),
    admits: async (person) => { const a = o.admission?.[person] ?? 'admitted'; if (a === 'throws') throw new Error('directory down'); return a; },
    post: async (a) => { posts.push(a); },
    line: (form) => templateLine('zoom-meeting', {}, { form }),
    topicFor: (room) => zoomMeetingTopic('zoom-premium', room.split('/channel/')[1]),
  };
  return { deps, posts, looked };
}
const event = (name: string, participant?: Record<string, unknown>) => ({
  event: name, event_ts: 1_800_000_000_000,
  payload: { account_id: 'AbCdEfGhIjKl', object: { id: MEETING, uuid: 'u==', topic: zoomMeetingTopic('zoom-premium', 'inc-1'), ...(participant ? { participant } : {}) } },
});
// EVERYTHING ZOOM SENDS ABOUT A PARTICIPANT besides their user id: none of it is read.
const loud = (id: string) => ({ id, user_id: '16778240', user_name: 'Riley Chen', email: 'riley@example.com', participant_user_id: RILEY_ZOOM, registrant_id: 'r1', customer_key: RILEY_ZOOM });

describe('a participant is attributed only through their linked account', () => {
  it('a linked member\'s join and leave are attributed to them', async () => {
    const r = relay();
    expect(await relayZoomEvent(event('meeting.participant_joined', { id: JORDAN_ZOOM }), 'once-1', r.deps)).toEqual({ outcome: 'posted', form: 'joined', attributed: true });
    expect(await relayZoomEvent(event('meeting.participant_left', { id: JORDAN_ZOOM }), 'once-2', r.deps)).toEqual({ outcome: 'posted', form: 'left', attributed: true });
    expect(r.posts.map((p) => p.speakerArn)).toEqual([JORDAN, JORDAN]);
    expect(r.posts[0].text).toBe(templateLine('zoom-meeting', {}, { form: 'joined' }));
  });

  it.each<[string, Parameters<typeof relay>[0], Record<string, unknown>]>([
    ['a Zoom user id no Identities row names', {}, { id: 'NoRowForThisUser00000' }],
    ['a linked person who is not a member of the conversation', {}, { id: RILEY_ZOOM }],
    // L6: MEMBERSHIP ALONE IS NOT ADMISSION. A member whose account or clearance no longer admits them, or whose admission cannot be
    // read, is unattributed, as a Slack mirror and a text are (`admitPerson`).
    ['a linked member whose clearance no longer reaches the classification', { admission: { [JORDAN]: 'refused' } }, { id: JORDAN_ZOOM }],
    ['a linked member whose admission cannot be read', { admission: { [JORDAN]: 'undetermined' } }, { id: JORDAN_ZOOM }],
    ['a linked member whose directory read fails', { admission: { [JORDAN]: 'throws' } }, { id: JORDAN_ZOOM }],
    ['a participant not signed in to Zoom (no user id)', {}, { id: '' }],
    ['a user id of another shape', {}, { id: '../../users/me' }],
    ['no user id at all', {}, {}],
  ])('DENY: %s is unattributed, and the line names nobody', async (_why, o, participant) => {
    const r = relay(o);
    const out = await relayZoomEvent(event('meeting.participant_joined', participant), 'once-1', r.deps);
    expect(out).toEqual({ outcome: 'posted', form: 'joinedUnattributed', attributed: false });
    expect(r.posts).toHaveLength(1);
    expect(r.posts[0].speakerArn).toBeUndefined();
  });

  it('DENY: a name, an email address or any other participant field is never read, even where it names a member exactly', async () => {
    const r = relay({ members: [JORDAN, RILEY] });
    // ZOOM SAYS RILEY BY NAME, EMAIL, PARTICIPANT ID AND CUSTOMER KEY; THE USER ID IS BLANK.
    await relayZoomEvent(event('meeting.participant_joined', loud('')), 'once-1', r.deps);
    expect(r.looked).toEqual([]);
    expect(r.posts[0].speakerArn).toBeUndefined();
    // THE USER ID ALONE NAMES THE PERSON: Jordan's, whatever the name and address say.
    await relayZoomEvent(event('meeting.participant_joined', loud(JORDAN_ZOOM)), 'once-2', r.deps);
    expect(r.looked).toEqual([JORDAN_ZOOM]);
    expect(r.posts[1].speakerArn).toBe(JORDAN);
    expect(JSON.stringify(r.posts)).not.toMatch(/Riley|riley@|16778240/);
  });

  it('the meeting\'s start and end are lines that name nobody', async () => {
    const r = relay();
    await relayZoomEvent(event('meeting.started'), 'once-1', r.deps);
    await relayZoomEvent(event('meeting.ended'), 'once-2', r.deps);
    expect(r.posts.map((p) => [p.text, p.speakerArn])).toEqual([[templateLine('zoom-meeting', {}, { form: 'started' }), undefined], [templateLine('zoom-meeting', {}, { form: 'ended' }), undefined]]);
  });

  it.each([
    ['a meeting no conversation watches', relay({ watched: false }), event('meeting.started'), 'unwatched'],
    ['an event of another kind (the create\'s own echo)', relay(), event('meeting.created'), 'ignored'],
    ['a meeting id of another shape', relay(), { ...event('meeting.started'), payload: { account_id: 'AbCdEfGhIjKl', object: { id: '123/../456' } } }, 'ignored'],
    // P5-L1: A NUMBER WATCHED BY THIS CONVERSATION, BUT ANOTHER MEETING (another conversation's topic, or none).
    ['another meeting under a number this conversation watches', relay(), { ...event('meeting.participant_joined', { id: JORDAN_ZOOM }), payload: { account_id: 'AbCdEfGhIjKl', object: { id: MEETING, topic: zoomMeetingTopic('zoom-premium', 'inc-2'), participant: { id: JORDAN_ZOOM } } } }, 'not-its-meeting'],
    ['a meeting with no topic', relay(), { ...event('meeting.started'), payload: { account_id: 'AbCdEfGhIjKl', object: { id: MEETING } } }, 'not-its-meeting'],
  ])('DENY: %s posts nothing', async (_why, r, body, outcome) => {
    expect(await relayZoomEvent(body, 'once-1', r.deps)).toEqual({ outcome });
    expect(r.posts).toEqual([]);
  });

  it('each line\'s request token is derived from the delivery\'s claim, so a delivery taken twice posts once', async () => {
    const r = relay();
    await relayZoomEvent(event('meeting.started'), 'once-1', r.deps);
    await relayZoomEvent(event('meeting.started'), 'once-1', r.deps);
    expect(r.posts[0].requestToken).toBe(zoomLineToken('once-1', 'meeting.started'));
    expect(r.posts[1].requestToken).toBe(r.posts[0].requestToken);
    expect(r.posts[0].requestToken).toMatch(/^[0-9a-f]{64}$/);
  });

  it('no template line carries a field Zoom sends', () => {
    for (const form of ['started', 'ended', 'joined', 'left', 'joinedUnattributed', 'leftUnattributed', 'transcript'] as const) {
      const text = templateLine('zoom-meeting', {}, { form });
      expect([form, text.length > 0]).toEqual([form, true]);
      expect(text).not.toMatch(/\{\{/);
    }
  });
});

describe('the ingress relays only a signed, claimed event', () => {
  const NOW = 1_800_000_000_000;
  const TS = String(NOW / 1000);
  const SECRET = 'zoom-webhook-secret-token';
  const CONFIG: ZoomIngressConfig = {
    connectorId: 'zoom-premium', accountIds: ['AbCdEfGhIjKl'], webhookSecret: 'ae/connector/zoom-premium/webhook-secret',
    killSwitchParameter: '/ae/connectors/zoom-premium/ingress-kill-switch', abuseTableParameter: '/ae/shared/abuse-controls',
    saltSecret: 'arn:aws:secretsmanager:us-east-1:111122223333:secret:zoom-salt', perIpLimit: { max: 3, windowMinutes: 1 }, maxBodyBytes: 4096, replayWindowSeconds: 600,
  };
  let rows: Map<string, Record<string, unknown>>;
  const ssm = { send: async (cmd: any) => (cmd.input.Name === CONFIG.killSwitchParameter ? { Parameter: { Value: JSON.stringify({ paused: false }) } } : { Parameter: { Value: 'abuse' } }) };
  const secrets = { send: async (cmd: any) => ({ SecretString: cmd.input.SecretId === CONFIG.webhookSecret ? SECRET : 'salt-value' }) };
  const doc = { send: async (cmd: any) => {
    const { Key, ConditionExpression, ExpressionAttributeValues: v } = cmd.input;
    const row = rows.get(Key.pk);
    const refuse = () => { throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' }); };
    if (Key.pk.startsWith('ingress-once#')) {
      if (ConditionExpression === '#by = :by') { rows.set(Key.pk, { ttl: v[':gone'] }); return {}; }
      if (row && (row.ttl as number) >= v[':now']) refuse();
      rows.set(Key.pk, { ttl: v[':ttl'], by: v[':by'] });
      return {};
    }
    rows.set(Key.pk, { n: ((row?.n as number) ?? 0) + 1 });
    return {};
  } };
  const raw = JSON.stringify(event('meeting.participant_joined', { id: JORDAN_ZOOM }));
  const request = (signature: string | null) => ({
    httpMethod: 'POST', path: '/zoom/zoom-premium/events', body: raw, isBase64Encoded: false, queryStringParameters: null,
    headers: { 'content-type': 'application/json', 'x-zm-request-timestamp': TS, ...(signature === null ? {} : { 'x-zm-signature': signature }) },
    requestContext: { identity: { sourceIp: '203.0.113.9' } },
  });
  const signed = `v0=${createHmac('sha256', SECRET).update(`v0:${TS}:${raw}`).digest('hex')}`;
  beforeEach(() => { rows = new Map(); __resetKillSwitchCacheForTests(); __resetLaterParametersForTests(); __resetSecretCacheForTests(); });

  it('a signed event is relayed once; DENY: an unsigned one is never relayed', async () => {
    const r = relay();
    const deps = { config: CONFIG, ssm, secrets, doc, now: () => NOW, relay: r.deps };
    expect((await handleZoomWebhook(request(null), deps)).statusCode).toBe(403);
    expect(r.posts).toEqual([]);
    expect((await handleZoomWebhook(request(signed), deps)).statusCode).toBe(200);
    expect((await handleZoomWebhook(request(signed), deps)).statusCode).toBe(409);
    expect(r.posts).toEqual([expect.objectContaining({ room: ROOM, speakerArn: JORDAN })]);
  });

  it('a relay that fails for a moment gives the claim back, so Zoom\'s retry relays it', async () => {
    const r = relay();
    let fail = true;
    const flaky: ZoomRelayDeps = { ...r.deps, post: async (a) => { if (fail) { fail = false; throw Object.assign(new Error('x'), { name: 'ThrottledClientException' }); } await r.deps.post(a); } };
    const deps = { config: CONFIG, ssm, secrets, doc, now: () => NOW, relay: flaky };
    expect((await handleZoomWebhook(request(signed), deps)).statusCode).toBe(500);
    expect((await handleZoomWebhook(request(signed), deps)).statusCode).toBe(200);
    expect(r.posts).toHaveLength(1);
  });
});
