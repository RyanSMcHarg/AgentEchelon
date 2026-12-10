/**
 * ONLY A HOST MUTES A PHONE PARTICIPANT (SPEC-TELEPHONY FR21; `call-host-controls.ts`).
 *
 *  - A host is a moderator of the conversation who is one of the deployment's own people; a customer is never one, whatever
 *    they moderate. A host lists the conversation's live legs and mutes or unmutes one through the connector's REST call.
 *  - DENY: a non-host and a customer are refused, and nothing is muted or listed; a leg of another conversation is refused;
 *    a condition that cannot be read refuses.
 *  - The REST call finds the conference by its name on the account, while in progress, and updates the participant by its
 *    call id; the URL is built from the account and the ids alone.
 *  - Conversation management serves both actions after the caller's own access check, where a twilio connector carries calls.
 */
import * as fs from 'fs';
import * as path from 'path';
import { liveLegsFor, muteLeg, type CallHostDeps } from '../../lambda/src/lib/telephony/call-host-controls';
import { conferenceMutes, muteParticipant } from '../../lambda/src/lib/telephony/twilio-rest';
import { conferenceNameOf } from '../../lambda/src/lib/telephony/call-legs';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const TECH = `${APP}/user/tech`;
const DISPATCH = `${APP}/user/dispatch`;
const CUSTOMER = `${APP}/user/customer`;
const CLS = 'shared';
const LEG = `CA${'a'.repeat(32)}`;
const OTHER_LEG = `CA${'c'.repeat(32)}`;

function world(over: Partial<{ moderators: string[]; own: string[]; fail: boolean }> = {}) {
  const muted: Array<[string, boolean]> = [];
  const deps: CallHostDeps = {
    classification: CLS,
    moderates: async (_room, p) => { if (over.fail) throw new Error('read'); return (over.moderators ?? [DISPATCH, CUSTOMER]).includes(p); },
    ownPerson: async (p) => (over.own ?? [TECH, DISPATCH]).includes(p),
    listOf: async () => [`call-leg#${LEG}`, `call-leg#${OTHER_LEG}`, 'sms-route#15550100001:abc'],
    leg: async (sid) => (sid === LEG ? { room: ROOM, classification: CLS, member: CUSTOMER, consentedAt: 't' } : { room: `${APP}/channel/other`, classification: CLS, member: CUSTOMER }),
    mute: async (_room, sid, m) => { muted.push([sid, m]); },
  };
  return { deps, muted };
}

describe('a host mutes or unmutes a phone participant', () => {
  it('a moderator who is one of the deployment\'s own people lists the live legs and mutes, then unmutes, one', async () => {
    const w = world();
    expect(await liveLegsFor(ROOM, DISPATCH, w.deps)).toEqual({ ok: true, legs: [{ callSid: LEG, member: CUSTOMER, consented: true }] });
    expect(await muteLeg({ room: ROOM, personArn: DISPATCH, callSid: LEG, muted: true }, w.deps)).toEqual({ ok: true });
    expect(await muteLeg({ room: ROOM, personArn: DISPATCH, callSid: LEG, muted: false }, w.deps)).toEqual({ ok: true });
    expect(w.muted).toEqual([[LEG, true], [LEG, false]]);
  });

  it('DENY: a member who is not a host is refused, and nothing is muted or listed', async () => {
    const w = world();
    expect(await muteLeg({ room: ROOM, personArn: TECH, callSid: LEG, muted: true }, w.deps)).toEqual({ ok: false, code: 'NOT_A_HOST' });
    expect(await liveLegsFor(ROOM, TECH, w.deps)).toEqual({ ok: false, code: 'NOT_A_HOST' });
    expect(w.muted).toEqual([]);
  });

  it('DENY: a customer is refused even where they moderate the conversation', async () => {
    const w = world();
    expect(await muteLeg({ room: ROOM, personArn: CUSTOMER, callSid: LEG, muted: true }, w.deps)).toEqual({ ok: false, code: 'A_CUSTOMER_HOSTS_NOTHING' });
    expect(await liveLegsFor(ROOM, CUSTOMER, w.deps)).toEqual({ ok: false, code: 'A_CUSTOMER_HOSTS_NOTHING' });
    expect(w.muted).toEqual([]);
  });

  it('DENY: a leg of another conversation, a malformed leg, or a host check that cannot be read mutes nothing', async () => {
    const w = world();
    expect(await muteLeg({ room: ROOM, personArn: DISPATCH, callSid: OTHER_LEG, muted: true }, w.deps)).toEqual({ ok: false, code: 'NOT_THIS_CONVERSATIONS_LEG' });
    expect(await muteLeg({ room: ROOM, personArn: DISPATCH, callSid: 'CA1', muted: true }, w.deps)).toEqual({ ok: false, code: 'MALFORMED' });
    const unread = world({ fail: true });
    expect(await muteLeg({ room: ROOM, personArn: DISPATCH, callSid: LEG, muted: true }, unread.deps)).toEqual({ ok: false, code: 'UNAVAILABLE' });
    expect([...w.muted, ...unread.muted]).toEqual([]);
  });
});

describe('the call view opens on the call as it is', () => {
  it('each listed leg carries the mute the connector holds for it now', async () => {
    const w = world();
    const deps = { ...w.deps, mutes: async () => ({ [LEG]: true }) };
    expect(await liveLegsFor(ROOM, DISPATCH, deps)).toEqual({ ok: true, legs: [{ callSid: LEG, member: CUSTOMER, consented: true, muted: true }] });
  });

  it('a mute read that fails leaves the mute unsaid, and the listing stands', async () => {
    const w = world();
    const deps = { ...w.deps, mutes: async () => { throw new Error('twilio'); } };
    expect(await liveLegsFor(ROOM, DISPATCH, deps)).toEqual({ ok: true, legs: [{ callSid: LEG, member: CUSTOMER, consented: true }] });
  });

  it('DENY: a non-host reads no mute', async () => {
    const read: string[] = [];
    const deps = { ...world().deps, mutes: async (room: string) => { read.push(room); return {}; } };
    expect(await liveLegsFor(ROOM, TECH, deps)).toEqual({ ok: false, code: 'NOT_A_HOST' });
    expect(read).toEqual([]);
  });

  it('reads the participants of the conference by the conference found on the account by its name, in progress; none in progress mutes nothing', async () => {
    const urls: string[] = [];
    const conference = conferenceNameOf('salt', ROOM);
    const account = { accountSid: `AC${'0'.repeat(32)}`, authToken: 't' };
    const mutes = await conferenceMutes(account, conference, async (url) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => (url.includes('/Participants.json')
        ? { participants: [{ call_sid: LEG, muted: true }, { call_sid: OTHER_LEG, muted: false }, { call_sid: 'nope', muted: true }] }
        : { conferences: [{ sid: `CF${'1'.repeat(32)}` }] }) };
    });
    expect(mutes).toEqual({ [LEG]: true, [OTHER_LEG]: false });
    expect(urls[1]).toBe(`https://api.twilio.com/2010-04-01/Accounts/AC${'0'.repeat(32)}/Conferences/CF${'1'.repeat(32)}/Participants.json?PageSize=100`);
    expect(await conferenceMutes(account, conference, async () => ({ ok: true, status: 200, json: async () => ({ conferences: [] }) }))).toEqual({});
  });
});

describe('the REST call and the route', () => {
  it('finds the conference by its name on the account, in progress, and updates the participant by its call id', async () => {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const conference = conferenceNameOf('salt', ROOM);
    await muteParticipant({ accountSid: `AC${'0'.repeat(32)}`, authToken: 't' }, { conference, callSid: LEG, muted: true }, async (url, init) => {
      calls.push({ url, method: init.method, ...(init.body ? { body: init.body } : {}) });
      return { ok: true, status: 200, json: async () => (init.method === 'GET' ? { conferences: [{ sid: `CF${'1'.repeat(32)}` }] } : {}) };
    });
    expect(calls[0]).toEqual({ url: `https://api.twilio.com/2010-04-01/Accounts/AC${'0'.repeat(32)}/Conferences.json?FriendlyName=${conference}&Status=in-progress`, method: 'GET' });
    expect(calls[1]).toEqual({ url: `https://api.twilio.com/2010-04-01/Accounts/AC${'0'.repeat(32)}/Conferences/CF${'1'.repeat(32)}/Participants/${LEG}.json`, method: 'POST', body: 'Muted=true' });
    await expect(muteParticipant({ accountSid: `AC${'0'.repeat(32)}`, authToken: 't' }, { conference: 'room-1', callSid: LEG, muted: true }, async () => { throw new Error('never'); })).rejects.toThrow();
  });

  it('conversation management serves both actions after the caller\'s own access check', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../lambda/src/conversation-management.ts'), 'utf8');
    const at = src.indexOf("if (path.endsWith('/call-legs') || path.endsWith('/call-leg-mute')) {");
    expect(at).toBeGreaterThan(0);
    expect(src.slice(at, at + 400)).toContain('callerReachesConversation(event, channelArn');
    const stack = fs.readFileSync(path.join(__dirname, '../../lib/stacks/conversations-stack.ts'), 'utf8');
    expect(stack).toContain("...(callCarriers.length ? ['call-legs', 'call-leg-mute'] : [])");
  });
});
