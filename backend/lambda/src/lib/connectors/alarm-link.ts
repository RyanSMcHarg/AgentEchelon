/**
 * THE ALARM A VENDOR RECORD WAS RAISED FROM, LINKED BY DECLARATION AND CONFIRMED WITH CLOUDWATCH (ADR-069 decision 13).
 *
 * A deployment declares, per vendor service, the CloudWatch alarms that page it (`services` on the connector, `lib/config/connectors.ts`),
 * each by its full ARN in the deployment's own account and region. The receiver links a record to an alarm here, once, before it writes
 * the record, and the link is a fact of that record:
 *
 *  - the record's service is read from the trusted event by the vendor's id for it (`VendorEvent.service`), and only a declared service
 *    has alarms to link;
 *  - CloudWatch is asked once for that service's declared alarms, by their names, metric alarms only (`DescribeAlarms`), under the
 *    receiver's one alarm read, which reaches the declared ARNs and nothing else; an answer is matched to a declared alarm by its exact ARN;
 *  - an alarm links only where CloudWatch reports it in ALARM, having entered that state no later than the record's own time (with the
 *    receiver's clock skew); where the record's key names one of them (`keyAlarm`), that one, else the one that entered ALARM last;
 *  - where nothing links, the record says why (`AlarmUnlinkedReason`), so every incident of a declared service carries either its alarm
 *    or the reason it has none.
 *
 * The link names the alarm by its ARN, the service by the vendor's id and the confirmation by the time CloudWatch was read: ids and
 * times, never the alarm's description or reason text.
 */

/** How a record's alarm was chosen: the service's declaration alone, or the record's own key among the declared alarms. */
export type AlarmLinkedBy = 'declared' | 'incident-key';

/**
 * Why a record of a connector that declares services is linked to no alarm: the event named no service of the vendor's shape, its
 * service is not declared, the record carries no time that parses (so no alarm can be placed before it, and CloudWatch is not
 * asked), none of the service's alarms was in ALARM by the record's time, or CloudWatch could not be read.
 */
export type AlarmUnlinkedReason = 'no-service' | 'service-not-declared' | 'no-time' | 'not-in-alarm' | 'unreadable';

export const ALARM_UNLINKED_REASONS: readonly AlarmUnlinkedReason[] = ['no-service', 'service-not-declared', 'no-time', 'not-in-alarm', 'unreadable'];
export const ALARM_LINKED_BY: readonly AlarmLinkedBy[] = ['declared', 'incident-key'];

/** One alarm as CloudWatch reported it: its ARN, its state, and when it entered that state (epoch milliseconds). */
export interface AlarmReading { arn: string; state: string; changedAt: number }

/** What the receiver records of the link, beside the record. */
export interface AlarmLink {
  /** The vendor's own id for the service the record was raised on, where the event named one of its shape. */
  service?: string;
  /** The linked alarm's ARN. */
  alarm?: string;
  linkedBy?: AlarmLinkedBy;
  /** Epoch seconds CloudWatch was read, where it was. */
  confirmedAt?: number;
  /** Epoch seconds the linked alarm entered ALARM, as CloudWatch reported it. */
  alarmSince?: number;
  /** Every declared alarm CloudWatch confirmed in ALARM for the record, by ARN, where more than one was. */
  inAlarm?: string[];
  unlinked?: AlarmUnlinkedReason;
}

export interface AlarmLinkInput {
  /** The connector's declared services, each with its alarms' ARNs. */
  services?: ReadonlyArray<{ id: string; alarms: readonly string[] }>;
  /** The service the event named (`VendorEvent.service`). */
  service?: string;
  /** The alarm the record's own key names (`VendorEvent.keyAlarm`). */
  keyAlarm?: string;
  /** The record's own time, ISO 8601. */
  occurredAt: string;
}

/** How far after the record's own time an alarm may have entered ALARM: clock skew between the vendor and CloudWatch, not more. */
export const ALARM_LINK_SKEW_MS = 5 * 60 * 1000;

/**
 * LINK A RECORD TO ITS ALARM, or say why it has none. Undefined where the connector declares no service, so a connector that links no
 * alarm records nothing of a link. `describe` answers the named alarms as CloudWatch reports them; a failure is recorded, not thrown,
 * so the record and its fact stand without the link.
 */
export async function linkAlarm(
  input: AlarmLinkInput,
  describe: (arns: readonly string[]) => Promise<AlarmReading[]>,
  nowMs: number,
): Promise<AlarmLink | undefined> {
  if (!input.services?.length) return undefined;
  if (!input.service) return { unlinked: 'no-service' };
  const declared = input.services.find((s) => s.id === input.service);
  if (!declared) return { service: input.service, unlinked: 'service-not-declared' };
  // A RECORD WITH NO TIME THAT PARSES places no alarm before it: it is unlinked for that reason, and CloudWatch is not read, so the
  // record claims no confirmation.
  const occurredMs = Date.parse(input.occurredAt);
  if (!Number.isFinite(occurredMs)) return { service: input.service, unlinked: 'no-time' };
  let read: AlarmReading[];
  try {
    read = await describe(declared.alarms);
  } catch {
    return { service: input.service, unlinked: 'unreadable' };
  }
  const confirmedAt = Math.floor(nowMs / 1000);
  const by = occurredMs + ALARM_LINK_SKEW_MS;
  // EXACT ARNS ONLY, each declared, each in ALARM by the record's time.
  const inAlarm = read
    .filter((a) => declared.alarms.includes(a.arn) && a.state === 'ALARM' && Number.isFinite(a.changedAt) && a.changedAt <= by)
    .sort((a, b) => b.changedAt - a.changedAt || a.arn.localeCompare(b.arn));
  if (!inAlarm.length) return { service: input.service, confirmedAt, unlinked: 'not-in-alarm' };
  const keyed = input.keyAlarm ? inAlarm.find((a) => a.arn === input.keyAlarm) : undefined;
  const chosen = keyed ?? inAlarm[0];
  return {
    service: input.service, alarm: chosen.arn, linkedBy: keyed ? 'incident-key' : 'declared', confirmedAt, alarmSince: Math.floor(chosen.changedAt / 1000),
    ...(inAlarm.length > 1 ? { inAlarm: inAlarm.map((a) => a.arn) } : {}),
  };
}

/** An alarm's name: the last part of its ARN, which is how `DescribeAlarms` is asked for it. */
export const alarmNameOfArn = (arn: string): string => arn.split(':').slice(6).join(':');
