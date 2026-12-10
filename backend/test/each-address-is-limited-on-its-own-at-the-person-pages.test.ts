/**
 * THE PERSON PAGES LIMIT EACH ADDRESS ON ITS OWN (`PersonPagesApi`, `lib/constructs/person-pages-api.ts`).
 *
 * The pages a person's browser opens with no session (a vendor link started from a Slack app home) were on PersonApi, an HTTP API,
 * whose route throttle every caller shares and which takes no AWS WAF: one address flooding a page held it shut for everyone. They are
 * served by a regional REST API whose stage carries an AWS WAF web ACL with a per-address rate rule, so an address past its count is
 * refused before the stage throttle is reached, and the API has no endpoint the web ACL does not stand in front of.
 */
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { PERSON_PAGES_PER_ADDRESS, PERSON_PAGES_THROTTLE, PersonPagesApi } from '../lib/constructs/person-pages-api';
import type { RouteSpec } from '../lib/constructs/http-api';
import { PERSON_PAGES_STAGE, VENDOR_OFFER_PATH, VENDOR_RETURN_PATH, VENDOR_SIGNED_IN_PATH } from '../lib/config/connectors';

const ENV = { account: '111122223333', region: 'us-east-1' };

function build(routes: (fn: lambda.IFunction) => RouteSpec[]): { stack: cdk.Stack; pages: PersonPagesApi } {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = new cdk.Stack(app, 'AgentEchelonPersonApi', { env: ENV });
  const fn = lambda.Function.fromFunctionArn(stack, 'VendorAccountLinkRoutes', 'arn:aws:lambda:us-east-1:111122223333:function:link-routes');
  const pages = new PersonPagesApi(stack, 'PersonPages', { apiName: 'agent-echelon-person-pages', description: 'pages', routes: routes(fn) });
  return { stack, pages };
}

const PAGES = (fn: lambda.IFunction): RouteSpec[] => [VENDOR_OFFER_PATH, VENDOR_SIGNED_IN_PATH, VENDOR_RETURN_PATH]
  .map((path) => ({ api: 'pages', method: 'GET', path, handler: fn, capability: 'core' }));

describe('the person pages limit each address on its own, in front of every request', () => {
  const { stack, pages } = build(PAGES);
  const t = Template.fromStack(stack);

  it('serves each page on a regional REST API with no authorizer, its handler named, under its stage', () => {
    t.hasResourceProperties('AWS::ApiGateway::RestApi', { Name: 'agent-echelon-person-pages', EndpointConfiguration: { Types: ['REGIONAL'] } });
    const methods = Object.values(t.findResources('AWS::ApiGateway::Method'));
    expect(methods).toHaveLength(3);
    for (const m of methods) expect(m.Properties).toMatchObject({ HttpMethod: 'GET', AuthorizationType: 'NONE', OperationName: 'VendorAccountLinkRoutes', Integration: { Type: 'AWS_PROXY' } });
    t.hasResourceProperties('AWS::ApiGateway::Stage', {
      StageName: PERSON_PAGES_STAGE,
      MethodSettings: Match.arrayWith([Match.objectLike({ HttpMethod: '*', ResourcePath: '/*', ThrottlingRateLimit: PERSON_PAGES_THROTTLE.rate, ThrottlingBurstLimit: PERSON_PAGES_THROTTLE.burst })]),
    });
    // NO ACCOUNT-WIDE CLOUDWATCH ROLE is created or changed by the pages.
    expect(t.findResources('AWS::ApiGateway::Account')).toEqual({});
    expect(stack.resolve(pages.url)).toEqual({ 'Fn::Join': ['', ['https://', { Ref: expect.stringMatching(/^PersonPagesApi/) }, '.execute-api.us-east-1.', { Ref: 'AWS::URLSuffix' }, `/${PERSON_PAGES_STAGE}`]] });
  });

  it('associates a regional web ACL with the stage itself, whose per-address rule answers 429 past its count in five minutes', () => {
    const acl = Object.values(t.findResources('AWS::WAFv2::WebACL'));
    expect(acl).toHaveLength(1);
    expect(acl[0].Properties).toMatchObject({ Scope: 'REGIONAL', DefaultAction: { Allow: {} } });
    const rules = acl[0].Properties.Rules as Array<Record<string, any>>;
    expect(rules.find((r) => r.Name === 'PerAddress')).toMatchObject({
      Statement: { RateBasedStatement: { Limit: PERSON_PAGES_PER_ADDRESS, EvaluationWindowSec: 300, AggregateKeyType: 'IP' } },
      Action: { Block: { CustomResponse: { ResponseCode: 429, ResponseHeaders: [{ Name: 'Retry-After', Value: '300' }] } } },
    });
    expect(rules.map((r) => r.Statement.ManagedRuleGroupStatement?.Name).filter(Boolean).sort()).toEqual(['AWSManagedRulesAmazonIpReputationList', 'AWSManagedRulesKnownBadInputsRuleSet']);
    const assoc = Object.values(t.findResources('AWS::WAFv2::WebACLAssociation'));
    expect(assoc).toHaveLength(1);
    const stageId = Object.keys(t.findResources('AWS::ApiGateway::Stage'))[0];
    expect(JSON.stringify(assoc[0].Properties.ResourceArn)).toContain(`"${stageId}"`);
    expect(JSON.stringify(assoc[0].Properties.ResourceArn)).toContain('/restapis/');
  });

  it('DENY: no rule keeps sampled requests, which would store the single-use tokens a page carries in its query', () => {
    const acl = Object.values(t.findResources('AWS::WAFv2::WebACL'))[0].Properties;
    const configs = [acl.VisibilityConfig, ...(acl.Rules as Array<{ VisibilityConfig: unknown }>).map((r) => r.VisibilityConfig)] as Array<{ SampledRequestsEnabled: boolean }>;
    expect(configs.every((c) => c.SampledRequestsEnabled === false)).toBe(true);
  });

  it('says an address held to its limit to the admins, from the per-address rule\'s own count', () => {
    const rate = (Object.values(t.findResources('AWS::WAFv2::WebACL'))[0].Properties.Rules as Array<Record<string, any>>).find((r) => r.Name === 'PerAddress')!;
    const alarm = Object.values(t.findResources('AWS::CloudWatch::Alarm'))[0];
    expect(alarm.Properties).toMatchObject({ Namespace: 'AWS/WAFV2', MetricName: 'BlockedRequests', Threshold: 0, ComparisonOperator: 'GreaterThanThreshold' });
    expect(alarm.Properties.Dimensions).toEqual(expect.arrayContaining([{ Name: 'Rule', Value: rate.VisibilityConfig.MetricName }, { Name: 'Region', Value: 'us-east-1' }]));
    expect(alarm.Properties.AlarmActions).toHaveLength(1);
    expect(alarm.Properties.OKActions).toHaveLength(1);
  });

  it('grants API Gateway the handler\'s invoke once per page, each on its own method and path of this stage alone', () => {
    const perms = Object.values(t.findResources('AWS::Lambda::Permission')).filter((p) => p.Properties.Principal === 'apigateway.amazonaws.com');
    const tails = perms.map((p) => {
      const arn = JSON.stringify(p.Properties.SourceArn);
      expect(arn).toContain('PersonPagesApiDeploymentStagepages');
      return /"(\/GET\/[^"]+)"/.exec(arn)?.[1];
    }).sort();
    expect(tails).toEqual(['/GET/connectors/*/link/offer', '/GET/connectors/*/link/return', '/GET/connectors/*/link/signed-in']);
  });
});

describe('DENY: a page carries no session and takes the per-address limit, not a throttle of its own', () => {
  it.each([
    ['an edge-authorized page', (fn: lambda.IFunction) => [{ ...PAGES(fn)[0], auth: 'person' as const }]],
    ['an IAM page', (fn: lambda.IFunction) => [{ ...PAGES(fn)[0], auth: 'iam' as const }]],
    ['a page with its own throttle', (fn: lambda.IFunction) => [{ ...PAGES(fn)[0], throttle: { rate: 1000, burst: 2000 } }]],
    ['a PersonApi route', (fn: lambda.IFunction) => [{ ...PAGES(fn)[0], api: 'person' as const }]],
    ['a route declared twice', (fn: lambda.IFunction) => [PAGES(fn)[0], PAGES(fn)[0]]],
  ])('%s is refused at synth', (_why, routes) => {
    expect(() => build(routes as (fn: lambda.IFunction) => RouteSpec[])).toThrow();
  });
});
