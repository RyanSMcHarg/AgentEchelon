/**
 * A REFUSED VEND STEP LOGS WHY IAM REFUSED IT: the retry an operator reads carries the whole refusal, its principal and resource
 * ARNs first and the policy type that refused last, so a refused invoke says where to look (a boundary, a service control policy,
 * an identity policy) rather than stopping at the function's name.
 */
import { errorSummary, ERROR_SUMMARY_MAX } from '../../lambda/src/lib/connectors/person-vend';

const ROLE = 'arn:aws:sts::123456789012:assumed-role/AgentEchelonConnectors-PersonVendRolepremiumF982BD9-AbCdEfGhIjKl/agent-echelon-person-vend-premium';
const FN = 'arn:aws:lambda:us-east-1:123456789012:function:AgentEchelonConnectors-PersonExtractorpremium9A667-AbCdEfGhIjKl';

describe('a refused vend step logs why IAM refused it', () => {
  it('keeps the clause naming the policy that refused, after both ARNs', () => {
    const err = Object.assign(new Error(`User: ${ROLE} is not authorized to perform: lambda:InvokeFunction on resource: ${FN} with an explicit deny in a service control policy`), { name: 'AccessDeniedException' });
    const summary = errorSummary(err);
    expect(summary.startsWith('AccessDeniedException: User: ')).toBe(true);
    expect(summary).toContain('with an explicit deny in a service control policy');
  });

  it('still bounds a message far longer than any refusal', () => {
    const summary = errorSummary(Object.assign(new Error('x'.repeat(5000)), { name: 'Error' }));
    expect(summary.length).toBe('Error: '.length + ERROR_SUMMARY_MAX);
  });
});
