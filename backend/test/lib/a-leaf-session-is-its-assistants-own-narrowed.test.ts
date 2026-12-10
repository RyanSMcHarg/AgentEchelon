/**
 * A LEAF SESSION IS ITS ASSISTANT'S OWN TURN SESSION, NARROWED (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 7, tenet D4).
 *
 * The vend computes the leaf's edges FROM the turn session's edges and refuses anything that is not a subset; the
 * definition the vend read itself decides whether the version declares this leaf at all; the inline session policy only
 * denies. Together: IAM cannot grant a leaf anything its assistant lacks, and a leaf can act on nothing.
 */
import {
  LEAF_ALLOWED_ACTIONS,
  isNarrowingOf,
  leafDefinitionRefusal,
  leafEdgesFor,
  leafSessionPolicy,
} from '../../lambda/src/lib/fan-out-leaf-session';
import { grantEdgesFor, grantDefinitionOf, type GrantCatalog } from '../../lambda/src/lib/assistant-grant';

const CATALOG: GrantCatalog = {
  edges: new Set(['base', 'utility', 'speak', 'context', 'platform', 'telemetry', 'dashboard', 'models-all', 'models-haiku', 'models-sonnet', 'models-opus', 'image-titan']),
  alwaysModelKeys: ['haiku', 'sonnet'],
  defaultImageModelKey: '',
};

const DEFINITION = grantDefinitionOf({
  modelKey: 'sonnet',
  models: { default: 'sonnet', classifier: 'haiku' },
  tools: ['load_company_context', 'read_deployment_health'],
  delegation: { incident: { leafModelKey: 'haiku', leafTools: ['load_company_context', 'read_deployment_health'] } },
})!;

describe('the leaf\'s edges are computed from the turn session\'s, as an intersection', () => {
  const turn = grantEdgesFor(DEFINITION, undefined, CATALOG);

  it('the turn session carries base and its own edges; the leaf carries only its model and its tools\' edges', () => {
    expect(turn).toEqual(expect.arrayContaining(['base', 'context', 'telemetry']));
    const out = leafEdgesFor(turn, { modelKey: 'haiku', tools: ['load_company_context', 'read_deployment_health'] }, CATALOG);
    expect(out).toEqual({ edges: ['models-haiku', 'context', 'telemetry'] });
    expect(isNarrowingOf((out as { edges: string[] }).edges, turn)).toBe(true);
  });

  it('a leaf never carries base, speak, utility, dashboard, an image edge or every model', () => {
    const out = leafEdgesFor(turn, { modelKey: 'haiku', tools: ['load_company_context', 'read_deployment_health', 'search_corporate_travel'] }, CATALOG) as { edges: string[] };
    for (const e of ['base', 'speak', 'utility', 'dashboard', 'models-all', 'models-cn', 'image-titan']) expect(out.edges).not.toContain(e);
  });

  it('DENY: a tool whose edge the turn session lacks is refused, never granted', () => {
    const noContext = turn.filter((e) => e !== 'context');
    expect(leafEdgesFor(noContext, { modelKey: 'haiku', tools: ['load_company_context'] }, CATALOG)).toEqual({ refusal: expect.stringMatching(/needs the context grant/) });
  });

  it('DENY: a model the turn session does not reach, or one with no edge of its own, is refused', () => {
    const onlyHaiku = turn.filter((e) => !e.startsWith('models-')).concat('models-haiku');
    expect(leafEdgesFor(onlyHaiku, { modelKey: 'opus', tools: [] }, CATALOG)).toEqual({ refusal: expect.stringMatching(/not one the assistant's session reaches/) });
    expect(leafEdgesFor(turn, { modelKey: 'gpt_oss_120b', tools: [] }, CATALOG)).toEqual({ refusal: expect.stringMatching(/no grant edge of its own/) });
  });

  it('DENY: a tool a leaf may not run is refused at the vend too', () => {
    expect(leafEdgesFor(turn, { modelKey: 'haiku', tools: ['publish_dashboard'] }, CATALOG)).toEqual({ refusal: expect.stringMatching(/not one a leaf may run/) });
  });

  it('a set that is not a subset is told apart', () => {
    expect(isNarrowingOf(['models-haiku', 'context'], ['base', 'models-haiku'])).toBe(false);
    expect(isNarrowingOf(['models-opus'], ['base', 'models-all'])).toBe(true);
    expect(isNarrowingOf(['models-all'], ['base', 'models-haiku'])).toBe(false);
  });
});

describe('the vend allows only a leaf the assistant\'s own version declares', () => {
  it('allows the declared leaf', () => {
    expect(leafDefinitionRefusal(DEFINITION, { modelKey: 'haiku', tools: ['read_deployment_health'] })).toBeUndefined();
  });

  it('DENY: a leaf model the version does not route to is refused at runtime', () => {
    expect(leafDefinitionRefusal(DEFINITION, { modelKey: 'opus', tools: [] })).toMatch(/not one the assistant's version answers on/);
  });

  it('DENY: a leaf tool not on the assistant is refused at runtime', () => {
    expect(leafDefinitionRefusal(DEFINITION, { modelKey: 'haiku', tools: ['load_platform_info'] })).toMatch(/not the assistant's own/);
  });

  it('DENY: a leaf no fan-out declares, or an assistant with no approved version, is refused', () => {
    const noBlock = { ...DEFINITION, delegation: {} };
    expect(leafDefinitionRefusal(noBlock, { modelKey: 'haiku', tools: [] })).toMatch(/no fan-out the assistant's version declares/);
    expect(leafDefinitionRefusal(null, { modelKey: 'haiku', tools: [] })).toMatch(/no approved version/);
  });
});

describe('the inline session policy only denies, and denies every way out', () => {
  const policy = JSON.parse(leafSessionPolicy());

  it('holds one Deny and no Allow, so it narrows and grants nothing', () => {
    expect(policy.Statement).toHaveLength(1);
    expect(policy.Statement[0].Effect).toBe('Deny');
    expect(policy.Statement[0].Resource).toBe('*');
  });

  it('DENY: Amazon Chime SDK messaging, Lambda invokes (connector senders, the typed creator, a processor or router), EventBridge, SES and API routes are outside what it leaves', () => {
    const left = new Set<string>(policy.Statement[0].NotAction);
    for (const action of [
      'chime:SendChannelMessage', 'chime:UpdateChannelMessage', 'chime:CreateChannelMembership',
      'lambda:InvokeFunction', 'events:PutEvents', 'ses:SendEmail', 'execute-api:Invoke',
      'dynamodb:PutItem', 's3:PutObject', 'sts:AssumeRole', 'states:StartExecution', 'sns:Publish', 'sqs:SendMessage',
    ]) expect(left.has(action)).toBe(false);
    expect([...left].sort()).toEqual([...LEAF_ALLOWED_ACTIONS].sort());
  });

  it('leaves only reads and the model call', () => {
    for (const a of LEAF_ALLOWED_ACTIONS) expect(a).toMatch(/^(bedrock:InvokeModel|bedrock:InvokeModelWithResponseStream|s3:GetObject|s3:ListBucket|kms:Decrypt|cloudwatch:(Get|List|Describe))/);
  });
});
