/**
 * CHIME SDK PSTN AUDIO ON THE ACCOUNT'S EXISTING RESOURCES (the `pstn-audio` capability; DESIGN-ASSISTANT-MEETINGS C.2.1).
 *
 * Note: AWS no longer offers this path to new customers. Amazon Chime SDK PSTN Audio entered maintenance mode on 2026-09-29, and it
 * runs only on resources an account already holds, or with an exception granted by AWS Support. So this stack creates no PSTN
 * Audio resource of any kind (the deploy matrix refuses one in every configuration): it stands up the endpoint an existing SIP media
 * application is switched to, by an operator script (`scripts/pstn-audio-switch.mjs`), and what that endpoint runs.
 *
 *  - THE DISPATCHER is the endpoint. It holds one grant, the invoke of the phone entry, and its resource policy admits the voice
 *    service only for the one configured application in this account, so no other application can invoke it (the confused
 *    deputy the previous handler's policy left open).
 *  - THE PHONE ENTRY of the classification takes the call (`lambda/src/pstn-audio-call.ts`): it looks the caller up in the one pool
 *    named, starts the meeting of the caller's own conversation through that classification's run entry, and adds the caller to it.
 *  - THE VOICEMAIL BUCKET keeps what a caller nobody answered recorded, under `voicemail/<classification>/<conversation>/`. Only
 *    the voice service writes it, for the one application, and it expires with the conversation it belongs to.
 *
 * Every role here is bounded: none may create, change or delete a SIP media application, a SIP rule, a Voice Connector or a phone
 * number, or place or update a call through the application.
 */
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as iam from 'aws-cdk-lib/aws-iam';
import { grantDirectoryRead } from '../constructs/directory-access';
import { relayArnFor } from '../../lambda/src/lib/relayed-message';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import * as path from 'path';
import { Construct } from 'constructs';
import { CAPABILITY_RESOURCES, SHARED_SSM, SSM_ROOT, STACK_PREFIX } from './agent-classification-common';
import { typedCreatorName } from '../constructs/conversation-creator';
import { DEFAULT_RING_SECONDS, DEFAULT_VOICEMAIL_SECONDS, type PstnAudioConfig } from '../config/pstn-audio';

/** The actions no role of this capability may hold: every write to a PSTN Audio resource, and every call placed or changed. */
/** Every action the phone entry and the dispatcher are granted, and their logs: the boundary allows these and nothing else. */
export const PSTN_AUDIO_BOUNDARY_ACTIONS = [
  'logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents',
  'cognito-idp:ListUsers', 'dynamodb:GetItem', 'dynamodb:UpdateItem',
  'chime:DescribeAppInstanceUser', 'chime:CreateAttendee', 'chime:DeleteAttendee', 'chime:ListAttendees',
  'lambda:InvokeFunction', 'events:PutEvents', 'ssm:GetParameter', 'ssm:GetParameters', 'ssm:GetParametersByPath',
];

export const PSTN_AUDIO_DENIED_ACTIONS = [
  'chime:CreateSipMediaApplication', 'chime:UpdateSipMediaApplication', 'chime:DeleteSipMediaApplication',
  'chime:CreateSipMediaApplicationCall', 'chime:UpdateSipMediaApplicationCall',
  'chime:CreateSipRule', 'chime:UpdateSipRule', 'chime:DeleteSipRule',
  'chime:CreateVoiceConnector', 'chime:UpdateVoiceConnector', 'chime:DeleteVoiceConnector', 'chime:PutVoiceConnector*',
  'chime:CreatePhoneNumberOrder', 'chime:AssociatePhoneNumbers*', 'chime:DisassociatePhoneNumbers*', 'chime:UpdatePhoneNumber*', 'chime:DeletePhoneNumber',
];

/** The phone entry's and the dispatcher's fixed names. */
export const pstnEntryName = (classification: string): string => `${STACK_PREFIX}PstnAudio-Call-${classification}`.slice(0, 64);
export const pstnDispatcherName = (): string => `${STACK_PREFIX}PstnAudio-Dispatcher`;

export interface PstnAudioStackProps extends cdk.StackProps {
  config: PstnAudioConfig;
  appInstanceArn: string;
  /** This deployment's own pool, whose groups are clearances: the live check of a caller's person reads it. */
  userPoolId: string;
  /** How long a voicemail is kept, in days: the life of the conversation it belongs to. */
  voicemailDays: number;
}

export class PstnAudioStack extends cdk.Stack {
  public readonly dispatcher: lambda.Function;
  public readonly entry: lambda.Function;
  public readonly voicemails: s3.Bucket;

  constructor(scope: Construct, id: string, props: PstnAudioStackProps) {
    super(scope, id, props);
    const { config } = props;
    const classification = config.classification;
    const smaArn = `arn:${this.partition}:chime:${this.region}:${this.account}:sma/${config.sipMediaApplicationId}`;

    const boundary = new iam.ManagedPolicy(this, 'PstnAudioBoundary', {
      description: 'pstn-audio: no PSTN Audio resource is created or changed, and no call is placed or changed through the application',
      statements: [
        // THE ACTIONS A CALL'S FUNCTIONS TAKE, named one by one as the router's boundary names its own: a wildcard here would read
        // as a grant of every tag write and every bus change to the checks that hold those to their one writer. The grants below
        // still narrow each to its resource; this bounds what any later grant on these roles could add.
        new iam.PolicyStatement({ sid: 'WithinWhatACallDoes', actions: PSTN_AUDIO_BOUNDARY_ACTIONS, resources: ['*'] }),
        new iam.PolicyStatement({ sid: 'NoPstnAudioWrites', effect: iam.Effect.DENY, actions: PSTN_AUDIO_DENIED_ACTIONS, resources: ['*'] }),
      ],
    });
    const bounded = (name: string) => new iam.Role(this, name, {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      permissionsBoundary: boundary,
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicExecutionRole')],
    });

    // THE VOICEMAILS, written by the voice service for the one application, and kept as long as their conversation.
    this.voicemails = new s3.Bucket(this, 'Voicemails', {
      encryption: s3.BucketEncryption.S3_MANAGED,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
      lifecycleRules: [{ id: 'VoicemailExpiresWithItsConversation', prefix: 'voicemail/', expiration: cdk.Duration.days(props.voicemailDays) }],
    });
    this.voicemails.addToResourcePolicy(new iam.PolicyStatement({
      sid: 'TheApplicationRecordsVoicemail',
      principals: [new iam.ServicePrincipal('voiceconnector.chime.amazonaws.com')],
      actions: ['s3:PutObject', 's3:PutObjectAcl'],
      resources: [this.voicemails.arnForObjects(`voicemail/${classification}/*`)],
      conditions: { StringEquals: { 'aws:SourceAccount': this.account }, ArnLike: { 'aws:SourceArn': smaArn } },
    }));

    // THE PHONE ENTRY of the classification.
    const identitiesName = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.identitiesName);
    const identitiesArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.identitiesArn);
    const abuseTableName = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.abuseControlsName);
    const abuseTableArn = ssm.StringParameter.valueForStringParameter(this, SHARED_SSM.abuseControlsArn);
    /** The operator's switch: `open` refuses every call until it is set to anything else. */
    const breakerParam = `${SSM_ROOT}/pstn-audio/${classification}/breaker`;
    const entryRole = bounded('PhoneEntryRole');
    this.entry = new lambdaNodeJs.NodejsFunction(this, `PhoneEntry-${classification}`, {
      entry: path.join(__dirname, '../../lambda/src/pstn-audio-call.ts'),
      handler: 'handler',
      functionName: pstnEntryName(classification),
      runtime: lambda.Runtime.NODEJS_20_X,
      // An answer the application waits for: the run entry's start and the attendee are inside it.
      timeout: cdk.Duration.seconds(20),
      memorySize: 512,
      role: entryRole,
      environment: {
        PSTN_CLASSIFICATION: classification,
        PSTN_CALLER_POOL: config.callers.pool,
        PSTN_CALLER_ISSUER: config.callers.issuer,
        PSTN_ANSWERER: config.answerer,
        PSTN_RING_SECONDS: String(config.ringSeconds ?? DEFAULT_RING_SECONDS),
        PSTN_VOICEMAIL_SECONDS: String(config.voicemailSeconds ?? DEFAULT_VOICEMAIL_SECONDS),
        PSTN_VOICEMAIL_BUCKET: this.voicemails.bucketName,
        PSTN_LINES: JSON.stringify(config.lines),
        APP_INSTANCE_ARN: props.appInstanceArn,
        IDENTITIES_TABLE: identitiesName,
        MEETING_RUN_FUNCTION: CAPABILITY_RESOURCES.meetingRun(classification),
        PSTN_ABUSE_TABLE: abuseTableName,
        PSTN_BREAKER_PARAM: breakerParam,
        ...(config.limits ? { PSTN_LIMITS: JSON.stringify(config.limits) } : {}),
        ...(config.callConversationType ? { PSTN_CALL_CONVERSATION_TYPE: config.callConversationType, PSTN_TYPED_CREATOR: typedCreatorName(classification) } : {}),
      },
      bundling: { minify: false, forceDockerBundling: false },
    });
    entryRole.addToPolicy(new iam.PolicyStatement({ sid: 'LookUpACallersNumber', actions: ['cognito-idp:ListUsers'], resources: [`arn:${this.partition}:cognito-idp:${this.region}:${this.account}:userpool/${config.callers.pool}`] }));
    entryRole.addToPolicy(new iam.PolicyStatement({ sid: 'ResolveTheCaller', actions: ['dynamodb:GetItem'], resources: [identitiesArn] }));
    entryRole.addToPolicy(new iam.PolicyStatement({ sid: 'TheCallerExists', actions: ['chime:DescribeAppInstanceUser'], resources: [`${props.appInstanceArn}/user/*`] }));
    entryRole.addToPolicy(new iam.PolicyStatement({
      sid: 'StartTheMeetingThroughItsOwnRunEntry', actions: ['lambda:InvokeFunction'],
      resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${CAPABILITY_RESOURCES.meetingRun(classification)}`],
    }));
    entryRole.addToPolicy(new iam.PolicyStatement({
      // The caller's attendee in the meeting its classification's own run entry started, the only place a meeting id comes from
      // (the handler's layer). The tag condition on the meeting (the IAM layer, C.2.1) is added once iam:SimulatePrincipalPolicy
      // confirms CreateAttendee honors aws:ResourceTag on a meeting (**OPEN**).
      sid: 'TheCallersAttendee', actions: ['chime:CreateAttendee', 'chime:DeleteAttendee', 'chime:ListAttendees'],
      resources: [`arn:${this.partition}:chime:${this.region}:${this.account}:meeting/*`],
    }));
    // THE LIVE CHECK OF A CALLER'S PERSON (call-flow.ts `reaches`): their membership of their own conversation, read bearing this
    // classification's relay into this classification's conversations alone, and their current groups through the directory.
    grantDirectoryRead(this.entry, { appInstanceArn: props.appInstanceArn, userPoolId: props.userPoolId, poolReads: ['cognito-idp:AdminListGroupsForUser'] });
    entryRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TheCallersMembershipInItsClassification', actions: ['chime:DescribeChannelMembership'],
      resources: [`${props.appInstanceArn}/channel/*`],
      conditions: { StringEquals: { 'aws:ResourceTag/classification': classification } },
    }));
    entryRole.addToPolicy(new iam.PolicyStatement({
      sid: 'BearingTheClassificationsRelayAlone', actions: ['chime:DescribeChannelMembership'],
      resources: [relayArnFor(props.appInstanceArn, classification)],
    }));
    // THE CALL LIMITS: the `pstn-` rows of the shared abuse-controls table alone, and the operator's switch.
    entryRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TheCallLimitRowsAlone', actions: ['dynamodb:GetItem', 'dynamodb:UpdateItem'], resources: [abuseTableArn],
      conditions: { 'ForAllValues:StringLike': { 'dynamodb:LeadingKeys': ['pstn-*'] } },
    }));
    entryRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TheOperatorsSwitch', actions: ['ssm:GetParameter'],
      resources: [`arn:${this.partition}:ssm:${this.region}:${this.account}:parameter${breakerParam}`],
    }));
    if (config.callConversationType) {
      // A CALLER NO NUMBER NAMES: the classification's own typed creator, which opens the declared phone-call type for its owner.
      entryRole.addToPolicy(new iam.PolicyStatement({
        sid: 'OpenAPhoneCallConversation', actions: ['lambda:InvokeFunction'],
        resources: [`arn:${this.partition}:lambda:${this.region}:${this.account}:function:${typedCreatorName(classification)}`],
      }));
    }
    entryRole.addToPolicy(new iam.PolicyStatement({
      sid: 'TellTheDeploymentOfAVoicemail', actions: ['events:PutEvents'],
      resources: [`arn:${this.partition}:events:${this.region}:${this.account}:event-bus/default`],
      conditions: { StringEquals: { 'events:source': 'agentechelon.pstn-audio' } },
    }));

    // THE DISPATCHER: the application's endpoint, which invokes the phone entry and nothing else.
    const dispatcherRole = bounded('DispatcherRole');
    this.dispatcher = new lambdaNodeJs.NodejsFunction(this, 'Dispatcher', {
      entry: path.join(__dirname, '../../lambda/src/pstn-audio-dispatcher.ts'),
      handler: 'handler',
      functionName: pstnDispatcherName(),
      runtime: lambda.Runtime.NODEJS_20_X,
      timeout: cdk.Duration.seconds(25),
      memorySize: 256,
      role: dispatcherRole,
      environment: { PSTN_ENTRY_FUNCTION: pstnEntryName(classification) },
      bundling: { minify: false, forceDockerBundling: false },
    });
    dispatcherRole.addToPolicy(new iam.PolicyStatement({ sid: 'InvokeThePhoneEntry', actions: ['lambda:InvokeFunction'], resources: [this.entry.functionArn] }));
    this.dispatcher.addPermission('TheConfiguredApplicationOnly', {
      principal: new iam.ServicePrincipal('voiceconnector.chime.amazonaws.com'),
      action: 'lambda:InvokeFunction',
      sourceArn: smaArn,
      sourceAccount: this.account,
    });

    new cdk.CfnOutput(this, 'DispatcherArn', { value: this.dispatcher.functionArn, description: 'The endpoint scripts/pstn-audio-switch.mjs points the SIP media application at' });
    new cdk.CfnOutput(this, 'SipMediaApplicationArn', { value: smaArn });
  }
}
