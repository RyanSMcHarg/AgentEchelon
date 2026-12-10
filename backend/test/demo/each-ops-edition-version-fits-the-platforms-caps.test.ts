/**
 * EACH OPS EDITION'S VERSION FITS THE PLATFORM'S CAPS, AS /import AND /activate CHECK IT (ADR-061 decision 1; integrated edition PLAN).
 *
 * A version holds at most `MAX_VERSION_EVENT_WORKFLOWS` event workflows, each of at most `MAX_EVENT_WORKFLOW_STEPS` steps, and the import
 * refuses one that does not (`welcomeWorkflowErrors`, `versionEventWorkflowsErrors`), so an edition over a cap can never be imported or
 * activated. Each edition's whole version, the client edition's and the integrated edition's, is checked here with the very function the
 * import applies, against the task machines its own intent pack offers, with the process it imports beside it, so neither can drift
 * over a cap again.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { MAX_EVENT_WORKFLOW_STEPS, MAX_VERSION_EVENT_WORKFLOWS, versionEventWorkflowsErrors } from '../../lambda/src/lib/event-workflow';
import { welcomeWorkflowErrors } from '../../lambda/src/lib/profile-lifecycle';
import { parseIntentPack, taskStateMachines } from '../../lambda/src/lib/intent-pack';
import { opsAssistantManifest, opsIncidentProcess } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { integratedOpsAssistantManifest, integratedOpsIncidentProcess } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';

// BOTH EDITIONS RUN ON THE SERVICE TEAM'S CONVERSATION TYPES, as the deployment's registry rows install them in every handler.
beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

const editions = [
  ['the client edition', () => ({ manifest: opsAssistantManifest(), processes: opsIncidentProcess() })],
  ['the integrated edition', () => ({ manifest: integratedOpsAssistantManifest(), processes: integratedOpsIncidentProcess() })],
] as const;

describe.each(editions)('%s', (_label, edition) => {
  const { manifest, processes } = edition();
  const workflows = manifest.body.eventWorkflows ?? {};

  it('holds at most MAX_VERSION_EVENT_WORKFLOWS workflows, each of at most MAX_EVENT_WORKFLOW_STEPS steps', () => {
    expect(Object.keys(workflows).length).toBeLessThanOrEqual(MAX_VERSION_EVENT_WORKFLOWS);
    for (const [name, wf] of Object.entries(workflows)) expect([name, Object.keys(wf.states).length <= MAX_EVENT_WORKFLOW_STEPS]).toEqual([name, true]);
    expect(versionEventWorkflowsErrors(workflows)).toEqual([]);
  });

  it('passes the checks /import and /activate apply to its whole version, its process beside it', () => {
    const machines = taskStateMachines(parseIntentPack(JSON.stringify(manifest.body.intentPack ?? {})));
    expect(welcomeWorkflowErrors({ ...manifest.body, processes }, machines)).toEqual([]);
  });
});
