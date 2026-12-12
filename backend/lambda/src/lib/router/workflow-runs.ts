/**
 * The router's workflow runs: who runs a run and on which version, the process a run belongs to, the hand-off a run
 * publishes, the roles and gate a run reads, and the task steps a run opens, offers and hands to the processor.
 */
import { ACTION_VALUE_PREFIX, receivedGateValues, withReceivedValues, withoutFencedValues } from '../event-values.js';
import { workflowAnswers } from '../event-workflow.js';
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { chimeIdentityClient } from '../chime/clients.js';
import { startedProcess } from '../process-start.js';
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { machinesForTask, resolveTaskMachines, originConfigIdOf } from '../version-machines.js';
import type { RunOrigin, RunTrigger } from '../task-tracking.js';
import type { AskedTurn } from '../asked-turn.js';
import { abandonRevision, getTask } from '../task-store.js';
import { isPrivateVisibility } from '../task-visibility.js';
import { principalIdFromArn } from '../task-tracking.js';
import { CHIME_METADATA_MAX, sendInParts } from '../chime/send.js';
import { resolveChannelSize } from '../channel-size.js';
import { readAdvertisement } from '../assistant-advertisement.js';
import { liveAssistantsForClassification } from '../default-agents.js';
import { resolveUserClearance } from '../user-clearance.js';
import { conversationRef, withinMetadataCap } from '../notify-directive.js';
import { PROCESS_WATCH_KIND } from '../../../../lib/config/conversation-types';
import { EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { MAX_WATCHED_REFS, refId, refKey } from '../../../../lib/config/event-openers';
import { openerConversation, type LinkRowReader } from '../held-run.js';
import { NOTIFY_REFUSED, NOTIFY_SENT, NOTIFY_UNCONFIRMED, notifyEventOf, notifyValuesOf, type NotifyOutcome, type NotifyResult, type NotifyStep } from '../notify-step.js';
import { defaultProfileRegistry as profiles } from '../../../../lib/profile-registry';
import { turnQueueEnabled, releaseLock } from '../turn-lock.js';
import { ROLE_ADD_ALIAS } from '../creator-callers.js';
import { resolveActiveProfile, resolveProfileVersion } from '../active-profile.js';
import { botMessageMetadata } from '../bot-message-attribution.js';
import { clearanceSet, resolveTemplateFields, type VariableValue, type VersionVariable } from '../variables.js';
import { turnCallSite, welcomeCallSite } from '../context-sources-runtime.js';
import { templateLine } from '../message-lines.js';
import { conditionSources, participantRoleReferences, audienceRole, mentionedRole, conversationKey, holderOfRole, workflowFor, isInvitationEvent, refWatchKey, type AlarmChange, type AgentStep, type EventGate, type EventRunContext, type EventRunDeps, type EventTransition, type EventWorkflow, type WorkflowEvent } from '../event-workflow.js';
import { alarmRefOf } from '../alarm-ref.js';
import { runNaturalKey } from '../event-natural-key.js';
import { DEFAULT_TASK_REMINDERS, MAX_TASK_DEADLINE_MINUTES, MIN_TASK_DEADLINE_MINUTES, type TaskStep } from '../task-step.js';
import { intentRunKey } from '../intent-workflow.js';
import { eventTaskId, runbookRefreshRunKey, runbookRefreshTaskId } from '../event-task.js';
import { RELEASE_SOURCE_PREFIX, readRelease, type ReleaseAddress } from '../release.js';
import { releaseHandoffValues, releasedText, type ReleaseHandoffDeps } from '../release-step.js';
import { MEETING_ACTION_ITEM_MACHINE } from '../meeting-summary-turn.js';
import { MEETING_EVENT_VALUES, isMeetingEvent, factPeopleOf } from '../event-workflow.js';
import { MEETING_RUN_TIMEOUT_SECONDS } from '../meeting-run.js';
import { PERSON_UNLINKED_STATES, PERSON_UNLINKED_VALUE, type RunProcess, anyProcessServes, customerImpactOf, isCustomerImpact, processOfWorkflow, runProcessOf, versionProcessServes } from '../event-workflow.js';
import { HANDOFF_REFUSED, HANDOFF_SENT, handoffDetail, handoffDetailType, processSource, processWatchId, type HandoffOutcome, type HandoffStep } from '../event-workflow.js';
import { writeMessageAnalytics } from '../message-analytics.js';
import type { ChimeSDKIdentityClient } from '@aws-sdk/client-chime-sdk-identity';
import { ownerTeamOf } from '../assistant-ownership.js';
import { type RuleEventRef, INTENT_TRIGGER, audienceOf, type EventAudience, type OpenStep, type AddStep, RUN_END_CLAIM, runStanding, runStandingClaims, stepLabel } from '../event-workflow.js';
import { createTaskDeadlineSchedule } from '../event-deadlines.js';
import { holdRunWait, readRunWait, releaseFactWait, readEventSteps, handRoleTasks } from '../task-store.js';
import { contentHash12 } from '../canonical-json.js';
import { pickupCorrelationId, pickupReadiness } from '../workflow-task.js';
import { notePickupPending, claimTurn as claimLockForPickup } from '../turn-lock.js';
import { taskHasBeenGivenATurn } from '../task-state-machines.js';
import type { Task } from '../task-tracking.js';
import { openWorkflowTask, releaseApprovalThroughService } from '../task-store.js';
import { DASHBOARD_RUNBOOK_RUN, RECORD_LINK_VALUE } from '../event-workflow.js';
import { RECORD_LINK } from '../connector-fact-record.js';
import { DASHBOARD_RUNBOOK_MACHINE } from '../task-state-machines.js';
import { DASHBOARD_RUNBOOK_INTENT, DASHBOARD_TOOL, runbookConsent } from '../dashboard-tool.js';
import { toolRolesOf } from '../tool-registry.js';
import type { RunbookProgress } from '../runbook-progress.js';
import type { WorkflowRunRef } from '../task-tracking.js';
import { holdersByRole, hostRoleHoldings, rolesOfPerson, withHostHoldings } from '../participant-roles.js';
import { resolvePerson } from '../person-identity.js';
import { issuerIdOf } from '../trusted-issuers.js';
import { PARTICIPANT_ROLE_AUDIENCE_CAP, hostSourcedRoles, participantRoleOf, participantRolesOf, roleSaidInRoom } from '../../../../lib/config/participant-roles';
import { eventDispatchId } from '../event-dispatch-id.js';
import { decisionOf, labeledSteps, runbookClaimNames, runbookOf, MAX_PINNED_PEOPLE, MAX_PINNED_TEXT } from '../runbook-progress.js';
import { draftingOf, latestDocument, type TaskRevisionRequest } from '../task-documents.js';
import type { EventContinuation } from '../say-through-router.js';
import { loadNamedTemplate } from '../message-template-selection.js';
import { renderMessageTemplate } from '../message-template.js';
import { chooseLanguage } from '../message-language.js';
import { isConnectorWatchKind, isLeafType } from '../../../../lib/config/conversation-types';
import type { TaskStateDef } from '../task-state-machines.js';
import { moveSubject, type SubjectChange } from '../live-drift-flow.js';
import { getChannelContext, putChannelContext, startOnboardingIntake, claimRefWatch, readChannelContext, addWatchedRef, readStatusMessage } from '../channel-context-client.js';
import { outboundCreated } from '../connectors/outbound.js';
import { isOnboardingEnabled, intakeAfterChecking, startIntake, type KnownFacts } from '../onboarding-intake.js';
import { onboardingStatus } from '../user-profile-client.js';
import { appInstanceArnOf, botArnFor, botIdFromArn, isPersonArn, isPersonOf, personIdFromArn, userArnFor } from '../person-arn.js';
import { CONVERSATION_PROCESS_WAIT_ID, OPEN_HAND_BACK_MINUTES, openBackstopWaitId, type HeldRunRecords } from '../held-run.js';
import { openIsNestedBy } from '../conversation-nesting.js';
import { SSM_ROOT, STATIC_CLASSIFICATION, INVITATIONS_TABLE, ASSISTANT_ROLE, lambdaClient, ssmClient, chimeClient, getBotArn } from './router-env.js';
import { roleByBotArn, loadAssistantIndex, assistantOfBot, resolveAsyncProcessorArn } from './assistant-index.js';
import { routerVariables, routerHolds } from './router-templates.js';
import { resolveUserName } from './channel-lookup.js';
import { speakingAs, sendLanguages } from './router-notices.js';
import { intakeForAssistant, ServedWelcomeVersion, servedWelcomeVersion } from './welcome-load.js';
import { releaseDocOf } from './router-env.js';
import { deadlineWiringFor } from './deadlines.js';
import type { RouterGateHeld } from './workflow-engine.js';
import { invokeAsync } from './dispatch.js';
import { dispatchWelcomePrompt, runnerOf, runOriginOf, wordsOf, type WorkflowRunner } from './run-runner.js';
export { dispatchWelcomePrompt, runnerOf, runOriginOf, wordsOf, type WorkflowRunner };
import { scheduleCallHoldingBackstop } from '../telephony/call-holding-requests.js';
import { workflowOwnerOf, type WorkflowOwner, type WorkflowOwnerRefused } from '../workflow-owner.js';


import { quietPickup, pickupArmFields, dispatchTaskPickup } from './pickup-dispatch.js';
import { roomGroundingFields } from './room-grounding.js';
import { processFactFields } from './process-facts.js';
export { processFactFields };
export { roomGroundingFields };
export { quietPickup, pickupArmFields, dispatchTaskPickup };
// Live drift detection — feature-flagged via ENABLE_LIVE_DRIFT (set by the
// auroraDriftWiring helper in Aurora mode). The flow itself lives in
// `lib/live-drift-flow.ts` (shared; this router runs on every classification so all
// classifications run it). Retrieval, which rides the same Aurora hookup, runs in the async
// processor (lib/turn-grounding.ts), not here.

/** The machines of the runs the platform makes itself (`PLATFORM_RUN_NAMES`), whose tasks no workflow run waits on. */
export const PLATFORM_RUN_MACHINES: readonly string[] = Object.freeze([DASHBOARD_RUNBOOK_MACHINE, MEETING_ACTION_ITEM_MACHINE]);


// ============================================================
// Handler
// ============================================================

/**
 * THE ASSISTANT SPEAKS ITS OWN ACKNOWLEDGMENT ON A BYPASS (ADR-025).
 *
 * The turn already decides what the acknowledgment SAYS - `quickReply` / `getTaskPlaceholder`,
 * resolved from the profile version this turn loaded. Before this, the words were authored here and
 * the ACT was performed elsewhere: by Amazon Chime SDK on the Lex path, by the channel flow on a
 * bypass. One profile-resolved behavior, two routes to the channel, which is the divergence class
 * the `@all` and round-1 handoffs exist to remove.
 *
 * So on a flow entry the turn posts whatever it produced - placeholder, canned greeting, gate notice
 * or error - and returns an EMPTY `messages` array, which every bypass caller already understands as
 * "post nothing" (ADR-022). The Lex path is untouched: Chime still materializes that message from the
 * fulfillment return, because nothing else can.
 *
 * WHAT THIS DELIBERATELY DOES NOT DO, so it is not mistaken for a cleanup. It does not hand the
 * processor a `placeholderMessageId`, and holding one would buy almost nothing: the channel flow
 * learns the placeholder's id the instant it crosses the flow and writes `corr# -> MessageId`, and the
 * processor reads that mapping once at FINALIZE, after the model call, long after it has landed.
 * `pollForPlaceholderMessage` is the third fallback behind that read and does not run on an ordinary
 * turn. Handing the id over would require posting BEFORE the dispatch, which means reordering every
 * return path in this file to buy one skipped GetItem. Priced and declined; the case for this change
 * is ownership, not simplification.
 */
/**
 * A DUEL'S REBUTTAL ROUND, handed over by the battle orchestrator (DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION,
 * Phase 1c). The orchestrator serves every classification and speaks as no assistant (step 36): the round's
 * placeholder is posted here, as the side, and the round's turn record - the one the processor's session is
 * vended from - is recorded here, by the classification's own router, and the processor is dispatched with
 * the orchestrator's payload unchanged. Nothing about the round is decided here: round 2 inherits round 1's
 * intent and opens no work (`a-rebuttal-opens-no-work`), so this entry validates against the duel's state,
 * posts the placeholder, records, and does not run a turn.
 */
/**
 * SAY A NOTICE THE CHANNEL FLOW HANDED OVER, AS THE ASSISTANT IT NAMES, IN THAT ASSISTANT'S WORDS.
 *
 * The flow decides a notice is due and names its kind; it composes no words (`lib/assistant-notice.ts`).
 * This resolves the assistant the same way a turn does - the assistant of the bot, from the assignment
 * records - reads that assistant's active copy, and posts the line on that assistant's own session,
 * targeted at whoever the flow named, with the assistant's attribution and the notice's `turnKind`.
 *
 * Every field is checked before anything is said, because the payload arrives from another component:
 * the kind must be one this platform says, the conversation must carry this router's classification, and
 * the bot must be one of its assistants (`isSanctionedBattleBot`). A bot whose assistant cannot be named is
 * declined like a turn would be, with no reply on another assistant's words (tenet P4, ADR-046).
 */
/**
 * The template a notice is said from, by the selection order: the one the version's `messages` names, the
 * assistant's own in the store, the classification's, the deployment's `budgetCannedResponse` for a spend refusal, then the
 * shipped template. Every store fault answers the next family, so a notice is always said.
 */


/**
 * THE RUN'S IDENTITY, copied the one way onto every record that continues it (its held continuation, a step's task, an agent
 * step's dispatch, a child's hand-back): the fields its natural key is computed from again (`runNaturalKey`) and those its
 * continuation reads back, each where the run holds it. A field added to a run is added here, and reaches every copy.
 */
export function runIdentity(ctx: EventRunContext): Pick<EventRunContext, 'eventPerson' | 'subject' | 'invitationId' | 'alarm' | 'runTaskId' | 'reopened' | 'ruleEvent' | 'meeting' | 'process'> {
  return {
    ...(ctx.eventPerson ? { eventPerson: ctx.eventPerson } : {}), ...(ctx.subject ? { subject: ctx.subject } : {}),
    ...(ctx.invitationId ? { invitationId: ctx.invitationId } : {}), ...(ctx.alarm ? { alarm: ctx.alarm } : {}),
    ...(ctx.runTaskId ? { runTaskId: ctx.runTaskId } : {}), ...(ctx.reopened ? { reopened: ctx.reopened } : {}),
    ...(ctx.ruleEvent ? { ruleEvent: ctx.ruleEvent } : {}), ...(ctx.meeting ? { meeting: ctx.meeting } : {}),
    ...(ctx.process ? { process: ctx.process } : {}),
  };
}


/**
 * THE PROCESS A RUN BELONGS TO (SPEC-PROCESSES P2): the one it inherited (an `open` step's child), else
 * the one its version links its workflow into, started now. Either way it names the team that owns this run's assistant.
 */
export async function runProcessFor(ctx: EventRunContext, who: WorkflowRunner, name: string, runKey: string): Promise<RunProcess | undefined> {
  const proc = ctx.process ?? startedProcess(who.version?.processes, name, runKey);
  if (!proc) return undefined;
  const { ownerTeam: _inherited, ...rest } = proc;
  // READ LIVE FROM THE ASSISTANT'S OWN `owner-team` TAG (O16), as every other reader does. A read that fails names no team and
  // never holds up the run (D5): the run's process stands, and its records name no team.
  identityClient = identityClient ?? chimeIdentityClient();
  const team = await ownerTeamOf(identityClient, who.botArn).catch((err) => {
    console.warn('[Router][process] the owner team could not be read', { err: (err as Error)?.name });
    return undefined;
  });
  return { ...rest, ...(team ? { ownerTeam: team } : {}) };
}

let identityClient: ChimeSDKIdentityClient | null = null;


/**
 * THE PROCESS A REQUEST'S RUN BELONGS TO (SPEC-PROCESSES P2), only where its version links the intent's workflow into one (a
 * request-started workflow, keyed by the intent). A run another assistant's run asked for JOINS the asking run's process, read
 * from the asking run's own record the platform wrote on the request's task (`askedBy`); any other run STARTS the process its
 * version links, keyed by the process and the run as an event run's is (`startedProcess`). Nothing is read from what anyone said.
 */
export async function intentRunProcessFor(
  ctx: EventRunContext, who: WorkflowRunner, intent: string, runKey: string, askedBy: Pick<WorkflowRunRef, 'process'> | undefined,
): Promise<RunProcess | undefined> {
  // AN EVENT WORKFLOW OF THE SAME NAME IS THE ONE A PROCESS LINKS (`linkableWorkflows`), so a request's run is never taken for it.
  if (who.version?.eventWorkflows?.[intent] || !anyProcessServes(who.version?.processes, intent)) return undefined;
  // THE PROCESS IT JOINS: the asking run's, else the process that opened the conversation the request arrives in, read from
  // the record the router wrote there as the opening run started (`recordConversationProcess`). Neither is read from what
  // anyone said. A record that cannot be read joins nothing, and the run starts its own process (D5). A workflow its version
  // only joins (`joins`) joins a recorded process that serves it and starts none.
  const linked = !!processOfWorkflow(who.version?.processes, intent);
  const recorded = runProcessOf(askedBy?.process) ?? await conversationProcessOf(ctx.channelArn);
  const asking = recorded && (linked || versionProcessServes(who.version?.processes, recorded.name, intent)) ? recorded : undefined;
  return runProcessFor(asking ? { ...ctx, process: asking } : ctx, who, intent, runKey);
}


/**
 * THE PROCESS A CONVERSATION'S LATER RUN JOINS: a run a keyed watch started (never a team conversation's, a named one's or a
 * hand-off's), a run on a change of the alarm the conversation watches (its incident watch, verified against CloudWatch before
 * it runs), or any run in a person's own conversation (`personsOwn`, a `{person}` pattern type, DESIGN-PROCESSES section
 * 14.1), only where its version links or joins the workflow into the process the conversation recorded, and only a record the
 * router wrote. Nothing is read from the event. A record that cannot be read joins nothing (D5).
 */
export async function watchedConversationProcess(
  ctx: Pick<EventRunContext, 'event' | 'channelArn' | 'ruleEvent' | 'process' | 'alarm'>, who: Pick<WorkflowRunner, 'version'>, name: string,
  read: (channelArn: string) => Promise<RunProcess | undefined> = conversationProcessOf,
  opts: { personsOwn?: boolean } = {},
): Promise<RunProcess | undefined> {
  if (ctx.process) return undefined;
  const watch = ctx.ruleEvent?.watch;
  const keyed = ctx.event === 'event-received' && !!watch && watch.kind !== PROCESS_WATCH_KIND;
  const watchedAlarm = ctx.event === 'alarm-state-changed' && !!ctx.alarm;
  if (!keyed && !watchedAlarm && !opts.personsOwn) return undefined;
  if (!anyProcessServes(who.version?.processes, name)) return undefined;
  const recorded = await read(ctx.channelArn).catch(() => undefined);
  return recorded && versionProcessServes(who.version?.processes, recorded.name, name) ? recorded : undefined;
}


/** The process that opened this conversation (`CONVERSATION_PROCESS_WAIT_ID`), or undefined where none is recorded. */
async function conversationProcessOf(channelArn: string): Promise<RunProcess | undefined> {
  const held = await readRunWait({ waitId: CONVERSATION_PROCESS_WAIT_ID, channelArn }).catch(() => null);
  return runProcessOf(held?.process);
}


/**
 * RECORD THE PROCESS THAT OPENED A CONVERSATION (SPEC-PROCESSES P15), once, before the opening run starts, so a request a
 * person makes there joins it. The team is left off: each run names its own owner team. Best-effort (D5): a record not
 * written leaves such a request to start its own process, and the opening run goes on regardless.
 */
export async function recordConversationProcess(channelArn: string, proc: RunProcess): Promise<void> {
  // THE PROCESS, NOT HOW THIS RUN JOINED IT: a received hand-off names the run it started alone, so a later run that joins the
  // recorded process is attributed to its own trigger, never to the hand-off.
  const { ownerTeam: _team, received: _received, reopen: _reopen, ...named } = proc;
  const out = await holdRunWait({ waitId: CONVERSATION_PROCESS_WAIT_ID, channelArn, continuation: { process: named } })
    .catch(() => ({ claimed: false, reason: 'failed' }));
  if (!out.claimed && out.reason !== 'already_claimed') {
    console.warn('[Router][process] the opened conversation\'s process could not be recorded', { reason: out.reason });
  }
}


/**
 * THE BUS A HAND-OFF IS PUT ON (DESIGN-PROCESSES section 12), the one seam that names it: the deployment's process event bus,
 * named to this router by its stack (`PROCESS_EVENT_BUS`). Unnamed, no hand-off is put: the step is refused and says so.
 */
export function processEventBus(): string | undefined {
  return process.env.PROCESS_EVENT_BUS || undefined;
}


/**
 * PUT A HAND-OFF (SPEC-PROCESSES P4, P5; DESIGN-PROCESSES sections 4 and 12): checked against the declaration on the run's own
 * version before the put, every value of its declared type, and put on this classification's own source on the process event bus
 * (`processEventBus`). A refusal is logged by process, hand-off and step, never with a value.
 */
export async function putHandoff(
  def: HandoffStep, ctx: EventRunContext, who: Pick<WorkflowRunner, 'version'>, step: string, client?: Pick<EventBridgeClient, 'send'>,
  opts: { runKey?: string; release?: ReleaseHandoffDeps } = {},
): Promise<HandoffOutcome> {
  const declared = who.version?.processes?.[def.process]?.handoffs?.[def.name];
  // A PERSON-APPROVED RELEASE (DESIGN-PROCESSES section 13) IS WRITTEN BEFORE THE PUT, and only for the run's own approval: the put
  // then carries the release's id, never its text. A release refused writes nothing and puts nothing.
  let values = ctx.values;
  if (Object.values(def.fields).some((src) => src.startsWith(RELEASE_SOURCE_PREFIX))) {
    const released = opts.runKey
      ? await releaseHandoffValues({ fields: def.fields, channelArn: ctx.channelArn, runKey: opts.runKey, values: ctx.values }, opts.release ?? releaseHandoffDeps())
      : { refused: 'the run has no key' };
    if ('refused' in released) {
      console.warn('[Router][handoff] the release was refused; nothing is put', { process: def.process, handoff: def.name, step, reason: released.refused });
      return HANDOFF_REFUSED;
    }
    values = released.values;
  }
  const out = handoffDetail({ step: def, declared, values, process: ctx.process, instance: process.env.ALERT_INSTANCE ?? '' });
  if ('refused' in out) {
    console.warn('[Router][handoff] refused before the put', { process: def.process, handoff: def.name, step, reason: out.refused });
    return HANDOFF_REFUSED;
  }
  const bus = processEventBus();
  if (!bus) {
    console.warn('[Router][handoff] refused: this deployment names no process event bus', { process: def.process, handoff: def.name, step });
    return HANDOFF_REFUSED;
  }
  const eb = client ?? eventBridgeClient();
  const res = await eb.send(new PutEventsCommand({ Entries: [{
    EventBusName: bus, Source: processSource(STATIC_CLASSIFICATION), DetailType: handoffDetailType(def.process, def.name),
    // THE CONVERSATION IT WAS PUT FROM, written here by the router and never by a step (DESIGN-PROCESSES section 14.3): a receiving
    // router checks a hand-off naming a person against the visit that conversation became.
    Detail: JSON.stringify({ ...out.detail, from: ctx.channelArn }),
  }] })).catch((err: unknown) => { console.warn('[Router][handoff] the put was refused', { process: def.process, handoff: def.name, step, err: (err as Error)?.name }); return undefined; });
  return res && !res.FailedEntryCount ? HANDOFF_SENT : HANDOFF_REFUSED;
}


/**
 * A RELEASE ON THE RELEASING SIDE (DESIGN-PROCESSES section 13): this router reads its own conversation's watch and asks its
 * classification's task service to release the approval (`releaseApproval`). The task service alone writes the release item and
 * reads the text it recorded when the document was delivered; this router holds no write of release items and no read of the
 * attachments bucket.
 */
function releaseHandoffDeps(): ReleaseHandoffDeps {
  return {
    watchedRefs: async (channelArn) => (await readChannelContext(channelArn, { consistent: true }))?.watchedRefs ?? [],
    release: (input) => releaseApprovalThroughService(input),
  };
}


/**
 * THE TEXT A RECEIVED RELEASE CARRIES, read on the receiving side (DESIGN-PROCESSES section 13): the one item whose key this router
 * composes from its own classification, the sending classification the attached rule's source names, the conversation the hand-off
 * reached and the id the hand-off carried. The stack grants the read on this classification's own release keys alone.
 */
export async function releasedTextFor(ctx: EventRunContext, field: string): Promise<{ text: string; address: ReleaseAddress } | { refused: string }> {
  if (!INVITATIONS_TABLE) return { refused: 'no token store is named' };
  return releasedText({ to: STATIC_CLASSIFICATION, values: ctx.values, field, watch: ctx.ruleEvent?.watch }, {
    read: (pk) => readRelease(releaseDocOf(), INVITATIONS_TABLE, pk),
    nowSeconds: () => Math.floor(Date.now() / 1000),
  });
}


/**
 * THE `process` WATCH (DESIGN-PROCESSES sections 3 and 12; WT124 unchanged): the key `<process>.<process id>` on this
 * conversation's row and its watch item at this classification, the first live conversation keeping it. Never fails the run: a
 * watch not written leaves an answered hand-off with no conversation, which analytics shows as sent and not received.
 */
export async function watchProcess(channelArn: string, proc: RunProcess): Promise<void> {
  const id = processWatchId(proc.name, proc.id);
  const ref = refKey(PROCESS_WATCH_KIND, id);
  try {
    const row = await readChannelContext(channelArn, { consistent: true });
    if (!row?.watchedRefs?.includes(ref)) await putChannelContext(channelArn, { watchedRefs: [...(row?.watchedRefs ?? []), ref] });
    await claimRefWatch(refWatchKey(STATIC_CLASSIFICATION, PROCESS_WATCH_KIND, id), { room: channelArn, classification: STATIC_CLASSIFICATION }, async () => false);
  } catch (err) {
    console.warn('[Router][process] the conversation could not watch its process', { err: (err as Error)?.name });
  }
}


/**
 * A RUN MESSAGE'S PROCESS, ON ITS OUT-OF-BAND ANALYTICS RECORD (SPEC-PROCESSES P8, DESIGN-PROCESSES section 6), keyed by the id the
 * send returned: never on the Amazon Chime SDK Metadata, which stays as it is. Best-effort, and never holds up the run (D5).
 */
export async function recordRunMessageProcess(sent: { MessageId?: string } | undefined, channelArn: string, proc: RunProcess | undefined): Promise<void> {
  if (!proc || !sent?.MessageId) return;
  await writeMessageAnalytics({ messageId: sent.MessageId, channelArn, analytics: { processRun: processFactFields(proc) } });
}


/**
 * THE EDITION OF THE WORKFLOW A RUN RUNS (WT60): the content hash of the workflow, by name, on the run's version, an
 * intent's in `intentWorkflows` and an event's in `eventWorkflows` or the platform's. Undefined where it names none.
 */
function runWorkflowHash(version: WorkflowRunner['version'], event: WorkflowEvent, name: string): string | undefined {
  const wf = event === INTENT_TRIGGER ? version?.intentWorkflows?.[name] : workflowFor(version?.eventWorkflows, name);
  return wf ? contentHash12(wf) : undefined;
}




/**
 * WHO HOLDS EACH PARTICIPANT ROLE THE WORKFLOW NAMES (DESIGN-CONVERSATION-TYPES section 6.1), read only when it names one
 * in an audience, a mention or a condition. The holdings are the channel-context row's, never channel Metadata, and
 * a holder counts only while a member: at `assistant-joined` a person in the participant shape's `humans` (live
 * membership has not converged), at every other event the live roster, read as the room's assistant. A role the
 * conversation's type does not declare resolves to nobody, and is logged by name.
 */
export async function participantRolesForRun(
  name: string, wf: EventWorkflow, ctx: EventRunContext,
  who: { botArn: string; variables?: Readonly<Record<string, VersionVariable>> },
  held: RouterGateHeld,
): Promise<{ roles?: Record<string, string[]>; deciding?: Record<string, string[]>; saidInRoom?: (role: string) => boolean; members?: RouterGateHeld['members']; conversationType?: string }> {
  const refs = participantRoleReferences(wf, who.variables);
  if (!refs.roles.size && !refs.readsParticipantRole && !refs.fromRole) return {};
  const row = await getChannelContext(ctx.channelArn, { consistent: ctx.event === 'assistant-joined' || ctx.event === 'conversation-opened' }).catch(() => null);
  const conversationType = held.conversationType ?? row?.conversationType;
  let members = held.members;
  let memberArns: string[];
  if (ctx.event === 'assistant-joined') {
    const app = appInstanceArnOf(ctx.channelArn) || '';
    memberArns = (held.participants?.humans ?? []).map((id) => userArnFor(app, id));
  } else {
    if (!members) {
      const size = await resolveChannelSize(chimeClient, ctx.channelArn, who.botArn).catch(() => null);
      if (size && !size.refused && !size.unknown) members = (size.members ?? []).map((m) => ({ arn: m.arn, name: m.name, isBot: m.isBot }));
    }
    memberArns = (members ?? []).filter((m) => !m.isBot).map((m) => m.arn);
  }
  const stored = holdersByRole(row?.participantRoles, conversationType, memberArns);
  // A CREATING APPLICATION'S ASSERTION (the `host` source), read over the row's `memberIdentities` for the members only, and
  // kept out of what a condition reads: it addresses and is mentioned, and never decides.
  const host = hostSourcedRoles(conversationType).length
    ? await hostRoleHoldings(row?.memberIdentities, conversationType, memberArns, hostPerson).catch(() => ({}))
    : {};
  const roles = Object.keys(host).length ? withHostHoldings(stored, host, conversationType) : stored;
  const undeclared = [...refs.roles].filter((r) => !participantRoleOf(conversationType, r));
  if (undeclared.length) {
    console.warn('[Router][event-workflow] the workflow names participant roles this conversation\'s type does not declare; they address nobody', {
      workflow: name, roles: undeclared, conversationType, channelArn: ctx.channelArn,
    });
  }
  const outside = profiles.outsideClassificationValues();
  const shared = profiles.sharedClassificationValues();
  // THE CONVERSATION'S OWN AUDIENCE, from the classification it is held at (every run's conversation is this router's
  // classification), so a room people from outside the deployment read hears no role that is not visibleToGuests, whatever
  // its type declares. An audience that cannot be read is treated as an outside one.
  let conversationAudience: 'members' | 'outside' | 'shared' = 'outside';
  try { conversationAudience = profiles.audienceOf(STATIC_CLASSIFICATION); } catch { conversationAudience = 'outside'; }
  return {
    roles,
    ...(roles !== stored ? { deciding: stored } : {}),
    saidInRoom: (role: string) => roleSaidInRoom(conversationType, role, { outside, shared, conversationAudience }),
    ...(members ? { members } : {}),
    ...(conversationType ? { conversationType } : {}),
  };
}


/** The role a creating application asserted for one member (`memberIdentities[].role`), or undefined. */
async function hostRoleOf(channelArn: string, personArn: string): Promise<string | undefined> {
  const row = await getChannelContext(channelArn).catch(() => null);
  const id = personIdFromArn(personArn);
  for (const e of (row?.memberIdentities ?? []).slice(0, 200)) {
    if (!e?.role || typeof e.sub !== 'string') continue;
    const pid = e.iss ? personIdFromArn((await hostPerson(e.iss, e.sub).catch(() => null)) ?? undefined) : e.sub;
    if (pid && pid === id) return e.role;
  }
  return undefined;
}


/** A member a creating application named by its issuer's subject, as a person (through Identities, as at sign-in). */
async function hostPerson(iss: string, sub: string): Promise<string | null> {
  const issuer = issuerIdOf(iss);
  return issuer ? resolvePerson(issuer, sub) : null;
}


/**
 * THE VALUES AN EVENT ITSELF CARRIES, by source, as the router verified them: the person it names and, at
 * `invitation-sent`, the invitation's people and reason from its record. A send's fields and a run's conditions read
 * them through the resolver, which says each only where its trust and its readers allow.
 */
export function eventSourceValues(ctx: EventRunContext, invitationReason?: string, invitationRole?: string): Record<string, VariableValue> {
  const invitation = isInvitationEvent(ctx.event);
  return {
    ...(invitation ? { 'invitation:role': invitationRole ?? '' } : {}),
    ...(ctx.eventPerson ? { 'event:person': [ctx.eventPerson] } : {}),
    ...(invitation && ctx.eventPerson ? { 'invitation:invitee': [ctx.eventPerson] } : {}),
    ...(invitation && ctx.inviter ? { 'invitation:inviter': [ctx.inviter] } : {}),
    ...(invitation && invitationReason ? { 'invitation:reason': invitationReason } : {}),
    // WHAT OPENED THE ROOM, as its creator named it to `conversation-opened`.
    ...(ctx.event === 'conversation-opened' && ctx.values?.openedBy ? { 'event:openedBy': ctx.values.openedBy } : {}),
    // THE CUSTOMER IMPACT THE OPENING RUN'S TRIAGE RECORDED (O27), as the creator named it.
    ...(ctx.event === 'conversation-opened' && isCustomerImpact(ctx.values?.customerImpact) ? { 'event:customerImpact': ctx.values.customerImpact } : {}),
    // THE ALARM AND THE STATE IT ENTERED, as the router read them back from CloudWatch (the incident watch).
    ...(ctx.alarm ? { 'event:alarmName': ctx.alarm.name, 'event:alarmState': ctx.alarm.state } : {}),
    // WHETHER THE PERSON A CONFIRMED CONNECTOR FACT PAGED HAS NO LINKED ACCOUNT, only on a run a fact started (`handleRuleEvent`).
    ...(ctx.event === 'event-received' && ctx.ruleEvent?.fact && (PERSON_UNLINKED_STATES as readonly string[]).includes(ctx.values?.[PERSON_UNLINKED_VALUE] ?? '') ? { [`event:${PERSON_UNLINKED_VALUE}`]: ctx.values![PERSON_UNLINKED_VALUE] } : {}),
    // A WATCHED EVENT'S TYPE, which the router checked equal to its rule's (`handleWatchEvent`).
    ...(ctx.event === 'event-received' && typeof ctx.values?.detailType === 'string' ? { 'event:detailType': ctx.values.detailType } : {}),
    // THE MEETING'S LINK, OR HOW LONG IT RAN, as the router built them from the meeting's own record.
    ...(() => {
      const m = isMeetingEvent(ctx.event) ? MEETING_EVENT_VALUES[ctx.event] : undefined;
      return m && ctx.values?.[m.value] ? { [m.field]: ctx.values[m.value] } : {};
    })(),
  };
}


/**
 * WHAT A RUN'S CONDITIONS READ AT THIS ROUTER (ADR-060 decisions 4 and 6): the values the router holds (the
 * classification, the conversation's type, the person the event names) and, only when a condition names it, a value
 * the router reads under the grants it already holds: the subject's onboarded flag (the user-profile read the intake
 * gate makes) and the subject's clearance as the set its holder token grants (`clearanceSet`). Both describe the
 * subject, so they are read only where the participant shape names one subject (`welcomeCallSite`). The router reads
 * no context-source catalog, so a `ctx:` condition is unresolved here and does not hold.
 */
export async function routerGate(
  wf: EventWorkflow,
  ctx: EventRunContext,
  variables: Readonly<Record<string, VersionVariable>> | undefined,
  held: RouterGateHeld,
): Promise<EventGate> {
  const named = conditionSources(wf, variables);
  let conversationType = held.conversationType;
  if (!conversationType && named.has('conversation:type')) {
    conversationType = (await getChannelContext(ctx.channelArn).catch(() => null))?.conversationType;
  }
  const resolver = routerVariables(variables, { conversationType });
  const values: Record<string, VariableValue | undefined> = {
    ...resolver.values,
    ...eventSourceValues(ctx, held.invitationReason, held.invitationRole),
    ...participantRoleValues(ctx, held.invitationRole),
    // WHAT THE EVENT CARRIED THAT MAY DECIDE (WT136): each value the workflow declares it receives, of a deciding type, re-checked.
    ...receivedGateValues(wf.receives, ctx.values),
    // AND WHAT ITS FUNCTIONS ANSWERED BEFORE A WAIT (WT138), read again from the run's values when it goes on.
    ...receivedGateValues(workflowAnswers(wf), ctx.values, ACTION_VALUE_PREFIX),
  };
  // THE ONE PERSON WHOSE FACTS A CONDITION READS: the participant shape's subject at `assistant-joined`, and the person
  // the event names at `person-joined` (verified a member) and `invitation-sent` (the invitee its record names), each
  // read under the grants the join already uses. Validation lets such a condition select only a step addressed to that
  // person (`eventWorkflowErrors`).
  const eventSettlesPerson = (ctx.event === 'person-joined' || isInvitationEvent(ctx.event)) && !!ctx.eventPerson;
  const callSite = ctx.event === 'assistant-joined'
    ? welcomeCallSite(held.participants)
    : { identitySettled: false, conversationSettled: true, subjectSettled: eventSettlesPerson };
  const personArn = ctx.event === 'assistant-joined' ? (callSite.subjectSettled ? ctx.subject : undefined) : (eventSettlesPerson ? ctx.eventPerson : undefined);
  const personId = ctx.event === 'assistant-joined' ? (callSite.subjectSettled ? held.participants?.subject : undefined) : personIdFromArn(personArn) ?? undefined;
  if (personId && named.has('person:onboarded')) {
    const status = await onboardingStatus(personId).catch(() => null);
    if (status) values['person:onboarded'] = status.onboarded;
  }
  if (personArn && named.has('person:clearance')) {
    const resolved = await resolveUserClearance(personArn).catch(() => undefined);
    values['person:clearance'] = clearanceSet(resolved?.clearance, (t) => profiles.reachOf({ token: t, adminPlane: false, held: resolved?.held }));
  }
  const lookup = withReceivedValues(withReceivedValues(resolver.lookup, wf.receives, ctx.event), workflowAnswers(wf), ctx.event, ACTION_VALUE_PREFIX);
  return { lookup, ...(variables ? { variables } : {}), values, callSite };
}


/**
 * THE PARTICIPANT-ROLE VALUES A RUN'S CONDITIONS READ: `participantRole:<name>`, each role's holders who are members,
 * and `participant:role`, the roles the person the event names holds. At `invitation-sent` the invitee is not reading
 * the room yet, so their roles are the one the invitation records; at `assistant-joined` the person is the participant
 * shape's subject. Without holdings read, none is held, and a condition on one does not hold.
 */
function participantRoleValues(ctx: EventRunContext, invitationRole?: string): Record<string, VariableValue> {
  if (isInvitationEvent(ctx.event)) return { 'participant:role': invitationRole ? [invitationRole] : [] };
  // A HOST'S ASSERTION NEVER DECIDES (ADR-060 decision 2): a condition reads the holdings less the `host` source's.
  const held = ctx.decidingRoles ?? ctx.roles;
  if (!held) return {};
  const person = ctx.event === 'assistant-joined' ? ctx.subject : ctx.eventPerson;
  return {
    ...Object.fromEntries(Object.entries(held).map(([role, arns]) => [`participantRole:${role}`, [...arns]])),
    ...(person ? { 'participant:role': rolesOfPerson(held, person) } : {}),
  };
}


/** The most holders of one role an agent step's dispatch carries. */
const MAX_DISPATCHED_HOLDERS = 50;


/**
 * THE HOLDINGS AN AGENT STEP NEEDS (ADR-061 decision 8): the roles its audience, its fallback's audience and mentions
 * name, and every role that confers a brief or a template, so the processor's turn addresses and names exactly whom the
 * router would. Ids only, at most `MAX_DISPATCHED_HOLDERS` per role.
 */
export function stepRoles(def: AgentStep, ctx: EventRunContext): Record<string, string[]> {
  const named = new Set<string>();
  for (const to of [def.to, def.fallback.send.to]) { const r = audienceRole(to); if (r) named.add(r); }
  for (const source of Object.values(def.fallback.send.mention ?? {})) { const r = mentionedRole(source); if (r) named.add(r); }
  for (const [role, decl] of Object.entries(participantRolesOf(ctx.conversationType))) if (decl.confers?.brief || decl.confers?.template) named.add(role);
  return Object.fromEntries([...named].filter((r) => ctx.roles?.[r]).map((r) => [r, ctx.roles![r].slice(0, MAX_DISPATCHED_HOLDERS)]));
}


/** What a run of this router needs: its claims, mentions, sends and the hand-off to the processor. */
/**
 * A RUN'S RUNBOOK SECTION FOLLOWS ITS STEPS (DESIGN-CONVERSATION-DASHBOARDS section 8.1). A claim of a labelled step (reached,
 * gone on from, moved on from) or of the run's end marks the runbook moved; `flush`, awaited once the engine returns, reads
 * where the run stands from its own record and opens one quiet `dashboard_runbook` task for the conversation's dashboard
 * holder (`dashboardHolder`), carrying the progress. Its declared action draws the conversation's dashboards again, with no
 * model call and no chat line. The task is the platform's (`DASHBOARD_RUNBOOK_RUN`), so its settlement continues no run and
 * the run's end leaves it alone; its id is the progress itself, so a state already drawn opens nothing. A run with no
 * labelled step, or a room with no holder, opens nothing. Never throws: the runbook is a view of the run, and the run never
 * waits on it.
 */
/** The step a run's claim is for: its prefix (`after#`, `moved#`) and any suffix after the step (`#<releasedBy>`, `#<part>`) dropped. */
export function runbookStepOfClaim(claim: string): string {
  return claim.replace(/^(after|moved)#/, '').split('#')[0];
}


export function withRunbook(deps: EventRunDeps, wf: EventWorkflow, name: string, ctx: EventRunContext, who: WorkflowRunner, runKey: string): EventRunDeps & { flushRunbook: () => Promise<void> } {
  const labeled = labeledSteps(wf);
  if (!labeled.length) return { ...deps, flushRunbook: async () => undefined };
  const marks = new Set(labeled);
  let moved = false;
  // THE CLAIMS THAT MOVED THE RUN SINCE ITS LAST REFRESH, each won once, which name the refresh they draw.
  let moves: string[] = [];
  // THE STEP A CLAIM IS FOR: a continuation (`after#<step>`), a move (`moved#<step>`), and either one's suffix (an alongside
  // release, `after#<step>#<releasedBy>`, or a join's part), so every way a labeled step moves redraws the runbook.
  const baseOf = (claim: string) => runbookStepOfClaim(claim);
  return {
    ...deps,
    claimStep: async (step, outcome) => {
      const won = await deps.claimStep(step, outcome);
      if (won && (step === RUN_END_CLAIM || marks.has(baseOf(step)))) { moved = true; moves.push(`${step}=${outcome}`); }
      return won;
    },
    flushRunbook: async () => {
      if (!moved) return;
      moved = false;
      const drawnBy = moves;
      moves = [];
      try {
        const holder = await dashboardHolder(ctx.channelArn, who, runKey);
        if (!holder) return;
        const claims = await readEventSteps({ runKey, channelArn: ctx.channelArn, steps: runbookClaimNames(labeled) });
        if (!claims) return;
        const tasks: Record<string, Task> = {};
        const holders: Record<string, string> = {};
        await Promise.all(labeled.filter((st) => wf.states[st]?.task && claims[st] !== undefined).map(async (st) => {
          // A STEP THAT TOOK A REOPENED TASK reads that task, which keeps the id the run that opened it gave it.
          const id = wf.states[st]?.task?.takes === 'reopened' && ctx.reopened?.taskId ? ctx.reopened.taskId : eventTaskId(runKey, st);
          const task = await getTask(id, ctx.channelArn, { consistent: true }).catch(() => null);
          if (!task) return;
          tasks[st] = task;
          if (task.assigneeType === 'user' && task.assigneeId) {
            const n = await resolveUserName(userArnFor(appInstanceArnOf(ctx.channelArn) ?? '', task.assigneeId)).catch(() => 'there');
            if (n && n !== 'there') holders[st] = n;
          }
        }));
        // WHO HOLDS THE CONVERSATION'S ROLES NOW, from its own record (the run's `roles`), named as members are named.
        const people: Array<{ role: string; name: string }> = [];
        for (const [role, arns] of Object.entries(ctx.roles ?? {})) {
          const arn = arns.find((a) => isPersonArn(a));
          if (!arn || people.length >= MAX_PINNED_PEOPLE) continue;
          const n = await resolveUserName(arn).catch(() => 'there');
          if (n && n !== 'there') people.push({ role, name: n.slice(0, MAX_PINNED_TEXT) });
        }
        // WHO MAY DECIDE THE PINNED STEP (`decidedBy`), by person id from the run's own role record, and the choices its task
        // offers now: the band shows them to those people, and the task service holds every press to the same roles again.
        const decide = decisionOf(wf, tasks, ctx.roles, (t) => machinesForTask(t));
        const runbook = { ...runbookOf({ workflow: name, wf, claims, tasks, holders, machinesOf: (t) => machinesForTask(t), now: Date.now() }), ...(people.length ? { people } : {}), ...(decide ? { decide } : {}) };
        await openRunbookRefresh(ctx.channelArn, runKey, ctx.event, holder, runbook, drawnBy);
      } catch (err) {
        console.warn('[Router][event-workflow] the runbook could not be refreshed; the run is unaffected', { workflow: name, errName: (err as Error)?.name });
      }
    },
  };
}


/**
 * WHERE A RUNBOOK IS DRAWN (section 8.1): the run's own assistant where it consents, else the room's one live assistant of a
 * role the dashboard tool names that consents. An assistant consents when its role is one the tool is offered to, its served
 * version's tool allowlist offers the tool, and it advertises the `dashboard_runbook` intent; all three are read with no
 * model call. Where the only obstacle is an unadvertised intent, nothing is opened and that is said once per run.
 */
const runbookUnadvertised = new Set<string>();

async function dashboardHolder(channelArn: string, who: WorkflowRunner, runKey: string): Promise<{ botArn: string; assistant: string } | undefined> {
  let unadvertised = false;
  const consents = async (botArn: string, assistant: string, version?: WorkflowRunner['version']): Promise<boolean> => {
    const role = roleByBotArn.get(botArn) || (botArn === who.botArn ? ASSISTANT_ROLE : '');
    if (!assistant || runbookConsent({ role, versionTools: undefined, advertised: [DASHBOARD_RUNBOOK_INTENT] }) === 'no-tool') return false;
    const served = version ?? (await servedWelcomeVersion(assistant, channelArn).catch(() => undefined))?.version;
    if (!served) return false;
    const ad = await readAdvertisement(assistant).catch(() => null);
    const consent = runbookConsent({ role, versionTools: served.tools, advertised: (ad?.intents ?? []).map((i) => i.key) });
    if (consent === 'unadvertised') unadvertised = true;
    return consent === 'consents';
  };
  try {
    await loadAssistantIndex();
    if (await consents(who.botArn, who.assistant, who.version)) return { botArn: who.botArn, assistant: who.assistant };
    for (const role of toolRolesOf(DASHBOARD_TOOL) ?? []) {
      const held = await roleHolder(role, channelArn, who.botArn);
      if (!held || held === 'ambiguous' || held.botArn === who.botArn || !held.assistant) continue;
      if (await consents(held.botArn, held.assistant)) return { botArn: held.botArn, assistant: held.assistant };
    }
  } catch (err) {
    console.warn('[Router][event-workflow] the dashboard holder could not be read; the runbook is not drawn', { errName: (err as Error)?.name });
    return undefined;
  }
  if (unadvertised && !runbookUnadvertised.has(runKey)) {
    if (runbookUnadvertised.size > 500) runbookUnadvertised.clear();
    runbookUnadvertised.add(runKey);
    console.log('[Router][event-workflow] the assistant that would draw this run\'s runbook advertises no dashboard_runbook intent; the runbook is not drawn', { runKey });
  }
  return undefined;
}


/** One quiet `dashboard_runbook` task for the holder, carrying the progress (section 8.1). Best-effort. */
async function openRunbookRefresh(channelArn: string, runKey: string, event: string, holder: { botArn: string }, runbook: RunbookProgress, moves: readonly string[] = []): Promise<void> {
  const holderId = principalIdFromArn(holder.botArn);
  const opened = await openWorkflowTask({
    channelArn, taskId: runbookRefreshTaskId(runKey, runbook, moves), machine: DASHBOARD_RUNBOOK_MACHINE,
    keepForSeconds: 3600,
    worker: { id: holderId, type: 'assistant' }, assistantId: holderId,
    workflowRun: { runKey: runbookRefreshRunKey(runKey), workflow: DASHBOARD_RUNBOOK_RUN, step: 'refresh', event, botArn: holder.botArn, values: {} },
    details: { runbook: JSON.stringify(runbook) },
  });
  if (!opened) console.warn('[Router][event-workflow] the runbook refresh could not be opened; the run is unaffected', { runKey });
}


/**
 * THE MEETING A WORKFLOW'S START BEGAN IN THIS ROOM, read from the records after a start that was not answered: the room's
 * meeting conversation, and its running meeting where this assistant's workflow started it within the start's own time.
 * Null where none is recorded, or the records cannot be read.
 */
export async function meetingThisStepStarted(room: string, botId: string): Promise<{
  meetingId: string; meetingConversationArn: string; meeting: { createdAt: string; ringSeconds?: number };
} | null> {
  if (!botId) return null;
  const roomRow = await getChannelContext(room, { consistent: true }).catch(() => null);
  const meetingConversationArn = roomRow?.meetingConversation?.channelArn || room;
  const row = meetingConversationArn === room ? roomRow : await getChannelContext(meetingConversationArn, { consistent: true }).catch(() => null);
  const a = row?.activeMeeting;
  const fresh = a && Date.now() - Date.parse(a.createdAt) < 2 * MEETING_RUN_TIMEOUT_SECONDS * 1000;
  if (!a || !fresh || a.startedVia !== 'workflow' || a.createdBy !== botId) return null;
  return { meetingId: a.meetingId, meetingConversationArn, meeting: { createdAt: a.createdAt, ...(a.ringSeconds !== undefined ? { ringSeconds: a.ringSeconds } : {}) } };
}


/**
 * THE INTAKE AS A STEP (ADR-061 decision 2, `start_intake`): the onboarding intake this assistant declares, offered to one
 * person with no model call. Read as the join reads it (`intakeForAssistant`, every field the deployment already asserts
 * dropped, then the person's stored profile, `onboardingStatus`); a person already onboarded, or with nothing left to
 * ask, is offered nothing. The intake is recorded on the channel-context row as theirs before its first question is
 * asked, and only where no other person's is in progress (`startOnboardingIntake`), because only the recorded subject's
 * messages answer it. The question is targeted at them alone; their answers are read on their next turns, as an intake
 * the join started is.
 */
export async function offerIntakeStep(args: {
  channelArn: string; botArn: string; assistant: string; personArn: string; workflow: string; step: string;
  event: WorkflowEvent; runKey: string; transitions: EventTransition[]; process?: RunProcess;
}): Promise<'started' | 'skipped' | 'failed'> {
  try {
    const personId = personIdFromArn(args.personArn);
    if (!personId) return 'skipped';
    const loaded = await intakeForAssistant(args.assistant, STATIC_CLASSIFICATION);
    const facts: KnownFacts = {
      hasPersona: loaded?.fields.some((f) => f.assertedBy?.includes('persona'))
        ? await resolveActiveProfile(args.assistant, { ssm: ssmClient, ssmRoot: SSM_ROOT }).then((a) => Boolean(a?.persona?.trim())).catch(() => false)
        : false,
      classification: STATIC_CLASSIFICATION,
    };
    const config = intakeAfterChecking(loaded, facts);
    if (!isOnboardingEnabled(config)) return 'skipped';
    const gate = await onboardingStatus(personId).catch(() => null);
    if (!gate || gate.onboarded) return 'skipped';
    const toAsk = intakeAfterChecking(config, { ...facts, profileFacts: gate.facts, profilePreferences: gate.preferences });
    if (!toAsk) return 'skipped';
    const started = startIntake({ ...toAsk, words: await wordsOf(args.assistant, { channelArn: args.channelArn }) }, '');
    const recorded = await startOnboardingIntake(args.channelArn, { ...started.state, subject: personId });
    if (recorded === 'busy') {
      console.log('[Router][event-workflow] another person\'s intake is in progress here; this one is offered in their next conversation', { step: args.step });
      return 'skipped';
    }
    if (recorded !== 'started') return 'failed';
    const content = started.reply.trim();
    if (!content) return 'failed';
    const sent = await speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendInParts(chimeClient, {
      ChannelArn: args.channelArn,
      text: content,
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: args.botArn,
      // A RUN CARD IS HELD WITHIN THE SERVICE'S METADATA CAP (`withinMetadataCap`): its oldest moves give way.
      Metadata: JSON.stringify(withinMetadataCap({
        ...JSON.parse(botMessageMetadata({ agentType: args.assistant, classification: STATIC_CLASSIFICATION, turnKind: 'notification' }, { targetedSender: args.personArn })),
        eventStep: { workflow: args.workflow, step: args.step, event: args.event, outcome: 'posted' },
        eventRun: { runKey: args.runKey, transitions: args.transitions },
      }, CHIME_METADATA_MAX)),
      Target: [{ MemberArn: args.personArn }],
    }));
    await recordRunMessageProcess(sent, args.channelArn, args.process);
    return 'started';
  } catch (err) {
    console.warn('[Router][event-workflow] the intake could not be offered', { step: args.step, errName: (err as Error)?.name });
    return 'failed';
  }
}


/**
 * THE WELCOME'S OPENING, SAID BY A RUN (W1): the opening `WelcomeIntent` composed for this room, posted to the room as the
 * assistant, with no model call, where its welcome greets and then continues. Declared a welcome (`turnKind`), so the
 * ledger counts it as the room's opening rather than as an answer, and carrying the run's step and transitions as every
 * message a run posts does.
 */
export async function postWelcomeOpening(args: {
  channelArn: string; botArn: string; assistant: string; content: string; workflow: string; step: string;
  event: WorkflowEvent; runKey: string; transitions: EventTransition[]; process?: RunProcess;
}): Promise<boolean> {
  try {
    const content = args.content.trim();
    if (!content) return false;
    const sent = await speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendInParts(chimeClient, {
      ChannelArn: args.channelArn,
      text: content,
      Type: ChannelMessageType.STANDARD,
      Persistence: ChannelMessagePersistenceType.PERSISTENT,
      ChimeBearer: args.botArn,
      // A RUN CARD IS HELD WITHIN THE SERVICE'S METADATA CAP (`withinMetadataCap`): its oldest moves give way.
      Metadata: JSON.stringify(withinMetadataCap(JSON.parse(botMessageMetadata({ agentType: args.assistant, classification: STATIC_CLASSIFICATION }, {
        turnKind: 'welcome',
        eventStep: { workflow: args.workflow, step: args.step, event: args.event, outcome: 'posted' },
        eventRun: { runKey: args.runKey, transitions: args.transitions },
      })), CHIME_METADATA_MAX)),
    }));
    await recordRunMessageProcess(sent, args.channelArn, args.process);
    return true;
  } catch (err) {
    console.warn('[Router][event-workflow] the opening of the welcome could not be posted', { step: args.step, errName: (err as Error)?.name });
    return false;
  }
}


/**
 * WHAT A TASK STEP'S DEADLINE MEANS FOR THE TASK IT OPENS (WT21), read once for every task step, the request's own included.
 * Its kind decides what the time does: a timeout ends the task (`deadlineAt`), a due time is shown on it (`dueBy`), and
 * a reminder repeats (`remind`). At a recorded time, the time is one an earlier task of the run recorded, at least the
 * shortest deadline from now; a time the run does not hold is `unreadable`, and the step fails. The row outlives a timeout by
 * a day, so its firing and the settlement find it, and a due time or a reminder keeps it 45 days (WT26). A step with no
 * deadline sets no lifetime: its row keeps the task's default.
 */
export function taskStepDeadline(def: Pick<TaskStep, 'deadline'>, values: Record<string, string>, nowSeconds = Math.floor(Date.now() / 1000)):
  | 'unreadable'
  | { kind: 'timeout' | 'due' | 'remind'; dueAt?: number; deadlineAt?: number; dueBy?: string; remind?: { everyMinutes: number; times: number }; ttlSeconds?: number } {
  const kind = def.deadline?.kind ?? 'timeout';
  if (!def.deadline) return { kind };
  const recordedAt = def.deadline.at !== undefined ? Date.parse(values[def.deadline.at] ?? '') : undefined;
  if (recordedAt !== undefined && !Number.isFinite(recordedAt)) return 'unreadable';
  // A RECORDED TIME FALLS WITHIN THE STEP'S BOUNDS: no sooner than the shortest deadline, no later than the longest, so the
  // row, its run's claims and its schedule all outlive it (WT26).
  const dueAt = recordedAt !== undefined
    ? Math.min(Math.max(Math.floor(recordedAt / 1000), nowSeconds + MIN_TASK_DEADLINE_MINUTES * 60), nowSeconds + MAX_TASK_DEADLINE_MINUTES * 60)
    : nowSeconds + (def.deadline.afterMinutes ?? 0) * 60;
  return {
    kind, dueAt,
    ...(kind === 'timeout' ? { deadlineAt: dueAt, ttlSeconds: Math.max(60, dueAt - nowSeconds) + 24 * 3600 } : { ttlSeconds: 45 * 24 * 3600 }),
    ...(kind === 'due' ? { dueBy: new Date(dueAt * 1000).toISOString() } : {}),
    ...(kind === 'remind' && def.deadline.afterMinutes ? { remind: { everyMinutes: def.deadline.afterMinutes, times: def.deadline.times ?? DEFAULT_TASK_REMINDERS } } : {}),
  };
}


/**
 * HOW LONG A TASK A REOPEN'S RUN TAKES IS KEPT, in seconds from now: a week past a timeout deadline (`deadlineAt`, epoch
 * seconds, as `taskStepDeadline` names it), never less than a minute before it; the 45 days an opened task is kept for any
 * other kind; nothing to change for a timeout step with no deadline.
 */
export function reopenedTaskKeepSeconds(kind: 'timeout' | 'due' | 'remind', deadlineAt: number | undefined, nowSeconds = Math.floor(Date.now() / 1000)): number | undefined {
  if (kind !== 'timeout') return 45 * 24 * 3600;
  if (deadlineAt === undefined) return undefined;
  return Math.max(60, deadlineAt - nowSeconds) + 7 * 24 * 3600;
}

/**
 * THE RUN'S EDITION, computed once wherever the run records itself (WT60, WT118): the version it started on, its
 * workflow's hash, and what started it, which each declared intent's population is broken down by.
 */
export function runEdition(who: WorkflowRunner, ctx: EventRunContext, name: string): { origin?: RunOrigin; workflowHash?: string; trigger: RunTrigger } {
  const origin = runOriginOf(who.version);
  const hash = runWorkflowHash(who.version, ctx.event, name);
  const trigger: RunTrigger = ctx.event === INTENT_TRIGGER ? (ctx.trigger ?? 'person') : 'event';
  return { ...(origin ? { origin } : {}), ...(hash ? { workflowHash: hash } : {}), trigger };
}


/** The edition's fields a run reference carries. */
export const runRefEdition = (e: ReturnType<typeof runEdition>) => ({ ...(e.origin ? { origin: e.origin } : {}), ...(e.workflowHash ? { workflowHash: e.workflowHash } : {}), trigger: e.trigger });


/**
 * A CALL TRIED AGAIN ONLY ON A FAULT: `undefined` is a fault (the answer was lost) and is tried again, with backoff, up to
 * `attempts` times; anything else, `null` (a refusal) included, is the answer.
 */
export async function retryOnFault<T>(call: () => Promise<T | undefined>, attempts = 3): Promise<T | undefined> {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise<void>((r) => setTimeout(r, 200 * attempt));
    const out = await call();
    if (out !== undefined) return out;
  }
  return undefined;
}


/** What started a run another assistant's run asked for (WT118): a run trigger, not a turn's trigger kind. */
export const ASKED_BY_ASSISTANT: RunTrigger = 'assistant';


/** The id an asked run is keyed by (WT118): the asking run and its step, so one step asks once. */
export const askedRunCorrelation = (askedBy: Pick<WorkflowRunRef, 'runKey' | 'step'>): string => `${askedBy.runKey}#${askedBy.step}`;


/**
 * THE RUN THAT ASKS, as the owning assistant's task records it (WT118): its ids, the values its own sends render, and when it
 * goes on. Nothing here shapes the owner's work: no deadline, no reminder, no form.
 */
export function askingRunOf(args: { name: string; step: string; def: TaskStep; ctx: EventRunContext; who: WorkflowRunner; runKey: string; edition: ReturnType<typeof runEdition> }): WorkflowRunRef {
  const { ctx, who } = args;
  return {
    runKey: args.runKey, workflow: args.name, step: args.step, event: ctx.event, botArn: who.botArn,
    ...runIdentity(ctx),
    values: ctx.values, ...runRefEdition(args.edition),
    ...(args.def.continue === 'opened' ? { continueOn: 'entered' as const } : {}),
  };
}


/**
 * WHAT THE ASKING ASSISTANT SAYS IT NEEDS (WT118): its own message template, rendered with the run's values in the
 * conversation's language, as a send to the room would be. Undefined where the step names no ask or it renders nothing.
 */
export async function renderAsk(args: {
  channelArn: string; assistant: string; template: string; values: Record<string, string>;
  variables?: Readonly<Record<string, VersionVariable>>; eventValues?: Readonly<Record<string, VariableValue>>;
}): Promise<string | undefined> {
  const held = routerVariables(args.variables);
  const resolver = { ...held, values: { ...held.values, ...(args.eventValues ?? {}) } };
  const template = await loadNamedTemplate({ classification: STATIC_CLASSIFICATION, assistant: args.assistant, name: args.template }, 'message', undefined,
    { lookup: resolver.lookup, audience: 'room', mentions: [], holds: routerHolds(resolver, args.channelArn, 'room') });
  if (!template) return undefined;
  const languages = template.variants ? await sendLanguages(args.channelArn, []) : {};
  // AN ASK LEAVES FOR ANOTHER ASSISTANT'S TASK, so it never carries a value a person typed (WT137).
  const { content } = await renderRunWritten({ written: chooseLanguage(template, { audience: 'room', ...languages }).written, resolver, audience: 'room', channelArn: args.channelArn, to: [], values: withoutFencedValues(args.values) });
  return content || undefined;
}


/**
 * A RUN'S WRITTEN TEMPLATE, RENDERED (ADR-060, ADR-062): its fields resolved under the readers' audience, with the role a
 * creating application asserted for the one person it is addressed to (`host:role`, member trust, inserted for that person
 * and never deciding), then the run's own values. Shared by a send and an ask, so both say a template the same way.
 */
export async function renderRunWritten(args: {
  written: Parameters<typeof renderMessageTemplate>[0]; resolver: ReturnType<typeof routerVariables>; audience: 'addressed' | 'room';
  channelArn: string; to: string[]; values: Record<string, string>;
}): Promise<{ rendered: ReturnType<typeof renderMessageTemplate>; content: string }> {
  const hostRole = args.to.length === 1 && Object.values(args.written.fields ?? {}).includes('host:role')
    ? await hostRoleOf(args.channelArn, args.to[0]) : undefined;
  const withHost = hostRole ? { ...args.resolver, values: { ...args.resolver.values, 'host:role': hostRole } } : args.resolver;
  const resolved = resolveTemplateFields(args.written.fields ?? {}, { ...withHost, site: { callSite: turnCallSite(undefined, args.channelArn), audience: args.audience, section: 'chat' } });
  const values = { ...resolved, ...args.values };
  const rendered = renderMessageTemplate(args.written, values, { refusedValue: 'empty' });
  // THE CHAT LINE NAMES THE RECORD AS A LINK TO IT: where the run holds the vendor's own link to the record that started it, the label
  // the chat section says is that link's words, so a reader opens the record from where it is named. Every other section (an email
  // subject, a page) says the label alone, from the first render.
  const linked = linkedRecordLabel({ ...values, ...(await recordedRecordLink(args.written, values, args.channelArn)) });
  const chat = linked ? renderMessageTemplate(args.written, { ...values, label: linked }, { refusedValue: 'empty' }) : rendered;
  return { rendered, content: chat.ok ? (chat.sections.chat ?? '').trim() : '' };
}

/**
 * THE CONVERSATION'S RECORDED LINK TO ITS RECORD, for a template that says `label` in a run that does not hold the link itself: only
 * the run that learned it holds it as a value, and the conversation's status message records it on the conversation's own row
 * (`statusMessage.values`, server-only). Read only where it is needed, and a read that fails links nothing.
 */
async function recordedRecordLink(written: Parameters<typeof renderMessageTemplate>[0], values: Readonly<Record<string, unknown>>, channelArn: string): Promise<Record<string, string>> {
  if (!('label' in (written.fields ?? {})) || typeof values.label !== 'string' || !values.label) return {};
  if (typeof values[RECORD_LINK_VALUE] === 'string' && RECORD_LINK.test(values[RECORD_LINK_VALUE] as string)) return {};
  try {
    const link = (await readStatusMessage(channelArn))?.values?.[RECORD_LINK_VALUE];
    return typeof link === 'string' && RECORD_LINK.test(link) ? { [RECORD_LINK_VALUE]: link } : {};
  } catch {
    return {};
  }
}

/**
 * THE RECORD'S LABEL AS A MARKDOWN LINK TO THE RECORD ('[PagerDuty #11](https://…/incidents/…)'), or undefined where the run holds no
 * record link of the safe shape (`RECORD_LINK`, as the receiver recorded it) or no label. The label is the platform's own (a record
 * number, an alarm's name in words), so it is stripped of what would close the link; a surface says it as its own link only where the
 * deployment declares the link's shape (`declaredLink`).
 */
export function linkedRecordLabel(values: Readonly<Record<string, unknown>>): string | undefined {
  const link = typeof values[RECORD_LINK_VALUE] === 'string' ? values[RECORD_LINK_VALUE] as string : '';
  const label = typeof values.label === 'string' ? values.label.replace(/[[\]()\n]/g, ' ').trim() : '';
  return label && RECORD_LINK.test(link) ? `[${label}](${link})` : undefined;
}


/**
 * A TASK STEP OPENS ITS TASK (ADR-063 decisions 1 and 2). The references resolve as the run's audiences do: `for` and a
 * person `by` to exactly one member, an assistant role to the room's one live assistant of this classification holding
 * it (`roleHolder`). Nobody to resolve is `no-worker`, and nothing is written. Another assistant's role is asked
 * (`askAnother`, WT118). The task service writes the task, and refuses an assistant outside this classification. Where
 * its first holder is a person, they are told privately in the run assistant's `workflow-task-assigned` template, with
 * the card when the state offers choices, and emailed as a `task` notice; an assistant holder is named ready by the
 * task service itself.
 */
/**
 * A WORKFLOW'S MOVE STEP (WT90): the subject the run's message changed leaves this room, through the move the platform's
 * answer makes (`moveSubject`), as the step's type, with the message's audience (WT92): the room's people now, or the
 * sender alone where their message was private. The person is told where, privately, since the link navigates whoever
 * receives it. It acts on a speak session of its own, as every step that posts does, because a run also reaches it from a
 * continuation that no turn holds a session for; that session's routing record is what the move's data-plane record names.
 * The move stands at once, so the run goes on carrying the child's link.
 */
export async function openMovedSubject(args: {
  name: string; step: string; def: OpenStep; ctx: EventRunContext; who: WorkflowRunner; runKey: string;
  transitions: EventTransition[]; edition: ReturnType<typeof runEdition>;
}): Promise<'no-person' | 'failed' | { opened: string }> {
  const { def, ctx, who } = args;
  const sender = ctx.eventPerson;
  const messageId = ctx.values.message;
  if (!sender || !messageId) return 'no-person';
  const kind: SubjectChange['kind'] = ctx.values.kind === 'redirect' && ctx.values.rival ? 'redirect' : 'confirm';
  try {
    return await speakingAs({ botArn: who.botArn, channelArn: ctx.channelArn, purpose: 'event' }, async (): Promise<'failed' | { opened: string }> => {
      let memberArns: string[] = [];
      if (kind === 'confirm') {
        const size = await resolveChannelSize(chimeClient, ctx.channelArn, who.botArn).catch(() => null);
        if (!size || size.refused || size.unknown) return 'failed';
        const privately = ctx.values.private === '1';
        // EVERY PERSON OR NONE ON THE ROOM'S MOVE: a roster cut at its page bound would leave people out of their own subject's
        // conversation. A private move carries only its sender, so a cut roster that holds them is enough.
        if (size.truncated && !privately) return 'failed';
        // THE PERSON IT MOVES IS STILL HERE: a run can reach its move long after the message, and creating a room adds them to it.
        if (!(size.members ?? []).some((m) => m.arn === sender)) return 'failed';
        if (!privately) memberArns = (size.members ?? []).filter((m) => !m.isBot && m.arn !== sender).map((m) => m.arn);
      }
      // THE REPLY THAT SAID MOVE, read from the run's own offer step: the moved exchange is the message, the offer and it.
      const answer = await offerAnswerOf(workflowFor(who.version?.eventWorkflows, args.name), args.runKey, args.transitions, ctx.channelArn);
      const moved = await moveSubject({
        kind, channelArn: ctx.channelArn, classification: STATIC_CLASSIFICATION, botArn: who.botArn, senderArn: sender,
        originatingMessageId: messageId, answeringMessageId: answer?.messageId ?? '',
        // NO OFFER IN THE RUN: the workflow moved it unasked, and the record says so (migration 101).
        ...(answer ? {} : { unasked: true }),
        ...(ctx.values.private === '1' ? { privateMessage: true } : {}),
        ...(ctx.values.driftEvent ? { driftEventId: ctx.values.driftEvent } : {}),
        ...(kind === 'redirect' ? { rivalConversationArn: ctx.values.rival } : {}),
        words: await wordsOf(who.assistant, { channelArn: ctx.channelArn }).catch(() => undefined),
        ...(def.type ? { typeKey: def.type } : {}),
        ...(memberArns.length ? { memberArns } : {}),
        // THE NEW CONVERSATION'S FIRST TOPIC IS WRITTEN ON A ROUTE THAT NAMES IT, since the turn data plane holds a route to its own room.
        inNewConversation: (child, work) => speakingAs({ botArn: who.botArn, channelArn: child, purpose: 'event' }, work),
      });
      if (!moved) return 'failed';
      // THE MOVE HAS HAPPENED: nothing after it may report it as failed. The person is told where, best-effort, and the run
      // goes on carrying the link whatever that does.
      const link = `?${conversationRef(moved.channelArn.split('/').pop() || moved.channelArn)}`;
      try {
        const sent = await sendInParts(chimeClient, {
          ChannelArn: ctx.channelArn,
          text: moved.reply,
          Type: ChannelMessageType.STANDARD,
          Persistence: ChannelMessagePersistenceType.PERSISTENT,
          ChimeBearer: who.botArn,
          // A RUN CARD IS HELD WITHIN THE SERVICE'S METADATA CAP (`withinMetadataCap`): its oldest moves give way.
          Metadata: JSON.stringify(withinMetadataCap({
            ...JSON.parse(botMessageMetadata({ agentType: who.assistant, classification: STATIC_CLASSIFICATION, turnKind: 'notification' }, { targetedSender: sender })),
            eventStep: { workflow: args.name, step: args.step, event: ctx.event, outcome: 'opened' },
            eventRun: { runKey: args.runKey, transitions: args.transitions, ...runRefEdition(args.edition) },
          }, CHIME_METADATA_MAX)),
          Target: [{ MemberArn: sender }],
        });
        await recordRunMessageProcess(sent, ctx.channelArn, ctx.process);
      } catch (err) {
        console.warn('[Router][event-workflow] the subject moved, and the person could not be told where; the move stands', { step: args.step, message: (err as Error)?.message });
      }
      return { opened: link };
    });
  } catch (err) {
    console.warn('[Router][event-workflow] the subject could not be moved; the step fails', { step: args.step, message: (err as Error)?.message });
    return 'failed';
  }
}


/**
 * Whether the run asked before it moved, and the message that answered: its own task step's task, read by the id the run
 * gives it. Undefined where the run took no task step, so the move was made unasked. A task that cannot be read still
 * counts as asked, with no answering message known.
 */
async function offerAnswerOf(wf: EventWorkflow | undefined, runKey: string, transitions: EventTransition[], channelArn: string): Promise<{ messageId: string } | undefined> {
  const offerStep = [...transitions].reverse().find((t) => wf?.states[t.step]?.task?.notice)?.step;
  if (!offerStep) return undefined;
  const offer = await getTask(eventTaskId(runKey, offerStep), channelArn);
  return { messageId: [...(offer?.stateHistory ?? [])].reverse().find((h) => h.messageId)?.messageId ?? '' };
}


/**
 * WHETHER AN OPEN ASKED FROM THIS CONVERSATION IS REFUSED AS NESTED (WT120, DESIGN-PROCESSES O32): a leaf opens nothing; a
 * conversation another one opened (a child) opens only a leaf; and a conversation whose opener was itself opened (a
 * grandchild) opens nothing. A row that cannot be read throws (the step fails), and a child whose opener has no row is
 * nested, so neither grows a chain. The one rule (`openIsNestedBy`), which the typed creator asks again for every open.
 */
export async function openIsNested(channelArn: string, openedType: string): Promise<boolean> {
  return openIsNestedBy(channelArn, openedType, (arn) => readChannelContext(arn, { consistent: true }));
}


/**
 * ASK THIS CLASSIFICATION'S CREATOR TO ADD A ROLE'S HOLDERS TO THE RUN'S OWN CONVERSATION (WT127, `AddStep`): asynchronously,
 * with the run to hand back, so the step's edge is taken on what the creator did. The conversation is the run's own and the
 * creator this classification's alone (`TYPED_CREATOR_NAME`), so a step can add nobody anywhere else. A person is named only
 * from a run value holding an AppInstanceUser of this instance (a connector fact's confirmed person). A lost hand-back is
 * continued by the step's backstop, as an open step's is.
 */
export async function addRoleStep(args: {
  name: string; step: string; def: AddStep; ctx: EventRunContext; who: WorkflowRunner; runKey: string;
  transitions: EventTransition[]; edition: ReturnType<typeof runEdition>;
}): Promise<'requested' | 'failed' | 'no-holder'> {
  const { def, ctx, who } = args;
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) return 'failed';
  // THE PEOPLE A RUN VALUE NAMES (`event:<value>`): one, or several where a fact's record admitted several (`event:assignees`),
  // each an AppInstanceUser of this instance. A value the run does not hold names nobody; any entry that is not a person of this
  // instance, or more than `MAX_FACT_PEOPLE`, asks for nobody.
  const named = def.person ? factPeopleOf(ctx.values?.[def.person.slice('event:'.length)], process.env.APP_INSTANCE_ARN ?? '') : [];
  if (def.person && !named) return 'failed';
  if (def.person && !named!.length) return 'no-holder';
  const person = named!.length === 1 ? named![0] : undefined;
  const people = named!.length > 1 ? named : undefined;
  // A REPLACEMENT (ADR-069 decision 10) names the one person a confirmed fact admitted alone, and the fact's vendor event and time as
  // the receiver's record gave them; a run that holds no confirmed fact, or several people, replaces nobody.
  const fact = ctx.ruleEvent?.fact;
  if (def.replaces) {
    if (ctx.event !== 'event-received' || def.person !== 'event:person') return 'failed';
    if (!person) return 'no-holder';
    if (!fact?.eventId || !fact.at) return 'failed';
  }
  // FOR THE CALL ALONE: its backstop is scheduled before anyone is asked for, so no holding is ever given without its end.
  if (def.during === 'meeting' && await scheduleCallHoldingBackstop(ctx.channelArn) !== 'scheduled') return 'failed';
  try {
    const continueRun: Omit<EventContinuation, 'outcome'> = {
      runKey: args.runKey, workflow: args.name, step: args.step, event: ctx.event as WorkflowEvent, channelArn: ctx.channelArn, botArn: who.botArn,
      values: ctx.values, transitions: args.transitions,
      ...runIdentity(ctx),
      ...(runRefEdition(args.edition).origin ? { origin: runRefEdition(args.edition).origin } : {}),
    };
    await lambdaClient.send(new InvokeCommand({
      FunctionName: creator,
      Qualifier: ROLE_ADD_ALIAS,
      InvocationType: InvocationType.Event,
      Payload: Buffer.from(JSON.stringify(def.replaces
        ? { aeRoleReplace: { channelArn: ctx.channelArn, role: def.role, person, fact: { connector: fact!.connector, eventId: fact!.eventId, at: fact!.at }, continueRun } }
        : { aeRoleAdd: { channelArn: ctx.channelArn, role: def.role, ...(person ? { person } : {}), ...(people ? { people } : {}), ...(def.during ? { during: def.during } : {}), continueRun } })),
    }));
    await scheduleOpenBackstop(ctx.channelArn, args.runKey, args.step, continueRun as unknown as Record<string, unknown>);
    return 'requested';
  } catch (err) {
    console.warn('[Router][event-workflow] the role add could not be asked for; the step fails', { step: args.step, message: (err as Error)?.message });
    return 'failed';
  }
}

/**
 * THE TASKS A REPLACED ROLE WORKS GO TO ITS NEW HOLDER (ADR-069 decision 10), once the creator answered that it replaced the holder:
 * the holder is the person the conversation's own row records as holding the role BY THIS VENDOR EVENT (the creator writes the fact
 * on the holding it records), read consistently, so a hand-back can name nobody. `none` where the row records no holding by this
 * event (a replacement that changed nobody, or one a later fact replaced since); `failed` where the row could not be read or the
 * task service could not be asked.
 */
export async function handReplacedRoleTasks(args: { channelArn: string; role: string; connector: string; eventId: string; detailType: string }): Promise<'handed' | 'none' | 'failed'> {
  const row = await readChannelContext(args.channelArn, { consistent: true }).catch(() => undefined);
  if (!row) return 'failed';
  const people = (row.participantRoles as Record<string, Record<string, { fact?: { connector?: unknown; eventId?: unknown } }>> | undefined)?.[args.role] ?? {};
  const byThisEvent = Object.entries(people).filter(([, h]) => h?.fact?.connector === args.connector && h?.fact?.eventId === args.eventId).map(([id]) => id);
  if (byThisEvent.length !== 1) return 'none';
  const handed = await handRoleTasks({ channelArn: args.channelArn, role: args.role, personId: byThisEvent[0], detailType: args.detailType, connector: args.connector, eventId: args.eventId });
  return handed ? 'handed' : 'failed';
}


/**
 * ASK THE CLASSIFICATION'S TYPED CREATOR FOR A STEP'S CHILD CONVERSATION (WT120), asynchronously: creating a room and
 * filling it from its type outlasts what a turn may wait for, so the creator hands the run back (`continueRun`) when the
 * child stands or could not. The creator takes no classification from here: it is pinned at deploy, and it refuses a
 * parent at any other. A CHILD OPENS NO FURTHER CHILD BUT ONE OF A LEAF TYPE (`openIsNested`), and a leaf opens nothing, so
 * no chain of rooms grows past one leaf below a child. An alarm's watch moves to the child, so the alarm's later changes run
 * there and not here.
 */
export async function openChildConversation(args: {
  name: string; step: string; def: OpenStep; ctx: EventRunContext; who: WorkflowRunner; runKey: string;
  transitions: EventTransition[]; edition: ReturnType<typeof runEdition>;
}): Promise<'requested' | 'no-person' | 'nested' | 'failed'> {
  const { def, ctx, who } = args;
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) return 'failed';
  // THE TYPE'S OWN ROLE IS READ BY THE CREATOR, which holds the directory read; a person the run names is named here.
  // THE PERSON A CONFIRMED CONNECTOR FACT ADMITTED ALONE LEADS WHERE THE STEP PREFERS THEM (ADR-069 decision 3): the router sets
  // `eventPerson` on an `event-received` run only from the receiver's record (`trustedConnectorFact`); anyone else, nobody or
  // several people fall back to the type's role.
  const preferred = typeof def.for === 'object' && 'typeRole' in def.for && def.for.prefer === 'event:person' && ctx.event === 'event-received'
    && typeof ctx.eventPerson === 'string' && isPersonOf(ctx.eventPerson, process.env.APP_INSTANCE_ARN ?? '') ? ctx.eventPerson : undefined;
  const typeRole = !preferred && typeof def.for === 'object' && 'typeRole' in def.for ? def.for.typeRole : undefined;
  const lead = typeRole ? undefined : preferred ? [preferred] : audienceOf(def.for as EventAudience, ctx);
  if (!typeRole && (!lead || lead === 'room' || lead.length !== 1)) return 'no-person';
  try {
    if (await openIsNested(ctx.channelArn, def.type)) return 'nested';
    // THE CUSTOMER IMPACT A CARD OF THIS RUN RECORDED (O27) rides to the opened conversation's run, which reads it as data.
    const impact = customerImpactOf(args.transitions, workflowFor(who.version?.eventWorkflows, args.name));
    const continueRun: Omit<EventContinuation, 'outcome'> = {
      runKey: args.runKey, workflow: args.name, step: args.step, event: ctx.event as WorkflowEvent, channelArn: ctx.channelArn, botArn: who.botArn,
      values: impact ? { ...ctx.values, customerImpact: impact } : ctx.values, transitions: args.transitions,
      ...runIdentity(ctx),
      ...(runRefEdition(args.edition).origin ? { origin: runRefEdition(args.edition).origin } : {}),
    };
    await lambdaClient.send(new InvokeCommand({
      FunctionName: creator,
      InvocationType: InvocationType.Event,
      Payload: Buffer.from(JSON.stringify({
        detail: {
          conversationType: def.type, concernedChannelArn: ctx.channelArn, continueRun,
          ...(typeRole ? { forRole: typeRole } : { forUserArn: (lead as string[])[0] }),
          ...(ctx.values.label ? { topicLabel: ctx.values.label } : {}), ...(ctx.values.summary ? { summary: ctx.values.summary } : {}),
          // THE NAME PEOPLE READ, from the confirmed record's title (ADR-069 decision 13): the conversation's name and nothing else.
          ...(ctx.roomName ? { roomName: ctx.roomName } : {}),
          // THE CONFIRMED FACT'S RECORD, as a key of its connector's own kind (ADR-069 decision 4), where the step declares it.
          ...(factWatch(def, ctx) ? { watchesRef: factWatch(def, ctx) } : {}),
          // A LEAF TAKES NO WATCH: the alarm stays with the conversation working the incident, never its customer messaging. The alarm is
          // named by its ARN (ADR-069 decision 13): CloudWatch's own answer for an alarm's change, else the run's `resource`.
          ...(isLeafType(def.type) ? {} : watchedAlarmOfRun(ctx) ? { watchesAlarm: watchedAlarmOfRun(ctx) } : {}),
        },
      })),
    }));
    await scheduleOpenBackstop(ctx.channelArn, args.runKey, args.step, continueRun as unknown as Record<string, unknown>);
    return 'requested';
  } catch (err) {
    console.warn('[Router][event-workflow] the child conversation could not be asked for; the step fails', { step: args.step, message: (err as Error)?.message });
    return 'failed';
  }
}


/**
 * THE KEY AN OPEN STEP THAT `watches: 'fact'` RECORDS ON ITS CHILD (ADR-069 decision 4): the external record of the connector fact
 * that started an `event-received` run, under the connector's own kind. Both halves are the ones the router confirmed against the
 * receiver's record (`teamRunRef`); a run no confirmed fact started, a leaf child, or a kind that is not a connector's records nothing.
 */
export function factWatch(def: Pick<OpenStep, 'watches' | 'type'>, ctx: Pick<EventRunContext, 'event' | 'ruleEvent'>): { kind: string; id: string } | undefined {
  const fact = ctx.ruleEvent?.fact;
  if (def.watches !== 'fact' || ctx.event !== 'event-received' || !fact || isLeafType(def.type)) return undefined;
  const id = refId(fact.record);
  return id && isConnectorWatchKind(fact.connector) ? { kind: fact.connector, id } : undefined;
}


/**
 * AN OPEN STEP'S BACKSTOP (DESIGN-PROCESSES section 10): the run waits on the creator's hand-back, and a creator that stops outside its own
 * failure path hands nothing back. So the step's continuation is held on its own wait record, with a one-shot schedule
 * `OPEN_HAND_BACK_MINUTES` out, on the scheduler every timed wait uses (tenet D6): the hand-back and the backstop both go on
 * under the step's one continuation claim, so whichever comes first decides, and the other continues nothing. A backstop that
 * cannot be scheduled is logged and leaves the step waiting on the hand-back, as before it existed.
 */
async function scheduleOpenBackstop(channelArn: string, runKey: string, step: string, continuation: Record<string, unknown>): Promise<void> {
  const wiring = deadlineWiringFor(channelArn);
  if (!wiring) return;
  const waitId = openBackstopWaitId(runKey, step);
  try {
    if (!(await holdRunWait({ waitId, channelArn, continuation })).claimed) return;
    await createTaskDeadlineSchedule(wiring, { kind: 'wait', channelArn, taskId: waitId }, new Date(Date.now() + OPEN_HAND_BACK_MINUTES * 60_000));
  } catch (err) {
    console.warn('[Router][event-workflow] an open step has no backstop; its hand-back still continues it', { step, errName: (err as Error)?.name });
  }
}


/**
 * WHAT THE TASK SERVICE NAMED (ADR-063 decisions 3 and 5), checked before anything runs: the conversation is this
 * router's classification, and the task, read back through the task service, still says what the naming said. A
 * settled task a run waits on continues that run, once, on the edge its ending chose; a task now an assistant's to take
 * up is taken up where that assistant is idle (`handleTaskReady`).
 */
/**
 * A REVISION ITS APPROVER ASKED FOR: the assistant that drafted the task's document, by the role it drafted
 * in, is asked for the same intent with the approver's instructions; the processor reads the latest version's text, delivers
 * the revision as a file, and records it as this task's next version. The run, waiting on the approval, is not moved on.
 */
export async function handleRevisionRequest(task: Task): Promise<{ ran: boolean; reason?: string }> {
  const t = task as Task & { documents?: unknown; revision?: TaskRevisionRequest };
  const run = t.workflowRun;
  const drafting = draftingOf(t);
  const latest = latestDocument(t);
  if (!t.revision) return { ran: false, reason: 'nothing to revise' };
  // A REVISION THAT CANNOT BE ASKED FOR IS CLEARED, so the approver may ask again rather than wait on one nobody writes.
  const n = t.revision.n;
  const abandon = async (reason: string) => {
    await abandonRevision({ taskId: t.taskId, channelArn: t.channelArn, n }).catch(() => undefined);
    return { ran: false, reason };
  };
  if (!run || !drafting?.role || !drafting.intent || !latest) return abandon('nothing to revise');
  const holder = await roleHolder(drafting.role, t.channelArn, run.botArn);
  if (!holder || holder === 'ambiguous') return abandon('no assistant holds the drafting role here');
  const ask = templateLine('document-revise-ask', undefined, { values: { instructions: t.revision.instructions, name: latest.name } });
  const dispatched = await dispatchEventAgentStep({
    runKey: run.runKey, workflow: run.workflow, step: `revise-${t.taskId}-${t.revision.n}`, event: run.event as WorkflowEvent,
    channelArn: t.channelArn, botArn: holder.botArn, values: run.values ?? {}, transitions: [],
    asked: {
      intent: drafting.intent, ask, askerBotArn: run.botArn, to: [],
      run: { runKey: intentRunKey(`revise-${t.taskId}-${t.revision.n}`, holder.assistant ?? drafting.by.replace(/^assistant:/, '')), trigger: ASKED_BY_ASSISTANT },
      deliver: 'file', revisionOf: { taskId: t.taskId, fileKey: latest.fileKey, name: latest.name },
    },
  });
  return dispatched ? { ran: true } : abandon('the drafting turn could not be dispatched');
}


/** A held run's record, read and written through the task service (`held-run.ts`). */
export const HELD_RUN_RECORDS: HeldRunRecords = { hold: holdRunWait, read: readRunWait, releaseFact: releaseFactWait };


/**
 * WHERE A RUN STANDS, by its steps' labels (`runStanding`): read from the run's own claims through the task service, never
 * from a message. Null where they cannot be read.
 */
export async function standingOf(wf: EventWorkflow, runKey: string, channelArn: string): Promise<{ current: string[]; next: string[]; ended: boolean } | null> {
  const claims = await readEventSteps({ runKey, channelArn, steps: runStandingClaims(wf) }).catch(() => null);
  if (!claims) return null;
  const at = runStanding(wf, claims);
  return { current: at.current.map((k) => stepLabel(wf, k)), next: at.next.map((k) => stepLabel(wf, k)), ended: at.ended };
}


/** A call made again, up to three times in all, while it throws; the last failure throws. */
export async function tryThrice<T>(call: () => Promise<T>, pauseMs = 250): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      if (attempt >= 3) throw err;
      await new Promise((resolve) => { setTimeout(resolve, pauseMs * attempt); });
    }
  }
}


/**
 * A TASK NAMED READY FOR AN ASSISTANT (ADR-063 decision 5, the second event): the work became the assistant's while it may
 * hold no lock here. Checked from the row: the assignee is a live assistant of this classification and the task is ready
 * for it (`pickupReadiness`). Then the lock is asked for under the pickup's own correlation: claimed, the pickup turn is
 * dispatched; held, the task is recorded on the turn record, and the holder takes it up at its exit. Where the turn queue
 * is off there is no lock and so no idle (decision H1): only a task no turn has touched yet, its first step, is dispatched.
 */
export async function handleTaskReady(task: Task): Promise<{ ran: boolean; reason?: string }> {
  const assistantId = task.assigneeType === 'assistant' ? task.assigneeId ?? '' : '';
  const instance = appInstanceArnOf(task.channelArn);
  if (!assistantId || !instance) return { ran: false, reason: 'not an assistant\'s' };
  const botArn = botArnFor(instance, assistantId);
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { ran: false, reason: assistant.reason };
  const machines = await resolveTaskMachines(task, { profileName: assistant.profile.name });
  if (!pickupReadiness(task, machines, assistantId).ready) return { ran: false, reason: 'not ready' };
  const correlationId = pickupCorrelationId(task);
  // A QUIET STEP SPEAKS NO TURN (section 8.1 of DESIGN-CONVERSATION-DASHBOARDS): it is taken up at once, holding no turn lock.
  if (quietPickup(task, machines)) return dispatchTaskPickup(task, botArn, assistant.profile, correlationId, { quiet: true });
  if (!turnQueueEnabled()) {
    if (taskHasBeenGivenATurn(task)) return { ran: false, reason: 'the turn queue is off; a later step waits for a message' };
    return dispatchTaskPickup(task, botArn, assistant.profile, correlationId);
  }
  const claim = await claimLockForPickup({ channelArn: task.channelArn, responderId: assistantId, correlationId });
  if (!claim.claimed) {
    await notePickupPending({ channelArn: task.channelArn, responderId: assistantId, taskId: task.taskId });
    return { ran: false, reason: 'a turn holds the conversation; it takes the task up at its exit' };
  }
  const out = await dispatchTaskPickup(task, botArn, assistant.profile, correlationId);
  if (!out.ran) await releaseLock({ channelArn: task.channelArn, responderId: assistantId, correlationId }).catch(() => undefined);
  return out;
}


/**
 * A TASK ENTERED A STATE THAT SAYS A NOTICE (ADR-067 WT23): read back from the row, the state's notice is said once per
 * entry (claimed by the task, the state and which entry), privately, to the task's requester or to the person who works
 * it, as the task's own assistant, from the message template the state names.
 */
/**
 * WHO A STATE'S UPDATE REACHES: the room (no one listed), or the people it names. A private task's update to the room or
 * a role is withheld (WT72).
 */
export async function stateNoticeAudience(task: Task, notice: NonNullable<TaskStateDef['notice']>, app: string, botArn: string): Promise<{ to: string[]; reason?: string }> {
  const nobody = (reason: string) => ({ to: [], reason });
  const person = notice.to === 'requester' ? (task.userArn?.includes('/user/') ? task.userArn : undefined)
    : notice.to === 'worker' ? (task.workerType === 'user' && task.workerId ? userArnFor(app, task.workerId) : undefined)
      : undefined;
  if (notice.to === 'requester' || notice.to === 'worker') return person ? { to: [person] } : nobody('nobody to tell');
  if (isPrivateVisibility(task.visibility)) return nobody('withheld');
  if (notice.to === 'room') return { to: [] };
  const size = await resolveChannelSize(chimeClient, task.channelArn, botArn).catch(() => null);
  const humans = size && !size.refused && !size.unknown ? (size.members ?? []).filter((m) => !m.isBot).map((m) => m.arn) : [];
  const row = await getChannelContext(task.channelArn, {}).catch(() => null);
  const holders = holdersByRole(row?.participantRoles, row?.conversationType, humans)[notice.to.participantRole] ?? [];
  if (!holders.length) return nobody('nobody to tell');
  if (holders.length > PARTICIPANT_ROLE_AUDIENCE_CAP) return nobody('more holders than one message can address');
  return { to: holders };
}


/**
 * THE VERSION A RUN CONTINUES ON (ADR-067 stage 2): the one served now when it is the run's origin, or when the run
 * records none (a run started before origins were recorded); else the origin, read by its parameter version. An origin
 * that cannot be read is said and the served version continues the run, as it did before, rather than stopping it.
 */
export async function runOriginVersion(profileName: string, channelArn: string, origin: RunOrigin | undefined): Promise<ServedWelcomeVersion | undefined> {
  const served = await servedWelcomeVersion(profileName, channelArn).catch(() => undefined);
  if (!origin?.configId || served?.version.configId === origin.configId || origin.version === undefined) return served;
  try {
    const version = await resolveProfileVersion(profileName, origin.version, { ssm: ssmClient, ssmRoot: SSM_ROOT });
    if (version?.configId === origin.configId) return { version };
    console.warn('[Router][event] the run\'s origin version names another configId; the served version continues it', { profileName });
  } catch (err) {
    console.warn('[Router][event] the run\'s origin version could not be read; the served version continues it', { profileName, errName: (err as Error)?.name });
  }
  return served;
}


/**
 * THE ASSISTANT A REQUEST TO A ROLE ASKS (WT118): read from this classification's live assignment records and the room's
 * members as the run's assistant reads them (`holderOfRole`). Undefined when no assistant holding the role is in the room,
 * or the room cannot be read, so nobody is asked; `ambiguous` where more than one holds it.
 */
export async function roleHolder(role: string, channelArn: string, selfBotArn: string): Promise<{ botArn: string; assistant?: string } | 'ambiguous' | undefined> {
  await loadAssistantIndex();
  const self = { botArn: selfBotArn, role: roleByBotArn.get(selfBotArn) || ASSISTANT_ROLE || undefined };
  if (self.role === role) return { botArn: selfBotArn };
  const live = await liveAssistantsForClassification(STATIC_CLASSIFICATION);
  if (!live.some((a) => a.role === role)) return undefined;
  const size = await resolveChannelSize(chimeClient, channelArn, selfBotArn).catch(() => undefined);
  if (!size || size.unknown || size.refused) return undefined;
  return holderOfRole(role, { self, live, botsInRoom: (size.members ?? []).filter((m) => m.isBot).map((m) => m.arn) });
}


/**
 * HAND AN AGENT STEP TO THE PROCESSOR (ADR-061 decision 5): one turn of the assistant on its own vended session,
 * through `invokeAsync`, which records the turn routing the session is vended from. It carries ids and the
 * conversation's fields only; the processor reads the step from the platform's workflow by name, so a payload cannot
 * supply instructions.
 */
export async function dispatchEventAgentStep(args: {
  runKey: string; workflow: string; step: string; event: WorkflowEvent; channelArn: string; botArn: string;
  eventPerson?: string; subject?: string; values: Record<string, string>; transitions: EventTransition[];
  roles?: Record<string, string[]>; conversationType?: string;
  invitationId?: string; inviter?: string;
  alarm?: AlarmChange;
  /** `event-received` only: the rule that matched, and its window. */
  ruleEvent?: RuleEventRef;
  /** A meeting's events only: the meeting, which the run's natural key names. */
  meeting?: { meetingId: string };
  /** The run's process (SPEC-PROCESSES P2), handed back as it came. */
  process?: RunProcess;
  variantProfile?: import('../active-profile.js').ProfileDefinition;
  promptValues?: Record<string, string>; proposalNotAfter?: number;
  /** The version the run started on, handed back with the outcome (ADR-067 stage 2). */
  origin?: RunOrigin;
  /** An intent's run only: the task its own step opened. */
  runTaskId?: string;
  /** `task-reopened` and `task-pressed` only: the task that reopened, or that a person pressed, and which reopen or which entry. */
  reopened?: { taskId: string; n: number };
  /** The run's workflow's hash (WT60), stamped on the step's message. */
  workflowHash?: string;
  /** What started the run (WT118), stamped on the step's message. */
  runTrigger?: RunTrigger;
  /** A turn another assistant's run asked this assistant for (WT118); see `AskedTurn`. */
  asked?: AskedTurn;
}): Promise<boolean> {
  const processorArn = await resolveAsyncProcessorArn(STATIC_CLASSIFICATION);
  if (!processorArn) return false;
  // THE ARM'S VERSION RIDES THE DISPATCH, as an experiment turn's does, so the processor runs the step from the
  // same version that chose the workflow.
  const { channelArn, botArn, variantProfile, ...eventStep } = args;
  return invokeAsync(processorArn, {
    channelArn,
    ...await roomGroundingFields(channelArn),
    // Keyed by the event and its natural key, so two people's `person-joined` runs, two invitations' runs, and two events
    // sharing a natural key (`invitation-sent` and `invitation-unredeemed`) are two turns, never collapsed into one.
    correlationId: eventDispatchId('event', [args.event, runNaturalKey(args.event, channelArn, { ...args, subjectMessageId: args.values?.message, meetingId: args.meeting?.meetingId }) ?? conversationKey(channelArn), args.step, botIdFromArn(botArn)]),
    userMessage: '',
    userContent: '',
    classification: STATIC_CLASSIFICATION,
    botArn,
    trigger: 'event_step',
    triggerAtMs: Date.now(),
    eventStep,
    ...(variantProfile ? { variantProfile } : {}),
  });
}


/**
 * THE ALARM A RUN'S OPENED CONVERSATION WATCHES, BY ITS ARN (ADR-069 decision 13): the alarm whose change started the run, as CloudWatch
 * answered the router's read of it, else the run's `resource` where it is an alarm's ARN. A run of neither watches no alarm.
 */
export function watchedAlarmOfRun(ctx: Pick<EventRunContext, 'alarm' | 'values'>): string | undefined {
  return alarmRefOf(ctx.alarm?.arn)?.arn ?? alarmRefOf(ctx.values.resource)?.arn;
}


let eventbridge: EventBridgeClient | null = null;

/** The container's one EventBridge client, made on first use and kept for the container's life. */
export function eventBridgeClient(): EventBridgeClient {
  return (eventbridge = eventbridge ?? new EventBridgeClient({}));
}

/** A run's assistant as the served version names it: the arm, the version's values, and the version itself. */
/**
 * THE ASSISTANT WHOSE WORKFLOW AN EVENT IN THIS ROOM RUNS (`workflowOwnerOf`, ADR-061 decision 2): the one a trigger was
 * attached for, else the role the room's type names, else the room's primary, and always one of this router's
 * classification. An owner other than the primary is a member, read live as the primary; every event handler asks here.
 */
export async function eventWorkflowOwner(
  channelArn: string, logPrefix: string, args: { conversationType?: string; attachedBy?: string },
): Promise<WorkflowOwner | WorkflowOwnerRefused> {
  const owner = await workflowOwnerOf(channelArn, chimeClient, { ...args, logPrefix }, {
    botsInRoom: async (arn, bearer) => {
      const size = await resolveChannelSize(chimeClient, arn, bearer);
      return size.refused || size.unknown ? null : (size.members ?? []).filter((m) => m.isBot).map((m) => m.arn);
    },
  });
  if (!('refused' in owner) && owner.classification !== STATIC_CLASSIFICATION) return { refused: 'primary is another classification' };
  return owner;
}


/** The senders this classification's router may ask, by connector id, from `CONNECTOR_SENDERS` (its stack writes it). */
export function connectorSendersOf(raw: string | undefined = process.env.CONNECTOR_SENDERS): Record<string, { vendor: string; events: string[]; function: string }> {
  try {
    const parsed = JSON.parse(raw || '{}') as Record<string, { vendor?: unknown; events?: unknown; function?: unknown }>;
    const out: Record<string, { vendor: string; events: string[]; function: string }> = {};
    for (const [id, s] of Object.entries(parsed ?? {})) {
      if (typeof s?.vendor === 'string' && Array.isArray(s.events) && s.events.every((e) => typeof e === 'string') && typeof s.function === 'string' && /:router$/.test(s.function)) {
        out[id] = { vendor: s.vendor, events: s.events as string[], function: s.function };
      }
    }
    return out;
  } catch {
    return {};
  }
}

export interface ConnectorSendDeps {
  senders?: () => Record<string, { vendor: string; events: string[]; function: string }>;
  row?: (channelArn: string) => Promise<{ watchedRefs?: string[]; parentRef?: string } | null>;
  task?: (taskId: string, channelArn: string) => Promise<{ channelArn?: string; stateHistory?: Array<{ to?: string; by?: string; fact?: unknown; pressedBy?: string }>; workflowRun?: { runKey?: string } } | null>;
  invoke?: (functionName: string, payload: unknown) => Promise<unknown>;
  /** Record a created record as a watched key of the conversation: its watch item and its own list. True when both name it. */
  watch?: (watchKey: string, listed: string, channelArn: string) => Promise<boolean>;
  /** This router's classification, the key family a created record is watched under. Default: the router's own. */
  classification?: string;
  /**
   * A RUN A PERSON'S PRESS STARTED (`task-pressed`): the task they pressed, read for the decision where no task step of the run's own
   * comes before the send, under the same rule: its last move a person's press, never a fact or the runtime.
   */
  pressedTask?: string;
}

/**
 * SEND ONE DECLARED EVENT THROUGH ITS CONNECTOR'S SENDER (`NotifyStep`; SPEC-CONNECTORS FR14; ADR-069 decision 6), as this
 * classification's router, by the sender's `router` alias alone:
 *  - the connector is one this router's stack names (`CONNECTOR_SENDERS`), of the vendor the step names, sending that event;
 *  - the record is the one watched key of the connector's kind on the run's conversation (or, with `from: 'opener'`, on the
 *    conversation that opened it): never a value from a model, a person or the event;
 *  - an event that changes the record follows a person's decision: the task the run came from shows, on its own log, a person's
 *    press as its last move, never a connector fact or the runtime, and that person is named on the send record. Otherwise
 *    nothing is sent (`unconfirmed`), so a resolve PagerDuty made is never sent back to it.
 * Nothing it reads or sends is logged as a value.
 */
export async function sendConnectorEvent(
  def: NotifyStep, channelArn: string, runKey: string, step: string, transitions: readonly EventTransition[], deps: ConnectorSendDeps = {},
  states: Readonly<Record<string, unknown>> = {},
): Promise<NotifyResult> {
  const refuse = (reason: string): NotifyOutcome => {
    console.warn('[Router][notify] nothing is sent', { connector: def.connector, event: def.event, step, reason });
    return reason === 'unconfirmed' ? NOTIFY_UNCONFIRMED : NOTIFY_REFUSED;
  };
  const ev = notifyEventOf(def.event);
  const sender = (deps.senders ?? connectorSendersOf)()[def.connector];
  if (!ev || !sender || sender.vendor !== ev.vendor || !sender.events.includes(ev.name)) return refuse('the connector does not send this event here');
  const invoke = deps.invoke ?? (async (fn: string, p: unknown) => {
    const out = await lambdaClient.send(new InvokeCommand({ FunctionName: fn, Payload: new TextEncoder().encode(JSON.stringify(p)) }));
    return JSON.parse(new TextDecoder().decode(out.Payload ?? new Uint8Array()) || 'null');
  });
  const row = deps.row ?? (async (arn: string) => readChannelContext(arn, { consistent: true }));
  const prefix = channelArn.slice(0, channelArn.indexOf('/channel/') + '/channel/'.length);
  if (ev.decl.creates) {
    // A RECORD MADE FOR THIS RUN'S OWN CONVERSATION (Zoom's `create_meeting`): its one value is the conversation's id, and nothing is
    // watched yet. What the vendor made is taken only of its shape, recorded as a watched key of the connector's kind (so the vendor's
    // later events about it reach this conversation and no other), and its link handed on to the run.
    const cls = deps.classification ?? STATIC_CLASSIFICATION;
    if (def.from !== undefined || channelArn.indexOf('/channel/') < 0 || !cls) return refuse('a created record is the run\'s own conversation\'s, at this router\'s classification');
    const payload = { event: ev.name, values: notifyValuesOf(def, '', channelArn.slice(prefix.length)), channelArn, runKey, step };
    const answer = await invoke(sender.function, payload).catch((err: unknown) => { console.warn('[Router][notify] the sender did not answer', { connector: def.connector, step, err: (err as Error)?.name }); return null; });
    const ok = !!answer && typeof answer === 'object' && (answer as { ok?: unknown }).ok === true;
    const created = ok ? outboundCreated(ev.vendor, ev.name, (answer as { created?: unknown }).created) : undefined;
    console.log('[Router][notify] asked the sender', { connector: def.connector, event: def.event, step, ok, created: !!created, refused: ok ? undefined : (answer as { refused?: unknown } | null)?.refused });
    if (!created) return NOTIFY_REFUSED;
    const watch = deps.watch ?? (async (key: string, listed: string, room: string) => (await claimRefWatch(key, { room, classification: cls }, async () => false)) === room
      && ['added', 'present'].includes(await addWatchedRef(room, listed, MAX_WATCHED_REFS)));
    const watched = await watch(refWatchKey(cls, def.connector, created.id), refKey(def.connector, created.id), channelArn).catch(() => false);
    // A MEETING THIS CONVERSATION COULD NOT WATCH (its number held by another conversation, or a store that did not answer) is a
    // failed create: its link is never said, so nobody joins a meeting whose events would reach another conversation or none.
    if (!watched) {
      console.warn('[Router][notify] a created record could not be watched by this conversation; its link is not said', { connector: def.connector, step });
      return NOTIFY_REFUSED;
    }
    return { outcome: NOTIFY_SENT, link: created.link };
  }
  let conversation = channelArn;
  if (def.from === 'opener') {
    // THE CONVERSATION THAT OPENED THIS ONE, by the parent link this conversation's row records (the seam a send `in: 'opener'` uses).
    const found = await openerConversation(channelArn, async (arn) => (await row(arn)) as Awaited<ReturnType<LinkRowReader>>);
    if (!('arn' in found) || !found.arn.startsWith(prefix)) return refuse('no conversation opened this one');
    conversation = found.arn;
  }
  // THE RECORD IS THE CONVERSATION'S ONE WATCHED KEY OF THE CONNECTOR'S KIND, which the platform recorded from a confirmed fact.
  const kind = refKey(def.connector, '');
  const keys = ((await row(conversation).catch(() => null))?.watchedRefs ?? []).filter((r) => r.startsWith(kind)).map((r) => r.slice(kind.length));
  // AN EVENT SENT FOR EACH RECORD (`each`, Zoom's `end_meeting`) goes to every one the conversation watches; any other needs exactly one.
  if (!keys.length) return refuse('the conversation watches no record of the connector');
  if (keys.length > 1 && !ev.decl.each) return refuse('the conversation watches several records of the connector');
  let decidedBy: string | undefined;
  if (ev.decl.confirmed) {
    // THE TASK THE RUN CAME FROM, read from its own log: its last move a person's press, never a fact or the runtime.
    // PAST ANY SEND BEFORE IT, by the step's kind in the workflow: a confirmed send that follows another send (the call ended, then
    // PagerDuty resolved) reads the same task the first one did. The first step before it that is not a send is the one read, and
    // it must be a task a person pressed; any other step, whatever its outcome, confirms nothing.
    const kindOf = (s: string) => (states[s] && typeof states[s] === 'object' ? states[s] as { notify?: unknown; task?: unknown } : {});
    const found = [...transitions].reverse().find((t) => t.step !== step && !(kindOf(t.step).notify && typeof kindOf(t.step).notify === 'object'))?.step;
    const prior = found && kindOf(found).task && typeof kindOf(found).task === 'object' ? found : undefined;
    const read = deps.task ?? ((id: string, arn: string) => getTask(id, arn, { consistent: true }));
    const pressed = !found && deps.pressedTask ? deps.pressedTask : undefined;
    const task = prior ? await read(eventTaskId(runKey, prior), channelArn).catch(() => null) : pressed ? await read(pressed, channelArn).catch(() => null) : null;
    // THE RUN'S OWN TASK is its own run's; THE PRESSED TASK is the run that opened it's, in this conversation.
    const ours = !!task && task.channelArn === channelArn && (pressed ? true : task.workflowRun?.runKey === runKey);
    const last = ours ? [...(task!.stateHistory ?? [])].reverse().find((e) => e.to !== undefined) : undefined;
    if (!last || last.fact !== undefined || typeof last.pressedBy !== 'string' || !last.pressedBy) return refuse('unconfirmed');
    decidedBy = last.pressedBy;
  }
  let all = true;
  for (const key of keys) {
    const payload = {
      event: ev.name, values: notifyValuesOf(def, key, conversation.slice(prefix.length)), channelArn: conversation, runKey, step,
      ...(decidedBy ? { decidedBy } : {}),
    };
    const answer = await invoke(sender.function, payload).catch((err: unknown) => { console.warn('[Router][notify] the sender did not answer', { connector: def.connector, step, err: (err as Error)?.name }); return null; });
    const ok = !!answer && typeof answer === 'object' && (answer as { ok?: unknown }).ok === true;
    console.log('[Router][notify] asked the sender', { connector: def.connector, event: def.event, step, ok, refused: ok ? undefined : (answer as { refused?: unknown } | null)?.refused });
    all &&= ok;
  }
  return all ? NOTIFY_SENT : NOTIFY_REFUSED;
}
