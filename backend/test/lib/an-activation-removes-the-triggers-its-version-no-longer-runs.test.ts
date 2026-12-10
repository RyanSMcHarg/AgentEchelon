/**
 * AN ACTIVATION REMOVES THE TRIGGERS ITS VERSION NO LONGER RUNS (DESIGN-EVENT-TARGETS section 7).
 *
 * What it proves: once a version is activated, manage-profiles names the assistant to the trigger service, which reads that
 * assistant's active version itself and removes each rule attached for it whose workflow now starts on a lifecycle event or is
 * gone, as a removal does (the target, then the rule, then the team conversation's tag); a rule whose workflow still runs on an
 * attached event stays, a shipped workflow the version runs without declaring it among them; DENY: another assistant's rule, or one attached for none, is never touched; a rule that cannot be removed
 * is left and logged, and the activation stands.
 */
const mockRequireAdmin = jest.fn();
const mockChimeSend = jest.fn();
jest.mock('../../lambda/src/lib/auth', () => ({ requireAdmin: (...a: unknown[]) => mockRequireAdmin(...a) }));
jest.mock('../../lib/profile-registry', () => ({ ...jest.requireActual('../../lib/profile-registry'), loadProfileRegistry: jest.fn(async () => undefined) }));
jest.mock('../../lambda/src/lib/chime/clients', () => ({ chimeMessagingClient: () => ({ send: (...a: unknown[]) => mockChimeSend(...a) }) }));

import { readFileSync } from 'fs';
import { join } from 'path';
import { EventBridgeClient } from '@aws-sdk/client-eventbridge';
import { SSMClient } from '@aws-sdk/client-ssm';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { InvokeCommand } from '@aws-sdk/client-lambda';

const ebSend = jest.spyOn(EventBridgeClient.prototype, 'send') as unknown as jest.Mock;
const ssmSend = jest.spyOn(SSMClient.prototype, 'send') as unknown as jest.Mock;
const docSend = jest.spyOn(DynamoDBDocumentClient.prototype, 'send') as unknown as jest.Mock;
let api: typeof import('../../lambda/src/event-triggers-api');

const RULE = (kind: 'trigger' | 'watch', id: string) => `ae-premium-${kind}-${id}`;
const ARN = (name: string) => `arn:aws:events:us-east-1:111122223333:rule/${name}`;
/** The rules the deployment holds, each with its tags. */
const RULES: Record<string, Array<{ Key: string; Value: string }>> = {
  // The ops assistant's team-conversation trigger on a workflow its new version starts on a lifecycle event.
  [RULE('trigger', 'aaaaaaaaaaaa')]: [{ Key: 'classification', Value: 'premium' }, { Key: 'team-room', Value: 'ops-team' }, { Key: 'workflow', Value: 'incident-triage' }, { Key: 'assistant', Value: 'ops-premium' }],
  // Its watch trigger on a workflow the new version still runs on an attached event.
  [RULE('watch', 'bbbbbbbbbbbb')]: [{ Key: 'classification', Value: 'premium' }, { Key: 'conversation-type', Value: 'ops' }, { Key: 'workflow', Value: 'incident-updated' }, { Key: 'assistant', Value: 'ops-premium' }],
  // Its watch trigger on a workflow the new version no longer declares.
  [RULE('watch', 'cccccccccccc')]: [{ Key: 'classification', Value: 'premium' }, { Key: 'conversation-type', Value: 'ops' }, { Key: 'workflow', Value: 'retired-workflow' }, { Key: 'assistant', Value: 'ops-premium' }],
  // Another assistant's rule on a workflow of the same name, and one attached for no assistant.
  [RULE('trigger', 'dddddddddddd')]: [{ Key: 'classification', Value: 'premium' }, { Key: 'team-room', Value: 'ops-team' }, { Key: 'workflow', Value: 'incident-triage' }, { Key: 'assistant', Value: 'advisor-premium' }],
  [RULE('trigger', 'eeeeeeeeeeee')]: [{ Key: 'classification', Value: 'premium' }, { Key: 'team-room', Value: 'ops-team' }, { Key: 'workflow', Value: 'incident-triage' }],
};
const ACTIVE = { eventWorkflows: { 'incident-triage': { on: 'conversation-opened' }, 'incident-updated': { on: 'event-received' } } };
const calls = (name: string) => ebSend.mock.calls.map(([c]) => c as { constructor: { name: string }; input: Record<string, unknown> }).filter((c) => c.constructor.name === name).map((c) => c.input);
let failDelete: string | undefined;
let failTags: string | undefined;

beforeAll(async () => {
  process.env.APP_INSTANCE_ARN = 'arn:aws:chime:us-east-1:111122223333:app-instance/i';
  process.env.EVENT_TRIGGER_RULE_PREFIX = 'ae-';
  process.env.SSM_ROOT = '/ae';
  process.env.EXPERIMENTS_TABLE = 'experiments';
  api = await import('../../lambda/src/event-triggers-api');
});

beforeEach(() => {
  jest.clearAllMocks();
  failDelete = undefined;
  failTags = undefined;
  mockChimeSend.mockResolvedValue({});
  docSend.mockResolvedValue({ Items: [] });
  ssmSend.mockImplementation(async (cmd: { constructor: { name: string }; input: { Name: string } }) => {
    if (cmd.constructor.name === 'GetParameterCommand' && cmd.input.Name.endsWith('/ops-premium/definition:active')) return { Parameter: { Value: JSON.stringify(ACTIVE) } };
    throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
  });
  ebSend.mockImplementation(async (cmd: { constructor: { name: string }; input: Record<string, any> }) => {
    switch (cmd.constructor.name) {
      case 'ListRulesCommand': return { Rules: [...Object.keys(RULES).map((Name) => ({ Name, Arn: ARN(Name) })), { Name: 'ae-admin-notice-alarm', Arn: ARN('ae-admin-notice-alarm') }] };
      case 'ListTagsForResourceCommand':
        if (failTags && String(cmd.input.ResourceARN).endsWith(`/${failTags}`)) throw Object.assign(new Error('x'), { name: 'ThrottlingException' });
        return { Tags: RULES[String(cmd.input.ResourceARN).split('/').pop()!] ?? [] };
      case 'RemoveTargetsCommand': return { FailedEntryCount: 0 };
      case 'DeleteRuleCommand':
        if (cmd.input.Name === failDelete) throw Object.assign(new Error('x'), { name: 'InternalException' });
        return {};
      default: throw new Error(`unexpected ${cmd.constructor.name}`);
    }
  });
});

const sweep = () => api.handler({ aeTriggerSweep: { assistant: 'ops-premium' } });

describe('an activation that moves a workflow to a lifecycle event', () => {
  it("removes its rule: the target, then the rule, then the team conversation's tag; and a workflow the version no longer declares too", async () => {
    expect((await sweep()).statusCode).toBe(200);
    expect(calls('DeleteRuleCommand').map((i) => i.Name).sort()).toEqual([RULE('trigger', 'aaaaaaaaaaaa'), RULE('watch', 'cccccccccccc')]);
    const untag = mockChimeSend.mock.calls.map(([c]) => c as { constructor: { name: string }; input: { ResourceARN: string; TagKeys: string[] } }).filter((c) => c.constructor.name === 'UntagResourceCommand');
    expect(untag.map((c) => c.input.TagKeys)).toEqual([['event-rule:aaaaaaaaaaaa']]);
    expect(untag[0].input.ResourceARN).toMatch(/\/channel\/team-ops-team-premium$/);
    // THE ORDER A REMOVAL TAKES: the target before the rule, the rule before the tag, so a rule that stays keeps its tag.
    const removeA = ebSend.mock.calls.findIndex(([c]) => (c as { constructor: { name: string }; input: { Rule?: string } }).constructor.name === 'RemoveTargetsCommand' && (c as { input: { Rule?: string } }).input.Rule === RULE('trigger', 'aaaaaaaaaaaa'));
    const deleteA = ebSend.mock.calls.findIndex(([c]) => (c as { constructor: { name: string }; input: { Name?: string } }).constructor.name === 'DeleteRuleCommand' && (c as { input: { Name?: string } }).input.Name === RULE('trigger', 'aaaaaaaaaaaa'));
    expect(ebSend.mock.invocationCallOrder[deleteA]).toBeLessThan(mockChimeSend.mock.invocationCallOrder[0]);
    expect(removeA).toBeLessThan(deleteA);
  });

  it('keeps a rule whose workflow the version still runs on an attached event', async () => {
    await sweep();
    expect(calls('DeleteRuleCommand').map((i) => i.Name)).not.toContain(RULE('watch', 'bbbbbbbbbbbb'));
  });

  it('keeps a rule whose workflow the version runs without declaring it, as the shipped workflow of that name on an attached event', async () => {
    ssmSend.mockImplementation(async (cmd: { constructor: { name: string }; input: { Name: string } }) => {
      if (cmd.input.Name.endsWith('/ops-premium/definition:active')) return { Parameter: { Value: JSON.stringify({ eventWorkflows: { 'incident-triage': { on: 'conversation-opened' } } }) } };
      throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
    });
    await sweep();
    const deleted = calls('DeleteRuleCommand').map((i) => i.Name);
    expect(deleted).not.toContain(RULE('watch', 'bbbbbbbbbbbb'));
    expect(deleted).toContain(RULE('trigger', 'aaaaaaaaaaaa'));
  });

  it('a version that declares no event workflow runs the shipped ones alone: their rules are kept and the rest removed', async () => {
    ssmSend.mockImplementation(async (cmd: { constructor: { name: string }; input: { Name: string } }) => {
      if (cmd.input.Name.endsWith('/ops-premium/definition:active')) return { Parameter: { Value: JSON.stringify({ persona: 'ops' }) } };
      throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
    });
    await sweep();
    // Both shipped workflows run on an attached event, so their rules stay; the workflow nothing ships or declares goes.
    expect(calls('DeleteRuleCommand').map((i) => i.Name)).toEqual([RULE('watch', 'cccccccccccc')]);
  });

  it('DENY: a definition that cannot be read, or that names a stored body without listing it, has nothing removed', async () => {
    for (const value of ['{not json', 'null', '[]', JSON.stringify({ eventWorkflowsRef: 'bodies/ops-premium/7' })]) {
      ssmSend.mockReset();
      ssmSend.mockImplementation(async (cmd: { constructor: { name: string }; input: { Name: string } }) => {
        if (cmd.input.Name.endsWith('/ops-premium/definition:active')) return { Parameter: { Value: value } };
        throw Object.assign(new Error('nf'), { name: 'ParameterNotFound' });
      });
      expect([value, await api.sweepAssistantTriggers('ops-premium')]).toEqual([value, { removed: [], failed: [], unchecked: [] }]);
    }
    expect(calls('DeleteRuleCommand')).toEqual([]);
  });

  it('DENY: another assistant\'s rule, one attached for none, and a rule the trigger service does not own are never touched', async () => {
    await sweep();
    const deleted = calls('DeleteRuleCommand').map((i) => i.Name);
    for (const kept of [RULE('trigger', 'dddddddddddd'), RULE('trigger', 'eeeeeeeeeeee'), 'ae-admin-notice-alarm']) expect(deleted).not.toContain(kept);
    expect(calls('ListTagsForResourceCommand').map((i) => i.ResourceARN)).not.toContain(ARN('ae-admin-notice-alarm'));
  });

  it('DENY: an assistant with no readable active version has nothing removed', async () => {
    ssmSend.mockRejectedValue(Object.assign(new Error('nf'), { name: 'ParameterNotFound' }));
    expect(await api.sweepAssistantTriggers('ops-premium')).toEqual({ removed: [], failed: [], unchecked: [] });
    expect(calls('DeleteRuleCommand')).toEqual([]);
  });
});

describe('a cleanup that fails never fails the activation', () => {
  it('a rule that cannot be removed is left and logged, and the others are removed', async () => {
    failDelete = RULE('trigger', 'aaaaaaaaaaaa');
    const out = await api.sweepAssistantTriggers('ops-premium');
    expect(out.failed).toEqual([RULE('trigger', 'aaaaaaaaaaaa')]);
    expect(out.removed).toEqual(['cccccccccccc']);
    // ITS RULE STAYS, AND SO DOES ITS TAG: the console still lists it, and it is still removable there.
    expect(mockChimeSend.mock.calls.filter(([c]) => (c as { constructor: { name: string } }).constructor.name === 'UntagResourceCommand')).toEqual([]);
    expect((await sweep()).statusCode).toBe(200);
  });

  it("a rule whose tags cannot be read is counted apart, never as this assistant's failure", async () => {
    failTags = RULE('trigger', 'dddddddddddd');
    const out = await api.sweepAssistantTriggers('ops-premium');
    expect(out.unchecked).toEqual([RULE('trigger', 'dddddddddddd')]);
    expect(out.failed).toEqual([]);
  });

  it('manage-profiles asks for the cleanup after each activation, asynchronously, and an invoke that fails is only logged', async () => {
    const { sweepTriggersAfterActivation } = await import('../../lambda/src/manage-profiles');
    process.env.EVENT_TRIGGERS_FUNCTION = 'ae-EventTriggersFn';
    const sent: InvokeCommand[] = [];
    await sweepTriggersAfterActivation('ops-premium', async (c) => { sent.push(c); return {}; });
    expect(sent[0].input).toMatchObject({ FunctionName: 'ae-EventTriggersFn', InvocationType: 'Event' });
    expect(JSON.parse(Buffer.from(sent[0].input.Payload as Uint8Array).toString())).toEqual({ aeTriggerSweep: { assistant: 'ops-premium' } });
    await expect(sweepTriggersAfterActivation('ops-premium', async () => { throw new Error('down'); })).resolves.toBeUndefined();
    delete process.env.EVENT_TRIGGERS_FUNCTION;
    const src = readFileSync(join(__dirname, '../../lambda/src/manage-profiles.ts'), 'utf8');
    // AFTER EVERY ACTIVATION: the two activation routes, a rollback, and a promotion.
    expect(src.match(/await sweepTriggersAfterActivation\(profileName\);/g)).toHaveLength(3);
    expect(src).toContain('await sweepTriggersAfterActivation(live);');
  });

  it('the one new grant is manage-profiles\' invoke of the trigger service', () => {
    const stack = readFileSync(join(__dirname, '../../lib/stacks/admin-services-stack.ts'), 'utf8');
    expect(stack).toContain('this.triggersFn.grantInvoke(assistants.manageProfilesFn);');
    // A REORDERING FAILS THE SYNTH, never a silent skip of the wiring.
    expect(stack).toContain("if (!this.triggersFn) throw new Error('the event trigger service must be made before manage-profiles is wired to it');");
    expect(stack.indexOf('this.adminConversations(')).toBeLessThan(stack.indexOf('this.triggersFn.grantInvoke(assistants.manageProfilesFn);'));
  });
});

describe("an experiment's pinned versions keep the rules they run", () => {
  /**
   * The live assistant's version 3 still runs incident-triage on an attached event, and the candidate runs retired-workflow and
   * starts incident-triage on a lifecycle event (a workflow a version does not declare is read from the catalog, as the active one's is).
   */
  const VERSIONS: Record<string, unknown> = {
    '/ops-premium/definition:active': ACTIVE,
    '/ops-premium/definition:3': { eventWorkflows: { 'incident-triage': { on: 'event-received' } } },
    '/alt-ops-premium/definition:1': { eventWorkflows: { 'retired-workflow': { on: 'event-received' }, 'incident-triage': { on: 'conversation-opened' } } },
  };
  const experiment = (status: string, assistant = 'ops-premium') => ({
    status,
    variants: [
      { variantId: 'control', controlPin: { profileName: assistant, version: 3 } },
      { variantId: 'treatment', altPin: { profileName: `alt-${assistant}`, version: 1 } },
    ],
  });
  beforeEach(() => {
    ssmSend.mockImplementation(async (cmd: { input: { Name: string } }) => {
      const hit = Object.entries(VERSIONS).find(([k]) => cmd.input.Name.endsWith(k));
      if (hit) return { Parameter: { Value: JSON.stringify(hit[1]) } };
      throw Object.assign(new Error('nf'), { name: 'ParameterVersionNotFound' });
    });
  });
  const deleted = () => calls('DeleteRuleCommand').map((i) => i.Name);

  it.each(['active', 'paused', 'draft'])('a %s experiment keeps every rule its control or its candidate runs on an attached event', async (status) => {
    docSend.mockResolvedValue({ Items: [experiment(status)] });
    expect(await api.sweepAssistantTriggers('ops-premium')).toEqual({ removed: [], failed: [], unchecked: [] });
    expect(deleted()).toEqual([]);
    const read = ssmSend.mock.calls.map(([c]) => (c as { input: { Name: string } }).input.Name);
    expect(read).toEqual(expect.arrayContaining(['/ae/assistant/ops-premium/definition:3', '/ae/assistant/alt-ops-premium/definition:1']));
  });

  it("a completed experiment, or another assistant's, keeps nothing", async () => {
    // ANOTHER ASSISTANT'S PINS RUN EVERY WORKFLOW AT STAKE, so its experiment would keep both rules if it were read.
    VERSIONS['/advisor-premium/definition:3'] = { eventWorkflows: { 'incident-triage': { on: 'event-received' }, 'retired-workflow': { on: 'event-received' } } };
    VERSIONS['/alt-advisor-premium/definition:1'] = VERSIONS['/advisor-premium/definition:3'];
    try {
      docSend.mockResolvedValue({ Items: [experiment('completed'), experiment('deleted'), experiment('active', 'advisor-premium')] });
      await api.sweepAssistantTriggers('ops-premium');
      expect(deleted().sort()).toEqual([RULE('trigger', 'aaaaaaaaaaaa'), RULE('watch', 'cccccccccccc')]);
      const read = ssmSend.mock.calls.map(([c]) => (c as { input: { Name: string } }).input.Name);
      expect(read.filter((n) => n.includes('advisor-premium'))).toEqual([]);
    } finally {
      delete VERSIONS['/advisor-premium/definition:3'];
      delete VERSIONS['/alt-advisor-premium/definition:1'];
    }
  });

  it('a pinned version that no longer exists serves nothing, and the others still keep their rules', async () => {
    docSend.mockResolvedValue({ Items: [{ status: 'active', variants: [{ controlPin: { profileName: 'ops-premium', version: 9 } }, { altPin: { profileName: 'alt-ops-premium', version: 1 } }] }] });
    await api.sweepAssistantTriggers('ops-premium');
    expect(deleted()).toEqual([RULE('trigger', 'aaaaaaaaaaaa')]);
  });

  it('reads the experiments page by page, consistently, and only their statuses and pins', async () => {
    docSend.mockResolvedValueOnce({ Items: [], LastEvaluatedKey: { experimentId: 'e1' } }).mockResolvedValueOnce({ Items: [experiment('active')] });
    await api.sweepAssistantTriggers('ops-premium');
    expect(deleted()).toEqual([]);
    const scans = docSend.mock.calls.map(([c]) => (c as { input: Record<string, unknown> }).input);
    expect(scans).toEqual([
      expect.objectContaining({ TableName: 'experiments', ProjectionExpression: '#s, variants', ConsistentRead: true, ExclusiveStartKey: undefined }),
      expect.objectContaining({ ExclusiveStartKey: { experimentId: 'e1' } }),
    ]);
  });

  it('DENY: experiments that cannot be read, or a pinned version that exists but cannot be read, remove nothing', async () => {
    docSend.mockRejectedValue(Object.assign(new Error('x'), { name: 'ProvisionedThroughputExceededException' }));
    expect(await api.sweepAssistantTriggers('ops-premium')).toEqual({ removed: [], failed: [], unchecked: [] });
    docSend.mockResolvedValue({ Items: [experiment('active')] });
    ssmSend.mockImplementation(async (cmd: { input: { Name: string } }) => {
      if (cmd.input.Name.endsWith('/ops-premium/definition:active')) return { Parameter: { Value: JSON.stringify(ACTIVE) } };
      throw Object.assign(new Error('x'), { name: 'ThrottlingException' });
    });
    expect(await api.sweepAssistantTriggers('ops-premium')).toEqual({ removed: [], failed: [], unchecked: [] });
    expect(deleted()).toEqual([]);
  });

  it('the trigger service reads the experiments table by Scan alone, where the deployment runs experiments', () => {
    const stack = readFileSync(join(__dirname, '../../lib/stacks/admin-services-stack.ts'), 'utf8');
    expect(stack).toContain("sid: 'ReadExperimentPins', actions: ['dynamodb:Scan'], resources: [props.experimentsTable.tableArn]");
    expect(stack).toContain("triggersFn.addEnvironment('EXPERIMENTS_TABLE', props.experimentsTable.tableName);");
  });
});
