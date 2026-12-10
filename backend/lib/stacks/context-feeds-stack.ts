/**
 * ContextFeedsStack (`<prefix>ContextFeeds`): the `context-feeds` capability (`lib/config/context-feeds.ts`).
 *
 * One function keeps every declared feed: each feed's table stream invokes it, and the deployment invokes it once per feed, so
 * a feed is current from its first deploy and after every change to its table (an event, never a poll: tenet D6). Its role:
 *  - reads each feed's stream and scans each feed's table, and nothing else of DynamoDB;
 *  - writes and deletes only under each rule's feed prefix and writes only each rule's digest part in the company bucket, and
 *    lists only those prefixes and each digest part's own key (so an absent part reads as absent). It reads no other company
 *    document and writes no other digest.
 */
import * as cdk from 'aws-cdk-lib';
import * as crypto from 'crypto';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as cr from 'aws-cdk-lib/custom-resources';
import { Construct } from 'constructs';
import { feedDigestKey, feedPrefix, type ContextFeed } from '../config/context-feeds';

export interface ContextFeedsStackProps extends cdk.StackProps {
  feeds: ContextFeed[];
  companyBucketName: string;
}

export class ContextFeedsStack extends cdk.Stack {
  public readonly syncFunction: lambda.IFunction;

  constructor(scope: Construct, id: string, props: ContextFeedsStackProps) {
    super(scope, id, props);
    const fn = new lambdaNodeJs.NodejsFunction(this, 'ContextFeedSync', {
      entry: 'lambda/src/context-feed.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      memorySize: 512,
      timeout: cdk.Duration.minutes(2),
      // ONE SYNC AT A TIME: two at once would write the same keys, and the later read of the table is the one to keep.
      reservedConcurrentExecutions: 1,
      bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
      environment: { CONTEXT_BUCKET: props.companyBucketName, CONTEXT_FEEDS: JSON.stringify(props.feeds) },
      description: 'Keeps each declared context feed: its table, by rule, as company context documents',
    });
    this.syncFunction = fn;
    const bucketArn = `arn:${this.partition}:s3:::${props.companyBucketName}`;
    const rules = props.feeds.flatMap((f) => f.rules.map((r) => ({ feed: f, rule: r })));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteOnlyEachFeedsOwnDocuments',
      actions: ['s3:PutObject', 's3:DeleteObject'],
      resources: rules.map(({ feed, rule }) => `${bucketArn}/${feedPrefix(rule.classification, feed.id)}*`),
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'WriteOnlyEachFeedsDigestPart',
      // READ TOO: a feed replaces its own lines of the part and keeps every other feed's.
      actions: ['s3:GetObject', 's3:PutObject'],
      resources: [...new Set(rules.map(({ rule }) => `${bucketArn}/${feedDigestKey(rule.classification)}`))],
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ListOnlyEachFeedsPrefix',
      actions: ['s3:ListBucket'],
      resources: [bucketArn],
      conditions: { StringLike: { 's3:prefix': rules.map(({ feed, rule }) => `${feedPrefix(rule.classification, feed.id)}*`) } },
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ListOnlyEachFeedsDigestPartKey',
      // A DIGEST PART NOT YET WRITTEN READS AS NoSuchKey only where the role may list its key: without this, S3 answers the first
      // feed's GET of the part with AccessDenied, which the sync does not take for an absent part, and the part is never written.
      // The prefix is the part's own key, exactly, so nothing else of the classification's context is listed.
      actions: ['s3:ListBucket'],
      resources: [bucketArn],
      conditions: { StringEquals: { 's3:prefix': [...new Set(rules.map(({ rule }) => feedDigestKey(rule.classification)))] } },
    }));
    fn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ScanEachFeedsTable',
      actions: ['dynamodb:Scan'],
      resources: props.feeds.map((f) => `arn:${this.partition}:dynamodb:${this.region}:${this.account}:table/${f.table}`),
    }));
    for (const feed of props.feeds) {
      // THE TABLE'S STREAM: a batch within half a minute is one sync, and a failing sync is retried twice, never forever.
      new lambda.EventSourceMapping(this, `Stream-${feed.id}`, {
        target: fn,
        eventSourceArn: feed.streamArn,
        startingPosition: lambda.StartingPosition.LATEST,
        batchSize: 100,
        maxBatchingWindow: cdk.Duration.seconds(30),
        retryAttempts: 2,
      });
      fn.addToRolePolicy(new iam.PolicyStatement({
        sid: `ReadTheStreamOf${feed.id.replace(/[^A-Za-z0-9]/g, '')}`,
        actions: ['dynamodb:DescribeStream', 'dynamodb:GetRecords', 'dynamodb:GetShardIterator'],
        resources: [feed.streamArn],
      }));
      // ONCE AT DEPLOY, and again whenever the feed's declaration changes.
      const declared = crypto.createHash('sha256').update(JSON.stringify(feed)).digest('hex').slice(0, 16);
      new cr.AwsCustomResource(this, `FirstSync-${feed.id}`, {
        onUpdate: {
          service: 'Lambda',
          action: 'invoke',
          parameters: { FunctionName: fn.functionName, InvocationType: 'Event', Payload: JSON.stringify({ feed: feed.id }) },
          physicalResourceId: cr.PhysicalResourceId.of(`${feed.id}@${declared}`),
        },
        policy: cr.AwsCustomResourcePolicy.fromStatements([new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [fn.functionArn] })]),
        installLatestAwsSdk: false,
      });
    }
    fn.addToRolePolicy(new iam.PolicyStatement({ sid: 'ListStreams', actions: ['dynamodb:ListStreams'], resources: ['*'] }));
  }
}
