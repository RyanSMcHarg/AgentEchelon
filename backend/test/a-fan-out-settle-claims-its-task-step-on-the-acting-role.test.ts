/**
 * A FAN-OUT'S SETTLE CLAIMS ITS TASK STEP ON THE ACTING ROLE (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5), asserted on
 * the synthesized classification stack.
 *
 * The processor's settle runs as the assistant and claims the step once with a conditional `UpdateItem` on the FanOut
 * record (`claimTaskSettle`). The acting role holds that update on the record's table, conditioned on the attributes the
 * claim names, every one of which the grant lists, so the claim is allowed. DENY: the grant names no other attribute, so
 * the acting role cannot move the record's state or rewrite its reply, and it names no other table.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { assistantsOf } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { claimTaskSettle, TASK_SETTLE_CLAIM_ATTRIBUTES } from '../lambda/src/lib/fan-out-state';

type Resources = Record<string, { Type: string; Properties: Record<string, any> }>;
let resources: Resources;

beforeAll(() => {
  const app = new cdk.App({ context: { 'aws:cdk:bundling-stacks': [] } });
  const stack = assistantsOf('premium')(app, 'AgentEchelonAssistants-premium', CLASSIFICATION_TEST_PROPS as never);
  resources = (Template.fromStack(stack).toJSON() as { Resources: Resources }).Resources;
});

const tableId = () => Object.entries(resources).find(([id, r]) => r.Type === 'AWS::DynamoDB::Table' && id.startsWith('FanOutFanOutTable'))![0];
const actingRoleId = () => Object.entries(resources).find(([id, r]) => r.Type === 'AWS::IAM::Role' && /^AssistantActingRole[0-9A-F]{8}$/.test(id))![0];

/** Every statement of a policy attached to the acting role that names the FanOut table. */
function actingRoleStatementsOnTheTable(): any[] {
  const role = actingRoleId();
  const table = tableId();
  return Object.values(resources)
    .filter((r) => r.Type === 'AWS::IAM::Policy' && JSON.stringify(r.Properties.Roles ?? []).includes(role))
    .flatMap((r) => r.Properties.PolicyDocument.Statement as any[])
    .filter((s) => JSON.stringify(s.Resource).includes(table));
}

/** The attributes the claim's request names: its key, its condition and its update. */
async function claimAttributes(): Promise<string[]> {
  let input: Record<string, any> = {};
  await claimTaskSettle({ send: async (cmd: { input: Record<string, any> }) => { input = cmd.input; return {}; } }, 't', 'corr-1');
  return [...Object.keys(input.Key), ...Object.values(input.ExpressionAttributeNames as Record<string, string>)].sort();
}

describe('the settle\'s claim', () => {
  it('the acting role holds UpdateItem on the FanOut table, conditioned on exactly the attributes the claim names', async () => {
    const updates = actingRoleStatementsOnTheTable().filter((s) => [].concat(s.Action).includes('dynamodb:UpdateItem' as never));
    expect(updates).toHaveLength(1);
    const listed = updates[0].Condition['ForAllValues:StringEquals']['dynamodb:Attributes'];
    expect([...listed].sort()).toEqual([...TASK_SETTLE_CLAIM_ATTRIBUTES].sort());
    expect(updates[0].Condition.Null).toEqual({ 'dynamodb:Attributes': 'false' });
    for (const a of await claimAttributes()) expect(listed).toContain(a);
  });

  it('DENY: no statement of the acting role updates the FanOut table without that attribute condition', () => {
    const loose = actingRoleStatementsOnTheTable().filter((s) => {
      const actions: string[] = [].concat(s.Action);
      return actions.some((a) => a === 'dynamodb:UpdateItem' || a === 'dynamodb:*' || a === 'dynamodb:Update*') && !s.Condition?.['ForAllValues:StringEquals']?.['dynamodb:Attributes'];
    });
    expect(loose).toEqual([]);
  });
});
