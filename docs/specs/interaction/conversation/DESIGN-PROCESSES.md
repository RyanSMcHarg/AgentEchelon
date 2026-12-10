# DESIGN: Processes across teams and classifications

**Status:** Partial. Steps 1, 2, 6, 7 and 9 to 12 of section 8 are built and deployed to dev; steps 3 to 5, the hand-off of sections 4, 5 and 12, are built and not deployed (O37); step 8 is planned. Section 14, onboarding as two processes on every sign-up path, is built and not deployed (step 13). The requirements and their status are in [SPEC-PROCESSES](./SPEC-PROCESSES.md) (P1 to P16).

**Coverage:** `e2e/a-process-is-declared-on-its-teams-version.spec.ts`, `e2e/process-analytics-groups-runs-by-process-id.spec.ts` (written, not run); section 8 names the test each build step adds.

**Related:** [SPEC-PROCESSES](./SPEC-PROCESSES.md) - the requirements, the goals, the mocks and the demos. [SPEC-WORKFLOWS-AND-TASKS](./SPEC-WORKFLOWS-AND-TASKS.md) and [DESIGN-WORKFLOWS-AND-TASKS](./DESIGN-WORKFLOWS-AND-TASKS.md) - the workflow a process links. [DESIGN-EVENT-TARGETS](./DESIGN-EVENT-TARGETS.md) - the targets a received hand-off runs in. [SPEC-CONNECTORS](../../communication/SPEC-CONNECTORS.md) - the outbound connector event P12 depends on (FR14). [SPEC-MESSAGE-METADATA-CODEBOOK](../../communication/SPEC-MESSAGE-METADATA-CODEBOOK.md) - the message metadata cap and the out-of-band record section 6 uses. [ADR-042](../../../design/decisions/042-an-assistant-acts-in-exactly-one-classification.md), [ADR-061](../../../design/decisions/061-a-welcome-is-a-workflow-an-event-starts.md), [ADR-067](../../../design/decisions/067-a-workflow-is-triggered-by-an-event-or-an-intent-and-its-steps-create-tasks.md). [TENETS](../../../overview/TENETS.md) - D1, D3, D7, D8, D9, D11, D12, D13.

**Site section:** Interaction layer, conversation.

---

## Problem

Real business work spans multiple teams and clearance levels: an incident moves from triage to remediation, a customer inquiry escalates to a security review, or a visitor hand-off transitions from onboarding to sales or support. Measuring each team's workflow in isolation leaves organizations blind to end-to-end reach, wait time, total cost (including human steps), and business outcomes, while collapsing teams into one shared room would violate classification boundaries. This design links separately owned workflows under one process ID and governed cross-team hand-offs without adding a new security surface.

## 1. What is reused

A process is a definition, an id and a hand-off. Everything else is an existing seam (D8, D9).

| Part | Existing seam | What changes |
|---|---|---|
| The definition | The version body beside `eventWorkflows` (`backend/lambda/src/lib/active-profile.ts:744`); its validation (`versionEventWorkflowsErrors`, `backend/lambda/src/lib/event-workflow.ts:2409`); activation (`activateDraft`, `backend/lambda/src/lib/profile-lifecycle.ts:2097`); team ownership (`OWNER_TEAM_TAG`, `backend/lambda/src/lib/assistant-ownership.ts:20`) | A `processes` key, stored as a body of the profile store (section 4.2), and its validator |
| The process id | The run key (`eventRunKey`, `backend/lambda/src/lib/event-workflow.ts:1462`); the run context (`EventRunContext`, `backend/lambda/src/lib/event-workflow.ts:1489`); the task's run reference (`WorkflowRunRef`, `backend/lambda/src/lib/task-tracking.ts:560`); `contentHash12` (`backend/lambda/src/lib/canonical-json.ts:24`) | One field on the context and the reference |
| Same classification | The `open` step (`openChildConversation`, `backend/lambda/src/lib/router/workflow-runs.ts:1194`); the opened run's values, as the incident's `resource` is carried (`backend/lambda/src/lib/router/workflow-runs.ts:1211`) | The process id rides beside `resource` |
| The hand-off put | The pinned-source put the alert path uses (`alertEmitterWiring`, `backend/lib/stacks/agent-classification-common.ts`) and the deny-only bus the app's own connector uses (`appEventBus`, `backend/lib/stacks/connectors-stack.ts`) | A `handoff` step, the process event bus (section 12) and one IAM statement on the router's existing role |
| Attaching | The trigger service (`backend/lambda/src/event-triggers-api.ts`), its rule pattern (`patternFor`, `backend/lambda/src/lib/event-triggers.ts:53`), its IAM (`backend/lib/stacks/admin-services-stack.ts:1350`); the console panel (`frontend/packages/admin/src/components/admin/EventTriggerPanel.tsx`); the event policy (`backend/lambda/src/lib/event-policy.ts:36`) | The panel lists declared hand-offs, read from the active versions' definitions (section 4.2); the rule's fixed input records the attached declaration |
| Receiving | The rule event (`handleRuleEvent`, `backend/lambda/src/lib/router/watch-events.ts:238`) and the watched target (`handleWatchEvent`, `backend/lambda/src/lib/router/watch-events.ts:410`; `claimRefWatch`, `backend/lambda/src/lib/channel-context-client.ts:1009`) | A field check, a `process` check on the watched target, and the `process` watch kind |
| Analytics | `RunEndedFact` and `TaskSettledFact` (`backend/lambda/src/lib/archive-facts.ts:53`, `backend/lambda/src/lib/archive-facts.ts:26`), written by `recordRunEnded` and `settledFact` (`backend/lambda/src/task-service.ts:824`, `backend/lambda/src/task-service.ts:842`); the out-of-band analytics record (`writeMessageAnalytics`, `backend/lambda/src/lib/message-analytics.ts`; `wireMessageAnalytics`, `backend/lib/stacks/agent-classification-common.ts:2563`) and the run fields archival projects from it (`runFieldsOf`, `backend/lambda/src/analytics-aurora/kinesis-archival.ts:692`); `getWorkflowEditions` (`backend/lambda/src/analytics-aurora/analytics-query.ts:7908`); the team route's query list (`ASSISTANT_FILTERED_QUERIES`, `backend/lambda/src/analytics-aurora/analytics-query.ts:2174`); the Processes tab (`frontend/packages/admin/src/components/admin/ProcessesTab.tsx`) | Fields on the facts and on the out-of-band record, one query, one tab |

No table, IAM role, session, Lambda function or trigger mechanism is added. One EventBridge bus is, the process event bus (section 12). Two existing roles gain scoped statements and fixed names: the router's role gains the pinned put (section 4.2) and the write-only put on the out-of-band analytics table (section 6), and the trigger service's role gains the read of active definitions (section 4.2) and the rule writes on the process event bus.

## 2. The definition on the version

```mermaid
flowchart TB
  subgraph V["accounts assistant, version 14 (owner-team: accounts)"]
    WF["eventWorkflows<br/>account-desk, ..."]
    PR["processes<br/>customer-request"]
  end
  PR -->|"links"| WF
  PR -->|"declares"| H["hand-off security-review<br/>fields: accountId id, requestKind enum,<br/>dueBy time, ticket ref(crm)"]
  V -->|"save: validate"| VAL["versionEventWorkflowsErrors<br/>+ processesErrors"]
  V -->|"activate / roll back"| ACT["activateDraft<br/>(the version, as today)"]
```

```json
"processes": {
  "customer-request": {
    "label": "Customer request",
    "workflows": ["account-desk"],
    "handoffs": {
      "security-review": {
        "fields": {
          "accountId": { "type": "id" },
          "requestKind": { "type": "enum", "values": ["data-export", "access-change", "integration"] },
          "dueBy": { "type": "time" },
          "ticket": { "type": "ref", "store": "crm" }
        }
      }
    },
    "metrics": [
      { "id": "decision-in-2d", "label": "Security decision within 2 days", "workflow": "account-desk", "step": "decided", "outcome": "success", "within": "P2D", "target": 0.8 }
    ],
    "finalStage": { "workflow": "account-desk", "step": "decided" }
  }
}
```

A process may name the stage that ends it (`finalStage`, O39): a step of one of its own linked workflows, refused otherwise (`PROCESS_FINAL_STAGE`). The process's first run carries it on its out-of-band record and its run-ended fact, so the view knows when the process is done without reading a version. It is part of the process edition, since it changes what the process measures. The assistant's Processes editor sets it on the review step.

A process may also name the workflows of the same version it joins without linking them (`joins`, section 14.1): a run of such a workflow joins the process where its conversation recorded it, and never starts it. The validator refuses: a linked or joined workflow the version does not declare (`PROCESS_WORKFLOW_UNDECLARED`); a workflow linked by two processes on one version, or one a process both links and joins (`PROCESS_WORKFLOW_LINKED_TWICE`); an empty `joins` (`PROCESSES_SHAPE`); a field type outside `enum`, `number`, `boolean`, `time`, `id` and `ref`; an `enum` with no values; a `ref` whose `store` is not a connector the deployment declares ([SPEC-CONNECTORS](../../communication/SPEC-CONNECTORS.md)); a `handoff` step naming a hand-off its process does not declare; and a metric naming a workflow or step the process does not link. A free-text type does not exist, so no declaration can carry one (O2). Each refusal is a reason code the console renders from the locale bundle (P5, D11).

## 3. The process id

```mermaid
sequenceDiagram
  participant T as ops team conversation<br/>(incident-triage)
  participant C as creator
  participant I as incident conversation<br/>(ops-room)
  participant E as the sender's own source<br/>(ae.process.premium)
  participant R as receiving classification's router
  Note over T: run starts with no process id:<br/>processId = contentHash12({ process, run: runKey })
  T->>T: claim watch (process, processId)
  T->>C: open step: continueRun carries processId
  C->>I: conversation-opened, values.processId
  Note over I: inherits processId (P3)
  I->>E: handoff step (another team): processId, fields
  E->>R: rule the receiving team attached
  Note over R: run inherits detail.processId (P6)
```

- **Created once.** A run of a workflow its version's process links, starting with no process id, sets `processId` to `contentHash12({ process: <name>, run: <runKey> })`. The run key already names the event, its natural key and the assistant, so a repeat that the run already took makes no second process (WT122).
- **The process edition.** The same run sets `processEdition` to `contentHash12` of its version's `processes` entry for that process, as it stood on the active version the run started on, so an edit to the entry (a linked workflow, a hand-off's fields or a metric) is a new edition and an edit elsewhere on the version is not, as a workflow's edition is its workflow hash (WT60). Declared metrics are computed per edition (P10).
- **Carried.** The id and the edition are fields of `EventRunContext`, so they are held on the run record for every wait, and of `WorkflowRunRef`, so a task the run opens carries them to its settlement. A run never changes either. A run the `open` step starts inherits both; a run a hand-off starts takes the process id from the event, and the query reads a process's edition from the run that started it. So a receiving workflow that serves several processes, through several attached hand-offs, gives each run the id of the process that started it.
- **Same classification (P3).** The `open` step's `continueRun` already carries the run's values to the creator, which hands them to the opened conversation's run as the incident's `resource` is handed today. The process id is one more value, read only where `openedBy` is `workflow`.
- **Watched.** The first conversation of a process at a classification claims the watch `process` / `<processId>` through `claimRefWatch`, so a hand-off answered back to that classification reaches it (section 4). The `process` kind is the platform's own: recorded by the runner, never read from an event, and matched only on an `ae.process.*` source the rule names. The rest of WT124 holds unchanged: kept per classification, both items name it, the first live conversation keeps it.

## 4. The hand-off

### 4.1 The event

```json
{
  "source": "ae.process.standard",
  "detail-type": "customer-request.security-review",
  "detail": {
    "instance": "<deployment instance>",
    "processId": "7c1e09a4b2d1",
    "process": "customer-request",
    "handoff": "security-review",
    "fields": {
      "accountId": "acct-1042",
      "requestKind": "data-export",
      "dueBy": "2026-11-14T17:00:00Z",
      "ticket": { "store": "crm", "id": "T-88213" }
    }
  }
}
```

The shape is fixed: these five keys, and `fields` holding exactly the declared names. A step writes it as `{ handoff: { process, name, fields: { accountId: "event:accountId", ... } }, onSuccess, onFailure }`, each value read from the run's own values. Before the put, the sending router checks every value against its declared type (an enum value among its values, an id against `REF_ID`, a time as ISO 8601, a `ref` naming its declared store) and takes `onFailure` with the outcome `refused` on any mismatch. Sensitive data stays in the approved system; the event carries a reference that each side reads with its own identity ([Designing an event for a use case](../../../guides/admin/WORKFLOW-STEP-REFERENCE.md#designing-an-event-for-a-use-case)).

### 4.2 Sending and attaching

```mermaid
flowchart LR
  subgraph S["standard"]
    SR["standard router workflows role"] -->|"PutEvents<br/>events:source = ae.process.standard"| BUS["process event bus"]
  end
  subgraph A["AdminServices (existing)"]
    P["trigger panel"] -->|"attach security-review<br/>target: new conversation"| TS["trigger service"]
    TS -->|"PutRule source + detail-type<br/>PutTargets premium relay<br/>input: workflow, target, declared fields"| RULE["rule (service-created)"]
  end
  BUS --> RULE --> RL["premium relay"] --> PR["premium router workflows function"]
  PR -->|"fields match the attached declaration?"| RUN["security-review run<br/>processId inherited"]
```

The router's existing role gains one statement, built as `alertEmitterWiring` builds the alert's:

```ts
{ Effect: 'Allow', Action: 'events:PutEvents', Resource: 'arn:aws:events:<region>:<account>:event-bus/<prefix>-process',
  Condition: { StringEquals: { 'events:source': 'ae.process.<this classification>' } } }
```

The trigger panel lists, beside the event types it lists today, each hand-off the deployment's active versions declare: its process, name, sending classification and fields. Attaching writes the rule as today, with one target, the receiving classification's relay, and a pattern that matches the exact sending source and the exact `detail-type` `<process>.<handoff>`, never a prefix or a wildcard. The declared fields as they stood at attach are recorded on the rule's fixed input. The deployment's event policy allows the `ae.process.*` sources, with its caps and its switch applying as to any event (WT122).

**The trigger service's read of the declarations.** The service reads each assistant's active definition, the SSM parameter `<root>/assistant/<name>/definition` at its `active` label (`definitionParamName`, `backend/lambda/src/lib/active-profile.ts:1757`), for the names the deployment's profile registry lists, and takes only its `processes` key. Its role gains one statement and nothing wider:

```ts
{ Sid: 'ReadActiveDefinitions', Effect: 'Allow', Action: 'ssm:GetParameter',
  Resource: 'arn:aws:ssm:<region>:<account>:parameter<root>/assistant/*/definition' }
```

A version's processes are a body of the profile store (SPEC-PORTABLE-PROFILES, "Where it lives"): the definition holds `processesRef`, a pointer to `profiles/<name>/<configId>/processes`, and an older definition may still hold `processes` inline, which the service reads as it stands. So the role gains a second statement, as narrow as the first:

```ts
{ Sid: 'ReadProcessBodies', Effect: 'Allow', Action: 's3:GetObject',
  Resource: 'arn:aws:s3:::<profile bucket>/profiles/*/*/processes' }
```

No `ssm:GetParametersByPath`, no `ssm:GetParameterHistory`, no draft (`<root>/assistant/<name>/draft`), no KMS decrypt, no `s3:ListBucket` and no read of any other body: not a persona, an intent pack, a workflow or a fan-out. The key's last segment names the field, so the processes body is a resource IAM can name alone, which the parameter is not: IAM cannot narrow a read to one JSON key, so the service reads each whole active definition, keeps `processesRef` or `processes`, and discards the rest. The processes stay out of the parameter because they grow with what a team declares, and the parameter's 4096-character cap is the whole version's: the ops assistant's incident process was what took its version over it.

This read does not make the trigger service a principal of two classifications (D12). A definition is configuration: the assistant's declared workflows, templates and hand-offs, published by its team and read by name, as the console's Profiles tab and the processors already read it. It holds no conversation, no message, no person's data and no record of a classification's work, and the service writes nothing classified from it, only a rule whose fixed input names a workflow and the declared field types. The classified data stays where it is: in each classification's conversations, read only by that classification's router.

A synth assertion (`the-trigger-service-reads-only-active-definitions.test.ts`) holds the trigger function's role to exactly those two statements: `ssm:GetParameter` on the `assistant/*/definition` parameters, with no other SSM read beyond the event policy's parameter and the operational notices' state it holds today, and `s3:GetObject` on the `profiles/*/*/processes` bodies, with no other read of the profile bucket.

### 4.3 Receiving

The relay hands the event to the receiving router's `handleRuleEvent`, which already refuses a rule its conversation does not name. It then refuses, before any run starts, an event whose `source` is not the one the rule was attached for, whose `detail-type` is not the attached `<process>.<handoff>` or disagrees with `detail.process` and `detail.handoff`, whose `detail.fields` carries a name or a type the recorded declaration does not, or whose `processId` is not a `contentHash12` value. The run starts in the attached target: a new conversation of the workflow's type, or the conversation at this classification that watches `process` / `<processId>`. The watched target also refuses an event whose `detail.process` is not the process of the run that claimed the watch, so a hand-off of one process never continues a conversation of another process. Its context takes `processId` from the event, its values take the fields, read by its steps as `event:<field>`, and its run-end record names its trigger as `handoff:<process>.<name>`.

**A hand-off keyed by a declared id field.** A receiving team may instead attach a hand-off to the conversation at its classification that watches the key one of the hand-off's `id` fields names (`handoffKey: { field }`, `handoffKeyOf` in `backend/lambda/src/event-triggers-api.ts`): the kind is one the receiving type's openers record, the rule stays on the process event bus, its input reads the key from `$.detail.fields.<field>` alone, and the router checks it as any watched key (`REF_ID`, both watch records, the room's classification) after the hand-off's own checks. The run takes the process id from the event. The field-service demo's visit hands troubleshooting to the technician's workspace this way, by the visit's id, with no person in the event.

A receiving workflow may serve several processes: the receiving team attaches each hand-off to it separately, each attachment is its own rule with its own recorded declaration, and each run carries the id of the process whose hand-off started it.

A changed declaration on the sender's version is not what the receiver approved: its events carry fields the recorded declaration lacks and are refused until the receiving team attaches again (O3).

**Where a refusal is seen.** A hand-off the sending router refuses (a value outside its type) takes the step's `onFailure` edge with the outcome `refused`, recorded on the run's `steps` and shown in the run drill (section 6); the sending workflow's `onFailure` edge says it in the sending conversation through one of the sending version's own message templates, in the conversation's language (D11), as any failing step's edge does. A hand-off the receiving router refuses starts no run, and its refusal is logged by rule, process and hand-off with no field value; analytics shows it as sent and not received, which is what the sending team reads.

**The refusals are proven on the deployment.** A deny-test script beside the existing ones in the backend scripts (`deny-test-process-handoffs.mjs`) reads the process event bus's policy back, puts each classification's process source and writes a rule on the bus as an operator principal (each refused by the bus's policy), simulates each router role putting the wrong classification's source (refused by IAM), and for every attached hand-off checks an event whose fields differ from the declaration recorded at attach, an event whose `detail-type` disagrees with its `process`, an event of a hand-off nobody attached, and a watched-target event of another process, and asserts that none starts a run.

## 5. Why IAM still proves the sender

```mermaid
flowchart TB
  subgraph Std["standard"]
    RS["standard router workflows role"]
  end
  subgraph Prm["premium"]
    RP["premium router workflows function"]
  end
  RS -->|"may put only ae.process.standard"| B["process event bus"]
  RS -.->|"refused: ae.process.premium"| B
  B -->|"rule matches source = ae.process.standard"| RP
  RP -->|"reads only premium conversations"| X["premium data"]
```

- **D1, an actor acts only as itself.** The sender is the standard router, under its own role. IAM refuses that role a put on any other classification's source, and the process event bus's policy refuses `ae.process.standard` from any principal but that role (section 12), so an event on `ae.process.standard` was put by the standard router. Keeping the bus's policy as deployed is the account owner's part, under [SECURITY.md](../../../../SECURITY.md) "Deploying securely". The receiving rule matches the exact source, so the receiver knows which classification sent it without trusting anything in the payload.
- **D3, two enforcement layers.** Layer one is IAM: the pinned put and the bus's policy on the sending side, and on the receiving side a rule that only the trigger service may write on the bus and that targets only a relay. Layer two is the handler: the sending router's type check before the put, and the receiving router's check against the declaration recorded at attach. One missed check is not a crossing.
- **D12, no principal holds two classifications.** No component reads or writes both sides. The sending router holds standard's reach, the receiving router holds premium's, and EventBridge carries a fixed-shape record of typed values between them. The trigger service creates rules, reads only configuration (the active definitions, section 4.2) and holds no conversation data. Factoring the hand-off into a shared process service would put both classifications' data on one principal, which is why there is none.
- **D11 and O2, typed fields only.** No value that a person or a model wrote crosses, and no decision on either side reads prose: an enum, a number, a time, an id or a reference is checked as data.
- **D13, keyed by the conversation.** The process id is carried on runs, tasks and facts, never a partition; the watch is the existing per-classification watch item.

## 6. Analytics

```mermaid
flowchart LR
  RE["AE_RUN_ENDED<br/>+ processId, processEdition, ownerTeam"] --> Q["process_runs query<br/>(analytics-query.ts)"]
  TS["AE_TASK_SETTLED<br/>+ processId"] --> Q
  M["run messages<br/>workflow_run_key, assistant, total_ms<br/>+ processRun (out-of-band record)"] --> Q
  Q -->|"GROUP BY processId"| PV["Processes panel<br/>(Processes tab)"]
  Q -->|"team route: its assistants only"| TV["a team's view"]
```

`recordRunEnded` and `settledFact` write `processId` where the run or the task's `workflowRun` carries one, and `recordRunEnded` also writes the run's `processEdition` and `ownerTeam`; the fact lands in the projection's `metadata` as every fact field does, so no migration is needed. The owner team is read from the assistant's `owner-team` tag when the run starts (`OWNER_TEAM_TAG`, `backend/lambda/src/lib/assistant-ownership.ts:20`) and held on the run's context, so every record of the run names the team that owned it when it ran. The router's role reads the tags of its own classification's assistants only (`ReadItsOwnAssistantsOwnerTeam`, pinned by the bot's `classification` tag, O16). The process's name rides beside its id on the out-of-band record and the run-ended fact, so the view groups by process without reading a version.

### The run's messages, and why nothing is added to the message metadata

A run's messages already carry their run on the Amazon Chime SDK message `Metadata` (`eventStep` and `eventRun`), which archival projects to `workflow_run_key`, `workflow_name` and the other run columns (`runFieldsOf`, `backend/lambda/src/analytics-aurora/kinesis-archival.ts:692`; `getWorkflowEditions` reads them at `backend/lambda/src/analytics-aurora/analytics-query.ts:7915`). That field is capped at 1024 encoded characters (`encodeURIComponent(JSON.stringify(m)).length`, [SPEC-MESSAGE-METADATA-CODEBOOK](../../communication/SPEC-MESSAGE-METADATA-CODEBOOK.md)), and a run's card is held under it by `withinMetadataCap` (`backend/lambda/src/lib/notify-directive.ts:60`), which sheds the email's words and then the run's oldest moves.

| Shape, encoded characters | Today | With `processId` and `ownerTeam` inline |
|---|---|---|
| `processId` (12 hex characters), added to an existing object | - | 39 |
| `ownerTeam` at its bound (48 characters, `TEAM_NAME_PATTERN`, `backend/lib/config/profiles.ts:400`) | - | 75 |
| The run card the guard test models (`backend/test/lib/a-meeting-workflow-runs-in-its-room-and-goes-on.test.ts`), one move | 831 | 945, leaving 79 |
| The same card, 8 moves | 1342, moves shed | 1456, more moves shed |
| A card at its field bounds (64-character workflow and step, 200-character run key, 48-character assistant name), no moves | 1430, over before any move | 1544 |

The two fields together cost 114 encoded characters on every run message, a card already sheds its oldest moves from about three moves on, and the 32-step bound (WT129) lengthens the runs that shed. They do not fit with margin, so **the carrier is the out-of-band analytics record**, and the Amazon Chime SDK metadata does not grow:

- **The key.** Each message a run says has its out-of-band record (`MessageAnalyticsTable`, keyed by the message id, `writeMessageAnalytics`) carry `processRun: { processId, processEdition, ownerTeam }`, 186 encoded characters at the bounds, on a record with no cap. It is a key of its own, never a field of `eventRun`, because archival merges the record over the inline metadata one key deep (`backend/lambda/src/analytics-aurora/kinesis-archival.ts:950`), so an `eventRun` in the record would replace the inline one with its run key and moves.
- **The writers.** The processor writes the record for its turns today. The router's run sends gain the same write, keyed by the id the send returns, through the write-only `dynamodb:PutItem` on that one table that `wireMessageAnalytics` grants the processor, added to the router's existing role.
- **The order.** The router learns a message's id only once the send returns, so its record can land after archival has read the message. The three values are the same on every message of a run, so the query takes them per `workflow_run_key` from any of the run's message records or from its `AE_RUN_ENDED`: a message archived before its record costs the run nothing.
- **The projection.** The merged record lands in `messages.metadata` (JSONB) as every out-of-band field does, read as `metadata->'processRun'`, so no migration is needed. Process analytics is Aurora mode, as the workflow analytics are (WT109); in Athena mode the table is absent and nothing is written.

One query beside `getWorkflowEditions` reads, over the window:

| Measure | Read from |
|---|---|
| Processes in the window | The processes that started in it: process ids with a run message or run-ended fact in the window and none before it, found through the `metadata` GIN index. Each is then read through to now, so a process that ends after the window is measured to its end and none over only part of its life |
| Processes started and ended | Process ids with a run message; a process has ended once every run of it seen has ended (O31) and, where it declares a final stage, a run of that stage's workflow that reached the step has ended, so a process waiting between its workflows reads as open |
| Open runs | Run keys of a process with a run message and no `AE_RUN_ENDED` |
| End-to-end time | First message of the process's first run to its end, once it has ended: the end of the run that ended at its final stage where it declares one, so a run that joins after it (an alarm changing again after the review) is counted in its cost and never moves its end; else the last `AE_RUN_ENDED` of its runs |
| Time per workflow, per team | Each run's first message to its `AE_RUN_ENDED`, grouped by workflow and by the run's `ownerTeam` |
| Stages and time per stage | Each run's steps in time (`step_times`): where each pass of each step of the run began, by its `workflow_run_key`, `workflow_step` and `created_at`; and each step's last message and its task's terminal settlement (`step_ends`, from `AE_TASK_SETTLED`, which names the run's step), so a step the run goes on beside is timed on its own lane; the console names the stages from the owner's version (below) |
| Hand-offs sent and refused | The sending run's `steps` outcomes (`sent`, `refused`) on its `AE_RUN_ENDED` |
| Hand-offs received | Runs carrying the process id whose `trigger` names the hand-off (`handoff:<process>.<name>`) |
| Outcomes | Each run's `disposition` and each task's `terminal`. A process succeeded where it ended, every run of it succeeded, and no run ended its final stage on a deadline (`task:deadline`) or a failure (`task:failure:...`), so a workflow's failure branch that ends the run as a success never counts the process as one. A run a reopen supersedes records its end as handed on (`reopened`), so its process waits on the reopen's run alone |
| Declared metrics | The share of process runs meeting the metric's workflow, step and outcome within its time, per process edition (`processEdition`, section 3) |

The query joins the facts and records the archive already holds (D7): no counter, no table. It is added to `ASSISTANT_FILTERED_QUERIES`, so a team's route answers for its own assistants' runs only, while whether a process has ended and succeeded is decided over every run of it, so a team's view never reads an incident as ended because the run still open is another assistant's; an admin route answers for every classification the admin's scope reaches. A sent hand-off with no received run is the measure a partner team is held to.

### Stages and their times

A process's stages are its workflows' labeled steps, in run order, each tied to its workflow: for incident response, Triage in the team conversation (`incident-triage`), then the incident conversation's Incident owner, Root-cause investigation, First look, the runbook's steps, Resolve and the post-incident review (`ops-room`). A step with no label is an internal move (`open`, `hold`, the room's opening, a send that only tells the room) and is not shown. The labels and the order are read from the owner team's active version, the version the process view's listing already names as the process's owner (`activeProcesses`, read with `view-profiles`): its `processes` entry gives the workflows in order, and each workflow's states give the steps and their labels (`processStages.ts`). No label is added to a run's messages or facts, and no store or query is added to read them.

A stage's time is read from what the run's own messages already record, and nothing is added to record it:

| Value | Read from |
|---|---|
| A stage's start | The first message of each pass of its step in the run: a row wherever the run's step changes (`LAG` over the run's messages, the `step_times` of each `run` row of `process_runs`), so a run that loops back to a step begins a second pass there |
| A stage's end | The first message of the run's next labeled step, or the run's `AE_RUN_ENDED`; an unlabeled step (a send that only tells a room, an `open`, a wait) belongs to the stage before it and never ends it (`runStages`, the console's one reading of the boundary); a stage of a run still open has no end yet |
| A process's time in a stage | Elapsed time, waits included: the sum of the process's passes of it (`stageOfSpans`), open while its latest pass is |
| Reached | Processes, not runs, as the list counts them, with the passes they made beside it where a process looped back |
| Median and p95 per stage | Over the processes read in which the stage ended, interpolated as `PERCENTILE_CONT` interpolates |
| A stage's cost when its step fans out | **BUILT, awaiting the runtime.** The step's own messages plus every leaf of its fan-out, which posts no message, joined through the reply's exchange; with the stage's compute beside its time and its leaf count. No fan-out runs until the runtime is built, so every stage reads its own messages' cost today ([DESIGN-MULTI-AGENT-STRANDS-RUNTIME](../assistants/DESIGN-MULTI-AGENT-STRANDS-RUNTIME.md) section 8.1) |
| End to end, in the drill | The process's first run's first message to its end, as the grouped rows decide it (`process_ended`, `process_ended_at` on each run row), so the drill and the list agree |

Three consequences follow from reading only what is recorded. A step with no label, whether it says nothing (a `wait`, an `open`, an action) or only tells a room, has no stage of its own, so its time counts toward the stage before it: the incident's wait on the investigation counts toward the stage that tells the team. A task the run goes on beside (`continue: alongside`, the owner's task, the investigation; `continue: opened`, an assistant's first look) is its own lane: it is timed from its first message to its task's settlement, else to the last thing said under it, and its messages never start a pass of the run's other stages or cut one short. And a message said under a step the workflow does not declare (a reminder, a repeated event) never ends a stage. The run's order is the median time from each run's start to the stage's start, so a workflow declared out of order still shows in the order its runs took it. A window holds at most 500 runs, newest process first (`PROCESS_RUNS_CAP`); a window that held more answers `truncated`, and the panel says its stages and runs cover only the newest processes. The panel exports each owner's version once while its listing stands, however many of its processes are opened. A process's cost is the model spend of every priced turn of every one of its runs, read per run and step and priced by the one rate table at each call's own model: each model call a turn's recorded steps hold is priced at that call's model with its prompt cache, what those calls leave of the turn's totals at the turn's model, and the turn's routing classification at the classifier's model, so a turn that moved between models is never priced at one. A fanned-out answer's reply carries what the turn's own record would have (its run, the step that asked and its process, the orchestrator's calls and the collation's) and is written before the reply is posted, so archival reads it with the reply, and its leaves are priced beside it. A turn's tokens ride its message's create, and the run and step it answers are read from that message, else from the edit that holds its answer (a task's turn, whose placeholder is posted before it knows its task); an unlabeled step's spend, and a run's turn that named no step, count in the process's cost and are shown beneath the stages as other steps; a process with no priced turn has no cost, never a cost of nothing, and a model the table cannot price is said to be not priced. Every cost shown is per process over the same processes, the ended ones with priced spend, since an open process has spent only part of what it will: a stage's cost is its spend across them divided by their count, so the stages and other steps add up to the cost per process. Tokens read from and written to the prompt cache are priced at the cache's rates from the turn's recorded steps. A row that spent no tokens cost nothing and is never counted as unpriced. A stage a person or the platform answers runs no model and says so. The cost leaves out model work no turn of the process records: conversation summaries, titles, embeddings, guardrail checks and evaluations. The view says so.

### Customer messaging beside the incident (O26 to O34)

```mermaid
sequenceDiagram
  participant T as ops team conversation<br/>(incident-triage)
  participant I as incident conversation<br/>(ops-room)
  participant M as customer messaging<br/>(customer-messaging, a leaf)
  T->>I: open step at once, carrying processId
  T->>T: the team is told why, the on-call mentioned
  I->>I: first look, call offer, then the affected-accounts lookup
  I->>M: open step once the accounts are named (messaging)
  Note over I,M: the incident goes on, and nothing in it waits on M
  M->>M: Advisor drafts the initial notice (customer-notice-initial)
  M->>M: approval card for lead:accounts, 15 minutes
  M-->>I: approved (send in: opener)
  I-->>M: resolved (send in: opened)
  M->>M: Draft final notice card, then the final notice and its approval
  M-->>I: approved (send in: opener)
```

The track is workflow content over the existing steps, with one conversation type and three task machines added:

- **Impact is data (O27).** The `customer_impact` machine's two endings, `impacted` and `not_impacted`, are pressed on a card where a team declares one (a triage card before the open). The shipped incident declares none: an incident opened by a customer-facing service's alarm reaches its customers, so naming the affected accounts opens customer messaging with nobody asked, and a triage that already said `impacted` opened it at the start. An `open` step carries the latest such ending of its run, from a step of its workflow whose task is the `customer_impact` machine and no other, to the opened run (`customerImpactOf`), which reads it as `event:customerImpact`, a platform-computed enum. Nothing reads text.
- **The leaf (O32).** `customer-messaging` is a conversation type at `premium` with `leaf: true`: the validator and the runtime let a child open one, and refuse anything a leaf would open and anything a grandchild would, however the open is asked: the validator refuses an `open` step and an `open_conversation` proposal that would nest, and a send `in: opened` in a leaf's workflow; the router asks the rule (`openIsNested`) before an `open` step asks the creator, and the typed creator asks it again (`openIsNestedBy`) for every open, a step's, a proposal's or an event opener's, before it creates anything. Its members are the `account-management` group, its lead the `lead:accounts` role's one holder (`account-team-lead`), and its workflow owner the ops assistant, whose version declares the process, so the opened run inherits the process id as every `open` step's run does (section 3).
- **Never in the incident's way.** No step of `ops-room` waits on a child, and every way out of either `open` step goes on with the incident's work. The messaging run's end tells its opener through the held-run record, which continues only a run that waits on it (`tellOpener`), so it continues nothing in the incident.
- **The deadline (O34).** `initial-approval` is an `approval` task for `lead:accounts` with `deadline: { afterMinutes: 15 }`; its `onDeadline` edge says `customer-notice-late` privately to the lead and offers the card again (`initial-revise`). The miss is the task's timed-out settlement on the archive, and the run's steps record `initial-late`, which the declared `first-notice-missed` metric counts.
- **The resolve reaches the track through the conversation the incident opened (O33).** The seam is the parent and child link the creator already records: at resolve, `tell-messaging-resolved` is a `send` with `in: 'opened'`, said in the conversation whose link the run's own `open` step handed back (`conversation_link`) and only where that conversation's row names the incident as its opener (`sayInOpened`). The messaging run is not continued by it: the lead reads it and presses **Draft final notice** on the card the run holds (`customer_updates` or `final_notice`), so a person confirms the move and no run continues another conversation's run.
- **Templates (O30).** `customer-notice-initial`, `customer-notice-update` and `customer-notice-final` are shipped message templates the drafting request asks with (`ask.template`), so the account team's saved template of the same name is the shape Advisor fills. The platform sends no notice.
- **Completion (O31).** The process links `incident-triage`, `ops-room` and `customer-messaging`, and a process ends only when every run of it has ended (`all_ended`, section 6), so it completes once both tracks have; a final stage, where declared, adds to that rule and never replaces it.

## 7. Owner decisions

| # | Decision | Date |
|---|---|---|
| O1 | The minimal design: a definition on the version, a process id, a hand-off event and an attached trigger. No ledger, store, role, session or trigger mechanism of its own. | 2026-11-16 |
| O2 | Typed fields only cross a hand-off: enum, number, boolean, time, id and a store reference to an approved system both sides can read. No free text. | 2026-11-16 |
| O3 | Both teams approve a crossing: the sender by declaring the hand-off on its version, the receiver by attaching it. | 2026-11-16 |
| O4 | No person creates an EventBridge rule; the trigger service creates every rule. | 2026-11-16 |
| O5 | Incident vocabulary is generic: incident response, triage, escalate, mitigate, resolve, post-incident review; sev0 to sev3 appear only in workflow copy as the incident tool's values. | 2026-11-16 |
| O6 | Registration and onboarding are demonstrated in the separate guest-widget deployment: pre-registration information goes to the business's CRM through a declared connector, the CRM routes to sales or support and posts an event back that starts the matching process, and the run carries a store reference, not the data. | 2026-11-16 |
| O7 | Every event's structure is reviewed per use case; sensitive data stays in the approved system and the event carries a reference. | 2026-11-16 |
| O8 | Incident response is redesigned as workflow content, not process machinery: the shape decided on 2026-11-15 (triage on an incident card in the ops team conversation; escalate, mitigate and resolve in the incident conversation; a living root-cause investigation task; a resolve that moves the run on; a post-incident review that starts once resolve is reached and the investigation is complete) changes `incident-triage` and `ops-room` with the existing steps only, raises the per-workflow step bound to 32, is owned by the ops team, and uses generic vocabulary only. The process links the two workflows by id. Severity is not a platform concept (O11). Specified as SPEC-WORKFLOWS-AND-TASKS WT129. | 2026-11-16 |
| O9 | A scoped outbound connector write: a declared connector may send one declared, typed event out to the business's system, recorded per FR8, built once as a connector capability and not for one process, with the reply coming back through the existing receiver. P12 depends on it. Specified as SPEC-CONNECTORS FR14. | 2026-11-16 |
| O10 | The review items are applied: `processId`, the process edition and the run's owner team ride each run message's out-of-band analytics record and the run-ended fact, on the condition that nothing added to message metadata puts a message over its limit, which the out-of-band carrier meets with no inline growth (section 6); the trigger service reads only the active definitions (section 4.2); a receiving rule matches the exact source and `detail-type`, and the watched target checks the process (section 4.3); the refused crossings are proven by a deployed deny test; the process edition is the hash of the `processes` entry (section 3); a receiving workflow may serve several processes; a refused hand-off is shown on the sending run; and the D1 carve-out points to the account owner's guidance (section 5). | 2026-11-16 |
| O11 | Severity is not a platform or process concept: no severity field, enum, filter or handling is built. The platform holds no severity: it is tracked in the business's incident management or ticketing tool, which stays the authority, and where an incident crosses to another team the hand-off carries a store reference to the incident record in that tool (a declared connector), so each side reads the current severity from the tool. | 2026-11-16 |
| O12 | Design for incident management, and plan ahead without building for the documented future demos. Built now: the definition on the version, the process id and its carriage by the `open` step (P1 to P3), the process id on the facts and the out-of-band record, the process view and declared metrics (P8 to P10), and incident response as a process (P11) over the WT129 workflow content, with the processor's run card held to the metadata cap first. Designed and not built: the `handoff` step, the pinned put, hand-offs in the trigger panel, the receiving check and the `process` watch kind (P4 to P7), the guest onboarding demo (P12) and the outbound connector event (SPEC-CONNECTORS FR14). | 2026-11-16 |
| O13 | Amends O12: the hand-off is built for one use within incident management, external customer communication: the ops incident workflow at `premium` sends one `customer-communication` hand-off to the account team at `standard`, carrying typed fields only: a store reference to the incident record in the business's incident tool (a declared connector) and a customer-impact enum (O18), with no incident content and no severity; the account team attaches it in its trigger panel (its approval), targeting a new conversation at `standard`, where its own workflow drafts the external customer message for the account team to review and send, with the existing steps only; nothing returns to ops. P4 to P7 are built for this use; the `process` watch kind is not, since the use is one-way and targets a new conversation. The Stratum customer request, guest onboarding (P12) and the outbound connector event (SPEC-CONNECTORS FR14) stay designed and not built. | 2026-11-16 |
| O14 | Amends O13: ops is told when customer messaging is finalized, and is never blocked by it or by the message's delivery: when the account team's workflow finalizes (approves) the customer message, not on its delivery, it sends a second hand-off, `customer-communication-finalized` (standard to premium), carrying typed fields only: `finalizedAt` (a time) and a store reference to the message record, with no content; ops attaches it in its own trigger panel (its approval), targeting the conversation watching the process id (the incident conversation), to a small workflow whose only step posts a notice there through an existing `send` step and message template; the incident run never waits on it at any step, the post-incident review included, so its arrival early, late or never changes nothing in the incident run. This needs the `process` watch kind (section 3), built for this use. Analytics shows both hand-offs and the account team's time from receipt to finalized. | 2026-11-16 |
| O15 | A resolve moves the incident run on: one task-step field beside `endsRun`, `movesTo`, names the step the run goes on to; settling the task cancels the run's open runbook tasks, keeps the tasks it went on alongside (the investigation) open, and moves the run to that step, where the post-incident review follows. WT129 and step 7 are built on it. | 2026-11-16 |
| O16 | The run's owner team is read live from the assistant's `owner-team` tag, as everywhere else: the router's role gains `chime:ListTagsForResource` on its own classification's assistants only, with a synth assertion, and no registry fallback. | 2026-11-16 |
| O17 | The new-conversation target is accepted as built: the receiving team's team conversation receives the hand-off, and its workflow's `open` step opens the conversation the work is done in. | 2026-11-16 |
| O18 | The `customer-communication` hand-off carries the incident reference (a store reference to the incident tool) and the customer-impact enum only; the account team's workflow reads the affected accounts from the incident tool with its own access. | 2026-11-16 |
| O19 | The ops team conversation, the conversation that opened the incident, is told "resolved" once, at the moment of resolve, while the incident run goes on to the investigation and the post-incident review; it is not told again when the run ends, and a redelivered resolve tells it nothing more. It uses an existing `send` step aimed at the opener, or the existing opener notice. Built by O24: a `send` step with `in: 'opener'`. | 2026-11-16 |
| O20 | The post-incident review runs in the incident conversation: drafted by the ops assistant from the incident's timeline and the investigation's findings, and completed there on a card. It starts only when resolve is reached and the investigation task is complete, so a failed wait never starts it, and the incident run ends after the review; the team conversation runs no review. Built on one wait value, `wait: { alongside: 'settled' }`, which holds the run on the tasks it went on alongside through the same held record its end holds on (WT129). | 2026-11-16 |
| O21 | The account team's demo content ships under `demo/`, as the ops content does, and not in core: the account team's assistant at `standard` (its `owner-team` tag), its team conversation type and its drafting conversation type at `standard`, a version declaring `incident-response` with the `customer-communication-finalized` hand-off (`finalizedAt`, a time, and `message`, a reference to the CRM connector), workflows that open the drafting conversation from the team conversation, draft the customer message (the assistant reading the affected accounts from the incident tool by the incident reference), finalize it on an approval card and then send the hand-off, its templates, a setup script, and a runnable walkthrough step with the deployment configuration it needs. **NOT BUILT**: `demo/stratum-company/account-teams.ts` holds the account teams, and none of the drafting type, the hand-off or its workflows. What once blocked it no longer does: a deployment declares its own conversation types (`backend/lib/config/deployment-conversation-types.ts`), and a run resolves to the assistant holding the type's `workflowOwner` role (`workflow-owner.ts`), not only the primary. The shape awaits the owner. | 2026-11-16 |
| O22 | Amends O13, O14, O17, O18 and O21: the cross-classification hand-off code is removed until it is needed. Customer messaging stays inside the incident at `premium` with Advisor, so P4 to P7 have no current user. Removed: the `handoff` step, the router's pinned `ae.process.*` put, hand-offs in the trigger panel and the trigger service's read of active definitions, the receiving check, the `process` watch kind, the deployed deny test, hand-off declarations in a `processes` entry and the validator's hand-off rules, the `customer-communication` and `customer-communication-finalized` hand-offs, the "messaging finalized" notice workflow, and the hand-off measures in the process view. Kept: the definition, the process id and its `open` step (P1 to P3), the process id on the facts and the out-of-band record (P8), the process view and declared metrics (P9, P10), incident response as a process (P11), WT129, the owner-team tag read, `movesTo`, `wait: { alongside: 'settled' }` and the run card's metadata cap. P4 to P7 return to designed and **NOT BUILT**, planned for the Stratum customer request demo, with sections 4 and 5 as designed. | 2026-11-16 |
| O23 | Superseded by O26 to O31 (2026-11-16). Customer messaging inside the incident is a runbook step: in the incident conversation's run, after the mitigation (approved and made, declined, or with no recommendation to decide) and before the recovery reading, Advisor drafts the customer notice in one turn through its existing `customer_notice_draft` intent (the `notice-draft` step, a request to the conversation's primary). The draft is posted marked as one and sent to nobody; the account teams finalize it in the incident meeting, where Advisor already invites their CSMs (SPEC-ASSISTANT-MEETINGS FR42). The run goes on to the recovery reading once the turn has ended, whether or not a draft was made. No approval card, new role, membership, step kind or store; the platform delivers nothing. | 2026-11-16 |
| O24 | Amends O19, telling the team at resolve. The owner: "An assistant can send in any conversation in which it is a member. A run that stores arn as reference to different conversations in the same classification could use this to send across conversations... There is enough design already we should be able to handle this." A `send` step may post in a conversation the run already references by its stored ARN (the conversation that opened it, through the parent link the opened conversation's row records), at the same classification; the assistant posts as itself, and Amazon Chime SDK membership decides: an assistant that is not a member is refused, and the refusal is the step's outcome. The ops team conversation hears "resolved" once, at resolve, and not again at the run's end; a redelivered resolve posts nothing more. No new store or grant beyond what posting in a member conversation already needs. | 2026-11-16 |
| O25 | The process view shows the process, not the plumbing, with timing for each stage, as in the owner's mockup ("The view needs to show names process steps tied to workflows with timing for each like the mockup I was given"): each process shows its stages in run order, each named by its step's label and tied to its workflow, with the median and p95 time across the window's runs, where each run spent its time (a grid on a wide screen and stacked stage cards on a phone), and, for one process id, each stage's start, end, time and outcome, in words, and the process end to end. Internal moves are hidden. Stage time is read from the run's messages and its run-ended fact (section 6, Stages and their times), with no new record. Hand-offs and joins in the mockup are not built (O22). | 2026-11-16 |
| O26 | Customer messaging is a track of the incident's process that runs alongside it, with a deadline. The owner: "the account team ... needs to start customer messaging as soon as they are known to have impacted customers. In many companies high paying companies have slas that are minutes long, so messaging that at least says 'we are looking into it' is required as soon as customer impact is known." Everything stays at `premium`, in one classification, so no hand-off between teams is needed. Supersedes O23. | 2026-11-16 |
| O27 | Customer impact is known once Advisor's affected-accounts lookup (`impacted_accounts`) has run: the shipped incident is opened by a customer-facing service's alarm, so the account teams start customer messaging then, with nobody asked. A team that declares a `customer_impact` card (a triage card before the open) records its answer as data, never decided from text (D11), and the incident carries it. | 2026-11-19 |
| O28 | On a yes, the incident run opens a customer-messaging conversation (its own conversation type, at `premium`) for the account team, Advisor and the affected accounts' CSMs. The process id links it, inherited by the opened run as every `open` step's run inherits it. It runs alongside the incident, and the incident never waits on it at any step. The account team does not join the incident, so the incident hands it the facts it has confirmed: the conversation's opening states what is affected, when the event that started the incident arrived (UTC) and the AWS Region of its resource, read from the event once and carried by each `open` step, each kept only in its own shape. The incident says each later confirmed status there too: an approved mitigation, then the resolve. Each draft is asked from those facts and leaves out what is not there. The platform holds no severity; that is the incident tool's (O11). Advisor drafts the initial notice there at once, and the CSMs approve it on an approval card (the existing `approval` machine). The incident conversation is told when each notice is approved. After the incident resolves, the messaging run drafts the final notice. The platform delivers nothing: the account team sends notices through its own tools. | 2026-11-16 |
| O29 | The initial notice has a deadline declared per process, 15 minutes from impact confirmed by default, which a deployment may tighten. A miss alerts the account team lead and is recorded, so analytics shows the time to first notice and the misses. | 2026-11-16 |
| O30 | The owner: "Account team should have default messaging templates to work with." Three default message templates (ADR-062), owned and edited by the account team in the console like other templates: the initial notice (what is affected, when it started, when the next update comes), an update (status, what is being done, the next update time) and the resolved or final notice (when it was resolved, what customers saw, and that a follow-up review comes). Advisor fills them from the incident's known facts and the affected-accounts lookup, and the CSMs adjust before approving. | 2026-11-16 |
| O31 | The process completes only when both tracks have ended, which is how completion already works (every run of the process ended). The process view shows the messaging track's stages (Initial notice, Updates, Final notice) with their timing beside the incident's. The runbook's `notice-draft` step and its copy are removed. | 2026-11-16 |
| O32 | Nesting allows exactly one more level: a child conversation's run may open a conversation only of a type marked as a leaf (`leaf: true` on its conversation type, which opens nothing itself; `customer-messaging` is the one). Both layers enforce it: the validator refuses an `open` step at `conversation-opened` unless it opens a leaf, and any `open` step in a leaf's workflows; the router (`openIsNested`, asked before the creator) refuses an open from a leaf, of a non-leaf from a child, and of anything from a grandchild. A yes on the lead's card (or on a triage card a team declares before the open) opens it, once per incident, and a redelivery opens nothing more. | 2026-11-16 |
| O33 | Members and the final notice. The messaging type's members are the account team's membership group (the existing `account-management` group, which holds the CSMs), the notice approvals go to the one-holder `lead:accounts` role (the `account-team-lead` group), and Advisor names the affected accounts and their CSMs in each draft. An implementation's own types are to belong to the implementation rather than the core registry, which is not built, so the type is declared in core as the ops types are. The final notice is human-confirmed: at resolve the incident run posts "resolved" into the conversation it opened (a `send` with `in: 'opened'` beside `in: 'opener'`, by the link its open step handed back and the parent link that conversation's row records, at the same classification, refused cleanly where the assistant is not a member), and the account team lead asks for the final notice on their card ("Draft final notice"), which has Advisor draft it from the template for approval. | 2026-11-16 |
| O34 | The initial notice's deadline is an approval task with a 15-minute default deadline, declared on the messaging workflow (`initial-approval`), which a deployment tightens by editing it. On the deadline the account lead is told privately and the approval is offered again; the miss is the task's timed-out settlement, shown in analytics as the Initial notice stages' times and the declared `first-notice-missed` metric. No `ae.alert` reaches admins. | 2026-11-16 |
| O35 | A process is its own artifact, not part of its owner's assistant manifest: it travels as a process manifest carrying what it requires of a deployment, checked on import and again at activation (section 9). | 2026-11-17 |
| O36 | Processes often run workflows in parallel, so a run waits on several parallel parts at once, all of them or any one, with no new record kind: the existing waits, their claims, continuations and hand-backs are extended (section 10, P14). | 2026-11-17 |
| O40 | The incident's later work in its conversation counts in the incident (owner, 2026-12-09): a run on a change of the alarm the conversation watches joins the process recorded there where its version joins the watch, and the client edition's incident response joins `incident-watch`. A reopened incident is the same incident: the reopen's run carries the process of the run it supersedes, read from that run's record on the task, where its version joins the reopen (the integrated edition joins its own `incident-reopened`), and the process ends where that run ends. Associating a person's own exchanges with an assistant to an ongoing process is on the roadmap (build plan step 14), not built now ("I don't want to get that complicated yet"). | 2026-12-09 |
| O41 | The process cost is what the process spent, so it can be stated publicly (owner, 2026-12-09): each model call is priced at its own model with its prompt cache, the routing classification included; a fanned-out answer's reply carries its run, process and calls; cost is averaged over ended processes; a process's end is decided over all of its runs whichever assistant's view is read; a reopened incident is the same process; and the view says what the cost leaves out. | 2026-12-09 |
| O42 | The process view's time and outcomes are what happened (owner, 2026-12-09): a step the run goes on beside is timed on its own lane to its task's settlement, and a process succeeds only where its final stage ended on neither a deadline nor a failure. | 2026-12-09 |
| O39 | The process view's figures are what the demos show, so they are exact (owner, 2026-12-09): a process declares the stage that ends it, and a process waiting between its workflows is open; the window holds the processes that started in it, each read to its end; every pass of a looped stage is timed; "Reached" counts processes; stage time is labeled elapsed; every cost is per process over one denominator; and the rate table prices each model at its own rate, the prompt cache included. | 2026-12-09 |
| O38 | One shape moves content between classifications: a person cleared for both approves exact text in the releasing classification, which records it as a release item, and the receiving classification posts it verbatim. Every other hand-off still carries typed values and references only (section 13). Owner answer A to the field-service demo's question 4. | 2026-11-22 |
| O37 | Hand-offs between teams and classifications are built now, on the event targets and a process event bus of their own: the bus's policy denies `ae.process.<c>` to every principal but the router role of `<c>`, every other source to all, and rule and target writes to every principal but the trigger service's role; the trigger form's Hand-off source; and the targets every trigger has (a new conversation, a conversation per process named by a pattern, or the conversation watching the process) (section 12). Asked for by the owner on 2026-11-19 and approved for build on 2026-11-20 ("Finish the queued work"); the dedicated bus replaces the default bus on 2026-11-20, so the bus decides who subscribes as well as who puts. | 2026-11-20 |

## 8. Build plan

| Step | Scope (O12) | Status | Builds | Test |
|---|---|---|---|---|
| 1 | Now | Built, not deployed, without hand-off declarations, which are refused until step 3 (O22) | The `processes` key, its validator and its reason codes; `processId`, `processEdition` and the owner team on `EventRunContext` and `WorkflowRunRef`, created on a linked workflow's first run and carried by the `open` step (P1 to P3, P10, P11) | Unit: a-process-definition-is-refused-when-incomplete.test.ts, a-process-id-follows-the-open-step.test.ts (planned) |
| 2 | Now | Built, not deployed | `processId` on `RunEndedFact` and `TaskSettledFact`, the edition and owner team on `RunEndedFact`, and `processRun` on each run message's out-of-band record, with the router's write-only put on that table (P8) | Unit: a-run-end-carries-its-process-id.test.ts (planned), which also asserts that no run message's Amazon Chime SDK `Metadata` gains a key; synth: the router's role holds `dynamodb:PutItem` on the analytics table only |
| 3 | Now (O37) | Built, not deployed | The `handoff` step, the process event bus and its deny-only policy on fixed router and trigger service role names, the pinned put statement (section 12) and the type check before the put (P4, P5) | Unit, synth and deny: a-router-puts-only-its-own-process-source.test.ts, a-process-definition-is-refused-when-incomplete.test.ts |
| 4 | Now (O37) | Built, not deployed, without the process view's hand-off measures | Declared hand-offs in the trigger form's Hand-off source, read from the active definitions; the exact `source` and `detail-type` rule pattern on the process event bus; the attached declaration on the rule's input; the receiving check; the three targets; the `process` watch kind and the watched target's process check (P5 to P7) | Unit and deny: a-hand-off-is-refused-when-its-fields-change.test.ts; synth: the-trigger-service-reads-only-active-definitions.test.ts; console: EventTriggerPanel.test.tsx; e2e: a-hand-off-crosses-to-a-team-that-attached-it.spec.ts (planned) |
| 5 | Now (O37) | Bus and IAM refusals verified on dev 2026-11-20; the receiving checks owed (no hand-off attached yet) | The deployed refusals: a put and a rule write on the process event bus by another principal, a wrong source, a changed declaration, a mismatched `detail-type`, an unattached hand-off and another process's event at a watched target each start no run (P4, P6, P7) | Deny, deployed: deny-test-process-handoffs.mjs, beside the existing deny-test scripts |
| 6 | Now | Built, not deployed, without the hand-off measures, which follow step 4 (O22) | The `process_runs` query, the Processes panel, its stages in run order with their times (O25), and declared metrics per process edition (P9, P10) | Unit: process-runs-group-by-process-id.test.ts (planned); e2e: process-analytics-groups-runs-by-process-id.spec.ts (planned) |
| 7 | Now | Built, not deployed | Incident response as a process over the WT129 workflow content (and its 32-step bound), after the processor's run card is held to the metadata cap (P11) | e2e: an-incident-is-one-process-from-triage-to-review.spec.ts (planned) |
| 9 | Now | Built, not deployed | Customer messaging beside the incident (O26 to O34): the `customer-messaging` leaf type, the nesting rule, `customer_impact`, `customer_updates` and `final_notice`, `event:customerImpact`, the `in: 'opened'` send, the `customer-messaging` workflow and its templates, and the runbook's notice-draft step removed | Unit: customer-messaging-is-a-track-beside-the-incident.test.ts; e2e: an-incident-is-one-process-from-triage-to-review.spec.ts (written, not run) |
| 8 | Planned, future demos | Planned | The Stratum customer request over hand-offs, and guest onboarding started by a CRM event over the outbound connector event (SPEC-CONNECTORS FR14) (P12) | e2e: a-crm-event-starts-guest-onboarding.spec.ts (planned) |
| 10 | Now | Built, not deployed | The process manifest, its export and import routes, the requirement check on import and activation, the console's Export and Import process, and the ops demo importing its process separately (P13, O35) | Unit: a-process-travels-as-its-own-manifest.test.ts, a-process-imports-only-where-its-requirements-are-met.test.ts, ProcessesFields.portable.test.tsx |
| 11 | Now | Built, not deployed | Joins: `wait: { join }` in the run engine and the validator, each part held on its own record, the join's deadline, the console's steps, forks, alongside phases and joins in the wizard and the flow view, and what a join waited for in the Processes tab (P14, O36) | Unit: a-join-waits-on-several-parts.test.ts, processChain.test.ts, ProcessesFields.test.tsx, ProcessFlow.test.tsx, processStages.test.ts, ProcessesPanel.stages.test.tsx |
| 12 | Now | Built, not deployed | A request-started workflow in a process: the validator and the manifest read `intentWorkflows`, an intent's run starts or joins the process and carries it, a task's turns carry it on their out-of-band record, the console's wizard and flow read request-started workflows, and the demo's `account-briefs` process on Advisor (P15) | Unit: a-request-started-workflow-starts-or-joins-a-process.test.ts, ProcessesFields.test.tsx, processStages.test.ts; e2e: a-request-starts-its-own-process.spec.ts (written, not run) |
| 13 | Now | Built, not deployed | Onboarding as two processes (section 14): a process's `joins`; joining and recording in a person's own conversation; an event's opening naming its process; the `registered` and `visit-became-person` events and the creator kinds that name them; one onboarding held in a visitor's conversation; the visit record and its claim; the person's own conversation as a hand-off target; `customer-engagement` as the person's own type (P16) | Unit: a-persons-own-conversation-holds-one-onboarding-whichever-path-began-it.test.ts, a-visits-events-run-in-the-visitors-conversation.test.ts, a-visit-is-a-reference-on-the-person.test.ts, a-hand-off-is-refused-when-its-fields-change.test.ts, the-visit-carries-over-with-nothing-to-click.test.ts, the-upgrade-paths-are-granted-narrowly.test.ts; e2e: an-onboarding-is-handed-off-into-one-conversation.spec.ts (planned) |
| 14 | Roadmap | Planned | A person's exchanges with an assistant during an ongoing process are associated with it: a turn a person starts in a process's conversation, outside any run, is counted as the process's when it is related, so a question to the ops assistant mid-incident counts in the incident's cost. Today only runs carry a process: a run the process starts, one its `open` step opens, a request-started workflow's run, and a run its conversation's watch starts (section 11) | Not yet designed |

One full suite pass, one deploy and one e2e run follow the last step built now (O12).

## 9. A process travels as its own manifest (P13, O35)

A process is a `processes` entry on its owner's version, and its workflows are that version's, so the workflows travel in the assistant manifest. What the workflows depend on does not: the conversation types they run in and open, the participant roles those types declare, the assistants holding a role in the classification and the intents their active versions advertise, the templates they say and the machines they open. A process manifest (`lib/process-manifest.ts`) carries the entry and those dependencies as `requires`, computed from the linked workflows, never written by hand.

- **Export** (`POST /admin/profiles/process-export`) reads the active or draft version as a profile export reads it and builds the manifest from its `processes` entry and event workflows. It names no ARN, id, account or Region, carries a content hash over the process name, the entry and `requires`, and is signed where profile manifests are.
- **Import** (`POST /admin/profiles/process-import`) reads the manifest as untrusted input (shape, size, hash, signature), then checks `requires` joined with what the target draft's own workflows need, so a manifest edited to require less cannot pass. Its target is the owner's draft, or the active version where none exists. Each refusal is a code with the missing names (D11). Only when nothing is refused is the process written into the draft, a draft created for it being discarded again if the write is refused.
- **Activation** computes `requires` from the draft itself for every process it declares and refuses `409 PROCESS_REQUIREMENTS_UNMET` with the same codes, so a role or an intent withdrawn after the import is caught before the version serves.
- **What it reads.** Types and roles from the deployment's conversation types at the owner's classification; each asked role's declared holder (`roleAssistantName`) and its published advertisement (`readAdvertisement`), the same readers validation's role warnings and the router's requests use, with the owner's own intents read from the version being checked; templates from the shipped set, then the owner's and its classification's store; machines from `versionTaskMachines`. The profile API already holds each read, so no grant is added.

## 10. Parallel parts and their joins (P14, O36)

A run starts parallel work two ways, each already built: an `open` step opens a conversation whose own run does the work, and the opener may run alongside it or wait on it (`wait: { child: 'ended' }`); a task step with `continue: 'alongside'` runs beside the run, and a later step may wait on it (`wait: { alongside: 'settled' }`). Each of those waits names one thing. A join names several:

```
'all-in': {
  label: 'Everything is in',
  wait: { join: { of: ['security-review', 'docs-review', 'open-rollout'], when: 'all', minutes: 1440 } },
  onSuccess: 'ship', onFailure: 'held-back', onDeadline: 'late',
}
```

```mermaid
flowchart LR
  start([Run starts]) --> sec[security-review<br/>task, alongside]
  sec --> docs[docs-review<br/>task, alongside]
  docs --> open[open-rollout<br/>opens a conversation]
  open --> join{{all-in<br/>join: all}}
  sec -. settles .-> join
  docs -. settles .-> join
  open -. its run ends .-> join
  join -- every part succeeded --> ship[ship]
  join -- a part did not succeed --> held[held-back]
  join -- deadline --> late[late]
```

- **Its parts.** Each entry of `of` is a step of the same workflow: an `open` step that opens a conversation (not a move), or a task step that goes on alongside. Two to eight, each named once and by at most one join. A workflow whose join names an opened conversation does not also wait on it with `wait: { child }`, because both would hold on that conversation's one end record.
- **When it goes on.** `all`: once every part that started has ended. `any`: at the first part to end. A part whose step the run never reached (its own `when` did not hold, or an edge went around it) never started: it holds nothing and is recorded as `skipped`. A reached part that never started its work (the conversation could not be opened, or its open step's backstop took the failure edge; nobody could take the task) ended as it failed.
- **Its edge.** `onSuccess` where every part it counted ended in a success; `onFailure` otherwise, whose conditions read `task:outcome`, why the first part that did not succeed ended, in the words the single waits use (`timed-out`, `ended`, `failed`). Past its deadline it goes on `onDeadline`, else `onFailure`, with `task:outcome` `timed-out`; with no `minutes` its deadline is the backstop a wait on an opened conversation has (31 days).
- **How it is woken.** Reaching the join, the run reads its own claims to see which parts started and which already ended, holds its continuation on each part still running, and reads the claims again. Each part holds on the record its ending already meets: an opened conversation's run end meets the opener's record for that conversation (`tellOpener`), and a task's settlement meets a join record of its own (`joinPartWaitId`), beside the one its run's end holds on, so a join that went on at its first part never stands in for the run's end. The continuation left on each record names its part. Whichever side comes first writes the record and the other reads it, so no order loses an ending.
- **Claimed once.** A part's ending is claimed once (`after#<join>#<part>`, with how it ended), then the parts are read again from the run's claims, read consistently, and where they now decide the join it goes on under its continuation claim (`after#<join>`), once. Two parts that end together each write their claim before they read, so the later reader sees both, and a redelivered hand-back continues nothing.
- **Its outcome.** `joined:<edge>:<part waited on last>:<part>=<state>,...`, each state `success`, `failed`, `timed-out`, `ended`, `open` or `skipped`. It is recorded among the run's steps, which its run-ended fact already carries (P8), so the Processes tab says which part a join waited on last with no new store.
- **What is not new.** No record kind, table, schedule kind or IAM grant: the join's records are the run-wait records every held wait uses, its deadline is a one-shot run-wait schedule, and an alongside task a join waits on carries one flag (`joined`) on the run reference it already carries.

### An open step's backstop

An `open` step waits on the typed creator's hand-back. A creator that stops outside its own failure path hands nothing back, so the step holds its continuation on a run-wait record with a one-shot schedule 10 minutes out, on the scheduler every timed wait uses. The hand-back and the backstop go on under the step's one continuation claim: whichever comes first decides, the backstop taking `onFailure` as `timed-out`, and the other continues nothing. A conversation the creator opens after its backstop fired stands, and its own run runs; the run that asked for it has already gone on.

## 11. A request starts or joins a process (P15)

A process links the owner version's workflows by name, and a request-started workflow (ADR-067) is one of them: the version's `intentWorkflows` entry for an intent, keyed by the intent, which runs when a person's request is classified to it. The validator and the manifest read both maps as one (`linkableWorkflows`), an event workflow taking a name both declare, as the runner reads a name.

- **It starts.** The router starts an intent's run on the turn that classified the request (`startIntentRun`), keyed `intent#<correlation>#<assistant>`. Before any step, where the version links the intent's workflow into a process, the run starts that process under P2's scheme (`startedProcess`): the id is a hash of the process and the run's key, so a redelivered request starts nothing twice. An accepted queued request and a request a task's turn opened start their runs the same way.
- **It joins.** A run another assistant's run asked for (WT118) carries the asking run's record on its task (`askedBy`), written by the platform when the asking step opened it. Where the asked assistant's version links the intent's workflow, its run joins the asking run's process, under that id and edition, and names its own owner team. Nothing said in the conversation decides it. A request a person makes in a conversation a process's `open` step opened joins that process too: as the opened conversation's own run starts, the router writes the process the canonical creator named into that conversation, once, on the task service's write-once run record (`CONVERSATION_PROCESS_WAIT_ID`), without the owner team, and a request there whose version links the intent's workflow reads it. A record that cannot be read joins nothing, and the run starts its own process.
- **It rides the run.** The id is on the request's own task (`workflowRun.process`), which the run's continuation reads back from the row, never from a hand-back. Each turn that works the task writes it on its message's out-of-band record (`processRun`, beside the run's key the archive already reads), as the run's own sends and agent steps do, and never on the Amazon Chime SDK `Metadata`. An `open` step the run takes hands it to the conversation it opens, as an event run's does.
- **It ends.** A request's run waits on its task, so the task's settlement continues the run to its end, and that end writes the run's `AE_RUN_ENDED` fact with the process, as every run's end does; a stopped request ends its run the same way. The Processes view reads the process as ended once every run carrying its id has an end, so a request's process ends when its task does.
- **What it requires.** A process manifest names each linked request-started workflow's intent (`requires.intents`) and the machine its own task step opens; an import and an activation refuse `PROCESS_REQ_OWN_INTENT` where the owner's version does not answer the intent, and `PROCESS_REQ_WORKFLOW` where it declares no workflow for it. A process import into a draft cloned from the active version reads the workflows that draft will hold, which declare every multi-step intent's workflow.
- **Its stage.** A request-started workflow's stages are its labeled steps, as an event workflow's are. A task's turn posts its placeholder before it knows its task, so the turn's step is read from the edit that holds the answer, and the stage starts at the turn's first message.
- **The conversation's alarm watch joins it.** A run on a change of the alarm a process's conversation watches (`alarm-state-changed`, the incident watch, verified against CloudWatch before it runs) joins the process recorded there where its version links or joins the watch's workflow (`watchedConversationProcess`), as a keyed watch's run does. The client edition's incident response joins `incident-watch` (O40), so the room's notice of the alarm clearing, the dashboard refresh and the ops assistant's re-read count in the incident's cost, under other steps, since the watch's steps are not stages. It never starts a process of its own.
- **What is not new.** No store, record kind, schedule or IAM grant: the process rides the fields an event run's process rides, the conversation's process is a record of the kind every run wait already writes, and the request's end is the settlement that already ends its run.

The demo's request-started process is Advisor's `account-briefs` over its `account_brief` workflow (`demo/portable-assistants/advisor-processes.ts`), shipped as a process manifest and imported by `npm run demo-processes -- import`, which also labels the workflow's one step `Brief` on Advisor's version, since a stage's label is the version's own. It touches nothing the incident response runs.

## 12. Hand-offs on the trigger targets (O37, deployed to dev)

**Verified on dev 2026-11-20** at `6755bb85`: `AWS_PROFILE=<dev> AE_INSTANCE_NAME=agent-echelon node backend/scripts/deny-test-process-handoffs.mjs`, run as an account administrator's SSO role, exits 0 with 19 of 19 held: the bus policy only denies, pins `ae.process.basic`, `standard` and `premium` each to its own router role and refuses every other source and every rule write but the trigger service's; the administrator's put of each classification's source and its rule write on the bus are each refused (`AccessDeniedException`), so a same-account deny in the bus's policy binds an administrator; each router role may put its own source on the bus and is refused another classification's and the default bus (`iam:SimulatePrincipalPolicy`). The receiving checks (step 5 of the script) are owed: no hand-off was attached.

Sections 4 and 5 stand, with three changes that the event targets' phases 5 to 7 ([DESIGN-EVENT-TARGETS](./DESIGN-EVENT-TARGETS.md) section 11) make possible, and one bus. Nothing else in the hand-off changes: the declaration, the fixed event shape, typed fields only, the type check on both sides and both teams' approval.

```mermaid
flowchart LR
  subgraph Std["standard"]
    RS["router workflows role<br/>&lt;prefix&gt;-router-standard-workflows"]
  end
  subgraph Bus["process event bus &lt;prefix&gt;-process (Messaging)"]
    POL["bus policy, deny only:<br/>ae.process.c put by any principal but the router workflows role of c<br/>any other source<br/>rule and target writes by any principal but the trigger service"]
  end
  subgraph Adm["AdminServices"]
    TS["trigger service role<br/>&lt;prefix&gt;-event-triggers"]
  end
  subgraph Prm["premium"]
    TR["attached trigger<br/>(trigger form: Hand-off)"] --> RP["premium router"]
  end
  RS -->|"PutEvents ae.process.standard"| POL
  TS -->|"PutRule, PutTargets: a relay only"| POL
  POL -->|"rule: exact source + detail-type"| TR
  RP -->|"new / pattern process:{key} / process watch"| RUN["receiving run<br/>processId inherited"]
```

**1. A bus of its own, pinned on both sides by role.** Hand-offs travel on the deployment's process event bus, `<prefix>-process` (`processEventBusName`), held by the Messaging stack, which every deployment stands up and the Assistants and AdminServices stacks deploy after. Every name the bus and its readers use is fixed at synthesis, so no stack passes another a token. The bus's policy holds deny statements only, as the app's own bus is guarded ([ADR-068](../../../design/decisions/068-the-deployments-own-app-is-a-connector-over-its-own-bus.md), `appEventBus`):

- **Who may put.** Each classification's stack adds one statement to the bus's policy (`processBusSenderPolicy`): `events:PutEvents` is denied where `events:source` is `ae.process.c` and `aws:PrincipalArn` is not the router role of `c` that runs its workflows (`<prefix>-router-c-workflows`, [DESIGN-ROUTER-DECOMPOSITION](../assistants/DESIGN-ROUTER-DECOMPOSITION.md)), so the statement comes and goes with the classification and the bus's own stack names none. The bus's own policy denies every source that is not `ae.process.*` to all. The policy holds no allow, so a put also needs an identity allow, and each router role holds one for its own source alone. Each router role has a fixed name, `<prefix>-router-<classification>` (`routerRoleName`, refused at synth past IAM's 64 characters), so the policy names it by ARN. The pin is by role ARN, never by the `classification` tag: every role in a classification's stack carries that tag, and a person's exchanged credentials carry it as a session tag, so a tag condition would admit them. The router role's own statement allows `events:PutEvents` on this bus only, for its own source only (layer two, `PutOnlyItsOwnProcessSource`).
- **Who may subscribe.** `events:PutRule`, `events:PutTargets`, `events:RemoveTargets`, `events:DeleteRule` and `events:TagResource` on the bus's rules are denied to every principal but the trigger service's role, which has a fixed name too, `<prefix>-event-triggers`. So only the trigger service decides which rule receives a hand-off, and its own grants hold its targets to a classification's relay (`TargetOnlyARelay`, layer two).

Each trigger rule of a hand-off is written on this bus, through one seam in the trigger service (`handoffRuleBus`), and the router puts through one seam (`processEventBus`), each reading the bus's name from its function's environment (`PROCESS_EVENT_BUS`); with no bus named, a hand-off is neither attached nor put. The relays admit this bus's trigger and watch rules of their own classification, and the router reads a hand-off's watch rule on this bus, as it reads any watch rule.

**2. The receiving targets are the event targets.** The trigger form's source list gains **Hand-off**, listing the hand-offs the deployment's active versions declare, read as section 4.2 reads them (`ReadActiveDefinitions`). The target is chosen as for any trigger:

| Target | What the run starts in | Built on |
|---|---|---|
| New conversation | The team conversation of the workflow's type, whose workflow opens the conversation the work is done in (O17) | The team room rule (phase 2) |
| A conversation per process | The pattern conversation of a type that declares `conversationPattern: 'process:{key}'`; for a Hand-off source the trigger service fixes the key path to `$.detail.processId`, never taking it from the request, so every hand-off of one process at this classification reaches one conversation. Each new one counts against the type's `maxPatternConversationsPerDay` (`claimPatternCreation`) | Pattern conversations (phase 6) |
| The conversation watching the process | The conversation at this classification that claimed `process` / `<process>.<processId>`, so a hand-off answered back reaches the conversation that sent it | The watch (phase 1) |
| The person's own conversation | The conversation of a `{person}` pattern type for the person the hand-off's `person` field (type `id`) names, only where that person holds a visit record the platform wrote and the hand-off's process may claim (section 14.3) | Pattern conversations (phase 6), the visit record |

`process` is a reserved watch kind beside `pattern` and `named` (`PROCESS_WATCH_KIND`): `conversationPatternErrors` refuses a type whose openers record it, it is recorded by the runner only (a conversation a process's `open` step opened, and a hand-off's conversation per process), and attach takes it as it takes the other two, with the kind and the key path fixed and the source a process source. Its key names the process with its id, so the watched target's process check is the lookup itself. A pattern conversation of a hand-off is opened by its type's one-holder lead role, never for a person, since a hand-off names no person; a type with no one-holder role is refused as a hand-off target at attach. A process source is attached only as a Hand-off: chosen as an AgentEchelon event or copied from a rule, it is refused, and the router refuses an event on a process source whose rule records no hand-off.

**3. Attaching is the trigger form's edit.** Attach, edit and detach are the form's own (phase 5): the declared fields recorded on the rule's input at attach, an edit that swaps the rule under `supersedes` without dropping a run, and the list of attached triggers that the receiving team reads first. A changed declaration still needs a new attach (O3). Two assistants of one classification declaring the same hand-off would put the same event, so the receiver could not tell them apart; attach refuses it.

**What is new.** The process event bus and its deny-only policy; the routers' and the trigger service's fixed role names; the router's put statement; the `handoff` step and its type check (P4, P5); the trigger service's `ReadActiveDefinitions` grant and its synth test (section 4.2); the form's Hand-off source; the `process` watch kind; the receiving router's check against the recorded declaration (section 4.3); and the deployed refusals (section 4.3), which add a put of `ae.process.c` and a rule write on the bus by a principal other than the router role of `c` and the trigger service.

**What deploying it changes.** The router roles and the trigger service's role are replaced once, when they take their fixed names. The bus cannot be deleted while trigger rules stand on it, and only the trigger service may delete them, so a teardown removes the attached hand-offs through the console first. The account owner can still change or remove the bus's policy, which is the account owner's part under [SECURITY.md](../../../../SECURITY.md) "Deploying securely".

| Refusal | Refused by | Test |
|---|---|---|
| Another classification's router, or any other principal, puts `ae.process.c` | The bus policy; the router's own statement | a-router-puts-only-its-own-process-source.test.ts (synth); deny-test-process-handoffs.mjs |
| A source that is not a process source is put on the bus | The bus policy | same |
| Any principal but the trigger service writes a rule or a target on the bus | The bus policy | same |
| A value outside its declared type, or a step that reads other fields | The sending router before the put; the validator at save | a-router-puts-only-its-own-process-source.test.ts, a-process-definition-is-refused-when-incomplete.test.ts |
| A changed declaration, a mismatched `detail-type`, another process's event at a watched target | The receiving router, before any lookup or creation | a-hand-off-is-refused-when-its-fields-change.test.ts; deny-test-process-handoffs.mjs |
| A process source attached as anything but a Hand-off; the `process` kind asked for directly; a pattern other than `process:{key}` or a person's own; a type with no one-holder role; a hand-off to a person's own type that declares no `person` field of type `id` (`HANDOFF_NO_PERSON_FIELD`) | The trigger service at attach | a-hand-off-is-refused-when-its-fields-change.test.ts |

## 13. A person-approved release across classifications (O38)

**Built, not deployed or run.** A hand-off carries typed values and references, never content (P5). One shape moves content, and only this one: a person cleared for both classifications approves exact text in the releasing classification, its task service records that text as a release item, and the hand-off its router puts carries the item's reference alone; the receiving classification's router posts the text verbatim. The field-service demo's visit summary is the first: the troubleshooting assistant drafts it in the technician's workspace (`field`), the technician approves it there, and the visit's dispatch assistant posts it in the visit (`shared`). The receiving classification is a shared one, which the releasing classification grants and declares it releases to (`releases: ['shared']` on `field` in the deployment's `profiles`, validated at synth: each target is a shared classification the releasing member classification grants). The platform allows a release, the classification selects it, a version's workflow uses it; `support`, which also grants `shared`, declares none and holds no release grant.

```mermaid
sequenceDiagram
  participant W as workspace (field)
  participant FR as field router
  participant TS as field task service
  participant T as token store (release items)
  participant B as process event bus
  participant SR as shared router
  participant V as visit (shared)
  W->>TS: agent step drafts the summary (deliver: file), and the processor names its text, recorded once with its SHA-256
  W->>TS: approval task, decidedBy technician: the press records the approved version, its text's SHA-256 and who pressed
  FR->>TS: handoff step reads release:approve: releaseApproval with this conversation's one watch
  TS->>T: PutItem release#shared#field#service-visit#V-1#<task id> (the recorded text, SHA-256)
  TS->>FR: the release id
  FR->>B: ae.process.field service-visit.summary { visit: V-1, summary: { store: release, id } }
  B->>SR: rule attached at shared, keyed by the visit field (handoffKey)
  SR->>T: GetItem of the key it composes for itself
  SR->>V: the attribution template, then the text as approved
```

**The release item.** One record in the token store (`Tokens`, `AgentEchelonConversations`), kind `release`, bounded, kept 30 days (`backend/lambda/src/lib/release.ts`). Its key names its owner, the conversation and the classification it is released to (tenet D15): `release#<to>#<from>#<watch kind>#<watch key>#<release id>`, where `<from>` is the releasing classification, the watch kind and key are the one both conversations record (the visit's id, `service-visit`), and the release id is the approving task's id. It holds the text, its SHA-256, the releasing conversation, the approving task and the person who approved. It is written once, with a conditional put, and never updated.

**The text is recorded at delivery.** When an agent step delivers a Markdown file, the processor names its text to its classification's task service (`recordDocumentText`), which accepts only a file an assistant delivered in a conversation it serves (`generated-docs/<classification>/<conversation id>/`, `isAssistantDocumentKey`), computes its SHA-256, and records the hash and, where it fits the record (`DOCUMENT_TEXT_RECORD_MAX_BYTES`, 200,000 bytes), the whole text, once, keyed by the file (`event-run#document#<file key>` in the task table). A task card shows that text, so a person decides on a long draft they can read, including on a client surface's card. A release still carries only text that fits one message (`releaseText`, `MAX_RELEASE_ENCODED`). A person's upload is never recorded, so it is never released.

**Written only after the approval, by the releasing classification's task service** (`releaseApproval`, `backend/lambda/src/lib/release-step.ts`). The router asks for it (`releaseHandoffValues`) and holds no write of release items and no read of the attachments bucket. The hand-off declares a `ref` field on the release store (`{ type: 'ref', store: 'release' }`); its step reads it as `release:<approval step>`, and the validator refuses a release field reading anything else, any other field reading `release:`, and an approval step that is not the `approval` machine naming who decides it (`HANDOFF_RELEASE`). Before the put, the sending router reads its own conversation's one watch (its `watchedRefs` besides a process's) and asks the task service, which:

1. reads the task the named step opened in this run (`eventTaskId(runKey, step)`) and refuses unless it is an `approval` task in this conversation, settled `approved`, whose run values carry the approved version's key, the SHA-256 of its text as recorded at delivery, and the person who pressed (`press:approvedDocumentKey`, `press:approvedDocumentSha256`, `press:approvedBy`). Only the task service's card press writes them (`advanceAsAssignee`), and only on the version the card showed (`DOCUMENT_MOVED`; a press from a client surface's modal also names the SHA-256 of the text it showed, which must be the hash recorded at delivery, `documentSha256`); their `press:` prefix is one no hand-off field, event value or recorded `task:value:` takes. That version must still be the task's latest;
2. refuses a key that is not a file an assistant delivered in this conversation, a version with no recorded text or whose recorded text's hash is not the one the press recorded, a body that is not UTF-8, a text whose encoded form exceeds one message (`MAX_RELEASE_ENCODED`, 3,500), so it is never split, and a text carrying a platform marker (anything `stripMessageMarkers` removes, a `NAVIGATE_CHANNEL:` control included) or a bidirectional or zero-width character, so what the approver saw is what is posted (`releaseText`);
3. addresses it from its own classification (`SERVICE_CLASSIFICATION`, never the caller's word) to the one shared classification it releases to (`RELEASES_TO`, stamped by its stack), and to the one conversation the router named; anything else is refused;
4. writes the item and returns its id; the router then puts the hand-off with `{ store: 'release', id }`.

A refusal at any point writes and puts nothing: the step takes `onFailure` with `refused`, and the workspace is told from a template.

**Read only by the receiving router, for its own classification and the conversation the hand-off reached** (`releasedText`). The receiving run composes the key itself: its own classification, the sending classification named by the attached rule's exact source (`rule:releaseFrom:<field>`, set by `receivedHandoff` for each field the rule declares a release reference and never by the event; a hand-off field name holds no `:`, so no field can take it, and a send naming any other field reads nothing), and the watch kind and key of the conversation the hand-off reached (`handoffKey`, checked as any watched key). The event supplies the id alone. An item for another visit or another classification is another key, so it is not found and nothing is posted. An item whose segments are not the reader's, whose text does not match its hash, or that has expired is refused.

**Posted verbatim.** The receiving workflow's send names the field (`send: { template, to: 'room', release: 'event:summary' }`, on `event-received` only). The router reads the release first; then it says the template as the attribution, and posts the text as its own message, unchanged, with no model call, its Metadata naming the release (`release: { from, id, sha256 }`, `postReleasedText`). A release that cannot be read posts nothing: the step fails and the technician is told privately.

**IAM** (`backend/lib/stacks/assistant-profile-stack.ts`):

- The releasing classification's task service, only where its classification declares `releases`: `dynamodb:PutItem` on the token table where `dynamodb:LeadingKeys` is `release#<shared>#<own>#*` (`WriteOwnReleasesOnly`), and no read of it. It reads no file: the text it releases is the one it recorded at delivery.
- A shared classification's router: `dynamodb:GetItem` where `dynamodb:LeadingKeys` is `release#<own>#*` (`ReadReleasesToThisClassificationOnly`, `AgentHandlerReleases`), and no write.
- No router holds a write of release items or any read of the attachments bucket for a release. Neither side reaches any other kind of item in the table, and the shared router gains no read of any `field` conversation, document or context.

The grants are asserted at synth from the field-service demo's classifications (`backend/test/a-release-is-granted-only-where-a-classification-declares-it.test.ts`): `field`'s task service holds `PutItem` only under `release#shared#field#*`, `support` holds nothing for releases, the `shared` router holds `GetItem` only under `release#shared#*`, and no router holds a write of release items or a read of the attachments bucket.

**Security review.** One point is open for review:

- The text released is the one the processor named at delivery, bound to the approval by the hash the press recorded; the file the approver opened is the one the same processor wrote with the same text.

**Why this is not a principal of two classifications (D12).** The releasing task service reads its own conversation's task and recorded text and writes one item addressed out; the receiving router reads that item and its own conversation. Neither reads the other's conversations. What crosses is what a person cleared for both read and approved, bounded to one message.

| Refusal | Refused by | Test |
|---|---|---|
| An unapproved, declined, stale or another run's approval is released | The releasing task service before the write; the router puts nothing | an-approved-summary-is-released-verbatim.test.ts |
| A document outside the releasing conversation, a person's upload, a version whose recorded text is not the one approved, too long, or not UTF-8 | The releasing task service | same |
| A text carrying a platform marker, a navigation control, or a bidirectional or zero-width character | `releaseText` | same |
| A release field reading anything but an approval that names who decides it | The validator at save (`HANDOFF_RELEASE`) | same |
| A hand-off field names the sender, or a send reads a release through a field that is not a release reference | `receivedHandoff` and `releasedText` | same |
| The receiving router reads another visit's or another classification's item | The key it composes; IAM (`release#<own>#*`) | same |
| A text that is not the text released, or an expired release | The receiving router | same |
| The posted text differs from the approved text | `postReleasedText` posts the item's text as the message's content | same |

## 14. Onboarding is a process, on every sign-up path

**Built, not deployed (section 8, step 13), with the gaps marked below.** Onboarding is the working example of a hand-off between classifications. A visitor converses at `guest` before they have an account; the person who signs in continues at the account's classification (`customer` in the guest-widget deployment). Carry-over is for a new person only: a visit carries over when it becomes a new account, and a person who already had an account loses the visitor's conversation when they sign in. Every new person is onboarded by exactly one of two processes, named by where the account is begun: `chat-onboarding` in chat, and `form-onboarding` in the app's sign-up form. A visit is chat, so its carry-over is `chat-onboarding`: two teams' workflows under one process id, one declared hand-off where the work crosses a classification, and one conversation at the end, the person's own.

| Path | How the person arrives | What crosses `guest` to `customer` |
|---|---|---|
| New person from a visit, by registering | Chats in the widget, registers, and makes their account from the emailed link (`/upgrade/claim/account`) | The `chat-onboarding` process's `new-person` hand-off |
| New person from a visit, by signing up | Chats in the widget, then signs up with the deployment's identity provider (the bind, which always makes a new account) | The same hand-off |
| Existing person who visited | Chats in the widget, then signs in to an account they already have (a claim by that account, or a sign-in the bind refuses as `SUBJECT_ALREADY_BOUND`) | Nothing: the visitor's conversation is deleted at sign-in and nothing of it carries over |
| Direct sign-up in chat | Signs up with the identity provider, such as a social login, and opens chat, with no visit | Nothing: there is no visit |
| Sign-up by form | Signs up through the app's sign-up form, with no visit | Nothing: there is no visit |
| CRM-routed | Registers, and the business's CRM routes the registration back as an event (P12, **NOT BUILT**) | Nothing: the CRM's event carries a store reference |

```mermaid
flowchart LR
  subgraph G["guest (guest team)"]
    V["visitor's conversation<br/>registered, visit-became-person"]
  end
  subgraph P["platform"]
    C["new account from a visit<br/>(bind, or claim account)<br/>recordVisit on the person"]
  end
  subgraph K["customer (account team)"]
    M["person's own conversation main:{person}<br/>one onboarding process, recorded once"]
  end
  C -->|"became-person"| V
  V -->|"handoff new-person<br/>ae.process.guest"| M
  S["first chat sign-in, no visit"] -->|"welcome starts chat-onboarding"| M
  F["app's sign-up form event"] -->|"opening names form-onboarding"| M
  A["later runs, sign-up answers"] -->|"join the recorded process"| M
```

### 14.1 Two processes, each from the create-account action

Onboarding is two processes, named by where the account is begun: `chat-onboarding` and `form-onboarding`. Each has one id from the moment a person acts to create an account to the end of their onboarding, so the account's creation is measured as the start of the onboarding it sets up, and the view compares the two paths side by side. A person is onboarded by one of them, never both. Both processes are content: each team declares them on its own assistant version.

| Process | Declared by | Starts at | Its id reaches the account side by |
|---|---|---|---|
| `chat-onboarding`, from a visit, by registering | Both teams, each linking only its own workflows; the id crosses on the hand-off (P6), never by one team linking the other's workflows | The registration in the widget (`POST /guest/register`): the visitor classification's creator names `registered` to its router, and a visitor assistant's workflow on it linked into `chat-onboarding` starts the process (P2) | The `new-person` hand-off when the account is made from the claim link |
| `chat-onboarding`, from a visit, by signing up | The same | The bind: `visit-became-person` starts the process | The `new-person` hand-off, at once |
| `chat-onboarding`, direct | The account team | The person's first sign-in in chat, with no visit: the welcome that opens their own conversation starts it | It starts there |
| `form-onboarding` | The account team | The app's sign-up form event (`event-received` through the deployment's own app connector), whose rule targets the person's own conversation: its opening names the event's process. The app's own account-created event makes the person known (WT141, `createsPeople`), so the form reaches a person who has not signed in yet; where an identity provider makes people known before they sign in ([ADR-070](../../../design/decisions/070-a-team-whose-people-come-from-an-identity-provider-is-known-before-anyone-signs-in.md)), the same function does | It starts there |
| None | | An existing person who visited: no account is created, so no onboarding | Nothing crosses |

**OPEN: a review of an account request does not yet carry its process to the person.** Where a host reviews an account request in a conversation of its own (a workflow linked into `form-onboarding` that opens a review conversation for the account team), the review starts `form-onboarding`. The account it approves is a new person whose own conversation starts the process again at its first run, because no hand-off carries the review's process id across. Until one does, a requested account counts as two onboardings: the review, and the person's own.

**A process joins the workflows it shares (`joins`).** Beside the workflows it links, a process declares the workflows of the same version it joins (`VersionProcess.joins`). A run joins the process recorded on its conversation where that process links or joins its workflow (`versionProcessServes`, `anyProcessServes`), and otherwise starts the process that links it (P2), so P15's rule that one process links a workflow holds and `startedProcess` never starts a process that only joins. The validator refuses an empty `joins` (`PROCESSES_SHAPE`), a name the version does not declare (`PROCESS_WORKFLOW_UNDECLARED`), and a name the same process also links or lists twice (`PROCESS_WORKFLOW_LINKED_TWICE`). The account team's version links the welcome into `chat-onboarding` and the sign-up form's workflow into `form-onboarding`, and each process joins the other's. The console's process editor keeps `joins` and `handoffs` on save (`ProcessesFields.tsx`).

**A person's own conversation holds one onboarding, recorded once.** In a conversation of a `{person}` pattern type (`personsOwnConversation`, `isPersonsOwnType`), every run joins the process recorded there that serves its workflow (`watchedConversationProcess` with `personsOwn`, extending section 11 from a keyed watch's conversation), and the first run to carry a process records it (`recordConversationProcess`, `CONVERSATION_PROCESS_WAIT_ID`), a received hand-off's included. A request there joins likewise (`intentRunProcessFor`). A person who signs up by the form and then opens chat stays in `form-onboarding`, and a person who began in chat and then submits the form stays in `chat-onboarding`.

**A conversation opened for an event names the event's process.** Where a pattern rule's event finds no conversation standing, the router computes the event's process before it asks the typed creator for one (`patternEventProcess`): a received hand-off's, else the process the rule's workflow is linked into, started under the run key the event's run computes when it is handed back (P2's id is a hash of the process and the run key), so the opening and the run name one id. The router passes it to the creator (`openPatternConversation`, `patternRoom.process`), which checks its shape (`runProcessOf`) and names it on `conversation-opened` with `openedBy: 'event'`; the router inherits and records it there as it does for an `open` step's (`handleConversationOpened`, P3). So where the sign-up form opens the person's own conversation, the welcome inherits `form-onboarding` rather than starting `chat-onboarding`. Where the person's first sign-in opens it, the welcome starts `chat-onboarding`.

**A visitor's conversation holds one onboarding too.** The visit's own events, which the router runs in a visitor's conversation alone (`handleVisitEvent`), join the process recorded there and record the first one (`holdsOne` in `runWorkflowFor`, `isVisitEvent`): the `registered` run records `chat-onboarding`, and the `visit-became-person` run at the claim joins it, so one id spans the registration, the wait for approval, the claim, the hand-off, the welcome and the sign-up answers. On the signing-up path the bind is the start. The view's hand-off measures, sent against received, are **NOT BUILT** (section 8, step 4).

### 14.2 The visit's events and the hand-off

Two platform events run a visitor assistant's workflow on the visitor's conversation (`VISIT_EVENTS`): `registered`, named when `POST /guest/register` records a registration, and `visit-became-person`, named only where a visit becomes a new account: by the bind once it completes, and by the claim handler when the claim's account was made from the claim link for the address the caller signed in with, in the issuer the caller signed in through (the claim records both, `accountMade` and `accountIssuer`). The claim, the bind and the registration ask the visitor classification's creator (`nameVisitEvent`, `lib/upgrade.ts`), whose kinds are `registered`, `became-person` and `retire`; any other kind is refused (`INVALID_REQUEST`). The creator acts only as an outside classification's creator, on its own visitor's conversation, and names the event to its own router through the seam that names `conversation-opened` and `person-joined` (`say-through-router`, `VisitEventNaming`), synchronously. The router (`handleVisitEvent`, `lib/router/visit-events.ts`) checks the naming (`visitNamingProblem`: a channel and a person of this app instance, a declared path, a start time and a message count within `MAX_VISIT_MESSAGES_COUNTED`), that it is an outside classification's router, that the conversation is of this classification and of type `guest-visitor`, then runs the owning assistant's declared workflow on the event. Its values are platform values only: the person (`event:person`), `path` (`registered` or `signed-up`), and where they can be read `visitStartedAt` and `messages`. A workflow on either event declares `types: ['guest-visitor']`, and the validator refuses a `visit-became-person` workflow with any step but `send`, `opening` or `handoff`, since the conversation does not outlive the call, and refuses a `handoff` step whose `person` field reads anything but `event:person`, so a visit hands off the person it became and no other. The claim or the bind then deletes the visitor's conversation through the creator's `retire`. A naming the router answers settles the carry-over, whether a run started or no workflow takes the event (then nothing crosses and the visit is deleted). A naming with no answer, or a record that cannot be written, does not: the claim is given back and answers `UNAVAILABLE` (503), the bind answers `CONTINUATION_UNAVAILABLE` (503), and the visitor's conversation is kept, so the same call carries the visit over. A retried call records the visit again only where no router has claimed it (`recordVisit` is conditional on `visit.process` being unset), so it never starts a second onboarding, and a visit already carried over and deleted answers `NOT_A_VISIT`, which settles it. A claim redeemed by an account that already existed, and a bind refused as `SUBJECT_ALREADY_BOUND` (`dropRefusedVisit`, proven by the hand-off's secret), write nothing, name nothing and delete the visitor's conversation at once. For a claim by an account that already existed, the registration is marked claimed with what the visitor registered removed (its fields, the number and the number's consent), and neither the registration nor the claim names the account, so nothing in the token store joins that person to the visit. A bind retried (`boundVisitOf`) writes and names nothing again.

The visitor team declares the hand-off on its `chat-onboarding` process:

```json
"handoffs": {
  "new-person": {
    "fields": {
      "person": { "type": "id" },
      "path": { "type": "enum", "values": ["registered", "signed-up"] },
      "visitStartedAt": { "type": "time" },
      "messages": { "type": "number" }
    }
  }
}
```

**The fields are platform values.** The router sets the run's `person` value to the new person's AppInstanceUser id, read from the naming the creator verified (`handleVisitEvent`), so the `person` field reads `event:person`; the receiving router reads it as that id. `visitStartedAt` and `messages` are read by the creator best-effort, and the declaration makes all four fields required, so a hand-off whose start or count could not be read is refused before the put and logged (`handoffDetail`), and nothing crosses for that person.

No prose crosses (P5, O2). The reference to the original conversation is the person's record: its `visit` names the visitor's conversation and the visitor's AppInstanceUser (section 14.3). The visit's messages outlive its deletion in the conversation archive (tenet D7), where a principal of the visitor classification, or an administrator, finds them by that reference; the account assistant does not read them. They also outlive the person's erasure: on the claim path the visitor's AppInstanceUser is not the account, and erasure removes the person's record and with it the reference, but the archive is kept (`OFFBOARDING_KEPT`), so the messages the visitor sent stay in it under the visitor's AppInstanceUser, findable only by scanning the visitor classification's partition. The visitor assistant's model is not asked to assess the visit any more, and nothing of the visit is seeded into a conversation's context. What the visitor registered is their own profile data: for a new person the claim handler writes the registered fields to the person's profile as its `facts`, only where the profile holds none (a conditional write), where the account assistant reads them with its own access, as it reads any member's profile. Nothing else of the visit's substance crosses (14.6 a): text crosses only by O38's release, approved by a person cleared for both classifications.

### 14.3 The person's own conversation as a hand-off target

The account team attaches `chat-onboarding.new-person` in its trigger panel (its approval, P7) to a workflow in its person's own type, `customer-engagement` (`main:{person}`), with a fourth target beside the three of section 12: **the person's own conversation**, the conversation of a `{person}` pattern type for the person the hand-off's `person` field names. The trigger service attaches it only for a hand-off that declares a field `person` of type `id` (`HANDOFF_NO_PERSON_FIELD` otherwise), and the console's trigger panel says so (`patternTargetRefusal`, `noPersonField`); the key path is the service's own, never the caller's. The typed creator opens or finds the conversation as it does for a connector fact's person (create-or-find, the type's cap and generation), and names the hand-off's process on its opening, so the welcome there inherits the hand-off's id.

Section 12 holds that a hand-off names no person. This target is the one exception, and it is bounded by a record the sending side cannot write: when a visit becomes a new account, the claim or the bind writes `visit` on the person's record (`recordVisit`, `lib/user-profile-client.ts`), naming the visitor's conversation, the visitor's AppInstanceUser (both by ARN), the classification the account lands in and the time, before it asks for the hand-off, so the hand-off never arrives before it. On a bind the visitor's AppInstanceUser is the account, so the record names the same person twice; on a claim they are two. A failed write names nothing, and the claim or bind answers 503 for the same call again. The sending router writes the conversation it put the hand-off from beside the fields (`from`, the run's own channel), and no step writes it; the relay carries it to the receiving router. Before any lookup or creation, the receiving router checks that the `person` field names an AppInstanceUser of this app instance and that the hand-off names a conversation of this app instance it was put from, then claims the record for the hand-off's process (`claimVisit`): one conditional write sets `visit.process` where the record was written within the hour (`VISIT_CLAIM_WINDOW_MS`), names this router's own classification and the conversation the hand-off was put from, and names no process or names this one, so a redelivery is the same claim. It refuses a hand-off with no `from`, and one whose person holds no such record, an older record, a record of another classification or of another conversation, or one another process id claimed. So the guest router hands off only the visit that became that new person, and only into their conversation; an existing person has no such record, so no hand-off reaches them. The claim and the bind answer with the person's own conversation (`ownConversationArnOf`, `lib/visit-landing.ts`), whose id follows from the classification, the type and the person, so the app opens the one conversation the person has. Erasure and export follow the record (`lib/offboarding.ts`, `lib/person-export.ts`).

**OPEN: a sign-in that opens the person's own conversation before the hand-off arrives.** On a bind the person's sign-in can open their conversation before the hand-off's run reaches it. Its welcome then starts its own `chat-onboarding` id, and the hand-off's run, in the conversation that already stands, carries the hand-off's id, so the view shows that person's onboarding under two ids. Whether a welcome in the conversation of a person whose visit record names no process yet waits for the hand-off is open.

### 14.4 What the platform holds

| Part | Built as |
|---|---|
| Processes and ids | `processes`, `startedProcess`, `recordConversationProcess`, the `open` step's process on `conversation-opened` (P1 to P3, P15), and `joins`; `chat-onboarding` and `form-onboarding` are content on each team's version |
| Joining in a person's own conversation | `watchedConversationProcess` (`personsOwn`), `personsOwnConversation`, `intentRunProcessFor`; the first run there to carry a process records it |
| An event's opening | `patternEventProcess`, `openPatternConversation`'s process, the typed creator's `patternRoom.process`, `handleConversationOpened` taking `openedBy: 'event'` |
| Guest triggers | The creator kinds `registered`, `became-person` and `retire` (`create-conversation-at-classification.ts`), `nameVisitEvent`, `VisitEventNaming`, `handleVisitEvent`, `VISIT_EVENTS`, the no-wait rule |
| Crossing | The `handoff` step, the process event bus, the pinned put, `receivedHandoff` (P4 to P7) |
| Target | The person's-own-conversation target at attach (`HANDOFF_NO_PERSON_FIELD`), the router's person check and `claimVisit` |
| The record | `visit = { conversation, visitor, classification, at, process? }` on the person's record (`recordVisit`, `claimVisit`), followed by erasure and export |
| Registered fields | The profile's `facts`, written at a new person's claim where none are held |
| The person's own type | `customer-engagement` declares `main:{person}` and system initiation; `seedFrom` is gone from the type dimensions. `upgrade.into` names the person's own type whose one classification is the clearance a claim requires and the pool a claim link makes an account in; the claim and the bind land in the person's own type at that classification (`ownConversationTypeOf`, a deployment's own ahead of the core one), and synth refuses two declared person's-own types at one classification (`ownTypeDeclarationErrors`) |
| Retirement | The visitor classification creator's `retire`, called by the claim and the bind once the naming returns |

**Gone:** the claim's and the bind's own seeded conversation, the creator's `upgrade`, `bind` and `assess` kinds, the visit assessment (`assessVisit` and its module), the visit's seed (`visitSeedOf`), the typed creator taking a visit, and the `upgradedFrom` and `upgradedFromPerson` tags on new conversations. Erasure still follows an `upgradedFrom` tag on a conversation that carries one (`lib/offboarding.ts`).

**IAM.** The guest router's put is the existing pinned statement for `ae.process.guest`. The claim handler and the credential exchange's bind hold `UpdateItem` on the person's record limited to the attributes `personId`, `visit` and `updatedAt` (`dynamodb:Attributes`), and the claim handler also `personId`, `facts` and `updatedAt`; each of those grants also pins `dynamodb:ReturnValues` to `NONE` where it is given, so a write returns nothing of the record. Both keep their invoke of the visitor classification's creator. The guest creator holds the describe of its channel and the invoke of its own router, and no Bedrock, guardrail or typed-creator grant. The account classification's router claims the record within its existing `GetItem` and `UpdateItem` on the user-profile table, which are not narrowed to `visit`; every router's profile write pins `dynamodb:ReturnValues` to `NONE`. The visitor classification's router, the side that sends the hand-off, reaches only the fields it uses: the onboarding mark and the reply preferences (`VISITOR_ROUTER_PROFILE_FIELDS`), and a notices row's own fields for a call's consent. Its `GetItem` names those attributes and is refused without a projection (`VisitorRouterReadsNamedProfileFieldsOnly`, `dynamodb:Attributes` required present), its `UpdateItem` names the onboarding mark, the preferences and the time, and its client is told the same list (`USER_PROFILE_FIELDS`), so it asks for exactly what IAM allows. Its role also carries an explicit Deny of `UpdateItem` and `PutItem` naming `visit` or `facts` (`NoVisitOrFactsWriteFromTheSendingSide`, `PERSON_RECORD_PLATFORM_ATTRIBUTES`), so the record that bounds the hand-off is one the sending side can neither write nor read, and no member's registered facts reach it (`the-upgrade-paths-are-granted-narrowly.test.ts`, `user-profile-client.test.ts`). A visitor's own intake facts are therefore not kept on their record. No principal reads both classifications' conversations (D12).

### 14.5 Refused, and proven by a test

| Refusal | Refused by | Verified by |
|---|---|---|
| A hand-off whose person holds no visit record, a record older than the hour, or a record another process id claimed | The receiving router's conditional claim, before any lookup or creation | `a-visit-is-a-reference-on-the-person.test.ts`, `a-hand-off-is-refused-when-its-fields-change.test.ts` |
| A `person` that is not an AppInstanceUser of this app instance; a hand-off naming a person at a type that is not a person's own; a hand-off naming no conversation of this app instance it was put from | The receiving router | `a-hand-off-is-refused-when-its-fields-change.test.ts` |
| A claim by a router of another classification than the visit's, or for a hand-off put from another conversation than the visit | The receiving router's conditional claim | `a-visit-is-a-reference-on-the-person.test.ts` |
| A hand-off detail with keys beyond the router's own, or a `from` written by a step | The sending router (`putHandoff`) | `a-router-puts-only-its-own-process-source.test.ts` |
| The visitor classification's router writing `visit` or `facts` on a person's record | IAM (explicit Deny) | `the-upgrade-paths-are-granted-narrowly.test.ts` |
| A claim carrying a visit over for an account made in another issuer than the caller's | The claim handler (`claimMadeThisAccount`) | `the-visit-carries-over-with-nothing-to-click.test.ts` |
| A hand-off attached to a person's own type without a `person` field of type `id` | The trigger service (`HANDOFF_NO_PERSON_FIELD`) and the console | `a-hand-off-is-refused-when-its-fields-change.test.ts`, `EventTriggerPanel.test.tsx` |
| `became-person` asked for a conversation that is not the creator's own visitor's conversation, by a members classification, or with a malformed person, path or channel | The creator; the router (`visitNamingProblem`); IAM on the creator's invoke | `a-visits-events-run-in-the-visitors-conversation.test.ts`, `the-visit-carries-over-with-nothing-to-click.test.ts` |
| A `visit-became-person` workflow with a step that waits, or a hand-off whose `person` reads anything but `event:person` | The validator | `a-visits-events-run-in-the-visitors-conversation.test.ts` |
| A put of `ae.process.guest` by any principal but the guest router | The bus policy; the router's own statement | `a-router-puts-only-its-own-process-source.test.ts` |
| The claim handler or the bind writing any attribute of the person's record but the visit and the time, or asking a write to return the record | IAM (`dynamodb:Attributes`, `dynamodb:ReturnValues`) | `the-upgrade-paths-are-granted-narrowly.test.ts` |
| A hand-off field outside its declaration, or carrying text | The sending router before the put; the validator at save | `a-process-definition-is-refused-when-incomplete.test.ts` |

### 14.6 Owner decisions

| # | Decision | Answer |
|---|---|---|
| a | Whether the visit's substance crosses | **Answered:** the typed fields, and the reference to the original conversation on the person's record; no prose |
| b | Where the registered fields live | **Answered:** the new person's profile, written at claim |
| c | When the visitor's conversation is deleted | **Answered:** at sign-in: after the hand-off is asked for, for a new person, and at once for an existing person |
| d | Where onboarding starts, and how many processes | **Answered:** two processes, `chat-onboarding` and `form-onboarding`, each starting at the create-account action (14.1) |
| e | A workflow both onboarding processes run (the welcome, the sign-up answers) | **Answered:** it is linked by one process and joined by the other (`joins`), so a run joins the process recorded on its conversation and otherwise starts the one that links it |

### 14.7 Where the change is documented

| Where | What it says |
|---|---|
| [GUEST-ISSUER](../../../guides/admin/GUEST-ISSUER.md) | What follows a bind and a claim, the visit record, the funnel's join |
| [SPEC-USER-PROFILE-AND-ONBOARDING](./SPEC-USER-PROFILE-AND-ONBOARDING.md) | FR20, Appendix A's `visit`, Appendix E's paths and deletion |
| [SPEC-CONVERSATION-TYPES](./SPEC-CONVERSATION-TYPES.md), [DESIGN-CONVERSATION-TYPES](./DESIGN-CONVERSATION-TYPES.md) | `customer-engagement` as the person's own type, no `seedFrom`, `upgrade.into` as the claim's clearance |
| [DESIGN-EVENT-TARGETS](./DESIGN-EVENT-TARGETS.md), [SPEC-WORKFLOWS-AND-TASKS](./SPEC-WORKFLOWS-AND-TASKS.md) | The bind, and the first sign-in and the sign-up answers as onboarding workflows |
| [SPEC-EMBEDDABLE-WIDGET](../../interface/SPEC-EMBEDDABLE-WIDGET.md), [SPEC-CREDENTIAL-EXCHANGE](../governance/SPEC-CREDENTIAL-EXCHANGE.md) | The path A and path B states after sign-in |
| [HOW-TO-ADD-OR-MANAGE-A-PROFILE](../../../guides/developer/HOW-TO-ADD-OR-MANAGE-A-PROFILE.md) | `joins`, the visit's events, the person's-own hand-off target, where a visit continues |
| [METADATA-AND-TAGS](../../../guides/developer/METADATA-AND-TAGS.md), [TAGGING](../../../guides/admin/TAGGING.md), [IDENTITY-PROVIDER-GUIDE](../../../guides/user/IDENTITY-PROVIDER-GUIDE.md), [STACKS](../../../overview/STACKS.md), [DATA-INVENTORY](../../../overview/DATA-INVENTORY.md), [e2e coverage matrix](../../../reference/e2e-coverage-matrix.md), [SPEC-WELCOME-AND-CONTEXT](../assistants/SPEC-WELCOME-AND-CONTEXT.md) | The tags, the visit record and `visitSummary` where each names them |
