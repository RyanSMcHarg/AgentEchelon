import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { sharedOrigins, adminOrigin, invitationLandingFor } from '../config/app-origins';
import { adminSessionRoleEnv } from '../constructs/admin-role-grants';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as kms from 'aws-cdk-lib/aws-kms';
import { contactCopiesDeclared, grantContactCopyWrite } from '../constructs/contact-copy';
import { Construct } from 'constructs';
import { defaultProfileRegistry as profiles } from '../profile-registry';
import { dataRemovalPolicy as dataRemovalPolicyOf } from '../config/environment';
import {
  SSM_ROOT, SHARED_SSM, CHANNEL_FLOW_ARN_SSM_KEY, INSTANCE_SSM, turnQueueWiring,
  driftChannelCreateStatements, channelTypeIsSetOnlyAtCreation, classificationChannelScopedAllow, speakAsAssistantStatements, speakAsAssistantEnv, roomPrimaryReadStatements,
  RES_PREFIX, sayThroughRouterWiring, membershipAsAssistantStatements, conversationalClassifications,
  adminPlaneMembershipStatements, ownInstanceFunctions, STACK_PREFIX, CAPABILITY_RESOURCES, INSTANCE_NAME, membershipAsServiceAdminStatements,
  modelArnsForClassification,
  EVERY_CLASSIFICATION, neverAnOutsideConversation, memberRoutersByNameStatements, routerByNameEnvironment,
  ownInstanceMemberConversationFunctions, PEOPLES_OWN_AND_SHARED_AUDIENCES, anyClassificationTagged, meetingRowReadConditions, serviceAdminArnOf,
  invokeByPattern, surfaceRowDenies, alertEmitterWiring, alertRaiserRole, adminNoticeBusName, adminNoticeBusArn,
} from './agent-classification-common';
import { REGISTRATION_NOTICE } from '../../lambda/src/lib/registration-notice';
import { getModelCatalog, type Classification } from '../config/model-strategy';
import { directoryOf, guestSettingsOf } from '../config/issuers';
import { conversationCreatorInvoke, memberCreatorsOnly, CONVERSATION_CREATOR_PARAM_ROOT, typedCreatorName } from '../constructs/conversation-creator';
import { APPROVAL_QUEUE_ATTRIBUTE, REGISTRATIONS_AWAITING_APPROVAL } from '../../lambda/src/lib/upgrade';
import { grantIssuerRegistry, issuersOf } from '../constructs/trusted-issuers';
import { grantServerEventAppend } from '../constructs/server-event-writer';
import { grantAccountStateRead, grantDirectoryRead, grantLiveClearance } from '../constructs/directory-access';
import type { RouteSource, RouteSpec, RouteThrottle } from '../constructs/http-api';
import { grantTokenKinds } from '../constructs/token-store';
import { importedRoleGrantedByManagedPolicy } from '../constructs/imported-role';
import { connectorsOf } from '../constructs/connectors';
import { ROOM_LIST_ATTRIBUTES, SURFACE_PRESS_PATH, TOKEN_LINK_VENDORS, twilioSenderArn } from '../config/connectors';

export { ROOM_LIST_ATTRIBUTES };
import { dashboardPagesReadStatement } from '../constructs/dashboard-distribution';
import { DASHBOARDS_FAMILY } from '../../lambda/src/lib/dashboard-keys';
import { RECORDINGS_FAMILY } from '../../lambda/src/lib/meeting-recording';
import { STEP_UP_ROW_PREFIXES } from '../../lambda/src/lib/relayed-step-up';
import { twilioSenderAliasArn } from '../../lambda/src/lib/telephony/twilio-sender-callers';
import { meetingArchiveAlias } from '../../lambda/src/lib/meeting-archive-callers';
import { meetingRecordingsSinkStatements } from '../constructs/meeting-recordings';
import { claimTargetOf, CONVERSATION_TYPES, GUEST_VISITOR_TYPE, isPersonsOwnType, ownConversationTypeOf, MAX_CONVERSATION_TTL_DAYS, upgradePathsOf } from '../config/conversation-types';
import { INVITATIONS_BY_CHANNEL, INVITATION_CHANNEL_ATTRIBUTE } from '../../lambda/src/lib/invitations';
import { CLASSIFICATION_PACK_PREFIX } from '../../lambda/src/lib/profile-bodies';
import { SLACK_WATCH_FAMILY } from '../../lambda/src/lib/connectors/slack-keys';
import { TASK_SERVICE_ALIASES } from '../../lambda/src/lib/task-service-callers';
import { contextJson } from '../config/context-json';

/** The conversation routes' throttle, which their one REST API carried as a whole. */
const CONVERSATION_THROTTLE: RouteThrottle = { rate: 50, burst: 100 };

export interface ConversationsStackProps extends cdk.StackProps {
  appInstanceArn: string;
  /** This deployment's own pool, or `''` when the registry declares none (L15). */
  selfPoolId: string;
  /**
   * The role offboarding runs on (Identity). Granted here, with the tables and the bucket, exactly what
   * erasing one person needs on each: their profile row, their task partition, their stop records and
   * budget rows, and their uploads.
   */
  offboardingRoleArn?: string;
  /**
   * The credential exchange's role (Identity), granted here with the resources, by reference: when an issuer
   * declares the `claims` directory, the write of its contact copies and the encrypt on their key (C5); when
   * the registry declares a guest issuer, its token kinds in `Tokens` (`guest-refresh#`, `guest-family#`), its
   * address rows in the abuse-controls table (`guest-ip#`), and the invoke of the guest classification's creator.
   */
  credentialExchangeRoleArn?: string;
  /**
   * The credential exchange's function (Identity): the invitations function asks it to mint each invitee,
   * the one minter of an AppInstanceUser (M-10). Absent, no invitation is issued.
   */
  credentialExchangeFunctionArn?: string;
  /** The classifications the `invitation-link` issuer declares (Identity), when the registry declares one. */
  invitationLinkReach?: string[];
  /** The `dashboard-pages` capability is declared: CloudFront may read dashboard pages from the attachments bucket. */
  dashboardPages?: boolean;
  /** The `meetings` capability is declared: the media pipelines service may write a meeting's recording to the attachments bucket. */
  meetings?: boolean;
  /**
   * Whether `notifications` is declared: the invitation and guest-upgrade functions are told the `TransactionalMail`
   * function's fixed name, which sends their emails. Absent, they send none, and each answers with its unsent path.
   */
  transactionalMail?: boolean;
}

/**
 * The membership adds conversation management is denied on an outside conversation and on one with no audience
 * (`neverAnOutsideConversation`). It removes, leaves and archives in every conversation, and adds in none.
 */
export const CONVERSATION_MANAGEMENT_ADDS = [
  'chime:CreateChannelMembership',
  'chime:BatchCreateChannelMembership',
  'chime:CreateChannelModerator',
] as const;

/**
 * CONVERSATIONS (`<prefix>Conversations`): the shared state a conversation is made of, and the handlers
 * that create and change it.
 *
 * The task tables, the user profile, the channel context, turn state, abuse controls, the feedback
 * (thumbs) table and the attachments bucket; and the create-conversation, membership, task, turn-state,
 * attachment and feedback routes. It publishes the shared SSM contract its tables are read through. It
 * hosts no assistant: those live in the per-classification `Assistants-*` stacks, duels in `Battle` and
 * experiments in `Experiments`.
 */
export class ConversationsStack extends cdk.Stack implements RouteSource {
  /** The conversation, task, turn-state, attachment and feedback routes, on `PersonApi`. */
  public readonly routes: RouteSpec[] = [];
  /** The archive, removal and leave handler; the admin console's archive route reaches it too. */
  public readonly conversationManagementFunction: lambda.IFunction;
  /**
   * THREE BUCKETS, ONE OWNER EACH. The attachments bucket holds what conversations produce: a member's upload
   * (`attachments/`), an assistant's deliverable (`generated-docs/`) and a generated image (`battle-images/`).
   */
  public readonly attachmentsBucket: s3.Bucket;
  /**
   * The attachments bucket's own origin, as the presigner's URLs name it (virtual-hosted, regional): the one remote host
   * the chat app's and the widget's `img-src` name, so an image attachment previews from its presigned link.
   */
  public readonly attachmentImageOrigin: string;
  /** The company bucket: the company corpus (`context/`) and the platform's self-knowledge (`platform-knowledge/`). */
  public readonly companyBucket: s3.Bucket;
  /**
   * The profile bucket: what an assistant is. Profile bodies (`profiles/`), intent packs (`classification-packs/`)
   * and message and document templates (`templates/`).
   */
  public readonly profileBucket: s3.Bucket;
  public readonly presignedUrlFunction: lambda.Function;
  /**
   * UserFeedback (thumbs) table. Exposed so the Aurora archive can read it for the per-variant thumbs
   * join; the Archive stack deploys after this one, so it is a construct reference.
   */
  public readonly feedbackTable: dynamodb.Table;
  /** `Tokens` (A8): the edge authorizer (PersonApi) records a host assertion's `jti` here, by reference. */
  public readonly tokensTable: dynamodb.Table;
  /** The invitations function (M-10): the admin backend invokes it to list and revoke a conversation's invitations. */
  public readonly invitationsFunction?: lambda.IFunction;
  /** Path B's function, when a guest issuer and a claim target are declared: the console's approvals reach it. */
  public readonly guestUpgradeFunction?: lambda.IFunction;

  constructor(scope: Construct, id: string, props: ConversationsStackProps) {
    super(scope, id, props);

    // Per-classification company-context S3 scoping + per-classification model selection live in the
    // AgentEchelonAssistants-* stacks alongside the processors (ADR-011).

    // Every classification owns its own Lex + AppInstanceBot + router (AgentEchelonAssistants-*),
    // a classification's alt is its own assistant with its own Lex bot, and experiments live in
    // AgentEchelonExperiments — so there is no shared Lex/AppInstanceBot/router here.

    // ============================================================
    // DynamoDB Tables for Task Tracking
    // ============================================================

    const dataRemovalPolicy = dataRemovalPolicyOf(this);

    const agentTasksTable = new dynamodb.Table(this, 'AgentTasksTable', {
      partitionKey: { name: 'taskId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'channelArn', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: dataRemovalPolicy,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
    });

    // Work-item tasks: per-context (plan) lookup for cascade-cancel + (later) the per-plan digest.
    // SPARSE — only work-item tasks carry `contextId`, so enterprise tasks aren't indexed. Cross-user
    // by design (a co-participant's task must cancel when the owner drops the item), which a user-tasks
    // index can't do; the plan's tasks all share `contextId`.
    agentTasksTable.addGlobalSecondaryIndex({
      indexName: 'contextId-index',
      partitionKey: { name: 'contextId', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // "What work is open in THIS conversation", whoever owns it (ADR-024 D4). Visibility is scoped by
    // conversation membership rather than by ownership, and that question had no index at all: the
    // table's channelArn is a SORT key, so it cannot be queried on its own, and the two owner-keyed
    // reads can only narrow one actor's tasks to a channel. Not sparse - every task has a channel.
    //
    // Sorted by `updatedAt` rather than by `status`: recency answers "what is open here" in one query
    // and orders the result, where a status sort key needs one query per active status and still does
    // not order them. A judgement, not a measurement; revisit if the filtered read proves wasteful.
    agentTasksTable.addGlobalSecondaryIndex({
      indexName: 'channelArn-updatedAt-index',
      partitionKey: { name: 'channelArn', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'updatedAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // THE OPEN WORK OF THE CONVERSATIONS A CONVERSATION'S WORKFLOW OPENED, BY MACHINE (WT122): a team conversation reads every
    // open incident it opened in one query, each held in its own conversation. SPARSE: only a task a `conversation-opened` run opens in a
    // conversation a workflow opened carries `openedFrom`, so no other task is indexed.
    agentTasksTable.addGlobalSecondaryIndex({
      indexName: 'openedFrom-taskType-index',
      partitionKey: { name: 'openedFrom', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'taskType', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // THE KEY SAYS WHAT IT HOLDS: the principal the work is with, a person's AppInstanceUser id or an
    // assistant's AppInstanceBot id while an assistant holds the work.
    const userTasksTable = new dynamodb.Table(this, 'UserTasksTable', {
      partitionKey: { name: 'principalId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'taskId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: dataRemovalPolicy,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
    });

    // WHOSE WORK IS OPEN IN THIS CONVERSATION (ADR-024 D8).
    //
    // The table is partitioned by ASSIGNEE, which answers "what do I owe" as a partition read and is
    // worth keeping (D2). It cannot answer "the work in this conversation": while an assistant is
    // working, the row sits in the assistant's partition, so the person it belongs to is not the key.
    //
    // The narrowing to one person is NOT this index. It is applied by the task service, behind the
    // IAM boundary that decides who may run the read at all, against an owner the caller carries from
    // the message sender rather than one it composes. The index makes the question askable; the
    // service decides who may ask it and about whom (tenet D3, two layers).
    // ── UPGRADING AN EXISTING DEPLOYMENT ADDS THESE INDEXES ONE AT A TIME ─────────────────────────
    //
    // A FRESH deployment is unaffected: CreateTable accepts every index at once, so a first install of
    // this repo works as written. The limit is on UPDATES to a table that already exists -
    // "Cannot perform more than one GSI creation or deletion in a single update" - which is what an
    // upgrade from a release before ADR-024 D8 performs.
    //
    // SO IT IS A FLAG, NOT A SOURCE EDIT (code review, 2026-09-09). This used to instruct the operator
    // to comment an index out, deploy, put it back and deploy again - which means the committed tree
    // cannot be deployed to an existing environment as written, and an OSS deployer's first upgrade
    // requires editing a stack file they did not write. Both indexes are still added by default,
    // because that is correct for the fresh install this repo's own instructions describe; an upgrade
    // passes the wave instead:
    //
    //   npm run deploy -- --context taskIndexWave=1     # ownerPersonId-index only
    //   npm run deploy                                  # both; the second is added on this pass
    //
    // Attempting both at once against an existing table fails the update and rolls it back; that
    // failure is loud and the rollback is clean, so it costs a deploy rather than a repair.
    //
    // NOTHING BREAKS IN BETWEEN. Both reads that use these indexes catch their own failure and return
    // an empty list, so a turn taken while an index is still building degrades to the behavior that
    // existed before it: the runtime's assumption stands and no candidate list is offered.
    //
    // Anything other than `1` reads as "all of them", including an absent value and a typo: the
    // default has to be the whole shape, or a mistyped flag would silently ship a table missing an
    // index and the reads that need it would degrade to empty for the life of the deployment.
    const taskIndexWave = String(this.node.tryGetContext('taskIndexWave') ?? '').trim();
    const deferSecondTaskIndex = taskIndexWave === '1';
    if (deferSecondTaskIndex) {
      console.log(
        '[Conversations] taskIndexWave=1: adding ownerPersonId-index only. '
        + 'Deploy again WITHOUT the flag to add channelArn-assistantId-index.',
      );
    }

    // WHAT ONE PERSON OWNS, ACROSS CONVERSATIONS (ADR-024 D8).
    //
    // The partition answers what a principal is ASSIGNED, which is what they owe next. It cannot
    // answer what they OWN: while an assistant is working, the row sits in the assistant partition
    // and the person it belongs to is only an attribute. Those are different questions, and an
    // operator asks both.
    //
    // SPARSE by construction: only rows written since D8 carry an owner, and older ones age out on
    // the task TTL rather than being backfilled.
    userTasksTable.addGlobalSecondaryIndex({
      indexName: 'ownerPersonId-index',
      partitionKey: { name: 'ownerPersonId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'taskId', type: dynamodb.AttributeType.STRING },
    });

    // HELD BACK ONLY ON WAVE 1. See the note above: one GSI per UpdateTable on a table that exists.
    if (!deferSecondTaskIndex) {
      userTasksTable.addGlobalSecondaryIndex({
        indexName: 'channelArn-assistantId-index',
        partitionKey: { name: 'channelArn', type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'assistantId', type: dynamodb.AttributeType.STRING },
      });
    }

    userTasksTable.addGlobalSecondaryIndex({
      indexName: 'principalId-taskType-index',
      partitionKey: { name: 'principalId', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'taskType', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // Per-user profile: the durable per-END-USER record (onboarded flag + collected onboarding facts
    // like company/role). One item per person id (their AppInstanceUser id). No TTL — this is durable user memory, not transient
    // state (contrast AbuseControlsTable, which self-expires). This built-in table is a REFERENCE
    // STAND-IN: an implementer can point the router at their own profile store via
    // USER_PROFILE_SERVICE_ARN and this table goes unused. See SPEC-USER-PROFILE-AND-ONBOARDING.md.
    //
    // THE CONTACT COPIES of a `claims`-directory issuer (C5) live here too, as their own items keyed
    // `<personId>#contact#<issuerId>`, and are the only items that carry `expiresAt`: 90 days after the
    // sign-in that wrote them. The TTL and the key exist only when the registry declares such an issuer.
    const contactCopies = contactCopiesDeclared(this);
    const userProfileTable = new dynamodb.Table(this, 'UserProfileTable', {
      partitionKey: { name: 'personId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      ...(contactCopies ? { timeToLiveAttribute: 'expiresAt' } : {}),
      removalPolicy: dataRemovalPolicy,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
    });

    // Channel Context store (channel-context-client.ts). The SERVER-ONLY grounding a conversation
    // carries — participant profile, domain context, extra context blobs, resolved display name —
    // keyed by channelArn. These must NOT sit in Amazon Chime SDK channel Metadata, which any member
    // can read via DescribeChannel; only the conversation-create Lambdas write here and only the
    // assistant handler reads. A conversation's own row is durable (it carries no `ttl`), PITR on, like UserProfileTable.
    //
    // THE ROUTING SIGNALS MOVED HERE AND THIS COMMENT USED TO DENY IT. It read that "the member-readable
    // routing bits (topic, language, segment, contextId) ... deliberately stay in channel Metadata".
    // `userLanguage` and `segment` are owned by this store because they decide WHICH MODEL answers a
    // turn, and Metadata is member-writable; `topic` is owned here too, because its only reader runs at
    // `WelcomeIntent` when Metadata is not yet reliably readable. The participant ROSTER does stay in
    // Chime, where `ListChannelMemberships` is the authority - what lives here is the `{sub, iss, role}`
    // LOOKUP, which Metadata may never hold because identity is on `METADATA-AND-TAGS.md`'s never list.
    //
    // DURABLE MEANS FOREVER, AND THAT IS A KNOWN DEFECT rather than the end state. Nothing deletes a
    // row and archive does not touch one, so a conversation's `onboardingIntake`, `memberIdentities` and
    // `domainContext` outlive the channel's own expiration. `DESIGN-CONVERSATION-TYPES.md` section 4.4
    // carries the disposition this needs; it is NOT BUILT.
    //
    // ONE OTHER KIND OF ITEM LIVES HERE: an alarm's watch record, keyed `watch#alarm#<alarm name>`, naming the
    // conversation that watches the alarm (ADR-061, the incident watch). The canonical creator writes it beside the
    // room's row, and the router reads it by key; it carries no `conversationType`, so the type index never lists it.
    //
    // A ROW THAT CARRIES `ttl` EXPIRES ON IT, and only such a row: a surface message's index row (`surface-ref#`, `surface-group#`,
    // `surface-wait#`) and a member's private-thread watch (`watch#slack#...#<D channel>:<thread>`), each a day past the live message window
    // (`SURFACE_INDEX_DAYS`), a pattern type's daily creation count, and the
    // once-only claim of a surface-original notice. Nothing else here is written with one.
    const channelContextTable = new dynamodb.Table(this, 'ChannelContextTable', {
      partitionKey: { name: 'channelArn', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: dataRemovalPolicy,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
      timeToLiveAttribute: 'ttl',
    });
    // EVERY CONVERSATION OF ONE TYPE, for the group-membership reconcile (DESIGN-CONVERSATION-TYPES §6).
    // Sparse - only rows a creator stamped with a type are indexed - and KEYS_ONLY, so the index holds
    // channel ARNs and nothing private.
    channelContextTable.addGlobalSecondaryIndex({
      indexName: 'ByConversationType',
      partitionKey: { name: 'conversationType', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.KEYS_ONLY,
    });

    // Abuse-controls control plane (docs/specs/analytics-eval/SPEC-ABUSE-CONTROLS.md). One
    // generic pk+ttl table backs request dedup (`dedup#<corr>`), spend budgets
    // (`budget#user#…`, `budget#global#…`), and later rate limits. Every entry is short-lived
    // (minutes to two hours) and self-expires via DynamoDB TTL, so the table never accumulates.
    const abuseControlsTable = new dynamodb.Table(this, 'AbuseControlsTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'ttl',
      removalPolicy: dataRemovalPolicy,
    });

    // ── THE TOKEN STORE (A8) ──────────────────────────────────────────────────────────────────────
    //
    // Every single-use or bounded token the platform issues or remembers, in one table: `pk` is
    // `<kind>#<sha256(token)>` (`lambda/src/lib/tokens.ts`), so the kind leads every key and each writer's
    // grant carries `dynamodb:LeadingKeys` limited to its own kinds (`grantTokenKinds`). Redemption is a
    // conditional update on `consumedAt` and `expiresAt`; TTL (`reclaimAt`, `expiresAt` plus 7 days)
    // only reclaims space. A token is found by its hash, and nothing else is a way in to it. ONE SPARSE
    // INDEX lists a conversation's invitations (`invitationChannel`, carried by invitation records alone) for
    // the inviter, a moderator and the console; it holds no token, only the record's own fields.
    const tokensTable = new dynamodb.Table(this, 'TokensTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'reclaimAt',
      removalPolicy: dataRemovalPolicy,
    });
    tokensTable.addGlobalSecondaryIndex({
      indexName: INVITATIONS_BY_CHANNEL,
      partitionKey: { name: INVITATION_CHANNEL_ATTRIBUTE, type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });
    // THE REGISTRATIONS WAITING FOR AN OPERATOR, only where the guest issuer declares approval `admin`: a
    // sparse index on the attribute a registration carries while it waits, and loses when it is approved.
    const guestForTokens = issuersOf(this).guest();
    const registrationApproval = guestForTokens ? guestSettingsOf(guestForTokens).registrationApproval : 'none';
    const registrationPhoneCountry = guestForTokens ? guestSettingsOf(guestForTokens).registrationPhoneCountry : undefined;
    if (registrationApproval === 'admin') {
      tokensTable.addGlobalSecondaryIndex({
        indexName: REGISTRATIONS_AWAITING_APPROVAL,
        partitionKey: { name: APPROVAL_QUEUE_ATTRIBUTE, type: dynamodb.AttributeType.STRING },
        sortKey: { name: 'createdAt', type: dynamodb.AttributeType.STRING },
        projectionType: dynamodb.ProjectionType.ALL,
      });
    }

    // Which turn is answering a conversation, and what is waiting behind it (ADR-033).
    //
    // ITS OWN TABLE, AND NOT THE ABUSE-CONTROLS ONE, though that is also a generic pk+ttl store and
    // reusing it would have needed no new IAM. The two have OPPOSITE failure policies, and mixing
    // them is a hazard rather than an untidiness: the global spend budget FAILS SAFE, so an error
    // reading it becomes "over budget" and blocks the turn, deliberately, so a control-table outage
    // can never become unbounded spend. A turn lock takes a write on every turn - far more traffic
    // than the controls it would sit beside - so throttling caused by queue traffic would start
    // tripping that spend limit and stop the deployment answering anyone. A convenience for people
    // who send twice must not be able to take down answering.
    //
    // Same shape otherwise: one `pk`, a TTL attribute that only the stop marker sets (the lock is
    // released by a recorded fact, never by a clock - see lib/turn-lock.ts), and on-demand billing
    // because the load follows conversation traffic rather than a provisioned guess.
    //
    // NO POINT-IN-TIME RECOVERY, and that is a decision rather than an omission - every task and
    // profile table above carries it. Nothing here is worth restoring. A lost lock row reads as "not
    // busy", which is the fail-open answer this module takes on every other failure, so losing the
    // table degrades to today's behavior rather than to a wrong one. A lost queue row loses at most
    // `TURN_QUEUE_MAX` message IDS, whose content still lives in the channel and can be triaged again
    // by the next turn. Restoring either to a point in time would be restoring a claim about which
    // turn was running minutes ago, which is worse than having none: it would name a holder that
    // finished, and the takeover path would have to undo it.
    const turnStateTable = new dynamodb.Table(this, 'TurnStateTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      // THE LOCK AND ITS QUEUE NEVER EXPIRE, deliberately: they carry no `ttl`. A
      // drain holds that record across the time a person takes to answer a question the assistant asked,
      // so an expiry would delete a queue somebody was told was waiting. A conversation whose holder is
      // gone is recovered by the next message, which checks the state and takes the lock: an event
      // somebody caused, seen by code that is running. The table has no stream; that takeover is counted
      // as `LockTakeover` (StrandedLockAlarm below).
      //
      // THE STOP MARKER DOES EXPIRE (`stop#<channel>#<personId>#<responder>`, which names a person): it
      // can change only a turn that was running when it was written, so it sets `ttl` to the longest a
      // turn can run (`STOP_MARKER_TTL_SECONDS`, lib/turn-lock.ts) and the table reclaims it.
      timeToLiveAttribute: 'ttl',
      removalPolicy: dataRemovalPolicy,
    });

    // ── THE OTHER HALF OF "A TURN THAT NEVER CAME BACK" (ADR-033) ─────────────────────────────
    //
    // The StrandedLockAlarm below COUNTS a lock taken over from a stale holder: by then the
    // conversation has gone unanswered until a later message arrived, and the metric exists to say
    // that should not have happened. A turn releases its lock in a `finally`, which covers every
    // ending its own code reaches; the platform killing the invocation is the one it cannot, and
    // Lambda reports exactly that to an onFailure destination, carrying the payload that started
    // the invocation - the channel, the bot and the correlation, which is the whole lock. That
    // destination is per classification (`TurnRecoveryOnFailure` in assistant-profile-stack.ts).
    //
    // THE SHARED TurnLockReleaseOnFailure FUNCTION USED TO BE DECLARED HERE, AND IS GONE.
    //
    // Nothing read it. Retrying a died turn moved to a per-classification copy
    // (`TurnRecoveryOnFailure` in the profile stack) whose invoke grant names its own processor, so
    // the boundary is denied at IAM rather than refused in code - and the shared one was left behind
    // with its ARN still published to SSM. Every deployment carried a Lambda nobody invoked plus an
    // SSM parameter every dependent stack resolved and waited on.
    //
    // `lambda/src/turn-lock-release-on-failure.ts` stays: it is the handler the per-classification
    // copy runs.


    // NOT an error alarm. It fires when the design's central claim has FAILED - a conversation was
    // held by something that died. Left without an action deliberately, matching the repair-rate
    // alarm: an alarm that exists and is visible is the floor, and wiring it to a destination is the
    // deployer's choice.
    //
    // IT WATCHES THE TAKEOVER NOW, not an expiry. The record no longer expires,
    // because an expiry on a record that holds a queue and an unanswered question deletes work
    // somebody was told was waiting. The same failure is now observed by the next arriving message,
    // which takes a lock whose holder is past any possible turn - sooner, and by code that is running.
    new cloudwatch.Alarm(this, 'StrandedLockAlarm', {
      // PREFIXED LIKE EVERY OTHER ALARM HERE. Alarm names are account-and-region unique, and this
      // was the one literal in the repo: a second instance in the same account silently took
      // ownership of the first's alarm, and tearing down either deleted it for both. The instance
      // that owns an alarm has to be readable from its name.
      alarmName: `${this.stackName}-stranded-locks`,
      alarmDescription:
        'A conversation lock was taken over because its holder was past any possible turn (ADR-033). '
        + 'The design claims a lock is released by a recorded fact - a turn finishing, or the platform '
        + 'reporting the invocation running it died. A non-zero count means neither happened and '
        + 'something died holding a conversation, which the next message had to recover. Check the '
        + 'router log for the conversation and the correlation that held it.',
      metric: new cloudwatch.Metric({
        namespace: 'AgentEchelon/TurnQueue',
        metricName: 'LockTakeover',
        statistic: 'Sum',
        period: cdk.Duration.hours(1),
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      // MISSING IS NOT BREACHING. The healthy state emits nothing at all, so treating absent data as a
      // breach would leave this alarming forever on a deployment where the design is working.
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });

    // The /battle DynamoDB tables live in AgentEchelonBattle; the experiments table +
    // admin-experiments API live in AgentEchelonExperiments (experiments-stack.ts).

    // The Battle Orchestrator and the battle tables (SPEC-BATTLE.md) live in the
    // opt-in AgentEchelonBattle stack (battle-stack.ts). Each alt is its classification's own
    // assistant on its own Lex bot, so this stack needs no shared Lex/router.

    // ============================================================
    // Shared SSM contract for the per-classification stacks (SPEC-PER-PROFILE-OWNERSHIP.md).
    // AgentEchelonAssistants-{standard,premium} resolve these at DEPLOY time via
    // valueForStringParameter (an SSM dynamic ref, NOT Fn::importValue), so a
    // classification deploys decoupled from this stack while still pointing at the shared
    // TASK tables. The experiments SSM keys are published by AgentEchelonExperiments
    // and the /battle SSM keys by the opt-in AgentEchelonBattle stack.
    // ============================================================
    const sharedParams: Array<[string, string, string]> = [
      ['SharedAgentTasksArnParam', SHARED_SSM.agentTasksArn, agentTasksTable.tableArn],
      ['SharedAgentTasksNameParam', SHARED_SSM.agentTasksName, agentTasksTable.tableName],
      ['SharedUserTasksArnParam', SHARED_SSM.userTasksArn, userTasksTable.tableArn],
      ['SharedUserTasksNameParam', SHARED_SSM.userTasksName, userTasksTable.tableName],
      ['SharedUserProfileArnParam', SHARED_SSM.userProfileArn, userProfileTable.tableArn],
      ['SharedUserProfileNameParam', SHARED_SSM.userProfileName, userProfileTable.tableName],
      ['SharedChannelContextArnParam', SHARED_SSM.channelContextArn, channelContextTable.tableArn],
      ['SharedChannelContextNameParam', SHARED_SSM.channelContextName, channelContextTable.tableName],
      ['SharedTurnStateArnParam', SHARED_SSM.turnStateArn, turnStateTable.tableArn],
      ['SharedTurnStateNameParam', SHARED_SSM.turnStateName, turnStateTable.tableName],
      ['SharedAbuseControlsArnParam', SHARED_SSM.abuseControlsArn, abuseControlsTable.tableArn],
      ['SharedAbuseControlsNameParam', SHARED_SSM.abuseControlsName, abuseControlsTable.tableName],
      ['SharedTokensArnParam', SHARED_SSM.tokensArn, tokensTable.tableArn],
      ['SharedTokensNameParam', SHARED_SSM.tokensName, tokensTable.tableName],
      // NOTE: the cognito pool id is published by the Identity stack (not here) to
      // avoid a deploy-order cycle with the router-export removal — see
      // identity-stack.ts.
    ];
    for (const [paramId, parameterName, stringValue] of sharedParams) {
      new ssm.StringParameter(this, paramId, { parameterName, stringValue });
    }

    // THE CONTACT COPIES' KEY (C5): the user-profile table's customer managed key for the claims a
    // `claims`-directory issuer's people signed in with. Only the exchange encrypts and only the
    // directory's contact lookup decrypts (lib/constructs/contact-copy.ts).
    // One import of the exchange's role, shared by every grant this stack places on it, each in one managed policy of this stack's
    // (`importedRoleGrantedByManagedPolicy`): the role is Identity's, and its inline policies are near IAM's cap.
    let importedExchange: iam.IRole | undefined;
    const exchangeRole = (arn: string) => (importedExchange ??= importedRoleGrantedByManagedPolicy(this, 'ImportedCredentialExchangeRole', arn));
    if (contactCopies) {
      const contactKey = new kms.Key(this, 'ContactCopyKey', {
        description: 'Encrypts the contact claims kept for issuers with no directory of their own',
        enableKeyRotation: true,
        removalPolicy: dataRemovalPolicy,
      });
      new ssm.StringParameter(this, 'SharedContactCopyKeyArnParam', { parameterName: SHARED_SSM.contactCopyKeyArn, stringValue: contactKey.keyArn });
      if (props.credentialExchangeRoleArn) {
        grantContactCopyWrite(exchangeRole(props.credentialExchangeRoleArn), userProfileTable.tableArn, contactKey.keyArn);
      }
    }

    // ============================================================
    // The attachments bucket and the presigned-URL API
    // ============================================================

    this.attachmentsBucket = new s3.Bucket(this, 'AttachmentsBucket', {
      // Bucket name auto-generated by CDK to avoid conflicts
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true, // deny non-TLS access (aws:SecureTransport)
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN, // Keep bucket on stack deletion
      autoDeleteObjects: false, // Don't auto-delete objects
      lifecycleRules: [
        {
          id: 'DeleteOldVersions',
          noncurrentVersionExpiration: cdk.Duration.days(30),
        },
        // NINETY DAYS FOR WHAT A CONVERSATION PRODUCES: a member's upload, an assistant's delivered document and a
        // generated image, one rule per family (tenet D15).
        { id: 'DeleteOldAttachments', prefix: 'attachments/', expiration: cdk.Duration.days(90) },
        { id: 'DeleteOldGeneratedDocs', prefix: 'generated-docs/', expiration: cdk.Duration.days(90) },
        { id: 'DeleteOldGeneratedImages', prefix: 'battle-images/', expiration: cdk.Duration.days(90) },
        // A CONVERSATION'S DASHBOARD (DESIGN-CONVERSATION-DASHBOARDS section 3): thirty days after its last write, as an ops
        // conversation expires thirty days after its last message, and a superseded version after one.
        { id: 'DeleteOldDashboards', prefix: DASHBOARDS_FAMILY, expiration: cdk.Duration.days(30), noncurrentVersionExpiration: cdk.Duration.days(1) },
        // THE `meetings` CAPABILITY'S ATTACH POINT: its family's expiry, where it is declared. A meeting's transcript is its
        // transcript conversation (DESIGN-ASSISTANT-MEETINGS C.9.1), so it has no family here.
        // A MEETING'S AUDIO AND VIDEO RECORDING (SPEC-ASSISTANT-MEETINGS FR70) LIVES AS LONG AS ITS CONVERSATION: the
        // conversation expires the platform's longest after its last message. The capture chunks beneath it are deleted once
        // their recording is written (`meeting-recording-events.ts`), and this expiry removes any a delete missed.
        ...(props.meetings ? [
          { id: 'DeleteOldRecordings', prefix: RECORDINGS_FAMILY, expiration: cdk.Duration.days(MAX_CONVERSATION_TTL_DAYS) },
        ] : []),
      ],
      cors: [
        {
          allowedMethods: [
            s3.HttpMethods.GET,
            s3.HttpMethods.PUT,
            s3.HttpMethods.POST,
          ],
          allowedOrigins: [scope.node.tryGetContext('appUrl') || 'http://localhost:5173'],
          allowedHeaders: ['*'],
          maxAge: 3000,
        },
      ],
    });

    // WHAT THE PLATFORM SERVES FROM IS KEPT APART FROM WHAT CONVERSATIONS PRODUCE. Neither bucket carries an expiry:
    // a profile version's persona and pack are read on every turn for as long as it is active or can be rolled back
    // to, and the company corpus is read until its owner replaces it. Versioned, so a replaced object is recoverable
    // for 30 days. No CORS: no browser reads either one directly.
    const servedFrom = (id: string, rules: s3.LifecycleRule[] = []): s3.Bucket => new s3.Bucket(this, id, {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      versioned: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,
      lifecycleRules: [{ id: 'DeleteOldVersions', noncurrentVersionExpiration: cdk.Duration.days(30) }, ...rules],
    });
    this.companyBucket = servedFrom('CompanyBucket');
    // A GOLDEN-SET UPLOAD BELONGS TO THE ASSISTANT IT EVALUATES. Its entries, before they are de-identified, are handed
    // over under `golden-uploads/` and removed once read; this rule removes any the import did not, and their versions,
    // within a day (ADR-065 decision 7). The one expiring family in this bucket, and it names its prefix (tenet D15).
    this.profileBucket = servedFrom('ProfileBucket', [{
      id: 'ExpireGoldenUploads',
      prefix: 'golden-uploads/',
      expiration: cdk.Duration.days(1),
      noncurrentVersionExpiration: cdk.Duration.days(1),
    }]);
    new cdk.CfnOutput(this, 'CompanyBucketName', { value: this.companyBucket.bucketName, description: 'S3 bucket for the company corpus and the platform self-knowledge' });
    new cdk.CfnOutput(this, 'ProfileBucketName', { value: this.profileBucket.bucketName, description: 'S3 bucket for assistant profile bodies, intent packs and templates' });

    // Published for offboarding (Identity), which deploys before this stack and resolves it at runtime,
    // and for the admin credential exchange's attachment reads. Every stack that deploys after this one takes the bucket by reference.
    new ssm.StringParameter(this, 'AttachmentsBucketArnParam', {
      parameterName: SHARED_SSM.attachmentsBucketArn,
      stringValue: this.attachmentsBucket.bucketArn,
      description: 'Attachments bucket ARN — resolved by the credential exchange for the S3 attachment-read session policy',
    });

    // Lambda function to generate presigned URLs.
    //
    // BUNDLED rather than shipped as a raw asset, so it asks the one resolver who called it
    // (`lib/auth.ts` `callerPersonId`) instead of reading the token's claims itself. The AWS SDK stays
    // external, so the runtime's SDK serves it exactly as it served the raw asset.
    this.presignedUrlFunction = new lambdaNodeJs.NodejsFunction(this, 'PresignedUrlFunction', {
      runtime: lambda.Runtime.NODEJS_20_X,
      entry: 'lambda/presigned-url/index.js',
      handler: 'handler',
      bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
      timeout: cdk.Duration.seconds(10),
      environment: {
        BUCKET_NAME: this.attachmentsBucket.bucketName,
        // FIVE MINUTES: a signed URL cannot be revoked, so a person removed from the conversation keeps
        // what was already signed for them until it expires, and no longer.
        EXPIRATION_SECONDS: '300',
        ALLOWED_ORIGIN: this.node.tryGetContext('appUrl') || 'http://localhost:5173',
        // The conversation type the creator recorded, which says whether attachments are on (`lib/type-capability.ts`).
        CHANNEL_CONTEXT_TABLE: channelContextTable.tableName,
      },
    });
    this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:GetItem'],
      resources: [channelContextTable.tableArn],
    }));

    // THE PRESIGNER SIGNS ONLY THE KEY FAMILIES IT SERVES: a person's upload under `attachments/`, and a
    // download from `attachments/`, `generated-docs/`, `battle-images/` or a meeting's recording (`recordings/`). A URL carries the signer's
    // permissions, so the role holds these and nothing else in the bucket.
    this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject'],
      resources: [this.attachmentsBucket.arnForObjects('attachments/*')],
    }));
    this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: ['attachments/*', 'generated-docs/*', 'battle-images/*'].map((p) => this.attachmentsBucket.arnForObjects(p)),
    }));
    // A meeting's recording is signed only where the `meetings` capability is declared. Its transcript is a conversation, never a file.
    if (props.meetings) {
      this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
        sid: 'MeetingFilesSignedForMembers',
        actions: ['s3:GetObject'],
        resources: [this.attachmentsBucket.arnForObjects(`${RECORDINGS_FAMILY}*/media/composited-video/*.mp4`)],
      }));
    }
    // ITS OWN CHECK BEFORE IT SIGNS (`lib/conversation-access.ts`): the caller's membership, looked up
    // bearing the service admin by its exact ARN, never the caller (tenet D1), and the conversation's
    // classification tag. Reads only.
    this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['chime:DescribeChannelMembership'],
      resources: [`${props.appInstanceArn}/channel/*`, serviceAdminArnOf(props.appInstanceArn)],
    }));
    this.presignedUrlFunction.addEnvironment('SERVICE_ADMIN_ARN', serviceAdminArnOf(props.appInstanceArn));
    this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['chime:ListTagsForResource'],
      resources: [`${props.appInstanceArn}/channel/*`],
    }));
    // A MEETING WHOSE RECORD NAMES NO HOST is hosted by the parent conversation's moderators (`meeting-host.ts` `hostedMeetingLive`): whether
    // the caller moderates it, asked bearing the service admin. Reads only, where the `meetings` capability is declared.
    if (props.meetings) {
      this.presignedUrlFunction.addToRolePolicy(new iam.PolicyStatement({
        sid: 'MeetingHostModeratorRead',
        actions: ['chime:DescribeChannelModerator'],
        resources: [`${props.appInstanceArn}/channel/*`, serviceAdminArnOf(props.appInstanceArn)],
      }));
    }
    // Who called is the edge authorizer's context, read through the registry (callerPersonId).
    grantIssuerRegistry(this.presignedUrlFunction);
    // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
    grantLiveClearance(this.presignedUrlFunction, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
    this.presignedUrlFunction.addEnvironment('APP_INSTANCE_ARN', props.appInstanceArn);
    this.routes.push({
      api: 'person', method: 'POST', path: '/presigned-url', handler: this.presignedUrlFunction, capability: 'core',
      throttle: { rate: 25, burst: 50 },
    });

    // THE `dashboard-pages` CAPABILITY'S ATTACH POINT (DESIGN-CONVERSATION-DASHBOARDS section 4): where it is declared, CloudFront
    // may read a conversation's dashboard page, and only pages, for any distribution of this account. The bucket's stack
    // deploys before the capability's, so the condition cannot name the one distribution.
    if (props.dashboardPages) this.attachmentsBucket.addToResourcePolicy(dashboardPagesReadStatement(this.attachmentsBucket, this.account));
    // THE `meetings` CAPABILITY'S ATTACH POINT (SPEC-ASSISTANT-MEETINGS FR70): where it is declared, the Amazon Chime SDK media
    // pipelines service may write a meeting's capture and its recording under `recordings/`, and nothing else in the bucket.
    if (props.meetings) {
      for (const st of meetingRecordingsSinkStatements(this.attachmentsBucket, this.account, this.partition)) this.attachmentsBucket.addToResourcePolicy(st);
    }
    // THE BUCKET'S OBJECT EVENTS GO TO THE ACCOUNT'S DEFAULT BUS where the `meetings` capability is declared, so a
    // recording's written file is an event its finish is driven by (`meeting-recording-events.ts`) rather than something
    // polled for. A native property of the bucket: no notification custom resource. A deployment without meetings sends none.
    if (props.meetings) {
      (this.attachmentsBucket.node.defaultChild as s3.CfnBucket).addPropertyOverride('NotificationConfiguration.EventBridgeConfiguration.EventBridgeEnabled', true);
    }

    new cdk.CfnOutput(this, 'AttachmentsBucketName', {
      value: this.attachmentsBucket.bucketName,
      description: 'S3 bucket for file attachments',
      exportName: `${this.stackName}-BucketName`,
    });
    // THE ONE ORIGIN THE CHAT APP LOADS IMAGES FROM: this bucket's, as the presigner's URLs name it (virtual-hosted, regional).
    // `gen-frontend-env.mjs` writes it as `VITE_ATTACHMENT_IMAGE_ORIGINS`, and the chat build puts it in the
    // Content-Security-Policy's `img-src` in place of any wildcard host (`frontend/packages/chat/src/security/imageOrigins.ts`).
    // The Widget stack names the same origin in its own policy (`attachmentImageOrigin`, `lib/stacks/widget-stack.ts`).
    this.attachmentImageOrigin = `https://${this.attachmentsBucket.bucketName}.s3.${this.region}.${this.urlSuffix}`;
    new cdk.CfnOutput(this, 'AttachmentImageOrigins', {
      value: this.attachmentImageOrigin,
      description: 'The attachments bucket origin the chat app loads presigned images from',
    });

    // OFFBOARDING ERASES A PERSON'S RECORDS HERE (ADR-058, lib/offboarding.ts). The profile row by key; the
    // task partition by a query on its key; the stop records and the budget rows have no index by person,
    // so a scan of those two small, short-lived tables finds them. Delete and read only, nothing that writes;
    // the profile and budget rows are also read by key, for an export of the person (below).
    // And a person's uploads, `attachments/<classification>/<conversation>/<personId>/`, every version, since the bucket is
    // versioned and a delete marker alone would keep the bytes: the listing is held to the `attachments/`
    // prefix and the deletes to its objects, with no read of an object.
    if (props.offboardingRoleArn) {
      // Every erase below in one managed policy of this stack's (`importedRoleGrantedByManagedPolicy`): offboarding's role gains an
      // erase from each stack that holds a person's records, and these took its inline policies past IAM's cap (2026-12-05).
      const offboarding = importedRoleGrantedByManagedPolicy(this, 'ImportedOffboardingRole', props.offboardingRoleArn);
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['s3:ListBucket', 's3:ListBucketVersions'],
        resources: [this.attachmentsBucket.bucketArn],
        conditions: { StringLike: { 's3:prefix': ['attachments/*'] } },
      }));
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
        resources: [this.attachmentsBucket.arnForObjects('attachments/*')],
      }));
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:DeleteItem'],
        resources: [userProfileTable.tableArn, userTasksTable.tableArn, turnStateTable.tableArn, abuseControlsTable.tableArn],
      }));
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Query'],
        // The person's partition, and the rows they own in an assistant's (`ownerPersonId-index`).
        resources: [userTasksTable.tableArn, `${userTasksTable.tableArn}/index/ownerPersonId-index`],
      }));
      // THE TASK RECORDS NAMING THE PERSON: found by a scan (a task is keyed by its id and conversation) and
      // deleted by key. Read and delete only.
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Scan', 'dynamodb:DeleteItem'],
        resources: [agentTasksTable.tableArn],
      }));
      // THE PERSON'S PLACE IN A CONVERSATION'S CONTEXT ROW: found by a scan, read again by key when a host
      // changed it meanwhile, and rewritten in the member identity lookup and the onboarding intake only.
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Scan', 'dynamodb:GetItem'],
        resources: [channelContextTable.tableArn],
      }));
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [channelContextTable.tableArn],
        conditions: { 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'memberIdentities', 'onboardingIntake'] } },
      }));
      // THE PERSON'S SLACK ACCOUNT ID IN THE SURFACE INDEX: a private thread's index row deleted, and a Slack watch's `user` removed
      // with the watch marked ended, by those attributes alone (deployed proof: `scripts/deny-test-person-vend.mjs`, section 5).
      // `dynamodb:Attributes` cannot tell a REMOVE from a SET, so this grant could also write a `user` or clear `ended`; the surface
      // sender therefore holds a direct channel's watch to the channel's own user as Slack answers it, and a stored `user` alone
      // re-points nothing.
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:DeleteItem'],
        resources: [channelContextTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['surface-dm#*'] } },
      }));
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:UpdateItem'],
        resources: [channelContextTable.tableArn],
        conditions: {
          'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${SLACK_WATCH_FAMILY}*`] },
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'user', 'ended'] },
        },
      }));
      // AN EXPORT READS WHAT AN ERASURE REMOVES (B13, `lib/person-export.ts`): the profile row, the contact
      // copies and the preferences by key, and the budget rows by key. Reads only, on the same two tables.
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:GetItem'],
        resources: [userProfileTable.tableArn, abuseControlsTable.tableArn],
      }));
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({
        actions: ['dynamodb:Scan'],
        resources: [turnStateTable.tableArn, abuseControlsTable.tableArn],
      }));
      // A person's own tokens (`reply#`, `unsubscribe#`, `claim#`, and `invitation#`, the ones they issued or
      // are named by): found by a scan, as the stop records are, and deleted by key, those kinds only
      // (`PERSON_TOKEN_KINDS`, lib/offboarding.ts). A deleted invitation is unredeemable.
      offboarding.addToPrincipalPolicy(new iam.PolicyStatement({ actions: ['dynamodb:Scan'], resources: [tokensTable.tableArn] }));
      grantTokenKinds(tokensTable, offboarding, ['reply', 'unsubscribe', 'claim', 'invitation'], ['dynamodb:DeleteItem']);
      // PATH B'S REGISTRATION RECORD, found by following the visitor's conversation the person's `visit` record names,
      // or a conversation's `upgradedFrom` tag where a claim made before the record opened it (P-12): deleted by its key,
      // and no other kind in `Tokens`.
      if (issuersOf(this).guest() && claimTargetOf(GUEST_VISITOR_TYPE)) {
        grantTokenKinds(tokensTable, offboarding, ['registration'], ['dynamodb:DeleteItem']);
      }
    }

    // ============================================================
    // The conversation routes (on PersonApi)
    // ============================================================

    const appUrl = this.node.tryGetContext('appUrl') || 'http://localhost:5173';

    // EVERY ROUTE BELOW IS A PERSON ROUTE, behind the edge authorizer on `PersonApi`, so no anonymous
    // caller can create channels, impersonate a userArn (taken from the request body), or burn Bedrock
    // spend via the welcome generator.

    // ── GET /tasks/mine — the open work items this user owns, across every conversation ──────────
    //
    // It lives HERE, on the existing conversation API, because this stack owns `userTasksTable`. A
    // separate API would mean a second authorizer, a second CORS surface and a cross-stack grant for
    // one read of a table three meters away.
    //
    // The grant is READ ONLY and scoped to that one table. This endpoint never writes: an item is
    // handed over by the assistant that owns the work, and closed by the turn that finishes it, so a
    // client that could write here could fabricate or clear someone's obligations.
    const userTasksApiFn = new lambdaNodeJs.NodejsFunction(this, 'UserTasksApiFunction', {
      entry: './lambda/src/user-tasks-api.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        USER_TASKS_TABLE: userTasksTable.tableName,
        // The conversation type the creator recorded, which says whether tasks are on (`lib/type-capability.ts`).
        CHANNEL_CONTEXT_TABLE: channelContextTable.tableName,
        ALLOWED_ORIGIN: appUrl,
        SSM_ROOT,
        // POST /tasks composes the caller's AppInstanceUser ARN from their person id (callerPersonId) and
        // proves membership as that bearer, so it needs the instance it is composing against.
        APP_INSTANCE_ARN: props.appInstanceArn,
        // Where a classification's intent-pack body lives when its parameter holds a pointer.
        PROFILE_BODY_BUCKET: this.profileBucket.bucketName,
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    userTasksTable.grantReadData(userTasksApiFn);
    userTasksApiFn.addToRolePolicy(new iam.PolicyStatement({ actions: ['dynamodb:GetItem'], resources: [channelContextTable.tableArn] }));
    // Who called is the edge authorizer's context, read through the registry (callerPersonId).
    grantIssuerRegistry(userTasksApiFn);
    // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
    grantLiveClearance(userTasksApiFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });

    // ── WHAT THE WRITE HALF NEEDS, AND NOTHING MORE ─────────────────────────────────────────────
    //
    // `DescribeChannelMembership` and `ListTagsForResource` are the shared check (`lib/conversation-access.ts`):
    // membership and clearance against the `classification` tag. `DescribeChannel` reads the expiration. Every
    // read bears the service admin by its exact ARN, never the caller, so this role bears no person (tenet D1).
    // `ListTagsForResource` also reads the authoritative `archived` tag; the Metadata mirror of
    // it is explicitly non-authoritative and a live refusal may not rest on an archived copy.
    //
    // NO DIRECT TASK-TABLE WRITE. The row is written by the task service, which is the second
    // enforcement layer task access carries (tenet D3). Granting this function the table would make
    // that boundary a suggestion.
    userTasksApiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['chime:DescribeChannel', 'chime:DescribeChannelMembership', 'chime:ListTagsForResource'],
      resources: [`${props.appInstanceArn}/channel/*`, serviceAdminArnOf(props.appInstanceArn)],
    }));
    // THE LIST'S MEMBERSHIP IS ONE READ (`listReach`): `/tasks/mine` lists the caller's own memberships, bearing the
    // service admin, rather than one membership lookup per conversation that holds their work. The user read is the
    // caller the edge verified, so the read returns only the caller's memberships.
    userTasksApiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['chime:ListChannelMembershipsForAppInstanceUser'],
      resources: [props.appInstanceArn, serviceAdminArnOf(props.appInstanceArn)],
    }));
    userTasksApiFn.addEnvironment('SERVICE_ADMIN_ARN', serviceAdminArnOf(props.appInstanceArn));

    // ── THE PER-CLASSIFICATION TASK SERVICE, READ BY NAME AT RUNTIME ────────────────────────────
    //
    // NOT `valueForStringParameter`. The classification stacks publish these keys and they deploy
    // AFTER this one, so resolving at synth would fail a first install outright - the cost
    // `agent-classification-common.ts` already records on a different key. Reaching back from the
    // classification stack to add the ARN as an env var is not available either: this function's
    // construct lives in this tree and that stack already depends on this one, so the reference
    // would be a dependency cycle. The handler reads the parameter by name and refuses when absent.
    userTasksApiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/task-service-arn`],
    }));

    // INVOKE BY PATTERN, for the same cycle reason: the service ARNs do not exist at this stack's
    // synth, so they cannot be named. Scoped to this account and region, to this instance's prefix and the construct id the
    // classification stacks give their service, and to this instance's conversational classifications
    // by their tags (`ownInstanceFunctions`), so another instance's services in the account are out of
    // reach. A write targets ONE service - the conversation's - so the breadth of the grant is not the
    // breadth of any single call. The unqualified function alone: the service's `router` and `operator` aliases are denied on
    // the pattern, so a person route never asks for a run's state or an operator's cancel (`task-service-callers.ts`).
    for (const st of invokeByPattern('InvokeATaskService', `arn:aws:lambda:${this.region}:${this.account}:function:${STACK_PREFIX}*TaskService*`, ownInstanceFunctions(EVERY_CLASSIFICATION), TASK_SERVICE_ALIASES)) {
      userTasksApiFn.addToRolePolicy(st);
    }
    // WHAT A STEP NEEDS FROM THE PERSON is declared by each classification's intent pack, so the item
    // list reads every pack, keyed by the assistant that publishes it. Read-only, and only these two
    // parameter names under each classification.
    userTasksApiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['ssm:GetParameter'],
      resources: [
        `arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/bot-arn`,
        `arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/assistant-intent-pack`,
      ],
    }));
    // And the pack bodies those parameters point at. Read-only, on the pack key family and nothing else
    // in the profile bucket; every classification's, for the same reason the parameter read is.
    userTasksApiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [this.profileBucket.arnForObjects(`${CLASSIFICATION_PACK_PREFIX}/*`)],
    }));

    // What is waiting in a conversation, for the client to RENDER rather than reconstruct (ADR-033).
    // Ordering is not a reliable encoding of set membership - a client that reloaded with partial
    // history, joined late, or scrolled a short window all get it wrong - so the record is read
    // directly.
    const turnStateApiFn = new lambdaNodeJs.NodejsFunction(this, 'TurnStateApiFunction', {
      entry: './lambda/src/turn-state-api.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        // THE SAME WIRING THE WRITERS TAKE, from the same context key. This hand-rolled its own
        // environment and set only the table, so `turnQueueEnabled()` was false INSIDE THIS
        // FUNCTION and `readTurnState` returned `{ busy: false, queued: [] }` before it ever looked
        // at the record. The queue worked: turns claimed, messages queued, the notice was posted.
        // Every client that asked what was waiting was told nothing was, so the composer and the
        // transcript rendered an idle conversation over a full queue - the one thing this endpoint
        // exists to prevent. A flag read by the writers and not by the reader is not a feature
        // switch, it is a way for half a feature to ship dark.
        ...turnQueueWiring(this, turnStateTable.tableArn, turnStateTable.tableName).env,
        APP_INSTANCE_ARN: props.appInstanceArn,
        ALLOWED_ORIGIN: appUrl,
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    // READ ONLY. This answers a question; it must never be able to change what is waiting, or a
    // client could clear somebody else's queue.
    turnStateTable.grantReadData(turnStateApiFn);
    // Who called is the edge authorizer's context, read through the registry (callerPersonId).
    grantIssuerRegistry(turnStateApiFn);
    // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
    grantLiveClearance(turnStateApiFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
    // Membership is read bearing the service admin by its exact ARN, and a queued message bearing the assistant the
    // queue waits on, never the caller (tenet D1); the caller sees a targeted message only as its sender or a target
    // (`callerSees`). Two legs of each action (tenet D12): the conversation must carry a classification, and the
    // bearer leg names the identity read as.
    turnStateApiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadInAClassifiedConversation',
      actions: ['chime:DescribeChannelMembership', 'chime:GetChannelMessage'],
      resources: [`${props.appInstanceArn}/channel/*`],
      conditions: anyClassificationTagged(),
    }));
    turnStateApiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'MembershipAsTheServiceAdmin',
      actions: ['chime:DescribeChannelMembership'],
      resources: [serviceAdminArnOf(props.appInstanceArn)],
    }));
    turnStateApiFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'AQueuedMessageAsItsResponder',
      actions: ['chime:GetChannelMessage'],
      resources: [`${props.appInstanceArn}/bot/*`],
    }));
    turnStateApiFn.addEnvironment('SERVICE_ADMIN_ARN', serviceAdminArnOf(props.appInstanceArn));
    // The conversation's `classification` tag, which the caller's clearance must reach (`lib/conversation-access.ts`).
    turnStateApiFn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['chime:ListTagsForResource'],
      resources: [`${props.appInstanceArn}/channel/*`],
    }));

    // POST /tasks - a person opens a work item in a conversation they are a member of. Authorized at the
    // edge like every other conversation write; the handler then proves MEMBERSHIP with the Amazon Chime
    // SDK as the CALLER, so a token alone is not enough to put work in a room.
    // GET /turn-state?channelArn=...&responderId=... - what is waiting, for this caller. The handler checks
    // MEMBERSHIP with the Amazon Chime SDK as the caller, so a token alone is not enough to ask about a room.
    this.routes.push(
      { api: 'person', method: 'POST', path: '/tasks', handler: userTasksApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      { api: 'person', method: 'GET', path: '/tasks/mine', handler: userTasksApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      // A PERSON TAKES A CHOICE ON THEIR TASK'S CARD (ADR-063 decision 2): no new grant; the task service authorizes it.
      { api: 'person', method: 'POST', path: '/tasks/advance', handler: userTasksApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      // THE VERSIONS OF THE DOCUMENT A TASK APPROVES, read and attached by its approver.
      { api: 'person', method: 'POST', path: '/tasks/documents', handler: userTasksApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      { api: 'person', method: 'POST', path: '/tasks/documents/add', handler: userTasksApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      { api: 'person', method: 'POST', path: '/tasks/documents/revise', handler: userTasksApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      { api: 'person', method: 'GET', path: '/turn-state', handler: turnStateApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
    );
    // A CARD PRESSED ON A CLIENT SURFACE, only where a surface connector is declared: IAM-authorized, so only a session of a
    // classification's card-press role reaches it, and only with the person and the conversation its tags name in the path.
    const surfacePress = connectorsOf(this).entries.some((c) => (TOKEN_LINK_VENDORS as readonly string[]).includes(c.vendor));
    if (surfacePress) {
      userTasksApiFn.addEnvironment('RES_PREFIX', RES_PREFIX);
      this.routes.push({ api: 'person', method: 'POST', path: SURFACE_PRESS_PATH, handler: userTasksApiFn, capability: 'core', auth: 'iam', throttle: CONVERSATION_THROTTLE });
    }

    // GET /classifications - the deployment's classifications as its clients render them, read from the runtime
    // registry, so the chat app and the admin console render a classification added later with no frontend build.
    // Its only grant is the registry read every function holds (`ProfileRegistryReaders`); the answer holds no secret.
    const classificationsApiFn = new lambdaNodeJs.NodejsFunction(this, 'ClassificationsApiFunction', {
      entry: './lambda/src/classifications-api.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: { ALLOWED_ORIGIN: [...new Set([appUrl, adminOrigin(this)])].join(',') },
      bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
    });
    this.routes.push({
      api: 'person', method: 'GET', path: '/classifications', handler: classificationsApiFn, capability: 'core', throttle: CONVERSATION_THROTTLE,
    });

    const channelFlowArnParamArn = `arn:aws:ssm:${this.region}:${this.account}:parameter${CHANNEL_FLOW_ARN_SSM_KEY}`;

    // THE ONE IDENTITY EVERY CONVERSATION IS CREATED AS (step 33). No bot-bearing create, tag or
    // membership change: a deployment with no service admin refuses creation rather than creating as an
    // assistant (`NoServiceAdminError` in `lib/channel-creation.ts`).
    const conversationServiceAdminArn = `${props.appInstanceArn}/user/${RES_PREFIX}-admin`;

    // ── EACH CLASSIFICATION'S CONVERSATION CREATOR IS ITS OWN STACK'S ──────
    //
    // A conversation is created by its classification's own creator (`ConversationCreator`,
    // `lib/constructs/conversation-creator.ts`), built by `Assistants-<classification>`. Every caller here
    // finds it by the key that stack publishes and is granted the invoke by the creators' name pattern, this
    // instance's `Instance` tag and the tag the caller is bounded to (`conversationCreatorInvoke`), so
    // declaring a classification changes nothing in this stack.
    //
    // THE CONTEXT CLASSIFICATION: the one the trusted-issuer registry's `contextClassification` names
    // (lib/config/issuers.ts), at which a host's context conversations are created, by the host's
    // membership function below, whose role holds these reads.
    const contextClassification = issuersOf(this).contextClassification();
    /** Reads and refreshes, bearing the service admin, of a channel of the context classification only. */
    const contextChannelReads = (sid: string, actions: string[]): iam.PolicyStatement[] => (contextClassification ? [
      new iam.PolicyStatement({
        sid: `${sid}OwnClassificationChannel`,
        actions,
        resources: [`${props.appInstanceArn}/channel/*`],
        conditions: { StringEquals: { 'aws:ResourceTag/classification': contextClassification } },
      }),
      new iam.PolicyStatement({ sid: `${sid}AsTheServiceAdmin`, actions, resources: [conversationServiceAdminArn] }),
    ] : []);
    this.tokensTable = tokensTable;

    // ── A HOST ASSERTION'S `jti` (A9) ────────────────────────────────────────────────────────────
    //
    // The edge authorizer records it (`PutItem`, granted in PersonApi on the construct that owns the
    // function); the credential exchange consumes it, here: `UpdateItem` to set `consumedAt` and `GetItem` to
    // say why a consume was refused, on `assertion-jti#*` alone and never a `PutItem`, so the exchange
    // cannot write a record the edge did not.
    if (issuersOf(this).hostAssertions().length && props.credentialExchangeRoleArn) {
      grantTokenKinds(tokensTable, exchangeRole(props.credentialExchangeRoleArn), ['assertion-jti'], ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    }

    // ── THE GUEST'S GRANTS, WITH THE RESOURCES (A7, A8) ──────────────────────────────────────────
    //
    // Guest start and refresh run on the credential exchange (Identity), which deploys before this stack, so
    // it reads these by name at runtime and is granted on them here, by reference: its two token kinds,
    // the per-address rows of the abuse-controls table (`guest-ip#`, the salted hash of an address and the
    // window it counts) and the guest classification's creator, which opens a visitor's conversation.
    const guestEntry = issuersOf(this).guest();
    if (guestEntry && props.credentialExchangeRoleArn) {
      const exchange = exchangeRole(props.credentialExchangeRoleArn);
      grantTokenKinds(tokensTable, exchange, ['guest-refresh', 'guest-family', 'guest-bind'], ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
      exchange.addToPrincipalPolicy(new iam.PolicyStatement({
        sid: 'GuestAddressLimit',
        actions: ['dynamodb:UpdateItem'],
        resources: [abuseControlsTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['guest-ip#*'] } },
      }));
      // THE GUEST CLASSIFICATION'S CREATOR, which opens a visitor's conversation: found by its key and invoked by
      // the creators' name pattern, bounded to that one classification's function.
      const guestClassification = (guestEntry.clearance as { fixed: string[] }).fixed[0];
      for (const st of conversationCreatorInvoke(this, 'GuestConversationCreate', { StringEquals: { 'aws:ResourceTag/classification': guestClassification } }, guestClassification)) {
        exchange.addToPrincipalPolicy(st);
      }

      // PATH A'S CONTINUATION (P-11, DESIGN-PROCESSES section 14.2): a bind records the visit on the new person's record before
      // the visitor classification's creator names `visit-became-person` (the invoke above). The record's visit and its time,
      // and nothing else on the profile.
      if (upgradePathsOf(GUEST_VISITOR_TYPE).includes('bind')) exchange.addToPrincipalPolicy(recordsTheVisitOnly(userProfileTable.tableArn, 'BindRecordsTheVisit'));
    }

    // ── PATH B: REGISTRATION AND CLAIM (P-12, B6), WHEN A GUEST ISSUER IS DECLARED ─────────────────
    //
    // One function, the writer of the `registration` and `claim` kinds and of no other (A8), and the one
    // caller granted the claim target's creator. `POST /guest/register` takes a guest token (`GUEST_ROUTES`)
    // and `POST /upgrade/claim` a signed-in person's, never answered from the authorizer cache.
    const claimTarget = claimTargetOf(GUEST_VISITOR_TYPE);
    if (guestEntry && claimTarget) {
      const guestClassification = (guestEntry.clearance as { fixed: string[] }).fixed[0];
      // ON THE RAISER PATH (DESIGN-EVENT-TARGETS 13.2): it raises the registration notice where registrations wait for an
      // administrator, and the admin notice bus admits a put only from a role on that path.
      const upgradeRole = alertRaiserRole(this, 'GuestUpgradeRole', { description: 'The registration writer (guest-upgrade)' });
      const alerts = alertEmitterWiring(this);
      const upgradeFn = new lambdaNodeJs.NodejsFunction(this, 'GuestUpgradeFunction', {
        role: upgradeRole,
        entry: './lambda/src/guest-upgrade.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        // A claim names `visit-became-person`, whose run and hand-off finish before it answers, inside the HTTP API's
        // 30-second integration limit.
        timeout: cdk.Duration.seconds(28),
        memorySize: 256,
        bundling: { minify: false, forceDockerBundling: false },
        environment: {
          APP_INSTANCE_ARN: props.appInstanceArn,
          TOKENS_TABLE: tokensTable.tableName,
          // The visitor classification's creator names the visit's events and retires the visit; it is found by its
          // classification's key at call time.
          CONVERSATION_CREATOR_PARAM_ROOT,
          GUEST_CLASSIFICATION: guestClassification,
          // Where the claim email's sign-in link lands, and whether a registration waits for an operator.
          APP_URL: appUrl,
          REGISTRATION_APPROVAL: registrationApproval,
          // The one country a registered number may be in (`guest.registration.phoneCountry`).
          ...(registrationPhoneCountry ? { REGISTRATION_PHONE_COUNTRY: registrationPhoneCountry } : {}),
          ...(registrationApproval === 'admin' ? alerts.env : {}),
        },
      });
      grantTokenKinds(tokensTable, upgradeFn.role!, ['registration', 'claim'], ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem']);
      for (const st of conversationCreatorInvoke(this, 'NameAndRetireTheVisit', { StringEquals: { 'aws:ResourceTag/classification': guestClassification } }, guestClassification)) {
        upgradeFn.addToRolePolicy(st);
      }
      // A NEW PERSON'S VISIT (DESIGN-PROCESSES section 14.2): the record's visit, written before `visit-became-person` is named, and
      // what they registered as their profile's facts, where it holds none. Those attributes and their time, and nothing else.
      upgradeFn.addEnvironment('USER_PROFILE_TABLE', userProfileTable.tableName);
      upgradeFn.addToRolePolicy(recordsTheVisitOnly(userProfileTable.tableArn, 'ClaimRecordsTheVisit'));
      upgradeFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'ClaimWritesTheRegisteredFacts',
        actions: ['dynamodb:UpdateItem'],
        resources: [userProfileTable.tableArn],
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'facts', 'updatedAt'] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] },
          // A request that carries no `dynamodb:Attributes`, which `ForAllValues` alone would admit, is refused.
          Null: { 'dynamodb:Attributes': 'false' },
        },
      }));
      if (registrationApproval === 'admin') {
        // THE REGISTRATION NOTICE (13.11), raised on entering the wait: its one type, and no other notice.
        alerts.grant(upgradeRole, [REGISTRATION_NOTICE]);
        // ONLY THE WRITER RAISES IT (13.4, layer one): the bus refuses the type from any principal but this role, whatever IAM
        // grants. The bus is Identity's, which this stack deploys after.
        new events.CfnEventBusPolicy(this, 'AdminNoticeBusOnlyTheWriterRaisesARegistration', {
          eventBusName: adminNoticeBusName(),
          statementId: 'OnlyTheWriterRaisesARegistration',
          statement: {
            Sid: 'OnlyTheWriterRaisesARegistration', Effect: 'Deny', Principal: '*', Action: 'events:PutEvents',
            Resource: adminNoticeBusArn(this),
            Condition: { StringEquals: { 'events:detail-type': REGISTRATION_NOTICE }, ArnNotEquals: { 'aws:PrincipalArn': upgradeRole.roleArn } },
          },
        });
        upgradeFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'ListTheRegistrationsAwaitingApproval',
          actions: ['dynamodb:Query'],
          resources: [`${tokensTable.tableArn}/index/${REGISTRATIONS_AWAITING_APPROVAL}`],
        }));
      }
      // THE CONSENT THE WIDGET OFFERS BESIDE A NUMBER (`widgetPhoneConsent`): its version and channels, so a registration's consent
      // names words the deployment declared. None declared: a registration carries no consent.
      const consentDeclared = widgetConsentOf(this.node.tryGetContext('widgetPhoneConsent'));
      if (consentDeclared) upgradeFn.addEnvironment('REGISTRATION_CONSENT', JSON.stringify(consentDeclared));
      // THE ONE EMAIL, the account's sign-in link, as the transactional `claim` kind, sent by `Notifications`.
      nameTransactionalMail(upgradeFn, props.transactionalMail);
      // THE REGISTERED NUMBER, VERIFIED ON THE ACCOUNT (`guest.registration.phoneVerification`), where the deployment declares it:
      // either an AWS End User Messaging voice number, which this function asks to say the code (`SendVoiceMessage` from that one
      // number) after counting the number's calls today, or the declared twilio connector's sender, invoked through its `verify`
      // alias alone, which reads the number itself and rings it from the connector's verification number. Then the code's own rows
      // of the abuse-controls table (`step-up-code#`, `step-up-issued#`, and the daily count `verify-calls#` where this function
      // counts), and the verified number written to the claiming account's own pool record, on the deployment's cognito pools alone.
      const guestSettings = guestSettingsOf(guestEntry);
      const verifyingConnector = guestSettings.phoneVerificationConnector;
      const twilioVerifier = verifyingConnector
        ? connectorsOf(this).entries.find((c) => c.id === verifyingConnector && c.vendor === 'twilio' && c.telephony?.verificationNumber)
        : undefined;
      const eumFrom = guestSettings.phoneVerificationFrom;
      const verifier = !!(twilioVerifier || eumFrom);
      // THE PHONE ROUTES' OWN FUNCTION (`phone-verification.ts`): the registration writer above is reached by anonymous visitors
      // (`/guest/register`), so it holds none of what follows. This function is reached by a signed-in account alone, and its
      // account, pool and subject come from the verified token; its pool write is the only one, and it writes the number alone.
      let phoneFn: lambdaNodeJs.NodejsFunction | undefined;
      if (verifier) {
        phoneFn = new lambdaNodeJs.NodejsFunction(this, 'PhoneVerificationFunction', {
          entry: './lambda/src/phone-verification.ts',
          handler: 'handler',
          runtime: lambda.Runtime.NODEJS_20_X,
          timeout: cdk.Duration.seconds(20),
          memorySize: 256,
          bundling: { minify: false, forceDockerBundling: false },
          environment: { APP_INSTANCE_ARN: props.appInstanceArn, TOKENS_TABLE: tokensTable.tableName },
        });
        // THE CLAIMED REGISTRATION, read and its number taken off once verified: the `registration` kind alone.
        grantTokenKinds(tokensTable, phoneFn.role!, ['registration'], ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
        grantIssuerRegistry(phoneFn);
        if (twilioVerifier) {
          const verifyAlias = twilioSenderAliasArn(twilioSenderArn(this, RES_PREFIX, twilioVerifier.id), 'verify');
          phoneFn.addEnvironment('PHONE_VERIFICATION', JSON.stringify({ via: 'twilio', accountSid: twilioVerifier.telephony!.accountSid, sender: verifyAlias, ...guestSettings.phoneVerificationReach }));
          phoneFn.addToRolePolicy(new iam.PolicyStatement({ sid: 'RingsARegisteredNumberThroughTheVerifyAlias', actions: ['lambda:InvokeFunction'], resources: [verifyAlias] }));
        } else {
          const texts = guestSettings.phoneVerificationText === true;
          phoneFn.addEnvironment('PHONE_VERIFICATION', JSON.stringify({ via: 'end-user-messaging', from: eumFrom, ...(texts ? { text: true } : {}), ...guestSettings.phoneVerificationReach }));
          phoneFn.addToRolePolicy(new iam.PolicyStatement({
            sid: 'SaysTheCodeFromItsOwnVoiceNumberAlone',
            actions: texts ? ['sms-voice:SendVoiceMessage', 'sms-voice:SendTextMessage'] : ['sms-voice:SendVoiceMessage'],
            resources: [`arn:aws:sms-voice:${this.region}:${this.account}:phone-number/${eumFrom}`],
          }));
        }
        phoneFn.addEnvironment('ABUSE_CONTROLS_TABLE', abuseControlsTable.tableName);
        phoneFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'ThePhoneVerificationCodeRowsAlone',
          actions: ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem'],
          resources: [abuseControlsTable.tableArn],
          conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [
            `${STEP_UP_ROW_PREFIXES.code}*`, `${STEP_UP_ROW_PREFIXES.issued}*`, 'verify-calls#phone-verify#*',
          ] } },
        }));
        // THE CONSENT A VISITOR GAVE BESIDE THEIR NUMBER, recorded on the account once the number is verified, keyed as every consent is
        // by the twilio connector's salt: that salt alone, and the `*#notices` items of the preferences table alone. No twilio
        // connector, no salt: a consent is not recorded, and the number is still verified.
        const consentConnector = connectorsOf(this).entries.find((c) => c.vendor === 'twilio' && c.telephony);
        if (consentConnector) {
          const saltName = `${RES_PREFIX}/connector/${consentConnector.id}/ingress-salt`;
          phoneFn.addEnvironment('SMS_CONSENT', JSON.stringify({ saltSecret: saltName }));
          phoneFn.addEnvironment('NOTICE_PREFERENCES_TABLE', userProfileTable.tableName);
          phoneFn.addToRolePolicy(new iam.PolicyStatement({
            sid: 'TheTwilioConnectorsSaltAlone', actions: ['secretsmanager:GetSecretValue'],
            resources: [`arn:aws:secretsmanager:${this.region}:${this.account}:secret:${saltName}-??????`],
          }));
          phoneFn.addToRolePolicy(new iam.PolicyStatement({
            sid: 'RecordsARegisteredConsentOnTheNoticesItemAlone', actions: ['dynamodb:UpdateItem'], resources: [userProfileTable.tableArn],
            conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['*#notices'] } },
          }));
        }
        // A COGNITO ISSUER'S POOL, the deployment's own (`pool: 'self'`) resolved to its id; an issuer of any other kind has no pool.
        const pools = [...new Set(issuersOf(this).entries
          .map((e) => (directoryOf(e) === 'cognito' ? (e.pool === 'self' ? props.selfPoolId : e.pool) : undefined))
          .filter((x): x is string => !!x))];
        if (pools.length) {
          phoneFn.addToRolePolicy(new iam.PolicyStatement({
            sid: 'WritesAVerifiedNumberToTheAccountsOwnPool',
            actions: ['cognito-idp:AdminUpdateUserAttributes', 'cognito-idp:ListUsers'],
            resources: pools.map((pool) => `arn:aws:cognito-idp:${this.region}:${this.account}:userpool/${pool}`),
          }));
        }
        // THE CLAIM'S ANSWER OFFERS THE VERIFICATION, by the ways this deployment sends a code: the ways alone, never a number or a
        // sender, so the claim function holds nothing that sends one.
        upgradeFn.addEnvironment('PHONE_VERIFICATION_OFFER', JSON.stringify(eumFrom && !twilioVerifier && guestSettings.phoneVerificationText === true ? ['text', 'call'] : ['call']));
      }
      // A CLAIM LINK MAKES AN ACCOUNT for a person who has none (`claimAccount`), in another pool whose issuer declares password
      // sign-in (`signIn.password`): that pool alone, and creating a person in it alone. None declared: the route answers that it makes none.
      const accountPools = issuersOf(this).entries
        .filter((e) => e.kind === 'cognito-pool' && e.pool && e.pool !== 'self' && e.signIn?.password === true)
        .map((e) => ({ issuerId: e.id, pool: e.pool as string }));
      if (accountPools.length) {
        upgradeFn.addEnvironment('PASSWORD_ACCOUNT_POOLS', JSON.stringify(accountPools));
        upgradeFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'MakesAnAccountFromAClaimInAPasswordPoolAlone',
          // ListUsers finds a person already there by address, however they signed up, so no claim makes a second account.
          actions: ['cognito-idp:AdminCreateUser', 'cognito-idp:ListUsers'],
          resources: accountPools.map((a) => `arn:aws:cognito-idp:${this.region}:${this.account}:userpool/${a.pool}`),
        }));
      }
      this.guestUpgradeFunction = upgradeFn;
      grantLiveClearance(upgradeFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
      grantIssuerRegistry(upgradeFn);
      // THE FUNNEL'S PATH B STAGES (B12): a claim issued, and a claim redeemed.
      grantServerEventAppend(upgradeFn, 'UpgradeFunnel');
      this.routes.push(
        { api: 'person', method: 'POST', path: '/guest/register', handler: upgradeFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
        { api: 'person', method: 'POST', path: '/upgrade/claim', handler: upgradeFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
        // UNAUTHENTICATED: the claim link is the credential, for a person who has no account to sign in with yet.
        { api: 'person', method: 'POST', path: '/upgrade/claim/account', handler: upgradeFn, capability: 'core', auth: 'none', throttle: { rate: 5, burst: 10 } },
        ...(phoneFn ? [
          { api: 'person' as const, method: 'POST' as const, path: '/upgrade/phone/call', handler: phoneFn, capability: 'core' as const, throttle: CONVERSATION_THROTTLE },
          ...(eumFrom && !twilioVerifier && guestSettings.phoneVerificationText === true
            ? [{ api: 'person' as const, method: 'POST' as const, path: '/upgrade/phone/text', handler: phoneFn, capability: 'core' as const, throttle: CONVERSATION_THROTTLE }] : []),
          { api: 'person' as const, method: 'POST' as const, path: '/upgrade/phone/confirm', handler: phoneFn, capability: 'core' as const, throttle: CONVERSATION_THROTTLE },
        ] : []),
      );
    }

    // ── INVITATIONS (M-10, M-5, B8) ──────────────────────────────────────────────────────────────
    //
    // One function, the writer of the `invitation` kind and of no other (A8), and the one caller granted
    // the credential exchange's invoke, which mints each invitee. It proves the inviter's membership as
    // the inviter (`DescribeChannel` bearing them), reads the conversation's tags and its context row, adds
    // and removes the invitee as the service admin in a conversation of a member classification, asks
    // whether a member moderates, and sends the one transactional email. The exchange reads and redeems
    // the records, on `invitation#*` alone, and never writes a new one. Every deployment passes the exchange;
    // a stack built on its own (a test of another of its parts) issues no invitation.
    // A DEPLOYMENT WITH NO MEMBER CONVERSATION (a guest-only widget, whose classifications are all outside)
    // has nothing to invite anyone into, so it issues no invitation and builds no invitations function.
    const minter = props.credentialExchangeFunctionArn;
    const memberClassifications = profiles.memberClassificationValues().filter((c) => profiles.isConversational(c));
    if (minter && memberClassifications.length) {
      const invitationsFn = new lambdaNodeJs.NodejsFunction(this, 'InvitationsFunction', {
        entry: './lambda/src/invitations.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(20),
        memorySize: 256,
        bundling: { minify: false, forceDockerBundling: false },
        environment: {
          APP_INSTANCE_ARN: props.appInstanceArn,
          TOKENS_TABLE: tokensTable.tableName,
          CHANNEL_CONTEXT_TABLE: channelContextTable.tableName,
          CREDENTIAL_EXCHANGE_FUNCTION: minter,
          ADMIN_ARN_PARAM: INSTANCE_SSM.appInstanceAdminArn,
          ALLOWED_ORIGIN: appUrl,
          // THE LANDING PAGE (`invite.html`) IS ON THE CLIENT `invitationLandingFor` NAMES: the chat app.
          INVITATION_LANDING_ORIGIN: invitationLandingFor(this).origin,
          ...(props.invitationLinkReach?.length ? { INVITATION_LINK_REACH: JSON.stringify(props.invitationLinkReach) } : {}),
          INSTANCE_NAME: INSTANCE_NAME,
        },
      });
      grantTokenKinds(tokensTable, invitationsFn.role!, ['invitation'], ['dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:GetItem']);
      invitationsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'ListAConversationsInvitations',
        actions: ['dynamodb:Query'],
        resources: [`${tokensTable.tableArn}/index/${INVITATIONS_BY_CHANNEL}`],
      }));
      invitationsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'ReadTheConversationsType',
        actions: ['dynamodb:GetItem'],
        resources: [channelContextTable.tableArn],
      }));
      // THE INVITEE'S PARTICIPANT ROLE (DESIGN-CONVERSATION-TYPES section 6.1): the one attribute of the context row this
      // function writes, its `participantRoles` holdings, and no other field of the row.
      invitationsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'RecordTheInviteesParticipantRole',
        actions: ['dynamodb:UpdateItem'],
        resources: [channelContextTable.tableArn],
        conditions: {
          'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['channelArn', 'participantRoles'] },
          StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] },
        },
      }));
      invitationsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'MintTheInvitee',
        actions: ['lambda:InvokeFunction'],
        resources: [minter],
      }));
      // THE CALLER'S MEMBERSHIP, and the conversation and its tags, read bearing the service admin by its exact ARN and
      // never the caller (tenet D1): for an inviter, and in the shared check (`lib/conversation-access.ts`) for a member
      // listing or revoking.
      invitationsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'TheInvitersMembership',
        actions: ['chime:DescribeChannel', 'chime:DescribeChannelMembership', 'chime:ListTagsForResource'],
        resources: [`${props.appInstanceArn}/channel/*`, conversationServiceAdminArn],
      }));
      invitationsFn.addEnvironment('SERVICE_ADMIN_ARN', conversationServiceAdminArn);
      for (const st of membershipAsServiceAdminStatements('InviteeMembership', props.appInstanceArn, EVERY_CLASSIFICATION, conversationServiceAdminArn,
        // A participant role that confers `moderator` makes its invitee a moderator, and revoking takes that back.
        ['chime:CreateChannelMembership', 'chime:DeleteChannelMembership', 'chime:DescribeChannelModerator', 'chime:CreateChannelModerator', 'chime:DeleteChannelModerator'])) {
        invitationsFn.addToRolePolicy(st);
      }
      invitationsFn.addToRolePolicy(new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${INSTANCE_SSM.appInstanceAdminArn}`],
      }));
      grantIssuerRegistry(invitationsFn);
      // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
      grantLiveClearance(invitationsFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
      // THE ONE EMAIL, as the transactional `invitation` kind, sent by `Notifications`.
      nameTransactionalMail(invitationsFn, props.transactionalMail);
      // `invitation-sent` IS NAMED TO THE ROUTER of the conversation's classification (ADR-061 decision 1), found by
      // name at call time: only the routers of the classifications a person may be invited into, by their `audience`
      // tag rather than a list, so adding a classification changes no grant here. Nothing about a router lets this
      // function speak, because the router verifies the invitation's record before anything runs.
      for (const st of memberRoutersByNameStatements(this, ['notices'], 'NameANoticeToTheRouter')) invitationsFn.addToRolePolicy(st);
      for (const [k, v] of Object.entries(routerByNameEnvironment())) invitationsFn.addEnvironment(k, v);
      this.invitationsFunction = invitationsFn;
      this.routes.push(
        { api: 'person', method: 'POST', path: '/invitations', handler: invitationsFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
        { api: 'person', method: 'GET', path: '/invitations', handler: invitationsFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
        { api: 'person', method: 'POST', path: '/invitations/revoke', handler: invitationsFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      );
    }
    // ── PROPOSALS (ADR-061 decision 8, rule 8): THE APPLY ENDPOINT ─────────────────────────────────────────────
    //
    // A person applies or declines a proposal an agent step addressed to them (`proposals-api.ts`). It reads and
    // consumes `proposal#*` records alone, proves the caller's membership and clearance (`lib/conversation-access.ts`, bearing
    // them), reads the conversation's tags and its participant-role holdings, and performs the act holding grants the
    // assistant does not: the invitations function's reminder, and a member classification's typed creator, found by
    // its fixed name and bounded by its `audience` tag to this instance's member conversations, naming no list. Each grant is
    // deny-tested in `a-proposal-is-applied-once-by-its-addressee.test.ts`.
    if (memberClassifications.length) {
      const proposalsFn = new lambdaNodeJs.NodejsFunction(this, 'ProposalsFunction', {
        entry: './lambda/src/proposals-api.ts',
        handler: 'handler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(30),
        memorySize: 256,
        bundling: { minify: false, forceDockerBundling: false },
        environment: {
          APP_INSTANCE_ARN: props.appInstanceArn,
          TOKENS_TABLE: tokensTable.tableName,
          CHANNEL_CONTEXT_TABLE: channelContextTable.tableName,
          ALLOWED_ORIGIN: appUrl,
          TYPED_CREATOR_NAME_PATTERN: typedCreatorName('{classification}'),
          ...(this.invitationsFunction ? { INVITATIONS_FUNCTION: this.invitationsFunction.functionName } : {}),
        },
      });
      grantTokenKinds(tokensTable, proposalsFn.role!, ['proposal'], ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
      // A SIGN-IN LINK SPENT BY ITS PERSON (`spendStepUp`, DESIGN-CONNECTOR-PERSON-MESSAGES section 7): the link's own row read and
      // spent once. It releases nothing on the route, so no other row of the table is read or written.
      proposalsFn.addEnvironment('STEP_UP_TABLE', abuseControlsTable.tableName);
      proposalsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'SpendASignInLinkAlone',
        actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
        resources: [abuseControlsTable.tableArn],
        conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': [`${STEP_UP_ROW_PREFIXES.link}*`] } },
      }));
      // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
      grantLiveClearance(proposalsFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
      proposalsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'ReadTheParticipantRoleHoldings',
        actions: ['dynamodb:GetItem'],
        resources: [channelContextTable.tableArn],
        // An `add_to_meeting` proposal reads, again, the meeting it adds to: which room it is of, that room's meeting, and
        // whether it runs and who hosts it (`lib/meeting-invites.ts`).
        conditions: meetingRowReadConditions(props.appInstanceArn),
      }));
      proposalsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'TheDecidersMembership',
        actions: ['chime:DescribeChannelMembership', 'chime:ListTagsForResource'],
        resources: [`${props.appInstanceArn}/channel/*`, conversationServiceAdminArn],
      }));
      proposalsFn.addEnvironment('SERVICE_ADMIN_ARN', conversationServiceAdminArn);
      // A moderator of the meeting's room or its own conversation may add people to it, asked bearing the service admin,
      // where the `meetings` capability is declared.
      if (props.meetings) {
        proposalsFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'MeetingDecidersModeration',
          actions: ['chime:DescribeChannelModerator'],
          resources: [`${props.appInstanceArn}/channel/*`, conversationServiceAdminArn],
        }));
      }
      if (this.invitationsFunction) {
        proposalsFn.addToRolePolicy(new iam.PolicyStatement({
          sid: 'SendAConfirmedReminder',
          actions: ['lambda:InvokeFunction'],
          resources: [this.invitationsFunction.functionArn],
        }));
      }
      proposalsFn.addToRolePolicy(new iam.PolicyStatement({
        sid: 'OpenAConfirmedConversation',
        actions: ['lambda:InvokeFunction'],
        resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${typedCreatorName('*')}`],
        conditions: ownInstanceMemberConversationFunctions(PEOPLES_OWN_AND_SHARED_AUDIENCES),
      }));
      this.routes.push(
        { api: 'person', method: 'POST', path: '/proposals/apply', handler: proposalsFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
        { api: 'person', method: 'POST', path: '/step-up/spend', handler: proposalsFn, capability: 'core', throttle: CONVERSATION_THROTTLE },
      );
    }

    // THE EXCHANGE READS AND REDEEMS AN INVITATION (`lib/invitation-redemption.ts`): `GetItem` for the
    // landing page and the redemption's checks, `UpdateItem` for the one conditional consume. Never a put.
    if (props.credentialExchangeRoleArn) {
      grantTokenKinds(tokensTable, exchangeRole(props.credentialExchangeRoleArn), ['invitation'], ['dynamodb:GetItem', 'dynamodb:UpdateItem']);
    }

    // THE API: it authenticates the person, applies the reach gate, the admin-plane refusal and the TTL
    // limit, and invokes the requested classification's creator. It holds no Amazon Chime SDK grant on a conversation.
    // EVERY MEMBERS CLASSIFICATION'S CREATOR, and never an outside one's: a person never opens a visitor's
    // conversation, and only guest start may ask the guest creator for one. A guest-only deployment has no
    // member creator, so the API holds no invoke and opens no conversation.
    const memberConversational = profiles.memberClassificationValues().some((c) => profiles.isConversational(c));
    const createConversationApiRole = new iam.Role(this, 'CreateConversationApiRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: memberConversational ? {
        InvokeTheClassificationsCreators: new iam.PolicyDocument({
          statements: conversationCreatorInvoke(this, 'InvokeAMemberClassificationsCreator', memberCreatorsOnly()),
        }),
      } : {},
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    // ── BUNDLED, WHICH IS THE WHOLE POINT (ADR-053 consolidation) ────────────────────────────────
    //
    // This was `lambda.Function` + `Code.fromAsset('lambda/create-conversation')`, raw JavaScript that
    // could not import `lib/*`. That is why it was handed the registry's decision data as
    // `CLASSIFICATION_ADMISSION_JSON` and its default retention as env vars mirrored out of the
    // conversation-type registry. Bundled, the handler calls the registry directly, and the creators
    // apply the type's own `expiration`, so both mirrors are deleted rather than maintained.
    //
    // THE CONSTRUCT ID SAYS WHAT THIS FUNCTION IS, which is a conversation API and not a channel one;
    // the route is `/create-conversation` and the entry is `create-conversation.ts`.
    const createConversationFunction = new lambdaNodeJs.NodejsFunction(this, 'CreateConversationFunction', {
      entry: './lambda/src/create-conversation.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(20),
      // 1024 MB, for the CPU it buys: a cold open is mostly first-call SDK work, which at 256 MB ran on about a
      // seventh of a vCPU (docs/guides/developer/PERFORMANCE-OPTIMIZATION.md, "Opening a conversation").
      memorySize: 1024,
      bundling: { minify: false, forceDockerBundling: false },
      environment: {
        APP_INSTANCE_ARN: props.appInstanceArn,
        ...(props.selfPoolId ? { USER_POOL_ID: props.selfPoolId } : {}),
        // Each member classification's creator, found by its key at call time.
        CONVERSATION_CREATOR_PARAM_ROOT,
      },
      role: createConversationApiRole,
    });

    // Who called is the edge authorizer's context, read through the registry (callerPersonId).
    grantIssuerRegistry(createConversationFunction);
    // A PERSON'S OWN CONVERSATION (DESIGN-EVENT-TARGETS 14.5), where the deployment declares a type whose pattern names `{person}`:
    // the caller's own, opened or found by its classification's typed creator, bounded to member and shared classifications' creators
    // as the proposals apply is, and the event policy's daily cap read. A deployment with no such type grants neither.
    if (Object.keys(CONVERSATION_TYPES).some(isPersonsOwnType)) {
      createConversationFunction.addEnvironment('TYPED_CREATOR_NAME_PATTERN', typedCreatorName('{classification}'));
      createConversationFunction.addEnvironment('EVENT_POLICY_PARAM', `${SSM_ROOT}/event-triggers/policy`);
      createConversationFunction.addToRolePolicy(new iam.PolicyStatement({
        sid: 'OpenTheCallersOwnConversation',
        actions: ['lambda:InvokeFunction'],
        resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${typedCreatorName('*')}`],
        conditions: ownInstanceMemberConversationFunctions(PEOPLES_OWN_AND_SHARED_AUDIENCES),
      }));
      // AN OUTSIDE CLASSIFICATION THAT DECLARES A PERSON'S OWN TYPE (a site's customers, DESIGN-EVENT-TARGETS 14.6): its typed creator,
      // named one by one, so a signed-in outside person opens their own conversation from the widget. Only those classifications; the
      // handler's reach gate admits the caller to that classification alone, and the creator refuses an id resolved for anyone else.
      const outsideOwn = [...new Set(Object.values(CONVERSATION_TYPES).flatMap((c) => (c.classifications ?? []) as string[]))]
        .filter((c) => profiles.classificationValues().includes(c) && profiles.audienceOf(c) === 'outside' && ownConversationTypeOf(c) !== undefined).sort();
      if (outsideOwn.length) {
        createConversationFunction.addToRolePolicy(new iam.PolicyStatement({
          sid: 'OpenAnOutsidePersonsOwnConversation',
          actions: ['lambda:InvokeFunction'],
          resources: outsideOwn.map((c) => `arn:${this.partition}:lambda:${this.region}:${this.account}:function:${typedCreatorName(c)}`),
          conditions: { StringEquals: { ['aws:ResourceTag/Instance']: INSTANCE_NAME } },
        }));
      }
      createConversationFunction.addToRolePolicy(new iam.PolicyStatement({
        sid: 'ReadTheEventPolicy', actions: ['ssm:GetParameter'],
        resources: [cdk.Arn.format({ service: 'ssm', resource: 'parameter', resourceName: `${SSM_ROOT}/event-triggers/policy`.replace(/^\//, '') }, this)],
      }));
    }
    grantLiveClearance(createConversationFunction, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
    this.routes.push({
      api: 'person', method: 'POST', path: '/create-conversation', handler: createConversationFunction, capability: 'core',
      throttle: CONVERSATION_THROTTLE,
    });

    // ============================================================
    // Conversation management — moderator archive / member removal / self-leave
    // (SPEC-CONVERSATION-ARCHIVE-AND-MEMBERSHIP.md, ADR-017). One Cognito-JWT
    // Lambda that authorizes per operation (live ChannelModerator check) then
    // acts as the app-instance-admin bearer. The `archived` tag it sets is what
    // the Phase-2 IAM read-only Deny keys on.
    // ============================================================

    // Durable audit trail for archive / remove / leave (actor, op, target, channel).
    // A small dedicated table (spec "Audit" — the lighter of the two options); keeps
    // this feature self-contained rather than coupling to the analytics store.
    const conversationActionsTable = new dynamodb.Table(this, 'ConversationActionsTable', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: dataRemovalPolicy,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: true },
    });

    // The archive notice is named to the router of the conversation's classification, read by name at
    // call time because the classification stacks that publish the router ARNs deploy after this one.
    const managementNotices = sayThroughRouterWiring(this, EVERY_CLASSIFICATION, ['workflows', 'notices']);
    const conversationMgmtRole = new iam.Role(this, 'ConversationManagementRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        ChimePolicy: new iam.PolicyDocument({
          statements: [
            // Acting as the app-instance-admin bearer: read the live moderator list (authorization),
            // drop moderators, and remove memberships. This is the admin plane, deliberately NOT
            // archived-tag-gated. Archive also mirrors `archived:true` into channel Metadata as a
            // NON-authoritative display hint (DescribeChannel to preserve, then UpdateChannel); the tag
            // stays the IAM authority.
            //
            // IN A CLASSIFIED CHANNEL, BEARING THE SERVICE ADMIN: any
            // declared classification, because archive, remove and leave serve every conversation, and
            // the admin by its exact ARN, never `/user/*` (any person) or the app instance.
            ...adminPlaneMembershipStatements('ConversationManagement', props.appInstanceArn, {
              bearerArns: [conversationServiceAdminArn],
              channelClassifications: EVERY_CLASSIFICATION,
              actions: [
                'chime:ListChannelModerators',
                'chime:DeleteChannelModerator',
                'chime:DeleteChannelMembership',
                'chime:DescribeChannel',
                'chime:UpdateChannel',
              ],
            }),
            // NO ADD, AND AN ADD NEVER INTO AN OUTSIDE CONVERSATION (tenet D3). This role serves a member's and a
            // customer's own leave, a moderator's removal and archive, and the console's archive, so the grant
            // above reaches every conversation by its classification tag, outside ones included, with no
            // audience condition. It holds no membership add, and an add is denied on a channel whose audience
            // is `outside` or absent, so an add granted here later is still refused there by IAM, under the
            // handler, while the removals and the archive keep working on every conversation.
            ...neverAnOutsideConversation('ConversationManagementAdds', props.appInstanceArn, [...CONVERSATION_MANAGEMENT_ADDS]),
            // THE CALLER'S OWN MEMBERSHIP, bearing the service admin by its exact ARN and never the caller (tenet D1),
            // before archive or remove acts for them (`lib/conversation-access.ts`). A read, and only of a membership.
            new iam.PolicyStatement({
              actions: ['chime:DescribeChannelMembership'],
              resources: [`${props.appInstanceArn}/channel/*`, conversationServiceAdminArn],
              effect: iam.Effect.ALLOW,
            }),
            // Read the classification tag before anything is decided: a read of the channel's tags,
            // which takes no bearer, on any channel so an untagged one is reported rather than denied.
            new iam.PolicyStatement({
              actions: ['chime:ListTagsForResource'],
              resources: [`${props.appInstanceArn}/channel/*`],
              effect: iam.Effect.ALLOW,
            }),
            // Setting the `archived` tag, on a channel and never on an assistant identity: TagResource
            // on an existing resource takes no bearer, so nothing here needs to reach a bot.
            // THE `archived` KEY AND NO OTHER: every key the request
            // writes must be `archived`, so this grant can never write a conversation's `classification`
            // (or its primary, or its type).
            new iam.PolicyStatement({
              sid: 'ArchiveTagOnly',
              actions: ['chime:TagResource'],
              resources: [`${props.appInstanceArn}/channel/*`],
              conditions: { 'ForAllValues:StringEquals': { 'aws:TagKeys': ['archived'] } },
              effect: iam.Effect.ALLOW,
            }),
            // NO SEND. The archive notice is named to the room's router, which says it as the room's
            // assistant (`sayThroughRouter`), so this role posts nothing and holds no session.
            ...managementNotices.statements,
            // The archiver's name as the room shows it: their AppInstanceUser record.
            new iam.PolicyStatement({
              actions: ['chime:DescribeAppInstanceUser'],
              resources: [`${props.appInstanceArn}/user/*`],
              effect: iam.Effect.ALLOW,
            }),
          ],
        }),
        SSMPolicy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              // The app-instance-admin ARN used as ChimeBearer (published by Messaging).
              actions: ['ssm:GetParameter'],
              resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${INSTANCE_SSM.appInstanceAdminArn}`],
            }),
            new iam.PolicyStatement({
              // The assistant's configured words for the notice (`conversationArchived`). Refused, the
              // notice falls back to the shipped line.
              actions: ['ssm:GetParameter', 'ssm:GetParameterHistory'],
              resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/definition`],
            }),
          ],
        }),
      },
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });
    conversationActionsTable.grantWriteData(conversationMgmtRole);
    // AN ENDED MEETING'S CONVERSATION IS ARCHIVED on its router's word, once its own row says it is a meeting's
    // conversation whose last meeting has ended (`archiveEndedMeetingConversation`). A read of that row only.
    // Where the `meetings` capability is declared.
    if (props.meetings) {
      conversationMgmtRole.addToPolicy(new iam.PolicyStatement({ sid: 'ReadAMeetingConversationsRecord', actions: ['dynamodb:GetItem'], resources: [channelContextTable.tableArn] }));
    }
    // A LIVE LEG IS HUNG UP BEFORE ITS KEY IS RELEASED (`releaseTelephonyKeys`, `legHangUpFromEnv`): each twilio connector's
    // account and sender by the classification it carries, named here. The sender holds the token, so this function holds none. The
    // grants that release a key, invoke the sender and read the salt are the `connectors` capability's, attached to this role from
    // its own stack (`attachTelephonyKeyReleases`).
    const callCarriers = connectorsOf(this).entries.filter((c) => c.vendor === 'twilio' && c.telephony);
    const twilioHangUp: Record<string, { accountSid: string; sender: string; saltSecret: string }> = {};
    for (const c of callCarriers) {
      // The salt names the conversation's conference, where a host mutes or unmutes a phone participant (`call-host-controls.ts`).
      twilioHangUp[c.telephony!.classification] = { accountSid: c.telephony!.accountSid, sender: twilioSenderAliasArn(twilioSenderArn(this, RES_PREFIX, c.id), 'conversation'), saltSecret: `${RES_PREFIX}/connector/${c.id}/ingress-salt` };
    }

    const conversationMgmtFn = new lambdaNodeJs.NodejsFunction(this, 'ConversationManagementFunction', {
      entry: './lambda/src/conversation-management.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      role: conversationMgmtRole,
      environment: {
        APP_INSTANCE_ARN: props.appInstanceArn,
        ADMIN_ARN_PARAM: INSTANCE_SSM.appInstanceAdminArn,
        SERVICE_ADMIN_ARN: conversationServiceAdminArn,
        AUDIT_TABLE: conversationActionsTable.tableName,
        CHANNEL_CONTEXT_TABLE: channelContextTable.tableName,
        ...(callCarriers.length ? { TWILIO_HANGUP: JSON.stringify(twilioHangUp) } : {}),
        ...managementNotices.env,
        // The admin console calls this function too, to archive from the console (admin API, IAM), and only
        // this instance's admin console session is admitted there (`isAdminConsoleSession`).
        ALLOWED_ORIGIN: [...new Set([appUrl, adminOrigin(this)])].join(','),
        ...adminSessionRoleEnv(),
      },
      bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
    });
    // The admin API routes `archive-conversation` to this same function, so archiving has one sequence
    // whoever asks. Published by name rather than exported, so the admin stack's deploy order is free.
    new ssm.StringParameter(this, 'ConversationManagementFunctionArn', {
      parameterName: `${SSM_ROOT}/admin/conversation-management-function-arn`,
      stringValue: conversationMgmtFn.functionArn,
    });
    // AN ENDED MEETING'S CONVERSATION IS ARCHIVED ON ITS ROUTER'S WORD, through one alias per classification
    // (`meeting-archive-<classification>`), each granted to that classification's router alone. The handler serves the meeting
    // archive through these aliases alone, for a conversation tagged the alias's classification, and serves the unqualified
    // function to API Gateway alone (`meeting-archive-callers.ts`). Where the `meetings` capability is declared.
    if (props.meetings) {
      const archiveVersion = conversationMgmtFn.currentVersion;
      for (const c of conversationalClassifications()) {
        new lambda.Alias(this, `ConversationManagementMeetingArchive-${c}`, { aliasName: meetingArchiveAlias(c), version: archiveVersion });
      }
    }

    // Who called is the edge authorizer's context, read through the registry (callerPersonId).
    grantIssuerRegistry(conversationMgmtFn);
    // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
    grantLiveClearance(conversationMgmtFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
    this.conversationManagementFunction = conversationMgmtFn;
    // A HOST'S CONTROL OF A PHONE PARTICIPANT (`call-legs`, `call-leg-mute`) is served where a twilio connector carries calls.
    for (const action of ['archive', 'remove-member', 'leave', ...(callCarriers.length ? ['call-legs', 'call-leg-mute'] : [])]) {
      this.routes.push({
        api: 'person', method: 'POST', path: `/conversations/${action}`, handler: conversationMgmtFn, capability: 'core',
        throttle: CONVERSATION_THROTTLE,
      });
    }


    // --- A host's membership changes in its context conversations ---
    // A host app adds or removes a person in one of its context conversations AFTER its own access check,
    // by invoking this function directly (lambda:InvokeFunction): IAM, the host's invoke grant, is the
    // authorization boundary, so membership is a projection of the host's access list. No public route,
    // no end-user token, no shared secret, no bare-channel-membership trust. ADD enrols the target as a
    // DEFAULT member (never a moderator) and the room's primary greets them; REMOVE evicts. The person is
    // named by issuer and subject and resolved through the trusted-issuer registry and Identities.
    //
    // Stood up when the registry declares a `contextClassification`, which it serves.
    if (contextClassification) {
      const membershipRole = new iam.Role(this, 'ConversationMembershipRole', {
        assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
        inlinePolicies: {
          // CREATE AND ADD as the service admin, EVICT as the assistant, in the context classification's
          // conversations only. The join notice and greeting are named to the router, so this role holds
          // no send.
          ChimePolicy: new iam.PolicyDocument({
            statements: [
              // ADD CREATES THROUGH THE SHARED CREATOR, AS THE SERVICE ADMIN:
              // every bearer leg is the admin's exact ARN, and every membership change is held only on a
              // channel of this classification.
              ...driftChannelCreateStatements(contextClassification as Classification, props.appInstanceArn, this.region, this.account, conversationServiceAdminArn, { linkPostedOnSession: true }),
              // REMOVE EVICTS BEARING THIS CLASSIFICATION'S ASSISTANT, a moderator of the room, in this
              // classification's conversations only (step 24).
              ...membershipAsAssistantStatements('ContextEvictAsAssistant', props.appInstanceArn,
                [contextClassification], ['chime:DeleteChannelMembership']),
              // READ BEFORE THAT WRITE, in an existing conversation: `UpdateChannel` replaces Metadata
              // wholesale, so the handler describes the channel first and merges.
              ...contextChannelReads('ContextRefresh', ['chime:UpdateChannel', 'chime:DescribeChannel']),
            ],
          }),
        },
        managedPolicies: [
          iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
        ],
      });
      // Add writes the private host grounding to the server-only store, never channel Metadata, and reads the
      // row's member list so a re-add replaces a person's entry.
      // ITS PARAMETER READS, as a managed policy attached to this role alone: the role's inline policy sits near IAM's per-role bound
      // where a deployment declares an outside classification (enforceInlinePolicyBudget), and these reads carry no condition that
      // needs to sit beside the Chime statements.
      new iam.ManagedPolicy(this, 'ConversationMembershipParameterReads', {
        roles: [membershipRole],
        statements: [
          // The join line and the welcome are named to the router (`sayThroughRouter`), the person's join to its workflows function and
          // the line to its notices function; this role speaks as nobody. Here beside the reads, off the role's inline budget.
          ...sayThroughRouterWiring(this, [contextClassification], ['workflows', 'notices']).statements,
          new iam.PolicyStatement({
            actions: ['ssm:GetParameter'],
            resources: [
              channelFlowArnParamArn,
              `arn:aws:ssm:${this.region}:${this.account}:parameter${SSM_ROOT}/assistant/*/bot-arn`,
              // THE SERVICE ADMIN add creates and adds as. Named: it is an identity.
              `arn:aws:ssm:${this.region}:${this.account}:parameter${INSTANCE_SSM.appInstanceAdminArn}`,
            ],
          }),
        ],
      });
      channelTypeIsSetOnlyAtCreation(this, membershipRole);
      channelContextTable.grant(membershipRole, 'dynamodb:UpdateItem', 'dynamodb:GetItem');
      // NO SURFACE ROW AND NO STATUS MESSAGE INDEX (`surfaceRowDenies`): the pair above reaches conversation rows, never a client
      // surface's, as on every role of a turn. The classification is unused where no status message is its own.
      for (const st of surfaceRowDenies(channelContextTable.tableArn, '', { ownStatusMessage: false })) membershipRole.addToPrincipalPolicy(st);
      const membershipFn = new lambdaNodeJs.NodejsFunction(this, 'ConversationMembershipFunction', {
        entry: './lambda/src/conversation-management.ts',
        handler: 'membershipHandler',
        runtime: lambda.Runtime.NODEJS_20_X,
        timeout: cdk.Duration.seconds(15),
        memorySize: 256,
        role: membershipRole,
        environment: {
          ...sayThroughRouterWiring(this, [contextClassification], ['workflows', 'notices']).env,
          SSM_ROOT,
          APP_INSTANCE_ARN: props.appInstanceArn,
          CHANNEL_FLOW_ARN_PARAM: CHANNEL_FLOW_ARN_SSM_KEY,
          // THE SERVICE ADMIN CREATES AND ADDS, so the channel flow is attached before any assistant is
          // a member and every welcome passes through it (`lib/channel-creation.ts`).
          CREATOR_BEARER_ARN_PARAM: INSTANCE_SSM.appInstanceAdminArn,
          CONTEXT_CLASSIFICATION: contextClassification,
          CHANNEL_CONTEXT_TABLE: channelContextTable.tableName,
        },
        bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
      });
      // The host names a person by issuer and subject; they become the AppInstanceUser they sign in as
      // through the registry and Identities, exactly as at sign-in, and one never signed in is refused.
      grantDirectoryRead(membershipFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId, poolReads: [] });
      // AN ADD ADMITS ONLY A PERSON WHO MAY STILL SIGN IN, asked of their issuers' pools now
      // (`accountStateOfPerson`; SPEC-CREDENTIAL-EXCHANGE §4b).
      grantAccountStateRead(this, membershipFn, props.selfPoolId);

      // No API route: the host backend is granted lambda:InvokeFunction on this ARN (host side).
      new cdk.CfnOutput(this, 'ConversationMembershipFunctionArn', {
        value: membershipFn.functionArn,
        description: 'Host direct-invoke membership change ({ op: add | remove, ... }) for context conversations',
      });
    }

    // ============================================================
    // Outputs
    // ============================================================

    new cdk.CfnOutput(this, 'AgentTasksTableName', {
      value: agentTasksTable.tableName,
      description: 'DynamoDB table for agent tasks',
    });

    new cdk.CfnOutput(this, 'UserTasksTableName', {
      value: userTasksTable.tableName,
      description: 'DynamoDB table for user tasks',
    });

    // PUBLISHED SO THE HARNESS CAN FIND IT. Every e2e that asserts a conversation's private
    // grounding has to read this row, and with no output the only ways to locate it were an env var a
    // human set by hand or a table scan by name guess. A spec that cannot find the table SKIPS, and a
    // skip that looks like a pass is how a guard stops guarding.
    new cdk.CfnOutput(this, 'ChannelContextTableName', {
      value: channelContextTable.tableName,
      description: 'DynamoDB table for per-conversation private grounding (server-only)',
    });

    new cdk.CfnOutput(this, 'UserProfileTableName', {
      value: userProfileTable.tableName,
      description: 'DynamoDB table for per-user profiles (onboarding state + facts); reference stand-in',
    });



    // ============================================================
    // User Feedback: the thumbs table and its API
    // ============================================================
    // Thumbs up/down on an assistant reply is a product feature with no identity relationship, so the
    // table and its route live with the conversation state rather than in the identity stack.
    const feedbackOrigins = sharedOrigins(this);
    this.feedbackTable = new dynamodb.Table(this, 'UserFeedbackTable', {
      partitionKey: { name: 'feedbackId', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: dataRemovalPolicy,
      pointInTimeRecoverySpecification: {
        pointInTimeRecoveryEnabled: true,
      },
    });
    // NO INDEX BY VOTER. Offboarding keeps a person's thumbs, still carrying their AppInstanceUser id, so
    // nothing needs to find them by person (ADR-058).
    const feedbackTable = this.feedbackTable;

    const feedbackRole = new iam.Role(this, 'UserFeedbackRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      inlinePolicies: {
        FeedbackDdb: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              // Submit only. The summary that reads every vote is the admin backend's
              // (`AdminServices`), which reads this table by reference.
              actions: ['dynamodb:PutItem'],
              resources: [feedbackTable.tableArn],
            }),
          ],
        }),
        FeedbackChime: new iam.PolicyDocument({
          statements: [
            // The caller's membership (`lib/conversation-access.ts`), bearing the service admin by its exact ARN, never
            // the caller (tenet D1).
            new iam.PolicyStatement({
              actions: ['chime:DescribeChannelMembership'],
              resources: [`${props.appInstanceArn}/channel/*`, serviceAdminArnOf(props.appInstanceArn)],
            }),
            // The voted message, read in a classified conversation bearing the service admin by its exact ARN, so the
            // vote's attribution is the one the assistant's message records (`lib/vote-attribution.ts`). Two legs: the
            // conversation must carry a classification, and the bearer leg names the one identity read as.
            new iam.PolicyStatement({
              sid: 'TheVotedMessageInAClassifiedConversation',
              actions: ['chime:GetChannelMessage'],
              resources: [`${props.appInstanceArn}/channel/*`],
              conditions: anyClassificationTagged(),
            }),
            new iam.PolicyStatement({
              sid: 'TheVotedMessageAsTheServiceAdmin',
              actions: ['chime:GetChannelMessage'],
              resources: [serviceAdminArnOf(props.appInstanceArn)],
            }),
            // The conversation's `classification` tag, which the voter's clearance must reach (`lib/conversation-access.ts`).
            new iam.PolicyStatement({
              actions: ['chime:ListTagsForResource'],
              resources: [`${props.appInstanceArn}/channel/*`],
            }),
          ],
        }),
      },
      managedPolicies: [
        iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole'),
      ],
    });

    const feedbackFn = new lambdaNodeJs.NodejsFunction(this, 'UserFeedbackFunction', {
      entry: './lambda/src/user-feedback.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(15),
      memorySize: 256,
      role: feedbackRole,
      environment: {
        FEEDBACK_TABLE: feedbackTable.tableName,
        ALLOWED_ORIGIN: feedbackOrigins.join(','),
        // The channel-membership check before recording feedback, read bearing the service admin.
        APP_INSTANCE_ARN: props.appInstanceArn,
        SERVICE_ADMIN_ARN: serviceAdminArnOf(props.appInstanceArn),
      },
      bundling: { minify: false, forceDockerBundling: false },
    });

    // Who called is the edge authorizer's context, read through the registry (callerPersonId).
    grantIssuerRegistry(feedbackFn);
    // The live clearance recheck of the shared conversation check (DESIGN-REVOCATION-WINDOWS R4).
    grantLiveClearance(feedbackFn, { appInstanceArn: props.appInstanceArn, userPoolId: props.selfPoolId });
    // POST is person-level: any signed-in person submits feedback. The summary an administrator reads is
    // the `AdminServices` stack's (`view-analytics`), on `AdminApi`.
    this.routes.push({
      api: 'person', method: 'POST', path: '/feedback', handler: feedbackFn, capability: 'core',
      throttle: { rate: 15, burst: 30 },
    });

    // ============================================================
    // A person's own language (ADR-062 decision 4): GET and POST /me/language
    // ============================================================
    //
    // The chat app's Account settings over `preferences.preferredLanguage` on the person's user-profile row, which the
    // router and the processor read as `person:preferredLanguage`. The person is the caller the edge resolved, never
    // the request's (`language-preference-api.ts`). Two layers: this role reads only a row's `preferences` and writes
    // only `preferences` and `updatedAt`, and is denied every item whose key carries a `#` (a person's notice
    // preferences, contact copies), so it reaches no onboarding answer and no other record.
    const languagePreferenceFn = new lambdaNodeJs.NodejsFunction(this, 'LanguagePreferenceFunction', {
      entry: './lambda/src/language-preference-api.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(10),
      memorySize: 256,
      environment: {
        USER_PROFILE_TABLE: userProfileTable.tableName,
        APP_INSTANCE_ARN: props.appInstanceArn,
        ALLOWED_ORIGIN: appUrl,
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    grantIssuerRegistry(languagePreferenceFn);
    languagePreferenceFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ReadOwnLanguagePreference',
      actions: ['dynamodb:GetItem'],
      resources: [userProfileTable.tableArn],
      conditions: {
        'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'preferences'] },
        StringEqualsIfExists: { 'dynamodb:Select': 'SPECIFIC_ATTRIBUTES' },
        // A read that names no attribute carries none, which `ForAllValues` alone would admit: it is refused.
        Null: { 'dynamodb:Attributes': 'false' },
      },
    }));
    languagePreferenceFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteOwnLanguagePreference',
      actions: ['dynamodb:UpdateItem'],
      resources: [userProfileTable.tableArn],
      conditions: { 'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'preferences', 'updatedAt'] } },
    }));
    languagePreferenceFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'NeverAnotherKindOfProfileItem',
      effect: iam.Effect.DENY,
      actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'],
      resources: [userProfileTable.tableArn],
      conditions: { 'ForAnyValue:StringLike': { 'dynamodb:LeadingKeys': ['*#*'] } },
    }));
    for (const method of ['GET', 'POST'] as const) {
      this.routes.push({
        api: 'person', method, path: '/me/language', handler: languagePreferenceFn, capability: 'core',
        throttle: { rate: 10, burst: 20 },
      });
    }

    cdk.Tags.of(this).add('Component', 'Conversations');
  }
}

/**
 * THE INVITATION AND CLAIM EMAILS ARE SENT BY `Notifications`, which holds the deployment's only SES send
 * grant (ADR-055). Where `notifications` is declared, the function is told the `TransactionalMail` function by
 * its fixed name, its environment being the capability's one attach point here; the invoke grant is attached to
 * this function's role by `Notifications` itself. Where it is not, the function names no mail function and
 * answers each link as not emailed, with no call.
 */
function nameTransactionalMail(fn: lambda.Function, declared: boolean | undefined): void {
  if (declared) fn.addEnvironment('TRANSACTIONAL_MAIL_FUNCTION', CAPABILITY_RESOURCES.transactionalMail);
}

/** The widget's declared phone consent as the registration writer checks it: the version, and the channels. Malformed or absent: null. */
export function widgetConsentOf(raw: unknown): { routes: string[]; version: string } | null {
  let v: unknown = raw;
  // AS THE GUARDED DEPLOY FORWARDS IT (`json64:`), as plain JSON, or as the object itself (`contextJson`).
  if (typeof raw === 'string') { if (!raw) return null; try { v = contextJson(raw); } catch { return null; } }
  if (!v || typeof v !== 'object') return null;
  const c = v as { version?: unknown; channels?: unknown };
  if (typeof c.version !== 'string' || !Array.isArray(c.channels)) return null;
  const routes = c.channels.map((x) => (x && typeof x === 'object' ? (x as { route?: unknown }).route : undefined)).filter((r): r is string => r === 'sms' || r === 'call');
  return routes.length ? { routes, version: c.version } : null;
}

/**
 * THE VISIT ON A PERSON'S RECORD (DESIGN-PROCESSES section 14.2, `recordVisit`): an update of the record's `visit` and `updatedAt`
 * alone, returning nothing (`dynamodb:ReturnValues` NONE), so a writer of the visit neither reaches nor reads back anything else a
 * profile holds.
 */
function recordsTheVisitOnly(tableArn: string, sid: string): iam.PolicyStatement {
  return new iam.PolicyStatement({
    sid,
    actions: ['dynamodb:UpdateItem'],
    resources: [tableArn],
    conditions: {
      'ForAllValues:StringEquals': { 'dynamodb:Attributes': ['personId', 'visit', 'updatedAt'] },
      StringEqualsIfExists: { 'dynamodb:ReturnValues': ['NONE'] },
      // A request that carries no `dynamodb:Attributes`, which `ForAllValues` alone would admit, is refused.
      Null: { 'dynamodb:Attributes': 'false' },
    },
  });
}
