# DESIGN: Connector Person Messages

**Status:** Proposed. The owner's decision (2026-11-23, section 9) splits connectors by assurance: a vendor-authenticated account posts as the person through a vended per-message session (option B), and texts, calls and email replies keep the relay with its attribution fixed (option A'). Option B is not built. The relay is built (`backend/lambda/src/lib/relayed-message.ts`), and so is the step-up (section 7), not deployed.

**Coverage:** none in the e2e suite; the step-up's deny tests of section 8 are unit and synth tests (section 7), and option B's are not built

**Related:** [SPEC-CREDENTIAL-EXCHANGE.md](./SPEC-CREDENTIAL-EXCHANGE.md) (the person vend, its session tags and the trusted-issuer exchange) · [DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION.md](../assistants/DESIGN-SEPARATE-ASSISTANTS-AND-DELEGATION.md) (the assistant vend this design mirrors) · [DESIGN-ASSISTANT-MEETINGS.md](../assistants/DESIGN-ASSISTANT-MEETINGS.md) (C.9.1, the transcript conversation) · [LATENCY-TARGETS.md](../../../guides/developer/LATENCY-TARGETS.md) (the turn legs section 4 extends) · [TENETS.md](../../../overview/TENETS.md) (D1, D3, D4, D7, D8, D12, D14)

**Site section:** Interaction layer, governance.

---

## 1. Problem

A person who answers from Slack, a text or an email reply expects that answer to be theirs: shown under their name, answered as their turn, exported, erased and moderated as their message. Today the classification's relay (`ae-transcriber-<classification>`) posts it with `relayed: { speaker, via }` metadata. The channel flow already follows the person for addressing, the turn lock, intake and fan-out. The gaps are narrower:

- **Analytics.** `person_id` is `NULL` for a relayed message, because the sender is the relay (`backend/lambda/src/lib/principal-role.ts:66`, `backend/lambda/src/analytics-aurora/kinesis-archival.ts:1149`).
- **Offboarding and export.** Ordinary messages are kept for everyone (`PERSON_KEPT_TABLES`, `backend/lambda/src/analytics-aurora/person-erasure.ts`). Only the upgrade-source erasure, `followUpgradeTags` (`backend/lambda/src/lib/offboarding.ts:406`), and export for upgrade sources key on the sender, and there a relayed message is missed.

The relay fix, A', is two changes: archival attributes a relayed message to its speaker, and the upgrade-source erasure and export match the relayed speaker. Another agent is building both on this branch.

## 2. What exists

**The assistant vend** (`backend/lambda/src/assistant-vend.ts`) is the pattern option B copies: it resolves the assistant from its own records, never the caller (`:104-140`), and never puts a credential in an asynchronous event (`:25-27`).

**The person vend** (`backend/lambda/src/credential-exchange.ts:446-466`) assumes the classification's vend role with a `person` tag the role pins as the bearer, narrowed by a session policy. Only the exchange's role may assume it (`backend/lib/constructs/exchange-role.ts`). No role can bear any person.

**The relay path.** An ingress verifies the vendor (Twilio's HMAC-SHA1 with the account auth token, `backend/lambda/src/lib/telephony/twilio-signature.ts`; an email's reply token, DMARC alignment and the issuer's address, `backend/lambda/src/email-reply.ts:1-25`), resolves the person from a verified record and posts with `postRelayed` (`relayed-message.ts:101`). The channel flow re-reads membership and clearance and treats an `sms` or `email` relay as the person's turn (`relayedTurnOf`, `relayed-message.ts:143`). The fan-out notifies as the person (`notify-on-delivery.ts:191-200`), history reads it as the person (`asItsPerson`, `turn-history.ts:63`), and analytics records `messages.relayed_via` (migration 108).

**Each relay poster reaches one classification (decided 2026-11-24; tenets D3 and D12, ADR-042, ADR-054).** A relayed post is checked twice: by the code that verified the vendor, and by IAM on a principal that can reach only the conversation's own classification. The relay principal is pinned the way the platform pins every other principal, one per classification, never by a session tag on one shared role:
- **An email reply** (`email-reply.ts`) parses internet mail, so its function's own role sends nothing. Each reply is posted on a session of the reply poster role of the conversation's classification (`EmailReplyRelayPoster-<classification>`, `backend/lib/stacks/notification-stack.ts`), which trusts the poster's role alone, sends only into a conversation tagged with its own classification bearing that classification's relay, and carries a boundary of exactly that. The session policy names the one conversation the verified reply token names. A parsing defect that picks another conversation is refused by the session; one that picks another classification is refused by the role. Verified by: `backend/test/lib/email-reply-tokens.test.ts` (synth: each role posts into its own classification and is refused, by IAM evaluation, into every other classification, bearing another relay, or bearing a person). Deployed: `backend/scripts/deny-test-email-reply-poster.mjs`, **UNPROVEN, awaiting deploy**.
- **A text or a call** is posted by the Twilio ingress of the connector that carries one classification, under a boundary that allows that classification's relay into that classification's conversations alone (`TwilioIngressBoundary-<connector>`, `backend/lib/stacks/connectors-stack.ts`), and the notification bridge's relay grant is the connector's classification alone. Both already have this shape.
- **What the relay cannot pin** is which member it names as the speaker: that is the verified record's (the reply token, the SMS route, the call leg), read server-side, with the member's live membership and clearance re-checked by the poster and again by the channel flow.

**What the Amazon Chime SDK offers.** `SendChannelMessage` takes a mandatory `ChimeBearer`, "the ARN of the AppInstanceUser or AppInstanceBot that makes the API call" (API reference, verified 2026-11-23). There is no on-behalf-of field, and a flow's callback carries no sender, so posting as a person is an IAM question: which principal may bear that person's ARN.

## 3. Options

| | D1 | D3 two layers | D4 | D7 one record | Latency | Blast radius if the connector is compromised | Audit | Moderation, offboarding, analytics | Complexity |
|---|---|---|---|---|---|---|---|---|---|
| **A. Relay + attribution** | holds: no role bears a person | ingress check + flow re-check | no grant | sender is the relay | baseline | any words as any member of any conversation its relay is in | log lines | `person_id` NULL; upgrade-source erasure misses it | every reader knows `relayed` |
| **A'. Relay, attribution fixed** (texts, calls, email; decided) | holds | as A | as A | relay sender, person keyed by archival | as A | as A; decisions need a step-up (section 7) | as A | person keyed natively | two changes (section 1) |
| **B. Vended per-message session** (vendor-authenticated accounts; decided) | holds: session bears one person, one conversation | vend verifies raw evidence + IAM pin (section 6.3) | narrowed, recorded grant | sender is the person | ack unchanged; post async (section 4) | nobody: it holds no signing secret | grant row per message | native | four pieces per vendor |
| **C. Standing delegation at link time** | breaks | one layer | standing | person | lowest | every linked person | weak | native | token store |
| **D. Amazon Chime SDK on-behalf-of** | does not exist (section 2) | | | | | | | | |
| **E. B with a cached session** | as B | as B | as B | as B | STS once per 15 min | as B, plus the cache window | as B | as B | rejected (section 4) |
| **F. A connector alias user** per person | holds | as B | as B | a second identity | as B | as B | as B | breaks D14 | duplication |

The split follows how strongly the vendor proves the sender. A signed workspace authenticates the account, so its evidence stands for the person. An SMS `From` or caller id can be spoofed and an email forwarded, so their words enter on the relay and their decisions need a step-up.

```mermaid
sequenceDiagram
  participant V as Vendor (Slack)
  participant C as Connector ingress
  participant Q as SQS
  participant P as Connector person vend (per classification)
  participant X as Extractor (no grants)
  participant I as Identities + directory
  participant G as Grant table
  participant S as STS
  participant K as Amazon Chime SDK channel
  participant A as Archival
  V->>C: signed delivery
  C->>C: size, rate, replay claim, kill switch (no secret)
  C-->>V: 200 acknowledgment (under 3 s)
  C->>Q: { connectorId, raw bytes, signed headers }
  Q->>P: deliver
  P->>P: verify signature over the raw bytes
  P->>X: raw body
  X-->>P: text only
  P->>I: person and conversation from signed fields, a member now, cleared now
  P->>G: conditional put on the message key (person, conversation, evidence id, instants)
  P->>S: AssumeRole, tags person, classification, conversation, via
  S-->>P: 15-minute session: SendChannelMessage only
  P->>K: SendChannelMessage bearing the person, Metadata via + assurance
  P->>G: record MessageId
  K->>A: the person's message, and archival reads the grant
```

## 4. Latency

All figures are **ESTIMATES** from typical AWS behavior in one region, not measurements of this deployment.

| Hop | p50 | p99 | Paid by A | Paid by B |
|---|---|---|---|---|
| STS `AssumeRole` (regional endpoint) | 20 to 50 ms | 150 to 300 ms | no | every message |
| SQS send + Lambda event source delivery | 20 to 100 ms | 500 ms | no | yes, after the acknowledgment |
| DynamoDB grant conditional put and update | 3 to 8 ms each | 20 ms | no | yes |
| `DescribeChannelMembership` | 30 to 80 ms | 200 ms | twice (ingress, flow) | once (vend) |
| Clearance through the issuers (`personReaches`) | 30 to 150 ms | 400 ms | twice for email | once (vend) |

**The asynchronous split.** The connector acknowledges the vendor right after its replay claim, so Slack's 3 s deadline covers only the ingress. The vend then runs from SQS, chosen over an asynchronous invoke because its backlog depth is a metric and an unpostable message lands in a dead-letter queue the console shows. The event carries raw evidence, never a credential. The post lands about 100 to 300 ms after the acknowledgment at p50 (ESTIMATE), plus up to 1 s on a cold start. TTFF (`LATENCY-TARGETS.md`) is unaffected, since its clock starts at the post.

**Order within a conversation.** The queue is an SQS FIFO queue whose message group id is the conversation's channel id, so one conversation's messages post in the order the connector received them, and different conversations post in parallel. The deduplication id is the replay key (Slack's `event_id`, or a button press's action timestamp plus trigger id), so a redelivery inside the five-minute FIFO window is dropped by the queue as well as by the grant's conditional put. A message the vend cannot post moves to the dead-letter queue after its retries instead of holding its group, so one bad message delays its conversation by the retry budget at most and never blocks it. Messages from different people in one conversation are still each verified and posted under their own person session; the group orders them and shares nothing else. The cost is FIFO throughput per group (one in-flight message per conversation), which a single conversation's human typing rate does not approach. Simultaneous speech in a meeting or call is not on this path: each speaker's audio is transcribed on its own stream and posted by the transcriber in timestamp order (DESIGN-ASSISTANT-MEETINGS C.9.1).

**No cache.** STS `AssumeRole` allows 600 requests per second per account per Region (verified 2026-11-23). At 50 connector messages a second, an uncached vend uses about 8% of it, so every message mints its own session and there is no cache key or invalidation to get wrong.

### 4.1 How the inbound leg is represented in analytics

Every connector turn is measured as legs of one turn, never as an unexplained bucket.

| Instant (`turn_events.kind = 'connector_step'`) | Clock | Source |
|---|---|---|
| `vendor_sent` | vendor | Slack `X-Slack-Request-Timestamp` and `event_time`; SES `mail.timestamp`, never the `Date` header; Twilio: none in the inbound webhook (**OPEN**: unverified), so `NULL` by declaration |
| `ingress_received`, `acknowledged` | server | the ingress |
| `vend_started`, `evidence_verified`, `session_ready` (B) or `relay_checked` (A') | server | the vend or the relay |
| `posted` | Amazon Chime SDK | the message's `CreatedTimestamp` |

**The grant record is the authority.** The vend writes the instants on the grant record. The vend also writes `via` and an assurance level (`vendor-signed`, `relayed`, `stepped-up`) into the message's `Metadata`, as a display hint for the chat app only: a member can write `Metadata` on their own message, so analytics never reads it as fact.

**Archival reads the grant.** The vend learns the `MessageId` only after posting, so a write keyed by it races archival. Archival (`kinesis-archival.ts`) therefore looks up the grant for every person message carrying a `via` hint, with a bounded retry (three tries over about 2 s), and writes the instants as `turn_events` rows; a hint with no grant is an ordinary message. Riding the instants on the response, as `flow_received` does (migration 090), would lose every connector message that starts no turn. A migration adds `messages.connector_id` and `messages.assurance`, and a view, `v_connector_inbound`, deriving each leg; the Latency tab gains a "Before the conversation" row sliced by `via`, assurance and connector.

**Skew.** Vendor-clock legs are marked approximate and never clamped; a missing vendor time is `NULL` with a count beside it.

**Alarm.** Two server-clock spans get p95 bands in `metricTargets.ts` and entries in `alerts.ts`: `ingress_received` to `acknowledged` (warn 1 s, alert 2.5 s, under Slack's 3 s deadline) and `acknowledged` to `posted` (warn 2 s, alert 5 s), plus the dead-letter queue's depth above zero. The vendor leg is reported and never alarmed.

**Not measured yet.** The person's full wait, vendor to reply back at the vendor, is not measured until the outbound leg is built.

## 5. Transcription

Meeting and call transcripts stay with the transcriber. A line is the platform's rendering of speech, so the platform is its author: a mistranscription must not stand in the record as words the person wrote, and consent attaches to the recording the platform made. A transcript line is also record-only and starts no turn (`isTurnVia`, `relay-vias.ts`: each transport declares whether it is a turn). A spoken request addressed to a voice assistant is the exception: when voice turns are built, it is the person's turn, posted through B with the transcription service's segment as evidence.

## 6. Option B in detail

### 6.1 Which vendors

B serves vendors whose signing secret the vend alone can hold: the connector calls the vendor's API with a separate credential (Slack's bot token), so it cannot forge a signature. Twilio does not qualify: its auth token is the account's master credential, used for REST calls (`backend/lambda/src/lib/telephony/call-leg-deps.ts`) and call-webhook verification, so it sits with the connector, and Twilio stays on the relay. Where a secret must also sit with the connector, HMAC evidence is only as strong as every holder of the secret, the vendor's admins included, and that vendor does not use B.

### 6.2 Isolated parsing

The vend verifies the signature over the raw bytes, before any parsing. It then reads only fixed identifier fields the signature covers (for Slack: `team_id`, the user id, the channel id, `event_id`, and for a button press the action timestamp and `trigger_id`) and resolves the person and the conversation from them. It never takes a conversation argument from the connector. Body extraction (Block Kit, interactivity payloads) runs in a separate Lambda with no grants, whose output the vend accepts as text only, so a parser flaw cannot reach a credential or choose a person.

Per vendor, four pieces: a **verifier**, a **person resolver** and a **conversation resolver** in the vend, and an **extractor** outside it.

### 6.3 IAM

**The roles.** One vend per classification. Its role reads only its connectors' signing secrets, `Identities`, the directory and the conversation bindings, writes its grant table, invokes its extractor, and assumes one role, `connector-person-<classification>`. That role trusts the vend alone, requires the `person`, `classification`, `conversation` and `via` tags, and allows only `chime:SendChannelMessage` on `.../channel/${aws:PrincipalTag/conversation}` bearing `.../user/${aws:PrincipalTag/person}`, conditioned on the channel's `aws:ResourceTag/classification`, under a boundary of its own, as `every-role-a-credential-is-minted-on-carries-a-boundary.test.ts` requires (around `:113` and `:138`).

**Why a new role (D8).** Narrowing the classification vend role (`credential-exchange.ts:446-466`) with a session policy leaves its whole identity policy in the vend's reach, since a compromised vend omits the session policy. A send-only role makes the identity policy the limit: a smaller blast radius.

**Against the removed `restricted` role.** That role was also send-only and person-pinned, assumed by a poster that had already checked a token. B differs in the conversation pin, a single assumer (the vend), the grant record, and a vend that chooses a person only from verified evidence. The test's "restricted role is gone" assertion (around `:337`) is amended deliberately for this one send-only, conversation-pinned role, so any other person-bearing role still fails it.

**D3.** With the vend intact, the layers are its cryptographic check and IAM's pin. A compromised vend leaves one IAM layer (the tags it sets, bounded to its classification's channels) plus the Amazon Chime SDK's rule that the bearer of `SendChannelMessage` is a member. Clearance is checked in code only.

### 6.4 Replay

The connector's replay claim is the cheap first check. For Slack, events key on `event_id`, and button presses on the action timestamp plus `trigger_id`. The grant table's conditional put on that message key, with no TTL, is the permanent guard: a replay, whenever it arrives, posts nothing. The key also becomes the post's `ClientRequestToken`.

### 6.5 One app per classification (D12)

One Slack app serving several classifications puts one signing secret in every classification's vend, and the ingress is public, so a secret taken from one vend forges evidence for all. Recommendation: one vendor app per classification.

### 6.6 Account linking

A person links a vendor account once, through the existing trusted-issuer exchange using the vendor's OIDC (Sign in with Slack, or the workspace's IdP such as Okta). The exchange writes one `Identities` row per `<connectorId>|<vendor user id>`. Linking is never per message. The linking screen is built 2026-11-24 for a connector that declares `link` (the linked accounts section of Account settings, `frontend/packages/chat/src/components/LinkedAccounts.tsx`, over the routes of `backend/lib/constructs/vendor-account-link.ts`; verified by `frontend/packages/chat/src/components/LinkedAccounts.test.tsx`), and its deployed run is **UNPROVEN, awaiting deploy**.

### 6.7 What a new vendor ships

Its ingress adapter, its registry entry, and, only for a new vendor, the four pieces of section 6.2 with fixture tests.

## 7. Step-up for texts, calls and email

Texts, calls and email replies stay on the relay. Their words enter as relayed messages; a **decision** (a task press, an approval, a confirmation) is never accepted on the sender's say-so. A decision from a text or a call requires a step-up, one of:

- **(a) a sign-in link**: a single-use link that opens the app through the person's own issuer, where the decision is made as the person; or
- **(b) a one-time code** sent outbound to the member's number on record, never to the inbound `From`, and replied by SMS or entered by keypad on a call.

A code is bound to the one pending decision it releases, the way a call's code is bound to its own call id: the text that carries it names that decision, a correct code releases that decision alone, once, and no window opens, so another text on the same route needs its own code. Possession of the number defeats `From` spoofing, because a spoofer never receives the code, and a member sent a code for a choice they did not make reads that choice in the text and can ignore it. Email replies use the sign-in link only, since a forwarded email carries any code with it. An inbound support call requires the code before it is routed.

The assurance is recorded as `stepped-up` with its method (`code` or `link`) in the relayed message's `Metadata`, written by the relay from the step-up's own record (`relayedMetadata`, `backend/lambda/src/lib/relayed-message.ts`), and the flow carries it to the turn's analytics record as `relayedVia` is carried.

**Status: Implemented, not deployed.** The decisions are `/person`, a declared type's manual stages (`/<stage>`, `manual-stage`), the proposal confirms, the resolve confirm, consent on someone's behalf and a decider's task advance (`DECISIONS`, `backend/lambda/src/lib/relayed-step-up.ts`). The router asks one gate before `/person` and the manual stages (`relayedDecisionRefusal`, `backend/lambda/src/router-agent-handler.ts`): a relayed turn whose very decision no correct code released applies nothing and writes nothing, and the person is told from the `relayed-decision-step-up` template to make the choice in the app. The gate fails closed: a turn that says it was relayed by a transport the router's function does not carry, or says so on an entry other than the flow's, is refused the same way, never read as typed (`claimsRelayed`). The press decisions are a signed-in person's own request, which no relayed turn makes. A code is six digits from `randomInt`, kept as a salted hash for 10 minutes, compared with `timingSafeEqual`, and burned after 3 wrong attempts. Each entry is counted atomically before it is compared, so entries made at once cannot exceed the attempts between them, and a route is issued at most 5 codes an hour (`MAX_CODES_PER_WINDOW`, counted in a `step-up-issued#` row), so calling or texting again never resets the guesses a route is given. A correct one is spent and writes one release of its pending decision (`step-up-release#<route>#<decision>`, live `RELEASE_TTL_SECONDS`, 120), which the router spends once when that decision's post reaches it (`spendDecisionRelease`); a different decision, a second post of the same one and every other route find no release. Issuing a code replaces the route's earlier code, so a code sent for one decision never releases another. The step-up rows live in the abuse-controls table under `step-up` key prefixes.

- **A text.** The SMS receiver posts the decision as the person's words and sends one text to the member's number on record, never the inbound `From`: the code and, where the deployment names its chat app origin, a sign-in link (`stepUpOnText`, `backend/lambda/src/lib/telephony/twilio-receivers.ts`). The text names the one decision the code approves, from the `step-up-code` template's `decision` field, and tells a member who did not send it to ignore it. A code texted back is checked and never posted; a correct one posts the held decision marked `stepped-up` by `code`, and only that post is applied. Verified by: `backend/test/lib/a-text-steps-up-with-a-code-sent-to-the-number-on-record.test.ts` and `backend/test/lib/a-text-code-releases-its-one-decision.test.ts` (a second decision needs its own code, a code for one decision does not release another, a spoofed `From` releases nothing, a replayed code and a second post of a released decision are refused).
- **An email reply.** The notification bridge reads the relay's message from the stream and, for a decision, mints the sign-in link and mails it to the person's address on record as a transactional `step-up` notice, once per record (`stepUpLinkOnDelivery`, `backend/lambda/src/lib/step-up-link-delivery.ts`). An email never gets a code. Verified by: `backend/test/lib/a-sign-in-link-is-spent-once-by-its-own-person.test.ts`.
- **The sign-in link.** It is the chat app's origin with the token alone (`stepUpDeepLink`), so a text or a mail names no conversation. A token is bound to the decision, the conversation, the person and the transport, live 15 minutes. `POST /step-up/spend` (`spendStepUp`, `backend/lambda/src/step-up-spend.ts`) needs the edge's signed-in person, spends the link once and only for the person it was issued for (`consumeStepUpLink`), checks the person still reaches the conversation, and answers the conversation and the decision as sent. It releases nothing on the transport's route: the decision is made in the app. Nothing is applied there: the chat app puts the decision in that conversation's composer (`useStepUpLink`, `frontend/packages/chat/src/hooks/useStepUpLink.ts`), and the person's own send is the decision, on their own session (D1). Verified by: `backend/test/lib/a-sign-in-link-is-spent-once-by-its-own-person.test.ts` (wrong person, expired, reused, unsigned) and `backend/test/lib/a-relayed-turn-decides-nothing-without-a-step-up.test.ts`.
- **A call into support.** After the caller's consent and before the router starts the contact-center task, the code is texted to the number on record and asked by keypad (`<Gather input="dtmf" numDigits="6">`, `askForCode` and `enterCode`, `backend/lambda/src/lib/telephony/call-legs.ts`). A wrong code is asked again; the third burns it; a burned or absent code hears the `step-up-code` template's refused line, the leg is released and no task starts. A deployment without the step-up's dependencies answers no call into support. Verified by: `backend/test/lib/a-customer-calls-support-from-a-known-number.test.ts`.
- **The deployed dependencies.** The Twilio ingress of each twilio connector holds its step-up rows alone (a code, a sign-in link and the release a correct code writes, under the prefixes the step-up declares, `STEP_UP_ROW_PREFIXES`, `backend/lambda/src/lib/relayed-step-up.ts`), the number on record through the directory (`Identities` read only, `AdminGetUser` on the trusted pools), the send through the connector's account, and the chat app origin, under a boundary that admits exactly that (`stepUpDepsFromConfig`, `backend/lambda/src/lib/telephony/sms-receiver-deps.ts`; `backend/lib/stacks/connectors-stack.ts`). The bridge holds `step-up-link#` puts only where replies are taken, and the spend holds `step-up-link#` reads and spends and writes no other row. A correct code writes its release before it is spent, so a release that cannot be written leaves the code live and posts nothing. Verified by: `backend/test/lib/the-step-up-is-granted-where-it-runs-alone.test.ts`.
- **Analytics.** Each relayed turn's assurance (`relayed` or `stepped-up`) and step-up method are archived beside `relayed_via` (`messages.relayed_assurance`, `messages.relayed_step_up`, migration 110, `backend/lambda/src/analytics-aurora/schema/110-a-relayed-turn-records-its-assurance.sql`) and are dimensions of the message-flow query (`backend/lambda/src/analytics-aurora/analytics-query.ts`). Verified by: `backend/test/lib/a-relayed-turn-records-its-assurance.test.ts` and `backend/test/lib/a-relayed-turn-records-how-its-message-arrived.test.ts`.

**NOT BUILT:** a deployed run of the step-up (the e2e run that texts a decision, spends a link and gates a call); a call's decisions outside a call into support, since a call's lines are record-only; and the console's "Before the conversation" latency rows of section 4.1, whose `connector_step` instants come from option B's grant record.

## 8. Deny tests a build needs

**Option B, unit, per scheme:** a bad signature, a body differing from the signed bytes, another connector's secret, a replayed message key (also long after the window), a stale timestamp, an unlinked vendor user, an unresolved conversation, a non-member, an uncleared person, and non-text extractor output each post nothing. A connector-supplied conversation is ignored.

**Option B, synth:** the per-person role trusts only the vend, requires all four tags, grants only `SendChannelMessage` under the classification-tag condition and its own boundary; the extractor holds no grants; no connector role can assume it or bear a user.

**Option B, deployed deny script:** a vended session cannot send into another conversation or another classification's channel, bear another person, update or redact a message there or bearing another person, delete a message, or change membership.

**A change made on the surface (decided "Follow, own messages only": update, plus redact, never delete).** An edit its author made follows, every part of a message posted in parts. A verified delete in Slack, in a channel whose watch binds the grant's conversation, of a message the grant records as posted as a person, redacts the message here automatically, every part, as that person (Slack is the source of truth for its own messages). No surface's delete says who made it, so the grant records where and how, from the connector and the adapter's registry kind, `removedOn: { connectorId, surface }` and `removedBy: 'surface-delete'`, and no actor; a removal record per part, written before the redaction (`removal#<message id>`), is what archival files on the redaction's row (`removed_on`, `removed_by`, `connector_id`; migration 112; `surfaceRemovalOf`), so an admin's redaction carries no surface source. Tests: `backend/test/lib/a-person-message-says-which-connector-posted-it-from-the-grant.test.ts`, `backend/test/lib/a-surface-is-added-by-one-adapter-and-one-registry-entry.test.ts`. Each change is made on a per-message session of the posting role, bearing the person in the conversation, narrowed by a session policy to the one act (an edit's update, or a removal's redaction alone), for the message the grant record names; the role names `DeleteChannelMessage` as a deny, and a delete stays the admin plane's alone. The Amazon Chime SDK's own rule that a member redacts only their own message holds only where the person is not the conversation's moderator; a moderator (an opener, or a holder of a role that confers moderation) rests on the grant record and the bearer pin. IAM cannot name the one message: `chime:RedactChannelMessage` and `chime:UpdateChannelMessage` take a channel and an app instance user or bot as their resources, and the Amazon Chime SDK defines no message-level resource type (the service authorization reference, checked 2026-11-25), so the session is pinned to the conversation and the person, and the message is the vend's choice from the grant record. The deny script checks the reference on each run and fails once a message-level resource exists, so the pin is tightened then. Test: `backend/test/lib/a-person-changes-only-their-own-message-from-slack.test.ts`.

**Step-up, unit:** a decision from a text, call or email without a step-up is refused; no code goes to an inbound `From` that differs from the number on record; a wrong, reused or expired code is refused; a code releases its one decision once, and no other decision, conversation or member; an email cannot redeem a code; a support call without the code is not routed.

## 9. Decisions

**Decided (owner, 2026-11-23): split by assurance.**

- Vendor-authenticated accounts (Slack, later Teams and similar signed-workspace vendors) post as the person through option B, with a session the vend issues per message from evidence it verifies itself.
- Texts, calls and email replies keep the relay, fixed as A' (section 1), because their sender is only weakly proven.
- A decision is never accepted from a text, a call or an email reply without a step-up (section 7): a sign-in link, or for texts and calls a one-time code to the number on record.
- Machine transcripts (meetings, calls) stay with the transcriber (section 5).

**Settled with it:** the vend posts and never returns a session; it alone holds each B vendor's signing secret (6.1); parsing is isolated (6.2); the vend runs from SQS after the acknowledgment, with no session cache (4); archival reads the grant with a bounded retry (4.1); one vendor app per classification (6.5).

**OPEN 1. Alarm bands.** Recommendation: `ingress_received` to `acknowledged` warns at 1 s and alerts at 2.5 s; `acknowledged` to `posted` warns at 2 s and alerts at 5 s, at p95, revisited after the first deployed measurements.

**OPEN 2. Twilio's inbound timestamp.** Whether Twilio's inbound webhook carries a sender instant is unverified; until it is, `vendor_sent` is `NULL` for texts by declaration.

**Decided 3. No step-up window.** A correct code releases the one decision it was sent for, once, and a spent link releases nothing on the route; no route stays raised. A code is live for 10 minutes, a link for 15, and a released decision waits 120 seconds for its own post (`RELEASE_TTL_SECONDS`).
