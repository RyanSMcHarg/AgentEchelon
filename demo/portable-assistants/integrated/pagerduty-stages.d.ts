/**
 * THE INCIDENT'S PAGERDUTY STAGES (ADR-069 decisions 5 and 11; PLAN.md Phase 1, step 5): each later PagerDuty fact about the incident
 * reaches the service team's incident conversation (`INTEGRATED_SERVICE_TEAM.incidentType`) that watches the PagerDuty incident id through a
 * watch trigger on its type (`PAGERDUTY_WATCHES`), runs the one workflow every trigger names (`incident-pagerduty`), whose steps are each
 * taken for their own fact type alone, and joins the Incident response process the conversation recorded (`watchedConversationProcess`).
 * Each labeled step is a stage of that process, so the Processes view shows when the incident was acknowledged, with its time, beside
 * the client edition's stages, and each moves the conversation's status message with what it tells the room.
 *
 * Nothing here holds the `ops-room` run: its first look, call and runbook go on as in the client edition, and the acknowledgement
 * is recorded when it comes. Every word is a message template of the edition (`templates/`), sent to the room; no step reads what
 * anyone wrote in PagerDuty, and the facts carry no vendor text (decision 13).
 *
 *  - `incident.acknowledge`: the room is told, recorded as the Acknowledged stage.
 *  - `incident.unacknowledge`: the room is told, recorded as its own stage; nothing moves, since the owner task has no acknowledged
 *    state to leave.
 *  - `incident.resolve`: before this workflow runs, the router has moved the owner task along the edge its step declares
 *    (`movedBy`), which moves the `ops-room` run on to its resolve and cancels the runbook's open steps through the same path a
 *    press takes, with no prompt. The room is told it was resolved in PagerDuty, and the ops assistant then confirms from
 *    CloudWatch, not from PagerDuty, whether the service recovered.
 *  - `incident.assign`, `incident.escalate` and `incident.delegate` (decision 10): the one assignee the fact's record admitted alone
 *    takes the `lead` role in place of the lead, through the creator's replacement (`replaces`), which admits them as the person an
 *    incident opens for is admitted; the old lead loses the lead's moderation and stays a responder, and the owner task is handed
 *    to the new lead. A fact that admitted several assignees changes no lead: each is added as a responder (decision 9). In every
 *    other case nothing changes, and the room is told the lead stays.
 */
import type { EventWorkflow } from '../../../backend/lambda/src/lib/event-workflow.js';
/** The PagerDuty fact types the incident conversation takes, by what each records. */
export declare const PAGERDUTY_ACKNOWLEDGE = "pagerduty.incident.acknowledge";
export declare const PAGERDUTY_UNACKNOWLEDGE = "pagerduty.incident.unacknowledge";
export declare const PAGERDUTY_RESOLVE = "pagerduty.incident.resolve";
/** The PagerDuty fact types that hand the incident to someone else, each replacing the lead (decision 10). */
export declare const PAGERDUTY_HANDED_ON: readonly string[];
/**
 * THE INCIDENT'S STATUS MESSAGE (PLAN.md Phase 4b step 7): the conversation's one status message, rewritten at a stage (or at the
 * stage it says already, `keep`), naming whoever leads now, with the PagerDuty incident's own link the confirmed fact's record carries.
 * The shipped `incident-status` template's words, which the classification or the assistant may reword.
 */
export declare const INCIDENT_STATUS_TEMPLATE = "incident-status";
/** The status message a send moves with it (`restatus`): rewritten at this stage, or at the stage it says already (`keep`). */
export declare const statusAfter: (status: string) => NonNullable<NonNullable<EventWorkflow["states"][string]["send"]>["restatus"]>;
/** The one workflow every PagerDuty fact about the incident runs, by the key it has on the integrated Ops version. */
export declare const PAGERDUTY_STAGE_WORKFLOW = "incident-pagerduty";
export declare function pagerDutyStageWorkflows(): Record<string, EventWorkflow>;
/** The watch triggers the edition attaches on the service team's incident type, each keyed by the PagerDuty incident id it watches. */
export declare const PAGERDUTY_WATCHES: ReadonlyArray<{
    source: 'ae.connector';
    detailType: string;
    kind: 'pagerduty';
    type: string;
    workflow: string;
}>;
/** The templates the edition's workflows send, each a file under `templates/`, put on the ops assistant with its version. */
export declare const INTEGRATED_TEMPLATES: readonly string[];
/** The workflow that acknowledges in PagerDuty what the lead acknowledged here. */
export declare const ACKNOWLEDGED_HERE_WORKFLOW = "incident-acknowledged-here";
/**
 * THE LEAD'S ACKNOWLEDGE GOES TO PAGERDUTY (`task-pressed`): a press of Acknowledge on the owner card takes the task to `acknowledged`,
 * and this workflow sends PagerDuty's `acknowledge` for the incident the conversation watches, as the integration, naming the lead as
 * who decided. The run that holds the incident does not move. PagerDuty's own acknowledgement takes the card there by a fact
 * (`movedBy`), which runs nothing here, so it is never sent back. The room hears the acknowledgement once, whichever side made it: from
 * PagerDuty's own event where it was made there (`pagerDutyStageWorkflows`), and from this workflow, once PagerDuty took the send,
 * where it was made here, since the receiver sets PagerDuty's echo of this send aside as AE's own change.
 */
export declare function acknowledgedHere(): Record<string, EventWorkflow>;
