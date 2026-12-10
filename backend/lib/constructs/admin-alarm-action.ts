/**
 * AN ALARM'S ACTION TO THE ADMINS: a topic of the stack's own, and the one alarm notifier (`alarm-to-admin-channel.ts`) subscribed to
 * it, which puts the alarm on the default bus as an `ae.alert` event for the admin conversation, as the meetings stack's alarm does.
 * Built once per stack and id; every alarm given it is said to the admins when it fires and when it clears.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { alertEmitterWiring, alertRaiserRole } from '../stacks/agent-classification-common';

const built = new WeakMap<cdk.Stack, Map<string, cloudwatchActions.SnsAction>>();

const topics = new WeakMap<cdk.Stack, Map<string, sns.Topic>>();

/** The stack's action for `id`, built on first use. */
export function adminAlarmAction(scope: Construct, id: string, displayName: string): cloudwatchActions.SnsAction {
  const stack = cdk.Stack.of(scope);
  const own = built.get(stack) ?? new Map<string, cloudwatchActions.SnsAction>();
  built.set(stack, own);
  const found = own.get(id);
  if (found) return found;
  const topic = new sns.Topic(stack, `${id}Topic`, { displayName });
  const named = topics.get(stack) ?? new Map<string, sns.Topic>();
  topics.set(stack, named);
  named.set(id, topic);
  const alert = alertEmitterWiring(stack);
  // ON THE RAISER PATH, so the admin notice bus admits its put (DESIGN-EVENT-TARGETS 13.2).
  const notifierRole = alertRaiserRole(stack, `${id}ToAdminChannelFunctionServiceRole`);
  const notifier = new lambdaNodeJs.NodejsFunction(stack, `${id}ToAdminChannelFunction`, {
    role: notifierRole,
    entry: path.join(__dirname, '../../lambda/src/alarm-to-admin-channel.ts'),
    handler: 'handler',
    runtime: lambda.Runtime.NODEJS_20_X,
    timeout: cdk.Duration.seconds(30),
    environment: { ...alert.env },
    bundling: { minify: false, forceDockerBundling: false },
  });
  alert.grant(notifierRole, ['alarm', 'boundary-refusal-alarm']);
  topic.addSubscription(new snsSubs.LambdaSubscription(notifier));
  const action = new cloudwatchActions.SnsAction(topic);
  own.set(id, action);
  return action;
}

/**
 * THE TOPIC BEHIND A STACK'S ADMIN ACTION, for a publisher outside the stack: a CloudWatch alarm or an AWS Budgets
 * notification of the same account, and nothing else (`aws:SourceAccount`), so another account cannot speak to the admins.
 */
export function adminAlarmTopic(scope: Construct, id: string, displayName: string): sns.Topic {
  const stack = cdk.Stack.of(scope);
  adminAlarmAction(scope, id, displayName);
  const topic = topics.get(stack)!.get(id)!;
  topic.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'TheAccountsAlarmsAndBudgets',
    actions: ['sns:Publish'],
    principals: [new iam.ServicePrincipal('cloudwatch.amazonaws.com'), new iam.ServicePrincipal('budgets.amazonaws.com')],
    resources: [topic.topicArn],
    conditions: { StringEquals: { 'aws:SourceAccount': stack.account } },
  }));
  return topic;
}

/** Give an alarm the stack's admin action, when it fires and when it clears. */
export function alarmToAdmins(alarm: cloudwatch.Alarm, id: string, displayName: string): void {
  const action = adminAlarmAction(alarm, id, displayName);
  alarm.addAlarmAction(action);
  alarm.addOkAction(action);
}
