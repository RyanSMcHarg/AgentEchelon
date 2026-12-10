/**
 * A FAN-OUT LEAF CANNOT ACT, AND THE COORDINATOR REACHES ONLY ITS OWN CLASSIFICATION (DESIGN-MULTI-AGENT-STRANDS-RUNTIME
 * sections 3, 7 and 9), asserted on the synthesized classification stack.
 *
 * - The coordinator runs Node 22 with no retry and an on-failure destination, and recovery has an alarm.
 * - Every new role carries a permissions boundary; the coordinator's own reaches its record, its reply's analytics row
 *   and its own classification's vend and processor (by exact ARN, and by tag), and denies acting as anyone.
 * - The leaf's grant edges grant no Amazon Chime SDK action, no invoke, no event, no email, no write.
 * - DENY, by policy: the acting role's boundary denies a `leaf`-tagged session every action outside its reads (so Chime
 *   messaging, a connector sender's or another processor's invoke, PutEvents and SES are refused); a leaf's model edge
 *   names that model's ARNs alone, so an out-of-version model is refused; and the boundary's S3 reach is this
 *   classification's context alone, so another classification's context is refused.
 */
import * as cdk from 'aws-cdk-lib';
import { Template, Match } from 'aws-cdk-lib/assertions';
import { assistantsOf } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { LEAF_ALLOWED_ACTIONS } from '../lambda/src/lib/fan-out-leaf-session';
import { fanOutEnv } from '../lambda/src/lib/fan-out-dispatch';

type Resources = Record<string, { Type: string; Properties: Record<string, any>; DependsOn?: unknown }>;
let resources: Resources;
let template: Template;

beforeAll(() => {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = assistantsOf('premium')(app, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
  template = Template.fromStack(stack);
  resources = (template.toJSON() as { Resources: Resources }).Resources;
});

const byType = (t: string) => Object.entries(resources).filter(([, r]) => r.Type === t);
const fnsByHandler = (handler: string) => byType('AWS::Lambda::Function').filter(([id, r]) => id.startsWith('FanOut') && r.Properties.Handler === `index.${handler}`);
const statementsOf = (r: { Properties: Record<string, any> }) => (r.Properties.PolicyDocument?.Statement ?? []) as any[];
const actionsOf = (s: any): string[] => [].concat(s.Action ?? []);

describe('the coordinator and its recovery', () => {
  it('the coordinator runs Node 22, retries nothing and sends a failure to recovery, which has an alarm', () => {
    const [[coordId, coord]] = fnsByHandler('handler');
    const [[recId, rec]] = fnsByHandler('recover');
    expect(coord.Properties.Runtime).toBe('nodejs22.x');
    expect(rec.Properties.Runtime).toBe('nodejs22.x');
    const config = byType('AWS::Lambda::EventInvokeConfig').find(([, r]) => r.Properties.FunctionName?.Ref === coordId)![1];
    expect(config.Properties.MaximumRetryAttempts).toBe(0);
    expect(JSON.stringify(config.Properties.DestinationConfig.OnFailure.Destination)).toContain(recId);
    template.hasResourceProperties('AWS::CloudWatch::Alarm', { AlarmName: Match.stringLikeRegexp('fan-out-recovered$') });
  });

  it("the processor stays on its own runtime, is told the table, and derives the coordinator's fixed name from its own env", () => {
    const processor = byType('AWS::Lambda::Function').find(([id]) => id.startsWith('AsyncProcessor'))![1];
    expect(processor.Properties.Runtime).toBe('nodejs20.x');
    const vars = processor.Properties.Environment.Variables as Record<string, unknown>;
    expect(Object.keys(vars)).toContain('FAN_OUT_TABLE');
    expect(JSON.stringify(vars)).not.toMatch(/FanOutCoordinator/);
    const [[, coord]] = fnsByHandler('handler');
    expect(fanOutEnv({ ...vars, FAN_OUT_TABLE: 't' } as never)?.coordinator).toBe(coord.Properties.FunctionName);
  });

  it('the coordinator and recovery invoke their own vend and processor by exact unqualified ARN, on the router-target tag too', () => {
    const fnIds = byType('AWS::Lambda::Function').filter(([id]) => /^(AssistantVend|AsyncProcessor)[0-9A-F]{8}$/.test(id)).map(([id]) => id).sort();
    expect(fnIds.length).toBe(2);
    for (const prefix of ['FanOutFanOutCoordinatorRole', 'FanOutFanOutRecoveryRole']) {
      const policies = byType('AWS::IAM::Policy').filter(([, r]) => JSON.stringify(r.Properties.Roles).includes(prefix));
      // The coordinator's role also invokes recovery, its on-failure destination; this statement is the one that reaches outside.
      const invokes = policies.flatMap(([, r]) => statementsOf(r)).filter((x) => x.Sid === 'InvokeItsVendAndProcessor');
      expect(invokes.length).toBe(1);
      expect([].concat(invokes[0].Resource).map((r: any) => r['Fn::GetAtt']?.[0]).sort()).toEqual(fnIds);
      expect(invokes[0].Condition.StringEquals['aws:ResourceTag/ae-router-target']).toMatch(/\/premium$/);
    }
  });

  it('the record is an on-demand table keyed by the fan-out alone, aging out by TTL', () => {
    const table = byType('AWS::DynamoDB::Table').find(([id]) => id.startsWith('FanOutFanOutTable'))![1];
    expect(table.Properties.KeySchema).toEqual([{ AttributeName: 'fanOutId', KeyType: 'HASH' }]);
    expect(table.Properties.BillingMode).toBe('PAY_PER_REQUEST');
    expect(table.Properties.TimeToLiveSpecification).toEqual({ AttributeName: 'ttl', Enabled: true });
  });
});

describe('every new role carries a boundary', () => {
  it('the coordinator\'s role is bounded, and its boundary reaches only its own classification and denies acting as anyone', () => {
    const [[, role]] = byType('AWS::IAM::Role').filter(([id]) => id.startsWith('FanOutFanOutCoordinatorRole'));
    expect(role.Properties.PermissionsBoundary).toBeDefined();
    const boundaryId = role.Properties.PermissionsBoundary.Ref;
    const boundary = statementsOf(resources[boundaryId]);
    const invoke = boundary.find((s) => s.Sid === 'BoundaryItsOwnClassificationsVendAndProcessor');
    expect(invoke.Condition.StringEquals['aws:ResourceTag/ae-router-target']).toMatch(/\/premium$/);
    const deny = boundary.find((s) => s.Sid === 'BoundaryNeverActsAsAnyone');
    expect(deny.Effect).toBe('Deny');
    expect(actionsOf(deny)).toEqual(expect.arrayContaining(['chime:*', 'sts:AssumeRole', 'events:PutEvents', 'ses:*', 'execute-api:Invoke']));
  });

  it("a failed run reaches recovery: the coordinator's boundary and its role both allow invoking recovery by its exact name", () => {
    const [[, rec]] = fnsByHandler('recover');
    const recoveryName = rec.Properties.FunctionName as string;
    expect(typeof recoveryName).toBe('string');
    const [[, role]] = byType('AWS::IAM::Role').filter(([id]) => id.startsWith('FanOutFanOutCoordinatorRole'));
    const boundary = statementsOf(resources[role.Properties.PermissionsBoundary.Ref]);
    const allow = boundary.find((s) => s.Sid === 'BoundaryItsOwnRecovery');
    expect(allow.Effect).toBe('Allow');
    expect(actionsOf(allow)).toEqual(['lambda:InvokeFunction']);
    expect(JSON.stringify(allow.Resource)).toContain(`:function:${recoveryName}`);
    expect(allow.Resource).not.toContain('*');
    // The role's own allow, which the on-failure destination adds.
    const [[recId]] = fnsByHandler('recover');
    const rolePolicies = byType('AWS::IAM::Policy').filter(([, r]) => JSON.stringify(r.Properties.Roles).includes('FanOutFanOutCoordinatorRole'));
    const roleInvokes = rolePolicies.flatMap(([, r]) => statementsOf(r)).filter((s) => actionsOf(s).includes('lambda:InvokeFunction'));
    expect(JSON.stringify(roleInvokes)).toContain(recId);
  });
});

describe('a leaf session can act on nothing', () => {
  const boundary = () => {
    const [[, b]] = byType('AWS::IAM::ManagedPolicy').filter(([, r]) => /AssistantActingBoundary-premium$/.test(String(r.Properties.ManagedPolicyName)));
    return statementsOf(b);
  };

  it('DENY: the acting boundary denies a leaf-tagged session every action but its model and reads', () => {
    const s = boundary().find((x) => x.Sid === 'BoundaryALeafSessionActsOnNothing');
    expect(s.Effect).toBe('Deny');
    expect(s.Condition).toEqual({ StringEquals: { 'aws:PrincipalTag/leaf': 'true' } });
    expect([].concat(s.NotAction).sort()).toEqual([...LEAF_ALLOWED_ACTIONS].sort());
    for (const refused of ['chime:SendChannelMessage', 'chime:UpdateChannelMessage', 'chime:CreateChannelMembership', 'lambda:InvokeFunction', 'events:PutEvents', 'ses:SendEmail', 'execute-api:Invoke', 'dynamodb:PutItem', 's3:PutObject']) {
      expect([].concat(s.NotAction)).not.toContain(refused);
    }
  });

  it('the edges a leaf may carry grant no messaging, no invoke, no event, no email and no write', () => {
    const edges = byType('AWS::IAM::ManagedPolicy').filter(([, r]) => /AssistantGrant-premium-(models-(?!all|cn)[a-z0-9_]+|context|platform|telemetry)$/.test(String(r.Properties.ManagedPolicyName)));
    expect(edges.length).toBeGreaterThan(3);
    for (const [, e] of edges) {
      for (const s of statementsOf(e)) {
        for (const a of actionsOf(s)) expect(a).toMatch(/^(bedrock:InvokeModel|bedrock:InvokeModelWithResponseStream|s3:GetObject|s3:ListBucket|cloudwatch:)/);
        expect(s.NotAction).toBeUndefined();
      }
    }
  });

  it('DENY: a leaf\'s model edge names that model alone, so a model outside the version\'s set is refused', () => {
    const haiku = byType('AWS::IAM::ManagedPolicy').find(([, r]) => /AssistantGrant-premium-models-haiku$/.test(String(r.Properties.ManagedPolicyName)));
    expect(haiku).toBeDefined();
    const resourcesNamed = statementsOf(haiku![1]).flatMap((s) => [].concat(s.Resource)).map((r) => JSON.stringify(r));
    expect(resourcesNamed.length).toBeGreaterThan(0);
    for (const r of resourcesNamed) expect(r).toMatch(/haiku/);
  });

  it('DENY: the boundary\'s S3 reach of company context is this classification\'s, so another classification\'s context is refused', () => {
    const s3 = boundary().filter((s) => s.Effect === 'Allow' && actionsOf(s).some((a) => a.startsWith('s3:')));
    const named = JSON.stringify(s3);
    expect(named).toMatch(/context\/premium/);
    for (const other of ['context/basic/', 'context/standard/', 'context/guest/']) {
      // A classification this one grants (premium reads basic and standard) appears; one it does not grant never does.
      if (other === 'context/guest/') expect(named).not.toContain(other);
    }
    expect(named).not.toMatch(/"arn:aws:s3:::\*\/context\/\*"/);
  });
});
