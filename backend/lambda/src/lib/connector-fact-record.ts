/**
 * WHETHER THE CONNECTOR RECEIVER'S OWN RECORD SAYS WHAT A FACT SAYS (ADR-069 decision 2; DESIGN-EVENT-TARGETS 11.2 and 11.3).
 *
 * Any principal the default bus admits can put an event on it, so a connector fact is acted on only where the receiver's
 * replay record, which no other principal writes, says the same: the event was published, at this classification, of the same
 * vendor and type, for the same external record. Only then are the people it admitted (each with the role the vendor named them
 * in) and the conversation it named read, and they are read from the record, never from the fact. A record that cannot be read,
 * or one written before the receiver recorded the type and the record id, confirms nothing.
 */
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, GetCommand } from '@aws-sdk/lib-dynamodb';
import { VENDOR_RECORD_LINKS, appValuesOf, cloudWatchAlarmArnOf, recordNumberOf, recordTitleText } from './connectors/vendors.js';
import { ALARM_LINKED_BY, ALARM_UNLINKED_REASONS, type AlarmLinkedBy, type AlarmUnlinkedReason } from './connectors/alarm-link.js';
import { VENDORS, type VendorDefinition } from '../../../lib/config/connectors';

export interface FactRecordDeps {
  /** The receiver's replay table, by name. */
  table?: () => Promise<string | undefined>;
  get?: (table: string, pk: string) => Promise<Record<string, unknown> | undefined>;
}

/** What a fact claims about itself, as its rule's input carried it: each part is compared with the receiver's record. */
export interface FactClaim {
  connectorId: string;
  eventId: string;
  /** The router's own classification: the record must say the fact was published at it. */
  classification: string;
  /** The event's detail type, `<vendor>.<event type>`. */
  detailType: string;
  /** The external record the fact is about (`ref.recordId`). */
  recordId: string;
}

/** One person the receiver admitted for the event, by AppInstanceUser id, with the role the vendor named them in. */
export interface AdmittedPerson { person: string; role: string }

/** What the receiver's record says, once it confirmed the claim. Everything a consumer takes from a fact comes from here. */
export interface ConfirmedFact {
  /** Epoch seconds the receiver published the fact: the fact's time, whatever time the event on the bus carries. */
  publishedAt: number;
  recordId: string;
  admitted: AdmittedPerson[];
  /** How many people the vendor named that no `Identities` row names, by the receiver's count; 0 where the record holds none. */
  unlinked: number;
  /** The conversation the deployment's own app named for the event, where it named one. */
  conversation?: string;
  /**
   * The vendor's own link to the record, where the receiver's adapter kept one (only of the vendor's shape for that record, PagerDuty's
   * incident page), as the receiver recorded it: what an incident's status message links to (`router/status-message.ts`).
   */
  recordLink?: string;
  /** The vendor's own number for the record, an integer: what an assistant and a model call it (ADR-069 decision 13). */
  recordNumber?: number;
  /**
   * THE RECORD'S TITLE, text someone wrote in the vendor: it names the conversation opened for the record, which people read, and
   * nothing else. It is never a run's value, so no template or prompt inserts it (ADR-069 decision 13).
   */
  recordTitle?: string;
  /**
   * THE CLOUDWATCH ALARM THE RECORD WAS RAISED FROM, by its ARN (`CLOUDWATCH_ALARM_ARN`), as the receiver linked it: a declared alarm of
   * the record's service that CloudWatch confirmed in ALARM (ADR-069 decision 13). The alarm an incident opened for the record watches,
   * whose metric and its neighbours its telemetry and dashboard read. Present only with how it was linked (`alarmLink`).
   */
  recordAlarm?: string;
  /**
   * How the receiver linked `recordAlarm`, when CloudWatch confirmed it, and when the alarm entered ALARM as CloudWatch reported it (epoch
   * seconds): the link's audit, from the record alone.
   */
  alarmLink?: { by: AlarmLinkedBy; confirmedAt?: number; since?: number };
  /** Why the receiver linked no alarm, where the connector declares its services' alarms, and when it read CloudWatch where it did. */
  alarmUnlinked?: { reason: AlarmUnlinkedReason; confirmedAt?: number };
  /** The vendor's own id for the service the record was raised on, as the receiver recorded it. */
  recordService?: string;
  /**
   * WHAT THE DEPLOYMENT'S OWN APP SENT BESIDE THE EVENT, as the receiver recorded it: the only source of a confirmed fact's run values,
   * so a fact put again with other values carries none of them.
   */
  values?: Record<string, string>;
}

const ID = /^[A-Za-z0-9._:@-]{1,256}$/;
/**
 * A record link the receiver kept: https, bounded, with nothing that would close a markdown link or open markup. The one link shape a
 * fact record and a status message hold (`router/status-message.ts`).
 */
export const RECORD_LINK = /^https:\/\/[^\s<>()[\]{}"'`\\|]{1,500}$/;
const DETAIL_TYPE = /^[a-z0-9-]{1,40}\.[A-Za-z0-9_.:-]{1,128}$/;
let tableName: Promise<string | undefined> | undefined;

async function replayTable(): Promise<string | undefined> {
  // THE PARAMETER THE CONNECTORS STACK WRITES (`CONNECTOR_REPLAY_TABLE_PARAM`), under this deployment's root: derived, not passed, so
  // it costs the router's environment nothing.
  const param = `${process.env.SSM_ROOT || '/agent-echelon'}/connectors/replay-table-name`;
  tableName ??= new SSMClient({}).send(new GetParameterCommand({ Name: param })).then((r) => r.Parameter?.Value, () => { tableName = undefined; return undefined; });
  return tableName;
}

let doc: DynamoDBDocumentClient | undefined;
async function getRecord(table: string, pk: string): Promise<Record<string, unknown> | undefined> {
  doc ??= DynamoDBDocumentClient.from(new DynamoDBClient({}));
  return (await doc.send(new GetCommand({ TableName: table, Key: { pk }, ConsistentRead: true })))?.Item;
}

/** The admitted people a record lists, or undefined where the list is not one the receiver writes. */
function admittedOf(raw: unknown): AdmittedPerson[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: AdmittedPerson[] = [];
  for (const a of raw) {
    const person = a && typeof a === 'object' ? (a as Record<string, unknown>).person : undefined;
    const role = a && typeof a === 'object' ? (a as Record<string, unknown>).role : undefined;
    if (typeof person !== 'string' || !ID.test(person) || typeof role !== 'string' || !role) return undefined;
    out.push({ person, role });
  }
  return out;
}

/**
 * THE RECEIVER'S RECORD OF THIS FACT, where it confirms every part the fact claims, or undefined: published, at this
 * classification, of this vendor and event type, for this external record. Nothing else is confirmed by it.
 */
export async function connectorRecordConfirms(fact: FactClaim, deps: FactRecordDeps = {}): Promise<ConfirmedFact | undefined> {
  if (!ID.test(fact.connectorId) || !ID.test(fact.eventId) || !(typeof fact.recordId === 'string' && fact.recordId.length >= 1 && fact.recordId.length <= 256) || !DETAIL_TYPE.test(fact.detailType)) return undefined;
  const table = await (deps.table ?? replayTable)();
  if (!table) return undefined;
  const rec = await (deps.get ?? getRecord)(table, `${fact.connectorId}#${fact.eventId}`).catch(() => undefined);
  if (!rec || rec.state !== 'published' || rec.factClassification !== fact.classification) return undefined;
  if (typeof rec.factVendor !== 'string' || typeof rec.factType !== 'string' || `${rec.factVendor}.${rec.factType}` !== fact.detailType) return undefined;
  if (rec.factRecordId !== fact.recordId) return undefined;
  if (typeof rec.publishedAt !== 'number' || !Number.isFinite(rec.publishedAt)) return undefined;
  const admitted = admittedOf(rec.admittedRoles);
  if (!admitted) return undefined;
  return {
    publishedAt: rec.publishedAt, recordId: fact.recordId, admitted,
    unlinked: typeof rec.unlinkedPeople === 'number' && Number.isInteger(rec.unlinkedPeople) && rec.unlinkedPeople > 0 ? rec.unlinkedPeople : 0,
    ...(typeof rec.namedConversation === 'string' && rec.namedConversation ? { conversation: rec.namedConversation } : {}),
    // ONLY OF THE VENDOR'S OWN SHAPE FOR ITS RECORD (`VENDOR_RECORD_LINKS`), checked again here: a vendor that names none, an app's own
    // connector among them, carries no link to a status message, whatever its event published.
    ...(typeof rec.factRecordLink === 'string' && RECORD_LINK.test(rec.factRecordLink) && VENDOR_RECORD_LINKS[rec.factVendor]?.test(rec.factRecordLink) ? { recordLink: rec.factRecordLink } : {}),
    ...(recordNumberOf(rec.factRecordNumber) ? { recordNumber: recordNumberOf(rec.factRecordNumber) } : {}),
    ...(recordTitleText(rec.factRecordTitle) ? { recordTitle: recordTitleText(rec.factRecordTitle) } : {}),
    // ONLY OF AN ALARM ARN'S SHAPE AND WITH HOW IT WAS LINKED, checked again here, so a record holding anything else names no alarm.
    ...alarmLinkOf(rec),
    // THE SERVICE, only of its vendor's own id shape for one (`VendorDefinition.serviceId`).
    ...(typeof rec.factRecordService === 'string' && (VENDORS as Record<string, VendorDefinition>)[rec.factVendor]?.serviceId?.test(rec.factRecordService) ? { recordService: rec.factRecordService } : {}),
    ...(rec.factVendor === 'app' && appValuesOf(rec.factValues) ? { values: appValuesOf(rec.factValues) } : {}),
  };
}

/**
 * The alarm a record links, with how it was linked, when it was confirmed and since when it was in ALARM; or why the receiver linked none.
 * Nothing where a part is not the receiver's shape.
 */
function alarmLinkOf(rec: Record<string, unknown>): Pick<ConfirmedFact, 'recordAlarm' | 'alarmLink' | 'alarmUnlinked'> {
  const seconds = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : undefined);
  const at = seconds(rec.factAlarmConfirmedAt);
  const alarm = cloudWatchAlarmArnOf(rec.factRecordAlarm);
  const by = ALARM_LINKED_BY.find((b) => b === rec.factAlarmLinkedBy);
  if (alarm && by) {
    const since = seconds(rec.factAlarmSince);
    return { recordAlarm: alarm, alarmLink: { by, ...(at ? { confirmedAt: at } : {}), ...(since ? { since } : {}) } };
  }
  const reason = ALARM_UNLINKED_REASONS.find((r) => r === rec.factAlarmUnlinked);
  return reason ? { alarmUnlinked: { reason, ...(at ? { confirmedAt: at } : {}) } } : {};
}

/** The role a vendor names the people an incident is assigned to in (`VendorPerson.role`). */
export const FACT_ASSIGNEE_ROLE = 'assignee';

/** The people the record admitted in one role, by AppInstanceUser id, each once, in the record's order. */
export function admittedIn(fact: ConfirmedFact, role: string): string[] {
  return [...new Set(fact.admitted.filter((a) => a.role === role).map((a) => a.person))];
}

/** Whether the record admitted `person` alone, and, where a role is named, in that role. */
export function admitsAlone(fact: ConfirmedFact, person: string, role?: string): boolean {
  return fact.admitted.length === 1 && fact.admitted[0].person === person && (role === undefined || fact.admitted[0].role === role);
}
