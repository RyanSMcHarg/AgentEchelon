/**
 * A ROUTE OR A LEG IS A KEY ITS CONVERSATION WATCHES (DESIGN-TELEPHONY section 7: the three extensions of the watched-key seam).
 *
 *  1. The id form: an SMS route is `<pool number digits>:<hash of the recipient's number>`, a leg is the provider's call id, and
 *     both fit `REF_ID` with no number stored.
 *  2. The member on the watch item: written by the same conditional claim, read back by the webhook. DENY: the room's own claim
 *     naming another member is refused, and the key stays with the member it named; another live room's claim is refused.
 *  3. Release one key: the item is deleted only while it names this room, and the key leaves the room's list. DENY: a release by
 *     a room that no longer holds the key takes nothing from the room that does.
 */
import { REF_ID } from '../../lib/config/event-openers';
import { refWatchKey } from '../../lambda/src/lib/event-workflow';
import {
  CALL_LEG_KIND, SMS_ROUTE_KIND, callLegId, numberHash, parseSmsRouteId, smsRouteId, smsRouteRef,
} from '../../lambda/src/lib/telephony/telephony-keys';

const table = new Map<string, Record<string, any>>();
let down = false;
/** The channel-context table, with the conditions the seam writes under. */
const send = jest.fn(async (cmd: any) => {
  if (down) throw Object.assign(new Error('down'), { name: 'ServiceUnavailable' });
  const name = cmd.constructor.name;
  const { Key, ConditionExpression: cond, ExpressionAttributeValues: v = {} } = cmd.input;
  const item = table.get(Key.channelArn);
  const refuse = () => { throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' }); };
  if (name === 'GetCommand') return { Item: item };
  if (name === 'DeleteCommand') {
    if (cond === '#room = :room' && item?.room !== v[':room']) refuse();
    table.delete(Key.channelArn);
    return {};
  }
  if (name === 'UpdateCommand') {
    if (cond === '#w = :before' && JSON.stringify(item?.watchedRefs ?? null) !== JSON.stringify(v[':before'])) refuse();
    if (cond?.startsWith('attribute_not_exists(#room) OR (#room = :room AND')) {
      if (item?.room && !(item.room === v[':room'] && (!item.member || item.member === v[':member']))) refuse();
    } else if (cond === 'attribute_not_exists(#room) OR #room = :room') {
      if (item?.room && item.room !== v[':room']) refuse();
    } else if (cond === '#room = :held') {
      if (item?.room !== v[':held']) refuse();
    }
    const next = { ...(item ?? {}) };
    if (v[':room'] !== undefined) Object.assign(next, { room: v[':room'], classification: v[':classification'] });
    if (v[':member'] !== undefined) next.member = v[':member'];
    if (v[':after'] !== undefined) next.watchedRefs = v[':after'];
    table.set(Key.channelArn, next);
    return {};
  }
  throw new Error(`unexpected ${name}`);
});
jest.mock('@aws-sdk/lib-dynamodb', () => {
  const actual = jest.requireActual('@aws-sdk/lib-dynamodb');
  return { ...actual, DynamoDBDocumentClient: { from: () => ({ send: (c: unknown) => send(c) }) } };
});
process.env.CHANNEL_CONTEXT_TABLE = 'ChannelContext';
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { claimRefWatch, refWatchOf, releaseRefWatch } = require('../../lambda/src/lib/channel-context-client');

const SALT = 'connector-salt';
const VISIT = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/channel/visit-1';
const OTHER = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/channel/visit-2';
const CUSTOMER = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/user/customer-1';
const TECH = 'arn:aws:chime:us-east-1:111122223333:app-instance/ai/user/tech-1';
const routeKey = () => refWatchKey('shared', SMS_ROUTE_KIND, smsRouteId('+15550100001', numberHash(SALT, '+15550109999'))!);

beforeEach(() => {
  table.clear();
  down = false;
  send.mockClear();
});

describe('1. the id form', () => {
  it('an SMS route is the pool digits and the hash of the recipient\'s number, fits REF_ID, and stores no number', () => {
    const hash = numberHash(SALT, '+15550109999');
    const id = smsRouteId('+15550100001', hash)!;
    expect(id).toBe(`15550100001:${hash}`);
    expect(REF_ID.test(id)).toBe(true);
    expect(id).not.toContain('5550109999');
    expect(parseSmsRouteId(id)).toEqual({ poolNumber: '+15550100001', recipientHash: hash });
    expect(smsRouteRef(id)).toBe(`sms-route#${id}`);
  });

  it('DENY: a malformed pool number, hash or call id makes no key', () => {
    expect(smsRouteId('15550100001', numberHash(SALT, '+15550109999'))).toBeUndefined();
    expect(smsRouteId('+15550100001', 'not-a-hash')).toBeUndefined();
    expect(() => numberHash(SALT, '5550109999')).toThrow();
    expect(() => numberHash('', '+15550109999')).toThrow();
    expect(callLegId(`CA${'a'.repeat(32)}`)).toBe(`CA${'a'.repeat(32)}`);
    expect(callLegId('CA1#x')).toBeUndefined();
    expect(CALL_LEG_KIND).toBe('call-leg');
  });

  it('the same number under another salt is another hash, so one connector\'s keys say nothing of another\'s', () => {
    expect(numberHash(SALT, '+15550109999')).not.toBe(numberHash('another-salt', '+15550109999'));
  });
});

describe('2. the member on the watch item', () => {
  it('the claim writes the member, and the webhook reads it back', async () => {
    expect(await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false)).toBe(VISIT);
    expect(await refWatchOf(routeKey())).toEqual({ room: VISIT, classification: 'shared', member: CUSTOMER });
    expect(await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false)).toBe(VISIT);
  });

  it('DENY: the room\'s own claim naming another member is refused, and the key stays with the member it named', async () => {
    await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false);
    expect(await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: TECH }, async () => false)).toBeNull();
    expect((await refWatchOf(routeKey())).member).toBe(CUSTOMER);
  });

  it('DENY: another live room\'s claim is refused; a released room\'s key is taken over with the new member', async () => {
    await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false);
    expect(await claimRefWatch(routeKey(), { room: OTHER, classification: 'shared', member: TECH }, async () => false)).toBe(VISIT);
    expect(await claimRefWatch(routeKey(), { room: OTHER, classification: 'shared', member: TECH }, async () => true)).toBe(OTHER);
    expect(await refWatchOf(routeKey())).toEqual({ room: OTHER, classification: 'shared', member: TECH });
  });

  it('a key that names no member reads with none, as before', async () => {
    await claimRefWatch('watch#ref#shared#incident#P1', { room: VISIT, classification: 'shared' }, async () => false);
    expect(await refWatchOf('watch#ref#shared#incident#P1')).toEqual({ room: VISIT, classification: 'shared' });
  });
});

describe('3. release one key', () => {
  it('deletes the item while it names this room, and takes the key off the room\'s list alone', async () => {
    const id = smsRouteId('+15550100001', numberHash(SALT, '+15550109999'))!;
    await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false);
    table.set(VISIT, { channelArn: VISIT, watchedRefs: [smsRouteRef(id), 'incident#P1'] });
    expect(await releaseRefWatch(routeKey(), VISIT, smsRouteRef(id))).toBe(true);
    expect(await refWatchOf(routeKey())).toBeNull();
    expect(table.get(VISIT)!.watchedRefs).toEqual(['incident#P1']);
  });

  it('DENY: a release by a room that no longer holds the key takes nothing from the room that does', async () => {
    const id = smsRouteId('+15550100001', numberHash(SALT, '+15550109999'))!;
    await claimRefWatch(routeKey(), { room: OTHER, classification: 'shared', member: TECH }, async () => false);
    table.set(VISIT, { channelArn: VISIT, watchedRefs: [smsRouteRef(id)] });
    expect(await releaseRefWatch(routeKey(), VISIT, smsRouteRef(id))).toBe(true);
    expect(await refWatchOf(routeKey())).toEqual({ room: OTHER, classification: 'shared', member: TECH });
    expect(table.get(VISIT)!.watchedRefs).toEqual([]);
  });

  it('a store that cannot be written answers false, so the release is asked again', async () => {
    await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false);
    down = true;
    expect(await releaseRefWatch(routeKey(), VISIT, 'sms-route#x')).toBe(false);
  });
});

describe('4. a leaver\'s route frees at once', () => {
  it('the leave takes the key off the room\'s list writing only the list and its time, and another live room claims it at once', async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { ROOM_LIST_ATTRIBUTES } = require('../../lib/stacks/conversations-stack');
    const id = smsRouteId('+15550100001', numberHash(SALT, '+15550109999'))!;
    await claimRefWatch(routeKey(), { room: VISIT, classification: 'shared', member: CUSTOMER }, async () => false);
    table.set(VISIT, { channelArn: VISIT, watchedRefs: [smsRouteRef(id), 'incident#P1'], conversationType: 'service-visit' });
    send.mockClear();
    expect(await releaseRefWatch(routeKey(), VISIT, smsRouteRef(id))).toBe(true);
    const listWrites = send.mock.calls.map((c) => c[0]).filter((c: any) => c.constructor.name === 'UpdateCommand' && c.input.Key.channelArn === VISIT);
    expect(listWrites).toHaveLength(1);
    // The write names only what the grant allows, conditioned on the list it read, and returns nothing.
    for (const name of Object.values(listWrites[0].input.ExpressionAttributeNames)) expect(ROOM_LIST_ATTRIBUTES).toContain(name);
    expect(listWrites[0].input.ConditionExpression).toBe('#w = :before');
    expect(listWrites[0].input.ReturnValues).toBeUndefined();
    expect(table.get(VISIT)).toMatchObject({ watchedRefs: ['incident#P1'], conversationType: 'service-visit' });
    // The visit is still live (`released` answers false), and the key is free for another room now.
    expect(await claimRefWatch(routeKey(), { room: OTHER, classification: 'shared', member: CUSTOMER }, async () => false)).toBe(OTHER);
  });
});
