---
title: "ADR-072: A conversation is created already tagged, by its classification's own creator"
status: "Proposed 2026-12-10. NOT BUILT. Recommended, and deferred by the owner on 2026-12-10 so the current release is not held; the race it closes is tracked as OPEN-ITEMS V-1."
date: 2026-12-10
related:
  - "../../overview/OPEN-ITEMS.md"
  - "../../overview/TENETS.md"
  - "../../guides/developer/METADATA-AND-TAGS.md"
  - "../../specs/interaction/conversation/DESIGN-PROCESSES.md"
  - "../../specs/interaction/conversation/SPEC-CONVERSATION-TYPES.md"
  - "./045-a-refusal-from-the-classification-boundary-ends-the-turn.md"
  - "./061-a-welcome-is-a-workflow-an-event-starts.md"
---

# ADR-072: A conversation is created already tagged, by its classification's own creator

## Status

Proposed 2026-12-10. NOT BUILT. This record states the recommended fix for OPEN-ITEMS V-1 and the options rejected. The owner deferred the build on 2026-12-10 so the current release is not held, and asked that the fix be documented and the recommendation recorded.

## Context

Every creator creates a conversation untagged and then tags it in a second call (`createConversationCore`, `backend/lambda/src/lib/channel-creation.ts`). The split exists so that no creator holds a tag grant on the service admin. A tag inside `CreateChannel` also authorizes `chime:TagResource` against the bearer and the app instance, and the service admin, `agent-echelon-admin`, carries no tags. A creator allowed to tag it at creation can tag it alone, with its own classification, and so make a bearer that classification's roles admit.

The split has a cost. For up to about four minutes after creation, the Amazon Chime SDK sometimes authorizes a call on the new conversation against no tags. Every grant conditioned on `aws:ResourceTag/classification` then refuses it, with "no identity-based policy allows".

```mermaid
sequenceDiagram
  participant C as Creator (service admin bearer)
  participant M as Amazon Chime SDK
  participant W as Workflow or assistant
  C->>M: CreateChannel (no tags)
  C->>M: TagResource classification, audience, type
  C->>M: add members, then the creator leaves
  W->>M: ListChannelMemberships, SendChannelMessage, ...
  M-->>W: refused for up to ~4 minutes, sometimes
```

Evidence on dev, 2026-12-08 to 2026-12-10: 33 refusals, each 1 to 245 seconds after its conversation's creation. All were on typed conversations (checkout incidents and customer messaging), which a workflow acts on within seconds of opening. They came from the workflows router, the Ops assistant and the Advisor assistant, on member reads, sends, edits, history reads and renames. Calls in the same window often succeed, and one conversation was refused again 88 seconds after its first refusal. A person's own conversation takes the same path, but nothing acts on it in its first minutes.

What a person sees: now and then, in a new conversation's first few minutes, a workflow message is not posted, a turn has no history, the router ends a turn as refused by the boundary (ADR-045), or the title rename is skipped.

## Decision (recommended)

**Each classification creates its conversations as a creator user of its own: an AppInstanceUser that is an app instance admin and carries `classification=<its classification>` and that classification's `audience`. `CreateChannel` carries every tag, so a conversation never exists untagged.**

```mermaid
sequenceDiagram
  participant C as Creator role (classification X)
  participant U as Creator user X (tagged classification=X)
  participant M as Amazon Chime SDK
  C->>M: CreateChannel as U, Tags: classification=X, audience, type, primary
  Note over M: TagResource checked on the channel, on U and on the app instance
  C->>M: expiration, flow, members and moderators, as U
  C->>M: creator user X drops its moderator role and leaves (adminLeaves)
```

- **The creator user takes the service admin's place in creation, step for step.** Today every creation step bears the service admin (`creatorBearer`, and `addBearer = creatorBearer` in `channel-creation.ts`): the create, expiration, the channel flow, every member and moderator add, the delete of a conversation whose setup failed, and the leave. Under this decision each bears the classification's creator user instead, so the steps and their order are unchanged.
- **The creator user is an app instance admin, as the service admin is.** That is the role every step above is known to work under. The admin power is bounded by IAM in two layers: only the classification's creator role can bear the user, by its exact ARN, and every grant that role holds requires a channel tagged with its own classification.
- **The bearer leg changes nothing.** The creator role's tag grant on its creator user requires `aws:ResourceTag/classification` and `aws:RequestTag/classification` both to equal its own value. Stamping a user with the value it already holds is a no-op, and every other value is refused. This is the rule a creator bearing its own bot already uses (`tagOnCreateStatements`, the `OnBearerBotOfThatClassification` leg).
- **The shared service admin gains no tag grant.** It stays untagged, and keeps the work it does after creation: invitations, removals and the other lifecycle calls that bear it today.
- **The creator user leaves, as the service admin does today.** A channel's creator becomes a member. `createConversationCore` removes it once the members are added (`adminLeaves`), so membership, member counts and welcome flows are as they are now.
- **The create still pins the type.** `creatorTypeBounds` moves back from `TagResource` to `CreateChannel` with the request tags, and `ChannelTypeIsSetOnlyAtCreation` is unchanged.

### Why not the classification's bot

A bot that creates a conversation is its member from creation. It cannot leave, because it is the conversation's assistant, so it is in the room before the people are added and before the welcome runs (ADR-061). The welcome would then greet an empty room or not fire. A creator user is not an assistant: it leaves once the members are added, as the service admin does, and no welcome is tied to it.

### Open question: an ordinary user as the creator

An AppInstanceUser that is not an app instance admin would hold less Amazon Chime SDK power. The API reference states a caller rule only for attaching a flow and for adding members to a restricted channel (administrators or moderators). It states none for making a moderator, setting expiration, deleting the channel, or a moderator dropping its own role and leaving, and it does not say that a channel's creator becomes its moderator. **OPEN:** the build measures each of those steps on dev with an ordinary creator user before choosing it over an admin.

## Handoffs across classifications

The owner asked that the fix be checked against handoffs across classifications. It changes nothing in a hand-off's shape, because every creator stamps exactly one classification and no principal holds two (DESIGN-PROCESSES section 5, D12):

| Creator | Classification it stamps | Where |
|---|---|---|
| A person's or a visitor's conversation | The function's own (`CREATOR_CLASSIFICATION`), never the request's | `create-conversation-at-classification.ts`, `ConversationCreator` |
| A typed conversation opened by an event, and a split | The router's own classification | `assistant-profile-stack.ts` (`TypedConversationFromEventRole`, the split role) |
| A context room | The context classification | `conversations-stack.ts` |
| A briefing | The briefing classification | `notification-stack.ts` |
| An admin notices room | The admin plane; it already creates tagged, bearing the admin assistant | `admin-services-stack.ts` |

A hand-off crosses on EventBridge as a typed record. The receiving classification's own router and creator open its conversation, so under this decision it is created by the receiving classification's creator user. A visit that becomes a person continues in the person's type at the account's classification, through that classification's creator. Each creator role names exactly one creator user by ARN, so no creator can bear another classification's creator user. The build confirms this with `deny-test-process-handoffs.mjs` and `deny-test-assistant-membership.mjs`: a creator role is refused bearing another classification's creator user, and refused tagging the shared service admin.

## What else must recognize the creator users

The service admin is recognized in several places by its exact id, and while a creator user is briefly a member each of those must recognize it too:

- `classifyPrincipal` (`backend/lambda/src/lib/principal-role.ts`) returns `admin` only for `ADMIN_USER_ID`; elsewhere `principalFromArn` would read a creator user as a person.
- `membership-audit.ts` and `analytics-aurora/kinesis-archival.ts`, which read `ADMIN_USER_ID`.
- `admin-credential-exchange.ts`, which also reads it.

One predicate, "a platform creator", replaces the exact-id comparison in each. **OPEN:** no `person-joined` consumer checks the service admin's id, so the build confirms on dev that a creator user's join and leave start no `person-joined` workflow. A creator user's id must not end in `-admin`, which marks a person's admin twin (`adminTwinIdFor`). Something like `<prefix>-creator-<classification>` fits.

## Residual risk

A tagged create still authorizes `chime:TagResource` on the app instance, so each creator role holds a tag grant there, pinned to its own requested classification. A creator role misused to stamp the app instance alone could write a `classification` onto it. A search of the CDK grants on 2026-12-10 found none that admits a principal by the app instance's tags, so this widens nobody's reach. The worst outcome is that every other classification's tagged create is refused, which is loud. **NOT BUILT:** a synth test that refuses any grant conditioned on the app instance's `classification`, so it stays harmless.

## Options considered

| Option | Result | Why |
|---|---|---|
| Untagged create, then tag (today) | Kept until this is built | The race in OPEN-ITEMS V-1 |
| Tag in the create, bearing the service admin | Rejected | Every creator could relabel the shared service admin, which the 2026-11-24 change closed |
| Tag in the create, bearing the classification's bot | Rejected | The bot is a member before the welcome and cannot leave |
| Retry a refused call on a young conversation | Rejected by the owner | Delays and errors in workflows are a usability cost |
| The creator reads once, as the classification, before handing off | Rejected | No single read is known to clear the stale authorization; a refusal recurred 88 seconds later |
| **A creator user per classification** | **Recommended** | No race, no relabel of a shared identity, membership unchanged |

## Consequences and cost

- One AppInstanceUser per classification, registered as an app instance admin at deploy and tagged with its classification and audience, beside the service admin's provisioning (`create-app-instance-admin.ts`).
- Creator grants: `CreateChannel` with `createOwnClassificationOnly` and `creatorTypeBounds`; the tag grant on the channel, on the creator user and on the app instance; the delete of an untagged channel after a failed tag call (`DeleteAnUntaggedChannel`) is no longer needed in creation, because a create either lands tagged or fails. The delete after a later setup step fails, and the delete before an archived pattern conversation is created again, stay.
- About a day of work, plus a dev deploy of every classification stack. The synth tests that require an untagged create (`only-declared-speakers-can-speak.test.ts`, `a-drift-channel-gets-its-flow.test.ts`, `a-member-side-role-never-reaches-an-outside-conversation.test.ts`, `the-upgrade-paths-are-granted-narrowly.test.ts`) and `deny-test-assistant-membership.mjs` change to require a tagged create by the classification's own creator user.
- Proof that it closes V-1: the incident-triage and pagerduty e2e phases on dev, over at least 10 typed conversations, with no classification-boundary refusal logged in the first five minutes of any of them. Today's rate is about one or two refusals an hour of activity. The e2e watchdog already fails a test on any logged error.
