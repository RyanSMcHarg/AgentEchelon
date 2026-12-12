/**
 * THE GROUPS ON THE DEPLOYMENT'S OWN POOL THAT CLEAR FOR ONE CLASSIFICATION (`groupClearance`), built by the
 * stack that owns the classification: `Assistants-<classification>` for a conversational one, `Identity` for
 * the admin plane. Each group's precedence is the classification's declared `groupPrecedence`, so declaring a
 * classification adds its groups with its own stack and renumbers no other group (the
 * classification-independence plan, step 4).
 *
 * A GROUP CARRIES NO ROLE. Nothing assumes a role from a group: every credential a person holds is vended by
 * the credential exchange, which reads the groups as clearance through the registry.
 */
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';
import { defaultProfileRegistry as profiles } from '../profile-registry';

/** The `groupClearance` groups that clear for `classification` alone, in declaration order. A group clearing a list is `listClearanceGroups`'s. */
export function clearanceGroupsFor(classification: string): string[] {
  return Object.entries(profiles.groupClearance).filter(([, c]) => c === classification).map(([g]) => g);
}

/**
 * One `CfnUserPoolGroup` per group that clears for `classification`, on `userPoolId`. The construct id is
 * `<group>Group`, as it has always been. Returns the groups built.
 */
export function clearanceGroups(scope: Construct, classification: string, userPoolId: string): cognito.CfnUserPoolGroup[] {
  const precedence = profiles.groupPrecedenceOf(classification);
  return clearanceGroupsFor(classification).map((group) => new cognito.CfnUserPoolGroup(scope, `${group}Group`, {
    userPoolId,
    groupName: group,
    description: `${classification} classification — ${profiles.requireProfileFor(classification).modelKey}`,
    ...(typeof precedence === 'number' ? { precedence } : {}),
  }));
}

/**
 * One `CfnUserPoolGroup` per group that clears a LIST of classifications (ADR-073), built once by `Identity`: it names no single
 * classification for a stack to build it beside, and no precedence, because precedence orders single classifications and a list
 * group is held beside them, never instead of one. Returns the groups built.
 */
export function listClearanceGroups(scope: Construct, userPoolId: string): cognito.CfnUserPoolGroup[] {
  return Object.entries(profiles.groupClearanceLists()).map(([group, list]) => new cognito.CfnUserPoolGroup(scope, `${group}Group`, {
    userPoolId,
    groupName: group,
    description: `clears for ${list.join(', ')}`.slice(0, 2048),
  }));
}
