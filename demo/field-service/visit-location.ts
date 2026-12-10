/**
 * A TECHNICIAN'S POSITION, AS THE VISIT'S STAGES (PLAN.md Phase 6; the Phase 1 contract, `SERVICE_VISIT_STAGES` in
 * `deployment-config.ts`).
 *
 * An Amazon Location Service tracker's position updates become the same `visit.*` events the scheduling system and
 * `demo:visit` put on the deployment's service bus, so the visit conversation's notices run unchanged:
 *
 *  - `visit.travel_started` once, when tracking starts, and only after the technician's location consent is recorded;
 *  - `visit.eta` only when the ETA moved by at least the threshold since the last one sent (`etaMinutes`, the one figure an
 *    event carries);
 *  - `visit.arrived` when the position is inside the site's geofence (300 m) for `SAMPLES_TO_CROSS` accepted samples in a row;
 *  - `visit.departed` when, after arriving, it is outside the exit radius (the geofence plus a hysteresis band) for as many,
 *    and tracking ends there.
 *
 * POSITION FILTERING: a sample less accurate than `MAX_ACCURACY_M`, older than the last one accepted, or implying a speed no
 * vehicle makes is dropped. TRACKING RUNS ONLY FROM TRAVEL START TO DEPARTURE: a sample before or after is ignored.
 *
 * THE RAW TRACK IS NEVER KEPT: the state carries the phase, the last ETA sent, a streak count and the last accepted sample's
 * time and distance to the site, never a coordinate. Each event carries the visit's id and, for `visit.eta`, the minutes alone.
 *
 * The mapping is the platform's (`backend/lambda/src/lib/location-stages.ts`), whose generic stages this module names as the
 * visit's (`VISIT_STAGE_OF`); the deployment's `locationTracking` entry declares the same mapping for the deployed bridge.
 */
import type { SERVICE_VISIT_STAGES } from './deployment-config.js';
import {
  startTracking as startTrackedStages, positionStep as trackedPositionStep,
  type PositionSample, type TrackState, type TrackedStage, type TrackedStageEvent,
} from '../../backend/lambda/src/lib/location-stages.js';

export {
  GEOFENCE_RADIUS_M, EXIT_RADIUS_M, SAMPLES_TO_CROSS, MAX_ACCURACY_M, MAX_SPEED_MPS, DEFAULT_ETA_THRESHOLD_MINUTES, IDLE, distanceM,
  type TrackPhase, type TrackState, type PositionSample,
} from '../../backend/lambda/src/lib/location-stages.js';

export type VisitStage = (typeof SERVICE_VISIT_STAGES)[number];

/** A stage event as the visit names it: the stage, and for `visit.eta` the minutes. */
export interface VisitStageEvent {
  stage: Exclude<VisitStage, 'visit.completed'>;
  etaMinutes?: number;
}

/** The visit's detail type for each tracked stage: the same mapping `locationTracking.stages` declares. */
export const VISIT_STAGE_OF: Readonly<Record<TrackedStage, VisitStageEvent['stage']>> = {
  started: 'visit.travel_started', eta: 'visit.eta', arrived: 'visit.arrived', departed: 'visit.departed',
};

const asVisit = (r: { state: TrackState; events: TrackedStageEvent[] }) => ({
  state: r.state,
  events: r.events.map((e): VisitStageEvent => ({ stage: VISIT_STAGE_OF[e.stage], ...(e.etaMinutes !== undefined ? { etaMinutes: e.etaMinutes } : {}) })),
});

/** TRACKING STARTS: `visit.travel_started`, only where the technician's location consent is recorded and tracking has not started. */
export function startTracking(state: TrackState, consented: boolean): { state: TrackState; events: VisitStageEvent[] } {
  return asVisit(startTrackedStages(state, consented));
}

/** ONE POSITION UPDATE, as the visit's stages (`positionStep` in the platform). */
export function positionStep(
  state: TrackState, sample: PositionSample, site: { lat: number; lon: number }, opts: { etaMinutes?: number; etaThresholdMinutes?: number } = {},
): { state: TrackState; events: VisitStageEvent[] } {
  return asVisit(trackedPositionStep(state, sample, site, opts));
}

/**
 * THE EVENT'S DETAIL ON THE SERVICE BUS: the deployment's instance, the visit's id and, for `visit.eta`, the minutes; nothing
 * else, so no position, name or number rides it. The same shape `backend/scripts/lib/service-visit-event.cjs` builds.
 */
export function visitStageDetail(instance: string, visitId: string, event: VisitStageEvent): Record<string, string | number> {
  if (!instance) throw new Error('a visit event names the instance it is for');
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(visitId)) throw new Error('a visit event names the visit by an id');
  return { instance, visitId, ...(event.stage === 'visit.eta' && event.etaMinutes !== undefined ? { etaMinutes: event.etaMinutes } : {}) };
}
