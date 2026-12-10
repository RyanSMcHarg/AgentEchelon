/**
 * THE VENDOR ADAPTERS: what one vendor event, as EventBridge delivered it, says in the platform's terms.
 *
 * An adapter moves bytes and nothing else (§19.2, "adapters move bytes; core resolves people"). It reads a
 * vendor's event from its EventBridge envelope into a `VendorEvent`: the vendor's own event id (the replay
 * key), its type, when it happened, the record it concerns, and the people it names BY THE VENDOR'S
 * IMMUTABLE USER ID. It never reads an email address, a name or a phone number to identify anyone: who a
 * vendor user is gets decided once, in core, through `Identities` (`lib/connector-participants.ts`, K2).
 *
 * One adapter per built vendor (`VENDORS` in `lib/config/connectors.ts`), chosen by the connector's
 * declared vendor through this table. Nothing else in the runtime names a vendor. The receiver has already
 * matched the envelope's `source` to the connector's declared partner event source before an adapter runs.
 *
 * THE VENDOR EVENT ID is the vendor's own id for the event, never the envelope's `id` when the vendor
 * gives one: EventBridge keeps its `id` across its own retries, but a vendor that resends an event (the
 * Salesforce relay resuming after an outage) puts it on the bus again under a new envelope id. Only when
 * the vendor's detail carries no id does the envelope's stand in.
 */
import { CLOUDWATCH_ALARM_ARN, PAGERDUTY_SERVICE_ID, type ExternalRef } from '../../../../lib/config/connectors';
import { ZOOM_JOIN_URL } from './outbound.js';
import { MAX_EVENT_VALUES, MAX_TEXT_VALUE } from '../event-values.js';
import { VALUE_NAME } from '../typed-scalar.js';

/** The EventBridge envelope the receiver is invoked with, as far as an adapter reads it. */
export interface PartnerEvent {
  id?: string;
  source?: string;
  'detail-type'?: string;
  time?: string;
  detail?: unknown;
}

/** A person the vendor names, by its own immutable id, in the role the event gives them. */
export interface VendorPerson {
  role: string;
  /** The subject under the connector's `Identities` namespace. Never an address. */
  subject: string;
}

export interface VendorEvent {
  /** The vendor's id for this event: the replay key. */
  eventId: string;
  type: string;
  /** ISO 8601. */
  occurredAt: string;
  ref: Omit<ExternalRef, 'connectorId' | 'system'>;
  people: VendorPerson[];
  /** The app connector only (WT84): the conversation the event concerns, by its channel id. */
  conversation?: string;
  /**
   * WHAT PEOPLE CALL THE RECORD (ADR-069 decision 13), kept on the receiver's record alone and never published on the bus: the
   * vendor's own number for it, an integer, and its title, text someone wrote in the vendor. The number names the record in what
   * an assistant says and a model reads; the title names only the conversation opened for it, which people read and no prompt does.
   */
  shown?: { number?: number; title?: string };
  /**
   * THE VENDOR'S OWN ID FOR THE SERVICE THE RECORD WAS RAISED ON (PagerDuty's `incident.service.id`), of the vendor's id shape: what the
   * receiver links the record to the alarms a deployment declares for that service by (`services`, ADR-069 decision 13).
   */
  service?: string;
  /**
   * THE APP CONNECTOR ONLY: what the deployment's own app sends beside the event (a form's answers), by name, as text. Kept on the
   * receiver's record alone and never published on the bus, as `shown` is; a run reads only the names its trigger declares, each
   * checked against its declared type then (DESIGN-EVENT-TARGETS 14.2).
   */
  values?: Record<string, string>;
  /**
   * THE ALARM THE RECORD'S OWN KEY NAMES, where the key is a CloudWatch alarm ARN (`CLOUDWATCH_ALARM_ARN`): a candidate only. It links
   * the record to an alarm only where it is one of the alarms declared for the record's service and CloudWatch confirms it in ALARM.
   */
  keyAlarm?: string;
}

export { CLOUDWATCH_ALARM_ARN };

/** A value as a CloudWatch alarm's ARN (`CLOUDWATCH_ALARM_ARN`), or undefined. */
export function cloudWatchAlarmArnOf(v: unknown): string | undefined {
  return typeof v === 'string' && CLOUDWATCH_ALARM_ARN.test(v) ? v : undefined;
}

/** The longest record title kept, in characters: a conversation's name is cut shorter still. */
export const MAX_RECORD_TITLE = 120;

/**
 * A vendor's title as plain text: control characters, markup and link syntax are dropped and whitespace collapsed, cut to
 * {@link MAX_RECORD_TITLE}. Undefined where nothing readable is left.
 */
export function recordTitleText(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.normalize('NFC').replace(/[\p{C}<>[\]{}`*_|\\]/gu, ' ').replace(/\s+/g, ' ').trim();
  return s ? Array.from(s).slice(0, MAX_RECORD_TITLE).join('').trim() : undefined;
}

/** A vendor's own number for a record: a positive integer, else undefined. */
export function recordNumberOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) && v > 0 && v < 1e12 ? v : undefined;
}

/** An event the adapter cannot read: the receiver records nothing and drops it (a retry reads it no better). */
export class UnreadableEvent extends Error {
  constructor(detail: string) {
    super(detail);
    this.name = 'UnreadableEvent';
  }
}

export interface VendorAdapter {
  read(event: PartnerEvent): VendorEvent;
}

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : null);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const PAGERDUTY_ID = /^P[A-Z0-9]{5,13}$/;
/** A PagerDuty incident's own link, and nothing else. */
const PAGERDUTY_INCIDENT_URL = /^https:\/\/[a-z0-9][a-z0-9-]{0,62}\.pagerduty\.com\/incidents\/[A-Za-z0-9]{1,32}$/;
/**
 * THE VENDORS WHOSE OWN LINK TO A RECORD IS KEPT, each by the one shape that vendor forms it in: the only links a confirmed fact carries to
 * a status message (`connectorRecordConfirms`). A vendor not named here keeps none, whatever its event says.
 */
export const VENDOR_RECORD_LINKS: Readonly<Record<string, RegExp>> = { pagerduty: PAGERDUTY_INCIDENT_URL };
/**
 * THE LINKS A CLIENT SURFACE SAYS UNDER AN ASSISTANT'S LABEL, by the vendor that forms them: its record's link (`VENDOR_RECORD_LINKS`)
 * and a link it creates (Zoom's join link). A surface converts a link only of a vendor the deployment declares a connector of, or on the
 * deployment's own app origin; any other link an assistant writes is said with its full address visible.
 */
export const VENDOR_SAID_LINKS: Readonly<Record<string, readonly RegExp[]>> = { pagerduty: [PAGERDUTY_INCIDENT_URL], zoom: [ZOOM_JOIN_URL] };
/**
 * THE LINKS A CALL IS JOINED AT, by the vendor whose connector creates the call: each shape captures the call's own record id (Zoom's
 * meeting number) as its first group, so a join link is tied to the record a conversation watches. A vendor not named here has none.
 */
export const VENDOR_JOIN_LINKS: Readonly<Record<string, RegExp>> = { zoom: ZOOM_JOIN_URL };

/**
 * A CALL'S JOIN LINK, held to its vendor's shape (`VENDOR_JOIN_LINKS`): the vendor and the record id the link names, or undefined for
 * anything else. With `vendors`, only a vendor in that list counts (the vendors a deployment declares a connector of).
 */
export function vendorJoinLink(url: unknown, vendors?: readonly string[]): { vendor: string; id: string } | undefined {
  if (typeof url !== 'string' || url.length > 512) return undefined;
  for (const [vendor, shape] of Object.entries(VENDOR_JOIN_LINKS)) {
    if (vendors && !vendors.includes(vendor)) continue;
    const m = shape.exec(url);
    if (m?.[1]) return { vendor, id: m[1] };
  }
  return undefined;
}
const SALESFORCE_ID = /^[a-zA-Z0-9]{15}([a-zA-Z0-9]{3})?$/;

/** A time as ISO 8601: an ISO string, or epoch milliseconds (a Salesforce commit timestamp). */
function isoOf(v: unknown): string | null {
  if (typeof v === 'number' && Number.isFinite(v)) return new Date(v).toISOString();
  const s = str(v);
  return s && Number.isFinite(Date.parse(s)) ? s : null;
}

/**
 * PagerDuty, through its Amazon EventBridge integration: `detail-type` is `PagerDuty Webhook` and the
 * detail is one webhook message, `{ id, event, created_on, incident: { id, html_url, assignments: [{
 * assignee: { id } }], service: { id } } }`. An assignee is named by their PagerDuty user id; `summary` (a display name)
 * and any address are never read. The service is read by its id alone, and an `incident_key` of a CloudWatch alarm ARN's shape is kept
 * as a candidate for the alarm the incident was raised from.
 */
const pagerduty: VendorAdapter = {
  read(event) {
    const detail = obj(event.detail);
    const type = str(detail.event);
    const incident = obj(detail.incident);
    const recordId = str(incident.id);
    const eventId = str(detail.id) ?? str(event.id);
    const occurredAt = isoOf(detail.created_on) ?? isoOf(event.time);
    if (!eventId || !type || !occurredAt || !recordId) throw new UnreadableEvent('the event names no id, type, time or incident');
    const people: VendorPerson[] = [];
    for (const a of Array.isArray(incident.assignments) ? incident.assignments : []) {
      const id = str(obj(obj(a).assignee).id);
      if (id && PAGERDUTY_ID.test(id)) people.push({ role: 'assignee', subject: id });
    }
    // THE INCIDENT'S LINK, only as PagerDuty forms one (`https://<subdomain>.pagerduty.com/incidents/<id>`): no text the vendor
    // holds rides on the fact (ADR-069 decision 13), so nothing a person typed into PagerDuty reaches a model through it.
    const url = str(incident.html_url);
    const link = url && PAGERDUTY_INCIDENT_URL.test(url) ? url : undefined;
    // THE INCIDENT'S NUMBER AND TITLE, kept on the receiver's record alone (`shown`): the number names it to an assistant and a model,
    // the title only the conversation opened for it. Its summary, description, notes, service name and people's names are never read.
    // `incident_number` IN THE INCIDENT AS PAGERDUTY'S API REPRESENTS IT (the shape this event carries), `number` in a v3 webhook's.
    const number = recordNumberOf(incident.incident_number) ?? recordNumberOf(incident.number);
    const title = recordTitleText(incident.title);
    const shown = number || title ? { shown: { ...(number ? { number } : {}), ...(title ? { title } : {}) } } : {};
    // THE SERVICE THE INCIDENT WAS RAISED ON, by PagerDuty's id for it alone: the receiver links the incident to the alarms the deployment
    // declares for that service, confirmed with CloudWatch (`alarm-link.ts`). An id of any other shape names no service.
    const serviceId = str(obj(incident.service).id);
    const service = serviceId && PAGERDUTY_SERVICE_ID.test(serviceId) ? serviceId : undefined;
    // AN `incident_key` OF A CLOUDWATCH ALARM ARN'S SHAPE, a candidate among the service's declared alarms alone. PagerDuty's CloudWatch
    // integration keys its incidents otherwise (an incident raised from an alarm in development, 2026-12-03), so the declaration links.
    const keyAlarm = cloudWatchAlarmArnOf(incident.incident_key);
    return {
      eventId, type, occurredAt, ref: { recordId, ...(link ? { url: link } : {}) }, people, ...shown,
      ...(service ? { service } : {}), ...(keyAlarm ? { keyAlarm } : {}),
    };
  },
};

/**
 * Salesforce, through Event Relay: the source is `aws.partner/salesforce.com/<organization id>/<relay id>`,
 * the `detail-type` is the relayed event's API name, and the detail is `{ id, payload, schemaId }`, where
 * `id` is the event's UUID.
 *
 *  - A Change Data Capture event (`<Object>ChangeEvent`): the record is
 *    `payload.ChangeEventHeader.recordIds[0]`, the time its `commitTimestamp`, and the owner `payload.OwnerId`,
 *    which a create carries and an update carries only when the owner changed.
 *  - A Platform Event (`<Name>__e`): the fields are the org's own, so the connector reads the two it
 *    defines for them, `RecordId__c` and `OwnerId__c`, and the time from `CreatedDate`.
 *
 * The owner is named by org and user id together (`<organizationId>:<userId>`), the subject a
 * Salesforce-signed sign-in carries (V8); the org is the one the partner event source names, never a field
 * of the payload. A `commitUser` (who made the change) names nobody.
 */
const salesforce: VendorAdapter = {
  read(event) {
    const type = str(event['detail-type']);
    const detail = obj(event.detail);
    const payload = obj(detail.payload);
    const header = obj(payload.ChangeEventHeader);
    const isChange = !!type && /ChangeEvent$/.test(type);
    const recordIds = Array.isArray(header.recordIds) ? header.recordIds : [];
    const recordId = isChange ? str(recordIds[0]) : str(payload.RecordId__c);
    const ownerId = isChange ? str(payload.OwnerId) : str(payload.OwnerId__c);
    const eventId = str(detail.id) ?? str(payload.EventUuid) ?? str(event.id);
    const occurredAt = (isChange ? isoOf(header.commitTimestamp) : isoOf(payload.CreatedDate)) ?? isoOf(event.time);
    if (!eventId || !type || !occurredAt || !recordId) throw new UnreadableEvent('the event names no id, type, time or record');
    const org = String(event.source ?? '').split('/')[2] ?? '';
    const people: VendorPerson[] = [];
    if (SALESFORCE_ID.test(org) && ownerId && SALESFORCE_ID.test(ownerId)) people.push({ role: 'owner', subject: `${org}:${ownerId}` });
    return { eventId, type, occurredAt, ref: { recordId }, people };
  },
};

/**
 * THE DEPLOYMENT'S OWN APP (WT84), over its own bus: `detail-type` is the event's name, and the detail is the declared schema
 * `{ eventId, occurredAt, ref: { recordId, url? }, people: [{ role, subject }], conversation? }`. A person is named by the app's
 * immutable user id; `conversation` is a channel id, read as one and nothing else.
 */
const APP_SUBJECT = /^[A-Za-z0-9][A-Za-z0-9._:@-]{0,127}$/;
const APP_ROLE = /^[a-z][a-z0-9-]{0,31}$/;
const CHANNEL_ID = /^[A-Za-z0-9_-]{1,64}$/;
/**
 * THE VALUES AN APP'S EVENT CARRIES, or undefined: at most eight, each named as a run value is, each a string of at most 2,000
 * characters. Anything else is left out; nothing here decides a value's type, which its trigger declares.
 */
export function appValuesOf(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [name, v] of Object.entries(raw as Record<string, unknown>)) {
    if (Object.keys(out).length >= MAX_EVENT_VALUES) break;
    if (VALUE_NAME.test(name) && typeof v === 'string' && v.length <= MAX_TEXT_VALUE) out[name] = v;
  }
  return Object.keys(out).length ? out : undefined;
}

const app: VendorAdapter = {
  read(event) {
    const detail = obj(event.detail);
    const type = str(event['detail-type']);
    const eventId = str(detail.eventId) ?? str(event.id);
    const occurredAt = isoOf(detail.occurredAt) ?? isoOf(event.time);
    const ref = obj(detail.ref);
    const recordId = str(ref.recordId);
    if (!eventId || !type || !occurredAt || !recordId || recordId.length > 256) throw new UnreadableEvent('the event names no id, type, time or record');
    const people: VendorPerson[] = [];
    for (const p of Array.isArray(detail.people) ? detail.people.slice(0, 20) : []) {
      const role = str(obj(p).role);
      const subject = str(obj(p).subject);
      if (role && subject && APP_ROLE.test(role) && APP_SUBJECT.test(subject)) people.push({ role, subject });
    }
    const conversation = str(detail.conversation);
    if (conversation !== null && !CHANNEL_ID.test(conversation)) throw new UnreadableEvent('the event names a conversation that is not a channel id');
    const url = str(ref.url);
    const values = appValuesOf(detail.values);
    return { eventId, type, occurredAt, ref: { recordId, ...(url && /^https:\/\//.test(url) ? { url } : {}) }, people, ...(conversation ? { conversation } : {}), ...(values ? { values } : {}) };
  },
};

/**
 * AMAZON CONNECT'S CONTACT EVENTS (DESIGN-AMAZON-CONNECT), from `aws.connect` on the account's default bus: the detail is
 * `{ contactId, eventType, instanceArn, channel, agentInfo?: { agentArn } }`. The record is the contact, by its id. A contact
 * connected to an agent names the agent by their Connect user id, the last segment of an agent ARN of the event's own
 * instance; the agent's name, address and phone are never read. A contact's events have no id of their own, so the replay key
 * is the contact, the event type and the envelope's id.
 */
const CONNECT_ID = /^[0-9a-f-]{36}$/;
const CONNECT_AGENT_ARN = /^arn:aws[a-z-]*:connect:[a-z0-9-]*:\d{12}:instance\/([0-9a-f-]{36})\/agent\/([0-9a-f-]{36})$/;
const amazonConnect: VendorAdapter = {
  read(event) {
    const detail = obj(event.detail);
    const contactId = str(detail.contactId);
    const type = str(detail.eventType);
    const occurredAt = isoOf(event.time);
    if (!contactId || !CONNECT_ID.test(contactId) || !type || !occurredAt || !str(event.id)) throw new UnreadableEvent('the event names no contact, type, time or id');
    const instanceId = String(str(detail.instanceArn) ?? '').split('/').pop() ?? '';
    const people: VendorPerson[] = [];
    const agent = CONNECT_AGENT_ARN.exec(str(obj(detail.agentInfo).agentArn) ?? '');
    // AN AGENT OF ANOTHER INSTANCE is nobody here: the agent ARN names the instance it belongs to.
    if (type === 'CONNECTED_TO_AGENT' && agent && agent[1] === instanceId) people.push({ role: 'agent', subject: agent[2] });
    return { eventId: `${contactId}:${type}:${str(event.id)}`, type, occurredAt, ref: { recordId: contactId }, people };
  },
};

export const ADAPTERS: Readonly<Record<'pagerduty' | 'salesforce' | 'app' | 'amazon-connect', VendorAdapter>> = { pagerduty, salesforce, app, 'amazon-connect': amazonConnect };
