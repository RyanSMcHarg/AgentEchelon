import { type EventWorkflow, type VersionProcess } from '../../../backend/lambda/src/lib/event-workflow.js';
export { forTheServiceTeam } from '../service-team.js';
export { PAGERDUTY_WATCHES, INTEGRATED_TEMPLATES } from './pagerduty-stages.js';
/** The facts the edition attaches, on the service team's conversation, and the workflow each starts. */
export declare const PAGERDUTY_TRIGGERS: ReadonlyArray<{
    source: 'ae.connector';
    detailType: string;
    workflow: string;
}>;
/** The client edition's Ops workflows with the integrated edition's changes made, by the key each has on the version. */
export declare function integratedOpsEventWorkflows(): Record<string, EventWorkflow>;
/** The connector the edition declares (`connectors.example.json`), whose sender every send below goes through. */
export declare const PAGERDUTY_CONNECTOR = "pagerduty";
/** The zoom connector the edition declares (`connectors.example.json`), whose sender creates the incident's meeting. */
export declare const ZOOM_CONNECTOR = "zoom";
/** The client edition's Incident response process with the PagerDuty stages linked into it, so each is measured as one of its stages. */
export declare function integratedOpsIncidentProcess(): Record<string, VersionProcess>;
/** The integrated Ops version, as the manifest imports: the client edition's with this delta. */
export declare function integratedOpsAssistantManifest(): import("../../../backend/lambda/src/lib/profile-manifest.js").ProfileManifest;
/** The Incident response process with the PagerDuty stages linked, as its own manifest, imported into the integrated version's draft. */
export declare function integratedOpsIncidentProcessManifest(): import("../../../backend/lambda/src/lib/process-manifest.js").ProcessManifest;
