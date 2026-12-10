/**
 * THE IDENTITY PROVIDER'S ACCOUNT LINKER (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): core platform code,
 * built in the Identity stack beside `Identities` and the access log it writes, and only where an issuer declares
 * `accountProvisioning` and a connector declares `provisionedBy` naming it (tenet D10). Nothing of it exists otherwise.
 *
 *  - The linker function (`lambda/src/idp-account-linker.ts`), one invocation at a time, on a role of its own under a boundary of its
 *    own (`IdpAccountLinkerBoundary`): `Identities` writes only with a key, never a registry issuer's row or a marker, and never an
 *    update; every secret denied but its issuers' API clients; `events:PutEvents` of `ae.alert` alone.
 *  - Its policy (`Linker`): each provisioning issuer's rows read; each provisioned connector's rows and their markers read, and put
 *    and deleted alone; a person's rows by the `byPerson` index and a connector's rows by the `byIssuer` index, the keys and person alone; its access
 *    records; its issuers' `<instance>/idp/<issuer id>/api-client` secrets alone.
 *  - One rule per provisioning issuer on that issuer's partner event bus, matching its declared source, `SystemLog` and its adapter's
 *    event types (`idpProvisioningEventPattern`); the function's resource policy admits each rule's ARN alone. Retries, then a
 *    dead-letter queue and its alarm, which is told to the admins (`alarmToAdmins`).
 *  - Where a slack connector is provisioned, the reach that takes an unlinked account out of its bound channels at once
 *    (`grantSurfaceUnlinkRemoval`), as the link routes hold it.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { TOKEN_LINK_VENDORS, type RuntimeConnector } from '../config/connectors';
import { idpAccountLinkerFunctionName, idpApiClientSecretName, idpProvisioningEventPattern, type RuntimeIdpProvisioning } from '../config/idp-provisioning';
import { functionLogsBoundary, inThisAccount, permissionsBoundary } from './permissions-boundary';
import { ALERT_SOURCE, SHARED_SSM, alertEmitterWiring, alertRaiserPath } from '../stacks/agent-classification-common';
import { grantSurfaceUnlinkRemoval, neverWritesASignIn } from './vendor-account-link';
import { LINK_HOLD_FAMILY } from '../../lambda/src/lib/vendor-account-link';
import { alarmToAdmins } from './admin-alarm-action';

export interface IdpAccountLinkerProps {
  appInstanceArn: string;
  resourcePrefix: string;
  identities: dynamodb.ITable;
  accessLog: dynamodb.ITable;
  /** The registry issuers' ids: a sign-in's row is `<issuer id>|<subject>`, which the boundary never lets this role write. */
  issuerIds: readonly string[];
  /** The issuers whose provisioning links something (`runtimeIdpProvisioning`). */
  provisioning: readonly RuntimeIdpProvisioning[];
  /** The connectors those issuers provision, in their runtime form. */
  connectors: readonly RuntimeConnector[];
  /**
   * The vendor link's state table, where a person may link their own accounts: the linker claims the same per-person, per-connector
   * hold there (`link-hold#<namespace>#<person>`) before it links, so a person's own link and the provider's never both stand.
   */
  linkStateTable?: dynamodb.ITable;
}

/** How many times an event is retried before it is kept in the dead-letter queue. */
export const IDP_LINKER_RETRY = { targetRetryAttempts: 8, maxEventAgeHours: 24, functionRetryAttempts: 2, dlqRetentionDays: 14 } as const;

export class IdpAccountLinker extends Construct {
  readonly function: lambda.IFunction;
  readonly role: iam.IRole;
  readonly rules: events.Rule[] = [];

  constructor(scope: Construct, id: string, props: IdpAccountLinkerProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const connectorIds = [...new Set(props.provisioning.flatMap((p) => p.apps.map((a) => a.connectorId)))];
    const provisioned = props.connectors.filter((c) => connectorIds.includes(c.id));
    if (!provisioned.length || provisioned.length !== connectorIds.length) throw new Error('IdpAccountLinker: every provisioned connector is a declared one');
    const secretArns = props.provisioning.map((p) => `arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:${idpApiClientSecretName(props.resourcePrefix, p.issuerId)}-??????`);
    const surface = provisioned.filter((c) => TOKEN_LINK_VENDORS.includes(c.vendor));
    // THE NAMESPACES ITS CATCH-UP LISTS: each provisioned connector's own (a provisioned connector's namespace is its id).
    const namespaces = provisioned.map((c) => c.id);

    const boundary = permissionsBoundary(this, 'Boundary',
      'The boundary of the identity provider\'s account linker: provisioned connectors\' rows alone, never a sign-in, its record, its issuers\' API clients and the admin notice', [
        functionLogsBoundary(),
        new iam.PolicyStatement({
          sid: 'BoundaryTheServicesTheLinkerUses',
          actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'secretsmanager:GetSecretValue', 'events:PutEvents',
            // The new link's mail, through Notifications' hand-off; an event no retry processed, kept in its dead-letter queue.
            'sqs:SendMessage',
            // A provisioned client surface: an unlinked account's removal from the person's bound channels.
            ...(surface.length ? ['chime:ListChannelMembershipsForAppInstanceUser', 'dynamodb:UpdateItem', 'ssm:GetParameter'] : [])],
          resources: inThisAccount(['dynamodb:GetItem', 'secretsmanager:GetSecretValue', 'events:PutEvents', 'sqs:SendMessage', ...(surface.length ? ['chime:ListChannelMembershipsForAppInstanceUser', 'ssm:GetParameter'] : [])]),
        }),
        // The new link's mail, through Notifications' hand-off alias.
        new iam.PolicyStatement({ sid: 'BoundaryTheMailHandOff', actions: ['lambda:InvokeFunction'], resources: ['*'] }),
        new iam.PolicyStatement({ sid: 'BoundaryOnlyItsIssuersApiClients', effect: iam.Effect.DENY, actions: ['secretsmanager:GetSecretValue'], notResources: secretArns }),
        // NEVER A SIGN-IN'S ROW OR A MARKER, never a write that names no key, never an update of `Identities`: the same statements as
        // every role that links a vendor account.
        ...neverWritesASignIn(props.identities.tableArn, props.issuerIds),
        // NEVER A SCAN OF `Identities` OR ANY OF ITS INDEXES, and a namespace's rows by `byIssuer` for its provisioned connectors alone.
        new iam.PolicyStatement({
          sid: 'BoundaryNeverScansIdentities', effect: iam.Effect.DENY, actions: ['dynamodb:Scan'], resources: [props.identities.tableArn, `${props.identities.tableArn}/index/*`],
        }),
        new iam.PolicyStatement({
          sid: 'BoundaryOnlyItsConnectorsNamespaces', effect: iam.Effect.DENY, actions: ['dynamodb:Query'], resources: [`${props.identities.tableArn}/index/byIssuer`],
          conditions: { 'ForAnyValue:StringNotEquals': { 'dynamodb:LeadingKeys': namespaces } },
        }),
        new iam.PolicyStatement({
          sid: 'BoundaryNoNamespaceQueryWithoutAKey', effect: iam.Effect.DENY, actions: ['dynamodb:Query'], resources: [`${props.identities.tableArn}/index/byIssuer`],
          conditions: { Null: { 'dynamodb:LeadingKeys': 'true' } },
        }),
        new iam.PolicyStatement({
          sid: 'BoundaryOnlyTheAdminNotice', effect: iam.Effect.DENY, actions: ['events:PutEvents'], resources: ['*'],
          conditions: { StringNotEquals: { 'events:source': [ALERT_SOURCE] } },
        }),
      ]);

    const rowKeys = provisioned.map((c) => `${c.id}|*`);
    const alerts = alertEmitterWiring(this);
    const role = new iam.Role(this, 'Role', {
      // On the raiser path: the admin notice bus admits its notices by the path (DESIGN-EVENT-TARGETS 13.2).
      path: alertRaiserPath(),
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      permissionsBoundary: boundary,
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
      inlinePolicies: {
        Linker: new iam.PolicyDocument({
          statements: [
            // THE PERSON: each provisioning issuer's own row of a user. THE ACCOUNT: its connector's row, and its offboarded marker.
            new iam.PolicyStatement({
              sid: 'ReadTheIssuersRowsAndTheConnectorsRows', actions: ['dynamodb:GetItem'], resources: [props.identities.tableArn],
              conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...props.provisioning.map((p) => `${p.issuerId}|*`), ...rowKeys, ...provisioned.map((c) => `revoked#${c.id}#*`)] } },
            }),
            new iam.PolicyStatement({
              sid: 'WriteAProvisionedConnectorsRowAlone', actions: ['dynamodb:PutItem', 'dynamodb:DeleteItem'], resources: [props.identities.tableArn],
              conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': rowKeys }, Null: { 'dynamodb:LeadingKeys': 'false' } },
            }),
            // A PERSON'S ROWS BY THE `byPerson` INDEX: the key and person alone.
            new iam.PolicyStatement({
              sid: 'ReadAPersonsRowsKeyAndPersonAlone', actions: ['dynamodb:Query'],
              resources: [`${props.identities.tableArn}/index/byPerson`],
              conditions: {
                StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
                'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['issuerSubject', 'personArn'] },
              },
            }),
            // A PROVISIONED CONNECTOR'S ROWS for the operator's catch-up, by the `byIssuer` index with that connector's namespace as the
            // leading key, the keys and person alone: `issuer` is the index's own key, which `dynamodb:Attributes` must name for the
            // Query to be allowed at all. No Scan: a Scan names no key, so nothing could hold it to a namespace.
            new iam.PolicyStatement({
              sid: 'ReadAProvisionedConnectorsRowsKeyAndPersonAlone', actions: ['dynamodb:Query'],
              resources: [`${props.identities.tableArn}/index/byIssuer`],
              conditions: {
                'ForAllValues:StringEquals': { 'dynamodb:LeadingKeys': namespaces, 'dynamodb:Attributes': ['issuerSubject', 'issuer', 'personArn'] },
                StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
                Null: { 'dynamodb:LeadingKeys': 'false' },
              },
            }),
            new iam.PolicyStatement({ sid: 'RecordEveryLinkUnlinkAndConflict', actions: ['dynamodb:PutItem'], resources: [props.accessLog.tableArn] }),
            // ONE LINK OF A CONNECTOR AT A TIME PER PERSON: the hold a person's own link claims, its provisioned connectors' alone, put alone.
            ...(props.linkStateTable ? [new iam.PolicyStatement({
              sid: 'ClaimsAPersonsLinkHoldAlone', actions: ['dynamodb:PutItem'], resources: [props.linkStateTable.tableArn],
              conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': namespaces.map((ns) => `${LINK_HOLD_FAMILY}${ns}#*`) }, Null: { 'dynamodb:LeadingKeys': 'false' } },
            })] : []),
            new iam.PolicyStatement({ sid: 'ItsIssuersApiClientsAlone', actions: ['secretsmanager:GetSecretValue'], resources: secretArns }),
          ],
        }),
      },
    });
    // TELL THE ADMINS, through the one helper every raiser's grant comes from.
    alerts.grant(role, ['idp-link-conflict', 'idp-answer-unclear']);
    if (surface.length) grantSurfaceUnlinkRemoval(this, role, { appInstanceArn: props.appInstanceArn, resourcePrefix: props.resourcePrefix, tokenLinking: surface });

    const dlq = new sqs.Queue(this, 'Dlq', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(IDP_LINKER_RETRY.dlqRetentionDays),
    });
    const fn = new lambdaNodeJs.NodejsFunction(this, 'Function', {
      entry: path.join(__dirname, '../../lambda/src/idp-account-linker.ts'),
      handler: 'handler',
      // A FIXED NAME, which the operator's catch-up invokes with their own credentials.
      functionName: idpAccountLinkerFunctionName(props.resourcePrefix),
      runtime: lambda.Runtime.NODEJS_20_X,
      // The operator's catch-up reads every assignment of each declared app, and stops short of this with an outcome that says so.
      timeout: cdk.Duration.minutes(15),
      memorySize: 256,
      role,
      // ONE AT A TIME: two reads of the provider never interleave their writes.
      reservedConcurrentExecutions: 1,
      retryAttempts: IDP_LINKER_RETRY.functionRetryAttempts,
      deadLetterQueue: dlq,
      environment: {
        IDP_PROVISIONING: JSON.stringify(props.provisioning),
        CONNECTORS: JSON.stringify(provisioned),
        IDENTITIES_TABLE: props.identities.tableName,
        ACCESS_LOG_TABLE: props.accessLog.tableName,
        IDP_SECRET_PREFIX: props.resourcePrefix,
        ...alerts.env,
        // THE MAIL FUNCTION IS NAMED ONLY WITH ITS INVOKE (`grantMailHandOff`): without notifications the linker names none, and
        // sends no mail it could not send.
        // THE APP INSTANCE an operator's unlink names its person in.
        APP_INSTANCE_ARN: props.appInstanceArn,
        ...(props.linkStateTable ? { LINK_STATE_TABLE: props.linkStateTable.tableName } : {}),
        ...(surface.length ? {
          CHANNEL_CONTEXT_PARAMETER: SHARED_SSM.channelContextName, SERVICE_ADMIN_ARN: `${props.appInstanceArn}/user/${props.resourcePrefix}-admin`,
          CONNECTOR_SECRET_PREFIX: props.resourcePrefix,
        } : {}),
      },
      bundling: { minify: false, forceDockerBundling: false },
    });

    // ONE RULE PER PROVISIONING ISSUER, on its own partner event bus, pinned to its declared source.
    for (const p of props.provisioning) {
      const pattern = idpProvisioningEventPattern(p);
      const rule = new events.Rule(this, `Events-${p.issuerId}`, {
        description: `The ${p.adapter} System Log events of issuer ${p.issuerId} that may change whose vendor accounts are linked`,
        eventBus: events.EventBus.fromEventBusName(this, `Bus-${p.issuerId}`, p.eventSource),
        eventPattern: { source: pattern.source, detailType: pattern['detail-type'], detail: pattern.detail },
      });
      rule.addTarget(new targets.LambdaFunction(fn, {
        deadLetterQueue: dlq,
        retryAttempts: IDP_LINKER_RETRY.targetRetryAttempts,
        maxEventAge: cdk.Duration.hours(IDP_LINKER_RETRY.maxEventAgeHours),
      }));
      this.rules.push(rule);
    }

    // AN EVENT NO RETRY PROCESSED IS TOLD TO THE ADMINS, when it is kept and when the queue is empty again.
    const undelivered = new cloudwatch.Alarm(this, 'DlqAlarm', {
      alarmName: `${stack.stackName}-idp-account-link-undelivered`,
      alarmDescription: 'An identity provider event reached the account linker and was not processed after every retry; it is kept in the '
        + 'linker\'s dead-letter queue. Run the catch-up (npm run idp-links -- reconcile). See docs/specs/communication/SPEC-CONNECTORS.md.',
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: cdk.Duration.minutes(5), statistic: 'Maximum' }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarmToAdmins(undelivered, 'IdpAccountLinkerAlarm', 'Identity provider account linker: an event was not processed');
    this.function = fn;
    this.role = role;
  }

  /**
   * EVERY NEW LINK IS TOLD TO ITS PERSON, where notifications are declared: the invoke of the transactional mail function, by its fixed
   * name, on the linker's own role and in this stack. Granted from here rather than attached from Notifications, so no export ties
   * the two stacks: removing provisioning removes the role and its grant together, and removing notifications removes the grant.
   */
  grantMailHandOff(functionName: string): void {
    const stack = cdk.Stack.of(this);
    (this.role as iam.Role).addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'HandsTheEmailToNotifications', actions: ['lambda:InvokeFunction'],
      // ITS OWN ALIAS ALONE: the mail function sends an account-linked mail through it, and nothing else.
      resources: [`arn:aws:lambda:${stack.region}:${stack.account}:function:${functionName}:account-linked`],
    }));
    // NAMED WITH ITS GRANT: the linker reads the mail function from its environment only where it may invoke it.
    (this.function as lambda.Function).addEnvironment('TRANSACTIONAL_MAIL_FUNCTION', functionName);
  }
}
