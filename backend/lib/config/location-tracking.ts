/**
 * A DEPLOYMENT'S LOCATION TRACKING, DECLARED (`locationTracking` in deploy.config.json; the field-service demo's Phase 6).
 *
 * Declared, the deployment stands up an Amazon Location Service tracker that the people of one classification publish their own
 * device's position to, and a bridge that turns each person's positions into four stages of the subject they are assigned
 * (`location-stages.ts`), put on one of the deployment's own buses as that bus's declared publisher. Undeclared, none of it exists
 * and no credential reaches a tracker.
 *
 *   "locationTracking": {
 *     "classification": "field",
 *     "bus": "service", "source": "ae.service",
 *     "assignment": { "detailType": "visit.assigned", "subject": "visitId", "person": "assignee", "siteLat": "siteLat", "siteLon": "siteLon" },
 *     "ends": ["visit.cancelled"],
 *     "stages": { "started": "visit.travel_started", "eta": "visit.eta", "arrived": "visit.arrived", "departed": "visit.departed" },
 *     "etaThresholdMinutes": 5
 *   }
 *
 * - THE ASSIGNMENT is an event on the same bus, of the declared source and detail type, naming the subject's id, the person (an
 *   AppInstanceUser ARN or its id) and the site's coordinates by top-level detail field. It binds that person to that subject; an
 *   `ends` event for the subject, the `departed` stage, or a newer assignment, unbinds it. An end is never also a stage.
 * - EACH STAGE is put as `{ instance, <subject>: <id> }`, and `eta` adds `etaMinutes`. No coordinate rides any event.
 * - THE DEVICE IS THE PERSON: a position is accepted for the device id that equals the publishing session's own person id, so a
 *   phone reports only its own holder (the vend role and the session policy each pin it; `exchange-role.ts`, `credential-exchange.ts`).
 */
import { contextJson } from './context-json';
import { TRACKED_STAGES, type TrackedStage } from '../../lambda/src/lib/location-stages';

export interface LocationTracking {
  /** The classification whose people may publish their own position. */
  classification: string;
  /** The own bus the stages are put on, by its key, and the source they carry. */
  bus: string;
  source: string;
  assignment: { detailType: string; subject: string; person: string; siteLat: string; siteLon: string };
  /** The detail types that end a subject's tracking. */
  ends: string[];
  stages: Record<TrackedStage, string>;
  etaThresholdMinutes?: number;
}

const DETAIL_TYPE = /^[A-Za-z0-9._-]{1,64}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SOURCE = /^[a-z0-9.-]{1,64}$/;

/**
 * The declaration, or undefined where none is. Refused at synth: an unknown key, a bus that is no own bus or does not carry the
 * source, a classification the deployment does not declare, a detail type or field that is not a plain name, a stage missing or
 * named twice, and a threshold outside 1 to 60 minutes.
 */
export function parseLocationTracking(
  raw: unknown,
  known: { classifications: readonly string[]; ownBuses: Readonly<Record<string, { sources: readonly string[] }>> },
): LocationTracking | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  // AS THE GUARDED DEPLOY FORWARDS IT (`json64:`), as plain JSON, or as the object itself.
  const v = contextJson(raw) as any;
  const fail = (why: string): never => { throw new Error(`locationTracking: ${why}`); };
  if (!v || typeof v !== 'object' || Array.isArray(v)) fail('is an object');
  const allowed = ['classification', 'bus', 'source', 'assignment', 'ends', 'stages', 'etaThresholdMinutes'];
  const extra = Object.keys(v).filter((k) => !allowed.includes(k));
  if (extra.length) fail(`does not take ${extra.join(', ')}`);
  if (typeof v.classification !== 'string' || !known.classifications.includes(v.classification)) {
    fail(`classification "${String(v.classification)}" is none the deployment declares (${known.classifications.join(', ')})`);
  }
  const bus = known.ownBuses[v.bus];
  if (typeof v.bus !== 'string' || !bus) fail(`bus "${String(v.bus)}" is no own bus a declared conversation type opens from`);
  if (typeof v.source !== 'string' || !SOURCE.test(v.source) || !bus.sources.includes(v.source)) fail(`source "${String(v.source)}" is not one the ${v.bus} bus carries`);
  const a = v.assignment;
  if (!a || typeof a !== 'object') fail('assignment names its detailType and the subject, person, siteLat and siteLon fields');
  if (typeof a.detailType !== 'string' || !DETAIL_TYPE.test(a.detailType)) fail('assignment.detailType is a plain detail type');
  for (const f of ['subject', 'person', 'siteLat', 'siteLon'] as const) {
    if (typeof a[f] !== 'string' || !FIELD.test(a[f])) fail(`assignment.${f} names a top-level detail field`);
  }
  if (Object.keys(a).some((k) => !['detailType', 'subject', 'person', 'siteLat', 'siteLon'].includes(k))) fail('assignment takes detailType, subject, person, siteLat and siteLon');
  const ends = v.ends ?? [];
  if (!Array.isArray(ends) || ends.some((d: unknown) => typeof d !== 'string' || !DETAIL_TYPE.test(d))) fail('ends lists plain detail types');
  const s = v.stages;
  if (!s || typeof s !== 'object' || Object.keys(s).length !== TRACKED_STAGES.length || TRACKED_STAGES.some((k) => typeof s[k] !== 'string' || !DETAIL_TYPE.test(s[k]))) {
    fail(`stages names a detail type for each of ${TRACKED_STAGES.join(', ')}`);
  }
  const named = [a.detailType, ...ends, ...TRACKED_STAGES.map((k) => s[k])];
  if (new Set(named).size !== named.length) fail('the assignment, the ends and the four stages are each a different detail type');
  const t = v.etaThresholdMinutes;
  if (t !== undefined && (!Number.isInteger(t) || t < 1 || t > 60)) fail('etaThresholdMinutes is a whole number from 1 to 60');
  return {
    classification: v.classification, bus: v.bus, source: v.source,
    assignment: { detailType: a.detailType, subject: a.subject, person: a.person, siteLat: a.siteLat, siteLon: a.siteLon },
    ends: [...ends], stages: Object.fromEntries(TRACKED_STAGES.map((k) => [k, s[k]])) as Record<TrackedStage, string>,
    ...(t !== undefined ? { etaThresholdMinutes: t } : {}),
  };
}

/** The names the tracking resources take, under the instance's prefix, so a deploy config can name the bridge as a publisher. */
export const locationTrackerName = (prefix: string): string => `${prefix}-positions`;
export const routeCalculatorName = (prefix: string): string => `${prefix}-routes`;
export const locationBindingsTableName = (prefix: string): string => `${prefix}-location-bindings`;
export const locationBridgeRoleName = (prefix: string): string => `${prefix}-location-bridge`;
