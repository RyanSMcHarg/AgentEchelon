/**
 * A ROUTER GRANT ON A FUNCTION VERSION IS INSIDE ITS BOUNDARY ONLY BESIDE ITS NAMED ALIAS, ON A FUNCTION TAGGED AS THIS ROUTER'S TARGET.
 *
 * Lambda authorizes a call through an alias against the version behind it too, so the Connectors stack grants the router each
 * sender's `router` alias and the version behind it, and tags the sender as the router's target (refused on dev without them,
 * 2026-12-01). `routerGrantsOutsideTheBoundary` admits such a version only when the same statement grants that function's alias as a
 * named target and the function carries this router's tag; a version alone, or one of an untagged function, is refused at synth.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { routerGrantsOutsideTheBoundary, tagRouterTarget, type RouterReach } from '../lib/constructs/router-boundary';

const ENV = { account: '123456789012', region: 'us-east-1' };
const SENDER = 'ae-connector-sender-pd';

function build(opts: { withAlias: boolean; tagged: boolean }): string[] {
  const app = new cdk.App();
  const routerStack = new cdk.Stack(app, 'Router', { env: ENV });
  const role = new iam.Role(routerStack, 'Router', { roleName: 'ae-router-premium', assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
  const other = new cdk.Stack(app, 'Connectors', { env: ENV });
  const fn = new lambda.Function(other, 'Sender', { functionName: SENDER, runtime: lambda.Runtime.NODEJS_20_X, handler: 'index.handler', code: lambda.Code.fromInline('exports.handler=async()=>({})') });
  if (opts.tagged) tagRouterTarget(fn, 'premium');
  const alias = `arn:aws:lambda:us-east-1:123456789012:function:${SENDER}:router`;
  new iam.ManagedPolicy(other, 'Grants', {
    roles: [iam.Role.fromRoleName(other, 'R', 'ae-router-premium')],
    statements: [new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [...(opts.withAlias ? [alias] : []), fn.currentVersion.functionArn] })],
  });
  const reach: RouterReach = {
    classification: 'premium', appInstanceArn: 'arn:aws:chime:us-east-1:123456789012:app-instance/x', appInstances: 'arn:aws:chime:us-east-1:123456789012:app-instance/*',
    serviceAdminArn: 'arn:aws:chime:us-east-1:123456789012:app-instance/x/user/ae-admin', channelClassifications: ['premium'], tagged: [],
    invokes: ['arn:aws:lambda:us-east-1:123456789012:function:ae-connector-sender-*:router'],
    routerPattern: 'arn:aws:lambda:us-east-1:123456789012:function:Router*-AgentHandler*', routerTags: { classification: 'premium' },
    self: 'arn:aws:lambda:us-east-1:123456789012:function:Router-AgentHandler', passes: [], secrets: [], parameterWrites: [],
    identitiesTableArn: 'arn:aws:dynamodb:us-east-1:123456789012:table/Identities',
  } as RouterReach;
  // Tags are applied at synth, as they are when the app's own validation runs this check.
  app.synth();
  return routerGrantsOutsideTheBoundary(role, reach);
}

describe('a router grant on a function version', () => {
  it('is inside the boundary beside its named alias, on a function tagged as this router\'s target', () => {
    expect(build({ withAlias: true, tagged: true })).toEqual([]);
  });

  it('REFUSES a version granted without its named alias beside it', () => {
    expect(build({ withAlias: false, tagged: true }).join('\n')).toMatch(/version granted without its named alias/);
  });

  it('REFUSES a version of a function not tagged as this router\'s target', () => {
    expect(build({ withAlias: true, tagged: false }).join('\n')).toMatch(/function version whose function is tagged ae-router-target=\(none\)/);
  });
});
