/**
 * A ROLE ANOTHER STACK OWNS, GRANTED FROM THIS ONE THROUGH A MANAGED POLICY.
 *
 * `Role.fromRoleArn(..., { mutable: true })` puts each grant this stack makes on the role in an inline policy of this stack's
 * template. IAM counts that policy against the role's 10,240-byte inline cap all the same, beside the role's own inline policies
 * and every other stack's, so a role that many stacks grant to (offboarding erases a person's records in each stack that holds
 * them) reaches the cap one stack at a time. A managed policy carries its own 6,144-byte budget and counts once against the
 * role's quota of ten.
 *
 * So a stack that grants a role it imports takes it from here: every grant the stack makes, directly or through a helper that
 * takes an `IRole`, lands in one managed policy of this stack's, attached to the role. The policy is created with the first
 * grant, since IAM refuses a managed policy with no statement. `inline-policy-budget.ts` measures what each stack attaches
 * either way (`attachedAcrossStacks`).
 */
import * as iam from 'aws-cdk-lib/aws-iam';
import type { Construct } from 'constructs';

export function importedRoleGrantedByManagedPolicy(scope: Construct, id: string, roleArn: string): iam.IRole {
  // Immutable, so nothing reaches the role inline: every grant goes through the policy below.
  const role = iam.Role.fromRoleArn(scope, id, roleArn, { mutable: false });
  let policy: iam.ManagedPolicy | undefined;
  const grants = (): iam.ManagedPolicy => (policy ??= new iam.ManagedPolicy(scope, `${id}Grants`, { roles: [role] }));
  const granted: iam.IRole = Object.create(role);
  Object.defineProperties(granted, {
    grantPrincipal: { value: granted },
    addToPrincipalPolicy: {
      value: (statement: iam.PolicyStatement): iam.AddToPrincipalPolicyResult => {
        grants().addStatements(statement);
        return { statementAdded: true, policyDependable: grants() };
      },
    },
    addToPolicy: { value: (statement: iam.PolicyStatement): boolean => { grants().addStatements(statement); return true; } },
  });
  return granted;
}
