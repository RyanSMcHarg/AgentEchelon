# DESIGN: Telephony and SMS over Twilio, with no Amazon Chime SDK

**Status:** Draft design, partly built, not deployed (section 6). The registry builds the `twilio` vendor, and `IngressApi` is built, not deployed, in `Connectors` for each declared `twilio` connector (`POST /twilio/<id>/<kind>`, `twilio-ingress.ts`): it verifies `X-Twilio-Signature` before reading anything and applies ADR-056's limits, each failing closed. The SMS routes, the SMS selector, SMS consent and the `sms` receiver are built, not deployed (section 6). The call legs and their receivers, the call selector, the call proposal and voicemail are built, not deployed (section 6). A call routed to a contact-center agent is built, not deployed (`startCallTask`, `connectAgentLeg`, `placeAgentLeg`; DESIGN-AMAZON-CONNECT section 8). This is how the requirements in [SPEC-TELEPHONY.md](./SPEC-TELEPHONY.md) would be built, worked through one delivery from start to finish.

**Coverage:** none - nothing in this document is built.

**Related:** [SPEC-TELEPHONY.md](./SPEC-TELEPHONY.md) - the requirements this implements. [SPEC-CONNECTORS.md](./SPEC-CONNECTORS.md) - the connector runtime and its per-vendor secret. [SPEC-NOTIFICATION-BRIDGE.md](./SPEC-NOTIFICATION-BRIDGE.md) - the fan-out and reply tokens SMS reuses. [DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) - the separate draft that joins a phone caller to an Amazon Chime SDK WebRTC meeting.

**Site section:** Communication layer.

---

## Problem

Customers still call and text, yet routing voice and SMS through a standalone carrier console splits one customer relationship into disconnected records and invites unsafe joins on spoofable phone numbers. To keep one common, governed backbone across channels without forcing participants into a single app, calls and texts must land in the same conversation as chat and assistant turns, attributed to the real participant and bounded by the channel's classification. This design shows how Twilio voice and SMS plug into that substrate using masked numbers, verified webhooks, and the connector contract.

## 1. The delivery this document follows

A customer orders a delivery. The delivery has a conversation, opened by the order event as a typed conversation ([DESIGN-CONVERSATION-TYPES.md](../interaction/conversation/DESIGN-CONVERSATION-TYPES.md)). Its members are the customer, the driver assigned to the delivery, the dispatcher, and the delivery assistant. The customer agreed to texts about the delivery when they ordered, which records SMS consent on their AppInstanceUser.

Three things happen, and each section below builds one of them:

| Moment | What happens | Section |
|---|---|---|
| The driver arrives and needs the gate code | The driver texts the customer from the conversation; the customer replies by text | 3 |
| The customer does not answer | The driver calls the customer from the conversation; the call is transcribed into it | 4 |
| An unknown number texts "where is my package?" | Nothing opens; the sender gets one templated "not recognized" reply | 5 |

In every one, the driver and the customer see only the deployment's numbers, never each other's, and the dispatcher reads everything in the delivery's conversation.

## 2. The parts

```mermaid
flowchart LR
  APP["Driver's app<br/>(the conversation)"] -->|"call / text, signed"| CONN["Twilio connector<br/>(connector runtime)"]
  CONN -->|"REST: send SMS, create call"| TW["Twilio"]
  TW -->|"signed webhooks"| ING["IngressApi"]
  ING -->|"verify X-Twilio-Signature,<br/>resolve to an AppInstanceUser"| CONV["The conversation<br/>(Amazon Chime SDK)"]
  CONV --> ARC["Conversation archive"]
  CONN --- REC[("Watched keys: sms-route, call-leg<br/>(the conversation's own row and watch items)")]
  ING --- REC
```

- **The Twilio connector** runs on the connector runtime and holds the one Twilio credential (SPEC-TELEPHONY FR12). It checks membership, writes the records below, and calls the Twilio REST API. An assistant never calls it directly: an assistant proposes a call or a text, and a person confirms (FR9).
- **Two functions hold the auth token, per connector** (`backend/test/lib/a-twilio-token-has-two-holders.test.ts`, on the whole synthesized deployment):
  - the connector's ingress, which verifies each delivery's signature with it and makes the calls only a delivery asks for (a voicemail's redirect, recording read and delete, a step-up code);
  - the connector's sender (`twilio-sender.ts`, named `<instance>-twilio-sender-<connector id>`), under a boundary that allows its token and salt, its kill switch, the spend limits' rows, the records it checks and its logs alone.
  - The notification bridge, the router (a held caller, CC11) and conversation management (a hang-up or a mute) hold the invoke of that one sender, each through its own alias (`notify`, `router`, `conversation`, and `verify` for the guest registration writer, `lib/telephony/twilio-sender-callers.ts`), and the connector's salt, and no token. Each alias serves only its caller's operations: the bridge a text, a call leg, a hang-up of a leg it placed and the live calls; the router a connected agent's leg and a held caller's hang-up, with the callback line said first (`sayAndHangUp`: the sender builds the TwiML from the words, a `<Say>` and a `<Hangup/>`, on a leg the conversation holds); conversation management a hang-up, a mute and a conference's mutes; the registration writer one call that says a phone verification code (`verifyCall`) to the number a claimed registration holds, which the sender reads from that registration in `Tokens` for the account that claimed it, placed from the connector's `telephony.verificationNumber` and never one of its conversation `numbers`, at most 3 times a day per number (GUEST-ISSUER, "The registered number"; an AWS End User Messaging voice number is the other way to say the code, and needs no connector). A caller names a conversation and a member, never a number, a callback or a conference.
  - The sender reads everything a send reaches from the platform's records, before the token is read: a text goes only to the member's number on record (read from their issuer), only with their consent for its salted hash, and only on a route that conversation watches for that member; a call leg rings only a number on record with consent to calls, within the breaker, the hour's minutes and the concurrent cap, on routes the sender builds; a hang-up or a mute acts only on a leg the conversation watches or the sender placed for it, and a conference is named from the conversation. Texts are capped per hour (`textsPerHour`), and the sender's own kill switch refuses everything but a hang-up. Each check that cannot be read refuses (`backend/test/lib/the-twilio-sender-holds-the-token-for-every-other-function.test.ts`; each alias's one invoker, `backend/test/lib/each-twilio-sender-alias-has-its-one-invoker.test.ts`). So a function that can invoke it cannot read call logs, forge a delivery's signature, reach a number no member consented with, or end another conversation's call. Against a live Twilio account this is **UNPROVEN, awaiting deploy**.
- **IngressApi** is the signed webhook route. It verifies `X-Twilio-Signature` before reading anything (FR2), applies the limits of ADR-056 (FR11), and resolves every event to an AppInstanceUser through a record, never through the sender's number.
- **What each ingress limit stands against** (`twilio-ingress.ts`). Every delivery of every call, text, transcription and recording reaches the route from Twilio's own shared addresses, so a control keyed on what Twilio controls would refuse the deployment's own traffic. Each limit is keyed on the party it stands against:
  - **A forged request** is refused by the signature, with the connector's auth token. Nothing is read or counted before it except the kill switch, the size and the route throttle.
  - **An unsigned flood** is bounded by the route throttle (`TWILIO_ROUTE_THROTTLE`) ahead of the function, and the per-IP limit counts unsigned requests alone, under the salted hash of the source address, so an address that keeps sending them is answered 429. A signed delivery is never counted by address: that count would be one bucket for every call the deployment carries.
  - **A replay** of a signed delivery is refused by taking it once by what Twilio signed (`onceOf`, `twilio-ingress.ts`). An inbound text is taken by its `MessageSid` and remembered for more than a year (`RESOURCE_CLAIM_SECONDS`), so a captured text replayed long after is still refused. A call's deliveries, several to one call (its voice webhooks, status callbacks, real-time transcription events and recording callbacks), are taken by the call and the signature, which covers the full URL and every parameter, for the connector's replay window (24 hours). Both outlast Twilio's own retries, which all fall within 15 seconds of the first attempt (Twilio, "Webhooks Connection Overrides": at most 5 retries, and a total time for all timeouts including retries of at most 15,000 ms). No unsigned header changes the key: `I-Twilio-Idempotency-Token` is not one, since a retry carries the same signed parameters and so the same key already. A take whose delivery was not processed (a limit refused it, its kind has no receiver, or its receiver failed) is given back (`releaseTaken`), so Twilio's retry of it is processed, and a processed delivery's replay is refused. Every post a receiver makes carries a request token from what Twilio signed (a message's id, a leg's id and sequence, a recording's id), so a retry after a partial failure posts nothing twice. A leg's minutes counted before a failure may be counted again, which errs toward refusing a call, as a spend limit fails closed.
  - **An outside party** (a person texting a pool number, or calling one) is held to the per-caller limit, under the salted hash of the `From` Twilio signed. Only an inbound text and a call the carrier delivered inbound (`Direction` `inbound`) name one. A leg the platform dialed carries the deployment's own pool number as `From`, and a status, a transcription or a recording is about a call already placed or answered (Twilio sends the last two with no `From`); none of them is counted by a caller. Their volume is bounded by the spend limits on calls (section 6).
- **The Amazon Chime SDK channel is the record** (owner decision, 2026-11-22, section 7; tenet D7). Every text and every call-log entry (legs, start, end, consent, the transcript segments each attributed to its leg's AppInstanceUser) is posted into the channel through the one send, and the archive has them only by following the channel's stream. No telephony code keeps a text or a log anywhere else.
- **Two watched keys** carry identity through the telephone network, which knows only numbers. Each is a key the conversation watches (WT124), recorded on its context row and its watch item, both naming it, so a webhook resolves to the conversation through the watch lookup, as an event does:
  - a **call leg** (kind `call-leg`, id the provider's call id): one per party on a call, naming the party's AppInstanceUser, recorded before the call is placed (FR3);
  - an **SMS route** (kind `sms-route`, id the pool number and a hash of the member's number): one per recipient in a conversation, naming the recipient's AppInstanceUser.

## 3. A text, both ways

**The deployment number is the reply token.** Email carries a reply token in a per-message reply address. SMS has no per-message address, so the token is the pair of numbers: the connector allocates a deployment number from a pool for each (conversation, recipient) pair, and texts that recipient only from it. An inbound text is resolved by the number it was sent **to**, which names the SMS route, and so the conversation and the AppInstanceUser. The number it came **from** is only checked against the route recorded on that AppInstanceUser; it never finds anyone.

```mermaid
sequenceDiagram
  participant D as Driver (member)
  participant C as Twilio connector
  participant T as Twilio
  participant Cu as Customer's phone
  participant I as IngressApi
  participant V as Delivery conversation
  D->>V: "I'm at the gate, what's the code?" (text the customer)
  V->>C: fan-out with the SMS selector
  C->>C: customer has SMS consent, allocate pool number N for (delivery, customer)
  C->>T: send SMS from N to the customer's route
  T->>Cu: text from N
  Cu->>T: "4417, side door"
  T->>I: signed inbound SMS, To=N, From=customer's number
  I->>I: verify signature, N names the SMS route, From matches the route on that AppInstanceUser
  I->>V: post the reply as the customer
```

- **One number per pair, released at the end.** The pool number stays allocated while the delivery's conversation is open and is released when it closes, so a later text to it from the same phone finds no route and is treated as section 5 describes.
- **A mismatch is refused, not rerouted.** A text to N from a number that is not the customer's recorded route is not posted into the delivery; it is dropped (FR5, FR16).
- **Opt-out.** A carrier opt-out reported on the webhook is recorded against the customer's AppInstanceUser for the SMS route, and the fan-out stops texting them (FR17).

## 4. A call, transcribed into the conversation

**A call between two members is two legs the connector joins.** The driver's tap calls the driver's own phone first, from the deployment number; when the driver answers, the connector dials the customer from the same number and bridges the two. Each leg is a record naming its party, so neither phone ever shows the other's number (FR18), and each side's speech resolves to its own AppInstanceUser.

```mermaid
sequenceDiagram
  participant D as Driver
  participant C as Twilio connector
  participant T as Twilio
  participant I as IngressApi
  participant V as Delivery conversation
  participant TC as The call's transcript conversation
  D->>C: call the customer (from the conversation)
  C->>C: check membership, write leg A (driver) and leg B (customer)
  C->>T: call the driver from deployment number N
  T-->>D: rings, driver answers, consent prompt
  C->>T: dial the customer from N, bridge, Real-Time Transcription with track labels A and B
  I->>V: call-started, under each party who consents
  T->>I: signed transcript segments labeled A or B
  I->>I: verify signature, label to leg to AppInstanceUser
  I->>TC: post each segment into the call's transcript conversation, as the transcriber, under the speaker
  T->>I: call ended
  I->>V: call-ended, under each party
  I->>V: the router posts the ended card, and the summary turn reads the transcript and rewrites it
```

- **Consent before transcription.** Each party hears the consent prompt before transcription starts, and a party who declines is not transcribed (FR7). Their consent is recorded against their AppInstanceUser for the voice route.
- **The track labels are leg ids.** `inboundTrackLabel` and `outboundTrackLabel` carry the leg ids, so attribution is a record lookup, never a speaker guess (FR3, FR4). A segment whose label resolves to no leg is dropped.
- **Voicemail.** If the customer does not answer, a voicemail left on leg B is posted into the delivery's conversation (FR6). Its transcription is also a line of the call's transcript conversation, and the call's end is asked once the transcription lands (or fails), so the summary turn reads it: the conversation's owning assistant posts the call's ended card and its summary, as itself, never as the caller.
- **A call takes a meeting's record shape (owner decision, 2026-11-23).** `call-started`, `call-ended` and a voicemail are posted in the conversation, by the classification's relay under the party. Every transcript line is posted into the call's own transcript conversation, never into the conversation itself:
  - **The type is `meeting-transcript`, reused rather than a second type.** A call's lines are the same thing as a meeting's (speech, posted by the classification's transcriber with the transcript marker), so the one strict reader (`readTranscriptLine`), the chat app's transcript view and the transcriber's grant (a channel tagged with its classification and this type) serve both. A second type would add a second grant for the same act.
  - **Its id is derived from the conversation and the call** (`callTranscriptChannelIdOf`, the call's id being its first leg's), so every line, every leg and the call's end find one conversation, and none shares a meeting's id.
  - **It is opened by the classification's creator, asked by its router**, which the ingress asks through the router's `call-record` alias, the one path the ingress holds (`call-record-callers.ts`). The creator reads the call's legs itself, from the conversation's list of watched keys and each leg's watch item, and nothing from the request.
  - **Its people are the call's legs' members**, each still a member of the conversation and cleared for its classification; anyone else is removed. Asked again as a leg joins, it adds that leg's member. The conversation's assistants and the transcriber are members, so the owning assistant reads the lines it summarizes as itself.
  - **The call is recorded on its row in a meeting's shape** (`recordCallOn`: `lastMeeting` with the call's id and `startedVia: 'call'`, no host by record). So the call's end runs the meeting's own path: the ended card (`call-ended-card`) is posted once in the conversation by its primary, the summary is scheduled, the owning assistant's summary turn reads the lines, and its hand-back opens the action items and rewrites the card (`call-summary`).

## 5. An unknown number

**Decided (owner, 2026-11-22): an unknown text is dropped.** This supersedes the guest conversation for a telephony sender; the guest conversation of the web widget is unchanged.

A text from a number with no SMS route, to a pool number whose route has been released, or resolving to a closed conversation or a member who has left, opens nothing and is posted into no conversation (FR5, FR16). The sender gets ONE reply, the `sms-not-recognized` message template in the deployment's language, answered as TwiML from the same pool number. The reply is rate-limited per number hash: the receiver takes `sms-not-recognized:<hash>` once in the abuse-controls table for the window (one day), under the replay rows' TTL, so a number is never answered repeatedly. That hash is all that is kept. A carrier opt-out is never answered, and a store that cannot answer sends no reply. A call whose id is not a watched leg is refused by its TwiML (section 4), and a caller no route names hears `call-not-recognized` at most once per number hash in the window. Nothing looks the number up, in the identity provider or anywhere else.

**Revised (owner, 2026-11-23): a known number may call support.** A call Twilio delivers as `inbound` is resolved through the conversation's `sms-route` key, the pool number called and the salted hash of the caller's number, never through the number alone. It is answered only where a contact center routes the classification (DESIGN-AMAZON-CONNECT CC11, section 8), and only while the conversation is open, its member a member, their consent to calls recorded for that number, its type relays `call` and the spend limits allow one more leg (`receiveInbound`, `lib/telephony/call-legs.ts`).

```mermaid
sequenceDiagram
  participant X as Unknown number
  participant T as Twilio
  participant I as IngressApi
  participant R as Rate window (number hash, TTL)
  X->>T: "where is my package?" to the delivery number
  T->>I: signed inbound SMS, no route for To and From
  I->>R: take the number hash once for the window
  I-->>T: TwiML with the one templated reply, or none inside the window
```

Built, not deployed: `receiveSms` (`lib/telephony/twilio-receivers.ts`) and its window (`lib/telephony/sms-receiver-deps.ts`), proven by `backend/test/lib/a-text-reaches-its-conversation-only-through-its-route.test.ts`.

## 6. What it needs that does not exist yet

| Piece | Why | State |
|---|---|---|
| `IngressApi` with Twilio signature verification | Every inbound event | The handler is built, not deployed (`twilio-ingress.ts`, `lib/telephony/twilio-signature.ts`): the kill switch, the size and query refusal, the signature over the full URL and the sorted parameters with the connector's auth token, the per-IP limit on unsigned requests, the replay refusal (the route kind and the signature taken once, `takeOnce`, and given back for a delivery that was not processed, `releaseTaken`) and the per-caller limit on an inbound text's sender or an inbound call's caller (section 2), each failing closed. Proven by `backend/test/lib/a-twilio-webhook-is-read-only-once-signed.test.ts`. Every delivery kind is refused after verification until its receiver lands (`twilio-receivers.ts`). The signature against a live Twilio request is **UNVERIFIED** |
| The Twilio connector (credential, REST calls, membership check) | Every outbound call and text | The registry entry and its one secret are built, not deployed (`VENDORS.twilio`, `telephony`, `connectorSecretNames(...).twilioAuthToken`; `backend/test/lib/a-twilio-connector-holds-its-one-secret.test.ts`). Built, not deployed: the REST calls (`sendSms`, `createCall` in `twilio-rest.ts`), the membership check before a dial (`placeCall`) and before a text (the fan-out reads each mentioned member's membership live), re-checked by the sender with the number on record and consent (`twilio-sender.ts`) |
| Call legs and SMS routes as watched keys, with the pool-number allocation | Identity through the phone network | The seam's three extensions (section 7) are built, not deployed: the id form (`lib/telephony/telephony-keys.ts`: `smsRouteId`, `numberHash`, `callLegId`), the member on the watch item (`claimRefWatch`'s `member`, read back by `refWatchOf`) and the release of one key (`releaseRefWatch`). Proven by `backend/test/lib/a-route-or-leg-is-a-key-its-conversation-watches.test.ts`. The pool-number allocation (`allocateSmsRoute`, `lib/telephony/sms-routes.ts`: the room's own route for the recipient, else the first pool number whose key for them no open conversation holds, claimed naming the member; a full pool or a full key list refuses), the inbound resolution (`resolveSmsRoute`) and the release on a member's leave or removal and on archive (`releaseTelephonyKeys`, from `conversation-management.ts`, granted the delete on the twilio connectors' `watch#ref#<classification>#sms-route#*` and `#call-leg#*` keys alone) are built, not deployed. Proven by `backend/test/lib/a-text-reaches-its-conversation-only-through-its-route.test.ts`. Built, not deployed: a released key is taken off the room's own list on leave (`releaseRefWatch`, called by `releaseTelephonyKeys`, granted by `TakeAKeyOffItsRoomsList`) |
| The SMS selector on the notification fan-out | Texts as conversation messages | Built, not deployed: a person's own message whose directive asks for `sms` is texted to the live members it mentions, each cleared for the classification (`textChannelNotification`, `lib/channel-notify.ts`), from the pool number the conversation holds for them, through the connector's REST call (`lib/telephony/sms-fan-out.ts`, `lib/telephony/twilio-rest.ts`). An assistant's message texts nobody: it proposes, and the person's own message is the confirmation (FR9). The inbound `sms` receiver posts a routed text into its conversation as the classification's transcriber, attributed to the route's member in metadata (`relayed`), and drops anything else, answering an unknown number once per window from the `sms-not-recognized` template (`lib/telephony/twilio-receivers.ts`). Built, not deployed: the stack wiring of `TWILIO_SMS` (`wireSmsFanOut`, `notification-stack.ts`) and `TWILIO_ROUTES` (`connectors-stack.ts`) with their grants, and the chat app's rendering of a `relayed` message under its member's name (`RelayedLineHeader`). Also built: the transcriber, the classification's relay, is a member of every conversation whose type declares `relays` (`service-visit`: `email`, `sms`, `call`), added at creation (`lib/relayed-message.ts`, `lib/channel-creation.ts`) |
| Call legs and their receivers | FR3, FR4, FR5, FR7 | Built, not deployed (`lib/telephony/call-legs.ts`, `lib/telephony/call-leg-deps.ts`): `placeCall` places the caller's leg then the callee's from the deployment's number, each a watched `call-leg` key naming its member, and ends the call whole when a leg cannot be watched. `voice` asks a live leg's consent with the `call-consent` template; a `1` records `consentedAt` on the leg's watch item (`consentToRefWatch`), posts `call-started` under the member and joins the room's conference (named from the room with the connector's salt) with the leg's inbound track transcribed and labeled by the leg. `transcription` posts a consented, live leg's final segments into the call's transcript conversation under its member, as the transcriber; `status` posts `call-ended`, asks the router for the call's ended card, and releases the leg. Transcript lines go into the call's transcript conversation (section 4), opened by the creator through the router's `call-record` alias, which only the ingress's role may invoke. The ingress role writes a leg's `consentedAt` alone and releases a leg by its key. Proven by `backend/test/lib/a-call-leg-carries-only-its-consented-member.test.ts` and `backend/test/lib/a-call-takes-the-meetings-record-shape.test.ts`. The person's request that places a call is built: a person's own message with a `notify.call` directive mentioning one member, run by the notification bridge (`callChannelNotification`), each number dialed only with its person's consent to calls; an assistant only proposes one (`propose_call`). Voicemail (FR6) is built: an unanswered callee's leg sends its consented caller to record, and the recording is kept as the caller's file of the conversation and posted with its transcription by the relay (`receiveVoicemail`). Proven by `backend/test/lib/a-call-is-asked-for-only-by-a-persons-own-message.test.ts` and `backend/test/lib/a-voicemail-is-a-file-of-its-conversation.test.ts`. Against live Twilio **UNVERIFIED** |
| A call ends with its membership (SPEC-TELEPHONY FR19) | A removed member is off the call at once | Built, not deployed: conversation management hangs up each live leg through the connector (`endCall`, from `TWILIO_HANGUP`, through each twilio connector's sender, holding no token) before it releases the leg's key, on a member's leave or removal (their legs) and on archive (every leg); the `status` receiver hangs up every other leg of a call when its first leg, or a leg that was on it, ends (`endCallWhole`). Each leg is ended once: the key is released right after, so a repeat finds none. Proven by `backend/test/lib/a-removed-members-call-leg-is-hung-up.test.ts`. Against live Twilio **UNVERIFIED** |
| Spend limits on calls (SPEC-TELEPHONY FR20) | A deployment's call spend is bounded | Built, not deployed: `telephony.limits` on the twilio connector, with defaults (`lib/telephony/call-limits.ts`). The breaker is the connector's `call-breaker` parameter in SSM, created `closed` and never reset by a deploy, and opens on its own for the rest of an hour whose `call-minutes#` row reaches the limit; the cap counts the account's live legs from the account itself. A call over either is not dialed; the person is told through the router's notice (`callLimitReached`) and the operators by the `telephony-call-limit` admin notice, once an hour per limit. Proven by `backend/test/lib/a-call-over-a-spend-limit-is-refused.test.ts`. **OPEN:** the concurrent-call cap is a check, not a reservation, so requests that pass the check at the same moment can together exceed `concurrentCalls` (section 7) |
| A host mutes a phone participant (SPEC-TELEPHONY FR21) | A host controls the call | Built, not deployed: `/conversations/call-legs` and `/conversations/call-leg-mute` on conversation management, the host a moderator who is one of the deployment's own people, never a customer (`lib/telephony/call-host-controls.ts`); the leg muted in the conversation's conference through `muteParticipant`, the conference named from the conversation with the connector's salt; the chat app's call view (`CallHostControls.tsx`). Proven by `backend/test/lib/only-a-host-mutes-a-phone-participant.test.ts`. Live behavior **UNVERIFIED** |
| Consent per route on the AppInstanceUser | FR7, FR17 | SMS: built, not deployed. A consent record per number, keyed by its salted hash on the person's preferences item (`recordSmsConsent`, `mayNotify(..., 'sms', ...)`), checked before every text; a carrier opt-out (`OptOutType` `STOP`) withdraws it. The number the person is texted at is read through `Directory.contactFor(arn, 'sms')`, the pool's verified `phone_number`, at send time. Voice: built, not deployed, per leg (the row above). The surface that records SMS consent: built, not deployed (the chat app's Account settings, `notice-preferences-api.ts`); a number on record that cannot be read leaves the email preferences answered and changed, with no texts or calls view, and refuses only a consent change (`NUMBER_UNREADABLE`). A registered number reaches the pool record only through its verification call (GUEST-ISSUER, "The registered number"), written as `phone_number` with `phone_number_verified`; the platform keeps no copy. **NOT BUILT:** a number for a person of a claims issuer |
| An unknown number | Section 5 | Built, not deployed: an unknown text is dropped and answered once per window; no telephony path creates a guest (owner decision, 2026-11-22) |

## 7. Open questions

- **Decided (owner, 2026-11-22): the conversation is the store.** "Conversations keep all context text and call logs route through them and are stored there." What it means, and how it is built:
  - **The Amazon Chime SDK channel is the record (tenet D7).** Every text and every call-log entry (a leg joined or left, consent, the start and the end, each transcript segment attributed to its leg's AppInstanceUser) is posted into the Amazon Chime SDK channel through the one send (`backend/lambda/src/lib/chime/send.ts`), and nowhere else.
  - **The S3 and Athena archive has them only by following the channel's own stream,** as it has every message. No telephony code writes to the archive, to S3 or to any table as the place a text or a log lives.
  - **An outbound SMS is the notification bridge's fan-out of a channel message** (FR15). An inbound SMS becomes a channel message, posted as the resolved member, before anything else happens.
  - **No transcript file in S3 is the primary copy.** A recording or transcript file, where one exists, is an attachment of the conversation (classification-keyed), referenced by a channel message.
  - **The route and leg watch keys are an index only:** a number to (channel, member). They hold no content and are never read for history; history is the channel, then the archive.
  - **Guarded:** `backend/test/a-text-or-call-log-lives-only-in-its-conversation.test.ts` fails when telephony, SMS, call or ingress code writes anything itself (an S3 object, a table item, a stream record, an insert, a hand-built channel send), or when any code writes under a telephony family.
  - **Routing reuses the watched-key seam (WT124, WT125), with no new table.** A route or a leg is a key the conversation watches: kind `sms-route` with an id naming the pool number and a hash of the member's number, and kind `call-leg` with the provider's call id. Each is recorded on the conversation's context row (`watchedRefs`) and on its watch item (`refWatchKey(classification, kind, id)`, `claimRefWatch`), both naming it, as WT124 requires. An inbound webhook builds the key from what the provider signed (the `To` number and a hash of `From`, or the call id) and resolves it through the watch lookup (`refWatchOf`). A key no conversation watches is dropped (FR5, FR16, section 5).
  - **A route is never valid for a non-member, or after the conversation closes.** The watch is released when the member leaves and when the conversation archives; a webhook that resolves checks the member's membership again before it posts.
  - **Numbers are not stored as content.** The key holds a hash of the member's number, never the number. Contacts are resolved at send time through `Directory.contactFor` (SPEC-NOTIFICATION-BRIDGE FR8), or an issuer-resolved contact reference where the issuer gives one.
  - **What the seam carries today, and the three extensions it needs.** Uniqueness holds: one key names one live conversation per classification, and a second claim on a live key is refused (`claimRefWatch`), so a pool number and a member's number reach exactly one conversation. Lookup by number holds, because the key is computed from the signed webhook, never searched. Three things the seam lacks, each the smallest extension of it rather than a new store:
    1. **The id alphabet.** `REF_ID` admits `[A-Za-z0-9._:/-]` and reserves `#` as the watch item's separator, and an E.164 number carries `+`. The id is written `<pool number digits>:<hash>` (digits only, the `+` dropped, `:` as the separator), so no change to `REF_ID` is needed.
    2. **The member on the watch item.** A watch item names its room and classification and no person. A route and a leg name one member, so the watch item gains an optional `member` (the AppInstanceUser ARN), written by the same conditional claim, and read by the webhook to post as that member. Without it the webhook would have to resolve the member from the number, which FR14 forbids.
    3. **Release one key.** Today a key is released only when its conversation is released (the claim takes over an archived room). A route must also be released when its member leaves, so the seam gains a conditional delete of one watch item that still names this room (and the matching removal from `watchedRefs`), run on the member's departure and on archive.
- **OPEN:** an atomic reservation for the concurrent-call cap. The cap counts the account's live legs the platform watches (`watchedLiveLegs`) and then dials, so two requests checked at the same moment both see room and both dial. Holding a place needs a reservation taken before the dial and given back when the leg ends: a conditional counter row of the abuse-controls table (`ADD n :legs` under `n + :legs <= cap`), released by the `status` receiver at each leg's terminal status and by conversation management when it hangs a leg up. A release can be lost (a status callback that never arrives, a function that fails after the dial), so the row needs a reconciliation that resets it from the live count (tenet D6), and a rule for the gap between a dial and its leg appearing in the account's live calls. That is a new row family with its own lifecycle and is not built; until it is, the cap can be exceeded by the number of requests that arrive together.
- **OPEN:** the size of the number pool and what happens when it is exhausted: queue the text, or text from a shared number whose replies are dropped.
- **OPEN:** whether the carrier's own STOP and HELP handling on a messaging service is relied on, or the connector records the opt-out itself from the webhook.
- **OPEN:** the consent prompt's wording, and whether it varies by jurisdiction.
- Joining the call to an Amazon Chime SDK meeting as a WebRTC attendee is out of scope here and designed separately ([DESIGN-ASSISTANT-MEETINGS.md](../interaction/assistants/DESIGN-ASSISTANT-MEETINGS.md) C.2).
