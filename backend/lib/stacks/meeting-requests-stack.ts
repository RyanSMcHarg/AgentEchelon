/**
 * MeetingRequestsStack (`<prefix>MeetingRequests`): the `meeting-requests` capability (DESIGN-MEETING-REQUESTS).
 *
 * One function, the meeting scheduler, by a fixed name (`meetingSchedulerName`), and the table of the requests it records:
 *  - IT READS ONE GRANT: the declared owner's row of the connector grants table (`dynamodb:LeadingKeys` on the owner's person id),
 *    and decrypts only under that row's encryption context (the owner's person id, the declared connector, `connector-grant`), so a
 *    fault in the scheduler cannot open another person's grant;
 *  - IT RAISES ONE NOTICE, `meeting-requested`, on the admin notice bus, on the raiser path;
 *  - THE TURN PROCESSORS INVOKE IT UNQUALIFIED (`ProcessorAsksTheScheduler`, attached in each `Assistants-*`), which serves a turn's
 *    `availability` and `request` alone; the `console` alias serves the console's `list` and `answer` alone
 *    (`lib/meeting-scheduler.ts`), and is granted to the console route alone.
 */
import { anyConversationTagged, serviceAdminArnOf } from './agent-classification-common';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { CAPABILITY_RESOURCES, EVERY_CLASSIFICATION, RES_PREFIX, STACK_PREFIX, alertEmitterWiring, alertRaiserPath, sayThroughRouterWiring } from './agent-classification-common';
import { grantIssuerRegistry } from '../constructs/trusted-issuers';
import { dataRemovalPolicy } from '../config/environment';
import { meetingRequestsOf, meetingRequestsTableName, type MeetingRequestsConfig } from '../config/meeting-requests';
import { MEETING_SCHEDULER_CONSOLE_ALIAS, meetingSchedulerName } from '../../lambda/src/lib/meeting-tools';
import { MEETING_PERSON_INDEX, MEETING_WAITING_INDEX } from '../../lambda/src/lib/meeting-store';

export interface MeetingRequestsStackProps extends cdk.StackProps {
  config: MeetingRequestsConfig;
  /** The deployment's runtime connectors (`registry.runtime()`), as JSON. */
  connectorsJson: string;
  grants: { table: dynamodb.ITable; key: kms.IKey; oauthClientArn: (connectorId: string) => string };
  /** The admin console's origin, for the notice's link; empty names the view instead. */
  consoleOrigin: string;
  /** Whether `notifications` is declared: an accepted meeting's calendar invitation is handed to its mail function by name. */
  transactionalMail?: boolean;
  /** The app instance, whose conversations' membership a request is checked against. */
  appInstanceArn: string;
}

export class MeetingRequestsStack extends cdk.Stack {
  public readonly scheduler: lambda.IFunction;
  /** The alias the console's meeting requests route invokes, and nothing else does. */
  public readonly consoleAlias: lambda.IAlias;
  public readonly table: dynamodb.ITable;

  constructor(scope: Construct, id: string, props: MeetingRequestsStackProps) {
    super(scope, id, props);
    const cfg = meetingRequestsOf(props.config);
    const functionName = meetingSchedulerName(STACK_PREFIX);

    const table = new dynamodb.Table(this, 'MeetingRequestsTable', {
      // BY A FIXED NAME, which each classification's router reads a request from (`handleMeetingAnswer`) with no reference to this stack.
      tableName: meetingRequestsTableName(RES_PREFIX),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption: dynamodb.TableEncryption.AWS_MANAGED,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
      timeToLiveAttribute: 'expiresAt',
      removalPolicy: dataRemovalPolicy(this),
    });
    // SPARSE: only a waiting request carries `waiting`, so the console lists those without a scan.
    table.addGlobalSecondaryIndex({
      indexName: MEETING_WAITING_INDEX,
      partitionKey: { name: 'waiting', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'start', type: dynamodb.AttributeType.STRING },
    });
    // EVERY REQUEST A PERSON MADE, so offboarding erases them and an export reads them without a scan.
    table.addGlobalSecondaryIndex({
      indexName: MEETING_PERSON_INDEX,
      partitionKey: { name: 'personId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'start', type: dynamodb.AttributeType.STRING },
    });
    this.table = table;

    const logGroup = new logs.LogGroup(this, 'SchedulerLogs', {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: logs.RetentionDays.THREE_MONTHS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const alerts = alertEmitterWiring(this);
    const role = new iam.Role(this, 'SchedulerRole', {
      // On the raiser path: the admin notice bus admits its notices by the path (DESIGN-EVENT-TARGETS 13.2).
      path: alertRaiserPath(),
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: "The meeting scheduler: the declared owner's calendar grant alone, its requests table, and the meeting-requested notice",
    });
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'OwnLogGroupOnly',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [logGroup.logGroupArn],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadsTheOwnersGrantRowAlone',
      actions: ['dynamodb:GetItem'],
      resources: [props.grants.table.tableArn],
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': [cfg.owner] } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'TheGrantsTableEncryptionThroughDynamoDB',
      actions: ['kms:Decrypt', 'kms:DescribeKey'],
      resources: [props.grants.key.keyArn],
      conditions: { StringEquals: { 'kms:ViaService': `dynamodb.${this.region}.amazonaws.com` } },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'OpensTheOwnersGrantAlone',
      actions: ['kms:Decrypt'],
      resources: [props.grants.key.keyArn],
      conditions: {
        StringEquals: {
          'kms:EncryptionContext:personId': cfg.owner,
          'kms:EncryptionContext:connectorId': cfg.connector,
          'kms:EncryptionContext:purpose': 'connector-grant',
        },
      },
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'TheConnectorsOAuthClient',
      actions: ['secretsmanager:GetSecretValue'],
      resources: [props.grants.oauthClientArn(cfg.connector)],
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'RecordsTheRequests',
      actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'],
      resources: [table.tableArn],
    }));
    // THE WAITING REQUESTS are listed through their index alone (`meeting-store.ts`), never by a query of the table itself.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ListsTheWaitingRequests', actions: ['dynamodb:Query'], resources: [`${table.tableArn}/index/${MEETING_WAITING_INDEX}`],
    }));
    // ONE PERSON'S REQUESTS, for their own turn (`my_meetings`): the scheduler names the person the processor gave it, never the model.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadsOnePersonsRequests', actions: ['dynamodb:Query'], resources: [`${table.tableArn}/index/${MEETING_PERSON_INDEX}`],
    }));
    alerts.grant(role, ['meeting-requested', 'meeting-withdrawn-by-customer', 'meeting-cancelled-by-customer']);
    // A REQUEST'S PERSON AND ASSISTANT ARE READ AS MEMBERS of its conversation: a classified conversation's membership alone,
    // bearing the service admin by its exact ARN, never a person.
    const serviceAdmin = serviceAdminArnOf(props.appInstanceArn);
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadsARequestersMembershipInAClassifiedConversation', actions: ['chime:DescribeChannelMembership'],
      resources: [`${props.appInstanceArn}/channel/*`], conditions: anyConversationTagged(),
    }));
    // A TURN'S CLASSIFICATION IS READ FROM ITS CONVERSATION'S TAG, a classified conversation's alone.
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadsAClassifiedConversationsTags', actions: ['chime:ListTagsForResource'],
      resources: [`${props.appInstanceArn}/channel/*`], conditions: anyConversationTagged(),
    }));
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'ReadsItBearingTheServiceAdmin', actions: ['chime:DescribeChannelMembership'], resources: [serviceAdmin],
    }));
    // AN ANSWER IS HANDED TO THE ROUTER of the request's classification, by name at call time, with the request id alone.
    const routers = sayThroughRouterWiring(this, EVERY_CLASSIFICATION, ['workflows', 'notices'], { resolvesPrimary: false });
    for (const st of routers.statements) role.addToPolicy(st);

    const fn = new lambdaNodeJs.NodejsFunction(this, 'Scheduler', {
      functionName,
      entry: 'lambda/src/meeting-scheduler.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      role,
      logGroup,
      memorySize: 256,
      // Two vendor calls of at most five seconds each, and the table.
      timeout: cdk.Duration.seconds(20),
      environment: {
        ...alerts.env,
        ...routers.env,
        MEETING_REQUESTS: JSON.stringify(cfg),
        // ITS OWN CONNECTOR ALONE, the one that holds the owner's grant: the whole declaration took the environment past Lambda's 4 KB.
        CONNECTORS: ownConnectorJson(props.connectorsJson, cfg.connector),
        GRANTS_TABLE: props.grants.table.tableName,
        GRANTS_KEY_ARN: props.grants.key.keyArn,
        CONNECTOR_SECRET_PREFIX: RES_PREFIX,
        MEETING_REQUESTS_TABLE: table.tableName,
        CONSOLE_ORIGIN: props.consoleOrigin,
        SERVICE_ADMIN_ARN: serviceAdmin,
      },
      bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
      description: "Meeting requests: the declared owner's free starts, and the requests customers make for them",
    });
    // The router of a request's classification is found through the registry.
    grantIssuerRegistry(fn);
    // AN ACCEPTED MEETING'S INVITATION is handed to the mail function by its fixed name, where the deployment sends email.
    if (props.transactionalMail) {
      fn.addEnvironment('TRANSACTIONAL_MAIL_FUNCTION', CAPABILITY_RESOURCES.transactionalMail);
      role.addToPolicy(new iam.PolicyStatement({
        sid: 'HandsTheInvitationToNotifications',
        actions: ['lambda:InvokeFunction'],
        // ITS OWN ALIAS ALONE: the mail function sends a meeting invitation through it, and nothing else.
        resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${CAPABILITY_RESOURCES.transactionalMail}:meeting`],
      }));
    }
    this.scheduler = fn;
    this.consoleAlias = new lambda.Alias(this, 'SchedulerConsoleAlias', { aliasName: MEETING_SCHEDULER_CONSOLE_ALIAS, version: fn.currentVersion });
  }
}

/** The declared connectors, as the scheduler's environment carries them: the one it reads the owner's calendar through, alone. */
export function ownConnectorJson(connectorsJson: string, id: string): string {
  const own = (JSON.parse(connectorsJson) as Array<{ id?: string }>).filter((c) => c.id === id);
  if (own.length !== 1) throw new Error(`meetingRequests.connector: no declared connector is "${id}"`);
  return JSON.stringify(own);
}
