/**
 * A CLASSIFICATION INVOKES ONLY ITS OWN DECLARED FUNCTIONS (DESIGN-EVENT-TARGETS section 14.3, WT139; tenet D12).
 *
 * The deployment declares its own functions a workflow may call (`workflowFunctions`), each for the classifications whose runs may
 * call it. What it proves, on the synthesized stacks:
 *  - a classification's router is granted the invoke of the ARNs declared for it, and reads their declarations from its own
 *    parameter, which its environment names and which no other router is granted;
 *  - DENY: a router holds no invoke of a function declared for another classification, and a deployment that declares none grants
 *    no invoke and sets no environment;
 *  - DENY: a declaration that does not stand refuses the synth.
 */
import * as cdk from 'aws-cdk-lib';
import { Template } from 'aws-cdk-lib/assertions';
import { assistantsOf } from './helpers/assistants';
import { CLASSIFICATION_TEST_PROPS } from './helpers/synth';
import { WORKFLOW_FUNCTIONS_PARAMETER_ENV } from '../lib/config/workflow-functions';

type Resource = { Type: string; Properties?: Record<string, any> };
const STANDARD_ONLY = 'arn:aws:lambda:us-east-1:123456789012:function:host-check-job';
const PREMIUM_ONLY = 'arn:aws:lambda:us-east-1:123456789012:function:host-premium-only';
const DECLARED = {
  'check-job-description': { arn: STANDARD_ONLY, classifications: ['standard'], answer: { valid: { type: 'boolean' } } },
  'premium-only': { arn: PREMIUM_ONLY, classifications: ['premium'] },
};

const synth = (classification: string, workflowFunctions?: unknown): Record<string, Resource> => {
  const app = new cdk.App({ context: workflowFunctions ? { workflowFunctions } : {} });
  const stack = assistantsOf(classification)(app, `AgentEchelonAssistants-${classification}`, CLASSIFICATION_TEST_PROPS as never);
  return (Template.fromStack(stack).toJSON() as { Resources: Record<string, Resource> }).Resources;
};
const invokesOf = (r: Record<string, Resource>): string[] => Object.values(r)
  .filter((x) => x.Type === 'AWS::IAM::ManagedPolicy' || x.Type === 'AWS::IAM::Policy')
  .flatMap((x) => (x.Properties?.PolicyDocument?.Statement ?? []) as Array<{ Sid?: string; Action: unknown; Resource: unknown }>)
  .filter((st) => st.Sid === 'CallsItsDeclaredFunctions')
  .flatMap((st) => (Array.isArray(st.Resource) ? st.Resource : [st.Resource]) as string[]);
const parameterOf = (r: Record<string, Resource>, name: string): unknown => {
  const p = Object.values(r).find((x) => x.Type === 'AWS::SSM::Parameter' && x.Properties?.Name === name);
  return p ? JSON.parse(String(p.Properties?.Value)) : undefined;
};
const readsOf = (r: Record<string, Resource>): unknown[] => Object.values(r)
  .filter((x) => x.Type === 'AWS::IAM::ManagedPolicy' || x.Type === 'AWS::IAM::Policy')
  .flatMap((x) => (x.Properties?.PolicyDocument?.Statement ?? []) as Array<{ Sid?: string; Resource: unknown }>)
  .filter((st) => st.Sid === 'ReadsItsDeclaredFunctions')
  .map((st) => JSON.stringify(st.Resource));
const routerEnvOf = (r: Record<string, Resource>): Record<string, unknown> => {
  const id = Object.keys(r).find((k) => r[k].Type === 'AWS::Lambda::Function' && /^RouterWorkflows[0-9A-F]{8}$/.test(k))!;
  return r[id].Properties?.Environment?.Variables ?? {};
};

describe('a classification invokes only its own declared functions', () => {
  const standard = synth('standard', DECLARED);
  const premium = synth('premium', DECLARED);

  it('the router holds the invoke of its own declared ARNs, and their declarations', () => {
    expect(invokesOf(standard)).toEqual([STANDARD_ONLY]);
    const name = String(routerEnvOf(standard)[WORKFLOW_FUNCTIONS_PARAMETER_ENV]);
    expect(name.endsWith('/assistant/standard/workflow-functions')).toBe(true);
    expect(parameterOf(standard, name)).toEqual({ 'check-job-description': DECLARED['check-job-description'] });
    expect(readsOf(standard)).toHaveLength(1);
    expect(readsOf(standard)[0]).toContain(name);
  });

  it('the router\'s environment stays inside Lambda\'s 4 KB with a function declared', () => {
    // A value CloudFormation resolves at deploy (a reference) is counted at its template length, which is shorter than what it
    // resolves to; the margin below 4,096 is what that leaves room for.
    const vars = routerEnvOf(standard);
    const bytes = Object.entries(vars).reduce((n, [k, v]) => n + k.length + (typeof v === 'string' ? v.length : 80), 0);
    expect(bytes).toBeLessThan(3500);
  });

  it('DENY: no router holds another classification\'s function', () => {
    expect(invokesOf(standard)).not.toContain(PREMIUM_ONLY);
    expect(invokesOf(premium)).toEqual([PREMIUM_ONLY]);
    const premiumName = String(routerEnvOf(premium)[WORKFLOW_FUNCTIONS_PARAMETER_ENV]);
    expect(premiumName.endsWith('/assistant/premium/workflow-functions')).toBe(true);
    expect(JSON.stringify(parameterOf(premium, premiumName))).not.toContain('check-job-description');
    expect(readsOf(premium).join(' ')).not.toContain('/assistant/standard/');
  });

  it('DENY: a deployment that declares none grants no invoke and sets no environment', () => {
    const none = synth('standard');
    expect(invokesOf(none)).toEqual([]);
    expect(routerEnvOf(none)).not.toHaveProperty(WORKFLOW_FUNCTIONS_PARAMETER_ENV);
    expect(readsOf(none)).toEqual([]);
    expect(Object.values(none).some((x) => x.Type === 'AWS::SSM::Parameter' && /workflow-functions$/.test(String(x.Properties?.Name)))).toBe(false);
  });

  it('DENY: a declaration that does not stand refuses the synth', () => {
    expect(() => synth('standard', { Bad_Name: { arn: STANDARD_ONLY, classifications: ['standard'] } })).toThrow(/workflowFunctions cannot be synthesized/);
  });
});
