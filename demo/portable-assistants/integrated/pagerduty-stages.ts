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
import { INTEGRATED_SERVICE_TEAM as SERVICE_TEAM } from '../service-team.js';

/** The PagerDuty fact types the incident conversation takes, by what each records. */
export const PAGERDUTY_ACKNOWLEDGE = 'pagerduty.incident.acknowledge';
export const PAGERDUTY_UNACKNOWLEDGE = 'pagerduty.incident.unacknowledge';
export const PAGERDUTY_RESOLVE = 'pagerduty.incident.resolve';
/** The PagerDuty fact types that hand the incident to someone else, each replacing the lead (decision 10). */
export const PAGERDUTY_HANDED_ON: readonly string[] = ['pagerduty.incident.assign', 'pagerduty.incident.escalate', 'pagerduty.incident.delegate'];

/**
 * THE INCIDENT'S STATUS MESSAGE (PLAN.md Phase 4b step 7): the conversation's one status message, rewritten at a stage (or at the
 * stage it says already, `keep`), naming whoever leads now, with the PagerDuty incident's own link the confirmed fact's record carries.
 * The shipped `incident-status` template's words, which the classification or the assistant may reword.
 */
export const INCIDENT_STATUS_TEMPLATE = 'incident-status';
/** The status message a send moves with it (`restatus`): rewritten at this stage, or at the stage it says already (`keep`). */
export const statusAfter = (status: string): NonNullable<NonNullable<EventWorkflow['states'][string]['send']>['restatus']> => ({
  template: INCIDENT_STATUS_TEMPLATE, status, mention: { lead: 'participantRole:lead' },
});

/** The one workflow every PagerDuty fact about the incident runs, by the key it has on the integrated Ops version. */
export const PAGERDUTY_STAGE_WORKFLOW = 'incident-pagerduty';

/** The step, and the request it sends the ops assistant, that checks a PagerDuty resolve against CloudWatch. */
const RESOLVE_CHECK = 'resolve-check';
const RESOLVE_CHECK_TEMPLATE = 'incident-resolve-check';
const RESOLVE_CHECK_UNAVAILABLE = 'incident-resolve-check-unavailable';

/** The run value naming the fact type the router checked against its watch rule (`event:detailType`). */
const DETAIL_TYPE_VALUE = 'detailType';
/** A step taken only for one fact type, and its way on: to the end where it ran, else to the next step. */
const forFact = (detailType: string, next: string) => [{ to: 'done', when: { [`event:${DETAIL_TYPE_VALUE}`]: detailType } }, { to: next }];

/**
 * THE INCIDENT'S PAGERDUTY STAGES, AS ONE WORKFLOW (`incident-pagerduty`): every watch trigger names it, and each step is taken for its
 * own fact type alone (`when` on the detail type the router checked, `event:detailType`), so the version holds one workflow for every
 * PagerDuty fact rather than one per fact. Each labeled step is a stage of the Incident response process, and each moves the
 * conversation's status message with what it tells the room (`restatus`):
 *  - `incident.acknowledge`: the room is told, recorded as the Acknowledged stage, the status at acknowledged;
 *  - `incident.unacknowledge`: the room is told, recorded as its own stage, the status open again;
 *  - `incident.resolve`: the router has already moved the owner task along its `movedBy` edge; the room is told it was resolved in
 *    PagerDuty, the status at resolved;
 *  - `incident.assign`, `incident.escalate` and `incident.delegate`, the facts the steps above do not take: the one assignee the fact
 *    admitted alone replaces the lead; several assignees are each added as responders and the lead stays. Either way the room is
 *    told, and the status names whoever leads now at the stage it says already.
 */
/** A step that tells the room a PagerDuty stage and moves the status message to it. */
const stageStep = (label: string, description: string, template: string, status: string): EventWorkflow['states'][string] => ({
  label, description, send: { template, to: 'room', restatus: statusAfter(status) },
});

export function pagerDutyStageWorkflows(): Record<string, EventWorkflow> {
  const stage = stageStep;
  return {
    [PAGERDUTY_STAGE_WORKFLOW]: {
      on: 'event-received',
      types: [SERVICE_TEAM.incidentType],
      initial: 'acknowledged',
      states: {
        acknowledged: {
          ...stage('Acknowledged', 'PagerDuty says the incident was acknowledged; the conversation is told.', 'incident-acknowledged', 'acknowledged'),
          when: { [`event:${DETAIL_TYPE_VALUE}`]: PAGERDUTY_ACKNOWLEDGE },
          onSuccess: forFact(PAGERDUTY_ACKNOWLEDGE, 'unacknowledged'), onFailure: forFact(PAGERDUTY_ACKNOWLEDGE, 'unacknowledged'),
        },
        unacknowledged: {
          ...stage('Acknowledgement withdrawn', 'PagerDuty says the acknowledgement was withdrawn; the conversation is told.', 'incident-unacknowledged', 'open'),
          when: { [`event:${DETAIL_TYPE_VALUE}`]: PAGERDUTY_UNACKNOWLEDGE },
          onSuccess: forFact(PAGERDUTY_UNACKNOWLEDGE, 'resolved'), onFailure: forFact(PAGERDUTY_UNACKNOWLEDGE, 'resolved'),
        },
        resolved: {
          ...stage('Resolved in PagerDuty', 'PagerDuty resolved the incident; the runbook steps still open were cancelled, and the conversation is told.', 'incident-resolved-in-pagerduty', 'resolved'),
          when: { [`event:${DETAIL_TYPE_VALUE}`]: PAGERDUTY_RESOLVE },
          onSuccess: [{ to: RESOLVE_CHECK, when: { [`event:${DETAIL_TYPE_VALUE}`]: PAGERDUTY_RESOLVE } }, { to: 'replace' }],
          onFailure: [{ to: RESOLVE_CHECK, when: { [`event:${DETAIL_TYPE_VALUE}`]: PAGERDUTY_RESOLVE } }, { to: 'replace' }],
        },
        // THE RESOLVE IS CHECKED AGAINST CLOUDWATCH, NOT TAKEN FROM PAGERDUTY: one turn of the ops assistant itself (this is its own
        // version's workflow), on its own session and its role's telemetry grant, with the health read alone, reads the alarm the
        // conversation watches and the service's metrics and tells the room whether the service recovered. PagerDuty resolves an incident
        // when its alarm clears as readily as when a person presses Resolve; either way the room hears what CloudWatch says now. A turn
        // that does not answer in time is said as such, never left silent.
        [RESOLVE_CHECK]: {
          label: 'Resolution checked', description: 'The ops assistant confirms from CloudWatch that the service recovered.',
          agent: {
            prompt: RESOLVE_CHECK_TEMPLATE, to: 'room', tools: ['read_deployment_health'], deadlineMs: 60_000,
            fallback: { send: { to: 'room', template: RESOLVE_CHECK_UNAVAILABLE } },
          },
          onSuccess: 'done', onFailure: 'done',
        },
        ...leadReplaced(),
        done: { disposition: 'success' },
      },
    },
  };
}

/**
 * THE INCIDENT HANDED ON IN PAGERDUTY (decision 10): the one assignee the fact admitted alone replaces the lead; several assignees
 * are each added as responders and the lead stays; anything else changes nothing. Each outcome tells the room, and the status names
 * whoever leads now, at the stage it says already.
 */
function leadReplaced(): EventWorkflow['states'] {
  return {
    replace: {
      label: 'Lead replaced', description: 'PagerDuty handed the incident to one linked assignee, who leads it in place of the lead and owns it.',
      add: { role: 'lead', person: 'event:person', replaces: true }, onSuccess: 'tell-replaced', onFailure: 'add-assignees',
    },
    'tell-replaced': { send: { template: 'incident-lead-replaced', to: 'room', mention: { lead: 'participantRole:lead' }, restatus: statusAfter('keep') }, onSuccess: 'done', onFailure: 'done' },
    'add-assignees': {
      label: 'Paged responders', description: 'PagerDuty handed the incident to several assignees; each is added as a responder and the lead stays.',
      add: { role: 'responder', person: 'event:assignees' }, onSuccess: 'tell-unchanged', onFailure: 'tell-unchanged',
    },
    'tell-unchanged': { send: { template: 'incident-lead-unchanged', to: 'room', mention: { lead: 'participantRole:lead' }, restatus: statusAfter('keep') }, onSuccess: 'done', onFailure: 'done' },
  };
}

/** The watch triggers the edition attaches on the service team's incident type, each keyed by the PagerDuty incident id it watches. */
export const PAGERDUTY_WATCHES: ReadonlyArray<{ source: 'ae.connector'; detailType: string; kind: 'pagerduty'; type: string; workflow: string }> = [
  { source: 'ae.connector', detailType: PAGERDUTY_ACKNOWLEDGE, kind: 'pagerduty', type: SERVICE_TEAM.incidentType, workflow: PAGERDUTY_STAGE_WORKFLOW },
  { source: 'ae.connector', detailType: PAGERDUTY_UNACKNOWLEDGE, kind: 'pagerduty', type: SERVICE_TEAM.incidentType, workflow: PAGERDUTY_STAGE_WORKFLOW },
  { source: 'ae.connector', detailType: PAGERDUTY_RESOLVE, kind: 'pagerduty', type: SERVICE_TEAM.incidentType, workflow: PAGERDUTY_STAGE_WORKFLOW },
  ...PAGERDUTY_HANDED_ON.map((detailType) => ({ source: 'ae.connector' as const, detailType, kind: 'pagerduty' as const, type: SERVICE_TEAM.incidentType, workflow: PAGERDUTY_STAGE_WORKFLOW })),
];

/** The templates the edition's workflows send, each a file under `templates/`, put on the ops assistant with its version. */
export const INTEGRATED_TEMPLATES: readonly string[] = [
  'incident-acknowledged', 'incident-unacknowledged', 'incident-resolved-in-pagerduty', 'incident-resolve-check', 'incident-resolve-check-unavailable', 'incident-lead-unlinked', 'incident-lead-replaced', 'incident-lead-unchanged', 'incident-zoom-call',
];

/** The workflow that acknowledges in PagerDuty what the lead acknowledged here. */
export const ACKNOWLEDGED_HERE_WORKFLOW = 'incident-acknowledged-here';

/**
 * THE LEAD'S ACKNOWLEDGE GOES TO PAGERDUTY (`task-pressed`): a press of Acknowledge on the owner card takes the task to `acknowledged`,
 * and this workflow sends PagerDuty's `acknowledge` for the incident the conversation watches, as the integration, naming the lead as
 * who decided. The run that holds the incident does not move. PagerDuty's own acknowledgement takes the card there by a fact
 * (`movedBy`), which runs nothing here, so it is never sent back. The room hears the acknowledgement once, whichever side made it: from
 * PagerDuty's own event where it was made there (`pagerDutyStageWorkflows`), and from this workflow, once PagerDuty took the send,
 * where it was made here, since the receiver sets PagerDuty's echo of this send aside as AE's own change.
 */
export function acknowledgedHere(): Record<string, EventWorkflow> {
  return {
    [ACKNOWLEDGED_HERE_WORKFLOW]: {
      on: 'task-pressed',
      presses: 'incident_ownership:acknowledged',
      types: [SERVICE_TEAM.incidentType],
      initial: 'acknowledge',
      states: {
        acknowledge: {
          label: 'Acknowledge in PagerDuty', description: 'The lead acknowledged the incident here; PagerDuty is told.',
          notify: { connector: 'pagerduty', event: 'pagerduty.acknowledge', values: { incident: 'key' } },
          onSuccess: 'tell', onFailure: 'done',
        },
        // TOLD ONLY ONCE PAGERDUTY TOOK IT, as its own acknowledgement would be: the room, and the status moved to acknowledged.
        tell: {
          ...stageStep('Acknowledged', 'The incident is acknowledged in PagerDuty; the conversation is told.', 'incident-acknowledged', 'acknowledged'),
          onSuccess: 'done', onFailure: 'done',
        },
        done: { disposition: 'success' },
      },
    },
  };
}
