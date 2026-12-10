/**
 * CONNECTORS (`<prefix>Connectors`, capability `connectors`, Interaction): the connector runtime.
 *
 * What is built here follows from the declared connectors (`connectors` in `deploy.config.json`,
 * `lib/config/connectors.ts`), and nothing else is:
 *
 *  - THE EVENT RECEIVER, when a connector subscribes to vendor events (K5): one function, its replay
 *    table, its dead-letter queue, and one EventBridge rule per subscribing connector on the partner event
 *    bus of the source the connector declares (`eventSource`, referenced by name: the bus exists once the
 *    operator associates the vendor's partner event source with it, before the deploy). Each rule's
 *    pattern is the declared source and the subscribed event types (`connectorEventPattern`), and its one
 *    target is the receiver, with a retry policy and the dead-letter queue. The receiver's resource policy
 *    admits those rules alone (`SourceArn`). The function checks the source again, records each vendor
 *    event id once, resolves the people an event names through `Identities` (never by email, K2), admits
 *    them at the connector's classification (K4), and publishes the event as an `ae.connector` fact on the
 *    default bus. No vendor reaches an HTTP route.
 *  - PER-PERSON GRANTS, when a connector takes them (K3): the grants key (a customer managed KMS key), the
 *    grants table keyed by person id, the person's own link and revoke routes on `PersonApi`, and the
 *    revoker, which offboarding invokes for a person's grants and a daily schedule runs as the backstop.
 *
 * ── WHAT EACH FUNCTION HOLDS, AND NOTHING MORE (the boundary row: E13, K3) ──────────────────────
 *
 *  - The receiver: `PutItem`, `GetItem`, `UpdateItem` and `DeleteItem` on its replay table; `SendMessage`
 *    on its dead-letter queue; no secret; `events:PutEvents` for the `ae.connector` source only; the directory
 *    reads a clearance needs (`Identities` `GetItem`/`Query`, `DescribeAppInstanceUser`, the pools' groups);
 *    and, when a subscribing connector's `personIssuer` is `provisioned-only`, `lambda:InvokeFunction` on
 *    the connector subject provisioner (Identity) alone, which pre-assigns a person it names (P-13); and, when a
 *    connector declares the alarms that page its vendor's services (`services`), `cloudwatch:DescribeAlarms` on
 *    exactly those alarm ARNs, the read that confirms the alarm a record is linked to (ADR-069 decision 13). It
 *    holds no write on `Identities` itself.
 *  - The grant routes: their table's item reads and writes; `kms:Encrypt`/`kms:Decrypt` on the grants key
 *    for the grant encryption context only; the OAuth client secret of each connector that takes grants.
 *  - The revoker: the same table and key, `Decrypt` only; the OAuth client secrets; `events:PutEvents` for
 *    `ae.alert` only.
 *
 * None of them holds any `chime:*` action: a connector posts nothing and changes no membership. Opening
 * a conversation for an event is **NOT BUILT**. `test/connectors-hold-only-their-own-reach.test.ts` pins
 * this, and `scripts/deny-test-connector-boundary.mjs` checks it against the deployed roles.
 *
 * Secrets are created by the operator, never by this stack, so a teardown never deletes a vendor
 * credential (`connectorSecretNames`).
 */
import * as path from 'path';
import { conversationCreatorName } from '../constructs/conversation-creator';
import { DIRECT_OPEN_ALIAS } from '../../lambda/src/lib/creator-callers';
import { directoryParamName } from '../../lambda/src/lib/runtime-directory';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import { functionLogsBoundary, inThisAccount, permissionsBoundary } from '../constructs/permissions-boundary';
import { deploymentPools } from '../constructs/directory-access';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as lambdaDestinations from 'aws-cdk-lib/aws-lambda-destinations';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { alarmToAdmins } from '../constructs/admin-alarm-action';
import { RelayIdentities, attachRelayedTurnReads } from '../constructs/relayed-transports';
import { CALL_ROUTE_ROW_ATTRIBUTES, LEG_CONSENT_ATTRIBUTES, ROOM_LIST_ATTRIBUTES, SMS_OPT_OUT_ATTRIBUTES, VENDORS, declaredServiceAlarms, deploymentRelayTransports, connectorEventPattern, connectorSecretNames, telephonyKeyPrefixes, twilioSenderArn, twilioSenderFunctionName, type ConnectorConfig, type VendorDefinition } from '../config/connectors';
import { dataRemovalPolicy } from '../config/environment';
import { sharedOriginsEnv } from '../config/app-origins';
import { connectorsOf } from '../constructs/connectors';
import { SURFACE_PRESS_PATH, SURFACE_VENDOR_LINK_PATH, VENDOR_OFFER_PREFIX, connectorClassificationOf, notificationBridgeRoleName, connectorSenderFunctionName, connectorTaskRoleName, connectorVendorLinkRoleName, personGrantsTablePrefix, surfaceDeletesQueueName, surfaceLinkTableName, surfaceLinkableConnectors, surfaceSenderFunctionName } from '../config/connectors';
import type { ConnectorSenderConfig } from '../../lambda/src/connector-sender';
import { SENDER_ROUTER_ALIAS } from '../../lambda/src/lib/connectors/send-record';
import { tagRouterTarget } from '../constructs/router-boundary';
import { STEP_UP_ROW_PREFIXES } from '../../lambda/src/lib/relayed-step-up';
import { TWILIO_SENDER_ALIASES, placedLegKey, textsKey, twilioSenderAliasArn, verifyCallsKey } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import type { SenderConfig as TwilioSenderConfig } from '../../lambda/src/twilio-sender';
import { contactCenterCallWiring, contactCenterTaskStatements, contactCentersAt } from '../constructs/contact-center-grants';
import { routerIntegrationsParameter } from '../../lambda/src/lib/router/router-integrations';
import { uploadsPrefix } from '../../lambda/src/lib/conversation-files';
import { grantAccountStateRead, grantDirectoryRead, scimDirectoryDeclared, scimDirectoryTableName } from '../constructs/directory-access';
import { grantIssuerRegistry, issuersOf } from '../constructs/trusted-issuers';
import { guestSettingsOf, isProvisionedOnly } from '../config/issuers';
import { RouteTableApi, type RouteSource, type RouteSpec } from '../constructs/http-api';
import { templateFamilyPrefix, templatePointerName } from '../../lambda/src/lib/template-store';
import { SURFACE_REFUSAL_TEMPLATE } from '../../lambda/src/lib/client-surface/refusal-lines';
import { INSTANCE_NAME, RES_PREFIX, SHARED_SSM, SSM_ROOT, STACK_PREFIX, alertEmitterWiring, alertRaiserPath, archivedChannelReadOnlyDeny, ownInstanceFunctions, projectedRowReadConditions, routerArnKey, routerFunctionPattern, routerRoleName } from './agent-classification-common';
import { CALL_RECORD_ALIAS } from '../../lambda/src/lib/call-record-callers';
import { TWILIO_DELIVERY_KINDS, type TwilioIngressConfig } from '../../lambda/src/twilio-ingress';
import { SLACK_DELIVERY_KINDS } from '../../lambda/src/lib/connectors/slack-delivery';
import { ZOOM_DELIVERY_KINDS } from '../../lambda/src/zoom-ingress';
import { HANDSHAKE_ALIAS } from '../../lambda/src/connector-person-vend';
import { SURFACE_SENDER_ALIASES } from '../../lambda/src/surface-sender';
import { refKey } from '../../lambda/src/lib/client-surface/surface';
import { bridgeOnlyQueue } from '../constructs/bridge-only-queue';
import { SLACK_QUEUE_RETENTION_DAYS } from '../../lambda/src/lib/connectors/person-vend';

/**
 * THE PERSON VEND BUNDLES ITS OWN AWS SDK AND SMITHY PACKAGES. It signs its Chime SDK requests itself (`@smithy/signature-v4`,
 * `connector-person-vend.ts`), and the app's `sdkV3ExcludeSmithyPackages` flag would leave that package to the Lambda runtime,
 * which does not ship it: the vend failed to load on every invoke on dev, so every Slack URL check was refused as
 * `handshake-unverified` (`the-person-vend-bundles-what-it-imports.test.ts`).
 */
export const PERSON_VEND_BUNDLING = { bundleAwsSDK: true } as const;
import { SLACK_WATCH_FAMILY, STATUS_MESSAGE_FAMILY } from '../../lambda/src/lib/connectors/slack-keys';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { relayArnFor } from '../../lambda/src/lib/relayed-message';
import { VENDOR_OUTBOUND } from '../../lambda/src/lib/connectors/outbound';

/** What a relay does in a conversation: reads a member's membership, and posts what they said elsewhere. */
const RELAY_ACTIONS = ['chime:SendChannelMessage', 'chime:DescribeChannelMembership'];

/**
 * THE PATH EVERY CONNECTOR RECEIVER'S ROLE IS CREATED AT, in every deployment in the account. The default bus's policy admits
 * `ae.connector` from roles at this path alone (`connectorFactPublishersOnly`); a path is fixed when a role is created and no
 * session tag can claim it, and every deployment's statement admits the same path, so two deployments in one account refuse
 * nobody's receiver.
 */
export const CONNECTOR_RECEIVER_ROLE_PATH = '/ae-connector-receiver/';

/** The source the receiver publishes vendor events under. Mirrors `CONNECTOR_SOURCE` in the handler. */
export const CONNECTOR_EVENT_SOURCE = 'ae.connector';

/**
 * How the receiver is retried. EventBridge retries a delivery the Lambda service refuses (throttling, a
 * service error) for up to a day; Lambda retries an invocation the function fails (it throws) twice. What
 * neither delivers lands in the dead-letter queue, kept for fourteen days.
 */
export const CONNECTOR_EVENT_RETRY = { targetRetryAttempts: 8, maxEventAgeHours: 24, functionRetryAttempts: 2, dlqRetentionDays: 14 } as const;

/** The grant revoker's function name: named, because offboarding (Identity) invokes it and deploys first. */
export function connectorGrantsFunctionName(resourcePrefix: string = RES_PREFIX): string {
  return `${resourcePrefix}-connector-grant-revoker`;
}

export interface ConnectorsStackProps extends cdk.StackProps {
  appInstanceArn: string;
  /** This deployment's own pool, or `''` when the registry declares none. */
  selfPoolId: string;
  /** `Identities` (Identity): read, never written. */
  identities: { tableName: string; tableArn: string };
  /** The role offboarding runs on (Identity), granted the revoker's invoke here, beside the function. */
  offboardingRoleArn: string;
  /**
   * The connector subject provisioner (Identity), when a subscribing connector names a `provisioned-only`
   * `personIssuer` (P-13, V8): the receiver invokes it to pre-assign a person it names.
   */
  subjectProvisioner?: lambda.IFunction;
  /**
   * The apps subject provisioner (Identity), when an app connector declares `createsPeople`: the receiver invokes it to make a person
   * its app names known, as their first sign-in would (DESIGN-EVENT-TARGETS section 14.5).
   */
  appsProvisioner?: lambda.IFunction;
  /** The deployment's classifications: each one's relay is built here when a declared connector's vendor relays a transport. */
  classifications?: readonly string[];
  /** The channel flow's role, granted the read of a relayed turn's membership when a declared connector relays a transport. */
  channelFlowRole?: iam.IRole;
  /** The conversation management function's role (Conversations), granted the release of a twilio connector's keys and its hang-up. */
  conversationManagementRole?: iam.IRole;
  /**
   * The template store (Conversations' profile bucket): a person vend reads its own classification's surface-refusal wording
   * there, and nothing else of it. Absent, the vend says the shipped lines.
   */
  templateBucket?: { bucketName: string; bucketArn: string };
}

/**
 * A CONVERSATION THAT CARRIES TEXTS AND CALLS RELEASES ITS ROUTES AND LEGS when a member leaves and when it archives
 * (`releaseTelephonyKeys`, DESIGN-TELEPHONY section 7): a read of the room's row and of each key's item, and the delete of a key's
 * item, on the leading keys of the twilio connectors' own classifications' `sms-route` and `call-leg` items alone; and a live leg is
 * hung up (or a phone participant muted) first through that connector's sender, with its salt alone. The role holds no auth token.
 * Attached to the conversation management role from this stack, so a deployment with no twilio connector leaves that role without it.
 */
function attachTelephonyKeyReleases(scope: cdk.Stack, role: iam.IRole, appInstanceArn: string, carriers: readonly ConnectorConfig[]): void {
  const keys = telephonyKeyPrefixes(carriers);
  if (!keys.length) return;
  const table = ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.channelContextArn);
  new iam.Policy(scope, 'ConversationManagementReleasesTelephonyKeys', {
    roles: [role],
    statements: [
      // A LEG IS HUNG UP OR MUTED THROUGH ITS CONNECTOR'S SENDER, which holds the token, by the sender's `conversation` alias alone.
      new iam.PolicyStatement({
        sid: 'HangUpALegThroughItsConnectorsSender',
        actions: ['lambda:InvokeFunction'],
        resources: carriers.map((c) => twilioSenderAliasArn(twilioSenderArn(scope, RES_PREFIX, c.id), 'conversation')),
      }),
      new iam.PolicyStatement({
        sid: 'TheConnectorsSaltAlone',
        actions: ['secretsmanager:GetSecretValue'],
        resources: carriers.map((c) => `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${RES_PREFIX}/connector/${c.id}/ingress-salt-??????`),
      }),
      // A ROOM'S ROW AND ITS KEYS' ITEMS ALONE: a conversation's row of this app instance, and the twilio connectors' own keys.
      new iam.PolicyStatement({
        sid: 'ReadARoomsTelephonyKeys', actions: ['dynamodb:GetItem'], resources: [table],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${appInstanceArn}/channel/*`, ...keys] } },
      }),
      new iam.PolicyStatement({
        sid: 'ReleaseOneTelephonyKey',
        actions: ['dynamodb:DeleteItem'],
        resources: [table],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': keys } },
      }),
      // AND THE KEY LEAVES ITS ROOM'S OWN LIST, so a leaver's route frees at once (`releaseRefWatch`'s conditional write): an update
      // of a conversation's row of this app instance that names only `watchedRefs` and `updatedAt`, returning nothing.
      new iam.PolicyStatement({
        sid: 'TakeAKeyOffItsRoomsList',
        actions: ['dynamodb:UpdateItem'],
        resources: [table],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${appInstanceArn}/channel/*`] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...ROOM_LIST_ATTRIBUTES] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
    ],
  });
}

/** What a connector's runtime may do at all; its inline policy names which resources. */
const RUNTIME_BOUNDARY_ACTIONS = [
  'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:Scan', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem',
  'kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:DescribeKey',
  'secretsmanager:GetSecretValue', 'events:PutEvents', 'sqs:SendMessage',
  'cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsers',
  'chime:DescribeAppInstanceUser', 'ssm:GetParameter', 'cloudwatch:DescribeAlarms',
];

export class ConnectorsStack extends cdk.Stack implements RouteSource {
  readonly routes: RouteSpec[] = [];
  /** The receiver, present when a connector subscribes to events. */
  readonly ingestFunction?: lambda.IFunction;
  /** One rule per subscribing connector, on its partner event bus. */
  readonly eventRules: events.Rule[] = [];
  /** The grant revoker, present when a connector takes per-person grants. */
  readonly grantRevoker?: lambda.IFunction;
  /** The per-person grants table and its key, where a connector takes grants: the meeting scheduler reads its owner's row. */
  readonly grants?: { table: dynamodb.ITable; key: kms.IKey; oauthClientArn: (connectorId: string) => string };

  constructor(scope: Construct, id: string, props: ConnectorsStackProps) {
    super(scope, id, props);
    const registry = connectorsOf(this);
    const runtime = JSON.stringify(registry.runtime());
    // EACH CLASSIFICATION'S RELAY, where a declared connector's vendor relays a transport (`transports`, a twilio connector's texts
    // and calls), and the channel flow's read of a relayed turn's membership. A connector relaying nothing builds neither.
    if (deploymentRelayTransports({ emailReplies: false, connectors: registry.entries }).length && props.classifications?.length) {
      new RelayIdentities(this, 'RelayIdentities', { appInstanceArn: props.appInstanceArn, classifications: props.classifications });
      if (props.channelFlowRole) attachRelayedTurnReads(this, { role: props.channelFlowRole, appInstanceArn: props.appInstanceArn, classifications: props.classifications });
    }
    if (props.conversationManagementRole) {
      attachTelephonyKeyReleases(this, props.conversationManagementRole, props.appInstanceArn, registry.entries.filter((c) => c.vendor === 'twilio' && c.telephony));
    }
    const removalPolicy = dataRemovalPolicy(this);
    const secretArn = (name: string) => `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${name}-??????`;
    const basic = iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole');
    const bundling = { minify: false, forceDockerBundling: false };
    /** Each sending connector's sender version, behind its `router` alias, which the router's grant names (`routerIntegrations`). */
    let senderVersions = new Map<string, string>();

    // ── THE CONNECTOR RUNTIME'S BOUNDARY (STACKS.md "Permissions boundaries") ──────────────────────────
    //
    // One boundary over the receiver, the grant routes and the revoker. It allows the services the runtime
    // uses, and whatever their grants grow to, it denies: every Amazon Chime SDK action but reading whether a
    // person exists (no connector holds a conversation's channel actions); every secret but this deployment's
    // connectors' own; and every write to `Identities`, which only the exchange and offboarding write.
    let runtimeBoundaryPolicy: iam.ManagedPolicy | undefined;
    const runtimeBoundary = (): iam.ManagedPolicy => runtimeBoundaryPolicy ??= (() => {
      const ownSecrets = `arn:aws:secretsmanager:${this.region}:${this.account}:secret:${RES_PREFIX}/connector/*`;
      return permissionsBoundary(this, 'ConnectorRuntimeBoundary',
        'The boundary of the connector runtime: its own secrets and grants, no conversation, and no Identities write', [
          functionLogsBoundary(),
          new iam.PolicyStatement({
            sid: 'BoundaryTheServicesTheRuntimeUses',
            actions: RUNTIME_BOUNDARY_ACTIONS,
            resources: inThisAccount(RUNTIME_BOUNDARY_ACTIONS, { pools: deploymentPools(this, props.selfPoolId) }),
          }),
          new iam.PolicyStatement({ sid: 'BoundaryTheRuntimesInvokes', actions: ['lambda:InvokeFunction'], resources: ['*'] }),
          new iam.PolicyStatement({
            sid: 'BoundaryOnlyItsOwnConnectorsSecrets',
            effect: iam.Effect.DENY,
            actions: ['secretsmanager:GetSecretValue'],
            notResources: [ownSecrets],
          }),
          new iam.PolicyStatement({
            sid: 'BoundaryNeverWritesIdentities',
            effect: iam.Effect.DENY,
            actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'],
            resources: [props.identities.tableArn],
          }),
        ]);
    })();

    // ── THE EVENT RECEIVER ──────────────────────────────────────────────────────────────────────
    const subscribing = registry.subscribing();
    if (subscribing.length) {
      // ONE ITEM PER VENDOR EVENT ID, expiring after the replay window (`REPLAY_WINDOW_SECONDS`).
      const replayTable = new dynamodb.Table(this, 'ConnectorReplayTable', {
        partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        timeToLiveAttribute: 'ttl',
        removalPolicy,
      });
      // WHAT NO RETRY DELIVERED: the rule's undeliverable events and the function's failed invocations.
      const dlq = new sqs.Queue(this, 'ConnectorEventsDlq', {
        encryption: sqs.QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        retentionPeriod: cdk.Duration.days(CONNECTOR_EVENT_RETRY.dlqRetentionDays),
      });
      const ingestRole = new iam.Role(this, 'ConnectorEventReceiverRole', {
        path: CONNECTOR_RECEIVER_ROLE_PATH,
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        permissionsBoundary: runtimeBoundary(),
        managedPolicies: [basic],
        inlinePolicies: {
          ReplayRecord: new iam.PolicyDocument({
            statements: [new iam.PolicyStatement({
              actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'],
              resources: [replayTable.tableArn],
            })],
          }),
          ConnectorEvents: new iam.PolicyDocument({
            statements: [new iam.PolicyStatement({
              actions: ['events:PutEvents'],
              resources: [`arn:aws:events:${this.region}:${this.account}:event-bus/default`],
              conditions: { StringEquals: { 'events:source': [CONNECTOR_EVENT_SOURCE] } },
            })],
          }),
        },
      });
      // THE ALARMS THE CONNECTORS DECLARE FOR THEIR VENDORS' SERVICES (ADR-069 decision 13), read by exact ARN and nothing else: the
      // receiver confirms a record's alarm is in ALARM before it links it. CloudWatch authorizes a call naming its alarms against each
      // alarm's own ARN; the receiver asks for metric alarms by name alone, so no listing or composite read (`*`) is needed.
      const declaredAlarms = declaredServiceAlarms(subscribing);
      if (declaredAlarms.length) {
        ingestRole.attachInlinePolicy(new iam.Policy(this, 'ConnectorEventReceiverAlarmRead', {
          statements: [new iam.PolicyStatement({ sid: 'ReadTheDeclaredAlarms', actions: ['cloudwatch:DescribeAlarms'], resources: declaredAlarms })],
        }));
      }
      const ingest = new lambdaNodeJs.NodejsFunction(this, 'ConnectorEventReceiver', {
        entry: path.join(__dirname, '../../lambda/src/connector-ingest.ts'),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(15),
        memorySize: 256,
        role: ingestRole,
        // A thrown invocation (the replay store or the bus did not answer) is retried, then kept here.
        retryAttempts: CONNECTOR_EVENT_RETRY.functionRetryAttempts,
        deadLetterQueue: dlq,
        environment: {
          // THE CONNECTORS IT RECEIVES FOR, and no other: an event is matched to a subscribing connector by its source alone
          // (`connectorOf`, connector-ingest.ts), so a surface's channel bindings and grants never ride in this function's environment,
          // which Lambda holds to 4 KB.
          CONNECTORS: JSON.stringify(registry.runtime().filter((c) => subscribing.some((s) => s.id === c.id))),
          REPLAY_TABLE: replayTable.tableName,
          ALERT_INSTANCE: INSTANCE_NAME,
        },
        bundling,
      });
      // A named person's clearance, through the directory: `Identities` read-only, and each issuer's groups.
      grantDirectoryRead(ingest, {
        appInstanceArn: props.appInstanceArn,
        userPoolId: props.selfPoolId,
        poolReads: ['cognito-idp:AdminListGroupsForUser'],
        identities: props.identities,
      });
      // WHETHER A NAMED PERSON MAY STILL SIGN IN, asked of their issuers' pools before they are admitted
      // (`accountStateOfPerson`; SPEC-CREDENTIAL-EXCHANGE §4b).
      grantAccountStateRead(this, ingest, props.selfPoolId);
      // A NAMED PERSON OF A PROVISIONED-ONLY ISSUER IS PRE-ASSIGNED, through the one provisioner this role may invoke.
      if (props.subjectProvisioner) {
        const namespaces = [...new Set(subscribing.map((c) => c.personIssuer).filter((i): i is string => !!i && isProvisionedOnly(issuersOf(this).byId(i))))];
        props.subjectProvisioner.grantInvoke(ingest);
        ingest.addEnvironment('PROVISION_FUNCTION_NAME', props.subjectProvisioner.functionName);
        ingest.addEnvironment('PROVISION_NAMESPACES', JSON.stringify(namespaces));
      }
      // A PERSON THE DEPLOYMENT'S OWN APP NAMES IS MADE KNOWN, through the apps provisioner alone, for its createsPeople connectors' issuers.
      if (props.appsProvisioner) {
        const early = [...new Set(subscribing.filter((c) => c.vendor === 'app' && c.createsPeople === true).map((c) => c.personIssuer)
          .filter((i): i is string => !!i && !isProvisionedOnly(issuersOf(this).byId(i))))];
        props.appsProvisioner.grantInvoke(ingest);
        ingest.addEnvironment('APP_PERSON_FUNCTION_NAME', props.appsProvisioner.functionName);
        ingest.addEnvironment('APP_PERSON_NAMESPACES', JSON.stringify(early));
      }
      this.ingestFunction = ingest;
      // THE SECOND LAYER (ADR-069 decision 2, tenet D3): on the default bus, `ae.connector` is put by a connector receiver alone.
      connectorFactPublishersOnly(this);

      // THE RECEIVER'S RECORD, named where the router reads it (DESIGN-EVENT-TARGETS 11.2, 11.3): a person or a conversation in a
      // connector fact is trusted only where this record, which no other principal writes, says the same.
      new ssm.StringParameter(this, 'ConnectorReplayTableNameParam', {
        parameterName: CONNECTOR_REPLAY_TABLE_PARAM,
        stringValue: replayTable.tableName,
        description: 'The connector receiver\'s replay table, whose published records a consumer of connector facts verifies against',
      });

      // ONE RULE PER SUBSCRIBING CONNECTOR, on its vendor's partner event bus, pinned to its declared source.
      // `targets.LambdaFunction` adds the receiver's resource policy for this rule's ARN alone.
      for (const c of subscribing) {
        // THE APP'S OWN BUS (WT84): created here, and its policy is the trust boundary, so only the app's principal puts on it.
        // AN AWS SERVICE'S OWN EVENTS (Amazon Connect's contact events) arrive on the account's default bus, and the rule's
        // pattern names the connector's one instance (`connectorEventPattern`).
        const bus = c.vendor === 'app'
          ? appEventBus(this, c.id, c.eventSource as string, c.appPrincipal as string | string[])
          : (VENDORS as Record<string, VendorDefinition>)[String(c.vendor)]?.eventSource?.defaultBus
            ? events.EventBus.fromEventBusName(this, `DefaultBus-${c.id}`, 'default')
            : events.EventBus.fromEventBusName(this, `PartnerBus-${c.id}`, c.eventSource as string);
        const pattern = connectorEventPattern(c);
        const rule = new events.Rule(this, `ConnectorEvents-${c.id}`, {
          description: `The ${c.vendor} events connector ${c.id} subscribes to, from its partner event source`,
          eventBus: bus,
          eventPattern: {
            source: pattern.source,
            detailType: pattern['detail-type'],
            ...(pattern.detail ? { detail: pattern.detail } : {}),
          },
        });
        rule.addTarget(new targets.LambdaFunction(ingest, {
          deadLetterQueue: dlq,
          retryAttempts: CONNECTOR_EVENT_RETRY.targetRetryAttempts,
          maxEventAge: cdk.Duration.hours(CONNECTOR_EVENT_RETRY.maxEventAgeHours),
        }));
        this.eventRules.push(rule);
      }
      // EACH SENDING CONNECTOR'S SENDER (ADR-069 decision 6), beside the receiver whose table holds its send records.
      senderVersions = connectorSenders(this, { appInstanceArn: props.appInstanceArn, replayTable, sending: registry.sending(), bundling });

      // AN EVENT NO RETRY DELIVERED is an operator's to read: the queue holds it, and this alarm says so to the admins.
      const undelivered = new cloudwatch.Alarm(this, 'ConnectorEventsDlqAlarm', {
        alarmName: `${this.stackName}-connector-events-undelivered`,
        alarmDescription: 'A vendor event reached its connector rule and was not processed after every retry; it is kept in the '
          + 'connector events dead-letter queue. See docs/specs/communication/SPEC-CONNECTORS.md.',
        metric: dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarmToAdmins(undelivered, 'ConnectorDeliveryAlarms', 'Connectors: an event or a message was not delivered');
    }

    // ── PER-PERSON GRANTS ───────────────────────────────────────────────────────────────────────
    const withGrants = registry.withGrants();
    if (withGrants.length) {
      const key = new kms.Key(this, 'ConnectorGrantsKey', {
        description: 'Encrypts the per-person connector grants and their table',
        enableKeyRotation: true,
        removalPolicy,
      });
      const grantsTable = new dynamodb.Table(this, 'ConnectorGrantsTable', {
        partitionKey: { name: 'personId', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'connectorId', type: dynamodb.AttributeType.STRING },
        billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
        encryption: dynamodb.TableEncryption.CUSTOMER_MANAGED,
        encryptionKey: key,
        removalPolicy,
      });
      const oauthSecrets = withGrants.map((c) => secretArn(connectorSecretNames(RES_PREFIX, c.id).oauthClient));
      /** The table's own encryption, used by DynamoDB on the caller's behalf, and only through DynamoDB. */
      const tableKeyUse = new iam.PolicyStatement({
        actions: ['kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:DescribeKey'],
        resources: [key.keyArn],
        conditions: { StringEquals: { 'kms:ViaService': `dynamodb.${this.region}.amazonaws.com` } },
      });
      /** The grant's own ciphertext: only under the grant encryption context (`lib/connector-grants.ts`). */
      const grantSeal = (actions: string[]) => new iam.PolicyStatement({
        actions,
        resources: [key.keyArn],
        conditions: { StringEquals: { 'kms:EncryptionContext:purpose': 'connector-grant' } },
      });

      const routesRole = new iam.Role(this, 'ConnectorGrantRoutesRole', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        permissionsBoundary: runtimeBoundary(),
        managedPolicies: [basic],
        inlinePolicies: {
          Grants: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem'],
                resources: [grantsTable.tableArn],
              }),
              tableKeyUse,
              grantSeal(['kms:Encrypt', 'kms:Decrypt']),
              new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: oauthSecrets }),
            ],
          }),
        },
      });
      const routesFn = new lambdaNodeJs.NodejsFunction(this, 'ConnectorGrantRoutes', {
        entry: path.join(__dirname, '../../lambda/src/connector-grant-routes.ts'),
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(20),
        memorySize: 256,
        role: routesRole,
        environment: {
          CONNECTORS: runtime,
          GRANTS_TABLE: grantsTable.tableName,
          GRANTS_KEY_ARN: key.keyArn,
          CONNECTOR_SECRET_PREFIX: RES_PREFIX,
          APP_INSTANCE_ARN: props.appInstanceArn,
          ALLOWED_ORIGIN: sharedOriginsEnv(this),
        },
        bundling,
      });
      // The caller is the person the edge resolved, read through the registry.
      grantIssuerRegistry(routesFn);

      const alerts = alertEmitterWiring(this);
      const revokerRole = new iam.Role(this, 'ConnectorGrantRevokerRole', {
        // On the raiser path: the admin notice bus admits its notices by the path (DESIGN-EVENT-TARGETS 13.2).
        path: alertRaiserPath(),
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        permissionsBoundary: runtimeBoundary(),
        managedPolicies: [basic],
        inlinePolicies: {
          Grants: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ['dynamodb:Query', 'dynamodb:Scan', 'dynamodb:DeleteItem', 'dynamodb:UpdateItem'],
                resources: [grantsTable.tableArn],
              }),
              tableKeyUse,
              grantSeal(['kms:Decrypt']),
              new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: oauthSecrets }),
            ],
          }),
        },
      });
      alerts.grant(revokerRole, ['connector-grant-unrevoked']);
      const revoker = new lambdaNodeJs.NodejsFunction(this, 'ConnectorGrantRevoker', {
        entry: path.join(__dirname, '../../lambda/src/connector-grant-revoker.ts'),
        handler: 'handler',
        functionName: connectorGrantsFunctionName(),
        runtime: lambda.Runtime.NODEJS_20_X,
        // Each grant is up to three vendor calls with backoff; a person holds one per connector.
        timeout: cdk.Duration.minutes(2),
        memorySize: 256,
        role: revokerRole,
        environment: {
          ...alerts.env,
          CONNECTORS: runtime,
          GRANTS_TABLE: grantsTable.tableName,
          GRANTS_KEY_ARN: key.keyArn,
          CONNECTOR_SECRET_PREFIX: RES_PREFIX,
        },
        bundling,
      });
      this.grantRevoker = revoker;
      this.grants = { table: grantsTable, key, oauthClientArn: (id) => secretArn(connectorSecretNames(RES_PREFIX, id).oauthClient) };
      // THE BACKSTOP (tenet D6): offboarding's call is primary; the sweep retries what the vendor refused.
      new events.Rule(this, 'ConnectorGrantRevokeSweep', {
        description: 'Backstop: retry every connector grant whose revocation at the vendor has not succeeded',
        schedule: events.Schedule.rate(cdk.Duration.days(1)),
        targets: [new targets.LambdaFunction(revoker)],
      });
      // OFFBOARDING'S INVOKE, on this one function, granted here beside it.
      const offboarding = iam.Role.fromRoleArn(this, 'ImportedOffboardingRole', props.offboardingRoleArn, { mutable: true });
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [revoker.functionArn] }));

      const grantThrottle = { rate: 5, burst: 10 };
      this.routes.push(
        { api: 'person', method: 'GET', path: '/connectors/grants', handler: routesFn, capability: 'connectors', throttle: grantThrottle },
        { api: 'person', method: 'POST', path: '/connectors/{connectorId}/grant/start', handler: routesFn, capability: 'connectors', throttle: grantThrottle },
        { api: 'person', method: 'POST', path: '/connectors/{connectorId}/grant', handler: routesFn, capability: 'connectors', throttle: grantThrottle },
        { api: 'person', method: 'DELETE', path: '/connectors/{connectorId}/grant', handler: routesFn, capability: 'connectors', throttle: grantThrottle },
      );
    }

    // ── INGRESSAPI: A TWILIO CONNECTOR'S SIGNED WEBHOOKS (ADR-056, SPEC-TELEPHONY FR2, FR11, FR12) ─────────────────────
    //
    // One function per twilio connector, under the runtime boundary, behind `POST /twilio/<id>/<kind>` with no authorizer:
    // the handler verifies the request's own signature before it reads anything (`twilio-ingress.ts`). It reads its auth
    // token from the connector's one secret, which the operator stores and no stack creates or deletes; its kill switch; and
    // the abuse-controls table's name. It writes the table's ingress rows alone (`ingress-ip#`, `ingress-caller#`,
    // `ingress-once#`), each the salted hash of what it counts, never an address or a number.
    const twilio = registry.entries.filter((c) => c.vendor === 'twilio');
    // EVERY INGRESS ROUTE, each only where a connector of its vendor is declared: Twilio's below, then Slack's and Zoom's.
    const ingressRoutes: RouteSpec[] = [];
    if (twilio.length) {
      const parameterArn = (name: string) => `arn:aws:ssm:${this.region}:${this.account}:parameter${name}`;
      const abuseTableArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.abuseControlsArn);
      const channelContextArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextArn);
      const preferencesArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.userProfileArn);
      const preferencesName = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.userProfileName);
      const appUrl = String(this.node.tryGetContext('appUrl') || '');
      for (const c of twilio) {
        const killSwitch = twilioIngressKillSwitchParameter(c.id);
        new ssm.StringParameter(this, `TwilioIngressKillSwitch-${c.id}`, {
          parameterName: killSwitch,
          description: `Pauses the Twilio webhooks of connector "${c.id}": {"paused": true|false, "changedBy", "changedAt", "reason"}`,
          // CONSTANT, so a redeploy never resets a switch an operator has set.
          stringValue: JSON.stringify({ paused: false, changedBy: 'deploy', changedAt: 'initial' }),
        });
        // THE CALL BREAKER (`call-limits.ts`): `open` refuses every new call on this connector until an operator closes it.
        const breaker = twilioCallBreakerParameter(c.id);
        new ssm.StringParameter(this, `TwilioCallBreaker-${c.id}`, {
          parameterName: breaker,
          description: `Opens the call breaker of connector "${c.id}": "open" refuses every new call, "closed" applies the declared limits`,
          // CONSTANT, so a redeploy never resets a breaker an operator has opened.
          stringValue: 'closed',
        });
        const salt = new secretsmanager.Secret(this, `TwilioIngressSalt-${c.id}`, {
          secretName: `${RES_PREFIX}/connector/${c.id}/ingress-salt`,
          description: `The salt the Twilio webhooks of connector "${c.id}" hash an address, a number and a delivery with; never the value itself`,
          generateSecretString: { passwordLength: 48, excludePunctuation: true },
          removalPolicy,
        });
        const authToken = secretArn(connectorSecretNames(RES_PREFIX, c.id).twilioAuthToken);
        // THE INGRESS'S OWN BOUNDARY, per connector: the runtime's services, and the Amazon Chime SDK only as this connector's
        // classification's relay, into that classification's conversations, and a conversation's tags. Whatever its grants grow
        // to, it bears no person and no other classification's relay.
        const relayArn = relayArnFor(props.appInstanceArn, c.telephony!.classification);
        // This connector's call legs' watch keys alone (`call-leg`), never its routes'.
        const callLegKeys = telephonyKeyPrefixes([c]).filter((k) => k.includes('#call-leg#'));
        // A VOICEMAIL'S RECORDING (`call-legs.ts`, FR6) is kept as the caller's file of a conversation of this classification alone.
        const attachmentsBucketArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.attachmentsBucketArn);
        // A CONVERSATION SEGMENT, A PERSON SEGMENT, then the recording's own name (`voicemail-<recording id>.mp3`, `call-leg-deps.ts`).
        const voicemailFiles = `${attachmentsBucketArn}/${uploadsPrefix(c.telephony!.classification)}*/*/voicemail-*.mp3`;
        // A CALL'S RECORD (`call-record-callers.ts`): its classification's router's workflows function, by its `call-record` alias
        // alone, found by that function's own published ARN (DESIGN-ROUTER-DECOMPOSITION section 4.1). A qualified name, so no
        // unqualified router invoke is reachable from here.
        const callRecordRouter = `${routerFunctionPattern(this, 'workflows')}:${CALL_RECORD_ALIAS}`;
        const routerArnParameter = routerArnKey(c.telephony!.classification, 'workflows');
        // A CALL INTO SUPPORT FROM A KNOWN NUMBER (CC11) is answered only where a contact center routes this classification's calls.
        const routesCalls = contactCentersAt(this, c.telephony!.classification).length > 0;
        const ingressBoundary = permissionsBoundary(this, `TwilioIngressBoundary-${c.id}`,
          `The boundary of the Twilio ingress of connector "${c.id}": its relay alone, into its classification's conversations`, [
            functionLogsBoundary(),
            new iam.PolicyStatement({
              sid: 'BoundaryTheServicesTheIngressUses',
              actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'kms:Decrypt', 'kms:Encrypt', 'kms:GenerateDataKey*', 'kms:DescribeKey', 'secretsmanager:GetSecretValue', 'ssm:GetParameter'],
              resources: inThisAccount(['dynamodb:GetItem', 'kms:Decrypt', 'secretsmanager:GetSecretValue', 'ssm:GetParameter']),
            }),
            new iam.PolicyStatement({ sid: 'BoundaryAConversationsTags', actions: ['chime:ListTagsForResource'], resources: [`${props.appInstanceArn}/channel/*`] }),
            new iam.PolicyStatement({ sid: 'BoundaryItsClassificationsFilesAlone', actions: ['s3:PutObject'], resources: [voicemailFiles] }),
            new iam.PolicyStatement({
              sid: 'BoundaryItsClassificationsConversations',
              actions: RELAY_ACTIONS,
              resources: [`${props.appInstanceArn}/channel/*`],
              conditions: { StringEquals: { 'aws:ResourceTag/classification': c.telephony!.classification } },
            }),
            new iam.PolicyStatement({ sid: 'BoundaryAsItsRelayAlone', actions: RELAY_ACTIONS, resources: [relayArn] }),
            new iam.PolicyStatement({ sid: 'BoundaryItsRoutersCallRecordAlone', actions: ['lambda:InvokeFunction'], resources: [callRecordRouter] }),
            // THE STEP-UP (`relayed-step-up.ts`): its rows written, and a member's number on record read from their issuer.
            new iam.PolicyStatement({ sid: 'BoundaryTheStepUpRowsAndIdentitiesReads', actions: ['dynamodb:PutItem', 'dynamodb:Query'], resources: inThisAccount(['dynamodb:Query']) }),
            new iam.PolicyStatement({ sid: 'BoundaryAPersonsIssuerRecord', actions: ['chime:DescribeAppInstanceUser'], resources: [`${props.appInstanceArn}/user/*`] }),
            // A NUMBER ON RECORD, in the deployment's own pools alone; no pool, no statement.
            ...(deploymentPools(this, props.selfPoolId).length ? [new iam.PolicyStatement({
              sid: 'BoundaryANumberOnRecord', actions: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsers'],
              resources: inThisAccount(['cognito-idp:AdminGetUser'], { pools: deploymentPools(this, props.selfPoolId) }),
            })] : []),
            new iam.PolicyStatement({ sid: 'BoundaryOnlyItsOwnSecrets', effect: iam.Effect.DENY, actions: ['secretsmanager:GetSecretValue'], notResources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:${RES_PREFIX}/connector/${c.id}/*`] }),
            new iam.PolicyStatement({
              sid: 'BoundaryNeverWritesIdentities', effect: iam.Effect.DENY,
              actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], resources: [props.identities.tableArn],
            }),
          ]);
        const role = new iam.Role(this, `TwilioIngressRole-${c.id}`, {
          assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
          permissionsBoundary: ingressBoundary,
          managedPolicies: [basic],
          inlinePolicies: {
            Ingress: new iam.PolicyDocument({
              statements: [
                new iam.PolicyStatement({ sid: 'TheConnectorsAuthTokenAlone', actions: ['secretsmanager:GetSecretValue'], resources: [authToken, salt.secretArn] }),
                new iam.PolicyStatement({ sid: 'TheKillSwitchAndTheLimitTable', actions: ['ssm:GetParameter'], resources: [parameterArn(killSwitch), parameterArn(breaker), parameterArn(SHARED_SSM.abuseControlsName)] }),
                // A LEG'S MINUTES ARE COUNTED INTO ITS HOUR, and the hour's minutes read before a new call (`call-limits.ts`).
                new iam.PolicyStatement({
                  sid: 'TheCallMinutesRowsAlone',
                  actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
                  resources: [abuseTableArn],
                  conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['call-minutes#*'] } },
                }),
                new iam.PolicyStatement({
                  sid: 'TheIngressLimitRowsAlone',
                  actions: ['dynamodb:UpdateItem'],
                  resources: [abuseTableArn],
                  conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['ingress-ip#*', 'ingress-caller#*', 'ingress-once#*'] } },
                }),
                // THE STEP-UP (`relayed-step-up.ts`, DESIGN-CONNECTOR-PERSON-MESSAGES section 7): a route's one-time code, a sign-in
                // link and the release a correct code writes, each its own row of the abuse-controls table under the prefixes the
                // step-up itself declares (`STEP_UP_ROW_PREFIXES`), read, written, spent and counted; no other row. One code send per
                // member in the window is an `ingress-once#` row, taken above.
                new iam.PolicyStatement({
                  sid: 'TheStepUpRowsAlone',
                  actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
                  resources: [abuseTableArn],
                  conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': Object.values(STEP_UP_ROW_PREFIXES).map((p) => `${p}*`) } },
                }),
                // THE RECEIVERS (`twilio-receivers.ts`), for this connector's classification alone: a route's or a leg's watch item read
                // by its key, a conversation's tags (is it open), the member's membership read and the post, both bearing the
                // classification's relay into a conversation of that classification (tenet D1: no person's bearer), and a carrier
                // opt-out's withdrawal of the member's SMS consent, writing `smsConsent` and `updatedAt` alone on the row that names that member.
                new iam.PolicyStatement({
                  sid: 'ReadARouteOrALegByItsKey',
                  actions: ['dynamodb:GetItem'],
                  resources: [channelContextArn],
                  conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': telephonyKeyPrefixes([c]) } },
                }),
                // A CALL LEG (`call-legs.ts`): its member's consent written on its watch item, `consentedAt` alone where it names that room and member, and its release
                // at the call's end, the item deleted by its key and the key taken off its room's list by `watchedRefs` and
                // `updatedAt` alone, the room's row read to find it. Each through the conversation store's own helpers.
                new iam.PolicyStatement({
                  sid: 'ConsentOnALegAlone',
                  actions: ['dynamodb:UpdateItem'],
                  resources: [channelContextArn],
                  conditions: {
                    'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': callLegKeys },
                    'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...LEG_CONSENT_ATTRIBUTES] },
                    StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
                  },
                }),
                new iam.PolicyStatement({
                  sid: 'ReleaseALegByItsKey',
                  actions: ['dynamodb:DeleteItem'],
                  resources: [channelContextArn],
                  conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': callLegKeys } },
                }),
                // A ROOM'S LIST READ BY ITS NAMED FIELDS ALONE: a read without a projection carries no `dynamodb:Attributes`,
                // which `ForAllValues` alone would admit, so the read is held to `projectedRowReadConditions` and its own statement.
                // Where a contact center routes calls, a call into support reads its conversation's type the same way (`typeRelaysCall`).
                new iam.PolicyStatement({
                  sid: 'ReadARoomsList',
                  actions: ['dynamodb:GetItem'],
                  resources: [channelContextArn],
                  conditions: projectedRowReadConditions([`${props.appInstanceArn}/channel/*`], routesCalls ? [...ROOM_LIST_ATTRIBUTES, ...CALL_ROUTE_ROW_ATTRIBUTES] : ROOM_LIST_ATTRIBUTES),
                }),
                new iam.PolicyStatement({
                  sid: 'TakeALegOffItsRoomsList',
                  actions: ['dynamodb:UpdateItem'],
                  resources: [channelContextArn],
                  conditions: {
                    'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${props.appInstanceArn}/channel/*`] },
                    'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...ROOM_LIST_ATTRIBUTES] },
                    StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
                  },
                }),
                new iam.PolicyStatement({ sid: 'ReadAConversationsTags', actions: ['chime:ListTagsForResource'], resources: [`${props.appInstanceArn}/channel/*`] }),
                // A VOICEMAIL'S RECORDING, written once as the caller's file of a conversation of this classification, never read here.
                new iam.PolicyStatement({ sid: 'WriteAVoicemailAlone', actions: ['s3:PutObject'], resources: [voicemailFiles] }),
                new iam.PolicyStatement({
                  sid: 'IntoItsClassificationsConversations',
                  actions: RELAY_ACTIONS,
                  resources: [`${props.appInstanceArn}/channel/*`],
                  conditions: { StringEquals: { 'aws:ResourceTag/classification': c.telephony!.classification } },
                }),
                new iam.PolicyStatement({ sid: 'AsItsClassificationsRelay', actions: RELAY_ACTIONS, resources: [relayArn] }),
                // AN ARCHIVED CONVERSATION IS READ-ONLY for this relay as for every chat-plane writer (ADR-017).
                archivedChannelReadOnlyDeny(props.appInstanceArn),
                // A CALL'S RECORD: its classification's router asked through the call-record alias, found by its published ARN.
                new iam.PolicyStatement({
                  sid: 'AskItsRouterForACallsRecord', actions: ['lambda:InvokeFunction'], resources: [callRecordRouter],
                  conditions: ownInstanceFunctions([c.telephony!.classification]),
                }),
                new iam.PolicyStatement({
                  sid: 'ReadItsRoutersArn', actions: ['ssm:GetParameter'],
                  resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${routerArnParameter}`],
                }),
                new iam.PolicyStatement({
                  sid: 'WithdrawSmsConsentAlone',
                  actions: ['dynamodb:UpdateItem'],
                  resources: [preferencesArn],
                  conditions: {
                    'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] },
                    'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...SMS_OPT_OUT_ATTRIBUTES] },
                    StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
                  },
                }),
                // A CALL INTO SUPPORT (`receiveInbound`), only where a contact center routes this classification's calls: the caller's
                // consent to calls read from their notice preferences, and the leg's watch item claimed for the room and the member.
                ...(routesCalls ? [
                  new iam.PolicyStatement({
                    sid: 'ReadCallConsentAlone',
                    actions: ['dynamodb:GetItem'],
                    resources: [preferencesArn],
                    conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] } },
                  }),
                  new iam.PolicyStatement({
                    sid: 'ClaimACallersLeg',
                    actions: ['dynamodb:UpdateItem'],
                    resources: [channelContextArn],
                    conditions: {
                      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': callLegKeys },
                      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'room', 'classification', 'member', 'updatedAt'] },
                      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
                    },
                  }),
                ] : []),
              ],
            }),
          },
        });
        const config: TwilioIngressConfig = {
          connectorId: c.id,
          authTokenSecret: connectorSecretNames(RES_PREFIX, c.id).twilioAuthToken,
          killSwitchParameter: killSwitch,
          abuseTableParameter: SHARED_SSM.abuseControlsName,
          saltSecret: salt.secretArn,
          ...TWILIO_INGRESS_LIMITS,
        };
        const fn = new lambdaNodeJs.NodejsFunction(this, `TwilioIngress-${c.id}`, {
          entry: path.join(__dirname, '../../lambda/src/twilio-ingress.ts'),
          handler: 'handler',
          runtime: lambda.Runtime.NODEJS_20_X,
          timeout: cdk.Duration.seconds(10),
          memorySize: 256,
          role,
          environment: {
            // NO CONNECTORS: the ingress reads its own connector from TWILIO_INGRESS and no other, and the list grows with each declared.
            TWILIO_INGRESS: this.toJsonString(config),
            // The conversation store a route's and a leg's watch items and a room's own list live in (`channel-context-client.ts`).
            CHANNEL_CONTEXT_TABLE: ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextName),
            // The `sms` receiver's dependencies (`sms-receiver-deps.ts`): absent, the kind is refused after verification.
            TWILIO_ROUTES: this.toJsonString({
              classification: c.telephony!.classification, numbers: [...c.telephony!.numbers], appInstanceArn: props.appInstanceArn,
              saltSecret: salt.secretArn, preferencesTable: preferencesName,
              // A voicemail (`call-legs.ts`): the account its recording is read from and deleted on, and the bucket it is kept in.
              accountSid: c.telephony!.accountSid, authTokenSecret: connectorSecretNames(RES_PREFIX, c.id).twilioAuthToken, attachmentsBucketArn,
              // An unrouted text is dropped and answered once per number hash in the window (`ingress-once#*`, the replay rows).
              abuseTableParameter: SHARED_SSM.abuseControlsName,
              // A call's record (`call-leg-deps.ts`): the parameter its classification's router publishes its ARN under.
              routerArnParameter,
              // A call into support (`receiveInbound`): answered only where a contact center routes this classification's calls.
              ...(routesCalls ? { contactCenter: true } : {}),
              // The spend limits on calls (`call-limits.ts`): the breaker, the counter rows' table, and what the connector declares.
              limits: { connectorId: c.id, breakerParameter: breaker, abuseTableParameter: SHARED_SSM.abuseControlsName, ...(c.telephony!.limits ? { limits: c.telephony!.limits } : {}) },
              // A text's sign-in link (`stepUpOnText`) opens the chat app at this origin.
              ...(appUrl ? { appUrl } : {}),
            }),
          },
          bundling,
        });
        // THE STEP-UP'S NUMBER ON RECORD (`Directory.contactFor`), AND A TEXTING MEMBER'S CLEARANCE (`Directory.clearanceOf`): the
        // person's issuer subjects read from `Identities`, never written, and their phone and groups read from the issuer's pool now,
        // never kept.
        grantDirectoryRead(fn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId, identities: props.identities, poolReads: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser'] });
        // THE CONNECTOR'S SENDER (`twilio-sender.ts`): the one function beside this ingress that holds the auth token. The
        // notification bridge, the router and conversation management each invoke it through their own alias
        // (`twilio-sender-callers.ts`) and hold no token. It reads what a send reaches from the platform's records: a member's number
        // on record through the directory, their consent on the user-profile table, a route's or a leg's watch item, the spend
        // limits' rows and parameters, its own kill switch and the salt; and it writes only its own counter and placed-leg rows.
        const senderKillSwitch = twilioSenderKillSwitchParameter(c.id);
        const guestIssuer = issuersOf(this).guest();
        const verifies = !!guestIssuer && guestSettingsOf(guestIssuer).phoneVerificationConnector === c.id;
        const tokensArn = verifies ? ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.tokensArn) : undefined;
        const tokensName = verifies ? ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.tokensName) : undefined;
        new ssm.StringParameter(this, `TwilioSenderKillSwitch-${c.id}`, {
          parameterName: senderKillSwitch,
          description: `Pauses the Twilio sender of connector "${c.id}" (texts, calls, mutes; a hang-up still runs): {"paused": true|false, "changedBy", "changedAt", "reason"}`,
          // CONSTANT, so a redeploy never resets a switch an operator has set.
          stringValue: JSON.stringify({ paused: false, changedBy: 'deploy', changedAt: 'initial' }),
        });
        const senderStatements = [
          new iam.PolicyStatement({ sid: 'TheConnectorsAuthTokenAndSaltAlone', actions: ['secretsmanager:GetSecretValue'], resources: [authToken, salt.secretArn] }),
          new iam.PolicyStatement({
            sid: 'ItsSwitchTheBreakerTheUrlAndTheLimitTable', actions: ['ssm:GetParameter'],
            resources: [parameterArn(senderKillSwitch), parameterArn(breaker), parameterArn(SHARED_SSM.ingressApiUrl), parameterArn(SHARED_SSM.abuseControlsName)],
          }),
          // THE SPEND LIMITS (`call-limits.ts`): this connector's minutes read, its texts counted, and the legs it placed recorded.
          new iam.PolicyStatement({
            sid: 'ItsCallMinutesRead', actions: ['dynamodb:GetItem'], resources: [abuseTableArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`call-minutes#${c.id}#*`] } },
          }),
          new iam.PolicyStatement({
            sid: 'ItsTextsCountedAlone', actions: ['dynamodb:UpdateItem'], resources: [abuseTableArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${textsKey(c.id, 0).replace(/#\d+$/, '')}#*`] } },
          }),
          new iam.PolicyStatement({
            sid: 'ItsPlacedLegsAlone', actions: ['dynamodb:PutItem', 'dynamodb:GetItem'], resources: [abuseTableArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [placedLegKey(c.id, '*')] } },
          }),
          // A ROUTE'S OR A LEG'S WATCH ITEM, read by its key: this connector's own keys alone.
          new iam.PolicyStatement({
            sid: 'ReadARouteOrALegByItsKey', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': telephonyKeyPrefixes([c]) } },
          }),
          // A MEMBER'S CONSENT, by their `*#notices` item alone.
          new iam.PolicyStatement({
            sid: 'ReadConsentAlone', actions: ['dynamodb:GetItem'], resources: [preferencesArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] } },
          }),
          // THE GUEST REGISTRATION'S PHONE VERIFICATION, where this connector rings it (`guest.registration.phoneVerification`): a
          // claimed registration read by its key, the `registration` kind of `Tokens` alone and no write, for the number it holds; and
          // the number's verification calls counted into its day. Conversations deploys before this stack.
          ...(verifies ? [
            new iam.PolicyStatement({
              sid: 'ReadAClaimedRegistrationAlone', actions: ['dynamodb:GetItem'], resources: [tokensArn!],
              conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['registration#*'] } },
            }),
            new iam.PolicyStatement({
              sid: 'ItsVerificationCallsCountedAlone', actions: ['dynamodb:UpdateItem'], resources: [abuseTableArn],
              conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${verifyCallsKey(c.id, 'h', 0).replace(/#h#\d+$/, '')}#*`] } },
            }),
          ] : []),
        ];
        const senderBoundary = permissionsBoundary(this, `TwilioSenderBoundary-${c.id}`,
          `The boundary of the Twilio sender of connector "${c.id}": its token and salt, its switch, its limits' rows and the records it checks alone`, [
            functionLogsBoundary(),
            ...senderStatements.map((st) => st.copy({ sid: `Boundary${st.sid}` })),
            // THE NUMBER ON RECORD (`Directory.contactFor`): a person's issuer subjects read from `Identities`, and their phone from the pool.
            new iam.PolicyStatement({ sid: 'BoundaryIdentitiesAndContactReads', actions: ['dynamodb:GetItem', 'dynamodb:Query', 'kms:Decrypt'], resources: inThisAccount(['dynamodb:GetItem', 'kms:Decrypt']) }),
            new iam.PolicyStatement({ sid: 'BoundaryAPersonsIssuerRecord', actions: ['chime:DescribeAppInstanceUser'], resources: [`${props.appInstanceArn}/user/*`] }),
            // A NUMBER ON RECORD, in the deployment's own pools alone; no pool, no statement.
            ...(deploymentPools(this, props.selfPoolId).length ? [new iam.PolicyStatement({
              sid: 'BoundaryANumberOnRecord', actions: ['cognito-idp:AdminGetUser', 'cognito-idp:ListUsers'],
              resources: inThisAccount(['cognito-idp:AdminGetUser'], { pools: deploymentPools(this, props.selfPoolId) }),
            })] : []),
            new iam.PolicyStatement({ sid: 'BoundaryOnlyItsOwnSecrets', effect: iam.Effect.DENY, actions: ['secretsmanager:GetSecretValue'], notResources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:${RES_PREFIX}/connector/${c.id}/*`] }),
            new iam.PolicyStatement({
              sid: 'BoundaryNeverWritesIdentities', effect: iam.Effect.DENY,
              actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], resources: [props.identities.tableArn],
            }),
          ]);
        const senderRole = new iam.Role(this, `TwilioSenderRole-${c.id}`, {
          assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
          permissionsBoundary: senderBoundary,
          managedPolicies: [basic],
          inlinePolicies: { Sender: new iam.PolicyDocument({ statements: senderStatements }) },
        });
        const senderConfig: TwilioSenderConfig = {
          connectorId: c.id, accountSid: c.telephony!.accountSid, numbers: [...c.telephony!.numbers],
          authTokenSecret: connectorSecretNames(RES_PREFIX, c.id).twilioAuthToken, ingressUrlParameter: SHARED_SSM.ingressApiUrl,
          classification: c.telephony!.classification, appInstanceArn: props.appInstanceArn, saltSecret: salt.secretArn,
          killSwitchParameter: senderKillSwitch, preferencesTable: preferencesName,
          limits: { connectorId: c.id, breakerParameter: breaker, abuseTableParameter: SHARED_SSM.abuseControlsName, ...(c.telephony!.limits ? { limits: c.telephony!.limits } : {}) },
          ...(tokensName ? { registrationsTable: tokensName } : {}),
          ...(tokensName && c.telephony!.verificationNumber ? { verificationNumber: c.telephony!.verificationNumber } : {}),
        };
        const senderFn = new lambdaNodeJs.NodejsFunction(this, `TwilioSender-${c.id}`, {
          entry: path.join(__dirname, '../../lambda/src/twilio-sender.ts'),
          handler: 'handler',
          functionName: twilioSenderFunctionName(RES_PREFIX, c.id),
          runtime: lambda.Runtime.NODEJS_20_X,
          timeout: cdk.Duration.seconds(10),
          memorySize: 256,
          role: senderRole,
          environment: {
            TWILIO_SENDER: this.toJsonString(senderConfig),
            // The conversation store a route's and a leg's watch items live in (`channel-context-client.ts`).
            CHANNEL_CONTEXT_TABLE: ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextName),
          },
          bundling,
        });
        grantDirectoryRead(senderFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId, identities: props.identities, poolReads: ['cognito-idp:AdminGetUser'] });
        // ONE ALIAS PER CALLER (`TWILIO_SENDER_ALIASES`): each caller's role is granted its own alias's qualified ARN alone.
        for (const alias of Object.keys(TWILIO_SENDER_ALIASES)) {
          new lambda.Alias(this, `TwilioSenderAlias-${c.id}-${alias}`, { aliasName: alias, version: senderFn.currentVersion });
        }
        for (const kind of TWILIO_DELIVERY_KINDS) {
          ingressRoutes.push({ api: 'ingress', method: 'POST', path: `/twilio/${c.id}/${kind}`, handler: fn, capability: 'connectors', auth: 'none', throttle: TWILIO_ROUTE_THROTTLE });
        }
      }
    }

    // EACH CLASSIFICATION'S ROUTER REACHES ITS INTEGRATIONS THROUGH THIS STACK (integrated edition PLAN, section 6.5).
    routerIntegrations(this, registry, senderVersions);

    // ── INGRESSAPI: A SLACK OR ZOOM CONNECTOR'S SIGNED WEBHOOKS (integrated edition PLAN, Phase 3) ──────────────────────────
    ingressRoutes.push(...webhookIngresses(this, {
      slack: registry.entries.filter((c) => c.vendor === 'slack'),
      zoom: registry.entries.filter((c) => c.vendor === 'zoom'),
      // THE CONNECTORS A PERSON MAY LINK FROM A SLACK APP HOME, present only beside a declared slack connector (Phase 4b step 1).
      linkable: surfaceLinkableConnectors(registry.entries),
      // THE VENDORS THE DEPLOYMENT DECLARES A CONNECTOR OF, whose own links a surface says under an assistant's label.
      linkVendors: [...new Set(registry.entries.map((c) => c.vendor))].sort(),
      identitiesTableArn: props.identities.tableArn,
      identities: props.identities,
      appInstanceArn: props.appInstanceArn,
      selfPoolId: props.selfPoolId,
      ...(props.templateBucket ? { templateBucket: props.templateBucket } : {}),
      removalPolicy, bundling,
    }));

    // ONE INGRESS FOR EVERY WEBHOOK VENDOR, built only where a declared connector serves a route on it.
    if (ingressRoutes.length) {
      const ingressApi = new RouteTableApi(this, 'IngressApi', {
        apiName: `${RES_PREFIX}-ingress`,
        description: 'Vendor webhooks with no Amazon EventBridge integration (ADR-056): each authenticated by its own signature, in the handler or in the person vend',
        routes: ingressRoutes,
        allowedOrigins: [],
        defaultThrottle: TWILIO_ROUTE_THROTTLE,
      });
      new cdk.CfnOutput(this, 'IngressApiUrl', { value: ingressApi.url, description: 'The base of every vendor webhook URL: <url>/<twilio|slack|zoom>/<connector id>/<kind>' });
      // PUBLISHED FOR THE NOTIFICATION BRIDGE, which places a call with its legs' webhook URLs and reads this at each call.
      if (twilio.length) {
        new ssm.StringParameter(this, 'IngressApiUrlParam', {
          parameterName: SHARED_SSM.ingressApiUrl,
          description: 'The base of every Twilio webhook URL, read by the notification bridge when it places a call',
          stringValue: ingressApi.url,
        });
      }
    }

    cdk.Tags.of(this).add('Component', 'Connectors');
  }
}

/** A twilio connector's call breaker (`call-limits.ts`), by connector id. */
export const twilioCallBreakerParameter = (connectorId: string): string => `${SSM_ROOT}/connectors/${connectorId}/call-breaker`;

/** A twilio connector's sender kill switch, by connector id: `{"paused": true}` refuses every send but a hang-up. */
export const twilioSenderKillSwitchParameter = (connectorId: string): string => `${SSM_ROOT}/connectors/${connectorId}/sender-kill-switch`;

/** A twilio connector's ingress kill switch, by connector id. */
export const twilioIngressKillSwitchParameter = (connectorId: string): string => `${SSM_ROOT}/connectors/${connectorId}/ingress-kill-switch`;

/** Each Twilio route's throttle, every caller together, tighter than any person route's. */
export const TWILIO_ROUTE_THROTTLE = { rate: 20, burst: 40 } as const;

/** Each Slack route's throttle, every caller together: a workspace's events, presses and commands. */
export const SLACK_ROUTE_THROTTLE = { rate: 25, burst: 50 } as const;
/** The Zoom route's throttle, every caller together: a meeting's machine events. */
export const ZOOM_ROUTE_THROTTLE = { rate: 10, burst: 20 } as const;

/**
 * The in-handler limits of the Slack routes: refusals per address, and the requests that pass the cheap checks per address under a
 * higher limit (Slack sends from many addresses); the body (an interactivity payload carries its message's blocks); and the replay
 * window. No limit is keyed on a workspace or a Slack user the unverified body names: those are the vend's, once verified.
 */
export const SLACK_INGRESS_LIMITS = {
  perIpLimit: { max: 60, windowMinutes: 1 },
  perIpAcceptedLimit: { max: 600, windowMinutes: 1 },
  maxBodyBytes: 65_536,
  replayWindowSeconds: 24 * 60 * 60,
} as const;

/** The in-handler limits of the Zoom route: unsigned requests per address, the body, and the replay window. */
export const ZOOM_INGRESS_LIMITS = {
  perIpLimit: { max: 60, windowMinutes: 1 },
  maxBodyBytes: 32_768,
  replayWindowSeconds: 24 * 60 * 60,
} as const;

/** A slack or zoom connector's ingress kill switch, by connector id: `{"paused": true}` refuses every delivery on its routes. */
export const webhookIngressKillSwitchParameter = (connectorId: string): string => `${SSM_ROOT}/connectors/${connectorId}/ingress-kill-switch`;

/** A zoom connector's ingress function, by a fixed name: the one function its transcript step is handed to. */
export const zoomIngressFunctionName = (connectorId: string): string => `${RES_PREFIX}-zoom-ingress-${connectorId}`;

/** A slack connector's FIFO queue, which the ingress sends to and the person vend consumes (Phase 4a). */
export const slackQueueName = (connectorId: string): string => `${RES_PREFIX}-slack-${connectorId}.fifo`;

/**
 * A SLACK OR ZOOM CONNECTOR'S ROUTES ON INGRESSAPI (integrated edition PLAN, Phase 3), each only where a connector of the vendor is
 * declared. Per connector: its kill switch, its own salt, a function under a role with a boundary of its own, and its routes, each
 * with its route throttle and no authorizer.
 *
 *  - SLACK (`slack-ingress.ts`): the function holds NO Slack secret. Its identity grants are its salt, its kill switch and the limit
 *    table's name, the ingress rows of the abuse-controls table alone, and `sqs:SendMessage` on the connector's FIFO queue alone;
 *    its boundary allows exactly those resources and denies every secret but its salt, so the signing secret
 *    (`<instance>/connector/<id>/signing-secret`, the person vend's alone) is outside both layers. The queue is FIFO with SQS-managed
 *    encryption, TLS only, and a FIFO dead-letter queue, and its own policy refuses a send by any principal but this ingress's role,
 *    so the vend may trust that a message came through the ingress (never that its body is Slack's). Its consumer, the person vend,
 *    is Phase 4a: until then a queued delivery waits and expires unread.
 *  - ZOOM (`zoom-ingress.ts`): the function holds the connector's webhook secret token, and is the one function granted it. Its
 *    boundary allows exactly its own reads and its ingress rows, and denies every secret but the connector's own token and salt.
 *
 * Each salt is `<instance>/connector/<id>/webhook-salt`, a name of its own, so no grant on a telephony connector's `ingress-salt` (the
 * router's boundary names that pattern) reaches it.
 *
 * The Slack role is granted nothing of the Amazon Chime SDK, `Identities`, a model or another function. The Zoom role relays (Phase 5): its
 * classification's relay alone into that classification's conversations under the archived deny, its own meetings' watched keys and
 * its own linked accounts read by key, a participant's admission read through the directory (their subjects by person, their account
 * state and groups at their issuer), and a transcript written under the relay's own upload segment; its boundary holds the same.
 */
function webhookIngresses(scope: cdk.Stack, a: {
  slack: readonly ConnectorConfig[]; zoom: readonly ConnectorConfig[]; identitiesTableArn: string; linkable: readonly ConnectorConfig[]; linkVendors: readonly string[];
  identities: { tableName: string; tableArn: string }; appInstanceArn: string; selfPoolId: string;
  templateBucket?: { bucketName: string; bucketArn: string };
  removalPolicy: cdk.RemovalPolicy; bundling: { minify: boolean; forceDockerBundling: boolean };
}): RouteSpec[] {
  const routes: RouteSpec[] = [];
  if (!a.slack.length && !a.zoom.length) return routes;
  const slackBuilt: Array<{ c: ConnectorConfig; queue: sqs.Queue; salt: secretsmanager.Secret }> = [];
  const parameterArn = (name: string) => `arn:aws:ssm:${scope.region}:${scope.account}:parameter${name}`;
  const secretArn = (name: string) => `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${name}-??????`;
  const abuseTableArn = ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.abuseControlsArn);
  const basic = iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole');

  /** One connector's switch, salt, boundary, role and function, with the grants its vendor needs beyond the shared ones. */
  const build = (c: ConnectorConfig, vendor: 'slack' | 'zoom', extra: { statements: iam.PolicyStatement[]; secrets: string[]; queueArn?: string; handshakeArn?: string; bounded?: iam.PolicyStatement[]; boundaryAllows?: iam.PolicyStatement[] }) => {
    // The ingress rows it writes: refusals by address and the replay claims, and, for Slack, the requests it passes by address.
    const ingressRows = ['ingress-ip#*', ...(vendor === 'slack' ? ['ingress-accepted#*'] : []), 'ingress-once#*'];
    const id = `${vendor === 'slack' ? 'Slack' : 'Zoom'}Ingress`;
    // THE ZOOM ROUTE'S FUNCTION BY A FIXED NAME, so its role and boundary can name the one function its transcript step is handed to.
    const functionName = vendor === 'zoom' ? zoomIngressFunctionName(c.id) : undefined;
    const killSwitch = webhookIngressKillSwitchParameter(c.id);
    new ssm.StringParameter(scope, `${id}KillSwitch-${c.id}`, {
      parameterName: killSwitch,
      description: `Pauses the ${vendor} webhooks of connector "${c.id}": {"paused": true|false, "changedBy", "changedAt", "reason"}`,
      // CONSTANT, so a redeploy never resets a switch an operator has set.
      stringValue: JSON.stringify({ paused: false, changedBy: 'deploy', changedAt: 'initial' }),
    });
    const salt = new secretsmanager.Secret(scope, `${id}Salt-${c.id}`, {
      secretName: `${RES_PREFIX}/connector/${c.id}/webhook-salt`,
      description: `The salt the ${vendor} webhooks of connector "${c.id}" hash an address and a delivery with; never the value itself`,
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: a.removalPolicy,
    });
    const statements = [
      new iam.PolicyStatement({ sid: 'ItsOwnSecretsAlone', actions: ['secretsmanager:GetSecretValue'], resources: [salt.secretArn, ...extra.secrets] }),
      new iam.PolicyStatement({ sid: 'ItsKillSwitchAndTheLimitTable', actions: ['ssm:GetParameter'], resources: [parameterArn(killSwitch), parameterArn(SHARED_SSM.abuseControlsName)] }),
      new iam.PolicyStatement({
        sid: 'TheIngressLimitRowsAlone', actions: ['dynamodb:UpdateItem'], resources: [abuseTableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ingressRows } },
      }),
      ...extra.statements,
      ...(extra.bounded ?? []),
    ];
    const boundary = permissionsBoundary(scope, `${id}Boundary-${c.id}`,
      `The boundary of the ${vendor} ingress of connector "${c.id}": its own secrets, its switch, its limit rows${vendor === 'slack' ? ' and its queue' : ''} alone`, [
        functionLogsBoundary(),
        // EXACTLY ITS OWN RESOURCES: the limit table, its switch and the table's name, its own secrets, and its own queue.
        new iam.PolicyStatement({ sid: 'BoundaryTheLimitTable', actions: ['dynamodb:UpdateItem'], resources: [abuseTableArn] }),
        new iam.PolicyStatement({ sid: 'BoundaryItsParameters', actions: ['ssm:GetParameter'], resources: [parameterArn(killSwitch), parameterArn(SHARED_SSM.abuseControlsName)] }),
        new iam.PolicyStatement({ sid: 'BoundaryItsSecrets', actions: ['secretsmanager:GetSecretValue'], resources: [salt.secretArn, ...extra.secrets] }),
        ...(extra.queueArn ? [new iam.PolicyStatement({ sid: 'BoundaryItsQueue', actions: ['sqs:SendMessage'], resources: [extra.queueArn] })] : []),
        ...(extra.handshakeArn ? [new iam.PolicyStatement({ sid: 'BoundaryItsVendsHandshake', actions: ['lambda:InvokeFunction'], resources: [extra.handshakeArn] })] : []),
        // THE ZOOM RELAY'S OWN REACH, the same statements its role holds, so whatever the role grows to, it reaches no more.
        ...(extra.bounded ?? []).map((s) => s.copy({ sid: `Boundary${s.sid}` })),
        // WHAT A GRANT MADE BESIDE THE ROLE'S OWN STATEMENTS REACHES (the Zoom relay's directory read, `grantDirectoryRead`).
        ...(extra.boundaryAllows ?? []),
        new iam.PolicyStatement({
          sid: 'BoundaryOnlyItsOwnSecrets', effect: iam.Effect.DENY, actions: ['secretsmanager:*'],
          notResources: [salt.secretArn, ...extra.secrets],
        }),
        new iam.PolicyStatement({
          sid: 'BoundaryNeverWritesIdentities', effect: iam.Effect.DENY,
          actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], resources: [a.identitiesTableArn],
        }),
      ]);
    const role = new iam.Role(scope, `${id}Role-${c.id}`, {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      permissionsBoundary: boundary,
      managedPolicies: [basic],
      inlinePolicies: { Ingress: new iam.PolicyDocument({ statements }) },
    });
    const fn = new lambdaNodeJs.NodejsFunction(scope, `${id}-${c.id}`, {
      entry: path.join(__dirname, `../../lambda/src/${vendor}-ingress.ts`),
      handler: 'handler',
      ...(functionName ? { functionName } : {}),
      runtime: lambda.Runtime.NODEJS_20_X,
      // Slack is answered inside its 3 seconds; the limit is the function's, not the vendor's.
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      role,
      bundling: a.bundling,
    });
    return { fn, killSwitch, salt, role };
  };

  for (const c of a.slack) {
    const settings = c.slack!;
    // THE PERSON VEND'S QUEUE: FIFO, grouped by the connector and its Slack channel, deduplicated by the ingress's claim key.
    const dlq = new sqs.Queue(scope, `SlackDeliveriesDlq-${c.id}`, {
      queueName: `${RES_PREFIX}-slack-${c.id}-dlq.fifo`, fifo: true,
      // TWO DAYS: past the vend's window (`VEND_MAX_AGE_MS`) a dead-lettered delivery cannot post, so it is kept for its diagnosis alone.
      // No role reads it; it holds signed bodies, and an operator inspects it under their own access.
      encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: cdk.Duration.days(2),
    });
    const queue = new sqs.Queue(scope, `SlackDeliveries-${c.id}`, {
      queueName: slackQueueName(c.id), fifo: true, contentBasedDeduplication: false,
      encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true,
      retentionPeriod: cdk.Duration.days(SLACK_QUEUE_RETENTION_DAYS), visibilityTimeout: cdk.Duration.seconds(60),
      deadLetterQueue: { queue: dlq, maxReceiveCount: 5 },
    });
    // A SLACK MESSAGE THE VEND COULD NOT TAKE AFTER EVERY RETRY never reaches its conversation: said to the admins, as every
    // dead-lettered delivery of the deployment is.
    alarmToAdmins(new cloudwatch.Alarm(scope, `SlackDeliveriesDeadLettered-${c.id}`, {
      alarmName: `${cdk.Stack.of(scope).stackName}-slack-deliveries-dead-lettered-${c.id}`,
      alarmDescription: `A Slack delivery of connector "${c.id}" failed every retry of the person vend and was dead-lettered; it never reached its conversation. See docs/specs/communication/SPEC-CONNECTORS.md.`,
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
      threshold: 0, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    }), 'ConnectorDeliveryAlarms', 'Connectors: an event or a message was not delivered');
    // SLACK'S HANDSHAKE, ANSWERED BY THE VEND ALONE: the ingress may invoke its classification's vend through the `handshake` alias
    // and nothing else of it; the vend answers only a request whose signature verifies.
    const handshakeArn = `arn:aws:lambda:${scope.region}:${scope.account}:function:${personVendFunctionName(RES_PREFIX, settings.classification)}:${HANDSHAKE_ALIAS}`;
    const built = build(c, 'slack', {
      secrets: [],
      statements: [
        new iam.PolicyStatement({ sid: 'ItsQueueAlone', actions: ['sqs:SendMessage'], resources: [queue.queueArn] }),
        new iam.PolicyStatement({ sid: 'ItsVendsHandshakeAlone', actions: ['lambda:InvokeFunction'], resources: [handshakeArn] }),
      ],
      queueArn: queue.queueArn,
      handshakeArn,
    });
    slackBuilt.push({ c, queue, salt: built.salt });
    // ONE PRODUCER: a send by any principal but this connector's ingress is refused by the queue itself, whatever its own IAM allows.
    queue.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'OnlyItsIngressSends', effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()], actions: ['sqs:SendMessage'], resources: [queue.queueArn],
      conditions: { ArnNotEquals: { 'aws:PrincipalArn': built.role.roleArn } },
    }));
    built.fn.addEnvironment('SLACK_INGRESS', scope.toJsonString({
      connectorId: c.id, teamIds: [...settings.teamIds], appIds: [...settings.appIds],
      killSwitchParameter: built.killSwitch, abuseTableParameter: SHARED_SSM.abuseControlsName, saltSecret: built.salt.secretArn,
      queueUrl: queue.queueUrl, handshakeFunction: handshakeArn, ...SLACK_INGRESS_LIMITS,
    }));
    for (const kind of SLACK_DELIVERY_KINDS) {
      routes.push({ api: 'ingress', method: 'POST', path: `/slack/${c.id}/${kind}`, handler: built.fn, capability: 'connectors', auth: 'none', throttle: SLACK_ROUTE_THROTTLE });
    }
  }

  // ONE SURFACE SENDER PER SLACK CONNECTOR, the one holder of its bot token (Phase 4a, the client-surface layer).
  const senderVersions = new Map(slackBuilt.map((b) => [b.c.id, surfaceSender(scope, { ...a, c: b.c })] as const));

  // ONE PERSON VEND PER CLASSIFICATION, consuming its slack connectors' queues (D12: a vend holds one classification's secrets alone).
  for (const classification of [...new Set(slackBuilt.map((b) => b.c.slack!.classification))]) {
    const connectors = slackBuilt.filter((b) => b.c.slack!.classification === classification);
    personVend(scope, { ...a, classification, connectors, senderVersionArns: connectors.map((b) => senderVersions.get(b.c.id)!) });
  }

  for (const c of a.zoom) {
    const settings = c.zoom!;
    const webhookSecret = connectorSecretNames(RES_PREFIX, c.id).zoomWebhookSecret;
    // THE RELAY (Phase 5): its classification's relay alone, into that classification's conversations, under the archived deny; its own
    // meetings' watched keys and its own linked accounts, read by key; and a transcript written under the relay's own upload segment.
    const relayArn = relayArnFor(a.appInstanceArn, settings.classification);
    const relayId = relayArn.split('/user/')[1];
    const channelContextArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
    const attachmentsBucketArn = ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.attachmentsBucketArn);
    // A TRANSCRIPT STEP THAT FAILS EVERY RETRY lands here, kept for its diagnosis; no role reads it.
    const jobDeadLetters = new sqs.Queue(scope, `ZoomTranscriptJobsDlq-${c.id}`, {
      encryption: sqs.QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: cdk.Duration.days(14),
    });
    // A TRANSCRIPT STEP DEAD-LETTERED IS A TRANSCRIPT NOT KEPT: said to the admins, as every alarm of the deployment is (`ae.alert`).
    const jobsLost = new cloudwatch.Alarm(scope, `ZoomTranscriptJobsFailed-${c.id}`, {
      alarmName: `${cdk.Stack.of(scope).stackName}-zoom-transcript-jobs-failed-${c.id}`,
      alarmDescription: `A Zoom transcript step of connector "${c.id}" failed every retry; its transcript was not kept and the review drafts without it. See demo/portable-assistants/integrated/PLAN.md, Phase 5.`,
      metric: jobDeadLetters.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
      threshold: 0, comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD, evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarmToAdmins(jobsLost, 'ZoomTranscriptJobsAlarm', 'Zoom transcripts: a transcript was not kept');
    const bounded = [
      new iam.PolicyStatement({ sid: 'ItsTranscriptStepsDeadLetters', actions: ['sqs:SendMessage'], resources: [jobDeadLetters.queueArn] }),
      new iam.PolicyStatement({ sid: 'TheConversationStoresName', actions: ['ssm:GetParameter'], resources: [parameterArn(SHARED_SSM.channelContextName)] }),
      new iam.PolicyStatement({
        sid: 'ItsMeetingsWatchedKeysAlone', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`watch#ref#${settings.classification}#${c.id}#*`] } },
      }),
      new iam.PolicyStatement({
        sid: 'ItsOwnLinkedAccountsAlone', actions: ['dynamodb:GetItem'], resources: [a.identitiesTableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${c.id}|*`] } },
      }),
      new iam.PolicyStatement({ sid: 'WhetherAPersonExists', actions: ['chime:DescribeAppInstanceUser'], resources: [`${a.appInstanceArn}/user/*`] }),
      new iam.PolicyStatement({
        sid: 'IntoItsClassificationsConversations', actions: RELAY_ACTIONS, resources: [`${a.appInstanceArn}/channel/*`],
        conditions: { StringEquals: { 'aws:ResourceTag/classification': settings.classification } },
      }),
      new iam.PolicyStatement({ sid: 'AsItsClassificationsRelay', actions: RELAY_ACTIONS, resources: [relayArn] }),
      // A MEETING'S WATCH ENDS once its transcript is kept: its own meetings' watched keys alone.
      new iam.PolicyStatement({
        sid: 'EndsItsMeetingsWatchesAlone', actions: ['dynamodb:DeleteItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`watch#ref#${settings.classification}#${c.id}#*`] } },
      }),
      // A TRANSCRIPT'S OWN STEP, handed to this same function alone, off Zoom's deadline.
      new iam.PolicyStatement({
        sid: 'HandsATranscriptToItself', actions: ['lambda:InvokeFunction'],
        resources: [`arn:aws:lambda:${scope.region}:${scope.account}:function:${zoomIngressFunctionName(c.id)}`],
      }),
      // A TRANSCRIPT, written once as the relay's own file of a conversation of this classification, never read here (tenet D15).
      new iam.PolicyStatement({ sid: 'WriteATranscriptAlone', actions: ['s3:PutObject'], resources: [`${attachmentsBucketArn}/${uploadsPrefix(settings.classification)}*/${relayId}/*`] }),
      // AN ARCHIVED CONVERSATION IS READ-ONLY for this relay as for every chat-plane writer (ADR-017).
      archivedChannelReadOnlyDeny(a.appInstanceArn),
    ];
    // A PARTICIPANT'S LINE IS ATTRIBUTED ONLY TO A MEMBER THE DIRECTORY ADMITS NOW (`admitPerson`): their subjects read from `Identities`
    // by person, their account state and groups asked of their issuer's pool, never written. The boundary allows the same reads.
    const directoryReads = [
      new iam.PolicyStatement({ sid: 'BoundaryTheDirectorysPeople', actions: ['dynamodb:GetItem', 'dynamodb:Query'], resources: [a.identitiesTableArn, `${a.identitiesTableArn}/index/byPerson`] }),
      new iam.PolicyStatement({
        sid: 'BoundaryTheIssuersAccountsAndGroups', actions: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsers'],
        resources: [`arn:aws:cognito-idp:${scope.region}:${scope.account}:userpool/*`],
      }),
      ...(scimDirectoryDeclared(scope) ? [new iam.PolicyStatement({ sid: 'BoundaryTheScimDirectory', actions: ['dynamodb:GetItem', 'dynamodb:Query'], resources: [`arn:aws:dynamodb:${scope.region}:${scope.account}:table/${scimDirectoryTableName()}`] })] : []),
    ];
    const built = build(c, 'zoom', { secrets: [secretArn(webhookSecret)], statements: [], bounded, boundaryAllows: directoryReads });
    grantDirectoryRead(built.fn, { appInstanceArn: a.appInstanceArn, userPoolId: a.selfPoolId, identities: a.identities, poolReads: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser'] });
    built.fn.addEnvironment('ZOOM_INGRESS', scope.toJsonString({
      connectorId: c.id, accountIds: [...settings.accountIds], webhookSecret,
      killSwitchParameter: built.killSwitch, abuseTableParameter: SHARED_SSM.abuseControlsName, saltSecret: built.salt.secretArn,
      ...ZOOM_INGRESS_LIMITS,
      relay: {
        classification: settings.classification, appInstanceArn: a.appInstanceArn, channelContextParameter: SHARED_SSM.channelContextName, attachmentsBucketArn,
        selfFunction: zoomIngressFunctionName(c.id),
      },
    }));
    // A TRANSCRIPT STEP IS RETRIED TWICE, then dead-lettered.
    built.fn.configureAsyncInvoke({ retryAttempts: 2, onFailure: new lambdaDestinations.SqsDestination(jobDeadLetters) });
    // `resolvePerson` reads `Identities` by its name and checks the person exists in the app instance.
    built.fn.addEnvironment('IDENTITIES_TABLE', a.identities.tableName);
    built.fn.addEnvironment('APP_INSTANCE_ARN', a.appInstanceArn);
    for (const kind of ZOOM_DELIVERY_KINDS) {
      routes.push({ api: 'ingress', method: 'POST', path: `/zoom/${c.id}/${kind}`, handler: built.fn, capability: 'connectors', auth: 'none', throttle: ZOOM_ROUTE_THROTTLE });
    }
  }
  return routes;
}

/**
 * A SLACK CONNECTOR'S SURFACE SENDER (`surface-sender.ts`; Phase 4a, the client-surface layer): the one holder of its bot token, by a fixed
 * name, served through two aliases: `mirror`, which the notification bridge alone is granted (`notification-stack.ts`), and `vend`, which its
 * classification's person vend alone is granted. Its role reads its bot token, a Slack watch of its own connector and classification,
 * a linked-account row of its own connector and the conversation store's name, and nothing else, under a boundary of the same.
 */
function surfaceSender(scope: cdk.Stack, a: { c: ConnectorConfig; appInstanceArn: string; identities: { tableName: string; tableArn: string }; linkable: readonly ConnectorConfig[]; linkVendors: readonly string[]; bundling: { minify: boolean; forceDockerBundling: boolean } }): string {
  const c = a.c;
  const cls = c.slack!.classification;
  const botToken = connectorSecretNames(RES_PREFIX, c.id).slackBotToken;
  const channelContextArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
  // THE DURABLE DELETES: a delete or redaction the mirror queues, retried until Slack confirms it, then its dead-letter queue and alarm.
  // A send by any principal but the notification bridge's role is refused by the queue itself; its alarm is said to the admins.
  const { queue: deletes } = bridgeOnlyQueue(scope, {
    ids: { queue: `SurfaceDeletes-${c.id}`, dlq: `SurfaceDeletesDlq-${c.id}`, alarm: `SurfaceDeletesUndone-${c.id}` },
    queueName: surfaceDeletesQueueName(RES_PREFIX, c.id), bridgeRoleName: notificationBridgeRoleName(RES_PREFIX),
    visibilityTimeout: cdk.Duration.seconds(60), maxReceiveCount: 10, alarmSuffix: `surface-deletes-undone-${c.id}`,
    alarmDescription: `A delete or redaction of a mirrored message in connector "${c.id}" was not confirmed by Slack after every retry; its Slack copy may remain. See demo/portable-assistants/integrated/PLAN.md, Phase 4b.`,
  });
  const statements = [
    new iam.PolicyStatement({ sid: 'ItsDurableDeletesAlone', actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl'], resources: [deletes.queueArn] }),
    new iam.PolicyStatement({ sid: 'ItsBotTokenAlone', actions: ['secretsmanager:GetSecretValue'], resources: [`arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${botToken}-??????`] }),
    new iam.PolicyStatement({
      sid: 'TheStoresNameAndItsKillSwitch', actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${scope.region}:${scope.account}:parameter${SHARED_SSM.channelContextName}`, `arn:aws:ssm:${scope.region}:${scope.account}:parameter${webhookIngressKillSwitchParameter(c.id)}`],
    }),
    new iam.PolicyStatement({
      sid: 'ItsOwnSlackWatchesAlone', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${SLACK_WATCH_FAMILY}${cls}#${c.id}#*`] } },
    }),
    // THE STATUS MESSAGE IT MAY PIN: the message id its classification's status message index names (`status-message#<classification>#`),
    // by that id and its expiry alone with a projection, and the surface message its own connector's index names for it, by its ids
    // alone. No conversation's row: its `statusMessage` carries the stage and the links (a call's join link and passcode), and its key
    // carries no classification IAM could hold the read to (tenet D13), so the index is keyed where IAM can.
    new iam.PolicyStatement({
      sid: 'ItsClassificationsStatusMessageIdsAlone', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
      conditions: projectedRowReadConditions([`${STATUS_MESSAGE_FAMILY}${cls}#*`], ['messageId', 'ttl']),
    }),
    new iam.PolicyStatement({
      sid: 'ItsOwnMessageIndexAlone', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
      conditions: projectedRowReadConditions([refKey({ connectorId: c.id }, '*')], ['messageRef', 'channel']),
    }),
    new iam.PolicyStatement({
      sid: 'ItsOwnLinkedAccountsAlone', actions: ['dynamodb:GetItem'], resources: [a.identities.tableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${c.id}|*`] } },
    }),
    // THE PERSON PAGES' URL, the one base a vendor link offer's button may open, only where a connector is linkable from the app home.
    ...(a.linkable.length ? [new iam.PolicyStatement({ sid: 'ThePersonPagesUrl', actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${scope.region}:${scope.account}:parameter${SHARED_SSM.personPagesUrl}`] })] : []),
  ];
  const role = new iam.Role(scope, `SurfaceSenderRole-${c.id}`, {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    permissionsBoundary: permissionsBoundary(scope, `SurfaceSenderBoundary-${c.id}`, `The boundary of the surface sender of connector "${c.id}": its bot token and its own reads`,
      [functionLogsBoundary(), ...statements.map((st) => st.copy({ sid: `Boundary${st.sid}` }))]),
    managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
    inlinePolicies: { Send: new iam.PolicyDocument({ statements }) },
  });
  const fn = new lambdaNodeJs.NodejsFunction(scope, `SurfaceSender-${c.id}`, {
    entry: path.join(__dirname, '../../lambda/src/surface-sender.ts'), handler: 'handler', runtime: lambda.Runtime.NODEJS_20_X,
    functionName: surfaceSenderFunctionName(RES_PREFIX, c.id), timeout: cdk.Duration.seconds(10), memorySize: 256, role, bundling: a.bundling,
    environment: { SURFACE_SENDER: JSON.stringify({
      connectorId: c.id, vendor: 'slack', classification: cls, teamIds: [...c.slack!.teamIds], appIds: [...c.slack!.appIds], ...(c.slack!.platformAppId ? { platformAppId: c.slack!.platformAppId } : {}), botTokenSecret: botToken,
      channelContextParameter: SHARED_SSM.channelContextName, identitiesTable: a.identities.tableName, killSwitchParameter: webhookIngressKillSwitchParameter(c.id),
      ...(String(scope.node.tryGetContext('appUrl') || '') ? { appUrl: String(scope.node.tryGetContext('appUrl')) } : {}),
      // THE VENDORS WHOSE OWN LINKS AN ASSISTANT'S MESSAGE IS SAID WITH UNDER ITS LABEL: those the deployment declares a connector of.
      linkVendors: [...a.linkVendors],
      // THE CONNECTORS A PERSON MAY LINK FROM THE APP HOME, and where the person pages' URL is read: absent where none is declared.
      ...(a.linkable.length ? { linkable: a.linkable.map((l) => l.id), personPagesUrlParameter: SHARED_SSM.personPagesUrl } : {}),
    }) },
  });
  for (const alias of Object.keys(SURFACE_SENDER_ALIASES)) {
    // A PENDING VENDOR LINK'S CARD has its alias only where a connector is linkable from the app home.
    if (alias === 'link-confirm' && !a.linkable.length) continue;
    const al = new lambda.Alias(scope, `SurfaceSender-${c.id}-${alias}`, { aliasName: alias, version: fn.currentVersion });
    // THE DURABLE DELETES REACH IT THROUGH THEIR OWN ALIAS, which may only delete.
    if (alias === 'deletes') al.addEventSource(new SqsEventSource(deletes, { batchSize: 10, reportBatchItemFailures: true }));
  }
  // THE VERSION ITS ALIASES POINT TO: Lambda authorizes an invoke of an alias against that version too, so a caller whose boundary denies
  // every invoke but this sender's alias must also except this version from the deny (`personVend`).
  return fn.currentVersion.functionArn;
}

/** A classification's person vend's fixed function name, which its slack ingresses invoke through the `handshake` alias. */
export function personVendFunctionName(resourcePrefix: string, classification: string): string {
  const name = `${resourcePrefix}-person-vend-${classification}`;
  if (name.length > 64 || !/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`connectors: the person vend name "${name}" is not a valid function name`);
  return name;
}

/** A classification's per-message posting role, which its person vend alone may assume. */
export const connectorPersonRoleName = (resourcePrefix: string, classification: string): string => `${resourcePrefix}-connector-person-${classification}`;

/** The person vend's limits on verified identity: deliveries per workspace and per Slack user. */
export const PERSON_VEND_LIMITS = {
  perWorkspaceLimit: { max: 600, windowMinutes: 1 },
  perUserLimit: { max: 30, windowMinutes: 1 },
} as const;

/**
 * A SESSION ROLE THE PERSON VEND ASSUMES FOR ONE ACT, pinned by its session tags: trusted by the vend's role alone, only with exactly
 * the four tags `person`, `classification` (its own), the thing the act is pinned to (`conversation` or `link`) and `via` (`slack`),
 * the person and that thing required present, and `sts:TagSession` admitted on the same principal and conditions; an hour at most;
 * its statements as its one inline policy and, copied, as its boundary, with any denies of its own beside them. The vend's role is
 * granted the assume of this role alone, under `assumeSid`. One definition, so every role the vend assumes is pinned the same way.
 */
function tagPinnedSessionRole(scope: cdk.Stack, vendRole: iam.Role, cls: string, a: {
  roleId: string; boundaryId: string; roleName: string; pinnedTo: 'conversation' | 'link'; boundaryDescription: string;
  policyName: string; statements: iam.PolicyStatement[]; denies?: iam.PolicyStatement[]; assumeSid: string;
}): iam.Role {
  const pinned = {
    StringEquals: { 'aws:RequestTag/classification': cls, 'aws:RequestTag/via': 'slack' },
    'ForAllValues:StringEquals': { 'aws:TagKeys': ['person', 'classification', a.pinnedTo, 'via'] },
  };
  const role = new iam.Role(scope, a.roleId, {
    roleName: a.roleName,
    assumedBy: new iam.ArnPrincipal(vendRole.roleArn).withConditions({
      StringEquals: pinned.StringEquals,
      Null: { 'aws:RequestTag/person': 'false', [`aws:RequestTag/${a.pinnedTo}`]: 'false' },
      'ForAllValues:StringEquals': pinned['ForAllValues:StringEquals'],
    }),
    permissionsBoundary: permissionsBoundary(scope, a.boundaryId, a.boundaryDescription, a.statements.map((st) => st.copy({ sid: `Boundary${st.sid}` }))),
    maxSessionDuration: cdk.Duration.hours(1),
    inlinePolicies: { [a.policyName]: new iam.PolicyDocument({ statements: [...a.statements, ...(a.denies ?? [])] }) },
  });
  // TAGGING THE SESSION is part of the assume, admitted on the same principal and conditions.
  role.assumeRolePolicy?.addStatements(new iam.PolicyStatement({ actions: ['sts:TagSession'], principals: [new iam.ArnPrincipal(vendRole.roleArn)], conditions: pinned }));
  vendRole.addToPolicy(new iam.PolicyStatement({ sid: a.assumeSid, actions: ['sts:AssumeRole', 'sts:TagSession'], resources: [role.roleArn] }));
  return role;
}

/**
 * ONE CLASSIFICATION'S PERSON VEND (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-PERSON-MESSAGES 6.2 to 6.4): what posts a Slack
 * message as its person, and what it is allowed.
 *
 *  - THE POSTING ROLE, `connector-person-<classification>`: trusts the vend's role alone, and only with the four session tags
 *    (`person`, `classification` equal to its own, `conversation`, `via`); allows `chime:SendChannelMessage`, and for a change made on
 *    the surface `chime:UpdateChannelMessage` and `chime:RedactChannelMessage`, and nothing else, on
 *    `.../channel/${aws:PrincipalTag/conversation}` tagged with its classification, bearing `.../user/${aws:PrincipalTag/person}`;
 *    under a boundary of the same statements. Each session is narrowed to its one act by a session policy: a post's to the send
 *    alone, an edit's to the update, a deletion's to the redaction.
 *  - THE EXTRACTOR: a function whose role holds its logs alone, under a boundary of its logs alone.
 *  - THE GRANT RECORD: a table of this classification's own, with no TTL, the permanent replay guard and the record of each post.
 *  - THE VEND: consumes its connectors' queues (an SQS event source, reporting each retry alone), and serves its `handshake` alias to
 *    its ingresses. Its role reads its connectors' signing secrets and salts, the directory and `Identities` (reads), a watched key
 *    of its own classification's slack kinds, a person's membership as the service admin in a conversation of its classification,
 *    writes its grant table and its limit rows, mints a link token by key, invokes its extractor and its surface senders' `vend`
 *    alias, and assumes the posting role and the card-press role. Its boundary allows exactly those actions and denies every other
 *    secret, every `Identities` write, every role but those two and every function but those.
 *  - THE CARD-PRESS ROLE, `connector-task-<classification>`: trusts the vend's role alone with the same four tags; may call the surface
 *    press route on `PersonApi` for its classification and its tagged person and conversation alone, under a boundary of the same.
 *  - THE VENDOR-LINK ROLE, `connector-vendor-link-<classification>`, only where a connector is linkable from the app home
 *    (`surfaceLinkableConnectors`): trusts the vend's role alone with four tags (`person`, `classification` equal to its own, `link`, the
 *    pending link's id hash, and `via`); may call the confirm route on `PersonApi` for its classification and its tagged person and pending
 *    link alone, under a boundary of the same. There the vend also mints a vendor link offer (`vendor-offer#*`, its put alone).
 */
function personVend(scope: cdk.Stack, a: {
  classification: string; appInstanceArn: string; selfPoolId: string; identities: { tableName: string; tableArn: string };
  connectors: ReadonlyArray<{ c: ConnectorConfig; queue: sqs.Queue; salt: secretsmanager.Secret }>;
  templateBucket?: { bucketName: string; bucketArn: string };
  /** The connectors a person may link from the app home (`surfaceLinkableConnectors`): empty, and nothing of the vendor link is built. */
  linkable: readonly ConnectorConfig[];
  /**
   * The version each of its surface senders' `vend` alias points to. Lambda authorizes an invoke of an alias against the version
   * behind it as well, so the boundary's deny of every other invoke excepts these; the grant still names the alias alone.
   */
  senderVersionArns: readonly string[];
  removalPolicy: cdk.RemovalPolicy; bundling: { minify: boolean; forceDockerBundling: boolean };
}): void {
  const cls = a.classification;
  // ITS OWN CLASSIFICATION'S surface-refusal WORDING, and no other template: the pointer and the bodies under that one name.
  const refusalPointer = `arn:aws:ssm:${scope.region}:${scope.account}:parameter${templatePointerName(SSM_ROOT, cls, SURFACE_REFUSAL_TEMPLATE)}`;
  const refusalBodies = a.templateBucket ? `${a.templateBucket.bucketArn}/${templateFamilyPrefix(cls)}${SURFACE_REFUSAL_TEMPLATE}/*` : undefined;
  const id = (name: string) => `${name}-${cls}`;
  const basic = iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole');
  const parameterArn = (name: string) => `arn:aws:ssm:${scope.region}:${scope.account}:parameter${name}`;
  const secretArn = (name: string) => `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${name}-??????`;
  const serviceAdmin = `${a.appInstanceArn}/user/${RES_PREFIX}-admin`;
  const abuseTableArn = ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.abuseControlsArn);
  // The conversation store, by its stack's table name pattern; its name is read at run time, as the senders read it.
  const channelContextArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
  const signingSecrets = a.connectors.map(({ c }) => secretArn(connectorSecretNames(RES_PREFIX, c.id).slackSigningSecret));
  const senderVendAliases = a.connectors.map(({ c }) => `arn:aws:lambda:${scope.region}:${scope.account}:function:${surfaceSenderFunctionName(RES_PREFIX, c.id)}:vend`);
  const surfaceLinkTableArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${surfaceLinkTableName(RES_PREFIX)}`;
  const salts = a.connectors.map(({ salt }) => salt.secretArn);

  // THE EXTRACTOR: no grant but its logs.
  const extractorBoundary = permissionsBoundary(scope, id('PersonExtractorBoundary'), `The boundary of the ${cls} extractor: its logs alone`, [functionLogsBoundary()]);
  const extractorRole = new iam.Role(scope, id('PersonExtractorRole'), { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'), permissionsBoundary: extractorBoundary, managedPolicies: [basic] });
  const extractor = new lambdaNodeJs.NodejsFunction(scope, id('PersonExtractor'), {
    entry: path.join(__dirname, '../../lambda/src/connector-extract.ts'), handler: 'handler', runtime: lambda.Runtime.NODEJS_20_X,
    timeout: cdk.Duration.seconds(5), memorySize: 256, role: extractorRole, bundling: a.bundling,
  });
  /** The extractor as an invoke names it: the function, and its own qualifiers (`$LATEST` for an unqualified call). */
  const extractorArns = [extractor.functionArn, `${extractor.functionArn}:*`];

  // THE GRANT RECORD: no TTL, point-in-time recovery, this classification's alone.
  const grants = new dynamodb.Table(scope, id('PersonGrants'), {
    tableName: `${personGrantsTablePrefix(RES_PREFIX)}${cls}`,
    partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
    billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
    encryption: dynamodb.TableEncryption.AWS_MANAGED,
    pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    removalPolicy: a.removalPolicy,
  });

  // THE VEND'S ROLE, and the posting role it alone may assume.
  const vendStatements = [
    new iam.PolicyStatement({ sid: 'ItsConnectorsSecretsAlone', actions: ['secretsmanager:GetSecretValue'], resources: [...signingSecrets, ...salts] }),
    new iam.PolicyStatement({
      sid: 'TheStoresNamesAndItsKillSwitches', actions: ['ssm:GetParameter'],
      resources: [parameterArn(SHARED_SSM.abuseControlsName), parameterArn(SHARED_SSM.channelContextName), ...a.connectors.map(({ c }) => parameterArn(webhookIngressKillSwitchParameter(c.id)))],
    }),
    new iam.PolicyStatement({
      sid: 'ItsVerifiedLimitRowsAlone', actions: ['dynamodb:UpdateItem'], resources: [abuseTableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['vend-workspace#*', 'vend-user#*'] } },
    }),
    new iam.PolicyStatement({ sid: 'ItsGrantRecord', actions: ['dynamodb:UpdateItem', 'dynamodb:GetItem'], resources: [grants.tableArn] }),
    new iam.PolicyStatement({
      sid: 'ItsClassificationsSlackWatchesAlone', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': a.connectors.map(({ c }) => `${SLACK_WATCH_FAMILY}${cls}#${c.id}#*`) } },
    }),
    new iam.PolicyStatement({
      sid: 'AMembershipInItsClassification', actions: ['chime:DescribeChannelMembership'], resources: [`${a.appInstanceArn}/channel/*`],
      conditions: { StringEquals: { 'aws:ResourceTag/classification': cls } },
    }),
    new iam.PolicyStatement({ sid: 'AsTheServiceAdmin', actions: ['chime:DescribeChannelMembership'], resources: [serviceAdmin] }),
    // ITS EXTRACTOR, AS LAMBDA AUTHORIZES THE CALL: an unqualified invoke is evaluated against the function's `$LATEST` (`<arn>:$LATEST`,
    // refused on dev without it, 2026-12-09), so the grant names the function and its own qualifiers, and no other function.
    new iam.PolicyStatement({ sid: 'ItsExtractorAlone', actions: ['lambda:InvokeFunction'], resources: extractorArns }),
    // A PRIVATE NOTICE TO ONE MEMBER, through each connector's surface sender's `vend` alias alone.
    // LAMBDA AUTHORIZES THE ALIAS'S CALL AGAINST THE VERSION BEHIND IT, so the grant names that version too (refused on dev without it,
    // 2026-12-01). A call made on the version itself reaches nothing: the sender serves a caller by the alias it was invoked through,
    // and refuses any other qualifier (`unknown-alias`, `surface-sender.ts`).
    new iam.PolicyStatement({ sid: 'ItsSurfaceSendersNoticeAlone', actions: ['lambda:InvokeFunction'], resources: [...senderVendAliases, ...a.senderVersionArns] }),
    // A LINK TOKEN MINTED for an account its signed interaction attested, put once and never read back; and, where a connector is
    // linkable from the app home, a vendor link offer for a person its signed press named, the same way.
    new iam.PolicyStatement({
      sid: 'MintsALinkToken', actions: ['dynamodb:PutItem'], resources: [surfaceLinkTableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-link#*', ...(a.linkable.length ? [`${VENDOR_OFFER_PREFIX}*`] : [])] } },
    }),
    new iam.PolicyStatement({ sid: 'ThePersonApisUrl', actions: ['ssm:GetParameter'], resources: [parameterArn(SHARED_SSM.personApiUrl)] }),
    // THE PERSON PAGES' URL, where a vendor link offer opens, only where a connector is linkable from the app home.
    ...(a.linkable.length ? [new iam.PolicyStatement({ sid: 'ThePersonPagesUrl', actions: ['ssm:GetParameter'], resources: [parameterArn(SHARED_SSM.personPagesUrl)] })] : []),
    // THE CLASSIFICATION'S OWN WORDING OF ITS REFUSAL LINES (ADR-062): one template's pointer and bodies, read alone.
    ...(refusalBodies ? [
      new iam.PolicyStatement({ sid: 'ItsClassificationsRefusalWordingPointer', actions: ['ssm:GetParameter'], resources: [refusalPointer] }),
      new iam.PolicyStatement({ sid: 'ItsClassificationsRefusalWording', actions: ['s3:GetObject'], resources: [refusalBodies] }),
    ] : []),
    // ITS OWN POSTS' INDEX ROWS, so the mirror never posts them back and an edit made in Slack follows them.
    new iam.PolicyStatement({
      sid: 'IndexesItsOwnPosts', actions: ['dynamodb:PutItem'], resources: [channelContextArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': a.connectors.map(({ c }) => refKey({ connectorId: c.id }, '*')) } },
    }),
    // A POST ITS AUTHOR REMOVED ON THE SURFACE, marked on its own index row by that one attribute.
    new iam.PolicyStatement({
      sid: 'MarksItsOwnPostsRemovedOnTheSurface', actions: ['dynamodb:UpdateItem'], resources: [channelContextArn],
      conditions: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': a.connectors.map(({ c }) => refKey({ connectorId: c.id }, '*')) },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'removedOnSurface', 'fromSurface'] },
        StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
      },
    }),
  ];
  const personRoleArn = `arn:aws:iam::${scope.account}:role/${connectorPersonRoleName(RES_PREFIX, cls)}`;
  const taskRoleArn = `arn:aws:iam::${scope.account}:role/${connectorTaskRoleName(RES_PREFIX, cls)}`;
  const vendorLinkRoleArn = `arn:aws:iam::${scope.account}:role/${connectorVendorLinkRoleName(RES_PREFIX, cls)}`;
  // A TOP-LEVEL DIRECT MESSAGE TO AN ASSISTANT'S APP opens a 1:1 through this classification's creator alone, where an assistant has an
  // app: the creator's direct-open alias, the one operation beside its extractor and its senders' aliases that the boundary lets it
  // invoke. The creator serves a 1:1 open through that alias alone and nothing else through it (`creator-callers.ts`).
  const directCreatorArn = a.connectors.some(({ c }) => Object.keys(c.slack!.assistants ?? {}).length > 0)
    ? `arn:aws:lambda:${scope.region}:${scope.account}:function:${conversationCreatorName(cls)}:${DIRECT_OPEN_ALIAS}` : '';
  const vendBoundary = permissionsBoundary(scope, id('PersonVendBoundary'), `The boundary of the ${cls} person vend: its secrets, its reads, its grants and its one posting role`, [
    functionLogsBoundary(),
    new iam.PolicyStatement({
      sid: 'BoundaryTheActionsTheVendTakes',
      actions: [
        'secretsmanager:GetSecretValue', 'ssm:GetParameter', 'ssm:GetParameters', 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:UpdateItem', 'dynamodb:PutItem',
        'chime:DescribeChannelMembership', 'chime:DescribeAppInstanceUser', 'cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsers',
        'sts:AssumeRole', 'sts:TagSession', 'events:PutEvents',
        'sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl',
      ],
      resources: inThisAccount([
        'secretsmanager:GetSecretValue', 'ssm:GetParameter', 'ssm:GetParameters', 'dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:UpdateItem', 'dynamodb:PutItem',
        'chime:DescribeChannelMembership', 'chime:DescribeAppInstanceUser', 'cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:ListUsers',
        'sts:AssumeRole', 'sts:TagSession', 'events:PutEvents',
        'sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:ChangeMessageVisibility', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl',
      ], { pools: deploymentPools(scope, a.selfPoolId) }),
    }),
    // Its invokes, each named by `BoundaryOnlyItsExtractorAndNotices` below.
    new iam.PolicyStatement({ sid: 'BoundaryTheVendsInvokes', actions: ['lambda:InvokeFunction'], resources: ['*'] }),
    // ONE TEMPLATE'S BODIES, its classification's surface-refusal, and no other object.
    ...(refusalBodies ? [new iam.PolicyStatement({ sid: 'BoundaryItsRefusalWordingAlone', actions: ['s3:GetObject'], resources: [refusalBodies] })] : []),
    new iam.PolicyStatement({ sid: 'BoundaryOnlyItsOwnSecrets', effect: iam.Effect.DENY, actions: ['secretsmanager:*'], notResources: [...signingSecrets, ...salts] }),
    new iam.PolicyStatement({ sid: 'BoundaryOnlyItsPostingAndPressRoles', effect: iam.Effect.DENY, actions: ['sts:*'], notResources: [personRoleArn, taskRoleArn, ...(a.linkable.length ? [vendorLinkRoleArn] : [])] }),
    new iam.PolicyStatement({ sid: 'BoundaryOnlyItsExtractorAndNotices', effect: iam.Effect.DENY, actions: ['lambda:Invoke*'], notResources: [...extractorArns, ...senderVendAliases, ...a.senderVersionArns, ...(directCreatorArn ? [directCreatorArn] : [])] }),
    new iam.PolicyStatement({
      sid: 'BoundaryNeverWritesIdentities', effect: iam.Effect.DENY,
      actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'], resources: [a.identities.tableArn],
    }),
  ]);
  const vendRole = new iam.Role(scope, id('PersonVendRole'), {
    // On the raiser path: it raises `surface-member-unidentified`, which the admin notice bus admits by the path (13.2).
    path: alertRaiserPath(),
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    permissionsBoundary: vendBoundary,
    managedPolicies: [basic],
    inlinePolicies: { Vend: new iam.PolicyDocument({ statements: vendStatements }) },
  });

  // THE POSTING ROLE: send, update and redact the person's own message (owner, "Follow, own messages only": update, plus redact, never
  // delete), into the one conversation, bearing the one person, its session tags required. IAM pins the conversation and the bearer and
  // cannot name the message: `chime:UpdateChannelMessage` and `chime:RedactChannelMessage` take a channel and an app instance user or
  // bot as their resources, and the Amazon Chime SDK defines no message-level resource (the service authorization reference). Which
  // message is the vend's, from its grant record alone, which names this person and this message. The Amazon Chime SDK lets only a
  // message's sender update it, and lets a member who is not the channel's moderator redact only their own; a moderator may redact any
  // member's message, so for a moderator person the redaction rests on the grant record and the bearer pin. A delete is a redaction here:
  // no person path holds `chime:DeleteChannelMessage`, which only the admin plane is vended.
  const own = ['chime:SendChannelMessage', 'chime:UpdateChannelMessage', 'chime:RedactChannelMessage'];
  const send = [
    new iam.PolicyStatement({
      sid: 'SendIntoTheTaggedConversation', actions: own,
      resources: [`${a.appInstanceArn}/channel/${'$'}{aws:PrincipalTag/conversation}`],
      conditions: { StringEquals: { 'aws:ResourceTag/classification': cls } },
    }),
    new iam.PolicyStatement({ sid: 'BearingTheTaggedPerson', actions: own, resources: [`${a.appInstanceArn}/user/${'$'}{aws:PrincipalTag/person}`] }),
  ];
  const personRole = tagPinnedSessionRole(scope, vendRole, cls, {
    roleId: id('ConnectorPersonRole'), boundaryId: id('ConnectorPersonBoundary'), roleName: connectorPersonRoleName(RES_PREFIX, cls), pinnedTo: 'conversation',
    boundaryDescription: `The boundary of the ${cls} posting role: a send, an update or a redaction, into its tagged conversation, as its tagged person`,
    policyName: 'Send', statements: send, assumeSid: 'AssumesItsPostingRoleAlone',
    // AN ARCHIVED CONVERSATION IS READ-ONLY for a post as a person through a connector, as for the person's own session (ADR-017).
    // NEVER A DELETE, named as a deny as well as left out: a delete is the admin plane's alone (`MODERATION_CAPS`, `lib/vend.ts`).
    denies: [archivedChannelReadOnlyDeny(a.appInstanceArn, ['chime:RedactChannelMessage']),
      new iam.PolicyStatement({ sid: 'NeverDeletesAMessage', effect: iam.Effect.DENY, actions: ['chime:DeleteChannelMessage'], resources: ['*'] })],
  });

  // THE CARD-PRESS ROLE (Phase 4a item 2): a session per press, pinned like the posting role's, that may call the surface press route
  // for its classification, its person and its conversation alone, on any stage of this account's APIs. It moves a task through the
  // route's own checks and the task service's; it sends nothing and reads nothing.
  const pressPath = SURFACE_PRESS_PATH.replace('{classification}', cls).replace('{personId}', '${aws:PrincipalTag/person}').replace('{conversationId}', '${aws:PrincipalTag/conversation}');
  const press = [new iam.PolicyStatement({
    sid: 'PressesForItsPersonInItsConversation', actions: ['execute-api:Invoke'],
    resources: [`arn:aws:execute-api:${scope.region}:${scope.account}:*/*/POST${pressPath}`],
  })];
  const taskRole = tagPinnedSessionRole(scope, vendRole, cls, {
    roleId: id('ConnectorTaskRole'), boundaryId: id('ConnectorTaskBoundary'), roleName: connectorTaskRoleName(RES_PREFIX, cls), pinnedTo: 'conversation',
    boundaryDescription: `The boundary of the ${cls} card-press role: the surface press route, for its tagged person and conversation`,
    policyName: 'Press', statements: press, assumeSid: 'AssumesItsPressRoleAlone',
  });

  // THE VENDOR-LINK ROLE (Phase 4b step 1), only where a connector is linkable from the app home: a session per press of a pending
  // vendor link's card, pinned to the person and that pending link, which may call the confirm route for them alone. It writes nothing
  // itself: the confirm route's own role holds the one `Identities` write, and the vend's boundary keeps denying every one.
  const vendorLinkRole = a.linkable.length ? (() => {
    const confirmPath = SURFACE_VENDOR_LINK_PATH.replace('{classification}', cls).replace('{personId}', '${aws:PrincipalTag/person}').replace('{linkId}', '${aws:PrincipalTag/link}');
    const confirm = [new iam.PolicyStatement({
      sid: 'DecidesItsPersonsPendingLink', actions: ['execute-api:Invoke'],
      resources: [`arn:aws:execute-api:${scope.region}:${scope.account}:*/*/POST${confirmPath}`],
    })];
    return tagPinnedSessionRole(scope, vendRole, cls, {
      roleId: id('ConnectorVendorLinkRole'), boundaryId: id('ConnectorVendorLinkBoundary'), roleName: connectorVendorLinkRoleName(RES_PREFIX, cls), pinnedTo: 'link',
      boundaryDescription: `The boundary of the ${cls} vendor-link role: the confirm route, for its tagged person and pending link`,
      policyName: 'Confirm', statements: confirm, assumeSid: 'AssumesItsVendorLinkRoleAlone',
    });
  })() : undefined;

  // A MENTION OF AN ASSISTANT'S APP TYPED ON THE SURFACE is said by the name the assistant's identity carries in the conversation
  // (`sayMentions`): each assistant with an app here has its own directory entry read, and no other. Its membership is read with the
  // grants above; the app's own user and a member's name through the sender's `vend` alias.
  const mentionedAssistants = [...new Set(a.connectors.flatMap(({ c }) => Object.keys(c.slack!.assistants ?? {})))].sort();
  if (mentionedAssistants.length) {
    vendRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ItsAssistantsDirectoryEntries', actions: ['ssm:GetParameter'],
      resources: mentionedAssistants.map((assistant) => parameterArn(directoryParamName(SSM_ROOT, assistant))),
    }));
  }

  // A TOP-LEVEL DIRECT MESSAGE TO AN ASSISTANT'S APP opens a 1:1 through this classification's creator alone (`directCreatorArn`).
  if (directCreatorArn) {
    vendRole.addToPolicy(new iam.PolicyStatement({
      sid: 'OpensADirectConversationAtItsClassification', actions: ['lambda:InvokeFunction'],
      resources: [directCreatorArn],
    }));
  }

  // THE VEND.
  const config: Record<string, unknown> = {
    classification: cls, appInstanceArn: a.appInstanceArn, serviceAdminArn: serviceAdmin, personRoleArn: personRole.roleArn,
    extractorFunction: extractor.functionName, grantTable: grants.tableName, abuseTableParameter: SHARED_SSM.abuseControlsName,
    channelContextParameter: SHARED_SSM.channelContextName,
    taskRoleArn: taskRole.roleArn, personApiUrlParameter: SHARED_SSM.personApiUrl, surfaceLinkTable: surfaceLinkTableName(RES_PREFIX),
    ...(a.linkable.length ? { personPagesUrlParameter: SHARED_SSM.personPagesUrl } : {}),
    // THE CHAT APP'S ORIGIN, which a link offer opens; absent, no link is offered.
    ...(String(scope.node.tryGetContext('appUrl') || '') ? { appUrl: String(scope.node.tryGetContext('appUrl')) } : {}),
    // A PERSON'S 1:1 WITH AN ASSISTANT is opened by this classification's own creator, and no other.
    ...(directCreatorArn ? { conversationCreator: `${conversationCreatorName(cls)}:${DIRECT_OPEN_ALIAS}` } : {}),
    // WHERE AN ASSISTANT'S IDENTITY IS FOUND, so a mention of its app is said by its name in the conversation.
    ...(mentionedAssistants.length ? { assistantDirectoryRoot: SSM_ROOT } : {}),
    connectors: a.connectors.map(({ c, queue, salt }) => ({
      connectorId: c.id, vendor: 'slack', classification: cls, teamIds: [...c.slack!.teamIds], appIds: [...c.slack!.appIds], queueArn: queue.queueArn,
      ...(c.slack!.assistants ? { assistants: { ...c.slack!.assistants } } : {}),
      signingSecret: connectorSecretNames(RES_PREFIX, c.id).slackSigningSecret, saltSecret: salt.secretArn,
      // ONE SWITCH PAUSES THE CONNECTOR: its ingress and its posts.
      killSwitchParameter: webhookIngressKillSwitchParameter(c.id),
      surfaceSender: surfaceSenderFunctionName(RES_PREFIX, c.id),
    })),
    ...PERSON_VEND_LIMITS,
    // WHERE ITS CLASSIFICATION'S OWN REFUSAL WORDING IS STORED; absent, the shipped lines are said.
    ...(a.templateBucket ? { refusalWording: { bucket: a.templateBucket.bucketName, ssmRoot: SSM_ROOT } } : {}),
    // THE CONNECTORS A PERSON MAY LINK FROM THE APP HOME, and the role a confirmation is made on; absent where none is declared.
    ...(vendorLinkRole ? { linkable: a.linkable.map((l) => ({ connectorId: l.id, vendor: l.vendor })), vendorLinkRoleArn: vendorLinkRole.roleArn } : {}),
  };
  const vendAlerts = alertEmitterWiring(scope);
  const fn = new lambdaNodeJs.NodejsFunction(scope, id('PersonVend'), {
    entry: path.join(__dirname, '../../lambda/src/connector-person-vend.ts'), handler: 'handler', runtime: lambda.Runtime.NODEJS_20_X,
    functionName: personVendFunctionName(RES_PREFIX, cls),
    timeout: cdk.Duration.seconds(30), memorySize: 256, role: vendRole, bundling: { ...a.bundling, ...PERSON_VEND_BUNDLING },
    environment: { PERSON_VEND: scope.toJsonString(config), ...vendAlerts.env },
  });
  // A MEMBER THE PLATFORM CANNOT NAME, FOUND IN A BOUND CHANNEL, is told to the operators (`surface-member-unidentified`, always on):
  // `events:PutEvents` on the admin notice bus for the `ae.alert` source and this notice's detail type alone.
  vendAlerts.grant(vendRole, ['surface-member-unidentified']);
  // THE PERSON A SLACK USER IS, AND THEIR CLEARANCE (`resolveParticipant`): their account, and the groups an issuer that clears by
  // groups reads their clearance from.
  grantDirectoryRead(fn, { appInstanceArn: a.appInstanceArn, userPoolId: a.selfPoolId, identities: a.identities, poolReads: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser'] });
  for (const { queue } of a.connectors) fn.addEventSource(new SqsEventSource(queue, { batchSize: 1, reportBatchItemFailures: true }));
  // THE HANDSHAKE ALIAS, which the classification's slack ingresses alone are granted.
  new lambda.Alias(scope, id('PersonVendHandshake'), { aliasName: HANDSHAKE_ALIAS, version: fn.currentVersion });
}

/** The in-handler limits of the Twilio routes (ADR-056 decision 3): per address, per caller, the body, and the replay window. */
export const TWILIO_INGRESS_LIMITS = {
  perIpLimit: { max: 120, windowMinutes: 1 },
  perCallerLimit: { max: 30, windowMinutes: 1 },
  maxBodyBytes: 16_384,
  replayWindowSeconds: 24 * 60 * 60,
} as const;

/** The SSM parameter naming the connector receiver's replay table, which the router reads a connector fact's record from. */
export const CONNECTOR_REPLAY_TABLE_PARAM = `${SSM_ROOT}/connectors/replay-table-name`;

/**
 * THE DEPLOYMENT'S OWN APP'S BUS (WT84): its resource policy allows `events:PutEvents` from the app's principal for its declared
 * source, and denies every other principal and every other source. The denies are what make it a trust boundary: a principal in
 * this account whose own IAM allows `events:PutEvents` on `*` is still refused here, so an event on this bus is the app's.
 */
export function appEventBus(scope: Construct, connectorId: string, source: string, appPrincipal: string | string[]): events.EventBus {
  const principals = typeof appPrincipal === 'string' ? [appPrincipal] : [...appPrincipal];
  const bus = new events.EventBus(scope, `AppBus-${connectorId}`, { eventBusName: `${cdk.Stack.of(scope).stackName}-app-${connectorId}` });
  bus.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'TheAppPutsItsOwnSource', effect: iam.Effect.ALLOW, principals: principals.map((p) => new iam.ArnPrincipal(p)),
    actions: ['events:PutEvents'], resources: [bus.eventBusArn], conditions: { StringEquals: { 'events:source': [source] } },
  }));
  bus.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'NoOtherPrincipalPuts', effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()],
    actions: ['events:PutEvents'], resources: [bus.eventBusArn], conditions: { ArnNotEquals: { 'aws:PrincipalArn': principals.length === 1 ? principals[0] : principals } },
  }));
  bus.addToResourcePolicy(new iam.PolicyStatement({
    sid: 'NoOtherSource', effect: iam.Effect.DENY, principals: [new iam.AnyPrincipal()],
    actions: ['events:PutEvents'], resources: [bus.eventBusArn], conditions: { StringNotEquals: { 'events:source': [source] } },
  }));
  new cdk.CfnOutput(scope, `AppBusName-${connectorId}`, { value: bus.eventBusName, description: `The bus the application of connector ${connectorId} puts its events on` });
  return bus;
}


/**
 * ONLY A CONNECTOR RECEIVER PUTS A CONNECTOR FACT (ADR-069 decision 2, the second layer). One statement of the default bus's
 * policy denies `events:PutEvents` of the `ae.connector` source to every principal whose role is not at
 * `CONNECTOR_RECEIVER_ROLE_PATH`, so a principal in this account whose own IAM allows `events:PutEvents` on `*` is refused
 * there too. An explicit deny in the bus's resource policy holds whatever an identity policy allows. The first layer is the
 * router's: every fact is confirmed against the receiver's own record before anything is read from it. The statement is this
 * deployment's, by its id, so it comes and goes with this stack and leaves every other statement on the bus alone.
 */
export function connectorFactPublishersOnly(scope: Construct): events.CfnEventBusPolicy {
  const stack = cdk.Stack.of(scope);
  const sid = `${STACK_PREFIX}-ConnectorFactsFromReceivers`.slice(0, 64);
  return new events.CfnEventBusPolicy(scope, 'ConnectorFactsFromReceiversOnly', {
    eventBusName: 'default',
    statementId: sid,
    statement: {
      Sid: sid, Effect: 'Deny', Principal: '*', Action: 'events:PutEvents',
      Resource: `arn:${stack.partition}:events:${stack.region}:${stack.account}:event-bus/default`,
      Condition: {
        StringEquals: { 'events:source': CONNECTOR_EVENT_SOURCE },
        ArnNotLike: { 'aws:PrincipalArn': `arn:${stack.partition}:iam::${stack.account}:role${CONNECTOR_RECEIVER_ROLE_PATH}*` },
      },
    },
  });
}

/** A sending connector's kill switch, by connector id: `{"paused": true}` refuses every send until an operator sets it back. */
export const connectorSenderKillSwitchParameter = (connectorId: string): string => `${SSM_ROOT}/connectors/${connectorId}/sender-kill-switch`;

/**
 * WHAT EACH CLASSIFICATION'S ROUTER REACHES OF THE DECLARED CONNECTORS (integrated edition PLAN, section 6.5; ADR-069 decision 6;
 * DESIGN-AMAZON-CONNECT CC5, CC6 and CC11), granted from this stack, which owns each integration, so the router's own stack names
 * none. For each classification a declared connector gives something:
 *  - one parameter, `<SSM root>/router/<classification>/integrations`, holding the settings the router lays into its environment
 *    (`router-integrations.ts`): CONNECTOR_SENDERS for each connector that sends for it, CONTACT_CENTER for the amazon-connect
 *    connector that routes its escalations, TWILIO_SMS and TWILIO_CALLS for the twilio connector that carries its calls there;
 *  - one managed policy on that classification's router role, by its fixed name (`routerRoleName`) and no other role: the invoke of
 *    each of those senders' `router` alias alone (`InvokeItsConnectorsSendersRouterAliasAlone`), the contact center's task start on
 *    its declared instance and flow alone, and the call carrier's salt, sender alias, IngressApi URL and call-leg release
 *    (`contactCenterCallWiring`), each exactly as narrow as before, and the router's boundary still bounds them.
 * A classification no connector gives anything has neither, and its router finds no parameter (an absent one is none).
 */
function routerIntegrations(scope: cdk.Stack, registry: ReturnType<typeof connectorsOf>, senderVersions: ReadonlyMap<string, string>): void {
  if (!registry.entries.length) return;
  const channelContextArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
  const sending = registry.sending();
  const classifications = [...new Set([
    ...sending.map((c) => connectorClassificationOf(c) as string),
    ...registry.entries.filter((c) => c.vendor === 'amazon-connect' && c.classification).map((c) => c.classification as string),
  ])].sort();
  for (const classification of classifications) {
    const settings: Record<string, string> = {};
    const statements: iam.PolicyStatement[] = [];
    const sendingHere = sending.filter((c) => connectorClassificationOf(c) === classification);
    if (sendingHere.length) {
      const senderAlias = (id: string) => `${connectorSenderFunctionName(RES_PREFIX, id)}:${SENDER_ROUTER_ALIAS}`;
      settings.CONNECTOR_SENDERS = JSON.stringify(Object.fromEntries(sendingHere.map((c) => [c.id, { vendor: String(c.vendor), events: [...(c.sends?.events ?? [])], function: senderAlias(c.id) }])));
      statements.push(new iam.PolicyStatement({
        sid: 'InvokeItsConnectorsSendersRouterAliasAlone', actions: ['lambda:InvokeFunction'],
        // The alias, and the version behind it, which Lambda authorizes the alias's call against too (`connectorSenders`).
        resources: [
          ...sendingHere.map((c) => `arn:aws:lambda:${scope.region}:${scope.account}:function:${senderAlias(c.id)}`),
          ...sendingHere.flatMap((c) => (senderVersions.has(c.id) ? [senderVersions.get(c.id)!] : [])),
        ],
      }));
    }
    const centers = contactCentersAt(scope, classification, () => registry.entries);
    if (centers.length > 1) throw new Error(`connectors: ${centers.length} amazon-connect connectors name "${classification}"; one routes its escalations`);
    if (centers[0]) {
      settings.CONTACT_CENTER = JSON.stringify(centers[0]);
      statements.push(...contactCenterTaskStatements(centers[0]));
      const calls = contactCenterCallWiring(scope, classification, channelContextArn, () => registry.entries);
      Object.assign(settings, calls?.env ?? {});
      statements.push(...(calls?.statements ?? []));
    }
    if (!statements.length) continue;
    new ssm.StringParameter(scope, `RouterIntegrations-${classification}`, {
      parameterName: routerIntegrationsParameter(SSM_ROOT, classification),
      description: `What the ${classification} router reaches of the declared connectors; written by this stack, read by that router alone`,
      stringValue: JSON.stringify(settings),
    });
    new iam.ManagedPolicy(scope, `RouterIntegrationGrants-${classification}`, {
      description: `The ${classification} router's grants on the declared connectors it reaches, from the stack that owns them`,
      // The router's workflows role: a workflow's sends are the only router work that invokes a sender (DESIGN-ROUTER-DECOMPOSITION 4.3).
      roles: [iam.Role.fromRoleName(scope, `Router-${classification}`, routerRoleName(classification, 'workflows'))],
      statements,
    });
  }
}

/**
 * EACH SENDING CONNECTOR'S SENDER (`connector-sender.ts`; SPEC-CONNECTORS FR14; ADR-069 decisions 6, 7 and 12): one function per
 * connector that `sends`, the one holder of the connector's service secret, invoked only through its `router` alias, which only its
 * classification's router role is granted (`InvokeItsConnectorsSendersRouterAliasAlone`, `routerIntegrations`, this stack).
 *
 * Its role, under a boundary of its own that allows nothing more whatever its grants grow to, holds:
 *  - the connector's service secret alone (`<instance>/connector/<id>/service-secret`, stored by the operator);
 *  - its kill switch's parameter, and the parameter naming the conversation store, alone;
 *  - the receiver's table, on this connector's own send records, echo counts and rate counter alone (`#send#`, `#echo#`, `#rate#`);
 *  - the conversation store's watched-key items of this connector's kind at its classification alone, read.
 * No `chime:*`, no `events:*`, no `lambda:InvokeFunction` and no `Identities` access: it posts nothing and asks nobody.
 */
function connectorSenders(scope: cdk.Stack, a: {
  appInstanceArn: string; replayTable: dynamodb.ITable; sending: readonly ConnectorConfig[];
  bundling: { minify: boolean; forceDockerBundling: boolean };
}): Map<string, string> {
  /** Each sender's current version, which its `router` alias points to, by connector id. */
  const versions = new Map<string, string>();
  if (!a.sending.length) return versions;
  // THE CONVERSATION STORE, by its stack's table name pattern and its published name read at run time: the Connectors stack deploys
  // before Conversations where no twilio connector ties them, so nothing here resolves a parameter Conversations publishes.
  const channelContextArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
  const parameterArn = (name: string) => `arn:aws:ssm:${scope.region}:${scope.account}:parameter${name}`;
  for (const c of a.sending) {
    // ITS ONE CLASSIFICATION: a subscribing connector's own, or a zoom connector's (`zoom.classification`).
    const classification = connectorClassificationOf(c) as string;
    const killSwitch = connectorSenderKillSwitchParameter(c.id);
    new ssm.StringParameter(scope, `ConnectorSenderKillSwitch-${c.id}`, {
      parameterName: killSwitch,
      description: `Pauses the outbound sends of connector "${c.id}": {"paused": true|false, "changedBy", "changedAt", "reason"}`,
      // CONSTANT, so a redeploy never resets a switch an operator has set.
      stringValue: JSON.stringify({ paused: false, changedBy: 'deploy', changedAt: 'initial' }),
    });
    const secret = `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${connectorSecretNames(RES_PREFIX, c.id).serviceSecret}-??????`;
    const ownRecords = [`#send#${c.id}#*`, `#echo#${c.id}#*`, `#rate#${c.id}#*`];
    const watchedKeys = [`watch#ref#${classification}#${c.id}#*`];
    const statements = [
      new iam.PolicyStatement({ sid: 'TheConnectorsServiceSecretAlone', actions: ['secretsmanager:GetSecretValue'], resources: [secret] }),
      new iam.PolicyStatement({ sid: 'ItsKillSwitchAndTheStoresName', actions: ['ssm:GetParameter'], resources: [parameterArn(killSwitch), parameterArn(SHARED_SSM.channelContextName)] }),
      new iam.PolicyStatement({
        sid: 'ItsOwnSendRecordsAlone', actions: ['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [a.replayTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ownRecords } },
      }),
      new iam.PolicyStatement({
        sid: 'ReadItsKindsWatchedKeysAlone', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': watchedKeys } },
      }),
      // A CREATING EVENT'S CONVERSATION (Zoom's `create_meeting`): its classification, by its immutable tag (a conversation's row records
      // none), of this app instance's conversations alone. A sender that creates nothing reads no conversation.
      ...((c.sends?.events ?? []).some((e) => VENDOR_OUTBOUND[c.vendor]?.events[e]?.creates)
        ? [new iam.PolicyStatement({ sid: 'AConversationsClassificationTag', actions: ['chime:ListTagsForResource'], resources: [`${a.appInstanceArn}/channel/*`] })] : []),
    ];
    const boundary = permissionsBoundary(scope, `ConnectorSenderBoundary-${c.id}`,
      `The boundary of the sender of connector "${c.id}": its service secret, its switch, its send records and its kind's watched keys alone`,
      [functionLogsBoundary(), ...statements.map((s) => s.copy({ sid: `Boundary${s.sid}` }))]);
    const role = new iam.Role(scope, `ConnectorSenderRole-${c.id}`, {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      permissionsBoundary: boundary,
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
      inlinePolicies: { Sender: new iam.PolicyDocument({ statements }) },
    });
    const config: ConnectorSenderConfig = {
      connectorId: c.id, vendor: String(c.vendor), classification, appInstanceArn: a.appInstanceArn, events: [...(c.sends?.events ?? [])],
      ...(c.sends?.from ? { from: c.sends.from } : {}),
      ...(c.zoom?.hostUserId ? { hostUserId: c.zoom.hostUserId } : {}),
      ...(c.zoom?.joinAuth ? { joinAuth: { optionId: c.zoom.joinAuth.optionId, domains: [...c.zoom.joinAuth.domains] } } : {}),
      secretName: connectorSecretNames(RES_PREFIX, c.id).serviceSecret, table: a.replayTable.tableName, killSwitchParameter: killSwitch,
    };
    const fn = new lambdaNodeJs.NodejsFunction(scope, `ConnectorSender-${c.id}`, {
      entry: path.join(__dirname, '../../lambda/src/connector-sender.ts'),
      handler: 'handler',
      functionName: connectorSenderFunctionName(RES_PREFIX, c.id),
      runtime: lambda.Runtime.NODEJS_20_X,
      // LONGER THAN ITS WORST CASE: a Zoom token and the call itself, each bounded by `SEND_TIMEOUT_MS`.
      timeout: cdk.Duration.seconds(30),
      memorySize: 256,
      role,
      environment: { CONNECTOR_SENDER: scope.toJsonString(config), CHANNEL_CONTEXT_PARAMETER: SHARED_SSM.channelContextName },
      bundling: a.bundling,
    });
    // THE ONE ALIAS THAT SERVES A SEND: its classification's router is granted it, and nothing else of the function.
    new lambda.Alias(scope, `ConnectorSenderRouterAlias-${c.id}`, { aliasName: SENDER_ROUTER_ALIAS, version: fn.currentVersion });
    // LAMBDA AUTHORIZES THE ALIAS'S CALL AGAINST THE VERSION BEHIND IT TOO, and the router's boundary names the alias by pattern, so
    // the version fell under its `DeclaredTargetsOnly` deny (refused on dev, 2026-12-01). A sender serves one classification, so it
    // carries that router's target tag, which the boundary admits whatever the qualifier; the grant names the version beside the
    // alias (`routerIntegrations`). A call made on the version itself is no send: the sender serves its `router` alias alone.
    tagRouterTarget(fn, classification);
    versions.set(c.id, fn.currentVersion.functionArn);
  }
  return versions;
}
