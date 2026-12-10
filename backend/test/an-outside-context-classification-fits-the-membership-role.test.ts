/**
 * A HOST'S MEMBERSHIP ROLE FITS IAM'S INLINE BOUND WHERE THE CONTEXT CLASSIFICATION IS AN OUTSIDE ONE.
 *
 * `ConversationMembershipRole` exists only where an issuer declares a `contextClassification`. Declaring the outside
 * `customer` classification as that context (a deployment whose site pool signs customers in) took its inline policy to
 * 9,080 bytes, over the 9,040-byte bound `enforceInlinePolicyBudget` refuses at synth. Its parameter reads are a managed
 * policy attached to it alone, so the role synthesizes, and the reads it needs are still granted.
 *
 * This context is smaller than the deployment that overflowed, so its size check passes either way; the managed policy
 * assertion is the one that fails without the move (checked by running it against the inline form). The deploy's own
 * synth validation measures the real configuration.
 */
import { conversationsStacks } from './helpers/synth';
import { inlinePolicyBytesByRole, INLINE_POLICY_BOUND } from '../lib/constructs/inline-policy-budget';
import { shippedProfilesSelection } from '../lib/config/profiles';
import { Template } from 'aws-cdk-lib/assertions';

const shipped = shippedProfilesSelection(['basic', 'standard', 'premium']);
const profiles = {
  classifications: [
    ...shipped.classifications.filter((c) => !c.adminPlane && c.value !== 'admin'),
    { value: 'guest', profile: 'greeter', grants: ['guest'], displayName: 'Guest', audience: 'outside', badgeToken: 'cls-5' },
    { value: 'customer', profile: 'liaison', grants: ['customer'], displayName: 'Customer', audience: 'outside', badgeToken: 'cls-6' },
  ],
  profiles: [
    ...shipped.profiles.filter((p) => p.name !== 'admin-agent'),
    { name: 'greeter', displayName: 'Assistant', modelKey: 'haiku', classifierMode: 'llm', timeoutSeconds: 30, contextScope: 'granted', rateLimitPerHour: 10 },
    { name: 'liaison', displayName: 'Assistant', modelKey: 'sonnet', classifierMode: 'llm', timeoutSeconds: 90, contextScope: 'granted', rateLimitPerHour: 200 },
  ],
  groupClearance: Object.fromEntries(Object.entries(shipped.groupClearance).filter(([g]) => g !== 'admins')),
};
const context = {
  profiles,
  issuers: [
    { id: 'deployment', kind: 'cognito-pool', pool: 'self', clearance: { groups: true, classifications: ['basic', 'standard', 'premium', 'admin'] }, admin: true },
    { id: 'guest', kind: 'guest', clearance: { fixed: ['guest'], classifications: ['guest'] }, guest: { registration: { approval: 'admin' } } },
    { id: 'site-pool', kind: 'cognito-pool', pool: 'us-east-1_EXAMPLE', outsidePeople: true, clearance: { fixed: ['customer'], classifications: ['customer'] }, contextClassification: 'customer' },
  ],
};

describe('the membership role, with an outside context classification', () => {
  const stack = conversationsStacks(context).conversations;

  it('carries less inline policy than the bound', () => {
    const bytes = [...inlinePolicyBytesByRole(stack)].find(([role]) => role.startsWith('ConversationMembershipRole'));
    expect(bytes).toBeDefined();
    expect(bytes![1]).toBeLessThanOrEqual(INLINE_POLICY_BOUND);
  });

  it('still reads the parameters it needs, through a managed policy attached to it alone', () => {
    const managed = Object.values(Template.fromStack(stack).findResources('AWS::IAM::ManagedPolicy') as Record<string, any>)
      .filter((p) => JSON.stringify(p.Properties.Roles).includes('ConversationMembershipRole') && JSON.stringify(p.Properties.PolicyDocument).includes('ssm:GetParameter'));
    expect(managed).toHaveLength(1);
    expect(managed[0].Properties.Roles).toHaveLength(1);
    const statement = managed[0].Properties.PolicyDocument.Statement.find((s: { Action: unknown; Resource: unknown }) => s.Action === 'ssm:GetParameter' && JSON.stringify(s.Resource).includes('/bot-arn'));
    expect(statement.Action).toBe('ssm:GetParameter');
    expect(JSON.stringify(statement.Resource)).toContain('/bot-arn');
  });
});
