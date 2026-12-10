/**
 * Events a rule delivers to the router: an alarm the incident watch follows, and an event a watch rule delivers for the
 * conversation that watches its key. Each is checked against its rule's own binding, the conversation's records and the
 * event's age before any run starts, and a received hand-off against the declaration the receiving team attached.
 */
import { isAdminNoticeSource } from '../admin-notice-types.js';
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { liveAssistantsByHandleOrThrow } from '../default-agents.js';
import { EVENT_RULE_TAG_PREFIX, TEAM_ROOM_TAG, TRIGGER_RULE_ID, WATCH_TAG, eventTriggerWindow, receivedWatchValues } from '../event-triggers.js';
import { CONVERSATION_TYPES as PATTERN_TYPES, CONNECTOR_FACT_SOURCE, NAMED_WATCH_KIND, isConnectorWatchKind, PLATFORM_WATCH_KINDS, PATTERN_WATCH_KIND, PROCESS_WATCH_KIND, MAX_PATTERN_RESOLVED, isPatternType, isPersonsOwnType, patternVariables, resolveConversationPattern } from '../../../../lib/config/conversation-types';
import { FACT_ASSIGNEE_ROLE, admittedIn, admitsAlone, connectorRecordConfirms, type ConfirmedFact } from '../connector-fact-record.js';
import type { RunTriggerFact } from '../archive-facts.js';
import { CONVERSATION_TYPE_TAG, patternChannelId } from '../channel-creation.js';
import { isArchived } from '../channel-classification.js';
import { CONVERSATION_NAME_TEMPLATE, conversationNameText, identifierWords } from '../conversation-name.js';
import { templateLine } from '../message-lines.js';
import { EventBridgeClient, ListTagsForResourceCommand as ListRuleTagsCommand, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { ownBusKey, ownBusNamesBeside, ownBusOfSource, refId, refKey } from '../../../../lib/config/event-openers';
import { DEV_EVENT_POLICY, eventTypeAllowed, readEventPolicy } from '../event-policy.js';
import { readChannelTags } from '../channel-classification.js';
import { declaredHolderOfRole, workflowOwnerRoleOf } from '../workflow-owner.js';
import { type ManualStageDeps } from '../manual-stage.js';
import { PERSON_UNLINKED_VALUE, declaresEventWait, eventRunKey, personUnlinkedOf, workflowFor, refWatchKey, type WorkflowEvent, type RuleEventRef } from '../event-workflow.js';
import { startedProcess } from '../process-start.js';
import { runNaturalKey } from '../event-natural-key.js';
import { claimVisit } from '../user-profile-client.js';
import { releaseFromValue, RELEASE_STORE } from '../release.js';
import { type RunProcess } from '../event-workflow.js';
import { PROCESS_SOURCE_PREFIX, processWatchId, receivedHandoffRefusal, receivedHandoffValues, type AttachedHandoff } from '../event-workflow.js';
import { MAX_WAIT_MINUTES, continuationClaim, incidentFactsOfEvent, FACT_ASSIGNEES_VALUE, MAX_FACT_PEOPLE, RECORD_LINK_VALUE, RECORD_NUMBER_VALUE } from '../event-workflow.js';

/**
 * A RECEIVED HAND-OFF'S VALUES WITHOUT THE PEOPLE A FACT NAMES: `person` and `assignees` are set from a confirmed connector fact's
 * record alone, so a hand-off field of either name is dropped and never names whom an add step adds.
 */
export function withoutFactPeople(values: Record<string, unknown> | undefined): Record<string, unknown> {
  const { person: _person, [FACT_ASSIGNEES_VALUE]: _assignees, ...rest } = values ?? {};
  return rest;
}
import { readRunWait, openTasksOpenedFrom, readEventSteps, advanceByFact } from '../task-store.js';
import type { Task } from '../task-tracking.js';
import { groupSourcedRoles } from '../../../../lib/config/participant-roles';
import { refWatchOf, readChannelContext } from '../channel-context-client.js';
import { appInstanceArnOf, isPersonOf, personIdFromArn, userArnFor } from '../person-arn.js';
import { childEndWaitId } from '../held-run.js';
import { STATIC_CLASSIFICATION, lambdaClient, chimeClient, routerRoleChimeClient, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { roomRefusal } from './channel-lookup.js';
import { alarmStateNow } from './alarms.js';
import { processEventBus, runnerOf, eventBridgeClient, wordsOf } from './workflow-runs.js';
import { sayWorkflowSend } from './workflow-sends.js';
import { meetFactWait, runWorkflowFor } from './workflow-engine.js';
import { eventWorkflowOwner } from './workflow-runs.js';
import { standingRoomTags } from './channel-lookup.js';


/**
 * A RECEIVED HAND-OFF (SPEC-PROCESSES P5 to P7; DESIGN-PROCESSES section 4.3), checked against the declaration the receiving
 * team attached, which the rule's fixed input records, before any run starts: the run it starts takes the process id from
 * the event and its fields as values (`event:<field>`). The input is the trigger service's, and only a rule invokes the relay.
 * An event on a process source whose rule records no hand-off starts nothing: a process source is received only as a hand-off.
 */
export function receivedHandoff(raw: unknown, source: string, detailType: string): { process: RunProcess; values: Record<string, string>; from?: string } | { refused: string } | undefined {
  if (raw === undefined) return source.startsWith(PROCESS_SOURCE_PREFIX) ? { refused: 'the rule records no hand-off' } : undefined;
  const h = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const a = h.attached && typeof h.attached === 'object' ? h.attached as Record<string, unknown> : {};
  if (typeof a.source !== 'string' || typeof a.detailType !== 'string' || !a.fields || typeof a.fields !== 'object') return { refused: 'the rule records no hand-off' };
  const attached = a as unknown as AttachedHandoff;
  const why = receivedHandoffRefusal(attached, { source, detailType, processId: h.processId, process: h.process, handoff: h.handoff, fields: h.fields });
  if (why) return { refused: why };
  // A RELEASE NAMES ITS SENDER BY THE ATTACHED RULE'S EXACT SOURCE (DESIGN-PROCESSES section 13), never by anything the event says,
  // and only for each field the rule declares a release reference, under a name no hand-off field can take.
  const sender = attached.source.slice(PROCESS_SOURCE_PREFIX.length);
  const releaseFrom = Object.fromEntries(Object.entries(attached.fields)
    .filter(([, f]) => f.type === 'ref' && f.store === RELEASE_STORE).map(([name]) => [releaseFromValue(name), sender]));
  return {
    process: { id: h.processId as string, name: h.process as string, received: `${h.process as string}.${h.handoff as string}` },
    // THE CONVERSATION THE SENDING ROUTER PUT IT FROM, of the shape a conversation's ARN has; anything else names none.
    ...(typeof h.from === 'string' && HANDOFF_FROM.test(h.from) ? { from: h.from } : {}),
    values: {
      ...receivedHandoffValues(h.fields as Record<string, unknown>, attached),
      ...releaseFrom,
    },
  };
}


/** A conversation's ARN, as a sending router writes `from` on its hand-off. */
const HANDOFF_FROM = /^arn:aws[a-z-]*:chime:[a-z0-9-]+:\d{12}:app-instance\/[A-Za-z0-9-]{1,64}\/channel\/[A-Za-z0-9_-]{1,64}$/;


/** One incident the team conversation holds open: the conversation it opened, the resource it is for, and its task. */
interface OpenIncident { conversation: string; resource?: string; task?: Task }


/**
 * WHETHER A CHILD CONVERSATION IS ONE ITS TEAM ROOM STILL WAITS ON: a wait the team's run holds with no end recorded and has
 * not gone on from, or a wait that cannot be read (so the room's cap holds on a failure). A child no run waits on is not open
 * for the room, and neither is one whose wait its run went on from (the child told it at the resolve, `moveRunOn`); a wait
 * whose going on cannot be read counts as held.
 */
export function waitHoldsChildOpen(read: { ended?: unknown } | 'none' | 'unread', wentOn: boolean | 'unread' = false): boolean {
  if (read === 'unread') return true;
  if (read === 'none') return false;
  if (typeof read.ended === 'string') return false;
  return wentOn !== true;
}


/**
 * THE TEAM CONVERSATION'S OPEN INCIDENTS, read from two records: the conversations of `type` its workflow opened within an
 * incident's lifetime (`MAX_WAIT_MINUTES`), from its own row, each open until its end is recorded under the team's wait for
 * it (`childEndWaitId`) or the team's run has gone on from that wait, as it does at a resolve, whether or not its run opened
 * an incident task; and the open `incident_ownership` tasks those conversations hold, read in one query by the conversation that
 * opened them (`openedFrom`), which name the resource. A conversation whose end record cannot be read counts as open. Null
 * when the row or the tasks cannot be read, so a limit is never passed on a short count.
 */
export async function openIncidents(
  channelArn: string, type: string | undefined,
  deps: { roomTags?: (channelArn: string) => Promise<Record<string, string | undefined> | null> } = {},
): Promise<OpenIncident[] | null> {
  const [row, tasks] = await Promise.all([readChannelContext(channelArn, { consistent: true }).catch(() => undefined), openTasksOpenedFrom(channelArn, 'incident_ownership')]);
  if (row === undefined || !tasks) return null;
  const out = new Map<string, OpenIncident>();
  for (const t of tasks) out.set(t.channelArn, { conversation: t.channelArn, ...(typeof t.workflowRun?.values?.resource === 'string' ? { resource: t.workflowRun.values.resource } : {}), task: t });
  const app = appInstanceArnOf(channelArn);
  const since = Date.now() - MAX_WAIT_MINUTES * 60_000;
  const children = (row?.children ?? []).filter((c) => c?.channelId && c.typeKey === type && Date.parse(c.openedAt) >= since);
  await Promise.all(children.map(async (c) => {
    const child = `${app}/channel/${c.channelId}`;
    if (!app || out.has(child)) return;
    // OPEN WHILE THE TEAM'S RUN HOLDS A WAIT ON IT with no end recorded. A child no run waits on is not one this room is
    // waiting on, whatever its own run did; a wait that cannot be read counts as held, so the cap never opens on a failure.
    const record = await readRunWait({ waitId: childEndWaitId(child), channelArn }).then((r) => r ?? 'none' as const, () => 'unread' as const);
    // THE TEAM'S RUN HAS GONE ON FROM THE WAIT where its continuation claim on that step is recorded (`continueAfter`).
    const held = typeof record === 'object' && typeof record.runKey === 'string' && typeof record.step === 'string' ? { runKey: record.runKey, step: record.step } : undefined;
    const wentOn = held
      ? await readEventSteps({ runKey: held.runKey, channelArn, steps: [continuationClaim(held.step)] })
        .then((c) => (c ? c[continuationClaim(held.step)] !== undefined : 'unread' as const), () => 'unread' as const)
      : false;
    if (!waitHoldsChildOpen(record, wentOn)) return;
    // A CHILD THAT WAS DELETED IS ENDED, whatever wait its parent's run still holds on it; one whose tags cannot be read counts
    // as open, so the cap never opens on a failure.
    if (await (deps.roomTags ?? standingRoomTags)(child).then((t) => t === null, () => false)) return;
    const values = (record === 'unread' || record === 'none' ? undefined : record.values) as Record<string, unknown> | undefined;
    out.set(child, { conversation: child, ...(typeof values?.resource === 'string' ? { resource: values.resource } : {}) });
  }));
  return [...out.values()];
}


/** Tell an open incident's conversation that its event happened again, as the team's workflow owner. Never fails the event. */
async function tellIncident(task: Task, botArn: string, assistant: string, label: string): Promise<void> {
  const run = task.workflowRun;
  if (!run) return;
  await sayWorkflowSend({
    channelArn: task.channelArn, botArn, assistant, workflow: run.workflow, event: run.event as WorkflowEvent, step: 'repeated', template: 'incident-event-repeated',
    values: { label }, to: [], runKey: run.runKey, transitions: [], process: run.process,
  }).catch(() => false);
}


/**
 * ASK THIS CLASSIFICATION'S CREATOR FOR THE CONVERSATION A TYPE'S PATTERN NAMES (DESIGN-EVENT-TARGETS 11.2), asynchronously: it
 * derives the id, reuses a standing one of this type, recreates an archived one and holds the day's cap, then hands the event back
 * to this router, which runs it there. True once asked; a refusal is the creator's to log.
 */
export async function openPatternConversation(typeKey: string, resolved: string, capPerDay: number, forUserArn: string | undefined, handBack: unknown, eventProcess?: RunProcess): Promise<boolean> {
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) return false;
  // A PATTERN THAT NAMES A PERSON is that person's conversation, opened for them; any other is led by the type's lead role.
  const forRole = forUserArn ? undefined : groupSourcedRoles((k) => k === typeKey).find((r) => r.decl.holders === 'one')?.role;
  // NOBODY TO OPEN IT FOR, no person and no one-holder lead role: the creator would refuse every time, so nothing is asked.
  if (!forUserArn && !forRole) {
    console.warn('[Router][watch-event] a pattern conversation names nobody to open it for; nothing is asked', { conversationType: typeKey });
    return false;
  }
  await lambdaClient.send(new InvokeCommand({
    FunctionName: creator, InvocationType: InvocationType.Event,
    Payload: Buffer.from(JSON.stringify({ detail: { conversationType: typeKey, ...(forUserArn ? { forUserArn } : forRole ? { forRole } : {}), patternRoom: { resolved, capPerDay, handBack, ...(eventProcess ? { process: eventProcess } : {}) } } })),
  }));
  return true;
}


/**
 * WHY A PATTERN CONVERSATION'S EVENT COULD NOT RUN, checked before its conversation is asked for, or undefined: the assistant
 * that would own its workflow (the one the trigger was attached for, else the holder of the type's owner role, else this
 * classification's primary) is live here, and the version it serves declares the workflow on `event-received` for this type.
 * A conversation that stands is checked again, with its members, when the event runs there.
 */
export async function patternRunRefusal(binding: { workflow: string; type: string; assistant?: string }, channelArn: string): Promise<string | undefined> {
  const owner = await patternOwnerOf(binding, channelArn);
  if ('refused' in owner) return owner.refused;
  const wf = workflowFor(owner.served?.version.eventWorkflows, binding.workflow);
  if (!wf || wf.on !== 'event-received') return 'no such workflow';
  if (!wf.types?.includes(binding.type)) return 'the workflow runs in another type of conversation';
  return undefined;
}


/**
 * THE PROCESS A PATTERN CONVERSATION'S EVENT BELONGS TO, named on the conversation's opening (DESIGN-PROCESSES section 14.1): a
 * received hand-off's, else the one the event's workflow is linked into, started under the run key the event's run computes when
 * it is handed back (the rule and the window, at the owning assistant), so the opening and the run name one process id.
 * Undefined where no process links the workflow or the owner cannot be read; the conversation is opened either way.
 */
export async function patternEventProcess(
  binding: { workflow: string; type: string; assistant?: string }, channelArn: string, ruleEvent: RuleEventRef, received: RunProcess | undefined,
): Promise<RunProcess | undefined> {
  if (received) return received;
  const owner = await patternOwnerOf(binding, channelArn).catch(() => ({ refused: 'unread' }));
  if ('refused' in owner) return undefined;
  const naturalKey = runNaturalKey('event-received', channelArn, { ruleEvent });
  return naturalKey ? startedProcess(owner.served?.version.processes, binding.workflow, eventRunKey('event-received', naturalKey, owner.assistant)) : undefined;
}


/** The assistant that would own a pattern conversation's workflow and the version it serves there, or why there is none. */
async function patternOwnerOf(binding: { type: string; assistant?: string }, channelArn: string): Promise<{ refused: string } | { assistant: string; served: Awaited<ReturnType<typeof servedWelcomeVersion>> }> {
  const assistants = await liveAssistantsByHandleOrThrow(STATIC_CLASSIFICATION);
  let botArn: string;
  if (binding.assistant !== undefined) {
    const named = assistants.get(binding.assistant)?.botArn;
    if (!named) return { refused: 'the assistant the trigger was attached for is not a live assistant of this classification' };
    botArn = named;
  } else {
    const role = workflowOwnerRoleOf(binding.type);
    const holder = role ? declaredHolderOfRole(assistants, role) : undefined;
    if (holder === 'ambiguous') return { refused: `more than one assistant holds the ${role} role that owns this type's workflows` };
    botArn = holder?.botArn ?? await getBotArn();
  }
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { refused: assistant.reason };
  return { assistant: assistant.profile.name, served: await servedWelcomeVersion(assistant.profile.name, channelArn) };
}


/** The refusal an owning assistant that is not a member of the room is answered with (`workflowOwnerOf`). */
const OWNER_NOT_IN_ROOM = 'the assistant that owns the workflow is not a member of the room';


/**
 * ASK THE CREATOR TO COMPLETE A TEAM CONVERSATION with the members its type names (the attach's own request, `ensureTeamRoom`
 * in `event-triggers-api.ts`): its id is fixed, so the creator adds who is missing and doubles nothing. Asynchronous; a request
 * that could not be made throws.
 */
async function completeTeamRoom(typeKey: string): Promise<void> {
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) throw new Error('no conversation creator is named');
  const forRole = groupSourcedRoles((k) => k === typeKey).find((r) => r.decl.holders === 'one')?.role;
  await lambdaClient.send(new InvokeCommand({
    FunctionName: creator, InvocationType: InvocationType.Event,
    Payload: Buffer.from(JSON.stringify({ detail: { conversationType: typeKey, ...(forRole ? { forRole } : {}), teamRoom: true } })),
  }));
}


/** How far an event's own time may run ahead of this router's clock: a producer's clock skew, never a later window. */
const EVENT_CLOCK_SKEW_MS = 60_000;


/**
 * WHY AN EVENT'S TIME STARTS NOTHING, or undefined: older than the policy allows, or dated ahead of now by more than clock
 * skew. Its window (`eventTriggerWindow`) is taken no later than now, so a time the producer chose opens no window of its own.
 */
export function eventAgeRefusal(at: string, maxEventAgeSeconds: number, now = Date.now()): string | undefined {
  const age = now - Date.parse(at);
  if (!Number.isFinite(age)) return 'malformed';
  if (age > maxEventAgeSeconds * 1000) return 'the event is older than the policy allows';
  if (age < -EVENT_CLOCK_SKEW_MS) return 'the event is dated in the future';
  return undefined;
}


/** A connector fact as the receiver's record confirmed it: what a run may take from it, every part read from that record. */
export interface TrustedFact {
  record: ConfirmedFact;
  /** The connector whose receiver recorded the fact: the first half of the key its record was read under. */
  connector: string;
  /** The vendor's event id: the second half of that key, so a move the fact makes names the event that decided it. */
  eventId: string;
  /** The fact's time: when the receiver published it, never the time the event on the bus carries. */
  at: string;
  /** The person the fact named, as an AppInstanceUser ARN, only where the record admitted that person alone. */
  person?: string;
  /**
   * EVERY ASSIGNEE THE RECORD ADMITTED (ADR-069 decision 9), as AppInstanceUser ARNs, read from the record and never the payload, at
   * most `MAX_FACT_PEOPLE`. Present only where it admitted two or more, which is when nobody leads from the fact.
   */
  people?: string[];
}

/**
 * THE ASSIGNEES A RUN ADDS (`event:assignees`): every person the record admitted as an assignee, where it admitted two or more, as
 * ARNs of this instance, comma-joined. Empty where it admitted fewer, or more than `MAX_FACT_PEOPLE`, so a run adds nobody from it.
 */
export function factAssigneesValue(fact: Pick<TrustedFact, 'people'> | undefined): string {
  return fact?.people && fact.people.length >= 2 ? fact.people.join(',') : '';
}

/**
 * A CONNECTOR FACT IS CONFIRMED AGAINST THE RECEIVER'S RECORD BEFORE ANYTHING IS READ FROM IT (ADR-069 decision 2). Any principal
 * the default bus admits can put the receiver's source, so every event of that source is a claim: its connector and vendor
 * event id must key a record the receiver published, at this classification, of this detail type, for the external record the
 * event names. A person it names must be one the record admitted (taken as the run's person only where admitted alone), and a
 * conversation it names the one the record names. Undefined for any other source; a refusal for a fact the record does not
 * confirm, which starts, leads and moves nothing.
 */
export async function trustedConnectorFact(
  raw: Record<string, unknown>, source: string, detailType: string, confirms: typeof connectorRecordConfirms = connectorRecordConfirms,
): Promise<{ fact: TrustedFact } | { refused: string } | undefined> {
  if (source !== CONNECTOR_FACT_SOURCE) return undefined;
  const f = raw.fact && typeof raw.fact === 'object' ? raw.fact as Record<string, unknown> : {};
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : '');
  const claim = { connectorId: str(f.connectorId, 128), eventId: str(f.eventId, 256), recordId: str(f.recordId, 257), classification: STATIC_CLASSIFICATION, detailType };
  if (!claim.connectorId || !claim.eventId || !claim.recordId) {
    console.warn('[Router][SecurityEvent] a connector fact carries no record to confirm', { classification: STATIC_CLASSIFICATION, detailType });
    return { refused: 'the connector fact carries no record to confirm' };
  }
  const record = await confirms(claim);
  if (!record) {
    console.warn('[Router][SecurityEvent] a connector fact the receiver did not record', { classification: STATIC_CLASSIFICATION, detailType, connectorId: claim.connectorId });
    return { refused: 'the receiver did not record this fact' };
  }
  const personArn = str(f.person, 512);
  let person: string | undefined;
  if (personArn) {
    const id = personIdFromArn(personArn);
    if (!id || !isPersonOf(personArn, process.env.APP_INSTANCE_ARN ?? '') || !record.admitted.some((a) => a.person === id)) {
      console.warn('[Router][SecurityEvent] a connector fact names a person the receiver did not admit', { classification: STATIC_CLASSIFICATION, detailType, connectorId: claim.connectorId });
      return { refused: 'the fact names a person the receiver did not admit' };
    }
    if (admitsAlone(record, id)) person = personArn;
  }
  const conversation = str(f.conversation, 64);
  if (conversation && record.conversation !== conversation) return { refused: 'the receiver did not record that conversation for the event' };
  const appInstance = process.env.APP_INSTANCE_ARN ?? '';
  const assignees = appInstance ? admittedIn(record, FACT_ASSIGNEE_ROLE) : [];
  const people = assignees.length >= 2 && assignees.length <= MAX_FACT_PEOPLE ? assignees.map((id) => userArnFor(appInstance, id)) : undefined;
  if (assignees.length > MAX_FACT_PEOPLE) console.warn('[Router][SecurityEvent] a connector fact admitted more assignees than one add takes; none is added from it', { classification: STATIC_CLASSIFICATION, detailType, admitted: assignees.length });
  return { fact: { record, connector: claim.connectorId, eventId: claim.eventId, at: new Date(record.publishedAt * 1000).toISOString(), ...(person ? { person } : {}), ...(people ? { people } : {}) } };
}


/**
 * WHAT A TEAM CONVERSATION'S RUN IS KEYED BY (`eventNaturalKey`): the rule and the window, a hand-off's process beside them, and a
 * confirmed connector fact's external record beside them, so two vendor incidents inside one window are two runs and a fact put
 * again is the run it started. The record is the one the receiver's record confirmed (`trustedConnectorFact`), never the payload's.
 */
export function teamRunRef(rule: string, window: number, fact?: Pick<TrustedFact, 'connector' | 'record'>, handoff?: string): RuleEventRef {
  return {
    rule, window,
    ...(handoff ? { watch: { kind: PROCESS_WATCH_KIND, key: handoff } } : {}),
    ...(fact ? { fact: { connector: fact.connector, record: fact.record.recordId } } : {}),
  };
}


/**
 * WHAT A CONFIRMED FACT'S RUN RECORDS OF ITS TRIGGER (ADR-069 decision 13): the connector, the vendor's event id and record, the
 * record's number and service, and the alarm the receiver linked, how and when, or why none, each from the receiver's record alone.
 * Ids, enums and times: the record's title is never among them.
 */
export function runTriggerOf(fact: Pick<TrustedFact, 'connector' | 'eventId' | 'record'>): RunTriggerFact {
  const r = fact.record;
  return {
    connector: fact.connector, eventId: fact.eventId, recordId: r.recordId,
    ...(r.recordNumber ? { recordNumber: r.recordNumber } : {}),
    ...(r.recordService ? { service: r.recordService } : {}),
    ...(r.recordAlarm && r.alarmLink ? {
      alarm: r.recordAlarm, alarmLinkedBy: r.alarmLink.by,
      ...(r.alarmLink.confirmedAt ? { alarmConfirmedAt: r.alarmLink.confirmedAt } : {}), ...(r.alarmLink.since ? { alarmSince: r.alarmLink.since } : {}),
    } : r.alarmUnlinked ? {
      alarmUnlinked: r.alarmUnlinked.reason, ...(r.alarmUnlinked.confirmedAt ? { alarmConfirmedAt: r.alarmUnlinked.confirmedAt } : {}),
    } : {}),
  };
}

/**
 * A CONFIRMED FACT'S RECORD AS PEOPLE CALL IT, by the vendor's own number (`label.record.<vendor>` of the `conversation-name`
 * template, ADR-069 decision 13): 'PagerDuty #9', never the event's type. Empty where the record carries no number or the template
 * names none for the vendor, so the label falls back as before. The record's title is never read here: a label is a run value.
 */
export async function recordLabelOf(detailType: string, record: ConfirmedFact, assistant: string, channelArn: string): Promise<string> {
  const vendor = detailType.split('.')[0];
  if (!record.recordNumber || !/^[a-z0-9-]{1,40}$/.test(vendor)) return '';
  const words = await wordsOf(assistant, { channelArn }).catch(() => undefined);
  return templateLine(CONVERSATION_NAME_TEMPLATE, words, { section: `label.record.${vendor}`, values: { number: String(record.recordNumber) } }).trim();
}

/**
 * WHAT A RUN IS ABOUT WHERE NOTHING NAMES IT (no alarm, no record number, no key): words of the `conversation-name` template, a builder
 * rewords. A confirmed fact's record by its vendor (`label.record.<vendor>.unnumbered`, 'the PagerDuty incident'), else the event that
 * started the run (`label.unnamed`). A person reads a label, so it is never the event's type.
 */
export async function unnamedLabelOf(detailType: string, fact: boolean, assistant: string, channelArn: string): Promise<string> {
  const vendor = detailType.split('.')[0];
  const words = await wordsOf(assistant, { channelArn }).catch(() => undefined);
  const line = (section: string) => templateLine(CONVERSATION_NAME_TEMPLATE, words, { section }).trim();
  return (fact && /^[a-z0-9-]{1,40}$/.test(vendor) ? line(`label.record.${vendor}.unnumbered`) : '') || line('label.unnamed');
}

/** The name of a conversation opened for an alarm: the `conversation-name` template's `label.alarm`, the alarm in words. */
export async function alarmRoomNameOf(alarmName: string, assistant: string, channelArn: string): Promise<string> {
  const words = await wordsOf(assistant, { channelArn }).catch(() => undefined);
  return conversationNameText(templateLine(CONVERSATION_NAME_TEMPLATE, words, { section: 'label.alarm', values: { alarm: identifierWords(alarmName) } }));
}

/**
 * THE ALARM A CONFIRMED FACT'S RECORD WAS RAISED FROM (`recordAlarm`: a declared alarm of the record's service that the receiver confirmed
 * in ALARM and linked, ADR-069 decision 13), where it is an alarm of this deployment's own partition, account and region: the run's
 * `resource`, by its ARN, so the incident it opens watches that alarm and reads its metric. An alarm the record names in any other
 * account or region is no resource here, a second check behind the declaration's own.
 */
export function factAlarmOf(record: Pick<ConfirmedFact, 'recordAlarm'>, channelArn: string, region = process.env.AWS_REGION ?? ''): string {
  const arn = record.recordAlarm ?? '';
  const [, partition, , alarmRegion, alarmAccount] = arn.split(':');
  const [, ownPartition, , , ownAccount] = channelArn.split(':');
  return arn && region && ownAccount && partition === ownPartition && alarmAccount === ownAccount && alarmRegion === region ? arn : '';
}

/**
 * THE OPEN INCIDENT AN EVENT BELONGS TO, BY ITS IDENTITY: an AWS event's resource, matched against the resource each open incident is
 * for. A confirmed connector fact's identity is its vendor record (`teamRunRef`), so it belongs to no incident by a resource: the alarm
 * its record was raised from is what the room watches and reads (telemetry, dashboard, meeting card), never what it is matched by. A
 * fact delivered again is the run its record started, which the run-key claim drops, and a new vendor record for the same alarm is a
 * run of its own, whatever incident that alarm already opened.
 */
export function openIncidentFor<T extends { resource?: string }>(open: readonly T[], resource: string, fact?: unknown): T | undefined {
  return !fact && resource ? open.find((e) => e.resource === resource) : undefined;
}

/**
 * AN AWS EVENT A RULE MATCHED (WT121), VERIFIED BEFORE ANYTHING RUNS. Only a rule under this classification's trigger prefix may
 * invoke this router with it, and the rule's input is fixed at creation, so the room and the workflow are the rule's. Before any
 * model call: the room is this classification's team room of the type the workflow declares, it is not archived, and its own
 * tags still name this rule for this workflow, so a rule whose room detached it starts nothing. One run per rule per window.
 */
export async function handleRuleEvent(raw: unknown, deps: { confirms?: typeof connectorRecordConfirms } = {}): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][rule-event] the event starts nothing here', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const str = (v: unknown, max = 256) => (typeof v === 'string' ? v.slice(0, max) : '');
  const rule = str(r.rule);
  const channelArn = str(r.channelArn);
  const workflow = str(r.workflow);
  const source = str(r.source, 128);
  const detailType = str(r.detailType, 128);
  if (!/^[a-f0-9]{12}$/.test(rule) || !channelArn || !workflow) return refuse('malformed');
  // A PLATFORM NOTICE IS NEVER A MEMBER'S EVENT (DESIGN-EVENT-TARGETS 13.3, layer two): refused before any tag or binding read.
  if (isAdminNoticeSource(source)) return refuse('a platform notice runs only in the admin notifications conversation');
  // A CONNECTOR FACT, CONFIRMED BEFORE ANY READ: its time is the receiver's record's, and it carries no resource of its own.
  const trusted = await trustedConnectorFact(r, source, detailType, deps.confirms);
  if (trusted && 'refused' in trusted) return refuse(trusted.refused);
  const fact = trusted?.fact;
  // ITS RUN IS KEYED BY ITS RECORD, which every continuation reads back as a watched key's id is read.
  if (fact && !refId(fact.record.recordId)) return refuse('the fact record is not an id a run can be keyed by');
  const at = fact ? fact.at : str(r.at);
  const window = eventTriggerWindow(at);
  // THE ASSISTANT THE TRIGGER WAS ATTACHED FOR, fixed in the rule's input by the attach as the workflow is. A rule attached
  // before the attach recorded one names none, and the room's type or primary owns its run.
  const attachedBy = r.assistant === undefined ? undefined : str(r.assistant, 64);
  if (window === undefined) return refuse('malformed');
  // THE TRIGGER AN EDIT REPLACED, fixed in the rule's input by the attach as the workflow is: the run is keyed by that rule, so
  // one event both rules match while the edit swaps them starts one run. The rule itself is what every check below reads.
  const runRule = /^[a-f0-9]{12}$/.test(str(r.supersedes)) ? str(r.supersedes) : rule;
  // A READ THAT FAILS THROWS, so the event is delivered again; a refusal is only what a record answered.
  const tags = await readChannelTags(chimeClient, channelArn);
  const closed = roomRefusal(tags, 'room');
  if (closed) return refuse(closed);
  if (tags[`${EVENT_RULE_TAG_PREFIX}${rule}`] !== workflow) return refuse('the room does not name this rule');
  const roomType = tags[TEAM_ROOM_TAG];
  if (!roomType) return refuse('not a team room');
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][rule-event]', { conversationType: roomType, ...(attachedBy !== undefined ? { attachedBy } : {}) });
  if ('refused' in owner && owner.refused === OWNER_NOT_IN_ROOM) {
    // A TEAM CONVERSATION OPENED BEFORE ITS TYPE NAMED THIS ASSISTANT is completed with the members its type names now, as an
    // attach completes it, and the event throws so it is delivered again once the assistant is a member.
    await completeTeamRoom(roomType);
    throw new Error('the team conversation is completed with the assistant that owns the workflow; the event is delivered again');
  }
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn);
  const wf = workflowFor(served?.version.eventWorkflows, workflow);
  if (!wf || wf.on !== 'event-received') return refuse('no such workflow');
  // A CONFIRMED FACT'S RESOURCE IS THE ALARM ITS RECORD WAS RAISED FROM, read from the receiver's record and never from the event.
  const resource = fact ? factAlarmOf(fact.record, channelArn) : str(r.resource);
  const named = resource.split(/[:/]/).pop();
  if (!wf.types?.includes(roomType)) return refuse('the workflow runs in another type of room');
  // THE DEPLOYMENT'S POLICY, read again on every event: switched off, or this event type no longer allowed, runs nothing.
  const policy = await readEventPolicy();
  if (!policy.enabled) return refuse('event triggers are switched off');
  if (!eventTypeAllowed(policy, source, detailType)) return refuse('the event type is not allowed');
  // AN EVENT THAT WAITED LONGER THAN THE POLICY ALLOWS, at the rule or in the relay's queue, is stale and starts nothing,
  // and one dated ahead of now starts nothing either.
  const age = eventAgeRefusal(at, policy.maxEventAgeSeconds);
  if (age) return refuse(age);
  // A HAND-OFF FROM ANOTHER TEAM, checked against the declaration recorded at attach before any run (SPEC-PROCESSES P6, P7).
  const received = receivedHandoff(r.handoff, source, detailType);
  if (received && 'refused' in received) return refuse(received.refused);
  // THE ROOM'S OPEN INCIDENTS, read from their tasks, the one record of what is open: one for this resource takes the event
  // and opens nothing; as many as the policy allows open nothing until one is resolved.
  const opens = Object.values(wf.states).find((s) => s.open)?.open?.type;
  const open = await openIncidents(channelArn, opens);
  if (!open) throw new Error('the room\'s open incidents could not be read');
  const isAlarm = !!named && resource.includes(':alarm:');
  // WHAT THE RUN IS ABOUT, AS PEOPLE READ IT: a confirmed fact's record by its number first (ADR-069 decision 13), then the alarm in
  // words (`identifierWords`) or the resource's name, then the template's words for something unnamed; never the event's type.
  const recordLabel = fact ? await recordLabelOf(detailType, fact.record, assistant.profile.name, channelArn) : '';
  const ownLabel = isAlarm ? identifierWords(named) : named;
  const label = (fact ? recordLabel || ownLabel : ownLabel || recordLabel) || await unnamedLabelOf(detailType, !!fact, assistant.profile.name, channelArn);
  // AN EVENT BELONGS TO AN OPEN INCIDENT BY ITS IDENTITY (`openIncidentFor`): a confirmed fact by its vendor record, never the alarm.
  const same = openIncidentFor(open, resource, fact);
  if (same) {
    if (same.task) await tellIncident(same.task, owner.botArn, assistant.profile.name, label);
    return refuse('an incident for this resource is open');
  }
  if (open.length >= policy.maxOpenIncidentsPerRoom) return refuse('the room holds as many open incidents as its policy allows');
  // WHAT THE ALARM WATCHES, read back from CloudWatch under the router's own alarm read, never taken from the event: a message
  // may say it, and nothing decides from it. Unread, the message says the rest.
  const facts = isAlarm ? (await alarmStateNow(named))?.facts ?? {} : {};
  // THE CONVERSATION'S NAME, for people alone: the alarm a confirmed record was raised from, in the template's alarm words, which say
  // what is failing where the vendor's title says only its threshold; else the record's title (ADR-069 decision 13). Neither is a value.
  const roomName = fact ? (isAlarm ? await alarmRoomNameOf(named, assistant.profile.name, channelArn) : '') || fact.record.recordTitle : undefined;
  return runWorkflowFor(workflow, wf, {
    // A HAND-OFF'S RUN IS KEYED BY ITS PROCESS, so two processes' hand-offs in one window are two runs.
    event: 'event-received', channelArn, ruleEvent: teamRunRef(runRule, window, fact, received ? processWatchId(received.process.name, received.process.id) : undefined),
    ...(received ? { process: received.process } : {}),
    // THE CONFIRMED FACT'S IDS, which the run's start records in the archive (ADR-069 decision 13): never a value of the run.
    ...(fact ? { triggerFact: runTriggerOf(fact) } : {}),
    // THE PERSON A CONFIRMED FACT ADMITTED ALONE (ADR-069 decision 3), read from the receiver's record, never the payload: a step
    // that prefers them leads the incident with them.
    ...(fact?.person ? { eventPerson: fact.person } : {}),
    // THE RECORD'S ALARM OR TITLE NAMES THE INCIDENT'S CONVERSATION, for people alone (ADR-069 decision 13), and is no value of the run.
    ...(roomName ? { roomName } : {}),
    // An alarm names the room in words (`identifierWords`); `resource` keeps the alarm's own ARN for every match.
    values: {
      ...withoutFactPeople(received?.values), source, detailType, resource, label, ...facts, ...incidentFactsOfEvent(at, resource), ...(fact?.person ? { person: fact.person } : {}),
      // WHETHER THE PERSON PAGED HAS NO LINKED ACCOUNT (ADR-069 decision 3): the receiver's record admitted nobody and counted at least one
      // person the vendor named that no `Identities` row names. Set last, from the record alone, so no other value of the run is read as it.
      ...(fact ? { [PERSON_UNLINKED_VALUE]: personUnlinkedOf(fact.record) } : {}),
      // THE VENDOR'S OWN LINK TO THE RECORD, as the receiver recorded it: what the chat line's label links to (`linkedRecordLabel`).
      ...(fact?.record.recordLink ? { [RECORD_LINK_VALUE]: fact.record.recordLink } : {}),
      // AND THE VENDOR'S OWN NUMBER FOR IT, from the receiver's record alone: what a surface's bookmark to the record is titled by.
      ...(fact?.record.recordNumber ? { [RECORD_NUMBER_VALUE]: String(fact.record.recordNumber) } : {}),
      // EVERY ASSIGNEE THE RECORD ADMITTED, where it admitted several (decision 9), likewise from the record alone and set last: a
      // value of that name from anywhere else is replaced, so only the record names whom an add step adds.
      [FACT_ASSIGNEES_VALUE]: factAssigneesValue(fact),
    },
  }, runnerOf(owner.botArn, assistant.profile.name, served), { conversationType: roomType });
}


/**
 * A WATCH RULE'S BINDING (DESIGN-EVENT-TARGETS section 4), read from the tags of the rule whose ARN this router builds from the
 * rule id and its own classification (`WATCH_RULE_ARN_PREFIX`). IAM lets it read only its own classification's watch rules, and
 * the `classification` tag is compared too, so a rule another classification attached is never this router's to run.
 *
 * Remembered per rule for the container's life: a rule's id is a content hash of its binding (`watchRuleId`), so the tags
 * under one ARN never change. A rule that is gone answers null and is not remembered; any other failed read throws, so the
 * event is delivered again rather than taken as no rule's.
 */
type WatchBinding = { workflow: string; type: string; kind: string; source: string; detailType: string; assistant?: string };

const watchBindings = new Map<string, WatchBinding | null>();

export async function watchBindingOf(rule: string, source = ''): Promise<WatchBinding | null> {
  const prefix = process.env.WATCH_RULE_ARN_PREFIX ?? '';
  if (!prefix || !TRIGGER_RULE_ID.test(rule)) return null;
  // A HAND-OFF'S WATCH RULE IS ON THE PROCESS EVENT BUS (DESIGN-PROCESSES section 12), and a watch rule for a source one of the
  // deployment's own buses carries is on that bus (`ownEventBuses`, named beside the process bus): each bus's rule ARNs name it. The bus is chosen by the
  // source alone, so a rule for that source on any other bus is never read as this router's.
  const own = ownBusOfSource(source);
  const bus = source.startsWith(PROCESS_SOURCE_PREFIX) ? processEventBus() : own ? ownBusNamesBeside(processEventBus())[own] : undefined;
  if ((source.startsWith(PROCESS_SOURCE_PREFIX) || own) && !bus) return null;
  const arn = bus ? `${prefix.replace(':rule/', `:rule/${bus}/`)}${rule}` : `${prefix}${rule}`;
  if (watchBindings.has(arn)) return watchBindings.get(arn) ?? null;
  const eb = eventBridgeClient();
  let res: { Tags?: Array<{ Key?: string; Value?: string }> };
  try {
    res = await eb.send(new ListRuleTagsCommand({ ResourceARN: arn }));
  } catch (err) {
    if ((err as Error)?.name === 'ResourceNotFoundException') return null;
    console.warn('[Router][watch-event] the rule\'s binding could not be read', { err: (err as Error)?.name });
    throw err;
  }
  const tags = Object.fromEntries((res.Tags ?? []).map((t) => [t.Key ?? '', t.Value ?? '']));
  const binding = { workflow: tags[WATCH_TAG.workflow], type: tags[WATCH_TAG.type], kind: tags[WATCH_TAG.kind], source: tags[WATCH_TAG.source], detailType: tags[WATCH_TAG.detailType] };
  // THE ASSISTANT IT WAS ATTACHED FOR, where the attach recorded one: its version's workflow runs (`workflowOwnerOf`).
  const assistant = tags[WATCH_TAG.assistant];
  const out = tags[WATCH_TAG.classification] !== STATIC_CLASSIFICATION || !Object.values(binding).every((v) => typeof v === 'string' && v)
    ? null : assistant === undefined ? binding : { ...binding, assistant };
  watchBindings.set(arn, out);
  return out;
}


/**
 * WHAT A MANUAL STAGE READS AND PUTS THROUGH ON THIS ROUTER (`sendManualStage`): the conversation's tags, its row, the subject's
 * watch item at this classification, and one put on the own bus the type declares, named beside the process bus, with the source
 * it declares. The role holds that put only where this classification serves a type that takes manual stages.
 */
export function manualStageDeps(client?: Pick<EventBridgeClient, 'send'>): ManualStageDeps {
  return {
    instance: process.env.ALERT_INSTANCE ?? '',
    busName: (eventBus) => ownBusNamesBeside(processEventBus())[ownBusKey(eventBus) ?? ''],
    // THE ROOM IS READ ON THE ROUTER'S OWN ROLE: a stage is sent inside a turn, whose speak session reads no tags.
    closed: async (room) => roomRefusal(await readChannelTags(routerRoleChimeClient, room).catch(() => null)),
    row: (room) => readChannelContext(room, { consistent: true }),
    watches: (room, kind, id, type) => conversationWatchesRef(room, kind, id, type),
    put: async (entry) => {
      const eb = client ?? eventBridgeClient();
      try {
        const res = await eb.send(new PutEventsCommand({ Entries: [entry] }));
        return !res.FailedEntryCount;
      } catch (err) {
        console.warn('[Router][manual-stage] the stage could not be put', { errName: (err as Error)?.name });
        return false;
      }
    },
  };
}


/**
 * WHETHER A CONVERSATION WATCHES A KEY, read from both records (DESIGN-EVENT-TARGETS section 3): the key's item at this
 * classification names the conversation, and the conversation's row lists the key and is of the type the rule names. False
 * only where a record answers so; a record that cannot be read throws.
 */
export async function conversationWatchesRef(
  channelArn: string, kind: string, key: string, type: string,
  read: { room: string; classification: string } | null | undefined = undefined,
): Promise<boolean> {
  const watch = read === undefined ? await refWatchOf(refWatchKey(STATIC_CLASSIFICATION, kind, key), { strict: true }) : read;
  if (!watch || watch.room !== channelArn || watch.classification !== STATIC_CLASSIFICATION) return false;
  const row = await readChannelContext(channelArn, { consistent: true });
  return !!row && !!row.watchedRefs?.includes(refKey(kind, key)) && row.conversationType === type;
}


/**
 * AN EVENT REACHES THE CONVERSATION THAT WATCHES ITS KEY (DESIGN-EVENT-TARGETS section 4), every check before any model call:
 * the rule's binding from its own tags, the event's type against the rule's, the key's two records, the room's tags, the
 * version's workflow on `event-received` for the type, the deployment's policy and the event's age. The payload names the rule
 * and the key, and nothing else is read from it to decide.
 */
export async function handleWatchEvent(
  raw: unknown,
  deps: {
    binding?: typeof watchBindingOf; watches?: typeof conversationWatchesRef; watchOf?: typeof refWatchOf; openPattern?: typeof openPatternConversation;
    confirms?: typeof connectorRecordConfirms; roomTags?: (channelArn: string) => Promise<Record<string, string | undefined> | null>;
    patternRuns?: typeof patternRunRefusal; meetFact?: typeof meetFactWait; moveByFact?: typeof advanceByFact;
    patternProcess?: typeof patternEventProcess; claim?: typeof claimVisit;
  } = {},
): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][watch-event] the event starts nothing here', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const str = (v: unknown, max = 256) => (typeof v === 'string' ? v.slice(0, max) : '');
  const rule = str(r.rule);
  if (!TRIGGER_RULE_ID.test(rule) || eventTriggerWindow(r.at) === undefined) return refuse('malformed');
  const source = str(r.source, 128);
  // A PLATFORM NOTICE IS NEVER A MEMBER'S EVENT (DESIGN-EVENT-TARGETS 13.3, layer two): refused before any tag or binding read.
  if (isAdminNoticeSource(source)) return refuse('a platform notice runs only in the admin notifications conversation');
  const detailType = str(r.detailType, 128);
  const binding = await (deps.binding ?? watchBindingOf)(rule, source);
  if (!binding) return refuse('not a watch rule of this classification');
  if (source !== binding.source || detailType !== binding.detailType) return refuse('the event is not the rule\'s event type');
  // A CONNECTOR FACT, CONFIRMED AGAINST THE RECEIVER'S RECORD BEFORE ANY LOOKUP (ADR-069 decision 2): its time is the record's,
  // so a fact put again under another time is the same run, and it carries no resource of its own.
  const trusted = await trustedConnectorFact(r, source, detailType, deps.confirms);
  if (trusted && 'refused' in trusted) return refuse(trusted.refused);
  const confirmed = trusted?.fact;
  const at = confirmed ? confirmed.at : str(r.at);
  const window = eventTriggerWindow(at)!;
  // A HAND-OFF FROM ANOTHER TEAM, checked against the declaration recorded at attach before any lookup or creation (SPEC-PROCESSES
  // P6, P7). The `process` kind is received only as a hand-off, and is keyed by the process and its id, so a hand-off of another
  // process reaches no conversation of this one.
  const received = receivedHandoff(r.handoff, source, detailType) ?? (binding.kind === PROCESS_WATCH_KIND ? { refused: 'the rule records no hand-off' } : undefined);
  if (received && 'refused' in received) return refuse(received.refused);
  const byPattern = binding.kind === PATTERN_WATCH_KIND;
  const named = binding.kind === NAMED_WATCH_KIND;
  const key = received && binding.kind === PROCESS_WATCH_KIND ? processWatchId(received.process.name, received.process.id) : byPattern || named ? (refId(r.key) ?? '') : refId(r.key);
  if (!byPattern && !named && !key) return refuse('the event names no key');
  // A CONNECTOR FACT'S KEY IS THE EXTERNAL RECORD THE RECEIVER RECORDED, never another field of the event.
  if (confirmed && key && key !== confirmed.record.recordId) return refuse('the key is not the record the receiver recorded for the fact');
  const fact = r.fact && typeof r.fact === 'object' ? r.fact as Record<string, unknown> : {};
  let channelArn: string;
  let knownTags: Record<string, string | undefined> | null | undefined;
  let factPerson: string | undefined;
  if (named) {
    // AN EVENT THAT NAMES ITS CONVERSATION (DESIGN-EVENT-TARGETS 11.3): only a connector fact, only where the receiver recorded that
    // conversation for that event, and only a conversation of the rule's type at this classification, read from its own tags.
    if (binding.source !== CONNECTOR_FACT_SOURCE || !confirmed) return refuse('a named conversation is taken only from a connector fact');
    const conversation = str(fact.conversation, 64);
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(conversation)) return refuse('the event names no conversation');
    if (confirmed.record.conversation !== conversation) return refuse('the receiver did not record that conversation for the event');
    channelArn = `${process.env.APP_INSTANCE_ARN ?? ''}/channel/${conversation}`;
    if (!process.env.APP_INSTANCE_ARN) return refuse('this router names no app instance');
    // ONE READ OF ITS TAGS, kept for the checks every target takes below: a conversation that is gone, or another
    // classification's, answers nothing here and is refused once.
    knownTags = await (deps.roomTags ?? standingRoomTags)(channelArn);
    if (!knownTags) return refuse('the conversation the event names is gone');
    if (knownTags[CONVERSATION_TYPE_TAG] !== binding.type) return refuse('the conversation the event names is of another type');
  } else if (byPattern) {
    // A PATTERN CONVERSATION (DESIGN-EVENT-TARGETS 11.2): the policy, the event's type and its age are held before anything is
    // created, then the type's pattern is resolved from the event and the creator answers with the conversation it names.
    if (!isPatternType(binding.type)) return refuse('the rule names a type with no conversation pattern');
    const early = await readEventPolicy();
    if (!early.enabled) return refuse('event triggers are switched off');
    if (!eventTypeAllowed(early, source, detailType)) return refuse('the event type is not allowed');
    const tooOld = eventAgeRefusal(at, early.maxEventAgeSeconds);
    if (tooOld) return refuse(tooOld);
    // A PERSON IN THE PATTERN is the one person the receiver admitted for this event, by its own record, never the payload alone.
    const patternText = PATTERN_TYPES[binding.type]!.conversationPattern!;
    let person: string | undefined;
    let personArn: string | undefined;
    if ((patternVariables(patternText) ?? []).includes('person') && received) {
      // A HAND-OFF TO THE PERSON'S OWN CONVERSATION (DESIGN-PROCESSES section 14.3): the person its `person` field names, an
      // AppInstanceUser of this app instance, whose visit record the platform wrote as the visit became their account. The record is
      // claimed for this hand-off's process before anything is looked up or created, so only the visit that became this new person
      // reaches them, under one process id; a redelivery is the same claim.
      if (!isPersonsOwnType(binding.type)) return refuse('a hand-off names a person only for a person\'s own conversation');
      const app = process.env.APP_INSTANCE_ARN ?? '';
      const named = typeof received.values.person === 'string' ? received.values.person : '';
      const arn = app && named ? userArnFor(app, named) : '';
      if (!isPersonOf(arn, app) || personIdFromArn(arn) !== named) return refuse('the hand-off names no person of this app instance');
      // THE VISIT OF THE CONVERSATION IT WAS PUT FROM, MADE AT THIS CLASSIFICATION: a hand-off that names no such conversation, or
      // one of another app instance, is refused before any claim.
      if (!received.from || !received.from.startsWith(`${app}/channel/`)) return refuse('the hand-off names no conversation it was put from');
      if (await (deps.claim ?? claimVisit)(named, received.process.id, { classification: STATIC_CLASSIFICATION, from: received.from }) !== 'claimed') return refuse('the person holds no visit this hand-off\'s process may claim');
      personArn = arn;
      person = named;
      factPerson = arn;
    } else if ((patternVariables(patternText) ?? []).includes('person')) {
      if (binding.source !== CONNECTOR_FACT_SOURCE || !confirmed) return refuse('a person is taken only from a connector fact');
      personArn = confirmed.person;
      person = personArn ? personIdFromArn(personArn) ?? undefined : undefined;
      if (!person) return refuse('the receiver did not admit that person alone for the event');
      // THE CONVERSATION IS THEIRS: they are the run's person, and what they typed is said to them in it.
      factPerson = personArn;
    }
    const resolved = resolveConversationPattern(patternText, {
      ...(key ? { key } : {}), resource: confirmed ? '' : str(r.resource).split(/[:/]/).pop() ?? '', ...(person ? { person } : {}),
    });
    if (!resolved) return refuse('the event does not resolve the type\'s conversation pattern');
    if (resolved.length > MAX_PATTERN_RESOLVED) return refuse(`the event resolves the type's conversation pattern to more than ${MAX_PATTERN_RESOLVED} characters`);
    // THE CONVERSATION'S ID IS DERIVED HERE TOO, as the creator derives it: one that stands, of this type at this classification and
    // not archived, is run in at once. Any other is asked of the creator, which hands this event back once the conversation stands,
    // so this router fires only asynchronous invokes. A hand-back that still finds none asks nothing more.
    const standing = `${process.env.APP_INSTANCE_ARN ?? ''}/channel/${patternChannelId(STATIC_CLASSIFICATION, binding.type, resolved)}`;
    const tags = await (deps.roomTags ?? standingRoomTags)(standing);
    if (tags && tags.classification === STATIC_CLASSIFICATION && tags[CONVERSATION_TYPE_TAG] === binding.type && !isArchived(tags)) {
      channelArn = standing;
    } else {
      if (Number(r.handedBack) >= 1) return refuse('the pattern conversation does not stand after the creator handed the event back');
      // WHAT WOULD REFUSE THE RUN IS CHECKED BEFORE THE CONVERSATION IS ASKED FOR: its owning assistant and the workflow its
      // version serves for this type, so an event that could never run opens no conversation.
      const wouldRefuse = await (deps.patternRuns ?? patternRunRefusal)(binding, standing);
      if (wouldRefuse) return refuse(wouldRefuse);
      // THE EVENT'S PROCESS IS NAMED ON THE OPENING, so the welcome there runs under the process the event belongs to (section 14.1).
      const runRule = TRIGGER_RULE_ID.test(str(r.supersedes)) ? str(r.supersedes) : rule;
      const eventProcess = await (deps.patternProcess ?? patternEventProcess)(binding, standing, { rule: runRule, window }, received?.process);
      const asked = await (deps.openPattern ?? openPatternConversation)(binding.type, resolved, early.maxPatternConversationsPerDay ?? DEV_EVENT_POLICY.maxPatternConversationsPerDay!, personArn, r, eventProcess);
      return refuse(asked ? 'the pattern conversation is being opened; the event is handed back once it stands' : 'the pattern conversation could not be asked for');
    }
  } else {
    // A CONNECTOR'S OWN KEY (ADR-069 decision 4) is reached only by a fact its own connector's receiver recorded, confirmed under that
    // connector's record before any lookup, so one connector's fact never reaches another's key, nor any kind the platform or an
    // opener records.
    const connectorKey = binding.source === CONNECTOR_FACT_SOURCE && !PLATFORM_WATCH_KINDS[binding.kind];
    if (connectorKey && (!isConnectorWatchKind(binding.kind) || !confirmed || confirmed.connector !== binding.kind)) {
      return refuse('a connector key is reached only by a confirmed fact of that connector');
    }
    const watch = await (deps.watchOf ?? refWatchOf)(refWatchKey(STATIC_CLASSIFICATION, binding.kind, key!), { strict: true });
    if (!watch || watch.classification !== STATIC_CLASSIFICATION) return refuse('no conversation watches the key');
    channelArn = watch.room;
    if (!(await (deps.watches ?? conversationWatchesRef)(channelArn, binding.kind, key!, binding.type, watch))) return refuse('the conversation does not watch the key');
    // A KEY THE PLATFORM RECORDED ITSELF (a contact-center contact) is reached by its vendor's connector facts alone, and the one
    // person such a fact admitted (the agent Connect connected) is the run's `person` only where the receiver's own record says it
    // admitted that person alone. A fact naming nobody runs with no person, so an add of that person adds nobody.
    if (PLATFORM_WATCH_KINDS[binding.kind]) {
      if (binding.source !== CONNECTOR_FACT_SOURCE || !confirmed) return refuse('a platform-recorded key is reached only by a connector fact');
      if (str(fact.person, 512)) {
        if (!confirmed.person) return refuse('the receiver did not admit that person alone for the event');
        factPerson = confirmed.person;
      }
    }
    // THE ONE PERSON THE RECORD ADMITTED ALONE is the run's `person`; a fact naming several names none.
    if (connectorKey && confirmed?.person) factPerson = confirmed.person;
  }
  const roomTags = knownTags ?? await (deps.roomTags ?? standingRoomTags)(channelArn);
  if (!roomTags) return refuse('the conversation that watches the key is gone');
  const closed = roomRefusal(roomTags, 'room');
  if (closed) return refuse(closed);
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][watch-event]', { conversationType: binding.type, ...(binding.assistant !== undefined ? { attachedBy: binding.assistant } : {}) });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn);
  const wf = workflowFor(served?.version.eventWorkflows, binding.workflow);
  if (!wf || wf.on !== 'event-received') return refuse('no such workflow');
  if (!wf.types?.includes(binding.type)) return refuse('the workflow runs in another type of conversation');
  const policy = await readEventPolicy();
  if (!policy.enabled) return refuse('event triggers are switched off');
  if (!eventTypeAllowed(policy, source, detailType)) return refuse('the event type is not allowed');
  const age = eventAgeRefusal(at, policy.maxEventAgeSeconds);
  if (age) return refuse(age);
  // A CONFIRMED FACT AT A CONNECTOR'S KEY MEETS A RUN HELD ON ITS TYPE (ADR-069 decision 5), once, before its own workflow starts.
  if (confirmed && key && isConnectorWatchKind(binding.kind)) {
    const moved = await (deps.meetFact ?? meetFactWait)(channelArn, detailType, declaresEventWait(served?.version.eventWorkflows, detailType), { eventId: confirmed.eventId });
    if (moved === 'failed') throw new Error('the arrival of the fact could not be recorded; the event is delivered again');
    // AND TAKES THE EDGES ITS CONVERSATION'S OPEN TASKS DECLARED FOR ITS TYPE (`movedBy`), each once per vendor event, through the
    // task service's transition check. The fact names no task: the declaration on each task's own row chooses it.
    const edged = await (deps.moveByFact ?? advanceByFact)({ channelArn, detailType, connector: confirmed.connector, eventId: confirmed.eventId });
    if (!edged) throw new Error('the declared edges of a confirmed fact could not be asked for; the event is delivered again, and each edge moves once');
  }
  const resource = confirmed ? '' : str(r.resource);
  return runWorkflowFor(binding.workflow, wf, {
    // An edit's replacement rule is keyed by the rule it replaced, as a team room's is, so one event during the swap runs once.
    event: 'event-received', channelArn, ruleEvent: {
      rule: TRIGGER_RULE_ID.test(str(r.supersedes)) ? str(r.supersedes) : rule, window,
      // A HAND-OFF'S RUN IS KEYED BY ITS PROCESS, wherever it runs, so two processes' hand-offs in one window are two runs.
      // A HAND-OFF TO THE CONVERSATION WATCHING THE KEY ITS DECLARED ID FIELD NAMES is keyed by that key, as any watched event is.
      ...(received && binding.kind === PROCESS_WATCH_KIND ? { watch: { kind: PROCESS_WATCH_KIND, key: processWatchId(received.process.name, received.process.id) } } : byPattern || named ? {} : { watch: { kind: binding.kind, key: key! } }),
      // A CONFIRMED FACT AT ITS CONNECTOR'S OWN KEY names its vendor event and the time the receiver published it, both read from
      // the receiver's record, so the run is one per vendor event and a later fact is ordered by the record (ADR-069 decision 10).
      ...(confirmed && key && isConnectorWatchKind(binding.kind) && !byPattern && !named
        ? { fact: { connector: confirmed.connector, record: confirmed.record.recordId, eventId: confirmed.eventId, at: confirmed.at } } : {}),
    },
    ...(received ? { process: received.process } : {}),
    values: {
      // THE RULE'S DECLARED VALUES (`receivedWatchValues`), each re-checked against its declaration; the run's own values follow, so none is taken.
      // A CONFIRMED FACT'S VALUES are read from the receiver's record alone (empty where it holds none). A text or link value is said
      // only to the person it came from: the one the record admitted alone, in the conversation their own pattern names (`{person}`).
      ...receivedWatchValues(r.values, {
        ...(factPerson ? { owner: factPerson } : {}),
        ...(byPattern && factPerson && (patternVariables(PATTERN_TYPES[binding.type]?.conversationPattern ?? '') ?? []).includes('person') ? { ownRoom: true } : {}),
      }, confirmed ? confirmed.record.values ?? {} : undefined),
      ...withoutFactPeople(received?.values), source, detailType, resource, ...(key ? { key } : {}), ...(factPerson ? { person: factPerson } : {}), label: (confirmed ? await recordLabelOf(detailType, confirmed.record, assistant.profile.name, channelArn) : '') || key || (resource.split(/[:/]/).pop() ?? '')
        || await unnamedLabelOf(detailType, !!confirmed, assistant.profile.name, channelArn),
      // THE VENDOR'S OWN LINK TO THE CONFIRMED RECORD, as the receiver recorded it (never the event's): what a status message links to.
      ...(confirmed?.record.recordLink ? { [RECORD_LINK_VALUE]: confirmed.record.recordLink } : {}),
      // AND THE VENDOR'S OWN NUMBER FOR IT, from the receiver's record alone: what a surface's bookmark to the record is titled by.
      ...(confirmed?.record.recordNumber ? { [RECORD_NUMBER_VALUE]: String(confirmed.record.recordNumber) } : {}),
      // EVERY ASSIGNEE A CONFIRMED FACT'S RECORD ADMITTED, where it admitted several (decision 9), set last from the record alone.
      [FACT_ASSIGNEES_VALUE]: factAssigneesValue(confirmed),
    },
  }, runnerOf(owner.botArn, assistant.profile.name, served), { conversationType: binding.type });
}
