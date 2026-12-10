# Walkthrough: a service visit the customer follows

**Status: Incomplete, not tested.** Written for Phases 0 and 1, which are built and have not run against a deployment. Later scenes are added as their phases are built ([PLAN.md](PLAN.md)).

## Presenting it

The story is one visit. Elena Vasquez, Stratum's dispatch lead, assigns a technician to a customer whose Edge Gateway is down. From then on the customer is told each stage of the visit in one conversation, and nobody types a status update: the scheduling system's events do it. The customer's conversation is one Stratum's support team is always cleared to join, and the technicians' own diagnosis stays in conversations the customer never sees.

### Before the demo, once

Follow the [README](README.md) setup: the customer pool, the Okta org, the profiles set and its deploy, the people, the dispatch assistant's version and templates, and the watch triggers.

### Before the demo, every time

```bash
cd backend && npm run demo:visit -- reset
```

Open three browser windows: the technician signed in with "Sign in with Okta", the customer signed in through the customer pool, and Noah Whitaker (support) signed in to the deployment's own pool.

## Scene 0. Two sign-ins, one platform

1. In the technician's window, sign in with Okta. The chat app opens; the technician's conversations are at "Field service" and "Shared with customers".
2. In the customer's window, sign in through the customer pool. The customer's only conversations are shared ones, and the composer says external people can see them.
3. Say what this shows: two identity providers, one AppInstanceUser each, and each person's reach is the set their issuer declares. A customer cannot open a field conversation; the server refuses it, not just the menu.

## Scene 1. The visit opens

```bash
cd backend && npm run demo:visit -- assign --assignee="okta|tech@example.com" --customer="customers|customer@example.com" --label="Edge Gateway offline"
```

1. In both windows, a conversation named "Edge Gateway offline" appears, with the dispatch assistant's first notice: the visit is booked, and who the technician is.
2. Point at the header: the badge reads "Shared with customers", and the audience label says external people can see it.
3. Say what decided who is in it: the event named the technician and the customer by field, each was admitted against the shared classification, and the technician leads it.

## Scene 2. On the way

```bash
cd backend && npm run demo:visit -- drive --speed=120
```

1. "Your technician is on the way" appears at once.
2. The route replays twenty times faster than recorded. Most readings move the ETA by a minute or two and post nothing; when traffic adds six minutes, "Your technician's arrival time has changed" appears. Say why: a notice per wobble trains a customer to ignore them.

## Scene 3. Arriving

```bash
cd backend && npm run demo:visit -- arrive
```

"Your technician has arrived" appears. The customer has seen three notices in order and nothing else.

## Scene 4. Support can always be brought in

Noah's clearance reaches every shared conversation through the `support` group, so once he is a member of the visit he reads its whole history and replies where the customer sees it. A conversation's messages are read by its members, so reaching the classification is not enough on its own: bringing support in at the customer's request, the "get a person" button, is Phase 3 (**NOT BUILT**). Until then, say what it will do and move on.
