/**
 * An Amazon CloudWatch alarm as the router reads it: the change an alarm event carries, the conversations that watch
 * the alarm, the facts a run started by it is told, the alarm's state now, and the run its change starts.
 */
import { ALARM_NAME, alarmWatchKey, isAlarmState, type AlarmChange } from '../event-workflow.js';
import { CloudWatchClient, DescribeAlarmsCommand } from '@aws-sdk/client-cloudwatch';
import { stripMessageMarkers } from '../message-markers.js';
import { alarmWatchOf, readChannelContext } from '../channel-context-client.js';
import { STATIC_CLASSIFICATION } from './router-env.js';
import { declaredWorkflowOn } from '../event-workflow.js';
import { getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { servedWelcomeVersion } from './welcome-load.js';
import { roomRefusal } from './channel-lookup.js';
import { runnerOf } from './workflow-runs.js';
import { runWorkflowFor } from './workflow-engine.js';
import { eventWorkflowOwner } from './workflow-runs.js';
import { standingRoomTags } from './channel-lookup.js';
import { alarmEnteredStateAt, alarmReadAllowed, alarmReadScope, alarmRefOf, alarmScopeOf, answersAlarmRef, ownAlarmArn, sameAlarm, type AlarmRef } from '../alarm-ref.js';


/**
 * The alarm change a payload names, checked for shape only: the router reads the state itself before anything runs. A resumed run
 * carries its alarm by its ARN, as it started (ADR-069 decision 13): the ARN is the alarm's name resolved in the deployment's own
 * account and region (`ownAlarmArn`), the only place an alarm-state-changed run's alarm is, so the ARN a continuation is handed is
 * never what it watches; a step after an agent step or a wait opens a conversation that watches the same alarm the run's start did.
 */
export function alarmChangeOf(raw: unknown, scope = alarmScopeOf(process.env.APP_INSTANCE_ARN)): AlarmChange | undefined {
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const name = typeof r.name === 'string' ? r.name : '';
  const changedAt = typeof r.changedAt === 'number' ? r.changedAt : NaN;
  if (!(ALARM_NAME.test(name) && isAlarmState(r.state) && Number.isInteger(changedAt) && changedAt > 0)) return undefined;
  const arn = ownAlarmArn(name, scope);
  return { name, ...(arn ? { arn } : {}), state: r.state, changedAt };
}


/**
 * THE ALARM'S WATCH RECORD, by the alarm's ARN, the key every creator writes (ADR-069 decision 13); a watch recorded before the ARN is
 * keyed by the alarm's bare name, and is read by it where no record is keyed by the ARN. Strict: a read that fails throws.
 */
export async function alarmWatchFor(
  alarm: AlarmRef, read: typeof alarmWatchOf = alarmWatchOf,
): Promise<{ room: string; classification: string } | null> {
  const byArn = alarm.arn ? await read(alarmWatchKey(alarm.arn), { strict: true }) : null;
  return byArn ?? read(alarmWatchKey(alarm.name), { strict: true });
}

/**
 * WHETHER THIS CONVERSATION WATCHES THE ALARM: the alarm's watch record names it at this classification, and its own row
 * names the alarm, by its ARN or, on a row written before the ARN, by its bare name (`sameAlarm`). Both are server-only records the
 * canonical creator wrote (`recordAlarmWatch`, `watchedAlarm`); a room a newer incident's room superseded watches it no longer. Null
 * only where a record answers so; a record that cannot be read throws, so the change is delivered again rather than taken as unwatched.
 */
export async function conversationWatches(channelArn: string, alarm: AlarmRef): Promise<{ conversationType?: string } | null> {
  const watch = await alarmWatchFor(alarm);
  if (!watch || watch.room !== channelArn || watch.classification !== STATIC_CLASSIFICATION) return null;
  const row = await readChannelContext(channelArn, { consistent: true });
  if (!row || !sameAlarm(row.watchedAlarm, alarm.arn ?? alarm.name)) return null;
  return { ...(row.conversationType ? { conversationType: row.conversationType } : {}) };
}


let cloudwatch: CloudWatchClient | null = null;


/** What an alarm watches, as CloudWatch reports it: its metric, its threshold and the latest value it evaluated. */
interface AlarmFacts { alarmMetric?: string; alarmThreshold?: string; alarmLatest?: string; serviceAbout?: string }


/** The longest alarm description an incident carries, in characters. */
const MAX_SERVICE_ABOUT = 600;


/**
 * THE ALARM'S FACTS, from the structured fields of its own record, never from its reason's prose: the metric's name, the
 * threshold, and the most recent datapoint the alarm evaluated (`StateReasonData.evaluatedDatapoints`, by timestamp).
 */
function alarmFactsOf(alarm: { MetricName?: string; Threshold?: number; StateReasonData?: string; AlarmDescription?: string }): AlarmFacts {
  const num = (n: unknown) => (typeof n === 'number' && Number.isFinite(n) ? String(Math.round(n * 100) / 100) : undefined);
  let latest: string | undefined;
  try {
    const points = (JSON.parse(alarm.StateReasonData || '{}') as { evaluatedDatapoints?: Array<{ timestamp?: string; value?: number }> }).evaluatedDatapoints ?? [];
    const newest = points.filter((p) => typeof p.value === 'number').sort((a, b) => Date.parse(b.timestamp ?? '') - Date.parse(a.timestamp ?? ''))[0];
    latest = num(newest?.value);
  } catch { /* an unreadable reason record leaves the latest value out */ }
  return {
    ...(alarm.MetricName ? { alarmMetric: alarm.MetricName.slice(0, 100) } : {}),
    ...(num(alarm.Threshold) ? { alarmThreshold: num(alarm.Threshold) } : {}),
    ...(latest ? { alarmLatest: latest } : {}),
    // WHAT THE SERVICE DOES FOR ITS USERS, as the alarm's owner described it in CloudWatch: one line, markers removed, clipped.
    // Said to the team as written, never decided from.
    ...(serviceAboutOf(alarm.AlarmDescription) ? { serviceAbout: serviceAboutOf(alarm.AlarmDescription) } : {}),
  };
}


/** An alarm's description as one line an incident may carry: markers removed, whitespace folded, clipped. */
function serviceAboutOf(description: string | undefined): string {
  return stripMessageMarkers(String(description ?? '')).replace(/\s+/g, ' ').trim().slice(0, MAX_SERVICE_ABOUT);
}


/**
 * THE ALARM'S STATE AS CLOUDWATCH REPORTS IT NOW, read by name under the router's one alarm read (IAM: this deployment's alarm name
 * prefixes and the alarms its connectors declare for their services, `ReadThisDeploymentsAlarms`), and only where the same scope,
 * as the router's own environment names it (`ALARM_READ_SCOPE`), admits the alarm before the call and CloudWatch's answer after it:
 * the second layer (tenet D3). `alarm` is the alarm's ARN or, from a row written before the ARN, its bare name; an ARN is answered
 * only by CloudWatch's alarm of exactly that ARN. Null when it names no alarm the scope admits, or, unless `strict`, when it cannot
 * be read; with `strict`, a read that fails throws, so a caller deciding from the state never takes a throttled read for an alarm
 * that is gone.
 */
export async function alarmStateNow(alarm: string, opts: { strict?: boolean } = {}): Promise<{ arn: string; state: string; changedAt: number; reason?: string; facts?: AlarmFacts } | null> {
  const ref = alarmRefOf(alarm);
  const scope = alarmReadScope();
  if (!ref || !alarmReadAllowed(ref, scope)) {
    console.warn('[Router][alarm] the alarm is outside this router\'s alarm read', { classification: STATIC_CLASSIFICATION });
    return null;
  }
  try {
    cloudwatch = cloudwatch ?? new CloudWatchClient({});
    // METRIC ALARMS ONLY: asking for composite alarms is authorized against `*`, which the scoped read refuses. The
    // platform declares no composite alarm.
    const res = await cloudwatch.send(new DescribeAlarmsCommand({ AlarmNames: [ref.name], AlarmTypes: ['MetricAlarm'] }));
    const found = res.MetricAlarms?.[0];
    // THE TIME THE ALARM ENTERED ITS STATE, the run's natural key: a reason or evaluation update within the state keeps it.
    const at = found ? alarmEnteredStateAt(found) : NaN;
    const arn = found?.AlarmArn ?? '';
    return found?.StateValue && Number.isFinite(at) && answersAlarmRef(ref, arn) && alarmReadAllowed({ name: ref.name, arn }, scope)
      ? { arn, state: found.StateValue, changedAt: at, ...(found.StateReason ? { reason: found.StateReason } : {}), facts: alarmFactsOf(found) }
      : null;
  } catch (err) {
    console.warn('[Router][alarm] the alarm could not be read', { err: (err as Error)?.name });
    if (opts.strict) throw err;
    return null;
  }
}

/**
 * `alarm-state-changed`, VERIFIED BEFORE ANYTHING RUNS (ADR-061, the incident watch). Its one source is the CloudWatch
 * alarm state change on the default bus, which this classification's incident-watch rule hands over as the alarm's name
 * and the state it reported; nothing else in the payload is read. Before any model call:
 *  - the alarm's watch record names a conversation at this router's classification, and that conversation's own row
 *    names the alarm (`conversationWatches`), so a payload cannot point a run at a room;
 *  - the conversation carries this classification's tag and is not archived;
 *  - the alarm is read back from CloudWatch and is still in the state the change reported, and the time it entered that
 *    state is the run's natural key, so a redelivered change starts nothing twice and a state the alarm has already left
 *    starts nothing;
 *  - the room's primary is one of this classification's assistants, whose served version declares a workflow on the
 *    event for the room's type.
 * A refusal is logged by reason, never with the alarm's name.
 */
export async function handleAlarmStateChanged(
  raw: unknown,
  deps: { stateNow?: typeof alarmStateNow; watch?: typeof alarmWatchOf; watches?: typeof conversationWatches; roomTags?: typeof standingRoomTags } = {},
): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][alarm] the alarm change starts nothing here', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const r = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  // THE ALARM BY ITS ARN, as the incident watch's rule hands it (`alarmArn`, the event's own resource); a rule built before the ARN
  // hands its name alone (`alarmName`), which names an alarm of this deployment's own account and region (ADR-069 decision 13).
  const named = alarmRefOf(r.alarmArn) ?? alarmRefOf(r.alarmName);
  const ownArn = named ? ownAlarmArn(named.arn ?? named.name, alarmScopeOf(process.env.APP_INSTANCE_ARN)) : undefined;
  const alarmRef: AlarmRef | undefined = named ? { name: named.name, ...(named.arn ?? ownArn ? { arn: named.arn ?? ownArn } : {}) } : undefined;
  if (!alarmRef || !ALARM_NAME.test(alarmRef.name) || !isAlarmState(r.state)) return refuse('malformed');
  const alarmName = alarmRef.name;
  // EVERY READ BELOW IS STRICT: a record, a tag, the alarm or the version that cannot be read throws, so the change is
  // delivered again (its natural key, the time the alarm entered the state, keeps a redelivery to one run). A refusal is
  // only ever what a record answered.
  const watch = await alarmWatchFor(alarmRef, deps.watch ?? alarmWatchOf);
  if (!watch) return refuse('no conversation watches the alarm');
  const channelArn = watch.room;
  const watching = await (deps.watches ?? conversationWatches)(channelArn, alarmRef);
  if (!watching) return refuse('the conversation does not watch the alarm at this classification');
  // A WATCHING CONVERSATION THAT WAS DELETED is gone, not unreadable: the change is refused once rather than delivered again.
  const roomTags = await (deps.roomTags ?? standingRoomTags)(channelArn);
  if (!roomTags) return refuse('the conversation that watches the alarm is gone');
  const closed = roomRefusal(roomTags);
  if (closed) return refuse(closed);
  const now = await (deps.stateNow ?? alarmStateNow)(alarmRef.arn ?? alarmName, { strict: true });
  if (!now) return refuse('the alarm names no alarm');
  if (now.state !== r.state || !isAlarmState(now.state)) return refuse('the alarm has left the state the change reported');
  // THE ASSISTANT THAT OWNS THE EVENT'S WORKFLOW (ADR-061 decision 2): its version runs, and the run speaks as it.
  const owner = await eventWorkflowOwner(channelArn, '[Router][alarm]', { ...(watching.conversationType ? { conversationType: watching.conversationType } : {}) });
  if ('refused' in owner) return refuse(owner.refused);
  const assistant = await assistantOfBot(owner.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const served = await servedWelcomeVersion(assistant.profile.name, channelArn);
  const declared = declaredWorkflowOn(served?.version.eventWorkflows, 'alarm-state-changed');
  if (!declared) return refuse('no workflow');
  const { name, workflow: wf } = declared;
  if (wf.types?.length && !(watching.conversationType && wf.types.includes(watching.conversationType))) return refuse('no workflow for this type');
  const alarm: AlarmChange = { name: alarmName, ...(now.arn ? { arn: now.arn } : {}), state: now.state, changedAt: now.changedAt };
  return runWorkflowFor(name, wf, {
    event: 'alarm-state-changed', channelArn, alarm, values: { alarm: alarmName, alarmState: now.state },
  }, runnerOf(owner.botArn, assistant.profile.name, served),
  { ...(watching.conversationType ? { conversationType: watching.conversationType } : {}) });
}
