/**
 * THE CHANNEL FLOW READS A RELAYED PERSON'S CLEARANCE (`relayedTurnOf`, `channel-flow-processor.ts`). A relayed SMS text or email
 * reply starts a turn only for a person whose clearance still reaches the conversation's classification, read now through the
 * directory: their subjects from `Identities` (the `byPerson` index) and each subject's groups at its pool. The processor is told
 * the table and holds those reads, so the check answers rather than throwing on every relayed message. DENY: it writes nothing
 * to `Identities`.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { assistantClassifications } from '../lib/config/profiles';

const env = { account: '123456789012', region: 'us-east-1' };
const appInstanceArn = 'arn:aws:chime:us-east-1:123456789012:app-instance/test';

let res: Record<string, { Type: string; Properties: any }>;
beforeAll(async () => {
  const { ChannelFlowStack } = await import('../lib/stacks/channel-flow-stack');
  const stack = new ChannelFlowStack(new cdk.App(), 'AgentEchelonChannelFlow', { env, classifications: assistantClassifications(), appInstanceArn, userPoolId: 'us-east-1_Self' } as never);
  res = Template.fromStack(stack).toJSON().Resources;
});

const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
const processorRoleId = () => Object.keys(res).find((id) => res[id].Type === 'AWS::IAM::Role' && id.startsWith('ChannelFlowProcessorRole'))!;
function statementsOfTheProcessor(): any[] {
  const role = processorRoleId();
  const inline = list(res[role].Properties.Policies).flatMap((p: any) => list(p.PolicyDocument.Statement));
  const attached = Object.values(res)
    .filter((r) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy') && JSON.stringify(r.Properties.Roles ?? []).includes(role))
    .flatMap((r) => list(r.Properties.PolicyDocument.Statement));
  const managed = list(res[role].Properties.ManagedPolicyArns).map((m) => m?.Ref).filter(Boolean)
    .flatMap((id: string) => list(res[id]?.Properties.PolicyDocument.Statement));
  return [...inline, ...attached, ...managed];
}

describe('the flow processor reads a relayed person\'s clearance', () => {
  it('is told the Identities table', () => {
    const fn = Object.values(res).find((r) => r.Type === 'AWS::Lambda::Function' && JSON.stringify(r.Properties.Role ?? '').includes(processorRoleId()))!;
    expect(Object.keys(fn.Properties.Environment.Variables)).toEqual(expect.arrayContaining(['IDENTITIES_TABLE', 'APP_INSTANCE_ARN', 'USER_POOL_ID']));
  });

  it('reads a person\'s subjects from Identities and their groups at the pool', () => {
    const st = statementsOfTheProcessor();
    const identities = st.find((s) => list(s.Action).includes('dynamodb:Query') && JSON.stringify(s.Resource).includes('/index/byPerson'));
    expect(identities).toBeDefined();
    const groups = st.find((s) => list(s.Action).includes('cognito-idp:AdminListGroupsForUser') && JSON.stringify(s.Resource).includes('userpool/us-east-1_Self'));
    expect(groups).toBeDefined();
  });

  it('DENY: writes nothing to Identities', () => {
    const writes = statementsOfTheProcessor().filter((s) => (s.Effect ?? 'Allow') === 'Allow'
      && list(s.Action).some((a: string) => /^dynamodb:(Put|Update|Delete|BatchWrite)/.test(a) || a === 'dynamodb:*')
      && JSON.stringify(s.Resource).includes('identities'));
    expect(writes).toEqual([]);
  });
});
