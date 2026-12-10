/**
 * THE INCIDENT'S ZOOM CALL IS STARTED AT ANY TIME (integrated edition): the lead's call offer ends after ten minutes, and a missed or
 * declined offer is not final. Anyone in the incident conversation asks Ops for the call; Ops answers in one line and its version's
 * workflow for the request creates the Zoom meeting for that conversation and tells the room where to join.
 *  - the integrated Ops version declares the intent single-turn, with its workflow, and passes the checks /import applies;
 *  - the client edition, which has no Zoom, declares neither;
 *  - the workflow creates the meeting for the asking conversation alone and says the link only after a create that succeeded;
 *  - DENY: the import's checks do read the request's workflow: one that sends to an undeclared connector event is refused.
 */
import { EVERY_EDITION_CONVERSATION_TYPES } from '../../../demo/portable-assistants/service-team';
import { welcomeWorkflowErrors } from '../../lambda/src/lib/profile-lifecycle';
import { versionIntentWorkflowsErrors } from '../../lambda/src/lib/intent-workflow';
import { parseIntentPack, taskStateMachines } from '../../lambda/src/lib/intent-pack';
import { contentHashOf } from '../../lambda/src/lib/profile-manifest';
import { opsAssistantManifest } from '../../../demo/portable-assistants/ops-assistant-manifest';
import { integratedOpsAssistantManifest, integratedOpsIncidentProcess } from '../../../demo/portable-assistants/integrated/integrated-workflows';
import { START_CALL_INTENT, startCallWorkflow, withStartCall } from '../../../demo/portable-assistants/integrated/zoom-call';
import { INTEGRATED_CONVERSATION_TYPES } from '../../../demo/portable-assistants/integrated/deployment-config';
import { installDeploymentConversationTypes } from '../../lib/config/conversation-types';

beforeAll(() => installDeploymentConversationTypes(EVERY_EDITION_CONVERSATION_TYPES));
afterAll(() => installDeploymentConversationTypes({}));

type Body = { intentPack?: { intents?: Array<{ key: string; delivery?: string }> }; intentWorkflows?: Record<string, unknown> };
const intents = (body: unknown) => ((body as Body).intentPack?.intents ?? []);
// THE CHECKS THE IMPORT APPLIES: the event workflows (`welcomeWorkflowErrors`) and the intent workflows against the pack the version serves
// (`versionIntentWorkflowsErrors`, as `intentWorkflowErrorsWithPack` calls it in profile-lifecycle.ts).
const checks = (body: Record<string, unknown>) => {
  const machines = taskStateMachines(parseIntentPack(JSON.stringify(body.intentPack ?? {})));
  const all = intents(body);
  return [
    ...welcomeWorkflowErrors({ ...body, processes: integratedOpsIncidentProcess() } as never, machines),
    ...versionIntentWorkflowsErrors((body as Body).intentWorkflows, {
      multiStepIntents: all.filter((i) => i.delivery === 'TASK_MULTI_STEP').map((i) => i.key), intents: all.map((i) => i.key), machines, requireDeclared: true,
    }),
  ];
};

describe('the integrated Ops answers a request for the call', () => {
  const manifest = integratedOpsAssistantManifest();

  it('declares the intent single-turn, with its workflow, and passes the checks /import applies; its hash is its body\'s', () => {
    expect(intents(manifest.body).find((i) => i.key === START_CALL_INTENT)).toMatchObject({ delivery: 'PLACEHOLDER_UPDATE' });
    expect((manifest.body as Body).intentWorkflows?.[START_CALL_INTENT]).toEqual(startCallWorkflow());
    expect(checks(manifest.body as never)).toEqual([]);
    expect(manifest.contentHash).toBe(contentHashOf(manifest.body));
  });

  it('creates the meeting for the asking conversation alone, and says the link only after a create that succeeded', () => {
    const wf = startCallWorkflow();
    expect(wf.states.create.notify).toEqual({ connector: 'zoom', event: 'zoom.create_meeting', values: { conversation: 'conversation' } });
    expect([wf.states.create.onSuccess, wf.states.create.onFailure]).toEqual(['tell', 'done']);
    expect(wf.states.tell.send).toMatchObject({ template: 'incident-zoom-call', to: 'room' });
  });

  it('the client edition, which has no Zoom, declares neither the intent nor its workflow', () => {
    const client = opsAssistantManifest();
    expect(intents(client.body).some((i) => i.key === START_CALL_INTENT)).toBe(false);
    expect((client.body as Body).intentWorkflows?.[START_CALL_INTENT]).toBeUndefined();
  });

  it('refuses to add the intent twice, so a pack that grows its own is revisited rather than shadowed', () => {
    expect(() => withStartCall(manifest)).toThrow(/already declares start_incident_call/);
  });

  it('DENY: the import\'s checks read the request\'s workflow: one sending an undeclared connector event is refused', () => {
    const wf = startCallWorkflow();
    const broken = { ...wf, states: { ...wf.states, create: { ...wf.states.create, notify: { connector: 'zoom', event: 'zoom.delete_account', values: { conversation: 'conversation' } } } } };
    const body = { ...(manifest.body as unknown as Record<string, unknown>), intentWorkflows: { ...((manifest.body as Body).intentWorkflows ?? {}), [START_CALL_INTENT]: broken } };
    expect(checks(body).join('\n')).toMatch(/start_incident_call/);
  });
});
