# SPEC: Telephony and SMS - a call or a text is part of a conversation, and a phone number is never an identity

**Status:** Draft design, partly built, not deployed. The connector registry (`backend/lib/config/connectors.ts`) builds the `twilio` vendor (`provideComms`, its account, pool and classification under `telephony`, its auth token in its own secret). `IngressApi` is built, not deployed, in `Connectors` for each declared `twilio` connector (`POST /twilio/<id>/<kind>`, `twilio-ingress.ts`): it verifies `X-Twilio-Signature` before reading anything and applies ADR-056's limits, each failing closed. The PagerDuty and Salesforce connectors receive their events through Amazon EventBridge partner event sources; Twilio, which has no EventBridge integration, is the first vendor on a signed webhook route. The receivers (texts, calls, transcripts, voicemail), the SMS and call selectors, the call proposal, and consent per route (texts and calls apart) are built, not deployed (the FR table). A call into support from a known number, routed to a contact-center agent who joins on their own leg, is built, not deployed (DESIGN-AMAZON-CONNECT CC11). A hold that times out is ended once and hands the help center a callback task (`endHeldCall`, `startCallbackTask`, `lib/telephony/held-calls.ts` and `call-tasks.ts`). **NOT BUILT:** the audit record (FR13): the telephony code logs refusals as audit events, but no record names the conversation, the leg or reply token, and the people for each call, voicemail and text. The chat app's control to ask for a text is built: the composer's "Also text", shown where the type relays `sms`, asks for the one message to be texted to the members it mentions (`notify.sms`, `MessageInput.also-text.test.tsx`). This document covers phone calls and SMS through Twilio with no Amazon Chime SDK in the path. Joining an Amazon Chime SDK WebRTC meeting by phone is a separate draft (see "Joining a meeting by phone").

**Coverage:** `backend/test/lib/a-twilio-webhook-is-read-only-once-signed.test.ts`, `backend/test/lib/a-text-reaches-its-conversation-only-through-its-route.test.ts`, `backend/test/lib/a-call-is-asked-for-only-by-a-persons-own-message.test.ts`, `backend/test/lib/a-call-leg-carries-only-its-consented-member.test.ts` and `backend/test/lib/a-voicemail-is-a-file-of-its-conversation.test.ts` (unit). E2E: `tests/e2e/a-text-from-the-visit-reaches-the-customer-and-the-reply-comes-back.spec.ts` and `tests/e2e/a-call-from-the-visit-rings-both-members-and-is-transcribed-into-it.spec.ts`, written and **NOT RUN**.

**Related:** [SPEC-CONNECTORS.md](./SPEC-CONNECTORS.md) - the connector runtime the Twilio connector runs on; its `IngressApi` serves this connector's signed webhooks (built, not deployed). [SPEC-NOTIFICATION-BRIDGE.md](./SPEC-NOTIFICATION-BRIDGE.md) - the transport model SMS joins (FR16, FR19). [DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) - the draft that joins a phone caller to an Amazon Chime SDK WebRTC meeting. [ADR-056](../../design/decisions/056-two-http-apis-and-no-aws-waf.md) - the in-handler abuse controls on the webhook routes.

**Site section:** Communication layer.

---

## Overview

**A phone call or a text is placed from a conversation, recorded in that conversation's archive, and attributed to the AppInstanceUser on each end.** Every signal resolves to an AppInstanceUser ARN first: a call leg names one, a transcript segment names one through its leg, an SMS names one through the reply token or leg it answers, and a call or text from an unknown number names nobody and opens nothing. The identity provider is reached only from that ARN. A phone number is a delivery route recorded on an AppInstanceUser, and is never a way to find one.

**No Amazon Chime SDK in the path.** Amazon Chime SDK PSTN Audio entered maintenance mode on 2026-09-29, and from 2026-10-29 the service is closed to new customers; an account not already onboarded can request an AWS Support exception only for Amazon Chime SDK Meetings dial-in and dial-out or DTMF test calling, so it cannot be a dependency of a deployment that starts from a clean account. Calls and texts go through a Twilio connector instead:

- A person starts a call or sends a text from a conversation, and their membership of it is checked.
- For a call, the connector writes a **call leg** naming the callee's AppInstanceUser before it dials. Twilio Real-Time Transcription (TwiML `<Transcription>`) posts signed transcript events to `IngressApi`, and Twilio stores no transcript. Each segment is resolved through its track label to the leg, and so to an AppInstanceUser, and posted into the channel: the call's transcript conversation, by the classification's transcriber.
- For a text, the message is a message in the conversation, sent through the notification bridge's fan-out to the recipient's SMS route with their recorded consent. A reply arrives as a signed webhook and is posted into the conversation its reply token names.

**An unknown sender opens nothing.** An inbound call or text from a number with no route and no leg is dropped: it opens no conversation, is posted into none, and is never matched to a person by phone number. A text gets one templated "not recognized" reply, at most once per number in a rate window, and a call is refused, except a call from a known number into support (FR5). The guest conversation of the web widget is unchanged; it is not a telephony path (owner decision, 2026-11-22).

**Worked example: a delivery.** A delivery has a conversation: the customer, the driver assigned to it, the dispatcher and the delivery assistant are its members. The driver arrives and needs the gate code.
- The driver taps "text customer" in the delivery's conversation. The message is posted there and delivered to the customer's phone from the deployment's number, because the customer consented to texts when they ordered. The customer replies "4417, side door", and the reply lands in the same conversation under the customer's name.
- Nobody answers, so the driver taps "call customer". The connector writes a call leg naming the customer and calls them from the deployment's number. The driver and the customer each see only that number, never the other's. The call is transcribed into the conversation, each line under the speaker's name, and the dispatcher reads it without having been on the call.
- The next morning a number nobody knows texts the delivery number: "where is my package?". It opens nothing and reaches no conversation. The sender gets one reply saying the message was not delivered, and a second text that day gets none. It is not matched to any customer by its number.

```mermaid
sequenceDiagram
  participant P as Person in a conversation
  participant C as Twilio connector
  participant T as Twilio
  participant I as IngressApi
  participant A as Conversation archive
  P->>C: start a call to a member
  C->>C: check membership, write the call leg naming the callee AppInstanceUser
  C->>T: place the call with Real-Time Transcription
  T->>I: signed transcript event with a track label
  I->>I: verify X-Twilio-Signature, resolve label to leg to AppInstanceUser
  I->>A: append the segment, attributed to that AppInstanceUser
```

## Joining a meeting by phone

**A separate draft, not this document.** Bridging a phone caller into an Amazon Chime SDK meeting as a WebRTC attendee, so meeting transcription transcribes the caller like any attendee, is designed in [DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) (the telephony adapter, section C.2) against the seam in [SPEC-ASSISTANT-MEETINGS.md](../interaction/assistants/SPEC-ASSISTANT-MEETINGS.md) (FR13, FR13a, FR13b). The bridge is **NOT BUILT** in this codebase; the draft places and receives calls on a Twilio number and joins each to a meeting as its own attendee, with no Amazon Chime SDK PSTN Audio. Nothing in this document depends on it: a call and a text work with no meeting.

## Business Problem

Customers still call and text, and a team that answers in chat and on the phone ends up with two records of one relationship: the conversation in one system and the call or text in a carrier's console, with nothing joining them. The usual join is the sender's phone number, which is the wrong key, because a number is shared, reassigned and spoofable, and matching on it puts one person's call or text into another person's history. A team needs the call and the text to land in the conversation they belong to, attributed to the person who spoke or wrote, and needs one from an unknown number handled as a new contact rather than guessed into someone's account. It also needs this without depending on a telephony service that is closed to new accounts.

## Personas

Personas are defined in [PERSONAS.md](../../overview/PERSONAS.md) and are not redefined here.

### End user

**How this relates to them:** they are on the call or the text thread, as a member who started it (the driver), a member who was reached (the customer), or a sender the platform does not know. Their question is whether what they said lands in the right conversation and stays out of everyone else's, and whether their own number stays private.

| What they need | Requirement |
|---|---|
| Start a call or send a text from the conversation they are already in | FR1, FR15 |
| Reach the other party without either seeing the other's personal number | FR18 |
| Their words attributed to them, not to "Speaker 2" | FR3, FR4 |
| A call or text from their number never placed into someone else's conversation, and someone else's never placed into theirs | FR5, FR16 |
| A voicemail that becomes something a person can read and answer | FR6 |
| To be told before anything they say is transcribed, and to receive texts only with their consent | FR7, FR17 |

### Admin / operator

**How this relates to them:** they own the Twilio account, its credentials, its numbers and the cost of every call, transcript and message. Their question is what can reach the webhook routes and what each call and text cost.

| What they need | Requirement |
|---|---|
| A webhook refused unless Twilio signed it | FR2 |
| Webhook routes that refuse under load and when a limit's store is unavailable | FR11 |
| One service secret for the vendor, held by the connector and never by an assistant | FR12 |
| Every call, voicemail and text recorded | FR13 |

### Platform developer

**How this relates to them:** they build the connector. Their question is where identity enters a call or a text, and the answer has to be one place.

| What they need | Requirement |
|---|---|
| One record, the call leg, that names the AppInstanceUser for every segment | FR3 |
| An inbound text resolved by its reply token, never by its number | FR16 |
| No lookup by phone number anywhere in the path | FR5, FR14 |

### Legal

**How this relates to them:** recording and transcribing a call, and texting a person, are regulated, and the rules differ by jurisdiction. Their question is whether consent is asked, recorded and checked.

| What they need | Requirement |
|---|---|
| A consent prompt on every call before transcription starts, and every party told | FR7 |
| SMS sent only with consent recorded for that route, and an opt-out honored by every sender | FR17 |
| Consent recorded against the AppInstanceUser and checked before a send | FR7, FR14, FR17 |

## Functional Requirements and Acceptance Criteria

**Priority is a keep-or-cut decision set against what the field expects.** `Table stakes` means a deployment without it is behind. `Differentiator` is worth the cost because few platforms do it. `Gap - prioritize` marks a table-stakes capability that is not delivered. `Above bar - optional` is more than the field asks and can wait. `Optional - attach instead` should be bought rather than built. `Enabler` is not user-visible and is what makes another row affordable.

| # | Requirement | Priority | Delivered | Validated by |
|---|---|---|---|---|
| FR1 | A person places a call from a conversation through the Twilio connector, with no Amazon Chime SDK in the path. The connector checks that the caller is a member of the conversation before it dials | Differentiator | Built, not deployed: a person's own message with a `notify.call` directive that mentions exactly one other member places the call, run by the notification bridge (`callChannelNotification`, `lib/channel-notify.ts`), where the conversation's type relays `call` and both parties are members cleared for its classification; `placeCall` dials only numbers with their person's consent to calls. The chat app's call button beside a member sends that message. Against live Twilio **UNVERIFIED** | `backend/test/lib/a-call-is-asked-for-only-by-a-persons-own-message.test.ts` |
| FR2 | Every Twilio webhook (call, transcript, voicemail and SMS) arrives on `IngressApi` and is verified by its `X-Twilio-Signature` before anything is read from it. An unsigned or wrongly signed request is refused and changes nothing | Table stakes | Built, not deployed (`twilio-ingress.ts`, `lib/telephony/twilio-signature.ts`); against a live Twilio request **UNVERIFIED** | `backend/test/lib/a-twilio-webhook-is-read-only-once-signed.test.ts` (DENY unsigned, signed with another token, for another URL, changed after signing, replayed) |
| FR3 | **A call leg is a record naming an AppInstanceUser.** A call from a conversation to a member writes the leg with that member's AppInstanceUser ARN before dialing. The `<Transcription>` track labels (`inboundTrackLabel`, `outboundTrackLabel`) name the leg, so each side of the call resolves to one AppInstanceUser | Enabler | Built, not deployed: each leg is a watched `call-leg` key on the room's list and its watch item names the member (`placeCall`, `lib/telephony/call-legs.ts`). The provider's call id is the leg's id, so the key is written as soon as the call is created and before it can be answered; a leg whose key did not land is hung up and the call ended whole. The leg's own inbound track is transcribed with `inboundTrackLabel` set to the leg. The person's request that places a call is built (FR1) | `backend/test/lib/a-call-leg-carries-only-its-consented-member.test.ts` |
| FR4 | Each transcript segment is posted into the channel, attributed to the AppInstanceUser its leg names. A speaker label is never the attribution, and a segment that resolves to no leg is not posted | Differentiator | Built, not deployed: a call takes a meeting's record shape (DESIGN-TELEPHONY section 4). A final segment is posted into the call's transcript conversation (a `meeting-transcript` conversation at an id derived from the conversation and the call) by the classification's transcriber, with the transcript marker naming the member the leg's watch item names and the call, so `readTranscriptLine` reads it (`receiveTranscription`). `call-started`, `call-ended` and a voicemail are posted in the conversation itself. The call's end posts its ended card and runs the meeting's summary turn on its lines. A segment of an unknown leg posts nothing. Against a live Twilio transcription **UNVERIFIED** | `backend/test/lib/a-call-leg-carries-only-its-consented-member.test.ts`, `backend/test/lib/a-call-takes-the-meetings-record-shape.test.ts` |
| FR5 | **An unknown caller or texter opens nothing; a known number may call support (owner decision, 2026-11-22, superseding the guest conversation for telephony; revised by the owner on 2026-11-23 to allow inbound calls from known numbers only).** An inbound call or text that resolves to no watched route or leg, or to a conversation closed to telephony, or to a member who has left, is dropped: no conversation is opened, nothing is posted, and nothing is kept but the salted number hash under a TTL. A text gets the `sms-not-recognized` message template once per number hash in the window (one day by default); a repeat inside the window gets no reply, and a carrier opt-out is never answered. A call from an unknown number hears the `call-not-recognized` message template at most once per number hash in the window and is hung up. A call from a KNOWN number, one whose pool number and salted hash name a conversation's `sms-route` key, is answered only while that conversation is open, its member a member, their consent to calls recorded for that number, its type relays `call`, a contact center routes its classification and the spend limits allow one more leg; the member then consents on the leg, the router routes it to the contact center (DESIGN-AMAZON-CONNECT CC11) and the caller is held until an agent's leg joins or the declared hold ends the call. It is never matched to a person, a profile or a conversation by phone number alone | Table stakes | Text: built, not deployed (`receiveSms`, `lib/telephony/twilio-receivers.ts`; the window is the replay table's `takeOnce`, `lib/telephony/sms-receiver-deps.ts`). Call: built, not deployed: a call whose id is not a watched leg and that no route names, or whose conversation is closed or whose member left, is hung up and posts nothing (`receiveVoice`, `receiveInbound`, `lib/telephony/call-legs.ts`); a known number is answered and routed as above, held for `telephony.limits.holdMinutes` (`lib/telephony/held-calls.ts`). Live behavior **UNVERIFIED** | `backend/test/lib/a-text-reaches-its-conversation-only-through-its-route.test.ts` (an unknown sender opens nothing and gets one reply; a repeat in the window gets none), `backend/test/lib/a-call-leg-carries-only-its-consented-member.test.ts` (DENY an unknown leg, a non-member's leg, a leg after close), `backend/test/lib/a-customer-calls-support-from-a-known-number.test.ts`, `backend/test/lib/a-held-caller-no-agent-answers-is-ended-in-declared-time.test.ts` |
| FR6 | A voicemail from a number with no leg is dropped under FR5. A voicemail left for a leg's callee is posted into the conversation the leg belongs to | Table stakes | Built, not deployed: a callee's leg names the caller's as its peer; when it ends unanswered, the consented caller is asked to leave a message (`call-voicemail`), and the `voicemail` receiver keeps the recording as the caller's file of the conversation through the attachment path, posts it by the relay under the caller, posts its transcription the same way, then deletes the recording from the account (`receiveVoicemail`, `lib/telephony/call-legs.ts`). The voicemail is summarized (owner decision, 2026-11-23): its transcription is also a line of the call's transcript conversation, and the call's end is asked once it lands, so the meeting's summary turn reads it and the conversation's owning assistant says the summary on the call's ended card, an assistant's message, never one as the caller. Against live Twilio **UNVERIFIED** | `backend/test/lib/a-voicemail-is-a-file-of-its-conversation.test.ts` |
| FR7 | Every call plays a consent prompt before transcription starts, and every party is told. The consent outcome is recorded against each party's AppInstanceUser ARN, per route. A party who declines is not transcribed | Table stakes | Built, not deployed: each leg hears the `call-consent` template (`<Gather>`) before anything else; a `1` records `consentedAt` on the leg's watch item, which names the member, and posts `call-started` under them, and only then is the leg's track transcribed; any other answer hangs up untranscribed. A segment of a leg with no consent posts nothing. The prompt's wording per jurisdiction stays open (DESIGN-TELEPHONY section 7) | `backend/test/lib/a-call-leg-carries-only-its-consented-member.test.ts` |
| FR8 | A call or a text creates no guest (FR5). A guest of the web widget reaches a person only through the upgrade path the conversation type declares, by that person's own action, and neither path matches by phone number or email | Enabler | The guest issuer and its bind and claim paths ship for the web widget (`guest-session.ts`, `guest-upgrade.ts`, `upgradePathsOf` in `lib/config/conversation-types.ts`); no telephony path creates a guest | none |
| FR9 | Placing an outbound call or sending a text an assistant drafted is a consequence, never initiative: an assistant proposes it and a person confirms. The assistant holds no telephony credential | Table stakes | Built, not deployed: an assistant's message places no call and texts nobody (`callChannelNotification`, `textChannelNotification`); `propose_call` records a `request_call` proposal addressed to the person who asked, naming the member, and its confirm is that person's own message with the call directive (`lib/call-request-offer.ts`, `ProposalCard.tsx`). **NOT BUILT:** a proposal for a text | `backend/test/lib/a-call-is-asked-for-only-by-a-persons-own-message.test.ts`, `frontend/packages/chat/src/components/ProposalCard.test.tsx` |
| FR11 | The webhook routes carry route throttling and the in-handler limits of ADR-056: a per-IP limit, a per-caller limit and a kill switch, each failing closed when its store is unavailable | Table stakes | Built, not deployed: the route throttle (`TWILIO_ROUTE_THROTTLE`), the kill switch, a body size and query refusal, the per-IP limit on unsigned requests, the per-caller limit on an inbound text's sender or an inbound call's caller, and a replay refusal that gives back a delivery it did not process (`TWILIO_INGRESS_LIMITS`; what each stands against: DESIGN-TELEPHONY section 2) | `backend/test/lib/a-twilio-webhook-is-read-only-once-signed.test.ts`, `backend/test/lib/a-twilio-connector-holds-its-one-secret.test.ts` |
| FR12 | The Twilio account credential is one per-vendor service secret held by the connector in AWS Secrets Manager. No assistant, client or person holds it | Table stakes | Built, not deployed: the operator stores the auth token at `connectorSecretNames(...).twilioAuthToken`, and two roles read it, each under its own boundary: the connector's ingress (signatures) and the connector's sender (`twilio-sender.ts`), which every other function invokes with a typed request instead of holding the token (DESIGN-TELEPHONY section 2) | `backend/test/lib/a-twilio-connector-holds-its-one-secret.test.ts`, `backend/test/lib/a-twilio-token-has-two-holders.test.ts`, `backend/test/lib/the-twilio-sender-holds-the-token-for-every-other-function.test.ts` |
| FR13 | Every outbound and inbound call, every voicemail and every text writes an audit record naming the conversation, the leg or reply token, and the AppInstanceUsers involved | Gap - prioritize | No | none |
| FR14 | A phone number is a delivery route recorded on an AppInstanceUser, with its consent per route (voice, SMS). It is read only from the ARN and never used to find one | Table stakes | No | none |
| FR15 | **A text is a message in the conversation.** An outbound SMS is the notification bridge's fan-out with the SMS selector (SPEC-NOTIFICATION-BRIDGE FR16): the message is posted in the conversation first and delivered to each recipient's SMS route, carrying a reply token for that conversation and recipient | Differentiator | No - the fan-out ships for email only | none |
| FR16 | An inbound SMS is posted into the conversation its route names (the `To` pool number and the hash of `From`, a key the conversation watches), by the classification's relay and attributed to the member the route names, while that member is a live member. A text with no route, from any number, is dropped under FR5 and is never matched by number | Table stakes | Built, not deployed (`lib/telephony/twilio-receivers.ts`). **A text decides nothing without a step-up** ([DESIGN-CONNECTOR-PERSON-MESSAGES](../interaction/governance/DESIGN-CONNECTOR-PERSON-MESSAGES.md) section 7): where a text is a decision (`/person`, `/arrived`, `/leaving`) and no correct code released that very decision, the router applies nothing, and the receiver sends a one-time code (`step-up-code`, which names the decision it approves) from the pool number to the member's number on record, never to the inbound From, at most once per member in the rate window. A code texted back is checked and never posted; a correct one releases its one decision for its own post, once, and posts it with `assurance: 'stepped-up'` (`stepUpOnText`, `lib/relayed-step-up.ts`). No window opens: the next decision needs its own code. The receiver's deployed step-up dependencies are built, not deployed: `TWILIO_ROUTES` carries the account, the auth token's secret, the abuse table, the salt and the app URL (`connectors-stack.ts`, read by `stepUpDepsFromConfig` in `sms-receiver-deps.ts`), the number on record is read from the issuer (`contactFor`), and the code is entered by keypad on a call (`askForCode`, `enterCode` in `call-legs.ts`), before which an inbound support call is not routed. A person of a claims issuer has no number on record (DESIGN-TELEPHONY), so their text decisions are made in the app | `backend/test/lib/a-text-reaches-its-conversation-only-through-its-route.test.ts`, `backend/test/lib/a-text-steps-up-with-a-code-sent-to-the-number-on-record.test.ts` (unit, deny) |
| FR17 | SMS is sent only to a route with consent recorded for it (SPEC-NOTIFICATION-BRIDGE FR19), and an opt-out the carrier reports is recorded against the AppInstanceUser and honored by every sender | Table stakes | Built, not deployed: the fan-out sends only with a consent recorded for the hash of the number the issuer holds now (`mayNotify`, `lib/telephony/sms-fan-out.ts`); a person gives and withdraws it in the chat app's Account settings (`POST /email/preferences/mine` with `{ sms }`, `notice-preferences-api.ts`), recorded with its time, surface and wording key; a carrier opt-out withdraws it (`twilio-receivers.ts`) | `backend/test/lib/a-person-consents-to-texts-in-the-chat-app.test.ts`, `frontend/packages/chat/src/components/EmailPreferences.test.tsx` |
| FR18 | **Numbers stay private.** Every outbound call and text is placed from a deployment-owned number, and a call between two members is two legs the connector joins, so neither party's number is shown to the other or written into the conversation. A member's number is read only to dial their own leg | Table stakes | No | none - owed: a test that no message, transcript segment or caller ID carries a member's number |
| FR19 | **A call never outlives its membership.** When a conversation archives, every live leg of it is hung up; when a member leaves or is removed, every live leg naming them is hung up; when a call ends, every other leg of it is hung up. Each leg is ended once, and a repeat changes nothing. A leg that could not be hung up is still refused by every receiver | Table stakes | Built, not deployed: conversation management hangs up each live leg through the connector (`endCall`, `legHangUpFromEnv`) before it releases the leg's key (`releaseTelephonyKeys`), so a repeat finds no key; the `status` receiver hangs up every other leg of a call when its first leg, or a leg that was on it, ends (`endCallWhole`), and an unanswered callee sends the caller to voicemail instead. A call carries no meeting's legs: a meeting's phone leg is not built (DESIGN-ASSISTANT-MEETINGS C.2). Against live Twilio **UNVERIFIED** | `backend/test/lib/a-removed-members-call-leg-is-hung-up.test.ts` (DENY: a removed member's live leg is ended, and they post nothing after removal) |
| FR20 | **Calls have spend limits a deployment declares.** A circuit breaker on call minutes per hour, switched in SSM like the ingress's kill switch, and a cap on concurrent calls. A new call over either is refused before anything is dialed or answered: the person is told from a template, and the operators by the admin notice path. A limit that cannot be read refuses the call | Table stakes | Built, not deployed: the twilio connector declares `telephony.limits` (`callMinutesPerHour`, `concurrentCalls`, and `holdMinutes` for a caller into support, DESIGN-AMAZON-CONNECT CC11; a hold that reaches it ends the call and starts one callback task, a second Connect task carrying the conversation's link and id and the caller's person id, which an agent answers by calling back with `placeCall`, owner decision 2026-11-23), and what it leaves out takes a default (`DEFAULT_CALL_LIMITS`), so no deployment's calls are unlimited. Each leg's minutes are counted into its hour's `call-minutes#` row of the abuse-controls table at its end; the breaker is the connector's `call-breaker` parameter (`open` refuses every new call) and opens on its own once the hour's minutes reach the limit; the cap counts the account's calls in progress and ringing whose ids are `call-leg` keys a conversation watches, two to a call, so a call the account carries for anything else never blocks one and a key that cannot be read refuses (`watchedLiveLegs`, `liveCallSids`). `placeCall` checks before dialing (`callLimitRefusal`, `lib/telephony/call-limits.ts`); a refused call is told to the person privately by the conversation's primary through the router's notice (`callLimitReached`), and to the operators by the `telephony-call-limit` admin notice once an hour per limit. **OPEN:** the cap is checked, not reserved, so calls requested at the same moment can together exceed it (DESIGN-TELEPHONY section 7). Against live Twilio **UNVERIFIED** | `backend/test/lib/a-call-over-a-spend-limit-is-refused.test.ts`, `backend/test/lib/a-held-caller-no-agent-answers-is-ended-in-declared-time.test.ts` |
| FR21 | **A host mutes or unmutes a phone participant.** A host of the conversation, one of the deployment's own people and never a customer, lists its call's phone participants and mutes or unmutes one from the chat app's call view. Anyone else is refused | Differentiator | Built, not deployed: conversation management serves `POST /conversations/call-legs` and `/conversations/call-leg-mute` after the caller's own access check (a member, cleared), then the host rule (`hostRefusal`, `lib/telephony/call-host-controls.ts`): a moderator of the conversation, read live, who is one of the deployment's own people (`ownPersonAt`). The leg must be one the conversation watches now; it is muted in the conversation's conference through the connector's REST call (`muteParticipant`: the conference found by its name on the account while in progress, the participant updated by its call id). The chat app's call view lists them for a moderator, with Mute and Unmute (`CallHostControls.tsx`, `membersPanel.callHost`). Live behavior **UNVERIFIED** | `backend/test/lib/only-a-host-mutes-a-phone-participant.test.ts` (DENY a non-host and a customer), `frontend/packages/chat/src/components/CallHostControls.test.tsx` |

**Reading the "Validated by" column.** Every entry is `none` because nothing is built. The owed tests are named so the first implementation lands with them. FR10, the media bridge into a meeting, moved to the meetings draft (see "Joining a meeting by phone").

## Non-Goals - Out of Scope

| Out of scope | Why | Where it is covered instead |
|---|---|---|
| Amazon Chime SDK PSTN Audio, a Voice Connector or a SIP media application | In maintenance mode and closed to new customers, with an exception only for Amazon Chime SDK Meetings dial-in and dial-out or DTMF test calling, so it cannot be a default dependency | [DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) C.2, the adapter table |
| Joining an Amazon Chime SDK WebRTC meeting by phone | A separate draft with its own media bridge and attendee identity | [DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) C.2 |
| Finding a person by phone number, in the identity provider or anywhere else | A number is shared, reassigned and spoofable, and a match puts one person's call or text into another's history | FR5, FR14, FR16 |
| Fuzzy routing of an inbound call or text to a likely conversation | The same failure as a phone match, one step removed. A call lands in its leg's conversation, a text in its route's, and anything else is dropped | FR5, FR6, FR16 |
| A hard-coded carrier in core code | Twilio is a connector, configured and replaceable like every other vendor | [SPEC-CONNECTORS.md](./SPEC-CONNECTORS.md) |

## User Experience Description and Mocks

The design is in [DESIGN-TELEPHONY.md](./DESIGN-TELEPHONY.md), which follows the same delivery.

**A driver calls a customer from the delivery's conversation.** They choose "call" on the conversation and pick the member to call. The assistant may propose the call, and the member confirms it. The callee hears the consent prompt. As the call runs, transcript segments appear in the conversation's history under each speaker's name, and the call ends with a summary message linking the transcript.

**A driver texts a customer.** The message is posted in the conversation and delivered by SMS, from the deployment's number, to a customer who consented to texts. The customer's reply appears in the same conversation under their name, where the dispatcher reads it too.

**An unknown number calls or texts in.** Nothing opens and nothing is posted. A text gets one reply from the `sms-not-recognized` template, in the deployment's language, and a second text inside the window gets none. A call is refused.

```mermaid
sequenceDiagram
  participant X as Unknown caller or texter
  participant T as Twilio
  participant I as IngressApi
  participant R as Rate window (number hash, TTL)
  X->>T: inbound call or SMS
  T->>I: signed event, no route and no leg
  I->>R: take the number hash once
  I-->>T: one templated reply for a text the window has not seen, a refusal for a call
```

**Decided (owner, 2026-11-22; tenet D7):** the Amazon Chime SDK channel is the record. Every text and every call-log entry (legs joined or left, start, end, consent, transcript segments per leg's AppInstanceUser) is posted into the channel through the one send, and the archive has it only by following the channel's stream; no telephony code writes a text or a log anywhere else, and no transcript file is the primary copy. A call leg and an SMS route are keys the conversation watches (`call-leg`, `sms-route`, WT124), released when the member leaves or the conversation archives, and holding a hash of a number, never the number. DESIGN-TELEPHONY section 7 has the design and the three extensions of the watched-key seam it needs.

**OPEN:**
- Whether Amazon Chime SDK Voice Connector is affected. The notice scopes the change to the PSTN Audio service and does not name Voice Connector; unconfirmed with AWS.
- The consent prompt's wording and whether it varies by jurisdiction (one-party or all-party consent).
- Whether the carrier's own opt-out handling (STOP and HELP replies on a messaging service) is relied on, or the connector records the opt-out itself from the webhook the carrier sends.

## Related Documents

- [DESIGN-TELEPHONY.md](./DESIGN-TELEPHONY.md) - how the connector, the call leg, SMS and an unknown number are handled, on the same delivery example
- [SPEC-CONNECTORS.md](./SPEC-CONNECTORS.md) - the connector runtime and per-vendor secrets
- [SPEC-NOTIFICATION-BRIDGE.md](./SPEC-NOTIFICATION-BRIDGE.md) - the transport model, the fan-out SMS joins, and consent per route
- [DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) - the draft that joins a phone caller to an Amazon Chime SDK WebRTC meeting
- [SPEC-ASSISTANT-MEETINGS.md](../interaction/assistants/SPEC-ASSISTANT-MEETINGS.md) - the telephony adapter seam, and outbound calls as consequence
- [ADR-027](../../design/decisions/027-speaker-attributed-transcript.md) - speaker-attributed transcripts
- [ADR-056](../../design/decisions/056-two-http-apis-and-no-aws-waf.md) - the in-handler abuse controls
- [SPEC-ABUSE-CONTROLS.md](../interaction/governance/SPEC-ABUSE-CONTROLS.md) - the limits, and failing closed
- [SPEC-USER-PROFILE-AND-ONBOARDING.md](../interaction/conversation/SPEC-USER-PROFILE-AND-ONBOARDING.md) - the guest and its upgrade
- [IDENTITY-AND-ACCESS-MODEL.md](../interaction/governance/IDENTITY-AND-ACCESS-MODEL.md) - a person is their AppInstanceUser
- [PERSONAS.md](../../overview/PERSONAS.md) - the canonical definitions of the personas above
