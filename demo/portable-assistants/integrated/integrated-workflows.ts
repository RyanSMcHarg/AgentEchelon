/**
 * THE INTEGRATED EDITION'S OPS VERSION, AS A DELTA ON THE CLIENT EDITION'S (PLAN.md Phase 1; ADR-069).
 *
 * The client edition's Ops workflows (`opsEventWorkflows`, ../ops-assistant-manifest.ts) are read and changed here, never
 * copied, so the two editions cannot drift apart: what the client edition fixes, this one has. The client edition is
 * untouched; this edition is the same workflows with what PagerDuty in front of them changes, on this edition's own types
 * (`INTEGRATED_SERVICE_TEAM`, ../service-team.ts; PLAN.md section 5.2).
 *
 * What changes, each one a declaration on the version, never a deploy:
 *  - THE SERVICE TEAM OWNS THE INCIDENT, as in the client edition: the team that owns the PagerDuty service (`INTEGRATED_SERVICE_TEAM`)
 *    triages it in its own standing conversation and works it in its own incident conversation, led by its own on-call, and its
 *    account team tells customers in its own customer messaging, every one of them signed in through Okta. Every workflow below runs
 *    on this edition's types and names its on-call (`forTheServiceTeam`), the edition's own included, never the platform's `ops` and
 *    `ops-team` nor the client edition's types.
 *  - THE PAGED PERSON LEADS (decision 3): `incident-triage` opens the `ops` conversation for the one person the PagerDuty fact
 *    admitted, as the router confirmed it against the receiver's record, and falls back to the team's on-call when the
 *    fact names nobody or several people (decision 9). The client edition keeps the on-call alone. The incident's owner
 *    task is held by whoever leads it (`lead`), so the paged person holds the incident they lead.
 *  - THE TEAM IS TOLD WHEN THE PERSON PAGED HAS NO LINKED ACCOUNT (decision 3): where the receiver's record admitted nobody and counted
 *    a person PagerDuty named that no `Identities` row names (`event:personUnlinked`), the team conversation is told, from a template,
 *    that the on-call leads instead.
 *  - THE INCIDENT CONVERSATION WATCHES THE PAGERDUTY INCIDENT (decision 4): the client edition's `open` step already records the
 *    key of the connector fact that started it (`watches: 'fact'`), here the PagerDuty incident id, as a key of the connector's own
 *    kind, so a second trigger for the same incident opens no second conversation and its later facts reach this one through a
 *    watch trigger.
 *  - A REOPENED INCIDENT STAYS WITH ITS LEAD: the version declares the platform's reopen workflow as its own, with its owner step
 *    held by `lead`, so the paged person who led the incident holds it again; the client edition declares none.
 *  - PAGERDUTY'S RESOLVE MOVES THE OWNER TASK (decisions 5 and 11): the owner task's step declares the one edge a confirmed
 *    `incident.resolve` may take (`movedBy`), so the resolve moves the run on as a press does, cancelling the runbook's open
 *    steps with no prompt.
 *  - THE ACKNOWLEDGEMENT IS A STAGE (decision 5): `incident.acknowledge`, `incident.unacknowledge` and `incident.resolve` each run a
 *    small recorded workflow in the incident conversation (`pagerDutyStageWorkflows`), joined to the Incident response process,
 *    so the process shows when the incident was acknowledged without holding the first look.
 *  - A HANDED-ON INCIDENT CHANGES LEAD (decision 10): `incident.assign`, `incident.escalate` and `incident.delegate` run one recorded
 *    workflow (`incident-lead-replaced`) in which the one assignee the fact admitted alone replaces the lead, and the owner task
 *    goes with the lead; several assignees are each added as responders and the lead stays.
 *  - WHAT CHANGES HERE GOES BACK TO PAGERDUTY (decisions 6 and 12): the lead's Resolve sends `resolve`, and each milestone sends a note
 *    naming it, through the connector's sender as the integration, for the incident the conversation watches (`withPagerDutySends`).
 *    A resolve PagerDuty made finds no person's press on the owner task and is never sent back.
 *  - THE CALL IS A ZOOM MEETING (Phase 5): the lead's call offer, accepted, creates a Zoom meeting for the incident conversation
 *    through the zoom connector's sender (`zoom.create_meeting`), which the conversation then watches, and the room is told where to
 *    join from a template (`incident-zoom-call`), instead of starting the conversation's own meeting (`withZoomCall`).
 *
 * What starts it is a trigger attached to the service team's conversation on the PagerDuty fact (`PAGERDUTY_TRIGGERS`), and watch
 * triggers on the team's incident type for the later facts (`PAGERDUTY_WATCHES`): a fact is an event trigger's event, so the
 * version declares nothing new for it (decision 1).
 */
import { opsAssistantManifest, opsEventWorkflows, opsIncidentProcess, opsIncidentProcessManifest } from '../ops-assistant-manifest.js';
import { SHIPPED_EVENT_WORKFLOWS, type EventWorkflow, type VersionProcess } from '../../../backend/lambda/src/lib/event-workflow.js';
import { PAGERDUTY_ACKNOWLEDGE, PAGERDUTY_RESOLVE, acknowledgedHere, pagerDutyStageWorkflows, statusAfter } from './pagerduty-stages.js';
import { INTEGRATED_SERVICE_TEAM, forTheServiceTeam, serviceTeamConversationTypes } from '../service-team.js';
import { CALL_JOIN, CALL_PINGED, withStartCall } from './zoom-call.js';

export { forTheServiceTeam } from '../service-team.js';

export { PAGERDUTY_WATCHES, INTEGRATED_TEMPLATES } from './pagerduty-stages.js';

/** The facts the edition attaches, on the service team's conversation, and the workflow each starts. */
export const PAGERDUTY_TRIGGERS: ReadonlyArray<{ source: 'ae.connector'; detailType: string; workflow: string }> = [
  { source: 'ae.connector', detailType: 'pagerduty.incident.trigger', workflow: 'incident-triage' },
];

/** A step of a client edition workflow the delta changes, or a refusal naming what moved, so the delta is revisited rather than guessed. */
function clientStep<K extends keyof EventWorkflow['states'][string]>(wfs: Record<string, EventWorkflow>, workflow: string, step: string, field: K) {
  const found = wfs[workflow]?.states[step]?.[field];
  if (!found) throw new Error(`the client edition's ${workflow} no longer has its ${step} ${String(field)}; the integrated delta must be revisited`);
  return found as NonNullable<EventWorkflow['states'][string][K]>;
}

/** The client edition's Ops workflows with the integrated edition's changes made, by the key each has on the version. */
export function integratedOpsEventWorkflows(): Record<string, EventWorkflow> {
  // THE ALARM WATCH STAYS WITH THE CLIENT EDITION: this edition's incident is opened from PagerDuty's page and watches the PagerDuty
  // incident, not an alarm, and its recovery reaches the conversation as PagerDuty's resolve.
  const { 'incident-watch': _alarmWatch, ...wfs } = opsEventWorkflows();
  const open = clientStep(wfs, 'incident-triage', 'open', 'open');
  if (typeof open.for !== 'object' || !('typeRole' in open.for)) {
    throw new Error('the client edition\'s incident-triage no longer opens its incident for a role; the integrated delta must be revisited');
  }
  if (open.watches !== 'fact') throw new Error('the client edition\'s incident-triage no longer records the fact that started it; the integrated delta must be revisited');
  open.for = { typeRole: open.for.typeRole, prefer: 'event:person' };
  const tell = wfs['incident-triage'].states.tell;
  if (!tell?.send || tell.onSuccess !== 'hold' || tell.onFailure !== 'hold') {
    throw new Error('the client edition\'s incident-triage no longer tells the team and then holds; the integrated delta must be revisited');
  }
  const unlinked = [{ to: 'tell-unlinked', when: { 'event:personUnlinked': 'unlinked' } }, { to: 'hold' }];
  tell.onSuccess = unlinked;
  tell.onFailure = unlinked;
  wfs['incident-triage'].states['tell-unlinked'] = {
    label: 'Paged person not linked', description: 'The person PagerDuty paged has no linked account; the team is told the on-call leads.',
    send: { template: 'incident-lead-unlinked', to: 'room', mention: { lead: `participantRole:${INTEGRATED_SERVICE_TEAM.onCallRole}` } }, onSuccess: 'hold', onFailure: 'hold',
  };
  const owner = clientStep(wfs, 'ops-room', 'lead-task', 'task');
  if (owner.machine !== 'incident_ownership' || owner.movesTo !== 'resolved') {
    throw new Error('the client edition\'s ops-room no longer holds the incident on its owner task; the integrated delta must be revisited');
  }
  owner.by = { participantRole: 'lead' };
  // PAGERDUTY'S OWN ACKNOWLEDGEMENT TAKES THE OWNER CARD TO ACKNOWLEDGED (a fact's move, which sends nothing back), and its resolve resolves.
  owner.movedBy = { [PAGERDUTY_RESOLVE]: 'resolved', [PAGERDUTY_ACKNOWLEDGE]: 'acknowledged' };
  // EVERY ASSIGNEE THE PAGERDUTY FACT ADMITTED IS ADDED AS A RESPONDER (decision 9), before the owner task, where it admitted several;
  // each is admitted against the conversation's classification by the creator, and one who is not is counted and never added.
  const opening = wfs['ops-room'].states.opening;
  const toOwner = (edge: unknown) => Array.isArray(edge) && edge.some((e) => e?.to === 'lead-task' && e?.when?.['event:openedBy'] === 'workflow');
  if (!opening || !toOwner(opening.onSuccess) || !toOwner(opening.onFailure)) {
    throw new Error('the client edition\'s ops-room no longer gives a workflow-opened incident its owner task from its opening; the integrated delta must be revisited');
  }
  for (const edge of [opening.onSuccess, opening.onFailure] as Array<Array<{ to: string; when?: Record<string, string> }>>) {
    for (const e of edge) if (e.to === 'lead-task') e.to = 'add-assignees';
  }
  wfs['ops-room'].states['add-assignees'] = {
    label: 'Paged responders', description: 'Everyone PagerDuty assigned the incident to is added as a responder.',
    add: { role: 'responder', person: 'event:assignees' }, onSuccess: 'lead-task', onFailure: 'lead-task',
  };
  // THE INCIDENT'S STATUS MESSAGE (PLAN.md Phase 4b step 7), posted with the room's opening, naming its lead, then rewritten in place at
  // each change: the PagerDuty stages, the Zoom call, and the resolve. At the stage it says already (`keep`), so a PagerDuty stage said
  // first is never undone; with none said yet, open.
  const opened = clientStep(wfs, 'ops-room', 'opening', 'send');
  opened.restatus = statusAfter('keep');
  withoutAPersonOpenedGreeting(wfs);
  withPagerDutySends(wfs);
  withZoomCall(wfs);
  return forTheServiceTeam({ ...wfs, 'incident-reopened': integratedReopen(), ...pagerDutyStageWorkflows(), ...acknowledgedHere() }, INTEGRATED_SERVICE_TEAM);
}

/** The connector the edition declares (`connectors.example.json`), whose sender every send below goes through. */
export const PAGERDUTY_CONNECTOR = 'pagerduty';

/**
 * WHAT GOES BACK TO PAGERDUTY (PLAN.md section 4; ADR-069 decisions 6 and 12), each a `notify` step through the connector's sender, for
 * the incident the conversation watches, as the integration:
 *  - the lead's **Resolve** sends `resolve`, after the owner task's press, and only after a press: where PagerDuty's own resolve moved
 *    the owner task, the step finds no person's press on the task and sends nothing;
 *  - each milestone sends `add_note` naming it: customers impacted and the initial notice approved (each in the account team's
 *    conversation, as it is opened and as the notice is approved, for the incident that opened it), the root cause complete
 *    (the investigation done) and the review complete.
 * A send that is refused goes on as a sent one does, so PagerDuty never holds the incident's own steps.
 */
function withPagerDutySends(wfs: Record<string, EventWorkflow>): void {
  const room = wfs['ops-room'].states;
  const messaging = wfs['customer-messaging'].states;
  const note = (milestone: string, then: string, from?: 'opener'): EventWorkflow['states'][string] => ({
    notify: { connector: PAGERDUTY_CONNECTOR, event: 'pagerduty.add_note', values: { incident: 'key', milestone: { is: milestone }, conversation: 'conversation' }, ...(from ? { from } : {}) },
    onSuccess: then, onFailure: then,
  });
  /** Point every edge of `step` that goes to `from` at `to` instead, or refuse naming what moved. */
  const reroute = (states: EventWorkflow['states'], step: string, edges: Array<'onSuccess' | 'onFailure'>, from: string, to: string) => {
    for (const k of edges) {
      const edge = states[step]?.[k];
      if (edge === from) { states[step][k] = to; continue; }
      const alt = Array.isArray(edge) ? edge.find((e) => e.to === from) : undefined;
      if (!alt) throw new Error(`the client edition's ${step} no longer goes on to ${from} by ${k}; the integrated delta must be revisited`);
      alt.to = to;
    }
  };

  // THE LEAD'S RESOLVE: the owner task moves the run on to the room's resolve as before, which tells the room, moves the status to
  // resolved, and then resolves the PagerDuty incident (`then`), checked at the resolve's place: after a person's press alone.
  const owner = room['lead-task'].task!;
  if (owner.movesTo !== 'resolved') throw new Error('the client edition\'s owner task no longer moves the run on to its resolve; the integrated delta must be revisited');
  const resolved = clientStep(wfs, 'ops-room', 'resolved', 'send');
  resolved.restatus = statusAfter('resolved');
  resolved.then = [{ connector: PAGERDUTY_CONNECTOR, event: 'pagerduty.resolve', values: { incident: 'key' } }];

  // CUSTOMERS IMPACTED: once customer messaging is opened, from its own conversation, for the incident that opened it, on whichever path
  // the incident opened it (`from: 'opener'`: the incident's key and the incident conversation's id, as the incident's own note would).
  const opening = messaging.opening;
  if (!opening?.send || opening.onSuccess !== 'accounts' || opening.onFailure !== 'accounts') {
    throw new Error('the client edition\'s customer-messaging no longer opens and then names the accounts; the integrated delta must be revisited');
  }
  opening.onSuccess = 'pd-note-impact';
  opening.onFailure = 'pd-note-impact';
  messaging['pd-note-impact'] = note('customers-impacted', 'accounts', 'opener');

  // ROOT CAUSE COMPLETE: the investigation done, before the review's draft.
  reroute(room, 'investigation-complete', ['onSuccess'], 'review-draft', 'pd-note-root-cause');
  room['pd-note-root-cause'] = note('root-cause-complete', 'review-draft');

  // REVIEW COMPLETE.
  reroute(room, 'review', ['onSuccess'], 'done', 'pd-note-review');
  room['pd-note-review'] = note('review-complete', 'done');

  // INITIAL NOTICE APPROVED, in the account team's conversation: the incident is the key of the conversation that opened it.
  reroute(messaging, 'initial-approval', ['onSuccess'], 'tell-initial', 'pd-note-initial');
  reroute(messaging, 'initial-revise', ['onSuccess'], 'tell-initial', 'pd-note-initial');
  messaging['pd-note-initial'] = note('initial-notice-approved', 'tell-initial', 'opener');
}

/** The zoom connector the edition declares (`connectors.example.json`), whose sender creates the incident's meeting. */
export const ZOOM_CONNECTOR = 'zoom';

/**
 * THE INCIDENT'S CALL IS A ZOOM MEETING (PLAN.md Phase 5): the offer's start goes on to a `notify` that creates a meeting for the
 * incident conversation through the zoom connector's sender, as the integration, with the conversation's id its one value. Zoom's
 * meeting number becomes a watched key of the connector's kind, so the meeting's events reach this conversation alone, and its join
 * link, of Zoom's shape, is said to the room from a template. A create that fails goes on to the runbook as a declined offer does.
 */
function withZoomCall(wfs: Record<string, EventWorkflow>): void {
  const room = wfs['ops-room'].states;
  const start = room['start-call'];
  if (!start?.action || !('tool' in start.action) || start.action.tool !== 'start_meeting' || start.onSuccess !== 'customer-impact' || start.onFailure !== 'customer-impact') {
    throw new Error('the client edition\'s ops-room no longer starts its call and goes on to customer impact; the integrated delta must be revisited');
  }
  room['start-call'] = {
    label: 'Zoom call', description: 'A Zoom meeting is created for the incident.',
    notify: { connector: ZOOM_CONNECTOR, event: 'zoom.create_meeting', values: { conversation: 'conversation' } },
    onSuccess: 'tell-call', onFailure: 'customer-impact',
  };
  // THE REVIEW READS THE CALL'S TRANSCRIPT: the latest Zoom transcript the relay kept in this conversation, as untrusted vendor text.
  const draft = room['review-draft']?.agent;
  if (!draft || draft.prompt !== 'post-incident-review-draft') {
    throw new Error('the client edition\'s ops-room no longer drafts its review; the integrated delta must be revisited');
  }
  draft.relayFile = 'zoom-transcript';
  // THE LEAD'S RESOLVE ENDS THE CALL: after the owner task's press, the resolve's send ends the incident's Zoom meeting for everyone in
  // it, as a confirmed send for the meeting the conversation watches, before PagerDuty is resolved. A resolve made in PagerDuty finds no
  // person's press and ends nothing; an incident with no Zoom call watches no meeting and sends nothing.
  const resolved = room.resolved?.send;
  if (!resolved?.then?.some((e) => e.event === 'pagerduty.resolve')) {
    throw new Error('the integrated ops-room no longer resolves PagerDuty with its resolve; the Zoom call\'s end must be revisited');
  }
  resolved.then = [{ connector: ZOOM_CONNECTOR, event: 'zoom.end_meeting', values: { meeting: 'key' } }, ...resolved.then];
  // THE ROOM IS TOLD WHERE TO JOIN, AND THE STATUS MESSAGE GAINS THE CALL'S LINK, at the stage it says already. The message starts the
  // call (`join`): on Slack it is a card with a Join button, everyone in the conversation is emailed the join link, and the app rings each
  // person with a linked Slack account by a direct message carrying the same button.
  room['tell-call'] = {
    label: 'Zoom call link', description: 'The room is told where to join the Zoom call, by email too, with a ring on Slack.',
    send: { template: 'incident-zoom-call', to: 'room', ping: CALL_PINGED, join: CALL_JOIN, restatus: statusAfter('keep') }, onSuccess: 'customer-impact', onFailure: 'customer-impact',
  };
}

/**
 * NO GREETING FOR AN INCIDENT A PERSON OPENED: the client edition greets the lead of an incident a person opened (`greet-lead`), and
 * gives one a workflow opened its paged responders and its owner task. The service team's incident is opened by its triage alone
 * (`openedByWorkflow`), so that greeting is never reached here, and the opening goes on to the paged responders whatever it says.
 */
function withoutAPersonOpenedGreeting(wfs: Record<string, EventWorkflow>): void {
  const type = serviceTeamConversationTypes(INTEGRATED_SERVICE_TEAM)[INTEGRATED_SERVICE_TEAM.incidentType] as { openedByWorkflow?: unknown } | undefined;
  if (!type?.openedByWorkflow) throw new Error('the service team incident is no longer opened by its triage alone; the integrated delta must be revisited');
  const room = wfs['ops-room'].states;
  if (room['greet-lead']?.onSuccess !== 'first-look') throw new Error('the client edition ops-room no longer greets the lead of an incident a person opened; the integrated delta must be revisited');
  room.opening.onSuccess = 'add-assignees';
  room.opening.onFailure = 'add-assignees';
  delete room['greet-lead'];
}

/**
 * A REOPENED INCIDENT STAYS WITH ITS LEAD: the platform's reopen workflow (`incident-reopened`), declared on this version as its own,
 * with its owner step held by whoever leads the incident (`lead`) rather than the on-call, so the paged person who led it holds it
 * again, in the service team's incident conversation. A version's own reopen workflow is the one a reopen runs (`declaredWorkflowOn`),
 * so the client edition, which declares none, is unchanged, and nothing of the platform changes.
 */
function integratedReopen(): EventWorkflow {
  const reopen = JSON.parse(JSON.stringify(SHIPPED_EVENT_WORKFLOWS['incident-reopened'] ?? null)) as EventWorkflow | null;
  const owner = reopen?.states.owner;
  const by = owner?.task?.by as { participantRole?: string } | undefined;
  if (!reopen || reopen.reopens !== 'incident_ownership' || owner?.task?.machine !== 'incident_ownership' || by?.participantRole !== 'on-call:ops') {
    throw new Error('the platform no longer reopens an incident on its owner task held by the on-call; the integrated delta must be revisited');
  }
  owner.task!.by = { participantRole: 'lead' };
  owner.description = 'Whoever leads the incident owns it again until they resolve it.';
  // ITS REVIEW READS THE CALL'S TRANSCRIPT TOO, as the first review does.
  const draft = reopen.states['review-draft']?.agent;
  if (draft?.prompt === 'post-incident-review-draft') draft.relayFile = 'zoom-transcript';
  return reopen;
}

/** The client edition's Incident response process with the PagerDuty stages linked into it, so each is measured as one of its stages. */
export function integratedOpsIncidentProcess(): Record<string, VersionProcess> {
  const processes = opsIncidentProcess();
  const incident = processes['incident-response'];
  if (!incident) throw new Error('the client edition declares no incident-response process; the integrated delta must be revisited');
  // THE INTEGRATED EDITION HAS NO ALARM WATCH (its incident watches the PagerDuty incident, whose stages it links). It JOINS ITS
  // REOPEN: a reopened incident is the same incident, so the reopen's run continues the process of the run it supersedes, and the
  // incident ends where that run ends.
  const { joins: _alarmWatch, ...linked } = incident;
  return { ...processes, 'incident-response': { ...linked, workflows: [...incident.workflows, ...Object.keys(pagerDutyStageWorkflows())], joins: ['incident-reopened'] } };
}

/** The integrated Ops version, as the manifest imports: the client edition's with this delta. */
export function integratedOpsAssistantManifest() {
  // THE CALL AT ANY TIME: the integrated Ops answers a request for the incident's Zoom call (`zoom-call.ts`).
  return withStartCall(opsAssistantManifest(integratedOpsEventWorkflows()));
}

/** The Incident response process with the PagerDuty stages linked, as its own manifest, imported into the integrated version's draft. */
export function integratedOpsIncidentProcessManifest() {
  return opsIncidentProcessManifest(integratedOpsAssistantManifest(), integratedOpsIncidentProcess());
}
