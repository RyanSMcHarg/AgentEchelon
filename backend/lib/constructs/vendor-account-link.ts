/**
 * A PERSON LINKS THEIR OWN VENDOR ACCOUNT (P-13; `lambda/src/lib/vendor-account-link.ts`): core platform, built in the Identity
 * stack of every deployment beside `Identities` and the access log it writes.
 *
 *  - Always: the link state table (one item per started link, by the hash of its state, expiring), the link routes on `PersonApi`
 *    (`connector-link-routes.ts`), and their role inside its own boundary, `VendorAccountLinkBoundary`, which denies every
 *    `Identities` write to a sign-in's row (any registry issuer's namespace) or a marker, and every secret but the linking connectors' own OAuth clients (all of them, where none links).
 *  - Only for each declared connector that declares `link` (a layer): the role's put and delete of that connector's own rows
 *    (`<connector id>|*`), its read of them and their offboarded markers, and its OAuth client secret. A deployment with no linking
 *    connector holds no `Identities` write and no secret, and refuses every link request (`UNKNOWN_CONNECTOR`).
 *  - Only where a client surface connector AND a connector declaring `link.surfaceRedirectUri` are declared (`surfaceLinkableConnectors`):
 *    the vendor link started from the app home, its unauthenticated offer, signed-in and return routes and its IAM-authorized confirm route, the
 *    role's update and delete of `vendor-offer#*`, its put and delete of `vendor-pending#*` in the link token table, and its invoke of each
 *    surface connector's sender's `link-confirm` alias. The confirm route writes through the same `writeLink` as every other link.
 */
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import { Construct } from 'constructs';
import { SLACK_WATCH_FAMILY } from '../../lambda/src/lib/connectors/slack-keys';
import {
  SURFACE_VENDOR_LINK_PATH, TOKEN_LINK_VENDORS, VENDOR_OFFER_PATH, VENDOR_OFFER_PREFIX, VENDOR_PENDING_PREFIX, VENDOR_RETURN_PATH, VENDOR_SIGNED_IN_PATH, connectorSecretNames,
  surfaceLinkTableName, surfaceLinkableConnectors, surfaceSenderFunctionName, type RuntimeConnector,
} from '../config/connectors';
import { sharedOriginsEnv } from '../config/app-origins';
import { dataRemovalPolicy } from '../config/environment';
import { functionLogsBoundary, inThisAccount, permissionsBoundary } from './permissions-boundary';
import { CAPABILITY_RESOURCES, SHARED_SSM, STACK_PREFIX, projectedRowReadConditions } from '../stacks/agent-classification-common';
import { grantIssuerRegistry } from './trusted-issuers';
import type { RouteSpec } from './http-api';

/**
 * AN UNLINKED CLIENT SURFACE ACCOUNT LEAVES THE PERSON'S BOUND CHANNELS AT ONCE (`removeUnlinkedAccount`): the reach every role that
 * unlinks one holds, the link routes' and the identity provider's linker's alike. The person's memberships as the service admin, each
 * conversation's `surfaces` alone, the `ended` mark on a direct binding's top-level watch of a token-linking connector at its own
 * classification alone, never a private thread's watch, and each surface sender's `unlink` alias, which may only remove.
 */
export function grantSurfaceUnlinkRemoval(scope: Construct, role: iam.IRole, a: { appInstanceArn: string; resourcePrefix: string; tokenLinking: readonly RuntimeConnector[] }): void {
  const stack = cdk.Stack.of(scope);
  const channelContextArn = `arn:aws:dynamodb:${stack.region}:${stack.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
  role.addToPrincipalPolicy(new iam.PolicyStatement({
    sid: 'APersonsConversationsAsTheServiceAdmin', actions: ['chime:ListChannelMembershipsForAppInstanceUser'],
    resources: [a.appInstanceArn, `${a.appInstanceArn}/user/*`],
  }));
  // A CONVERSATION'S `surfaces` ALONE, read by its key with a projection naming it (`projectedRowReadConditions`): a read with
  // no projection carries no `dynamodb:Attributes` and is refused, so no other field of the row is readable here.
  role.addToPrincipalPolicy(new iam.PolicyStatement({
    sid: 'AConversationsSurfaces', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
    conditions: projectedRowReadConditions([`${a.appInstanceArn}/channel/*`], ['surfaces']),
  }));
  // AN UNLINKED ACCOUNT'S DIRECT BINDINGS END AT ONCE, by the `ended` mark on a direct conversation's top-level watch of a token
  // linking connector, at its own classification, alone: no watch is deleted, no other watch is touched, and no conversation's row.
  // The watch's `room` and `user`, which the mark's condition reads (`unbindDirect`), are named, as an attribute a conditional write
  // evaluates is accessed.
  role.addToPrincipalPolicy(new iam.PolicyStatement({
    sid: 'EndsAnUnlinkedAccountsDirectBindings', actions: ['dynamodb:UpdateItem'], resources: [channelContextArn],
    conditions: {
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': a.tokenLinking.filter((c) => c.slack).map((c) => `${SLACK_WATCH_FAMILY}${c.slack!.classification}#${c.id}#*#D*`) },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'ended', 'room', 'user'] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    },
  }));
  // A PRIVATE THREAD'S WATCH (`<direct channel>:<thread>`) is never touched here.
  role.addToPrincipalPolicy(new iam.PolicyStatement({
    sid: 'NeverAPrivateThreadsWatch', effect: iam.Effect.DENY, actions: ['dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:PutItem'], resources: [channelContextArn],
    conditions: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': [`${SLACK_WATCH_FAMILY}*:*`] } },
  }));
  role.addToPrincipalPolicy(new iam.PolicyStatement({ sid: 'TheConversationStoresName', actions: ['ssm:GetParameter'], resources: [`arn:aws:ssm:${stack.region}:${stack.account}:parameter${SHARED_SSM.channelContextName}`] }));
  role.addToPrincipalPolicy(new iam.PolicyStatement({
    sid: 'EachSurfaceSendersUnlinkAlone', actions: ['lambda:InvokeFunction'],
    resources: a.tokenLinking.map((c) => `arn:aws:lambda:${stack.region}:${stack.account}:function:${surfaceSenderFunctionName(a.resourcePrefix, c.id)}:unlink`),
  }));
}

/**
 * NEVER A SIGN-IN'S ROW OR A MARKER, the boundary of every role that links a vendor account (the link routes' and the identity
 * provider's linker's alike): a write in a registry issuer's namespace or `revoked#`, a write that names no key, and any update of
 * `Identities` are denied.
 */
export function neverWritesASignIn(identitiesArn: string, issuerIds: readonly string[]): iam.PolicyStatement[] {
  const writes = ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem', 'dynamodb:BatchWriteItem'];
  return [
    new iam.PolicyStatement({
      sid: 'BoundaryNeverWritesASignIn', effect: iam.Effect.DENY, actions: writes, resources: [identitiesArn],
      conditions: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': [...issuerIds.map((i) => `${i}|*`), 'revoked#*'] } },
    }),
    new iam.PolicyStatement({
      sid: 'BoundaryNoIdentitiesWriteWithoutAKey', effect: iam.Effect.DENY, actions: writes, resources: [identitiesArn],
      conditions: { Null: { 'dynamodb:LeadingKeys': 'true' } },
    }),
    new iam.PolicyStatement({ sid: 'BoundaryNeverUpdatesIdentities', effect: iam.Effect.DENY, actions: ['dynamodb:UpdateItem', 'dynamodb:BatchWriteItem'], resources: [identitiesArn] }),
  ];
}

export interface VendorAccountLinkProps {
  appInstanceArn: string;
  selfPoolId: string;
  resourcePrefix: string;
  identities: dynamodb.ITable;
  accessLog: dynamodb.ITable;
  /** The registry issuers' ids: a sign-in's row is `<issuer id>|<subject>`, which the boundary never lets this role write. */
  issuerIds: readonly string[];
  /** The declared connectors that declare `link`, in their runtime form. Empty: every link request is refused. */
  linking: readonly RuntimeConnector[];
}

export class VendorAccountLink extends Construct {
  readonly routes: RouteSpec[];
  readonly function: lambda.IFunction;
  readonly role: iam.IRole;
  /** The link state table, whose `link-hold#` rows serialize a person's links of one connector, the identity provider's linker's included. */
  readonly stateTable: dynamodb.ITable;

  constructor(scope: Construct, id: string, props: VendorAccountLinkProps) {
    super(scope, id);
    const stack = cdk.Stack.of(this);
    const stateTable = new dynamodb.Table(this, 'LinkStateTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: dataRemovalPolicy(this),
    });
    this.stateTable = stateTable;
    // A CONNECTOR LINKS BY ITS VENDOR'S OAUTH (`link`) OR BY A LINK TOKEN ITS PERSON VEND MINTS (`TOKEN_LINK_VENDORS`).
    const oauthLinking = props.linking.filter((c) => c.link);
    const tokenLinking = props.linking.filter((c) => TOKEN_LINK_VENDORS.includes(c.vendor));
    // A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME, only where a surface connector and a connector declaring its surface
    // redirect are both declared (integrated edition PLAN, Phase 4b step 1).
    const surfaceLinkable = tokenLinking.length ? surfaceLinkableConnectors(props.linking) : [];
    // THE LINKING CONNECTORS' OWN OAUTH CLIENTS ALONE; with none, every secret is denied.
    const ownSecrets = [...oauthLinking, ...tokenLinking].map((c) => `arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:${connectorSecretNames(props.resourcePrefix, c.id).oauthClient}-??????`);
    const boundary = permissionsBoundary(this, 'Boundary',
      'The boundary of the vendor-account link routes: linked-account rows alone, never a sign-in, its state, its record and the connectors\' secrets', [
        functionLogsBoundary(),
        new iam.PolicyStatement({
          sid: 'BoundaryTheServicesTheLinkUses',
          actions: ['dynamodb:GetItem', 'dynamodb:Query', 'dynamodb:PutItem', 'dynamodb:DeleteItem', 'secretsmanager:GetSecretValue', 'ssm:GetParameter',
            // A client surface: the new link's mail, and an unlinked account's removal from the person's bound channels.
            // The `ended` mark on an unlinked account's direct binding, and a vendor link offer started once, are its updates; `Identities`
            // takes none (`BoundaryNeverUpdatesIdentities`).
            ...(tokenLinking.length ? ['chime:ListChannelMembershipsForAppInstanceUser', 'dynamodb:UpdateItem'] : [])],
          resources: inThisAccount(['dynamodb:GetItem', 'secretsmanager:GetSecretValue', 'ssm:GetParameter', ...(tokenLinking.length ? ['chime:ListChannelMembershipsForAppInstanceUser'] : [])]),
        }),
        // A client surface: the new link's mail, through Notifications' hand-off alias.
        ...(tokenLinking.length ? [new iam.PolicyStatement({ sid: 'BoundaryTheMailHandOff', actions: ['lambda:InvokeFunction'], resources: ['*'] })] : []),
        new iam.PolicyStatement({
          sid: 'BoundaryOnlyTheConnectorsSecrets',
          effect: iam.Effect.DENY,
          actions: ['secretsmanager:GetSecretValue'],
          ...(ownSecrets.length ? { notResources: ownSecrets } : { resources: ['*'] }),
        }),
        ...neverWritesASignIn(props.identities.tableArn, props.issuerIds),
      ]);
    const role = new iam.Role(this, 'Role', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      permissionsBoundary: boundary,
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
      inlinePolicies: {
        Link: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({ sid: 'StartAndTakeALinkState', actions: ['dynamodb:PutItem', 'dynamodb:DeleteItem'], resources: [stateTable.tableArn] }),
            // A PERSON'S ROWS BY THE `byPerson` INDEX, their key and person alone: the index's partition is the person, so a row's
            // issuer cannot be named here; what a query may read is narrowed to the two attributes the link compares instead.
            new iam.PolicyStatement({
              sid: 'ReadThePersonsOwnRows', actions: ['dynamodb:Query'], resources: [`${props.identities.tableArn}/index/byPerson`],
              conditions: {
                StringEquals: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
                'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['issuerSubject', 'personArn'] },
              },
            }),
            new iam.PolicyStatement({ sid: 'RecordEveryLinkAndUnlink', actions: ['dynamodb:PutItem'], resources: [props.accessLog.tableArn] }),
          ],
        }),
      },
    });
    // EACH LINKING CONNECTOR'S OWN REACH, a policy of its own, present only where one is declared.
    if (props.linking.length) {
      const rowKeys = props.linking.map((c) => `${c.id}|*`);
      new iam.Policy(this, 'LinkingConnectors', {
        roles: [role],
        statements: [
          new iam.PolicyStatement({
            sid: 'ReadALinkedAccountRowAndItsMarker',
            actions: ['dynamodb:GetItem'],
            resources: [props.identities.tableArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...rowKeys, ...props.linking.map((c) => `revoked#${c.id}#*`)] } },
          }),
          new iam.PolicyStatement({
            sid: 'WriteALinkedAccountRowAlone',
            actions: ['dynamodb:PutItem', 'dynamodb:DeleteItem'],
            resources: [props.identities.tableArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': rowKeys }, Null: { 'dynamodb:LeadingKeys': 'false' } },
          }),
          ...(oauthLinking.length || tokenLinking.length ? [new iam.PolicyStatement({
            sid: 'ItsConnectorsOAuthClients',
            actions: ['secretsmanager:GetSecretValue'],
            resources: [...oauthLinking, ...tokenLinking].map((c) => `arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:${connectorSecretNames(props.resourcePrefix, c.id).oauthClient}-??????`),
          })] : []),
        ],
      });
    }
    // A MINTED LINK TOKEN WAITS HERE, by a fixed name, only where a connector links by one: the connector's person vend puts it
    // (`connectors-stack.ts`), and these routes take it once, by a delete, on the person's own session.
    const tokenTable = tokenLinking.length ? new dynamodb.Table(this, 'SurfaceLinkTokens', {
      tableName: surfaceLinkTableName(props.resourcePrefix),
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: dataRemovalPolicy(this),
    }) : undefined;
    if (tokenTable) {
      grantSurfaceUnlinkRemoval(this, role, { appInstanceArn: props.appInstanceArn, resourcePrefix: props.resourcePrefix, tokenLinking });
      role.addToPrincipalPolicy(new iam.PolicyStatement({
        // READ TO BE CONFIRMED, TAKEN ONCE WHEN SPENT OR DISCARDED.
        sid: 'ReadAndTakeALinkTokenOnce', actions: ['dynamodb:GetItem', 'dynamodb:DeleteItem'], resources: [tokenTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-link#*'] } },
      }));
    }
    // A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME: an offer the person vend minted is started once (an update) and taken
    // once (a delete); a pending link is written and taken once; its card goes through each surface connector's `link-confirm` alias.
    if (tokenTable && surfaceLinkable.length) {
      role.addToPrincipalPolicy(new iam.PolicyStatement({
        sid: 'StartsAndTakesAVendorOfferOnce', actions: ['dynamodb:UpdateItem', 'dynamodb:DeleteItem'], resources: [tokenTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${VENDOR_OFFER_PREFIX}*`] } },
      }));
      // A PENDING LINK IS WRITTEN ONCE, DECIDED ONCE (an update that marks its first press, which the same press retried decides again),
      // and taken back where its card could not be sent.
      role.addToPrincipalPolicy(new iam.PolicyStatement({
        sid: 'WritesAndDecidesAPendingVendorLinkOnce', actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'], resources: [tokenTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${VENDOR_PENDING_PREFIX}*`] } },
      }));
      role.addToPrincipalPolicy(new iam.PolicyStatement({
        sid: 'EachSurfaceSendersLinkConfirmAlone', actions: ['lambda:InvokeFunction'],
        resources: tokenLinking.map((c) => `arn:aws:lambda:${stack.region}:${stack.account}:function:${surfaceSenderFunctionName(props.resourcePrefix, c.id)}:link-confirm`),
      }));
    }
    const fn = new lambdaNodeJs.NodejsFunction(this, 'VendorAccountLinkRoutes', {
      entry: path.join(__dirname, '../../lambda/src/connector-link-routes.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      // A completion is three vendor calls of at most five seconds each.
      timeout: cdk.Duration.seconds(25),
      memorySize: 256,
      role,
      environment: {
        // The linking connectors alone; none, and every link request is refused.
        CONNECTORS: JSON.stringify(props.linking),
        LINK_STATE_TABLE: stateTable.tableName,
        // A NEW LINK IS TOLD TO ITS PERSON by Notifications' mail (a slack connector requires notifications, refused at synth otherwise).
        ...(tokenTable ? {
          SURFACE_LINK_TABLE: tokenTable.tableName, TRANSACTIONAL_MAIL_FUNCTION: CAPABILITY_RESOURCES.transactionalMail,
          CHANNEL_CONTEXT_PARAMETER: SHARED_SSM.channelContextName, SERVICE_ADMIN_ARN: `${props.appInstanceArn}/user/${props.resourcePrefix}-admin`,
        } : {}),
        IDENTITIES_TABLE: props.identities.tableName,
        ACCESS_LOG_TABLE: props.accessLog.tableName,
        CONNECTOR_SECRET_PREFIX: props.resourcePrefix,
        APP_INSTANCE_ARN: props.appInstanceArn,
        ALLOWED_ORIGIN: sharedOriginsEnv(this),
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    // The caller is the person the edge resolved, read through the registry.
    grantIssuerRegistry(fn);
    this.function = fn;
    this.role = role;
    const throttle = { rate: 5, burst: 10 };
    this.routes = [
      { api: 'person', method: 'GET', path: '/connectors/links', handler: fn, capability: 'core', throttle },
      { api: 'person', method: 'POST', path: '/connectors/{connectorId}/link', handler: fn, capability: 'core', throttle },
      { api: 'person', method: 'POST', path: '/connectors/{connectorId}/link/callback', handler: fn, capability: 'core', throttle },
      { api: 'person', method: 'DELETE', path: '/connectors/{connectorId}/link', handler: fn, capability: 'core', throttle },
      // A LINK TOKEN SPENT, only where a connector links by one.
      ...(tokenTable ? (['peek', 'start', 'discard'] as const).map((step) => ({ api: 'person' as const, method: 'POST' as const, path: `/connectors/{connectorId}/link/token/${step}`, handler: fn, capability: 'core' as const, throttle })) : []),
      // A VENDOR ACCOUNT LINKED FROM A CLIENT SURFACE'S APP HOME, only where one is linkable there: the offer's start, Slack's and the vendor's
      // returns carry no session (the offer's token, each single-use state and the browser's binding cookie are their credentials), so they are
      // person pages, behind AWS WAF's per-address limit (`PersonPagesApi`); the confirmation is IAM-authorized, for the classification's
      // vendor-link role alone.
      ...(tokenTable && surfaceLinkable.length ? [
        { api: 'pages' as const, method: 'GET' as const, path: VENDOR_OFFER_PATH, handler: fn, capability: 'core' as const },
        { api: 'pages' as const, method: 'GET' as const, path: VENDOR_SIGNED_IN_PATH, handler: fn, capability: 'core' as const },
        { api: 'pages' as const, method: 'GET' as const, path: VENDOR_RETURN_PATH, handler: fn, capability: 'core' as const },
        { api: 'person' as const, method: 'POST' as const, path: SURFACE_VENDOR_LINK_PATH, handler: fn, capability: 'core' as const, auth: 'iam' as const, throttle },
      ] : []),
    ];
  }

  /**
   * EVERY NEW LINK IS TOLD TO ITS PERSON through the transactional mail function, named by its fixed name and granted on this role
   * here in Identity, so no export ties Identity to Notifications and a surface connector can be removed with one deploy.
   */
  grantMailHandOff(functionName: string): void {
    const stack = cdk.Stack.of(this);
    (this.role as iam.Role).addToPrincipalPolicy(new iam.PolicyStatement({
      sid: 'HandsTheEmailToNotifications', actions: ['lambda:InvokeFunction'],
      // ITS OWN ALIAS ALONE: the mail function sends an account-linked mail through it, and nothing else.
      resources: [`arn:aws:lambda:${stack.region}:${stack.account}:function:${functionName}:account-linked`],
    }));
  }
}
