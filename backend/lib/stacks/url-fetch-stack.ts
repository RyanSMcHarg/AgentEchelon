/**
 * UrlFetchStack (`<prefix>UrlFetch`): the `url-fetch` capability (DESIGN-URL-FETCH-TOOL section 2).
 *
 * One function, `UrlFetcher`, that reads a public web page a person linked, for the turn processors' `read_link` tool:
 *  - OUTSIDE ANY VPC, so the deployment's Aurora, its VPC endpoints and any peered network are not on its route;
 *  - ON A ROLE THAT HOLDS ONLY ITS OWN LOG GROUP: no S3, no DynamoDB, no SSM, no KMS, no `sts:AssumeRole`, no invoke. A
 *    complete bypass of every check reaches the public internet as a principal that can read and write nothing here;
 *  - RESERVED CONCURRENCY (`urlFetchConcurrency`, default 5), so a flood of fetches cannot take the account's concurrency;
 *  - BY A FIXED NAME (`CAPABILITY_RESOURCES.urlFetcher`), which each classification's processor is granted to invoke, and
 *    nothing else is.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodeJs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';
import { CAPABILITY_RESOURCES } from './agent-classification-common';

export class UrlFetchStack extends cdk.Stack {
  public readonly fetcher: lambda.IFunction;

  constructor(scope: Construct, id: string, props: cdk.StackProps) {
    super(scope, id, props);
    const functionName = CAPABILITY_RESOURCES.urlFetcher;
    const logGroup = new logs.LogGroup(this, 'UrlFetcherLogs', {
      logGroupName: `/aws/lambda/${functionName}`,
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // NO MANAGED POLICY, NOT EVEN THE BASIC EXECUTION ROLE (which writes any log group): its own log group, and that alone.
    const role = new iam.Role(this, 'UrlFetcherRole', {
      assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
      description: 'The link fetcher: its own log group and nothing else (DESIGN-URL-FETCH-TOOL section 2)',
    });
    role.addToPolicy(new iam.PolicyStatement({
      sid: 'OwnLogGroupOnly',
      actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
      resources: [logGroup.logGroupArn],
    }));
    this.fetcher = new lambdaNodeJs.NodejsFunction(this, 'UrlFetcher', {
      functionName,
      entry: 'lambda/src/url-fetcher.ts',
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_20_X,
      role,
      logGroup,
      memorySize: 256,
      // The fetch's own bound is 10 seconds; the function's is 15.
      timeout: cdk.Duration.seconds(15),
      reservedConcurrentExecutions: Number(this.node.tryGetContext('urlFetchConcurrency') ?? 5),
      bundling: { minify: false, forceDockerBundling: false, externalModules: ['@aws-sdk/*'] },
      description: 'Reads one public web page a person linked, for read_link: its own log group and nothing else',
    });
  }
}
