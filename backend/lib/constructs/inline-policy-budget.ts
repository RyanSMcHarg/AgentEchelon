/**
 * NO ROLE CARRIES MORE INLINE POLICY THAN IAM ALLOWS, CHECKED ON THE TEMPLATE THAT DEPLOYS.
 *
 * IAM caps the inline policies on one role at 10,240 bytes combined (the role's own `Policies` plus every
 * `AWS::IAM::Policy` attached to it). Synthesis does not check this; CloudFormation finds out mid-update and
 * rolls the whole stack back. `no-role-exceeds-the-inline-policy-limit.test.ts` guards it in CI, but it
 * synthesizes with fixed props, and the deploy carries statements the test cannot see: context-dependent
 * grants, cross-stack tokens, and the condition `ExcludeOwnerTeamTag` adds to every tagging statement. On
 * 2026-10-15 premium's acting role measured about 9,000 bytes in the test and 10,058 in the synthesized
 * deploy template, 182 bytes under the limit.
 *
 * So the same measure runs as a validation on every stack of the app, after every aspect has applied, with
 * whatever context this synth was given. A deploy whose template would cross the bound fails at synth with
 * the role named, before CloudFormation sees it.
 *
 * THE MANAGED-POLICY QUOTA is checked the same way (`enforceManagedPolicyQuota`): IAM attaches at most 10 managed policies to
 * one role by default, so a role over it fails at synth with its name, rather than in CloudFormation.
 *
 * THE MEASURE is the guard test's: `JSON.stringify` of each policy document as CloudFormation will receive
 * it, overrides included, before tokens resolve. IAM measures resolved text without whitespace; the margin
 * covers the difference.
 */
import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import type { IConstruct } from 'constructs';

export const IAM_INLINE_POLICY_LIMIT = 10_240;
export const INLINE_POLICY_MARGIN = 1_200;
export const INLINE_POLICY_BOUND = IAM_INLINE_POLICY_LIMIT - INLINE_POLICY_MARGIN;

/** The resource as CloudFormation will receive it, property overrides included. */
function rendered(stack: cdk.Stack, resource: cdk.CfnResource): { Properties?: Record<string, any> } {
  // `_toCloudFormation` is how CDK itself renders a resource into the template; it applies the overrides
  // aspects add (`addPropertyOverride`), which reading `policyDocument` would miss.
  const out = stack.resolve((resource as unknown as { _toCloudFormation(): Record<string, any> })._toCloudFormation());
  return (Object.values(out.Resources ?? {})[0] ?? {}) as { Properties?: Record<string, any> };
}

/** Inline-policy bytes per role, keyed by the role's logical id. */
export function inlinePolicyBytesByRole(stack: cdk.Stack): Map<string, number> {
  const bytes = new Map<string, number>();
  const add = (role: string, n: number) => bytes.set(role, (bytes.get(role) ?? 0) + n);
  for (const node of stack.node.findAll()) {
    if (cdk.Stack.of(node) !== stack) continue;
    if (node instanceof iam.CfnRole) {
      const props = rendered(stack, node).Properties ?? {};
      const id = stack.getLogicalId(node);
      for (const p of (props.Policies ?? []) as Array<{ PolicyDocument: unknown }>) add(id, JSON.stringify(p.PolicyDocument).length);
    } else if (node instanceof iam.CfnPolicy) {
      const props = rendered(stack, node).Properties ?? {};
      const size = JSON.stringify(props.PolicyDocument).length;
      for (const ref of (props.Roles ?? []) as Array<{ Ref?: string }>) if (ref?.Ref) add(ref.Ref, size);
    }
  }
  return bytes;
}

/** IAM's default quota of managed policies attached to one role. A deployment that needs more raises the quota first (README). */
export const IAM_MANAGED_POLICIES_PER_ROLE = 10;

/**
 * Managed policies attached per role, keyed by the role's logical id: the role's own `ManagedPolicyArns` plus every
 * `AWS::IAM::ManagedPolicy` of the same stack that names it in `Roles`.
 */
export function managedPoliciesByRole(stack: cdk.Stack): Map<string, number> {
  const count = new Map<string, number>();
  const add = (role: string, n: number) => count.set(role, (count.get(role) ?? 0) + n);
  for (const node of stack.node.findAll()) {
    if (cdk.Stack.of(node) !== stack) continue;
    if (node instanceof iam.CfnRole) {
      const props = rendered(stack, node).Properties ?? {};
      add(stack.getLogicalId(node), ((props.ManagedPolicyArns ?? []) as unknown[]).length);
    } else if (node instanceof iam.CfnManagedPolicy) {
      const props = rendered(stack, node).Properties ?? {};
      for (const ref of (props.Roles ?? []) as Array<{ Ref?: string }>) if (ref?.Ref) add(ref.Ref, 1);
    }
  }
  return count;
}

/**
 * WHAT ANY STACK ATTACHES TO A ROLE BY ITS FIXED NAME. A stack may attach a policy to a role another stack owns, through the
 * role's name rather than a reference (the Connectors stack grants the router its reach this way), and IAM counts that
 * attachment against the role all the same. Keyed by the role's name: the managed policies, and the inline bytes of each
 * `AWS::IAM::Policy`, that any stack of `app` attaches through a literal role name.
 */
export function attachedByRoleName(app: IConstruct): { managed: Map<string, number>; inline: Map<string, number> } {
  const managed = new Map<string, number>();
  const inline = new Map<string, number>();
  const add = (m: Map<string, number>, k: string, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  for (const stack of app.node.findAll().filter((c): c is cdk.Stack => cdk.Stack.isStack(c))) {
    for (const node of stack.node.findAll()) {
      if (cdk.Stack.of(node) !== stack) continue;
      if (node instanceof iam.CfnManagedPolicy) {
        const props = rendered(stack, node).Properties ?? {};
        for (const r of (props.Roles ?? []) as unknown[]) if (typeof r === 'string') add(managed, r, 1);
      } else if (node instanceof iam.CfnPolicy) {
        const props = rendered(stack, node).Properties ?? {};
        const size = JSON.stringify(props.PolicyDocument).length;
        for (const r of (props.Roles ?? []) as unknown[]) if (typeof r === 'string') add(inline, r, size);
      }
    }
  }
  return { managed, inline };
}

/** The role a policy is attached to, as its own construct: an `iam.Role`, or the role an imported ARN refers to in this app. */
function cfnRoleOf(role: iam.IRole): iam.CfnRole | undefined {
  if (role instanceof iam.Role) return role.node.defaultChild as iam.CfnRole;
  // AN IMPORTED ROLE (`Role.fromRoleArn`) whose ARN is another stack's role: the ARN is a reference to that role's `Arn`.
  for (const t of cdk.Tokenization.reverseString(role.roleArn).tokens) {
    const target = (t as { target?: unknown }).target;
    if (target instanceof iam.CfnRole) return target;
  }
  return undefined;
}

/**
 * WHAT A STACK ATTACHES TO A ROLE ANOTHER STACK OWNS, THROUGH A REFERENCE. A stack that imports a role by its ARN
 * (`Role.fromRoleArn(..., { mutable: true })`) and grants it something attaches a policy in its own template, and IAM counts that
 * policy against the role all the same, but the role's own template never shows it. Offboarding's role gains an erase this way from
 * every stack that holds a person's records, and crossed IAM's inline cap on a deploy that this measure, then blind to it, passed
 * (2026-12-05). Keyed by the role's construct: the managed policies, and the inline bytes of each policy.
 */
export function attachedAcrossStacks(app: IConstruct): { managed: Map<iam.CfnRole, number>; inline: Map<iam.CfnRole, number> } {
  const managed = new Map<iam.CfnRole, number>();
  const inline = new Map<iam.CfnRole, number>();
  const add = (m: Map<iam.CfnRole, number>, k: iam.CfnRole, n: number) => m.set(k, (m.get(k) ?? 0) + n);
  for (const node of app.node.findAll()) {
    const isInline = node instanceof iam.Policy;
    if (!isInline && !(node instanceof iam.ManagedPolicy)) continue;
    const stack = cdk.Stack.of(node);
    const cfn = node.node.defaultChild as cdk.CfnResource | undefined;
    if (!cfn) continue;
    // `roles` is each policy's list of the roles it is attached to (read here as CDK keeps it).
    const roles = ((node as unknown as { roles?: iam.IRole[] }).roles ?? []);
    for (const role of roles) {
      const target = cfnRoleOf(role);
      if (!target || cdk.Stack.of(target) === stack) continue; // a role of the same stack is measured by the stack's own pass
      if (isInline) add(inline, target, JSON.stringify((rendered(stack, cfn).Properties ?? {}).PolicyDocument).length);
      else add(managed, target, 1);
    }
  }
  return { managed, inline };
}

/** A per-stack measure, plus what other stacks attach to this stack's roles through a reference (`attachedAcrossStacks`). */
export function withAttachedAcrossStacks(stack: cdk.Stack, own: Map<string, number>, across: Map<iam.CfnRole, number>): Map<string, number> {
  const total = new Map(own);
  for (const [role, n] of across) {
    if (cdk.Stack.of(role) !== stack) continue;
    const id = stack.getLogicalId(role);
    total.set(id, (total.get(id) ?? 0) + n);
  }
  return total;
}

/** A per-stack measure, plus what any stack attaches by name to each of this stack's roles that has a fixed name. */
export function withAttachedByName(stack: cdk.Stack, own: Map<string, number>, byName: Map<string, number>): Map<string, number> {
  const total = new Map(own);
  for (const node of stack.node.findAll()) {
    if (cdk.Stack.of(node) !== stack || !(node instanceof iam.CfnRole)) continue;
    const name = (rendered(stack, node).Properties ?? {}).RoleName;
    if (typeof name !== 'string' || !byName.has(name)) continue;
    const id = stack.getLogicalId(node);
    total.set(id, (total.get(id) ?? 0) + (byName.get(name) ?? 0));
  }
  return total;
}

/**
 * Fail the synth of any stack in `app` whose roles carry more managed policies than IAM's default quota, counting what any
 * stack attaches to a role by its fixed name.
 */
export function enforceManagedPolicyQuota(app: IConstruct): void {
  for (const stack of app.node.findAll().filter((c): c is cdk.Stack => cdk.Stack.isStack(c))) {
    stack.node.addValidation({
      validate: () => [...withAttachedAcrossStacks(stack, withAttachedByName(stack, managedPoliciesByRole(stack), attachedByRoleName(app).managed), attachedAcrossStacks(app).managed)]
        .filter(([, n]) => n > IAM_MANAGED_POLICIES_PER_ROLE)
        .map(([role, n]) => `${stack.stackName}: role ${role} attaches ${n} managed policies, over IAM's default quota of `
          + `${IAM_MANAGED_POLICIES_PER_ROLE}. Merge policies, or raise the account's quota and record why in the README.`),
    });
  }
}

/**
 * Fail the synth of any stack in `app` with a policy whose statements repeat a Sid. IAM refuses the policy ("Statement IDs (SID) in a
 * single policy must be unique") only when CloudFormation reaches it, mid-deploy, and rolls the stack back: two wirings that each
 * granted the notification bridge `RaiseAdminNotice` did (2026-12-05).
 */
export function enforceUniqueSids(app: IConstruct): void {
  for (const stack of app.node.findAll().filter((c): c is cdk.Stack => cdk.Stack.isStack(c))) {
    stack.node.addValidation({
      validate: () => {
        const errors: string[] = [];
        const check = (where: string, doc: unknown) => {
          const sids = ([] as Array<{ Sid?: unknown }>).concat((doc as { Statement?: never } | undefined)?.Statement ?? [])
            .map((st) => st?.Sid).filter((s): s is string => typeof s === 'string');
          const repeated = [...new Set(sids.filter((s, i) => sids.indexOf(s) !== i))];
          if (repeated.length) errors.push(`${stack.stackName}: ${where} repeats the Sid ${repeated.join(', ')}; IAM refuses a policy whose statements repeat one. Merge the statements, or name each apart.`);
        };
        for (const node of stack.node.findAll()) {
          if (cdk.Stack.of(node) !== stack) continue;
          if (node instanceof iam.CfnPolicy || node instanceof iam.CfnManagedPolicy) {
            check(`policy ${stack.getLogicalId(node)}`, (rendered(stack, node).Properties ?? {}).PolicyDocument);
          } else if (node instanceof iam.CfnRole) {
            for (const p of ((rendered(stack, node).Properties ?? {}).Policies ?? []) as Array<{ PolicyName?: string; PolicyDocument: unknown }>) {
              check(`role ${stack.getLogicalId(node)}'s policy ${p.PolicyName}`, p.PolicyDocument);
            }
          }
        }
        return errors;
      },
    });
  }
}

/** Fail the synth of any stack in `app` whose roles carry more inline policy than the bound, counting what any stack attaches by name. */
export function enforceInlinePolicyBudget(app: IConstruct): void {
  for (const stack of app.node.findAll().filter((c): c is cdk.Stack => cdk.Stack.isStack(c))) {
    stack.node.addValidation({
      validate: () => [...withAttachedAcrossStacks(stack, withAttachedByName(stack, inlinePolicyBytesByRole(stack), attachedByRoleName(app).inline), attachedAcrossStacks(app).inline)]
        .filter(([, n]) => n > INLINE_POLICY_BOUND)
        .map(([role, n]) => `${stack.stackName}: role ${role} carries ${n} bytes of inline policy, over the `
          + `${INLINE_POLICY_BOUND}-byte bound (IAM's limit is ${IAM_INLINE_POLICY_LIMIT}). Move a grant to a managed `
          + 'policy, merge statements, or delete unused ones.'),
    });
  }
}
