/**
 * A ROLE IS MEASURED WITH WHAT OTHER STACKS ATTACH TO IT (`inline-policy-budget.ts`, `imported-role.ts`).
 *
 * A stack that imports a role by its ARN and grants it something attaches a policy in its own template, which IAM counts against
 * the role all the same. The synth-time budget once measured only the role's own stack and what was attached by a literal name, so
 * offboarding's role passed it and crossed IAM's 10,240-byte cap on a deploy (2026-12-05): Conversations, Battle and Connectors
 * each attach an erase to it through a reference.
 *
 *  - The budget counts an inline policy another stack attaches through a reference to the role's ARN, and refuses the synth.
 *  - A grant through `importedRoleGrantedByManagedPolicy` lands in one managed policy of the granting stack, never inline, and the
 *    budget counts that policy against the role's managed-policy quota.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Template } from 'aws-cdk-lib/assertions';
import { attachedAcrossStacks, enforceInlinePolicyBudget, INLINE_POLICY_BOUND } from '../lib/constructs/inline-policy-budget';
import { importedRoleGrantedByManagedPolicy } from '../lib/constructs/imported-role';

const ENV = { account: '123456789012', region: 'us-east-1' };

/** A statement of a known size: one table ARN per name, so `n` names make a policy several kilobytes long. */
const bulky = (n: number, prefix: string) => new iam.PolicyStatement({
  actions: ['dynamodb:DeleteItem'],
  resources: Array.from({ length: n }, (_, i) => `arn:aws:dynamodb:us-east-1:123456789012:table/${prefix}-a-table-name-of-some-length-${i}`),
});

function twoStacks(grant: (owner: iam.Role, scope: cdk.Stack) => void): { app: cdk.App; owner: cdk.Stack; role: iam.Role; other: cdk.Stack } {
  const app = new cdk.App();
  const owner = new cdk.Stack(app, 'Owner', { env: ENV });
  const role = new iam.Role(owner, 'Erases', { assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
  role.addToPolicy(bulky(60, 'own'));
  const other = new cdk.Stack(app, 'Other', { env: ENV });
  other.addDependency(owner);
  grant(role, other);
  return { app, owner, role, other };
}

describe('a role is measured with what other stacks attach to it', () => {
  it('counts an inline policy another stack attaches through the role\'s ARN', () => {
    const { app, role } = twoStacks((r, other) => {
      iam.Role.fromRoleArn(other, 'ImportedErases', r.roleArn, { mutable: true }).addToPrincipalPolicy(bulky(60, 'other'));
    });
    const across = attachedAcrossStacks(app).inline.get(role.node.defaultChild as iam.CfnRole) ?? 0;
    // Under the bound alone, so only the sum with the role's own policy refuses the synth below.
    expect(across).toBeGreaterThan(4_000);
    expect(across).toBeLessThan(INLINE_POLICY_BOUND);
  });

  it('DENY: refuses the synth when the role\'s own and the attached policies together pass the bound', () => {
    const { app } = twoStacks((r, other) => {
      iam.Role.fromRoleArn(other, 'ImportedErases', r.roleArn, { mutable: true }).addToPrincipalPolicy(bulky(60, 'other'));
    });
    enforceInlinePolicyBudget(app);
    expect(() => app.synth()).toThrow(new RegExp(`Owner: role Erases[0-9A-F]+ carries \\d+ bytes of inline policy, over the ${INLINE_POLICY_BOUND}-byte bound`));
  });

  it('a grant through importedRoleGrantedByManagedPolicy lands in one managed policy of the granting stack, never inline', () => {
    const { app, role, other } = twoStacks((r, scope) => {
      const imported = importedRoleGrantedByManagedPolicy(scope, 'ImportedErases', r.roleArn);
      imported.addToPrincipalPolicy(bulky(20, 'first'));
      imported.addToPrincipalPolicy(bulky(20, 'second'));
    });
    enforceInlinePolicyBudget(app);
    expect(() => app.synth()).not.toThrow();
    const t = Template.fromStack(other);
    expect(Object.keys(t.findResources('AWS::IAM::Policy'))).toEqual([]);
    const managed = Object.values(t.findResources('AWS::IAM::ManagedPolicy'));
    expect(managed.length).toBe(1);
    expect(([] as unknown[]).concat(managed[0].Properties.PolicyDocument.Statement).length).toBe(2);
    expect(attachedAcrossStacks(app).managed.get(role.node.defaultChild as iam.CfnRole)).toBe(1);
  });

  it('creates no managed policy for an imported role nothing is granted to', () => {
    const { other } = twoStacks((r, scope) => { importedRoleGrantedByManagedPolicy(scope, 'ImportedErases', r.roleArn); });
    expect(Object.keys(Template.fromStack(other).findResources('AWS::IAM::ManagedPolicy'))).toEqual([]);
  });
});
