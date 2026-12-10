import { TRANSACTIONAL_MAIL_ALIASES, type TransactionalMailAlias } from '../../lambda/src/lib/transactional-mail-aliases';
import * as cdk from 'aws-cdk-lib';
import * as ses from 'aws-cdk-lib/aws-ses';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import { grantDirectoryRead, grantEmailFanOut, grantLiveClearance, type EmailConsentAccess } from '../constructs/directory-access';
import { grantTokenKinds } from '../constructs/token-store';
import { grantIssuerRegistry } from '../constructs/trusted-issuers';
import type * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sesActions from 'aws-cdk-lib/aws-ses-actions';
import type { RouteSource, RouteSpec } from '../constructs/http-api';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import type * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import { SURFACE_COPY_MAY_REMAIN, SURFACE_NOT_MIRRORED } from '../../lambda/src/lib/client-surface/surface-audit';
import { auditEventAlarm, bridgeOnlyQueue } from '../constructs/bridge-only-queue';
import { SURFACE_INDEX_ROW_ATTRIBUTES, SURFACE_MARK_ATTRIBUTES } from '../../lambda/src/lib/client-surface/surface';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubs from 'aws-cdk-lib/aws-sns-subscriptions';
import { Construct } from 'constructs';
import { alarmToAdmins } from '../constructs/admin-alarm-action';
import { defaultProfileRegistry as profiles } from '../profile-registry';
import { twilioCallBreakerParameter } from './connectors-stack';
import { SSM_ROOT, RES_PREFIX, STACK_PREFIX, alertEmitterWiring, INSTANCE_SSM, CAPABILITY_RESOURCES, CHANNEL_FLOW_ARN_SSM_KEY, botArnKey, SHARED_SSM, driftChannelCreateStatements, channelTypeIsSetOnlyAtCreation, sayThroughRouterWiring, roomPrimaryReadStatements, membershipAsAssistantStatements, routerByNameEnvironment, routerByNameStatements, EVERY_CLASSIFICATION, messageTemplateReadStatements, serviceAdminArnOf, archivedChannelReadOnlyDeny, anyClassificationTagged } from './agent-classification-common';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as kms from 'aws-cdk-lib/aws-kms';
import { relayArnFor } from '../../lambda/src/lib/relayed-message';
import { STEP_UP_ROW_PREFIXES } from '../../lambda/src/lib/relayed-step-up';
import { INBOUND_REPLY_PREFIX, emailReplyPosterRoleName } from '../config/email-reply-posters';
import { twilioSenderAliasArn } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import { connectorsOf } from '../constructs/connectors';
import { RelayIdentities, attachRelayedTurnReads, replyDomainOf } from '../constructs/relayed-transports';
import { ROOM_LIST_ATTRIBUTES, TOKEN_LINK_VENDORS, notificationBridgeRoleName, personGrantsTablePrefix, surfaceDeletesQueueName, surfaceMirrorRetryQueueName, surfaceMirrorTargetedRetryQueueName, surfaceSenderFunctionName, telephonyKeyPrefixes, twilioSenderArn } from '../config/connectors';
import { SLACK_WATCH_FAMILY, SURFACE_MIRROR_FAMILIES } from '../../lambda/src/lib/connectors/slack-keys';

export interface NotificationStackProps extends cdk.StackProps {
  /**
   * The `Conversations` functions whose one email this stack sends (`TransactionalMail`): the invitations and
   * guest-upgrade functions, where the deployment builds them. Their invoke grant is attached here.
   */
  /** The `Conversations` functions that hand a mail over, each with the alias of the mail it sends (`transactional-mail-aliases.ts`). */
  mailSenders?: ReadonlyArray<{ fn: lambda.IFunction; alias: TransactionalMailAlias }>;
  appInstanceArn: string;
  /** This deployment's own pool, or `''` when the registry declares none (L15). */
  userPoolId: string;
  /** The message stream, from the Messaging stack: the email bridge and the archival alarm read it. */
  messageStream: kinesis.IStream;
  /**
   * Run the email bridge: true when this deployment's own pool is a trusted issuer, so a recipient's
   * contact can be resolved. Absent, the stack carries no bridge.
   */
  notifyBridge?: boolean;
  /**
   * The other pools the trusted-issuer registry declares, for conversations whose members span more than
   * one issuer. A notify target's issuer is resolved to its pool and must be in this set (with this
   * deployment's own) to be looked up.
   */
  notifyAdditionalUserPoolIds?: string[];
  /**
   * The classifications this deployment creates an `Assistants-*` stack for: the routers a share's recap
   * turn is asked of. It must include the classification that declares `holdsBriefing`, when one does.
   */
  classifications: readonly string[];
  /**
   * Email address used as the sender for share notifications.
   * SES will create an email identity verification for this address.
   * In SES sandbox mode (the default for new AWS accounts), both sender
   * AND recipient emails must be verified. Request production access
   * via the SES console to send to any recipient.
   */
  senderEmail: string;
  /** Frontend URL for conversation deep links */
  appUrl?: string;
  /** The profile bucket, which holds the message templates an email is worded from (ADR-062). */
  templateBucket?: { bucketName: string; bucketArn: string };
  /**
   * Set true when `senderEmail` is ALREADY a verified SES identity (or is
   * covered by a verified domain identity, or verification is managed outside
   * this stack). Skips creating the per-address `AWS::SES::EmailIdentity` —
   * which CloudFormation cannot do for an identity that already exists
   * ("AlreadyExists"). The SendEmail IAM grant and the SENDER_EMAIL env still
   * use the address, so delivery works.
   */
  senderEmailPreVerified?: boolean;
  /** The token store (A8), for each mail's unsubscribe and reply tokens. */
  tokens: dynamodb.ITable;
  /** The channel flow's role, granted the read of a relayed turn's membership with `replyDomain`, since a reply is its person's turn. */
  channelFlowRole?: iam.IRole;
  /**
   * The email reply poster (M-8): its role, from Identity, which assumes nothing and posts as the classification's relay. Present
   * exactly when `replyDomain` is set.
   */
  replyPoster?: { roleArn: string };
}

export { replyDomainOf };

/** The key prefix a received reply is stored under until it is read. */
export { INBOUND_REPLY_PREFIX } from '../config/email-reply-posters';

export class NotificationStack extends cdk.Stack implements RouteSource {
  /** The share route, on `PersonApi`. */
  public readonly routes: RouteSpec[] = [];

  constructor(scope: Construct, id: string, props: NotificationStackProps) {
    super(scope, id, props);

    // ============================================================
    // SES Email Identity
    //
    // Creates a verified email identity for the sender address.
    // After deployment, the email owner must click the verification
    // link that SES sends. Until verified, SendEmail calls will fail.
    //
    // For domain-level verification (avoids per-address verification),
    // replace EmailIdentity with a domain identity and add the DNS
    // records SES provides to your domain's DNS.
    // ============================================================

    // Skipped when senderEmailPreVerified: the address is already a verified SES
    // identity (CFN can't re-create an existing identity), or a domain identity
    // / external process handles verification. The IAM SendEmail grant + the
    // SENDER_EMAIL env below use the address directly, so delivery still works.
    const emailIdentity = props.senderEmailPreVerified
      ? undefined
      : new ses.EmailIdentity(this, 'SenderEmailIdentity', {
          identity: ses.Identity.email(props.senderEmail),
        });

    // ============================================================
    // Share Conversation Lambda
    // ============================================================

    // The recap for a new member is a turn by the room's assistant, asked of the router of the
    // conversation's classification (`lib/join-recap.ts`). One variable per conversational
    // classification, resolved at deploy from the parameter each classification stack publishes.
    // The proactive briefing creates a conversation at the classification that declares `holdsBriefing`
    // as that classification's assistant, so a deployment without that assistant stack has no assistant to run
    // it. A deployment that declares none builds no briefing.
    const briefingClassification = profiles.briefingClassification();
    if (briefingClassification && !props.classifications.includes(briefingClassification)) {
      throw new Error(
        `The Notifications stack needs the briefing classification "${briefingClassification}" deployed: the proactive briefing creates a `
        + `conversation at it as its assistant, and this deployment's assistant stacks are ${props.classifications.join(', ') || 'none'}.`,
      );
    }

    // ── WHAT EVERY MAIL NEEDS BEFORE IT MAY GO (B9, M-8) ─────────────────────────────────────────
    //
    // The recipient's preferences, keyed by person in the user-profile table; the token store for the
    // mail's unsubscribe link and reply address; and, where the deployment receives replies, the reply
    // subdomain. `grantEmailFanOut` grants these to every function that sends.
    const replyDomain = replyDomainOf(this.node);
    const preferencesTable = {
      tableName: ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.userProfileName),
      tableArn: ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.userProfileArn),
    };
    const consentFor = (conversationVoice: boolean): EmailConsentAccess => ({
      tokens: props.tokens,
      preferencesTable,
      ...(replyDomain ? { replyDomain } : {}),
      conversationVoice,
      ...(conversationVoice && props.templateBucket ? { templates: props.templateBucket } : {}),
    });

    const shareConversationRole = new iam.Role(this, 'ShareConversationRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        ChimePolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              // The join announcement is named to the router and the recap is the assistant's own turn
              // (RouterInvoke for both), so this role neither reads messages nor posts.
              // Reads the channel's classification from the IMMUTABLE `classification` tag
              // (not mutable metadata) for the uncleared-invite gate + bot-classification
              // binding, so a moderator cannot tamper metadata to weaken admission.
              actions: ['chime:ListTagsForResource'],
              resources: [`${props.appInstanceArn}/channel/*`],
            }),
            // Verifies the caller is already a member of the conversation before allowing them to share it
            // (`lib/conversation-access.ts`), bearing the service admin by its exact ARN, never the caller (tenet D1).
            new iam.PolicyStatement({
              actions: ['chime:DescribeChannelMembership'],
              resources: [`${props.appInstanceArn}/channel/*`, serviceAdminArnOf(props.appInstanceArn)],
            }),
            // The conversation's name for the welcome, and the people in it after the add for the caller's
            // confirmation ("now a conversation of several people"), read bearing the room's primary assistant.
            // Two legs (tenet D12): the conversation must carry a classification, and the bearer leg names an assistant.
            new iam.PolicyStatement({
              actions: ['chime:DescribeChannel', 'chime:ListChannelMemberships'],
              resources: [`${props.appInstanceArn}/channel/*`],
              conditions: anyClassificationTagged(),
            }),
            new iam.PolicyStatement({
              actions: ['chime:DescribeChannel', 'chime:ListChannelMemberships'],
              resources: [`${props.appInstanceArn}/bot/*`],
            }),
            // THE ADD ITSELF, bearing the conversation's assistant, only in a conversation of a declared
            // classification and only as a bot carrying one (step 24). Who is added is a parameter IAM
            // cannot see; the handler's clearance gate and the membership audit decide that.
            ...membershipAsAssistantStatements('ShareAddsMember', props.appInstanceArn, EVERY_CLASSIFICATION, ['chime:CreateChannelMembership']),
          ],
        }),
        // WHO SPEAKS FOR THE ROOM: the share names the room's primary as the join line's assistant and as
        // the bearer of the add, so it resolves it (`primaryAssistantOf`).
        ResolveTheRoomsPrimary: new iam.PolicyDocument({
          statements: roomPrimaryReadStatements(this, EVERY_CLASSIFICATION),
        }),
        // THE ROUTERS, FOUND BY NAME, AND NOTHING ELSE IN THE CLASSIFICATION STACKS: the join line
        // (`memberJoined`) and the recap turn are the only things this function asks of them. No model grant: the share calls no model, the assistant does.
        RouterInvoke: new iam.PolicyDocument({
          // A notice, the person's join (a workflow) and their recap (a turn), each on its own router function.
          statements: routerByNameStatements(this, EVERY_CLASSIFICATION, ['turns', 'workflows', 'notices']),
        }),
        SSMPolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['ssm:GetParameter'],
              resources: [
                // Resolve the channel's per-classification bot (the real creator+member)
                // to add members as the assistant. No shared cross-classification
                // bot.
                `arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/bot-arn`,
              ],
            }),
          ],
        }),
      },
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    // BUNDLED rather than shipped as a raw asset, so it can use the TypeScript helpers that name a notice
    // and ask for a turn of the router.
    const shareConversationFunction = new lambdaNodeJs.NodejsFunction(this, 'ShareConversationFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: 'lambda/share-conversation/index.js',
      handler: 'handler',
      bundling: { minify: false, forceDockerBundling: false },
      // Timeout covers: Cognito lookup + Chime describe + the announcement through the router + an
      // asynchronous router invoke for the recap + SES.
      timeout: cdk.Duration.seconds(30),
      memorySize: 512,
      environment: {
        APP_INSTANCE_ARN: props.appInstanceArn,
        SERVICE_ADMIN_ARN: serviceAdminArnOf(props.appInstanceArn),
        ...(props.userPoolId ? { USER_POOL_ID: props.userPoolId } : {}),
        ...routerByNameEnvironment(),
        // A conversation whose people come from a group refuses sharing; the source is stamped on its
        // server-side context row (DESIGN-CONVERSATION-TYPES §6).
        CHANNEL_CONTEXT_TABLE: ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextName),
      },
      role: shareConversationRole,
    });
    // Who called is the edge authorizer's context, read through the registry (callerPersonId); the
    // registry travels with the directory grant below.
    // The recipient: the address finds one subject in the pool, which resolves to a person through
    // Identities; their clearance groups and name are read by person. The function sends no email and holds
    // no SES grant: the welcome it has the router say carries the email, which the bridge sends.
    grantDirectoryRead(shareConversationFunction, {
      appInstanceArn: props.appInstanceArn,
      userPoolId: props.userPoolId,
      poolReads: ['cognito-idp:ListUsers', 'cognito-idp:AdminListGroupsForUser', 'cognito-idp:AdminGetUser'],
    });
    // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4): the sharer's
    // current groups decide, so a downgraded person adds nobody at a classification they no longer hold.
    grantLiveClearance(shareConversationFunction, { appInstanceArn: props.appInstanceArn, userPoolId: props.userPoolId });
    shareConversationRole.addToPolicy(new iam.PolicyStatement({
      sid: 'ShareReadEnforcedMembershipSource',
      actions: ['dynamodb:GetItem'],
      resources: [ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextArn)],
    }));

    // ============================================================
    // The transactional sign-in mail
    // ============================================================

    // THE INVITATION AND CLAIM EMAILS, for the `Conversations` functions that issue their links
    // (`lambda/src/lib/transactional-mail.ts`). Fixed name, so those functions name it and are granted its
    // invoke without a dependency on this stack; on no API, and no other principal may invoke it.
    const transactionalMailFn = new lambdaNodeJs.NodejsFunction(this, 'TransactionalMailFunction', {
      functionName: CAPABILITY_RESOURCES.transactionalMail,
      entry: './lambda/src/transactional-mail.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      bundling: { minify: false, forceDockerBundling: false },
    });
    grantEmailFanOut(transactionalMailFn, {
      appInstanceArn: props.appInstanceArn,
      userPoolId: props.userPoolId,
      senderEmail: props.senderEmail,
      poolReads: [],
      identities: undefined,
      consent: consentFor(true),
    });
    // THE HAND-OFF, ATTACHED FROM HERE: the senders' roles may invoke this function only while this stack is
    // deployed, and `Conversations` is the same with or without it.
    // ONE ALIAS PER KIND OF CALLER, and each caller's invoke on its own alone: the function sends only what its alias names.
    for (const alias of Object.keys(TRANSACTIONAL_MAIL_ALIASES) as TransactionalMailAlias[]) {
      new lambda.Alias(this, `TransactionalMailAlias-${alias}`, { aliasName: alias, version: transactionalMailFn.currentVersion });
    }
    (props.mailSenders ?? []).forEach(({ fn, alias }, i) => {
      if (!fn.role) return;
      new iam.Policy(this, i === 0 ? 'HandTheEmailToNotifications' : `HandTheEmailToNotifications${i}`, {
        roles: [iam.Role.fromRoleName(this, `MailSenderRole${i}`, fn.role.roleName)],
        statements: [new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [`${transactionalMailFn.functionArn}:${alias}`] })],
      });
    });

    // ============================================================
    // The share route (on PersonApi)
    // ============================================================

    const appUrl = this.node.tryGetContext('appUrl') || props.appUrl || 'http://localhost:5173';
    // A meeting invitation's calendar event links the conversation it opens in (`meeting-invitation`).
    transactionalMailFn.addEnvironment('APP_URL', appUrl);

    // /share-conversation is a person route, behind the edge authorizer, so no anonymous caller can add a
    // user to a channel or send a SES email under an arbitrary sender name. The Lambda additionally
    // verifies the caller is a channel member, and names the sharer from the resolver rather than
    // trusting the request body.
    this.routes.push({
      api: 'person', method: 'POST', path: '/share-conversation', handler: shareConversationFunction, capability: 'notifications',
      throttle: { rate: 25, burst: 50 },
    });

    // ============================================================
    // Outputs
    // ============================================================


    new cdk.CfnOutput(this, 'SenderEmailIdentityArn', {
      value: `arn:aws:ses:${this.region}:${this.account}:identity/${props.senderEmail}`,
      description: 'SES email identity ARN — verify this email after deployment',
    });

    new cdk.CfnOutput(this, 'SESVerificationNote', {
      value: `Check ${props.senderEmail} inbox for SES verification email. In sandbox mode, recipients must also be verified.`,
      description: 'Post-deployment action required',
    });

    // ============================================================
    // Proactive Briefing — EventBridge-triggered proactive workflow
    //
    // Demonstrates the "proactive" half of the product story: on a
    // schedule, with no user in the loop, create a conversation, seed it
    // with the briefing, and email members a link INTO the conversation
    // via the notification workflow: never a presigned page, so the link
    // opens nothing without the recipient's own sign-in. Minimal-but-real: a genuine
    // deployed EventBridge feature, not hardened for dedupe (a periodic
    // re-fire intentionally produces a fresh briefing).
    //
    // Recipients + schedule are deployment config via CDK context:
    //   --context briefingRecipientArns='<AppInstanceUser ARN>,<AppInstanceUser ARN>'
    //   --context briefingScheduleRate='rate(1 day)'   (default: daily)
    // With no recipients the Lambda no-ops safely.
    // ============================================================

    if (briefingClassification) {
      // THE SERVICE ADMIN the briefing creates as, named exactly (the same derivation every creator uses).
      const briefingServiceAdminArn = `${props.appInstanceArn}/user/${RES_PREFIX}-admin`;
      const briefingRole = new iam.Role(this, 'ProactiveBriefingRole', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        inlinePolicies: {
          // CREATING a conversation at the briefing classification through the shared creator, as the service
          // admin and stamped with that classification only. The admin creates,
          // attaches the flow, adds the assistant and the recipients, and leaves, so its membership changes are
          // held only on a channel of that classification and bearing the admin's exact ARN (`membershipAsServiceAdminStatements`).
          // No grant bears an assistant: it creates, tags and adds as no bot. The seed line is named to
          // the router, so this role holds no send.
          ChimePolicy: new iam.PolicyDocument({
            statements: driftChannelCreateStatements(briefingClassification, props.appInstanceArn, this.region, this.account, briefingServiceAdminArn, { linkPostedOnSession: true }),
          }),
          // The context row the shared creator writes before the assistant is added (participants,
          // type, creation time), which the welcome reads.
          ChannelContext: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ['dynamodb:UpdateItem'],
                resources: [ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextArn)],
              }),
            ],
          }),
          // The seed line is named to the router (`sayThroughRouter`); this role speaks as nobody.
          NameANotice: new iam.PolicyDocument({
            statements: sayThroughRouterWiring(this, [briefingClassification], ['notices']).statements,
          }),
          SSMPolicy: new iam.PolicyDocument({
            statements: [
              new iam.PolicyStatement({
                actions: ['ssm:GetParameter'],
                resources: [
                  `arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/bot-arn`,
                  // THE SERVICE ADMIN the shared creator creates as. Named rather than wildcarded: it is
                  // an identity.
                  `arn:aws:ssm:${this.region}:${this.account}:parameter${INSTANCE_SSM.appInstanceAdminArn}`,
                ],
              }),
            ],
          }),

        },
        managedPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        ],
      });
      // SES identity must exist before the Lambda role references it.
      channelTypeIsSetOnlyAtCreation(this, briefingRole);
      if (emailIdentity) briefingRole.node.addDependency(emailIdentity);

      // THE PEOPLE A BRIEFING IS FOR, by AppInstanceUser ARN, comma-separated. Their names and addresses are
      // resolved by the directory at send time; none is configured here.
      const briefingRecipientArns =
        (this.node.tryGetContext('briefingRecipientArns') as string | undefined) || '';
      const briefingScheduleRate =
        this.node.tryGetContext('briefingScheduleRate') || 'rate(1 day)';

      const proactiveBriefingFunction = new lambdaNodeJs.NodejsFunction(
        this,
        'ProactiveBriefingFunction',
        {
          entry: './lambda/src/proactive-briefing.ts',
          handler: 'handler',
          runtime: lambda.Runtime.NODEJS_20_X,
          timeout: cdk.Duration.seconds(60),
          memorySize: 512,
          role: briefingRole,
          environment: {
            APP_INSTANCE_ARN: props.appInstanceArn,
            // The proactive briefing creates a conversation at the briefing classification (its
            // metadata + classification tag) and runs as that classification's
            // assistant, with no shared cross-classification bot. The classification must match the
            // channel's `classification` tag or the fail-closed Layer 1 IAM would
            // block the assistant. Future: select a per-classification assistant per
            // recipient.
            BOT_ARN_PARAM: botArnKey(briefingClassification),
            ...sayThroughRouterWiring(this, [briefingClassification], ['notices']).env,

            APP_URL: appUrl,
            // AppInstanceUser ARNs, comma-separated; the Lambda no-ops on none.
            BRIEFING_RECIPIENT_ARNS: briefingRecipientArns,
            // THE SERVICE ADMIN CREATES THE CHANNEL and attaches the flow before the assistant is a
            // member, so the assistant's welcome passes through the flow (`lib/channel-creation.ts`).
            CREATOR_BEARER_ARN_PARAM: INSTANCE_SSM.appInstanceAdminArn,
            CHANNEL_FLOW_ARN_PARAM: CHANNEL_FLOW_ARN_SSM_KEY,
            // The context row the shared creator writes (participants, type, creation time).
            CHANNEL_CONTEXT_TABLE: ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.channelContextName),
            // THE ROOM IS NAMED FROM THE CLASSIFICATION'S conversation-name TEMPLATE (`conversation-name.ts`): the bucket the
            // templates are in and the root their pointers are under, which the read grant below names.
            ...(props.templateBucket ? { TEMPLATE_BUCKET: props.templateBucket.bucketName, SSM_ROOT } : {}),
          },
          bundling: { minify: false, forceDockerBundling: false },
        },
      );
      // Read-only, the briefing classification's templates and no other's (`messageTemplateReadStatements`), so a console
      // edit of `conversation-name` names the next briefing.
      if (props.templateBucket) {
        for (const stmt of messageTemplateReadStatements(this, props.templateBucket.bucketArn, briefingClassification)) briefingRole.addToPrincipalPolicy(stmt);
      }

      grantEmailFanOut(proactiveBriefingFunction, {
        appInstanceArn: props.appInstanceArn,
        userPoolId: props.userPoolId,
        senderEmail: props.senderEmail,
        consent: consentFor(true),
      });

      new events.Rule(this, 'ProactiveBriefingSchedule', {
        description: 'Fires the proactive briefing workflow on a schedule (no user in the loop)',
        schedule: events.Schedule.expression(briefingScheduleRate),
        targets: [new targets.LambdaFunction(proactiveBriefingFunction)],
      });

      new cdk.CfnOutput(this, 'ProactiveBriefingFunctionName', {
        value: proactiveBriefingFunction.functionName,
        description:
          'Proactive briefing Lambda. Invoke manually with: ' +
          'aws lambda invoke --function-name <this> /dev/stdout',
      });
    }


    // ============================================================
    // The email bridge: the notification fan-out on the message stream
    // ============================================================
    //
    // SPEC-NOTIFICATION-BRIDGE P1, ADR-041 decision 7. An assistant message carrying a `notify`
    // directive reaches members who are not watching: each person's contact is resolved by the directory
    // at send time (their issuer subject through `Identities`, then `AdminGetUser` on the trusted pool
    // that holds it) - never stored - and sent over SES. A second consumer of the stream beside
    // post-processing, so the send grant stays in this stack.
    //
    // Only when this deployment's own pool is a trusted issuer: without it there is nobody whose contact
    // the bridge can resolve, and the stack holds no bridge rather than one that cannot send.
    if (props.notifyBridge) {
      // A ROLE OF A FIXED NAME: a surface connector's delete queue admits this role alone as its producer (`connectors-stack.ts`).
      const bridgeRole = new iam.Role(this, 'NotificationBridgeRole', {
        roleName: notificationBridgeRoleName(RES_PREFIX),
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
      });
      // ITS LOG GROUP, created here, so a metric filter on it exists from the first deploy, before the function first runs.
      const bridgeLogs = new logs.LogGroup(this, 'NotificationBridgeLogGroup', { retention: logs.RetentionDays.ONE_YEAR });
      const bridgeFn = new lambdaNodeJs.NodejsFunction(this, 'NotificationBridgeFunction', {
        entry: './lambda/src/notification-bridge.ts',
        handler: 'handler',
        role: bridgeRole,
        logGroup: bridgeLogs,
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        environment: {
          // The origin a conversation link in the email is built on.
          APP_URL: props.appUrl || 'http://localhost:5173',
        },
        bundling: { minify: false, forceDockerBundling: false },
      });
      bridgeFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['kinesis:GetRecords', 'kinesis:GetShardIterator', 'kinesis:DescribeStream', 'kinesis:DescribeStreamSummary', 'kinesis:ListShards'],
        resources: [props.messageStream.streamArn],
      }));
      // READ ONLY: the conversation's immutable tags (its `classification`, which every recipient's clearance
      // must reach, and `aeChannelKind`, whether it is the admin conversation) and who its members are,
      // bearing the service admin by its exact ARN, whoever posted the message, so no relayed or typed message
      // makes this role bear a person (tenet D1). Nothing here reads message content: the fan-out works from
      // the stream record it was handed.
      bridgeFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['chime:ListTagsForResource'],
        resources: [`${props.appInstanceArn}/channel/*`],
      }));
      bridgeFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['chime:ListChannelMemberships'],
        resources: [`${props.appInstanceArn}/channel/*`, serviceAdminArnOf(props.appInstanceArn)],
      }));
      bridgeFn.addEnvironment('SERVICE_ADMIN_ARN', serviceAdminArnOf(props.appInstanceArn));
      // Each recipient's clearance is read from their groups (`Directory.clearanceOf`), beside their contact.
      grantEmailFanOut(bridgeFn, {
        appInstanceArn: props.appInstanceArn,
        userPoolId: props.userPoolId,
        additionalPoolIds: props.notifyAdditionalUserPoolIds,
        senderEmail: props.senderEmail,
        poolReads: ['cognito-idp:AdminListGroupsForUser'],
        consent: consentFor(true),
      });
      wireSmsFanOut(this, bridgeFn, props.appInstanceArn);
      wireSurfaceMirror(this, bridgeFn, props.appInstanceArn, bridgeLogs);
      // A REMOVED MESSAGE WHOSE SURFACE ORIGINAL STANDS is told to the operators (`surface-original-remains`).
      if (this.node.tryGetContext('connectors') && connectorsOf(this).entries.some((c) => c.vendor === 'slack')) {
        const alerts = alertEmitterWiring(this);
        for (const [k, v] of Object.entries(alerts.env)) bridgeFn.addEnvironment(k, v);
        alerts.grant(bridgeRole, ['surface-original-remains', 'surface-member-unidentified']);
      }
      // A SLACK COPY THAT MAY REMAIN: a delete or a redaction the mirror could not queue, or a copy whose post's answer was lost, so no
      // index row names it. Each is counted and alarmed to the admins (`ae.alert`).
      if (this.node.tryGetContext('connectors') && connectorsOf(this).entries.some((c) => c.vendor === 'slack')) {
        auditEventAlarm(this, {
          ids: { filter: 'SurfaceDeleteNotQueued', alarm: 'SurfaceDeleteNotQueuedAlarm' }, logGroup: bridgeLogs, events: SURFACE_COPY_MAY_REMAIN,
          metricNamespace: `${RES_PREFIX}/SurfaceMirror`, metricName: 'DeleteNotQueued', alarmSuffix: 'surface-delete-not-queued',
          alarmDescription: 'A Slack copy of a conversation message may remain: its delete or redaction was not queued, or its post\'s answer was lost so no index row names it. See demo/portable-assistants/integrated/PLAN.md, Phase 4b.',
        });
      }
      // AN EMAIL REPLY'S SIGN-IN LINK (`step-up-link-delivery.ts`), only where replies are taken: the link's token written as a
      // `step-up-link#` row of the abuse-controls table and nothing else, and each stream record's link taken once (`notify-once#`).
      if (replyDomain) {
        const abuseArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.abuseControlsArn);
        bridgeFn.addEnvironment('STEP_UP_TABLE', ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.abuseControlsName));
        bridgeFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'MintAStepUpLinkAlone',
          actions: ['dynamodb:PutItem'],
          resources: [abuseArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${STEP_UP_ROW_PREFIXES.link}*`] } },
        }));
        bridgeFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'AStepUpLinkSentOnce',
          actions: ['dynamodb:UpdateItem'],
          resources: [abuseArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['notify-once#*'] } },
        }));
      }
      // LATEST: a notification for a message sent before the consumer existed reaches nobody who is
      // still waiting for it. No batching window, because the recipient's wait is the window.
      bridgeFn.addEventSource(new lambdaEventSources.KinesisEventSource(props.messageStream, {
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 10,
        // The handler swallows its own errors by contract, so retries exist for infrastructure faults alone.
        retryAttempts: 2,
      }));

      // A SIDE EFFECT NOBODY CAN SEE FAILING IS INDISTINGUISHABLE FROM ONE THAT IS NOT RUNNING. The
      // fan-out collects its send failures rather than throwing, so this metric is the only place a
      // failure is visible (ADR-041 decision 7). Left without an action: existing and visible is the
      // floor, and wiring it to a destination is the deployer's choice.
      new cloudwatch.Alarm(this, 'NotificationFailuresAlarm', {
        alarmName: `${STACK_PREFIX}-notification-failures`,
        alarmDescription:
          'Notifications are failing to reach their recipients. The fan-out never throws and its '
          + 'caller never surfaces the result, so this metric is the only place a failure is visible. '
          + 'Check the SES sender identity is verified and that the bridge role is allowed to send '
          + 'on the identity SES resolves the From address to.',
        metric: new cloudwatch.Metric({
          namespace: 'AgentEchelon/Notifications',
          metricName: 'Failed',
          statistic: 'Sum',
          period: cdk.Duration.hours(1),
        }),
        threshold: 1,
        evaluationPeriods: 1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        // No failures is the goal, not missing data.
        treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
      });
    }

    // ============================================================
    // The archival alarm (opt-in): the message stream has gone quiet
    // ============================================================
    //
    // Watches the stream's IncomingRecords. If the app instance stops streaming (the streaming
    // configuration removed, a quota hit, an IAM denial), the alarm fires after an hour of zero records
    // and the one alarm notifier emails the people named below. It is here because it emails, and this
    // stack holds the only SES send grant; the stream it watches is the Messaging stack's.
    //
    // Opt-in: only deploys the alarm and its notifier when `alertRecipientArns` is configured. Recipients
    // are PEOPLE, by AppInstanceUser ARN, comma-separated, as for the briefing:
    //   --context alertRecipientArns='<AppInstanceUser ARN>,<AppInstanceUser ARN>'
    // Their addresses are resolved by the directory at send time. In the SES sandbox, every recipient
    // must also be verified.
    //
    // The metric is on the stream, not an archival function, because in Athena mode there is no archival
    // function (Firehose delivers straight to S3), so the stream is the one signal both modes share.
    const alertRecipientArns = ((this.node.tryGetContext('alertRecipientArns') as string | undefined) || '')
      .split(',').map((arn) => arn.trim()).filter((arn) => /\/user\/[^/]+$/.test(arn));
    if (alertRecipientArns.length > 0) {
      const archivalAlarmTopic = new sns.Topic(this, 'ArchivalAlarmTopic', {
        displayName: 'AgentEchelon archival pipeline alarms',
      });
      // THE ONE ALARM NOTIFIER, as for every alarm in the deployment.
      const archivalAlarmFn = new lambdaNodeJs.NodejsFunction(this, 'ArchivalAlarmFunction', {
        entry: './lambda/src/alarm-to-admin-channel.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(15),
        memorySize: 256,
        environment: {
          ALERT_RECIPIENT_ARNS: alertRecipientArns.join(','),
        },
        bundling: { minify: false, forceDockerBundling: false },
      });
      grantEmailFanOut(archivalAlarmFn, {
        appInstanceArn: props.appInstanceArn,
        userPoolId: props.userPoolId,
        senderEmail: props.senderEmail,
        consent: consentFor(false),
      });
      archivalAlarmTopic.addSubscription(new snsSubs.LambdaSubscription(archivalAlarmFn));

      const archivalAlarm = new cloudwatch.Alarm(this, 'ArchivalPipelineAlarm', {
        alarmName: `${STACK_PREFIX}-archival-pipeline-stopped`,
        alarmDescription:
          'Kinesis IncomingRecords on the Amazon Chime SDK message stream has been zero for 1 hour, so '
          + 'messages are not being written to the archive and the admin dashboard will be empty '
          + 'until it is resolved. Likely causes: the messaging streaming configuration was removed or '
          + 'rewritten (check with aws chime-sdk-messaging get-messaging-streaming-configurations '
          + '--app-instance-arn <arn>); the Kinesis stream is throttled, deleted, or its retention expired; '
          + 'or the Firehose delivery role was denied the write to the archive bucket. See '
          + 'docs/guides/user/TROUBLESHOOTING.md (admin dashboard tabs silently empty).',
        metric: props.messageStream.metricIncomingRecords({
          period: cdk.Duration.hours(1),
          statistic: 'Sum',
        }),
        threshold: 0,
        comparisonOperator: cloudwatch.ComparisonOperator.LESS_THAN_OR_EQUAL_TO_THRESHOLD,
        evaluationPeriods: 1,
        treatMissingData: cloudwatch.TreatMissingData.BREACHING,
      });
      archivalAlarm.addAlarmAction(new cloudwatchActions.SnsAction(archivalAlarmTopic));
    }

    // ============================================================
    // The preference page and one-click unsubscribe (B9, RFC 8058)
    // ============================================================
    //
    // `GET` and `POST /email/preferences?t=<token>` on PersonApi, with NO authorizer: one-click is posted
    // by a mail client that holds no session, so the `unsubscribe` token in the link is the credential.
    // Two layers (tenet D3): this role reaches the `unsubscribe#*` records of the token store and the
    // `<personId>#notices` items of the user-profile table, only their `muted`, `personArn` and
    // `updatedAt` attributes, and nothing else; the handler reads the person and the kind from the token's
    // record, never from the request (`email-preferences.ts`).
    const preferencesFn = new lambdaNodeJs.NodejsFunction(this, 'EmailPreferencesFunction', {
      entry: './lambda/src/email-preferences.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        TOKENS_TABLE: props.tokens.tableName,
        NOTICE_PREFERENCES_TABLE: preferencesTable.tableName,
        // The chat app's origin: a link past its live window points to the signed-in preferences screen.
        APP_URL: appUrl,
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    grantTokenKinds(props.tokens, preferencesFn.role!, ['unsubscribe'], ['dynamodb:GetItem']);
    preferencesFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadNoticePreferences',
      actions: ['dynamodb:GetItem'],
      resources: [preferencesTable.tableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] } },
    }));
    preferencesFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteNoticePreferences',
      actions: ['dynamodb:UpdateItem'],
      resources: [preferencesTable.tableArn],
      conditions: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'muted', 'personArn', 'updatedAt'] },
      },
    }));
    for (const method of ['GET', 'POST'] as const) {
      this.routes.push({
        api: 'person', method, path: '/email/preferences', handler: preferencesFn, capability: 'notifications', auth: 'none',
        throttle: { rate: 10, burst: 20 },
      });
    }

    // ============================================================
    // A signed-in person's email preferences (B9, M-7)
    // ============================================================
    //
    // `GET` and `POST /email/preferences/mine` on PersonApi, behind the edge authorizer: the chat app's
    // preferences screen over the same `<personId>#notices` item the email's link changes. The person is the
    // caller the edge resolved, never the request's; this role reads and writes only `*#notices` items, and
    // only their `muted`, `personArn` and `updatedAt` attributes (`notice-preferences-api.ts`).
    const preferencesMineFn = new lambdaNodeJs.NodejsFunction(this, 'EmailPreferencesMineFunction', {
      entry: './lambda/src/notice-preferences-api.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        NOTICE_PREFERENCES_TABLE: preferencesTable.tableName,
        APP_INSTANCE_ARN: props.appInstanceArn,
        ALLOWED_ORIGIN: appUrl,
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    grantIssuerRegistry(preferencesMineFn);
    preferencesMineFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadOwnNoticePreferences',
      actions: ['dynamodb:GetItem'],
      resources: [preferencesTable.tableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] } },
    }));
    preferencesMineFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteOwnNoticePreferences',
      actions: ['dynamodb:UpdateItem'],
      resources: [preferencesTable.tableArn],
      conditions: {
        'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] },
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'muted', 'personArn', 'updatedAt'] },
      },
    }));
    wireSmsConsent(this, preferencesMineFn, preferencesTable.tableArn, {
      appInstanceArn: props.appInstanceArn, userPoolId: props.userPoolId, additionalPoolIds: props.notifyAdditionalUserPoolIds,
    });
    for (const method of ['GET', 'POST'] as const) {
      this.routes.push({
        api: 'person', method, path: '/email/preferences/mine', handler: preferencesMineFn, capability: 'notifications',
        throttle: { rate: 10, burst: 20 },
      });
    }

    // ============================================================
    // Replies by email (M-8, B10): opt-in with `replyDomain`
    // ============================================================
    //
    // SES receives mail for the reply subdomain through a receipt rule in the account's ACTIVE rule set,
    // named by `replyRuleSet` (SES allows one active set per region, so the rule joins the set the account
    // already uses). The rule stores the message, then invokes the poster, which posts it as the person
    // only when its reply token, DMARC and From all hold (`email-reply.ts`). The domain's MX record (to
    // `inbound-smtp.<region>.amazonaws.com`) is the deployer's DNS.
    if (replyDomain) {
      // EACH CLASSIFICATION'S RELAY, which posts a reply, and the channel flow's read of a relayed turn's membership.
      new RelayIdentities(this, 'RelayIdentities', { appInstanceArn: props.appInstanceArn, classifications: props.classifications });
      if (props.channelFlowRole) attachRelayedTurnReads(this, { role: props.channelFlowRole, appInstanceArn: props.appInstanceArn, classifications: props.classifications });
      const ruleSetName = String(this.node.tryGetContext('replyRuleSet') || '').trim();
      if (!ruleSetName) throw new Error('replyDomain is set and replyRuleSet is not: name the ACTIVE SES receipt rule set the reply rule joins');
      if (!props.replyPoster) throw new Error('replyDomain is set and Identity created no reply poster role');
      if (String(this.node.tryGetContext('replyDomainVerified') || '') !== 'true') {
        new ses.EmailIdentity(this, 'ReplyDomainIdentity', { identity: ses.Identity.domain(replyDomain) });
      }
      const inbound = new s3.Bucket(this, 'InboundReplies', {
        encryption: s3.BucketEncryption.S3_MANAGED,
        blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
        enforceSSL: true,
        // A reply is read once and deleted by the poster; anything it left expires.
        lifecycleRules: [{ prefix: INBOUND_REPLY_PREFIX, expiration: cdk.Duration.days(1) }],
        removalPolicy: cdk.RemovalPolicy.DESTROY,
        autoDeleteObjects: true,
      });
      const ruleName = `${RES_PREFIX}-email-replies`;
      // This rule only, never any rule in the account (the same shape as the test inbox).
      inbound.addToResourcePolicy(new iam.PolicyStatement({
        principals: [new iam.ServicePrincipal('ses.amazonaws.com')],
        actions: ['s3:PutObject'],
        resources: [inbound.arnForObjects(`${INBOUND_REPLY_PREFIX}*`)],
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:aws:ses:${this.region}:${this.account}:receipt-rule-set/${ruleSetName}:receipt-rule/${ruleName}` },
        },
      }));
      const posterRole = iam.Role.fromRoleArn(this, 'ImportedEmailReplyPosterRole', props.replyPoster.roleArn, { mutable: true });
      const posterFn = new lambdaNodeJs.NodejsFunction(this, 'EmailReplyFunction', {
        entry: './lambda/src/email-reply.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        role: posterRole,
        environment: {
          REPLY_DOMAIN: replyDomain,
          TOKENS_TABLE: props.tokens.tableName,
          INBOUND_BUCKET: inbound.bucketName,
          INBOUND_PREFIX: INBOUND_REPLY_PREFIX,
        },
        bundling: { minify: false, forceDockerBundling: false },
      });
      // Reads a `reply#*` record and nothing else in the token store; reads and deletes the stored message.
      grantTokenKinds(props.tokens, posterRole, ['reply'], ['dynamodb:GetItem']);
      posterRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['s3:GetObject', 's3:DeleteObject'],
        resources: [inbound.arnForObjects(`${INBOUND_REPLY_PREFIX}*`)],
      }));
      // The From check, the address the person's issuer holds for them now, and the clearance check, the
      // person's groups now (`Directory.clearanceOf`).
      grantDirectoryRead(posterFn, {
        appInstanceArn: props.appInstanceArn,
        userPoolId: props.userPoolId,
        additionalPoolIds: props.notifyAdditionalUserPoolIds,
        poolReads: ['cognito-idp:AdminGetUser', 'cognito-idp:AdminListGroupsForUser'],
      });
      // READ ONLY: the conversation's immutable `classification` tag, which the replier's clearance must reach.
      posterRole.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['chime:ListTagsForResource'],
        resources: [`${props.appInstanceArn}/channel/*`],
      }));
      // ONE REPLY POSTER PER CLASSIFICATION (tenets D1, D3, D12; ADR-042, ADR-054): the relay's membership read and send live on
      // a role of each classification alone, never on the function's own role. Each role sends only into a conversation tagged
      // with its own classification, bearing that classification's relay alone (`lib/relayed-message.ts`), and is assumed by
      // the poster with a session policy naming the one conversation the verified reply token names (`email-reply.ts`). No
      // person's `/user/` ARN is a resource here, so a reply is posted only as a relay, attributed in metadata, never as anyone;
      // and whatever the code that parses internet mail decides, IAM refuses a post into another classification's conversation.
      const relayActions = ['chime:SendChannelMessage', 'chime:DescribeChannelMembership'];
      const relayPosterRoles: Record<string, string> = {};
      for (const cls of props.classifications) {
        const relayPoster = new iam.Role(this, `EmailReplyRelayPoster-${cls}`, {
          // A FIXED NAME, the one the email-reply function's boundary allows it to assume (`EmailReplyPosterBoundary`, Identity).
          roleName: emailReplyPosterRoleName(cls),
          assumedBy: new iam.ArnPrincipal(props.replyPoster.roleArn),
          description: `Posts an email reply into a "${cls}" conversation as the "${cls}" relay, and nothing else`,
          maxSessionDuration: cdk.Duration.hours(1),
          // ITS BOUNDARY IS ITS OWN REACH (tenet D3): the relay's read and send, into this classification's conversations alone.
          permissionsBoundary: new iam.ManagedPolicy(this, `EmailReplyRelayPosterBoundary-${cls}`, {
            description: `The boundary of the "${cls}" email reply poster: its classification's relay, into its classification's conversations alone`,
            statements: [
              new iam.PolicyStatement({ sid: 'BoundaryItsClassificationsConversations', actions: relayActions, resources: [`${props.appInstanceArn}/channel/*`], conditions: { StringEquals: { 'aws:ResourceTag/classification': cls } } }),
              new iam.PolicyStatement({ sid: 'BoundaryAsItsRelayAlone', actions: relayActions, resources: [relayArnFor(props.appInstanceArn, cls)] }),
            ],
          }),
          inlinePolicies: {
            Relay: new iam.PolicyDocument({
              statements: [
                new iam.PolicyStatement({
                  sid: 'IntoItsClassificationsConversation',
                  actions: relayActions,
                  resources: [`${props.appInstanceArn}/channel/*`],
                  conditions: { StringEquals: { 'aws:ResourceTag/classification': cls } },
                }),
                new iam.PolicyStatement({ sid: 'AsItsClassificationsRelay', actions: relayActions, resources: [relayArnFor(props.appInstanceArn, cls)] }),
                // An archived conversation is read-only for every chat-plane writer (ADR-017).
                archivedChannelReadOnlyDeny(props.appInstanceArn),
              ],
            }),
          },
        });
        relayPosterRoles[cls] = relayPoster.roleArn;
      }
      posterRole.addToPrincipalPolicy(new iam.PolicyStatement({
        sid: 'AssumeAClassificationsReplyPoster',
        actions: ['sts:AssumeRole'],
        resources: Object.values(relayPosterRoles),
      }));
      posterFn.addEnvironment('RELAY_POSTER_ROLES', this.toJsonString(relayPosterRoles));
      const storeInBucket: ses.IReceiptRuleAction = {
        bind: () => ({ s3Action: { bucketName: inbound.bucketName, objectKeyPrefix: INBOUND_REPLY_PREFIX } }),
      };
      const rule = new ses.ReceiptRule(this, 'EmailReplyRule', {
        ruleSet: ses.ReceiptRuleSet.fromReceiptRuleSetName(this, 'ActiveRuleSet', ruleSetName),
        receiptRuleName: ruleName,
        recipients: [replyDomain],
        scanEnabled: true,
        tlsPolicy: ses.TlsPolicy.REQUIRE,
        actions: [storeInBucket, new sesActions.Lambda({ function: posterFn, invocationType: sesActions.LambdaInvocationType.EVENT })],
      });
      // SES checks it can write to the bucket when the rule is created, so the policy must exist first.
      rule.node.addDependency(inbound.policy!);
      new cdk.CfnOutput(this, 'ReplyDomainMx', {
        description: `The MX record ${replyDomain} needs so its mail reaches SES`,
        value: `${replyDomain} MX 10 inbound-smtp.${this.region}.amazonaws.com`,
      });
    }

    cdk.Tags.of(this).add('Component', 'Notifications');
  }
}

/**
 * The one twilio connector that carries texts and the secret its numbers are hashed with, or none. The fan-out texts for one
 * connector; a deployment declaring two twilio connectors is refused here.
 */
function smsConnectorOf(scope: cdk.Stack): { id: string; saltName: string } | null {
  const twilio = connectorsOf(scope).entries.filter((c) => c.vendor === 'twilio' && c.telephony);
  if (!twilio.length) return null;
  if (twilio.length > 1) throw new Error('the SMS fan-out texts for one twilio connector; this deployment declares more than one');
  return { id: twilio[0].id, saltName: `${RES_PREFIX}/connector/${twilio[0].id}/ingress-salt` };
}

/**
 * THE CONSENT TO TEXTS ON THE SIGNED-IN PREFERENCES ROUTE (SPEC-TELEPHONY FR17, SPEC-NOTIFICATION-BRIDGE FR19), where the deployment declares a twilio connector:
 * `SMS_CONSENT` (`notice-preferences-api.ts`), the connector's salt and no other secret, the read of the number the person's
 * issuer holds for them (`Directory.contactFor(arn, 'sms')`), and the write of a `*#notices` item's `smsConsent` beside the
 * attributes the mute writes. The person is the caller the edge resolved, so a consent is only ever their own.
 */
function wireSmsConsent(
  scope: cdk.Stack, fn: lambdaNodeJs.NodejsFunction, preferencesTableArn: string,
  directory: { appInstanceArn: string; userPoolId: string; additionalPoolIds?: string[] },
): void {
  const c = smsConnectorOf(scope);
  if (!c) return;
  fn.addEnvironment('SMS_CONSENT', JSON.stringify({ saltSecret: c.saltName }));
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'TheTwilioConnectorsSaltAlone',
    actions: ['secretsmanager:GetSecretValue'],
    resources: [`arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${c.saltName}-??????`],
  }));
  grantDirectoryRead(fn, { ...directory, poolReads: ['cognito-idp:AdminGetUser'] });
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'WriteOwnSmsConsent',
    actions: ['dynamodb:UpdateItem'],
    resources: [preferencesTableArn],
    conditions: {
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'muted', 'smsConsent', 'callConsent', 'personArn', 'updatedAt'] },
    },
  }));
}

/**
 * THE SMS AND CALL SELECTORS' WIRING ON THE NOTIFICATION BRIDGE (DESIGN-TELEPHONY sections 3 and 4), where the deployment declares a
 * twilio connector: `TWILIO_SMS` (`sms-fan-out.ts`) and `TWILIO_CALLS` (`call-leg-deps.ts`), and for that connector's
 * classification alone:
 *  - its salt, and no other secret, and the IngressApi URL's parameter alone; a text is sent and a call placed through the
 *    connector's sender (`twilio-sender.ts`), which holds the auth token, so this function holds none;
 *  - a route's or a leg's watch item read, claimed and released by its key (`allocateSmsRoute`, `placeCall`), and the room's own
 *    list, read and written by `watchedRefs` and `updatedAt` alone (`addWatchedRef`);
 *  - a mentioned member's membership read, and the post, bearing the classification's relay into a conversation of that
 *    classification, never a person (tenet D1).
 */
/**
 * THE SURFACE MIRROR'S WIRING ON THE NOTIFICATION BRIDGE (integrated edition PLAN, Phase 4a item 4), where the deployment declares a
 * client surface connector: `SURFACE_MIRROR` (`mirror-on-delivery.ts`), and
 *  - a conversation's row and its surface channels' Slack watches read by key, and the surface message index (`surface-ref#`,
 *    `surface-group#`) read and written by key, ids alone;
 *  - a person vend's grant record read by one item, so a message posted from a surface is not mirrored back;
 *  - a stored message read as the service admin (a response's earlier parts, and a retried message as it stands now);
 *  - each connector's surface sender invoked through its `mirror` alias alone, which holds the connector's credential; this
 *    function holds none. Membership is the list it already reads as the service admin, and a linked account the directory read.
 */
function wireSurfaceMirror(scope: cdk.Stack, fn: lambdaNodeJs.NodejsFunction, appInstanceArn: string, logGroup: logs.ILogGroup): void {
  const surfaces = connectorsOf(scope).entries.filter((c) => (TOKEN_LINK_VENDORS as readonly string[]).includes(c.vendor) && c.slack);
  if (!surfaces.length) return;
  // THE MIRROR'S RETRY QUEUE: a message the surface rate-limited (HTTP 429 and its Retry-After) waits here, by its ids alone and never
  // its words, for the delay it asked for (DelaySeconds, capped at SQS's 900 seconds), and the bridge reads it again from the Amazon
  // Chime SDK and mirrors what it is now for the bindings it was limited on alone. Limited
  // again, it is held back by its visibility timeout; after ten receives it goes to the dead-letter queue, which alarms.
  const { queue: retry } = bridgeOnlyQueue(scope, {
    ids: { queue: 'SurfaceMirrorRetry', dlq: 'SurfaceMirrorRetryDlq', alarm: 'SurfaceMirrorRetriesLostAlarm' },
    queueName: surfaceMirrorRetryQueueName(RES_PREFIX), bridgeRoleName: notificationBridgeRoleName(RES_PREFIX),
    visibilityTimeout: cdk.Duration.seconds(60), maxReceiveCount: 10, alarmSuffix: 'surface-mirror-retries-lost',
    alarmDescription: 'A message the surface rate-limited was not mirrored after every retry; its surface copy is missing or stale. See demo/portable-assistants/integrated/PLAN.md, Phase 4b step 11.',
  });
  // ONE RETRY PER INVOCATION: a retry makes several sender calls, each up to the sender's own timeout, and the bridge starts none it
  // could not see answered (`SENDER_CALL_BUDGET_MS`), so a batch never outlives the bridge's timeout and redelivers healthy retries.
  fn.addEventSource(new lambdaEventSources.SqsEventSource(retry, { batchSize: 1, reportBatchItemFailures: true }));
  // A TARGETED MESSAGE'S RETRY carries its words, since the service admin cannot read a targeted message again: on a queue of its own,
  // encrypted under a key whose policy lets only the bridge's role use it, kept two hours and its dead-letter queue six. The account
  // administers the key, so CloudFormation can update and delete it: a principal the account lets change the key policy could also give
  // itself decrypt, so who may use the key holds short of a key policy change. The account holds no action that creates a grant
  // (`kms:CreateAlias` alone of `kms:Create*`), so no grant reaches the key around its policy.
  // Five receives at the longest wait (900 seconds) stay inside the two hours, so no retry expires unalarmed.
  const bridgeRole = fn.role!;
  const targetedKey = new kms.Key(scope, 'SurfaceMirrorTargetedRetryKey', {
    description: 'The surface mirror\'s targeted retries: only the notification bridge encrypts and decrypts with it',
    enableKeyRotation: true,
    removalPolicy: cdk.RemovalPolicy.DESTROY,
    policy: new iam.PolicyDocument({
      statements: [
        new iam.PolicyStatement({
          sid: 'TheAccountAdministersTheKey', principals: [new iam.AccountRootPrincipal()], resources: ['*'],
          actions: ['kms:CreateAlias', 'kms:Describe*', 'kms:Enable*', 'kms:List*', 'kms:Put*', 'kms:Update*', 'kms:Revoke*', 'kms:Disable*', 'kms:Get*', 'kms:Delete*', 'kms:TagResource', 'kms:UntagResource', 'kms:ScheduleKeyDeletion', 'kms:CancelKeyDeletion'],
        }),
        new iam.PolicyStatement({
          sid: 'OnlyTheBridgeUsesTheKey', principals: [new iam.ArnPrincipal(bridgeRole.roleArn)], resources: ['*'],
          actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey*'],
        }),
      ],
    }),
  });
  const { queue: targetedRetry } = bridgeOnlyQueue(scope, {
    ids: { queue: 'SurfaceMirrorTargetedRetry', dlq: 'SurfaceMirrorTargetedRetryDlq', alarm: 'SurfaceMirrorTargetedRetriesLostAlarm' },
    queueName: surfaceMirrorTargetedRetryQueueName(RES_PREFIX), bridgeRoleName: notificationBridgeRoleName(RES_PREFIX),
    visibilityTimeout: cdk.Duration.seconds(60), maxReceiveCount: 5, alarmSuffix: 'surface-mirror-targeted-retries-lost',
    alarmDescription: 'A targeted message the surface rate-limited was not delivered to a member after every retry; their private copy is missing. See demo/portable-assistants/integrated/PLAN.md, Phase 4b step 11.',
    kms: { key: targetedKey, retention: cdk.Duration.hours(2), dlqRetention: cdk.Duration.hours(6) },
  });
  fn.addEventSource(new lambdaEventSources.SqsEventSource(targetedRetry, { batchSize: 1, reportBatchItemFailures: true }));
  // A MESSAGE NOT MIRRORED, counted from the bridge's own log and alarmed, so none is skipped unseen: a retry that could not be queued, a
  // retry the mirror cannot complete (a targeted message the service admin cannot read again), and a channel the surface refused to create.
  auditEventAlarm(scope, {
    ids: { filter: 'SurfaceRetryNotQueued', alarm: 'SurfaceRetryNotQueuedAlarm' }, logGroup, events: SURFACE_NOT_MIRRORED,
    metricNamespace: `${RES_PREFIX}/SurfaceMirror`, metricName: 'RetryNotQueued', alarmSuffix: 'surface-retry-not-queued',
    alarmDescription: 'A conversation message was not mirrored to its surface: its retry could not be queued or completed, or its conversation\'s channel could not be created. See demo/portable-assistants/integrated/PLAN.md, Phase 4b step 11.',
  });
  const channelContextArn = `arn:aws:dynamodb:${scope.region}:${scope.account}:table/${STACK_PREFIX}Conversations-ChannelContextTable*`;
  const indexKeys = SURFACE_MIRROR_FAMILIES.map((family) => `${family}*`);
  const watchKeys = surfaces.map((c) => `${SLACK_WATCH_FAMILY}${c.slack!.classification}#${c.id}#*`);
  fn.addEnvironment('SURFACE_MIRROR', scope.toJsonString({
    channelContextParameter: SHARED_SSM.channelContextName,
    identitiesTable: ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.identitiesName),
    grantsTablePrefix: personGrantsTablePrefix(RES_PREFIX),
    retryQueueUrl: retry.queueUrl,
    targetedRetryQueueUrl: targetedRetry.queueUrl,
    connectors: surfaces.map((c) => ({
      connectorId: c.id, vendor: c.vendor, classification: c.slack!.classification, teamIds: [...c.slack!.teamIds],
      sender: surfaceSenderFunctionName(RES_PREFIX, c.id),
      deletesQueueUrl: `https://sqs.${scope.region}.amazonaws.com/${scope.account}/${surfaceDeletesQueueName(RES_PREFIX, c.id)}`,
      ...(c.slack!.assistants ? { assistants: { ...c.slack!.assistants } } : {}),
      ...(c.slack!.platformAppId ? { platformAppId: c.slack!.platformAppId } : {}),
      ...(c.slack!.channels?.length ? { channels: c.slack!.channels.map((b) => ({ ...b, teamId: b.teamId ?? c.slack!.teamIds[0] })) } : {}),
    })),
  }));
  // A MANAGED POLICY OF ITS OWN on the bridge's role, so the mirror's reach is one document beside the fan-out's inline grants.
  new iam.ManagedPolicy(scope, 'SurfaceMirrorReach', {
    description: 'The surface mirror on the notification bridge: its conversation reads, its index writes, a grant read and the mirror alias of each sender',
    roles: [fn.role!],
    statements: [
      new iam.PolicyStatement({
        sid: 'TheConversationStoresName', actions: ['ssm:GetParameter'],
        resources: [`arn:aws:ssm:${scope.region}:${scope.account}:parameter${SHARED_SSM.channelContextName}`],
      }),
      new iam.PolicyStatement({
        sid: 'AConversationsSurfacesAndTheirWatches', actions: ['dynamodb:GetItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${appInstanceArn}/channel/*`, ...watchKeys, ...indexKeys] } },
      }),
      new iam.PolicyStatement({
        // THE ONE WRITER OF ITS CONNECTORS' SLACK WATCHES (a channel's binding, a private thread's) and of the surface index.
        sid: 'TheSurfaceIndexAndItsWatchesAlone', actions: ['dynamodb:PutItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...indexKeys, ...watchKeys] } },
      }),
      new iam.PolicyStatement({
        // A MESSAGE'S INDEX ROW BY ITS OWN FIELDS (`refs.set`, `refs.edited`): ids, a pin, an edit's instant (moved only forward by its
        // condition on `messageRef`) and the row's expiry, so a write never rolls back a field another delivery wrote. The key is named,
        // as every attribute list must name it, and so is each attribute a condition reads.
        sid: 'AMessagesIndexRowByItsFields', actions: ['dynamodb:UpdateItem'], resources: [channelContextArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-ref#*'] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...SURFACE_INDEX_ROW_ATTRIBUTES] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
      new iam.PolicyStatement({
        // A BINDING THAT NO LONGER HOLDS ENDS: its watch, among its own connectors' watches alone.
        sid: 'EndsItsConnectorsBindingsAlone', actions: ['dynamodb:DeleteItem'], resources: [channelContextArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [...watchKeys, ...surfaces.map((c) => `surface-bind#${c.id}#*`)] } },
      }),
      new iam.PolicyStatement({
        // A DIRECT BINDING ENDS BY A MARK on its watch, its own connectors' alone, by that one attribute, while the watch's `room` (which
        // its condition reads) names the conversation.
        sid: 'MarksItsConnectorsDirectBindingsEnded', actions: ['dynamodb:UpdateItem'], resources: [channelContextArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': watchKeys },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'ended', 'room'] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
      new iam.PolicyStatement({
        // A CONVERSATION'S SURFACES, by that one attribute of its row and the row's key, which every attribute list names.
        sid: 'AConversationsSurfacesAlone', actions: ['dynamodb:UpdateItem'], resources: [channelContextArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${appInstanceArn}/channel/*`] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'surfaces'] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'APersonVendsGrant', actions: ['dynamodb:GetItem'],
        resources: [`arn:aws:dynamodb:${scope.region}:${scope.account}:table/${personGrantsTablePrefix(RES_PREFIX)}*`],
      }),
      new iam.PolicyStatement({
        // A BOT'S OWN TAGS: which assistant it is, so its messages post from that assistant's app.
        sid: 'ABotsOwnAssistantTag', actions: ['chime:ListTagsForResource'], resources: [`${appInstanceArn}/bot/*`],
      }),
      new iam.PolicyStatement({
        sid: 'AStoredMessageAsTheServiceAdmin', actions: ['chime:GetChannelMessage'],
        resources: [`${appInstanceArn}/channel/*`, serviceAdminArnOf(appInstanceArn)],
      }),
      new iam.PolicyStatement({
        // A MESSAGE THE SURFACE RATE-LIMITED, queued for its retry; the event source grants the consume.
        sid: 'ItsOwnRetries', actions: ['sqs:SendMessage', 'sqs:ChangeMessageVisibility'], resources: [retry.queueArn, targetedRetry.queueArn],
      }),
      new iam.PolicyStatement({
        // A TARGETED RETRY'S WORDS, encrypted and read under the key only this role may use.
        sid: 'ItsTargetedRetriesKey', actions: ['kms:Encrypt', 'kms:Decrypt', 'kms:GenerateDataKey*'], resources: [targetedKey.keyArn],
      }),
      new iam.PolicyStatement({
        // A MESSAGE'S MARK (`surface-mark#`): removed, or its latest edit, and the members a targeted retry is for, by those attributes alone.
        sid: 'AMessagesMarkByItsFields', actions: ['dynamodb:UpdateItem'], resources: [channelContextArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-mark#*'] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...SURFACE_MARK_ATTRIBUTES] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
        },
      }),
      new iam.PolicyStatement({
        sid: 'EachConnectorsDurableDeletes', actions: ['sqs:SendMessage'],
        resources: surfaces.map((c) => `arn:aws:sqs:${scope.region}:${scope.account}:${surfaceDeletesQueueName(RES_PREFIX, c.id)}`),
      }),
      new iam.PolicyStatement({
        sid: 'EachSurfaceSendersMirrorAlone', actions: ['lambda:InvokeFunction'],
        resources: surfaces.map((c) => `arn:aws:lambda:${scope.region}:${scope.account}:function:${surfaceSenderFunctionName(RES_PREFIX, c.id)}:mirror`),
      }),
    ],
  });
}

function wireSmsFanOut(scope: cdk.Stack, fn: lambdaNodeJs.NodejsFunction, appInstanceArn: string): void {
  const sms = smsConnectorOf(scope);
  if (!sms) return;
  const c = connectorsOf(scope).entries.find((e) => e.id === sms.id)!;
  const cls = c.telephony!.classification;
  const secret = (name: string) => `arn:aws:secretsmanager:${scope.region}:${scope.account}:secret:${name}-??????`;
  const saltName = sms.saltName;
  // THE BRIDGE'S OWN ALIAS of the sender (`twilio-sender-callers.ts`): a text, a call leg, the end of a leg it placed, the live calls.
  const sender = twilioSenderAliasArn(twilioSenderArn(scope, RES_PREFIX, c.id), 'notify');
  fn.addEnvironment('TWILIO_SMS', JSON.stringify({
    connectorId: c.id, accountSid: c.telephony!.accountSid, numbers: [...c.telephony!.numbers], classification: cls, sender, saltSecret: saltName,
  }));
  // THE CALL SELECTOR (`callChannelNotification`) places a call with the same account, pool and secrets, its legs' webhook URLs
  // built on the IngressApi URL the Connectors stack publishes, read at each call and never at synth.
  // THE SPEND LIMITS ON CALLS (`call-limits.ts`): the connector's breaker, the counter rows' table and what it declares, read
  // before a call is placed; a call they refuse is told to the person by the router's notice and to the operators by an alert.
  const breaker = twilioCallBreakerParameter(c.id);
  fn.addEnvironment('TWILIO_CALLS', JSON.stringify({
    ingressUrlParameter: SHARED_SSM.ingressApiUrl,
    limits: { connectorId: c.id, breakerParameter: breaker, abuseTableParameter: SHARED_SSM.abuseControlsName, ...(c.telephony!.limits ? { limits: c.telephony!.limits } : {}) },
  }));
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'TheCallBreakerAndTheLimitTable',
    actions: ['ssm:GetParameter'],
    resources: [breaker, SHARED_SSM.abuseControlsName].map((n) => `arn:aws:ssm:${scope.region}:${scope.account}:parameter${n}`),
  }));
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'TheCallMinutesRowsRead',
    actions: ['dynamodb:GetItem'],
    resources: [ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.abuseControlsArn)],
    conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['call-minutes#*'] } },
  }));
  const tell = sayThroughRouterWiring(scope, [cls], ['notices']);
  for (const [k, v] of Object.entries(tell.env)) fn.addEnvironment(k, v);
  for (const st of tell.statements) fn.addToRolePolicy(st);
  const alerts = alertEmitterWiring(scope);
  for (const [k, v] of Object.entries(alerts.env)) fn.addEnvironment(k, v);
  alerts.grant(fn.role!, ['telephony-call-limit']);
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'TheIngressApiUrlAlone',
    actions: ['ssm:GetParameter'],
    resources: [`arn:aws:ssm:${scope.region}:${scope.account}:parameter${SHARED_SSM.ingressApiUrl}`],
  }));
  // EACH STREAM RECORD'S TEXT AND CALL ARE TAKEN ONCE (`takeDeliveryOnce`, `takeOnce`) before they send: the abuse-controls
  // table's `notify-once#` rows alone, each the salted hash of a message id and a transport, expiring by the table's TTL.
  fn.addEnvironment('NOTIFY_ONCE_TABLE', ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.abuseControlsName));
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'ARecordsSendTakenOnce',
    actions: ['dynamodb:UpdateItem'],
    resources: [ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.abuseControlsArn)],
    conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['notify-once#*'] } },
  }));
  // The conversation store a route's and a leg's watch items and a room's own list live in (`channel-context-client.ts`).
  fn.addEnvironment('CHANNEL_CONTEXT_TABLE', ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.channelContextName));
  fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'TheTwilioConnectorsSaltAlone', actions: ['secretsmanager:GetSecretValue'], resources: [secret(saltName)] }));
  fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'TheTwilioConnectorsSenderAlone', actions: ['lambda:InvokeFunction'], resources: [sender] }));
  const table = ssm.StringParameter.valueForStringParameter(scope, SHARED_SSM.channelContextArn);
  const keys = telephonyKeyPrefixes([c]);
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'ARoutesItemByItsKey',
    actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'],
    resources: [table],
    conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': keys } },
  }));
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'ARoomsOwnKeyList',
    actions: ['dynamodb:UpdateItem'],
    resources: [table],
    conditions: {
      'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${appInstanceArn}/channel/*`] },
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': [...ROOM_LIST_ATTRIBUTES] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': 'NONE' },
    },
  }));
  // The room's row is read whole (its list, and whether it stands), by a conversation row's key of this app instance alone.
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'ReadARoomsRow',
    actions: ['dynamodb:GetItem'],
    resources: [table],
    conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${appInstanceArn}/channel/*`] } },
  }));
  const relayActions = ['chime:SendChannelMessage', 'chime:DescribeChannelMembership'];
  fn.addToRolePolicy(new iam.PolicyStatement({
    sid: 'IntoTheConnectorsClassification',
    actions: relayActions,
    resources: [`${appInstanceArn}/channel/*`],
    conditions: { StringEquals: { 'aws:ResourceTag/classification': cls } },
  }));
  fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'AsTheConnectorsRelay', actions: relayActions, resources: [relayArnFor(appInstanceArn, cls)] }));
  // AN ARCHIVED CONVERSATION IS READ-ONLY for a relayed text as for every chat-plane writer (ADR-017).
  fn.addToRolePolicy(archivedChannelReadOnlyDeny(appInstanceArn));
}
