# DESIGN: Where an event's workflow runs

**Status:** Partial. The team room target is built and verified (WT121). The new-conversation target is built as a deploy-time declaration (ADR-053 `openedBy`). Phases 5 to 7 (the trigger form, a standing conversation named by a pattern, and a fact's person or named conversation, section 11) are built and proven by unit tests; their dev run is owed. Phase 1, the watched-conversation target, the watch it reads and the console's choice of target, is built and proven by unit tests (`an-opener-records-the-key-it-watches.test.ts`, `an-event-reaches-only-the-conversation-that-watches-its-key.test.ts`, `EventTriggerPanel.test.tsx`); its dev run is owed. Phases 2 to 4 are **ROADMAP**. The requirements of phases 1 to 7 are in [SPEC-WORKFLOWS-AND-TASKS](./SPEC-WORKFLOWS-AND-TASKS.md) section G (WT123 to WT127). Section 13, the admin notices as workflows on the admin assistant, is partly built: steps 1 to 3 (the admin notice bus in Identity with its statements, every raiser admitted by its exact ARN or the raiser path, the notice rules and their switch on the bus; the admin notice run with its refusals, its leased claim, the failure queue and its three alarms; the `admin-notice` workflow event, the shipped notice workflows with `fixed`, an operational notice's own workflow on the admin assistant's active version, and `adminWorkflowErrors`) are built and proven by unit and synth tests (`only-a-raiser-puts-an-admin-notice.test.ts`, `an-admin-workflow-runs-only-its-notice.test.ts`), with their dev deploy and deny-test run owed; step 4 is built and proven by `an-admin-notice-is-never-a-member-trigger.test.ts`; steps 5 and 6 are **NOT BUILT**, and so are a draft copying in the shipped workflow and the visitor-raised type's refusal of a fallback; its requirements are WT131 to WT133 and those of its first workflow, a registration awaiting approval (13.11), WT134 and WT135, in the same section.

**Coverage:** `tests/e2e/an-event-reaches-the-conversation-that-watches-its-key.spec.ts` (the watch trigger, the watch an opener records, one room per key, an update reaching the room that watches it once per window); written, its dev run owed.

**Related:** [SPEC-WORKFLOWS-AND-TASKS](./SPEC-WORKFLOWS-AND-TASKS.md) - the requirements and their status (WT80 to WT84, WT116, WT121 to WT127, WT131 to WT135). [ADR-067](../../../design/decisions/067-a-workflow-is-triggered-by-an-event-or-an-intent-and-its-steps-create-tasks.md) - G7, G32, G33 and G38, which later phases answer. [ADR-061](../../../design/decisions/061-a-welcome-is-a-workflow-an-event-starts.md) - the incident watch this generalizes. [ADR-053](../../../design/decisions/053-a-conversation-records-its-type-rather-than-being-pinned-to-it.md) - `openedBy`. [DESIGN-CONVERSATION-TYPES](./DESIGN-CONVERSATION-TYPES.md) - types, openers and participant roles. [SPEC-CONNECTORS](../../communication/SPEC-CONNECTORS.md) - the `ae.connector` fact and its `ExternalRef`. [TENETS](../../../overview/TENETS.md) - D3, D8, D9, D11, D12, D13.

**Site section:** Interaction layer, conversation.

---

## 1. The problem

An outside event belongs to a conversation, and which conversation depends on the event:

- An alarm opens an incident from the team's standing room.
- A registration or a new sales lead opens a conversation of its own.
- A support ticket's later events (assigned, updated, resolved) belong in the conversation the request came from.

The platform reaches the first today. It reaches the second only through a deploy-time declaration, and the third not at all, so a ticket's resolution cannot reach the person who asked. The third is the hard case, because the event comes from outside the platform's control. The event may name only a key that a conversation recorded, and the platform decides everything else.

## 2. Three targets

```mermaid
flowchart LR
  E["An event on the account's default bus"] --> R{"The trigger's target"}
  R -->|"team room"| T["team-type-classification<br/>one standing room per type"]
  R -->|"new conversation"| N["a conversation of a type, opened for the event<br/>(openedBy, ADR-053)"]
  R -->|"watched conversation"| W["the conversation that recorded<br/>the event's key"]
  T --> WF["the room primary's event-received workflow"]
  N --> WO["its conversation-opened workflow"]
  W --> WF
```

| Target | What the event chooses | What the platform chooses | Example | Status |
|---|---|---|---|---|
| Team room | Nothing | The room (fixed id, `team-room` tag), the workflow, the type | An alarm opens an incident from the ops team room | Built (WT121) |
| New conversation | The opener's fields (the person, the label) | The type and the classification | A registration opens onboarding; a lead opens a sales conversation | Built at deploy (`openedBy`); console attach is **ROADMAP** (phase 3) |
| Watched conversation | The key, so only among conversations that recorded it | The workflow, the type, the classification and the kind of key | A ticket's resolution, a lead's assignment | Phase 1, built |

A vendor's events reach these targets through the connector receiver. The receiver takes the vendor's partner event bus, resolves and admits the people the event names, and re-publishes the event on the default bus as an `ae.connector` fact carrying an `ExternalRef` (SPEC-CONNECTORS). The console's trigger form attaches rules on the default bus only.

## 3. The watch

A conversation **watches a key** only when the platform records it. This generalizes the incident watch (ADR-061), which already does this for one alarm, and it is built on the same two records and the same API (tenet D8).

```mermaid
flowchart TB
  subgraph CC["Channel-context table"]
    WR["watch item, keyed by classification, kind and id<br/>room, classification, opener, updatedAt"]
    ROW["the conversation's row<br/>watchedRefs: kind and id"]
  end
  O["An opener that declares watches: kind and path"] -->|"1. row at creation"| ROW
  O -->|"2. watch item, only if no live conversation holds it"| WR
```

- **A key is a kind and an id.** The platform declares the kind (for example `support-ticket` or `sales-lead`), never the event. A kind belongs to one event source: synth refuses two openers that declare the same kind under different sources, and an attach refuses a watch trigger whose source differs from the source of that kind's openers. The id is read from the event at a declared path. A string or a number is normalized by one function (`refId`) that both the creator and the router use. The id matches `[A-Za-z0-9._:-]{1,128}` and the kind `[a-z0-9-]{1,40}`. A row watches at most 8 keys.
- **The item is per classification.** It is stored at `watch#ref#<classification>#<kind>#<id>` and also carries its classification, which the router compares (as `conversationWatches` does for an alarm). One classification can neither read nor evict another's watch.
- **Two records, both checked.** The watch item names the room, and the room's row lists the key. An event is accepted only when the two agree. The row is written at creation and the item after it, which is the alarm's order.
- **The first live conversation keeps the key.** An opener event whose key a live conversation already watches opens no second conversation: it returns that conversation, as a repeated opening event does (`claimOpening`). The item is written conditionally: only where it is absent, names the same room, or names a room that is archived or gone. So a later event cannot move a key away from the conversation that holds it.
- **One deployment's events only.** A watch rule on a platform source (one whose opener declares `matchInstance`) matches this deployment's instance, fixed at deploy, as the opener's rule does, so another deployment in the account never reaches this one's conversations.
- **The trust boundary.** A watch is only as trustworthy as the source that may put the opening event. A platform function's `events:PutEvents` is conditioned on its own source (`ae.connector`, `ae.alert`), which restricts that function. It does not stop another principal in the account putting the same source: every source on the default bus, a platform's included, is trusted only at the account boundary, and `ae.ops` is put by an operator's script. The one exception is the connector receiver's `ae.connector`: where a `Connectors` stack exists, a statement of the default bus's policy denies that source to every role but a connector receiver's, and the router confirms every connector fact against the receiver's record before it reads anything from it (ADR-069 decision 2). The own-app bus (WT84, built, ADR-068) is where a deployment's own application gets a source no other principal can use. The first-live-conversation rule bounds what an untrusted source can do: it can open a conversation for a key nobody holds, but it cannot take one over.
- **Who writes a watch.** Phase 1: the typed creator, when an opener that declares `watches` opens the conversation. Phase 4 (**ROADMAP**): an outbound step (G7) that creates the ticket and records the key it gets back. Nothing else writes a watch, and no API takes one from a caller.

## 4. Phase 1: an event reaches the conversation that watches its key

```mermaid
sequenceDiagram
  participant Src as Outside system
  participant EB as EventBridge rule STACK_PREFIX-classification-watch-id
  participant Rly as EventTriggerRelay, per classification
  participant Rt as Router, per classification
  participant CC as Channel-context table
  participant Ch as Amazon Chime SDK
  Src->>EB: event with the key at the declared path
  EB->>Rly: aeWatchEvent with rule, at, source, detailType, resource, key
  Rly->>Rt: async invoke
  Rt->>EB: ListTagsForResource on the rule ARN built from the rule id and its own classification
  Note over Rt: the tags name classification, workflow, type, kind, source and detail type
  Rt->>CC: the watch item for this classification, kind and key, then the room's row
  Note over Rt: both name the key, and the row's type is the rule's type
  Rt->>Ch: the room's tags, this classification and not archived
  Rt->>Rt: the version's workflow, the policy, the event age, the window
  Rt->>Ch: run the workflow in the room
```

- **The rule names its own binding.** A team-room trigger tags its one room. A watch trigger has no single room to tag, so its rule carries the binding as tags: `classification`, `workflow`, `conversation-type`, `watch-kind`, `source` and `detail-type`. The router builds the rule ARN from the payload's rule id (12 hex characters) and its own classification, reads the tags, refuses a rule whose `classification` tag is not its own, and refuses an event whose `source` or `detailType` is not the rule's. IAM grants the router `events:ListTagsForResource` only on `rule/<STACK_PREFIX>-<classification>-watch-????????????`. A forged payload can therefore name only a rule this classification's admin attached, and it gets that rule's workflow.
- **One run per rule, key and window.** The natural key is `watch-<rule>-<key>-<window>`, with the team room's 15-minute window (tenet D9). A ticket updated 50 times in a quarter hour starts one run, and a repeat in the same window starts nothing. The team room's incident dedupe and its open-incident cap are specific to team rooms and do not apply here.
- **A continuation re-checks the watch.** A run that goes on after an agent, task, wait or open step re-reads the watch item and the row before it continues, as an alarm run does. A conversation that stopped watching continues nothing.
- **The workflow's values** are `source`, `detailType`, `resource`, `key` and `label` (the key). This is the shape a team-room run gets, plus the key. The event's `detail` is not passed, except the values the trigger declares.
- **A trigger may declare values** (`values`, at most four): top-level fields of the event's detail a workflow may print or test, such as a technician's ETA in minutes. Each takes a hand-off field's type (`number`, `enum`, `boolean`, `time` or `id`; never a reference) and is read at its own name under `$.detail.`. The declaration is fixed into the rule's input at attach, and the router re-checks it and passes on a value only when it is of its declared type (`receivedWatchValues`, `backend/lambda/src/lib/event-triggers.ts`), so a value of the wrong type, missing or undeclared reaches no run, and a template line that names it is dropped. A value never takes a run's own name (`source`, `key`, `label`, `person` and the rest). A hand-off and a connector fact declare no values: they carry their own checked fields. The console shows a trigger's values and keeps them when the trigger is edited. Proven by `backend/test/lib/a-watch-trigger-carries-only-its-declared-values.test.ts`.
- **The policy holds.** The deployment policy is the same as for a team-room trigger (WT122): the allowed event types, the switch, retries and the maximum event age, checked on attach and on every event. The deployment cap `maxTriggers` counts team-room and watch rules together. A new `maxWatchTriggersPerType` caps watch rules per type, as `maxTriggersPerRoom` caps a room's triggers.
- **The template is safe by construction.** The target input keeps every placeholder unquoted, as `triggerTargetInput` does. The router accepts `key` only as a string or a number that `refId` accepts, and refuses an object, an array or a missing value.
- **A source on one of the deployment's own buses.** An opener that names `ae:<key>` declares a bus the deployment owns beside the process bus (`ownBusesOf`, `backend/lib/config/event-openers.ts`), named `<stack prefix>-<key>`, created by the `Messaging` stack and carrying exactly the sources its openers name there. A deployment whose declared types name none has none; the field-service demo's types name one, `service`, carrying `ae.service`. Its policy lets only the principals in `eventBusPublishers.<key>` put, and only its sources, and denies rule writes under the trigger prefix to every principal but the trigger service. An opener of such a source names the bus (`eventBus: 'ae:service'`), and synth refuses one on any other bus, so the source's kind belongs to the source on that bus. The trigger service writes the watch rule on that bus (`watchRuleBusOf`), granted rule writes only on the instance's watch rules there and only when the rule is tagged with a source the bus carries; it refuses such a source as a team conversation's trigger, because that rule would sit on the default bus where the source never arrives. The router reads the binding from the rule on that bus, chosen by the source alone. Both read the bus names beside the process bus's name. Proven by `backend/test/lib/a-service-event-reaches-only-from-its-own-bus.test.ts`; the tag condition on the rule writes is proven at the first deploy (**UNVERIFIED**).
- **What phase 1 does not do.** It starts a run. Resuming a waiting run on a declared edge, which is ADR-067 G33's inbound half, stays **OPEN**: it needs the `ExternalRef` on the run or task, and that is phase 2.

## 5. The opener records the key

An opener gains one optional declaration:

```ts
openedBy: [{ source: 'ae.ops', detailType: 'Incident opened', matchInstance: true,
  fields: PLATFORM_EVENT_FIELDS, watches: { kind: 'support-ticket', path: '$.detail.ticketId' } }]
```

At synth, `resolveEventOpeners` refuses a kind or a path outside its shape, and a kind declared under two sources. A path must be a plain path under `$.detail.` or `$.resources[`. When the event arrives, the creator does four things in order:

1. It reads the id and refuses one `refId` does not accept.
2. It returns the conversation that already watches the key, when that conversation is live.
3. Otherwise it creates the conversation with `watchedRefs` on its row.
4. Then it writes the watch item conditionally (section 3).

An opener's `watches` only records the key. Delivering later events needs a watch trigger attached in the console (section 7), which asks for the key's kind and path.

## 6. Which types an event-received workflow may name

| Target | The workflow's one type |
|---|---|
| Team room | A team room type: the platform opens it and keeps one room (`isTeamRoomType`) |
| Watched conversation | A declared type one of whose openers records the key it watches (`openedBy[].watches`), except `meeting`, whose conversation is opened from its parent, one per meeting |

The two rows are one rule, `eventUnreachableReason` in `backend/lib/config/conversation-types.ts`, which Validate, the console's type list and the trigger API all read, so a workflow that validates names a type a trigger can attach to. Validate accepts either row. The trigger decides the target, and the attach refuses a mismatch: a watch target on a team room type, or a team room target on any other type.

## 7. What an event must carry, and what the form asks for

A workflow needs two things to start: a conversation to run in, and the values its steps read. An event supplies what it carries, and the attach form asks only for the rest, saying why.

```mermaid
flowchart TB
  E["1. The event: an event type, a resource's ARN, or a rule's pattern"] --> Q{"Does the event name its conversation?"}
  Q -->|"No: it names a resource, such as an alarm"| T["2. You choose the room:<br/>the type's team room at a classification"]
  Q -->|"Yes: it carries a key a conversation recorded"| K["2. You choose no room:<br/>which kind of key, and where the event carries it"]
  Q -->|"It opens its own: an opener event"| O["Declared on the type (openedBy);<br/>console attach is phase 3"]
  T --> V["3. What the workflow receives:<br/>source, detail type, first resource, label"]
  K --> V2["3. What the workflow receives:<br/>the same, plus the key, which is also the label"]
```

| The event | Example | What it supplies | What the form asks for | Why |
|---|---|---|---|---|
| Names no conversation | A CloudWatch alarm state change, an AWS service event | Its source, detail type and resources | The room: the type's team room at a classification | Nothing in the event says where it belongs |
| Names its conversation by a key | An incident update, a ticket assigned, a lead's assignment | The key, at a path the admin gives | The key's kind (from the type's openers) and its path | The conversation that recorded the key is the target; choosing a room would be a second, conflicting answer |
| Opens its own conversation | A registration, a new lead, an incident opened | The opener's fields | Nothing in this form: it is declared on the type (`openedBy`) | The opener names the type and fills the person; phase 3 attaches it in the console |

**The form reads the chosen event before step 2.** An event type is described from its schema (`GET /admin/event-types?describe=<schema>`): its source, its detail type, and the plain path to each field of its detail. An alarm's ARN means a CloudWatch alarm change. A copied rule is read when attached. From what it knows, step 2 adjusts:

- The key's kinds are those of the type's openers whose source is the chosen event's; a source that can carry none of them is said, and the form will not attach.
- The key path is chosen from the event's declared fields, starting at the path the kind's openers read, rather than typed.
- An event that matches a declared opener is said to open its own conversation.

The workflow's type decides which row applies (section 6), and the form says so in step 2 before it asks anything. For a watched type, choosing an alarm shows that an alarm names no conversation and can reach one only through a key the conversation recorded (for example the alarm's ARN at `$.resources[0]`).

**What the workflow receives** is fixed and listed in step 3: the event's `source` and `detailType`, its first resource, a `label` (the resource's last segment, or the key), and for a watched conversation the `key`. The rest of the event's `detail` is not passed, except the values a watch trigger declares (step 3), each of its declared type.

**Requirements a workflow states but the event cannot meet are refused at attach**, with the reason: a watch target on a type whose openers record no key, a kind under another source, or a key path outside `$.detail.` or `$.resources[`.

The workflow editor's type list for `event-received` offers every non-meeting type, and its help names the two targets. A watch trigger is listed and removed by its type and classification: the API lists the rules under the watch prefix and reads each rule's tags.

## 8. Refusals proven by test

| Case | Refused by | Test |
|---|---|---|
| A payload names another classification's rule | The router builds the ARN from its own classification; IAM limits the tag read to its own watch rules; the rule's `classification` tag is compared | `an-event-reaches-only-the-conversation-that-watches-its-key` (unit) |
| A payload's source or detail type is not the rule's | Compared with the rule's tags | same |
| A payload names a workflow or a type | Neither is read from the payload | same |
| A key no conversation at this classification watches, or a watch item whose room's row does not list the key | The two-record check, with the item's classification compared | same |
| A room of another type, archived, or at another classification | The row's type against the rule's tag; the channel tags | same |
| A key that is an object, an array or missing | `refId` | same |
| A second event for a key in the same window | The natural key | same |
| An event type the policy does not allow, or the switch off | `readEventPolicy` on every event | same |
| A continuation after the conversation stopped watching | `handleEventContinuation` re-reads the watch | same |
| An opener event for a key a live conversation holds | The creator returns that conversation; the conditional write | `an-opener-records-the-key-it-watches` (unit) |
| A kind under two sources; a kind, id or path outside its shape | `resolveEventOpeners`; the attach API | same |
| A watch target on a team room type, or the reverse | The attach API | `an-aws-event-starts-a-workflow-in-a-team-room` (unit) |

## 9. Later phases (**ROADMAP**)

| Phase | What | Gate |
|---|---|---|
| 2 | `ae.connector` facts become watch events: the kind is the connector id and the id is the `ExternalRef`'s record id. An `add` step (G32) then adds the person the fact names, already resolved and admitted by the connector receiver (SPEC-CONNECTORS K1 and K4), as the holder of a participant role the type declares. A Salesforce Omni-Channel assignment arrives this way, and the routing stays in Salesforce. A fact may also resume a waiting run on a declared edge (G33) | A consumer of `ae.connector` facts (WT82) |
| 3 | The console attaches an opener: a runtime rule whose target is the typed creator, as the team-room trigger's target is the relay | The creator accepts a runtime opener named by a tagged rule, as the phase 1 router does |
| 4 | An outbound step (G7) creates the ticket and records the key it gets back as a watch, so a support request's later events reach the conversation it left | An outbound connector action that a person confirms (WT83) |
| 5 | Built; its dev run is owed. The trigger form starts from what is attached and from what exists in the account: a workflow opens on its triggers, each edited in place, and a new one is chosen by its source (an AgentEchelon event, an EventBridge event or a CloudWatch alarm) from lists rather than typed (section 11) | None: the reads it needs are the attach function's own, plus a read of the account's alarms |
| 6 | A standing conversation is named by a pattern its type declares and is created on its first event, generalizing the team room; a pattern takes the event's key or first resource (section 11) | Built; its dev run is owed |
| 7 | Built; its dev run is owed. A pattern takes the event's person (`{person}`), and a connector fact names its conversation (section 11.3), each trusted by the connector receiver's own record; the deployment's own app is a connector over its own bus (WT84, ADR-068) | Built |

## 10. What phase 1 changes

| File | Change |
|---|---|
| `backend/lib/config/event-openers.ts` | `watches` on `EventOpener`; the kind, id and path shapes; `refId`; one source per kind, checked at synth |
| `backend/lambda/src/lib/channel-context-client.ts` | `watchedRefs` on the row; the alarm watch API generalized to a ref watch, keyed per classification, with the conditional write |
| `backend/lambda/src/typed-conversation-from-event.ts` | Reads the key; returns the conversation that holds it; writes the row, then the item |
| `backend/lambda/src/lib/event-triggers.ts` | The watch rule name and id, its tags, its target input |
| `backend/lambda/src/event-triggers-api.ts` | `target: 'watched'` with `kind` and `keyPath`; list and remove watch rules by type; `triggerCount` counts both rule kinds; `maxWatchTriggersPerType` |
| `backend/lambda/src/lib/event-policy.ts` | `maxWatchTriggersPerType` |
| `backend/lambda/src/event-trigger-relay.ts` | Passes `aeWatchEvent` on |
| `backend/lambda/src/router-agent-handler.ts` | `handleWatchEvent` with every check in section 4; `handleEventContinuation` re-checks a watched run |
| `backend/lambda/src/lib/event-workflow.ts` | Validate's type rule (section 6); the natural key |
| `backend/lib/constructs/conversation-creator.ts` | `eventWatchRulePrefix` beside `eventTriggerRulePrefix` |
| `backend/lib/stacks/admin-services-stack.ts` | The attach function's rule and target grants on the watch rule names |
| `backend/lib/stacks/assistant-profile-stack.ts` | The relay's invoke permission from watch rules; the router's `events:ListTagsForResource` on its own watch rules |
| `frontend/packages/admin/src/components/admin/EventTriggerPanel.tsx`, `EventWorkflowEditor.tsx` | What starts a workflow and where it runs: one line per trigger, and the form's three steps (section 11.1) |

## 11. Phases 5 to 7: the trigger form, and a standing conversation named by a pattern (built; dev run owed)

Every trigger answers two questions: which event starts the workflow, and which conversation it runs in. A trigger's conversation is found one of three ways: the platform creates it (section 2's team room and new conversation), looks it up by a key (the watched conversation), or a trusted event names it (11.3). This section makes the form ask these in order, and generalizes the created conversation from one room per type to a conversation named by a pattern.

### 11.1 The form (phase 5)

```mermaid
flowchart TB
  O["What starts this workflow:<br/>one line per trigger (its type, its name,<br/>an alarm's state, where it runs)"] --> A{"Edit one, or add one"}
  A -->|"Edit"| F["The same steps, filled from the line"]
  A -->|"+ Add another trigger"| S{"1. What starts it"}
  F --> S
  S -->|"AgentEchelon event"| AE["2. Which event: one select of the lifecycle events,<br/>the policy's platform events, the declared hand-offs"]
  S -->|"EventBridge event"| EB["2. Which rule: one select of the account's rules,<br/>each with its source and detail type"]
  S -->|"CloudWatch alarm"| CW["2. Which alarm: one select of the account's alarms,<br/>each with its state"]
  AE --> T{"3. Where it runs"}
  EB --> T
  CW --> T
  T -->|"Lifecycle event"| IN["The conversation the event happens in,<br/>of one type or any (the workflow's types)"]
  T -->|"Created"| TR["The team conversation of a type"]
  T -->|"Created, by pattern"| SC["One conversation per pattern value (11.2)"]
  T -->|"Looked up"| WC["The conversation watching the event's key (section 3),<br/>or the one working on a hand-off's process"]
  T -->|"Named by the event"| NC["A connector fact's conversation (11.3)"]
```

- **One section, one line per trigger.** The workflow editor's section "What starts this workflow" is the only place a workflow's event and the conversation it runs in are set; the editor has no separate event select or conversation-type list. Each trigger is one line: a type badge (AgentEchelon event, EventBridge event or CloudWatch alarm), its name, an alarm's state ("When it goes into ALARM") and where it runs ("Runs in: the team conversation of ops-team"). A person holding `manage-event-triggers` sees **Edit** and **Remove** on each attached trigger and **+ Add another trigger** below the lines. A person holding `view-event-triggers` sees the lines of their own assistant's attached triggers, read only, on the team route.
- **Two kinds of trigger, one form.** A lifecycle event (a person is added to a conversation, a conversation is created, an assistant is added to a conversation, an invitation is sent, an invitation is not accepted in time) and the conversation's watched alarm (`alarm-state-changed`) are the workflow's own `on`, saved with the version: "where it runs" sets its `types` to one type, or none for any, and an invitation not accepted in time takes its deadline in minutes. Each event is named as what happens and when: "A conversation is created" fires once, when the platform creates a conversation of the type, never when a person opens or reads one. A version's workflow has one `on`, so a workflow on its own event shows one line, edited and never added to. A hand-off, a platform event, an EventBridge rule and a CloudWatch alarm are attached triggers: the workflow runs on `event-received` in the one type its target names, and Save attaches the rule. A workflow's own event replaces every attached trigger, so it is offered only where no other attached trigger stands. Choosing it changes the draft only: the attached trigger's rule keeps starting the active version, listed beside the new event, and activating the draft removes it. After every activation (an activation, an activation past the golden gate, a rollback and an experiment's promotion), manage-profiles names the assistant to the trigger service (an asynchronous invoke, its one grant for this), which reads that assistant's active version itself, and every version its draft, active or paused experiments pin, and detaches each rule attached for it whose workflow none of those versions runs on `event-received` (it starts on a lifecycle event, or is gone), as a removal does: the target, then the rule, then the team conversation's tag, so a rule that stays keeps its tag and is still listed and removable in the console. A workflow is read as the router selects it: the version's own of that name, else the platform's shipped one, which a version runs without declaring it. The tags of every rule the trigger service owns (its prefix, a trigger or watch rule) are read, and only a rule tagged for that assistant is changed; a rule whose tags cannot be read is counted apart, never as that assistant's. A rule that cannot be removed is logged and left for the next activation, and the activation stands either way. A rule removed is removed: rolling back to a version that ran the workflow on `event-received` does not reattach it. A conversation enrolled in an experiment runs its variant's pinned version, so a rule the control or the candidate still runs is kept while the experiment is active. A draft's or a paused experiment's pins keep their rules too, though an arm or a resume pins its versions again when it happens: the cleanup errs toward keeping a rule, and a completed experiment's rules are removed at the next activation. Experiments, or a pinned version that exists, that cannot be read remove nothing; a pinned version that no longer exists serves nothing. The trigger service reads the experiments table by `dynamodb:Scan` alone (`ReadExperimentPins`) (`an-activation-removes-the-triggers-its-version-no-longer-runs.test.ts`).
- **Edit replaces in place.** The form opens filled from the line, on the same steps. A rule's id is a digest of its room or type, workflow, pattern and assistant (`triggerRuleId`, `watchRuleId` in `event-triggers.ts`), so a change that keeps all four is the same rule, rewritten in place. A change that does not is counted once against the event policy's caps as a replacement (`replaces`), attaches the new rule, moves the room's `event-rule:` tag to it, then removes the old one, so the workflow is never without a trigger; an event matched by both rules during the swap starts one run, because the new rule's run claims the same natural key (`supersedes`). An edit keeps the trigger's type, the type the replace route names.
- **One select per list, filled as soon as the type is chosen.** The AgentEchelon events are one select, grouped: the lifecycle events by their plain names, the event policy's allowed types whose source is the platform's (`readEventPolicy`), never `ae.alert` or a process source, and the hand-offs the active versions declare ("Hand-off: security-review, from the sending team's process"), whose typed fields are shown read only under "It arrives with". An EventBridge event is a rule already in the account, copied: the account's rules on the default bus are one select, each option naming the rule's source and detail type, and this deployment's own trigger and watch rules are disabled as already a trigger. A CloudWatch alarm is one select of the account's alarms, each with its state now, and starts the workflow on entering `ALARM` only (`alarmEntersAlarmOnly`), said as fixed text. The rules and alarms are read with an empty name prefix, a page of 100 at a time. Above each select a filter narrows its options once three or more characters are typed; fewer show the whole list, and the chosen option always stays listed. Edit opens the form with the trigger's type, its choice and where it runs (the target, the type, the kind and the key path) already chosen.
- **One choice per trigger, held as a list.** The form holds what starts a trigger as a list of choices and saves the first, one rule per trigger. Choosing several alarms or rules for one trigger, attached as one rule matching any of them, is **ROADMAP**.
- **Every row fits its column.** The section is fluid to the column it sits in (no fixed width), its rows wrap, and every select and input is held to its column's width (`admin-event-trigger-select`), at the console's usual widths and at a phone's. The Workflows section takes the console's widest column (`admin-assistant-page-wide`), and the trigger section spans the editor above the flow rather than sitting in the step inspector.
- **Where it runs offers only what the trigger service attaches.** For an attached trigger: the team conversation of a team room type; one conversation per value of a pattern type, with the type's `conversationPattern` shown read only ("Named `ticket:{key}`"), declared in `conversation-types.ts` and never edited here, and the event field its `{key}` is read from; the conversation of a watched type already watching the event's key, with the kind its openers record for that source and the key's field; for a hand-off, one conversation per process (a type whose pattern is `process:{key}`) or the conversation already working on that process, the key fixed to `$.detail.processId`, or, for a hand-off that declares a `person` field of type `id`, the person's own conversation of a `{person}` type (`HANDOFF_NO_PERSON_FIELD` otherwise; [DESIGN-PROCESSES](./DESIGN-PROCESSES.md) section 14.3); and for a connector fact, the conversation the event names. A new conversation per event is a deploy-time `openedBy` declaration (section 2) and is not offered here. A target with no type the workflow may name is not shown, and the declared types left out are said beside the choice with why.
- **The event policy is the deployment's.** What an AWS event may do at all (WT122) is edited on the Operations Alerts tab beside the admin notices, by a session holding `manage-event-policy`, never inside a workflow's trigger form.
- **Reads, served under IAM.** Listing and describing rules are reads the attach function already holds (`events:ListRules`, `events:DescribeRule`). Listing alarms adds `cloudwatch:DescribeAlarms` to the attach function, which reads alarms only. The account's rules and alarms are served on routes named among `manage-event-triggers`' resources, so IAM refuses them to a team session; a team member reads only the attached lines above, of their own assistant's triggers, on the `view-event-triggers` team route.

### 11.2 A standing conversation named by a pattern (phase 6)

The created target today is the team room, one per type and classification (`team-<type>-<classification>`, `teamRoomChannelId`), and a new conversation per event (`openedBy`). Phase 6 adds a conversation named by a pattern its type declares (`conversationPattern`) and created on its first event. A pattern trigger is a watch rule tagged with the reserved kind `pattern` (`PATTERN_WATCH_KIND`), so it is attached, listed, edited, relayed and removed as a watch trigger is; the router resolves the type's pattern from the event where a watch would look up its key, after holding the policy, the event's type and its age, derives the conversation's id as the creator does, and runs the event at once in a conversation of that type at its classification that stands and is not archived. Any other is asked of the creator asynchronously (`openPatternConversation`), which creates or recreates it and hands the event back (`handWatchEventBack`), marked so it never asks again; the router fires no synchronous invoke. It uses the context conversation's derivation (`contextChannelId` in `channel-creation.ts`: a readable prefix and a digest, within 64 characters) under its own namespace, so the two never produce the same id.

```mermaid
flowchart LR
  E["The event, from the trigger's rule"] --> P["The type's pattern, for example ticket:{key}"]
  P --> R["Each variable resolved from the event,<br/>checked against the id alphabet"]
  R --> ID["The pattern namespace's id:<br/>a readable prefix and a digest of the namespace,<br/>classification, type and resolved pattern"]
  ID --> C{"The conversation exists?"}
  C -->|"Yes"| K{"Its classification and conversation-type tags are the trigger's,<br/>and it is not archived?"}
  K -->|"Yes"| W["The workflow runs in it"]
  K -->|"No"| X["Refused: nothing runs"]
  C -->|"No, and the type's cap allows one more"| N["The type's creator opens it, tagged with its classification and type,<br/>records its key as a watch, then the workflow runs"]
```

- **No two paths or types name the same conversation.** The id is derived from a namespace of its own, the classification, the type and the resolved pattern, with a digest of all four. A pattern never chooses a raw channel id or an ARN: `{resource}` is a resource's last segment and `{key}` is the key the event carries, and the id is cut to the Amazon Chime SDK's 64 characters with the digest keeping it unique. A host application's context type and id therefore never produce a pattern conversation's id, and a create-or-get on either path refuses a conversation whose `conversation-type` tag is not its own.
- **The pattern belongs to the type.** It is declared on the conversation type beside `openedBy` as `conversationPattern`, by whoever owns the type, and validated at synth (`conversationPatternErrors`): its variables are the declared ones, its literal parts use the id alphabet, and only a type the platform opens declares one.
- **One classification's event never reaches another's conversation.** The creator is per classification (tenet D12) and stamps its own classification at creation (`createOwnClassificationOnly` on its `chime:CreateChannel`), its writes require the channel's `classification` tag, and the classification is part of the id, so the same pattern at two classifications names two conversations. A standing conversation is reused only where its `classification` and `conversationType` tags are this trigger's.
- **A pattern type records no watch.** A type that declares a pattern declares no opener that watches a key, and no opener records a key of the reserved kind; synth refuses either. So a pattern and an opener's `watches` are never two answers to which conversation holds a key.
- **A cap bounds what a pattern creates.** The event policy holds `maxPatternConversationsPerDay`, the conversations a pattern type creates in a day, counted by one conditional write per creation (`claimPatternCreation`) before the creator creates, so an event stream cannot create conversations without limit. It counts creations rather than open conversations, because a conversation that expires on its type's TTL is deleted with no event to count it down by.
- **Its members.** A pattern conversation opens with the type's primary assistant and the holders of the participant roles the type fills from groups. No person named by the event is added before phase 7.
- **The team room is the pattern with no variables.** Its id stays `team-<type>-<classification>`, so the rooms that exist keep working.

| Variable | Resolved from | Which sources may supply it | Example |
|---|---|---|---|
| `{key}` | The event, at a path the trigger declares, normalized by `refId` (section 3) | Any source the event policy allows | `ticket:{key}`: one conversation per ticket |
| `{resource}` | The event's first resource, its last segment | Any source the event policy allows | `alarm:{resource}`: one conversation per alarm |
| `{person}` (phase 7) | The one person a connector fact admitted, as their person id, never an ARN | A connector fact (`ae.connector`) only, where the receiver's own record shows it admitted exactly that person for the event (`connectorRecordConfirms`, ADR-068) | `main:{person}`: a person's primary conversation |

**A person variable is the trust boundary.** Any principal in the account can put an event on the default bus, a platform source included (section 3), so a pattern that takes `{person}` from such an event would let it open, or post into, any person's conversation. `{person}` is therefore read only from a connector fact, and only where the connector receiver's replay record, which no other principal writes, shows it admitted exactly that one person for that event at this classification; a trigger whose type's pattern names `{person}` on any other source is refused at attach, and the router refuses a fact the record does not confirm. The person's conversation is opened for them (`forUserArn`), so they are its member. The person was resolved and admitted by the receiver at the connector's classification before the fact was published, so a conversation is never created for a person the platform did not admit.

**The second layer within a classification.** Beside the code's checks, IAM denies the creator a `chime:CreateChannel` whose `conversationType` is a type its classification does not permit, and one tagged `pattern-room` with anything but a declared pattern type (`creatorTypeBounds` in `conversation-creator.ts`). IAM cannot compare a channel's id with its type, so the code's tag check before reuse stays the first layer, and IAM bounds what any create may stamp.

**An archived pattern conversation is recreated at the same id** (owner decision 2026-11-19). Its `archived` tag stays one-way (ADR-017), so the creator deletes the archived channel, whose history stays in the conversation archive, the system of record, and opens the conversation again at the same id. The archive records the recreation as a new generation of that id, so a reader of its history sees each generation apart. Before it deletes the channel, the creator resets the conversation's channel-context row, removing every field but its key (`resetPatternRoomContext`), so the new generation inherits none of the previous one's role holdings, member identities, summary, watched keys or children and starts from what its own creation writes. The row records its generation, and the reset is conditioned on the row still naming the archived generation, so a later generation's row is never wiped; a reset that fails deletes nothing, and the next event tries again. The reset is an `UpdateItem` the creator already holds on the table, so it adds no grant. The creator may delete only a channel tagged `archived` of its own classification and type: IAM conditions its `chime:DeleteChannel` on those tags, and its code checks them first.

### 11.3 A conversation the event names (phase 7)

An event that names its conversation by id chooses its target, which section 3 keeps from any source another principal can put. Only the deployment's own app names a conversation: its events arrive on a bus whose policy admits the app's principal alone (WT84, ADR-068), and the receiver records the conversation it published. A trigger whose target is `named` (a watch rule tagged with the reserved kind `named`) is attached only on a connector fact, and the router runs it only where the receiver's record names that conversation for the event, and only in a conversation of the rule's type at its classification, read from the conversation's own tags. Unlike a pattern, it names a raw id, which the record is what makes trusted.

### 11.4 Refusals each phase proves by test

| Phase | Case | Refused by | Test (owed) |
|---|---|---|---|
| 5 | A team member attaches, edits or removes a trigger, or lists the account's rules or alarms | IAM: those routes are `manage-event-triggers`' | `a-team-sees-its-own-triggers` (extended) |
| 5 | An edit that keeps the rule's parts removes the rule it just wrote | The id is the same, so the rule is rewritten, not swapped | `an-edited-trigger-keeps-its-workflow-triggered` |
| 5 | An edit at the event policy's cap | The replacement is counted once | same |
| 5 | One event during a swap starts two runs | The natural key the two rules share | same |
| 5 | `ae.alert` attached as a trigger | The form's list; the attach API | same |
| 6 | A pattern names an undeclared variable, or a literal outside the id alphabet | Synth validation | `a-pattern-names-its-conversation` |
| 6 | A host's context type and id produce a pattern conversation's id | The pattern namespace in the derivation; the `conversation-type` tag check on conflict | same |
| 6 | An existing conversation at the id of another type or classification, or archived | The tag and archive checks before the workflow runs | same |
| 6 | A pattern creates past its type's cap | The event policy's cap, checked on create | same |
| 6 | The creator deletes a channel that is not archived, or of another type or classification | IAM: `chime:DeleteChannel` conditioned on the `archived`, `classification` and `conversation-type` tags; the creator's check | same |
| 6 | A resolved variable outside the id alphabet, or missing | The creator: nothing is created | same |
| 7 | A forged `ae.connector` event from another principal names a person or a conversation | The match against the receiver's record (`connectorRecordConfirms`) | `an-own-app-event-from-another-principal-is-refused` |
| 7 | Another principal, or another source, puts on the app's bus | The bus's resource policy denies | same |
| 7 | A fact that admitted several people, or none, names a `{person}` | The record must show exactly one | same |
| 7 | An event names a conversation of another type or classification | The router, from the conversation's tags | same |

## 12. The admin notifications conversation as a target (built; dev run owed)

Every platform notice travels as an event: the code that raises one puts an `ae.alert` on the admin notice bus, `<instance>-admin-notices` (`postAdminNotice`, `lib/admin-notice.ts`, the bus named from `ALERT_INSTANCE`), its `detail-type` the notice's `messageType`, its detail the notice's typed fields (`words`). The bus is the Identity stack's (`createAdminNoticeBus`, `agent-classification-common.ts`, 13.2). One rule per notice type (`alertRule`, `admin-services-stack.ts`) delivers each notice to the admin notice run (`admin-notice-run.ts`, 13.1), which runs the type's shipped workflow: one send that words the notice through the admin assistant's template (`wordedNotice`, `lib/admin-notice-wording.ts`, ADR-062 decision 6), posts it as the admin assistant and notifies the admins. Each rule is shown in the console's Admin notices panel (Operations, Alerts), deployment-wide and apart from any workflow's triggers, with the security notices always on and the operational ones switchable. Each raiser's grant names the notices it raises by their catalog keys, and its `events:PutEvents` on the bus carries their `messageType`s as the `events:detail-type` condition beside the `ae.alert` source (`alertEmitterWiring`, `alertPutStatement`, `agent-classification-common.ts`), so the router cannot raise a membership-audit finding and no raiser puts a security notice it does not raise (`backend/test/an-alert-raiser-raises-only-its-own-notices.test.ts`).

```mermaid
flowchart LR
  E["code that raises a notice<br/>postAdminNotice"] -->|"ae.alert<br/>detail-type = messageType"| B["the admin notice bus<br/>&lt;prefix&gt;-admin-notices"]
  B --> RS["security notice rules<br/>(stack-owned, always enabled)"]
  B --> RO["operational notice rules<br/>(stack-owned, enabled or disabled<br/>by the trigger service)"]
  RS -->|"the key and the event"| P["admin notice run<br/>admin-notice-run.ts"]
  RO -->|"the key and the event"| P
  P --> C["adm-notices-&lt;digest&gt;<br/>admin notifications"]
```

**The notice types are declared.** One catalog in code (`ADMIN_NOTICE_TYPES`), keyed by `messageType`, lists each type, the templates it is worded from and whether it is a security notice:

| `messageType` | Template | Raised by | Kind |
|---|---|---|---|
| `membership_audit_finding` | `uncleared-membership`, `recorded-clearance-mismatch` | `membership-audit.ts` | Security |
| `activated-past-golden-gate` | `activated-past-golden-gate` | `manage-profiles.ts` | Security |
| `cloudwatch_alarm`, the boundary refusal alarm (`AssistantRefusedByClassification`, ADR-045) | `cloudwatch-alarm` | `alarm-to-admin-channel.ts` | Security |
| `cloudwatch_alarm`, every other alarm | `cloudwatch-alarm` | `alarm-to-admin-channel.ts`, through each alarm's SNS topic: the Archive, Meetings and Notifications alarms once, and the Assistants alarms once per classification | Operational |
| `cloudwatch_alarm` or an AWS Budgets notification from a system the deployment runs beside AE (a host site's budget or page monitoring) | `cloudwatch-alarm` | `alarm-to-admin-channel.ts`, through the `HostAlarms` topic of `AdminServices`, published at `INSTANCE_SSM.hostAlarmTopicArn` for the system to name as its action; only the same account's CloudWatch and AWS Budgets may publish (`adminAlarmTopic`, `admin-alarm-action.ts`) | Operational |
| `assistant_error` | `assistant-error` | `async-processor-core.ts` | Operational |
| `turn_not_started` | `turn-not-started` | `router-agent-handler.ts` | Operational |
| `connector_grant_unrevoked` | `connector-grant-unrevoked` | `connector-grant-revoker.ts` | Operational |
| `guest-unavailable` | `guest-unavailable` | `guest-session.ts` | Operational |
| `clean_copy_run` | the run's own words | `clean-copy-batch.ts` | Operational |
| `telephony-call-limit` | `telephony-call-limit` | `telephony/call-limit-notices.ts` | Operational |
| `required-fan-out-undeclared` | `required-fan-out-undeclared` | `required-fan-out-hold.ts`, once per assistant version, where a step requires a fan-out its active version declares no `delegation` for | Operational |

The two `cloudwatch_alarm` rows are two rules: the security one matches the boundary refusal alarm's name in `detail.notice.extra.alarmName`, and the operational one matches every other name. A test (`every-admin-notice-type-is-catalogued.test.ts`) scans the `adminNotice(` and `postAdminNotice(` callers and refuses a `messageType` the catalog does not list or a template that is not shipped, since an unshipped template posts the raiser's own text.

**Every notice rule is the stack's.** AdminServices owns one rule per catalogued type on the admin notice bus (`alertRule`), each targeting the admin notice run through an input transformer that carries the rule's `key` and the event, outside the trigger service's rule prefix, so no person creates one (O4) and the trigger service's targets stay relays only (`TargetOnlyARelay`). On the bus itself only a deploy writes a rule and only the run may be a target (13.2).

**Security notices are always on.** The trigger service holds no grant on their rules (the IAM layer) and refuses a request naming one (the handler). The panel lists them with the reason they cannot be switched off.

**Operational notices are switched, not detached.** The trigger service holds `events:EnableRule` and `events:DisableRule` on the operational notice rules' ARNs alone, and an administrator (`manage-event-triggers`) switches one off or on in the panel; a team's view lists none. A switch survives a deploy: the service records the state in `<root>/admin-notices/<key>/state` (the catalog entry's `key`), a parameter no stack owns, each rule's `State` resolves it at deploy, and the deploy scripts write `ENABLED` where it is absent. Switching off stops the post and its email, which the notification bridge sends from the message stream, so a notice is one message in the conversation and in email. The one alarm emailed directly as well is the archival pipeline alarm (`ALERT_RECIPIENT_ARNS`, `alarm-to-admin-channel.ts`), because it fires when the message stream the bridge reads has stopped; its direct email is unaffected by the switch. `ae.alert` stays a source no trigger starts a workflow on (section 11).

**The run trusts only its own notice.** It takes only an `ae.alert` for this instance whose `detail-type` is the catalogued type of its rule's key, and posts what the admin assistant's template words from the typed fields (13.3).

**A fixed id.** The conversation is created at `adm-notices-<digest>`, the digest of the deployment's app instance ARN (`adminNoticesChannelId` beside `patternChannelId`, building its own prefix), so its ARN follows from the deployment alone and two deployments never share one. Creation is create-or-get: on a conflict the existing channel is reused only where the admin bot created it and its tags, never member-writable, name it the admin notifications conversation of the admin classification; its Metadata decides nothing, and anything else at that id is refused (`the-admin-notifications-conversation-has-a-fixed-id.test.ts`). That a bot bearer may set `ChannelId` is proven on dev before the build lands. The `AdminNotificationChannelArn` parameter is the one place the conversation's ARN is published, and the run is given the same ARN in its environment (`ADMIN_ALERT_CHANNEL_ARN`). A deployment whose conversation has another id moves to the fixed one on its next AdminServices deploy: the provisioner creates the conversation at the fixed id and returns its ARN, CloudFormation deletes the old one through the same handler, and the run and the parameter take the new ARN in that deploy, since nothing outside the stack reads it. The old conversation's history stays in the conversation archive.

**Each notice runs as a workflow.** The admin notice run runs each notice's workflow on the shared interpreter (13.1, 13.5): a security notice's shipped one always, and an operational notice's own workflow on the admin assistant's active version where it declares one, else the shipped one. The admin notice bus pins who may put `ae.alert` and who may subscribe to it (13.2). Both are proven by unit and synth tests; their dev deploy and deny-test run are owed.

**Proven by refusal.** The service refusing a switch of a security notice and writing nothing (`an-admin-notice-is-switched-not-rewritten.test.ts`), the synthesized role naming no security notice rule and no write on any notice rule (`admin-notices-are-rules-security-ones-always-on.test.ts`), and a raiser with an uncatalogued type (`every-admin-notice-type-is-catalogued.test.ts`). On the deployment, **NOT BUILT**: a team session switching a notice, and the trigger service enabling a security notice rule under its deployed role.

## 13. Admin notices as workflows on the admin assistant (steps 1 to 4 built; the rest **NOT BUILT**)

Each platform notice becomes a workflow on the admin assistant's version (profile `admin-agent`, classification `admin`, the admin plane), started by its notice event and run in the admin notifications conversation at its fixed id (section 12). The workflows are listed and edited under the admin assistant in the console, as any assistant's are. Only the admin classification's workflows may pick up a notice event, and an admin workflow picks up nothing else.

```mermaid
flowchart LR
  R["code that raises a notice<br/>postAdminNotice"] -->|"ae.alert, detail-type = messageType<br/>put only by a raiser role, OnlyARaiserPuts"| B["the admin notice bus<br/>(Identity stack, fixed name)"]
  B --> RS["security notice rules<br/>(AdminServices, always enabled)"]
  B --> RO["operational notice rules<br/>(AdminServices, switched)"]
  RS -->|"input: the key and the event"| E["admin notice run<br/>(AdminServices, admin plane only)"]
  RO -->|"input: the key and the event"| E
  V["the admin assistant's active version<br/>workflows on admin-notice"] -.->|"read"| E
  S["shipped notice workflows<br/>(security ones fixed)"] -.->|"read"| E
  E -->|"send, as the admin assistant"| C["adm-notices-&lt;digest&gt;<br/>admin notifications"]
  C -->|"message stream, notify directive"| N["notification bridge: email to the admins"]
  M["member classifications' rules, relays, routers"] -.-x|"no rule on this bus; refused if reached"| B
```

### 13.1 Where admin workflows run

| Option | What it reuses | Verdict |
|---|---|---|
| **(c) An admin notice run: the shared interpreter with an admin-plane step set** | `runEventWorkflow` (`lib/event-workflow.ts`), which takes its steps' effects as injected `EventRunDeps`; the notice wording and post (`wordedNotice`, `lib/admin-notice-wording.ts`; `deliverAdminNotice`, `lib/admin-channel-post.ts`) as the `send` dependency; the stack-owned rules | **Chosen and built** (`admin-notice-run.ts`) |
| (a) An `Assistants-admin` stack, the per-classification router built for the admin plane | The whole assistant stack: router, processor, Lex bot and AppInstanceBot, guardrail, vend, relay, task service, deadlines | Rejected: synth refuses an admin-plane topology by design (`profiles.ts`, "the admin plane has no conversational runtime and no assistant stack"), it would mint a second admin-plane AppInstanceBot beside the admin assistant, and it deploys roughly 40 resources and a standing cost to run one send step |
| (b) A small engine of the run's own | Nothing beyond the send | Rejected: a second interpreter for the same workflow format forks the run engine (tenet D9), and every step kind added later is written twice |

**The admin notice run** (`admin-notice-run.ts`, `AdminNoticeRunFunction`) is one function in AdminServices. It holds the admin plane alone, so it is one classification's principal (tenet D12), and it reaches no member classification's data, conversation, router or task service. It runs the same interpreter every router runs, with only the dependencies a notice needs:

| Step kind or dependency | In the run | Why |
|---|---|---|
| `send` | The template is read from the admin assistant's family (`templates/admin/_assistants/admin-agent/`), else the shipped one, rendered and posted as the admin assistant with the `notify` directive, falling back to the notice's carried wording (`wordedNotice`), except for a visitor-raised type (13.4, **NOT BUILT**), which has no fallback. The template said is the raiser's (`words.name`) where both it and the step's template are among the type's templates, else the step's (`noticeTemplateFor`, `lib/admin-notice-workflows.ts`). Validate (`adminWorkflowErrors`, `event-workflow.ts`) admits only a step that is a `send` of exactly `{ to: 'room', template }` with its `onSuccess` and `onFailure` edges, or an end step, and exactly one send per admin workflow | Every notice is one send |
| The run's end (`disposition`) and conditions on the run's values | In the interpreter. A notice declares no condition source of its own: which of a type's templates a send says is `noticeTemplateFor`'s choice (13.4) | The membership audit is worded from one of two templates, said by one send |
| `mentionName`, `dispatchAgent` (required by `EventRunDeps`) | Refusing stubs: `mentionName` answers empty and `dispatchAgent` answers `absent`, and `adminWorkflowErrors` keeps any step that would call them out of an admin version | The interpreter requires them; a notice names no person and calls no model |
| `claimRun`, `claimStep` (required by `EventRunDeps`) | Answer true: the run takes its own claim before the interpreter starts (below) | One claim per event, with a lease |
| `agent` | **OPEN**: needs a model call as the admin assistant, which the admin plane has no processor for | Summarizing or triaging a notice |
| `task` (a task for the on-call admin) | **OPEN**: needs an admin-plane task service and run store, which the admin plane has none of | Acknowledgement of a security notice |
| `action`, `wait`, `open`, `handoff` | Refused by Validate | No notice needs them, and each reaches a member classification's engine |

**An independent review before build.** The admin plane has no router today, so the admin-plane principal this section designs, 13.11 included, passed an independent design review before build, and this section carries its fixes: raisers admitted by exact ARN or the raiser path rather than a stack-name pattern, the bus in Identity, a held unposted claim throwing, the hourly count keyed by event, refusals alarmed and the bus's management actions denied. Before step 1 deploys, these service behaviors are probed live on dev (**OPEN**): a bus policy deny of `events:PutEvents` on `events:detail-type`; of `events:PutTargets` on `events:TargetArn`; of `events:EnableRule`, `events:DisableRule`, `events:TagResource` and `events:UntagResource` on the bus's rules; of `events:PutPermission`, `events:CreateArchive` and `events:StartReplay` on the bus; and that `aws:PrincipalArn` carries a role's path.

**A notice workflow runs on its own event.** It declares `on: 'admin-notice'` and `notice: '<key>'`, a key of `ADMIN_NOTICE_TYPES`, and no `types`: its conversation is the one admin notifications conversation, not a type's room. `admin-notice` is a workflow event of its own (`ADMIN_NOTICE_EVENT`, `event-workflow.ts`), so `event-received`'s rule (one `types` entry, `eventWorkflowErrors` in `event-workflow.ts`) does not apply, and no member path reads it: no router selects a workflow on it and the trigger form never offers it. It is not among `EVENT_WORKFLOW_EVENTS`, so a member version's Validate already refuses a workflow declaring it. Validate's admin rule (`adminWorkflowErrors`, `event-workflow.ts`) applies to the admin plane's assistant alone: `isAdminPlaneAssistant` (`profile-lifecycle.ts`) passes `adminPlane` to `versionEventWorkflowsErrors` at the validate, the draft patch, the single-workflow and the import checks, which then use the admin rule in place of `eventWorkflowErrors` and skip the stages' wait check. On an admin-plane version it refuses any other `on`, a key outside the catalog, a security key (13.5), any key beyond `on`, `notice`, `initial` and `states`, a step that is neither a `send` nor an end, a `send` that names anything beyond `to: 'room'` and `template` (no `mention`, `fromRole`, `in`, `release` or `status`), an edge to no step, and any count of sends but one. The run applies the same rule again to the version's workflow it reads.

**At least once, then exactly once.** EventBridge delivers at least once, and the run must post at least once. The interpreter claims a send step before it calls `deps.send` (`runEventWorkflow`), and a redelivered run whose run claim is held returns at once, so a step claim kept after a failed post would lose the notice on a transient Amazon Chime SDK failure. The run therefore takes its one run claim before the interpreter starts, and answers the interpreter's `claimRun` and `claimStep` with true; when the post fails, the run releases its claim and throws. The run claim carries a lease (`leaseUntil`) longer than the function's timeout, and is marked `posted` by one conditional update after a send that succeeded. A run that holds a claim and never releases it (a timeout, a killed container) leaves a claim that is not `posted`; a retry takes it once its lease has lapsed, by the same conditional put (no row, or a row not `posted` whose `leaseUntil` is past), as an approval takes a registration whose `APPROVING_LEASE_SECONDS` hold has lapsed (`guest-upgrade.ts`). A `posted` claim is never taken again. EventBridge invokes the run asynchronously, so the thrown run is retried by the function's own asynchronous retries (two, on its event invoke configuration), and an invoke EventBridge cannot make at all is retried by the rule target's `retryAttempts: 2` (each notice rule's target in `alertRule`, `admin-services-stack.ts`). An event that exhausts either goes to the run's failure queue (below). A delivery after a post that succeeded finds the claim `posted` and posts nothing; only a `posted` claim ends a delivery as a success. A delivery that finds a claim held but not `posted` (an unlapsed lease) throws, so the event stays with the asynchronous retries and then the failure queue: the run holding that lease may already be dead, Lambda's first asynchronous retry comes about a minute later, and the lease runs longer than the function's timeout, so returning at once could end the last retry with nothing posted. The claim is a conditional put of `admin-run#<event id>` in the channel-context table, whose partition key is `channelArn`; the event's id is the one EventBridge keeps across retries. The table already expires a row on `ttl` (`timeToLiveAttribute: 'ttl'`, `conversations-stack.ts`), so a claim carries a `ttl` a day ahead and the table needs no change. A claim is a record of one event's run, keyed by the event and never by a classification (tenet D13).

**Two notices after an ambiguous post are accepted.** A post whose Amazon Chime SDK call fails after the message was written (a timeout on the answer) releases the claim like any failure, and the retry posts the notice a second time. This is accepted: a duplicate notice is visible and harmless, and a lost one is the failure the run exists to prevent (tenet D5).

**A lost notice is told (tenets D5, D6).** The run's asynchronous invoke configuration names an on-failure destination, a queue of AdminServices (`<prefix>-admin-notice-failed`, kept 4 days), and every notice rule's target names the same queue as its dead-letter queue, so an event lost to either path is kept there with its failure. An alarm on the queue's visible messages (any message, one evaluation period, `<stack>-admin-notice-failed`) is created in AdminServices in every deployment. A raise the bus refuses, or one with no bus to put on, is alertable too: `postAdminNotice` (`lib/admin-notice.ts`) answers false and writes one `admin_notice_unraised` line in the embedded metric format, carrying the `messageType`, the reason and its own metric (`NoticeUnraised` in `AgentEchelon/AdminNotices`, by `Instance`), which an alarm in AdminServices reads (`<stack>-admin-notice-unraised`). The metric travels in the raiser's own line rather than through a metric filter on each raiser's log group, because a stack can own a metric filter only on a log group it creates, and a log group it creates under Lambda's own name (`/aws/lambda/<name>`) collides with the one Lambda creates for the function. A notice the run refuses is told too: a failed tag check on the admin notifications conversation throws, so the event reaches the failure queue and its alarm, and an unknown key, another source or instance, a `detail-type` not its key's, a notice without its fields, an alarm across the split or an event with no usable id writes one `admin_notice_refused` line carrying its own metric (`NoticeRefused`, by `Instance`), alarmed beside the other two (`<stack>-admin-notice-refused`). Nothing polls: the queue and the metrics are the events, and the console's list of waiting registrations (13.11) is read on load as the backstop.

**Who the alarms email.** None of the three alarms posts in the admin notifications conversation, because the path it reports is the one that post would travel. Direct email exists only where the deployment sets the `alertRecipientArns` context: then, and only then, the Notification stack creates the archival alarm topic (`ArchivalAlarmTopic`) and its one notifier (`alarm-to-admin-channel.ts`, `ALERT_RECIPIENT_ARNS`), which sends through `grantEmailFanOut` (`notification-stack.ts`), as the transactional mail function, the briefing function and the notification bridge do. Where it exists, Notification publishes the topic's ARN to an SSM parameter and the AdminServices alarms name that topic as their alarm action, so the notifier emails the recipients the context names. A default deployment sets no `alertRecipientArns`: it gets no direct email, and the alarms still fire in CloudWatch, where their state is the record. The three alarms exist and carry no alarm action; their action on `ArchivalAlarmTopic` is **NOT BUILT**.

### 13.2 The trigger: one stack-owned rule per notice type, on a bus of its own

The rules stay the stack's, one per catalog entry, so their number is the catalog's: `ADMIN_NOTICE_TYPES` holds 14 entries, 7 of them security notices (`admin-notice-types.ts`), and AdminServices builds one rule for each (the catalog loop in `admin-services-stack.ts`), 15 once 13.11 adds its entry. This is the shape COMMUNICATION-PATHS lists for "a platform or AWS event the deployment always handles". Their target is the admin notice run, through an input transformer that carries the rule's `key`, fixed at deploy, and the event (`source`, `detail-type`, `id`, `time` and `detail`). No rule is attached through the trigger service: a security notice must be always on and not detachable, and an attached rule is detachable by definition. The operational rules keep their switch (`events:EnableRule`, `events:DisableRule` on those rules alone, and the state parameter read at deploy); the switch (`switchAdminNotice`, `event-triggers-api.ts`) passes the bus's `EventBusName` to both calls.

**The alarm split is checked twice.** The `boundary-refusal-alarm` and `alarm` rules split `cloudwatch_alarm` by the alarm's name (`BOUNDARY_REFUSAL_ALARM_SUFFIX`). The run reads the same split again from the event: a `boundary-refusal-alarm` key with any other name, or an `alarm` key with the boundary refusal alarm's name, runs nothing. So the editable `alarm` workflow never receives the security alarm, even from a rule written wrongly.

**The admin notice bus.** `ae.alert` travels on a bus of its own, `<instance>-admin-notices`, created in the Identity stack (`createAdminNoticeBus`), so it exists in every deployment and a raise never fails for want of it. Identity is where the bus can name every raiser: it deploys after Messaging and before every stack that holds a raiser (Conversations, Archive, each `Assistants-<c>`, AdminServices and the capability stacks each depend on Identity, directly or through Conversations, `bin/backend.ts` and `lib/config/capabilities.ts`), and it owns the one raiser whose generated-name role other stacks name, the credential exchange role. A synth test refuses a stack holding a raiser that does not depend on Identity. It is named from the instance's name (`adminNoticeBusNameOf`), which every raiser already carries, so no raiser holds a variable for it and no function's environment grows by one. `isOwnBusKey` (`event-openers.ts`) reserves `admin-notices` as it reserves `process`, and synth refuses an opener whose `eventBus` names `ae:admin-notices`. `postAdminNotice` (`lib/admin-notice.ts`) puts with its `EventBusName`, named from the raiser's own `ALERT_INSTANCE` (`adminNoticeBusNameOf`), so no raiser carries a variable for it. The put grant comes from one helper (`alertEmitterWiring`, `agent-classification-common.ts`), which grants `events:PutEvents` on the admin notice bus for `ae.alert` alone and sets `ALERT_INSTANCE`, from which the raiser names the bus; the account linker's grant is the helper's too.

**Who may put: a role's ARN, not a tag.** A tag gate is weak: several vended sessions set session tags without pinning `aws:TagKeys`, so a tag a raiser carries can be asserted by a session that is not one. A role's name and path are set by the stack that creates it and are part of its ARN, so no session can claim them. `Path` and `RoleName` are replacement properties, so a role that another stack names keeps its name and path, and three raisers are named from outside their own stack: the credential exchange role's ARN is exported (`credentialExchangeRoleArn`, `identity-stack.ts`) and read by Conversations and by each classification's vend roles (whose trust policy names it, `exchange-role.ts`); the router role is named by `Role.fromRoleName(routerRoleName)` (`connectors-stack.ts`), by an operator's `eventBusPublishers` context and by `scripts/deny-test-process-handoffs.mjs`; and the notification bridge role is named by the surface mirror queues (`connectors-stack.ts`, `bridge-only-queue.ts`). A stack-name pattern (`role/<stack name>-*`) is not used: CloudFormation shortens the stack name inside a generated physical name past 64 characters, so a pattern built from the full stack name matches nothing (measured, the comment above `AgentHandlerSelfInvoke` in `assistant-profile-stack.ts`), and a classification stack such as `AgentEchelonAssistants-confidential` already passes that length. `OnlyARaiserPuts` therefore admits exactly three kinds of ARN:

- **A fixed-name raiser, by its name**, known at synth from the name helper: every classification's router by the routers' one pattern, `arn:aws:iam::<account>:role/<routerRoleName("*")>`, so adding a classification changes only its own stack, and the notification bridge by its exact ARN, `arn:aws:iam::<account>:role/<notificationBridgeRoleName(prefix)>`. Only the platform's stacks create a role under that prefix, and a put still needs the grant `alertEmitterWiring` writes.
- **The credential exchange role, by its exact ARN**, a token of the Identity stack itself, so it needs no pattern and no cross-stack reference.
- **Every other raiser, by the raiser path**: each generated-name raiser role that nothing outside its stack names moves to the path `/<prefix>-alert-raiser/`, as does every raiser created later, admitted by `arn:aws:iam::<account>:role/<prefix>-alert-raiser/*`. Moving such a role replaces it, which is harmless because no other stack, context or script names it. The identity-policy layer is the grant itself, which only `alertEmitterWiring` writes, and it refuses at synth to grant a role that is neither on the path nor one of the exact ARNs above.

A path is as strong as the account's `iam:CreateRole`: any principal that may create a role at `/<prefix>-alert-raiser/` may create a raiser, as one that may create a role at `CONNECTOR_RECEIVER_ROLE_PATH` may create a receiver. That is accepted, since such a principal can already create a role with any grant; the deny-test proves only that a role off the path, and every vended role (`EXCHANGE_ROLE_PATH`, `assistantRolePath`), is refused.

The table is the inventory at the time of writing; the synth test below is its source of truth, since it lists every role granted `events:PutEvents` for `ae.alert` and diffs it against what `OnlyARaiserPuts` admits.

| Grant today (symbol) | Role | How `OnlyARaiserPuts` admits it |
|---|---|---|
| `adminAlarmAction` (`admin-alarm-action.ts`), once per alarm topic id per stack, behind every `alarmToAdmins`, PersonApi's included (`person-pages-api.ts`) | The alarm notifier function's own role | Moves to the raiser path |
| `admin-assistant-administration.ts` | `ManageProfilesRole` (generated name) | Moves to the raiser path |
| `guest-issuer.ts`, `invitation-link-issuer.ts` | The credential exchange role (`CredentialExchangeRole`, `identity-stack.ts`, generated name), one role granted twice | Its exact ARN, an Identity token; unchanged |
| `constructs/membership-audit.ts` | The audit function's own role | Moves to the raiser path |
| `archive-stack-aurora.ts`, twice | The clean copy function's and its alarm notifier's own roles | Move to the raiser path |
| `assistant-profile-stack.ts`, the processor's alerts | `ProcessorRole` (generated name), per classification | Moves to the raiser path |
| `assistant-profile-stack.ts`, the alarm and deadline alarm functions | Their own roles, per classification | Move to the raiser path |
| `assistant-profile-stack.ts`, the router | The router role, fixed name `routerRoleName(classification)` | Its exact ARN, unchanged |
| `connectors-stack.ts`, the grant revoker | `ConnectorGrantRevokerRole` (generated name) | Moves to the raiser path |
| `connectors-stack.ts`, the person vend (`surface-member-unidentified`, a security notice) | `PersonVendRole` (generated name), per classification | Moves to the raiser path |
| `meetings-stack.ts` | The meetings alarm notifier's own role | Moves to the raiser path |
| `notification-stack.ts`, the bridge | The notification bridge role, fixed name `notificationBridgeRoleName` | Its exact ARN, unchanged |
| `notification-stack.ts`, the telephony call limit | The call-limit function's own role, per connector | Moves to the raiser path |
| Inline `TellTheAdmins` (`lib/constructs/idp-account-linker.ts`), outside the helper | The identity provider account linker's role | Moves to the raiser path; the grant moves into the helper, and its boundary's `BoundaryOnlyTheAdminNotice` stays |
| None today (13.11) | The registration writer's function role (`GuestUpgradeFunction`, `conversations-stack.ts`, generated name) | Moves to the raiser path; `OnlyTheWriterRaisesARegistration` names its exact ARN |

A test (`only-a-raiser-puts-an-admin-notice`) synthesizes every stack and refuses any statement granting `events:PutEvents` for `ae.alert` outside `alertEmitterWiring`, a grant to a role `OnlyARaiserPuts` does not admit, a role on the raiser path whose trust policy names anything but a service principal, and a stack holding a raiser that does not depend on Identity.

**Who may subscribe: any CloudFormation deploy in this account.** The rule-write statement names the CloudFormation execution role, read from `DefaultStackSynthesizer.cloudFormationExecutionRoleArn` at synth, and synth refuses a deployment with any other synthesizer, so the ARN is never guessed from a bootstrap qualifier. That role is what any CloudFormation deploy in this account runs as, so the gate is the account's deploy permission, not this stack alone.

| Statement | Owned by | Effect | What it closes |
|---|---|---|---|
| `NoOtherSource` | Identity | Deny `events:PutEvents` to every principal for any source but `ae.alert` | The bus carries notices and nothing else |
| `OnlyARaiserPuts` | Identity | Deny `events:PutEvents` where `aws:PrincipalArn` is `ArnNotLike` every entry of one list: the fixed-name raisers' exact ARNs, the credential exchange role's exact ARN and `arn:aws:iam::<account>:role/<prefix>-alert-raiser/*` | Who may put `ae.alert`, **OPEN** in section 12 |
| `OnlyADeploySubscribes` | Identity | Deny `events:PutRule`, `events:PutTargets`, `events:DeleteRule`, `events:RemoveTargets`, `events:TagResource` and `events:UntagResource` on the bus's rules to every principal but the CloudFormation execution role; deny `events:EnableRule` and `events:DisableRule` to every principal but that role and the trigger service's role (`eventTriggersRoleName`), which IAM grants them on the operational rules alone | Who may subscribe to `ae.alert`, **OPEN** in section 12 |
| Bus management, held by IAM | Identity, by its absence from every grant | `events:PutPermission`, `events:RemovePermission`, `events:DeleteEventBus`, `events:UpdateEventBus`, `events:CreateArchive` and `events:StartReplay` are not in the bus policy, because EventBridge refuses a bus policy that names them (live probe on dev, 2026-12-04). No platform role is granted them or a wildcard covering them (`ADMIN_NOTICE_BUS_MANAGEMENT`, refused at synth by `only-a-raiser-puts-an-admin-notice`), so only an account administrator or a CloudFormation deploy can take them | An archive or a replay is a second reader and a re-sender of every notice, and removing the policy undoes every other statement |
| `OnlyTheRunIsATarget` | AdminServices, as a `CfnEventBusPolicy` statement, as `processBusSenderPolicy` is the classification stack's | Deny `events:PutTargets` on the bus's rules where `events:TargetArn` is not the admin notice run's ARN | A notice is never forwarded to another bus, a relay or a router |
| `OnlyTheWriterRaisesARegistration` (13.11) | Conversations, as a `CfnEventBusPolicy` statement, as `connectorFactPublishersOnly` is the Connectors stack's | Deny `events:PutEvents` where `events:detail-type` is `registration-awaiting-approval` and `aws:PrincipalArn` is `ArnNotEquals` the `GuestUpgradeFunction` role's ARN, read in its own stack; where the deployment has no writer, the statement denies the type to every principal | A raiser other than the writer cannot raise a registration notice, whose fields a visitor typed |

The move closes both open items of section 12: who may put `ae.alert` and who may subscribe to it. COMMUNICATION-PATHS' known exception for them is removed when this lands.

### 13.3 Only the admin classification picks up a notice event

Two layers each way, and each proven by a refusal.

| Direction | Layer 1 (IAM and resource policy) | Layer 2 (handler) | Today |
|---|---|---|---|
| A member classification picks up `ae.alert` | `ae.alert` is never on the default bus, where the trigger service's rules and the member relays live; on the admin notice bus only a CloudFormation deploy writes a rule, and only the admin notice run may be a target. The trigger service's rule grants name the default and process buses (`WriteOnlyTriggerRules`, `TargetOnlyARelay`) and each own bus the deployment stands up (`WriteOwnBusWatchRulesOfItsSources<key>`, `TargetOnlyARelayOnOwnBuses`, `RemoveOwnBusWatchRules`, `admin-services-stack.ts:1413-1431`, one per key of `ownBuses`); `admin-notices` is never among those keys, because `isOwnBusKey` refuses it at synth (13.2), so no grant of the trigger service names the admin notice bus, and the bus's `OnlyADeploySubscribes` refuses its rule writes there besides | The trigger service refuses `ae.alert` as a platform event (`event-triggers-api.ts`, the `ADMIN_NOTICE_SOURCE` check in the platform event branch), kept, and the form leaves it out of its list (`EventTriggerPanel.tsx`, the `ADMIN_NOTICE_SOURCE` filter), kept. Built: the trigger service checks the final pattern every branch produces (`patternOfChoice`: a copied rule, a schema, a platform event, an alarm) and refuses any `source` that could match `ae.alert`, whether an exact value, a prefix or an anything-but; and every member router refuses an `ae.alert` source in `handleRuleEvent` and `handleWatchEvent` directly after the `malformed` check, before any tag or binding read (`isAdminNoticeSource`, `patternCouldMatchAdminNotice`) | Built, proven by `an-admin-notice-is-never-a-member-trigger.test.ts` |
| An admin workflow picks up a member event | The run's rules exist only on the admin notice bus and match `source: ae.alert` and this instance; the run's role holds no `lambda:InvokeFunction` on any relay, router, creator or task service, no `chime:SendChannelMessage` but on the admin notifications conversation's exact ARN, and no read of a member classification's templates or versions. There is no admin relay (`<prefix>Assistants-admin-EventTriggerRelay` cannot exist while synth refuses an admin topology), so the trigger service's `TargetOnlyARelay` can never reach an admin workflow | The run refuses an unknown key, an event whose source is not `ae.alert`, whose instance is not this one, whose `detail-type` is not the catalogued type of the input's `key`, a notice without its fields, an event with no usable id, or an alarm name on the other side of the split; Validate refuses `admin-notice` on a member version; the trigger service refuses attaching any trigger to an admin-plane assistant's workflow | The run's refusals and the role's reach built (`an-admin-workflow-runs-only-its-notice.test.ts`); member Validate refuses `admin-notice`, since it is not among `EVENT_WORKFLOW_EVENTS`; the trigger service refuses a trigger at an admin-plane classification or for an admin-plane assistant (`an-admin-notice-is-never-a-member-trigger.test.ts`) |

### 13.4 The target: the admin notifications conversation

The run's conversation is fixed by the stack, not chosen by the event: the conversation at `adminNoticesChannelId` (`channel-creation.ts`), whose ARN the run is given at deploy (`ADMIN_ALERT_CHANNEL_ARN`, the ARN `AdminNotificationChannelArn` publishes). Before it takes its claim the run reads the conversation's tags once per container, and throws, so the event is kept in the failure queue, unless the `classification` tag is `admin` and the admin notifications kind tag (`ADMIN_CHANNEL_TAG_KEY`, `aeChannelKind`) holds exactly `ADMIN_CHANNEL_TAG_VALUE`, `admin-notifications` (`lib/admin-channel-kind.ts:11-12`); a tag present with any other value runs nothing, and Metadata decides nothing. The conversation has no conversation type, and a notice workflow names none.

**What the workflow receives.** The notice's typed fields for its template (`words.values`), `messageType`, and the carried `subject` and `content`, as message values. A notice is put only by a raiser role (`OnlyARaiserPuts`), so who wrote it is the platform's, but not every notice derives from the platform alone: most carry values a platform component derived (an alarm's name, a profile, a connector id), while a registration notice exists because a visitor registered (13.11). A catalog entry therefore declares whether its type is visitor-raised, and for such a type the bus pins the one raiser that may put it (`OnlyTheWriterRaisesARegistration`), the run checks each typed field's shape again before it renders and runs nothing on a field that fails, and the run takes no text from the event: the carried `subject` and `content` are not message values, the `send` never falls back to them, and the run's log lines name the `messageType` and the event id and no subject. Every other type's fields are passed as the raiser wrote them, unlike an outside event's `detail` (section 7). A send says the template the raiser named (`words.name`) where both it and the step's template are among the type's templates, else the step's (`noticeTemplateFor`, `lib/admin-notice-workflows.ts`); a name outside the type's list is never said, whoever wrote it. The shipped membership audit workflow says either finding with its one send this way, so `admin-notice` workflows declare no condition source of their own.

### 13.5 The shipped workflows

One shipped workflow per notice type (`SHIPPED_ADMIN_NOTICE_WORKFLOWS`, `lib/admin-notice-workflows.ts`, `notice-<key>`), each one send of the type's first template. They run by default, as the shipped welcome runs where a version declares none (`platformWorkflowsRunByDefault`, `assistantSections.ts`), so nothing is seeded into the admin assistant's version, the seed's `seeded` label rule (`seed-profile-definitions.ts`) is untouched, an administrator's version is never overwritten, and a notice type a later release adds reaches every deployment.

- **Security notices are fixed.** For every catalog entry marked `security` (6 today: the membership audit, the golden-gate activation, the boundary refusal alarm, a surface original that remains, an identity provider link conflict and an unclear identity provider answer, `admin-notice-types.ts:33-47`), the run always runs the shipped workflow and never reads the version, and Validate refuses a version's workflow that names their key (`adminWorkflowErrors`). Their words are the admin's through the admin assistant's templates, as today. A workflow no version may replace is new: each shipped notice workflow's `fixed` is derived from its catalog entry's `security`, never listed by name, so a security type a later release adds is fixed without a second edit, and the console shows a fixed workflow with the platform badge and no Copy (**NOT BUILT**).
- **Operational notices are the version's to replace.** For an operational key the run reads the admin assistant's active version (`resolveActiveProfile(ADMIN_NOTICE_ASSISTANT)`, the run's `versionWorkflow` dependency) and runs the first of its `eventWorkflows`, by name, that declares `on: 'admin-notice'` and that key and passes `adminWorkflowErrors`, in place of the shipped one. A draft copying in the shipped workflow to start from, as any shipped workflow is copied, is **NOT BUILT**.
- **An unreadable version** runs the shipped workflow and logs it (`admin_notice_version_unreadable`): a notice that never posts is the failure the run exists to prevent (tenet D5).

### 13.6 The console

The admin assistant's versions are listed, drafted, validated and activated on the routes every assistant's are (`/admin/profiles`, `/admin/profiles/version`, `/admin/profiles/draft`, `/admin/profiles/validate`, served by `manage-profiles.ts`), since `allProfileNames` (`profile-lifecycle.ts`) already includes `admin-agent`. Under the admin assistant, the workflows list shows one group, "Admin notices", with each notice's workflow. Its trigger section (`EventTriggerPanel.tsx`) shows one line per workflow: the notice's name, "Runs in: the admin notifications conversation", and **Always on** for a security notice, or an **On**/**Off** switch for an operational one, which calls the existing switch route (`/admin/admin-notices`) under `manage-event-triggers`. There is no Add, Edit or Remove on these lines, because the rule is the stack's. The Alerts tab no longer has an Admin notices panel; the event policy stays there.

### 13.7 What stays

The notification bridge emails the admins from the message stream through the `notify` directive. The archival pipeline alarm's direct email (`alarm-to-admin-channel.ts`) stays, because it fires when that stream has stopped. Cost sleep mode's notices stay on Amazon SNS.

### 13.8 New principals and grants

| Principal | Grant | Second layer |
|---|---|---|
| Admin notice run role | The admin assistant's templates and pointers (`ReadTheAdminAgentsNoticeTemplates`, `ReadTheAdminAgentsNoticePointers`), `chime:SendChannelMessage` on the conversation's exact ARN and on the admin assistant's AppInstanceBot | The run's checks in 13.3 |
| Same | `ssm:GetParameter` on the admin assistant's definition parameter alone (`definitionParamName(<root>, 'admin-agent')`) and `s3:GetObject` on its body prefix (`ReadsTheAdminAssistantsVersion` on `<root>/assistant/admin-agent/definition`, `ReadsTheAdminAssistantsBodies` on `profiles/admin-agent/*`, with `PROFILE_BODY_BUCKET`) | Validate's admin step set, applied again by the run |
| Same | `chime:ListTagsForResource` on the conversation's exact ARN | The tag check in 13.4 |
| Same | `dynamodb:PutItem`, `dynamodb:UpdateItem` and `dynamodb:DeleteItem` on the channel-context table with `dynamodb:LeadingKeys` `admin-run#*` (the run claim, its `posted` mark and its release; the registration notices' hourly count, 13.11) | The claim's and the count's conditions |
| Same | `sqs:SendMessage` on the failure queue (`<prefix>-admin-notice-failed`) alone, for its on-failure destination | The queue policy admits only the run's role and the notice rules |
| Same | Nothing else: no read of the token store (`registration#*` or any kind), no `lambda:InvokeFunction`, no `execute-api:Invoke`, no `events:PutEvents` | Synth: the role's statements (`an-admin-workflow-runs-only-its-notice`); the run is given no table name, function name or API URL to call |
| Each notice rule (`events.amazonaws.com`) | `lambda:InvokeFunction` on the run, the run's resource policy conditioned on `aws:SourceArn` the rule's own ARN | The run's source, instance, `detail-type` and key checks (13.3) |
| Same | `sqs:SendMessage` on the failure queue as its dead-letter queue, the queue policy conditioned on `aws:SourceArn` the notice rules' ARNs | The queue is read by no function; the alarm reads its depth |
| The failure queue, `NoticeUnraised` and `NoticeRefused` alarms (AdminServices, every deployment) | Where the deployment sets `alertRecipientArns`, their action is the Notification stack's `ArchivalAlarmTopic`, read from SSM, whose one notifier holds the only SES send grant (13.1); with no `alertRecipientArns`, no action. The alarms carry no action yet: the `ArchivalAlarmTopic` action is **NOT BUILT** | The notifier sends to the recipients the context names, never to an address an event carries |
| Admin notice bus | The statements in 13.2: four owned by Identity (bus management is IAM's, not the policy's), `OnlyTheRunIsATarget` by AdminServices and `OnlyTheWriterRaisesARegistration` by Conversations | The trigger service's own refusals; the run's field checks (13.4) |
| Every raiser role | `events:PutEvents` on the admin notice bus alone, conditioned on `ae.alert` (`RaiseAdminNotice`, `alertEmitterWiring`); a raiser with no fixed name takes the path `/<prefix>-alert-raiser/` (`alertRaiserRole`, 13.2) | The bus's `OnlyARaiserPuts` |
| Every raiser function | Nothing more: a raise the bus refuses, or one with no bus, writes one `admin_notice_unraised` line in the embedded metric format, whose metric (`NoticeUnraised`, by `Instance`) CloudWatch reads from the raiser's own log line (13.1) | None needed: it grants nothing |
| Registration writer role (the `GuestUpgradeFunction` role, kept as it is, 13.11) | `events:PutEvents` on the admin notice bus for `ae.alert`, as every raiser | The bus's `OnlyTheWriterRaisesARegistration` names its exact ARN as the one raiser of `registration-awaiting-approval`; the run's field checks |
| Trigger service role | `events:EnableRule`, `events:DisableRule` move to the operational rules' ARNs on the admin notice bus | The handler's refusal of a security key |
| Admin notice run's environment | The console's origin (`adminOrigin`, `app-origins.ts:34`) for the registration link (13.11), set only where the `adminAppUrl` context is set, since `adminOrigin` otherwise answers the chat origin; `TRUSTED_ISSUERS` (`trustedIssuersJsonValue`, the value AdminServices already sets on a function at `admin-services-stack.ts:817`), to check that `issuer` is a declared guest issuer (`isGuestIssuer`); the conversation type registry (`CONVERSATION_TYPES`, `lib/config/conversation-types.ts`, compiled into the bundle as the writer's is, `guest-upgrade.ts:74`), to check `into` | A link carries a registration id alone; the console's IAM authorization decides what it opens |

### 13.9 Build steps

| Step | What | Estimate |
|---|---|---|
| 1 | **Built** (`only-a-raiser-puts-an-admin-notice.test.ts`; dev deploy and deny tests owed). The admin notice bus and its Identity statements, `OnlyARaiserPuts` built from the fixed-name raisers' ARNs, the credential exchange role's ARN and the raiser path, and `OnlyADeployManagesTheBus`; every generated-name raiser role that no other stack names on the raiser path (`alertRaiserRole`); `alertEmitterWiring` granting the put on the bus, which the raiser names from `ALERT_INSTANCE`; `admin-notices` reserved in `isOwnBusKey`; the account linker's grant in the helper; `postAdminNotice` on the bus; the rules on it with the input transformer; the switch's `EventBusName`. No role another stack names is renamed or moved | 1.5 days |
| 2 | **Built** (`an-admin-workflow-runs-only-its-notice.test.ts`; dev deploy and deny tests owed). `admin-notice-run.ts` over `runEventWorkflow`: the send, the run claim with its lease, its `posted` mark and its release, the refusing stubs, the alarm split; `OnlyTheRunIsATarget`; the failure queue and the three alarms, with `NoticeUnraised` and `NoticeRefused` as embedded metrics; the poster removed. The alarms' action on `ArchivalAlarmTopic` where `alertRecipientArns` is set is **NOT BUILT** | 1.5 days |
| 3 | **Built** (`an-admin-workflow-runs-only-its-notice.test.ts`). `admin-notice` as a workflow event (`ADMIN_NOTICE_EVENT`) and `notice`, `SHIPPED_ADMIN_NOTICE_WORKFLOWS` with `fixed`, `noticeTemplateFor`, which chooses among a type's templates with no condition source of its own, the run reading the admin assistant's active version for an operational notice's own workflow, and `adminWorkflowErrors` with the restricted `send` and one send per workflow, passed by `isAdminPlaneAssistant` at every version check | 1 day |
| 4 | **Built.** The member routers' `ae.alert` refusal after `malformed`; the trigger service's check of the final pattern; its refusal on an admin-plane workflow | 0.5 day |
| 5 | **NOT BUILT.** The console: the admin assistant's notice workflows, their trigger lines, `fixed` hiding Copy; the Alerts tab panel removed | 1 day |
| 6 | **NOT BUILT.** Tests (13.10), docs (COMMUNICATION-PATHS, section 12), one deploy and a dev run | 1 day |

### 13.10 Tests

| Case | Refused by | Test |
|---|---|---|
| A role `OnlyARaiserPuts` does not admit (not a fixed-name raiser, not of a raiser stack's generated names, not under the raiser path) puts `ae.alert`; any principal puts another source on the bus | The bus policy | `only-a-raiser-puts-an-admin-notice` (synth) and its dev run |
| A grant of `ae.alert` outside `alertEmitterWiring`, or to a role the statement does not admit; a role matching a generated-name pattern that anything but a service principal may assume | Synth | same |
| An opener names `ae:admin-notices` as its own bus | `isOwnBusKey` at synth | same |
| Any principal but the CloudFormation execution role writes, tags or untags a rule on the bus; a target other than the run; a synthesizer other than the default | The bus policy; synth | `only-a-deploy-subscribes-to-admin-notices` (synth) and its dev run |
| The trigger service switches an operational notice on the bus, and cannot switch a security one | IAM and the handler | `an-admin-notice-is-switched-not-rewritten` (extended) and its dev run |
| The trigger service attaches a pattern that could match `ae.alert` from any branch: an exact source, a prefix, an anything-but | The final pattern check | `an-admin-notice-is-never-a-member-trigger` |
| A member router receives a payload whose source is `ae.alert` | `handleRuleEvent`, `handleWatchEvent`, before any read | same |
| A trigger attached to an admin-plane assistant's workflow | The attach API; no admin relay exists | same |
| The run receives an unknown key, another source, another instance, a `detail-type` not its key's, a notice without its fields, an event with no usable id, or an alarm on the other side of the split | The run | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |
| The run's role names a relay, router, creator, task service, member conversation, member template or version | Synth: the role's statements | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |
| A failed post is posted on retry | The run releases its claim and throws | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |
| A redelivered notice after a post that succeeded; a delivery while another run's lease holds | The run claim (`posted`, or an unlapsed lease) | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |
| A run that timed out holding its claim is posted by a retry after the lease lapses | The claim's lease (`claimAdminRun`'s conditional put) | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |
| A notice whose retries are exhausted, or whose invoke fails, is kept and alarmed; a raise the bus refuses, and a notice the run refuses, are alarmed | Synth: the run's on-failure destination and every rule target's dead-letter queue name the failure queue, and the three alarms exist in every deployment; the raiser's and the run's lines carry their embedded metrics (`NoticeUnraised`, `NoticeRefused`). The alarms' action on `ArchivalAlarmTopic` where `alertRecipientArns` is set is **NOT BUILT** | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` and `emf-schema.test.ts`, except the alarm action |
| A role other than the trigger service's or a deploy's writes a notice rule; the queue admits a sender other than the run and the rules | The bus policy; the queue policy | `only-a-deploy-subscribes-to-admin-notices` (extended) |
| `admin-notice` on a member version; `types` on a notice workflow; a security key on a version; an unbuilt step kind; a `send` naming anything beyond `to: 'room'` and `template`; a second `send`; an edge to no step | `adminWorkflowErrors` | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |
| A conversation at the fixed ARN without the admin tags, or with `aeChannelKind` set to any value but `admin-notifications` | The run's tag check | `the-admin-notifications-conversation-has-a-fixed-id` (extended) |
| The shipped workflow runs when the version names none, or is unreadable; a security notice never reads the version; an operational notice's own workflow runs in its place | The run | Proven in `an-admin-workflow-runs-only-its-notice.test.ts` |

### 13.11 The first admin workflow: a registration awaits approval (**BUILT, not deployed**)

A guest issuer that declares `guest.registration.approval: 'admin'` holds each registration until an administrator approves it. Today the registration writer (`register`, `guest-upgrade.ts`, path B, in Conversations) puts the record with `status: 'awaiting-approval'` and the address its sign-in link goes to, and raises nothing: no catalogued notice type covers a registration (`ADMIN_NOTICE_TYPES`, `admin-notice-types.ts:33-47`), so an administrator learns of one only by opening the console's Registrations view (`GuestRegistrations.tsx`, shown to a session holding `approve-registrations`). That view renders inside `GuestFunnelPanel` (`GuestFunnelPanel.tsx:129`), which the Users tab renders when `GUEST_EXPERIENCE_SHOWN` is true (`UsersTab.tsx:353`), as it is (`frontend/packages/admin/src/config/guestExperience.ts`, step 7). Approval is the console's IAM-authorized route `POST /users/guest/registrations/{registrationId}/approve` (`admin-registrations.ts`, capability `approve-registrations`), which invokes the writer's `admin-approve-registration` operation (`adminOperation`) with the approving person's id. The widget's Approve control is a seam that answers `unavailable` (`approveRegistration`, `frontend/packages/widget/src/session/approval.ts`).

**Owner decision (2026-11-29): a notice and a console link.** The admin assistant's workflow posts the registration notice in the admin notifications conversation, editable and switchable like every operational notice workflow (13.5, 13.6), with a link to that registration in the console's Registrations view, where the existing approve route acts. There is no approval card. A card was declined because it adds no enforcement layer: the authority to approve is IAM on `approve-registrations` plus `requireAdmin` whether the administrator presses a card or the view's Approve, so a card would only fork the proposal machinery for the same two layers.

It rests on tenets D1 (the approval runs as the approving administrator, recorded under their id), P4 and D3 (two layers on every crossing, each proven by a refusal), D8 and D9 (the notice path, the Registrations view and the approve route are reused, not forked), D7 and D15 (each copy of the notice says how long it is kept and whose job it is to delete), D6 (the notice is the event of entering the wait, and the console reads the waiting registrations on load, never on a timer), D5 (a notice that cannot be raised never fails the registration, and is alarmed) and D11 (no value a visitor typed reaches the notice, so nothing in it is a visitor's words). It depends on the rest of section 13 (the admin notice run, the admin notice bus and the `admin-notice` workflow event, built and proven by unit and synth tests, their dev run owed), and on the Registrations view being shown (step 7 below): until it is, the notice's link has no target.

```mermaid
flowchart LR
  G["guest registers<br/>POST /guest/register"] --> W["guest-upgrade.ts register<br/>status awaiting-approval"]
  W -->|"ae.alert, registration-awaiting-approval<br/>on entering the wait, put by the writer's role alone"| B["the admin notice bus"]
  B --> R["registration-awaiting-approval rule<br/>(AdminServices, switched)"]
  R --> E["admin notice run<br/>checks each field again,<br/>at most 20 an hour"]
  E -->|"send, as the admin assistant,<br/>with the console link"| C["adm-notices-&lt;digest&gt;"]
  C -->|"link: Users tab, the registration"| K["console: Registrations view<br/>shown under approve-registrations"]
  K -->|"IAM: approve-registrations<br/>body: the revision the admin saw"| A["admin-registrations.ts"]
  A -->|"admin-approve-registration<br/>actor: the approving person"| W
  W -->|"claim email"| P["the registered address"]
  E -.-x|"no invoke, no execute-api, no token store read"| A
```

**(a) The notice.** The writer raises a new notice type, `registration-awaiting-approval` (its catalog `key` and its `ae.alert` `detail-type` alike), operational, worded from a shipped template of the same name, and declared visitor-raised (13.4).

- **One notice per entry into the wait.** The writer raises only when its write moves a registration into the wait: the record it read before the write (`existing`, `guest-upgrade.ts`) is absent or not waiting by the same predicate the console's list uses (`isWaiting`, `guest-upgrade.ts`: unexpired, and `awaiting-approval` or `approving` with a lapsed hold). So a registration written over an expired one, which the list had dropped, raises a notice as it re-enters the list. A visitor who registers again while the registration waits rewrites it and raises nothing: the rewrite gives it a fresh `revision` (`guest-upgrade.ts`), and the console shows the current one, which is the one an approval names. The writer's `CLAIM_EMAIL_UNSENT` revert of an approval whose email failed (`adminOperation`, `approving` back to `awaiting-approval`) raises nothing either, since the registration never left the console's list. A visit's entries are bounded by its registrations, at most `MAX_CLAIM_EMAILS_PER_VISIT` (5, `guest-upgrade.ts`), since the writer refuses a further one before it writes.
- **At most 20 an hour across the deployment.** Each visit is bounded, but visits are not, so the run counts the registration notices of each clock hour in one row of the channel-context table (`admin-run#count#registration-awaiting-approval#<hour>`, with a `ttl` a day ahead). It counts events, not attempts: after taking the run claim, it adds the event's id to the row's set of counted ids by one conditional `UpdateItem` (`ADD` to the set and to the count, on the condition the id is not in the set yet), so a retry or a redelivery of the same event reads its place without moving the count. The first 20 events in an hour (`REGISTRATION_NOTICES_PER_HOUR`) post as the workflow says. The first event past 20 posts one shipped notice instead, `registration-notices-coalesced`, through a conditional `coalescedPosted` flag on the same row, so exactly one is posted however the retries fall; it says more registrations are waiting and links to the Registrations view with no registration id, as an unreadable version runs the shipped workflow (13.5). Every other event past 20 in that hour posts nothing and logs `registration_notice_coalesced` with the event id. Nothing is lost: each coalesced registration is in the view's list, and the count the console reads on load includes it.
- **Best effort.** The registration answers `awaiting-approval` whether or not the notice is put, a raise the bus refuses is alarmed (`admin_notice_unraised`, 13.1), and the console's Registrations view is the backstop a lost notice falls back to.

The writer builds the notice in one function (`registrationNoticeOf`) from values the platform holds, and the run checks each field's shape again before it renders:

| Field | Carried | Checked by the builder and again by the run |
|---|---|---|
| `registrationId` | Yes | A UUID, the record's own; the link names it |
| `issuer` | Yes | A guest issuer the registry declares; the run is given the declared guest issuer at synth (`GUEST_ISSUER_IDS`), so it holds no registry read |
| `into` | Yes | A conversation type key the deployment declares, the one the claim opens (`REGISTRATION_INTO`, fixed at synth) |
| `expiresAt` | Yes | Epoch seconds after the event's `time` and within `REGISTRATION_DAYS` of it (`lib/upgrade.ts`) |
| The console link | Built by the run, not carried | The console's origin (`adminOrigin`, `app-origins.ts:34`, given to the run only where `adminAppUrl` is set) with the Users tab and the `registrationId`; with no `adminAppUrl` the notice names the view and carries no link |
| `fields` (the name, the note, the company, the role) | **Never** | What a visitor typed; the console shows it in the Registrations view under `approve-registrations` |
| `deliverTo` (the address) | **Never** | The Registrations view shows it under `approve-registrations`; a notice is emailed to every administrator |
| The visitor's `personArn`, the visit's `channelArn`, `sends` | **Never** | Identifiers the approval does not need; the writer reads them from the record |

A field that fails the run's check runs nothing and is logged by name and event id, never by value, since the notice could not lead to a registration. The event carries a `subject` and `content` as every notice does, and for this type the run never reads them (13.4).

**(b) Where each copy lives, and who deletes it (tenets D7, D15).** The notice holds no personal data: no name, address or typed text. It is not anonymous, since its `registrationId` joins to the registration record, whose `personArn` names the visitor, but the join runs through that record, which only the writer and the `approve-registrations` routes read and which lapses at its `expiresAt` (`REGISTRATION_DAYS`, `lib/upgrade.ts`). So the notice needs no erasure path of its own: the registration record's own retention covers the visitor's data, and once it lapses the notice's id names nothing.

| Copy | Kept for | Deleted by |
|---|---|---|
| The event on the bus | Not kept: the bus declares no archive and no replay | Nothing to delete |
| An event in the failure queue (13.1) | The queue's retention period, 4 days | The queue's expiry |
| The message in the admin notifications conversation | The app instance retention limit (`set-app-instance-retention.ts`) | The Amazon Chime SDK at the limit |
| The message in the conversation archive | Kept, deliberately: the archive is the system of record for the admin notifications conversation, as for every admin notice | The operator, as the archive's owner; no person's erasure reaches it |
| The admin email the notification bridge sends | Each recipient's mailbox, outside the platform | The recipient |
| The raiser's log line (`postAdminNotice` logs the `messageType` and subject, `lib/admin-notice.ts`) | The writer's log group retention | The log group's expiry; the writer's subject is fixed wording with no field in it, so the line holds no personal data |
| The run's log lines | The run's log group retention | The log group's expiry; they name the `messageType` and the event id, never a subject (13.4) |

**(c) The workflow.** The shipped workflow `notice-registration-awaiting-approval` (13.5) is one `send` step of the shipped template. It is operational, so it is listed under the admin assistant, switched on or off in its trigger line, and replaceable by a version's workflow, as 13.5 and 13.6 describe for every operational notice. A version that drops the link, or a switch set to Off, leaves approval where it is today: the Registrations view.

**(d) The console.** The Registrations view is shown first (step 7): `GuestRegistrations` renders on the Users tab for a session holding `approve-registrations` wherever a guest issuer declares `approval: 'admin'`. It is hidden today by `GUEST_EXPERIENCE_SHOWN = false`, which also hides the guest funnel and the visitor toggle; step 7 sets that gate to `true` (owner, 2026-11-30: the whole guest panel is shown), a code change and a frontend deploy. The panel needs nothing more from the Users tab: with no test double passed, it reads the deployed switch (`GET /users/guest`, whose `registrationApproval` is `admin` where the issuer declares it) and `GuestRegistrations` reads the deployed list, so the view renders exactly where registrations wait for an administrator. The link opens the Users tab at the Registrations view with the registration marked (a `registration` search parameter beside `admin`, read as `tabFromUrl` reads `admin`, `AdminDashboard.tsx`). The view renders only for a session holding `approve-registrations` (`can('approve-registrations')`, `GuestRegistrations.tsx`), and the list it reads is the IAM-authorized `admin-list-registrations` route, so a link followed by any other session opens nothing. The console reads the waiting registrations once on load, and the count it shows on the Users tab is the length of that same answer (one source per question, tenet D7); it reads again after an approval and never on a timer (tenet D6). The link's label, the count and the marked row's words go through the console's i18n (`useTranslation`), and the notice's words are the template's, so a deployment adds a template per language as any message template declares its `language`. Built: the view shown, the `registration` parameter (`registrationLink.ts`), the marked row and the count (`GuestRegistrations.tsx`). **NOT BUILT**: choosing an admin notice template by language (the admin family is read by name alone today, `adminNoticeTemplate`).

**(e) Approval stays the console's route.** Approving is the Registrations view's Approve on `POST /users/guest/registrations/{registrationId}/approve`, unchanged in its two layers: API Gateway's IAM authorization on `approve-registrations` (`admin-capabilities.ts`), then `requireAdmin` and the handler's refusal of a session that is not a person's (`admin-registrations.ts`). The writer's contract for the approval is built in `adminOperation` (`guest-upgrade.ts`, commit 5a5c2d609): a waiting registration carries a `revision`, fresh on every write of it (`guest-upgrade.ts:249`); the list answers each registration with it, the approve request's body carries the revision the administrator saw (`{ revision }`), and the writer refuses a registration whose revision has moved (`REGISTRATION_CHANGED`). It then moves the record from `awaiting-approval` to `approving` by one conditional update on the id and the revision, under a lease (`APPROVING_LEASE_SECONDS`, 120, `guest-upgrade.ts:105`), before it issues the claim and sends the email, so two approvals of one registration cannot both send. An approval whose email is not sent revokes its claim and returns the registration to waiting (`CLAIM_EMAIL_UNSENT`), and a lease that lapsed counts as waiting again. Verified by: `backend/test/an-approval-names-the-revision-its-operator-saw.test.ts` and `backend/test/the-visit-carries-over-with-nothing-to-click.test.ts`. The act runs on the approving administrator's grant and is recorded under their id (`approvedBy`, the `registration_approved` and `admin_registration_approve` audit lines). The two audit lines name the same person: the handler's line writes `gate.claims.actor` and passes `gate.claims.personId` to the writer as `actor` (`admin-registrations.ts:72`, `:84`), and both ways `requireAdmin` builds the claims set `actor` to `personId` whenever `personId` is present (`personClaims` and `iamPrincipalClaims`, `lib/auth.ts`); `actor` falls back to the signing ARN only when `personId` is null, and the handler refuses such an approval before it invokes the writer (`NOT_A_PERSON`, `admin-registrations.ts:62`). The admin notice run holds no `lambda:InvokeFunction` on the writer, no `execute-api:Invoke` on AdminApi and no read of the token store, and the admin assistant's own roles hold none of them, so nothing posting as the admin assistant can approve or read a registration. There is no decline: a registration lapses on its own at `expiresAt`, and this subsection adds none.

**(f) Deny cases to test.** Each is a refusal at the layers named, in `a-registration-is-approved-by-an-administrator-alone` (synth and handler) and its dev run, unless the row names another test.

| Case | Layer 1 | Layer 2 | Test |
|---|---|---|---|
| A raiser other than the registration writer puts `registration-awaiting-approval` | The bus's `OnlyTheWriterRaisesARegistration` on `events:detail-type` | The run's field checks | `only-a-raiser-puts-an-admin-notice` (synth, "only the registration writer raises a registration notice") and its dev run |
| The run's role reads `registration#*`, any token store kind, or anything beyond 13.8's grants | Synth: the role's statements name no token store and nothing outside 13.8 | The run is given no table name to read | `an-admin-workflow-runs-only-its-notice` (extended) |
| A notice carries the name, the note, the company, the role or the address, or the run posts or logs the event's `subject` or `content` | The writer's builder (`registrationNoticeOf`), which has no input for them | The run's field checks, which run nothing on a field outside the table; the `send` with no fallback | `a-registration-notice-carries-no-address` (unit, on the builder and the run) |
| A rewrite while waiting, or the `CLAIM_EMAIL_UNSENT` revert, raises a notice; a 21st notice in an hour posts individually | The writer raises only on entering the wait | The run's hourly count | `a-registration-notice-carries-no-address` (unit) |
| The console link opens the registration for a session whose role does not hold `approve-registrations` (a team view, or another classification's) | API Gateway's IAM authorization on the list and approve routes | `requireAdmin`; the view renders nothing without `can('approve-registrations')` | `GuestRegistrations.test.tsx` (extended) and `a-registration-is-approved-from-the-console-link` (e2e) |
| A guest session calls the list or approve route | AdminApi's IAM authorization; the console's edge admits only an issuer declaring `admin: true` | `requireAdmin` | this subsection's test |
| The admin notice run's role, or the admin assistant's, calls the approve route or invokes the writer | Synth: no `execute-api:Invoke` on AdminApi and no `lambda:InvokeFunction` on the writer | The handler's refusal of a session that is not a person's | this subsection's test |
| An approval names a revision that has moved, or a registration already approving, approved, lapsed or claimed | The writer's conditional move to `approving` | `REGISTRATION_CHANGED` or `REGISTRATION_UNKNOWN`; no claim is issued | this subsection's test |

**(g) The widget seam.** Nothing replaces `approveRegistration` for a guest: approval is an administrator's act, made in the console's Registrations view, reached from the notice's link, and a guest's session never reaches it. The seam keeps answering `unavailable`, and its comment names this workflow as where approval happens, in place of a future person route. No platform writer sets `approvalAction` on a message today, and this workflow sets none, since its notice is in the admin notifications conversation and never in the visitor's. An administrator signed into the widget is out of scope.

**Build steps**, after 13.9:

| Step | What | Estimate |
|---|---|---|
| 7 | The Registrations view shown on the Users tab, by the means the owner decides in (d): the gate set to `true` (`config/guestExperience.ts`, proven by `the-guest-experience-is-shown.test.tsx`); the panel reads the deployed switch and list itself (`GuestFunnelPanel.tsx`); 13.11's notice and WT135's link depend on it. **Built 2026-12-04** | 0.75 day |
| 8 | The `registration-awaiting-approval` catalog entry, visitor-raised, its shipped template and `registration-notices-coalesced`; `registrationNoticeOf` and the writer's raise on entering the wait alone; `OnlyTheWriterRaisesARegistration` in Conversations, with the writer's role moved onto the raiser path (`GuestUpgradeRole`), which the bus's `OnlyARaiserPuts` requires. **Built 2026-12-04** | 0.5 day |
| 9 | The run's field checks for a visitor-raised type, no text taken from the event, the hourly count, and the console link from `adminAppUrl` where it is set (`ADMIN_CONSOLE_ORIGIN`; never the chat app's origin). **Built 2026-12-04** | 0.5 day |
| 10 | The console: the `registration` parameter, the marked row, the waiting count on load, their strings through i18n. **Built 2026-12-04** | 0.5 day |
| 11 | The tests in (f), one deploy and a dev run. Tests **built 2026-12-04** (`a-registration-notice-carries-no-address`, `only-a-raiser-puts-an-admin-notice`, `an-admin-workflow-runs-only-its-notice`, `GuestRegistrations.test.tsx`); the deploy and the dev run need a deployment declaring a guest issuer with `approval: 'admin'` | 0.5 day |

## 14. Other systems tell AE through events, and a step calls the deployment's own function (steps 1 to 5 built, step 6 configured with its dev run owed; owner direction 2026-12-06)

**Status:** Partial. Steps 1 to 4 (14.8) are built and proven by unit and synth tests (WT136 to WT142); their dev run is owed. Steps 5 and 6 are **NOT BUILT**. Requirements WT136 to WT143 in [SPEC-WORKFLOWS-AND-TASKS](./SPEC-WORKFLOWS-AND-TASKS.md); the decision is ADR-067 decision 11.

### 14.1 The problem

A deployment's flows start in systems AE does not own: a host site's sign-up, its join form and its legal-request form, an identity provider's sign-in, an appointment booked in the console. Each of those systems can already put an event on an EventBridge bus (a Cognito trigger, a form's backend, Okta's log streaming to an EventBridge partner source), and AE can already act on an event: an opener (`openedBy`, section 5) opens a conversation and its `conversation-opened` workflow runs, and a trigger (section 11) runs an `event-received` workflow in a conversation that already exists. Three things stop those flows from being configuration:

1. **A workflow cannot use what the event says.** An opener reads four fields (the person, a label, a summary, the conversation it concerns), and only a watch trigger declares typed values (`WATCH_VALUE_TYPES`, at most four, no text). A join form's answers, a requester's address, or a meeting's time never reach the run.
2. **A step can call AE's own actions, and nothing of the deployment's.** An `action` step runs a registered tool (`start_intake`, `start_meeting`, WT46); a connector operation is designed and not built, and a deployment's own function cannot be called at all. So logic that belongs to the host (checking a job description, changing a group in the host's pool, sending the host's confirmation) either moves into AE or cannot run.
3. **An opener names only people AE already has.** `personNamed` (`typed-conversation-from-event.ts`) finds a person by ARN, address or issuer and subject, and an event that arrives before the person's first sign-in finds nobody. Nor does an opener keep one conversation per person, which a person's main conversation needs.

**Owner direction (2026-12-06):** every other system tells AE through EventBridge, AE raises no sign-in event of its own, and a flow is a workflow that an event starts and whose steps call a specific tool or function. Four tenets settle the shape: the host keeps its own logic and AE integrates it rather than migrating it (P5); a state change another system already emits is subscribed to, never polled (D6); the watch trigger's typed values, the `action` step and the credential exchange's keyed person are extended rather than rebuilt (D8); and an event and a sign-in for one issuer and subject are one person (D14).

```mermaid
flowchart LR
  H["1. The host's system<br/>(sign-up trigger, form backend,<br/>Okta log stream)"] -->|"puts, as a declared publisher"| B["2. An event bus<br/>the deployment declares"]
  B --> O{"3. Opener or trigger"}
  O -->|"opener"| C["4a. Opens the conversation<br/>(one per person where declared),<br/>person found or created"]
  O -->|"trigger"| X["4b. The existing conversation"]
  C --> V["5. Declared values, each type-checked;<br/>a failing one is left out"]
  X --> V
  V --> R["6. The run's steps"]
  R --> A["7. action: function<br/>(the host's declared function)<br/>or tool (an AE tool)"]
  A -->|"declared answer fields only"| R
```

### 14.2 An event's values, on every trigger

Every trigger declares the values it reads, by the declaration a watch trigger already uses (`watchValuesOf`, `lib/event-triggers.ts`): a name, a type, and for an enum its values. The declaration moves from the watch trigger to every trigger kind (an opener in the registry, an attached trigger in the console) and gains a path, so a value is read from anywhere under `$.detail.` rather than only a top-level field of its own name. The rule's input fixes the declaration at attach, as today, and the router re-checks each value against it on arrival (`receivedWatchValues`); a value of the wrong type, missing or null is left out, and the run goes on without it.

**A value is only as trusted as its publisher.** Only the principals the deployment declares may put on its own buses (`eventBusPublishers`, section 13.8), and a partner source is the vendor's alone, so a value is what that publisher said and nothing more. A value never names a classification, a group or a grant.

The types grow by three, each with the rule for where it may be used:

| Type | Accepts | May decide an edge | May be used |
|---|---|---|---|
| `enum`, `boolean`, `number` | As a hand-off field (`typedScalar`, `lib/typed-scalar.ts`) | Yes: a condition reads it as `event:<name>` | Anywhere a template names it |
| `time`, `id` | As a hand-off field | No | Anywhere a template names it |
| `email` | One address, at most 254 characters, the shape `guest-upgrade.ts` checks | No | Never in a message; an `action` function's argument only |
| `url` | `https:` only, no IP literal, no credentials, at most 2,048 characters (the shape rules of `lib/link-reading.ts`) | No | In the conversation of the person the run is for; an `action` function's argument; never in an admin notice |
| `text` | Plain text, at most 2,000 characters, control characters stripped | No | Only to the person who wrote it, in their own conversation, and to the model as untrusted grounding; never in an admin notice or another person's message |

**Why text and links are fenced.** A value from a form is what a visitor typed. The registration notice keeps a visitor's words out of the admin conversation for that reason (`lib/registration-notice.ts`), and the admin assistant's reading of a visitor's fields is the open finding in DESIGN-ADMIN-AGENT-NOTIFICATIONS section 8. So the fence is applied by the platform at every point a value leaves a run, rather than trusting each author to remember: the run's values carry it (`VALUE_FENCE`), and every send, an `agent` step's prompt, a request to another assistant and a process hand-off pass through it (`fencedForSend`, `withoutFencedValues`, `lib/event-values.ts`). Admin workflows run on their own notice bus and never receive these values. A `text` value reaches the model only inside the turn's guarded user content, under the classification's guardrail, never in the system prompt. A workflow declares the values it receives (`receives`), and a condition may read only a deciding one: an enum is data the form chose from a fixed list (tenet D11), and a number or a yes-or-no carries no words, so each is `closed-enum` trust; every other is `member` trust, which version save refuses as a condition. The router keeps only the values the trigger and the workflow declare alike, and checks each again.

The cap of four values becomes eight per trigger (`MAX_WATCH_VALUES`), and `RESERVED_WATCH_VALUES` still names what a declared value never takes.

### 14.3 An `action` that calls the deployment's own function

The `action` step gains a second form. Beside `{ tool: <registered action> }` it takes `{ function: <declared name>, args }`, which invokes one function the deployment declares, with arguments bound to the run's values, and records the function's answer as values the following steps read under `action:<field>`:

```json
{ "action": { "function": "check-job-description", "args": { "url": "event:jobUrl" } },
  "onSuccess": [{ "to": "recruiter-welcome", "when": { "action:valid": true } }, { "to": "general-welcome" }],
  "onFailure": [{ "to": "general-welcome" }] }
```

A declared function is the in-account form of the connector operation that WT46 designs: both bind their arguments with `bindActionArgs` and record their answers the same way, so a connector operation, when built, is a declared function whose endpoint is the connector's.

**The declaration** is the deployment's (`workflowFunctions` in `deploy.config.json`), never a version's, so a team editing a workflow can name a declared function and cannot point a step at an arbitrary one:

```json
"workflowFunctions": {
  "check-job-description": {
    "arn": "arn:aws:lambda:us-east-1:<account>:function:<host-function>",
    "classifications": ["customer"],
    "args": { "url": { "type": "url" } },
    "answer": { "valid": { "type": "boolean" }, "position": { "type": "text" }, "company": { "type": "text" } },
    "timeoutSeconds": 15
  }
}
```

- **Who calls it.** The router of each classification the function declares, and no other. Each classification's router role is granted `lambda:InvokeFunction` on the declared ARNs of its own classification alone, so a function declared for `customer` cannot be reached from a `premium` run (tenet D12); the grant is synthesized from the declaration and sits inside the router's permissions boundary by the declared ARN alone. A step naming a function its classification does not declare is refused when it runs (the router finds no declaration and takes `onFailure`), and IAM refuses the invoke regardless. The deployment's declaration is not read at version save, so such a step saves and fails on its first run.
- **What it is given.** The declared arguments, each bound to a run value of the declared type, and three platform fields: the conversation, the person the run is for, and the run's key (for the function's own idempotency). Nothing else from the run or the conversation.
- **What comes back.** Only the declared answer fields, each checked as an event value is (14.2) and recorded under `action:<name>`; anything else is dropped. A `text` answer is fenced as a `text` event value is. A function that errors, times out or answers outside its declaration takes `onFailure` with the outcome `failed`, logged with the function's id and never its payload (tenet D5: the run goes on down its failure edge).
- **Invocation** is synchronous, under the declared timeout, at most 20 seconds, because the run holds its claim while it waits; once per step entry, and the run's existing claim keeps a retried delivery from calling twice.
- **It is measured.** The step's outcome is recorded on the run as every step's is, and the router logs each invocation's function id, outcome (`answered`, `undeclared`, `timed-out`, `invoke-failed`, `function-error`, `answer-not-json`, `answer-not-an-object`) and duration, never its arguments or answer.
- **What a function may do is the host's.** A function that changes a host group (the site's recruiter group) acts under the host's own role. A host group a function sets is never one of AE's clearance groups: clearance is raised only by an administrator (groups require clearance and never grant it).

### 14.4 Renaming a conversation

A registered action, `rename_conversation`, sets the conversation's name from a template over the run's values (`"{{position}} at {{company}}"`), as the assistant the run speaks as, on its acting session, which holds `chime:UpdateChannel` for the first-turn title; the router's own role holds none (`lib/router/workflow-rename.ts`). It sets the name and keeps the channel's Mode and Metadata. The name is one line, cleaned of every marker a reader acts on, and at most 120 characters. A `text` or `url` value names only the conversation of the person it came from (their own conversation, the one their `{person}` pattern names); a template naming a value the run does not hold, or may not say, names nothing and the run goes on. The step is claimed, so a redelivered event renames once, and a private run renames nothing. A step runs it as `action: { tool: 'rename_conversation', name: <template> }`.

### 14.5 The person an event names, and a person's own conversation

- **The deployment's own app's sign-up creates the person (owner decision, 2026-12-08).** A connector names a person only through `Identities` (`lib/connector-participants.ts`), and an opener's person is found and never created (`personNamed`). One source creates people before they sign in: the deployment's own app connector that declares `createsPeople`, for its `personIssuer`, an issuer that mints at first sign-in. A person its event names who has no row is made known through the apps subject provisioner exactly as their first sign-in would make them (`admitBeforeSignIn`, `lib/person-identity.ts`): an `active` row and their AppInstanceUser, marked `awaitingFirstSignIn`, then admitted as anyone is, by their account at that issuer and the clearance it gives them. So the app's own `account-created` event, sent when it creates the account, makes the person, and every later event reaches them whether or not they have signed in; a failure to make them known is retried with the event. ADR-070's SCIM receiver makes a provider's people known through the same function.
- **A person is new until their first sign-in.** The first sign-in resolves to the person made known and clears the mark once (`firstSignIn` on `mintOrResolvePerson`); until then the edge treats the subject as one with no row, so its token reaches the exchange alone (`edge-authorizer.ts`). A guest who chats in the widget already has an AppInstanceUser, which becomes their account at their first sign-in through the bind (`lib/guest-bind.ts`). The bind checks the widget's hand-off and the live guest session, so it is the one place a visit and a sign-in are joined: a row still awaiting its first sign-in is taken over in the bind's transaction, the visitor's AppInstanceUser becomes the account, and the person made known, whom no row names any more, lapses in a day. A subject who has signed in before is an existing person, and their visit is dropped (`SUBJECT_ALREADY_BOUND`). A bind is a new person: the visit is written on their record and its onboarding is handed off into their own conversation as `chat-onboarding` ([DESIGN-PROCESSES](./DESIGN-PROCESSES.md) section 14).
- **A person's own conversation is a `{person}` pattern.** A type whose `conversationPattern` names `{person}` (`main:{person}`, section 11.2) is one per person: its id is derived from the type, the classification and the person, so a second fact for the same person, concurrent or later, reaches the same conversation, created once under the type's daily cap. The person is the one the connector receiver's record admitted alone for the event (`isPersonsOwnType`, `lib/config/conversation-types.ts`).
- **What the app sent reaches the run from the receiver's record alone.** The deployment's own app sends a form's answers beside its event (`detail.values`, at most eight, each text of at most 2,000 characters). The receiver keeps them on its replay record, never on the bus, and a run reads a confirmed fact's values from that record (`ConfirmedFact.values`), each checked against its trigger's declared type, so a fact put again with other values carries none of them. A `text` or `url` value is said only in the person's own conversation.
- **Opened by the person too.** The widget's signed-in "Start a conversation" asks the person-facing API for it (`POST /create-conversation` with `own: true`, `openOwnConversation` in the widget). The API takes the person from the caller's own session, never the body (tenet D1), and the classification from the request or, where it names none, the one their token holds; it asks that classification's typed creator for the id the type's pattern names for them, after the same reach gate an ordinary conversation passes. The creator holds a person's own conversation to that person whoever asks for it (`patternResolvesForPerson`), and the API's invoke of the typed creators is granted only where the deployment declares such a type, bounded to member and shared classifications' creators.
- **One onboarding per person's own conversation.** Every run there joins the process recorded on the conversation where its version links or joins the workflow into it, and the first run to carry a process records it; a pattern conversation opened for an event names the event's process on its opening, so the welcome there inherits it ([DESIGN-PROCESSES](./DESIGN-PROCESSES.md) section 14.1). A hand-off reaches a person's own conversation only where it declares a `person` field of type `id` and the person holds an unclaimed visit record written within the hour (section 14.3 there; `HANDOFF_NO_PERSON_FIELD` at attach).

### 14.6 Worked examples

| Flow | The event, and who puts it | Trigger | The workflow |
|---|---|---|---|
| A site person's first sign-in | Their first sign-in in the widget, which opens or finds their own conversation (14.5) | The `{person}` pattern type's opening | `conversation-opened`: the welcome, linked into `chat-onboarding` and joined by `form-onboarding`, and a heads-up admin notice of identifiers alone |
| The site's join form, answered on the site page outside chat | The site's own-app connector: the person by the site's user id, and `values` of `accountType` (enum), `company` (text), `position` (text), `jobUrl` (url); a skip is the same event with `accountType: "skipped"` | Trigger on the `{person}` pattern type, `event-received`, its values declared | `action: { function: check-job-description }`, an `agent` step where a posting checked valid gets the assistant's assessment of the fit in the person's own conversation (the one place the posting's text may be said), then `rename_conversation`, a welcome chosen by `accountType`, an admin notice of identifiers alone, and for a recruiter the host's own group function; linked into `form-onboarding` and joined by `chat-onboarding`, so where the form opens the conversation its opening names `form-onboarding` |
| A widget visit that becomes a new person | The bind, or a claim whose account the claim link made: `visit-became-person`, named by the guest classification's creator | The visitor assistant's workflow on `visit-became-person`, then the `new-person` hand-off attached to the person's own conversation | The account team's receiving workflow, under the hand-off's `chat-onboarding` id ([DESIGN-PROCESSES](./DESIGN-PROCESSES.md) section 14) |
| An Okta person's first sign-in | Okta System Log streamed to its EventBridge partner source, `user.session.start` | Opener, the person found by the Okta issuer and the actor id; someone who has not signed in to AE is found nowhere and nothing opens | As the site's |
| A legal or privacy request | The host's form backend, after its captcha: `email` (email), `kind` (enum), `details` (text) | Opener on a `request` type, for the administrators' role (`forRole`), never for the requester | `action: { function: <host confirmation> }` with the address and the conversation id as the reference, then an admin notice of the id alone; the requester is never an AE person |
| An account request on the host's own form, for people who do not sign up through a provider | The host's form backend, after it verifies the address: `reference` (id, the host's own record), `kind` (enum), `name`, `company`, `position` (text), `email` (email), `jobUrl` (url), `details` (text) | Opener on a `request` type, for the reviewer role (`forRole`), never for the requester | The host's own check of a linked posting (`action: { function }`), then an `agent` step that assesses the request for the reviewer from the assistant's own read tool, then an `approval` task for the reviewer; an approval calls the host's own account function with the reference alone, which makes the account and sends its sign-in. The person's own conversation opens at their first sign-in. The host keeps its page, its verification and its account creation; nothing in AE replaces them |
| An appointment the owner books | The console's meeting action | The meeting request path ([DESIGN-MEETING-REQUESTS](../assistants/DESIGN-MEETING-REQUESTS.md) section 4) | As an accepted request |

### 14.7 Refusals proven by test

- A `text` or `url` value is left out of a send to anyone but the person it came from (addressed alone, or in their own conversation, the one their `{person}` pattern names), of a request to another assistant, and of a process hand-off; an `email` value is never said; a condition on a fenced value is refused at version save.
- An `action` naming a function its classification does not declare takes `onFailure` when it runs; a classification's router role holds no invoke on a function declared for another classification (synth deny); an answer field outside both declarations is dropped; an error, a timeout, and an answer that is not a JSON object take `onFailure`; an argument binding other than `event:`, `action:` or `value:`, a condition on a fenced answer, and an answer named like a received value are refused at version save.
- A connector names a person only through `Identities`, and an opener's person is found only. Only the apps provisioner makes a person known before sign-in: for its own connector's issuer, never a `provisioned-only` one, never naming an existing person, as an `active` row with only an early row's attributes (synth and handler deny); the first sign-in is the first once, a later one is not, and until then the token reaches the exchange alone; a bind takes over such a row only while it awaits its first sign-in (`a-person-the-app-makes-known-is-new-until-their-first-sign-in`, `the-deployments-own-app-makes-its-people-known-through-its-own-provisioner-alone`, `binding-a-guest-ends-the-guest-credential`).
- A confirmed fact's values are the receiver's record's, never the event's on the bus; another vendor's record gives none; a `text` value is said nowhere but the person's own conversation.
- A value whose type check fails is left out, and a template line naming it is dropped.

### 14.8 Build steps

| # | Step | Size |
|---|---|---|
| 1 | **Built.** Values on every trigger: the declaration on openers and attached triggers, paths under `$.detail.`, the three new types and their fences in the template checker | 2 days |
| 2 | **Built.** `workflowFunctions` in the config (`lib/config/workflow-functions.ts`) and its example in `deploy.config.example.json`, the per-classification invoke grant inside the router's boundary, the declarations in the classification's own parameter that its router alone reads, `action: { function }` (`lib/router/workflow-functions.ts`), `action:<name>` values | 2 days |
| 3 | **Built.** `rename_conversation` as a registered action (`lib/router/workflow-rename.ts`) | 0.5 day |
| 4 | **Built.** A person's own conversation: the app's values on the receiver's record and read from it, and the widget's signed-in start that opens or finds it | 1 day |
| 5 | **Built.** The meeting lifecycle (DESIGN-MEETING-REQUESTS section 4): a person cancels, withdraws or moves their own meeting, and the console moves one directly | 2 days |
| 6 | **Configured; its dev run is owed.** The site's flows as configuration in the private deployment config: an app connector for its join answers, two declared functions, a type for a person's own conversation, and an opener addressed to a participant role (`forRole`, one holder) for a request no person in the deployment made. The site emits its events and answers the two calls on a branch, not deployed | 2 days |
