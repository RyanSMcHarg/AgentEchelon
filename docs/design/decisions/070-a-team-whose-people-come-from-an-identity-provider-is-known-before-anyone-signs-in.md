---
title: "ADR-070: A team whose people come from an identity provider is known before anyone signs in"
status: "Proposed 2026-12-01. Decision 3 is built 2026-12-01 and proven by unit tests. Decision 0 (SCIM, chosen by the owner over the mirror) is IN PROGRESS; decision 4 is NOT BUILT. Owner direction: build it, and treat directory-driven onboarding as a selling point (the same person driven across the tools they already use)."
date: 2026-12-01
related:
  - "./069-a-connector-fact-moves-only-the-run-its-reference-names-and-a-workflow-sends-out-only-a-declared-typed-event.md"
  - "../../specs/communication/SPEC-CONNECTORS.md"
  - "../../specs/interaction/governance/IDENTITY-AND-ACCESS-MODEL.md"
  - "../../guides/user/IDENTITY-PROVIDER-GUIDE.md"
  - "../../overview/TENETS.md"
  - "../../../backend/lambda/src/typed-conversation-from-event.ts"
  - "../../../backend/lambda/src/lib/membership-source.ts"
  - "../../../backend/lambda/src/lib/issuer-seams.ts"
  - "../../../backend/lambda/src/lib/claims-directory.ts"
  - "../../../backend/lambda/src/lib/idp-provisioning/okta.ts"
  - "../../../backend/lib/constructs/idp-account-linker.ts"
  - "../../../backend/lib/config/idp-provisioning.ts"
---

# ADR-070: A team whose people come from an identity provider is known before anyone signs in

## Status

**Proposed (2026-12-01).** Decision 3 is built and proven by unit tests. Decisions 1, 2 and 4 are **NOT BUILT**; each says so where it is described. The owner asked for this to be written and built after the integrated edition's first switch on dev could not open its team conversation.

## Context

A team conversation (`checkout-team`) is a standing room whose people are a group (`checkout`) and whose lead is the single holder of a role (`on-call:checkout`, from the group `checkout-on-call`). The typed creator (`typed-conversation-from-event.ts`) opens it the first time only with that lead, who must also be in the room's allowed set (`soleHolderOf`, `resolveAllowedSet`).

Both answers come from the issuer's **directory**. The deployment's own Cognito pool lists a group's members, so the rule holds there. An OIDC issuer read as a `claims` directory (`issuer-seams.ts`, `claimsAdapter`) knows a person only from the token they presented at their last sign-in: it lists no group, and a person who has never signed in does not exist to it. So:

- **The room cannot open.** On dev, 2026-12-01, the edition switch's first attach was refused: `the "on-call:checkout" role has 0 holders where this room's lead must be one`. People are placed at their sign-in, but only into a room that already stands, so the first open waits for something that cannot happen.
- **Nobody who has not signed in is reached.** A person paged by PagerDuty who has never signed in to AgentEchelon has no identity here, so they are added to nothing and told nothing.
- **The tests did not see it**, because every team-room test uses the Cognito pool, which lists group members.

The question is where an identity-provider team's people come from, at the moment they are needed, without a sign-in.

## Decision

### 0. The identity provider pushes its people and groups over SCIM (owner decision 2026-12-01; IN PROGRESS)

**Decisions 1 and 2 are carried by SCIM 2.0 rather than a mirror the platform pulls.** The owner chose it over the mirror: the provider pushes every change as it happens, the platform holds no credential that reads the company's directory, deprovisioning reaches it at once, and every major provider speaks it (Okta, Microsoft Entra ID, OneLogin, Ping).

- **The receiver.** `/scim/v2/{issuer}/Users` and `/Groups` (the subset a provider's provisioning uses: create, read, filter by `userName` or `displayName`, replace, patch, deactivate, and group membership patches) and `ServiceProviderConfig`, on the person API with no JWT authorizer: the function verifies a bearer token the provider holds, compared in constant time against `<instance>/idp/<issuer id>/scim-token`, its one holder. An issuer that declares `provisioning: 'scim'` and `directory: 'scim'` is the only one it serves.
- **A person is the provider's own id.** A user's `externalId` must carry the provider's user id, the value its OIDC token carries as `sub` (Okta: map `externalId` from `user.getInternalProperty("id")`). The receiver admits that subject before any sign-in (`admitBeforeSignIn` in `person-identity.ts`, the function the deployment's own app's sign-up already uses, DESIGN-EVENT-TARGETS section 14.5), so the person exists at assignment, their later sign-in resolves to them, and they stay new until that first sign-in. A user with no `externalId` is refused: the platform never matches a person by address or name.
- **The store.** User rows (subject, `active`, name, address) and group rows (display name, members), written by the receiver alone. Only the groups the issuer's clearance map names are kept; any other pushed group is accepted and stored by name alone with no members, so the provider's push succeeds and nothing unmapped is held.
- **The directory reads it** (`directory: 'scim'`): a group's members are the subjects of the pushed groups its clearance map translates to it, a person's clearance is their pushed groups translated and bounded by the issuer, and a deactivated user is disabled. So the clearance is determined offline, which is what the integrated edition was blocked on.
- **A change moves rooms at once.** A group membership patch or a deactivation emits a directory-changed event that starts the group membership reconcile for the AgentEchelon groups it touched, as a Cognito group change does today (tenet D6, the daily reconcile its backstop).

Decision 1's mirror and decision 2's admission are superseded by this section; their text stays below for the reasoning, and neither is built as written.

### 1. An identity provider's groups are mirrored by the one holder of its API client (SUPERSEDED by decision 0)

An issuer that declares a **directory mirror** has its group memberships and user lifecycle read from the provider by the identity provider's account linker (`idp-account-linker.ts`), the one function that already holds the provider's API client (`<instance>/idp/<issuer id>/api-client`). It writes `(issuer, group) -> subject` rows and each subject's status to a store of its own, and that issuer's directory adapter reads them: `usersInGroup` and `record` (account state) from the mirror, `contactOf` as today.

- **Event-driven, with a sweep behind it (tenet D6).** The provider's own events move a row (Okta's System Log: `group.user_membership.add`, `group.user_membership.remove`, and the user lifecycle events the linker already takes), and a scheduled catch-up lists each mapped group's members (`GET /api/v1/groups/{id}/users`) to correct a dropped event. The sweep is the backstop, never the primary path.
- **Mapped groups alone.** Only the groups the issuer's clearance map names are mirrored. Nothing else of the provider is read or stored.
- **One holder.** No other function holds the API client. Every directory reader reads the mirror, under its own read grant, so a reader that is compromised learns membership and nothing it could act with at the provider.
- **A mirror is evidence of membership, never a grant.** Clearance stays what it is: a person's classification comes from the token at the credential exchange. The mirror says who belongs to a group, so a room can be made and its people placed; it vends nothing.

The provider's API app needs the read scopes for users and groups (`okta.users.read`, `okta.groups.read`, `okta.apps.read`), which a deployment that uses Okta's API service apps already has. A deployment whose provider has no such API keeps the `claims` behavior, and decision 3 is what keeps it working.

### 2. A mapped person who has never signed in is admitted from the directory (carried by decision 0's receiver)

Where a mirrored user is assigned the issuer's app and holds a mapped group, the linker admits them as the credential exchange would at a first sign-in (`provisioning: on-first-sign-in`): their person is created and their subject attached, and their groups place them. They can then be added to a room and told something before they ever sign in, at the contact the provider holds. This is the platform's form of SCIM onboarding, driven by the provider's own assignment, with no sign-up in the chat app. A person unassigned or deactivated at the provider is removed from every room that group placed them in, as an unlink is today.

**It is what makes the notification path reach everyone.** Email and SMS notices go to a person AgentEchelon knows; a person paged who has never signed in has no person here, so nothing reaches them and they are added to nothing. Admitted from the directory, they are known, and their address and phone come from the provider's profile, so the incident's email reaches them before they ever open the chat app.

**A notice is a delivery of the conversation's own message, never a message beside it.** The notification bridge emails or texts a member a message the conversation already holds, so what each person was told, when and over which channel is in the conversation and its archive, and a reply by text or email comes back into the same conversation as a relayed turn. That holds only for a member, which is why the person must be admitted and added, not reached at an address the platform does not know: a notice sent to an unknown address would leave the conversation's record, and nothing would track it.

**OPEN (owner decision): SMS consent for a person who never signed in.** Today a person turns on texts and calls in the chat app's account settings, which is their own consent. A person admitted from the directory has given none, so they are emailed, and texted only once one of these is decided: the person's own opt-in (a reply to the first email or text), or the organization's consent, recorded as the organization's and shown to the person, where the jurisdiction allows it. Until then, no text goes to a person who has not opted in.

### 3. A team room opens without a lead when its lead cannot be named (BUILT 2026-12-01)

A team conversation is a standing room: its lead matters to an incident, not to the room. When the lead role has no single holder and the room does not yet stand, the room is opened with its assistants and the people its directory can list, and without a lead, rather than refused. A room that stands is completed the same way, as it already was (`completeTeamRoomWithoutLead`). An incident opened from it still needs its own lead (decision 4), and refuses without one, saying why.

This is what keeps a `claims` issuer working without decision 1, and what keeps a mirror's gap from blocking anything.

### 4. An incident's lead is whoever the system of record says is on call (NOT BUILT)

The lead of an incident conversation is, in order:

1. the person the vendor paged, where the fact names one (built: ADR-069, the paged responder);
2. else the person the vendor says is on call now for the connector's escalation policy (PagerDuty: `GET /oncalls?escalation_policy_ids=`), read by the connector's sender (the one holder of its service secret) through a read op on its `router` alias, and mapped to a person only through the person's linked account (`Identities`), never by address;
3. else the single holder of the on-call group, where the directory can name one (decision 1);
4. else the incident opens led by the team, and says so in the conversation.

Slack has no on-call of its own: an on-call user group there is kept by PagerDuty's own Slack integration, which the integrated edition turns off so that AgentEchelon is the hub. So PagerDuty is the one source, and the identity integration is what lets its answer name the same person AgentEchelon, Slack and Zoom know.

## Consequences

- **The integrated edition's team room opens on its first switch** (decision 3), and its people join at sign-in until decision 1 lists them in advance.
- **The selling point is explicit:** the identity provider says who someone is and which teams they are in, the system of record says who is on call, and the platform acts for that one person in each tool they already use, with nothing kept by hand.
- **New stores and grants** (decision 1): a mirror store, the linker's write to it, each directory reader's read of it, and a deny test that a reader cannot write it and the linker cannot vend.
- **A new connector read** (decision 4): the sender's `on-call` op, behind the same alias and the same deny tests as its writes.
- **Tests owed:** a team room opened from a `claims` issuer (decision 3), a mirror that lists a group and refuses an unmapped one (decision 1), a never-signed-in person admitted and placed (decision 2), and each step of the lead order (decision 4). The team-room tests must stop relying on the Cognito pool alone.

## Alternatives considered

- **Give every directory reader the provider's API client.** Refused: one secret, many holders, against "every secret has one holder", and a turn role would hold a credential to the company's directory.
- **Ask the provider live at every read.** Refused as the primary path: it puts the provider's latency and limits on every turn, and an outage there stops the platform. The mirror's sweep is the live read, off the turn path.
- **Keep the lead rule and seed the on-call by hand.** Refused: it is the second copy the system of record already owns, and it goes stale at the first handoff.
