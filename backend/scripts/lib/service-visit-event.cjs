/**
 * THE PLATFORM'S SERVICE-VISIT EVENTS, as `demo-visit.mjs` and the e2e put them on the bus.
 *
 * The shipped `service-visit` conversation type declares that `visit.assigned` opens it (`openedBy` in
 * `lib/config/conversation-types.ts`): source `ae.service`, on the deployment's own service bus (`<stack prefix>-service`,
 * `ownEventBusName` in `lib/stacks/agent-classification-common.ts`), matched only when `detail.instance` names the
 * deployment. The bus's policy admits a put from the principals `eventBusPublishers.service` declares and nobody else, and
 * an `ae.service` event on the default bus opens nothing. Its fields are where the event carries the person the visit is for (the assignee, its lead), the
 * customer, the label and the visit id the conversation then watches. Every later event names the visit by that id and
 * nothing else that decides anything: no classification, no conversation type and no conversation.
 *
 * CommonJS so the operator script and the Playwright specs share one builder, and
 * `test/lib/an-event-names-its-people-by-field.test.ts` holds the source and detail types equal to the declaration's.
 */
const SERVICE_EVENT_SOURCE = 'ae.service';
const SERVICE_VISIT_ASSIGNED = 'visit.assigned';
const SERVICE_VISIT_STAGES = ['visit.travel_started', 'visit.eta', 'visit.arrived', 'visit.completed', 'visit.departed'];

/** The deployment's own service bus, by its stack prefix: the one bus `ae.service` events are put on. */
function serviceEventBusName(stackPrefix) {
  if (!stackPrefix) throw new Error('the service bus is named by the deployment\'s stack prefix');
  return `${stackPrefix}-service`;
}

/** A visit id: what the conversation watches. The same alphabet the platform accepts for a watched key. */
const VISIT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * The event that opens the visit's conversation. `assignee` and `customer` are entries the directory resolves: an email
 * address the deployment's own pool holds, `<issuer id>|<address>` for another issuer's person, or an AppInstanceUser ARN.
 */
function visitAssignedEntry({ instance, visitId, assignee, customer, label, summary, site, eventBusName }) {
  if (!instance) throw new Error('a visit event names the instance it is for');
  if (!eventBusName || eventBusName === 'default') throw new Error('a visit event is put on the deployment\'s service bus');
  if (!VISIT_ID.test(String(visitId || ''))) throw new Error('a visit event names the visit by an id');
  if (!assignee) throw new Error('a visit event names the person assigned to it');
  if (!customer) throw new Error('a visit event names the customer');
  // THE SITE, for a technician's phone (`locationTracking`): read by the location bridge alone, which binds the assignee to it.
  if (site !== undefined && !(Number.isFinite(site?.lat) && Math.abs(site.lat) <= 90 && Number.isFinite(site?.lon) && Math.abs(site.lon) <= 180)) {
    throw new Error("a visit's site is { lat, lon } in degrees");
  }
  const detail = { instance, visitId, assignee, customer, ...(label ? { label } : {}), ...(summary ? { summary } : {}), ...(site ? { siteLat: site.lat, siteLon: site.lon } : {}) };
  return { EventBusName: eventBusName, Source: SERVICE_EVENT_SOURCE, DetailType: SERVICE_VISIT_ASSIGNED, Detail: JSON.stringify(detail) };
}

/**
 * A later event about a visit, naming it by its id. `fields` carries the stage's own facts (an ETA in minutes, an
 * arrival time) for the deployment's own systems; the conversation's workflow is told the stage and the key alone.
 */
function visitStageEntry({ instance, visitId, stage, fields = {}, eventBusName }) {
  if (!instance) throw new Error('a visit event names the instance it is for');
  if (!eventBusName || eventBusName === 'default') throw new Error('a visit event is put on the deployment\'s service bus');
  if (!VISIT_ID.test(String(visitId || ''))) throw new Error('a visit event names the visit by an id');
  if (!SERVICE_VISIT_STAGES.includes(stage)) throw new Error(`a visit stage is one of ${SERVICE_VISIT_STAGES.join(', ')}`);
  return { EventBusName: eventBusName, Source: SERVICE_EVENT_SOURCE, DetailType: stage, Detail: JSON.stringify({ ...fields, instance, visitId }) };
}

module.exports = { SERVICE_EVENT_SOURCE, SERVICE_VISIT_ASSIGNED, SERVICE_VISIT_STAGES, serviceEventBusName, visitAssignedEntry, visitStageEntry };
