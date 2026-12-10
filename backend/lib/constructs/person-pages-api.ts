/**
 * THE PERSON PAGES (`PersonPagesApi`): the pages a person's browser opens with no session, each one's single-use token its credential,
 * on a regional REST API with AWS WAF in front of it.
 *
 * An HTTP API throttles a route for every caller at once and takes no AWS WAF, so one address flooding an unauthenticated route there
 * holds it shut for everyone. Here AWS WAF counts each address on its own, before the gateway's throttle or any handler: an address
 * past `PERSON_PAGES_PER_ADDRESS` requests in five minutes is answered 429 until its rate falls, and the stage's throttle is left to
 * the rest. The web ACL is associated with the stage itself, and the API has no other endpoint, so no request reaches a page without
 * passing it.
 *
 * Its rules: Amazon's IP reputation list, the known-bad-inputs group, and the per-address rate. No rule keeps sampled requests, so the
 * tokens a page's query carries are never stored by AWS WAF. A per-address refusal is said to the admins (`alarmToAdmins`).
 *
 * The handlers are payload format 1.0 (`APIGatewayProxyEvent`) on either API, so a route moves here with no handler change. The stage
 * is in the URL (`PERSON_PAGES_STAGE`), which a redirect a vendor declares carries (`surfaceRedirectUriError`).
 */
import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as wafv2 from 'aws-cdk-lib/aws-wafv2';
import { Construct } from 'constructs';
import { PERSON_PAGES_STAGE } from '../config/connectors';
import { alarmToAdmins } from './admin-alarm-action';
import { routeKeyOf, type RouteSpec } from './http-api';

/** Requests one address may make to the pages in five minutes. A link is three pages, so a shared office address still links fifty people at once. */
export const PERSON_PAGES_PER_ADDRESS = 150;
/** The stage's throttle, shared by every address that is within its own limit. */
export const PERSON_PAGES_THROTTLE = { rate: 25, burst: 50 } as const;
/** AWS WAF's window for the per-address count, in seconds. */
const WINDOW_SECONDS = 300;

export interface PersonPagesApiProps {
  apiName: string;
  description: string;
  /** Every page route, each `api: 'pages'`. */
  routes: readonly RouteSpec[];
}

export class PersonPagesApi extends Construct {
  readonly api: apigateway.RestApi;
  readonly webAcl: wafv2.CfnWebACL;
  /** The base URL, the stage included, with no trailing slash. */
  readonly url: string;

  constructor(scope: Construct, id: string, props: PersonPagesApiProps) {
    super(scope, id);
    const seen = new Set<string>();
    for (const r of props.routes) {
      const key = routeKeyOf(r);
      if (r.api !== 'pages') throw new Error(`${props.apiName}: ${key} is not a page route`);
      if (r.auth && r.auth !== 'none') throw new Error(`${props.apiName}: ${key} is a page, which carries no session; its token is its credential`);
      if (r.throttle) throw new Error(`${props.apiName}: ${key} declares its own throttle; a page takes the per-address limit and the pages' throttle`);
      if (seen.has(key)) throw new Error(`${props.apiName}: the route ${key} is declared twice; a route is served by one handler`);
      if (!r.path.startsWith('/')) throw new Error(`${props.apiName}: the route ${key} is not a path from the API root`);
      seen.add(key);
    }
    const stack = cdk.Stack.of(this);

    this.api = new apigateway.RestApi(this, 'Api', {
      restApiName: props.apiName,
      description: props.description,
      endpointConfiguration: { types: [apigateway.EndpointType.REGIONAL] },
      // No account-wide CloudWatch role: each request is logged by AWS WAF's metrics and the handler's own log.
      cloudWatchRole: false,
      deployOptions: {
        stageName: PERSON_PAGES_STAGE,
        throttlingRateLimit: PERSON_PAGES_THROTTLE.rate,
        throttlingBurstLimit: PERSON_PAGES_THROTTLE.burst,
        metricsEnabled: true,
      },
    });

    // ONE INVOKE PERMISSION PER PAGE, each naming its own method and path on this stage: the handler is in its own stack, so it is bound
    // through a handle here, and the permission is written in this stack rather than the handler's, which deploys first.
    const integrations = new Map<lambda.IFunction, apigateway.LambdaIntegration>();
    for (const r of props.routes) {
      let integration = integrations.get(r.handler);
      if (!integration) {
        const handle = lambda.Function.fromFunctionAttributes(this, `Handler${integrations.size}`, { functionArn: r.handler.functionArn, sameEnvironment: true });
        integration = new apigateway.LambdaIntegration(handle, { proxy: true, allowTestInvoke: false });
        integrations.set(r.handler, integration);
      }
      // THE HANDLER'S CONSTRUCT NAMES THE METHOD, so the route reference finds the function behind each page.
      this.api.root.resourceForPath(r.path).addMethod(r.method, integration, { authorizationType: apigateway.AuthorizationType.NONE, operationName: r.handler.node.id });
    }

    // NO RULE KEEPS SAMPLED REQUESTS: a page's query carries its single-use token.
    const vis = (metricName: string): wafv2.CfnWebACL.VisibilityConfigProperty => ({ cloudWatchMetricsEnabled: true, metricName, sampledRequestsEnabled: false });
    const perAddressMetric = `${stack.stackName}-PersonPagesPerAddress`;
    const aclName = `${stack.stackName}-PersonPages`;
    this.webAcl = new wafv2.CfnWebACL(this, 'WebAcl', {
      name: aclName,
      scope: 'REGIONAL',
      description: 'The person pages: a per-address limit, Amazon IP reputation and known bad inputs',
      defaultAction: { allow: {} },
      visibilityConfig: vis(`${stack.stackName}-PersonPages`),
      rules: [
        ...['AWSManagedRulesAmazonIpReputationList', 'AWSManagedRulesKnownBadInputsRuleSet'].map((name, priority) => ({
          name, priority, statement: { managedRuleGroupStatement: { vendorName: 'AWS', name } }, overrideAction: { none: {} }, visibilityConfig: vis(`${stack.stackName}-${name}`),
        })),
        {
          name: 'PerAddress',
          priority: 2,
          statement: { rateBasedStatement: { limit: PERSON_PAGES_PER_ADDRESS, evaluationWindowSec: WINDOW_SECONDS, aggregateKeyType: 'IP' } },
          action: { block: { customResponse: { responseCode: 429, responseHeaders: [{ name: 'Retry-After', value: String(WINDOW_SECONDS) }] } } },
          visibilityConfig: vis(perAddressMetric),
        },
      ],
    });
    const association = new wafv2.CfnWebACLAssociation(this, 'WebAclAssociation', { resourceArn: this.api.deploymentStage.stageArn, webAclArn: this.webAcl.attrArn });
    association.node.addDependency(this.api.deploymentStage);

    // AN ADDRESS HELD TO ITS LIMIT IS SAID TO THE ADMINS, when it starts and when it ends.
    const alarm = new cloudwatch.Alarm(this, 'PerAddressAlarm', {
      alarmName: `${stack.stackName}-person-pages-per-address`,
      alarmDescription: 'An address was refused by the person pages\' per-address limit (AWS WAF): someone is opening link pages faster than a person does',
      metric: new cloudwatch.Metric({
        namespace: 'AWS/WAFV2', metricName: 'BlockedRequests', statistic: 'Sum', period: cdk.Duration.minutes(5),
        dimensionsMap: { WebACL: aclName, Region: stack.region, Rule: perAddressMetric },
      }),
      threshold: 0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods: 1,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    alarmToAdmins(alarm, 'PersonPagesAlarm', 'Person pages');

    this.url = `https://${this.api.restApiId}.execute-api.${stack.region}.${stack.urlSuffix}/${PERSON_PAGES_STAGE}`;
  }
}
