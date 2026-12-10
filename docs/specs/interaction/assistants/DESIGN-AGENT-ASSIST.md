# DESIGN: Agent Assist

**Status:** Accepted design, NOT BUILT. Requirements: [SPEC-AGENT-ASSIST.md](./SPEC-AGENT-ASSIST.md). Decision: [ADR-071](../../../design/decisions/071-agent-assist-is-a-second-assistant-that-speaks-only-to-the-person-it-assists.md), option A (a hidden reader and a companion conversation), accepted by the owner 2026-12-04; option B, not chosen, is section 6.

**Coverage:** none - proposed; section 8 names the proof

**Related:** [MESSAGE-FLOW.md](../../../guides/developer/MESSAGE-FLOW.md) 4.5 (who answers), 13.5 (the reading turn this follows) · [ADR-034](../../../design/decisions/034-addressing-a-message-is-not-making-it-private.md) · [DESIGN-ADDING-AN-ASSISTANT-ROLE.md](./DESIGN-ADDING-AN-ASSISTANT-ROLE.md)

**Site section:** Interaction layer, assistants.

---

## Problem

When a human support agent joins a customer conversation, they need live, grounded recommendations drawn from the room's full history and cleared knowledge without handing the customer reply directly to an autonomous model or exposing internal coaching to the customer. Bolting an external assist widget onto the side breaks shared context and bypasses the platform's classification and audit controls. This design puts the assist assistant on the same control plane as a hidden reader that drafts privately in a companion conversation, keeping recommendations governed, archived, and measurable.

## 1. Shape

The customer's conversation keeps its people and its primary assistant. The assist assistant is a hidden member there: the customer never sees it, and it can neither post there nor be addressed there. It speaks in a companion conversation that holds only it and the support people, and the support person's chat app shows its recommendations in the customer view.

```mermaid
flowchart LR
  C["Customer"] -- "message" --> F["Customer conversation's channel flow"]
  S["Support person"] -- "reply, in the customer view" --> F
  F -- "addressed to the primary (4.5, unchanged)" --> P["Primary assistant: answers the room"]
  F -- "every message, while support is in (new)" --> A["Assist assistant, a hidden member: one turn in flight"]
  A -- "record_assist: ranked recommendations as data, naming the message" --> CC["Companion conversation: assist and support only"]
  S -- "questions, in the Assist view" --> CC
  CC -- "recommendations shown under the message they are about" --> V["Support person's customer view"]
  A -. "refused: hidden member, and the send seam" .-x C
  A -- "the turn's record, persistent or not" --> AR["Archive"]
```

## 2. Declaration

A conversation type names the role it assists and the assistant role that assists it, and the companion's type. The classification declares the role, as it declares `dispatch`.

```ts
// a conversation type (deploy.config.json conversationTypes)
'service-visit': {
  escalation: { role: 'support' },
  assist: { role: 'support', by: 'assist', companion: 'assist-companion' },   // NOT BUILT
}
// the companion's type: its people are the assisted role's holders and the assist assistant, and nobody else
'assist-companion': { companionOf: 'assist', admits: { participantRole: 'support' } }   // NOT BUILT
// the classification (profiles.classifications)
{ value: 'shared', roles: ['primary', 'dispatch', 'assist'] }
// the role's version: persona, pack, model, and
{ assist: { persistence: 'persistent' | 'ephemeral', maxOptions: 3, templates: ['visit-reschedule', ...] } }
```

Synth refuses an `assist.role` the type does not declare as a participant role, an `assist.by` its classification does not declare, and a companion type that admits anyone outside the assisted role.

## 3. Membership and the companion

```mermaid
sequenceDiagram
  participant Cust as Customer
  participant Rt as Router (escalation add)
  participant Ch as Customer conversation
  participant Co as Companion conversation
  Cust->>Rt: /person (or the proposal card)
  Rt->>Ch: add the support role's holders (built, WT127)
  Rt->>Ch: add the assist assistant as a HIDDEN member (new)
  Rt->>Co: open the companion with assist and the holder, linked both ways (new)
  Note over Ch,Co: each record names the other, as a transcript conversation names its meeting's
  Rt->>Co: a later holder joins the companion too
  Rt->>Co: the last holder leaves: close the companion
  Rt->>Ch: and remove the hidden member
```

- **Linked both ways**, on each conversation's record (`assistCompanion` on the customer's, `companionOf` on the companion's), claimed once so a retried add opens one companion. The meeting transcript's sub-conversation is the precedent (DESIGN-ASSISTANT-MEETINGS C.9.1).
- **The party count.** `flowOwnsTheTurn` decides a one-to-one from the member count. It counts parties: no hidden member and no assist role (SPEC FR12).

## 4. The turn

```mermaid
sequenceDiagram
  participant F as Customer conversation's flow
  participant Q as Assist lane (per customer conversation)
  participant H as Handler, as the assist assistant
  participant G as Send seam
  participant Co as Companion conversation
  F->>Q: the message id and its content (every message not from assist)
  alt an assist turn is in flight
    Q-->>Q: remember the latest id, and the running turn's end starts one more
  else idle
    Q->>H: dispatch, claim keyed by the customer conversation
  end
  H->>H: read the customer conversation as its hidden member, and the companion
  H->>H: record_assist {about, ambiguity?, recommendations[] of {id, rank, text, template?, values?}}
  H->>G: send the assist to the companion
  G-->>H: refused for any conversation but this assistant's companion
  G->>Co: the assist message, persistent or not
  H->>H: write the turn record with the recommendations to the archive
```

- **A lane of its own.** The assist claim is keyed by the customer conversation and the lane, apart from its turn lock (ADR-033), so an assist never delays the primary's answer.
- **Coalesced.** One assist turn in flight per customer conversation. Messages that arrive meanwhile are read by the next turn, which assists the latest customer message only.
- **The output contract is a tool**, as the reading's is (`record_reading`, MESSAGE-FLOW 13.5): `record_assist`, outside the profile's tool allowlist, with closed fields: `about` (the customer message), `recommendations[]` ranked from 1 (each `{ id, rank, text, template?, values? }`), and `ambiguity` (`unclear_request`, `several_answers_fit` or `missing_fact`), present only when the request is ambiguous. The model makes the judgement once and records it (tenet D11); the handler enforces its shape: no `ambiguity`, exactly one recommendation; `ambiguity`, two up to `maxOptions`, ranks 1..n with no gaps. A `template` names one of the version's declared templates, and its values are checked against the template's declared fields. Every state-changing tool is withheld.
- **No floor in prose.** A turn with no usable tool call sends nothing and records `AssistRefused` with its reason.
- **The support person's own messages** in the customer conversation are read for context and start no assist.
- **The companion is an ordinary conversation for the support person.** A question typed there is answered there by the assist assistant, as the conversation's primary; it reads the customer conversation to answer.

## 5. The send seam, the message, the archive and the choice

**The send seam.** The router speaks for an assistant through one seam (`speakingAs`, `router-notices.ts`). For an assist role it refuses a send to any conversation but the companion its customer conversation's record names. This is the platform's layer; the service's is that a hidden member cannot post; the third is that the companion holds no customer.

| Part | Where | What |
|---|---|---|
| The assist message | The companion conversation, `Persistence` from the version | `Content`: one line naming that a recommendation is attached, in the person's language. `Metadata`: `assist: { v: 1, turn, about, ambiguity?, recommendations }`, `about` being the customer message's id |
| The archive | The conversation archive, written by the platform with the turn record | The recommendations and the ambiguity recorded, the persistence, the model and the measurements. Written for every assist, so a non-persistent one, which Amazon Chime SDK never stores or streams, is kept (D7) |
| The choice | The `Metadata` of the message the person sends the customer | `fromAssist: { turn, recommendation, edited }`. Set by the client, used for measurement only, never for a decision |

**The client.** The support person's app is a member of both conversations. In the customer view it shows the companion's assist messages under the customer message each names (`about`), never as a chat bubble. It shows the first-ranked recommendation; when the assist records ambiguity it shows how many there are and the reason, and the up and down controls and keys step through them in rank order without moving focus from the composer. **Use** fills the customer composer ready to send, **Edit** fills it with the cursor in it, and a recommendation drawn from a template is rendered from the classification's store with its values. The Assist view is the companion itself, opened as a tab beside the customer conversation, with a header and composer that say it goes to the assistant and not the customer. Nothing is sent to the customer until the person sends it from the customer view.

**Language.** Options are written in the customer's language, from the customer conversation's reply-language setting (SPEC-BILINGUAL-CONVERSATIONS); the panel and the Assist view's labels are copy keys in the person's locale.

## 6. Option B, for comparison

The assist assistant is a visible member of the customer conversation. When support joins, a second channel flow is associated with that conversation; it denies any message from the assist assistant that is not targeted at a current holder of the assisted role (`callbackDeny`, as the battle's coordination envelopes are denied), and the send seam refuses the same send. Options are targeted messages in the customer conversation, and the support person asks the assistant with a private message there. No companion and no Assist view; the assistant shows in the customer's member list, and a question sent without its `Target` reaches the customer before the flow's check can keep it (MESSAGE-FLOW 4.5a).

## 7. Open questions (owner or measurement)

| Question | Recommendation |
|---|---|
| Option A or B (ADR-071) | A |
| Can a hidden member read the conversation (list and get its messages) as itself? | Measure first. If not, the flow hands each message's content to the assist turn as the reading's queue hands its messages (13.5), and the history when support joins is read from the archive by the classification's data-plane read. If neither holds, B |
| How many recommendations per assist | One, unless the assistant records ambiguity; then up to the version's `maxOptions` (default three) |
| Whether assist also suggests a next step that is not a reply (open a callback, bring in a technician) | Not in this design: a recommendation is a reply. A next action is a proposal, a later addition |

## 8. Build order and proof

1. The type, companion type and role declarations, with synth refusals. Unit tests.
2. Measure a hidden `AppInstanceBot` reading its conversation, and that its post is refused. Record the result in section 7.
3. The party count in `flowOwnsTheTurn`. Unit test: a one-to-one with a hidden member added is still answered.
4. Membership: the hidden member and the companion with the first holder, the companion closed with the last. Unit tests on the creator's add and revocation, and a deny-test that the companion refuses the customer.
5. The send seam. Unit deny-tests: the customer conversation, another companion, any other conversation.
6. The assist lane, its claim and coalescing, and the handler path with `record_assist`. Unit tests, and a test that refuses prose as a recommendation, and deny-tests for alternatives without ambiguity and ambiguity with one recommendation.
7. The archive write, persistent and not. Unit test.
8. The chat app: the recommendation under its message in the customer view, stepping through ranked alternatives, the composer fill with `fromAssist`, and the Assist tab with its labels. Client unit tests.
9. The field-service demo's `assist-shared` role, its version and the companion type, and an e2e: a customer's message in an escalated visit shows the support person a recommendation, the customer's session receives none and lists no assist member, and the sent reply records the option.
