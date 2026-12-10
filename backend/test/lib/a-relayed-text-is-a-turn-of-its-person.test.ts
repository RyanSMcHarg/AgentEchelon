/**
 * A RELAYED TEXT OR EMAIL REPLY IS A FULL TURN OF ITS PERSON (SPEC-NOTIFICATION-BRIDGE FR14).
 *
 * `relayedTurnOf` reads a message from the classification's relay, carrying the platform's `relayed` marker, as its attributed
 * person's own: the channel flow then routes it with that person as the sender, and the notification fan-out treats it as their
 * message, bearing the relay. Transcript lines and call lines stay record-only.
 *
 * DENY: an imitated marker is the member's own message; another classification's relay is nobody's turn; a person who is not a
 * live, cleared member at that moment is nobody's turn; an unanswered check refuses.
 */
// A deployment that carries email replies, texts and calls, as synth tells each of its functions (`RELAYED_TRANSPORTS`).
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
import * as fs from 'fs';
import * as path from 'path';
import { relayedMetadata, relayedTurnOf, type RelayedTurnChecks } from '../../lambda/src/lib/relayed-message';
import { decideNotify } from '../../lambda/src/lib/notify-on-delivery';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const ROOM = `${APP}/channel/visit-1`;
const RELAY = `${APP}/user/ae-transcriber-standard`;
const OTHER_RELAY = `${APP}/user/ae-transcriber-premium`;
const CUSTOMER = `${APP}/user/customer-1`;
const MALLORY = `${APP}/user/mallory`;

const message = (sender: string, via: 'sms' | 'email' | 'call', speaker = 'customer-1') => ({
  Sender: { Arn: sender }, Content: encodeURIComponent('Side door, code 4417'), Metadata: relayedMetadata(speaker, via),
});
const checks = (over: Partial<RelayedTurnChecks> = {}): RelayedTurnChecks & { asked: string[] } => {
  const asked: string[] = [];
  return {
    asked,
    isMember: async (arn) => { asked.push(`member:${arn}`); return true; },
    isCleared: async (arn, c) => { asked.push(`cleared:${arn}:${c}`); return true; },
    ...over,
  };
};
const at = { channelArn: ROOM, classification: 'standard' };

describe('a relayed text or email reply is a turn of its person', () => {
  it('a text and an email reply from the conversation\'s own relay are the attributed person\'s turn, after both live checks', async () => {
    for (const via of ['sms', 'email'] as const) {
      const c = checks();
      expect(await relayedTurnOf(message(RELAY, via), at, c)).toEqual({ personArn: CUSTOMER, via, text: 'Side door, code 4417', assurance: 'relayed' });
      expect(c.asked).toEqual([`member:${CUSTOMER}`, `cleared:${CUSTOMER}:standard`]);
    }
  });

  it('a call line, like a meeting line, is record-only unless the type declares call turns', async () => {
    expect(await relayedTurnOf(message(RELAY, 'call'), at, checks())).toBeNull();
    expect(await relayedTurnOf(message(RELAY, 'call'), { ...at, callTurns: true }, checks())).toEqual(expect.objectContaining({ via: 'call' }));
    const meetingLine = { Sender: { Arn: RELAY }, Content: 'hello', Metadata: JSON.stringify({ transcript: { speaker: 'customer-1' } }) };
    expect(await relayedTurnOf(meetingLine, at, checks())).toBeNull();
  });

  it('DENY: a member imitating the marker is their own ordinary message, never another person\'s turn', async () => {
    const c = checks();
    expect(await relayedTurnOf(message(MALLORY, 'sms', 'customer-1'), at, c)).toBeNull();
    expect(c.asked).toEqual([]);
  });

  it('DENY: another classification\'s relay is nobody\'s turn in this conversation', async () => {
    const c = checks();
    expect(await relayedTurnOf(message(OTHER_RELAY, 'sms'), at, c)).toBeNull();
    expect(c.asked).toEqual([]);
  });

  it('DENY: a non-member attribution, an uncleared person, or an unanswered check is nobody\'s turn', async () => {
    expect(await relayedTurnOf(message(RELAY, 'sms'), at, checks({ isMember: async () => false }))).toBeNull();
    expect(await relayedTurnOf(message(RELAY, 'sms'), at, checks({ isCleared: async () => false }))).toBeNull();
    expect(await relayedTurnOf(message(RELAY, 'sms'), at, checks({ isMember: async () => { throw new Error('unavailable'); } }))).toBeNull();
  });

  it('DENY: a relay named as the speaker, or a relay of another app instance, is nobody\'s turn', async () => {
    expect(await relayedTurnOf(message(RELAY, 'sms', 'ae-transcriber-standard'), at, checks())).toBeNull();
    expect(await relayedTurnOf(message('arn:aws:chime:us-east-1:111122223333:app-instance/other/user/ae-transcriber-standard', 'sms'), at, checks())).toBeNull();
  });
});

describe('the channel flow routes a relayed turn as its person, and only after the strict read', () => {
  const flow = fs.readFileSync(path.join(__dirname, '..', '..', 'lambda', 'src', 'channel-flow-processor.ts'), 'utf8');
  it('the transcriber branch rebinds the sender only to what relayedTurnOf returned, else releases the line as before', () => {
    const at = flow.indexOf('if (isTranscriberArn(senderArn)) {');
    const branch = flow.slice(at, flow.indexOf('\n  }\n', at));
    expect(branch).toMatch(/await relayedTurnOf\(ChannelMessage, \{ channelArn, classification \}, relayedTurnChecks\(channelArn\)\)/);
    expect(branch).toMatch(/if \(!turn\) \{\s*await callbackAllow\(CallbackId, channelArn, MessageId, Content, Metadata\);\s*return;/);
    expect(branch).toMatch(/senderArn = turn\.personArn;/);
    expect(flow.match(/senderArn = /g)).toHaveLength(2);
  });
  it('the person\'s membership is read bearing the relay, never the person', () => {
    expect(flow).toMatch(/relayMembership\(messagingClient, \{ channelArn, classification, memberArn: personArn \}\)/);
  });
});

describe('the notification fan-out treats a relayed message as its person\'s, bearing the relay', () => {
  const event = (sender: string, metadata: string, content = '@all on my way') => ({
    EventType: 'CREATE_CHANNEL_MESSAGE',
    Payload: { ChannelArn: ROOM, Sender: { Arn: sender }, Content: encodeURIComponent(content), Metadata: metadata },
  }) as never;

  it('a relayed text is the person\'s message: their id is the sender, the relay bears the read, the relay classification is checked', () => {
    const d = decideNotify(event(RELAY, relayedMetadata('customer-1', 'sms')));
    // Its metadata carries no notify directive, so it reaches nobody, exactly as a person's typed message with none.
    expect(d).toEqual({ notify: false, reason: 'no-directive' });
    const withDirective = JSON.stringify({ ...JSON.parse(relayedMetadata('customer-1', 'sms')), notify: { email: true } });
    const n = decideNotify(event(RELAY, withDirective)) as any;
    expect(n.notify).toBe(true);
    {
      expect(n.senderArn).toBe(CUSTOMER);
      expect(n.postedBy).toBe(RELAY);
      expect(n.relayedBy).toBe('standard');
      expect(n.personSent).toBe(true);
    }
  });

  it('DENY: a meeting or call line from the relay is a transcript line, notifying nobody', () => {
    expect(decideNotify(event(RELAY, relayedMetadata('customer-1', 'call')))).toEqual({ notify: false, reason: 'transcript-line' });
    expect(decideNotify(event(RELAY, JSON.stringify({ transcript: {} })))).toEqual({ notify: false, reason: 'transcript-line' });
  });

  it('DENY: a member imitating the marker is their own message, from their own id', () => {
    const d = decideNotify(event(MALLORY, JSON.stringify({ ...JSON.parse(relayedMetadata('customer-1', 'sms')), notify: { email: true } }))) as any;
    expect(d.notify).toBe(true);
    {
      expect(d.senderArn).toBe(MALLORY);
      expect(d.relayedBy).toBeUndefined();
    }
  });
});
