/**
 * A classification value of any length deploys: every guardrail a classification's stack creates carries a
 * name Amazon Bedrock accepts, and a name that already fits is left exactly as it was, so no deployed
 * guardrail is replaced by this rule.
 */
import { GUARDRAIL_NAME_MAX, guardrailNameOf } from '../../lib/constructs/bedrock-guardrails';

describe('a guardrail is named within the limit Amazon Bedrock enforces', () => {
  it('leaves a name that fits unchanged', () => {
    expect(guardrailNameOf('AgentEchelon-premium-strict-guardrail')).toBe('AgentEchelon-premium-strict-guardrail');
  });

  it('shortens a long classification name to the limit', () => {
    const name = guardrailNameOf('AgentEchelon-customer-interaction-strict-guardrail');
    expect(name.length).toBeLessThanOrEqual(GUARDRAIL_NAME_MAX);
    expect(name.startsWith('AgentEchelon-customer-interaction')).toBe(true);
  });

  it('gives two long names that share a start different results', () => {
    const a = guardrailNameOf('AgentEchelon-customer-interaction-strict-guardrail');
    const b = guardrailNameOf('AgentEchelon-customer-interaction-relaxed-guardrail');
    expect(a).not.toBe(b);
  });

  it('is stable across synths', () => {
    const n = 'AgentEchelon-customer-interaction-battle-image-guardrail';
    expect(guardrailNameOf(n)).toBe(guardrailNameOf(n));
  });
});
