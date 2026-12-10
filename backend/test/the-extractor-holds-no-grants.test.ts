/**
 * THE EXTRACTOR HOLDS NO GRANTS (integrated edition PLAN, Phase 4a; DESIGN-CONNECTOR-PERSON-MESSAGES 6.2 and section 8). Synthesized.
 *
 * The one function that reads a verified vendor body for its words runs under a role whose only policy is its logs, bounded by its
 * logs alone, so a flaw in reading a body reaches no credential, no table, no secret and no person. Only the vend may invoke it.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { BUNDLING_STACKS } from 'aws-cdk-lib/cx-api';
import { ConnectorsStack } from '../lib/stacks/connectors-stack';

type Res = { Type: string; Properties: any };
const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);

const app = new cdk.App({ context: { [BUNDLING_STACKS]: [], capabilities: ['connectors'], connectors: [{ id: 'slack-premium', vendor: 'slack', slack: { classification: 'premium', teamIds: ['T0STRATUM'], appIds: ['A0OPS'] } }] } });
const stack = new ConnectorsStack(app, 'Connectors', {
  env: { account: '111122223333', region: 'us-east-1' }, appInstanceArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/test', selfPoolId: 'us-east-1_Self',
  identities: { tableName: 'Identities', tableArn: 'arn:aws:dynamodb:us-east-1:111122223333:table/Identities' },
  offboardingRoleArn: 'arn:aws:iam::111122223333:role/offboarding',
});
const res = Template.fromStack(stack).toJSON().Resources as Record<string, Res>;
const extractorRole = Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith('PersonExtractorRolepremium'))!;

describe('the extractor', () => {
  it('holds its logs and nothing else: no inline policy, no attached policy but the basic execution role', () => {
    const role = res[extractorRole].Properties;
    expect(role.Policies).toBeUndefined();
    expect(Object.values(res).filter((r) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && list(r.Properties.Roles).some((x: any) => x?.Ref === extractorRole))).toEqual([]);
    expect(JSON.stringify(role.ManagedPolicyArns)).toContain('AWSLambdaBasicExecutionRole');
    expect(list(role.ManagedPolicyArns)).toHaveLength(1);
  });

  it('is bounded to its logs alone', () => {
    const boundary = list(res[res[extractorRole].Properties.PermissionsBoundary.Ref].Properties.PolicyDocument.Statement);
    expect(boundary.flatMap((s: any) => list(s.Action)).every((a: string) => a.startsWith('logs:'))).toBe(true);
  });

  it('is invoked by the vend alone', () => {
    const extractorFn = Object.keys(res).find((id) => res[id].Type === 'AWS::Lambda::Function' && id.startsWith('PersonExtractorpremium'))!;
    const invokers = Object.keys(res).filter((k) => res[k].Type === 'AWS::IAM::Role' && list(res[k].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement))
      .some((s: any) => s.Effect !== 'Deny' && list(s.Action).includes('lambda:InvokeFunction') && JSON.stringify(s.Resource).includes(extractorFn)));
    expect(invokers).toHaveLength(1);
    expect(invokers[0]).toMatch(/^PersonVendRolepremium/);
  });
});
