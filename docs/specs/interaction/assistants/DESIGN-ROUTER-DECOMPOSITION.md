# DESIGN: Splitting the router into turns, workflows and notices

**Status:** Built, NOT DEPLOYED. The router of a classification is three functions on three roles and three boundaries in `backend/lib/stacks/assistant-profile-stack.ts`: turns (`AgentHandler`, `backend/lambda/src/router-agent-handler.ts`, `AgentHandlerRole`), workflows (`RouterWorkflows`, `backend/lambda/src/router-workflows.ts`, `RouterWorkflowsRole`) and notices (`RouterNotices`, `backend/lambda/src/router-notices-entry.ts`, `RouterNoticesRole`), and a turn hands its workflow work to the workflows function (`backend/lambda/src/lib/router/turn-handoff.ts`). Verified by synthesis and unit tests (section 7); the deployed deny probes of step 9 and the latency comparison of section 7.1 are **OPEN** until the deploy.

**Coverage:** `tests/e2e/turn-state-without-lex.spec.ts`, `tests/e2e/mentions.spec.ts`, `tests/e2e/welcome.spec.ts`, `tests/e2e/battle.spec.ts`, `tests/e2e/an-alarm-a-room-watches-starts-its-workflow.spec.ts`, `tests/e2e/an-event-reaches-the-conversation-that-watches-its-key.spec.ts`, `tests/e2e/a-task-deadline-ends-the-task-and-continues-the-run.spec.ts`, `tests/e2e/an-invitation-runs-its-workflow-until-it-is-revoked.spec.ts`, `tests/e2e/a-person-who-joins-is-welcomed-once-in-their-language.spec.ts`, `tests/e2e/an-idle-assistant-takes-up-its-own-work.spec.ts`, `tests/e2e/a-workflow-starts-a-meeting-and-rings-the-room.spec.ts`, `tests/e2e/an-incident-is-one-process-from-triage-to-review.spec.ts` - the existing specs, one or more per entry kind; section 7.2 names the entry kinds with no spec of their own and the specs this design adds.

**Related:** [DESIGN-TURN-PROCESSOR-DECOMPOSITION.md](./DESIGN-TURN-PROCESSOR-DECOMPOSITION.md) (the same shape, for the processor), [MESSAGE-FLOW.md](../../../guides/developer/MESSAGE-FLOW.md) (the router's entries), [ADR-054](../../../design/decisions/054-compute-is-per-classification-and-an-assistant-is-data.md), [ADR-061](../../../design/decisions/061-a-welcome-is-a-workflow-an-event-starts.md), [ADR-036](../../../design/decisions/036-why-turns-enter-through-amazon-lex.md), [ADR-042](../../../design/decisions/042-an-assistant-acts-in-exactly-one-classification.md), [ADR-063](../../../design/decisions/063-a-workflow-step-assigns-a-task-and-an-idle-assistant-takes-up-its-own.md), [ADR-069](../../../design/decisions/069-a-connector-fact-moves-only-the-run-its-reference-names-and-a-workflow-sends-out-only-a-declared-typed-event.md), [TENETS.md](../../../overview/TENETS.md) (P4, D1, D3, D8, D12).

**Site section:** Interaction layer, assistants.

## 1. Overview

The router is each classification's one entry for assistant work: Amazon Lex and channel-flow turns, event workflows (rules, watches, alarms, deadlines, people joining, invitations), meetings, task naming and pickup, duel rounds and notices. It is one Lambda function on one role, and a turn runs the workflow engine in its own process, so the function a turn enters holds every grant and setting any entry uses. This design splits it into three functions per classification, each on its own role and permissions boundary: **turns** (model turns), **workflows** (every workflow run, including the ones a turn starts) and **notices** (lines said without a turn). A turn hands the workflow work it starts to the workflows function instead of running it, so the turn role keeps only what a turn needs. Each function accepts only its own entry kinds, and each caller is granted only the function it names. Every function serves one classification, as the router does now (D12, ADR-054).

## 2. Problem

- **The environment is shared and near Lambda's limit.** `backend/test/a-function-environment-fits-lambdas-limit.test.ts:55-57` lists the standard and premium `AgentHandler` as near the 4,096-byte limit.
- **The role is at IAM's size limits.** Its inline policies are near the 10,240-byte cap (`assistant-profile-stack.ts:1725-1729`), and it attaches IAM's default quota of ten managed policies (`assistant-profile-stack.ts:2280-2282`). The next integration has nowhere to put its grant.
- **Every entry runs with every grant (D3).** A model turn runs on a role that can create schedules, start meetings, read alarms and invoke connector senders, because a turn may start a workflow in its own process. A notice runs on the same role.
- **Every invoker can name every event.** About fifteen callers and four service principals invoke the unqualified function. A caller granted the router for notices may send it a deadline or a rule event. The router verifies every event against its record (ADR-061), so a forged event starts nothing, but IAM does not refuse it.

A split that leaves a turn running workflows in its process does not fix the first three: the turn function keeps the workflow grants and settings, and it is the one near the limits.

## 3. Current entry kinds

The kinds each entry accepts, by function: `backend/lambda/src/router-agent-handler.ts` (turns), `backend/lambda/src/router-workflows.ts` and `backend/lambda/src/router-notices-entry.ts`, each refusing another function's kind through `backend/lambda/src/lib/router/router-entry.ts`.

| Entry kind | Handler | Invoked by | Sync |
|---|---|---|---|
| Lex turn | `runTurn`, `replyThroughLex` | Amazon Lex, through each provisioned bot's own alias (`allowLexToFulfill`, `backend/lambda/src/lib/assistant-lex-bot.ts`) | yes |
| Flow and bypass turn (`aeTurn`) | `runTurn`, `postAsAssistant` | channel flow (`channel-flow-processor.ts:1981-1985`) | yes |
| Self-dispatched triage, drain, fold | `runTurn` | processor (`lib/turn-triage.ts:406-409`) | no |
| Other `aeTurn` | `runTurn` | post-processing (`lib/handover-backstop.ts:101`, `lib/task-answer-repair.ts:410`), share conversation's join recap (`lib/join-recap.ts:79-105`, from `share-conversation/index.js:373`), the channel flow's and the router's stop evaluation (`run-turn.ts:1628`) | no |
| `aeTaskPickup` | `handleTaskPickup` | processor, through `lib/turn-handover.ts` (`say-through-router.ts:335-347`) | no |
| `aeRebuttal`, `aeClearMarkers` | `lib/router/duel.ts` | battle orchestrator, battle end (from the channel flow and the channel-battle API) | yes |
| `aeEvent` (conversation opened, person joined, invitation sent) | `lib/router/person-events.ts`, `lib/router/invitations.ts` | typed creator, conversation management, group reconcile, share conversation, invitations | mixed |
| `aeEventContinue`, `aeTask` | `lib/router/workflow-engine.ts` | processor, typed creator, task service | no |
| `aeRuleEvent`, `aeWatchEvent` | `lib/router/watch-events.ts` | event trigger relay (`assistant-profile-stack.ts:2729-2743`), typed creator | no |
| `aeAlarm` | `lib/router/alarms.ts` | rule `IncidentWatchAlarmChanges` (`assistant-profile-stack.ts:2604-2614`) | no |
| `aeDeadline`, `aeDeadlineCancel` | `lib/router/deadlines.ts` | Amazon EventBridge Scheduler (`assistant-profile-stack.ts:2525-2533`), conversation management, invitations | no |
| `aeMeeting`, `aeMeetingSummary` | `lib/router/meetings.ts` | meeting rules (`assistant-profile-stack.ts:2425-2474`), processor | no |
| `aeMeetingPlace` | `lib/router/meetings.ts` | processor, mid-turn (`say-through-router.ts:256-266`) | yes |
| `aeCall` | `lib/telephony/call-records.ts` | Twilio ingress, through the `call-record` alias only (`lib/call-record-callers.ts:37-42`; granted by name pattern, `connectors-stack.ts:566`) | yes |
| `aeNotice` | `lib/router/router-notices.ts` | channel flow, battle orchestrator, channel-battle API, conversation management, share conversation, proactive briefing, typed creator, call-limit notices | yes |

### 3.1 Workflow work a turn runs in its process

| Site | What it does | Waits for the result |
|---|---|---|
| `run-turn.ts:1072` | The welcome's workflow (`runWorkflowFor`, event `assistant-joined`), then returns nothing to post | no |
| `run-turn.ts:1088` | The welcome's prompt turn (`dispatchWelcomePrompt`), an asynchronous invoke of the processor | no |
| `run-turn.ts:5029` | A single-turn intent's workflow (`startIntentRun`), started beside the answer and joined with its dispatch | no |
| `run-turn.ts:5209` | A multi-step intent's workflow (`startIntentRun`), whose task step opens the request's task; the turn continues with that task's id | yes |
| `run-turn.ts:1396` | `/person`: the typed creator's role-add alias, and a contact-center task where one is declared (`askForAPerson`, `lib/router/turn-exits.ts:17-34`) | yes, to say requested or unavailable |
| `run-turn.ts:1412` | A manual stage put on the declared own bus (`sendManualStage`) | yes, to say sent or refused |

Deadlines a workflow run creates target the function that created them (`AWS_LAMBDA_FUNCTION_NAME`, `lib/router/deadlines.ts:54-58`), so today every schedule targets `AgentHandler`.

## 4. Target functions

**Figure 1: the three functions of one classification's router, and who invokes each.** Each box is a function on its own role. Arrows are the only invoke grants.

```mermaid
flowchart LR
  subgraph router["Router of one classification"]
    T["Turns<br/>AgentHandler"]
    W["Workflows<br/>RouterWorkflows"]
    N["Notices<br/>RouterNotices"]
  end
  LEX["Amazon Lex"] --> T
  FLOW["Channel flow"] --> T
  FLOW --> N
  PROC["Processor"] --> T
  PROC --> W
  POST["Post-processing"] --> T
  SHARE["Share conversation"] --> T
  SHARE --> W
  SHARE --> N
  BAT["Battle orchestrator,<br/>channel-battle API"] --> T
  BAT --> N
  SCHED["EventBridge Scheduler"] --> W
  RELAY["Event trigger relay"] --> W
  RULES["Meeting and alarm rules"] --> W
  TASKS["Task service"] --> W
  CREATOR["Typed creator"] --> W
  CREATOR --> N
  CM["Conversation management,<br/>invitations, group reconcile"] --> W
  CM --> N
  TWILIO["Twilio ingress<br/>(call-record alias)"] --> W
  BRIEF["Proactive briefing,<br/>call-limit notices"] --> N
  T -->|"stop evaluation"| T
  T -->|"workflow hand-off"| W
```

| Function | Entry kinds | Role holds | Role does not hold |
|---|---|---|---|
| **Turns** (`AgentHandler`; the name and the Lex fulfillment ARN are unchanged) | Lex turn, flow and bypass turn, triage, other `aeTurn`, `aeTaskPickup`, `aeRebuttal`, `aeClearMarkers`, `aeMeetingPlace` | Bedrock classify, live drift, abuse controls, turn queue, user profile, experiments, the processor, the task service, the vend, self-invoke, the meeting place read, and the invoke of its own workflows function | Schedules, meeting starts, the typed creator, connector senders, the contact center, process and manual-stage puts, alarm, watch-rule and invitation reads |
| **Workflows** (`RouterWorkflows`) | `aeEvent`, `aeEventContinue`, `aeTask`, `aeRuleEvent`, `aeWatchEvent`, `aeAlarm`, `aeDeadline`, `aeDeadlineCancel`, `aeMeeting`, `aeMeetingSummary`, `aeCall` (through its `call-record` alias), and the turn hand-offs (section 5) | Everything a workflow run uses: the typed creator and its role-add alias, schedules and `iam:PassRole` to the scheduler role, meetings, invitation, alarm and watch-rule reads, process and manual-stage puts, connector senders' `router` aliases, the contact center, releases, and the turn queue, abuse controls, experiments, user profile and live drift that task pickup, the intake gate and the move step use (`workflow-runs.ts:97,1048-1081,1397-1520`) | Bedrock classify, Lex's resource policy, self-invoke |
| **Notices** (`RouterNotices`) | `aeNotice` | The shared reads, the user-profile read for the reply language (`router-notices.ts:142-146`), the assignment records and active profile reads (`router-notices.ts:201`), the vend, the turn-routing write, message templates | Everything else |

**Grouping rule.** Kinds share a function when they share grants, and a turn never runs work on grants a model turn does not need. `aeMeetingPlace` stays on turns because it is a synchronous read in the middle of a turn, and the turn role holds only that read, not meeting starts. Notices are a function of their own, not folded into workflows, so the callers that only say a line (proactive briefing, call-limit notices, and the notice path of the channel-battle API) reach a role that can do nothing but speak.

### 4.1 Two layers on every entry (D3)

1. **IAM.** Each caller's grant names one function. The `*-AgentHandler*` name pattern (`agent-classification-common.ts:407-410`, `:2248-2260`) admits the turn function alone, because the other two are not named `AgentHandler`; their callers are granted by exact name, written by the same helpers with a function kind added. Amazon Lex reaches turns only through each provisioned bot's own alias: the provisioner writes one permission per bot, naming the alias ARN, when it builds the bot, and reconciles them on every seed (`allowLexToFulfill`, `reconcileLexInvoke`), so the permissions stay on the turns function when the split moves nothing else of Lex. The second layer is the handler's: a turn from a bot with no record in this classification's assistant index is declined with no reply (ADR-046, `backend/lambda/src/lib/router/run-turn.ts:640-656`), behind the gate that refuses a classification the deployment does not declare (`run-turn.ts:597-611`). The Twilio ingress's grant names the workflows function's `call-record` alias by its exact qualified ARN, never a pattern.
2. **The handler.** Each dispatcher accepts positively. Turns accepts a Lex V2 event (`invocationSource` set) or one of its named kinds; workflows and notices accept only theirs. Any other payload is refused before the registry or the integrations are read (today both are read first, `router-agent-handler.ts:98-104`, and an unmatched payload falls through to the Lex path, `:241-246`), and each refusal is counted by kind.

### 4.2 Finding a function

Every lookup takes the kind of work: `resolveRouterArn` (`backend/lambda/src/lib/router-arn.ts`, its cache keyed by classification and kind), the per-classification environment names (`routerArnEnvName`, `routerArnForClassification`) the channel flow, triage, duel, battle end and handover read, the relay's `ROUTER_ARN` (`assistant-profile-stack.ts:2736`), the processor's `ROUTER_ARN_PARAM` (`:2878`), and the published `RouterArnParam` (`:3069-3075`), which also drives the console's deep link. `routerArnKey(classification)` stays the turn function's; the workflows and notices functions publish their own keys beside it, tagged as it is, and the read grants (`routerByNameStatements`, `memberRoutersByNameStatements`) cover them. Every event still reaches the router of its conversation's classification (ADR-061): its workflows function.

### 4.3 Roles and boundaries

Each function has its own role and its own permissions boundary from `backend/lib/constructs/router-boundary.ts`, parameterized by kind: the same denies (D1, D12, no IAM, no assume, no `Identities` write), the telephony ingress salt and the abuse circuit parameter write only on the roles whose kinds use them, and an allow list cut to the function's actions.

- **Names.** The turn role keeps `routerRoleName(classification)`; the others are `routerRoleName(classification, kind)`, under the same 64-character check. The process event bus's source admission (`agent-classification-common.ts:1761-1764`, `:1833`) names the workflows role, the only role that puts process events once turns hand runs off; the notices and turn roles are refused `PutEvents` on it. The Connectors stack's `RouterIntegrationGrants-<classification>` (`connectors-stack.ts:1686-1690`) attaches to the workflows role.
- **Targets.** The `ae-router-target` tag condition admits a role's tagged targets; the turn boundary keeps the router name pattern for self-invoke and names its workflows function; the workflows and notices boundaries do not carry the router pattern. The notices boundary names the vend's ARN in place of the tag condition.
- **Checks.** `routerGrantsOutsideTheBoundary` and `the-router-role-is-bounded` run once per role.

## 5. The turn hand-off

A turn starts workflow work by invoking its workflows function with a named hand-off kind, on its role's one grant to that function. The workflows function runs the work exactly as the turn does today, on the same engine, and verifies the hand-off against the records it names before it starts anything (ADR-061).

| Site (section 3.1) | Hand-off | Invoke | What the turn does meanwhile |
|---|---|---|---|
| Welcome workflow and its prompt turn | `aeTurnWelcome` | asynchronous | Returns nothing to post, as today |
| Single-turn intent's run | `aeTurnIntent` (single-turn) | asynchronous | Answers, as today; the run already starts beside the answer |
| Multi-step intent's run | `aeTurnIntent` (multi-step) | synchronous: the answer is the opened task's id and state | Waits for the task, as it waits for `startIntentRun` today |
| `/person` | `aeTurnPerson` | synchronous: the answer is requested or unavailable | Says the template for the answer, as today |
| Manual stage | `aeTurnStage` | synchronous: the answer is sent or refused | Says the template for the answer, as today |

**Exactly once.** Each hand-off carries the turn's correlation id, and the run it starts is keyed by it as the run is today (`claimEventRun`, `claimEventStep`), so Lambda's retry of an asynchronous invoke, or a turn retried after its hand-off, starts one run. An asynchronous invoke of the workflows function that fails its two retries lands on its failure destination, `RouterWorkflowsFailedQueue` (kept 14 days), and the queue's alarm, on any visible message, posts to the admin channel through the alarm function (`alarm-to-admin-channel.ts`).

**Measured with the turn.** The hand-off carries the turn's process and step fields, so the run's steps attach to the process the turn belongs to and the turn's record keeps its intent and timings; a run started by a turn is measured as one started in its process is today.

**Deadlines.** `deadlineWiringFor` names the workflows function's ARN: the turn function reads its name from `ROUTER_WORKFLOWS_FUNCTION`, and the workflows function names itself, so every schedule targets workflows whichever function created it. Only the workflows role creates a schedule or passes the scheduler role, and the scheduler role invokes the workflows function alone. Every deploy (`npm run deploy`, after the analytics mode is recorded, and `npm run deploy:stack` for an `Assistants-<classification>` stack) re-targets the schedules still on a turn function in the instance's schedule groups to the workflows function named at `/<instance>/assistant/<classification>/router-workflows-arn` (`backend/scripts/lib/retarget-deadline-schedules.mjs`: `ListSchedules`, then `UpdateSchedule` with every other field kept), so no pending invitation, task, meeting or call-hold deadline is dropped.

### 5.1 What changes in behavior

- **When a turn's workflow starts.** An asynchronous hand-off starts its run after an invoke rather than in the turn's process. The reply is not behind it: the welcome returns nothing to post, and the single-turn run is already beside the answer.
- **The synchronous hand-offs add an invoke to their turns.** The multi-step intent, `/person` and a manual stage each wait for one synchronous invoke of the workflows function: tens of milliseconds warm, and a cold start when the workflows function has none running. Section 7.1 sets the bound and the measurement.
- **A notice called synchronously** (from the channel flow and the battle paths) runs on its own function, and pays a cold start when it has none running. The notices closure is the router's smallest (about 138 modules against 279), so its start is the shortest.

## 6. Prerequisite: measured reach

A function deployed with fewer grants and settings than its code can reach is safe only when a test proves the code cannot reach the rest. The router's static import graph today reaches 279 modules and about 110 environment names from its entry, and every non-turn handler module reaches about 240 modules and 103 names through `lib/router/workflow-engine.ts`, which imports `lib/router/workflow-runs.ts`. The first step builds that measurement as a test, so every later step shows its effect as a smaller list, and section 4's grant lists are checked against it rather than asserted.

## 7. Plan

Steps 1 to 4 change code only and keep one deployed function. Steps 5 to 9 change infrastructure and are built together for one deploy with `npm run deploy` (`Assistants-*` before the stacks of their callers, Connectors last; a rollback is of every stack), then proven by the deployed deny run and the e2e specs, one deploy and one e2e pass at the end.

| Step | What changes | Tests that pin it |
|---|---|---|
| 1 | The import-graph test: per target function, the modules its entry kinds reach and the environment names and grants those modules use, against a declared list per function | new `backend/test/each-router-function-reaches-only-its-own-modules.test.ts`; `backend/test/helpers/router-source.ts` |
| 2 | The hand-off kinds and their handlers on the workflows dispatcher; each section 3.1 site calls the hand-off instead of the engine, still inside the one function (the hand-off invokes the function itself until step 5) | new `backend/test/lib/a-turn-hands-its-workflow-work-off-once.test.ts` (exactly once under retry, the process fields carried, the synchronous answers); `backend/test/lib/a-deterministic-workflow-runs-in-the-turn.test.ts` and the welcome and intent run tests, repointed where the text moved |
| 3 | Three dispatchers, `backend/lambda/src/router-turns.ts`, `backend/lambda/src/router-workflows.ts`, `backend/lambda/src/router-notices-entry.ts`, each accepting positively; `router-agent-handler.ts` composes the three, choosing by kind, so the one deployed function serves every kind until step 5 | new `backend/test/lib/each-router-function-accepts-only-its-own-kinds.test.ts`; `backend/test/flow-does-not-run-the-turn.test.ts`; the source-shape tests that read the handler by path, repointed where the text moved |
| 4 | `deadlineWiringFor` names the workflows function; every lookup in section 4.2 takes a kind (still resolving to the one function) | new `backend/test/lib/a-schedule-targets-the-workflows-function.test.ts`; `backend/test/lib/a-meeting-start-or-end-reaches-its-router.test.ts`, `backend/test/the-incident-watch-reaches-only-its-own-router.test.ts`, `backend/test/turn-triage-dispatch-wiring.test.ts` |
| 5 | Three functions per classification, each with only its declared environment; the new SSM keys and their read grants; the scheduler, the event trigger relay, the meeting and alarm rules and the `call-record` alias target workflows; the workflows function's failure destination and alarm | `backend/test/a-function-environment-fits-lambdas-limit.test.ts` (the `AgentHandler` entries leave the near-limit list), `backend/test/cdk-synth.test.ts`, `backend/test/an-alias-is-invoked-only-by-its-declared-caller.test.ts`, `backend/test/deadlines-and-proposals-are-granted-narrowly.test.ts` |
| 6 | Three roles and three boundaries, each holding its function's grants from step 1's measured list | `backend/test/the-router-role-is-bounded.test.ts` (per role), `backend/test/every-role-a-credential-is-minted-on-carries-a-boundary.test.ts`, `backend/test/no-role-exceeds-the-inline-policy-limit.test.ts`, `backend/test/lib/a-router-puts-only-its-own-process-source.test.ts`, `backend/test/a-connector-sender-is-invoked-by-its-own-router-alone.test.ts`, `backend/test/only-declared-speakers-can-speak.test.ts` |
| 7 | Each caller's grant names its function; the Twilio ingress's grant names the qualified alias | new `backend/test/each-caller-reaches-only-the-router-function-for-its-kind.test.ts` (synth, with the DENY cases of step 9), `backend/test/a-pattern-invoke-reaches-only-its-own-instance.test.ts` |
| 8 | The schedule re-target in the deploy (section 5) | new `backend/test/scripts/a-pending-schedule-is-retargeted-not-dropped.test.ts` |
| 9 | The deployed deny probes in `backend/scripts/deny-test-permission-boundaries.mjs` and `backend/scripts/deny-test-process-handoffs.mjs`, each refused, and each function's own allowed: (a) each of the three roles invoking another's function where Figure 1 has no arrow; (b) another classification's three roles invoking this classification's three functions (D12); (c) each grant a role does not hold, by policy simulation (the notices role creating a schedule, passing the scheduler role or invoking the processor; the turn role creating a schedule or invoking a connector sender; the workflows role invoking Bedrock classify); (d) the Twilio ingress invoking the unqualified workflows function, or `AgentHandler`'s `call-record`; (e) an admitted caller sending another function's kind (the channel flow sending turns an `aeDeadline`), refused by the handler; (f) the turn and notices roles putting `ae.process.<classification>`; (g) a Lex bot the provisioner did not build invoking turns, refused by Lambda, and one with no record in this classification's assistant index, declined by the handler with no reply. The existing router boundary probe passes for all three roles | the deny scripts after the deploy, recorded in this document with the date and result |

### 7.1 Latency bound

Every turn is measured, so the change is measured rather than assumed. Before step 5 deploys, the time from a person's message to the first feedback and to the answer is recorded per entry kind on the current deployment, and after it on the split one, from the product's own turn records. The synchronous hand-offs and notices are measured warm and cold. A warm regression in the time to first feedback of a Lex or flow turn is not accepted; a synchronous hand-off's added time is reported beside its kind.

### 7.2 Coverage to add

`aeMeetingSummary`, `aeMeetingPlace`, `aeCall`, `aeRuleEvent` and `aeClearMarkers` have no e2e spec of their own, and `tests/e2e/a-task-deadline-ends-the-task-and-continues-the-run.spec.ts` runs only when opted in. A spec per hand-off kind (the welcome, a single-turn and a multi-step intent, `/person`, a manual stage) and one each for those entry kinds are added before step 5 deploys; where one cannot be, the kind's move is proven by synth and unit tests alone, and this document says so.

As built, each hand-off kind and each of those entry kinds is reached by a deployed spec that already drives the path end to end, except the meeting summary. Most are opt-in, because they change a deployed assistant or need a deployed integration; the gate is named beside each, and the run after the deploy sets every one:

| Kind | Function | Reached by | Runs |
|---|---|---|---|
| Welcome hand-off | workflows | `tests/e2e/a-person-who-joins-is-welcomed-once-in-their-language.spec.ts`, `tests/e2e/welcome.spec.ts` | `WELCOME_WORKFLOWS_E2E=1` for the first; the second every run |
| Single-turn and multi-step intent hand-off | workflows | `tests/e2e/a-request-starts-its-own-process.spec.ts`, `tests/e2e/a-step-requires-its-lookup-before-the-task-moves-on.spec.ts` | `PROCESS_E2E=1`; `E2E_MODEL_ROUTES=1` |
| `/person` hand-off | workflows | `tests/e2e/a-customer-brings-support-into-their-conversation.spec.ts` | `FIELD_SERVICE_E2E=1` |
| Manual stage hand-off (`aeTurnStage`) | workflows | `tests/e2e/a-visit-tells-the-customer-each-stage.spec.ts` | `FIELD_SERVICE_E2E=1` |
| `aeClearMarkers` | turns | `tests/e2e/battle.spec.ts` (a duel's end) | the `battle` project |
| `aeRuleEvent` | workflows | `tests/e2e/an-alarm-a-room-watches-starts-its-workflow.spec.ts`, `tests/e2e/an-aws-event-opens-an-incident-from-the-team-room.spec.ts` | `INCIDENT_WATCH_E2E=1`; `INCIDENT_TRIAGE_E2E=1` |
| `aeCall` (`call-record` alias) | workflows | `tests/e2e/a-call-from-the-visit-rings-both-members-and-is-transcribed-into-it.spec.ts` | `TWILIO_E2E=1` |
| `aeMeetingPlace` | turns | `tests/e2e/a-workflow-starts-a-meeting-and-rings-the-room.spec.ts` | `E2E_WORKFLOW_TASKS=1`, meetings declared |
| `aeMeetingSummary` | workflows | **No e2e spec**: a summary needs a meeting's transcript, which an automated run does not produce. Proven by `backend/test/lib/a-meeting-is-summarized-and-its-action-items-are-tasks.test.ts`, `backend/test/lib/each-router-function-accepts-only-its-own-kinds.test.ts` and the processor's grant in `backend/test/each-caller-reaches-only-the-router-function-for-its-kind.test.ts` | unit and synth |

The latency record of section 7.1 is `tests/e2e/the-router-split-holds-its-latency-bound.spec.ts`, run with `E2E_LATENCY_LABEL=before-split` on the deployment before step 5 and `after-split` after it.

## 8. Costs

- **Colder containers.** Each module-level cache (`lib/router/assistant-index.ts`, `channel-lookup.ts`, `router-env.ts`, `router-integrations.ts`, `profile-registry.ts`) warms per function instead of once. No cache one kind fills is relied on by another, so this costs time on a cold start and changes no result.
- **More resources per classification:** three functions, three roles, three boundaries, two more SSM keys, one failure queue and its alarm. Lambda bills per invocation and duration, so an idle function costs nothing.
- **Test and review load:** about 170 to 240 test files read the router's source or name its construct; the router-source helper keeps most of them reading the same text.

## 9. What changes in the documents

| Document | Change |
|---|---|
| [ADR-054](../../../design/decisions/054-compute-is-per-classification-and-an-assistant-is-data.md) | Amended: "One router and handler Lambda ... per classification" becomes one router per classification, deployed as three functions on three roles, each serving that classification alone. Compute per classification and an assistant as data are unchanged. |
| [ADR-061](../../../design/decisions/061-a-welcome-is-a-workflow-an-event-starts.md) | "One router runs every event workflow" names the router's workflows function, the welcome included: a turn hands it off. The scheduler role's only grant invokes it. |
| [ADR-069](../../../design/decisions/069-a-connector-fact-moves-only-the-run-its-reference-names-and-a-workflow-sends-out-only-a-declared-typed-event.md) | "The router of one classification" invoking a sender names the router's workflows role. |
| [DESIGN-PROCESSES](../conversation/DESIGN-PROCESSES.md) | The process bus admits the workflows role. |
| [MESSAGE-FLOW.md](../../../guides/developer/MESSAGE-FLOW.md) | The glossary row for the agent handler, and the router section, name the three functions and which entries each serves; a turn's workflow work is a hand-off. "Every entry runs the same `runTurn`" holds for turn entries. |
| [STACKS.md](../../../overview/STACKS.md) | The Router row of the boundary table becomes three rows. |
| [ADR-036](../../../design/decisions/036-why-turns-enter-through-amazon-lex.md) | Unchanged: every turn entry except battle round 2 still reaches the function the Lex entry fulfills into. |

## 10. What does not change

| Not changed | Why |
|---|---|
| Replies | No reply, message, record or metric differs; section 5.1 lists the one timing that does. No ordering the platform relies on changes, and Lambda's asynchronous invokes carry none today. |
| Principals per classification | Each function serves one classification on that classification's role; nothing is shared across classifications (D12, ADR-042, ADR-054). |
| Identity model | Every entry still speaks only on a session the vend issues for the assistant it resolved (D1); no router role holds a conversation grant of its own. |
| One turn path | Lex and flow turns run the same `runTurn` in the same function. |
| Event verification | Every workflow entry, a hand-off included, verifies what it names against the record before it starts anything (ADR-061). |
| Idempotency | Runs, steps and turn claims stay in their durable tables (`claimEventRun`, `claimEventStep`, ADR-022), so moving work between containers weakens none of them. |
| Features | No new capability, setting, flag or route. |

## 11. Related documents

- [DESIGN-TURN-PROCESSOR-DECOMPOSITION.md](./DESIGN-TURN-PROCESSOR-DECOMPOSITION.md) - the processor's decomposition, in modules, on its one function.
- [MESSAGE-FLOW.md](../../../guides/developer/MESSAGE-FLOW.md) - the router's entries, which each step preserves.
- [ADR-054](../../../design/decisions/054-compute-is-per-classification-and-an-assistant-is-data.md), [ADR-061](../../../design/decisions/061-a-welcome-is-a-workflow-an-event-starts.md), [ADR-036](../../../design/decisions/036-why-turns-enter-through-amazon-lex.md), [ADR-042](../../../design/decisions/042-an-assistant-acts-in-exactly-one-classification.md), [ADR-063](../../../design/decisions/063-a-workflow-step-assigns-a-task-and-an-idle-assistant-takes-up-its-own.md), [ADR-069](../../../design/decisions/069-a-connector-fact-moves-only-the-run-its-reference-names-and-a-workflow-sends-out-only-a-declared-typed-event.md) - the decisions this design keeps or amends.
- [TENETS.md](../../../overview/TENETS.md) - P4, D1, D3, D8, D12.
