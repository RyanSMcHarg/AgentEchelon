/**
 * A TRACKED PERSON'S POSITION, AS A SUBJECT'S STAGES (`locationTracking` in deploy.config.json; the field-service demo's Phase 6).
 *
 * A device's position updates, published to the deployment's Amazon Location Service tracker, become four stages a deployment maps
 * to its own detail types on its own bus (`location-tracking.ts` in lib/config):
 *
 *  - `started` once, when tracking starts;
 *  - `eta` only when the ETA moved by at least the threshold since the last one sent (`etaMinutes`, the one figure an event carries);
 *  - `arrived` when the position is inside the site's geofence for `SAMPLES_TO_CROSS` accepted samples in a row;
 *  - `departed` when, after arriving, it is outside the exit radius (the geofence plus a hysteresis band) for as many, and
 *    tracking ends there.
 *
 * POSITION FILTERING: a sample less accurate than `MAX_ACCURACY_M`, older than the last one accepted, or implying a speed no
 * vehicle makes is dropped. TRACKING RUNS ONLY FROM START TO DEPARTURE: a sample before or after is ignored.
 *
 * THE RAW TRACK IS NEVER KEPT: the state carries the phase, the last ETA sent, a streak count and the last accepted sample's time and
 * distance to the site, never a coordinate.
 *
 * Pure, so every rule is a unit test. Generic: the site, the threshold and the samples come from the caller.
 */
/** The geofence's radius around the site, in meters, that an arrival is read inside. */
export const GEOFENCE_RADIUS_M = 300;
/** The radius a departure is read outside of: the geofence plus a hysteresis band, so a position at the edge does not flap. */
export const EXIT_RADIUS_M = 400;
/** How many accepted samples in a row must agree before an arrival or a departure is read. */
export const SAMPLES_TO_CROSS = 2;
/** A sample whose reported accuracy is worse than this, in meters, is dropped. */
export const MAX_ACCURACY_M = 100;
/** A sample implying a change in distance to the site faster than this, in meters per second, is dropped. */
export const MAX_SPEED_MPS = 60;
/** The ETA change, in minutes, below which no new `eta` is sent. */
export const DEFAULT_ETA_THRESHOLD_MINUTES = 5;

/** The stages a position moves a tracked subject through, which a deployment maps to its own detail types. */
export const TRACKED_STAGES = ['started', 'eta', 'arrived', 'departed'] as const;
export type TrackedStage = (typeof TRACKED_STAGES)[number];

/** A stage event as the mapping emits it: the stage, and for `eta` the minutes. */
export interface TrackedStageEvent {
  stage: TrackedStage;
  etaMinutes?: number;
}

/** Where tracking is: not started, travelling to the site, on site, or ended at departure. */
export type TrackPhase = 'idle' | 'traveling' | 'on-site' | 'departed';

/** What the mapping keeps between samples: no coordinate is ever among it. */
export interface TrackState {
  phase: TrackPhase;
  /** The ETA last sent, in minutes. */
  etaSent?: number;
  /** Accepted samples in a row on the far side of the boundary the phase watches. */
  streak: number;
  /** The last accepted sample's time (ms) and distance to the site (m), for the filter. */
  lastAt?: number;
  lastDistanceM?: number;
}

/** One position update, as a tracker reports it. */
export interface PositionSample {
  at: number;
  lat: number;
  lon: number;
  accuracyM: number;
}

export const IDLE: TrackState = { phase: 'idle', streak: 0 };

/** The great-circle distance between two points, in meters. */
export function distanceM(a: { lat: number; lon: number }, b: { lat: number; lon: number }): number {
  const r = 6_371_000;
  const rad = (d: number) => (d * Math.PI) / 180;
  const dLat = rad(b.lat - a.lat);
  const dLon = rad(b.lon - a.lon);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * TRACKING STARTS: `started`, only where the technician's location consent is recorded and tracking has not
 * started. Without consent nothing is tracked and nothing is sent: the manual Arrived and Leaving buttons send the stages.
 */
export function startTracking(state: TrackState, consented: boolean): { state: TrackState; events: TrackedStageEvent[] } {
  if (!consented || state.phase !== 'idle') return { state, events: [] };
  return { state: { phase: 'traveling', streak: 0 }, events: [{ stage: 'started' }] };
}

/**
 * ONE POSITION UPDATE: the events it moves the visit by, and the state to keep. `etaMinutes` is the route's duration the caller
 * computed for this sample (Amazon Location's route calculation), or undefined where it has none.
 */
export function positionStep(
  state: TrackState,
  sample: PositionSample,
  site: { lat: number; lon: number },
  opts: { etaMinutes?: number; etaThresholdMinutes?: number } = {},
): { state: TrackState; events: TrackedStageEvent[] } {
  if (state.phase !== 'traveling' && state.phase !== 'on-site') return { state, events: [] };
  if (!Number.isFinite(sample.at) || !Number.isFinite(sample.lat) || !Number.isFinite(sample.lon)) return { state, events: [] };
  if (!(sample.accuracyM >= 0) || sample.accuracyM > MAX_ACCURACY_M) return { state, events: [] };
  if (state.lastAt !== undefined && sample.at <= state.lastAt) return { state, events: [] };
  const d = distanceM(sample, site);
  if (state.lastAt !== undefined && state.lastDistanceM !== undefined) {
    const speed = Math.abs(d - state.lastDistanceM) / ((sample.at - state.lastAt) / 1000);
    if (speed > MAX_SPEED_MPS) return { state, events: [] };
  }
  const seen = { lastAt: sample.at, lastDistanceM: d };
  if (state.phase === 'traveling') {
    const streak = d <= GEOFENCE_RADIUS_M ? state.streak + 1 : 0;
    if (streak >= SAMPLES_TO_CROSS) return { state: { phase: 'on-site', streak: 0, etaSent: state.etaSent, ...seen }, events: [{ stage: 'arrived' }] };
    const eta = opts.etaMinutes;
    const threshold = opts.etaThresholdMinutes ?? DEFAULT_ETA_THRESHOLD_MINUTES;
    if (streak === 0 && eta !== undefined && Number.isFinite(eta) && eta >= 0) {
      const minutes = Math.round(eta);
      if (state.etaSent === undefined || Math.abs(minutes - state.etaSent) >= threshold) {
        return { state: { ...state, streak, etaSent: minutes, ...seen }, events: [{ stage: 'eta', etaMinutes: minutes }] };
      }
    }
    return { state: { ...state, streak, ...seen }, events: [] };
  }
  const streak = d > EXIT_RADIUS_M ? state.streak + 1 : 0;
  if (streak >= SAMPLES_TO_CROSS) return { state: { phase: 'departed', streak: 0 }, events: [{ stage: 'departed' }] };
  return { state: { ...state, streak, ...seen }, events: [] };
}
