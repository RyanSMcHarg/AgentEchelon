/**
 * A FAN-OUT LEAF REACHES NOTHING ITS ASSISTANT DOES NOT (DESIGN-MULTI-AGENT-STRANDS-RUNTIME sections 6.2 and 6.3).
 *
 * The leaf's configuration is the intersection of the assistant's version, the version's delegation block and the
 * sub-task: a model the version answers on, the version's own read-only tools, narrowed by the sub-task and never widened.
 * Activation refuses a block that would reach further, and the delegate tool refuses a list over the block's bound with
 * a result the model reads, never a silent truncation.
 */
import {
  FAN_OUT_DEPLOYMENT_MAX_LEAVES,
  LEAF_TOOLS,
  checkDelegateInput,
  delegationBlockErrors,
  delegationFor,
  leafToolsFor,
  versionDelegationErrors,
  versionModelKeys,
  versionRoutesTo,
  type DelegationBlock,
} from '../../lambda/src/lib/fan-out-delegation';
import { validateBody } from '../../lambda/src/lib/profile-lifecycle';
import { getModelCatalog } from '../../lib/config/model-strategy';

const VERSION = {
  modelKey: 'sonnet',
  models: {
    default: 'sonnet',
    classifier: 'haiku',
    byIntent: { incident: { primary: 'sonnet', fallback: 'haiku', steps: { triage: { primary: 'opus' } } } },
  },
  tools: ['load_company_context', 'read_deployment_health', 'publish_dashboard'],
};

const BLOCK: DelegationBlock = {
  maxLeaves: 3,
  leafModelKey: 'haiku',
  leafTools: ['load_company_context', 'read_deployment_health'],
  briefing: 'Investigate one part of the incident.',
  nodeTimeoutMs: 60_000,
  timeoutMs: 120_000,
};

describe('a leaf model is one the assistant\'s version answers on', () => {
  it('reads every model the version routes to: default, classifier, each route\'s primary, fallback and step', () => {
    expect(versionModelKeys(VERSION).sort()).toEqual(['haiku', 'opus', 'sonnet']);
  });

  it('DENY: a leaf model the version does not route to is refused at activation, even where the catalog has it', () => {
    const errs = delegationBlockErrors('incident', { ...BLOCK, leafModelKey: 'gpt_oss_120b' }, VERSION);
    expect(errs.join('\n')).toMatch(/leafModelKey 'gpt_oss_120b' is not a model this version answers on/);
    expect(versionRoutesTo(VERSION, 'gpt_oss_120b')).toBe(false);
  });

  it('accepts a model the version routes to', () => {
    expect(delegationBlockErrors('incident', BLOCK, VERSION)).toEqual([]);
  });
});

describe('a leaf\'s tools are the assistant\'s own read-only tools', () => {
  it('DENY: a tool not on the assistant is refused', () => {
    const errs = delegationBlockErrors('incident', { ...BLOCK, leafTools: ['load_platform_info'] }, VERSION);
    expect(errs.join('\n')).toMatch(/'load_platform_info', which is not one of this assistant's tools/);
  });

  it('DENY: a state-changing, posting or proposing tool is refused whatever the assistant holds', () => {
    for (const t of ['publish_dashboard', 'advance_task_state', 'propose_meeting_invites', 'add_item', 'delegate_subtasks']) {
      const errs = delegationBlockErrors('incident', { ...BLOCK, leafTools: [t] }, { ...VERSION, tools: [...VERSION.tools, t] });
      expect(errs.join('\n')).toMatch(new RegExp(`'${t}', which a leaf may not run`));
    }
  });

  it('the leaf\'s tools are the block within the assistant\'s tools and the read-only set, narrowed by the sub-task', () => {
    expect(leafToolsFor(BLOCK, VERSION.tools)).toEqual(['load_company_context', 'read_deployment_health']);
    expect(leafToolsFor(BLOCK, VERSION.tools, ['read_deployment_health'])).toEqual(['read_deployment_health']);
    // An assistant that lost a tool since the block was written: the leaf loses it too.
    expect(leafToolsFor(BLOCK, ['read_deployment_health'])).toEqual(['read_deployment_health']);
    // A sub-task can only narrow: asking for nothing the block grants yields nothing.
    expect(leafToolsFor(BLOCK, VERSION.tools, ['load_platform_info'])).toEqual([]);
    // Every leaf tool is in the read-only set.
    for (const t of leafToolsFor(BLOCK, undefined)) expect(LEAF_TOOLS as readonly string[]).toContain(t);
  });
});

describe('the bound and the timeouts', () => {
  it('DENY: maxLeaves over the deployment\'s limit is refused at activation', () => {
    const errs = delegationBlockErrors('incident', { ...BLOCK, maxLeaves: FAN_OUT_DEPLOYMENT_MAX_LEAVES + 1 }, VERSION);
    expect(errs.join('\n')).toMatch(/maxLeaves must be an integer from 1 to 10/);
  });

  it('DENY: a timeout past the coordinator\'s, less the collation margin, and a node timeout past the whole are refused', () => {
    expect(delegationBlockErrors('incident', { ...BLOCK, timeoutMs: 290_000 }, VERSION).join('\n')).toMatch(/timeoutMs must be/);
    expect(delegationBlockErrors('incident', { ...BLOCK, nodeTimeoutMs: 150_000 }, VERSION).join('\n')).toMatch(/nodeTimeoutMs must be/);
  });

  it('a version with no delegation fans out on no intent; a block applies to its own intent only', () => {
    expect(versionDelegationErrors(VERSION)).toEqual([]);
    expect(delegationFor({ incident: BLOCK }, 'incident')).toBe(BLOCK);
    expect(delegationFor({ incident: BLOCK }, 'general')).toBeUndefined();
    expect(delegationFor(undefined, 'incident')).toBeUndefined();
  });

  it('activation (`validateBody`) refuses a block that reaches beyond its assistant', () => {
    const catalog = getModelCatalog('us-east-1', '111122223333');
    const errs = validateBody({ ...VERSION, delegation: { incident: { ...BLOCK, leafModelKey: 'gpt_oss_120b', leafTools: ['publish_dashboard'] } } } as never, catalog as never);
    expect(errs.join('\n')).toMatch(/leafModelKey 'gpt_oss_120b'/);
    expect(errs.join('\n')).toMatch(/'publish_dashboard', which a leaf may not run/);
  });
});

describe('the delegate tool\'s input', () => {
  const subtasks = (n: number) => Array.from({ length: n }, (_, i) => ({ key: `part-${i}`, task: `look at part ${i}` }));

  it('DENY: a list over maxLeaves is refused with a result the model reads, never truncated', () => {
    const out = checkDelegateInput({ purpose: 'triage', subtasks: subtasks(4) }, BLOCK);
    expect(out).toEqual({ refusal: expect.stringMatching(/at most 3 at once/) });
  });

  it('DENY: a sub-task asking for a tool outside the block is refused, naming what a leaf can run', () => {
    const out = checkDelegateInput({ purpose: 'p', subtasks: [{ key: 'a', task: 't', tools: ['publish_dashboard'] }] }, BLOCK);
    expect('refusal' in out && out.refusal).toMatch(/publish_dashboard, which a leaf of this assistant cannot run/);
  });

  it('refuses a duplicate key, an unsafe key and an empty task', () => {
    expect('refusal' in checkDelegateInput({ subtasks: [{ key: 'a', task: 't' }, { key: 'a', task: 'u' }] }, BLOCK)).toBe(true);
    expect('refusal' in checkDelegateInput({ subtasks: [{ key: 'a b/c', task: 't' }] }, BLOCK)).toBe(true);
    expect('refusal' in checkDelegateInput({ subtasks: [{ key: 'a', task: '  ' }] }, BLOCK)).toBe(true);
  });

  it('accepts up to maxLeaves sub-tasks, each narrowing its tools', () => {
    const out = checkDelegateInput({ purpose: 'triage', subtasks: [...subtasks(2), { key: 'logs', task: 'read logs', tools: ['read_deployment_health'] }] }, BLOCK);
    expect('input' in out && out.input.subtasks).toHaveLength(3);
    expect('input' in out && out.input.subtasks[2].tools).toEqual(['read_deployment_health']);
  });
});
