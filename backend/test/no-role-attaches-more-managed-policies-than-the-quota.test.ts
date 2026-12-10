/**
 * NO ROLE ATTACHES MORE MANAGED POLICIES THAN IAM'S DEFAULT QUOTA (10), CHECKED ON EVERY SYNTH.
 *
 * `enforceManagedPolicyQuota` (`lib/constructs/inline-policy-budget.ts`) runs as a validation on every stack of the app
 * (`bin/backend.ts`), counting a role's own `ManagedPolicyArns` and every managed policy of the stack that names it, so a role
 * over the quota fails at synth with its name rather than in CloudFormation. This proves the count and the refusal.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as fs from 'fs';
import * as path from 'path';
import { IAM_MANAGED_POLICIES_PER_ROLE, enforceManagedPolicyQuota, managedPoliciesByRole } from '../lib/constructs/inline-policy-budget';

function stackWith(arns: number, attached: number): { app: cdk.App; stack: cdk.Stack; role: iam.Role } {
  const app = new cdk.App();
  const stack = new cdk.Stack(app, 'Quota', { env: { account: '123456789012', region: 'us-east-1' } });
  const role = new iam.Role(stack, 'R', {
    assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com'),
    managedPolicies: Array.from({ length: arns }, (_, i) => iam.ManagedPolicy.fromManagedPolicyArn(stack, `A${i}`, `arn:aws:iam::aws:policy/P${i}`)),
  });
  for (let i = 0; i < attached; i++) {
    new iam.ManagedPolicy(stack, `M${i}`, { roles: [role], statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [`arn:aws:s3:::b${i}/*`] })] });
  }
  return { app, stack, role };
}

describe('no role attaches more managed policies than the quota', () => {
  it('counts a role\'s own managed policy ARNs and the managed policies that name it', () => {
    const { stack, role } = stackWith(3, 4);
    expect(managedPoliciesByRole(stack).get(stack.getLogicalId(role.node.defaultChild as iam.CfnRole))).toBe(7);
  });

  it('refuses the synth of a stack with a role over the quota, naming the role', () => {
    const { app } = stackWith(6, IAM_MANAGED_POLICIES_PER_ROLE - 5);
    enforceManagedPolicyQuota(app);
    expect(() => app.synth()).toThrow(/attaches 11 managed policies, over IAM's default quota of 10/);
  });

  it('passes a stack at the quota', () => {
    const { app } = stackWith(5, 5);
    enforceManagedPolicyQuota(app);
    expect(() => app.synth()).not.toThrow();
  });

  it('counts a managed policy another stack attaches to the role by its fixed name, and refuses the role over the quota', () => {
    const app = new cdk.App();
    const owner = new cdk.Stack(app, 'Owner', { env: { account: '123456789012', region: 'us-east-1' } });
    const role = new iam.Role(owner, 'R', { roleName: 'fixed-router-role', assumedBy: new iam.ServicePrincipal('lambda.amazonaws.com') });
    for (let i = 0; i < IAM_MANAGED_POLICIES_PER_ROLE; i++) {
      new iam.ManagedPolicy(owner, `M${i}`, { roles: [role], statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: [`arn:aws:s3:::b${i}/*`] })] });
    }
    const other = new cdk.Stack(app, 'Other', { env: { account: '123456789012', region: 'us-east-1' } });
    new iam.ManagedPolicy(other, 'ByName', {
      roles: [iam.Role.fromRoleName(other, 'Named', 'fixed-router-role')],
      statements: [new iam.PolicyStatement({ actions: ['s3:GetObject'], resources: ['arn:aws:s3:::other/*'] })],
    });
    enforceManagedPolicyQuota(app);
    expect(() => app.synth()).toThrow(/Owner: role R[0-9A-F]+ attaches 11 managed policies/);
  });

  it('runs on every synth of the app', () => {
    expect(fs.readFileSync(path.join(__dirname, '..', 'bin', 'backend.ts'), 'utf8')).toMatch(/^enforceManagedPolicyQuota\(app\);$/m);
  });
});
