/**
 * THE VENDOR EVENT RECEIVER, BEHIND EACH CONNECTOR'S EVENTBRIDGE RULE (K5, PH-1).
 *
 * One function serves every subscribing connector. A vendor never calls it: the vendor's partner
 * integration (Salesforce Event Relay, PagerDuty's EventBridge integration) puts its events on the partner
 * event bus of the source the connector declares, and that bus's rule for the connector, pinned to the
 * declared source and the subscribed event types (`connectorEventPattern`), invokes this function
 * asynchronously. Its resource policy admits those rules and nothing else (`connectors-stack.ts`). In order:
 *
 *  1. THE SOURCE, a second layer behind the rule: the envelope's `source` must be the `eventSource` a
 *     subscribing connector declares, and that connector is the one the event is for. Any other source is
 *     refused and recorded as a security event; nothing is written.
 *  2. THE EVENT is read by the vendor's adapter (`lib/connectors/vendors.ts`). Unreadable: dropped. A type
 *     the connector does not subscribe to: ignored. An event older than the replay window, or dated in the
 *     future past the skew allowed: refused, since its replay record could have expired.
 *  3. THE REPLAY RECORD, one item per vendor event id (`<connector>#<event id>`), expiring after
 *     `REPLAY_WINDOW_SECONDS`. It is CLAIMED with a conditional write before any work and marked `published`
 *     once the fact is on the bus. Only a `published` record makes a delivery a replay, which is dropped.
 *     A claim another invocation holds, inside `CLAIM_LEASE_SECONDS`, is in flight: this invocation throws,
 *     so it is retried rather than dropped. A claim older than the lease (its holder died) is taken over.
 *  4. THE PEOPLE the event names, each resolved through `Identities` and admitted at the connector's
 *     classification, never by email (`lib/connector-participants.ts`, K2, K4). A person with no row under
 *     a `provisioned-only` issuer is pre-assigned through the connector subject provisioner
 *     (`PROVISION_FUNCTION_NAME`, P-13) and admitted nowhere until they sign in. A person the deployment's own app names in its
 *     `createsPeople` connector's issuer is made known as their first sign-in would make them (`APP_PERSON_FUNCTION_NAME`,
 *     DESIGN-EVENT-TARGETS section 14.5) and then admitted as anyone is.
 *  5. THE ALARM THE RECORD WAS RAISED FROM, where the connector declares the alarms that page each vendor service
 *     (`services`): the declared alarm of the event's service that CloudWatch confirms in ALARM, read once under the
 *     receiver's alarm read, which reaches the declared ARNs alone (`lib/connectors/alarm-link.ts`, ADR-069 decision 13).
 *     The link, or the reason there is none, is written with the record. A read that fails is recorded as the reason and
 *     the event goes on: the incident opens without its alarm rather than waiting on CloudWatch.
 *  6. THE FACT, an `ae.connector` event on the default bus (`lib/connectors/events.ts`), then the record is
 *     marked `published`.
 *
 * A FAILURE THAT A RETRY CAN CURE THROWS: the replay store unreadable, a claim in flight, or a resolution or
 * publish that fails. The claim is released first, so the retry is processed, not dropped as a replay.
 * Lambda retries the asynchronous invocation, and an event every retry fails is kept in the receiver's
 * dead-letter queue (`ConnectorEventsDlq`). A refusal a retry cannot cure (a foreign source, an unreadable
 * or out-of-window event) returns, so it is not retried.
 *
 * Nothing about an event is logged but the connector, the outcome, the vendor event id and the alarm link's ids (the
 * service id, the alarm's ARN, how it was linked or why it was not): never the detail.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';
import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { runtimeConnectors, type RuntimeConnector } from '../../lib/config/connectors';
import { ADAPTERS, UnreadableEvent, type PartnerEvent, type VendorEvent } from './lib/connectors/vendors.js';
import { alarmNameOfArn, linkAlarm, type AlarmLink, type AlarmReading } from './lib/connectors/alarm-link.js';
import { alarmEnteredStateAt } from './lib/alarm-ref.js';
import { ECHO_WINDOW_SECONDS, echoIndexKey } from './lib/connectors/send-record.js';
import { publishConnectorEvent, type ConnectorEventDetail } from './lib/connectors/events.js';
import { resolveParticipants, type ParticipantDeps } from './lib/connector-participants.js';
import { defaultDirectory } from './lib/membership-source.js';
import { personIdFromArn } from './lib/person-arn.js';
// The deployment's set, read at runtime from the rows its stacks publish, before the handler runs.
import { withProfileRegistry } from '../../lib/profile-registry';

type Sender = { send(command: unknown): Promise<any> };

/** How long a vendor event id is remembered, and so the oldest event accepted. */
export const REPLAY_WINDOW_SECONDS = 7 * 24 * 3600;
/** How far in the future an event may be dated: clock skew, not more. */
export const FUTURE_SKEW_SECONDS = 300;
/** How long a claim holds an event id before another invocation may take it over: four times the timeout. */
export const CLAIM_LEASE_SECONDS = 60;

export interface IngestDeps {
  connectors: readonly RuntimeConnector[];
  doc: Sender;
  replayTable: string;
  instance: string;
  publish(detail: ConnectorEventDetail): Promise<void>;
  participants: ParticipantDeps;
  now(): number;
  /**
   * The named alarms as CloudWatch reports them now, by their ARNs (`DescribeAlarms`, metric alarms only): the receiver's one alarm
   * read, which reaches the alarms the connectors declare and nothing else. Absent: no link is confirmed, and the record says so.
   */
  alarms?(arns: readonly string[]): Promise<AlarmReading[]>;
}

export type IngestOutcome =
  | 'accepted'
  | 'duplicate'
  | 'ignored'
  | 'foreign-source'
  | 'unreadable'
  | 'out-of-window'
  /** The vendor reporting a change the platform made (ADR-069 decision 7): recorded against its send, and nothing is published. */
  | 'echo';

export interface IngestResult {
  outcome: IngestOutcome;
  connectorId?: string;
  eventId?: string;
}

/** A failure a retry can cure. Thrown, so Lambda retries the invocation and the dead-letter queue keeps what never succeeds. */
export class IngestRetry extends Error {
  constructor(readonly reason: string, cause?: unknown) {
    super(`the event is retried: ${reason}${cause ? ` (${(cause as Error)?.name || 'error'})` : ''}`);
    this.name = 'IngestRetry';
  }
}

function log(level: 'log' | 'warn' | 'error', connectorId: string, outcome: string, extra: Record<string, unknown> = {}): void {
  console[level](JSON.stringify({ _ingest: outcome, connectorId, ...extra }));
}

/** The subscribing connector that declares this partner event source, or none. */
function connectorOf(event: PartnerEvent, connectors: readonly RuntimeConnector[]): RuntimeConnector | undefined {
  const source = typeof event?.source === 'string' ? event.source : '';
  return source ? connectors.find((c) => c.subscribes.length > 0 && !!c.eventSource && c.eventSource === source) : undefined;
}

const replayKey = (connectorId: string, eventId: string): string => `${connectorId}#${eventId}`;

/**
 * Claim one vendor event id. `claimed`: this invocation holds it. `published`: a replay. A claim another
 * invocation still holds throws, so this delivery is retried after it settles rather than dropped.
 */
async function claim(deps: IngestDeps, connectorId: string, eventId: string): Promise<'claimed' | 'published'> {
  const nowSeconds = Math.floor(deps.now() / 1000);
  const pk = replayKey(connectorId, eventId);
  try {
    await deps.doc.send(new PutCommand({
      TableName: deps.replayTable,
      Item: { pk, state: 'claimed', claimedAt: nowSeconds, ttl: nowSeconds + REPLAY_WINDOW_SECONDS },
      // New, or a claim whose holder outlived the lease (it died without releasing it).
      ConditionExpression: 'attribute_not_exists(pk) OR (#s = :claimed AND claimedAt < :stale)',
      ExpressionAttributeNames: { '#s': 'state' },
      ExpressionAttributeValues: { ':claimed': 'claimed', ':stale': nowSeconds - CLAIM_LEASE_SECONDS },
    }));
    return 'claimed';
  } catch (err) {
    if ((err as { name?: string }).name !== 'ConditionalCheckFailedException') throw new IngestRetry('the replay store did not answer', err);
  }
  let state: unknown;
  try {
    state = (await deps.doc.send(new GetCommand({ TableName: deps.replayTable, Key: { pk }, ConsistentRead: true })))?.Item?.state;
  } catch (err) {
    throw new IngestRetry('the replay store did not answer', err);
  }
  // AN ECHO'S RECORD is as settled as a published one: its replay is a duplicate.
  if (state === 'published' || state === 'echo') return 'published';
  throw new IngestRetry('another invocation holds the claim');
}

/** Release this invocation's claim, so the retry is processed. Best effort: an unreleased claim lapses after the lease. */
async function release(deps: IngestDeps, connectorId: string, eventId: string, claimedAt: number): Promise<void> {
  try {
    await deps.doc.send(new DeleteCommand({
      TableName: deps.replayTable,
      Key: { pk: replayKey(connectorId, eventId) },
      ConditionExpression: '#s = :claimed AND claimedAt = :mine',
      ExpressionAttributeNames: { '#s': 'state' },
      ExpressionAttributeValues: { ':claimed': 'claimed', ':mine': claimedAt },
    }));
  } catch (err) {
    log('error', connectorId, 'release-failed', { eventId, err: (err as Error)?.name });
  }
}

/**
 * TAKE BACK A RECORD WHOSE FACT WAS NEVER PUBLISHED: this claim's own record goes back to claimed, with nothing recorded as
 * published, then the claim is released, so a retry claims the event afresh and publishes it; a release that fails lapses with
 * its lease, as any claim's does. A record that cannot be taken back is logged, since its retry reads it as published.
 */
async function unrecord(deps: IngestDeps, connectorId: string, eventId: string, claimedAt: number): Promise<void> {
  try {
    await deps.doc.send(new UpdateCommand({
      TableName: deps.replayTable,
      Key: { pk: replayKey(connectorId, eventId) },
      UpdateExpression: `SET #s = :claimed REMOVE publishedAt, admittedPeople, admittedRoles, unlinkedPeople, factClassification, factVendor, factType, factRecordId, namedConversation, factRecordLink, factRecordNumber, factRecordTitle, factValues, ${ALARM_LINK_ATTRIBUTES.join(', ')}`,
      ConditionExpression: '#s = :published AND claimedAt = :mine',
      ExpressionAttributeNames: { '#s': 'state' },
      ExpressionAttributeValues: { ':claimed': 'claimed', ':published': 'published', ':mine': claimedAt },
    }));
  } catch (err) {
    log('error', connectorId, 'unrecord-failed', { eventId, err: (err as Error)?.name });
    return;
  }
  await release(deps, connectorId, eventId, claimedAt);
}

export async function handleEvent(event: PartnerEvent, deps: IngestDeps): Promise<IngestResult> {
  // 1. THE SOURCE: the rule matched it, and the receiver checks it again.
  const connector = connectorOf(event, deps.connectors);
  if (!connector) {
    log('warn', '', 'foreign-source', { securityEvent: true });
    return { outcome: 'foreign-source' };
  }

  // 2. THE EVENT.
  let parsed: VendorEvent;
  try {
    // A vendor with no event adapter (twilio: its deliveries arrive on IngressApi) reads no event here.
    const adapter = (ADAPTERS as Partial<Record<string, (typeof ADAPTERS)[keyof typeof ADAPTERS]>>)[connector.vendor];
    if (!adapter) throw new UnreadableEvent(`the ${connector.vendor} connector takes no events here`);
    parsed = adapter.read(event);
  } catch (err) {
    log('warn', connector.id, 'unreadable', { reason: err instanceof UnreadableEvent ? err.message : (err as Error)?.name });
    return { outcome: 'unreadable', connectorId: connector.id };
  }
  const done = (outcome: IngestOutcome): IngestResult => ({ outcome, connectorId: connector.id, eventId: parsed.eventId });
  const occurred = Date.parse(parsed.occurredAt);
  const nowMs = deps.now();
  if (!Number.isFinite(occurred) || occurred < nowMs - REPLAY_WINDOW_SECONDS * 1000 || occurred > nowMs + FUTURE_SKEW_SECONDS * 1000) {
    log('warn', connector.id, 'out-of-window', { eventId: parsed.eventId, securityEvent: true });
    return done('out-of-window');
  }
  if (!connector.subscribes.includes(parsed.type)) {
    log('log', connector.id, 'ignored', { eventId: parsed.eventId, type: parsed.type });
    return done('ignored');
  }

  // 3. THE REPLAY RECORD.
  const claimedAt = Math.floor(nowMs / 1000);
  let state: 'claimed' | 'published';
  try {
    state = await claim(deps, connector.id, parsed.eventId);
  } catch (err) {
    log('error', connector.id, 'retry', { eventId: parsed.eventId, reason: (err as IngestRetry).reason ?? (err as Error)?.name });
    throw err;
  }
  if (state === 'published') {
    log('log', connector.id, 'duplicate', { eventId: parsed.eventId });
    return done('duplicate');
  }

  // 3b. THE PLATFORM'S OWN CHANGE, COMING BACK (ADR-069 decision 7). Where this connector sends, an event of the change a send made, to
  // the record it made it to, inside the echo window, takes one of that send's awaited echoes and is recorded as its echo; nothing
  // is published, so no consumer can move a run, a task or a lead on it. The match is the send record's alone (connector, record,
  // the change's event type, the window), since the vendor's event does not say which integration made a change.
  if (connector.sends?.events.length) {
    const echo = await takeEcho(deps, connector.id, parsed.ref.recordId, parsed.type).catch(async (err) => {
      await release(deps, connector.id, parsed.eventId, claimedAt);
      log('error', connector.id, 'retry', { eventId: parsed.eventId, reason: 'echo', err: (err as Error)?.name });
      throw new IngestRetry('the send record could not be read', err);
    });
    if (echo) {
      try {
        await deps.doc.send(new UpdateCommand({
          TableName: deps.replayTable,
          Key: { pk: replayKey(connector.id, parsed.eventId) },
          UpdateExpression: 'SET #s = :echo, echoOf = :send, echoedAt = :at, factVendor = :vendor, factType = :type, factRecordId = :record',
          ConditionExpression: '#s = :claimed AND claimedAt = :mine',
          ExpressionAttributeNames: { '#s': 'state' },
          ExpressionAttributeValues: {
            ':echo': 'echo', ':claimed': 'claimed', ':mine': claimedAt, ':send': echo, ':at': Math.floor(deps.now() / 1000),
            ':vendor': connector.vendor, ':type': parsed.type, ':record': parsed.ref.recordId,
          },
        }));
      } catch (err) {
        // THE ECHO GOES BACK TO ITS SEND, so the retry recognizes it again.
        await giveEchoBack(deps, connector.id, parsed.ref.recordId, parsed.type).catch(() => undefined);
        await release(deps, connector.id, parsed.eventId, claimedAt);
        log('error', connector.id, 'retry', { eventId: parsed.eventId, reason: 'echo-record', err: (err as Error)?.name });
        throw new IngestRetry('the echo could not be recorded', err);
      }
      log('log', connector.id, 'echo', { eventId: parsed.eventId, type: parsed.type, sendId: echo });
      return done('echo');
    }
  }

  // 4. THE PEOPLE. A failure releases the claim and throws, so the retry is processed.
  let outcomes: Awaited<ReturnType<typeof resolveParticipants>>;
  const classification = connector.classification || '';
  try {
    outcomes = classification ? await resolveParticipants(connector, parsed.people, classification, deps.participants) : [];
  } catch (err) {
    await release(deps, connector.id, parsed.eventId, claimedAt);
    log('error', connector.id, 'retry', { eventId: parsed.eventId, reason: 'participants', err: (err as Error)?.name });
    throw new IngestRetry('the event\'s people could not be resolved', err);
  }

  // 5. THE RECORD, THEN THE FACT. What this receiver publishes is recorded before it is published, where no other principal
  // writes: the vendor and the event type, the external record, the people it admitted with the role each was named in and,
  // for the app's own event, the conversation it named. A consumer acts on a fact only where this record says the same
  // (ADR-069 decision 2; DESIGN-EVENT-TARGETS 11.2 and 11.3), since another principal can put a look-alike fact on the
  // default bus, so a fact is never on the bus without its record. A record that cannot be written releases the claim and
  // throws, so the event is retried.
  const admitted = outcomes.flatMap((o) => (o.state === 'admitted' ? [{ person: personIdFromArn(o.personArn) ?? '', role: o.role }] : [])).filter((a) => a.person);
  // HOW MANY PEOPLE THE VENDOR NAMED THAT NO `Identities` ROW NAMES, a count and never an id, so a consumer can say the person paged
  // has no linked account without naming anyone the platform does not know (ADR-069 decision 3).
  const unlinked = outcomes.filter((o) => o.state === 'unresolved').length;
  // THE ALARM THE RECORD WAS RAISED FROM (ADR-069 decision 13): the declared alarm of its service that CloudWatch confirms in ALARM, or
  // why there is none. Undefined where the connector declares no service.
  const link = await linkAlarm(
    { services: connector.services, service: parsed.service, keyAlarm: parsed.keyAlarm, occurredAt: parsed.occurredAt },
    deps.alarms ?? (async () => { throw new Error('no alarm read'); }),
    deps.now(),
  );
  const linkSet = alarmLinkSet(parsed.service, link);
  try {
    await deps.doc.send(new UpdateCommand({
      TableName: deps.replayTable,
      Key: { pk: replayKey(connector.id, parsed.eventId) },
      UpdateExpression: 'SET #s = :published, publishedAt = :at, admittedPeople = :people, factClassification = :cls, admittedRoles = :roles, factVendor = :vendor, factType = :type, factRecordId = :record, unlinkedPeople = :unlinked'
        + (parsed.conversation ? ', namedConversation = :conv' : '')
        // THE VENDOR'S OWN LINK TO THE RECORD, only as its adapter kept it (of the vendor's shape for this record): what a status says.
        + (parsed.ref.url ? ', factRecordLink = :link' : '')
        // WHAT PEOPLE CALL THE RECORD (ADR-069 decision 13): on this record alone, never on the bus. A consumer reads it from here.
        + (parsed.shown?.number ? ', factRecordNumber = :num' : '') + (parsed.shown?.title ? ', factRecordTitle = :title' : '')
        // WHAT THE DEPLOYMENT'S OWN APP SENT BESIDE THE EVENT (a form's answers): on this record alone, never on the bus.
        + (parsed.values ? ', factValues = :values' : '')
        // THE ALARM THE RECORD WAS RAISED FROM, linked by declaration and confirmed with CloudWatch, how, the service, and when: the alarm
        // the incident opened for it watches. Or why no alarm is linked.
        + linkSet.expression,
      ConditionExpression: '#s = :claimed AND claimedAt = :mine',
      ExpressionAttributeNames: { '#s': 'state' },
      ExpressionAttributeValues: {
        ':published': 'published', ':claimed': 'claimed', ':mine': claimedAt, ':at': Math.floor(deps.now() / 1000), ':cls': classification ?? '',
        ':people': admitted.map((a) => a.person), ':roles': admitted, ':vendor': connector.vendor, ':type': parsed.type, ':record': parsed.ref.recordId, ':unlinked': unlinked,
        ...(parsed.values ? { ':values': parsed.values } : {}),
        ...(parsed.conversation ? { ':conv': parsed.conversation } : {}),
        ...(parsed.ref.url ? { ':link': parsed.ref.url } : {}),
        ...(parsed.shown?.number ? { ':num': parsed.shown.number } : {}), ...(parsed.shown?.title ? { ':title': parsed.shown.title } : {}),
        ...linkSet.values,
      },
    }));
  } catch (err) {
    await release(deps, connector.id, parsed.eventId, claimedAt);
    log('error', connector.id, 'retry', { eventId: parsed.eventId, reason: 'record', err: (err as Error)?.name });
    throw new IngestRetry('the event\'s record could not be written', err);
  }
  try {
    const count = (s: string) => outcomes.filter((o) => o.state === s).length;
    await deps.publish({
      instance: deps.instance,
      connectorId: connector.id,
      vendor: connector.vendor,
      eventId: parsed.eventId,
      type: parsed.type,
      occurredAt: parsed.occurredAt,
      classification,
      ref: { connectorId: connector.id, system: connector.vendor, ...parsed.ref },
      admitted: outcomes.flatMap((o) => (o.state === 'admitted' ? [{ role: o.role, personArn: o.personArn }] : [])),
      notAdmitted: { refused: count('refused'), undetermined: count('undetermined'), unresolved: count('unresolved'), pending: count('pending') },
      ...(parsed.conversation ? { conversation: parsed.conversation } : {}),
    });
  } catch (err) {
    // NOTHING WAS PUBLISHED, so the record is taken back and the event retried: a retry that found it would read as a duplicate.
    await unrecord(deps, connector.id, parsed.eventId, claimedAt);
    log('error', connector.id, 'retry', { eventId: parsed.eventId, reason: 'publish', err: (err as Error)?.name });
    throw new IngestRetry('the event could not be published', err);
  }
  const count = (s: string) => outcomes.filter((o) => o.state === s).length;
  log('log', connector.id, 'accepted', {
    eventId: parsed.eventId, type: parsed.type, named: outcomes.length, admitted: count('admitted'), unresolved: count('unresolved'), pending: count('pending'),
    // THE LINK BY ITS IDS, as recorded: the service, the alarm's ARN and how it was linked, or why it was not.
    ...(link ? { alarmLink: { ...(link.service ? { service: link.service } : {}), ...(link.alarm ? { alarm: link.alarm, by: link.linkedBy } : { unlinked: link.unlinked }) } } : {}),
  });
  return done('accepted');
}

/**
 * THE ATTRIBUTES THE ALARM LINK IS RECORDED IN, on the receiver's record alone and never on the bus (ADR-069 decision 13):
 *  - `factRecordService`: the vendor's own id for the service the record was raised on, wherever the event named one;
 *  - `factRecordAlarm`: the linked alarm's ARN;
 *  - `factAlarmLinkedBy`: `declared` or `incident-key`;
 *  - `factAlarmConfirmedAt`: epoch seconds CloudWatch was read;
 *  - `factAlarmSince`: epoch seconds the linked alarm entered ALARM, its state's own change as CloudWatch reported it (`alarmEnteredStateAt`);
 *  - `factAlarmsInAlarm`: every declared alarm confirmed in ALARM, by ARN, where more than one was;
 *  - `factAlarmUnlinked`: why no alarm is linked, where the connector declares services.
 */
export const ALARM_LINK_ATTRIBUTES = [
  'factRecordService', 'factRecordAlarm', 'factAlarmLinkedBy', 'factAlarmConfirmedAt', 'factAlarmSince', 'factAlarmsInAlarm', 'factAlarmUnlinked',
] as const;

/** The update clauses and values that record the service and the alarm link. */
export function alarmLinkSet(service: string | undefined, link: AlarmLink | undefined): { expression: string; values: Record<string, unknown> } {
  const parts: Array<[string, string, unknown]> = [];
  const svc = link?.service ?? service;
  if (svc) parts.push(['factRecordService', ':svc', svc]);
  if (link?.alarm && link.linkedBy) {
    parts.push(['factRecordAlarm', ':alarm', link.alarm], ['factAlarmLinkedBy', ':alarmBy', link.linkedBy]);
    if (link.alarmSince !== undefined) parts.push(['factAlarmSince', ':alarmSince', link.alarmSince]);
    if (link.inAlarm?.length) parts.push(['factAlarmsInAlarm', ':inAlarm', link.inAlarm]);
  } else if (link?.unlinked) {
    parts.push(['factAlarmUnlinked', ':alarmUnlinked', link.unlinked]);
  }
  if (link?.confirmedAt !== undefined) parts.push(['factAlarmConfirmedAt', ':alarmAt', link.confirmedAt]);
  return {
    expression: parts.map(([attr, v]) => `, ${attr} = ${v}`).join(''),
    values: Object.fromEntries(parts.map(([, v, value]) => [v, value])),
  };
}

/**
 * TAKE ONE AWAITED ECHO of a send of this change to this record, made inside the window, and answer that send's id; undefined where
 * none is awaited. One vendor event takes one, so a second change of the same kind is the vendor's own.
 */
async function takeEcho(deps: IngestDeps, connectorId: string, recordId: string, type: string): Promise<string | undefined> {
  const nowSeconds = Math.floor(deps.now() / 1000);
  try {
    const out = await deps.doc.send(new UpdateCommand({
      TableName: deps.replayTable,
      Key: { pk: echoIndexKey(connectorId, recordId, type) },
      UpdateExpression: 'ADD pending :minus',
      ConditionExpression: 'pending > :zero AND sentAt >= :since',
      ExpressionAttributeValues: { ':minus': -1, ':zero': 0, ':since': nowSeconds - ECHO_WINDOW_SECONDS },
      ReturnValues: 'ALL_NEW',
    }));
    const send = out.Attributes?.lastSendId;
    return typeof send === 'string' && send ? send : 'unknown';
  } catch (err) {
    if ((err as { name?: string }).name === 'ConditionalCheckFailedException') return undefined;
    throw err;
  }
}

async function giveEchoBack(deps: IngestDeps, connectorId: string, recordId: string, type: string): Promise<void> {
  await deps.doc.send(new UpdateCommand({
    TableName: deps.replayTable, Key: { pk: echoIndexKey(connectorId, recordId, type) },
    UpdateExpression: 'ADD pending :one', ConditionExpression: 'attribute_exists(pk)', ExpressionAttributeValues: { ':one': 1 },
  }));
}

/**
 * PRE-ASSIGN A NAMED PERSON (P-13), through the connector subject provisioner, the one function this role
 * may invoke for it. True when a `pending` row now exists for the subject.
 */
function provisionThrough(functionName: string, region: string): (namespace: string, subject: string, connectorId: string) => Promise<boolean> {
  const lambda = new LambdaClient({ region });
  return async (namespace, subject, connectorId) => {
    const out = await lambda.send(new InvokeCommand({
      FunctionName: functionName,
      Payload: new TextEncoder().encode(JSON.stringify({ op: 'provisionSubject', issuer: namespace, subject, actor: connectorId })),
    }));
    if (out.FunctionError) throw new Error(`the subject provisioner failed (${out.FunctionError})`);
    const answer = JSON.parse(out.Payload ? new TextDecoder().decode(out.Payload) : '{}') as { ok?: boolean; state?: string; status?: string };
    return answer.ok === true && (answer.state === 'provisioned' || (answer.state === 'exists' && answer.status === 'pending'));
  };
}

/**
 * THE RECEIVER'S ONE ALARM READ: the named alarms by name, metric alarms only (CloudWatch authorizes a call naming its alarms against
 * each alarm's own ARN, which the receiver's grant names, and a composite alarm against `*`, which it does not), each answered by its
 * ARN, its state and when it entered that state.
 */
export function describeAlarmsThrough(cloudwatch: Pick<CloudWatchClient, 'send'>): (arns: readonly string[]) => Promise<AlarmReading[]> {
  return async (arns) => {
    const out = await cloudwatch.send(new DescribeAlarmsCommand({ AlarmNames: arns.map(alarmNameOfArn), AlarmTypes: ['MetricAlarm'], MaxRecords: 100 }));
    // WHEN EACH ENTERED ITS STATE (`alarmEnteredStateAt`), so the link's `alarmSince` and its "entered ALARM last" choice read the
    // state's change, never a later reason or evaluation update within it.
    return (out.MetricAlarms ?? []).flatMap((a) => {
      const changedAt = alarmEnteredStateAt(a);
      return a.AlarmArn && a.StateValue && Number.isFinite(changedAt) ? [{ arn: a.AlarmArn, state: a.StateValue, changedAt }] : [];
    });
  };
}

/**
 * MAKE THE APP'S PERSON KNOWN (DESIGN-EVENT-TARGETS section 14.5), through the apps provisioner, the one function this role may invoke for it.
 * Answers the person; anything else throws, so the event is retried.
 */
function admitThrough(functionName: string, region: string): (namespace: string, subject: string, connectorId: string) => Promise<string> {
  const lambda = new LambdaClient({ region });
  return async (namespace, subject, connectorId) => {
    const out = await lambda.send(new InvokeCommand({
      FunctionName: functionName,
      Payload: new TextEncoder().encode(JSON.stringify({ op: 'admitBeforeSignIn', issuer: namespace, subject, actor: connectorId })),
    }));
    if (out.FunctionError) throw new Error(`the apps provisioner failed (${out.FunctionError})`);
    const answer = JSON.parse(new TextDecoder().decode(out.Payload ?? new Uint8Array())) as { ok?: boolean; state?: string; personArn?: string };
    if (answer.ok !== true || answer.state !== 'admitted' || typeof answer.personArn !== 'string') throw new Error(`the person was not made known (${String(answer.state)})`);
    return answer.personArn;
  };
}

function namespacesFrom(name: string): string[] {
  try {
    const parsed = JSON.parse(process.env[name] || '[]');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function provisionNamespaces(): string[] {
  try {
    const parsed = JSON.parse(process.env.PROVISION_NAMESPACES || '[]');
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

let defaults: IngestDeps | null = null;

function defaultDeps(): IngestDeps {
  if (defaults) return defaults;
  const region = process.env.AWS_REGION || 'us-east-1';
  defaults = {
    connectors: runtimeConnectors(process.env.CONNECTORS),
    doc: DynamoDBDocumentClient.from(new DynamoDBClient({ region })),
    replayTable: process.env.REPLAY_TABLE || '',
    instance: process.env.ALERT_INSTANCE || '',
    publish: (detail) => publishConnectorEvent(detail),
    participants: {
      directory: defaultDirectory(),
      ...(process.env.PROVISION_FUNCTION_NAME
        ? { provision: { namespaces: provisionNamespaces(), subject: provisionThrough(process.env.PROVISION_FUNCTION_NAME, region) } }
        : {}),
      ...(process.env.APP_PERSON_FUNCTION_NAME
        ? { admit: { namespaces: namespacesFrom('APP_PERSON_NAMESPACES'), person: admitThrough(process.env.APP_PERSON_FUNCTION_NAME, region) } }
        : {}),
    },
    now: () => Date.now(),
    alarms: describeAlarmsThrough(new CloudWatchClient({ region })),
  };
  return defaults;
}

export const handler = withProfileRegistry((event: PartnerEvent): Promise<IngestResult> => handleEvent(event, defaultDeps()));
