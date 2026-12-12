/**
 * THE CAPABILITY REGISTRY: what a deployment may declare in `capabilities`, and what each one stands up.
 *
 * A deployment is the required core (the stacks every deployment has, and one `Assistants-<classification>`
 * stack per classification the profile registry declares) plus the capabilities `deploy.config.json`
 * names. `bin/backend.ts` creates exactly that: a capability that is not declared leaves no stack
 * behind, and every consumer in the core learns at synth whether a capability is present, from a value
 * bin passes it, never from a parameter it finds missing at runtime.
 *
 * Each entry carries:
 *  - `requires`: the capabilities it cannot run without. Synth refuses a declaration missing one.
 *  - `stacks`: the stacks it stands up, without the instance prefix. Bin checks the factory builds
 *    exactly these.
 *  - `attaches`: the stacks outside its own that change when it is declared, and how. These are its
 *    attach points; nothing else changes.
 *  - `stage`: every capability is `surface`, built after the core (the assistant stacks and the channel
 *    flow included) and wired to it: a capability attaches its own grants and resources to the core, and
 *    the core is told only the fixed names of what it uses (`CAPABILITY_RESOURCES`), so declaring one
 *    changes a core stack's environment and nothing else (STACKS.md, additivity).
 *  - `build`: the stack factory, or `notBuilt`: the reason synth refuses the capability, for one
 *    whose stacks do not exist yet.
 *
 * Adding a capability is one entry here and its own stack file.
 *
 * The stack classes are loaded inside each factory rather than at the top, so a reader of the registry's
 * data (the deploy matrix, the API reference, `deploy.mjs`'s tests) does not load every stack module.
 */
import type * as cdk from 'aws-cdk-lib';
import type { MessagingStack } from '../stacks/messaging-stack';
import type { IdentityStack } from '../stacks/identity-stack';
import type { ConversationsStack } from '../stacks/conversations-stack';
import type { ArchiveStackAurora } from '../stacks/archive-stack-aurora';
import type { IArchiveStackOutputs } from '../interfaces/archive-stack-interface';
import type { AssistantsStack } from '../stacks/assistant-profile-stack';
import type { ChannelFlowStack } from '../stacks/channel-flow-stack';

/** The core stacks a capability's factory may wire to. */
export interface CoreStacks {
  messaging: MessagingStack;
  identity: IdentityStack;
  conversations: ConversationsStack;
  archive: IArchiveStackOutputs & cdk.Stack;
  /** The Archive stack, in Aurora mode only. */
  aurora?: ArchiveStackAurora;
}

/** Deployment settings a capability's factory reads, resolved once from the context by bin. */
export interface DeploymentSettings {
  appUrl: string;
  senderEmail: string;
  senderEmailPreVerified: boolean;
  enableManagedWaf: boolean;
  wafRateLimit?: number;
  wafAllowedIps: string[];
  /**
   * Whether this deployment's own pool is a trusted issuer, which the email bridge resolves a
   * recipient's contact through. False, the Notifications stack carries no bridge.
   */
  notifyBridge: boolean;
  /** The other pools the trusted-issuer registry declares, for a recipient of another issuer. */
  notifyAdditionalUserPoolIds: string[];
  /** The group that marks an admin of this deployment's own pool (the registry's `adminGroups`), or undefined for `admins`. */
  adminGroupName?: string;
  /**
   * The sample host page's origin, from the opt-in `WidgetHost` stack, when the guest issuer lists
   * `"widget-host"` (`WIDGET_HOST_ORIGIN`, lib/config/issuers.ts); the widget names it in `frame-ancestors`.
   */
  widgetHostOrigin?: string;
}

export interface CapabilityBuildContext {
  app: cdk.App;
  env: cdk.Environment;
  /** The instance's stack-name prefix (`STACK_PREFIX`). */
  prefix: string;
  declared: DeclaredCapabilities;
  /** The classifications this deployment creates an `Assistants-*` stack for. */
  classifications: readonly string[];
  settings: DeploymentSettings;
  core: CoreStacks;
  /** The assistant stacks. */
  assistants: readonly AssistantsStack[];
  /** The channel flow. */
  channelFlow: ChannelFlowStack;
  /** The capability stacks built so far, by name without the prefix. */
  stacks: ReadonlyMap<string, cdk.Stack>;
}

export type CapabilityStage = 'surface';

export interface CapabilityDefinition {
  name: string;
  summary: string;
  requires: readonly string[];
  stacks: readonly string[];
  attaches: readonly { stack: string; change: string }[];
  stage: CapabilityStage;
  build?: (ctx: CapabilityBuildContext) => cdk.Stack[];
  /** Set for a capability whose stacks are not built: synth refuses it with this reason. */
  notBuilt?: string;
}

/** A built capability stack, read by the core that is wired to it. Throws when it was not built. */
function builtStack<T extends cdk.Stack>(ctx: CapabilityBuildContext, name: string): T {
  const stack = ctx.stacks.get(name);
  if (!stack) throw new Error(`capability stack ${name} is not built; the capability that stands it up must be declared and built first`);
  return stack as T;
}

export const CAPABILITIES: readonly CapabilityDefinition[] = [
  {
    name: 'experiments',
    summary: 'A/B experiments and alternate assistants. Their admin routes join AdminServices when admin is declared',
    requires: [],
    stacks: ['Experiments'],
    attaches: [
      { stack: 'Assistants-*', change: 'EXPERIMENTS_TABLE in the environment of the processor and the router, and the grants on the table on their roles (`attachExperiments`)' },
      { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' },
      { stack: 'ChannelFlow', change: 'EXPERIMENTS_TABLE, for a duel\'s per-variant image models; the grant on its role is this stack\'s' },
      { stack: 'AdminServices', change: 'the experiment administration handlers, on the experiments table, when admin is declared' },
      { stack: 'AdminApi', change: 'the experiment administration routes, when admin is declared' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { ExperimentsStack } = require('../stacks/experiments-stack') as typeof import('../stacks/experiments-stack');
      const stack = new ExperimentsStack(ctx.app, `${ctx.prefix}Experiments`, {
        env: ctx.env,
        channelFlowRole: ctx.channelFlow.processorRole,
        description: 'A/B experiments table, the grant on it of the channel flow, and its shared SSM contract',
      });
      // ON THE ONE CORE ROLE IT ATTACHES TO, the channel flow's. Each classification's stack grants its own roles.
      stack.addDependency(ctx.channelFlow);
      return [stack];
    },
  },
  {
    name: 'battle',
    summary: 'Battles: the /battle orchestrator, its tables and the channel-battle routes',
    // A duel is armed by an experiment, and the battle handlers read the experiments table.
    requires: ['experiments'],
    stacks: ['Battle'],
    attaches: [
      { stack: 'Assistants-*', change: 'the battle tables and the orchestrator in the environment, and the grants on them and each alt, on battle-capable classifications (`attachBattle`)' },
      { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' },
      { stack: 'ChannelFlow', change: 'the battle tables in the environment, which the flow reads as battle being declared (`battleDeclared`); the grants on its role, the tables and the operator\'s battle setting, are this stack\'s' },
      { stack: 'AdminServices', change: 'the analytics battle-wins join (Aurora mode), when admin is declared' },
      { stack: 'PersonApi', change: 'the channel-battle and battle-outcome routes' },
      { stack: 'Identity', change: 'offboarding\'s erasure of the person named on a conversation\'s battle setting: the table\'s parameter in its environment and the read of it on its role; the grant on the table is this stack\'s' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { BattleStack } = require('../stacks/battle-stack') as typeof import('../stacks/battle-stack');
      const { core } = ctx;
      const stack = new BattleStack(ctx.app, `${ctx.prefix}Battle`, {
        env: ctx.env,
        appInstanceArn: core.messaging.appInstanceArn,
        selfPoolId: core.identity.selfPoolId,
        appUrl: ctx.settings.appUrl,
        channelFlowRole: ctx.channelFlow.processorRole,
        offboardingRoleArn: core.identity.offboardingRoleArn,
        description: 'AgentEchelon /battle — orchestrator + tables + the channel-battle routes',
      });
      stack.addDependency(core.messaging);
      stack.addDependency(core.identity); // the trusted-issuer registry its handlers read the caller through
      stack.addDependency(builtStack(ctx, 'Experiments')); // its handlers read the experiments table
      // ON THE ONE CORE ROLE IT ATTACHES TO, the channel flow's. Each battle-capable classification's stack
      // builds its alt and grants its own roles (`attachBattle`).
      stack.addDependency(ctx.channelFlow);
      return [stack];
    },
  },
  {
    name: 'context-feeds',
    summary: "A table the deployment already keeps, such as a site's blog posts, kept as company context by its stream (contextFeeds)",
    requires: [],
    stacks: ['ContextFeeds'],
    // NO ATTACH POINT: the context loader always reads the feeds' digest part beside the classification's digest, absent where none is declared.
    attaches: [],
    stage: 'surface',
    build: (ctx) => {
      const { ContextFeedsStack } = require('../stacks/context-feeds-stack') as typeof import('../stacks/context-feeds-stack');
      const { parseContextFeeds } = require('./context-feeds') as typeof import('./context-feeds');
      const feeds = parseContextFeeds(ctx.app.node.tryGetContext('contextFeeds'), ctx.classifications);
      if (feeds.length === 0) throw new Error('context-feeds: declare at least one feed in contextFeeds');
      const stack = new ContextFeedsStack(ctx.app, `${ctx.prefix}ContextFeeds`, {
        env: ctx.env,
        feeds,
        companyBucketName: ctx.core.conversations.companyBucket.bucketName,
        description: 'Context feeds: each declared table, kept as company context by its stream',
      });
      stack.addDependency(ctx.core.conversations);
      return [stack];
    },
  },
  {
    name: 'url-fetch',
    summary: 'Reading a web page a person linked in their own message (read_link), through a fetcher outside any VPC that holds no grant (DESIGN-URL-FETCH-TOOL)',
    requires: [],
    stacks: ['UrlFetch'],
    attaches: [
      { stack: 'Assistants-*', change: "READS_LINKS in the processor's environment, which derives the fetcher's name from its function prefix (`urlFetcherName`, `CAPABILITY_RESOURCES.urlFetcher`), and the invoke of that function alone on the processor's role (`ProcessorReadsLinks`), so read_link is offered where a profile allows it" },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { UrlFetchStack } = require('../stacks/url-fetch-stack') as typeof import('../stacks/url-fetch-stack');
      return [new UrlFetchStack(ctx.app, `${ctx.prefix}UrlFetch`, {
        env: ctx.env,
        description: 'The link fetcher for read_link: outside any VPC, holding only its own log group',
      })];
    },
  },
  {
    name: 'dashboard-pages',
    summary: 'A conversation dashboard as a page opened outside the chat app, on a short-lived link signed for members (publish_dashboard_page)',
    requires: [],
    stacks: ['DashboardPages'],
    attaches: [
      { stack: 'Conversations', change: 'CloudFront may read a conversation\'s dashboard page, and only pages, from the attachments bucket (`dashboardPagesReadStatement`)' },
      { stack: 'Assistants-*', change: 'DASHBOARD_PAGES in the processor\'s environment, so the page tool is offered' },
      { stack: 'PersonApi', change: 'the /dashboard-link route' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { DashboardPagesStack } = require('../stacks/dashboard-pages-stack') as typeof import('../stacks/dashboard-pages-stack');
      const { core } = ctx;
      const stack = new DashboardPagesStack(ctx.app, `${ctx.prefix}DashboardPages`, {
        env: ctx.env,
        appInstanceArn: core.messaging.appInstanceArn,
        selfPoolId: core.identity.selfPoolId,
        attachmentsBucketName: core.conversations.attachmentsBucket.bucketName,
        attachmentsBucketRegionalDomainName: core.conversations.attachmentsBucket.bucketRegionalDomainName,
        appUrl: ctx.settings.appUrl,
        description: 'Conversation dashboard pages: their distribution, signing key and the members-only link route',
      });
      stack.addDependency(core.conversations);
      stack.addDependency(core.identity);
      return [stack];
    },
  },
  {
    name: 'chat',
    summary: 'The chat web app hosting (S3 and CloudFront)',
    requires: [],
    stacks: ['ChatApp'],
    attaches: [{ stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' }],
    stage: 'surface',
    build: (ctx) => {
      const { FrontendStack } = require('../stacks/frontend-stack') as typeof import('../stacks/frontend-stack');
      const { INVITATION_LANDING_DOCUMENT, invitationLandingPolicy } = require('../stacks/widget-stack') as typeof import('../stacks/widget-stack');
      const { connectorsOf } = require('../constructs/connectors') as typeof import('../constructs/connectors');
      const { chatAppFrameAncestors } = require('./connectors') as typeof import('./connectors');
      // THE DECLARED CONNECT INSTANCES' AGENT WORKSPACES, AND NO OTHER ORIGIN, MAY FRAME THE CHAT APP (DESIGN-AMAZON-CONNECT section 7).
      // None declared, the app denies every frame.
      const frameAncestors = chatAppFrameAncestors(connectorsOf(ctx.app));
      return [new FrontendStack(ctx.app, `${ctx.prefix}ChatApp`, {
        env: ctx.env,
        enableManagedWaf: ctx.settings.enableManagedWaf,
        wafRateLimit: ctx.settings.wafRateLimit,
        wafAllowedIps: ctx.settings.wafAllowedIps,
        ...(frameAncestors.length ? { appFrameAncestors: frameAncestors } : {}),
        // EVERY INVITATION LANDS IN THE CHAT APP (`invitationLandingFor`): it serves the landing page, never framed.
        tokenDocuments: [{ path: INVITATION_LANDING_DOCUMENT, contentSecurityPolicy: invitationLandingPolicy() }],
        description: 'CloudFront + S3 hosting for the AgentEchelon chat app',
      })];
    },
  },
  {
    name: 'admin',
    summary: 'The admin backend (AdminServices: every admin handler, the admin credential exchange, the admin notification channel; AdminApi: every admin route) and the admin console hosting',
    requires: [],
    stacks: ['AdminServices', 'AdminApi', 'AdminApp'],
    // The admin backend sits on the core and takes what it needs by reference; a core alert is an
    // `ae.alert` event, and the rule that posts it into the admin channel is AdminServices' own. The one
    // core change is the admin console's app client, on this deployment's pool, whose tokens are an
    // audience both APIs' edge authorizers check.
    attaches: [
      { stack: 'Identity', change: 'the admin console app client, on this deployment\'s own pool' },
      { stack: 'Identity', change: 'the admin subject provisioner, when the registry declares a provisioned-only issuer' },
      { stack: 'PersonApi', change: 'the admin console app client as an audience of the edge authorizer' },
      { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { AdminServicesStack } = require('../stacks/admin-services-stack') as typeof import('../stacks/admin-services-stack');
      const { AdminApiStack } = require('../stacks/admin-api-stack') as typeof import('../stacks/admin-api-stack');
      const { FrontendStack } = require('../stacks/frontend-stack') as typeof import('../stacks/frontend-stack');
      const { core } = ctx;
      const experiments = ctx.stacks.get('Experiments') as import('../stacks/experiments-stack').ExperimentsStack | undefined;
      const battle = ctx.stacks.get('Battle');
      const services = new AdminServicesStack(ctx.app, `${ctx.prefix}AdminServices`, {
        env: ctx.env,
        emailConfigured: ctx.declared.has('notifications'),
        appInstanceArn: core.messaging.appInstanceArn,
        appInstanceAdminArn: core.messaging.appInstanceAdminArn,
        userPool: core.identity.userPool,
        selfPoolId: core.identity.selfPoolId,
        conversationManagementFunction: core.conversations.conversationManagementFunction,
        invitationsFunction: core.conversations.invitationsFunction,
        guestUpgradeFunction: core.conversations.guestUpgradeFunction,
        registrationsTable: core.conversations.tokensTable,
        identitiesTable: core.identity.identitiesTable,
        accessLogTable: core.identity.accessLogTable,
        offboardingFunction: core.identity.offboardingFunction,
        subjectProvisioner: core.identity.subjectProvisioners.admin,
        attachmentsBucketArn: core.conversations.attachmentsBucket.bucketArn,
        companyBucketName: core.conversations.companyBucket.bucketName,
        profileBucketArn: core.conversations.profileBucket.bucketArn,
        feedbackTable: { tableName: core.conversations.feedbackTable.tableName, tableArn: core.conversations.feedbackTable.tableArn },
        archiveBucketArn: core.archive.archiveBucketArn,
        aurora: core.aurora,
        experimentsTable: experiments?.experimentsTable,
        battle: Boolean(battle),
        meetings: ctx.declared.has('meetings'),
        meetingRequests: ctx.declared.has('meeting-requests'),
        ownBuses: (require('./event-openers') as typeof import('./event-openers')).ownBusesInUse(
          (require('./conversation-types') as typeof import('./conversation-types')).CONVERSATION_TYPES, ctx.classifications),
        adminGroupName: ctx.settings.adminGroupName,
        description: 'AgentEchelon admin backend: every admin handler, the admin credential exchange and the admin notification channel',
      });
      // Messaging holds the provisioner, which the admin assistant's seed and the console's create and retire ask.
      services.addDependency(core.messaging);
      services.addDependency(core.identity);
      // The conversation-management function the console's archive route reaches.
      services.addDependency(core.conversations);
      services.addDependency(core.archive);
      // NOT AFTER THE ASSISTANT STACKS: the admin task route finds each classification's task service by name
      // at call time, so no deploy-time value comes from them and a classification deploys on its own.
      // The analytics battle-wins join resolves the BattleOutcome table name from the battle contract at deploy.
      if (battle) services.addDependency(battle);
      if (experiments) services.addDependency(experiments);

      // Every admin route, on one HTTP API, and the console roles' grants on them.
      const adminApi = new AdminApiStack(ctx.app, `${ctx.prefix}AdminApi`, {
        env: ctx.env,
        routes: services.routes,
        consoleRoles: services.consoleRoles,
        adminPlaneRole: services.adminPlaneRole,
        appInstanceArn: core.messaging.appInstanceArn,
        selfPoolId: core.identity.selfPoolId,
        selfClientIds: core.identity.selfClientIds,
        identities: core.identity.identitiesTable,
        description: 'AgentEchelon admin API: every admin route, behind IAM',
      });
      adminApi.addDependency(services);
      adminApi.addDependency(core.identity);

      // The admin console hosting, its own origin. 'Admin'-prefixed outputs so they do not collide with
      // the chat app's.
      const adminApp = new FrontendStack(ctx.app, `${ctx.prefix}AdminApp`, {
        env: ctx.env,
        enableManagedWaf: ctx.settings.enableManagedWaf,
        wafRateLimit: ctx.settings.wafRateLimit,
        wafAllowedIps: ctx.settings.wafAllowedIps,
        outputPrefix: 'Admin',
        description: 'CloudFront + S3 hosting for the AgentEchelon admin console',
      });
      // The admin interface sits on the admin backend: the console is built from its outputs.
      adminApp.addDependency(services);
      adminApp.addDependency(adminApi);
      return [services, adminApi, adminApp];
    },
  },
  {
    name: 'notifications',
    summary: 'Email: the SES identity, conversation sharing, the proactive briefing, the email bridge, the archival alarm, the email preference page and, with `replyDomain`, replies by email',
    requires: [],
    stacks: ['Notifications'],
    attaches: [
      { stack: 'Conversations', change: 'TRANSACTIONAL_MAIL_FUNCTION in the environment of the invitation and guest-upgrade functions; the invoke grant on their roles is this stack\'s' },
      { stack: 'PersonApi', change: 'the share route, and the email preference page' },
      { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' },
      { stack: 'Identity', change: 'the email reply poster role, which assumes no role, when replyDomain is set' },
      { stack: 'Identity', change: 'the identity provider account linker\'s invoke of the transactional mail function by its fixed name, on its own role, where provisioning is declared (`grantMailHandOff`)' },
      { stack: 'Identity', change: 'the vendor-account link routes\' invoke of the transactional mail function by its fixed name, on their own role, where a connector declares link (`grantMailHandOff`)' },
      { stack: 'ChannelFlow', change: 'the read of a relayed turn\'s membership as a classification\'s relay, a policy attached from this stack (`attachRelayedTurnReads`), when replyDomain is set; the relay identities are built in this stack (`RelayIdentities`)' },
      { stack: '*', change: 'RELAYED_TRANSPORTS (`email:turn`) in every function\'s environment, when replyDomain is set (`RelayedTransportsEnv`)' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { NotificationStack } = require('../stacks/notification-stack') as typeof import('../stacks/notification-stack');
      const { core } = ctx;
      const stack = new NotificationStack(ctx.app, `${ctx.prefix}Notifications`, {
        env: ctx.env,
        appInstanceArn: core.messaging.appInstanceArn,
        userPoolId: core.identity.selfPoolId,
        classifications: ctx.classifications,
        senderEmail: ctx.settings.senderEmail,
        senderEmailPreVerified: ctx.settings.senderEmailPreVerified,
        appUrl: ctx.settings.appUrl,
        messageStream: core.messaging.messageStream,
        notifyBridge: ctx.settings.notifyBridge,
        notifyAdditionalUserPoolIds: ctx.settings.notifyAdditionalUserPoolIds,
        tokens: core.conversations.tokensTable,
        mailSenders: [
          ...(core.conversations.invitationsFunction ? [{ fn: core.conversations.invitationsFunction, alias: 'invitation' as const }] : []),
          ...(core.conversations.guestUpgradeFunction ? [{ fn: core.conversations.guestUpgradeFunction, alias: 'claim' as const }] : []),
        ],
        replyPoster: core.identity.replyPoster,
        channelFlowRole: ctx.channelFlow.processorRole,
        templateBucket: { bucketName: core.conversations.profileBucket.bucketName, bucketArn: core.conversations.profileBucket.bucketArn },
        description: 'Email: conversation sharing, the proactive briefing and the email bridge on the message stream',
      });
      // THE IDENTITY PROVIDER'S LINKER TELLS EACH NEW LINK by the mail function's fixed name, granted on its own role in Identity, so
      // no export ties Identity to this stack and provisioning can be removed with one deploy.
      const { CAPABILITY_RESOURCES } = require('../stacks/agent-classification-common') as typeof import('../stacks/agent-classification-common');
      core.identity.idpAccountLinker?.grantMailHandOff(CAPABILITY_RESOURCES.transactionalMail);
      // The link routes too: every new link of a client surface account is told to its person, granted the same way.
      core.identity.vendorAccountLink?.grantMailHandOff(CAPABILITY_RESOURCES.transactionalMail);
      stack.addDependency(core.messaging);
      stack.addDependency(core.identity);
      // The shared channel-context table parameters, read at deploy for the share's membership check.
      stack.addDependency(core.conversations);
      // NOT AFTER THE ASSISTANT STACKS: the share and the briefing find each classification's router by name
      // at call time, so no deploy-time value comes from them and a classification deploys on its own.
      return [stack];
    },
  },
  {
    name: 'widget',
    summary: 'The embeddable assistant widget hosting',
    requires: [],
    stacks: ['Widget'],
    attaches: [{ stack: 'PersonApi', change: 'the widget\'s own origin (`widgetUrl`) in CORS' }, { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' }],
    stage: 'surface',
    build: (ctx) => {
      const { WidgetStack } = require('../stacks/widget-stack') as typeof import('../stacks/widget-stack');
      // The frame calls the person API and the Amazon Chime SDK from the browser; the stack itself holds only the
      // hosting. Its one value from the core is the attachments bucket's origin, which its `img-src` names so an image
      // attachment previews from its presigned link: the same origin the chat app's policy names.
      const stack = new WidgetStack(ctx.app, `${ctx.prefix}Widget`, {
        env: ctx.env,
        enableManagedWaf: ctx.settings.enableManagedWaf,
        wafRateLimit: ctx.settings.wafRateLimit,
        wafAllowedIps: ctx.settings.wafAllowedIps,
        widgetHostOrigin: ctx.settings.widgetHostOrigin,
        attachmentImageOrigin: ctx.core.conversations.attachmentImageOrigin,
        // A person's meeting in the widget needs the camera, the microphone, screen capture and full screen in the frame.
        meetings: ctx.declared.has('meetings'),
        description: 'CloudFront + S3 hosting for the AgentEchelon embeddable widget, framed only by the declared hosts',
      });
      stack.addDependency(ctx.core.conversations);
      return [stack];
    },
  },
  {
    name: 'connectors',
    summary: 'The connector runtime (the declared connectors in `connectors`): an EventBridge rule per connector that subscribes to vendor events, on its partner event bus, and the per-person grants',
    requires: [],
    stacks: ['Connectors'],
    attaches: [
      { stack: 'Identity', change: 'the connector grant revoker\'s name on offboarding, when a connector takes per-person grants' },
      { stack: 'Identity', change: 'the connector subject provisioner, when a subscribing connector names a provisioned-only personIssuer' },
      { stack: 'PersonApi', change: 'a person\'s own grant routes, when a connector takes per-person grants' },
      { stack: 'Identity', change: "CONNECTORS in the vendor-account link routes' environment, and their policy on each linking connector's own Identities rows and OAuth client secret (`LinkingConnectors`), when a connector declares link" },
      { stack: 'Identity', change: "the identity provider's account linker (`IdpAccountLinker`): its function, bounded role, rule on the issuer's partner event bus, dead-letter queue and alarm, when a connector declares provisionedBy naming an issuer's accountProvisioning" },
      { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' },
      { stack: 'Notifications', change: 'the SMS and call fan-out on the notification bridge (TWILIO_SMS, TWILIO_CALLS) and SMS consent on the notice preferences (SMS_CONSENT), each with the read of that connector\'s secrets and telephony keys, when a twilio connector is declared' },
      { stack: 'Conversations', change: 'TWILIO_HANGUP in the conversation management function\'s environment, and its release of a twilio connector\'s telephony keys and hang-up with that connector\'s token, a policy attached from this stack (`attachTelephonyKeyReleases`), when a twilio connector is declared' },
      { stack: 'Assistants-*', change: 'the router\'s integrations, granted from this stack (`routerIntegrations`): one parameter the router reads (`<SSM root>/router/<classification>/integrations`, holding CONNECTOR_SENDERS, CONTACT_CENTER, TWILIO_SMS and TWILIO_CALLS) and one managed policy on its router role by the role\'s fixed name (each sender\'s `router` alias, the contact center task start, the call carrier\'s telephony grants), where a connector sends for the classification or routes its escalations' },
      { stack: 'Assistants-*', change: 'the router\'s `call-record` alias (`CALL_RECORD_ALIAS`), where a twilio connector carries the classification' },
      { stack: 'ChatApp', change: 'the frame-ancestors of each declared amazon-connect connector\'s agent workspace (`chatAppFrameAncestors`)' },
      { stack: 'ChannelFlow', change: 'the read of a relayed turn\'s membership as a classification\'s relay, a policy attached from this stack (`attachRelayedTurnReads`), when a connector\'s vendor relays a transport' },
      { stack: '*', change: 'RELAYED_TRANSPORTS in every function\'s environment, the transports its vendors relay (`RelayedTransportsEnv`); the relay identities are built in this stack (`RelayIdentities`)' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { ConnectorsStack } = require('../stacks/connectors-stack') as typeof import('../stacks/connectors-stack');
      const { core } = ctx;
      const connectors = new ConnectorsStack(ctx.app, `${ctx.prefix}Connectors`, {
        env: ctx.env,
        appInstanceArn: core.messaging.appInstanceArn,
        selfPoolId: core.identity.selfPoolId,
        identities: { tableName: core.identity.identitiesTable.tableName, tableArn: core.identity.identitiesTable.tableArn },
        offboardingRoleArn: core.identity.offboardingRoleArn,
        subjectProvisioner: core.identity.subjectProvisioners.connectors,
        appsProvisioner: core.identity.subjectProvisioners.apps,
        classifications: ctx.classifications,
        channelFlowRole: ctx.channelFlow.processorRole,
        conversationManagementRole: core.conversations.conversationManagementFunction.role,
        templateBucket: { bucketName: core.conversations.profileBucket.bucketName, bucketArn: core.conversations.profileBucket.bucketArn },
        description: 'AgentEchelon connectors: the vendor event rules and receiver, the per-person grants and their revoker',
      });
      connectors.addDependency(core.messaging);
      connectors.addDependency(core.identity);
      // EACH ROUTER'S INTEGRATION GRANTS ARE ATTACHED FROM HERE to its role by the role's fixed name, so each role exists first.
      for (const a of ctx.assistants) connectors.addDependency(a);
      return [connectors];
    },
  },
  {
    name: 'meeting-requests',
    summary: "A customer's assistant offers the declared owner's free starts and asks for one, which the owner answers in the console (meetingRequests, DESIGN-MEETING-REQUESTS)",
    // `meetings` opens an accepted request's meeting at its time, in the conversation it was asked in.
    requires: ['connectors', 'meetings'],
    stacks: ['MeetingRequests'],
    attaches: [
      { stack: 'Notifications', change: "the meeting-invitation mail its TransactionalMail function sends, invoked by the scheduler by the function's fixed name when notifications is declared: an accepted meeting's confirmation with its calendar invitation, to both sides" },
      { stack: 'AdminServices', change: "the console's meeting requests handler (`AdminMeetingRequestsFunction`), whose one grant is the invoke of the scheduler's `console` alias by its fixed name, when admin is declared" },
      { stack: 'AdminApi', change: 'GET /admin/meeting-requests and POST /admin/meeting-requests/{requestId}/accept and /decline, under answer-meeting-requests, when admin is declared' },
      { stack: 'Assistants-*', change: "MEETING_REQUESTS_TABLE in the router's environment and its read of one request by the table's fixed name (`ReadsAMeetingRequestBack`, in the router's meetings policy), so the owner's answer is said, the person's task moved and the meeting opened at its time from the request's own record" },
      { stack: 'Assistants-*', change: "the invoke of the meeting scheduler, unqualified and by its fixed name (`meetingSchedulerName`), on the processor's role (`ProcessorAsksTheScheduler`), so read_owner_availability and request_meeting answer where a version lists them" },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { MeetingRequestsStack } = require('../stacks/meeting-requests-stack') as typeof import('../stacks/meeting-requests-stack');
      const { meetingRequestsErrors, parseMeetingRequests } = require('./meeting-requests') as typeof import('./meeting-requests');
      const { connectorsOf } = require('../constructs/connectors') as typeof import('../constructs/connectors');
      const connectors = builtStack<import('../stacks/connectors-stack').ConnectorsStack>(ctx, 'Connectors');
      const registry = connectorsOf(ctx.app);
      const config = parseMeetingRequests(ctx.app.node.tryGetContext('meetingRequests'));
      const errors = config ? meetingRequestsErrors(config, registry.entries) : ['declare meetingRequests: the owner, their google-calendar connector, the time zone and the hours'];
      if (errors.length) throw new Error(`meeting-requests cannot be synthesized:\n  ${errors.join('\n  ')}`);
      if (!connectors.grants) throw new Error('meeting-requests: the connector runtime holds no grants table; declare the google-calendar connector');
      const stack = new MeetingRequestsStack(ctx.app, `${ctx.prefix}MeetingRequests`, {
        env: ctx.env,
        config: config!,
        connectorsJson: JSON.stringify(registry.runtime()),
        grants: connectors.grants,
        consoleOrigin: (ctx.app.node.tryGetContext('adminAppUrl') as string | undefined) ?? '',
        transactionalMail: ctx.declared.has('notifications'),
        appInstanceArn: ctx.core.messaging.appInstanceArn,
        description: "Meeting requests: the owner's free starts from their own free/busy grant, and the requests customers make",
      });
      stack.addDependency(connectors);
      return [stack];
    },
  },
  {
    name: 'operations',
    summary: 'The deployment-wide dashboard. Each stack keeps its own alarms, so this adds a view and no signal',
    requires: [],
    stacks: ['Operations'],
    attaches: [{ stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' }],
    stage: 'surface',
    build: (ctx) => {
      const { OperationsStack } = require('../stacks/operations-stack') as typeof import('../stacks/operations-stack');
      const { core } = ctx;
      const stack = new OperationsStack(ctx.app, `${ctx.prefix}Operations`, {
        env: ctx.env,
        messageStream: core.messaging.messageStream,
        description: 'AgentEchelon deployment-wide operations dashboard',
      });
      stack.addDependency(core.messaging);
      return [stack];
    },
  },
  {
    name: 'meetings',
    summary: 'Meetings: a conversation\'s Amazon Chime SDK meeting, started by a member or a workflow step, its ring, its join link and its roster events',
    requires: ['chat'],
    stacks: ['Meetings'],
    attaches: [
      { stack: 'Conversations', change: 'the attachments bucket\'s policy statements that let the Amazon Chime SDK media pipelines service write a meeting\'s capture and recording under `recordings/` (`meetingRecordingsSinkStatements`)' },
      { stack: 'Conversations', change: 'the attachments bucket\'s object events to the default bus, and its recording expiry (`DeleteOldRecordings`)' },
      { stack: 'Conversations', change: 'the presigner\'s read of the transcript and recording families and its moderator read, the proposals function\'s moderator read, and the conversation management function\'s read of a meeting conversation\'s record (`ReadAMeetingConversationsRecord`)' },
      { stack: 'Conversations', change: 'one `meeting-archive-<classification>` alias of the conversation management function per conversational classification (`ConversationManagementMeetingArchive-<classification>`), the one qualified ARN each router is granted to archive its own ended meeting\'s conversation' },
      { stack: 'Assistants-*', change: 'CONVERSATION_MANAGEMENT_FUNCTION, MEETING_RING_SECONDS, MEETING_MAX_MINUTES and MEETING_MEDIA_RECORDING in the router\'s environment, and the invoke of its own classification\'s `meeting-archive-<classification>` alias of the conversation management function alone on the router\'s role, so an ended meeting\'s conversation is archived' },
      { stack: 'Assistants-*', change: 'MEETINGS_DECLARED in the processor\'s environment, the attach point that says meetings are declared; a summary turn reads the meeting\'s transcript conversation as the assistant, so no S3 grant comes with it' },
      { stack: 'Assistants-*', change: 'the processor\'s read of an invitee\'s AppInstanceUser name (`ProcessorMeetingInviteeNames`); a turn\'s meeting place is read by its own router (`handleMeetingPlaceRead`), so the acting role holds no context-table read' },
      { stack: 'Assistants-*', change: 'the typed creator\'s read of a conversation\'s membership (`TypedCreatorReadsRoomMembership`), so a meeting\'s conversation adds only the members of the conversation it was started from' },
      { stack: 'PersonApi', change: 'the /meetings, /meetings/join, /meetings/status, /meetings/end, /meetings/events, /meetings/mine, /meetings/transcription, /meetings/transcript, /meetings/speaking, /meetings/remove and /meetings/unmute-request routes' },
      { stack: 'Assistants-*', change: 'MEETING_RUN_FUNCTION in the router\'s environment, naming its own classification\'s run entry (`CAPABILITY_RESOURCES.meetingRun(classification)`), and the invoke of that entry alone on the router\'s role (`AgentHandlerStartsMeetings`), so a workflow\'s `start_meeting` step runs and no router reaches another classification\'s run entry' },
      { stack: 'Assistants-*', change: 'MEETING_SUMMARY_FUNCTION in the router\'s environment, naming its own classification\'s summary entry (`CAPABILITY_RESOURCES.meetingSummary(classification)`), and the invoke of that entry alone on the router\'s role, so a meeting\'s ended card is rewritten with its figures' },
      { stack: 'Assistants-*', change: 'the rule that hands the router its conversations\' meeting starts and ends (`meeting-started`, `meeting-ended`), and `chime:GetMeeting` on the router\'s role, so an end is believed only once Amazon Chime SDK no longer holds the meeting' },
      { stack: 'Assistants-*', change: 'the `meeting` conversation type\'s creator (`TypedConversationFromEvent`), its role and the router\'s invoke of it, so a meeting is held in its own conversation' },
      { stack: 'Archive', change: 'exports of the conversation archive bucket and its key, which the meeting events stream files into under `meeting_events/`' },
      { stack: 'AdminServices', change: 'the meeting figures handler of the console, reading the meeting events, the record of each meeting and `chime:GetMeeting` for whether it runs now, and ending one for everyone through the run entry of the meeting\'s recorded classification (MEETING_RUN_FUNCTION_PATTERN, with the invoke of every classification\'s run entry, since an admin spans every classification) with an access-log record, and reading a meeting\'s transcript from the archive of its transcript conversation with an access-log record, when admin is declared' },
      { stack: 'AdminApi', change: 'the /admin/meetings routes, POST /admin/meetings/{meetingId}/end and GET /admin/meetings/{meetingId}/transcript, when admin is declared' },
      { stack: 'Assistants-*', change: 'the read of its stacks\' alarms, its own policy on the acting role of a classification with an observability role (`capabilityAlarmNamePrefixes`)' },
    ],
    stage: 'surface',
    build: (ctx) => {
      const { MeetingsStack } = require('../stacks/meetings-stack') as typeof import('../stacks/meetings-stack');
      const { core } = ctx;
      const stack = new MeetingsStack(ctx.app, `${ctx.prefix}Meetings`, {
        env: ctx.env,
        appInstanceArn: core.messaging.appInstanceArn,
        selfPoolId: core.identity.selfPoolId,
        appUrl: ctx.settings.appUrl,
        classifications: ctx.classifications,
        archive: {
          bucketName: core.archive.conversationArchiveBucketName,
          bucketArn: core.archive.conversationArchiveBucketArn,
          keyArn: core.archive.archiveKeyArn,
        },
        description: 'AgentEchelon meetings: a conversation\'s Amazon Chime SDK meeting, its routes, its run entry and its roster events',
      });
      stack.addDependency(core.messaging);
      stack.addDependency(core.archive); // the system of record its events are filed in, and the Glue database
      stack.addDependency(core.identity); // the trusted-issuer registry its routes read the caller through
      stack.addDependency(core.conversations); // the channel-context table, from the shared contract
      return [stack];
    },
  },
  {
    name: 'pstn-audio',
    summary: "Phone calls on the account's EXISTING Amazon Chime SDK PSTN Audio resources, taken into its meetings: a known caller joins a meeting in their own conversation, which rings its members, and a caller nobody answers leaves a voicemail (pstnAudio, DESIGN-ASSISTANT-MEETINGS C.2.1). AWS no longer offers PSTN Audio to new customers, so nothing of it is created here",
    // A call is a phone attendee in the conversation's meeting, started through the classification's own run entry.
    requires: ['meetings'],
    stacks: ['PstnAudio'],
    attaches: [],
    stage: 'surface',
    build: (ctx) => {
      const { PstnAudioStack } = require('../stacks/pstn-audio-stack') as typeof import('../stacks/pstn-audio-stack');
      const { pstnAudioErrors, parsePstnAudio, pstnConversationType } = require('./pstn-audio') as typeof import('./pstn-audio');
      const { CONVERSATION_TYPES } = require('./conversation-types') as typeof import('./conversation-types');
      const raw = ctx.app.node.tryGetContext('pstnAudio');
      const errors = raw ? pstnAudioErrors(raw, ctx.classifications) : ['declare pstnAudio: the existing SIP media application, the classification, the callers\' pool, the answerer and the lines'];
      if (errors.length) throw new Error(`pstn-audio cannot be synthesized:\n  ${errors.join('\n  ')}`);
      const config = parsePstnAudio(raw)!;
      const meetings = builtStack<cdk.Stack>(ctx, 'Meetings');
      // A voicemail lives as long as the conversation it belongs to.
      const type = pstnConversationType(config.classification);
      const days = (type ? (CONVERSATION_TYPES[type] as { expiration?: { days?: number } }).expiration?.days : undefined) ?? 270;
      const stack = new PstnAudioStack(ctx.app, `${ctx.prefix}PstnAudio`, {
        env: ctx.env,
        config,
        appInstanceArn: ctx.core.messaging.appInstanceArn,
        userPoolId: ctx.core.identity.selfPoolId,
        voicemailDays: days,
        description: "Phone calls on the account's existing Amazon Chime SDK PSTN Audio resources, taken into its meetings (creates no PSTN Audio resource)",
      });
      stack.addDependency(meetings); // the run entry it starts a meeting through
      stack.addDependency(ctx.core.identity); // the Identities table a caller resolves through
      return [stack];
    },
  },
];

/** The registry entry for a capability name, or undefined for a name it does not know. */
export function capabilityDefinition(name: string): CapabilityDefinition | undefined {
  return CAPABILITIES.find((c) => c.name === name);
}

/**
 * The `capabilities` context value as a list of names. `deploy.mjs` forwards the `deploy.config.json`
 * array as a comma-separated string; `cdk.json` or a test passes the array itself; a JSON array string is
 * accepted too. Absent or empty is the empty list: the required core alone.
 */
export function parseCapabilities(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  const text = String(raw).trim();
  if (!text) return [];
  if (text.startsWith('[')) {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error(`capabilities: ${text} is not a list of capability names`);
    return parsed.map((s) => String(s).trim()).filter(Boolean);
  }
  return text.split(',').map((s) => s.trim()).filter(Boolean);
}

export interface DeclaredCapabilities {
  /** The declared names, deduplicated, in registry order. */
  readonly names: readonly string[];
  has(name: string): boolean;
}

/**
 * Every reason a declared list cannot be synthesized, one line each. Empty when it can. `registry` is the
 * capability registry the list is read against, `CAPABILITIES` unless a test passes its own.
 */
export function capabilityErrors(names: readonly string[], registry: readonly CapabilityDefinition[] = CAPABILITIES): string[] {
  const errors: string[] = [];
  const declared = new Set(names);
  for (const name of declared) {
    const def = registry.find((c) => c.name === name);
    if (!def) {
      errors.push(`"${name}" is not a capability; the registry (lib/config/capabilities.ts) declares ${registry.map((c) => c.name).join(', ')}`);
      continue;
    }
    if (def.notBuilt) errors.push(`"${name}" cannot be declared: ${def.notBuilt}`);
    const missing = def.requires.filter((r) => !declared.has(r));
    if (missing.length) errors.push(`"${name}" requires ${missing.map((m) => `"${m}"`).join(' and ')}, which ${missing.length > 1 ? 'are' : 'is'} not declared`);
  }
  return errors;
}

/** The declared capabilities, refused at synth when any name is unknown, not built, or missing a prerequisite. */
export function resolveCapabilities(raw: unknown): DeclaredCapabilities {
  const names = parseCapabilities(raw);
  const errors = capabilityErrors(names);
  if (errors.length) throw new Error(`capabilities cannot be synthesized:\n  ${errors.join('\n  ')}`);
  const declared = new Set(names);
  const ordered = CAPABILITIES.map((c) => c.name).filter((n) => declared.has(n));
  return { names: ordered, has: (name) => declared.has(name) };
}

/**
 * Build every declared capability of one stage, in registry order, adding each stack to `built`.
 * Refuses a factory that builds a different set of stacks than its entry declares, so the registry's
 * `stacks` is what a declaration stands up.
 */
export function buildCapabilities(stage: CapabilityStage, ctx: Omit<CapabilityBuildContext, 'stacks'>, built: Map<string, cdk.Stack>): void {
  for (const def of CAPABILITIES) {
    if (def.stage !== stage || !ctx.declared.has(def.name)) continue;
    if (!def.build) throw new Error(`capability "${def.name}" has no stack factory`);
    const stacks = def.build({ ...ctx, stacks: built });
    const names = stacks.map((s) => s.node.id.slice(ctx.prefix.length));
    if (def.stacks.some((s) => !names.includes(s)) || names.some((n) => !def.stacks.includes(n))) {
      throw new Error(`capability "${def.name}" built ${names.join(', ')}, and its registry entry declares ${def.stacks.join(', ')}`);
    }
    stacks.forEach((s, i) => built.set(names[i], s));
  }
}
