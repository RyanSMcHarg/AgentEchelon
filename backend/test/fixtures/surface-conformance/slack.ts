/**
 * THE SLACK ADAPTER'S CONFORMANCE FIXTURE (`fixture.ts`): Slack's Events API bodies, its `v0` signature, its `<@U...>` mention markup
 * and how a Web API request it builds reads to a member. Read by `backend/test/every-surface-adapter-meets-the-connector-contract.test.ts`.
 */
import { createHmac } from 'crypto';
import type { SurfaceConformanceFixture } from './fixture';

const TEAM = 'T0STRATUM';
const APP_ID = 'A0OPS';

/** An Events API callback around one event, from the declared workspace and app. */
const callback = (event: Record<string, unknown>, team = TEAM, eventId = 'Ev0CONFORM1') => JSON.stringify({
  type: 'event_callback', team_id: team, api_app_id: APP_ID, event_id: eventId, event,
});

/** Each text object a Block Kit payload carries, in order. */
function textObjects(blocks: unknown): Array<{ type?: string; text?: string; verbatim?: boolean }> {
  const out: Array<{ type?: string; text?: string; verbatim?: boolean }> = [];
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(visit); return; }
    if (!v || typeof v !== 'object') return;
    const o = v as Record<string, unknown>;
    if ((o.type === 'mrkdwn' || o.type === 'plain_text') && typeof o.text === 'string') out.push(o as { type?: string; text?: string; verbatim?: boolean });
    else Object.values(o).forEach(visit);
  };
  visit(blocks);
  return out;
}
const blocksOf = (form: Record<string, string>): unknown => (form.blocks ? JSON.parse(form.blocks) : undefined);

export const conformanceFixture: SurfaceConformanceFixture = {
  vendor: 'slack',
  connector: { teamIds: [TEAM], appIds: [APP_ID] },
  messageKind: 'events',
  ids: {
    channel: 'C0INCIDENT', directChannel: 'D0JORDAN', otherTeam: 'T0ELSEWHERE', self: 'U0APPBOT', assistantApp: 'U0BOTOPS',
    jordan: 'U0JORDAN', maria: 'U0MARIA', stranger: 'U0STRANGER', flaky: 'U0FLAKY', exMember: 'U0EXMEMBER', otherBot: 'U0OTHERBOT',
  },
  // SLACK'S v0 SIGNATURE: `v0=` and the hex HMAC-SHA256 of `v0:<timestamp>:<raw body>` under the app's signing secret.
  sign: (raw, secret, ts) => ({ signature: `v0=${createHmac('sha256', secret).update(`v0:${ts}:${raw}`).digest('hex')}`, timestamp: String(ts) }),
  messageRef: (n) => `1800000000.${String(n).padStart(6, '0')}`,
  message: (m) => callback({
    type: 'message', user: m.user, channel: m.channel, text: m.text, ts: m.ts, ...(m.userTeam ? { user_team: m.userTeam } : {}),
  }, m.team),
  joined: (m) => callback({ type: 'member_joined_channel', user: m.user, channel: m.channel, team: m.userTeam ?? TEAM }, TEAM, 'Ev0CONFORMJ'),
  refusals: [
    { name: 'a body that is not JSON', body: 'payload=not-json', reason: 'unreadable' },
    { name: 'the Events API handshake', body: JSON.stringify({ type: 'url_verification', challenge: 'abc' }), reason: 'url-verification-on-queue' },
    { name: 'a callback with no event id', body: JSON.stringify({ type: 'event_callback', team_id: TEAM, api_app_id: APP_ID, event: { type: 'message', user: 'U0JORDAN', channel: 'C0INCIDENT', text: 'x', ts: '1800000000.000001' } }), reason: 'no-event-id' },
    { name: 'an app\'s own message', body: callback({ type: 'message', user: 'U0JORDAN', bot_id: 'B0OTHER', channel: 'C0INCIDENT', text: 'x', ts: '1800000000.000001' }), reason: 'not-a-person-message' },
    { name: 'a message of a subtype', body: callback({ type: 'message', subtype: 'channel_join', user: 'U0JORDAN', channel: 'C0INCIDENT', text: 'x', ts: '1800000000.000001' }), reason: 'not-a-person-message' },
    { name: 'a message with no ts', body: callback({ type: 'message', user: 'U0JORDAN', channel: 'C0INCIDENT', text: 'x' }), reason: 'no-message-ts' },
    { name: 'a user workspace not of Slack\'s shape', body: callback({ type: 'message', user: 'U0JORDAN', user_team: 'not a team', channel: 'C0INCIDENT', text: 'x', ts: '1800000000.000001' }), reason: 'undeclared-workspace' },
  ],
  nonText: callback({ type: 'message', user: 'U0JORDAN', channel: 'C0INCIDENT', text: { blocks: [] }, ts: '1800000000.000009' }),
  mention: (user) => `<@${user}>`,
  activeMarkup: ['<!channel>', '<!here>', '<!everyone>', '<@U0STRANGER>', '<https://evil.example|click here>', '<#C0OTHER>'],
  // WHAT A MEMBER READS: the message's blocks where it has them (each text object in order), else its `text`.
  said: (req) => {
    const texts = textObjects(blocksOf(req.form));
    return texts.length ? texts.map((t) => t.text).join('\n') : req.form.text ?? '';
  },
  // SLACK PARSES NOTHING IT SAYS: `parse: none` and no `link_names` on the call, and every mrkdwn text object `verbatim`.
  inert: (req) => req.form.parse === 'none' && req.form.link_names === 'false'
    && textObjects(blocksOf(req.form)).every((t) => t.type !== 'mrkdwn' || t.verbatim === true),
};
