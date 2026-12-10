/**
 * A TECHNICIAN'S POSITION MOVES THE VISIT THROUGH ITS STAGES (demo/field-service/PLAN.md Phase 6; `demo/field-service/visit-location.ts`).
 *
 * What it proves:
 *  - tracking starts only with the technician's location consent, and sends `visit.travel_started` once;
 *  - `visit.eta` is sent only when the ETA moved by at least the threshold, and carries the minutes alone;
 *  - `visit.arrived` needs two accepted samples inside the 300 m geofence, and `visit.departed` two outside the exit radius,
 *    so a position at the edge sends neither (hysteresis);
 *  - inaccurate, out-of-order and impossible samples are dropped, and samples before travel start or after departure are ignored;
 *  - the state the mapping keeps holds no coordinate, and the event's detail holds no position;
 *  - DENY: an undeclared publisher's position event opens nothing: the service bus denies every principal but its declared
 *    publishers and every source but `ae.service`, and no stage event opens a conversation (only `visit.assigned` does).
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import {
  EXIT_RADIUS_M, GEOFENCE_RADIUS_M, IDLE, positionStep, startTracking, visitStageDetail,
  type PositionSample, type TrackState,
} from '../../../demo/field-service/visit-location';
import { CONVERSATION_TYPES, manualStageDetailType } from '../../lib/config/conversation-types';
import { FIELD_SERVICE_CONVERSATION_TYPES, SERVICE_VISIT_ASSIGNED, SERVICE_VISIT_STAGES } from '../../../demo/field-service/deployment-config';
import { createOwnEventBus } from '../../lib/stacks/agent-classification-common';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';

// THE DEMO'S DECLARED TYPES, beside the core types, for every test in this file.
useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const SITE = { lat: 30.4, lon: -97.7 };
/** A point `m` meters due north of the site. */
const north = (m: number) => ({ lat: SITE.lat + m / 111_195, lon: SITE.lon });
let clock = 0;
const at = (m: number, accuracyM = 10, dt = 60_000): PositionSample => ({ at: (clock += dt), ...north(m), accuracyM });

function drive(state: TrackState, samples: Array<{ s: PositionSample; eta?: number }>) {
  const events: unknown[] = [];
  for (const { s, eta } of samples) {
    const out = positionStep(state, s, SITE, { etaMinutes: eta });
    state = out.state;
    events.push(...out.events);
  }
  return { state, events };
}

beforeEach(() => { clock = 0; });

describe('tracking starts with consent', () => {
  it('sends visit.travel_started once, and only with the technician\'s location consent', () => {
    expect(startTracking(IDLE, false)).toEqual({ state: IDLE, events: [] });
    const started = startTracking(IDLE, true);
    expect(started.events).toEqual([{ stage: 'visit.travel_started' }]);
    expect(startTracking(started.state, true).events).toEqual([]);
  });

  it('ignores every sample before travel starts and after departure', () => {
    expect(positionStep(IDLE, at(0), SITE).events).toEqual([]);
    expect(positionStep({ phase: 'departed', streak: 0 }, at(0), SITE).events).toEqual([]);
  });
});

describe('the ETA', () => {
  it('is sent only when it moved by at least the threshold, carrying the minutes', () => {
    const { events } = drive(startTracking(IDLE, true).state, [
      { s: at(9_000), eta: 20 }, { s: at(8_000), eta: 18 }, { s: at(6_000), eta: 15 }, { s: at(4_000), eta: 12 }, { s: at(3_000), eta: 9.6 },
    ]);
    expect(events).toEqual([{ stage: 'visit.eta', etaMinutes: 20 }, { stage: 'visit.eta', etaMinutes: 15 }, { stage: 'visit.eta', etaMinutes: 10 }]);
  });

  it('honors a declared threshold', () => {
    let s = startTracking(IDLE, true).state;
    s = positionStep(s, at(9_000), SITE, { etaMinutes: 20, etaThresholdMinutes: 1 }).state;
    expect(positionStep(s, at(8_500), SITE, { etaMinutes: 19, etaThresholdMinutes: 1 }).events).toEqual([{ stage: 'visit.eta', etaMinutes: 19 }]);
  });
});

describe('arrival and departure, with hysteresis', () => {
  it('arrives after two samples inside the geofence, and departs after two outside the exit radius', () => {
    const { state, events } = drive(startTracking(IDLE, true).state, [
      { s: at(1_000) }, { s: at(GEOFENCE_RADIUS_M - 50) }, { s: at(100) },
      { s: at(EXIT_RADIUS_M + 100) }, { s: at(EXIT_RADIUS_M + 400) },
    ]);
    expect(events).toEqual([{ stage: 'visit.arrived' }, { stage: 'visit.departed' }]);
    expect(state.phase).toBe('departed');
  });

  it('a position at the edge flaps nothing: one sample in, one out, and between the radii, sends neither', () => {
    const { state, events } = drive(startTracking(IDLE, true).state, [
      { s: at(GEOFENCE_RADIUS_M - 20) }, { s: at(GEOFENCE_RADIUS_M + 20) }, { s: at(GEOFENCE_RADIUS_M - 20) }, { s: at(GEOFENCE_RADIUS_M + 20) },
    ]);
    expect(events).toEqual([]);
    expect(state.phase).toBe('traveling');
    const onSite = drive(state, [{ s: at(100) }, { s: at(100) }]).state;
    const edge = drive(onSite, [{ s: at(GEOFENCE_RADIUS_M + 50) }, { s: at(EXIT_RADIUS_M - 10) }, { s: at(EXIT_RADIUS_M + 50) }, { s: at(200) }]);
    expect(edge.events).toEqual([]);
    expect(edge.state.phase).toBe('on-site');
  });
});

describe('position filtering', () => {
  it('drops an inaccurate sample, an out-of-order one, and one no vehicle could make', () => {
    let s = drive(startTracking(IDLE, true).state, [{ s: at(5_000) }]).state;
    expect(positionStep(s, at(100, 500), SITE).state).toBe(s);
    expect(positionStep(s, { ...north(100), at: s.lastAt! - 1, accuracyM: 5 }, SITE).state).toBe(s);
    // 4.9 km in ten seconds.
    expect(positionStep(s, { ...north(100), at: s.lastAt! + 10_000, accuracyM: 5 }, SITE).state).toBe(s);
    s = positionStep(s, at(4_000), SITE).state;
    expect(s.lastDistanceM).toBeGreaterThan(3_900);
  });
});

describe('no track is kept, and no position rides an event', () => {
  it('the state holds the phase, the ETA sent, a streak, and the last time and distance alone', () => {
    const { state } = drive(startTracking(IDLE, true).state, [{ s: at(5_000), eta: 12 }, { s: at(4_000) }]);
    expect(Object.keys(state).sort()).toEqual(['etaSent', 'lastAt', 'lastDistanceM', 'phase', 'streak']);
    expect(JSON.stringify(state)).not.toMatch(/lat|lon/);
  });

  it('an event\'s detail is the instance, the visit\'s id and the ETA\'s minutes', () => {
    expect(visitStageDetail('i-1', 'v-42', { stage: 'visit.eta', etaMinutes: 12 })).toEqual({ instance: 'i-1', visitId: 'v-42', etaMinutes: 12 });
    expect(visitStageDetail('i-1', 'v-42', { stage: 'visit.arrived' })).toEqual({ instance: 'i-1', visitId: 'v-42' });
    expect(() => visitStageDetail('i-1', 'v 42', { stage: 'visit.arrived' })).toThrow('by an id');
  });

  it('every stage the mapping and the manual buttons send is one the Phase 1 contract declares', () => {
    const manual = FIELD_SERVICE_CONVERSATION_TYPES['service-visit'].manualStages!;
    for (const stage of ['visit.travel_started', 'visit.eta', 'visit.arrived', 'visit.departed', ...Object.values(manual.stages).map(manualStageDetailType)]) {
      expect(SERVICE_VISIT_STAGES).toContain(stage);
    }
    expect(manual.stages).toEqual({ arrived: { detailType: 'visit.arrived', label: 'Arrived' }, leaving: { detailType: 'visit.departed', label: 'Leaving' } });
  });
});

describe('DENY: an undeclared publisher\'s position event opens nothing', () => {
  const DECLARED = 'arn:aws:iam::123456789012:role/visit-location-bridge';
  const policy = () => {
    const stack = new cdk.Stack(new cdk.App(), 'S', { env: { account: '123456789012', region: 'us-east-1' } });
    createOwnEventBus(stack, 'service', [DECLARED]);
    const rows = Template.fromStack(stack).findResources('AWS::Events::EventBusPolicy');
    return Object.values(rows).map((r) => (r as { Properties: { Statement: Record<string, any> } }).Properties.Statement);
  };

  it('the bus denies a put by any principal but its declared publishers, and of any source but ae.service', () => {
    const st = Object.fromEntries(policy().map((s) => [String(s.Sid).replace(/^cdk-/, ''), s]));
    expect(st.DeclaredPublishersPutItsSources).toMatchObject({ Effect: 'Allow', Condition: { StringEquals: { 'events:source': ['ae.service'] }, ArnEquals: { 'aws:PrincipalArn': [DECLARED] } } });
    expect(st.NoOtherPrincipalPuts).toMatchObject({ Effect: 'Deny', Principal: { AWS: '*' }, Condition: { ArnNotEquals: { 'aws:PrincipalArn': [DECLARED] } } });
    // A TRACKER'S OWN EVENT (`aws.geo`) PUT ON THE BUS IS REFUSED: only ae.service is admitted, so it must be mapped first.
    expect(st.NoOtherSource).toMatchObject({ Effect: 'Deny', Principal: { AWS: '*' }, Condition: { StringNotEquals: { 'events:source': ['ae.service'] } } });
  });

  it('a stage event opens no conversation: only visit.assigned opens the visit', () => {
    const openers = Object.values(CONVERSATION_TYPES).flatMap((t) => (t as { openedBy?: Array<{ detailType: string; source: string }> }).openedBy ?? [])
      .filter((o) => o.source === 'ae.service');
    expect(openers.length).toBeGreaterThan(0);
    for (const o of openers) expect(o.detailType).toBe(SERVICE_VISIT_ASSIGNED);
  });
});
