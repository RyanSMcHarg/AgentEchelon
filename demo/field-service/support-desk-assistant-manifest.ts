/**
 * THE SUPPORT ASSISTANT'S FIRST VERSION, AS A PROFILE MANIFEST: the `support` classification's primary (`support-desk`), which
 * owns the help center's standing conversation (`help-center`).
 *
 * Its one workflow, `callback-asked` (`event-received`), is the help center's side of a visit's `callback` hand-off, which the
 * help center attaches to its team conversation (the trigger form's Hand-off source, target "New conversation"). The hand-off
 * carries the visit's id and the rating and nothing else; the run joins the visit's process. Its steps:
 *  - `callback`: a `callback` task held by the help center's person on duty (`by: { participantRole: 'help-center' }`), who
 *    calls the customer back from the help center's own record of the visit and presses whether they reached them;
 *  - edges on `task:state` alone: `called` and `not_reached` each tell the room from a template and end;
 *  - a callback nobody makes ends at its deadline, and the room is told;
 *  - a task that could not be opened tells the room why and ends failed.
 *
 * Imported through the portable-profiles route once the role is deployed:
 *
 *   npm run assistant -- import support-desk --manifest ../demo/field-service/support-desk-assistant-manifest.js --export supportDeskAssistantManifest
 *
 * The manifest names no ARN, account id or region (SPEC-PORTABLE-PROFILES FR14).
 */
import { FIELD_SERVICE_PROFILES } from './deployment-config.js';
import { SUPPORT_DESK_PERSONA } from '../stratum-company/personas.js';
import { SUPPORT_DESK_BOUNDARY } from '../stratum-company/boundaries.js';
import { fieldServiceIntentPack } from '../stratum-company/intent-packs.js';
import { SERVICE_VISIT_PROCESS } from './visit-workflows.js';
import { bodyFrom, ensureModelsBundle } from '../../backend/lambda/src/lib/active-profile.js';
import { MANIFEST_SCHEMA_VERSION, contentHashOf, type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
import type { EventWorkflow, VersionProcess } from '../../backend/lambda/src/lib/event-workflow.js';

/** The assistant this manifest is for: the `support` classification's primary. */
export const SUPPORT_DESK_ASSISTANT = 'support-desk';


/** The support assistant's event workflows. */
export function supportDeskEventWorkflows(): Record<string, EventWorkflow> {
  const state = (s: string) => ({ when: { 'task:state': s } });
  return {
    'callback-asked': {
      on: 'event-received',
      types: ['help-center'],
      initial: 'callback',
      states: {
        callback: {
          label: 'Callback', description: 'The person on duty calls the customer back and says whether they reached them.',
          task: { machine: 'callback', by: { participantRole: 'help-center' }, assigned: { template: 'callback-asked' }, deadline: { afterMinutes: 1440 } },
          onSuccess: [{ to: 'tell-called', ...state('called') }, { to: 'tell-not-reached' }],
          onDeadline: 'tell-not-made',
          onFailure: 'tell-not-opened',
        },
        'tell-called': { label: 'Called back', description: 'The room is told the customer was reached.', send: { to: 'room', template: 'callback-called' }, onSuccess: 'done', onFailure: 'done' },
        'tell-not-reached': { label: 'Not reached', description: 'The room is told the customer could not be reached.', send: { to: 'room', template: 'callback-not-reached' }, onSuccess: 'done', onFailure: 'done' },
        'tell-not-made': { label: 'Callback not made', description: 'Nobody made the callback before its deadline; the room is told.', send: { to: 'room', template: 'callback-not-made' }, onSuccess: 'done', onFailure: 'done' },
        // A CALLBACK THAT COULD NOT BE OPENED IS NEVER SILENT: the room is told, and the run ends failed.
        'tell-not-opened': { label: 'Callback not opened', description: 'The callback task could not be opened; the room is told.', send: { to: 'room', template: 'callback-not-opened' }, onSuccess: 'failed', onFailure: 'failed' },
        done: { disposition: 'success' },
        failed: { disposition: 'failure' },
      },
    },
  };
}

/**
 * THE HELP CENTER'S PART OF THE SERVICE VISIT: the receiving workflow linked into the same process name, so a run the callback
 * hand-off starts carries the visit's process id and the Processes view shows the callback as a stage of the visit.
 */
export function supportDeskProcesses(): Record<string, VersionProcess> {
  return {
    [SERVICE_VISIT_PROCESS]: {
      label: 'Service visit callback',
      description: 'The help center calls back a customer whose visit was rated 1 or 2.',
      workflows: ['callback-asked'],
    },
  };
}

/** The templates the support assistant sends, each a file under `templates/`. */
export const SUPPORT_DESK_TEMPLATES: readonly string[] = ['callback-asked', 'callback-called', 'callback-not-reached', 'callback-not-made', 'callback-not-opened'];

/** The support assistant's first version, as a manifest the profile API imports. */
export function supportDeskAssistantManifest(): ProfileManifest {
  const profile = FIELD_SERVICE_PROFILES.profiles.find((p) => p.name === SUPPORT_DESK_ASSISTANT);
  if (!profile) throw new Error(`the demo's profiles set declares no '${SUPPORT_DESK_ASSISTANT}'`);
  const body = ensureModelsBundle(bodyFrom({
    modelKey: profile.modelKey,
    persona: SUPPORT_DESK_PERSONA,
    boundary: SUPPORT_DESK_BOUNDARY,
    intentPack: fieldServiceIntentPack('support-desk'),
    eventWorkflows: supportDeskEventWorkflows(),
    processes: supportDeskProcesses(),
  }));
  const contentHash = contentHashOf(body);
  return {
    schemaVersion: MANIFEST_SCHEMA_VERSION,
    kind: 'assistant-profile',
    profileName: SUPPORT_DESK_ASSISTANT,
    body,
    provenance: { sourceProfileName: SUPPORT_DESK_ASSISTANT, sourceVersion: 'seed', exportedConfigId: contentHash },
    contentHash,
  };
}
