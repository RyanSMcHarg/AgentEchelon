/**
 * THE MEETING REQUESTS TABLE (DESIGN-MEETING-REQUESTS 2): one item per request (`pk = request#<id>`), and one open marker per
 * person (`pk = open#<personId>`) written in the same transaction, so a person holds one open request at a time. A marker lapses
 * once the request's time has passed (`openUntil`, also the table's TTL), and an answer removes it.
 *
 * A listed request carries `waiting`, the sparse `waiting` index's key: `'1'` while it waits, `'accepted'` once accepted, and none
 * once declined, withdrawn or cancelled. The console lists the waiting and the accepted requests from the index without a scan.
 */
import { DeleteCommand, GetCommand, QueryCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { MeetingBooking, MeetingRequest, MeetingStore } from './meeting-scheduler.js';

type Sender = { send(command: unknown): Promise<any> }; // eslint-disable-line @typescript-eslint/no-explicit-any

export const MEETING_WAITING_INDEX = 'waiting';
/** Every request a person made, by their person id: what offboarding erases and an export reads. */
export const MEETING_PERSON_INDEX = 'person';

/** The open marker's key: one per person, while their request waits. */
export const meetingOpenKey = (personId: string) => `open#${personId}`;
/** How long a request is kept after its meeting's time, in days: the window a registration is kept, and then the table's TTL removes it. */
export const MEETING_REQUEST_KEPT_DAYS = 30;
const requestKey = (id: string) => `request#${id}`;
/**
 * THE OWNER'S BOOKINGS: one item holding every accepted meeting's time ahead and a revision, rewritten with each accept in the same
 * transaction, on the condition it is still at the revision the accept read. Two accepts read together cannot both land.
 */
export const MEETING_BOOKINGS_KEY = 'bookings';
/** The listing index's key for an accepted request. */
export const MEETING_ACCEPTED_LISTING = 'accepted';
const openKey = meetingOpenKey;
const isConditionFailure = (err: unknown) => (err as { name?: string })?.name === 'TransactionCanceledException'
  || (err as { name?: string })?.name === 'ConditionalCheckFailedException';

function requestOf(item: Record<string, unknown> | undefined): MeetingRequest | null {
  if (!item || typeof item.requestId !== 'string') return null;
  const { pk: _pk, waiting: _w, expiresAt: _e, ...rest } = item;
  if (rest.untold !== true) delete rest.untold;
  return rest as unknown as MeetingRequest;
}

export function meetingStore(doc: Sender, table: string, now: () => number = () => Math.floor(Date.now() / 1000)): MeetingStore {
  /** Every request an index holds under one key, a page at a time, at most 500. */
  const query = async (index: string, key: string, value: string): Promise<MeetingRequest[]> => {
    const out: MeetingRequest[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const r = await doc.send(new QueryCommand({
        TableName: table, IndexName: index, KeyConditionExpression: '#k = :v',
        ExpressionAttributeNames: { '#k': key }, ExpressionAttributeValues: { ':v': value }, ExclusiveStartKey: start,
      }));
      for (const item of r?.Items ?? []) { const q = requestOf(item); if (q) out.push(q); }
      start = r?.LastEvaluatedKey;
    } while (start && out.length < 500);
    return out;
  };
  /**
   * THE PERSON'S OPEN MARKER IS FREED once the request it names is answered or withdrawn, and only then: a marker naming another
   * request of theirs (one still waiting while an owner moves a meeting, or a move waiting while its meeting is cancelled) is left
   * standing. It is a write of its own after the request's, because a refused condition inside a transaction would refuse the answer
   * too. One that fails for another reason is logged and lapses with its request's time (`openUntil`).
   */
  const freeMarker = async (r: MeetingRequest): Promise<void> => {
    try {
      await doc.send(new DeleteCommand({
        TableName: table, Key: { pk: openKey(r.personId) },
        ConditionExpression: 'requestId = :id', ExpressionAttributeValues: { ':id': r.requestId },
      }));
    } catch (err) {
      if (isConditionFailure(err)) return;
      console.warn(JSON.stringify({ msg: 'meeting_marker_unfreed', requestId: r.requestId, error: (err as Error)?.name }));
    }
  };
  return {
    async open(r, openUntil, opts = {}) {
      try {
        await doc.send(new TransactWriteCommand({
          TransactItems: [
            // AN OWNER'S MOVE takes no marker: the person asked for nothing, and a request of theirs still waiting stands.
            ...(opts.marker === false ? [] : [{
              Put: {
                TableName: table,
                Item: { pk: openKey(r.personId), requestId: r.requestId, openUntil, expiresAt: openUntil },
                // A MARKER THAT LAPSED (its request's time has passed) is replaced; a live one refuses the request.
                ConditionExpression: 'attribute_not_exists(pk) OR openUntil < :now',
                ExpressionAttributeValues: { ':now': now() },
              },
            }]),
            {
              Put: {
                TableName: table,
                // Kept 30 days past its time (`MEETING_REQUEST_KEPT_DAYS`), then expired: the record of what was asked and answered.
                Item: { pk: requestKey(r.requestId), ...r, waiting: '1', expiresAt: openUntil + MEETING_REQUEST_KEPT_DAYS * 86_400 },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }));
        return true;
      } catch (err) {
        if (isConditionFailure(err)) return false;
        throw err;
      }
    },
    async bookings() {
      const r = await doc.send(new GetCommand({ TableName: table, Key: { pk: MEETING_BOOKINGS_KEY }, ConsistentRead: true }));
      const item = r?.Item as { revision?: unknown; times?: unknown } | undefined;
      const times = (Array.isArray(item?.times) ? item!.times : []).filter((x): x is MeetingBooking =>
        !!x && typeof (x as MeetingBooking).requestId === 'string' && typeof (x as MeetingBooking).start === 'string' && typeof (x as MeetingBooking).end === 'string');
      return { ...(typeof item?.revision === 'string' ? { revision: item.revision } : {}), times };
    },
    async told(r) {
      await doc.send(new UpdateCommand({
        TableName: table, Key: { pk: requestKey(r.requestId) }, UpdateExpression: 'REMOVE untold',
        ConditionExpression: 'attribute_exists(pk)',
      }));
    },
    async get(requestId) {
      const r = await doc.send(new GetCommand({ TableName: table, Key: { pk: requestKey(requestId) }, ConsistentRead: true }));
      return requestOf(r?.Item);
    },
    waiting: () => query(MEETING_WAITING_INDEX, 'waiting', '1'),
    accepted: () => query(MEETING_WAITING_INDEX, 'waiting', MEETING_ACCEPTED_LISTING),
    mine: (personId) => query(MEETING_PERSON_INDEX, 'personId', personId),
    async cancel(r, status, actor, at, revision, replacedBy) {
      try {
        await doc.send(new UpdateCommand({
          TableName: table,
          Key: { pk: requestKey(r.requestId) },
          UpdateExpression: `SET #s = :s, cancelledBy = :a, cancelledAt = :at, revision = :next${replacedBy ? ', replacedBy = :by' : ''} REMOVE waiting`,
          ConditionExpression: '#s = :from AND revision = :rev',
          ExpressionAttributeNames: { '#s': 'status' },
          ExpressionAttributeValues: { ':s': status, ':a': actor, ':at': at, ':next': revision, ':from': r.status, ':rev': r.revision, ...(replacedBy ? { ':by': replacedBy } : {}) },
        }));
        // A WITHDRAWN REQUEST FREES ITS PERSON to ask again; a marker that names another request is left alone.
        await freeMarker(r);
        return true;
      } catch (err) {
        if (isConditionFailure(err)) return false;
        throw err;
      }
    },
    async answer(r, status, actor, at, revision, booked) {
      // AN ACCEPTED REQUEST STAYS LISTED, under its own key, so the console lists the meetings ahead; any other answer leaves it. EVERY
      // ANSWER IS UNTOLD until its hand-off is made (`told`).
      const update = {
        TableName: table,
        Key: { pk: requestKey(r.requestId) },
        UpdateExpression: status === 'accepted'
          ? 'SET #s = :s, answeredBy = :a, answeredAt = :at, revision = :next, untold = :untold, waiting = :listed'
          : 'SET #s = :s, answeredBy = :a, answeredAt = :at, revision = :next, untold = :untold REMOVE waiting',
        ConditionExpression: '#s = :waiting AND revision = :rev',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: {
          ':s': status, ':a': actor, ':at': at, ':next': revision, ':waiting': 'waiting', ':rev': r.revision, ':untold': true,
          ...(status === 'accepted' ? { ':listed': MEETING_ACCEPTED_LISTING } : {}),
        },
      };
      try {
        if (booked) {
          await doc.send(new TransactWriteCommand({
            TransactItems: [
              { Update: update },
              {
                Put: {
                  TableName: table,
                  Item: { pk: MEETING_BOOKINGS_KEY, revision: booked.next, times: booked.times },
                  ...(booked.revision
                    ? { ConditionExpression: 'revision = :read', ExpressionAttributeValues: { ':read': booked.revision } }
                    : { ConditionExpression: 'attribute_not_exists(pk)' }),
                },
              },
            ],
          }));
        } else {
          await doc.send(new UpdateCommand(update));
        }
        // The person may ask again once this one is answered; a marker that already names another request is left alone.
        await freeMarker(r);
        return true;
      } catch (err) {
        if (isConditionFailure(err)) return false;
        throw err;
      }
    },
  };
}
