/**
 * THE DISPATCH ASSISTANT'S VISIT WORKFLOWS AND THE SERVICE-VISIT PROCESS: a service visit's stages, each a workflow on the
 * dispatch role's version (`dispatch-shared`), which the `service-visit` type names as the owner of its workflows
 * (`workflowOwner`), linked into one process (`service-visit`) the way the ops team's incident response links its
 * workflows (SPEC-PROCESSES P11).
 *
 * The opening event (`visit.assigned`, on the deployment's service bus) opens the visit and runs `visit-assigned`, the type's
 * `conversation-opened` workflow, which starts the process and records it on the conversation. Every later event reaches the
 * visit through a watch trigger on its detail type, keyed by the visit id the visit watches (DESIGN-EVENT-TARGETS), runs the
 * one workflow that trigger names, and joins the process the visit recorded (`watchedConversationProcess`). So the Processes
 * view shows one service visit from its assignment to its arrival, each stage a labeled, measured step.
 *
 * Every notice is deterministic: a `send` of a message template the dispatch assistant publishes (`templates/`), addressed to
 * the room, where the customer and the assignee both read it. No step reads prose or decides from it (D11). The assignee is
 * named by the `assignee` participant role, which the type declares `visibleToGuests`, so a notice may name them to the
 * customer. A watch workflow is told the event's detail type and key, and only the detail values its trigger declares
 * (DESIGN-EVENT-TARGETS section 4): the ETA's minutes, as a number.
 *
 * The rating is the customer's press on a card, and its edges read the pressed state alone. The hand-offs the process declares
 * (`SERVICE_VISIT_HANDOFFS`) are typed references only: the arrival puts `troubleshooting`, and a rating of 1 or 2 puts
 * `callback`. No step of this version puts `escalation` (PLAN section 5a).
 */
import type { EventWorkflow, MentionSource, VersionProcess } from '../../backend/lambda/src/lib/event-workflow.js';

/** The process the dispatch assistant's version owns, by name. */
export const SERVICE_VISIT_PROCESS = 'service-visit';

/** One notice: a labeled send of a template to the room, then the end. */
function notice(on: EventWorkflow['on'], template: string, label: string, description: string, mention?: Record<string, MentionSource>): EventWorkflow {
  return {
    on,
    types: ['service-visit'],
    initial: 'tell',
    states: {
      tell: { label, description, send: { template, to: 'room', ...(mention ? { mention } : {}) }, onSuccess: 'done', onFailure: 'done' },
      done: { disposition: 'success' },
    },
  };
}

/** The dispatch role's workflows, by the key each has on the version. */
export function visitWorkflows(): Record<string, EventWorkflow> {
  return {
    'visit-assigned': notice('conversation-opened', 'visit-assigned', 'Assigned', 'The customer is told who is coming and for what.', { assignee: 'participantRole:assignee' }),
    'visit-on-the-way': notice('event-received', 'visit-on-the-way', 'On the way', 'The technician started travelling; the customer is told.', { assignee: 'participantRole:assignee' }),
    'visit-eta-changed': notice('event-received', 'visit-eta-changed', 'Arrival time changed', 'The arrival time moved by five minutes or more; the customer is told.'),
    'visit-arriving': visitArriving(),
    'visit-completed': visitStage('visit-completed', 'Completed', 'The technician marked the work complete; the customer is told.'),
    'visit-departed': visitStage('visit-departed', 'Left', 'The technician left the address; the customer is told.'),
    'visit-summary': visitSummary(),
    'contact-center': contactCenter(),
  };
}

/** The contact-center facts the visit's `contact-center` workflow takes, by detail type. */
export const CONTACT_CONNECTED = 'amazon-connect.CONNECTED_TO_AGENT';
export const CONTACT_DISCONNECTED = 'amazon-connect.DISCONNECTED';

/**
 * THE VISIT'S CONTACT-CENTER CONTACT (DESIGN-AMAZON-CONNECT CC7, CC8; WT127): each connector fact about the contact `/person`
 * started reaches the visit that watches the contact's id, a key the platform records when it starts the task, and its edges
 * branch on the fact's detail type, a typed value of the run.
 *
 *  - `amazon-connect.CONNECTED_TO_AGENT`: the run's `person` is the one agent the connector receiver resolved through `Identities`
 *    and admitted at `shared`, confirmed against its own record by the router. The add step adds that person alone to the
 *    `agent` role, admitted against the classification again by the creator. An agent who resolves to nobody, or is not
 *    cleared, is not added: the room is told from a template and the run ends failed.
 *  - `amazon-connect.DISCONNECTED`: the contact ended; the room is told, which records the outcome as the run's own step.
 */
function contactCenter(): EventWorkflow {
  const connected = { 'event:detailType': CONTACT_CONNECTED };
  return {
    on: 'event-received',
    types: ['service-visit'],
    initial: 'ended',
    states: {
      // ONLY THE CONTACT'S END IS TOLD HERE (the step's own condition); the agent connecting goes on to the add.
      ended: {
        label: 'Support finished', description: 'The contact-center contact for the request ended; the customer is told.',
        when: { 'event:detailType': CONTACT_DISCONNECTED }, send: { template: 'visit-contact-ended', to: 'room' },
        onSuccess: [{ to: 'add', when: connected }, { to: 'done' }], onFailure: 'done',
      },
      add: { label: 'Agent added', description: 'The support agent the contact center connected is added to the visit.', add: { role: 'agent', person: 'event:person' }, onSuccess: 'tell', onFailure: 'tell-not-added' },
      tell: { label: 'Agent joined', description: 'The customer is told a support agent joined.', send: { template: 'visit-agent-joined', to: 'room', mention: { agent: 'participantRole:agent' } }, onSuccess: 'done', onFailure: 'done' },
      'tell-not-added': { label: 'Agent not added', description: 'The customer is told the agent could not join.', send: { template: 'visit-agent-not-added', to: 'room' }, onSuccess: 'failed', onFailure: 'failed' },
      done: { disposition: 'success' },
      failed: { disposition: 'failure' },
    },
  };
}

/**
 * THE APPROVED SUMMARY, POSTED VERBATIM (owner answer A; DESIGN-PROCESSES section 13): the field team's `summary` hand-off, attached
 * at `shared` to the visit that watches the key its `visit` field names, carries the release's id alone. The send says
 * `visit-summary` as the attribution, then posts the released text as the technician approved it, with no model call. A release
 * that cannot be read, or is not this visit's, posts nothing; the technician is told privately and the run ends failed.
 */
function visitSummary(): EventWorkflow {
  return {
    on: 'event-received',
    types: ['service-visit'],
    initial: 'tell',
    states: {
      tell: { label: 'Summary posted', description: "The technician's approved summary is posted to the customer as written.", send: { template: 'visit-summary', to: 'room', release: 'event:summary' }, onSuccess: 'done', onFailure: 'tell-not-posted' },
      'tell-not-posted': { label: 'Summary not posted', description: 'The technician is told privately the summary could not be posted.', send: { template: 'visit-summary-not-posted', to: { participantRole: 'assignee' } }, onSuccess: 'failed', onFailure: 'failed' },
      done: { disposition: 'success' },
      failed: { disposition: 'failure' },
    },
  };
}

/** The two stages the rating waits on, by workflow: it is asked once the visit is both completed and departed. */
export const RATING_STAGES: readonly string[] = ['visit-completed', 'visit-departed'];

/**
 * A STAGE THE RATING WAITS ON: the customer is told at once, then the run records its stage (`wait: { stages }`). The run whose
 * stage completes the pair asks the rating; the other ends there, its stage in. So the departure notice goes out on departure,
 * and the rating is asked once, after both, in whichever order their events came.
 */
function visitStage(template: string, label: string, description: string): EventWorkflow {
  return {
    on: 'event-received',
    types: ['service-visit'],
    initial: 'tell',
    states: {
      tell: { label, description, send: { template, to: 'room', mention: { assignee: 'participantRole:assignee' } }, onSuccess: 'stages', onFailure: 'stages' },
      stages: { label: 'Completed and left', description: 'The rating waits until the visit is both completed and departed.', wait: { stages: [...RATING_STAGES] }, onSuccess: 'before-rating', onFailure: 'tell-not-asked' },
      ...ratingSteps(),
    },
  };
}

/**
 * THE RATING, ITS CALLBACK AND THE COMMENT, after both stages:
 *  - a short WT20 wait, then a `rating` task the customer alone decides (`decidedBy: ['customer']`), pressed on its card;
 *  - edges on `task:state` alone: `rated_1` and `rated_2` hand the help center a callback (`service-visit.callback`) with the
 *    visit's id and the rating, each a typed value the edge chose, and the customer is told; every rating then asks for an optional
 *    comment (the `form` machine) and thanks the customer;
 *  - a rating nobody gives ends at its deadline with nothing open (`onDeadline` to `done`);
 *  - a rating that could not be asked, or a callback that could not be handed over, tells the technician privately and ends failed.
 */
function ratingSteps(): EventWorkflow['states'] {
  const rated = (n: number) => ({ when: { 'task:state': `rated_${n}` } });
  const callback = (rating: number): EventWorkflow['states'][string] => ({
    label: 'Callback asked', description: "A low rating asks the help center to call the customer back, by the visit's id and the rating.",
    handoff: { process: SERVICE_VISIT_PROCESS, name: 'callback', fields: { visit: 'event:key', rating: `value:${rating}` } },
    onSuccess: 'tell-callback', onFailure: 'tell-callback-not-sent',
  });
  return {
    'before-rating': { label: 'Before the rating', description: 'A short pause once the visit is completed and departed.', wait: { minutes: 1 }, onSuccess: 'rating', onFailure: 'tell-not-asked' },
    rating: {
      label: 'Rating', description: 'The customer rates the visit from 1 to 5 on a card.',
      task: { machine: 'rating', for: { participantRole: 'customer' }, by: { participantRole: 'customer' }, decidedBy: ['customer'], assigned: { template: 'visit-feedback-ask' }, deadline: { afterMinutes: 1440 } },
      onSuccess: [{ to: 'callback-1', ...rated(1) }, { to: 'callback-2', ...rated(2) }, { to: 'comment' }],
      onDeadline: 'done',
      onFailure: 'tell-not-asked',
    },
    'callback-1': callback(1),
    'callback-2': callback(2),
    'tell-callback': { label: 'Callback told', description: 'The customer is told the help center will call back.', send: { template: 'visit-callback-asked', to: { participantRole: 'customer' } }, onSuccess: 'comment', onFailure: 'comment' },
    comment: {
      label: 'Comment', description: 'The customer may add a comment to their rating.',
      task: { machine: 'form', for: { participantRole: 'customer' }, by: { participantRole: 'customer' }, fields: [{ name: 'comment', type: 'text' }], assigned: { template: 'visit-comment-ask' }, deadline: { afterMinutes: 1440 } },
      onSuccess: 'thanks', onFailure: 'thanks', onDeadline: 'done',
    },
    thanks: { label: 'Thanks', description: 'The customer is thanked for the rating.', send: { template: 'visit-thanks', to: { participantRole: 'customer' } }, onSuccess: 'done', onFailure: 'done' },
    'tell-not-asked': { label: 'Rating not asked', description: 'The technician is told privately the rating could not be asked.', send: { template: 'visit-rating-not-asked', to: { participantRole: 'assignee' } }, onSuccess: 'failed', onFailure: 'failed' },
    'tell-callback-not-sent': { label: 'Callback not asked', description: 'The technician is told privately the help center was not asked.', send: { template: 'visit-callback-not-sent', to: { participantRole: 'assignee' } }, onSuccess: 'failed', onFailure: 'failed' },
    done: { disposition: 'success' },
    failed: { disposition: 'failure' },
  } as EventWorkflow['states'];
}

/**
 * THE ARRIVAL: the customer is told, then troubleshooting is handed to the technician's workspace at `field` by the visit's id
 * alone (`service-visit.troubleshooting`), a hand-off the shared router puts and the field team attaches to the workspace that
 * watches the visit's key. A hand-off that could not be put tells the technician privately, and the run ends failed.
 */
function visitArriving(): EventWorkflow {
  return {
    on: 'event-received',
    types: ['service-visit'],
    initial: 'tell',
    states: {
      tell: { label: 'Arrived', description: 'The technician arrived; the customer is told.', send: { template: 'visit-arriving', to: 'room', mention: { assignee: 'participantRole:assignee' } }, onSuccess: 'troubleshooting', onFailure: 'troubleshooting' },
      troubleshooting: {
        label: 'Troubleshooting handed over', description: 'The technician\'s workspace is told the visit started, by the visit\'s id.',
        handoff: { process: SERVICE_VISIT_PROCESS, name: 'troubleshooting', fields: { visit: 'event:key' } },
        onSuccess: 'done', onFailure: 'tell-not-sent',
      },
      'tell-not-sent': { label: 'Hand-over failed', description: 'The technician is told privately the workspace was not told.', send: { template: 'troubleshooting-not-sent', to: { participantRole: 'assignee' } }, onSuccess: 'failed', onFailure: 'failed' },
      done: { disposition: 'success' },
      failed: { disposition: 'failure' },
    },
  };
}

/**
 * THE HAND-OFFS THE SERVICE VISIT DECLARES (DESIGN-PROCESSES section 2): each a set of typed fields carrying a reference to the
 * visit and never its content, put on the process event bus as `ae.process.shared`, which the shared router's role alone may
 * put (`processBusSenderPolicy`). The visit is named by its id, which the receiving side reads with its own identity.
 *
 *  - `troubleshooting`: the visit asks the field team for the technician's internal workspace (Phase 2).
 *  - `escalation`: support is asked to step into the customer's visit (Phase 3), routed by Amazon Connect where declared
 *    (Phase 7). `asked` says who asked: the customer, or the assistant's proposal the customer confirmed.
 *  - `callback`: a low rating asks the help center to call the customer back (Phase 3).
 */
export const SERVICE_VISIT_HANDOFFS: NonNullable<VersionProcess['handoffs']> = {
  troubleshooting: { fields: { visit: { type: 'id' } } },
  escalation: { fields: { visit: { type: 'id' }, asked: { type: 'enum', values: ['customer', 'confirmed-proposal'] } } },
  callback: { fields: { visit: { type: 'id' }, rating: { type: 'number' } } },
};

/** The service visit as one process: the stages it links, the hand-offs it declares, and how many visits reach the arrival. */
export function serviceVisitProcess(): Record<string, VersionProcess> {
  return {
    [SERVICE_VISIT_PROCESS]: {
      label: 'Service visit',
      description: "From a visit assigned to the customer's rating: dispatch tells the customer each stage in the visit conversation, and a low rating asks the help center to call back.",
      workflows: Object.keys(visitWorkflows()),
      handoffs: SERVICE_VISIT_HANDOFFS,
      metrics: [
        { id: 'arrival-told', label: 'Arrival told to the customer', workflow: 'visit-arriving', step: 'tell', outcome: 'success' },
        { id: 'departure-told', label: 'Departure told to the customer', workflow: 'visit-departed', step: 'tell', outcome: 'success' },
      ],
    },
  };
}

/**
 * THE WATCH TRIGGERS THE DEMO ATTACHES, one per later event: the detail type, the workflow it runs, and the detail values its
 * notice prints. `etaMinutes` is a number the trigger declares (DESIGN-EVENT-TARGETS section 4), so a run receives it only as one.
 */
const ETA_VALUES = { etaMinutes: { type: 'number' as const } };
export const VISIT_TRIGGERS: ReadonlyArray<{ detailType: string; workflow: string; values?: Record<string, { type: 'number' }> }> = [
  { detailType: 'visit.travel_started', workflow: 'visit-on-the-way', values: ETA_VALUES },
  { detailType: 'visit.eta', workflow: 'visit-eta-changed', values: ETA_VALUES },
  { detailType: 'visit.arrived', workflow: 'visit-arriving' },
  { detailType: 'visit.completed', workflow: 'visit-completed' },
  { detailType: 'visit.departed', workflow: 'visit-departed' },
];

/**
 * THE CONTACT-CENTER TRIGGERS (Phase 7), where an amazon-connect connector is declared for `shared`: each a connector fact
 * (`ae.connector`, `amazon-connect.<event type>`) reaching the visit that watches the contact's id (`contact-center-contact`,
 * the key path the trigger service fixes).
 */
export const CONTACT_TRIGGERS: ReadonlyArray<{ detailType: string; workflow: string }> = [
  { detailType: CONTACT_CONNECTED, workflow: 'contact-center' },
  { detailType: CONTACT_DISCONNECTED, workflow: 'contact-center' },
];

/** The templates the workflows send, each a file under `templates/`. */
export const VISIT_TEMPLATES: readonly string[] = [
  'visit-assigned', 'visit-on-the-way', 'visit-eta-changed', 'visit-arriving', 'troubleshooting-not-sent',
  'visit-completed', 'visit-departed', 'visit-feedback-ask', 'visit-comment-ask', 'visit-thanks', 'visit-callback-asked',
  'visit-rating-not-asked', 'visit-callback-not-sent', 'visit-summary', 'visit-summary-not-posted',
  'visit-agent-joined', 'visit-agent-not-added', 'visit-contact-ended',
];
