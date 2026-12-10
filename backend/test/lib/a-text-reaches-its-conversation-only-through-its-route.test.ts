/**
 * A TEXT REACHES ITS CONVERSATION ONLY THROUGH ITS ROUTE (DESIGN-TELEPHONY sections 3, 5 and 7; SPEC-NOTIFICATION-BRIDGE FR16, FR19).
 *
 *  - Allocation: one pool number per (conversation, recipient), the first whose key for that recipient no live conversation holds;
 *    the room's own route is reused; a full pool or a full key list refuses.
 *  - Inbound: the key is built from `To` and the salted hash of `From`; the text is posted into the conversation, attributed to the
 *    member in metadata, as the classification's transcriber, with a request token from Twilio's message id.
 *  - DENY: a removed member, or a closed conversation, posts nothing into it; an unknown sender gets a guest conversation, never the
 *    visit; no number appears in what is posted; an outbound text without consent is not sent; an assistant's message texts nobody.
 *  - Release: a member's leave releases their keys alone; archive releases every route and leg.
 */
// A deployment that carries email replies, texts and calls, as synth tells each of its functions (`RELAYED_TRANSPORTS`).
process.env.RELAYED_TRANSPORTS = 'email:turn,sms:turn,call:record';
import { allocateSmsRoute, releaseTelephonyKeys, resolveSmsRoute, type RouteStore, type WatchHolder } from '../../lambda/src/lib/telephony/sms-routes';
import { numberHash, smsRouteId } from '../../lambda/src/lib/telephony/telephony-keys';
import { messageTwiml, receiveSms, relayedMetadata, twilioReceivers, type SmsReceiverDeps } from '../../lambda/src/lib/telephony/twilio-receivers';
import { templateLine } from '../../lambda/src/lib/message-lines';
import { textPeople } from '../../lambda/src/lib/telephony/sms-fan-out';
import { mayNotify } from '../../lambda/src/lib/notice-preferences';
import { parseNotifyDirective, textChannelNotification } from '../../lambda/src/lib/channel-notify';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import { telephonyKeyPrefixes } from '../../lib/config/connectors';

const SALT = 'salt-of-the-connector';
const CLS = 'shared';
const POOL = ['+15550000001', '+15550000002'];
const APP = 'arn:aws:chime:us-east-1:111111111111:app-instance/app';
const CUSTOMER = `${APP}/user/customer-1`;
const TECH = `${APP}/user/tech-1`;
const VISIT = `${APP}/channel/visit-1`;
const OTHER = `${APP}/channel/visit-2`;
const CUSTOMER_NUMBER = '+15551234567';
const HASH = numberHash(SALT, CUSTOMER_NUMBER);

/** The conversation store's helpers over memory: room lists and watch items. */
function memoryStore(max = 8) {
  const lists = new Map<string, string[]>();
  const items = new Map<string, WatchHolder>();
  const store: RouteStore = {
    listOf: async (room) => [...(lists.get(room) ?? [])],
    addToList: async (room, ref) => {
      const l = lists.get(room) ?? [];
      if (l.includes(ref)) return 'present';
      if (l.length >= max) return 'full';
      lists.set(room, [...l, ref]);
      return 'added';
    },
    claim: async (key, watch, released) => {
      const held = items.get(key);
      if (!held || (held.room === watch.room && (!held.member || held.member === watch.member))) { items.set(key, watch); return watch.room; }
      if (held.room === watch.room) return null;
      if (!(await released(held.room))) return held.room;
      items.set(key, watch);
      return watch.room;
    },
    holderOf: async (key) => items.get(key) ?? null,
    release: async (key, room, ref) => {
      if (items.get(key)?.room === room) items.delete(key);
      lists.set(room, (lists.get(room) ?? []).filter((r) => r !== ref));
      return true;
    },
  };
  return { store, lists, items };
}

const open = async () => false;

describe('an SMS route is allocated per conversation and recipient', () => {
  it('takes the first pool number, reuses the room\'s own route, and gives another live conversation the next number', async () => {
    const { store, items } = memoryStore();
    const a = await allocateSmsRoute({ room: VISIT, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: POOL }, open, store);
    expect(a).toEqual({ ok: true, poolNumber: POOL[0], routeId: smsRouteId(POOL[0], HASH) });
    expect(items.get(refWatchKey(CLS, 'sms-route', smsRouteId(POOL[0], HASH)!))).toEqual({ room: VISIT, classification: CLS, member: CUSTOMER });
    expect(await allocateSmsRoute({ room: VISIT, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: POOL }, open, store)).toEqual(a);
    const b = await allocateSmsRoute({ room: OTHER, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: POOL }, open, store);
    expect(b).toMatchObject({ ok: true, poolNumber: POOL[1] });
  });

  it('refuses when the pool has no free number, or the room\'s key list is full', async () => {
    const { store } = memoryStore();
    await allocateSmsRoute({ room: VISIT, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: [POOL[0]] }, open, store);
    expect(await allocateSmsRoute({ room: OTHER, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: [POOL[0]] }, open, store))
      .toEqual({ ok: false, reason: 'pool-exhausted' });
    const full = memoryStore(0);
    expect(await allocateSmsRoute({ room: VISIT, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: POOL }, open, full.store))
      .toEqual({ ok: false, reason: 'list-full' });
  });

  it('takes over a number whose conversation has released it', async () => {
    const { store } = memoryStore();
    await allocateSmsRoute({ room: VISIT, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: [POOL[0]] }, open, store);
    const b = await allocateSmsRoute({ room: OTHER, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: [POOL[0]] }, async (r) => r === VISIT, store);
    expect(b).toMatchObject({ ok: true, poolNumber: POOL[0] });
  });

  it('a leave releases the member\'s own keys alone, and archive releases every one', async () => {
    const { store, items } = memoryStore();
    const techHash = numberHash(SALT, '+15559876543');
    await allocateSmsRoute({ room: VISIT, classification: CLS, member: CUSTOMER, recipientHash: HASH, pool: POOL }, open, store);
    await allocateSmsRoute({ room: VISIT, classification: CLS, member: TECH, recipientHash: techHash, pool: POOL }, open, store);
    expect(await releaseTelephonyKeys({ room: VISIT, classification: CLS, member: CUSTOMER }, store)).toBe(true);
    expect([...items.values()].map((h) => h.member)).toEqual([TECH]);
    expect(await resolveSmsRoute({ classification: CLS, to: POOL[0], fromHash: HASH }, store)).toBeNull();
    expect(await releaseTelephonyKeys({ room: VISIT, classification: CLS }, store)).toBe(true);
    expect(items.size).toBe(0);
  });

  it('the release grant names the twilio connectors\' route and leg keys alone', () => {
    expect(telephonyKeyPrefixes([{ vendor: 'twilio', telephony: { accountSid: 'AC' + '0'.repeat(32), numbers: POOL, classification: CLS } }, { vendor: 'pagerduty' }]))
      .toEqual([`watch#ref#${CLS}#sms-route#*`, `watch#ref#${CLS}#call-leg#*`]);
  });
});

const params = (p: Record<string, string>) => new Map(Object.entries(p).map(([k, v]) => [k, [v]]));
const inbound = (p: Partial<Record<string, string>> = {}) => ({
  connectorId: 'twilio-1', kind: 'sms' as const,
  params: params({ To: POOL[0], From: CUSTOMER_NUMBER, MessageSid: 'SM' + 'a'.repeat(32), Body: 'Side door, code 4417', ...p } as Record<string, string>),
});

function receiverDeps(over: Partial<SmsReceiverDeps> = {}) {
  const posted: any[] = [];
  // `guests` records each sender told once; a hash taken inside the window is not told again.
  const guests: any[] = [];
  const optedOut: any[] = [];
  const taken = new Set<string>();
  const deps: SmsReceiverDeps = {
    classification: CLS,
    pool: POOL,
    salt: async () => SALT,
    resolve: async (a) => (a.to === POOL[0] && a.fromHash === HASH ? { room: VISIT, member: CUSTOMER } : null),
    closed: async () => undefined,
    isMember: async () => true,
    isCleared: async () => true,
    post: async (a) => { posted.push(a); },
    notRecognized: async (fromHash) => { if (taken.has(fromHash)) return false; taken.add(fromHash); guests.push({ fromHash }); return true; },
    notRecognizedText: () => templateLine('sms-not-recognized'),
    optOut: async (a) => { optedOut.push(a); },
    ...over,
  };
  return { deps, posted, guests, optedOut };
}

describe('an inbound text becomes a message of its conversation, attributed to the member', () => {
  it('posts the text into the route\'s conversation, attributed to the route\'s member, with a token from the message id', async () => {
    const { deps, posted, guests } = receiverDeps();
    expect(await receiveSms(inbound(), deps)).toEqual({});
    expect(posted).toEqual([{ room: VISIT, memberArn: CUSTOMER, text: 'Side door, code 4417', requestToken: `sms-SM${'a'.repeat(32)}` }]);
    expect(guests).toEqual([]);
    expect(JSON.parse(relayedMetadata('customer-1', 'sms'))).toEqual({ relayed: { speaker: 'customer-1', via: 'sms' } });
  });

  it('DENY: no number appears in what is posted, or in the key', async () => {
    const { deps, posted } = receiverDeps();
    await receiveSms(inbound(), deps);
    const written = JSON.stringify([posted, relayedMetadata('customer-1', 'sms'), smsRouteId(POOL[0], HASH)]);
    expect(written).not.toContain(CUSTOMER_NUMBER);
    expect(written).not.toContain(CUSTOMER_NUMBER.slice(1));
  });

  it('DENY: a removed member posts nothing into the conversation', async () => {
    const { deps, posted, guests } = receiverDeps({ isMember: async () => false });
    await receiveSms(inbound(), deps);
    expect(posted).toEqual([]);
    expect(guests).toEqual([{ fromHash: HASH }]);
  });

  it('DENY: a member whose clearance no longer reaches the conversation, or cannot be read, posts nothing', async () => {
    for (const isCleared of [async () => false, async () => { throw new Error('throttled'); }]) {
      const { deps, posted } = receiverDeps({ isCleared });
      await receiveSms(inbound(), deps);
      expect(posted).toEqual([]);
    }
  });

  it('a carrier opt-out is taken from a member no longer cleared', async () => {
    const outs: unknown[] = [];
    const { deps } = receiverDeps({ isCleared: async () => false, optOut: async (a) => { outs.push(a); } });
    await receiveSms(inbound({ OptOutType: 'STOP', Body: 'STOP' }), deps);
    expect(outs).toHaveLength(1);
  });

  it('DENY: a closed visit posts nothing', async () => {
    const { deps, posted, guests } = receiverDeps({ closed: async () => 'archived' });
    await receiveSms(inbound(), deps);
    expect(posted).toEqual([]);
    expect(guests).toEqual([{ fromHash: HASH }]);
  });

  it('DENY: an unknown sender opens nothing and is posted into no conversation; it gets the one templated reply', async () => {
    const opened: unknown[] = [];
    const { deps, posted, guests } = receiverDeps({ post: async (a) => { posted.push(a); opened.push(a); } });
    const answer = await receiveSms(inbound({ From: '+15550009999' }), deps);
    expect(posted).toEqual([]);
    expect(opened).toEqual([]);
    expect(answer.twiml).toBe(messageTwiml(templateLine('sms-not-recognized')));
    expect(answer.twiml).toContain('<Message>This number does not recognize your phone');
    expect(JSON.stringify([guests, answer])).not.toContain('5550009999');
    expect(Object.keys(deps)).not.toContain('openGuest');
  });

  it('DENY: a repeat from the same unknown number inside the window gets no second reply', async () => {
    const { deps, posted, guests } = receiverDeps();
    const first = await receiveSms(inbound({ From: '+15550009999' }), deps);
    const second = await receiveSms(inbound({ From: '+15550009999', MessageSid: 'SM' + 'b'.repeat(32) }), deps);
    expect(first.twiml).toContain('<Message>');
    expect(second).toEqual({});
    expect(guests).toHaveLength(1);
    expect(posted).toEqual([]);
  });

  it('DENY: an unanswered rate store sends no reply, and a carrier opt-out from an unknown number is never answered', async () => {
    const { deps } = receiverDeps({ notRecognized: async () => { throw new Error('unavailable'); } });
    expect(await receiveSms(inbound({ From: '+15550009999' }), deps)).toEqual({});
    const quiet = receiverDeps();
    expect(await receiveSms(inbound({ From: '+15550009999', OptOutType: 'STOP', Body: 'STOP' }), quiet.deps)).toEqual({});
    expect(quiet.guests).toEqual([]);
  });

  it('the reply is escaped TwiML, so a template cannot add a verb', () => {
    expect(messageTwiml('a <Dial>+1</Dial> & "b"')).toBe('<?xml version="1.0" encoding="UTF-8"?><Response><Message>a &lt;Dial&gt;+1&lt;/Dial&gt; &amp; &quot;b&quot;</Message></Response>');
  });

  it('DENY: a text to a number outside the pool, or malformed, posts nothing and opens nothing', async () => {
    const { deps, posted, guests } = receiverDeps();
    await receiveSms(inbound({ To: '+15557777777' }), deps);
    await receiveSms(inbound({ MessageSid: 'not-a-sid' }), deps);
    expect([posted, guests]).toEqual([[], []]);
  });

  it('a carrier opt-out withdraws the member\'s consent for that number and posts nothing', async () => {
    const { deps, posted, optedOut } = receiverDeps();
    await receiveSms(inbound({ OptOutType: 'STOP', Body: 'STOP' }), deps);
    expect(posted).toEqual([]);
    expect(optedOut).toEqual([{ memberArn: CUSTOMER, numberHash: HASH }]);
  });

  it('with no configured dependencies the sms kind has no receiver', () => {
    expect(twilioReceivers(null)).toEqual({});
    expect(Object.keys(twilioReceivers(receiverDeps().deps))).toEqual(['sms']);
  });
});

describe('an outbound text is the fan-out of a channel message, sent only with consent', () => {
  const config = { connectorId: 'twilio-1', accountSid: 'AC' + '0'.repeat(32), numbers: POOL, classification: CLS, authTokenSecret: 't', saltSecret: 's' };
  const directory = { contactFor: async (_arn: string, route: string) => (route === 'sms' ? { route: 'sms', address: CUSTOMER_NUMBER, name: 'C' } : null) } as any;
  const consented = { muted: {}, smsConsent: { [HASH]: { at: '2026-11-22T00:00:00Z', surface: 'sign-up', wording: 'sms-consent' } } };

  it('DENY: without consent for the number, nothing is sent and no route is taken', async () => {
    expect(mayNotify({ muted: {} }, 'sms', 'invitation', { numberHash: HASH })).toEqual({ ok: false, reason: 'no-consent' });
    const send = jest.fn();
    const allocate = jest.fn();
    const res = await textPeople({ channelArn: VISIT, classification: CLS, personArns: [CUSTOMER], text: 'Which door?', kind: 'conversation' },
      { config, directory, preferences: async () => ({ muted: {} }), secret: async () => SALT, released: open, allocate, send });
    expect(res).toEqual({ texted: [], skipped: ['customer-1'], failed: [] });
    expect(send).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
  });

  it('with consent, the text goes from the pool number the conversation holds for the person', async () => {
    const { store } = memoryStore();
    const send = jest.fn(async () => 'SM1');
    const res = await textPeople({ channelArn: VISIT, classification: CLS, personArns: [CUSTOMER], text: 'Which door?', kind: 'conversation' }, {
      config, directory, preferences: async () => consented, secret: async () => SALT, released: open,
      allocate: (a, r) => allocateSmsRoute(a, r, store), send,
    });
    expect(res.texted).toEqual(['customer-1']);
    expect(send).toHaveBeenCalledWith({ accountSid: config.accountSid, authToken: SALT }, { from: POOL[0], to: CUSTOMER_NUMBER, body: 'Which door?', on: { room: VISIT, member: CUSTOMER, kind: 'conversation' } });
  });

  it('a recipient whose number is malformed, or whose reads fail, is recorded failed, and every other recipient is still texted', async () => {
    const { store } = memoryStore();
    const send = jest.fn(async () => 'SM1');
    const BAD = CUSTOMER.replace('customer-1', 'bad-number');
    const DOWN = CUSTOMER.replace('customer-1', 'prefs-down');
    const mixed = { contactFor: async (arn: string) => ({ route: 'sms', address: arn === BAD ? '555-0100' : CUSTOMER_NUMBER, name: 'C' }) } as any;
    const res = await textPeople({ channelArn: VISIT, classification: CLS, personArns: [BAD, DOWN, CUSTOMER], text: 'Which door?', kind: 'conversation' }, {
      config, directory: mixed, secret: async () => SALT, released: open, allocate: (a, r) => allocateSmsRoute(a, r, store), send,
      preferences: async (arn) => { if (arn === DOWN) throw new Error('unreadable'); return consented; },
    });
    expect(res).toEqual({ texted: ['customer-1'], skipped: [], failed: ['bad-number', 'prefs-down'] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('DENY: a connector texts for its own classification alone, and an unconfigured deployment texts nobody', async () => {
    const send = jest.fn();
    const base = { directory, preferences: async () => consented, secret: async () => SALT, released: open, send };
    expect((await textPeople({ channelArn: VISIT, classification: 'restricted', personArns: [CUSTOMER], text: 'x', kind: 'conversation' }, { ...base, config })).refused).toBe('other-classification');
    expect((await textPeople({ channelArn: VISIT, classification: CLS, personArns: [CUSTOMER], text: 'x', kind: 'conversation' }, { ...base, config: null })).refused).toBe('not-configured');
    expect(send).not.toHaveBeenCalled();
  });

  it('DENY: an assistant\'s message texts nobody (it proposes, a person confirms), and a person texts only whom they mention', async () => {
    const directive = parseNotifyDirective(JSON.stringify({ notify: { sms: true } }))!;
    expect(directive.notify).toEqual({ email: false, sms: true });
    const text = jest.fn();
    const bot = await textChannelNotification({
      channelArn: VISIT, bearerArn: `${APP}/bot/a`, senderArn: `${APP}/bot/a`, messageText: 'Which door? @<C|customer-1>', directive, personSent: false, deps: { text } as any,
    });
    expect(bot.refused).toBe('not-a-persons-message');
    const nobody = await textChannelNotification({ channelArn: VISIT, bearerArn: TECH, senderArn: TECH, messageText: 'Which door?', directive, personSent: true, deps: { text } as any });
    expect(nobody.refused).toBe('mentions-no-one');
    expect(text).not.toHaveBeenCalled();
  });
});
