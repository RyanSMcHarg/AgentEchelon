import { type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
import type { EventWorkflow, VersionProcess } from '../../backend/lambda/src/lib/event-workflow.js';
import type { IntentWorkflow } from '../../backend/lambda/src/lib/intent-workflow.js';
import { type TaskStateMachine } from '../../backend/lambda/src/lib/task-state-machines.js';
/** The assistant this manifest is for: the `field` classification's primary. */
export declare const FIELD_TECH_ASSISTANT = "field-assist";
/** The intent a technician's photo is classified to. */
export declare const PHOTO_INTENT = "read_device_photo";
/** The intent a technician's ask for the help center is classified to. */
export declare const CALL_HELP_CENTER_INTENT = "call_help_center";
/** The intent a request for a still during the call is classified to. */
export declare const STILL_INTENT = "request_still";
/**
 * THE PHOTO READING: one judgment, recorded as data. The assistant reads the photo and moves the task to exactly one terminal
 * state; the workflow decides from that state, never from the words of its reply (D11).
 */
/** The help-center call request: the platform's meeting offer, under the intent's own key, so the request is its own task. */
export declare const HELP_CENTER_CALL_MACHINE: TaskStateMachine;
export declare const PHOTO_READING_MACHINE: TaskStateMachine;
/** The troubleshooting assistant's event workflows. */
export declare function fieldTechEventWorkflows(): Record<string, EventWorkflow>;
/**
 * THE VISIT SUMMARY, RELEASED TO THE VISIT ONLY ONCE THE TECHNICIAN APPROVES IT (owner answer A; DESIGN-PROCESSES section 13).
 * `visit.completed` reaches the workspace through a watch trigger on the visit's key at `field`. The troubleshooting assistant
 * drafts the summary from the workspace as a file; the technician alone approves the version the card shows
 * (`decidedBy: ['technician']`); only on `approved` does the hand-off step release that exact text and put `summary`, which carries
 * the visit's id and the release's id and nothing else. A declined summary releases nothing, and every failure tells the
 * workspace and ends failed.
 */
export declare function visitSummaryWorkflow(): EventWorkflow;
/**
 * THE FIELD TEAM'S PART OF THE SERVICE VISIT: the summary workflow, and the one hand-off it sends, `summary`, whose `summary`
 * field is a reference to the platform's release store (`ref`, `release`). The visit's dispatch assistant attaches it at `shared`
 * to the visit that watches the key the `visit` field names.
 */
export declare const FIELD_SUMMARY_HANDOFFS: NonNullable<VersionProcess['handoffs']>;
export declare function fieldTechProcesses(): Record<string, VersionProcess>;
/** The photo's request-started workflow: one reading, then what its state decides. */
export declare function fieldTechIntentWorkflows(): Record<string, IntentWorkflow>;
/** The templates the troubleshooting assistant sends, each a file under `templates/`. */
export declare const FIELD_TECH_TEMPLATES: readonly string[];
/** The troubleshooting assistant's first version, as a manifest the profile API imports. */
export declare function fieldTechAssistantManifest(): ProfileManifest;
