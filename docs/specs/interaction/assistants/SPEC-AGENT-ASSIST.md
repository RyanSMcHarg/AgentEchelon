# SPEC: Agent Assist

**Status:** Accepted design (ADR-071 option A, owner 2026-12-04). NOT BUILT. The decision is [ADR-071](../../../design/decisions/071-agent-assist-is-a-second-assistant-that-speaks-only-to-the-person-it-assists.md); the first use is the field-service demo's support person in a customer's visit ([demo/field-service/PLAN.md](../../../../demo/field-service/PLAN.md), "Agent assist for support").

**Coverage:** none - proposed; the proof each row names is written when it is built

**Related:** [DESIGN-AGENT-ASSIST.md](./DESIGN-AGENT-ASSIST.md) (how) · [ADR-034](../../../design/decisions/034-addressing-a-message-is-not-making-it-private.md) (privacy is `Target`; the agent-assist case) · [MESSAGE-FLOW.md](../../../guides/developer/MESSAGE-FLOW.md) 4.5 and 13.5 · [ADR-062](../../../design/decisions/062-a-message-is-a-template-stored-and-versioned-like-a-document.md) (templates)

**Site section:** Interaction layer, assistants.

---

## 1. Overview

When a person from a deployment's own team joins a customer's conversation to help them, an assist assistant reads every message and gives that person, privately, a recommended reply: the one it judges most relevant, to send as written or edit first, drawn from a stored template where one fits. Only when the request is ambiguous does it offer ranked alternatives, which the person steps through. The customer never receives a recommendation. The person always decides what is sent, and sends it as themselves. Every assist is archived, and the recommendation the person used is recorded, so the help is measured like any other turn.

## 2. Business Problem

A support person who steps into a customer's conversation has to read its history, find the answer and write it while the customer waits, and the platform's assistants either answer the customer themselves or stay out of it. Agent assist puts a drafted answer in front of the support person alone, from the same conversation and the same knowledge the room is cleared for, so they answer faster and more consistently without handing the reply to a model. Because the drafts are private by the platform, archived and measured, a deployment can see which help is used and tune it.

## 3. Personas

**Support person** (the role a conversation type assists; `support` in the field-service demo): answer the customer well and quickly, with the history and the right words in front of them.

| Use case | What they do |
|---|---|
| Get a recommended reply | Read the recommendation under the customer's latest message; use it or edit it, and step through the alternatives when the assistant found the request ambiguous |
| Ask the assistant | Open the Assist view and ask ("what did the technician find?"); the customer never sees it |
| Ignore it | Write their own reply; nothing is sent for them |

**Customer**: is answered by a person, and never sees a recommendation, a draft, or that a reply was drafted.

**Assistant builder** (the team that owns the assist assistant's version): choose its persona, model, templates and whether its help persists, and see how often its recommendations are used, and how often the first one.

| Use case | What they do |
|---|---|
| Tune the help | Edit the assist version's persona, pack and model; activate it like any version |
| Measure it | Read, per assist, the recommendations offered, the ambiguity recorded, the one used and its rank, and whether it was edited |

**Operator / privacy officer**: answer who saw a draft and where it is kept.

## 4. Functional Requirements and Acceptance Criteria

The rows are written for option A of ADR-071 (a hidden reader and a companion conversation), which the owner accepted on 2026-12-04. The notes on option B, the alternative considered, say where it would have differed.

| # | Requirement | Priority | Status | Proof |
|---|---|---|---|---|
| FR1 | A conversation type declares assist: the participant role it assists and the assistant role that assists it. With no declaration nothing changes | Table stakes | NOT BUILT | Unit test on the type validator |
| FR2 | When the first holder of the assisted role becomes a member, the assist assistant is added to the customer's conversation as a hidden member, and a companion conversation is opened at the same classification with the assist assistant and the holders as its only members; later holders join it, and the last one leaving closes it and removes the hidden member. (B: a visible member, and no companion) | Table stakes | NOT BUILT | Unit test; e2e named when built |
| FR3 | While assist is present, every message in the customer's conversation not addressed to an assistant starts an assist turn, from that conversation's channel flow; a message addressed to the room's assistant is answered by it as today, and assist reads it too. At most one assist turn runs per conversation; messages that arrive meanwhile are read by the next, and only the latest is assisted | Table stakes | NOT BUILT | Unit test on the flow's decision |
| FR4 | The assist assistant never posts in the customer's conversation: the service refuses a hidden member's post, and the platform's send seam refuses an assist role's send to any conversation but its companion. (B: the flow denies, and the send seam refuses, any assist message not targeted at a current holder) | Differentiator | NOT BUILT | Unit deny-test on the send seam; deployed deny check of the hidden post |
| FR5 | The companion conversation admits only the assist assistant and current holders of the assisted role. An add of anyone else, the customer included, is refused. (B: a private message to assist from anyone but a holder starts no turn and is recorded as refused) | Differentiator | NOT BUILT | Unit deny-test |
| FR6 | An assist carries its recommendations as data, naming the customer message it is about: each has an id, its rank, the reply text, and, when it is drawn from a stored template, the template's name and values. The client renders them in the customer view under that message, never as a message from the assistant | Table stakes | NOT BUILT | Unit test on the record tool; client unit test |
| FR6a | ONE RECOMMENDATION UNLESS THE REQUEST IS AMBIGUOUS. The assistant offers exactly one recommendation, the one it judges most relevant, unless it records the request as ambiguous, with a reason from a closed set (`unclear_request`, `several_answers_fit`, `missing_fact`); only then does it offer two or more, up to the version's `maxOptions`, ranked. The platform refuses an assist that offers alternatives without recording ambiguity, or records ambiguity with a single option | Differentiator | NOT BUILT | Unit deny-test on the record tool |
| FR6b | The client shows the first-ranked recommendation, says how many there are ("1 of 3") when there is more than one, and lets the person step up and down through them, by control and by keyboard, without leaving the composer | Table stakes | NOT BUILT | Client unit test |
| FR7 | Using a recommendation never sends anything by itself: **Use** places its text in the person's composer in the customer view, ready to send, and **Edit** places it with the cursor in it; a recommendation drawn from a template is rendered from the conversation classification's store with its values. The person sends it as their own message | Differentiator | NOT BUILT | Client unit test |
| FR8 | The support person talks to the assistant only in the Assist view, a separate view they open on purpose, whose composer says it goes to the assistant and never to the customer. A message there is answered there | Differentiator | NOT BUILT | Client unit test; e2e |
| FR9 | The message the person sends to the customer records the assist and the recommendation it came from, and whether it was edited, by id. The record is for measurement only and decides nothing | Table stakes | NOT BUILT | Unit test |
| FR10 | Each assist is persistent or not, as the assist version declares; either way the platform writes it to the archive with the turn's record, so a non-persistent assist is kept | Table stakes | NOT BUILT | Unit test on the archive write |
| FR11 | The assist assistant reads only what the conversation's classification reads, and the companion conversation is at that classification | Table stakes | NOT BUILT | Unit deny-test on its role |
| FR12 | Adding assist changes no other behavior: the one-to-one rule counts the conversation's parties, never a hidden member or an assist role | Table stakes | NOT BUILT | Unit test on `flowOwnsTheTurn` |
| FR13 | A recommendation is written in the customer's language; the panel and the Assist view's labels in the person's | Table stakes | NOT BUILT | Unit test |
| FR14 | Every assist turn is measured like any turn: model, tokens, latency, guardrail decisions, the ambiguity recorded, and the recommendation used and its rank | Table stakes | NOT BUILT | Unit test |

## 5. Non-Goals - Out of Scope

| Item | Where it is covered |
|---|---|
| Sending a reply without the person choosing to | Never: the person always sends |
| Assist reading another classification's material (the support team's internal processes in a shared conversation) | Not planned (FR11). The support person asks their own assistant in their own conversation |
| Routing a conversation to a support person | The business's own tool ([SPEC-CONVERSATION-TYPES](../conversation/SPEC-CONVERSATION-TYPES.md) non-goal) |
| The room's assistant going quiet when support joins | Already so: in a group, an assistant answers only when addressed (MESSAGE-FLOW 4.5) |

## 6. User Experience Description and Mocks

**The customer view.** Under the customer's latest message, the support person sees the assistant's recommendation, marked as only theirs. Normally there is one. When the assistant found the request ambiguous there are more, ranked, and the panel says so ("1 of 3", with the reason in a word: unclear, several fit, a fact is missing); the person steps up and down through them with the arrows or the keyboard, the most relevant first. **Use** puts the shown recommendation in the customer composer ready to send, and **Edit** puts it there with the cursor in it; one drawn from a template is filled from the template. A newer customer message replaces the panel. A non-persistent assist is gone when the conversation is reopened; a persistent one stays. The customer's own view shows the support person's message and nothing else, and no assistant in its member list beyond the room's own.

**The Assist view.** A separate tab beside the customer conversation, which the support person opens on purpose to talk to the assistant ("what did the technician find?", "draft something shorter"). Its header and composer say, in the person's language, that it goes to the assistant and the customer does not see it. It holds the whole assist history for this customer conversation.

```
 [ Edge Gateway offline ]  [ Assist ]          <- two tabs, one customer conversation
+----------------------------------------------------------+
| Customer: my gateway still shows E101                    |
|  ┌ Recommended (only you see this)   ▲ 1 of 2 ▼  several fit ┐
|  │ "Thanks. E101 means the main connection is lost.  │ |
|  │  Can you check the cable in U1 is pushed in?"     │ |
|  │                              [Use]   [Edit]       │ |
|  └───────────────────────────────────────────────────┘ |
| [ to the customer                              ] [Send] |
+----------------------------------------------------------+

 [ Edge Gateway offline ]  [*Assist*]
+----------------------------------------------------------+
| Only you and the assistant see this. Not the customer.   |
| You: what did the technician find?                       |
| Assistant: E101 at 10:40; the U1 cable was pushed in.   |
| [ to the assistant                             ] [Send] |
+----------------------------------------------------------+
```

Under option B there is no Assist tab: the support person addresses the assistant with a private message in the customer conversation.

## 7. Related Documents

- [DESIGN-AGENT-ASSIST.md](./DESIGN-AGENT-ASSIST.md): the flow, the send guard, the record and the archive.
- [ADR-071](../../../design/decisions/071-agent-assist-is-a-second-assistant-that-speaks-only-to-the-person-it-assists.md): why a second assistant.
