---
title: "ADR-073: A person holds the classifications their groups clear, and each session acts in one"
status: "Proposed 2026-12-10. NOT BUILT. Amends ADR-045 (the Overlap section) and ADR-046 (what this costs). Awaiting the owner's approval."
date: 2026-12-10
related:
  - "./045-a-refusal-from-the-classification-boundary-ends-the-turn.md"
  - "./046-classifications-are-a-set-not-a-ladder.md"
  - "./042-an-assistant-acts-in-exactly-one-classification.md"
  - "./054-compute-is-per-classification-and-an-assistant-is-data.md"
  - "../../specs/interaction/governance/SPEC-CREDENTIAL-EXCHANGE.md"
  - "../../guides/user/IDENTITY-PROVIDER-GUIDE.md"
  - "../../guides/developer/HOW-TO-ADD-OR-MANAGE-A-PROFILE.md"
  - "../../../backend/lib/profile-registry.ts"
  - "../../../backend/lambda/src/credential-exchange.ts"
  - "../../../backend/lib/constructs/exchange-role.ts"
---

# ADR-073: A person holds the classifications their groups clear, and each session acts in one

## Status

Proposed 2026-12-10. **NOT BUILT.** This record finishes the set model ADR-046 began. ADR-046 made a classification's reach a set; this record makes a person's clearance a set too.

## The problem, in one example

A deployment declares `legal` and `finance` as peers, and a person belongs to both groups.

Today that person receives no credential and cannot enter any conversation, including the ones each group clears them for. `resolveHolderToken` (`backend/lib/profile-registry.ts:316`) resolves a person's groups to the one declared classification whose `grants` equal the union of what the groups clear, and returns nothing when no classification is declared with that exact set. The credential exchange then refuses with a SecurityEvent naming the groups (`backend/lambda/src/credential-exchange.ts:336`). ADR-045's Overlap section states the consequence as the deployer's maintenance rule: every combination a person can hold needs its own declared classification.

A declared combination is a full classification: its own `Assistants-<classification>` stack, profile, models, vend role and context prefix, existing only to name a union. The combinations grow with every group a deployment adds, and each one is a classification nobody holds a conversation in. Two common cases show the cost:

- **A support team** clears for every internal classification plus the shared ones its customers meet in. Today that is a classification named for the team, whose only purpose is its `grants` list.
- **An account team** works at an internal classification and also meets customers in a shared one. The team needs a second combination classification, and a third team with a different mix needs a third.

## The decision

```mermaid
flowchart LR
  subgraph IdP["Identity provider"]
    G1["group: account-team"]
    G2["group: legal"]
  end
  subgraph Clear["Held set (the union of each group's list)"]
    C1["premium"]
    C2["customer-interaction"]
    C3["legal"]
  end
  G1 --> C1
  G1 --> C2
  G2 --> C3
  CONV["Conversation<br/>tag: customer-interaction"] --> EX["Credential exchange<br/>picks the held classification<br/>whose grants reach the tag"]
  Clear --> EX
  EX --> ROLE["Vend role of ONE classification<br/>(exchange-customer-interaction)"]
  ROLE --> IAM["IAM: resource tag in that role's grants<br/>bearer = the person's own AppInstanceUser"]
```

1. **A group clears a set of classifications.** `groupClearance` maps a group to a list, as an issuer's group mapping already does. A person holds the union of their groups' lists, filtered by the classifications their issuer may grant. No declared classification has to equal that union.

   ```json
   "groupClearance": {
     "premium": "premium",
     "account-team": ["premium", "customer-interaction"],
     "support": ["basic", "standard", "premium", "shared", "field"]
   }
   ```

   A string stays valid and means a list of one, so a deployment that declares no list changes nothing.

   **A group mapped to a list is created once, by the `Identity` stack**, with no precedence, because it names no single classification. A group mapped to one classification stays where it is, created by that classification's stack (`backend/lib/constructs/clearance-groups.ts:17`). Converting a combination classification into a list group recreates the group under `Identity`, and its members are re-added from the list taken before the combination's stack is removed: removing a stack deletes its `CfnUserPoolGroup` and every membership in it.

2. **A session acts in exactly one classification, chosen from the held set.** The person side gets the rule ADR-042 gives assistants. The exchange vends the role of one held classification, through the per-classification vend roles that exist today (`exchange-role.ts`). Every IAM condition, trust pin and permissions boundary stays as it is, so no session ever spans two classifications' grants. The person side mirrors ADR-042 (tenet D9).

3. **The conversation chooses the classification; the client never asserts it.** A request that names a conversation (`channelArn`, which the exchange already accepts for narrowing at `credential-exchange.ts:310`) is vended at the held classification whose grants reach that conversation's immutable `classification` tag, preferring the one equal to it. A request that names no conversation is vended at the person's **default classification**: the declared classification whose grants equal the union of what they hold, when one is declared, so every person who resolves today resolves the same way; otherwise the held classification that covers the most of the held set, ties to declaration order. It always exists for anyone who holds anything, so a person in `legal` and `finance` signs in at whichever the deployment declares first (`ProfileRegistry.holderOf`). Among several held classifications that reach a named conversation, the exchange picks the one equal to the conversation's tag, otherwise the reaching one with the fewest grants, then declaration order: the least reach that does the job. A conversation no held classification reaches is refused, exactly as today.

   **The exchange reads the conversation's immutable tag itself** (`callerReachesConversation`, the check the dashboard vend already makes); the request names only the conversation, never a classification, so a forged request can at most name a conversation the caller is then refused. IAM then evaluates the same tag against the vended role's grants: two layers on one fact (tenet D3). **A vend that names a conversation is narrowed to that channel** for channel-resource actions, by the session policy the exchange already writes (`credential-exchange.ts:439`, tenet D4). Message delivery over `chime:Connect` follows membership, as it does today, and is not narrowed by the session: what a person receives is decided by which conversations admitted them, and admission is the check this record moves to the held set. The client acts through its default session, as today; a call the default session is refused in a conversation is retried once through a session vended for that conversation, which the exchange chooses and narrows, and the client keeps that session for the conversation. A person whose holdings one classification covers never takes the second path.

4. **A shared classification is where groups meet.** Groups interact only where their held sets reach the same shared classification. Outside classifications stay closed: no member classification grants one, and the synth validators that enforce this do not change.

5. **The conversation's classification decides what runs in it.** Models, assistants, context and guardrails come from the conversation's classification (ADR-054), never from the person. The held set decides only where the person can be.

6. **Combination classifications are retired.** A classification declared only to name a union becomes a group mapped to a list, and its stack is removed through the documented removal path (HOW-TO-ADD-OR-MANAGE-A-PROFILE section 5c).

### Why one classification per session, and not a set on the session

| Option | What changes in IAM | Failure mode of a mistake | Verdict |
|---|---|---|---|
| **A. A session per held classification** | Nothing: the existing roles, trust pins and conditions | Fails closed: a person is refused somewhere they should reach | **Chosen** |
| B. One session carrying the set, as a delimited `classification` tag matched with `StringLike` | Every `aws:PrincipalTag/classification` condition and every vend role's trust pin | Fails open: a pattern mistake reaches a classification nobody granted | Rejected |
| C. One session tag per classification (`holds-legal=true`) | Every vend role lists every classification's tag | Breaks classification independence: declaring a classification changes every role | Rejected |

Tenet D12 settles B and C: each puts several classifications' reach on one principal, which is the cross-classification principal ADR-042 refuses. Option A keeps the property SPEC-CREDENTIAL-EXCHANGE opens with: the classification is carried by which role was assumed, never by anything the caller says. The admin plane is already held beside a member classification as a flag (`AllowAdminPlaneChannelActionsWhenHeld`, `exchange-role.ts:128`); it stays a flag, because it is a plane and not a classification a conversation is tagged with.

**Listing needs no change.** Listing a person's conversations (`chime:ListChannelMembershipsForAppInstanceUser`) is granted on the person's own pinned AppInstanceUser in every member, shared and outside vend role (`exchangeVendStatements`, `exchange-role.ts:159`; the guest vend is a separate path and is unchanged), not on a classification, so a session at any held classification lists every conversation the person is a member of. Opening one then uses that conversation's session.

## What changes

| Area | Change | Where |
|---|---|---|
| Resolution | `holderOf` returns the held set; `resolveHolderToken` and `holderTokenCovers` are replaced by a reach check against the set | `backend/lib/profile-registry.ts:316-386` |
| Exchange | Picks the vend role from the conversation named in the request, or the person's own classification; refuses a conversation no held classification reaches | `backend/lambda/src/credential-exchange.ts` |
| Membership source and its readers | `PersonClearance.token` becomes the held set; its readers ask whether a conversation's classification is in it | `backend/lambda/src/lib/membership-source.ts:101` and `:356`, `conversation-management.ts:758`, `email-clearance.ts:52`, `event-named-people.ts:49`, `connector-participants.ts:134`, `typed-conversation-from-event.ts:742` |
| Membership audit | `memberClearanceOf` resolves the held set, so a person whose combination nobody declared is audited instead of skipped | `backend/lambda/src/membership-audit.ts:290` |
| Live access checks | `callerReachesConversation` and the live clearance read the held set | `backend/lambda/src/lib/conversation-access.ts:182`, `:271`, `:285` |
| Console sessions and read scope | A team member's console session and read scope are the default classification's. **OPEN:** a team member holding several classifications reads the default's scope in the console | `backend/lambda/src/admin-credential-exchange.ts:412`, `backend/lambda/src/lib/caller-scope.ts:96` |
| Application checks | Role admission, membership-group requirements, a role's sole holder, meeting hosting, the phone answerer, guest claim and bind ask "is it in the held set" rather than "is it in the token's grants" | the `grantsFor`, `holderReaches` and `callerHolderToken` callers |
| REST authorization and client events | A caller's `clearance` (`AuthContext.clearance`, set from `callerHolderToken`) becomes the held set, and its readers ask whether a classification is in it; the vend's role key and the clearance client events carry follow | `backend/lambda/src/lib/auth.ts:63` and `:322`, `tokenCallerOf` in `backend/lambda/src/lib/vend.ts:209` and `holderOfClaims` in `backend/lib/config/issuers.ts:1785`, `backend/lambda/src/client-events.ts:152` |
| Console clearance edits | Setting a single-classification group replaces the person's other single-classification group, as a tier change always has; a group that clears a list is never swept, so a tier change never removes a second classification held through a list group | `backend/lambda/src/user-management.ts:82-131`, `:208-209` and `:699` |
| Starting a conversation | The new-conversation types offered cover every held classification; the default is the person's own classification | `backend/lambda/src/create-conversation.ts`, the chat app's type picker |
| Clients | Sign in and list through the default session; a channel call refused by IAM is retried once through a session vended for that conversation, named by its ARN and never by a classification, and kept for that conversation | `frontend/packages/chat/src/services/chimeService.ts` | `frontend/packages/shared/src/services/credentialExchange.ts` and its callers |
| Config | `groupClearance` maps a group to a list. The validator refuses a list naming an unknown, outside or admin-plane classification (the existing checks compare one value with `===`, `profiles.ts:1428` and `:1485`). The issuer filter stays at `heldWithinIssuer` (`issuers.ts:1828`). `clearanceGroups()` includes list groups (`profile-registry.ts:713`). The duplicate-grant-set check (`profiles.ts:1299`) stays: it keeps the default unambiguous | `backend/lib/config/profiles.ts` |
| Recording | `userClearance` on a turn records the held set; it decides nothing, as today | the turn's analytics record |
| Audit | The clearance record names the held set, written at sign-in by one resolver, never by a per-conversation vend; each vend's log line names the classification vended | `recordClearanceDecision` in `credential-exchange.ts:412`, `membership-source.ts:92` |
| Identity tag | The AppInstanceUser's `classification` tag names the default classification and is written only when the held set changes, never by a per-conversation vend, so it does not flip between conversations | `classifyIdentity` (`credential-exchange.ts:419`, `vend.ts:405`), `user-management.ts:157-171` |

## What does not change

- An assistant acts in exactly one classification, with its own stack, models and context (ADR-042, ADR-054).
- Outside and shared audiences, and the synth checks that enforce them.
- Bearer pinning: a person's session names only their own AppInstanceUser.
- The vend roles, their trust pins and their permissions boundaries.

## Proof

Each is a refusal test; the change is not built until each refuses.

| A person holding | Is refused | Layer |
|---|---|---|
| `premium` and `customer-interaction` | a `customer` conversation | exchange and IAM |
| `premium` and `customer-interaction`, where `premium`'s grants exclude `customer-interaction` | a `customer-interaction` conversation using the `premium` session | IAM (resource tag not in the role's grants) |
| `customer-interaction` only | a `premium` conversation | exchange and IAM |
| a group mapped to a classification its issuer does not list | that classification | resolution |
| `legal` and `finance` | nothing either clears; both open, each in its own session | exchange (the case that is refused today) |
| `legal` and `finance`, signing in with no conversation named | nothing: the session is at the first declared of the two | exchange |
| a group list naming an outside, unknown or admin-plane classification | the configuration, at synth | validator |
| a member whose held set no longer reaches a conversation | staying in it: the membership audit removes them | membership audit |
| `premium`, when an operator adds `account-team` in the console | nothing: `premium` is kept beside the new group | console clearance edit |

End to end, `tests/e2e/credential-exchange.spec.ts` and `tests/e2e/a-providers-groups-give-the-access-the-guide-describes.spec.ts` keep passing, and a new `tests/e2e/a-person-holds-the-classifications-their-groups-clear.spec.ts` signs in a person holding two groups, acts in a conversation of each, is refused each by the other's session, and loses the second at the next sign-in after leaving its group. Every existing classification refusal test continues to refuse, except ADR-046's proof that holding two groups yields no token (`profile-registry.test.ts`), which this record inverts. The application checks that IAM does not back (role admission, membership groups, the phone answerer) each get a refusal test of their own, because a call site left asking for one token decides in application code alone.

## What this costs

- **A client holds more than one credential.** A person active in two classifications holds two sessions. Each is short-lived and narrowed as today.
- **Every `grantsFor` caller is re-read.** A call site still asking for the one token refuses a person it should admit. It fails closed, but on the paths only application code guards it is the regression the proof table exists to catch.
- **The refusal carries a code.** The exchange's 403 (`credential-exchange.ts:340`) is fixed English today; it gains a `code` (`NO_HELD_CLASSIFICATION`, and `NOT_REACHED` for a named conversation no held classification reaches) that the client renders from its locale files (tenets P5 and D11).
- **Advisory offers read the session's classification.** An assistant's offer to continue in another conversation (`capability-refusal.ts`) lists what the session's classification reaches, not the whole held set.
- **ADR-045's Overlap section and ADR-046's "what this costs" are superseded.** The lockout they describe stops existing; the refusal of a classification nobody declared stays.

## Order

1. This record approved.
2. Resolution and the held set, including `callerReachesConversation` and the membership source, with the refusal tests above.
3. The exchange's per-conversation vend and the client credential cache.
4. Application checks moved to the held set, each with its refusal test.
5. Combination classifications converted to group lists: list their members, deploy the list groups, remove the combination stacks, re-add the members.
6. One full suite pass, then the deploy, then every demo's end-to-end run. Done when every Proof row refuses on the deployed stack and every demo passes.

## Documents updated when built

SPEC-CREDENTIAL-EXCHANGE (overview and section 5a), IDENTITY-PROVIDER-GUIDE sections 2 and 4, SPEC-CONVERSATION-SECURITY (a person's clearance), HOW-TO-ADD-OR-MANAGE-A-PROFILE (a person in several classifications is a group list, not a declared combination), and the status lines of ADR-045 and ADR-046.
