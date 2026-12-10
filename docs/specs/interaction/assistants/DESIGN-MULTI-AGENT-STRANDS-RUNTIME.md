# DESIGN: Multi-agent fan-out on Strands, the runtime

**Status:** PARTLY BUILT. The ledger and the process analytics (P1, sections 8 and 8.1) and the runtime (P2: the delegate tool, the version's delegation block, the fan-out record, the coordinator on a Strands Graph, the narrowed leaf session, the platform rules as hooks, fail-soft collation, recovery, the per-leaf step record and its drill-down, and the proposal hand-off) are built and verified by unit and synth tests (section 14). The incident triage wiring (section 6.5) is built in the demo Ops version's configuration and not run on a deployment. NOT BUILT: the backstop sweep over expired `RUNNING` records (section 9), and the deployed proof (the deny probes in `backend/scripts/deny-test-fan-out.mjs` and `tests/e2e/delegated-fan-out.spec.ts` are written and have not run). The recommendations in sections 11 to 13 that the build did not settle remain starting positions.

**Coverage:** none - the runtime is verified by unit and synth tests only; `tests/e2e/delegated-fan-out.spec.ts` is written and has no recorded run on a deployment, so there is no deployed behavior proven yet.

**Related:** [DESIGN-MULTI-AGENT-ORCHESTRATION.md](./DESIGN-MULTI-AGENT-ORCHESTRATION.md) - the mechanism this document makes concrete, and the owner of decisions 1 to 5. [DESIGN-PROCESSES.md](../conversation/DESIGN-PROCESSES.md) and the [portable assistants demo](../../../../demo/portable-assistants/WALKTHROUGH.md) - the first consuming application, incident triage (section 6.5). [SPEC-ASSISTANT-MEETINGS.md](./SPEC-ASSISTANT-MEETINGS.md) and [DESIGN-ASSISTANT-MEETINGS.md](./DESIGN-ASSISTANT-MEETINGS.md) - the second (FR4, FR5, FR17).

**Site section:** Interaction layer, assistants.

> **Partly built.** Sections 3 to 9 describe built code where they say BUILT, each with the commit and the test that verify it (section 14 lists them). The incident triage wiring (section 6.5) is built in configuration and NOT RUN on a deployment. The backstop sweep (section 9) and every deployed proof are NOT BUILT.

---

## Problem

Turning multi-agent orchestration from an abstract graph into production infrastructure requires a concrete runtime that preserves every platform invariant: Bedrock guardrails, prompt-injection fencing, narrowed IAM credentials, non-polling coordination, and step-level analytics. Adopting an agent SDK directly without binding it to those seams would create a parallel execution path that bypasses classification isolation and observability. This design maps fan-out onto the TypeScript AWS Strands Agents SDK so read-only leaves run inside the platform's existing IAM, guardrail, and ledger contracts.

## 1. Overview

The orchestration design settles what a fan-out is: one orchestrator, ephemeral sub-agents, one consolidated reply, fail-soft collation, capability inheritance by intersection, and a ledger that records each leaf. It leaves open how any of that runs. This document answers that, using the AWS Strands Agents SDK where it earns its place and the platform's existing seams everywhere else.

**Scope of this document.** The runtime: which SDK and language, which Lambda runs what, how a leaf is configured so the platform's guardrail, marker and tool rules hold inside Strands, how the orchestrator's turn waits without polling, how credentials are narrowed, what the ledger receives, and how it is tested and rolled out.

**Not in scope.** The per-attendee task content (the meetings design owns it), a long-running host for an agent that sits in a live meeting (orchestration decision 3 excludes it), and cross-classification delegation (orchestration decision 4 refuses it).

**The one proposal that changes the picture.** Section 4 recommends that a leaf never acts in the channel. It reads, reasons and returns a structured result; every side effect is either posted by the orchestrator as itself or is a proposal a person confirms. That answers orchestration decision 2 for this phase without a third identity kind, and it is why the rest of this design is buildable.

## 2. Strands, as it ships

These are the facts the design rests on, read from the published package `@strands-agents/sdk` 1.20.0 (type definitions) and confirmed against 1.27.0, the version the coordinator runs (section 14) and the project's 1.0 release notes. Apache-2.0.

| Fact | Consequence here |
|---|---|
| A TypeScript SDK at 1.x, `engines.node >=22` | No Python runtime is needed. The backend has no Python, and the TypeScript SDK keeps the leaf on the same libraries, bundler and tests as the processor. Any Lambda that imports it runs `NODEJS_22_X` |
| Runtime dependency on `@aws-sdk/client-bedrock-runtime` | The leaf calls Bedrock Converse through the same client family the processor already uses |
| `BedrockModel` takes `clientConfig`, `guardrailConfig`, `cacheConfig`, `region`, `additionalRequestFields` | Credentials are injected per leaf, so the leaf runs on a vended, classification-bounded session. Prompt caching is available. The guardrail option is NOT used (section 5.2) |
| `agent.asTool()` and `asTool({ delegate: true })` | Plain `asTool()` returns the sub-agent's result to the caller. `delegate: true` makes the sub-agent's output the turn's final message, which breaks "the orchestrator is the only voice", so it is never used |
| `Graph` with `maxConcurrency`, `maxSteps`, `timeout`, `nodeTimeout` | A bounded, parallel, per-node-timed fan-out with no edges, or with edges where order matters. Node timeouts are cooperative through `AbortSignal`, so every leaf tool must honor the signal |
| `Swarm` with `maxSteps` and handoff detection | Peers hand work to each other. Not used: leaves are independent and must not address each other |
| Hook events, including `BeforeInvocationEvent`, `BeforeModelCallEvent`, `AfterModelCallEvent`, `BeforeToolCallEvent` (settable `cancel`), `AfterToolCallEvent`, `AfterInvocationEvent`, `BeforeNodeCallEvent`, `AfterNodeCallEvent`, `MultiAgentHandoffEvent` | The platform's rules attach as hooks rather than as forks of the SDK (section 5.2) |
| Model usage per call (`inputTokens`, `outputTokens`, `cacheReadInputTokens`) and metrics on the model metadata event | The ledger's per-leaf row is filled from the SDK's own usage figures, not estimated |
| Tool calls within one turn run concurrently by default (`ToolExecutorStrategy`) | Leaf tools are written to be safe under concurrency, or the leaf is configured `sequential` |
| OpenTelemetry tracing | Off for metrics. The ledger is the one source for cost and latency (tenet D7); traces, if enabled, are diagnostic only |

**Known limitation to design around.** The release notes record that Swarm structured output on Bedrock with Claude Sonnet fails on assistant-message prefill. This design uses neither Swarm nor SDK structured output: a leaf returns its result by calling a `report_result` tool whose input schema is the result contract (section 6.2), which is an ordinary tool call on every provider.

## 3. Where it runs

```mermaid
flowchart TB
  subgraph TURN["Existing turn path, unchanged except one tool"]
    LEX["Router (Lex fulfillment)"] -->|"Event invoke"| PROC["Async processor<br/>Node 20, 30-90s by classification<br/>invokeBedrock loop"]
    PROC -->|"model calls<br/>delegate_subtasks"| DT["Delegate tool handler"]
  end
  DT -->|"1. conditional put<br/>fan-out record"| FT[("FanOut table<br/>PK fanOutId, TTL")]
  DT -->|"2. Event invoke"| COORD["Fan-out coordinator Lambda<br/>Node 22, Strands Graph<br/>timeout under 15 min"]
  COORD -->|"vend, as the orchestrator,<br/>leaf grant set"| VEND["assistant-vend"]
  subgraph G["Strands Graph, maxConcurrency = bound"]
    L1["Leaf agent 1"]
    L2["Leaf agent 2"]
    LN["Leaf agent N"]
    COL["Collate node:<br/>the orchestrator's profile"]
    L1 --> COL
    L2 --> COL
    LN --> COL
  end
  COORD --> G
  G -->|"AfterNodeCallEvent:<br/>leaf result written"| FT
  COL -->|"update the turn's placeholder<br/>as the orchestrator's bot"| CHIME["Amazon Chime SDK channel"]
  COORD -->|"on failure destination"| REC["Fan-out recovery:<br/>fail-soft reply,<br/>turn lock release"]
```

**Why a separate coordinator Lambda.** The processor's timeout is 30 to 90 seconds by classification and it is on `NODEJS_20_X`. A fan-out of a handful of model-driven leaves plus a collation pass does not fit that window reliably, and the SDK needs Node 22. The coordinator gets its own timeout, memory and reserved concurrency, and the processor's behavior on every non-delegating turn is untouched.

**Why Strands in the coordinator and not in the processor.** Orchestration decision 1 narrows Strands' value to the multi-agent layer. The processor's single-agent loop carries guardrail in and out, marker stripping, work-item proposals, prompt caching and task tools, and rewriting it on Strands buys parity. The coordinator is new code whose whole job is bounded parallel fan-out with per-node timeouts and a join, which is what `Graph` provides.

**Where the delegate tool lives** (orchestration open question). In the processor's tool config, uniform with the company-context and task tools: a `delegate_subtasks` spec added to `rawToolSpecs` and filtered by the profile allowlist through `filterToolSpecsByProfile`. An assistant whose profile does not list it never sees it. That is the switch; there is no feature flag. A task step may also require it (`requiresTool: ['delegate_subtasks']`, section 6.5): the step is then left only once a fan-out was dispatched from it, by the record and the refusal every required tool has (ADR-064 decision 3).

### 3.1 Two entry points

```mermaid
flowchart LR
  T["A person's turn:<br/>the delegate tool"] --> D["Fan-out dispatch:<br/>conditional put, Event invoke"]
  E["An ADR-061 event: a meeting arrival,<br/>verified by the router of the<br/>conversation's classification"] --> RT["The router runs the event workflow;<br/>its agent step is a fan-out<br/>of read-only leaves"]
  RT --> D
  D --> C["The same coordinator,<br/>leaf rules, IAM and ledger"]
  C --> R1["Turn entry: the consolidated reply<br/>replaces the turn's placeholder"]
  C --> R2["Event entry: the assistant posts<br/>as itself, unprompted (FR11b)"]
```

| | Turn entry | Event entry |
|---|---|---|
| Started by | The orchestrator model calling `delegate_subtasks` | An `agent` step of an [ADR-061](../../../design/decisions/061-a-welcome-is-a-workflow-an-event-starts.md) event workflow whose work is per person, handed on by the router of the conversation's classification; ADR-061's events are the one event model, so no feature wires its own rule to the coordinator |
| Fan-out key | The turn's `correlationId` | The event's natural key, for example meeting and attendee, or incident and round |
| Turn lock ([ADR-033](../../../design/decisions/033-a-conversation-answers-one-turn-at-a-time.md)) | Held, because the fan-out is the turn | Not taken. It answers no one, and holding it would queue people behind work they did not ask for. Rounds for the same subject serialize on their own fan-out record instead |
| Output | One reply in place of the placeholder | Messages the assistant posts as itself: room-wide, targeted to one member, or an in-place update of a message it owns |
| Ledger anchor | The turn's `exchanges` row | The message the fan-out posted |

[DESIGN-MEETING-ONBOARDING-AND-INCIDENT-SUBAGENTS.md](./DESIGN-MEETING-ONBOARDING-AND-INCIDENT-SUBAGENTS.md) is the first user of the event entry. No event reaches the coordinator except through the router: an `agent` step whose work is a fan-out of read-only leaves (one per person, or one per specialty of an investigation round) is handed here by the router that ran its workflow (ADR-061 decision 8, rule 10). An incident watch's network signal is not yet an ADR-061 event, so its rounds do not enter here until one is declared. Until sub-agent identity is settled, an `agent` step runs as one turn of the assistant in the processor instead.

## 4. Identity: leaves do not act

```mermaid
flowchart TB
  NEED["What a meetings leaf must do<br/>for one attendee"] --> R["Resolve the person,<br/>read the meeting record"]
  NEED --> D["Draft the greeting<br/>and the one-line reason"]
  NEED --> P["Propose the invite"]
  NEED --> X["Post into the channel"]
  R --> LEAF["Leaf: read-only tools<br/>under a narrowed session"]
  D --> LEAF
  P --> PROP["Leaf returns a proposal.<br/>FR3 and FR11 already require<br/>a person to confirm it, and it<br/>applies through the existing<br/>apply endpoint"]
  X --> ORCH["The collate node posts,<br/>as the orchestrator's own bot,<br/>on the orchestrator's vended session"]
  LEAF --> NOID["Needs no Amazon Chime SDK<br/>identity, no bearer, no lease"]
  PROP --> NOID
```

**Recommendation.** For this phase, adopt the "no identity of its own" candidate from orchestration decision 2, in its strongest form: a leaf holds no channel-acting capability at all. It reads within the parent's grants, reasons, and reports. Anything a person sees is posted by the orchestrator as itself, and anything consequential is a proposal that FR3 and FR11 already route through human confirmation and the existing apply endpoints (`lib/channel-creation.ts` stays the single place membership changes).

**What it settles.** No third identity kind, no lease table, no TTL reaping of identities, and the `/bot/*` bearer gap in orchestration section 8 does not reach a leaf because a leaf session cannot call Amazon Chime SDK messaging at all (section 7).

**What it gives up, stated plainly.** FR5 asks for "parallel per-attendee greeters, each a classification-bounded identity". Under this recommendation the greeters are parallel and classification-bounded, but the room sees one assistant greeting several people, not several greeters. The meetings design already says the assistant "greets as itself", so the experience matches it; FR5's identity clause is met in its attribution form (each greeting is attributable to its leaf in the ledger) rather than as distinct members. If the owner wants distinct visible greeters, decision 2 stays open and section 4 of this document is replaced; the rest of the design stands.

**The bound.** With nothing scarce to lease, orchestration decision 5's bound becomes a configured number rather than a pool size: cost and blast radius are what it limits. Section 6.3 sets it.

## 5. The leaf

### 5.1 Construction

```mermaid
flowchart LR
  BRIEF["Sub-task from<br/>delegate_subtasks"] --> CFG["Leaf config:<br/>parent profile version<br/>∩ delegation block<br/>∩ sub-task request"]
  CFG --> M["BedrockModel<br/>modelId: leaf model key<br/>within parent's catalog<br/>clientConfig: leaf session creds<br/>cacheConfig: on"]
  CFG --> T["Tools: wrappers over the<br/>processor's existing handlers,<br/>intersected allowlist,<br/>plus report_result"]
  CFG --> S["System prompt:<br/>briefing template + sub-task,<br/>no persona of its own"]
  CFG --> H["Hooks: the platform rules<br/>(section 5.2)"]
  M --> A["new Agent(...)"]
  T --> A
  S --> A
  H --> A
```

- **Model.** The delegation block names a leaf model key. Activation validates it against the parent classification's model catalog, the same check `validateBody` applies to the profile's own model. IAM is the second layer: the leaf session can invoke only the models its grant edges name.
- **Tools.** Leaf tools are thin `tool()` wrappers around the handlers the processor already dispatches (`load_company_context`, `load_platform_info`, the open-work reader, and so on). No handler is reimplemented; the dispatch chain in `async-processor-core.ts` is refactored so each handler is callable by name from both runtimes. Work-item and task-advance tools are not offered to a leaf.
- **No persona.** A leaf is not an assistant and carries no persona or display name. The briefing template from the delegation block plus the sub-task is its whole prompt. Only the collate node speaks, and it speaks with the orchestrator's persona, language and profile version (tenet P5).

### 5.2 The platform's rules, as hooks

The leaf must obey every rule a normal turn obeys. Each attaches at one hook, and each calls the processor's existing function after that function is moved out of `async-processor-core.ts` into a shared module. Two implementations of a guardrail policy is the failure this avoids.

| Rule | Hook | Implementation reused |
|---|---|---|
| Input guardrail on what the leaf is sent beyond the version's own briefing: the purpose and its subtask, where the orchestrator quotes any person-supplied text (`leafGuardedInput`) | `BeforeInvocationEvent` | `applyInputGuardrail`, with the profile-selected guardrail and the deployment default, and its existing fail-open posture |
| Tool allowlist, second layer after IAM | `BeforeToolCallEvent`: set `cancel` for any tool outside the intersection | `filterToolSpecsByProfile` semantics |
| Iteration bound | `BeforeModelCallEvent`: count calls, end the loop at `MAX_TOOL_ITERATIONS` | The processor's constant, so both runtimes share one number |
| Abort on node timeout | Each tool wrapper forwards the `AbortSignal` | New, and required: Strands cancellation is cooperative |
| Output guardrail and marker stripping on the leaf's result text | `AfterToolCallEvent` on `report_result` | `applyOutputGuardrail`, `stripMessageMarkers`, `stripReasoningTags` |
| Usage capture for the ledger | `AfterModelCallEvent` | New accumulator, written per leaf (section 8) |

**Where the reused functions live (P0).** Each is already outside the core: `applyInputGuardrail` and `applyOutputGuardrail` in `backend/lambda/src/lib/turn-guardrails.ts`, `filterToolSpecsByProfile` in `backend/lambda/src/lib/turn-tools.ts`, and `stripMessageMarkers` and `stripReasoningTags` in `backend/lambda/src/lib/message-markers.ts`, which the core and the processor entry import rather than declare. So the marker extraction P0 names has nothing left to move. `MAX_TOOL_ITERATIONS` is a module constant of `backend/lambda/src/lib/async-processor-core.ts` that the core does not export; P2 exports it from one module both runtimes import, and adds `fan-out-reuses-turn-rules.test.ts` (section 10) once a leaf runtime exists to compare.

**Why not `BedrockModel.guardrailConfig`.** It applies a guardrail inside Converse with one id and version. The platform's guardrail is `ApplyGuardrail` with a profile selection, a deployment fallback, findings capture per turn and a fail-open rule. Using the SDK option would create a second guardrail behavior that disagrees with the first on exactly the cases that matter (fallback and failure).

## 6. The fan-out

### 6.1 Turn flow

```mermaid
sequenceDiagram
    autonumber
    actor P as Person
    participant PR as Async processor
    participant FT as FanOut table
    participant C as Coordinator
    participant V as assistant-vend
    participant L as Leaves (Graph)
    participant K as Collate node
    participant CH as Channel

    P->>PR: "set up Thursday with Priya, Marco, Dana"
    PR->>CH: placeholder (existing behavior)
    PR->>PR: invokeBedrock calls delegate_subtasks
    PR->>FT: put fanOutId = correlationId,<br/>attribute_not_exists
    PR->>C: Event invoke {fanOutId}
    PR-->>PR: loop ends, placeholder ownership<br/>handed to the coordinator
    C->>V: vend as the orchestrator, leaf grant set
    C->>V: vend as the orchestrator, speak grant set
    par up to maxConcurrency
      C->>L: leaf 1
      L->>FT: AfterNodeCallEvent: leaf result + usage
    and
      C->>L: leaf N
      L->>FT: leaf result + usage
    end
    C->>K: all leaves terminal or timed out
    K->>CH: update the placeholder:<br/>ONE consolidated reply,<br/>proposals attached
    C->>FT: status = COMPLETED
    Note over C: turn lock released by the same<br/>path a normal turn uses
```

**The wait is event-driven** (orchestration open question, tenet D6). The orchestrator's turn does not wait or poll. It hands the placeholder to the coordinator, which owns the turn until the consolidated reply replaces the placeholder, the same handover battle uses between round 1 and its orchestrator. The only time-based element is the absence case: a coordinator that dies is caught by its Lambda on-failure destination, and a backstop sweep over expired `RUNNING` records catches the destination itself failing. That sweep is the reconciliation tenet D6 allows, not the primary path.

**One turn at a time.** [ADR-033](../../../design/decisions/033-a-conversation-answers-one-turn-at-a-time.md) holds the conversation's turn lock for the duration of a turn. A fan-out is one turn, so the lock is held until the coordinator finalizes or the recovery path releases it, and a person's next message is queued as it would be behind any long turn. The queued-message acknowledgement names the fan-out in progress.

### 6.2 Contracts

```typescript
// delegate_subtasks input, the only thing the orchestrator model writes.
interface DelegateSubtasksInput {
  purpose: string;                       // one line, shown in the drill and the reply
  subtasks: Array<{
    key: string;                         // stable within the fan-out, e.g. a person key
    task: string;                        // what this leaf is asked to do
    tools?: string[];                    // narrows the leaf allowlist; never widens it
  }>;
}

// report_result input, the only way a leaf finishes.
interface LeafResult {
  key: string;
  status: 'completed' | 'partial' | 'failed';
  summary: string;                       // one line: what this leaf did
  draft?: { text: string };              // text the collate node may post
  proposals?: Array<{ kind: string; payload: unknown }>;  // applied only on confirmation
  error?: string;
}
```

A leaf that ends without calling `report_result`, or whose node times out, is recorded as `failed` with the reason, never omitted.

### 6.3 Configuration

The delegation block is part of the assistant's versioned profile body, so it is edited as a draft, validated, activated and rolled back like every other behavior field ([SPEC-PORTABLE-PROFILES](./SPEC-PORTABLE-PROFILES.md)).

| Field | Meaning | Validation at activation |
|---|---|---|
| `delegation.maxLeaves` | Hard cap on subtasks per fan-out, also the Graph `maxConcurrency` | 1 to a deployment limit (proposed 10) |
| `delegation.leafModelKey` | The leaf model | In the classification's model catalog |
| `delegation.leafTools` | The leaf allowlist | A subset of the profile's own `tools`, excluding state-changing tools |
| `delegation.briefing` | The leaf prompt template | Size limit, like `persona` |
| `delegation.nodeTimeoutMs`, `delegation.timeoutMs` | Graph `nodeTimeout` and `timeout` | `timeoutMs` below the coordinator's Lambda timeout minus the collation margin |

A subtask list longer than `maxLeaves` is refused by the delegate tool with a result the orchestrator model reads ("at most N at once"), not truncated silently. Waves of `maxLeaves` are a later decision, not a hidden behavior.

**BUILT** (section 14). The block is keyed by intent on the version body, `delegation: { "<intent>": { maxLeaves, leafModelKey, leafTools, briefing, nodeTimeoutMs, timeoutMs } }`, and declaring it is the switch: `delegate_subtasks` is offered on a turn of that intent and no other, without being listed in `tools`. As built: `maxLeaves` 1 to 10; `leafModelKey` a model the version itself answers on (decision R1), which is stricter than the catalog; `leafTools` within the version's `tools` and within the read-only tools a leaf may run (`load_company_context`, `load_platform_info`, `read_deployment_health`, `search_corporate_travel`); `briefing` at most 1,500 characters, because the block rides the definition inline; `timeoutMs` from 5,000 to 240,000 (the coordinator's 300-second timeout less a 60-second collation margin) and `nodeTimeoutMs` from 5,000 to `timeoutMs`. A sub-task asking for a tool outside the block is refused with a result the model reads, never quietly narrowed.

### 6.4 Fan-out record

```mermaid
stateDiagram-v2
    [*] --> RUNNING: conditional put by the delegate tool
    RUNNING --> RUNNING: run claimed once (runClaimedAt)
    RUNNING --> COLLATING: every leaf terminal or timed out
    COLLATING --> COMPLETED: consolidated reply posted,<br/>or by recovery once replyPostedAt is set
    RUNNING --> RECOVERED: coordinator failed,<br/>recovery posts the fail-soft reply
    COLLATING --> RECOVERED: collate failed before the reply was posted
    COMPLETED --> [*]
    RECOVERED --> [*]
```

Table `FanOut`: PK `fanOutId` (the turn's `correlationId`, so a duplicate dispatch is the same fan-out), attributes `state`, `channelArn`, `placeholderMessageId`, `leaves` (map by key: status, summary, usage), `runClaimedAt`, `replyPostedAt`, `ttl`. Transitions are conditional writes, the `BattleState` idiom. An asynchronous invoke is delivered at least once, so a coordinator claims the run (`claimFanOutRun`) before any leaf starts, and a second delivery runs none. Once the reply replaces the placeholder it is marked (`markReplyPosted`), and a recovery after that completes the fan-out and leaves the reply in place. The record is coordination state and ages out; the facts it held reach the ledger (section 8), which is where they are read from afterwards.

### 6.5 The first consumer: incident triage

**BUILT in configuration, NOT RUN on a deployment.** The demo's Ops version declares the block and the tests in section 14 verify it; no deployment has run a fanned-out first look. Incident triage is the first application of the fan-out, ahead of meetings, because everything around it already runs: the incident conversation and its `ops-room` workflow, the **First look** step taken by the ops assistant on its own session, which already holds the read of the alarm in Amazon CloudWatch, and the process view that times the step as a stage (DESIGN-PROCESSES section 6). The fan-out changes what happens inside that one step and nothing around it. The meetings application waits on assistant-meeting work that is not built (SPEC-ASSISTANT-MEETINGS FR4, FR5, FR17).

```mermaid
flowchart LR
  A["Alarm opens the incident<br/>(built)"] --> FL["First look step<br/>ops assistant, its own session"]
  FL --> C["Coordinator<br/>(Graph)"]
  C --> L1["Leaf: telemetry of the<br/>alarm's service<br/>read_deployment_health"]
  C --> L2["Leaf: the runbook and<br/>known issues<br/>load_company_context"]
  C -.-> L3["Leaf: what changed recently<br/>NOT BUILT: no change-history<br/>tool a leaf may run"]
  L1 --> CO["Collate"]
  L2 --> CO
  CO --> P["One first look, posted by<br/>the ops assistant as itself"]
  CO --> PR["Any consequential action<br/>is a proposal a person<br/>confirms on a card"]
```

- **Where it is declared.** The Ops version's `delegation` block on `incident_first_look`, the intent the **First look** step asks Ops for (`opsDelegation`, `demo/portable-assistants/ops-assistant-manifest.ts`), which both demo editions' versions carry and `npm run ops-assistant -- import` lands. As declared: `maxLeaves` 2; `leafModelKey` `haiku`, which the version already routes its greeting and acknowledgment to; `leafTools` `read_deployment_health` and `load_company_context`, both on the version's `tools` and both read-only; a briefing of under 1,000 characters; `nodeTimeoutMs` 60,000 and `timeoutMs` 120,000. The intent's `instructions` in the ops pack (`demo/stratum-company/intent-packs.ts`) say that every read of the incident's health, the first look and any later read, delegates, one subtask per investigation, and that a short question about a figure already posted is answered directly without a new read; its `tools` list `load_company_context` beside the step's read tools, because a leaf runs only tools its turn holds. The third investigation the design names, what changed recently, is **NOT BUILT**: no read-only change-history tool exists for a leaf. Declaring the block is a version change: reviewed, activated and rolled back like any other, and comparable in an experiment against the version without it.
- **The step requires its fan-out.** `reading_health` declares `requiresTool: ['delegate_subtasks']`, and its prompt tells the model to publish the conversation's dashboard first where `publish_dashboard` is available (the dashboard is its own message, and the delegate call ends the turn), then to call `delegate_subtasks` once with the two investigations, telemetry for the alarm's service on `read_deployment_health` and the runbook and known issues on `load_company_context`, within the block's `maxLeaves` of 2. The report it asks for, customer experience, the firing alarms and the one thing to check first, is written by the collation, which answers on the turn's own system prompt (`collate.systemPrompt`), so the step's prompt is the collation's too. The requirement is the one every required tool has (ADR-064 decision 3), with no path of its own: the dispatch is recorded on the task under `tool:delegate_subtasks:` for the step's entry (`recordRequiredToolRun`, `backend/lambda/src/lib/async-processor-core.ts`, reading the requirement from the task's own machine, `machinesOfTask`, as the declared move does), and the step's declared move is held until it is (`takeDeclaredAutoMove`). The fan-out carries the entry it was dispatched from (`FanOutTaskStep.entry`, `stepEntryOfTurn`), and its settle records and moves only while the task is still on that entry, writing the record only where the dispatch's did not land (`takeTaskOutcome`); a fan-out of an earlier entry of a step the task left and re-entered posts its answer and moves nothing. A version that runs `incident_first_look` without declaring its `delegation` is refused at validate and activate (`required_fan_out_not_delegated`, `requiredFanOutErrors`; a read that check needs that fails refuses retryably, `required_tools_unreadable`), so no version validated or activated since can leave the requirement unmet. A version active from before its machine required the fan-out, or a rollback to one, can: each first look is then held in `reading_health`, its answer says the step waits on the assistant's setup (`stepRequirementUnconfigured`, never the line that asks the person to ask again), and the operators are told once per version (`required-fan-out-undeclared`, `backend/lambda/src/lib/required-fan-out-hold.ts`), naming the version and the fix: import or activate a version that declares the block. Both editions' Ops versions run the platform's machine and declare the block.
- **A read the fan-out could not serve holds the step and says so.** The delegate tool is withheld from a private exchange, a reading, a duel side, a stop evaluation and a turn with no channel or bot, and refused by a dispatch with no placeholder or no coordinator. A turn in `reading_health` that answers without a fan-out leaves the task in the step: the held move is recorded among the turn's steps as a `platform-action:advance_task_state` step with `errorClass: 'workflow_refusal'` and `refusal: 'required_tool_not_run'`, and the answer ends with the `stepRequirementNotMet` template, which says the step is not done and to ask again in the conversation. Nothing fakes the requirement and nothing passes it. For the first look as shipped this does not arise on its first read: the `ops-room` workflow's create-task step opens the task visible to the conversation, and the pickup turn that works it answers the step's placeholder in the room, so the exchange is public. It can arise on a later read: a person who asks Ops privately (a targeted message) for another read is answered on a private turn, which cannot fan out, so the task stays in `reading_health` and that person is told to ask again in the conversation. Where that private turn moved the task into the step, the entry it made has no turn counted against it and no pickup claimed, so the assistant's own pickup (ADR-063 decision 5, `pickupReadiness`) takes it up in the room, where the turn is public and the fan-out runs. A turn that answers in a step it found already entered counts against that entry, so the step waits for the next request in the conversation, as it does after a public turn whose model answered without delegating.
- **The step does not refuse the delegate tool.** The **First look** task's `reading_health` step declares its own `tools`, and a step's tools narrow everything else the turn is offered; the delegate tool, offered because the version declares the block, is the one call a step's narrowing does not refuse (`invokeBedrock`, `backend/lambda/src/lib/async-processor-core.ts`).
- **What each leaf reaches.** Only what the ops assistant's session reaches, narrowed further to the leaf's read-only tools (section 7). A leaf at `premium` reads nothing a `premium` ops assistant could not, and IAM refuses the rest. A leaf posts nothing and holds no identity in the conversation (section 4).
- **What people see.** One first look from the ops assistant, saying which investigations it ran and, where one failed or timed out, that the look is partial and which part is missing (fail-soft collation, section 9). A leaf's typed proposal is offered on a card to the person whose turn fanned out (section 7.2); a first look the workflow opened, with no person asking, offers no card, and a leaf names any recommended change in its summary instead. No leaf and no collation acts on the system.
- **What does not change.** The incident's other steps, its owner task, customer messaging, the review and every permission outside the ops assistant's session.
- **The step moves on once, as after a single turn.** The `reading_health` step moves to `findings_shared` once its turn answers (`auto`). A turn that fans out returns before that move, so the delegate call records the task and the step it arrived in on the fan-out record (`task`), and the settle the coordinator asks the processor for takes the step's outcome before it settles the lock (`takeTaskOutcome`, `backend/lambda/src/lib/fan-out-settle.ts`): a COMPLETED fan-out records the step's required fan-out again, once per entry (`recordToolRun`, a claim a second write finds taken), then takes the declared move with the function the single turn uses (`takeDeclaredAutoMove`, `backend/lambda/src/lib/declared-move.ts`), which takes it only once every tool the step requires ran, and a RECOVERED one takes the failed turn's path, the task marked failed with the reason (`failTaskOfTurn`, the path `handleProcessingError` takes). The outcome is claimed once on the record (`claimTaskSettle`, a conditional write), so a settle delivered twice moves the task once, and it is taken only while the task is still on the step the fan-out left it on. A fan-out with no task takes nothing.
- **The turn carries the task's intent.** The **First look** turn is a pickup: the router names the task ready (`handleTaskReady`, `backend/lambda/src/lib/router/workflow-runs.ts`), posts the step's placeholder and maps it to the turn's correlation, and dispatches the turn with `intent: task.taskType` (`dispatchTaskPickup`), as a person's message the classifier places in a task carries the task's type (`intent-classifier.ts`). The processor then offers the delegate tool for `incident_first_look` (`delegationFor(active.delegation, event.intent)`) and answers by its instructions, and the placeholder is what the coordinator's reply replaces; a turn with no placeholder is refused the fan-out with a result the model reads, and answers directly.

## 7. Security and IAM

```mermaid
flowchart TB
  RR["Routing record for the turn<br/>(written by the router)"] --> V["assistant-vend: AssumeRole<br/>into the classification's acting role,<br/>under AssistantActingBoundary-{classification}"]
  V --> LS["Leaf session<br/>grant edges: base, context, models-*,<br/>telemetry only for an observability role<br/>NO channel messaging"]
  V --> SS["Collate session<br/>grant edges: base, speak<br/>bearer pinned to the orchestrator's bot"]
  LS --> LEAF["Every leaf in the Graph"]
  SS --> COL["Collate node only"]
```

- **Two sessions, both narrowed from the orchestrator's grant.** The coordinator vends twice through the existing `assistant-vend`, keyed by the turn's routing record, so both sessions carry the orchestrator's `assistant`, `bot`, `classification` and `role` tags and sit under its permissions boundary. The leaf session uses a new `leaf` grant edge set that omits channel messaging; this is delegation by narrowing a vended, recorded grant (tenet D4), not a new role.
- **Deny tests, which are the proof** (tenet P4). A leaf session's `SendChannelMessage`, `CreateChannelMembership` and `UpdateChannelMessage` are denied. A leaf session cannot invoke a model outside its grant edges. A leaf session cannot read another classification's `context/` prefix. Each is asserted against the deployed policies, the way the classification boundary tests already are.
- **Two layers on every leaf capability.** Tools: the `BeforeToolCallEvent` allowlist and the session's IAM. Models: activation-time catalog validation and the grant edges. Context: the tool's own scoping and the boundary's prefix deny.
- **Injection.** Attendee names and meeting text reach a leaf only through the briefing, which passes the input guardrail. A leaf's text reaches the room only through the collate node, which passes the output guardrail and marker stripping a second time on the consolidated reply.
- **Blast radius.** One turn can start at most `maxLeaves` model-driven leaves, each bounded by `MAX_TOOL_ITERATIONS` and `nodeTimeoutMs`. The coordinator's reserved concurrency bounds simultaneous fan-outs per deployment.

### 7.1 Decisions on reach, tracking and hand-offs (owner, 2026-11-29)

These are decisions, not proposals, and the build holds each one (section 14).

| # | Decision | How it holds |
|---|---|---|
| R1 | **A sub-agent's reach never extends beyond its assistant.** Not the classification: the orchestrating assistant | A leaf's model is one the assistant's ACTIVE VERSION answers on (its default, classifier, each route's primary and fallback, each step override), refused at activation (`delegationBlockErrors`, `backend/lambda/src/lib/fan-out-delegation.ts`) and again by the vend at runtime (`leafDefinitionRefusal`, `backend/lambda/src/lib/fan-out-leaf-session.ts`). Its tools are the assistant's own, among the read-only tools a leaf may run (`LEAF_TOOLS`), refused the same two ways. Its session is the assistant's own turn session narrowed (`leafEdgesFor`): a subset of that session's grant edges, never a separate broader role, and the vend refuses an edge set that is not a subset |
| R2 | **Every step of a sub-agent is tracked, and analytics drill down to it** (tenets D7 and "every turn measured whoever started it") | Each leaf's ledger row carries its model calls, each tool call with its outcome and time, its guardrail findings on its briefing and its result, and the models it used, from the same functions a turn records them with (section 8). The process view drills from a stage to its fan-out and to each leaf |
| R3 | **No direct path out.** A leaf cannot reach a connector sender, the typed creator, a workflow step, another assistant's processor or router, EventBridge, SES or any outbound call except through a declared read-only tool whose host the tool fixes | Three layers: the hooks refuse a tool outside the leaf's allowlist before it runs; the leaf session's inline policy denies every action but its model call and its reads; the acting role's boundary denies the same to any session carrying the `leaf` tag (section 7) |
| R4 | **Every hand-off out goes through the existing controlled paths**, and is auditable end to end | A leaf returns anything consequential as a typed proposal; the collation offers it as a card the orchestrating assistant posts to the person the step names; only that person's confirmation runs it, through the existing apply endpoint (section 7.2) |

### 7.2 Handoffs out of a fan-out

**BUILT**, in commit 40217da3a, verified by `backend/test/lib/a-fan-out-hands-out-only-proposals-a-person-confirms.test.ts`.

```mermaid
flowchart LR
  L["Leaf: report_result<br/>typed proposals, never an act"] --> C["Collation"]
  C --> O["offerFanOutProposals<br/>proposal record in the token store<br/>origin: fanOutId, leafKey"]
  O --> K["Card, posted by the orchestrating<br/>assistant as itself, to the person<br/>the step names"]
  K -->|"apply, by that person only"| A["Existing apply endpoint<br/>proposals-api.ts: claimed once,<br/>the act, actResult recorded"]
  K -->|"decline, expiry, another member"| R["Refused and recorded,<br/>nothing sent"]
```

A leaf acts on nothing outside the fan-out. Anything its result would change elsewhere returns as a typed proposal in its `report_result`, and the coordinator passes each one to `offerFanOutProposals` (`backend/lambda/src/lib/fan-out-proposals.ts`). There it becomes an ordinary proposal record in the token store (`backend/lambda/src/lib/proposals.ts`), carrying the leaf it came from (`origin: { fanOutId, leafKey }`), and a private confirmation card the orchestrating assistant posts as itself to the person who asked. Only a declared proposal op (`open_conversation`, `request_person`, `request_call`) with a payload that passes the draft rule is offered; every other kind (a vendor note, a rollback, a task for another team) is refused and audited with its leaf, and is never stored or acted on, because no op for it exists yet. The act runs only when that person applies the card at the existing apply endpoint (`backend/lambda/src/proposals-api.ts`), which claims it once, performs it with the grant the assistant does not hold, and records the outcome and the act's answer (`actResult`) on the record and on a `proposal_decided` audit line naming the proposal's audit id and its leaf. Refused and expired decisions write a `proposal_refused` line and send nothing, so one query over `(fan_out_id, leaf_key)` walks leaf, proposal, who decided and what was done. The act functions' own records (the invitations function, the typed creator) do not yet carry the proposal id; the link lives on the proposal record and the apply audit line.

### 7.3 What the archive keeps of a fan-out

**BUILT**, in commits 1d7112eed and 8edb87362, verified by `backend/test/the-archive-keeps-each-fan-outs-exchange.test.ts` and `frontend/packages/admin/src/components/admin/FanOutDrill.archive.test.tsx`.

```mermaid
flowchart LR
  CO["Coordinator<br/>reply posted, or recovery"] -->|"one AE_FAN_OUT fact<br/>kinesis:PutRecord, that stream only"| ST["The archive's message stream"]
  ST --> FH["Firehose"] --> S3["S3 archive<br/>system of record"]
  ST --> AR["Archival"] --> MT["messages table<br/>conversation, classification, asker"]
  MT --> RD["The conversation's message read<br/>?fanOutId="]
  RD -->|"admin: the credential vended<br/>for that one conversation"| DR["Leaf drill:<br/>briefing and result"]
  RD -->|"team: its own assistant's fan-out,<br/>a stated reason, recorded first"| DR
```

Each fan-out's internal exchange is archived in the S3 archive, the system of record, as one platform fact (`AE_FAN_OUT`, `backend/lambda/src/lib/fan-out-archive.ts`) on the stream the conversation archive already reads. It carries the subtask list, each leaf's briefing as sent (its rendered prompt, tools and model), each leaf's structured result as collation received it, and the collation's input, linked to the reply's message id and the fan-out id; individual model calls are not recorded. Every part is capped, so the fact stays far below the stream's 1 MB record limit, and it is written inline with no second store. The Firehose copies it into the archive and archival projects it into the messages table, filed against the conversation, its classification and the person who asked, so it is erased with that person as every archived event is. The archive is never edited, so a redaction of the reply is its own archived event and does not erase the fact, as for every message (SPEC-ACCESS-AND-CONTROLS-AUDITING; the redaction-versus-erasure question there stays **OPEN**). It is read only through the conversation's message read (`?fanOutId=`): an admin on the credential vended for that one conversation, and a team on its assistant's route with a stated reason, recorded before anything is returned, and only for a fan-out its own assistant ran. The process view's leaf drill opens a leaf's briefing and result through that read, beside its ledger row. Like every platform fact, it lands under the S3 archive's `user_type=unknown` partition; its classification is carried on the row.

## 8. The ledger

This implements orchestration section 5a. It is a precondition: the coordinator does not ship before leaf rows are recorded.

```mermaid
flowchart LR
  HOOK["AfterModelCallEvent per leaf:<br/>model, input, output,<br/>cache-read tokens, model ms"] --> FT[("FanOut record")]
  FT --> MA["Out-of-band analytics item<br/>for the consolidated reply's<br/>messageId: fanOutId + leaves[]"]
  MA --> KA["kinesis-archival merges it,<br/>as it merges turn analytics"]
  KA --> ARCH[("S3 archive:<br/>system of record")]
  KA --> AUR[("Aurora: exchanges.fan_out_id<br/>+ fan_out_leaves table")]
  AUR --> VIEW["Turn totals DERIVED<br/>by SUM over leaves"]
```

- **A third kind of row.** `fan_out_leaves` (`fan_out_id`, `leaf_key`, `status`, `model_id`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `model_ms`, `tool_ms`, `summary`, `error`), keyed to its turn. A leaf is not an assistant and never appears in per-assistant rollups.
- **`fan_out_id` is an indexed column** on `exchanges`, lifted the way `battle_id` was in migration 057, so a fan-out is joinable without JSONB.
- **Totals are derived, never asserted.** The turn's tokens and cost are the sum of its leaves plus the orchestrator's and collate node's own calls. Wall clock and total compute are recorded as two numbers.
- **Where it is held.** Leaf facts travel on the consolidated reply's out-of-band analytics record, the path `writeMessageAnalytics` and `kinesis-archival` use for every turn's analytics, into the Aurora projection. That record lives in the message analytics table, which archival reads and which keeps a record seven days, and the S3 archive's Firehose copies the message stream's own events, so in Aurora mode the leaf facts, like every turn's tokens and model, reach the projection and not the S3 archive. **OPEN:** carrying them into the S3 archive; the platform-fact records the stream already carries (`backend/lambda/src/lib/archive-facts.ts`, copied by the Firehose and projected by archival) are the existing seam for a fact no message carries. Nothing is emitted only to traces.
- **Evaluation is unchanged.** The exchange is judged per intent, as every exchange is. A leaf is not scored.

**BUILT (P1)**, in commit 8fbe8d93b, written by code only the tests call until the runtime exists:

| Part | Code | Verified by |
|---|---|---|
| The leaf row and the exchange's fan-out id | Migration `backend/lambda/src/analytics-aurora/schema/114-a-fanned-out-turn-records-every-leaf.sql`: `fan_out_leaves` (the columns above, plus `channel_arn`, `source_message_id`, `created_at` and `archived_at` as provenance, unique on `fan_out_id, leaf_key`, status checked to `completed`, `partial` or `failed`) and `exchanges.fan_out_id` with a partial index on `(fan_out_id, created_at DESC)` | `backend/test/analytics-aurora/every-leaf-of-a-fan-out-reaches-the-ledger.test.ts` |
| The writer and its types | `writeFanOutReplyAnalytics`, `FanOutLeaf`, `FanOutAnalytics` (`backend/lambda/src/lib/fan-out-ledger.ts`): the reply's analytics record carries `fanOutId` and `leaves[]`; an undeclared status reads as `failed`, a leaf is one entry per key, text is capped | the same |
| The projection | `fanOutOfRecord`, `writeFanOutLeaves` and `linkFanOutExchanges` (`backend/lambda/src/analytics-aurora/fan-out-leaves.ts`), called from the archival batch (`backend/lambda/src/analytics-aurora/kinesis-archival.ts`): an assistant's create or update only, the leaf rows after the messages, and the exchange's id after every pairing path, filling only a NULL | the same, including a person's message and a redaction writing no leaf |

**BUILT (P2, decision R2)**, in commits fcddc0c9a and aff48bcda, verified by `backend/test/analytics-aurora/a-fan-out-drills-down-to-each-leaf.test.ts` and `frontend/packages/admin/src/components/admin/ProcessesPanel.fan-out.test.tsx`. Every step a leaf takes is recorded. The leaf's ledger entry carries its model calls (`iterations`), each tool call with its outcome (`ok`, `refused` by the allowlist before it ran, or `error`) and its time, its guardrail findings on its briefing and its result in the shape a turn records them, and the models a fallback moved it across (`modelsUsed`). `fanOutLeafOf` validates and caps these, and archival writes them into `fan_out_leaves` (migration 115, `backend/lambda/src/analytics-aurora/schema/115-a-leaf-records-every-step-it-took.sql`). The `fan_out_leaves` query (`FAN_OUT_LEAVES_SQL` and `fanOutDrillRows` in `backend/lambda/src/analytics-aurora/analytics-query.ts`) reads one fan-out through the reply that recorded it, filtered by assistant and clearance (`ASSISTANT_FILTERED_QUERIES`), so a team sees only its own assistants' leaves. A leaf's summary and error are conversation content: the query returns them only to a read that states its reason, recorded as any content read is (`analytics_content_read`), and answers every other read with the figures and statuses alone. It prices each leaf and the orchestrator's own calls by the one rate table, so a fan-out's cost is the sum of its leaves plus the orchestrator's calls and equals the stage's cost. The Processes panel opens a fanned-out stage's leaf count into the drill (`frontend/packages/admin/src/components/admin/FanOutDrill.tsx`): wall time beside compute, leaf count, cost and the partial flag, then each leaf's model, tokens, cost, time, model calls, guardrail outcome, status and summary, opening to each tool call.

### 8.1 What the process analytics gain, and why

**BUILT (P1), awaiting the runtime**, in commits 568aef98b (the query) and d7cd78cf6 (the console). A stage's cost is the model tokens of the messages its step posted, priced once by the one rate table (`step_usage` and `stepCosts`, `backend/lambda/src/analytics-aurora/analytics-query.ts`), and a stage's time runs from the step's first message to the next labeled step's (DESIGN-PROCESSES section 6). A leaf posts no message, so without the join below its tokens reach no stage: the first look would show the coordinator's and the collate node's cost alone, and a step that ran three investigations would look as cheap as one that ran none.

| Measure | Today | With the fan-out | Why |
|---|---|---|---|
| Stage cost | Tokens of the step's own messages | Plus every leaf's tokens, joined through `fan_out_id` on the consolidated reply's exchange to its `fan_out_leaves` rows, priced by the same rate table | The step's true cost is what the platform team decides on: a fan-out multiplies model calls, and a cost that leaves them out is a number that disagrees with the bill (tenet D7) |
| Stage time | First message of the step to the next labeled step | Unchanged | The time a person waited is wall clock, and that is what the stage already measures; parallel leaves shorten it, which is the point of fanning out |
| Stage compute | Not shown | The sum of the leaves' and the coordinator's model and tool time, beside the stage time | With leaves in parallel, compute exceeds wall clock; showing both says what the parallelism bought and what it cost |
| Leaves per stage | Not shown | The count, each leaf's status, and how many collations were partial | A partial first look is a quality fact, and the review of an incident needs to know the first look was missing a part |
| Per-assistant rollups and effectiveness | Per assistant, per intent | Unchanged: a leaf is not an assistant and appears in none | An assistant's effectiveness stays comparable across versions; the fan-out is attributed to the ops assistant's turn and its step, not to a phantom assistant |
| Experiments | Two versions of one assistant | The version with `delegation` against the one without, on the same incidents, reading stage time, stage cost and the incident's time to mitigate | Whether fanning out is worth its cost is answered on real traffic, as every other change is |

**Where the facts live.** Each leaf's row reaches the Aurora projection on the consolidated reply's out-of-band analytics record, the path turn analytics already take (section 8, which also names what is open about the S3 archive). The Strands SDK's own traces are a debugging aid and never the record: a stage's cost and time are read from the archive and its projection alone (tenet D7). Totals are derived by summing the rows, never written as a second number that could disagree with them.

**What is built.** The process runs query (`getProcessRuns`) reads, per run and step, the fan-outs the step's messages ran (`step_fan_outs`: a step message's exchange with a `fan_out_id`) and their leaves (`step_leaves`: the `fan_out_leaves` rows of that id recorded by that reply's conversation and message id, so a leaf another run's reply recorded is never counted). The leaves' tokens join the step's usage per model and are priced by `stepCosts` as the step's own are; a leaf's cache-read tokens are recorded and, as for a turn's, not priced, because the rate table has no cache-read rate. Each run row carries `step_fan_outs` (`stepFanOuts`): the step's fan-outs, its leaves by status, the fan-outs with a leaf that did not complete (partial collations), and its compute, derived as the leaves' and the step's own messages' model and tool time. A step with no fan-out has no entry and its cost is its own messages' alone. The Processes panel (`frontend/packages/admin/src/components/admin/ProcessesPanel.tsx`) shows a fanned-out stage's compute per run under its time, its leaf count under its cost, a flag counting partial collations, and one help line; a stage with no fan-out renders as before. Verified by `backend/test/analytics-aurora/a-fanned-out-stage-costs-every-leaf.test.ts` and `frontend/packages/admin/src/components/admin/ProcessesPanel.fan-out.test.tsx`.

**What it proves.** The design is done only when a deployed incident's process view shows the first look's cost including its leaves, its compute beside its time, and its leaf count, and an experiment between the two versions reads them.

## 9. Failure handling

| Failure | Behavior the person sees | Mechanism |
|---|---|---|
| Some leaves fail or time out | One reply naming both halves: "invited Priya and Marco; could not reach Dana. Retry?" | The collation reads every leaf's terminal record, including failures. The Graph throws when one node passes `nodeTimeout` and returns no node result, so each leaf's outcome is read from its own captured report: a leaf that reported is kept, the timed-out one is recorded as timed out (`leafOutcomesAfterGraph`, `fan-out-graph.ts`) |
| Every leaf fails | One reply saying so and offering to retry | Same, with no drafts |
| Coordinator crashes or times out | One fail-soft reply replacing the placeholder, never a placeholder left spinning; a reply already posted stands | Lambda on-failure destination, which completes a fan-out whose reply is marked posted rather than replacing it; backstop sweep on expired `RUNNING` (**NOT BUILT**) |
| Duplicate dispatch of the same turn | No second fan-out | Conditional put on `fanOutId = correlationId` |
| Duplicate delivery of the coordinator's event | No second set of leaves | The run claim (`runClaimedAt`), a conditional write before any leaf starts |
| Leaf model throttled | Retried within the node timeout, then recorded as failed | The SDK's `DefaultModelRetryStrategy` on each agent, `maxAttempts` `LEAF_MODEL_ATTEMPTS` (3), with its backoff; a retry is the same iteration and does not count against the iteration bound |
| Leaf tool ignores the abort | The node is recorded as timed out; the stray call cannot post anything because the leaf session cannot | Cooperative cancellation plus the leaf session's deny |

## 10. Testing

| Level | What it proves | Proposed file |
|---|---|---|
| Unit | Leaf config intersection (profile, delegation block, sub-task); `maxLeaves` refusal; the iteration-bound and allowlist hooks; result collation including partial and total failure; fan-out state transitions | fan-out-*.test.ts under backend/test/lib (proposed) |
| Unit | The guardrail, marker and tool handlers are the same functions in both runtimes (import identity, not copies) | fan-out-reuses-turn-rules.test.ts (proposed) |
| Synth | The `leaf` grant edges omit channel messaging; the coordinator runs Node 22 with an on-failure destination | additions to `backend/test/cdk-synth.test.ts` |
| Deployed deny | Leaf session denied channel messaging, out-of-grant models, other classifications' context | a-leaf-cannot-speak.spec.ts under tests/e2e (proposed) |
| End to end | A request that fans out to three subtasks produces one reply, three leaf rows whose sum equals the turn's tokens, and a released turn lock; a forced leaf failure produces the partial reply | delegated-fan-out.spec.ts under tests/e2e (proposed) |

## 11. Rollout

```mermaid
flowchart LR
  P0["P0 Enablers<br/>extract guardrail, marker and<br/>tool handlers from the core;<br/>Node 22 for the new function"] --> P1["P1 Ledger<br/>fan_out_id, fan_out_leaves,<br/>archive path"]
  P1 --> P2["P2 Runtime<br/>delegate tool, coordinator,<br/>leaf grant edges, recovery"]
  P2 --> P3["P3 Meetings<br/>greeter leaves for FR4 and FR5,<br/>bounded by FR17"]
  P3 --> P4["P4 Revisit identity<br/>only if visible distinct<br/>greeters are wanted"]
```

P1 precedes P2 because attribution retrofitted after a fan-out ships does not backfill (orchestration section 5a). P0 and P1 are done: P0 had nothing to move (section 5.2) and P1 is built (sections 8 and 8.1). P2 is built and unit and synth tested (section 14); its triage wiring (section 6.5) is built in configuration and NOT RUN, its deployed proof is NOT BUILT, and P3 onward is NOT BUILT. P0 is useful on its own: it shrinks the processor core and is the step that keeps a second guardrail implementation from appearing.

### 11.1 Deployment

**BUILT**, in commit 510e0a620, verified by `backend/test/a-fan-out-leaf-cannot-act.test.ts`.

```mermaid
flowchart TB
  subgraph MSG["Messaging (core)"]
    PROV["Assistant provisioner and seed<br/>(each assistant's identity)"]
  end
  subgraph AS["Assistants-classification (one per classification)"]
    ROUTER["Router"] --> PROC["Async processor<br/>Node 20, delegate_subtasks"]
    PROC -->|"PutItem, as the assistant"| FT[("FanOut table<br/>PK fanOutId, TTL")]
    PROC -->|"Event invoke, as the assistant"| COORD["Fan-out coordinator<br/>Node 22, Strands Graph"]
    COORD -->|"on failure, no retry"| REC["Fan-out recovery"]
    REC --> ALARM["Alarm: fan-out-recovered"]
    COORD --> VEND["Assistant vend<br/>turn session and leaf session"]
    VEND --> ACT["Acting role and its boundary<br/>(leaf-tag deny)"]
    COORD -->|"Event invoke: settle"| PROC
  end
  subgraph ARC["Archive (Aurora mode)"]
    MIG["Migrations 114 and 115:<br/>fan_out_leaves, exchanges.fan_out_id"]
    KA["kinesis-archival projects<br/>each leaf row"]
  end
  COORD -->|"reply analytics record<br/>with every leaf"| KA
  PROV -.->|"assistants exist first"| AS
  V["A version with a delegation block<br/>(draft, validate, activate)"] -.->|"runtime, no deploy"| PROC
```

**What a deploy creates.** In every `Assistants-<classification>` stack, whatever any version declares (`FanOutCoordinator`, `backend/lib/constructs/fan-out-coordinator.ts`, wired in `backend/lib/stacks/assistant-profile-stack.ts` beside the vend): the `FanOut` table (on demand, keyed by `fanOutId`, TTL), the coordinator function (Node 22, the Strands SDK bundled by esbuild in the function's own bundle, no retry), the recovery function as its on-failure destination, the `<stack>-fan-out-recovered` alarm, a role for each function under one permissions boundary, and the acting role's grant to record a fan-out and invoke the coordinator (`grantDispatch`). The acting role's boundary carries the `leaf`-tag deny (`BoundaryALeafSessionActsOnNothing`, `backend/lib/stacks/agent-classification-common.ts`), and the vend mints leaf sessions from the existing grant edges. The Aurora migrations 114 and 115 and the archival projection are P1's and apply at cold start in Aurora mode.

**What a deployment with no version declaring `delegation` pays.** An on-demand table and two functions that are never invoked cost nothing at idle; the one alarm is the standing cost. No turn is offered `delegate_subtasks`, so no turn behaves differently, and the processor's runtime is unchanged.

**Turning it on is a version change, not a deploy.** Once the classification's stack carries the coordinator, an assistant fans out when its active version declares a `delegation` block for an intent (section 6.3): draft it, validate it (activation refuses a block that reaches beyond the assistant), and activate it. Turning it off is activating a version without the block; rolling back to the previous version does the same, and a fan-out already running finishes on the record it started with.

**Order with the portable-assistants pieces.** The provisioner and the seed in `Messaging` create each assistant's identity; each classification's stack deploys its router, processor, vend, acting role and the fan-out runtime; an ops role is added with `npm run add-assistant-role` and its stack deploy; a version that declares `delegation` is imported or drafted and activated last, because its validation reads the assistant's own routes and tools. Nothing in the fan-out runtime depends on a capability being declared.

**IAM notes.** The coordinator's and recovery's own roles reach their record, their reply's analytics row, and their own classification's vend and processor by those functions' exact unqualified ARNs, with the `ae-router-target` tag as a second condition. The coordinator has a fixed name (`fanOutCoordinatorName`) that the processor derives from the instance prefix and classification it already carries, so the processor's environment names no coordinator and the coordinator's exact grant on the processor closes no dependency loop. Their boundary denies Amazon Chime SDK, `sts:AssumeRole`, IAM, EventBridge, SES, API routes, Amazon Bedrock and S3, because everything the coordinator does as the assistant goes out on vended sessions. The leaf session is the turn session narrowed, with a deny-only inline policy and the `leaf` tag the boundary reads (decision R3), so a leaf has no direct path out. A hand-off out is a proposal the person confirms (section 7.2).

## 12. Decisions for review

| # | Decision | Recommendation |
|---|---|---|
| A | SDK language | TypeScript `@strands-agents/sdk`, not Python |
| B | Where Strands runs | Only in a new coordinator Lambda; the processor loop is unchanged |
| C | Orchestration pattern | `Graph` with parallel leaf nodes; the collation runs after the Graph (section 14: the SDK's edges skip a node behind a failed one). Never `Swarm`, never `asTool({ delegate: true })` |
| D | Leaf identity (orchestration decision 2, this phase) | No channel-acting capability; the orchestrator posts as itself; side effects are confirmed proposals |
| E | Guardrails in the leaf | The platform's `ApplyGuardrail` path through hooks, not the SDK's `guardrailConfig` |
| F | Wait model | Placeholder handover to the coordinator, on-failure destination, backstop sweep for absence only |
| G | Bound | `delegation.maxLeaves` in the versioned profile, under a deployment limit |
| H | Ledger | A `fan_out_leaves` row per leaf, `fan_out_id` on `exchanges`, totals derived, archived through the existing analytics path |

## 13. Open questions

| Question | Why it is open |
|---|---|
| Coordinator cold start | The coordinator bundle is about 10 MB before minification (esbuild, SDK included). The cold start on Node 22 is unmeasured |
| Reserved concurrency and the backstop sweep | **NOT BUILT.** The coordinator has no reserved concurrency (an account with a low concurrency limit would refuse the deploy), and no sweep over expired `RUNNING` records backs the on-failure destination |
| Processor on Node 22 | Not required by this design, and the processor already logs the AWS SDK's Node 20 deprecation warning. Whether to move it in the same change or separately |
| Ending a leaf loop from a hook | Settled: a `BeforeModelCallEvent` cancel ends the loop cleanly in 1.27.0 (section 14); no wrapper model is needed |
| Waves beyond `maxLeaves` | Refused in this design. Whether a later version runs waves inside one fan-out, or asks the person to split the request |
| Queued-message wording during a fan-out | The acknowledgement copy is persona- and language-bound (tenets P5 and D11) and belongs with the turn queue's existing copy |

## 14. What is built (P2)

| Part | Code | Verified by |
|---|---|---|
| The version's `delegation` block, per intent, validated at activation: a leaf model the version answers on, the assistant's own read-only tools, the deployment's `maxLeaves` limit (10), timeouts under the coordinator's less the collation margin | `backend/lambda/src/lib/fan-out-delegation.ts`; `ProfileDefinitionBody.delegation` (`backend/lambda/src/lib/active-profile.ts`); `validateBody` (`backend/lambda/src/lib/profile-lifecycle.ts`); commit 32cbb87a8 | `backend/test/lib/a-fan-out-leaf-reaches-nothing-its-assistant-does-not.test.ts` |
| The iteration bound both runtimes import | `MAX_TOOL_ITERATIONS` in `backend/lambda/src/lib/turn-loop-bounds.ts` | `backend/test/lib/fan-out-reuses-turn-rules.test.ts` |
| The leaf session, the turn session narrowed: subset edges, a deny-only inline policy, the `leaf` tag the boundary denies by | `backend/lambda/src/lib/fan-out-leaf-session.ts`; the vend's `leaf` request (`backend/lambda/src/assistant-vend.ts`); `BoundaryALeafSessionActsOnNothing`; commit 2ae0a9761 | `backend/test/lib/a-leaf-session-is-its-assistants-own-narrowed.test.ts`, `backend/test/lib/the-vend-mints-a-leaf-by-narrowing-the-turns-session.test.ts`, `backend/test/a-fan-out-leaf-cannot-act.test.ts` |
| The delegate tool in the turn's loop, the hand-off and the record | `delegate_subtasks` in `invokeBedrock` (`backend/lambda/src/lib/async-processor-core.ts`); `fanOutDelegationFor` (`backend/lambda/src/lib/fan-out-dispatch.ts`); `backend/lambda/src/lib/fan-out-state.ts`; the processor's hand-off and settle (`backend/lambda/src/assistant-async-processor.ts`, `backend/lambda/src/lib/fan-out-settle.ts`); commit 510e0a620 | `backend/test/lib/a-turn-that-fans-out-hands-its-placeholder-to-the-coordinator.test.ts`, `backend/test/lib/a-fan-out-is-one-record-moved-by-conditional-writes.test.ts` |
| The coordinator, the Graph of leaves, the platform rules as hooks, fail-soft collation, recovery | `backend/lambda/src/fan-out-coordinator.ts`; `backend/lambda/src/lib/fan-out-graph.ts`; `backend/lambda/src/lib/fan-out-leaf-rules.ts`; `backend/lambda/src/lib/fan-out-collate.ts`; the `fanOutPartial` and `fanOutNothingFinished` templates (`backend/lambda/src/lib/notice-copy.ts`) | `backend/test/lib/a-leaf-obeys-every-rule-a-turn-obeys.test.ts`, `backend/test/lib/fan-out-reuses-turn-rules.test.ts`, `backend/test/lib/a-fan-out-replies-once-and-says-what-is-missing.test.ts`, `backend/test/lib/the-coordinator-records-every-leaf-and-answers-once.test.ts` |
| The stack: table, coordinator, recovery, alarm, bounded roles | `backend/lib/constructs/fan-out-coordinator.ts` | `backend/test/a-fan-out-leaf-cannot-act.test.ts` |
| Every step of a leaf, and the drill-down | Migration 115, `fanOutLeafOf`, the `fan_out_leaves` query, `FanOutDrill.tsx`; commits fcddc0c9a and aff48bcda | `backend/test/analytics-aurora/a-fan-out-drills-down-to-each-leaf.test.ts`, `frontend/packages/admin/src/components/admin/ProcessesPanel.fan-out.test.tsx` |
| The fan-out's exchange in the archive, and its gated read | `backend/lambda/src/lib/fan-out-archive.ts`; `putFanOutFact` (`backend/lambda/src/lib/archive-facts.ts`); `readFanOutExchange` (`backend/lambda/src/admin-conversations.ts`); commits 1d7112eed and 8edb87362 | `backend/test/the-archive-keeps-each-fan-outs-exchange.test.ts`, `frontend/packages/admin/src/components/admin/FanOutDrill.archive.test.tsx` |
| Hand-offs out as confirmed proposals | `backend/lambda/src/lib/fan-out-proposals.ts`; commit 40217da3a | `backend/test/lib/a-fan-out-hands-out-only-proposals-a-person-confirms.test.ts` |
| The first consumer: Ops's first look declares the fan-out (section 6.5), a task step's tools do not refuse the delegate tool, the pickup turn carries its task's intent, and the settle moves the task step once | `opsDelegation` (`demo/portable-assistants/ops-assistant-manifest.ts`); `incident_first_look`'s instructions and tools (`demo/stratum-company/intent-packs.ts`); the step check in `invokeBedrock` (`backend/lambda/src/lib/async-processor-core.ts`); `dispatchTaskPickup` (`backend/lambda/src/lib/router/workflow-runs.ts`); `takeTaskOutcome` (`backend/lambda/src/lib/fan-out-settle.ts`), `takeDeclaredAutoMove` (`backend/lambda/src/lib/declared-move.ts`), `claimTaskSettle` (`backend/lambda/src/lib/fan-out-state.ts`) | `backend/test/demo/the-ops-first-look-fans-out-within-its-assistant.test.ts`, `backend/test/lib/a-turn-that-fans-out-hands-its-placeholder-to-the-coordinator.test.ts`, `backend/test/lib/a-fan-out-moves-its-task-step-once.test.ts`, `backend/test/lib/an-idle-assistant-takes-up-its-own-work.test.ts`; **NOT RUN** on a deployment |
| A step may require its fan-out, and the first look's read does: the dispatch recorded as a required tool's success against the task's own machine, the declared move held until it is, the settle recording a completed fan-out before the move and moving only the entry it was dispatched from, a version that requires a fan-out it does not delegate refused (and refused retryably where its check cannot read), a held move recorded and said as this turn's or as the configuration's, the configuration's told to the operators once per version (section 6.5) | `requiresTool` and `validateStepAction` (`backend/lambda/src/lib/task-state-machines.ts`); `recordRequiredToolRun` (`backend/lambda/src/lib/async-processor-core.ts`); `takeDeclaredAutoMove` (`backend/lambda/src/lib/declared-move.ts`); `takeTaskOutcome` (`backend/lambda/src/lib/fan-out-settle.ts`); `requiredFanOutErrors` (`backend/lambda/src/lib/fan-out-delegation.ts`) and `requiredToolErrorDetails` (`backend/lambda/src/lib/profile-lifecycle.ts`); the `stepRequirementNotMet` and `stepRequirementUnconfigured` templates (`backend/lambda/src/lib/notice-copy.ts`); `stepHeldBy` and `tellRequiredFanOutUndeclared` (`backend/lambda/src/lib/required-fan-out-hold.ts`) | `backend/test/lib/a-step-may-require-its-fan-out.test.ts`, `backend/test/demo/the-first-look-requires-its-fan-out.test.ts`, `backend/test/lib/a-turn-that-fans-out-hands-its-placeholder-to-the-coordinator.test.ts`; **NOT RUN** on a deployment |
| The deployed deny probes and the end-to-end spec | `backend/scripts/deny-test-fan-out.mjs`, `tests/e2e/delegated-fan-out.spec.ts`; commit ea9ea1706 | **NOT RUN**: no deployment has run either |

**Where the SDK made the build differ from the design.**
- The collation runs after the Graph, not as a node of it. The SDK's `Graph` runs a node only when every incoming edge's source COMPLETED, so a collate node behind the leaves would never run once any leaf failed or timed out, which is the case fail-soft collation exists for. The Graph holds the leaves alone, with no edges.
- Ending a leaf's loop from a hook works as section 2 assumed: a `BeforeModelCallEvent` whose `cancel` is a string ends the loop with that text as the final message and stop reason `endTurn` (read in `@strands-agents/sdk` 1.27.0 and confirmed by a smoke run of a one-node Graph), so the fallback wrapper model in section 13 is not needed.
- Leaf tools call the handlers the processor dispatches (`loadCompanyContext`, `loadPlatformInfo`, `readDeploymentHealth`, `searchCorporateTravel`) with the leaf session's credentials explicitly, rather than through the processor's dispatch chain, which reads the turn's adopted session; the guardrail calls and the reply run on the orchestrator's adopted session.
- The leaf's output guardrail findings are read back per call by running the leaves' output guardrail calls one at a time, because the turn's output findings are module-wide.
- The SDK requires Node 22 and is ESM; the coordinator loads it with a dynamic import and bundles it with esbuild. Its AWS and Smithy dependencies resolve within the ranges the SDK declares: the shared `@aws-sdk/*` packages are raised to versions that satisfy both the SDK and every other function, `@aws-sdk/core` stays one copy through the `overrides` entry in `backend/package.json`, and the Smithy packages only the SDK needs newer are nested under it. The coordinator bundles them whole (`FAN_OUT_BUNDLING`, `backend/lib/constructs/fan-out-coordinator.ts`), and `backend/test/the-fan-out-coordinator-bundles-what-it-imports.test.ts` bundles it as CDK does and fails on a module the runtime would be left to provide or a bundle that does not build.

## Related Documents

- [DESIGN-MULTI-AGENT-ORCHESTRATION.md](./DESIGN-MULTI-AGENT-ORCHESTRATION.md) - the mechanism and its decisions
- [DESIGN-MEETING-ONBOARDING-AND-INCIDENT-SUBAGENTS.md](./DESIGN-MEETING-ONBOARDING-AND-INCIDENT-SUBAGENTS.md) - the meetings demo: onboarding on join and the live incident watch
- [DESIGN-ASSISTANT-MEETINGS.md](./DESIGN-ASSISTANT-MEETINGS.md) and [SPEC-ASSISTANT-MEETINGS.md](./SPEC-ASSISTANT-MEETINGS.md) - the meetings assistant
- [ADR-033](../../../design/decisions/033-a-conversation-answers-one-turn-at-a-time.md) - the turn lock a fan-out holds
- [ADR-042](../../../design/decisions/042-an-assistant-acts-in-exactly-one-classification.md) and [ADR-046](../../../design/decisions/046-classifications-are-a-set-not-a-ladder.md) - why a leaf reaches only the parent's declared grants
- [SPEC-PORTABLE-PROFILES.md](./SPEC-PORTABLE-PROFILES.md) - the versioned profile the delegation block lives in
- [SPEC-CREDENTIAL-EXCHANGE.md](../governance/SPEC-CREDENTIAL-EXCHANGE.md) - the vend both coordinator sessions come from
- [DESIGN-BATTLE.md](../quality/DESIGN-BATTLE.md) - the placeholder handover, conditional-write and fail-soft idioms reused here
