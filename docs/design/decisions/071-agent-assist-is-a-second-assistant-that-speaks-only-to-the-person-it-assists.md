---
title: "ADR-071: Agent assist is a second assistant that speaks only to the person it assists"
status: "Accepted 2026-12-04 (owner): option A, a hidden reader and a companion conversation, because it is the cleaner design and shows more of what the Amazon Chime SDK messaging integration provides. NOT BUILT. Owner direction 2026-12-04: a support person in a customer's conversation gets assistance as targeted messages, persistent or not, always archived, that their client turns into options to send or to seed a reply from; the assistant reads every message, and assists the support person when it is not addressed directly. Build after the field-service personas and the location store."
date: 2026-12-04
related:
  - "./034-addressing-a-message-is-not-making-it-private.md"
  - "./030-a-message-is-answered-by-the-assistant-whose-work-it-answers.md"
  - "./033-a-conversation-answers-one-turn-at-a-time.md"
  - "./062-a-message-is-a-template-stored-and-versioned-like-a-document.md"
  - "./064-a-turn-takes-its-model-from-the-intent-and-the-step-it-runs.md"
  - "../../specs/interaction/assistants/SPEC-AGENT-ASSIST.md"
  - "../../specs/interaction/assistants/DESIGN-AGENT-ASSIST.md"
  - "../../guides/developer/MESSAGE-FLOW.md"
  - "../../overview/TENETS.md"
---

# ADR-071: Agent assist is a second assistant that speaks only to the person it assists

## Status

Proposed 2026-12-04. Nothing here is built. The requirements are in [SPEC-AGENT-ASSIST.md](../../specs/interaction/assistants/SPEC-AGENT-ASSIST.md) and the mechanism in [DESIGN-AGENT-ASSIST.md](../../specs/interaction/assistants/DESIGN-AGENT-ASSIST.md).

## Context

When a customer brings support into their conversation (`/person`, the type's escalation role), a support person answers in front of the customer. The owner's direction is that the support person gets help while they do it: an assistant reads every message, and when nobody addresses it directly it gives the support person, and only them, options they can send as written or use to seed their own reply, including a stored template. The help is persistent or not, and it is archived either way.

ADR-034 already names this case (its "Agent assist" section) and settles three requirements for it: the customer must never receive the draft, so privacy is enforced by the platform and never by a client-side hide; an assistant can address one person privately; and the message is a payload for the client, not prose to display.

Four facts frame the choice:

- **A hidden member cannot speak and cannot be spoken to** (owner, 2026-12-04). An assistant added as a hidden member of the customer's conversation is invisible to the customer, but it can neither post there nor receive a message addressed to it. A visible member is in the customer's member list.
- **The channel flow sees every message, an assistant's included, and can deny one.** A bot-authored targeted message invokes the flow (measured, ADR-023 and ADR-034), and the flow already denies the battle's coordination envelopes before delivery (`callbackDeny`, `channel-flow-processor.ts`).
- **In a group conversation no assistant turn starts for an unaddressed message** (MESSAGE-FLOW 4.5, rule 4). Reading every message is a new path, whichever assistant takes it.
- **A reading turn already runs beside the conversation's answer** and records its result through a closed-field tool rather than prose (MESSAGE-FLOW 13.5, `record_reading`). Assist is the same shape.

## Decision

1. **Assist is a second assistant, a role at the conversation's own classification** (`assist`, declared like `dispatch`), not a mode of the conversation's primary. Every option below keeps this.
2. **It reads every message of the customer's conversation while a person it assists is a member**, and stops when the last one leaves. Its turn is started by that conversation's channel flow, which holds each message as it arrives.
3. **It answers only the people it assists**, and the customer's messages are input to it, never questions to it.
4. **It reads only what the conversation's classification reads**, and what it writes stays at that classification.
5. **Its output is recorded as data** (options with closed kinds, and the template each names), through a tool, and the support person's choice is recorded by the option's id.
6. **Persistence is the builder's choice on its version, and the archive does not depend on it.** The platform writes each assist to the archive with the turn's record.
7. **It speaks in a companion conversation (option A, accepted by the owner 2026-12-04)**: the cleaner design, and the one that shows more of what the Amazon Chime SDK messaging integration provides (hidden membership, a linked conversation, a separate view over it). Option B is kept below as the alternative considered.
8. **One recommendation, unless the request is ambiguous.** The assistant ranks what it offers: the one it judges most relevant comes first, and it offers alternatives only when it records that the request is ambiguous, as data with its reason. The support person's app shows the first and lets them step up and down through the rest.

### Option A: a companion conversation, in its own view (accepted)

The assist assistant is a **hidden** member of the customer's conversation, so it is in no member list the customer sees and the service itself refuses it a post there. It speaks in a **companion conversation** opened beside the customer's: the assist assistant and the people it assists, at the same classification, a type that admits nobody else. Its options are messages there, each naming the customer message it is about. The support person's chat app shows them under that message in the customer view, and the support person talks to the assistant in a separate **Assist** view they deliberately open, whose composer says it goes to the assistant and never to the customer.

- **Layer 1:** the service refuses a hidden member's post in the customer's conversation.
- **Layer 2:** the platform's send seam refuses an assist role's send to any conversation but its companion.
- **Layer 3:** the companion conversation has no customer in it, so nothing posted there can reach one.

### Option B: one conversation, the flow enforces whom it addresses

The assist assistant is a **visible** member of the customer's conversation, and a channel flow for conversations with support in them (associated when support joins) denies any message from it that is not targeted at a current holder of the assisted role. The support person asks it privately (`.Assist ...`) in the same conversation.

- **Layer 1:** the flow denies the message before delivery.
- **Layer 2:** the platform's send seam refuses the same send before it is made.

### Why A

| | A: companion conversation | B: flow-enforced, one conversation |
|---|---|---|
| The customer sees the assistant | No: hidden | Yes: in the member list |
| The support person's question to the assistant | Typed in a separate view, into a conversation the customer is not in | A private message in the customer's conversation: a missing `Target` puts the question in front of the customer (MESSAGE-FLOW 4.5a keeps it, but only after release) |
| A draft reaching the customer | Needs three independent failures | Needs both the flow and the send seam to fail |
| The one-to-one rule (4.5, rule 3) | Unchanged, if the count excludes hidden members | Must be taught to exclude assist, or adding it silences the primary |
| The flow | Unchanged in the customer's conversation, apart from starting assist turns | A second flow, swapped onto the channel when support joins and off when they leave |
| The client | A new view, and options correlated across two conversations | Options rendered in place from targeted messages |

A keeps every word between the support person and the assistant out of the customer's conversation by construction, which is the direction ADR-034's "non-negotiable" points. B is simpler for the client and stays a valid fallback if a hidden member cannot read the conversation (DESIGN-AGENT-ASSIST section 7).

## Consequences

- The conversation's primary assistant is unchanged. In a group it already answers only when addressed, so once support is in the room, an unaddressed customer message reaches assist alone.
- Two versions, two personas, two models, measured apart: assist runs on every message, so a deployment picks a fast model for it without touching what answers the customer (tenet P5, ADR-064).
- Per-message model cost while support is present, bounded by coalescing (one assist turn in flight per conversation, the latest message wins) and the deployment's budgets.
- Under A, a companion conversation per customer conversation with support in it, opened with the first holder and closed with the last.

## Alternatives considered

| Option | For | Against | Verdict |
|---|---|---|---|
| **The conversation's primary assists as well as answering** | One member, one version, the context already loaded | Its send path must allow untargeted sends to answer the customer, so "never to the customer" becomes a per-turn mode inside one identity, and a customer's prompt injection is one wrong mode away from posting a draft to the room. One persona for two audiences, measured together | Rejected: the guarantee would rest on the model, not the platform |
| **A: a hidden reader and a companion conversation** | Above | Above | Accepted (owner, 2026-12-04) |
| **B: a visible member, the flow enforcing its targets** | Above | Above | Not chosen |
| **The support assistant assists from the support team's own conversation** | No change to the customer's conversation | The customer's words carried into another classification's archive, and no link to the message an option is about | Rejected |
| **A client-side panel that calls a model directly** | Simple | No archive, no governance, no measurement, and the client holds model access. Against D2 and D7 | Rejected |
