/**
 * THE SURFACE MIRROR'S DURABLE QUEUES AND ITS COUNTED AUDIT EVENTS, each built one way (tenet D9):
 *
 *  - `bridgeOnlyQueue`: a queue the notification bridge alone sends to, whatever any principal's own IAM allows (its resource policy
 *    refuses every other sender), with its dead-letter queue, and an alarm said to the admins when a message reaches that dead-letter
 *    queue: the surface deletes (`connectors-stack.ts`) and the mirror's retries (`notification-stack.ts`);
 *  - `auditEventAlarm`: a log metric filter counting a set of `_auditEvent`s in a function's log group, and its alarm said to the admins.
 */
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';
import { alarmToAdmins } from './admin-alarm-action';

/** The one alarm action every surface mirror alarm is said through (`adminAlarmAction` builds one topic and notifier per id). */
export const SURFACE_MIRROR_ALARM_ACTION = { id: 'SurfaceMirrorAlarm', displayName: 'Surface mirror' } as const;

/**
 * An alarm on a metric that breaches above zero in one five-minute period, said to the admins when it fires and when it clears. Its name
 * opens with its stack's own name, which the acting role's alarm grant names by prefix, so the Ops assistant can read it.
 */
function alarmAboveZero(scope: Construct, id: string, a: { alarmSuffix: string; description: string; metric: cloudwatch.IMetric }): cloudwatch.Alarm {
  const alarm = new cloudwatch.Alarm(scope, id, {
    alarmName: `${cdk.Stack.of(scope).stackName}-${a.alarmSuffix}`, alarmDescription: a.description, metric: a.metric,
    threshold: 0, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, evaluationPeriods: 1,
    treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
  });
  alarmToAdmins(alarm, SURFACE_MIRROR_ALARM_ACTION.id, SURFACE_MIRROR_ALARM_ACTION.displayName);
  return alarm;
}

/**
 * A QUEUE THE NOTIFICATION BRIDGE ALONE SENDS TO: SQS-managed encryption and TLS, a dead-letter queue after `maxReceiveCount` receives,
 * a resource policy that refuses a send by any principal but the bridge's role, and an alarm when its dead-letter queue holds anything.
 * A queue whose bodies carry words (`kms`) is encrypted, with its dead-letter queue, under a key of its own, and keeps them only for its
 * declared retention.
 */
export function bridgeOnlyQueue(scope: Construct, a: {
  ids: { queue: string; dlq: string; alarm: string };
  queueName: string;
  bridgeRoleName: string;
  visibilityTimeout: cdk.Duration;
  maxReceiveCount: number;
  alarmSuffix: string;
  alarmDescription: string;
  kms?: { key: kms.IKey; retention: cdk.Duration; dlqRetention: cdk.Duration };
}): { queue: sqs.Queue; dlq: sqs.Queue; alarm: cloudwatch.Alarm } {
  const account = cdk.Stack.of(scope).account;
  const encryption = a.kms
    ? { encryption: sqs.QueueEncryption.KMS, encryptionMasterKey: a.kms.key }
    : { encryption: sqs.QueueEncryption.SQS_MANAGED };
  const dlq = new sqs.Queue(scope, a.ids.dlq, {
    queueName: `${a.queueName}-dlq`, ...encryption, enforceSSL: true, retentionPeriod: a.kms?.dlqRetention ?? cdk.Duration.days(14),
  });
  const queue = new sqs.Queue(scope, a.ids.queue, {
    queueName: a.queueName, ...encryption, enforceSSL: true,
    retentionPeriod: a.kms?.retention ?? cdk.Duration.days(4), visibilityTimeout: a.visibilityTimeout, deadLetterQueue: { queue: dlq, maxReceiveCount: a.maxReceiveCount },
  });
  // ONE PRODUCER: a send by any principal but the bridge's own role is refused by the queue itself, whatever its own IAM allows.
  queue.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'OnlyTheBridgeSends', effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()], actions: ['sqs:SendMessage'], resources: [queue.queueArn],
    conditions: { ArnNotEquals: { 'aws:PrincipalArn': `arn:aws:iam::${account}:role/${a.bridgeRoleName}` } },
  }));
  const alarm = alarmAboveZero(scope, a.ids.alarm, {
    alarmSuffix: a.alarmSuffix, description: a.alarmDescription,
    metric: dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
  });
  return { queue, dlq, alarm };
}

/** A SET OF AUDIT EVENTS, counted from a function's own log group, and alarmed above zero to the admins. */
export function auditEventAlarm(scope: Construct, a: {
  ids: { filter: string; alarm: string };
  logGroup: logs.ILogGroup;
  events: readonly string[];
  metricNamespace: string;
  metricName: string;
  alarmSuffix: string;
  alarmDescription: string;
}): cloudwatch.Alarm {
  const patterns = a.events.map((e) => logs.FilterPattern.stringValue('$._auditEvent', '=', e));
  const filter = new logs.MetricFilter(scope, a.ids.filter, {
    logGroup: a.logGroup,
    filterPattern: patterns.length === 1 ? patterns[0] : logs.FilterPattern.any(...patterns),
    metricNamespace: a.metricNamespace, metricName: a.metricName, metricValue: '1',
  });
  return alarmAboveZero(scope, a.ids.alarm, {
    alarmSuffix: a.alarmSuffix, description: a.alarmDescription, metric: filter.metric({ period: cdk.Duration.minutes(5), statistic: 'Sum' }),
  });
}
