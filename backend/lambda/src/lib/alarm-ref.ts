/**
 * ONE ID FOR AN ALARM: ITS ARN (ADR-069 decision 13).
 *
 * The alarm a conversation watches, the alarm watch's key and the run's `resource` name a CloudWatch alarm by its full ARN, the
 * same id the receiver's record, the confirmed fact, the archive and the logs carry. Every writer writes the ARN. A row written before
 * the ARN holds the alarm's bare name, and every reader takes either form: a bare name is an alarm of the deployment's own account
 * and region, which is the only place a read by name reaches, so no stored row stops working.
 *
 * A read names its alarm to CloudWatch by name (`DescribeAlarms` takes names) and, where the reference is an ARN, takes the answer
 * only where CloudWatch answers with exactly that ARN (`answersAlarmRef`), so a reference to an alarm of another account or region
 * reads nothing.
 */
import { ALARM_READ_SCOPE_ENV, CLOUDWATCH_ALARM_ARN, CLOUDWATCH_ALARM_NAME as ALARM_NAME, type AlarmReadScope } from '../../../lib/config/connectors';
import { alarmNameOfArn } from './connectors/alarm-link.js';

/** An alarm as a stored reference names it: its name always, and its ARN where the reference is one. */
export interface AlarmRef { name: string; arn?: string }

/** The account, partition and region a deployment's own alarms are in. */
export interface AlarmScope { partition: string; account: string; region: string }

/**
 * AN ALARM REFERENCE, AS A ROW, A RULE OR AN EVENT HOLDS IT: an alarm ARN (`CLOUDWATCH_ALARM_ARN`), or a bare alarm name written before
 * the ARN. Anything else, an ARN of another shape among it, is no alarm.
 */
export function alarmRefOf(v: unknown): AlarmRef | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (CLOUDWATCH_ALARM_ARN.test(s)) return { name: alarmNameOfArn(s), arn: s };
  if (s.startsWith('arn:')) return undefined;
  return ALARM_NAME.test(s) ? { name: s } : undefined;
}

/**
 * THE DEPLOYMENT'S OWN ALARM SCOPE, from an ARN of its own (the app instance or a channel: their partition and account) and the
 * region its functions run in. Undefined where either part is missing.
 */
export function alarmScopeOf(ownArn: string | undefined, region: string | undefined = process.env.AWS_REGION): AlarmScope | undefined {
  const [, partition, , , account] = (ownArn ?? '').split(':');
  return partition && account && /^\d{12}$/.test(account) && region ? { partition, account, region } : undefined;
}

/**
 * THE ALARM'S ARN, IN THE DEPLOYMENT'S OWN SCOPE: an ARN only where it is of that partition, account and region, and a bare name
 * resolved within them. What every writer writes, so a stored reference is always an ARN.
 */
export function ownAlarmArn(v: unknown, scope: AlarmScope | undefined): string | undefined {
  const ref = alarmRefOf(v);
  if (!ref || !scope) return undefined;
  if (ref.arn) {
    const [, partition, , region, account] = ref.arn.split(':');
    return partition === scope.partition && account === scope.account && region === scope.region ? ref.arn : undefined;
  }
  const arn = `arn:${scope.partition}:cloudwatch:${scope.region}:${scope.account}:alarm:${ref.name}`;
  return CLOUDWATCH_ALARM_ARN.test(arn) ? arn : undefined;
}

/**
 * WHEN THE ALARM ENTERED THE STATE IT IS IN, epoch milliseconds, as CloudWatch answers it: `StateTransitionedTimestamp`, the time its
 * `StateValue` last changed. `StateUpdatedTimestamp` also moves when only the alarm's reason or evaluation state is updated, so it is
 * read only from an answer that carries no transition time. NaN where the answer carries neither.
 */
export function alarmEnteredStateAt(alarm: { StateTransitionedTimestamp?: Date | string; StateUpdatedTimestamp?: Date | string }): number {
  const at = alarm.StateTransitionedTimestamp ?? alarm.StateUpdatedTimestamp;
  return at ? new Date(at).getTime() : NaN;
}

/** Whether CloudWatch's answer is the alarm the reference names: by its exact ARN where the reference is an ARN. */
export const answersAlarmRef = (ref: AlarmRef, answeredArn: string | undefined): boolean => !ref.arn || ref.arn === answeredArn;

/** Whether two references name the same alarm: the same ARN, or the same name where either is a bare name of the deployment's own scope. */
export function sameAlarm(a: unknown, b: unknown): boolean {
  const x = alarmRefOf(a);
  const y = alarmRefOf(b);
  if (!x || !y) return false;
  return x.arn && y.arn ? x.arn === y.arn : x.name === y.name;
}

export { ALARM_READ_SCOPE_ENV, type AlarmReadScope };

/** The function's alarm read scope, from its environment: empty, so it admits nothing, where the stack named none. */
export function alarmReadScope(raw: string | undefined = process.env[ALARM_READ_SCOPE_ENV]): AlarmReadScope {
  try {
    const parsed = JSON.parse(raw || '{}') as { prefixes?: unknown; alarms?: unknown };
    const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string' && s.length > 0) : []);
    return { prefixes: strings(parsed.prefixes), alarms: strings(parsed.alarms).filter((a) => CLOUDWATCH_ALARM_ARN.test(a)) };
  } catch {
    return { prefixes: [], alarms: [] };
  }
}

/**
 * WHETHER THE SCOPE ADMITS THE ALARM: its name begins with one of the deployment's prefixes, or it is one of the declared alarms (by its
 * exact ARN where the reference is one, else by the declared alarm's name). Nothing else, and no wildcard.
 */
export function alarmReadAllowed(ref: AlarmRef, scope: AlarmReadScope): boolean {
  if (scope.prefixes.some((p) => ref.name.startsWith(p))) return true;
  return ref.arn ? scope.alarms.includes(ref.arn) : scope.alarms.some((a) => alarmNameOfArn(a) === ref.name);
}
