# DESIGN: Contact-center routing with Amazon Connect, the conversation staying the platform's

**Status:** Partly built. The `amazon-connect` connector's registry entry, its event rule on the default bus, its adapter, the task's input and grant, the agent's admission rules, the escalation that starts a task (`/person`, and the assistant's proposal the person confirms with their own `/person`), the trigger service's platform-recorded `contact-center-contact` kind, and the service visit's `contact-center` workflow (the agent's add and the contact's end) are built and proven by unit tests; the chat app's framing by the declared agent workspace is built. A call into support from a known number (CC11) is built, not run: the held caller's task, the hold's deadline, the agent's own leg and the callback task a hold that timed out starts. A meeting's task (CC10) is **NOT BUILT**. Nothing here has run against a Connect instance.

**Coverage:** `backend/test/lib/a-contact-center-routes-and-the-conversation-stays.test.ts`, `backend/test/lib/a-customer-calls-support-from-a-known-number.test.ts`, `backend/test/lib/a-held-caller-no-agent-answers-is-ended-in-declared-time.test.ts`, `backend/test/lib/a-connected-agent-joins-the-held-call-on-their-own-leg.test.ts`, `backend/test/lib/a-contact-centers-agent-is-added-to-the-conversation-it-watches.test.ts` and `backend/test/lib/only-the-declared-agent-workspace-frames-the-chat-app.test.ts` (unit). E2E: `tests/e2e/an-escalation-routed-by-connect-adds-the-agent-to-the-conversation.spec.ts`, written and **NOT RUN**; `tests/e2e/a-customer-calls-support-and-the-agent-joins-the-visit.spec.ts`, written and **NOT RUN**.

**Related:** [SPEC-CONNECTORS.md](./SPEC-CONNECTORS.md) - the connector runtime this vendor is one entry of. [DESIGN-TELEPHONY.md](./DESIGN-TELEPHONY.md) - the call legs the call routing reuses. [DESIGN-EVENT-TARGETS](../interaction/conversation/DESIGN-EVENT-TARGETS.md) - the watch a contact's events reach the conversation through. [SPEC-WORKFLOWS-AND-TASKS](../interaction/conversation/SPEC-WORKFLOWS-AND-TASKS.md) - WT28 (the platform exit), WT69 (no routing), WT127 (a workflow adds the person an event names). [SPEC-CONVERSATION-SECURITY](../interaction/governance/SPEC-CONVERSATION-SECURITY.md) - the shared audience.

**Site section:** Communication layer.

---

## Problem

Organizations that already run Amazon Connect for queues, skills, schedules, and workforce management need contact-center routing to integrate with their governed AI platform without splitting the customer relationship across two conversation systems. Moving chat or voice into Connect separates the conversation from AgentEchelon's IAM classification boundaries, assistant context, and unified process record. This design keeps the conversation, meeting, and audit record on AgentEchelon's backbone while letting Connect route tasks to agents and bring the routed agent into the conversation under their own identity.

## 1. The shape

A contact center plugs in for what it is good at: routing, queues, skills, schedules, workforce management and supervisor metrics. AgentEchelon keeps the channels and the record. The conversation, its meeting and its calls are AgentEchelon's; Connect holds a task that points at the conversation and routes it to a person.

- **Connect routes; AgentEchelon carries the channels.** Chat and video stay in AgentEchelon conversations and meetings. Calls are Twilio PSTN legs of the conversation (DESIGN-TELEPHONY). Connect telephony, Connect chat and a Lex assistant inside Connect are never used, because the conversation would no longer be AgentEchelon's.
- **An escalation starts a task.** A person's "get me a person" (WT28), or an assistant's proposal the person confirms, starts a Connect task in the connector's one declared contact flow, which puts it in the support queue. The task carries a reference (a link to the conversation and its id) and no message content: an event carries a reference to the record, never its sensitive content (DESIGN-EVENT-TARGETS section 4). "Join the help-center meeting" is the same, pointing at the meeting's conversation.
- **The contact's events come back.** Connect publishes its contact events on the account's default bus (`aws.connect`). The connector's rule matches its own instance's, and the conversation that started a task watches that contact's id, so a contact the platform never started reaches nothing.
- **The routed agent is added.** On `CONNECTED_TO_AGENT`, a workflow adds the agent to the conversation through a participant role. The agent is named by their Connect user id, resolved through `Identities`, and admitted against the conversation's classification; nobody is added by a name.
- **The agent works in Connect's agent workspace,** with the conversation embedded as a third-party app opened on the task's link, under the agent's own sign-in.
- **Use-case fields stay in Connect:** queues, skills, routing profiles, schedules and workforce management. The platform does no routing (WT69).

## 2. One escalation, start to finish

```mermaid
sequenceDiagram
  participant C as Customer (chat app)
  participant R as Router (shared)
  participant T as Task start (connector)
  participant K as Amazon Connect
  participant EB as EventBridge (default bus)
  participant I as Connector receiver
  participant W as Watch workflow
  participant A as Agent (agent workspace)
  C->>R: "get me a person" (platform command, WT28)
  R->>T: start a task for this conversation
  T->>K: StartTaskContact(instance, flow, References: link + id)
  K-->>T: ContactId
  T->>R: the conversation watches contact-center-contact#ContactId
  K->>K: the flow queues the task, and routing picks an agent
  K->>EB: Amazon Connect Contact Event, CONNECTED_TO_AGENT, agentInfo.agentArn
  EB->>I: the connector's rule (its instance only)
  I->>I: agent's Connect user id -> Identities -> AppInstanceUser
  I->>W: the fact, to the conversation that watches the contact
  W->>W: admitted against the classification
  W->>C: the agent is added to the conversation (participant role)
  A->>A: the workspace app opens the conversation link, signed in as the agent
  K->>EB: DISCONNECTED / COMPLETED
  EB->>W: the workflow records the outcome
```

## 3. What is verified, and what is not

Verified against the AWS documentation on 2026-11-22:

- **StartTaskContact** (`PUT /contact/task`): `InstanceId` and `Name` are required. Exactly one of `ContactFlowId`, `QuickConnectId` or `TaskTemplateId` names the flow that runs the task. `References` is a map of `{ Type, Value }`, with types `URL`, `NUMBER`, `STRING`, `DATE` and `EMAIL` at creation, and a URL reference is shown to the agent in the Contact Control Panel. `Attributes` is a string map of up to 32,768 bytes, readable in flows. `ClientToken` makes a retried request idempotent. The answer is `ContactId`.
- **Contact events:** source `aws.connect`, detail-type `Amazon Connect Contact Event`, detail fields `contactId`, `channel`, `instanceArn`, `initiationMethod`, `eventType` (`INITIATED`, `CONNECTED_TO_SYSTEM`, `CONTACT_DATA_UPDATED`, `QUEUED`, `CONNECTED_TO_AGENT`, `DISCONNECTED`, `PAUSED`, `RESUMED`, `COMPLETED`), `agentInfo.agentArn`, `queueInfo.queueArn`.
- **An agent's identity under SAML:** the Connect user name must match the `RoleSessionName` the identity provider's SAML response carries, and users are added to the instance with exactly that name.
- **Third-party apps in the agent workspace:** a standard application is an access URL rendered in an iframe, with approved origins, a contact scope, and permissions to the workspace's events and requests. Its `frame-ancestors` must admit the instance's domain.

**UNVERIFIED:**

- One sample in the contact events page carries the detail-type `Connect Customer Contact Event`. The rule matches `Amazon Connect Contact Event` alone until the spike shows which a live instance sends.
- Which resource types IAM authorizes `connect:StartTaskContact` on (the instance, the contact flow). The grant names both; the spike checks it.
- What an embedded app receives through the workspace's events and requests (the contact's references and attributes, the agent), and whether the app can open the task's link on its own rather than the agent clicking the reference.
- Whether Okta can set `RoleSessionName` to the person's `sub`, so the Connect user name, the SAML session and the `Identities` subject are one value.
- Task pricing: the Connect pricing page lists chat, voice, email and SMS rates and no per-task price.

## 4. Who the agent is

The connector names its `personIssuer`, and each agent is provisioned under it by their Connect user id (`POST /users/provision` with `{ "issuer": "<personIssuer>", "subject": "<Connect user id>", "personArn": "<the agent's AppInstanceUser>" }`), so the Connect user id resolves to the person the agent already is in AgentEchelon. The adapter reads the id from `agentInfo.agentArn` and only for an agent of the event's own instance; the agent's name, address and phone are never read. One adapter serves every identity provider: the agent signs in to AgentEchelon through whichever issuer they use, and the link is the `Identities` row.

## 5. Requirements

| ID | Requirement | Priority | Status | Verified by |
|---|---|---|---|---|
| CC1 | The connector is one registry entry: vendor `amazon-connect`, its one instance, its one contact flow and the chat app origin, refused when malformed | Table stakes | Built | `a-contact-center-routes-and-the-conversation-stays` (unit) |
| CC2 | Its rule matches `aws.connect` contact events of its own instance only, on the default bus | Table stakes | Built, not deployed | same |
| CC3 | Its adapter names an agent by their Connect user id, only an agent of the event's instance, and reads no name or address | Table stakes | Built | same |
| CC4 | A task carries a link to the conversation and its id, and no message content | Table stakes | Built (the input) | same |
| CC5 | The task grant is `connect:StartTaskContact` on the declared instance and flow alone | Table stakes | Built: attached to the router role of the classification the connector names, and no other (`contactCentersAt`); the IAM resource types are **UNVERIFIED** | same; `a-person-is-brought-into-the-same-conversation` (unit) |
| CC6 | An escalation (WT28's exit, or a confirmed proposal) starts the task and the conversation watches the contact's id | Table stakes | Built: `/person` starts the task (`startEscalationTask`) and the conversation watches the contact id; the assistant's `request_person` proposal is confirmed by the person's own `/person` (`lib/person-request-offer.ts`), so both reach the same exit | `a-person-is-brought-into-the-same-conversation`, `a-proposal-is-applied-once-by-its-addressee` (unit) |
| CC7 | `CONNECTED_TO_AGENT` adds the agent through a participant role, resolved and admitted; anyone else is refused and logged | Table stakes | Built: the trigger service accepts the platform-recorded `contact-center-contact` kind from the connector's facts alone (`PLATFORM_WATCH_KINDS`), the router makes the fact's person the run's `person` only where the receiver's record admitted that person alone, and the service visit's `contact-center` workflow adds them to its `agent` role (WT127), admitted again by the creator | `a-contact-centers-agent-is-added-to-the-conversation-it-watches` (unit) |
| CC8 | `DISCONNECTED` and `COMPLETED` are recorded by a workflow | Gap - prioritize | Built for `DISCONNECTED`: the `contact-center` workflow tells the room from a template, a labeled step of the visit's process. `COMPLETED` is not attached; whether a task's end sends it after `DISCONNECTED` is **UNVERIFIED** | `a-contact-centers-agent-is-added-to-the-conversation-it-watches` (unit) |
| CC9 | The conversation opens in the agent workspace as a third-party app, under the agent's sign-in | Gap - prioritize | Built (the chat app's `frame-ancestors` names itself and each declared `workspaceOrigin`, and nothing else); the owner step and the sign-in inside the frame are **UNVERIFIED** until the spike | `only-the-declared-agent-workspace-frames-the-chat-app` (unit) |
| CC10 | A meeting's "join the help center" starts a task pointing at the meeting's conversation | Differentiator | **NOT BUILT** | - |
| CC11 | A customer's call (Twilio, Phase 5) needing support becomes a task referencing the conversation and the pending leg; the call is held on a message from a template until the agent's leg connects; a call with no agent within a declared time ends with a callback task | Differentiator | Built, not run: a call from a known number (SPEC-TELEPHONY FR5) consented by its member is routed by the router (`startCallTask`): a `call-hold` deadline at `telephony.limits.holdMinutes` (default 5, at most 60) is created first, then the task carries the link, the conversation id and the pending leg's call id, no content, and the conversation watches the contact with the caller and the pending leg on its watch item. The caller hears `call-hold` in the conversation's conference. A hold that comes due with no agent's leg says `call-hold.callback`, hangs up and posts the call's end card (`endHeldCall`, `lib/telephony/held-calls.ts`). After the add step adds the agent a `CONNECTED_TO_AGENT` fact named, the agent's own leg is dialed with their consent to calls and joins the same conference (`connectAgentLeg`, `placeAgentLeg`). The timed-out hold is claimed once on the held leg's watch item, and the delivery that claimed it starts a second task, purpose `callback`, carrying the link, the conversation id and the caller's person id, and no content and no phone number; the conversation watches its contact with no held leg on it and is told from `call-callback` (`startCallbackTask`). Live behavior **UNVERIFIED** | `a-customer-calls-support-from-a-known-number`, `a-held-caller-no-agent-answers-is-ended-in-declared-time`, `a-connected-agent-joins-the-held-call-on-their-own-leg` (unit) |
| CC12 | An agent leg is made only for the agent Connect connected to that contact, a member cleared for the conversation | Table stakes | Built: `agentLegRefusal` gates the leg on the contact the platform started, the agent the fact named, holding the added role on the row, a member now and cleared now (`connectAgentLeg`) | `a-connected-agent-joins-the-held-call-on-their-own-leg` (unit) |

## 6. Deny tests

- The connector cannot start a task on another instance or flow: the grant names one of each (unit). The live test starts a task with another flow id and expects `AccessDenied` (`an-escalation-routed-by-connect-adds-the-agent-to-the-conversation.spec.ts`, written, **NOT RUN**: it runs where `CONNECT_OTHER_FLOW_ID` is set, owed with the spike).
- A Connect event for a contact the platform never started adds nobody: no conversation watches its id (unit, `a-contact-centers-agent-is-added-to-the-conversation-it-watches`).
- An agent who resolves to nobody, or is not cleared for the conversation's classification, is not added: the fact names no person, or the receiver's record does not admit them, or the creator does not admit them (unit, same).
- An agent leg is created only for the agent Connect connected to that contact, a member cleared for the conversation; a `CONNECTED_TO_AGENT` for a contact the platform never started places no leg; an agent without consent to calls gets no leg and the room is told from the `call-agent-no-leg` template (unit, `a-connected-agent-joins-the-held-call-on-their-own-leg`).
- A hold an agent answered in time ends nothing and gets no callback (unit, `a-held-caller-no-agent-answers-is-ended-in-declared-time`).
- A callback task carries no content and no phone number: the link, the conversation id and the caller's person id alone, and a caller named by anything but a person id starts none; one timed-out hold starts one callback task, never two, and the agent connected to it is dialed no leg (unit, same).
- A task carries no message content: the input has no description and no attribute holding content (unit).

## 7. The workspace

The owner adds the chat app as a standard application in Connect (Integrations): the access URL is the chat app's origin, its approved origins the same, and the contact scope "per contact". The connector declares the instance's agent workspace origin (`contactCenter.workspaceOrigin`, `https://<instance alias>.my.connect.aws`, refused at synth in any other shape), and the chat app's response headers then carry `frame-ancestors 'self' <workspace origin>` in place of `X-Frame-Options: DENY` (`chatAppFrameAncestors`, `appFrameAncestors` on `FrontendDistribution`). No other origin may frame the app, and with no workspace declared it denies every frame. Its camera and microphone stay its own origin's. The agent signs in to the chat app inside the workspace with their own identity provider, and opens the task's link.

**UNVERIFIED:** whether the agent's identity provider lets its sign-in page run inside the workspace's frame (many send `X-Frame-Options: DENY` on their own pages), and whether the workspace's frame grants camera and microphone to the app for a meeting. Both are spike checks.

## 8. Calls

Calls are Twilio legs of the conversation (DESIGN-TELEPHONY). A customer calls support from a known number (owner decision, 2026-11-23: inbound calls from known numbers only, SPEC-TELEPHONY FR5); an unknown number opens nothing.

1. **The call resolves.** A call Twilio delivers as `inbound` is resolved through the conversation's `sms-route` key (the pool number called and the salted hash of the caller's number). It is answered only while the conversation is open, its member a member, their consent to calls recorded for that number, its type relays `call`, a contact center routes its classification and the spend limits allow one more leg. The leg is claimed naming the member and the consent prompt plays.
2. **The router routes it.** On the member's `1`, the ingress asks the router through its `call-record` alias (`inbound`). The router re-reads the leg, checks the caller's clearance now, creates the `call-hold` deadline at the connector's declared hold (`telephony.limits.holdMinutes`), then starts the task carrying the link, the conversation id and the pending leg's call id, and no content. The conversation watches the contact, its watch item naming the caller and the pending leg. A hold that cannot be timed routes nothing.
3. **The caller is held.** The caller hears `call-hold` and waits in the conversation's conference without starting it; their own track is transcribed into the call's transcript conversation.
4. **The agent joins.** On `CONNECTED_TO_AGENT`, the visit's `contact-center` workflow adds the agent the fact named (CC7). After the add step's hand-back, the router reads the contact's watch item and gates the agent's leg with `agentLegRefusal` (CC12). The leg is dialed from the deployment's number to the number the agent's issuer holds, with their consent to calls, and claimed as a `call-leg` of the same conversation naming the agent, its peer the caller's leg. The agent consents on their leg and joins the conference, which starts it. An agent without consent to calls gets no leg, and the room is told from the `call-agent-no-leg` template.
5. **No agent in time.** When the hold comes due and no agent's leg names the caller's, the caller hears `call-hold.callback` and is hung up, and the call's end card is posted. The leg's own status releases it and counts its minutes; a leg the connector could not be asked to end is released by the router.
6. **The callback (owner decision, 2026-11-23).** Before the caller is hung up, the router claims the timed-out hold once on the held leg's own watch item (`timedOutAt`), so a redelivered deadline starts no second callback; a claim the store cannot write throws, and the deadline's delivery is retried. The delivery that claimed it starts a second Connect task through the same scoped grant (`StartTaskContact` on the declared instance and flow): purpose `callback`, the conversation's link and id, and the caller's member reference, their person id (a UUID), never a phone number or a name. Connect's routing assigns it. The conversation watches the callback contact's id with no held leg on its watch item, and the room is told from `call-callback` (its `failed` form where no task was started). When Connect connects an agent to the callback task, the same `contact-center` path adds the agent to the conversation, and no leg is dialed for them: the agent calls the caller back from the conversation with the outbound call path (`placeCall`), which the agent confirms and which reads the caller's consent to calls. Nothing dials on its own.
7. **The record.** Each leg's transcript is posted into the call's transcript conversation, and the call's end posts its ended card and summary in the conversation (DESIGN-TELEPHONY section 4).

The router of the classification a contact center routes holds the twilio connector's account for that classification alone: its auth token and salt, the IngressApi URL's parameter, and the release of that classification's call legs (`contactCenterCallWiring`, `backend/lib/constructs/contact-center-grants.ts`), with the contact center's task start. Each is granted from the Connectors stack, which owns both connectors, in one managed policy on that router role by its fixed name (`RouterIntegrationGrants-<classification>`), and the router reads `CONTACT_CENTER`, `TWILIO_SMS` and `TWILIO_CALLS` from the one parameter that stack writes for its classification (`<SSM root>/router/<classification>/integrations`, `backend/lambda/src/lib/router/router-integrations.ts`). Every other router holds none of it.

## 9. The spike, before any of the NOT BUILT parts

On a Connect instance the owner creates: start a task with `References` and read what the agent sees; read a live contact event's detail-type; check `StartTaskContact`'s authorized resource types by starting a task on another flow with the scoped grant; embed the chat app in the agent workspace and read what the workspace hands it; map an Okta user's `RoleSessionName` to their `sub`.

## 10. Cost

**UNVERIFIED estimates:** Connect's per-task price (the pricing page lists none); EventBridge default-bus events from AWS services at no charge; no Connect voice or chat minutes, since neither channel is used.
