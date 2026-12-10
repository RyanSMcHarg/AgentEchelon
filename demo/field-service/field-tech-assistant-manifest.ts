/**
 * THE TROUBLESHOOTING ASSISTANT'S FIRST VERSION, AS A PROFILE MANIFEST: the `field` classification's primary
 * (`field-assist`), which works with the technician in a visit's private workspace (`visit-workspace`).
 *
 * Its workflows, in the platform's workflow practice (PLAN section 5a):
 *  - `workspace-opened` (`conversation-opened`): a send of `workspace-opening`, mentioning the technician.
 *  - `troubleshooting-ready` (`event-received`): the visit's `troubleshooting` hand-off, attached by the field team to the
 *    workspace that watches the visit's key (`handoffKey: { field: 'visit' }`). It carries the visit's id and nothing else,
 *    and its run joins the visit's process. A send of `troubleshooting-ready`.
 *  - `read_device_photo` (the intent's request-started workflow): a task on the intent's own machine
 *    (`PHOTO_READING_MACHINE`), where the assistant reads the photo through the built Converse image path
 *    (`attachmentsReadable`) and moves the task to the one state its reading supports. Edges branch on `task:state` alone:
 *    `retake` sends `photo-retake`; `no_match` sends `no-manual-match` (manual section 9.0, the help center); `hazardous` opens
 *    an approval that the technician alone decides (`decidedBy: ['technician']`) before `hazard-confirmed` or
 *    `hazard-declined`; `step_given` ends. A reading that could not run tells the workspace why and ends failed.
 *  - `call_help_center` (the intent's request-started workflow, Phase 4): the person who asked starts the call, on the
 *    request's own task: the platform's meeting offer states under the intent's key (`HELP_CENTER_CALL_MACHINE`), held by the
 *    requester as every request's own task is (ADR-067). The workspace's meeting starts, and the
 *    on-duty specialist (`specialist`, the `fs-help-center-on-duty` group admitted at `field`) is added to the workspace FOR
 *    THE CALL ALONE (`add` with `during: 'meeting'`): the meeting's end revokes it, and a backstop at the meeting's limit
 *    revokes it if the end is missed (`call-holdings.ts`). Nobody on duty, or a meeting that could not start, tells the
 *    workspace why and ends failed.
 *  - `request_still`: a still asked for during the call is asked of the technician privately (`still-requested`); the
 *    technician's app offers its camera beside the request (`asks: 'photo'`), and they post the still as their own attachment, which `read_device_photo` reads in the workspace.
 *
 * Imported through the portable-profiles route once the role is deployed:
 *
 *   npm run assistant -- import field-assist --manifest ../demo/field-service/field-tech-assistant-manifest.js --export fieldTechAssistantManifest
 *
 * The manifest names no ARN, account id or region (SPEC-PORTABLE-PROFILES FR14).
 */
import { fieldServiceIntentPack } from '../stratum-company/intent-packs.js';
import { FIELD_ASSIST_PERSONA } from '../stratum-company/personas.js';
import { FIELD_ASSIST_BOUNDARY } from '../stratum-company/boundaries.js';
import { FIELD_SERVICE_PROFILES } from './deployment-config.js';
import { bodyFrom, ensureModelsBundle } from '../../backend/lambda/src/lib/active-profile.js';
import { MANIFEST_SCHEMA_VERSION, contentHashOf, type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
import type { EventWorkflow, VersionProcess } from '../../backend/lambda/src/lib/event-workflow.js';
import { RELEASE_STORE } from '../../backend/lambda/src/lib/release.js';
import { SERVICE_VISIT_PROCESS } from './visit-workflows.js';
import type { IntentWorkflow } from '../../backend/lambda/src/lib/intent-workflow.js';
import { DEFAULT_TASK_STATE_MACHINES, type TaskStateMachine } from '../../backend/lambda/src/lib/task-state-machines.js';
import { UNIVERSAL_INTENT_KEYS, intentKeysOf } from '../../backend/lambda/src/lib/intent-pack.js';
import { TRIVIAL_ROUTE_KEYS } from '../../backend/lambda/src/lib/model-resolver.js';

/** The assistant this manifest is for: the `field` classification's primary. */
export const FIELD_TECH_ASSISTANT = 'field-assist';
/** The intent a technician's photo is classified to. */
export const PHOTO_INTENT = 'read_device_photo';
/** The intent a technician's ask for the help center is classified to. */
export const CALL_HELP_CENTER_INTENT = 'call_help_center';
/** The intent a request for a still during the call is classified to. */
export const STILL_INTENT = 'request_still';


/**
 * THE PHOTO READING: one judgment, recorded as data. The assistant reads the photo and moves the task to exactly one terminal
 * state; the workflow decides from that state, never from the words of its reply (D11).
 */
/** The help-center call request: the platform's meeting offer, under the intent's own key, so the request is its own task. */
export const HELP_CENTER_CALL_MACHINE: TaskStateMachine = DEFAULT_TASK_STATE_MACHINES.meeting_offer;

export const PHOTO_READING_MACHINE: TaskStateMachine = {
  initial: 'reading',
  states: {
    reading: {
      label: 'Reading the photo',
      prompt:
        'Read the photo the technician posted: the model, the serial, the error code on the display, each with how sure you are. '
        + 'Look the code up in edge-gateway-error-codes.json and its first step in edge-gateway-manual.json with load_company_context. '
        + 'Then call advance_task_state once, in this turn: "retake" if any reading you need is unclear (glare, blur, cut off), and ask '
        + 'for another photo; "no_match" if no code or section matches; "hazardous" if the step you would give is marked hazardous, '
        + 'giving the step and its section and its confirmation; otherwise "step_given", giving the one next step and its section.',
      transitions: ['retake', 'no_match', 'hazardous', 'step_given'],
      tools: ['load_company_context'],
      requiresTool: ['load_company_context'],
    },
    retake: { label: 'Retake asked', transitions: [], terminal: 'success' },
    no_match: { label: 'No manual match', transitions: [], terminal: 'success' },
    hazardous: { label: 'Hazardous step', transitions: [], terminal: 'success' },
    step_given: { label: 'Step given', transitions: [], terminal: 'success' },
  },
} as TaskStateMachine;

/** The troubleshooting assistant's event workflows. */
export function fieldTechEventWorkflows(): Record<string, EventWorkflow> {
  return {
    'workspace-opened': {
      on: 'conversation-opened',
      types: ['visit-workspace'],
      initial: 'tell',
      states: {
        tell: { label: 'Workspace opened', description: 'The technician is told what the workspace is for.', send: { to: 'room', template: 'workspace-opening', mention: { technician: 'participantRole:technician' } }, onSuccess: 'done', onFailure: 'done' },
        done: { disposition: 'success' },
      },
    },
    'troubleshooting-ready': {
      on: 'event-received',
      types: ['visit-workspace'],
      initial: 'tell',
      states: {
        tell: { label: 'Troubleshooting ready', description: 'The visit handed troubleshooting over on arrival; the technician is asked for a photo.', send: { to: 'room', template: 'troubleshooting-ready', mention: { technician: 'participantRole:technician' } }, onSuccess: 'done', onFailure: 'done' },
        done: { disposition: 'success' },
      },
    },
    'visit-summary': visitSummaryWorkflow(),
  };
}

/**
 * THE VISIT SUMMARY, RELEASED TO THE VISIT ONLY ONCE THE TECHNICIAN APPROVES IT (owner answer A; DESIGN-PROCESSES section 13).
 * `visit.completed` reaches the workspace through a watch trigger on the visit's key at `field`. The troubleshooting assistant
 * drafts the summary from the workspace as a file; the technician alone approves the version the card shows
 * (`decidedBy: ['technician']`); only on `approved` does the hand-off step release that exact text and put `summary`, which carries
 * the visit's id and the release's id and nothing else. A declined summary releases nothing, and every failure tells the
 * workspace and ends failed.
 */
export function visitSummaryWorkflow(): EventWorkflow {
  const state = (s: string) => ({ when: { 'task:state': s } });
  return {
    on: 'event-received',
    types: ['visit-workspace'],
    initial: 'draft',
    states: {
      draft: {
        label: 'Summary drafted', description: 'The assistant drafts the visit summary the customer will read.',
        agent: { prompt: 'visit-summary-draft', reads: 'messages', to: 'room', deadlineMs: 60_000, deliver: 'file', fallback: { send: { to: 'room', template: 'summary-not-drafted' } } },
        onSuccess: 'approve', onFailure: 'failed',
      },
      approve: {
        label: 'Summary approved', description: 'The technician approves the summary before the customer sees it.',
        task: { machine: 'approval', by: { participantRole: 'technician' }, decidedBy: ['technician'], assigned: { template: 'summary-approval' }, deadline: { afterMinutes: 240 } },
        onSuccess: [{ to: 'release', ...state('approved') }, { to: 'tell-not-released' }],
        onFailure: 'tell-not-released',
      },
      release: {
        label: 'Summary released', description: 'The approved text is released to the visit, and the visit is told by reference.',
        handoff: { process: SERVICE_VISIT_PROCESS, name: 'summary', fields: { visit: 'event:key', summary: 'release:approve' } },
        onSuccess: 'tell-released', onFailure: 'tell-release-failed',
      },
      'tell-released': { label: 'Released', description: 'The technician is told the customer will see the approved summary.', send: { to: 'room', template: 'summary-released' }, onSuccess: 'done', onFailure: 'done' },
      'tell-not-released': { label: 'Not released', description: 'The summary was not approved; nothing reaches the customer.', send: { to: 'room', template: 'summary-not-released' }, onSuccess: 'done', onFailure: 'done' },
      'tell-release-failed': { label: 'Release failed', description: 'The approved summary could not be released; the workspace is told.', send: { to: 'room', template: 'summary-release-failed' }, onSuccess: 'failed', onFailure: 'failed' },
      done: { disposition: 'success' },
      failed: { disposition: 'failure' },
    },
  };
}

/**
 * THE FIELD TEAM'S PART OF THE SERVICE VISIT: the summary workflow, and the one hand-off it sends, `summary`, whose `summary`
 * field is a reference to the platform's release store (`ref`, `release`). The visit's dispatch assistant attaches it at `shared`
 * to the visit that watches the key the `visit` field names.
 */
export const FIELD_SUMMARY_HANDOFFS: NonNullable<VersionProcess['handoffs']> = {
  summary: { fields: { visit: { type: 'id' }, summary: { type: 'ref', store: RELEASE_STORE } } },
};
export function fieldTechProcesses(): Record<string, VersionProcess> {
  return {
    [SERVICE_VISIT_PROCESS]: {
      label: 'Service visit summary',
      description: 'The technician approves the visit summary in the workspace, and only the approved text reaches the visit.',
      workflows: ['visit-summary'],
      handoffs: FIELD_SUMMARY_HANDOFFS,
    },
  };
}

/** The photo's request-started workflow: one reading, then what its state decides. */
export function fieldTechIntentWorkflows(): Record<string, IntentWorkflow> {
  const state = (s: string) => ({ when: { 'task:state': s } });
  return {
    [PHOTO_INTENT]: {
      on: { intent: PHOTO_INTENT },
      // Run in the technician's workspace, whose `technician` role has one holder: the task is theirs.
      types: ['visit-workspace'],
      initial: 'read',
      states: {
        read: {
          label: 'Photo read', description: 'The assistant reads the photo and gives one cited step, a retake, a hazard check or no match.',
          task: { machine: PHOTO_INTENT, for: 'requester' },
          onSuccess: [{ to: 'tell-retake', ...state('retake') }, { to: 'tell-no-match', ...state('no_match') }, { to: 'hazard-confirm', ...state('hazardous') }, { to: 'done' }],
          onFailure: 'tell-not-read',
        },
        'tell-retake': { label: 'Retake', description: 'The technician is asked for a clearer photo.', send: { to: 'room', template: 'photo-retake' }, onSuccess: 'done', onFailure: 'done' },
        'tell-no-match': { label: 'No manual match', description: 'No section matches; the technician is pointed to the help center.', send: { to: 'room', template: 'no-manual-match' }, onSuccess: 'done', onFailure: 'done' },
        'hazard-confirm': {
          label: 'Hazardous step confirmed', description: 'The technician confirms it is safe before a step on the hazardous list.',
          task: { machine: 'approval', by: { participantRole: 'technician' }, decidedBy: ['technician'], assigned: { template: 'hazard-confirmation' }, deadline: { afterMinutes: 30 } },
          onSuccess: [{ to: 'tell-confirmed', ...state('approved') }, { to: 'tell-declined' }],
          onFailure: 'tell-declined',
        },
        'tell-confirmed': { label: 'Go ahead', description: 'The technician may do the step.', send: { to: 'room', template: 'hazard-confirmed' }, onSuccess: 'done', onFailure: 'done' },
        'tell-declined': { label: 'Not confirmed', description: 'The step is not done.', send: { to: 'room', template: 'hazard-declined' }, onSuccess: 'done', onFailure: 'done' },
        // A READING THAT COULD NOT RUN IS NEVER SILENT: the workspace is told, and the run ends failed.
        'tell-not-read': { label: 'Photo not read', description: 'The reading could not run; the workspace is told.', send: { to: 'room', template: 'photo-not-read' }, onSuccess: 'failed', onFailure: 'failed' },
        done: { disposition: 'success' },
        failed: { disposition: 'failure' },
      },
    } as unknown as IntentWorkflow,
    // THE HELP-CENTER CALL: the specialist is in the call, so they are in the workspace, and only for the call.
    [CALL_HELP_CENTER_INTENT]: {
      on: { intent: CALL_HELP_CENTER_INTENT },
      // Run in the technician's workspace, whose `technician` role has one holder: the task is theirs.
      types: ['visit-workspace'],
      initial: 'offer-call',
      states: {
        'offer-call': {
          label: 'Help center call', description: 'The person who asked decides whether to call the help center now.',
          // THE REQUEST'S OWN TASK IS THE OFFER (ADR-067: a multi-step request opens its own task), held by its requester: the
          // platform's meeting offer states, under the intent's key (`HELP_CENTER_CALL_MACHINE`).
          task: { machine: CALL_HELP_CENTER_INTENT, assigned: { template: 'help-center-call-offer' }, deadline: { afterMinutes: 10 } },
          onSuccess: [{ to: 'start-call', ...state('start') }, { to: 'done' }],
          onFailure: 'done',
        },
        'start-call': {
          label: 'Call started', description: 'The meeting of the workspace starts, and the app of the technician rings.',
          action: { tool: 'start_meeting', ringSeconds: 30 }, onSuccess: 'add-specialist', onFailure: 'tell-call-failed',
        },
        'add-specialist': {
          label: 'Specialist added', description: 'The on-duty specialist joins the workspace for this call alone.',
          add: { role: 'specialist', during: 'meeting' }, onSuccess: 'tell-specialist-added', onFailure: 'tell-no-specialist',
        },
        'tell-specialist-added': { label: 'Specialist asked', description: 'The workspace is told the help center was brought in.', send: { to: 'room', template: 'help-center-called' }, onSuccess: 'done', onFailure: 'done' },
        // NOBODY ON DUTY, OR A CALL THAT COULD NOT START, IS NEVER SILENT: the workspace is told, and the run ends failed.
        'tell-no-specialist': { label: 'Nobody on duty', description: 'Nobody on duty could be added; the workspace is told.', send: { to: 'room', template: 'help-center-not-reached' }, onSuccess: 'failed', onFailure: 'failed' },
        'tell-call-failed': { label: 'Call not started', description: 'The meeting could not start; the workspace is told.', send: { to: 'room', template: 'help-center-call-failed' }, onSuccess: 'failed', onFailure: 'failed' },
        done: { disposition: 'success' },
        failed: { disposition: 'failure' },
      },
    } as unknown as IntentWorkflow,
    // A STILL, ASKED OF THE TECHNICIAN ALONE: they post it as their own attachment, never the specialist's device for them.
    [STILL_INTENT]: {
      on: { intent: STILL_INTENT },
      initial: 'ask-still',
      states: {
        'ask-still': {
          label: 'Still asked', description: 'The technician is asked, privately, to post a still from the call.',
          send: { to: { participantRole: 'technician' }, template: 'still-requested', asks: 'photo' }, onSuccess: 'done', onFailure: 'tell-still-not-asked',
        },
        'tell-still-not-asked': { label: 'Still not asked', description: 'The technician could not be asked; the workspace is told.', send: { to: 'room', template: 'still-not-asked' }, onSuccess: 'failed', onFailure: 'failed' },
        done: { disposition: 'success' },
        failed: { disposition: 'failure' },
      },
    } as unknown as IntentWorkflow,
  };
}

/** The templates the troubleshooting assistant sends, each a file under `templates/`. */
export const FIELD_TECH_TEMPLATES: readonly string[] = [
  'workspace-opening', 'troubleshooting-ready', 'photo-retake', 'no-manual-match', 'hazard-confirmation', 'hazard-confirmed', 'hazard-declined', 'photo-not-read',
  'visit-summary-draft', 'summary-not-drafted', 'summary-approval', 'summary-released', 'summary-not-released', 'summary-release-failed',
  'help-center-call-offer', 'help-center-called', 'help-center-not-reached', 'help-center-call-failed', 'still-requested', 'still-not-asked',
];

/** The troubleshooting assistant's first version, as a manifest the profile API imports. */
export function fieldTechAssistantManifest(): ProfileManifest {
  const profile = FIELD_SERVICE_PROFILES.profiles.find((p) => p.name === FIELD_TECH_ASSISTANT);
  if (!profile) throw new Error(`the demo's profiles set declares no '${FIELD_TECH_ASSISTANT}'`);
  if (profile.attachmentsReadable !== true) throw new Error(`'${FIELD_TECH_ASSISTANT}' reads photos, so its profile declares attachmentsReadable`);
  const pack = fieldServiceIntentPack('field-assist');
  const bundled = ensureModelsBundle(bodyFrom({
    modelKey: profile.modelKey,
    persona: FIELD_ASSIST_PERSONA,
    boundary: FIELD_ASSIST_BOUNDARY,
    intentPack: { ...pack, machines: { [PHOTO_INTENT]: PHOTO_READING_MACHINE, [CALL_HELP_CENTER_INTENT]: HELP_CENTER_CALL_MACHINE } },
    eventWorkflows: fieldTechEventWorkflows(),
    intentWorkflows: fieldTechIntentWorkflows(),
    // THE SUMMARY'S RELEASE (DESIGN-PROCESSES section 13): the field team's part of the service visit, and its one hand-off.
    processes: fieldTechProcesses(),
  }));
  // ONLY THE ROUTES THIS VERSION CAN REACH: a route keyed by an intent its own pack never classifies would never fire.
  const reachable = new Set<string>([...intentKeysOf(pack), ...UNIVERSAL_INTENT_KEYS, ...TRIVIAL_ROUTE_KEYS]);
  const byIntent = bundled.models?.byIntent;
  const body = byIntent
    ? { ...bundled, models: { ...bundled.models, byIntent: Object.fromEntries(Object.entries(byIntent).filter(([k]) => reachable.has(k))) } }
    : bundled;
  const contentHash = contentHashOf(body);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    kind: 'assistant-profile',
    profileName: FIELD_TECH_ASSISTANT,
    body,
    provenance: { sourceProfileName: FIELD_TECH_ASSISTANT, sourceVersion: 'seed', exportedConfigId: contentHash },
    contentHash,
  };
}
