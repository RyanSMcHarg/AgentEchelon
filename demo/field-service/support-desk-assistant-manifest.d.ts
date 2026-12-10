import { type ProfileManifest } from '../../backend/lambda/src/lib/profile-manifest.js';
import type { EventWorkflow, VersionProcess } from '../../backend/lambda/src/lib/event-workflow.js';
/** The assistant this manifest is for: the `support` classification's primary. */
export declare const SUPPORT_DESK_ASSISTANT = "support-desk";
/** The support assistant's event workflows. */
export declare function supportDeskEventWorkflows(): Record<string, EventWorkflow>;
/**
 * THE HELP CENTER'S PART OF THE SERVICE VISIT: the receiving workflow linked into the same process name, so a run the callback
 * hand-off starts carries the visit's process id and the Processes view shows the callback as a stage of the visit.
 */
export declare function supportDeskProcesses(): Record<string, VersionProcess>;
/** The templates the support assistant sends, each a file under `templates/`. */
export declare const SUPPORT_DESK_TEMPLATES: readonly string[];
/** The support assistant's first version, as a manifest the profile API imports. */
export declare function supportDeskAssistantManifest(): ProfileManifest;
