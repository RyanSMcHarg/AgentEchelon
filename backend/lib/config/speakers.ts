/**
 * EVERY COMPONENT ALLOWED TO SPEAK AS AN ASSISTANT, DECLARED.
 *
 * Amazon Chime SDK does not bind the `ChimeBearer` to the caller, so whoever can send bearing a bot, or
 * can ask a classification's vend for a session, speaks as an assistant. The set of principals that can
 * is therefore a security property, and it is declared here rather than discovered by reading code:
 *
 * - `test/only-declared-speakers-can-speak.test.ts` synthesizes the stacks and fails on any role that
 *   can invoke a vend, write a routing record, or send or update a message bearing a bot, unless it is
 *   listed here. It also fails on an entry nothing synthesizes, so the list cannot go stale.
 * - The same test fails when a speaking helper (`messagingClientAsAssistant`, `speakAsRoutedAssistant`,
 *   `sessionForRoutedAssistant`, `adoptSessionAsAssistant`, `vendAssistantSession`) or the admin-channel
 *   post (`deliverAdminNotice`) is imported by a file no entry names in `handlers`.
 * - `tests/e2e/no-platform-role-speaks-as-an-assistant.spec.ts` enumerates every deployed role carrying
 *   the stack prefix and refuses a vend invoke from any role outside this list.
 *
 * A role is matched by its construct id: an entry matches every role whose CloudFormation logical id
 * starts with `constructId`, which is also how a deployed role is traced back to its stack resource.
 *
 * A service with a line for a conversation names it to the router as a notice (`sayThroughRouter`) and is
 * not on this list. A new entry needs a reason a reviewer can disagree with.
 *
 * Plain data with no imports, so the Playwright specs can read it without pulling in the CDK.
 */

/**
 * WHY A COMPONENT SPEAKS.
 *
 * - `turn`: answers a person's turn (the processor, and the acting role its session runs on).
 * - `router`: routes a turn and speaks its acknowledgment, every notice, and every line of a duel outside a
 *   turn (a round placeholder, a waiting marker's clear, a closing line). The battle orchestrator speaks
 *   as no assistant: it names those lines to the router.
 * - `queue-edit`: edits the queue notice, which a notice cannot express.
 * - `admin-alert`: posts an alert as the admin assistant in the admin notification channel, through
 *   `deliverAdminNotice`, and as no conversational assistant. One component does: the `AdminServices`
 *   stack's admin notice run. Every other alert is raised as an `ae.alert` event (`postAdminNotice`), which
 *   speaks as nobody.
 */
export type SpeakerKind = 'turn' | 'router' | 'queue-edit' | 'admin-alert';

export interface Speaker {
  /** The role's construct id: every role whose logical id starts with it is this speaker. */
  constructId: string;
  kind: SpeakerKind;
  /** One line: what it says, and why it is the component that says it. */
  reason: string;
  /**
   * The source files, relative to `backend/`, that may import a speaking helper on this speaker's
   * behalf. Empty for a speaker whose grant is a bearer statement rather than a vended session.
   */
  handlers: readonly string[];
}

export const SPEAKERS: readonly Speaker[] = [
  {
    constructId: 'AssistantActingRole',
    kind: 'turn',
    reason: 'The one role every assistant of a classification acts through; the vend assumes it for each session it mints.',
    handlers: [],
  },
  {
    constructId: 'ProcessorRole',
    kind: 'turn',
    reason: 'The processor answers a turn on the session the vend mints for the routed assistant. Its error alert is an ae.alert event, which speaks as nobody.',
    handlers: ['lambda/src/lib/turn-identity.ts'],
  },
  {
    constructId: 'FanOutFanOutCoordinatorRole',
    kind: 'turn',
    reason: 'A fan-out\'s coordinator finishes the turn the processor handed it: it vends the orchestrating assistant\'s session and posts the collated reply in place of the turn\'s placeholder, and the leaves\' proposal cards, as that assistant.',
    handlers: ['lambda/src/fan-out-coordinator.ts'],
  },
  {
    constructId: 'FanOutFanOutRecoveryRole',
    kind: 'turn',
    reason: 'A fan-out\'s on-failure recovery replaces the turn\'s placeholder with the orchestrating assistant\'s fail-soft line when the coordinator did not finish, so no placeholder is left spinning. Its handler is the coordinator\'s module.',
    handlers: [],
  },
  {
    constructId: 'AgentHandlerRole',
    kind: 'router',
    reason: 'The router\'s turn function records each turn and speaks its acknowledgment, and each duel side\'s round placeholder and marker clears, as the routed assistant.',
    handlers: ['lambda/src/lib/router/run-turn.ts'],
  },
  {
    constructId: 'RouterWorkflowsRole',
    kind: 'router',
    reason: 'The router\'s workflows function (DESIGN-ROUTER-DECOMPOSITION 4) records a workflow run\'s routing and speaks its steps, a welcome and an event\'s opening as the run\'s assistant. Its handlers are the turn\'s and the notices\' speaking modules, which its runs reach.',
    handlers: [],
  },
  {
    constructId: 'RouterNoticesRole',
    kind: 'router',
    reason: 'The router\'s notices function says every notice another component names to the router, as the conversation\'s assistant.',
    handlers: ['lambda/src/lib/router/router-notices.ts'],
  },
  {
    constructId: 'PostProcessingRole',
    kind: 'queue-edit',
    reason: 'Arrival triage reads and edits the queue notice as the assistant that posted it.',
    handlers: ['lambda/src/lib/triage-on-arrival.ts'],
  },
  {
    constructId: 'AdminNoticeRunFunction',
    kind: 'admin-alert',
    reason: 'The admin notice run (DESIGN-EVENT-TARGETS 13.1): each notice rule on the admin notice bus delivers its notices here, and it says each in the admin notifications conversation as the admin assistant.',
    handlers: ['lambda/src/admin-notice-run.ts'],
  },
  {
    constructId: 'AdminAssistantTurnFunction',
    kind: 'turn',
    reason: 'The admin assistant answers a private question from an admin in the admin conversation (DESIGN-ADMIN-AGENT-NOTIFICATIONS 5.1), as the admin assistant and to that admin alone.',
    // A BEARER STATEMENT, the admin assistant's own ARN on its role, not a vended session: no handler imports a speaking helper.
    handlers: [],
  },
];

/** The declared speaker a role's logical id belongs to, or undefined when it is undeclared. */
export function speakerFor(logicalId: string): Speaker | undefined {
  return SPEAKERS.find((s) => logicalId.startsWith(s.constructId));
}
