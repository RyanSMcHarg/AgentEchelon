/**
 * THE LOCATION BRIDGE (`locationTracking` in deploy.config.json, `lib/config/location-tracking.ts`): a person's device positions, as
 * the stages of the subject they are assigned, put on the deployment's own bus as its declared publisher.
 *
 * Two event shapes reach it, each by its own rule:
 *  - THE ASSIGNMENT, from the own bus (the declared source and detail type): binds the person it names to the subject and its site,
 *    replacing any earlier binding of that person. An `ends` event for the subject unbinds it.
 *  - A POSITION, from the tracker (`aws.geo`, "Location Device Position Event", this deployment's tracker alone): read for the device
 *    id, which is the person id. A device with no binding moves nothing. The first accepted position starts tracking (`started`):
 *    the phone publishes only after its holder agreed to share their position for the visit, and their session can publish only
 *    their own device id. Each later one runs `positionStep`; the ETA is the route's duration (Amazon Location route calculation),
 *    asked at most once a minute while travelling.
 *
 * STATE IS KEYED BY THE PERSON (D13), one row per bound person, written conditionally on its version so two positions arriving
 * together never both move the subject. No coordinate is stored except the site the assignment named; the device's own positions
 * are never kept (the tracker's history is Amazon Location's, under its own retention).
 *
 * A STAGE IS NEVER LOST: the write that moves the subject carries its stages as `pending`, and the marker is cleared only once the
 * bus took them (a refused entry is a failure). A delivery that finds the marker puts those stages first, so a failed publish is put
 * again by the retry of its own position or by the next one.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { CalculateRouteCommand, LocationClient } from '@aws-sdk/client-location';
import type { LocationTracking } from '../../lib/config/location-tracking';
import { personIdFromArn } from './lib/person-arn';
import { IDLE, positionStep, startTracking, type TrackState, type TrackedStageEvent } from './lib/location-stages';

/** How often, at most, a travelling person's ETA is asked of the route calculator. */
export const ETA_EVERY_MS = 60_000;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface Binding {
  pk: string;
  subject: string;
  site: { lat: number; lon: number };
  state: TrackState;
  version: number;
  etaAskedAt?: number;
  /** Stages the last write moved the subject through and the bus has not yet taken; put again by the next delivery. */
  pending?: TrackedStageEvent[];
}

export interface BridgeDeps {
  config: LocationTracking;
  instance: string;
  busName: string;
  trackerName: string;
  get(pk: string): Promise<Binding | undefined>;
  /** Writes the row only where its version is still `expected` (undefined: where none exists). False when another write won. */
  put(row: Binding, expected: number | undefined): Promise<boolean>;
  remove(pk: string): Promise<void>;
  putEvents(entries: Array<{ DetailType: string; Detail: string }>): Promise<void>;
  /** The route's duration in minutes, from the position to the site, or undefined where none was calculated. */
  routeMinutes(from: { lat: number; lon: number }, to: { lat: number; lon: number }): Promise<number | undefined>;
  now(): number;
}

const personKey = (id: string) => `person#${id}`;
const subjectKey = (id: string) => `subject#${id}`;

/** The person id an assignment names: an AppInstanceUser ARN's last segment, or the id itself. */
export function personIdOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const id = value.startsWith('arn:') ? personIdFromArn(value) : value;
  if (!id) return undefined;
  return ID.test(id) ? id : undefined;
}

const coordinate = (v: unknown, max: number): number | undefined => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= max ? n : undefined;
};

/** One event, either shape. Returns what it did, for the log and the tests. */
export async function bridge(event: any, deps: BridgeDeps): Promise<string> {
  const c = deps.config;
  const detail = event?.detail ?? {};
  if (event?.source === c.source) {
    if (detail.instance !== deps.instance) return 'another-instance';
    const subject = typeof detail[c.assignment.subject] === 'string' && ID.test(detail[c.assignment.subject]) ? detail[c.assignment.subject] : undefined;
    if (!subject) return 'no-subject';
    if (c.ends.includes(event['detail-type'])) {
      const holder = await deps.get(subjectKey(subject));
      if (holder) {
        const bound = await deps.get(personKey(holder.subject));
        if (bound && bound.subject === subject) await deps.remove(bound.pk);
        await deps.remove(holder.pk);
      }
      return 'ended';
    }
    if (event['detail-type'] !== c.assignment.detailType) return 'not-ours';
    const person = personIdOf(detail[c.assignment.person]);
    const lat = coordinate(detail[c.assignment.siteLat], 90);
    const lon = coordinate(detail[c.assignment.siteLon], 180);
    if (!person) return 'no-person';
    if (lat === undefined || lon === undefined) return 'no-site';
    // A NEWER ASSIGNMENT REPLACES: the person's earlier subject, and the subject's earlier holder, are unbound first.
    const earlier = await deps.get(personKey(person));
    if (earlier && earlier.subject !== subject) await deps.remove(subjectKey(earlier.subject));
    const holder = await deps.get(subjectKey(subject));
    if (holder && holder.subject !== person) {
      const theirs = await deps.get(personKey(holder.subject));
      if (theirs && theirs.subject === subject) await deps.remove(theirs.pk);
    }
    if (holder) await deps.remove(holder.pk);
    if (!(await deps.put({ pk: personKey(person), subject, site: { lat, lon }, state: IDLE, version: (earlier?.version ?? 0) + 1 }, earlier?.version))) return 'raced';
    // THE SUBJECT'S HOLDER, so its end unbinds whoever holds it. `subject` here names the person, by the same field.
    await deps.put({ pk: subjectKey(subject), subject: person, site: { lat, lon }, state: IDLE, version: 1 }, undefined);
    return 'bound';
  }
  if (event?.source !== 'aws.geo' || detail.TrackerName !== deps.trackerName || detail.EventType !== 'UPDATE') return 'not-ours';
  const person = personIdOf(detail.DeviceId);
  if (!person || person !== detail.DeviceId) return 'no-device';
  const found = await deps.get(personKey(person));
  if (!found) return 'unbound';
  let row = found;
  const publish = (events: TrackedStageEvent[], subject: string) => deps.putEvents(events.map((e) => ({
    DetailType: c.stages[e.stage],
    Detail: JSON.stringify({ instance: deps.instance, [c.assignment.subject]: subject, ...(e.stage === 'eta' && e.etaMinutes !== undefined ? { etaMinutes: e.etaMinutes } : {}) }),
  })));
  const unbind = async (subject: string) => {
    await deps.remove(personKey(person));
    await deps.remove(subjectKey(subject));
  };
  // STAGES A WRITE RECORDED AND THE BUS DID NOT TAKE are put first, by the next delivery: a publish that failed keeps them on the row.
  if (row.pending?.length) {
    await publish(row.pending, row.subject);
    if (row.state.phase === 'departed') { await unbind(row.subject); return row.pending.map((e) => e.stage).join(','); }
    const { pending: _published, ...rest } = row;
    const cleared: Binding = { ...rest, version: row.version + 1 };
    if (!(await deps.put(cleared, row.version))) return 'raced';
    row = cleared;
  }
  const [lon, lat] = Array.isArray(detail.Position) ? detail.Position : [];
  const at = Date.parse(detail.SampleTime);
  const sample = { at, lat: Number(lat), lon: Number(lon), accuracyM: Number(detail.Accuracy?.Horizontal ?? 0) };
  const events: TrackedStageEvent[] = [];
  let state = row.state;
  if (state.phase === 'idle') {
    const started = startTracking(state, true);
    state = started.state;
    events.push(...started.events);
  }
  let etaAskedAt = row.etaAskedAt;
  let etaMinutes: number | undefined;
  if (state.phase === 'traveling' && (etaAskedAt === undefined || deps.now() - etaAskedAt >= ETA_EVERY_MS)
    && Number.isFinite(sample.lat) && Number.isFinite(sample.lon)) {
    etaAskedAt = deps.now();
    etaMinutes = await deps.routeMinutes({ lat: sample.lat, lon: sample.lon }, row.site).catch(() => undefined);
  }
  const step = positionStep(state, sample, row.site, { etaMinutes, ...(c.etaThresholdMinutes ? { etaThresholdMinutes: c.etaThresholdMinutes } : {}) });
  events.push(...step.events);
  const done = step.state.phase === 'departed';
  const next: Binding = { ...row, state: step.state, version: row.version + 1, ...(etaAskedAt !== undefined ? { etaAskedAt } : {}), ...(events.length ? { pending: events } : {}) };
  // ONE WRITER MOVES THE SUBJECT: the stages are put only after this write won, and the write carries them as pending, so a publish
  // the bus refuses (or a throw before it) leaves them on the row for the next delivery to put.
  if (!(await deps.put(next, row.version))) return 'raced';
  if (events.length) await publish(events, row.subject);
  if (done) {
    await unbind(row.subject);
  } else if (events.length) {
    // PUBLISHED: the marker is cleared on the version this call wrote. Where a later position wrote first, the marker it found was
    // put again by that position, so a stage reaches the bus at least once and is never lost.
    const { pending: _published, ...rest } = next;
    await deps.put({ ...rest, version: next.version + 1 }, next.version);
  }
  return events.length ? events.map((e) => e.stage).join(',') : 'moved';
}

function liveDeps(): BridgeDeps {
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  const events = new EventBridgeClient({});
  const location = new LocationClient({});
  const table = process.env.LOCATION_TABLE!;
  const config = JSON.parse(process.env.LOCATION_TRACKING!) as LocationTracking;
  const busName = process.env.LOCATION_BUS!;
  return {
    config, busName, instance: process.env.ALERT_INSTANCE ?? '', trackerName: process.env.LOCATION_TRACKER!,
    get: async (pk) => (await doc.send(new GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true }))).Item as Binding | undefined,
    put: async (row, expected) => {
      try {
        await doc.send(new PutCommand({
          // A ROW NEITHER A DEPARTURE NOR AN END REMOVED EXPIRES A WEEK AFTER ITS LAST WRITE.
          TableName: table, Item: { ...row, expiresAt: Math.floor(Date.now() / 1000) + 7 * 86_400 },
          ...(expected === undefined
            ? { ConditionExpression: 'attribute_not_exists(pk)' }
            : { ConditionExpression: '#v = :v', ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': expected } }),
        }));
        return true;
      } catch (err: any) {
        if (err?.name === 'ConditionalCheckFailedException') return false;
        throw err;
      }
    },
    remove: async (pk) => { await doc.send(new DeleteCommand({ TableName: table, Key: { pk } })); },
    putEvents: async (entries) => {
      const res = await events.send(new PutEventsCommand({ Entries: entries.map((e) => ({ ...e, EventBusName: busName, Source: config.source })) }));
      if (res.FailedEntryCount) throw new Error(`[LocationBridge] ${res.FailedEntryCount} stage event(s) were refused by the bus`);
    },
    routeMinutes: async (from, to) => {
      const res = await location.send(new CalculateRouteCommand({
        CalculatorName: process.env.LOCATION_ROUTES!, DeparturePosition: [from.lon, from.lat], DestinationPosition: [to.lon, to.lat], TravelMode: 'Car',
      }));
      const seconds = res.Summary?.DurationSeconds;
      return typeof seconds === 'number' && Number.isFinite(seconds) ? seconds / 60 : undefined;
    },
    now: () => Date.now(),
  };
}

let deps: BridgeDeps | undefined;
export const handler = async (event: any): Promise<void> => {
  deps ??= liveDeps();
  const outcome = await bridge(event, deps);
  console.log('[LocationBridge]', { outcome, detailType: event?.['detail-type'] });
};
