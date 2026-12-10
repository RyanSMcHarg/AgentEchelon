/**
 * A CLASSIFICATION'S FAN-OUT RUNTIME (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 3, 6.4, 7 and 9): its `FanOut` record,
 * its coordinator, the coordinator's on-failure recovery and that recovery's alarm. Built in each
 * `Assistants-<classification>` stack, one per classification, so no principal serves several (tenet D12).
 *
 * BUILT IN EVERY CLASSIFICATION, AND FREE AT IDLE: an on-demand table, two functions invoked only by a fan-out, and one
 * alarm. Whether any turn fans out is decided by a version's `delegation` block, a version change and never a deploy.
 *
 * THE COORDINATOR'S OWN ROLE reaches only its classification's record, the analytics row its reply writes, and the
 * classification's own vend and processor: by their exact unqualified ARNs, and on their `ae-router-target` tag as a second
 * layer, so no grant could name another classification's function, another instance's, or any alias. Everything the
 * coordinator does as the assistant goes out on sessions the vend mints, on the acting role: the orchestrator's own for the reply, and the leaf session, narrowed from it, for the leaves. Its boundary holds
 * the same reach, so a grant added later cannot widen it.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaDestinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import { boundRole, functionLogsBoundary, permissionsBoundary } from './permissions-boundary';
import { ROUTER_TARGET_TAG, routerTargetValue } from './router-boundary';
import { dataRemovalPolicy } from '../config/environment';
import { grantUnqualifiedInvoke } from '../stacks/agent-classification-common';
import { FAN_OUT_COORDINATOR_TIMEOUT_MS } from '../../lambda/src/lib/fan-out-delegation';
import { TASK_SETTLE_CLAIM_ATTRIBUTES } from '../../lambda/src/lib/fan-out-state';

/**
 * THE COORDINATOR'S BUNDLE CARRIES ITS OWN AWS SDK AND SMITHY PACKAGES. The app's `LAMBDA_NODEJS_SDK_V3_EXCLUDE_SMITHY_PACKAGES`
 * flag leaves every `@smithy/*` package to the runtime, which ships the ones the runtime's SDK uses and not
 * `@smithy/fetch-http-handler`, which the Strands SDK imports itself: the coordinator failed to load on every invoke, and every
 * fan-out ended in recovery's fail-soft reply (dev, 2026-11-30). Bundled whole, Strands runs on the SDK versions the project pins.
 */
export const FAN_OUT_BUNDLING = { minify: true, sourceMap: false, target: 'node22', forceDockerBundling: false, bundleAwsSDK: true } as const;

export interface FanOutCoordinatorProps {
  classification: string;
  /** The env the classification's processor runs with: the shared modules the coordinator runs read the same names. */
  baseEnvironment: Record<string, string>;
  /** The classification's vend, which mints both sessions. */
  vendArn: string;
  /**
   * The classification's processor, which settles the turn lock. Named here by reference: the processor derives the
   * coordinator's fixed name (`functionName`) rather than carrying a reference to it, so there is no loop to close.
   */
  processor: { functionArn: string; functionName: string };
  /** The coordinator's fixed name (`fanOutCoordinatorName`), which the processor derives from its own prefix and classification. */
  functionName: string;
  /** The recovery function's fixed name (`fanOutRecoveryName`), so the boundary allows the on-failure invoke by its exact ARN. */
  recoveryFunctionName: string;
  /** The record's fixed table name (`fanOutTableName`). */
  tableName: string;
  /** The analytics row the reply writes (`writeFanOutReplyAnalytics`), when the deployment provisions one. */
  messageAnalytics?: { tableName: string; tableArn: string };
  /** The token store, for the proposal cards a leaf's result offers (written on the assistant's session). */
  tokensTable?: string;
  /** The stream the conversation archive reads, which carries each fan-out's exchange as a platform fact (`fan-out-archive.ts`). */
  factStreamName?: string;
}

export class FanOutCoordinator extends Construct {
  readonly table: dynamodb.Table;
  readonly coordinator: lambdaNodeJs.NodejsFunction;
  readonly recovery: lambdaNodeJs.NodejsFunction;
  readonly role: iam.Role;
  readonly recoveryRole: iam.Role;
  readonly boundary: iam.ManagedPolicy;
  readonly recoveredAlarm: cloudwatch.Alarm;

  constructor(scope: Construct, id: string, props: FanOutCoordinatorProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const { classification } = props;

    // THE RECORD: coordination state keyed by the turn's correlation id, aging out by TTL (section 6.4).
    this.table = new dynamodb.Table(this, 'FanOutTable', {
      tableName: props.tableName,
      partitionKey: { name: 'fanOutId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      removalPolicy: dataRemovalPolicy(this),
    });

    for (const name of [props.functionName, props.recoveryFunctionName]) {
      if (name.length > 64) throw new Error(`FanOutCoordinator: "${name}" is longer than Lambda's 64 characters`);
    }
    // ITS RECOVERY, by the exact ARN its fixed name gives: Lambda delivers a failed run to the on-failure destination with the
    // coordinator's own role, so the boundary allows that one invoke. A name, not the function's token, since the function's
    // role is bounded by this same policy.
    const recoveryArn = `arn:${stack.partition}:lambda:${stack.region}:${stack.account}:function:${props.recoveryFunctionName}`;
    // ITS VEND AND ITS PROCESSOR, by their unqualified ARNs alone: never a version or alias of either, never a name pattern.
    const ownFunctions = [props.vendArn, props.processor.functionArn];
    const ownTargets = { StringEquals: { [`aws:ResourceTag/${ROUTER_TARGET_TAG}`]: routerTargetValue(classification) } };
    const analytics = props.messageAnalytics ? [props.messageAnalytics.tableArn] : [];
    // THE ARCHIVE'S STREAM, PutRecord alone: the fan-out's exchange is one platform fact beside the conversation's events.
    const factStreamArn = props.factStreamName ? `arn:${stack.partition}:kinesis:${stack.region}:${stack.account}:stream/${props.factStreamName}` : undefined;

    // THE BOUNDARY: what the coordinator's own role can never exceed, whatever is granted to it later.
    this.boundary = permissionsBoundary(this, 'FanOutCoordinatorBoundary', `The ${classification} fan-out coordinator: its record, its reply's analytics row, and its own classification's vend and processor`, [
      functionLogsBoundary(),
      new iam.PolicyStatement({
        sid: 'BoundaryItsRecordAndItsReplyAnalytics',
        actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
        resources: [this.table.tableArn, ...analytics],
      }),
      new iam.PolicyStatement({
        sid: 'BoundaryItsOwnClassificationsVendAndProcessor',
        actions: ['lambda:InvokeFunction'],
        resources: ownFunctions,
        conditions: ownTargets,
      }),
      new iam.PolicyStatement({ sid: 'BoundaryItsOwnRecovery', actions: ['lambda:InvokeFunction'], resources: [recoveryArn] }),
      ...(factStreamArn ? [new iam.PolicyStatement({ sid: 'BoundaryTheArchivesStreamPutOnly', actions: ['kinesis:PutRecord'], resources: [factStreamArn] })] : []),
      new iam.PolicyStatement({
        sid: 'BoundaryNeverActsAsAnyone',
        effect: iam.Effect.DENY,
        actions: ['chime:*', 'sts:AssumeRole', 'sts:TagSession', 'iam:*', 'events:PutEvents', 'ses:*', 'execute-api:Invoke', 'bedrock:*', 's3:*'],
        resources: ['*'],
      }),
    ]);
    // TWO ROLES UNDER ONE BOUNDARY, one per function: the destination grants the coordinator's role the invoke of recovery,
    // so recovery running on that same role would close a dependency loop.
    const roleFor = (id: string, what: string): iam.Role => {
      const role = new iam.Role(this, id, {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
        description: 'The ' + classification + ' fan-out ' + what + ' role: its record, its reply analytics, its vend and processor',
      });
      boundRole(role, this.boundary);
      this.table.grant(role, 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem');
      if (props.messageAnalytics) role.addToPolicy(new iam.PolicyStatement({ actions: ['dynamodb:PutItem'], resources: [props.messageAnalytics.tableArn] }));
      role.addToPolicy(new iam.PolicyStatement({ sid: 'InvokeItsVendAndProcessor', actions: ['lambda:InvokeFunction'], resources: ownFunctions, conditions: ownTargets }));
      if (factStreamArn) role.addToPolicy(new iam.PolicyStatement({ sid: 'ArchiveTheExchange', actions: ['kinesis:PutRecord'], resources: [factStreamArn] }));
      return role;
    };
    this.role = roleFor('FanOutCoordinatorRole', 'coordinator');
    this.recoveryRole = roleFor('FanOutRecoveryRole', 'recovery');

    const environment: Record<string, string> = {
      ...props.baseEnvironment,
      CLASSIFICATION: classification,
      FAN_OUT_TABLE: this.table.tableName,
      ASSISTANT_VEND_ARN: props.vendArn,
      PROCESSOR_FUNCTION: props.processor.functionName,
      ...(props.messageAnalytics ? { MESSAGE_ANALYTICS_TABLE: props.messageAnalytics.tableName } : {}),
      ...(props.tokensTable ? { TOKENS_TABLE: props.tokensTable } : {}),
      ...(props.factStreamName ? { FACT_STREAM_NAME: props.factStreamName } : {}),
    };
    const entry = path.join(__dirname, '../../lambda/src/fan-out-coordinator.ts');
    // NODE 22 FOR THE COORDINATOR ALONE: the Strands SDK requires it. The processor's runtime is unchanged.
    const bundling = FAN_OUT_BUNDLING;
    this.recovery = new lambdaNodeJs.NodejsFunction(this, 'FanOutRecovery', {
      functionName: props.recoveryFunctionName, entry, handler: 'recover', runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.seconds(60), memorySize: 512, role: this.recoveryRole, environment, bundling,
    });
    this.coordinator = new lambdaNodeJs.NodejsFunction(this, 'FanOutCoordinatorFunction', {
      functionName: props.functionName, entry, handler: 'handler', runtime: lambda.Runtime.NODEJS_22_X,
      timeout: cdk.Duration.millis(FAN_OUT_COORDINATOR_TIMEOUT_MS), memorySize: 1024, role: this.role, environment, bundling,
    });
    // NO RETRY: a second run would race the first on the placeholder. A failed run goes straight to recovery, which posts
    // the fail-soft reply and settles the lock (section 9).
    this.coordinator.configureAsyncInvoke({
      retryAttempts: 0,
      maxEventAge: cdk.Duration.minutes(15),
      onFailure: new lambdaDestinations.LambdaDestination(this.recovery),
    });

    // EVERY RECOVERY IS A FAN-OUT THAT DID NOT FINISH: one is worth a look.
    this.recoveredAlarm = new cloudwatch.Alarm(this, 'FanOutRecoveredAlarm', {
      alarmName: `${stack.stackName}-fan-out-recovered`,
      alarmDescription: `A ${classification} fan-out's coordinator failed and recovery posted the fail-soft reply. Read the coordinator's log for the fan-out id the recovery logged.`,
      metric: this.recovery.metricInvocations({ period: cdk.Duration.minutes(5), statistic: 'Sum' }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
  }

  /** The acting role's reach on the fan-out: the processor records and starts one, and settles it, as the assistant. */
  grantDispatch(actingRole: iam.IRole): void {
    this.table.grant(actingRole, 'dynamodb:PutItem', 'dynamodb:GetItem');
    // THE SETTLE'S ONCE-ONLY CLAIM (`claimTaskSettle`): an update that names the record's key, its state and the claim's own
    // mark, and nothing else, so the processor can mark a finished fan-out's task step taken and cannot move the record.
    actingRole.addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'FanOutSettleClaimsItsTaskStepOnce',
      actions: ['dynamodb:UpdateItem'],
      resources: [this.table.tableArn],
      conditions: {
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...TASK_SETTLE_CLAIM_ATTRIBUTES] },
        Null: { 'dynamodb:Attributes': 'false' },
      },
    }));
    // ITS UNQUALIFIED ARN ALONE, as the processor invokes it by name: `grantInvoke` would add `<arn>:*`.
    grantUnqualifiedInvoke(this.coordinator, actingRole);
  }
}
