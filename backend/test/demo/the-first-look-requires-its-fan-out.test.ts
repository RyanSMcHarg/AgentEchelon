/**
 * THE FIRST LOOK REQUIRES ITS FAN-OUT (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 6.5, ADR-064 decision 3).
 *
 * `incident_first_look.reading_health` requires `delegate_subtasks`, so a read of the incident's health is left only once its two
 * investigations were dispatched. Held here for both editions' Ops versions, the bodies `npm run ops-assistant -- import` lands:
 *  - each runs the platform's machine, which declares the requirement, and each delegates the intent, so validate and
 *    activate accept the version (`requiredToolErrorDetails`, which holds a required fan-out to the version's `delegation`);
 *  - DENY: the same version without its delegation block is refused, naming the workflow and the step;
 *  - the step's prompt asks for the fan-out the version declares: two investigations, each on a tool a leaf of it may run,
 *    and the report the collated answer gives.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { SSMClient } from '@aws-sdk/client-ssm';
import { opsAssistantManifest, opsDelegation, OPS_FIRST_LOOK_INTENT } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { integratedOpsAssistantManifest } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';
import { parseIntentPack, taskStateMachines } from '../../lambda/src/lib/intent-pack';
import { requiredFanOutErrors, DELEGATE_SUBTASKS_TOOL_NAME } from '../../lambda/src/lib/fan-out-delegation';
import { requiredToolErrorDetails } from '../../lambda/src/lib/profile-lifecycle';
import { DEFAULT_TASK_STATE_MACHINES } from '../../lambda/src/lib/task-state-machines';

beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

/** An SSM client answering every parameter with the version's own pack inline, the shape `deploymentTaskMachines` reads. */
const ssmWithPack = (packJson: string) => ({ send: jest.fn(async () => ({ Parameter: { Value: packJson } })) }) as unknown as SSMClient;

const editions = [
  ['the client edition', () => opsAssistantManifest()],
  ['the integrated edition', () => integratedOpsAssistantManifest()],
] as const;

describe.each(editions)('%s Ops version', (_label, manifestOf) => {
  const body = manifestOf().body as Parameters<typeof requiredToolErrorDetails>[0];
  const packJson = JSON.stringify(body.intentPack ?? {});
  const machines = taskStateMachines(parseIntentPack(packJson));
  const multiStep = (body.intentPack?.intents ?? []).filter((i) => i.delivery === 'TASK_MULTI_STEP').map((i) => i.key);

  it('runs the first look as multi-step work on the platform\'s machine, whose read requires the fan-out', () => {
    expect(multiStep).toContain(OPS_FIRST_LOOK_INTENT);
    expect(machines[OPS_FIRST_LOOK_INTENT]).toEqual(DEFAULT_TASK_STATE_MACHINES.incident_first_look);
    expect(machines[OPS_FIRST_LOOK_INTENT].states.reading_health.requiresTool).toEqual([DELEGATE_SUBTASKS_TOOL_NAME]);
  });

  it('delegates the intent, so validate and activate accept the requirement', async () => {
    expect(requiredFanOutErrors(machines, multiStep, body.delegation)).toEqual([]);
    expect(await requiredToolErrorDetails(body, ssmWithPack(packJson), '/agent-echelon', 'ops-premium')).toEqual([]);
  });

  it('DENY: the same version without its delegation block is refused, naming the workflow and the step', async () => {
    const { delegation: _dropped, ...undelegated } = body;
    const errs = await requiredToolErrorDetails(undelegated, ssmWithPack(packJson), '/agent-echelon', 'ops-premium');
    expect(errs).toEqual([expect.objectContaining({
      code: 'required_fan_out_not_delegated',
      path: `workflows['${OPS_FIRST_LOOK_INTENT}'].steps['reading_health'].requiresTool`,
      params: { workflow: OPS_FIRST_LOOK_INTENT, state: 'reading_health', tool: DELEGATE_SUBTASKS_TOOL_NAME },
    })]);
  });
});

describe('the read\'s prompt asks for the fan-out the version declares', () => {
  const reading = DEFAULT_TASK_STATE_MACHINES.incident_first_look.states.reading_health;
  const block = opsDelegation()[OPS_FIRST_LOOK_INTENT];

  it('names the delegate tool and two investigations, within the block\'s limit, each on a tool a leaf of it may run', () => {
    expect(reading.prompt).toContain(DELEGATE_SUBTASKS_TOOL_NAME);
    expect(reading.prompt).toMatch(/two subtasks/);
    expect(block.maxLeaves).toBe(2);
    for (const tool of ['read_deployment_health', 'load_company_context']) {
      expect(reading.prompt).toContain(tool);
      expect(block.leafTools).toContain(tool);
    }
  });

  it('keeps the report the collated answer gives, and publishes the dashboard before the fan-out ends the turn', () => {
    expect(reading.prompt).toMatch(/Customer experience/);
    expect(reading.prompt).toMatch(/Which alarms are firing or recently changed state/);
    expect(reading.prompt).toMatch(/The one thing worth checking first/);
    expect(reading.prompt).toMatch(/publish_dashboard is available, publish the conversation's dashboard first/);
    expect(reading.tools).toContain('publish_dashboard');
  });

  it('the intent\'s instructions fan out on every read, and answer a question about a posted figure directly', () => {
    const intent = (opsAssistantManifest().body.intentPack?.intents ?? []).find((i) => i.key === OPS_FIRST_LOOK_INTENT) as { instructions?: string };
    expect(intent.instructions).toMatch(/Every read of the incident's health/);
    expect(intent.instructions).not.toMatch(/another read later[^.]*without delegating/i);
  });
});
