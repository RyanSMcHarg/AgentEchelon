/**
 * A PHONE REPORTS ONLY ITS OWN POSITION, AND MOVES THE VISIT ITS HOLDER IS ASSIGNED (`locationTracking`; demo/field-service PLAN
 * Phase 6).
 *
 * What it proves:
 *  - the declaration is refused at synth where it names an undeclared classification, a bus that is not an own bus or does not
 *    carry its source, a missing or repeated stage, an unknown key, or a threshold out of range; the demo's own declaration parses;
 *  - the vend role of the declared classification may publish to the tracker for the device id equal to its session's own person
 *    tag alone, and that statement is inside its permissions boundary; every other classification's role holds no `geo:` action;
 *  - the bridge binds the person an assignment names to its visit and site, and their positions put `started`, an `eta` with its
 *    minutes, `arrived` and `departed` as the visit's detail types, each `{ instance, visitId }` and no coordinate; departure and
 *    the visit's end unbind them;
 *  - DENY: a device with no binding, another tracker, another instance, an assignee named by address, and a write another position
 *    won move nothing;
 *  - the stack stands up the tracker (with EventBridge on), the route calculator, one rule on this tracker's positions and one on
 *    the bus's assignment and end, and the bridge on the Messaging stack's role, which the bus names as a publisher.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { parseLocationTracking, type LocationTracking } from '../../lib/config/location-tracking';
import { bridge, personIdOf, ETA_EVERY_MS, type Binding, type BridgeDeps } from '../../lambda/src/location-bridge';
import { exchangeVendStatements } from '../../lib/constructs/exchange-role';
import { LocationTrackingStack, locationBridgeRole } from '../../lib/stacks/location-tracking-stack';
import { createOwnEventBus, ownEventBusName } from '../../lib/stacks/agent-classification-common';
import { ownEventBuses } from '../../lib/config/event-openers';
import { useDefaultDeployment, useFieldServiceTypes } from '../helpers/field-service-deployment';
import { LOCATION_TRACKING } from '../../../demo/field-service/deployment-config';

useFieldServiceTypes();
afterAll(() => { useDefaultDeployment(); });

const KNOWN = () => ({ classifications: ['basic', 'standard', 'premium', 'shared', 'field', 'support'], ownBuses: ownEventBuses() });
const CONFIG = (): LocationTracking => parseLocationTracking(LOCATION_TRACKING, KNOWN())!;
const APP = 'arn:aws:chime:us-east-1:111111111111:app-instance/i';
const TECH = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const SITE = { lat: 30.4, lon: -97.7 };

describe('the declaration', () => {
  it('the demo\'s own declaration parses, and none means none', () => {
    expect(CONFIG()).toMatchObject({ classification: 'field', bus: 'service', stages: { arrived: 'visit.arrived' } });
    expect(parseLocationTracking(undefined, KNOWN())).toBeUndefined();
    // AS THE GUARDED DEPLOY FORWARDS IT.
    const forwarded = `json64:${Buffer.from(JSON.stringify(LOCATION_TRACKING), 'utf8').toString('base64url')}`;
    expect(parseLocationTracking(forwarded, KNOWN())).toEqual(CONFIG());
  });

  it('DENY: an undeclared classification, a bus or source it cannot use, a stage missing or repeated, an unknown key, a bad threshold', () => {
    const bad = (patch: Record<string, unknown>) => () => parseLocationTracking({ ...LOCATION_TRACKING, ...patch }, KNOWN());
    expect(bad({ classification: 'admin' })).toThrow(/classification/);
    expect(bad({ bus: 'default' })).toThrow(/no own bus/);
    expect(bad({ source: 'ae.other' })).toThrow(/source/);
    expect(bad({ stages: { ...LOCATION_TRACKING.stages, eta: undefined } })).toThrow(/stages/);
    expect(bad({ stages: { ...LOCATION_TRACKING.stages, eta: 'visit.arrived' } })).toThrow(/different detail type/);
    expect(bad({ ends: ['visit.assigned'] })).toThrow(/different detail type/);
    expect(bad({ extra: true })).toThrow(/does not take extra/);
    expect(bad({ etaThresholdMinutes: 0 })).toThrow(/etaThresholdMinutes/);
    expect(bad({ assignment: { ...LOCATION_TRACKING.assignment, person: '$.detail.assignee' } })).toThrow(/assignment.person/);
  });
});

describe('the vend role publishes its own device id alone', () => {
  const TRACKER = 'arn:aws:geo:us-east-1:111111111111:tracker/AgentEchelon-positions';
  it('the declared classification\'s role may publish only for its session\'s own person tag', () => {
    const own = exchangeVendStatements(APP, 'standard' as never, undefined, TRACKER).map((s) => s.toStatementJson()).find((s) => s.Sid === 'PublishOnlyItsOwnPosition');
    expect(own).toEqual({
      Sid: 'PublishOnlyItsOwnPosition', Effect: 'Allow', Action: 'geo:BatchUpdateDevicePosition', Resource: TRACKER,
      Condition: { 'ForAllValues:StringEquals': { 'geo:DeviceIds': ['${aws:PrincipalTag/person}'] }, Null: { 'geo:DeviceIds': 'false' } },
    });
  });
  it('DENY: a role given no tracker holds no geo action', () => {
    expect(JSON.stringify(exchangeVendStatements(APP, 'premium' as never).map((s) => s.toStatementJson()))).not.toContain('geo:');
  });
});

/** The bridge against an in-memory table, a recording bus and a route that answers what the test says. */
function world(opts: { route?: number } = {}) {
  const rows = new Map<string, Binding>();
  const put: Array<{ DetailType: string; Detail: Record<string, unknown> }> = [];
  let now = Date.parse('2026-12-04T10:00:00Z');
  let raceNext = false;
  const deps: BridgeDeps = {
    config: CONFIG(), instance: 'dev', busName: 'AgentEchelon-service', trackerName: 'AgentEchelon-positions',
    get: async (pk) => rows.get(pk),
    put: async (row, expected) => {
      if (raceNext) { raceNext = false; return false; }
      const cur = rows.get(row.pk);
      if (expected === undefined ? !!cur : cur?.version !== expected) return false;
      rows.set(row.pk, row);
      return true;
    },
    remove: async (pk) => { rows.delete(pk); },
    putEvents: async (entries) => { put.push(...entries.map((e) => ({ DetailType: e.DetailType, Detail: JSON.parse(e.Detail) }))); },
    routeMinutes: async () => opts.route,
    now: () => now,
  };
  return { rows, put, deps, advance: (ms: number) => { now += ms; }, race: () => { raceNext = true; } };
}
const assigned = (visitId: string, assignee: string, site: { lat: number; lon: number } | null = SITE, instance = 'dev') => ({
  source: 'ae.service', 'detail-type': 'visit.assigned',
  detail: { instance, visitId, assignee, customer: 'c', ...(site ? { siteLat: site.lat, siteLon: site.lon } : {}) },
});
let t = Date.parse('2026-12-04T10:00:00Z');
const at = (lat: number, lon: number, device = TECH, tracker = 'AgentEchelon-positions') => {
  // FIVE MINUTES APART: a drive's pace, inside the speed filter.
  t += 300_000;
  return { source: 'aws.geo', 'detail-type': 'Location Device Position Event', detail: { EventType: 'UPDATE', TrackerName: tracker, DeviceId: device, SampleTime: new Date(t).toISOString(), Position: [lon, lat], Accuracy: { Horizontal: 10 } } };
};
// About 3 km north of the site, then the site itself, then about 1 km away.
const FAR = { lat: 30.427, lon: -97.7 };
const AWAY = { lat: 30.409, lon: -97.7 };

describe('the bridge moves the visit its holder is assigned', () => {
  it('binds the assignee, then puts started and an eta, then arrived, then departed, each as the visit\'s detail type and no coordinate', async () => {
    const w = world({ route: 12 });
    expect(await bridge(assigned('V-1', `${APP}/user/${TECH}`), w.deps)).toBe('bound');
    expect(await bridge(at(FAR.lat, FAR.lon), w.deps)).toBe('started,eta');
    w.advance(ETA_EVERY_MS);
    await bridge(at(SITE.lat, SITE.lon), w.deps);
    expect(await bridge(at(SITE.lat, SITE.lon), w.deps)).toBe('arrived');
    await bridge(at(AWAY.lat, AWAY.lon), w.deps);
    expect(await bridge(at(AWAY.lat, AWAY.lon), w.deps)).toBe('departed');
    expect(w.put.map((e) => e.DetailType)).toEqual(['visit.travel_started', 'visit.eta', 'visit.arrived', 'visit.departed']);
    expect(w.put[1].Detail).toEqual({ instance: 'dev', visitId: 'V-1', etaMinutes: 12 });
    for (const e of w.put) expect(Object.keys(e.Detail).sort()).toEqual(e.DetailType === 'visit.eta' ? ['etaMinutes', 'instance', 'visitId'] : ['instance', 'visitId']);
    // DEPARTED, UNBOUND: a later position moves nothing.
    expect(w.rows.size).toBe(0);
    expect(await bridge(at(SITE.lat, SITE.lon), w.deps)).toBe('unbound');
  });

  it('the demo\'s visit completes at the site and still departs: completion unbinds nothing, so the rating wait gets both stages', async () => {
    const w = world({ route: 12 });
    await bridge(assigned('V-1', TECH), w.deps);
    await bridge(at(FAR.lat, FAR.lon), w.deps);
    w.advance(ETA_EVERY_MS);
    await bridge(at(SITE.lat, SITE.lon), w.deps);
    expect(await bridge(at(SITE.lat, SITE.lon), w.deps)).toBe('arrived');
    // THE TECHNICIAN MARKS THE WORK COMPLETE AT THE SITE, before leaving.
    expect(await bridge({ source: 'ae.service', 'detail-type': 'visit.completed', detail: { instance: 'dev', visitId: 'V-1' } }, w.deps)).toBe('not-ours');
    await bridge(at(AWAY.lat, AWAY.lon), w.deps);
    expect(await bridge(at(AWAY.lat, AWAY.lon), w.deps)).toBe('departed');
    expect(w.put.map((e) => e.DetailType)).toContain('visit.departed');
    expect(w.rows.size).toBe(0);
  });

  it('a declared end unbinds its holder; a newer assignment replaces the earlier one', async () => {
    const w = world();
    w.deps.config = { ...w.deps.config, ends: ['visit.completed'] };
    await bridge(assigned('V-1', TECH), w.deps);
    await bridge(assigned('V-2', TECH), w.deps);
    expect(w.rows.get(`person#${TECH}`)?.subject).toBe('V-2');
    expect(w.rows.has('subject#V-1')).toBe(false);
    expect(await bridge({ source: 'ae.service', 'detail-type': 'visit.completed', detail: { instance: 'dev', visitId: 'V-2' } }, w.deps)).toBe('ended');
    expect(w.rows.size).toBe(0);
  });

  it('DENY: an unbound device, another tracker, another instance, an assignee named by address, and no site move nothing', async () => {
    const w = world();
    expect(await bridge(at(FAR.lat, FAR.lon), w.deps)).toBe('unbound');
    await bridge(assigned('V-1', TECH), w.deps);
    expect(await bridge(at(FAR.lat, FAR.lon, TECH, 'someone-elses-tracker'), w.deps)).toBe('not-ours');
    expect(await bridge(assigned('V-3', TECH, SITE, 'prod'), w.deps)).toBe('another-instance');
    expect(await bridge(assigned('V-4', 'tech@example.com'), w.deps)).toBe('no-person');
    expect(await bridge(assigned('V-5', 'okta|tech@example.com'), w.deps)).toBe('no-person');
    expect(await bridge(assigned('V-6', TECH, null), w.deps)).toBe('no-site');
    expect(w.put).toEqual([]);
    expect(personIdOf(`${APP}/user/${TECH}`)).toBe(TECH);
  });

  it('a publish the bus refuses is never lost: the stages stay pending on the row and the next delivery puts them first', async () => {
    const w = world({ route: 12 });
    await bridge(assigned('V-1', TECH), w.deps);
    const putEvents = w.deps.putEvents;
    w.deps.putEvents = async () => { throw new Error('[LocationBridge] 1 stage event(s) were refused by the bus'); };
    const first = at(FAR.lat, FAR.lon);
    await expect(bridge(first, w.deps)).rejects.toThrow(/refused by the bus/);
    expect(w.put).toEqual([]);
    expect(w.rows.get(`person#${TECH}`)?.pending?.map((e) => e.stage)).toEqual(['started', 'eta']);
    // THE RETRY OF THE SAME POSITION puts the stages the first delivery recorded, and clears the marker.
    w.deps.putEvents = putEvents;
    await bridge(first, w.deps);
    expect(w.put.map((e) => e.DetailType)).toEqual(['visit.travel_started', 'visit.eta']);
    expect(w.put[1].Detail).toEqual({ instance: 'dev', visitId: 'V-1', etaMinutes: 12 });
    expect(w.rows.get(`person#${TECH}`)?.pending).toBeUndefined();
    expect(w.rows.get(`person#${TECH}`)?.state.phase).toBe('traveling');
  });

  it('a departure the bus refused is put by the next delivery, which then unbinds', async () => {
    const w = world({ route: 12 });
    await bridge(assigned('V-1', TECH), w.deps);
    await bridge(at(FAR.lat, FAR.lon), w.deps);
    w.advance(ETA_EVERY_MS);
    await bridge(at(SITE.lat, SITE.lon), w.deps);
    await bridge(at(SITE.lat, SITE.lon), w.deps);
    await bridge(at(AWAY.lat, AWAY.lon), w.deps);
    const putEvents = w.deps.putEvents;
    w.deps.putEvents = async () => { throw new Error('refused'); };
    const leaving = at(AWAY.lat, AWAY.lon);
    await expect(bridge(leaving, w.deps)).rejects.toThrow('refused');
    expect(w.put.map((e) => e.DetailType)).not.toContain('visit.departed');
    w.deps.putEvents = putEvents;
    expect(await bridge(leaving, w.deps)).toBe('departed');
    expect(w.put.map((e) => e.DetailType)).toContain('visit.departed');
    expect(w.rows.size).toBe(0);
  });

  it('DENY: a position whose write another position won puts nothing', async () => {
    const w = world();
    await bridge(assigned('V-1', TECH), w.deps);
    w.race();
    expect(await bridge(at(FAR.lat, FAR.lon), w.deps)).toBe('raced');
    expect(w.put).toEqual([]);
  });
});

describe('the stacks', () => {
  const env = { account: '111111111111', region: 'us-east-1' };
  it('the bus names the bridge\'s role as a publisher, in the stack that creates both', () => {
    const stack = new cdk.Stack(new cdk.App(), 'Messaging', { env });
    const role = locationBridgeRole(stack);
    createOwnEventBus(stack, 'service', [role.roleArn]);
    const policies = Object.values(Template.fromStack(stack).toJSON().Resources as Record<string, any>).filter((r) => r.Type === 'AWS::Events::EventBusPolicy').map((r) => JSON.stringify(r.Properties));
    const allow = policies.find((p) => p.includes('DeclaredPublishersPutItsSources'));
    expect(allow).toContain('LocationBridgeRole');
  });

  it('stands up the tracker with EventBridge on, the route calculator, and the two rules', () => {
    const stack = new LocationTrackingStack(new cdk.App(), 'LocationTracking', { env, tracking: CONFIG() });
    const tpl = Template.fromStack(stack);
    tpl.hasResourceProperties('AWS::Location::Tracker', { EventBridgeEnabled: true, PositionFiltering: 'AccuracyBased' });
    tpl.resourceCountIs('AWS::Location::RouteCalculator', 1);
    const rules = Object.values(tpl.toJSON().Resources as Record<string, any>).filter((r) => r.Type === 'AWS::Events::Rule');
    expect(rules).toHaveLength(2);
    const positions = rules.find((r) => r.Properties.EventPattern.source[0] === 'aws.geo');
    expect(positions.Properties.EventPattern['detail-type']).toEqual(['Location Device Position Event']);
    const assignments = rules.find((r) => r.Properties.EventPattern.source[0] === 'ae.service');
    // THE DEMO DECLARES NO END: its departure unbinds, so the rule takes the assignment alone.
    expect(assignments.Properties.EventPattern['detail-type']).toEqual(['visit.assigned']);
    expect(assignments.Properties.EventBusName).toBe(ownEventBusName('service'));
  });
});

describe('a person leaves with their positions', () => {
  it('erasure deletes the tracker history for their own device id and the bridge binding that names them', async () => {
    const { positionHistoryEraser } = await import('../../lambda/src/lib/offboarding');
    const sent: Array<{ name: string; input: any }> = [];
    jest.doMock('@aws-sdk/client-location', () => ({
      LocationClient: jest.fn(() => ({ send: async (c: any) => { sent.push({ name: 'geo', input: c.input }); return { Errors: [] }; } })),
      BatchDeleteDevicePositionHistoryCommand: jest.fn((input) => ({ input })),
    }));
    const doc = { send: async (c: any) => {
      sent.push({ name: c.constructor.name, input: c.input });
      return c.constructor.name === 'GetCommand' ? { Item: { pk: `person#${TECH}`, subject: 'V-1' } } : {};
    } };
    expect(await positionHistoryEraser('AgentEchelon-positions', 'AgentEchelon-location-bindings', 'us-east-1', () => doc)(TECH)).toBe(3);
    expect(sent[0]).toEqual({ name: 'geo', input: { TrackerName: 'AgentEchelon-positions', DeviceIds: [TECH] } });
    expect(sent.filter((s) => s.name === 'DeleteCommand').map((s) => s.input.Key.pk)).toEqual([`person#${TECH}`, 'subject#V-1']);
    // THE VISIT'S ROW GOES ONLY WHILE IT STILL NAMES THEM.
    expect(sent.find((s) => s.input.Key?.pk === 'subject#V-1')!.input.ExpressionAttributeValues).toEqual({ ':p': TECH });
  });
});
