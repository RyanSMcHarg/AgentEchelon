/**
 * The router's workflow engine: a run started from an event or an intent, carried on from each step it waits at, and
 * ended where it stands; the task steps it opens and names, and what a run's gate is told the router already holds.
 */
import { renameRunConversation } from './workflow-rename.js';
import { callDeclaredFunction } from './workflow-functions.js';
import { MAX_TEXT_VALUE, withoutFencedValues } from '../event-values.js';

import { type ParticipantContext } from '../participant-shape.js';
import { stagesWaitId } from '../process-start.js';
import { ChannelMessageType, ChannelMessagePersistenceType } from '@aws-sdk/client-chime-sdk-messaging';
import { taskStateMachines } from '../intent-pack.js';
import { machinesForVersion, machinesForTask, originConfigIdOf, versionDeclaredMachines } from '../version-machines.js';
import type { RunTrigger } from '../task-tracking.js';
import { MAX_ASK_CHAIN } from '../task-tracking.js';
import type { TaskStateMachine } from '../task-state-machines.js';
import { actionRunKey, entrySequenceOf, withRecordedRunValues } from '../task-state-machines.js';
import { getTask, attachRequestRun, takeReopenedTask } from '../task-store.js';
import { isPrivateVisibility } from '../task-visibility.js';
import { principalIdFromArn } from '../task-tracking.js';
import { sendChannelMessage } from '../chime/send.js';
import { resolveChannelSize } from '../channel-size.js';
import { readAdvertisement } from '../assistant-advertisement.js';
import { isPatternType, isPersonsOwnType } from '../../../../lib/config/conversation-types';
import { refId } from '../../../../lib/config/event-openers';
import { connectAgentLeg } from '../telephony/held-calls.js';
import { CONTACT_WATCH_KIND } from '../contact-center.js';
import { type VariableValue, type VersionVariable } from '../variables.js';
import { conditionSources, continueAfter, declaredWorkflowOn, eventRunKey, RunAbandoned, TASK_PRESSED, runEventWorkflow, workflowFor, type PromptWelcomeStep, isInvitationEvent, type AlarmChange, type AgentStep, type EventRunContext, type EventRunDeps, type EventTransition, type EventWorkflow, type WorkflowEvent } from '../event-workflow.js';
import { runNaturalKey } from '../event-natural-key.js';
import { TASK_STEP_OUTCOMES, assignedTemplateFor, taskRole, workerAssistantRole, type TaskStep } from '../task-step.js';
import { asRun, canonicalIntentWorkflow, intentRunKey, intentTaskStep } from '../intent-workflow.js';
import { eventTaskId } from '../event-task.js';
import { MEETING_LINK_VALUE, isMeetingEvent, type MeetingAction } from '../event-workflow.js';
import { parseRing, ringLeft, ringOnStart } from '../meeting-ring.js';
import { startConversationMeeting, type MeetingRunAnswer } from '../meeting-run.js';
import { ALONGSIDE_RELEASED, FACT_DETAIL_TYPE, JOIN_PART, WAIT_CAME, type RunProcess, anyProcessServes, isVisitEvent, joinedSteps, openedLinkValue, runProcessOf, versionProcessServes } from '../event-workflow.js';
import { taskOutcomeOf } from '../task-step.js';
import { ADD_STEP_ADDED, type ChildEnding, INTENT_TRIGGER, MAX_WAIT_MINUTES, audienceOf, childEndedOutcome, continuationClaim, inertMention as workflowMention, type EventAudience, CHILD_LINK_VALUE, OPEN_STEP_OPENED, continuableStep, RUN_END_CLAIM, endingTerminal } from '../event-workflow.js';
import { createTaskDeadlineSchedule } from '../event-deadlines.js';
import { arriveAtStages, cancelForDeadline, holdRunWait, recordRunEnded, recordRunStarted, workflowTaskIds as workflowTasksOf, endRunTasks, readEventSteps } from '../task-store.js';
import { contentHash12 } from '../canonical-json.js';
import { pressIsPrivate, pressOf, requestAwaitingRun, settlementOutcome, stateNoticeRun, taskCardOf } from '../workflow-task.js';
import type { Task } from '../task-tracking.js';
import { openWorkflowTask } from '../task-store.js';
import { PLATFORM_RUN_NAMES } from '../event-workflow.js';
import type { TaskAssignee, WorkflowRunRef } from '../task-tracking.js';
import type { TaskNaming } from '../say-through-router.js';
import { claimEventRun, claimEventStep, recordEventGreeting } from '../task-store.js';
import type { EventContinuation } from '../say-through-router.js';
import { deadlineAt } from '../event-deadlines.js';
import { randomUUID } from 'crypto';
import { type WelcomeOpeningStep } from '../welcome-orientation.js';
import { getChannelContext, readChannelContext } from '../channel-context-client.js';
import { isMeetingId } from '../meeting-lifecycle.js';
import { appInstanceArnOf, botArnFor, botIdFromArn, isPersonArn, personIdFromArn } from '../person-arn.js';
import { alongsideEndWaitId, childEndWaitId, factSeenId, factWaitId, holdUntilEnded, joinDeadlineWaitId, joinPartWaitId, meetHeldRun, openedConversationOf, parentConversationOf, type HeldRunRecords } from '../held-run.js';
import { STATIC_CLASSIFICATION, chimeClient, routerRoleChimeClient, getBotArn } from './router-env.js';
import { assistantOfBot } from './assistant-index.js';
import { resolveChannelClassificationTag, resolveParticipants, resolveUserName } from './channel-lookup.js';
import { speakingAs, sendLanguages } from './router-notices.js';
import { closeStaleCards } from './card-close.js';
import { ServedWelcomeVersion, servedWelcomeVersion } from './welcome-load.js';
import { deadlineWiringFor } from './deadlines.js';
import { CALL_AGENT_NO_LEG, agentLegGateDeps } from '../telephony/call-tasks.js';
import { verifyInvitationEvent, invitationPromptOf } from './invitations.js';
import { scheduleTaskDeadline, scheduleTaskReminder, deleteTaskDeadline } from './deadlines.js';
import { alarmChangeOf } from './alarms.js';
import { meetingStartedCard, meetingCardMetadata } from './meetings-cards.js';
import { PLATFORM_RUN_MACHINES, dispatchWelcomePrompt, WorkflowRunner, runIdentity, runProcessFor, intentRunProcessFor, watchedConversationProcess, recordConversationProcess, putHandoff, sendConnectorEvent, releasedTextFor, watchProcess, processFactFields, runnerOf, runOriginOf, participantRolesForRun, eventSourceValues, routerGate, stepRoles, withRunbook, meetingThisStepStarted, offerIntakeStep, postWelcomeOpening, taskStepDeadline, reopenedTaskKeepSeconds, runEdition, runRefEdition, retryOnFault, ASKED_BY_ASSISTANT, askedRunCorrelation, askingRunOf, renderAsk, openMovedSubject, addRoleStep, openChildConversation, handleRevisionRequest, HELD_RUN_RECORDS, standingOf, tryThrice, handleTaskReady, stateNoticeAudience, runOriginVersion, roleHolder, dispatchEventAgentStep, handReplacedRoleTasks } from './workflow-runs.js';
import { sayInOpener, sayInOpened, postReleasedText, sayWorkflowSend } from './workflow-sends.js';

/** A value a continuation carries on, held to the length a workflow value may have (`MAX_TEXT_VALUE`), so a long one arrives whole. */
const CONTINUED_VALUE_MAX = MAX_TEXT_VALUE;


/**
 * RUN AN EVENT WORKFLOW AS ONE ASSISTANT (ADR-061 decision 5): its platform sends posted by this router, its agent
 * step handed to the processor. The run and each step are claimed through the task service, keyed
 * `<event>#<natural key>#<assistant>` (`eventNaturalKey`: the conversation, at `person-joined` the person too, and at
 * `invitation-sent` the invitation), so a redelivered event starts nothing twice.
 */
export async function runWorkflowFor(
  name: string,
  wf: EventWorkflow,
  ctx: EventRunContext,
  who: WorkflowRunner,
  held: RouterGateHeld = {},
): Promise<{ ran: boolean; steps: Array<{ step: string; outcome: string }> }> {
  const naturalKey = runNaturalKey(ctx.event, ctx.channelArn, { ...ctx, subjectMessageId: ctx.values?.message, meetingId: ctx.meeting?.meetingId });
  if (!naturalKey) return { ran: false, steps: [] };
  const runKey = eventRunKey(ctx.event, naturalKey, who.assistant);
  // A PERSON'S OWN CONVERSATION (a `{person}` pattern type) holds one onboarding of theirs whichever run began it (DESIGN-PROCESSES
  // section 14.1): its type is read only where the run may carry a process, so a run no process serves reads nothing more.
  const personsOwn = (ctx.process || anyProcessServes(who.version?.processes, name)) ? await personsOwnConversation(ctx.channelArn, held.conversationType) : false;
  // A VISITOR'S CONVERSATION HOLDS ONE ONBOARDING TOO (section 14.1): the registration's run records it, and the run on the visit's
  // becoming a person joins it, so a claim continues the process its registration began. Only the visit's own events, which the
  // router runs in a visitor's conversation alone (`handleVisitEvent`), hold it so.
  const holdsOne = personsOwn || isVisitEvent(ctx.event);
  // A LATER EVENT ABOUT A WATCHED CONVERSATION'S KEY JOINS THE PROCESS ITS OPENING RUN STARTED (SPEC-PROCESSES P15), so a service
  // visit's stages are one process from the assignment to the departure, as a request in a process's conversation is. Every run in
  // a person's own conversation joins the process recorded there where its version links or joins the workflow into it.
  const joined = await watchedConversationProcess(ctx, who, name, undefined, { personsOwn: holdsOne });
  const proc = await runProcessFor(joined ? { ...ctx, process: joined } : ctx, who, name, runKey);
  if (proc) ctx = { ...ctx, process: proc };
  // A CONVERSATION WHOSE OPENING RUN STARTED A PROCESS RECORDS IT, once, so its later events and requests join it. One a workflow
  // opened recorded its opener's process before its run started (`handleConversationOpened`). In a person's own conversation the
  // first run to carry a process records it, a received hand-off's included, so the welcome, the hand-off and the sign-up answers
  // there are one process; the record is written once, and a later run joins it.
  if (proc && !joined && ((ctx.event === 'conversation-opened' && !proc.received) || holdsOne)) await recordConversationProcess(ctx.channelArn, proc);
  // A CONVERSATION A PROCESS OPENED, OR ONE A HAND-OFF'S PATTERN NAMES FOR ITS PROCESS, WATCHES THE PROCESS (DESIGN-PROCESSES sections
  // 3 and 12), so a hand-off answered to this classification reaches it. A team conversation serves every process and watches none.
  if (proc && (ctx.event === 'conversation-opened' || (proc.received && isPatternType(held.conversationType)))) await watchProcess(ctx.channelArn, proc);
  const roles = await participantRolesForRun(name, wf, ctx, who, held);
  const withRoles: EventRunContext = roles.roles ? { ...ctx, roles: roles.roles, roleSaidInRoom: roles.saidInRoom, ...(roles.deciding ? { decidingRoles: roles.deciding } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) } : ctx;
  const heldNow: RouterGateHeld = { ...held, ...(roles.members ? { members: roles.members } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) };
  const gated: EventRunContext = { ...withRoles, gate: await routerGate(wf, withRoles, who.variables, heldNow) };
  const deps = withRunbook(eventRunDeps(name, gated, who, runKey, heldNow.members, held.invitationReason, held.invitationRole, held.invitationPrompt), wf, name, gated, who, runKey);
  const result = await runEventWorkflow(name, wf, gated, deps);
  await deps.flushRunbook();
  return { ran: result.ran, steps: result.steps };
}


/**
 * WHETHER A CONVERSATION IS A PERSON'S OWN (a `{person}` pattern type), from the type the caller already read, else from its
 * context row. A row that cannot be read is not one, so the run keeps its own process (D5).
 */
export async function personsOwnConversation(
  channelArn: string, knownType: string | undefined,
  read: (channelArn: string) => Promise<{ conversationType?: string } | null | undefined> = (arn) => getChannelContext(arn),
): Promise<boolean> {
  const type = knownType ?? (await read(channelArn).catch(() => null))?.conversationType;
  return typeof type === 'string' && isPersonsOwnType(type);
}


export function eventRunDeps(
  name: string, ctx: EventRunContext,
  who: WorkflowRunner,
  runKey: string,
  roster?: ReadonlyArray<{ arn: string; name: string; isBot?: boolean }>,
  invitationReason?: string,
  invitationRole?: string,
  invitationPrompt?: RouterGateHeld['invitationPrompt'],
): EventRunDeps {
  const eventValues = eventSourceValues(ctx, invitationReason, invitationRole);
  // WHICH EDITION THE RUN IS (WT60), and what started it (WT118), on every message it says.
  const edition = runEdition(who, ctx, name);
  /** The run's continuation at a step, as a held record keeps it: references and the run's values, never a message. */
  const runContinuation = (step: string, transitions: EventTransition[]): Record<string, unknown> => ({
    runKey, workflow: name, step, event: ctx.event, channelArn: ctx.channelArn, botArn: who.botArn, values: ctx.values, transitions,
    ...runIdentity(ctx),
    ...(edition.origin ? { origin: edition.origin } : {}),
  });
  const runEditionFields = {
    ...(edition.origin ? { originConfigId: edition.origin.configId } : {}), ...(edition.workflowHash ? { workflowHash: edition.workflowHash } : {}), trigger: edition.trigger,
  };
  const members = new Map<string, string>();
  // READ ON FIRST USE, AND AWAITED BY ITS USER: a run that mentions nobody reads no roster, and no read outlives the
  // invocation that started it.
  let membersRead: Promise<void> | undefined;
  const readMembers = (): Promise<void> => (membersRead ??= (roster ? Promise.resolve({ members: [...roster] }) : resolveChannelSize(chimeClient, ctx.channelArn, who.botArn))
    .then((r) => { for (const m of r.members ?? []) if (!m.isBot) members.set(m.arn, m.name); })
    .catch(() => undefined));
  return {
    claimRun: () => claimEventRun({ runKey, channelArn: ctx.channelArn, workflow: name }),
    claimStep: (step, outcome) => claimEventStep({ runKey, channelArn: ctx.channelArn, step, outcome }),
    // ONLY A MEMBER IS MENTIONED (decision 6): at `assistant-joined` the participant shape's subject counts, because
    // live membership has not converged; at any other event the live roster decides, and a non-member renders empty.
    mentionName: async (personArn) => {
      if (ctx.event === 'assistant-joined') return resolveUserName(personArn).then((n) => (n === 'there' ? '' : n));
      await readMembers();
      return members.get(personArn) ?? '';
    },
    send: async ({ in: where, release, ...args }) => {
      // A PERSON-APPROVED RELEASE (DESIGN-PROCESSES section 13): read before anything is said, so a release that is not this
      // conversation's posts nothing; then the template is said as its attribution, and the text is posted as it was approved.
      if (release) {
        const read = await releasedTextFor(ctx, release);
        if ('refused' in read) {
          console.warn('[Router][release] the release was refused; nothing is posted', { step: args.step, reason: read.refused });
          return false;
        }
        const said = { ...args, runKey, channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, workflow: name, event: ctx.event, variables: who.variables, eventValues, edition: runEditionFields, process: ctx.process };
        if (!(await sayWorkflowSend(said))) return false;
        return postReleasedText({ channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, text: read.text, address: read.address, process: ctx.process });
      }
      const said = {
        ...args, runKey, channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, workflow: name, event: ctx.event, variables: who.variables, eventValues,
        edition: runEditionFields, process: ctx.process,
        // A STATUS SAID FROM A CONNECTOR FACT carries the fact's own time, so an older fact never moves the status back.
        ...(args.status && ctx.ruleEvent?.fact?.at ? { factAt: ctx.ruleEvent.fact.at } : {}),
      };
      // SAID IN THE CONVERSATION THAT OPENED THIS ONE (O24), by the parent link this conversation's row records.
      // SAID IN THE CONVERSATION THIS RUN'S OWN OPEN STEP OPENED (O33), by the link the step handed back.
      if (where !== 'opened') return where === 'opener' ? sayInOpener(said) : sayWorkflowSend(said);
      const wf = workflowFor(who.version?.eventWorkflows, name);
      return sayInOpened({ ...said, openTypes: Object.values(wf?.states ?? {}).flatMap((s) => (s.open ? [s.open.type] : [])) });
    },
    // A ROLE'S LIST OF NAMES IN ITS READERS' LANGUAGE (ADR-062 decision 4): the order a send's template is chosen in.
    listLanguage: async (to) => {
      const langs = await sendLanguages(ctx.channelArn, [...to]);
      return (to.length === 1 ? langs.preferred : undefined) ?? langs.conversation;
    },
    dispatchAgent: async (step, _def: AgentStep, values, transitions) => {
      // AN AGENT STEP IS THE RUN'S OWN ASSISTANT'S TURN, ONLY (WT118): a stored step that still names another assistant's
      // role (`as`, retired) runs no turn and calls nothing; its fallback is said and the run takes its failure edge.
      if (_def.as) {
        console.warn('[Router][event-workflow][SecurityEvent] a retired step names another assistant\'s role; no step runs as another assistant', { step, role: _def.as.role });
        return false;
      }
      return dispatchEventAgentStep({
      runKey, workflow: name, step, event: ctx.event, channelArn: ctx.channelArn, botArn: who.botArn,
      ...runIdentity(ctx),
      values, transitions,
      ...(ctx.inviter ? { inviter: ctx.inviter } : {}),
      ...(ctx.roles ? { roles: stepRoles(_def, ctx) } : {}), ...(ctx.conversationType ? { conversationType: ctx.conversationType } : {}),
      // The arm's version is the run's assistant's; a step another assistant takes runs on that assistant's own.
      ...(who.variantProfile ? { variantProfile: who.variantProfile } : {}),
      // A NARROWED STEP'S DATA (decision 8, rule 6), for an agent step at an invitation's event only.
      ...(invitationPrompt ? { promptValues: invitationPrompt.values, proposalNotAfter: invitationPrompt.expiresAt } : {}),
      ...(edition.origin ? { origin: edition.origin } : {}),
      ...(edition.workflowHash ? { workflowHash: edition.workflowHash } : {}),
      runTrigger: edition.trigger,
      });
    },
    greeted: (personArn) => recordEventGreeting({ channelArn: ctx.channelArn, personArn }),
    openChild: (step, def, transitions) => (def.mode === 'move'
      ? openMovedSubject({ name, step, def, ctx, who, runKey, transitions, edition })
      : openChildConversation({ name, step, def, ctx, who, runKey, transitions, edition })),
    addRole: (step, def, transitions) => addRoleStep({ name, step, def, ctx, who, runKey, transitions, edition }),
    openTask: (step, def, transitions, opts) => openWorkflowTaskStep({ name, step, def, ctx, who, runKey, transitions, eventValues, edition, ...(opts?.joined ? { joined: true } : {}) }),
    // A MEETING STEP, only where the deployment declares meetings: the router names the run entry it may invoke.
    ...(process.env.MEETING_RUN_FUNCTION ? {
      startMeeting: (step: string, def: MeetingAction, transitions: EventTransition[]) => startMeetingStep({
        channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, workflow: name, step, event: ctx.event, runKey, transitions, def,
        variables: who.variables, eventValues, edition: runEditionFields, process: ctx.process,
      }),
    } : {}),
    startIntake: (personArn, step, transitions) => offerIntakeStep({
      channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, personArn, workflow: name, step, event: ctx.event, runKey, transitions, process: ctx.process,
    }),
    // THE WELCOME'S OWN STEPS (W1), only where `WelcomeIntent` runs it: the opening it composed, and the prompt turn.
    ...(who.welcome ? {
      opening: (step: string, _def: WelcomeOpeningStep, transitions: EventTransition[]) => postWelcomeOpening({
        channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, content: who.welcome!.opening, workflow: name, step, event: ctx.event, runKey, transitions, process: ctx.process,
      }),
      prompt: async (_step: string, def: PromptWelcomeStep) => {
        await dispatchWelcomePrompt({ channelArn: ctx.channelArn, botArn: who.botArn, request: { template: def.template, tools: def.tools ?? [], values: who.welcome!.promptValues } });
        return true;
      },
    } : {}),
    log: (entry) => console.log('[Router][event-workflow]', JSON.stringify({ ...entry, channelArn: ctx.channelArn })),
    ...(who.version ? { machines: machinesForVersion(who.version) } : {}),
    // A STAGES WAIT: this workflow's arrival on the conversation's one record for the step and its list (`stagesWaitId`).
    arriveAtStages: (step, stages) => arriveAtStages({ waitId: stagesWaitId(step, stages), channelArn: ctx.channelArn, stage: name, stages: [...stages] }),
    // A RUN'S WAIT (WT20): its continuation held on a record of the run, and a one-shot schedule naming it by id, on this
    // classification's group. Ids only on the schedule; the record holds references and the run's values, never a message.
    wait: async (step, def, transitions) => {
      // A WAIT ON A CONNECTOR FACT (ADR-069 decision 5) holds the run on the conversation's record for that fact type, where a
      // confirmed fact reaching the conversation through its watched key meets it (`meetFactWait`). A fact that came first is the
      // record, and the run goes on now. A deadline, where declared, is a one-shot schedule on the same record (tenet D6).
      if (def.event) {
        const waitId = factWaitId(def.event);
        const met = await holdUntilEnded(HELD_RUN_RECORDS, waitId, ctx.channelArn, runContinuation(step, transitions));
        // A FACT THAT CAME FIRST IS CONSUMED by the run it moves, so the next wait on that type here waits for the next fact.
        if ('came' in met) {
          await HELD_RUN_RECORDS.releaseFact?.({ waitId, channelArn: ctx.channelArn, met: 'ended' }).catch(() => false);
          return { came: WAIT_CAME };
        }
        if (!('held' in met)) return 'failed';
        const wiring = def.minutes ? deadlineWiringFor(ctx.channelArn) : undefined;
        if (def.minutes && !wiring) return 'failed';
        if (wiring) {
          try {
            await createTaskDeadlineSchedule(wiring, { kind: 'wait', channelArn: ctx.channelArn, taskId: waitId }, new Date(Date.now() + def.minutes! * 60_000));
          } catch (err) {
            console.error('[Router][event-workflow] a wait on a connector fact could not schedule its deadline; the step fails', { step, errName: (err as Error)?.name });
            return 'failed';
          }
        }
        return 'waiting';
      }
      // A WAIT ON THE CONVERSATION THIS RUN OPENED holds the run's continuation under that conversation's record, where its
      // own run's end meets it (`held-run.ts`). No schedule: the opened conversation's run ending is what it waits for.
      if (def.child) {
        const child = openedConversationOf(ctx.values[CHILD_LINK_VALUE], ctx.channelArn);
        if (!child) {
          console.warn('[Router][event-workflow] a wait on the opened conversation names no conversation this run opened; the step fails', { step });
          return 'failed';
        }
        const waitId = childEndWaitId(child);
        const met = await holdUntilEnded(HELD_RUN_RECORDS, waitId, ctx.channelArn, runContinuation(step, transitions));
        if ('came' in met) return { came: met.came };
        if (!('held' in met)) return 'failed';
        // ITS OWN ONE-SHOT BACKSTOP (tenet D6): an opened conversation lives at most `MAX_WAIT_MINUTES`, so a day past that the
        // wait's record is read once; a run still held there was never told how its child ended, and goes on as timed out.
        const wiring = deadlineWiringFor(ctx.channelArn);
        if (wiring) {
          await createTaskDeadlineSchedule(wiring, { kind: 'wait', channelArn: ctx.channelArn, taskId: waitId }, new Date(Date.now() + (MAX_WAIT_MINUTES + 24 * 60) * 60_000))
            .catch((err) => console.warn('[Router][event-workflow] a wait on the opened conversation has no backstop; its end still continues it', { step, errName: (err as Error)?.name }));
        }
        return 'waiting';
      }
      const wiring = deadlineWiringFor(ctx.channelArn);
      if (!wiring) return 'failed';
      // WHEN IT COMES DUE (WT20): its minutes from now, or a time an earlier task of the run recorded. A recorded time that
      // is missing or unreadable fails the step; one already past comes due in a minute, as soon as the scheduler can.
      const fireAt = def.until !== undefined ? Date.parse(ctx.values[def.until] ?? '') : Date.now() + (def.minutes ?? 0) * 60_000;
      if (!Number.isFinite(fireAt) || fireAt > Date.now() + MAX_WAIT_MINUTES * 60_000) {
        console.warn('[Router][event-workflow] a wait has no time it can be scheduled at; the step fails', { step });
        return 'failed';
      }
      const waitId = `wait-${contentHash12({ runKey, step })}`;
      if (!(await holdRunWait({ waitId, channelArn: ctx.channelArn, continuation: runContinuation(step, transitions) })).claimed) return 'failed';
      try {
        await createTaskDeadlineSchedule(wiring, { kind: 'wait', channelArn: ctx.channelArn, taskId: waitId }, new Date(Math.max(fireAt, Date.now() + 60_000)));
        return 'waiting';
      } catch (err) {
        console.error('[Router][event-workflow] a wait could not be scheduled; the step fails', { step, errName: (err as Error)?.name });
        return 'failed';
      }
    },
    // THE RUN'S END WAITS ON THE TASKS IT OPENED ALONGSIDE (`continue: 'alongside'`): each still open holds the end under its
    // own record, where its settlement meets it (`releaseHeldEnd`). A task this run never opened, or one already settled,
    // holds nothing. A record that cannot be written ends the run now rather than leave it never ending.
    // A TASK THE RUN RECORDS AS OPENED IS HELD ON WITHOUT A READ: its record meets its settlement in either order, so a read
    // that fails is never taken for a task that is gone.
    holdEnd: async (step, alongside, transitions) => {
      const settled: string[] = [];
      // HOW EACH SETTLED, BY ITS STEP, so a resolve that moved the run on decides its ending (`runEndingAfterMove`).
      const by: Record<string, string> = {};
      for (const held of alongside) {
        const taskId = eventTaskId(runKey, held);
        if (!transitions.some((t) => t.step === held && t.outcome === TASK_STEP_OUTCOMES.opened)) {
          const task = await getTask(taskId, ctx.channelArn, { consistent: true }).catch(() => null);
          if (!task) continue;
          const ended = settlementOutcome(task, machinesForTask(task));
          if (ended) { settled.push(ended); by[held] = ended; continue; }
        }
        const met = await holdUntilEnded(HELD_RUN_RECORDS, alongsideEndWaitId(taskId), ctx.channelArn, runContinuation(step, transitions));
        if ('held' in met) return 'held';
        if ('came' in met) { settled.push(met.came); by[held] = met.came; continue; }
        console.error('[Router][event-workflow] the run\'s end could not be held on its open task; the run ends now', { step: held });
      }
      return { free: settled, by };
    },
    // A JOIN HOLDS ON EACH PART ON THAT PART'S OWN RECORD (`wait: { join }`), its continuation marked with the part: an opened
    // conversation's on the record its run's end meets (`tellOpener`), found by the link that step's hand-back carried; a task's
    // on its join record, which its settlement meets (`meetJoin`). Ids only: the record holds references and the run's values.
    holdJoinPart: async (step, part, kind, transitions) => {
      let waitId: string;
      if (kind === 'open') {
        const child = openedConversationOf(ctx.values[openedLinkValue(part)], ctx.channelArn);
        if (!child) {
          console.warn('[Router][event-workflow] a join names an opened conversation this run holds no link to; the join fails', { step, part });
          return 'failed';
        }
        waitId = childEndWaitId(child);
      } else waitId = joinPartWaitId(eventTaskId(runKey, part));
      const met = await holdUntilEnded(HELD_RUN_RECORDS, waitId, ctx.channelArn, runContinuation(step, [...transitions, { step: part, outcome: JOIN_PART }]));
      if ('came' in met) return { came: met.came };
      return 'held' in met ? 'held' : 'failed';
    },
    // A JOIN'S DEADLINE (tenet D6, one-shot, never a poll): its minutes, else the backstop a wait on an opened conversation has.
    joinDeadline: async (step, join, transitions) => {
      const wiring = deadlineWiringFor(ctx.channelArn);
      if (!wiring) return false;
      const waitId = joinDeadlineWaitId(runKey, step);
      if (!(await holdRunWait({ waitId, channelArn: ctx.channelArn, continuation: runContinuation(step, transitions) })).claimed) return false;
      const minutes = join.minutes ?? MAX_WAIT_MINUTES + 24 * 60;
      await createTaskDeadlineSchedule(wiring, { kind: 'wait', channelArn: ctx.channelArn, taskId: waitId }, new Date(Date.now() + minutes * 60_000))
        .catch((err) => console.warn('[Router][event-workflow] a join has no deadline; its parts still continue it', { step, errName: (err as Error)?.name }));
      return true;
    },
    readClaims: (names) => readEventSteps({ runKey, channelArn: ctx.channelArn, steps: names }),
    // A RUN A TASK ENDED MID-WAY (`endsRun`) IS ASKED ABOUT FROM ITS OWN END CLAIM, through the task service.
    hasEnded: async () => (await readEventSteps({ runKey, channelArn: ctx.channelArn, steps: [RUN_END_CLAIM] }))?.[RUN_END_CLAIM] !== undefined,
    // A HAND-OFF TO ANOTHER TEAM (SPEC-PROCESSES P4), on this classification's own process source.
    handoff: (step, def) => putHandoff(def, ctx, who, step, undefined, { runKey }),
    // ONE OF THE DEPLOYMENT'S OWN FUNCTIONS (WT138), declared for this classification, invoked by this role alone.
    callFunction: (step, def, values) => callDeclaredFunction({ step, action: def, values, channelArn: ctx.channelArn, person: ctx.eventPerson ?? ctx.requester, runKey }),
    // THE CONVERSATION'S NAME, from the run's values (WT140), as the room's primary.
    renameConversation: (_step, def, values) => renameRunConversation({ channelArn: ctx.channelArn, botArn: who.botArn, template: def.name, values }),
    // ONE DECLARED EVENT TO A CONNECTOR'S VENDOR (SPEC-CONNECTORS FR14), through that connector's sender, by its router alias alone.
    notify: (step, def, transitions, states) => sendConnectorEvent(def, ctx.channelArn, runKey, step, transitions, ctx.event === TASK_PRESSED && ctx.reopened ? { pressedTask: ctx.reopened.taskId } : {}, states),
    // ONE ARCHIVE FACT PER RUN'S START (ADR-069 decision 13), put by the task service as its end is: what started the run, by its ids,
    // and the AWS resource it is for by its ARN, so a run that ends is traceable to its trigger after the receiver's record expires.
    started: async () => {
      const resource = ctx.alarm?.arn ?? (ctx.values.resource?.startsWith('arn:') ? ctx.values.resource : undefined);
      await recordRunStarted({
        channelArn: ctx.channelArn, runKey, workflow: name, trigger: ctx.process?.received ? `handoff:${ctx.process.received}` : ctx.event,
        ...(resource ? { resource } : {}),
        ...(ctx.triggerFact ? { fact: ctx.triggerFact } : {}),
        ...(edition.origin ? { originConfigId: edition.origin.configId } : {}),
        ...(ctx.process?.id ? { processId: ctx.process.id } : {}),
      });
    },
    // ONE ARCHIVE FACT PER RUN'S END (WT62), put by the task service, the one holder of the stream's grant.
    ended: async (disposition, steps, ending) => {
      const origin = edition.origin;
      // A RUN A HAND-OFF STARTED NAMES IT AS ITS TRIGGER (`handoff:<process>.<name>`), which analytics counts as received.
      const trigger = ctx.process?.received ? `handoff:${ctx.process.received}` : ctx.event;
      await recordRunEnded({
        channelArn: ctx.channelArn, runKey, workflow: name, trigger, disposition, steps,
        ...(origin ? { originConfigId: origin.configId } : {}),
        ...(ctx.requester ? { personId: personIdFromArn(ctx.requester) } : {}),
        ...processFactFields(ctx.process),
      });
      // A CONVERSATION A WORKFLOW OPENED TELLS THE ONE THAT OPENED IT that its run ended (`wait: { child: 'ended' }`).
      if (ctx.event === 'conversation-opened' && ctx.values.openedBy === 'workflow') await tellOpener(ctx.channelArn, ending);
    },
    // A RUN A RESOLVE MOVED ON ENDS HOLDING NOTHING OPEN: its end claimed, each live task it opened is cancelled `run-ended`
    // through the task service, and none of their settlements continues it (`hasEnded`).
    endTasks: async () => {
      const cancelled = await endRunTasks(ctx.channelArn, runKey);
      if (!cancelled) console.error('[Router][event-workflow] a run that moved on ended and could not cancel its open tasks', { classification: STATIC_CLASSIFICATION });
    },
    // A PRIVATE REQUEST'S WITHHELD STEP IS TOLD TO THE PERSON WHO ASKED, AND TO NOBODY ELSE (ADR-067 WT110).
    withheld: async (step, transitions) => {
      if (!ctx.requester) return;
      await sayWorkflowSend({
        channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, workflow: name, event: ctx.event, step,
        template: 'workflow-step-withheld', values: {}, to: [ctx.requester], runKey, transitions, variables: who.variables, eventValues, process: ctx.process,
      }).catch(() => undefined);
    },
  };
}


/**
 * A WORKFLOW STARTS THE CONVERSATION'S MEETING (`start_meeting`). Three acts, in order:
 *  1. The meeting is started, or the running one found, by the Meetings stack's run entry (`MEETING_RUN_FUNCTION`), which
 *     reads the conversation's classification itself and holds the meeting in its own conversation, opened from this one
 *     for nobody (FR27); this room's members join it from here.
 *  2. When this start created the meeting, every member with the app open hears a ring: a non-persistent control message
 *     as this assistant (`meeting-ring.ts`), in the meeting's own conversation, which the parent conversation's people are members of. A meeting already running rings nobody again. A ring that cannot be sent is
 *     logged and the step goes on, because the room's notice says the same thing.
 *  3. The room is told, in the step's message template, with the link to the meeting's conversation as `meeting_link`, and with `email` every
 *     member is emailed it through the notification bridge, its button opening the meeting window.
 * Answers the link once the meeting runs and the room was told, else `failed`.
 */
async function startMeetingStep(args: {
  channelArn: string; botArn: string; assistant: string; workflow: string; event: WorkflowEvent; step: string; runKey: string;
  transitions: EventTransition[]; def: MeetingAction; variables?: Readonly<Record<string, VersionVariable>>;
  eventValues?: Readonly<Record<string, VariableValue>>; edition?: { originConfigId?: string; workflowHash?: string; trigger?: RunTrigger };
  process?: RunProcess;
}): Promise<{ link: string } | 'failed'> {
  const fn = process.env.MEETING_RUN_FUNCTION;
  if (!fn) return 'failed';
  let started: MeetingRunAnswer = {};
  let reached = true;
  try {
    started = await startConversationMeeting(fn, args.channelArn, botIdFromArn(args.botArn), args.def.ringSeconds);
  } catch (err) {
    console.error('[Router][event-workflow] the meeting start was not answered', { step: args.step, errName: (err as Error)?.name });
    reached = false;
  }
  // A START THAT WAS NOT ANSWERED MAY HAVE STARTED THE MEETING: the step's claim keeps it from running again, so the
  // record decides. A meeting this assistant's workflow started in this room is announced as this step's, with what is
  // left of its ring; with none, the step fails.
  let recovered: Awaited<ReturnType<typeof meetingThisStepStarted>> = null;
  if (!reached || (!started.ok && started.code === 'ENTRY_FAILED')) {
    recovered = await meetingThisStepStarted(args.channelArn, botIdFromArn(args.botArn) ?? '');
    if (recovered) started = { ok: true, created: false, meetingId: recovered.meetingId, meetingConversationArn: recovered.meetingConversationArn };
  }
  if (!started.ok) {
    console.warn('[Router][event-workflow] the meeting was not started', { step: args.step, code: started.code });
    return 'failed';
  }
  // THE RING IS THE LENGTH THE MEETING RECORDS (the run entry's answer), or what is left of it for a start found in the record.
  const ring = recovered ? ringLeft(recovered.meeting) : ringOnStart(started.created, started.ringSeconds);
  // THE RING IS THE MEETING'S, in its own conversation, which everyone in the parent conversation is a member of from its opening.
  const ringIn = started.meetingConversationArn || args.channelArn;
  if (ring) try {
    // THE RING IS SPOKEN AS THIS ASSISTANT, which the router records before it sends, as every message a run posts is.
    await speakingAs({ botArn: args.botArn, channelArn: ringIn, purpose: 'event' }, () => sendChannelMessage(chimeClient, {
      ChannelArn: ringIn,
      Content: ring,
      Type: ChannelMessageType.CONTROL,
      Persistence: ChannelMessagePersistenceType.NON_PERSISTENT,
      ChimeBearer: args.botArn,
      ClientRequestToken: randomUUID(),
    }));
  } catch (err) {
    console.warn('[Router][event-workflow] the meeting ring could not be sent; the room is still told', { step: args.step, errName: (err as Error)?.name });
  }
  // The room is told as a person's start tells it: an incident room's call by its alarm, unless the step names its notice.
  const record = await getChannelContext(args.channelArn, { consistent: true }).catch(() => null);
  const meetingArn = started.meetingConversationArn || args.channelArn;
  const card = await meetingStartedCard(meetingArn, record);
  // THE NOTICE IS THE MEETING'S STARTED CARD, as a person's start posts it, so an app open in the room reads the meeting
  // as running after its ring ends. Its id is the one the run entry started or found.
  const meetingId = started.meetingId;
  // THE RING'S END, where this start rang: the card rings a person of the room the ring did not reach.
  const ringSeconds = ring ? parseRing(ring) : null;
  const ringUntil = ringSeconds ? new Date(Date.now() + ringSeconds * 1000).toISOString() : undefined;
  const told = await sayWorkflowSend({
    channelArn: args.channelArn, botArn: args.botArn, assistant: args.assistant, workflow: args.workflow, event: args.event, step: args.step,
    template: args.def.notice ?? card.template, values: card.values, to: [], runKey: args.runKey,
    transitions: args.transitions, variables: args.variables, eventValues: args.eventValues, edition: args.edition, process: args.process,
    ...(args.def.email ? { emailKind: 'conversation' as const, emailRoom: true, emailLink: 'meeting' as const } : {}),
    ...(isMeetingId(meetingId) ? { cardMetadata: meetingCardMetadata('meeting-started', meetingId, meetingArn, ringUntil ? { ringUntil } : {}) } : {}),
  });
  return told ? { link: card.values[MEETING_LINK_VALUE] } : 'failed';
}


/**
 * A REQUEST TO ANOTHER ASSISTANT'S ROLE (WT118, DESIGN-WORKFLOWS-AND-TASKS section 1). The owning assistant's own run does
 * the work: its served version's workflow for the intent (or the standard one, where it declares none), its task steps,
 * its deadline, models, tools and grants, started as a request whose trigger is another assistant's run. The task its own
 * step opens carries what was asked and the asking run, which is continued on how the task ended and handed nothing it
 * recorded. Who sees the work follows the asking run's privacy, as a person's request follows their message's.
 */
async function askAnother(args: {
  name: string; step: string; def: TaskStep; ctx: EventRunContext; who: WorkflowRunner; runKey: string;
  transitions: EventTransition[]; eventValues?: Readonly<Record<string, VariableValue>>;
  taker: { botArn: string; assistant: string }; requesterArn: string | undefined; edition: ReturnType<typeof runEdition>;
  /** Whether the intent opens a task, as its owner advertises it; a single-turn intent is one turn of the owner's. */
  multiStep: boolean;
}): Promise<'opened' | 'failed'> {
  const { def, ctx, who, taker } = args;
  // NO REQUEST LOOPS (WT118): an assistant this chain already asked for the same intent is not asked again, and a chain
  // never grows past its bound, so two assistants can never ask each other without end, nor run up a model bill doing so.
  const chain = [...(ctx.askChain ?? []), `${who.assistant}:${args.name}`];
  const target = `${taker.assistant}:${def.machine}`;
  if (chain.includes(target) || chain.length >= MAX_ASK_CHAIN) {
    console.warn('[Router][event-workflow] a request would loop or go past the longest chain of requests; nobody is asked, and the step fails', { step: args.step, depth: chain.length, repeats: chain.includes(target) });
    return 'failed';
  }
  if (ctx.event === INTENT_TRIGGER && !ctx.runTaskId) {
    console.warn('[Router][intent-run] a request to another assistant comes before the run\'s own task; the step fails', { step: args.step });
    return 'failed';
  }
  const served = await servedWelcomeVersion(taker.assistant, ctx.channelArn).catch(() => undefined);
  if (!served) return 'failed';
  const asked = def.ask ? await renderAsk({
    channelArn: ctx.channelArn, assistant: who.assistant, template: def.ask.template, values: ctx.values, variables: who.variables,
    ...(args.eventValues ? { eventValues: args.eventValues } : {}),
  }).catch(() => undefined) : undefined;
  if (def.ask && !asked) console.warn('[Router][event-workflow] the ask names no message template this assistant can say; the request is the intent alone', { step: args.step, template: def.ask.template });
  const askedBy = askingRunOf(args);
  // A SINGLE-TURN INTENT IS ONE TURN OF THE OWNER'S (WT118): its own session, version, instructions and tools, answering in
  // the conversation, with its own workflow for the intent run beside it where it declares one. The turn hands the asking
  // run how it went. It opens no task, so nothing rests in the room afterwards.
  if (!args.multiStep) {
    const correlation = askedRunCorrelation(askedBy);
    if (served.version.intentWorkflows?.[def.machine]) {
      await startIntentRun({
        intent: def.machine, channelArn: ctx.channelArn, botArn: taker.botArn, assistant: taker.assistant, version: served.version, requesterArn: args.requesterArn,
        correlationId: correlation, privateRun: !!ctx.privateRun, askedBy, trigger: ASKED_BY_ASSISTANT, served, askChain: chain,
        open: async () => { throw new Error('a single-turn intent opens no task'); },
      }).catch(() => undefined);
    }
    // A PRIVATE RUN'S ANSWER REACHES ONLY ITS REQUESTER, and one with none has nobody to answer, so nobody is asked.
    if (ctx.privateRun && !ctx.requester) return 'failed';
    const origin = runOriginOf(served.version);
    const dispatched = await dispatchEventAgentStep({
      runKey: args.runKey, workflow: args.name, step: args.step, event: ctx.event, channelArn: ctx.channelArn, botArn: taker.botArn,
      ...runIdentity(ctx),
      // ANOTHER ASSISTANT'S TURN never reads what a person typed into a form (WT137).
      values: withoutFencedValues(ctx.values), transitions: args.transitions,
      ...(ctx.inviter ? { inviter: ctx.inviter } : {}),
      ...(served.variantProfile ? { variantProfile: served.variantProfile } : {}),
      ...(args.edition.origin ? { origin: args.edition.origin } : {}),
      asked: {
        intent: def.machine, ask: asked ?? '', askerBotArn: who.botArn, to: ctx.privateRun && ctx.requester ? [ctx.requester] : [],
        // THE PERSON THE REQUEST IS FOR (the step's `for`, resolved from this run's own recorded holders): the one person a
        // proposal card the asked turn makes is addressed to, so the incident's lead confirms adding its account teams.
        ...(args.requesterArn ? { for: args.requesterArn } : {}),
        run: { runKey: intentRunKey(correlation, taker.assistant), ...(origin ? { origin } : {}), trigger: ASKED_BY_ASSISTANT },
        ...(def.deliver === 'file' ? { deliver: 'file' as const } : {}),
      },
    });
    return dispatched ? 'opened' : 'failed';
  }
  const ownerId = principalIdFromArn(taker.botArn);
  const machineDef = versionDeclaredMachines(served.version.intentPack)?.[def.machine];
  const originConfigId = originConfigIdOf(served.version);
  const task = await startIntentRun({
    intent: def.machine, channelArn: ctx.channelArn, botArn: taker.botArn, assistant: taker.assistant, version: served.version,
    requesterArn: args.requesterArn, correlationId: askedRunCorrelation(askedBy), privateRun: !!ctx.privateRun,
    askedBy, trigger: ASKED_BY_ASSISTANT, served, askChain: chain,
    open: async (run, extra) => {
      const opened = await openWorkflowTask({
        channelArn: ctx.channelArn, taskId: eventTaskId(args.runKey, args.step), machine: def.machine,
        ...(machineDef ? { machineDef } : {}), ...(originConfigId ? { originConfigId } : {}),
        ...(extra.dueBy ? { dueBy: extra.dueBy } : {}),
        ...(extra.ttlSeconds && run.deadlineAt === undefined ? { keepForSeconds: extra.ttlSeconds } : {}),
        ...(args.requesterArn ? { requesterArn: args.requesterArn } : {}),
        worker: { id: ownerId, type: 'assistant' }, assistantId: ownerId,
        visibility: ctx.privateRun ? 'private' : 'conversation',
        workflowRun: run, askedBy, ...(asked ? { requestExcerpt: asked } : {}),
      });
      if (!opened) throw new Error('the request\'s task was not written');
      return opened;
    },
  });
  return task ? 'opened' : 'failed';
}


export async function openWorkflowTaskStep(args: {
  name: string; step: string; def: TaskStep; ctx: EventRunContext; who: WorkflowRunner; runKey: string;
  transitions: EventTransition[]; eventValues?: Readonly<Record<string, VariableValue>>;
  edition: ReturnType<typeof runEdition>;
  /** A join of the run waits on this task (`wait: { join }`). */
  joined?: boolean;
}): Promise<'opened' | 'no-worker' | 'failed'> {
  const { def, ctx, who } = args;
  const one = (ref: unknown): string | undefined => {
    const a = audienceOf(ref as EventAudience, ctx);
    return a !== 'room' && a.length === 1 ? a[0] : undefined;
  };
  try {
    const requesterArn = def.for !== undefined ? one(def.for) : undefined;
    if (def.for !== undefined && !requesterArn) return 'no-worker';
    const role = workerAssistantRole(def.by);
    let worker: TaskAssignee;
    let workerArn: string | undefined;
    /** The version whose machine the task runs: the run's own (a request to another assistant's role is that one's run). */
    const machineVersion: WorkflowRunner['version'] = who.version;
    if (def.by === undefined) worker = { id: principalIdFromArn(who.botArn), type: 'assistant' };
    else if (role) {
      const taker = await roleHolder(role, ctx.channelArn, who.botArn);
      if (!taker) return 'no-worker';
      if (taker === 'ambiguous') {
        console.warn('[Router][event-workflow] more than one assistant in the room holds the role; the request names nobody, and the step fails', { role, step: args.step });
        return 'failed';
      }
      worker = { id: principalIdFromArn(taker.botArn), type: 'assistant' };
      // ANOTHER ASSISTANT'S WORK IS A REQUEST (WT118, DESIGN-WORKFLOWS-AND-TASKS section 1): this run decides from that
      // assistant's advertisement alone (keys and lines, tenet D3), says what it needs, and is continued on how the work
      // ended. The owning assistant's own run does the work its own way (`askAnother`): the router starts it from that
      // assistant's served version, as it starts any assistant's run, and nothing of that version reaches this run. Where the
      // run's own assistant holds the role (a workflow the ops assistant owns asking the ops role), it is asked the same way,
      // so its advertised intent runs its turn in the room.
      const takerAssistant = taker.assistant || (taker.botArn === who.botArn ? who.assistant : undefined);
      if (takerAssistant) {
        const ad = await readAdvertisement(takerAssistant).catch(() => null);
        const advertised = ad?.intents.find((i) => i.key === def.machine);
        if (!advertised) {
          console.warn('[Router][event-workflow] the role\'s assistant advertises no intent by the step\'s name; the step fails', { role, machine: def.machine });
          return 'failed';
        }
        return askAnother({ ...args, taker: { botArn: taker.botArn, assistant: takerAssistant }, requesterArn, multiStep: advertised.multiStep === true });
      }
    } else {
      workerArn = one(def.by);
      const id = workerArn ? personIdFromArn(workerArn) : null;
      if (!id) return 'no-worker';
      worker = { id, type: 'user' };
    }
    // A STEP THAT GOES ON ONCE ITS TASK OPENS HAS NO DEADLINE: the run waits on nothing, and the row's expiry bounds the task.
    const deadline = taskStepDeadline(def, ctx.values);
    if (deadline === 'unreadable') {
      console.warn('[Router][event-workflow] a task step\'s deadline names a time the run does not hold; the step fails', { step: args.step });
      return 'failed';
    }
    const { kind, dueAt, deadlineAt } = deadline;
    const workflowRun: WorkflowRunRef = {
      runKey: args.runKey, workflow: args.name, step: args.step, event: ctx.event, botArn: who.botArn,
      ...runIdentity(ctx),
      values: ctx.values, ...(deadlineAt !== undefined ? { deadlineAt } : {}),
      ...runRefEdition(args.edition),
      // THE RUN GOES ON ONCE THE TASK LEAVES ITS FIRST STATE (`continue: opened`, WT18): the task service names that move.
      ...(def.continue === 'opened' ? { continueOn: 'entered' as const } : {}),
      // THE RUN GOES ON ALONGSIDE THE TASK, and its settlement takes the run's end (`releaseHeldEnd`).
      ...(def.continue === 'alongside' ? { holdsEnd: true as const } : {}),
      // A JOIN WAITS ON IT TOO, and its settlement meets that join's record as well as the end's (`meetJoin`).
      ...(def.continue === 'alongside' && args.joined ? { joined: true as const } : {}),
      // ITS SETTLEMENT ENDS THE RUN WHERE IT STANDS (`endsRun`), confirmed first where the run is mid-way (`confirmEnd`).
      ...(def.continue === 'alongside' && def.endsRun ? { endsRun: true as const, ...(def.movesTo ? { movesTo: def.movesTo } : {}), ...(def.confirmEnd ? { confirmEnd: def.confirmEnd } : {}) } : {}),
      ...(def.pinned ? { pinned: true as const } : {}),
      ...(def.decidedBy?.length ? { decidedBy: [...def.decidedBy] } : {}),
      // THE EDGES A CONFIRMED CONNECTOR FACT MAY TAKE (ADR-069 decision 5), carried as the version declared them, so the task service
      // reads the declaration from the task's own row and never from the event.
      ...(def.movedBy && Object.keys(def.movedBy).length ? { movedBy: { ...def.movedBy } } : {}),
      // THE PARTICIPANT ROLE WHOSE HOLDER WORKS IT, carried on the row, so a confirmed fact that replaces that role's holder hands the
      // task to the new one (ADR-069 decision 10) by the row's own declaration, never by the event.
      ...(worker.type === 'user' && taskRole(def.by) ? { heldBy: taskRole(def.by) } : {}),
      ...(deadline.remind ? { remind: deadline.remind } : {}),
      ...(def.fields?.length ? { fields: def.fields } : {}),
    };
    // THE RUN'S VERSION'S OWN MACHINE (ADR-067 stage 2, WT17): the task opens on it and carries it, so a card press, a
    // deadline and the continuation move the task on the steps it opened on, whatever the version serves next.
    // THE STEP TAKES THE TASK WHOSE REOPEN STARTED THIS RUN (`takes: 'reopened'`), of the step's machine: its run reference
    // becomes this run's, so its next ending continues here. A redelivered run finds it taken already.
    if (def.takes === 'reopened') {
      const prior = ctx.reopened?.taskId ? await getTask(ctx.reopened.taskId, ctx.channelArn, { consistent: true }).catch(() => null) : null;
      if (!prior?.workflowRun?.runKey || prior.taskType !== def.machine) return 'failed';
      if (prior.workflowRun.runKey === args.runKey) return 'opened';
      // THE TAKEN TASK KEEPS THIS STEP'S DEADLINE AS AN OPENED ONE DOES: its row is kept past it, and its end is scheduled.
      const keepSeconds = reopenedTaskKeepSeconds(kind, deadlineAt);
      const taken = await takeReopenedTask({
        taskId: prior.taskId, channelArn: ctx.channelArn, fromRunKey: prior.workflowRun.runKey, workflowRun: workflowRun as unknown as Record<string, unknown>,
        ...(keepSeconds !== undefined ? { ttlSeconds: keepSeconds } : {}),
      });
      if (taken) {
        if (deadlineAt !== undefined) await scheduleTaskDeadline(ctx.channelArn, prior.taskId, deadlineAt);
        if (kind === 'remind' && dueAt !== undefined) await scheduleTaskReminder(ctx.channelArn, prior.taskId, 1, dueAt);
        return 'opened';
      }
      const now = await getTask(prior.taskId, ctx.channelArn, { consistent: true }).catch(() => null);
      return now?.workflowRun?.runKey === args.runKey ? 'opened' : 'failed';
    }
    const machineDef = versionDeclaredMachines(machineVersion?.intentPack)?.[def.machine];
    const originConfigId = originConfigIdOf(machineVersion);
    // THE CONVERSATION THAT OPENED THIS ONE, where a workflow did: read from this conversation's own parent link, so the
    // opener reads the open work of the conversations it opened in one query (`openIncidents`).
    const openedFrom = ctx.event === 'conversation-opened' && ctx.values.openedBy === 'workflow'
      ? parentConversationOf((await tryThrice(() => readChannelContext(ctx.channelArn, { consistent: true })))?.parentRef, ctx.channelArn) : undefined;
    const task = await openWorkflowTask({
      channelArn: ctx.channelArn, taskId: eventTaskId(args.runKey, args.step), machine: def.machine,
      ...(machineDef ? { machineDef } : {}), ...(originConfigId ? { originConfigId } : {}),
      ...(deadline.dueBy ? { dueBy: deadline.dueBy } : {}),
      ...(kind !== 'timeout' ? { keepForSeconds: 45 * 24 * 3600 } : {}),
      ...(openedFrom ? { openedFrom } : {}),
      ...(requesterArn ? { requesterArn } : {}), worker,
      assistantId: worker.type === 'assistant' ? worker.id : principalIdFromArn(who.botArn),
      ...(def.visibility ? { visibility: def.visibility } : {}), ...(def.priority ? { priority: def.priority } : {}),
      workflowRun,
    });
    if (!task) return 'failed';
    // THE TASK'S END IS SCHEDULED NOW, on this classification's group (decision 4); a schedule that could not be made is
    // counted and leaves the task to its person and its row's expiry.
    if (deadlineAt !== undefined) await scheduleTaskDeadline(ctx.channelArn, task.taskId, deadlineAt);
    // THE FIRST REMINDER (WT21), on this classification's group; each reminder schedules the next, up to the step's cap.
    if (kind === 'remind' && dueAt !== undefined) await scheduleTaskReminder(ctx.channelArn, task.taskId, 1, dueAt);
    // THE STEP'S OWN NOTICE (WT89), in place of the assignment notice: to the room, or to the person alone where the
    // event's message was private. A drift offer declares what it answers, so it is told apart from an answer.
    if (def.notice) {
      const template = ctx.values.kind === 'redirect' && def.notice.redirect ? def.notice.redirect : def.notice.template;
      const to = ctx.values.private === '1' && ctx.eventPerson ? [ctx.eventPerson] : [];
      const said = await sayWorkflowSend({
        channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, workflow: args.name, event: ctx.event, step: args.step,
        template, values: ctx.values, to, runKey: args.runKey, transitions: args.transitions, variables: who.variables, process: ctx.process,
        ...(args.eventValues ? { eventValues: args.eventValues } : {}),
        ...(ctx.event === 'subject-changed' ? { declare: { kind: 'drift', ...(ctx.values.message ? { answers: ctx.values.message } : {}) } } : {}),
      });
      // A TASK NOBODY WAS TOLD OF IS NOT LEFT OPEN: it is withdrawn, and the step fails.
      if (!said) {
        await cancelForDeadline({ taskId: task.taskId, channelArn: ctx.channelArn }).catch(() => undefined);
        return 'failed';
      }
      return 'opened';
    }
    // THE PERSON WHO HOLDS ITS FIRST STEP IS TOLD, PRIVATELY, AND EMAILED (decision 2).
    if (task.assigneeType === 'user' && task.assigneeId) {
      const holder = [requesterArn, workerArn].find((arn) => arn && personIdFromArn(arn) === task.assigneeId);
      if (holder) {
        const name = await resolveUserName(holder).then((n) => (n === 'there' ? '' : n)).catch(() => '');
        await sayWorkflowSend({
          channelArn: ctx.channelArn, botArn: who.botArn, assistant: who.assistant, workflow: args.name, event: ctx.event, step: args.step,
          template: assignedTemplateFor(def.assigned, !!process.env.MEETING_RUN_FUNCTION) ?? 'workflow-task-assigned', values: { ...ctx.values, ...(name ? { name: workflowMention(name) } : {}) }, to: [holder],
          runKey: args.runKey, transitions: args.transitions, mentions: ['name'], variables: who.variables, process: ctx.process,
          ...(args.eventValues ? { eventValues: args.eventValues } : {}),
          ...(() => { const card = taskCardOf(task, machinesForTask(task)); return card ? { taskCard: card } : {}; })(),
          emailKind: 'task',
        });
      }
    }
    return 'opened';
  } catch (err) {
    console.warn('[Router][event-workflow] a task step could not open its task', { step: args.step, errName: (err as Error)?.name });
    return 'failed';
  }
}


export async function handleTaskNaming(raw: unknown): Promise<{ ran: boolean; reason?: string; moved?: boolean; moveFailed?: boolean }> {
  const r = raw as Partial<TaskNaming> | null;
  if (!r || (r.kind !== 'settled' && r.kind !== 'ready' && r.kind !== 'entered' && r.kind !== 'reopened' && r.kind !== 'notice' && r.kind !== 'request' && r.kind !== 'revise') || typeof r.channelArn !== 'string' || !r.channelArn.includes('/channel/') || typeof r.taskId !== 'string' || !r.taskId) {
    return { ran: false, reason: 'malformed' };
  }
  if ((await resolveChannelClassificationTag(r.channelArn)) !== STATIC_CLASSIFICATION) return { ran: false, reason: 'not this classification' };
  // A SETTLEMENT IS READ AS WRITTEN: it is named straight after the write, and a stale row would read as nothing having settled.
  const task = await getTask(r.taskId, r.channelArn, r.kind === 'settled' ? { consistent: true } : {});
  if (!task) return { ran: false, reason: 'no such task' };
  // A TASK THAT SETTLED OR MOVED ON closes its earlier cards first (`card-close.ts`), as its own assistant, so no surface keeps a
  // button for a choice the task no longer has. A close that fails leaves the card to be refused when pressed, as before.
  if ((r.kind === 'settled' || r.kind === 'notice' || r.kind === 'entered') && task.assistantId) {
    const botArn = botArnFor(appInstanceArnOf(task.channelArn) || '', task.assistantId);
    await closeStaleCards(routerRoleChimeClient, (work) => speakingAs({ botArn, channelArn: task.channelArn, purpose: 'card-close' }, () => work(chimeClient)), chimeClient, task.channelArn, botArn, task)
      .catch((err: unknown) => console.warn('[Router][card-close] stale cards were not closed', { err: (err as Error)?.name }));
  }
  if (r.kind === 'ready') return handleTaskReady(task);
  if (r.kind === 'reopened') return handleTaskReopened(task);
  // A STATE ENTERED WITH A NOTICE IS SAID, and where a person's press entered it, the version's workflow on that press runs beside it.
  if (r.kind === 'notice') {
    const [said, pressed] = await Promise.all([handleStateNotice(task), handleTaskPressed(task)]);
    return said.ran || pressed.ran ? { ran: true } : said;
  }
  if (r.kind === 'request') return handleRequestAwaitingRun(task);
  if (r.kind === 'revise') return handleRevisionRequest(task);
  const machines = machinesForTask(task);
  const initial = task.taskType ? machines[task.taskType]?.initial : undefined;
  const settledMachine = machines[task.taskType ?? ''];
  // THE TASK THAT SETTLED IS READ ON THE MACHINE IT RAN, whichever step of the run opened it (an accepted queued request's
  // own task runs `queued_request`, a request to another assistant runs that assistant's machine).
  const settled = settledMachine ? { settledMachine } : {};
  // ENTERED (WT18): read back, the task is out of the state it opened in, and a run that goes on then goes on once.
  const outOfFirstStep = r.kind === 'entered' && !!initial && !!task.taskState && task.taskState !== initial;
  const outcomeFor = (ref: WorkflowRunRef | undefined) => {
    if (!ref) return undefined;
    if (r.kind === 'entered') return outOfFirstStep && ref.continueOn === 'entered' ? TASK_STEP_OUTCOMES.opened : undefined;
    // A SETTLEMENT CONTINUES ANY RUN STILL AT THE STEP, one that goes on once the work starts included: a task that ended
    // before it left its first step was never named entered. The step's one continuation claim (`continueAfter`) keeps a
    // run that already went on from going on twice.
    return r.kind === 'settled' ? settlementOutcome(task, machines) : undefined;
  };
  // A MEETING'S ACTION ITEM (FR67) belongs to the meeting's summary, which is no workflow, so its settlement continues no run.
  // A RUNBOOK REFRESH (section 8.1) is the platform's too: its settlement continues no run.
  const own = PLATFORM_RUN_NAMES.includes(task.workflowRun?.workflow ?? '') ? undefined : task.workflowRun;
  const ownOutcome = outcomeFor(own);
  // OWNERSHIP IS NEVER BROKEN (WT118): the run that asked for this work is continued on how it ended, and handed nothing it
  // recorded, which is the owning assistant's to share.
  const asker = task.askedBy;
  const askerOutcome = outcomeFor(asker);
  if (!ownOutcome && !askerOutcome) return { ran: false, reason: 'the task names no run, or is still open' };
  // THE SCHEDULE IS NO LONGER NEEDED (decision 4): settled, it would fire, find the task settled and start nothing.
  if (r.kind === 'settled') await deleteTaskDeadline(r.channelArn, task.taskId);
  const results = await Promise.all([
    // A TASK THE RUN WENT ON ALONGSIDE continues no step: its settlement takes the run's end, wherever the run now is.
    own && ownOutcome && own.holdsEnd ? releaseHeldEnd(task.taskId, r.channelArn, ownOutcome, own) : undefined,
    own && ownOutcome && own.holdsEnd && own.joined ? meetJoin(task.taskId, r.channelArn, ownOutcome) : undefined,
    own && ownOutcome && !own.holdsEnd ? continueRunOn(own, ownOutcome, withRecordedRunValues(own.values, task, settledMachine), r.channelArn, task.taskId, settled) : undefined,
    asker && askerOutcome ? continueRunOn(asker, askerOutcome, { ...(asker.values ?? {}) }, r.channelArn, task.taskId, settled) : undefined,
  ]);
  const ran = results.filter((x): x is { ran: boolean; reason?: string; moved?: boolean; moveFailed?: boolean } => !!x);
  return ran.some((x) => x.ran) ? { ran: true, ...(ran.some((x) => x.moved) ? { moved: true } : {}), ...(ran.some((x) => x.moveFailed) ? { moveFailed: true } : {}) } : ran[0] ?? { ran: false };
}


/**
 * A RUN GOES ON FROM THE STEP ITS TASK ENDED (ADR-063 decision 3): an intent's run through its own handler, which reads the
 * run's own task row for everything that identifies it, and an event's run through the event handler.
 */
function continueRunOn(
  run: WorkflowRunRef, outcome: string, values: Record<string, string>, channelArn: string, taskId: string,
  settled: { settledMachine?: TaskStateMachine },
  /** The step a resolve moves the run on to (`movesTo`, O15). */
  moveTo?: string,
): Promise<{ ran: boolean; reason?: string; moved?: boolean; moveFailed?: boolean }> {
  if (run.event === INTENT_TRIGGER) {
    return handleIntentContinuation({
      runKey: run.runKey, workflow: run.workflow, step: run.step, outcome, event: INTENT_TRIGGER,
      channelArn, botArn: run.botArn, values, ...(run.origin ? { origin: run.origin } : {}),
      runTaskId: run.runTaskId ?? taskId,
    }, settled);
  }
  return handleEventContinuation({
    runKey: run.runKey, workflow: run.workflow, step: run.step, outcome, event: run.event as WorkflowEvent,
    channelArn, botArn: run.botArn, values, ...(run.origin ? { origin: run.origin } : {}),
    ...(run.eventPerson ? { eventPerson: run.eventPerson } : {}), ...(run.subject ? { subject: run.subject } : {}),
    ...(run.invitationId ? { invitationId: run.invitationId } : {}), ...(run.alarm ? { alarm: run.alarm as AlarmChange } : {}),
    ...(run.reopened ? { reopened: run.reopened } : {}), ...(run.ruleEvent ? { ruleEvent: run.ruleEvent } : {}), ...(run.meeting ? { meeting: run.meeting } : {}),
    ...(run.process ? { process: run.process } : {}),
  }, { ...settled, ...(moveTo ? { moveTo } : {}) });
}


/**
 * A CONFIRMED CONNECTOR FACT REACHED ITS CONVERSATION (ADR-069 decision 5): where the conversation's version holds a run on facts of
 * this type (`declaresEventWait`), the arrival is recorded on the conversation's record for the type, and a run already held there
 * goes on `onSuccess` through the continuation path every run takes, whose step claim takes it once, so a replayed fact moves
 * it no further. A type no wait declares records and moves nothing. Called only after the router confirmed the fact against the
 * receiver's record and found the conversation through the key it watches.
 */
export async function meetFactWait(
  channelArn: string, detailType: string, declared: boolean,
  deps: { meet?: typeof meetHeldRun; go?: typeof handleEventContinuation; release?: HeldRunRecords['releaseFact']; records?: HeldRunRecords; eventId?: string } = {},
): Promise<'undeclared' | 'recorded' | 'moved' | 'already' | 'failed'> {
  if (!declared || !FACT_DETAIL_TYPE.test(detailType)) return 'undeclared';
  // ONE VENDOR EVENT MEETS ITS WAIT ONCE: a redelivery of one that already met it moves nothing and records nothing.
  const records = deps.records ?? HELD_RUN_RECORDS;
  const seenId = deps.eventId ? factSeenId(detailType, deps.eventId) : undefined;
  if (seenId && await records.read({ waitId: seenId, channelArn }).catch(() => null)) return 'already';
  const seen = async () => { if (seenId) await records.hold({ waitId: seenId, channelArn, continuation: { seen: true } }).catch(() => undefined); };
  const met = await (deps.meet ?? meetHeldRun)(HELD_RUN_RECORDS, factWaitId(detailType), channelArn, WAIT_CAME);
  if ('failed' in met) return 'failed';
  if ('recorded' in met) { await seen(); return 'recorded'; }
  if (met.run.channelArn !== channelArn) return 'failed';
  const out = await (deps.go ?? handleEventContinuation)({ ...(met.run as unknown as EventContinuation), outcome: WAIT_CAME });
  // THE RECORD IS GIVEN BACK once the run it held went on, so the next wait on this type here meets the next fact, not this one.
  if (typeof met.run.runKey === 'string' && typeof met.run.step === 'string') {
    await seen();
    await (deps.release ?? HELD_RUN_RECORDS.releaseFact)?.({ waitId: factWaitId(detailType), channelArn, met: { runKey: met.run.runKey, step: met.run.step } }).catch(() => false);
  }
  return out.ran ? 'moved' : 'already';
}


/**
 * A TASK THE RUN WENT ON ALONGSIDE SETTLED (`continue: 'alongside'`): where the run's end is already held on it, the run ends
 * now, through the continuation path every run takes (its key checked, its end claimed once); where the run has not reached
 * its end, the settlement is recorded, and the run ends as soon as it does.
 */
async function releaseHeldEnd(taskId: string, channelArn: string, outcome: string, run?: WorkflowRunRef): Promise<{ ran: boolean; reason?: string }> {
  const met = await meetHeldRun(HELD_RUN_RECORDS, alongsideEndWaitId(taskId), channelArn, outcome);
  if ('failed' in met) {
    console.error('[Router][event-workflow] a task the run went on alongside settled and its end could not be recorded', { classification: STATIC_CLASSIFICATION });
    return { ran: false, reason: 'the end could not be recorded' };
  }
  // A TASK WHOSE SETTLEMENT ENDS THE RUN (`endsRun`) ends it where it stands; any other is recorded, and the run ends when it
  // reaches its end.
  // A SUCCESS THAT MOVES THE RUN ON (`movesTo`, O15) moves it; any other settlement of such a task ends it as `endsRun` does.
  if ('recorded' in met) {
    if (!run?.endsRun) return { ran: false, reason: 'the run has not reached its end' };
    return run.movesTo && taskOutcomeOf(outcome).edge === 'success' ? moveRunOn(run, channelArn, taskId, outcome) : endRunWhereItStands(run, channelArn, taskId, outcome);
  }
  if (met.run.channelArn !== channelArn) return { ran: false, reason: 'the held run is another conversation\'s' };
  // A RESOLVE THAT MOVES THE RUN ON moves it from its held end too: the runbook may have finished before it (O15).
  if (run?.endsRun && run.movesTo && taskOutcomeOf(outcome).edge === 'success') return moveRunOn(run, channelArn, taskId, outcome);
  // THE RUN ENDS BY HOW ITS TASK ENDED, which its end tells the conversation that opened it (`runEnding`), once every other
  // task it went on alongside has settled: the release names this one, so the end holds on any other still open.
  const held = met.run as unknown as EventContinuation;
  return handleEventContinuation({ ...held, outcome, ...(run?.step ? { transitions: [...(held.transitions ?? []), { step: run.step, outcome: ALONGSIDE_RELEASED }] } : {}) });
}


/**
 * A TASK A JOIN WAITS ON SETTLED (`wait: { join }`): where the join already holds on it, the run is handed back with how it
 * settled, through the continuation path every run takes (its key checked, the part claimed once); where the join has not
 * been reached, the settlement is recorded, and the join reads it when it comes.
 */
async function meetJoin(taskId: string, channelArn: string, outcome: string): Promise<{ ran: boolean; reason?: string }> {
  const met = await meetHeldRun(HELD_RUN_RECORDS, joinPartWaitId(taskId), channelArn, outcome);
  if ('failed' in met) {
    console.error('[Router][event-workflow] a task a join waits on settled and its ending could not be recorded; the deadline of the join continues it', { classification: STATIC_CLASSIFICATION });
    return { ran: false, reason: 'the ending could not be recorded' };
  }
  if (!('run' in met)) return { ran: false, reason: 'the join has not been reached' };
  if (met.run.channelArn !== channelArn) return { ran: false, reason: 'the held run is in another conversation' };
  return handleEventContinuation({ ...(met.run as unknown as EventContinuation), outcome });
}


/**
 * A TASK THAT ENDS ITS RUN SETTLED WHILE THE RUN WAS MID-WAY (`endsRun`): the run ends now, on its
 * success terminal, through the continuation path every run takes (its key checked, its end claimed once, its one archive
 * fact, WT62), and its end tells the conversation that opened this one how it ended, which is how the task ended
 * (`runEnding`). Its end claimed, the run's open tasks are cancelled with the run's end as their reason, so none is left
 * pending and none of their settlements continues it.
 */
async function endRunWhereItStands(run: WorkflowRunRef, channelArn: string, taskId: string, outcome: string): Promise<{ ran: boolean; reason?: string }> {
  const assistant = await assistantOfBot(run.botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { ran: false, reason: assistant.reason };
  const served = await runOriginVersion(assistant.profile.name, channelArn, run.origin);
  const wf = workflowFor(served?.version.eventWorkflows, run.workflow);
  const terminal = wf ? endingTerminal(wf) : undefined;
  if (!wf || !terminal) return { ran: false, reason: 'the run declares no end' };
  const ended = await continueRunOn({ ...run, step: terminal }, outcome, { ...(run.values ?? {}) }, channelArn, taskId, {});
  // THE TASK THAT ENDED THE RUN IS NAMED, so a cancellation a connector fact caused is archived with that fact as its cause.
  const cancelled = await endRunTasks(channelArn, run.runKey, { settledBy: taskId });
  if (!cancelled) console.error('[Router][event-workflow] a run that ended mid-way could not cancel its open tasks', { classification: STATIC_CLASSIFICATION });
  else console.log('[Router][event-workflow] a run ended mid-way and cancelled its open tasks', { workflow: run.workflow, cancelled: cancelled.length });
  return ended;
}


/**
 * A RESOLVE THAT MOVES THE RUN ON (DESIGN-PROCESSES O15): the steps the run waits at are claimed first, so the cancellation of
 * their tasks continues nothing; then the run's open tasks are cancelled with the run's end as their reason, except those it
 * went on alongside (the investigation), and the run goes on at `movesTo`, once, through the continuation path every run takes.
 */
async function moveRunOn(run: WorkflowRunRef, channelArn: string, taskId: string, outcome: string): Promise<{ ran: boolean; reason?: string }> {
  // ONLY A WORKFLOW RUN'S OWN TASKS ARE READ: a runbook refresh and a meeting's action item are the platform's, and no run waits on them.
  for (const id of (await workflowTasksOf(channelArn, { skipMachines: PLATFORM_RUN_MACHINES }).catch(() => [])) ?? []) {
    const r = (await getTask(id, channelArn).catch(() => null))?.workflowRun;
    if (r?.runKey === run.runKey && !r.holdsEnd && r.step) await claimEventStep({ runKey: run.runKey, channelArn, step: continuationClaim(r.step), outcome: 'moved' }).catch(() => false);
  }
  const cancelled = await endRunTasks(channelArn, run.runKey, { keepAlongside: true, settledBy: taskId });
  if (!cancelled) console.error('[Router][event-workflow] a run moved on and could not cancel its open tasks', { classification: STATIC_CLASSIFICATION });
  const moved = await continueRunOn(run, outcome, { ...(run.values ?? {}) }, channelArn, taskId, {}, run.movesTo);
  // THE CONVERSATION THAT OPENED THIS ONE STOPS WAITING ON IT AT THE RESOLVE (DESIGN-PROCESSES O19, O24): its wait goes on as a
  // success, which says nothing there, since the run's own `tell-team` step has just said "resolved". So a resolved incident
  // counts as open there no longer (`openIncidents`) while its run goes on to the review, and the run's end, told again,
  // finds that wait already gone on and says nothing more.
  if (run.event === 'conversation-opened' && run.values?.openedBy === 'workflow') await tellOpener(channelArn, 'success');
  return moved;
}


/**
 * A CONVERSATION A WORKFLOW OPENED TELLS THE ONE THAT OPENED IT THAT ITS RUN ENDED (`wait: { child: 'ended' }`), through the
 * parent link its own row records. Where the opener's run already waits, it goes on now; where it has not reached its wait,
 * the ending is recorded, and its wait goes on as soon as it comes. How the run ended goes with it (`childEndedOutcome`), so
 * the opener is told whether it succeeded or why not. A read or a record that fails is tried again; one that keeps failing
 * leaves the opener's wait to its one-shot backstop. Never throws: the opener's run is the opener's.
 */
async function tellOpener(childArn: string, ending: ChildEnding): Promise<void> {
  try {
    const row = await tryThrice(() => readChannelContext(childArn, { consistent: true }));
    const parent = parentConversationOf(row?.parentRef, childArn);
    if (!parent) {
      console.warn('[Router][event-workflow] a conversation a workflow opened records no conversation that opened it; nobody is told its run ended');
      return;
    }
    const outcome = childEndedOutcome(ending);
    const met = await tryThrice(async () => {
      const m = await meetHeldRun(HELD_RUN_RECORDS, childEndWaitId(childArn), parent, outcome);
      if ('failed' in m) throw new Error('the end of a run its opener waits on could not be recorded');
      return m;
    });
    if (!('run' in met) || met.run.channelArn !== parent) return;
    await handleEventContinuation({ ...(met.run as unknown as EventContinuation), outcome });
  } catch (err) {
    console.error('[Router][event-workflow] the opener could not be told its child\'s run ended; its wait\'s backstop continues it', { errName: (err as Error)?.name, classification: STATIC_CLASSIFICATION });
  }
}


/**
 * A RUN HANDED BACK AFTER ITS AGENT STEP (ADR-061 decision 5), verified before it continues: the conversation is
 * this router's classification, the workflow and the step are a platform workflow's agent step on the event named,
 * and the assistant is one of this classification's. The run key is recomputed from those, never taken from the
 * payload, and the continuation is claimed once, so a redelivered hand-back or one for a finished run posts nothing.
 */
export async function handleEventContinuation(req: EventContinuation, opts: { settledMachine?: TaskStateMachine; moveTo?: string } = {}): Promise<{ ran: boolean; reason?: string; moved?: boolean; moveFailed?: boolean }> {
  if (req?.event === INTENT_TRIGGER) return handleIntentContinuation(req, opts);
  const refuse = (reason: string) => {
    console.warn('[Router][event] continuation refused', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const channelArn = str(req?.channelArn);
  const botArn = str(req?.botArn);
  if (!channelArn || !botArn || !str(req?.workflow) || !str(req?.step)) return refuse('malformed');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  // THE RUN GOES ON WHERE IT STARTED (ADR-067 stage 2, WT17): the version it recorded, read by its parameter version when
  // the one served now is another, so an activation since never strands a run on a step its new version lacks.
  const served = await runOriginVersion(assistant.profile.name, channelArn, req.origin);
  const wf = workflowFor(served?.version.eventWorkflows, str(req.workflow));
  // AN AGENT STEP THE PROCESSOR COMPLETED, OR A TASK STEP WHOSE TASK SETTLED (ADR-063 decision 3).
  // AN AGENT STEP THE PROCESSOR COMPLETED, A TASK STEP WHOSE TASK SETTLED, OR A WAIT THAT CAME DUE (WT20).
  if (!wf || wf.on !== req.event || !continuableStep(wf, str(req.step))) return refuse('no such agent, task, wait, open or held end step');
  const person = (v: unknown) => (typeof v === 'string' && isPersonArn(v) ? v : undefined);
  // A RUN ITS TRIGGER STARTED FINISHES: whether the alarm, rule or watched key that started it is
  // still attached is checked before a run starts, never on its continuation, so detaching a trigger stops new runs and an
  // open incident still reaches its end and tells the conversation that opened it. The continuation is still claimed
  // once on a run key recomputed here, so nothing continues a run that never started.
  const alarm = wf.on === 'alarm-state-changed' ? alarmChangeOf(req.alarm) : undefined;
  if (wf.on === 'alarm-state-changed' && !alarm) return refuse('the run names no alarm');
  // A REOPEN'S RUN reads the task that reopened, from its row: its requester and its visibility (WT111).
  // A PRESS'S RUN reads the pressed task the same way: its run is keyed by the task and the entry its press made.
  const taskEvent = wf.on === 'task-reopened' || wf.on === TASK_PRESSED;
  const reopenedTask = taskEvent && req.reopened?.taskId ? await getTask(req.reopened.taskId, channelArn) : undefined;
  if (taskEvent && !reopenedTask) return refuse('the reopened or pressed task is not readable');
  // A RULE'S RUN GOES ON ONLY WHILE ITS ROOM STILL NAMES THE RULE, read again from the room's own tags.
  const reqWatch = req.ruleEvent?.watch;
  const watch = reqWatch && typeof reqWatch.kind === 'string' && refId(reqWatch.key) ? { kind: reqWatch.kind, key: refId(reqWatch.key) as string } : undefined;
  // A CONNECTOR FACT'S RECORD, carried as the run's start computed it from the receiver's record, so the continuation's key is the same.
  const reqFact = req.ruleEvent?.fact;
  // A WATCHED RUN'S VENDOR EVENT IS PART OF ITS KEY, so one carried altered continues no run; its time is kept only in its own shape.
  const factEvent = typeof reqFact?.eventId === 'string' && /^[\x21-\x7e]{1,256}$/.test(reqFact.eventId) ? reqFact.eventId : undefined;
  const factAt = typeof reqFact?.at === 'string' && reqFact.at.length <= 40 && Number.isFinite(Date.parse(reqFact.at)) ? reqFact.at : undefined;
  const fact = reqFact && typeof reqFact.connector === 'string' && /^[A-Za-z0-9._:@-]{1,128}$/.test(reqFact.connector) && refId(reqFact.record)
    ? { connector: reqFact.connector, record: refId(reqFact.record) as string, ...(factEvent ? { eventId: factEvent } : {}), ...(factAt ? { at: factAt } : {}) } : undefined;
  const ruleEvent = wf.on === 'event-received' && req.ruleEvent && typeof req.ruleEvent.rule === 'string'
    ? { rule: req.ruleEvent.rule, window: Number(req.ruleEvent.window), ...(watch ? { watch } : {}), ...(fact ? { fact } : {}) } : undefined;
  if (wf.on === 'event-received' && !ruleEvent) return refuse('the run names no rule');
  // A MEETING'S RUN names its meeting, which its natural key is computed from again.
  const meeting = isMeetingEvent(wf.on) && isMeetingId(req.meeting?.meetingId) ? { meetingId: req.meeting!.meetingId } : undefined;
  const naturalKey = runNaturalKey(wf.on, channelArn, {
    eventPerson: person(req.eventPerson), invitationId: str(req.invitationId), alarm, ruleEvent, subjectMessageId: str(req.values?.message), meetingId: meeting?.meetingId,
    ...(reopenedTask ? { reopened: { taskId: reopenedTask.taskId, n: Number(req.reopened?.n) } } : {}),
  });
  if (!naturalKey) return refuse('the run names no person');
  const runKey = eventRunKey(wf.on, naturalKey, assistant.profile.name);
  if (str(req.runKey) !== runKey) return refuse('the run key does not match the run');
  // AN INVITATION'S RUN IS VERIFIED AGAIN BEFORE IT GOES ON: its people come from its record, never from the hand-back,
  // and an invitation revoked, redeemed or expired since the run started continues nothing.
  const invitation = isInvitationEvent(wf.on) ? await verifyInvitationEvent(channelArn, str(req.invitationId)) : undefined;
  if (invitation && 'refused' in invitation) return refuse(`the invitation is ${invitation.refused}`);
  const values = Object.fromEntries(Object.entries(req.values ?? {}).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v).slice(0, CONTINUED_VALUE_MAX)]));
  // AN OPENED CONVERSATION A JOIN WAITS ON IS KEPT BY ITS STEP (`openedLinkValue`): a later open step's hand-back replaces the
  // run's one link, so the join finds each part's conversation by the step that opened it.
  if (str(req.outcome) === OPEN_STEP_OPENED && values[CHILD_LINK_VALUE] && joinedSteps(wf).includes(str(req.step))) values[openedLinkValue(str(req.step))] = values[CHILD_LINK_VALUE];
  const base: EventRunContext = invitation
    ? { event: wf.on, channelArn, eventPerson: invitation.record.personArn, invitationId: invitation.record.invitationId, inviter: invitation.record.inviterArn, values }
    : reopenedTask
      ? {
        event: wf.on, channelArn, values, reopened: { taskId: reopenedTask.taskId, n: Number(req.reopened?.n) },
        privateRun: wf.on === TASK_PRESSED ? pressIsPrivate(reopenedTask) : isPrivateVisibility(reopenedTask.visibility),
        ...(reopenedTask.userArn?.includes('/user/') ? { eventPerson: reopenedTask.userArn, requester: reopenedTask.userArn } : {}),
      }
      : {
        event: wf.on, channelArn, eventPerson: person(req.eventPerson), subject: person(req.subject), values, ...(alarm ? { alarm } : {}), ...(ruleEvent ? { ruleEvent } : {}), ...(meeting ? { meeting } : {}),
        // A PRIVATE MESSAGE'S SUBJECT CHANGE STAYS PRIVATE AFTER IT GOES ON, as it was when it started (decision 8).
        ...(wf.on === 'subject-changed' && values.private === '1' && person(req.eventPerson) ? { privateRun: true, requester: person(req.eventPerson) } : {}),
      };
  // THE RUN'S PROCESS GOES ON WITH IT, as it started (P2): kept only where every part has its shape.
  // A REOPEN'S RUN STAYS ONE ON EVERY CONTINUATION: the stored record never carries `reopen`, so it is derived from the event again.
  const runProc = runProcessOf(req.process);
  if (runProc) base.process = wf.on === 'task-reopened' ? { ...runProc, reopen: true } : runProc;
  const invitationReason = invitation?.record.reason;
  const invitationRole = invitation?.record.participantRole;
  // The participant shape is re-read at the join only when a condition names a fact about its subject.
  const subjectNamed = [...conditionSources(wf, served?.version.variables)].some((s) => s.startsWith('person:'));
  const participants = wf.on === 'assistant-joined' && subjectNamed ? (await resolveParticipants(channelArn, botArn).catch(() => undefined))?.ctx : undefined;
  // THE STEPS AFTER IT ADDRESS ROLES AS THE RUN'S FIRST STEPS DID: the holdings are read again, from the row, now.
  const held: RouterGateHeld = {
    ...(participants ? { participants } : {}), ...(invitationReason ? { invitationReason } : {}), ...(invitationRole ? { invitationRole } : {}),
    ...(invitation ? { invitationPrompt: invitationPromptOf(invitation.record) } : {}),
  };
  const roles = await participantRolesForRun(str(req.workflow), wf, base, { botArn, variables: served?.version.variables }, held);
  const withRoles: EventRunContext = roles.roles ? { ...base, roles: roles.roles, roleSaidInRoom: roles.saidInRoom, ...(roles.deciding ? { decidingRoles: roles.deciding } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) } : base;
  const ctx: EventRunContext = { ...withRoles, gate: await routerGate(wf, withRoles, served?.version.variables, { ...held, ...(roles.members ? { members: roles.members } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) }) };
  const transitions: EventTransition[] = (Array.isArray(req.transitions) ? req.transitions : [])
    .filter((t) => t && typeof t.step === 'string' && typeof t.outcome === 'string').slice(-34); // A run's 32 steps and the marks a continuation adds (WT129).
  const runner = runnerOf(botArn, assistant.profile.name, served);
  const deps = withRunbook(eventRunDeps(str(req.workflow), ctx, runner, runKey, undefined, invitationReason, invitationRole, held.invitationPrompt), wf, str(req.workflow), ctx, runner, runKey);
  // A ROLE'S HOLDER REPLACED BY A CONFIRMED FACT (ADR-069 decision 10) HANDS THE TASKS THAT ROLE WORKS TO THE NEW HOLDER before the run
  // goes on, to the person the conversation's own row records that fact made the holder, never a person the hand-back names. A
  // hand that could not be asked throws, so the hand-back is delivered again; each task moves once per vendor event.
  const replaced = wf.states[str(req.step)]?.add;
  if (replaced?.replaces && str(req.outcome) === ADD_STEP_ADDED && ruleEvent?.fact?.eventId) {
    const handed = await handReplacedRoleTasks({ channelArn, role: replaced.role, connector: ruleEvent.fact.connector, eventId: ruleEvent.fact.eventId, detailType: values.detailType ?? '' });
    if (handed === 'failed') throw new Error('the tasks a replaced role works could not be handed to its new holder; the hand-back is delivered again');
  }
  // A RESOLVE THAT MOVES THE RUN ON (O15): only the step that declares it, to the step it names, and once.
  const moving = opts.moveTo && wf.states[str(req.step)]?.task?.movesTo === opts.moveTo ? opts.moveTo : undefined;
  const out = moving
    ? (await deps.claimStep(`moved#${str(req.step)}`, str(req.outcome)).catch(() => false)
      ? await runEventWorkflow(str(req.workflow), wf, ctx, deps, { from: moving, transitions: [...transitions, { step: str(req.step), outcome: str(req.outcome) }] })
      : { ran: false, steps: [] })
    : await continueAfter(str(req.workflow), wf, ctx, { step: str(req.step), outcome: str(req.outcome), transitions, ...(opts.settledMachine ? { machine: opts.settledMachine } : {}) },
      deps,
      // THE MACHINES ITS CONDITIONS READ ARE ITS VERSION'S (ADR-067 stage 2), so `task:state` names a state that version declares.
      served?.version ? machinesForVersion(served.version) : taskStateMachines());
  await deps.flushRunbook();
  // THE CONNECTED AGENT'S OWN LEG (CC11), once the add step's hand-back says the agent was added: only for a contact this
  // conversation watches, and once per run (the step's own claim), so a redelivered hand-back dials nothing twice.
  const stepDef = wf.states[str(req.step)];
  const contactId = ruleEvent?.watch?.kind === CONTACT_WATCH_KIND ? ruleEvent.watch.key : undefined;
  if (stepDef?.add && str(req.outcome) === ADD_STEP_ADDED && contactId && process.env.TWILIO_CALLS
    && await deps.claimStep(`agent-leg#${str(req.step)}`, 'asked').catch(() => false)) {
    await connectAgentLeg(
      { room: channelArn, contactId, detailType: values.detailType ?? '', agentArn: ctx.eventPerson },
      agentLegGateDeps({ role: stepDef.add.role, botArn, send: () => deps.send({ template: CALL_AGENT_NO_LEG, values: {}, to: [], step: str(req.step), transitions: [...transitions] }).then(() => undefined) }),
    ).catch((err) => console.warn('[Router][call] the agent\'s leg could not be placed', { errName: (err as Error)?.name }));
  }
  // WHETHER A MOVE IT TOOK STOOD, from its own steps, which the answer to an offer reports to the person (WT90). A run that
  // waits before its move has failed nothing: the move is still to come.
  const moves = out.steps.filter((st) => wf.states[st.step]?.open?.mode === 'move');
  const moved = moves.some((st) => st.outcome === OPEN_STEP_OPENED);
  return { ran: out.ran, ...(moved ? { moved: true } : {}), ...(moves.length && !moved ? { moveFailed: true } : {}) };
}


/**
 * AN INTENT'S RUN GOES ON (ADR-067 decision 1, stage 3), after its task settled or one of its agent steps answered.
 *
 * EVERYTHING THAT SAYS WHOSE RUN THIS IS COMES FROM THE RUN'S OWN TASK ROW, never from the hand-back: the person who asked
 * (`userArn`), the correlation id the run is keyed by, and whether the request is private. A hand-back whose run key is
 * not the one that row computes continues nothing. The run goes on on the version it started on, under the step's
 * continuation claim, so it goes on once.
 */
export async function handleIntentContinuation(req: EventContinuation, opts: { settledMachine?: TaskStateMachine } = {}): Promise<{ ran: boolean; reason?: string }> {
  const refuse = (reason: string) => {
    console.warn('[Router][intent-run] continuation refused', { reason, classification: STATIC_CLASSIFICATION });
    return { ran: false, reason };
  };
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const channelArn = str(req?.channelArn);
  const botArn = str(req?.botArn);
  if (!channelArn || !botArn || !str(req?.workflow) || !str(req?.step) || !str(req?.runTaskId)) return refuse('malformed');
  if ((await resolveChannelClassificationTag(channelArn)) !== STATIC_CLASSIFICATION) return refuse('not this classification');
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return refuse(assistant.reason);
  const own = await getTask(str(req.runTaskId), channelArn);
  // A RUN ANOTHER ASSISTANT'S RUN ASKED FOR (WT118) is keyed by that asking run and its step, and has no person behind it.
  const asked = own?.askedBy?.runKey && own.askedBy.step ? askedRunCorrelation(own.askedBy) : undefined;
  if (!own || (!asked && (!own.correlationId || !own.userArn))) return refuse('the run\'s own task is not readable');
  // THE RUN'S KEY, AS ITS OWN ROW COMPUTES IT: the turn's correlation id where the router's turn opened the request's task,
  // the request's own message where no turn did (an accepted queued request, a request opened mid-task, WT115, WT106), or
  // the asking run's step where another assistant asked.
  const ids = [...(own.correlationId ? [own.correlationId] : []), ...(own.userMessageId ? [own.userMessageId] : []), ...(asked ? [asked] : [])];
  const runKey = str(req.runKey);
  const keyedBy = ids.find((id) => intentRunKey(id, assistant.profile.name) === runKey);
  if (!keyedBy || own.workflowRun?.runKey !== runKey) return refuse('the run key does not match the run\'s own task');
  const served = await runOriginVersion(assistant.profile.name, channelArn, req.origin);
  const declared = served?.version.intentWorkflows?.[str(req.workflow)] ?? (asked && served ? canonicalIntentWorkflow(str(req.workflow)) : undefined);
  if (!declared) return refuse('the version declares no workflow for the intent');
  const wf = asRun(declared);
  if (!continuableStep(wf, str(req.step))) return refuse('no such agent, task, wait, open or held end step');
  const values = Object.fromEntries(Object.entries(req.values ?? {}).filter(([, v]) => typeof v === 'string').map(([k, v]) => [k, String(v).slice(0, CONTINUED_VALUE_MAX)]));
  // THE RUN'S PROCESS GOES ON WITH IT (P2), read from the run's own task row, never from the hand-back, so its end records it.
  const ownProcess = runProcessOf(own.workflowRun?.process);
  // The run goes on under the id it was keyed by, so one run's records carry one correlation id.
  const base: EventRunContext = {
    event: INTENT_TRIGGER, channelArn, ...(own.userArn?.includes('/user/') ? { requester: own.userArn } : {}), values, correlationId: keyedBy,
    runTaskId: own.taskId, privateRun: isPrivateVisibility(own.visibility), trigger: own.workflowRun?.trigger ?? (asked ? 'assistant' : 'person'),
    // THE CHAIN OF REQUESTS rides the run's own task, so a request made after the task settles is bounded as one made before.
    ...(own.workflowRun?.askChain?.length ? { askChain: own.workflowRun.askChain } : {}),
    ...(ownProcess ? { process: ownProcess } : {}),
  };
  const who = runnerOf(botArn, assistant.profile.name, served);
  const roles = await participantRolesForRun(str(req.workflow), wf, base, who, {});
  const withRoles: EventRunContext = roles.roles ? { ...base, roles: roles.roles, roleSaidInRoom: roles.saidInRoom, ...(roles.deciding ? { decidingRoles: roles.deciding } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) } : base;
  const ctx: EventRunContext = { ...withRoles, gate: await routerGate(wf, withRoles, served?.version.variables, { ...(roles.members ? { members: roles.members } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) }) };
  const transitions: EventTransition[] = (Array.isArray(req.transitions) ? req.transitions : [])
    .filter((t) => t && typeof t.step === 'string' && typeof t.outcome === 'string').slice(-34); // A run's 32 steps and the marks a continuation adds (WT129).
  const deps = withRunbook(eventRunDeps(str(req.workflow), ctx, who, runKey, roles.members), wf, str(req.workflow), ctx, who, runKey);
  const out = await continueAfter(str(req.workflow), wf, ctx, { step: str(req.step), outcome: str(req.outcome), transitions, ...(opts.settledMachine ? { machine: opts.settledMachine } : {}) },
    deps,
    served?.version ? machinesForVersion(served.version) : taskStateMachines());
  await deps.flushRunbook();
  return { ran: out.ran };
}


async function handleStateNotice(task: Task): Promise<{ ran: boolean; reason?: string }> {
  const state = task.taskState;
  const notice = task.taskType && state ? machinesForTask(task)[task.taskType]?.states[state]?.notice : undefined;
  if (!notice || !state || !task.assistantId) return { ran: false, reason: 'no notice on the state' };
  const app = appInstanceArnOf(task.channelArn) || '';
  const botArn = botArnFor(app, task.assistantId);
  const audience = await stateNoticeAudience(task, notice, app, botArn);
  if (audience.reason) return { ran: false, reason: audience.reason };
  // A TASK'S FIRST STATE IS TOLD BY ITS ASSIGNMENT: its notice is said when the task returns there, never when it opens.
  const entries = entrySequenceOf(task.stateHistory, state);
  if (entries === 0 && machinesForTask(task)[task.taskType ?? '']?.initial === state) return { ran: false, reason: 'the task opened here, and its assignment told it' };
  const entry = actionRunKey(state, entries);
  // SAID UNDER THE TASK'S OWN RUN and claimed on a key of its own (`stateNoticeRun`), so a process's runs are runs that end.
  const at = stateNoticeRun(task, state);
  // THE ASSISTANT IS RESOLVED BEFORE THE CLAIM, so one that may not say it here spends no entry's notice.
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { ran: false, reason: assistant.reason };
  if (!(await claimEventStep({ runKey: at.claimKey, channelArn: task.channelArn, step: entry, outcome: 'posted' }).catch(() => false))) {
    return { ran: false, reason: 'already said' };
  }
  // In the version the task's run started on, where it has one, as every step of that run is said.
  const served = await runOriginVersion(assistant.profile.name, task.channelArn, task.workflowRun?.origin);
  // A TASK THE RUN'S END WAITS ON NAMES THE RUN'S STEPS STILL OPEN (`steps`), by their labels, read from the run's own claims.
  const run = task.workflowRun;
  const runWf = run?.holdsEnd && run.event !== INTENT_TRIGGER ? workflowFor(served?.version.eventWorkflows, run.workflow) : undefined;
  const standing = runWf && run ? await standingOf(runWf, run.runKey, task.channelArn) : null;
  const steps = standing ? [...standing.current, ...standing.next].join(', ') : '';
  // THE PERSON THE STATE AWAITS IS HANDED ITS CHOICES with its notice, on the card only they may press.
  const card = notice.to === 'worker' ? taskCardOf(task, machinesForTask(task)) : undefined;
  const said = await sayWorkflowSend({
    channelArn: task.channelArn, botArn, assistant: assistant.profile.name, workflow: at.workflow,
    event: (run?.event as WorkflowEvent | undefined) ?? INTENT_TRIGGER, step: at.step,
    template: notice.template, values: { ...(run?.values ?? {}), ...(steps ? { steps } : {}) }, to: audience.to, runKey: at.runKey, transitions: [], variables: served?.version.variables,
    ...(at.process ? { process: at.process } : {}), ...(at.edition ? { edition: at.edition } : {}),
    ...(card ? { taskCard: card } : {}),
    // AN EMAILED UPDATE IS THE WRITTEN TEXT, so the message that carries the directive is the one the router posts.
    ...(notice.email ? { emailKind: 'conversation' as const, emailRoom: notice.to === 'room', fallback: true } : {}),
  });
  return { ran: said };
}


/**
 * A PERSON PRESSED A TASK INTO A STATE (`task-pressed`): the version's workflow naming the task's machine and that state runs once for
 * this entry, beside the run that holds the task, which it never moves. Only a person's own press counts: the task's last entry is
 * the move into this state and names who pressed it (`pressedBy`, which the press path alone writes) and no connector fact, so what
 * a vendor already did is never sent back to it, and a deadline's or an assistant's move runs nothing. The run takes the values of
 * the run that opened the task (an incident's watched key), on the version that run started on.
 */
async function handleTaskPressed(task: Task): Promise<{ ran: boolean; reason?: string }> {
  if (!task.assistantId) return { ran: false, reason: 'the task names no assistant' };
  const press = pressOf(task);
  if (!press) return { ran: false, reason: 'the state was not entered by a person\'s press' };
  const botArn = botArnFor(appInstanceArnOf(task.channelArn) || '', task.assistantId);
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { ran: false, reason: assistant.reason };
  const served = await runOriginVersion(assistant.profile.name, task.channelArn, task.workflowRun?.origin);
  const declared = declaredWorkflowOn(served?.version.eventWorkflows, TASK_PRESSED, press.presses);
  if (!declared) return { ran: false, reason: 'no workflow' };
  const ctx: EventRunContext = {
    event: TASK_PRESSED, channelArn: task.channelArn, values: { ...(task.workflowRun?.values ?? {}) },
    reopened: { taskId: press.taskId, n: press.n },
    privateRun: pressIsPrivate(task),
  };
  return runWorkflowFor(declared.name, declared.workflow, ctx, runnerOf(botArn, assistant.profile.name, served));
}


/**
 * A FINISHED TASK WAS REOPENED (ADR-067 decision 2, WT104): the task's own assistant runs the workflow its version declares
 * on `task-reopened`, once per reopen. Read back from the row: the task is open again, and the nth reopen is the number
 * of times its history leaves an ending. The run's person is the task's requester, and it takes the task's visibility
 * (WT111), so a private task's run reaches no one but them.
 */
async function handleTaskReopened(task: Task): Promise<{ ran: boolean; reason?: string }> {
  if (!task.assistantId) return { ran: false, reason: 'the task names no assistant' };
  const machine = machinesForTask(task)[task.taskType ?? ''];
  const ending = (state: unknown) => typeof state === 'string' && machine?.states[state]?.transitions.length === 0;
  const n = (task.stateHistory ?? []).filter((e) => e && ending(e.from) && !ending(e.to)).length;
  if (!n || ending(task.taskState)) return { ran: false, reason: 'the task is not reopened' };
  const botArn = botArnFor(appInstanceArnOf(task.channelArn) || '', task.assistantId);
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { ran: false, reason: assistant.reason };
  const served = await servedWelcomeVersion(assistant.profile.name, task.channelArn).catch(() => undefined);
  const declared = declaredWorkflowOn(served?.version.eventWorkflows, 'task-reopened', task.taskType);
  if (!declared) return { ran: false, reason: 'no workflow' };
  // THE RUN THAT HOLDS THE REOPENED TASK IS SUPERSEDED, whichever step took it: the incident's own run, whose resolve moved it
  // on (`endsRun`), or an earlier reopen's run, whose step took the task. It ends now, so nothing it went on to (a review) goes
  // on, and its open tasks are cancelled except those it went on alongside (an investigation) and this task, which the reopen
  // run then takes (`takes: 'reopened'`), its next ending going on from there.
  const from = task.workflowRun;
  if (from?.runKey) {
    const ended = await claimEventStep({ runKey: from.runKey, channelArn: task.channelArn, step: RUN_END_CLAIM, outcome: 'reopened' }).catch(() => false);
    // ITS END IS RECORDED, as handed on to the reopen (`reopened`), so its process waits on the reopen's run alone and is never
    // read as open for a run that will not end on its own. Its success is the reopen's to decide.
    if (ended) {
      await recordRunEnded({
        // NAMED AS ITS START NAMED IT: a run a hand-off started is `handoff:<process>.<name>` at both ends.
        channelArn: task.channelArn, runKey: from.runKey, workflow: from.workflow,
        trigger: runProcessOf(from.process)?.received ? `handoff:${runProcessOf(from.process)!.received}` : from.event, disposition: 'success',
        steps: [{ step: from.step, outcome: 'reopened' }], ...(from.origin ? { originConfigId: from.origin.configId } : {}),
        ...processFactFields(runProcessOf(from.process)),
      }).catch((err) => console.warn('[Router][event-workflow] a reopened run\'s end could not be recorded', { errName: (err as Error)?.name }));
    }
    const cancelled = await endRunTasks(task.channelArn, from.runKey, { keepAlongside: true, keepTaskId: task.taskId });
    console.log('[Router][event-workflow] a reopen ended what its run went on to', { workflow: from.workflow, endClaimed: ended, cancelled: cancelled?.length ?? null });
  }
  const requester = task.userArn?.includes('/user/') ? task.userArn : undefined;
  const ctx: EventRunContext = {
    // THE REOPEN RUN SAYS WHAT ITS TASK'S RUN SAID (its label, where it was opened from), from that run's own values.
    event: 'task-reopened', channelArn: task.channelArn, values: { ...(from?.values ?? {}) },
    ...(requester ? { eventPerson: requester, requester } : {}),
    privateRun: isPrivateVisibility(task.visibility),
    reopened: { taskId: task.taskId, n },
    // THE REOPEN IS PART OF THE PROCESS IT REOPENS (SPEC-PROCESSES P15): the process of the run that held the task, read from that
    // run's own record on the task, where this version serves the reopen's workflow in it. The process then ends where this run ends.
    ...(reopenedProcess(from?.process, served?.version.processes, declared.name) ? { process: reopenedProcess(from?.process, served?.version.processes, declared.name)! } : {}),
  };
  return runWorkflowFor(declared.name, declared.workflow, ctx, runnerOf(botArn, assistant.profile.name, served));
}


/**
 * A REQUEST WHOSE TASK NO ROUTER TURN OPENED STARTS ITS INTENT'S WORKFLOW (ADR-067 Appendix A, G9 and G15; WT115, WT106):
 * a queued request its sender accepted, or a request a task's turn opened mid-task. As if the message had arrived alone:
 * on the version the request's assistant serves now, keyed by the request's own message id, so a redelivered naming finds
 * the run claimed and starts nothing twice. The request's task already exists, so the run's own task step takes it
 * (`attachRequestRun`) rather than opening another, and the run waits on its ending like any request's.
 * A version that declares no workflow for the intent starts nothing: the queued request goes on as it always has. A task
 * that settled before its run was recorded continues that run on its ending here, since its settlement named no run.
 */
async function handleRequestAwaitingRun(task: Task): Promise<{ ran: boolean; reason?: string }> {
  if (!requestAwaitingRun(task) || !task.openingIntent || !task.userMessageId) return { ran: false, reason: 'not a request awaiting its run' };
  if (!task.assistantId) return { ran: false, reason: 'the task names no assistant' };
  const botArn = botArnFor(appInstanceArnOf(task.channelArn) || '', task.assistantId);
  const assistant = await assistantOfBot(botArn, STATIC_CLASSIFICATION, await getBotArn());
  if (assistant.decision === 'decline') return { ran: false, reason: assistant.reason };
  const served = await servedWelcomeVersion(assistant.profile.name, task.channelArn).catch(() => undefined);
  if (!served?.version.intentWorkflows?.[task.openingIntent]) return { ran: false, reason: 'no workflow' };
  const taken = await startIntentRun({
    intent: task.openingIntent, channelArn: task.channelArn, botArn, assistant: assistant.profile.name, version: served.version,
    requesterArn: task.userArn, correlationId: task.userMessageId, privateRun: isPrivateVisibility(task.visibility),
    open: async (run, extra) => {
      // THE WRITE IS CONDITIONAL (only while the request awaits its run, and has none), so a fault is tried again and never
      // records a second run; a refusal (the request stopped awaiting one) is an answer, and the run stops where it is.
      const attached = await retryOnFault(() => attachRequestRun({ taskId: task.taskId, channelArn: task.channelArn, workflowRun: run as unknown as Record<string, unknown>, ...extra }));
      if (attached) return attached;
      // A REFUSAL MAY BE AN EARLIER ATTEMPT'S OWN WRITE, which landed while its answer was lost: the row that names this run
      // is this run's.
      const row = await getTask(task.taskId, task.channelArn).catch(() => null);
      if (row?.workflowRun?.runKey === run.runKey) return row;
      throw new Error('the request did not take its run');
    },
  });
  if (!taken) return { ran: false, reason: 'the run did not start' };
  if (settlementOutcome(taken, machinesForTask(taken))) {
    return handleTaskNaming({ kind: 'settled', channelArn: taken.channelArn, taskId: taken.taskId });
  }
  return { ran: true };
}


/**
 * A REQUEST'S WORKFLOW STARTS ON THE TURN THAT CLASSIFIED IT (ADR-067 decision 1, stage 3).
 *
 * Only where the turn's version declares a workflow for the intent: the canonical workflow is today's rule, which the
 * caller runs as it always has, so a version that declares none writes no run. The run is keyed by the turn's correlation
 * id and starts on this turn: any sends before its own task step, then that step, which opens the request's task through
 * `open` (the router's own door, so this turn works its first step and no pickup races it) with the run recorded on it.
 * The run then waits on the task's ending, and the steps after it run once when it settles.
 *
 * TENET D5: a run that cannot be claimed or started opens nothing here, and the caller opens the task as today, so a
 * failed run write never costs the person their answer. Returns the task the run opened, or undefined.
 */
export async function startIntentRun(args: {
  intent: string; channelArn: string; botArn: string; assistant: string;
  version: ServedWelcomeVersion['version'] | undefined;
  requesterArn: string | undefined; correlationId: string | undefined;
  open: (run: WorkflowRunRef, extra: { dueBy?: string; ttlSeconds?: number }) => Promise<Task>;
  /** Whether the request was private (its message targeted): its run then reaches no one but the requester (WT72). */
  privateRun: boolean;
  /** Another assistant's run that asked for this work (WT118): the request's task carries it, and it is continued on the ending. */
  askedBy?: WorkflowRunRef;
  /** What started the run (WT118): a person's request, unless another assistant's run asked. */
  trigger?: RunTrigger;
  /** The served version with its experiment arm, where the caller read it; else the version alone. */
  served?: ServedWelcomeVersion;
  /** The requests that led to this run (WT118), carried on it so a request it makes is bounded. */
  askChain?: string[];
}): Promise<Task | undefined> {
  // AN ASK RUNS THE OWNER'S WORKFLOW FOR THE INTENT, or the standard one where its version declares none: the owner's run
  // does the work in every case. A person's request with no declared workflow is opened by the caller as it always was.
  const declared = args.version?.intentWorkflows?.[args.intent] ?? (args.askedBy ? canonicalIntentWorkflow(args.intent) : undefined);
  if (!declared || !args.correlationId || (!args.askedBy && !args.requesterArn?.includes('/user/'))) return undefined;
  try {
    const wf = asRun(declared);
    const who = runnerOf(args.botArn, args.assistant, args.served ?? (args.version ? { version: args.version } : undefined));
    const runKey = intentRunKey(args.correlationId, args.assistant);
    // A REQUEST IS PRIVATE WHERE ITS MESSAGE WAS (WT72): a targeted request's run reaches no one but the requester, and an
    // open one's reaches the room as its own task would.
    const base: EventRunContext = {
      event: INTENT_TRIGGER, channelArn: args.channelArn, ...(args.requesterArn ? { requester: args.requesterArn } : {}), values: {},
      correlationId: args.correlationId, privateRun: args.privateRun, trigger: args.trigger ?? 'person',
      ...(args.askChain?.length ? { askChain: args.askChain } : {}),
    };
    const roles = await participantRolesForRun(args.intent, wf, base, who, {});
    // AN INTENT'S WORKFLOW RUNS IN THE TYPES IT DECLARES (G20); in any other, the canonical workflow does.
    if (wf.types?.length) {
      const type = roles.conversationType ?? (await getChannelContext(args.channelArn).catch(() => null))?.conversationType;
      if (!type || !wf.types.includes(type)) return undefined;
    }
    // THE RUN'S PROCESS (SPEC-PROCESSES P2): it starts or joins one only where its version links the intent's workflow, and the id
    // rides the run as an event run's does: on the request's task, each message the run says, its end, and any `open` step.
    const proc = await intentRunProcessFor(base, who, args.intent, runKey, args.askedBy);
    const inProcess: EventRunContext = proc ? { ...base, process: proc } : base;
    const withRoles: EventRunContext = roles.roles ? { ...inProcess, roles: roles.roles, roleSaidInRoom: roles.saidInRoom, ...(roles.deciding ? { decidingRoles: roles.deciding } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) } : inProcess;
    const gated: EventRunContext = { ...withRoles, gate: await routerGate(wf, withRoles, who.variables, { ...(roles.members ? { members: roles.members } : {}), ...(roles.conversationType ? { conversationType: roles.conversationType } : {}) }) };
    const deps = withRunbook(eventRunDeps(args.intent, gated, who, runKey, roles.members), wf, args.intent, gated, who, runKey);
    const ownStep = intentTaskStep(declared, args.intent);
    let opened: Task | undefined;
    await runEventWorkflow(args.intent, wf, gated, {
      ...deps,
      openTask: async (step, def, transitions) => {
        if (step !== ownStep) return deps.openTask ? deps.openTask(step, def, transitions) : 'failed';
        const origin = runOriginOf(args.version);
        // HOW QUICKLY THE REQUEST IS DONE, as its author declared (WT21), read as every task step's deadline is: a timeout ends
        // it and takes `onDeadline` on this classification's one-shot scheduler, a due time is shown on it, and its row is kept
        // until the deadline has passed. The request's task step declares no recorded time and no reminder (`intentWorkflowErrors`).
        const deadline = taskStepDeadline(def, {});
        if (deadline === 'unreadable') return 'failed';
        // AN OPEN THAT FAILS ABANDONS THE RUN, taking no edge: the request was never refused, so nothing says it failed, and the
        // caller opens its task as it would without a workflow, under the same id, so one request keeps one task (or, for a
        // request that is no longer awaiting its run, leaves it as it is). The run's claim stays on the step, so a redelivery
        // starts nothing twice.
        // THE DEADLINE COUNTS FROM HERE, where the run takes the request up: an accepted queued request is worked from acceptance.
        const ownRun = runKey;
        opened = await args.open({
          runKey, workflow: args.intent, step, event: INTENT_TRIGGER, botArn: args.botArn, values: {}, ...(origin ? { origin } : {}),
          workflowHash: contentHash12(declared), trigger: args.trigger ?? 'person', ...(args.askChain?.length ? { askChain: args.askChain } : {}),
          ...(deadline.deadlineAt !== undefined ? { deadlineAt: deadline.deadlineAt } : {}),
          // THE RUN'S PROCESS, carried to the task's settlement and onto each turn that works it (SPEC-PROCESSES P2, P8).
          ...(gated.process ? { process: gated.process } : {}),
          // A RUN WAITS ON IT, so a task no timeout ends is kept for the run's lifetime (WT26).
        }, { ...(deadline.dueBy ? { dueBy: deadline.dueBy } : {}), ttlSeconds: deadline.ttlSeconds ?? 45 * 24 * 3600 })
          .catch((err) => { throw new RunAbandoned((err as Error)?.message ?? 'the request\'s task was not written'); });
        // THE ROW HOLDS THIS RUN, or it is some other open's: a run never waits on a row that does not name it.
        if (opened.workflowRun?.runKey !== ownRun) throw new RunAbandoned('the request\'s task holds no run of this request');
        if (deadline.deadlineAt !== undefined) await scheduleTaskDeadline(args.channelArn, opened.taskId, deadline.deadlineAt);
        return 'opened';
      },
    });
    await deps.flushRunbook();
    return opened;
  } catch (err) {
    console.warn('[Router][intent-run] the request\'s workflow could not start; its task opens as today', { intent: args.intent, errName: (err as Error)?.name });
    return undefined;
  }
}


/**
 * What the router already holds when a run starts: the conversation's type, at the join the participant shape, and at
 * `person-joined` the live roster it verified the person against, which the run's mentions then read.
 */
export interface RouterGateHeld {
  conversationType?: string;
  participants?: ParticipantContext;
  members?: ReadonlyArray<{ arn: string; name: string; isBot?: boolean }>;
  /** At `invitation-sent`, the reason the verified invitation records. */
  invitationReason?: string;
  /** At `invitation-sent`, the participant role the verified invitation records, if any. */
  invitationRole?: string;
  /**
   * At an invitation's events, what a narrowed agent step's prompt reads as data (decision 8, rule 6): the names the
   * record carries, the conversation's title and the reason, and the invitation's expiry, which a proposal never outlives.
   * Handed to the processor with the step only, never rendered into a send by the router.
   */
  invitationPrompt?: { values: Record<string, string>; expiresAt: number };
}


/** The process a reopen run continues: the superseded run's, marked as reopened, where the version serves the workflow in it. */
export function reopenedProcess(raw: unknown, processes: Parameters<typeof versionProcessServes>[0], name: string): RunProcess | undefined {
  const proc = runProcessOf(raw);
  if (!proc || !versionProcessServes(processes, proc.name, name)) return undefined;
  // THE REOPEN IS ITS OWN RUN: it carries the process and that it reopens it, never the hand-off that started the run it supersedes.
  const { received: _received, ...joined } = proc;
  return { ...joined, reopen: true };
}
