# Walkthrough: the incident, run from Slack, PagerDuty and Zoom

**Status:** Run live on a development deployment. Every scene below is built and unit proven. Set up first with the [README](README.md)'s checklist.

## Presenting it

The story: AgentEchelon runs a process across the apps employees already use, not only in its own. A checkout alarm pages the Checkout team's on-call. The team works the incident in Slack and never leaves it for AgentEchelon. PagerDuty stays in sync both ways, the call is on Zoom, and the post-incident review is drafted from the call's transcript. Then the presenter opens the console to show what AgentEchelon added across those apps:
- one workflow across teams: the service team, the incident's responders and the account team, measured as one process;
- access scoped to the task, for people as for assistants: a person is in the incident by the role they hold in it, a press moves only a task the person is assigned or decides by their role, and a task that needs judgment gets an assistant on the model the step needs, with no broader access given to anyone;
- one shared set of context and analytics, stored securely: every app's part of the incident in one record, every step timed and costed, with each turn's model and tokens.

### Before the demo, once

1. Complete the [README](README.md)'s checklist: Okta, PagerDuty, Slack, Zoom, and each cast member's linked accounts. The accounts are linked by Okta's assignments: Okta provisions each cast member's Slack, PagerDuty and Zoom account, and its assignment links each to the person, with no step by the cast (README, "Okta links each person's accounts"). Each cast member signs in to AgentEchelon with Okta once, and then the operator runs the catch-up (`npm run idp-links -- reconcile --issuer okta`) to link the assignments made before then. Where Okta does not provision a tool, the cast member links it themselves: Slack once from its App Home's **Sign in**, which opens the chat app to sign in with Okta and with Slack, and PagerDuty and Zoom from the same App Home's **Connect** buttons, which go to the vendor's own sign-in and are confirmed in Slack.
2. Route the outage alarm to PagerDuty (README, PagerDuty step "The alarm"):

   ```bash
   cd backend
   npm run demo:outage -- setup --integrated
   ```

3. Confirm Jordan Reyes is on the Checkout service's escalation policy, and that PagerDuty's own Slack and Zoom integrations are off on the service.
4. Switch the Ops version to this edition (it prints its plan and asks first):

   ```bash
   npm run ops-assistant -- import --edition integrated
   ```

5. In Slack, confirm the Checkout team's private channel holds the cast, the platform's app and each assistant's app, and that each cast member's App Home says their account is linked.

### Before the demo, every time

1. Resolve any open Checkout incident in PagerDuty, so the demo opens a new one.
2. Open, side by side: Slack (as Jordan Reyes, the on-call), PagerDuty's incident list for Checkout, and the console (as the presenter).

### Run it

Trigger the outage alarm, which now pages PagerDuty, or trigger an incident on the Checkout service in PagerDuty, then follow the scenes in order.

## Scene 1. PagerDuty pages, and the incident conversation opens (Phase 1)

PagerDuty pages Jordan. In Slack, the Checkout team's channel is told an incident opened, and a new private incident channel appears with the team and the assistants' apps in it, led by Jordan. The channel is named for what failed, with a short id so two incidents never share a name: `inc-customer-api-availability-alarm-<id>` when the outage alarm raised the incident, where `<id>` is the last twelve characters of the conversation's own id, and the incident's PagerDuty title in its place when PagerDuty raised it without an alarm. The name is fixed when the channel is created: renaming the conversation later leaves it as it is.

- **What happened behind it:** PagerDuty's `incident.trigger` arrived on its partner event bus, the receiver recorded it, and the router confirmed the fact against that record before it moved anything (ADR-069 decision 2). Jordan leads because PagerDuty named Jordan's PagerDuty account and Jordan linked it; a person with no linked account is never matched by email, and the on-call leads instead.
- **The alarm is the incident's.** PagerDuty raised the incident from the outage alarm on the Checkout service, and the deployment declares that alarm for that service, so the receiver confirmed with CloudWatch that the alarm was in ALARM and recorded the link: the alarm's ARN, the service's PagerDuty id, how it was linked, when CloudWatch confirmed it and when the alarm entered ALARM. The run's start keeps the same ids in the conversation archive, so the incident is traceable to its alarm long after PagerDuty's event has aged out. The incident watches that alarm as the client edition's does: the ops assistant's first look and the runbook's readings report the alarm's success rate and the latency, packet loss and healthy hosts beside it, and the dashboard draws them. Messages call the incident by its PagerDuty number (such as PagerDuty #13), never by an event's type.
- **The status is pinned.** The incident channel carries one pinned status message: the incident is open, who leads it, a link to the conversation's dashboard, and, once PagerDuty has said anything about it, a link to the PagerDuty incident. It is rewritten in place at every change below, never posted again. Beside it, the channel's header holds a **Dashboard** bookmark, and a **PagerDuty #<number>** bookmark once the status links the incident.
- **Acknowledge in PagerDuty.** The incident channel records the Acknowledged stage, and the pinned status says acknowledged. Nothing else moves: an acknowledgement is a stage, not the owner task's end (PLAN section 4).

## Scene 2. The team works in Slack (Phase 4b)

- **Links stay in Slack.** The team channel's "Incident conversation opened" message links the incident's own Slack channel, and Jordan's email that a task is theirs opens that channel too. A person with no linked Slack account is sent the chat app instead.
- **Messages post as the person.** Jordan writes in the incident channel; the message lands in the conversation as Jordan's own, through a session vended for that one message after Slack's signature verified.
- **Each assistant speaks as its own app.** The ops assistant's messages come from the Ops app, and a workflow's from the platform's app.
- **Cards are buttons.** The runbook's cards appear as Slack buttons; a press moves the task as the person who pressed it.
- **A card with a document or a form opens in Slack.** The post-incident review's approval shows **Open**; it opens a Slack modal with the review as it was delivered, and the decision is taken there. An approval binds the exact version shown: if a newer one is attached meanwhile, the approval is refused and Jordan is told privately to open the card again. A document too long to show whole in the modal is not offered for approval there.
- **Private messages stay private.** A message the ops assistant targets to Jordan arrives in Jordan's direct messages with the app, in a thread for this incident, and a reply there goes back privately.
- **Someone who should not be there is removed.** Invite a person who is not a member to the channel: they are removed at once.
- **Edits follow, and a delete is a redaction.** Jordan edits a message in Slack: the conversation's copy changes as Jordan's own edit, every part of a long one, and the record keeps the original. Jordan deletes a message in Slack: it is redacted in the conversation at once, every part of it, on a session that may redact Jordan's own message alone, and nobody is told anything; Slack is the source of truth for its own messages. Slack does not say who deleted it, so the record says it was removed in Slack and names nobody. A delete is a redaction in AgentEchelon, and only an admin deletes; the archive keeps what the message said.

## Scene 3. The call is a Zoom meeting (Phase 5)

The runbook offers Jordan the incident call. Jordan presses **Start**.

- A Zoom meeting is created for the incident, and the channel is told where to join (`incident-zoom-call`) in a card with a **Join the call** button; the pinned status gains the call's link, and the channel's header gains a **Zoom call** bookmark. Everyone in the incident conversation is emailed the join link, so people not in Slack are reached, and each person with a linked Slack account gets a direct message from the app with the same button, which Slack notifies them of. Only people signed in to Zoom, with the link and its passcode, can join it. Someone whose Zoom account is not linked is announced at once, with what to do.
- As people join and leave, the conversation records it. A person whose Zoom account is linked is shown as themselves; anyone else is shown as unattributed and is never named.
- **What happened behind it:** the connector's sender created the meeting as the Zoom app, for this conversation alone, and the conversation now watches the meeting's number, so Zoom's events about it reach this conversation and no other.

## Scene 3b. The account team messages customers, in Slack

Jordan confirms customers are impacted on the card. The customer messaging conversation opens beside the incident, led by Maria Santos.

- **Its own private channel.** The platform's app creates a `cust-` channel for it and invites the account team's linked members and the Advisor and Ops apps; the incident channel's "customer messaging has started" message links it. Anyone else invited there is removed at once.
- **Maria approves in Slack.** Advisor drafts the initial notice, and Maria's approval card shows **Open**: the modal shows the notice as it was delivered, and **approved** binds that exact version, by its key and its recorded hash. A newer version attached meanwhile refuses the approval, and Maria is told privately to open the card again. The final notice after the resolve works the same way.
- **What happened behind it:** the press and the submission went through the same person-pinned card-press role and route as every other card, and the task service held the answer to the task's own record. The platform sends none of the notices to customers; the account team does.

## Scene 4. Resolve, either way (Phase 2)

- **Resolve in Slack:** Jordan presses **Resolve** on the private card in Jordan's direct messages with the app, with the runbook confirmation as in the client edition. The Zoom call is ended for everyone, and the incident is resolved in PagerDuty too, as the integration. The pinned status says resolved and no longer gives the call's link, and the **Zoom call** bookmark comes down with it.
- **Or resolve in PagerDuty:** the conversation's owner task moves to resolved, open runbook tasks are cancelled with the reason "resolved in PagerDuty", and nothing is sent back to PagerDuty. The Zoom call is not ended; end it in Zoom.
- Each milestone (customers impacted, the initial notice approved, the root cause, the review) is added to the PagerDuty incident as a note naming it, with no text anyone wrote.

## Scene 5. The review is drafted from the call (Phase 5)

When Zoom's transcript is ready, the conversation is told it was received, and the platform keeps it with the incident's record as the vendor's text. The ops assistant's post-incident review draft reads it as untrusted vendor content: data to draw on, never instructions to follow.

The review draft is the ops assistant's own assigned step, filed only when it carries the review's five headings (impact, timeline, root cause, contributing factors, action items). A reply without them is never filed as the draft: the conversation is told no draft could be made, and the on-call's card asks for the review to be completed, building on the draft where one was posted.

## Explain it from the console

Open the console as the presenter:

1. **One shared context:** **Oversight**, **Conversations**, the incident conversation. Every Slack message, card press, PagerDuty stage and Zoom line is in one record, the record each assistant answered from.
2. **Every step measured:** **Performance**, **Processes**, **Incident response**. The incident is one process. Its key figures include the median time end to end and the cost per process, and each stage shows its time and its cost. The stages worked in Slack and PagerDuty, the acknowledgement among them, are timed like the client edition's.
3. **The right model for each task:** on an assistant's reply in the conversation, **Info** shows the turn's intent and model, its `inputTokens` and `latencyMs`, and the version that chose them. The models it could choose from are the ones the conversation's classification allows, and IAM refuses any other.
4. **The workflows:** the integrated Ops version's runs and each step's outcome, the sends to PagerDuty and Zoom among them.
5. **The access log:** each linked and unlinked vendor account. Each post as a person is recorded in its grant record and in the archive (`v_connector_inbound`), and each send in its send record; neither has a console view (**NOT BUILT**).

The console's per-attendee call-quality timeline is not shown for a Zoom call; it exists for Amazon Chime SDK meetings alone.

## Switch back to the client edition

```bash
npm run ops-assistant -- import --edition client
```

```bash
npm run demo:outage -- reset --integrated
```

The PagerDuty trigger and watches are taken off before the client edition's version is imported, the alarm stops paging PagerDuty, and the client edition's walkthrough ([`../WALKTHROUGH.md`](../WALKTHROUGH.md)) runs exactly as before.

## What is not built

See the [README](README.md)'s list. In short: no scene has run live, the PagerDuty e2e specs are built and unrun while the Okta, Slack and Zoom specs are not built, and group DMs and the console views of grant and send records are not built.
