/**
 * LOCATION TRACKING (`locationTracking` in deploy.config.json, `lib/config/location-tracking.ts`): the tracker people publish their
 * own position to, the route calculator the ETA is read from, and the bridge that turns positions into the declared stages on the
 * deployment's own bus (`lambda/src/location-bridge.ts`). Stood up only where the deployment declares it.
 *
 * THE BRIDGE'S ROLE IS THE MESSAGING STACK'S (`locationBridgeRole`): the bus policy names its publishers, and EventBridge refuses a
 * policy naming a role that does not exist yet, so the role is created beside the bus and adopted here by name.
 *
 * WHO PUBLISHES: the vend role of the declared classification, for the device id equal to its session's own person tag alone
 * (`exchangeVendStatements`), and the credential exchange's session policy names that same id. Nothing else writes the tracker.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as location from 'aws-cdk-lib/aws-location';
import { Construct } from 'constructs';
import { INSTANCE_NAME, STACK_PREFIX, ownEventBusName } from './agent-classification-common';
import { locationBindingsTableName, locationBridgeRoleName, locationTrackerName, routeCalculatorName, type LocationTracking } from '../config/location-tracking';

/** The tracker's ARN, as the vend role and the session policy name it. */
export function locationTrackerArn(region: string, account: string): string {
  return `arn:aws:geo:${region}:${account}:tracker/${locationTrackerName(STACK_PREFIX)}`;
}

/** THE BRIDGE'S ROLE, created in the Messaging stack beside the bus whose policy names it as a publisher. */
export function locationBridgeRole(scope: Construct): iam.Role {
  return new iam.Role(scope, 'LocationBridgeRole', {
    roleName: locationBridgeRoleName(STACK_PREFIX),
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
    description: 'The location bridge: puts the declared tracking stages on the deployment\'s own bus',
  });
}

export interface LocationTrackingStackProps extends cdk.StackProps {
  tracking: LocationTracking;
}

export class LocationTrackingStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: LocationTrackingStackProps) {
    super(scope, id, props);
    const t = props.tracking;
    const busName = ownEventBusName(t.bus);

    const tracker = new location.CfnTracker(this, 'Tracker', {
      trackerName: locationTrackerName(STACK_PREFIX),
      positionFiltering: 'AccuracyBased',
      eventBridgeEnabled: true,
      description: 'Positions people publish for their own device id, while they track',
    });
    const routes = new location.CfnRouteCalculator(this, 'Routes', {
      calculatorName: routeCalculatorName(STACK_PREFIX), dataSource: 'Esri', description: 'The ETA from a tracked position to its site',
    });

    // ONE ROW PER BOUND PERSON AND ONE PER BOUND SUBJECT, removed at departure or the subject's end, and expired after a week
    // where neither came. It holds the site the assignment named and the mapping's state, never the device's positions. It is
    // this stack's, and goes with it.
    // NAMED BY PREFIX, so offboarding (Identity, deployed earlier) erases a person's binding with no reference to this stack.
    const table = new dynamodb.Table(this, 'Bindings', {
      tableName: locationBindingsTableName(STACK_PREFIX),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const role = iam.Role.fromRoleName(this, 'BridgeRole', locationBridgeRoleName(STACK_PREFIX), { mutable: true });
    const fn = new lambdaNodeJs.NodejsFunction(this, 'Bridge', {
      entry: path.join(__dirname, '../../lambda/src/location-bridge.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(20),
      role,
      environment: {
        ALERT_INSTANCE: INSTANCE_NAME,
        LOCATION_TABLE: table.tableName,
        LOCATION_TRACKING: JSON.stringify(t),
        LOCATION_BUS: busName,
        LOCATION_TRACKER: tracker.trackerName,
        LOCATION_ROUTES: routes.calculatorName,
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    table.grantReadWriteData(role);
    role.addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'PutTheDeclaredSourceOnItsBus', actions: ['events:PutEvents'],
      resources: [cdk.Arn.format({ service: 'events', resource: 'event-bus', resourceName: busName }, this)],
      conditions: { StringEquals: { 'events:source': [t.source] } },
    }));
    role.addToPrincipalPolicy(new iam.PolicyStatement({ sid: 'RouteToTheSite', actions: ['geo:CalculateRoute'], resources: [routes.attrArn] }));

    // THE POSITIONS: this tracker's alone, from Amazon Location on the default bus.
    new events.Rule(this, 'Positions', {
      eventPattern: { source: ['aws.geo'], detailType: ['Location Device Position Event'], resources: [tracker.attrArn] },
      targets: [new targets.LambdaFunction(fn)],
    });
    // THE ASSIGNMENTS AND THE ENDS: the declared source and detail types on the deployment's own bus.
    new events.Rule(this, 'Assignments', {
      eventBus: events.EventBus.fromEventBusName(this, 'OwnBus', busName),
      eventPattern: { source: [t.source], detailType: [t.assignment.detailType, ...t.ends] },
      targets: [new targets.LambdaFunction(fn)],
    });

    new cdk.CfnOutput(this, 'TrackerName', { value: tracker.trackerName, description: 'The tracker the technician app publishes to' });
  }
}
