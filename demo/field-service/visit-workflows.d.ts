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
import type { EventWorkflow, VersionProcess } from '../../backend/lambda/src/lib/event-workflow.js';
/** The process the dispatch assistant's version owns, by name. */
export declare const SERVICE_VISIT_PROCESS = "service-visit";
/** The dispatch role's workflows, by the key each has on the version. */
export declare function visitWorkflows(): Record<string, EventWorkflow>;
/** The contact-center facts the visit's `contact-center` workflow takes, by detail type. */
export declare const CONTACT_CONNECTED = "amazon-connect.CONNECTED_TO_AGENT";
export declare const CONTACT_DISCONNECTED = "amazon-connect.DISCONNECTED";
/** The two stages the rating waits on, by workflow: it is asked once the visit is both completed and departed. */
export declare const RATING_STAGES: readonly string[];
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
export declare const SERVICE_VISIT_HANDOFFS: NonNullable<VersionProcess['handoffs']>;
/** The service visit as one process: the stages it links, the hand-offs it declares, and how many visits reach the arrival. */
export declare function serviceVisitProcess(): Record<string, VersionProcess>;
export declare const VISIT_TRIGGERS: ReadonlyArray<{
    detailType: string;
    workflow: string;
    values?: Record<string, {
        type: 'number';
    }>;
}>;
/**
 * THE CONTACT-CENTER TRIGGERS (Phase 7), where an amazon-connect connector is declared for `shared`: each a connector fact
 * (`ae.connector`, `amazon-connect.<event type>`) reaching the visit that watches the contact's id (`contact-center-contact`,
 * the key path the trigger service fixes).
 */
export declare const CONTACT_TRIGGERS: ReadonlyArray<{
    detailType: string;
    workflow: string;
}>;
/** The templates the workflows send, each a file under `templates/`. */
export declare const VISIT_TEMPLATES: readonly string[];
