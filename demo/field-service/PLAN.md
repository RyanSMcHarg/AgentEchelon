# Field-service demo: build plan

**Status:** Phase 0 and Phase 1 are built and committed, with the service events on the deployment's own service bus and the visit's workflows linked as one process (section 5a). Neither is deployed or run. Phase 2's workspace, troubleshooting assistant and content are built, not run. Phase 3's `/person` escalation and its chat-app button are built, not run, and a role add is served only to the classification's own router (the creator's `role-add` alias). Phase 3's departure, rating and callback are built, not run, with the generic `rating` and `callback` machines and the `help-center` type. Phase 3's summary release is built, not run; its security review's findings are fixed (DESIGN-PROCESSES section 13): the field task service writes the release from the text it recorded at delivery, only a classification that declares `releases` holds the writer grant, a released text carries no marker or invisible control, the sender is named under a reserved value, and a conversation's files are keyed by classification so IAM refuses another classification's upload or deliverable. The assistant's escalation proposal (`request_person`) is built, not run: its card's confirm sends the customer's own `/person`. Phase 7's agent add and outcome workflow are built, not run (the `contact-center` workflow, on the platform-recorded `contact-center-contact` kind). The golden set's image column is built, not run, with the demo's five photo entries (`demo/stratum-company/golden-set/field-assist-photos.jsonl`). Phase 4's help-center call is built, not run: the specialist is added to the workspace for the call alone and removed at its end or its backstop (DESIGN-ASSISTANT-MEETINGS C.7.9). Phase 5 is partly built, not deployed: `IngressApi` and its Twilio handler (signature, kill switch, size, per-IP and per-caller limits, replay refusal, each failing closed), the `twilio` connector entry and its one secret, and the watched-key seam's three extensions (the route and leg id form, the member on the watch item, the release of one key). Phase 5's SMS routes are built, not deployed: allocation, the fan-out's SMS selector, consent per number, the inbound `sms` receiver and the release on leave and archive. Phase 5's call legs, the person's request that places a call, the assistant's call proposal, consent to calls, voicemail, the demo config, the owner steps and the text and call e2e specs are built, not deployed or run (section 5, Phase 5). Phase 7's call part is built, not run: a customer calls support from a known number, is held for the declared hold, and the agent Connect connects joins on their own leg; a hold that times out starts one callback task, a second Connect task (owner decision, 2026-11-23). A relayed text, call line or email reply, and a meeting's transcript line, are their attributed person's (built and unit-tested, 2026-11-23): the archive keys the row by that person, and offboarding's erasure and the person's export select them through one predicate (`isMessageOfPeople`, `backend/test/lib/a-relayed-line-is-its-persons.test.ts`). The chat app's control to ask for a text is built, not run: the composer's "Also text" asks for one message to be texted to the members it mentions. Phase 6's position mapping is built and unit-tested, not run: a tracker's positions as the visit's stages, with the ETA threshold, a 300 m geofence with hysteresis, and no track kept. Phase 6's manual Arrived and Leaving are built, not run: the chat app's two buttons send `/arrived` and `/leaving`, and the router puts the stage for the visit's assignee alone. **NOT BUILT:** its device bridge. Deploys are held until the owner says.

**Where it runs:** the same dev deployment as the other demos, on branch `field-service`.

**Sources:** the field-service design spec and demo build plan, revised here against the code. The owner's decisions are in section 2.

---

## 1. What the demo shows

A service visit is a set of AgentEchelon conversations:

1. **Status notices to the customer:** "technician assigned", "on the way", "arriving now" and "technician has left". The dispatch assistant posts them from events; the technician never types them.
2. **Guided troubleshooting:** the technician photographs a nameplate or an error display. The troubleshooting assistant reads it and replies with one next step that cites a manual section. A low-confidence read asks for a retake, a hazardous step needs confirmation, and no manual match escalates.
3. **Departure and feedback:** the technician approves a summary, then the customer gives a 1 to 5 rating. A low rating creates a callback task for the help center.
4. **Help-center call:** the technician starts a meeting with an on-duty specialist. The same assistant reads stills the technician posts during the call.
5. **Calls and texts between customer and technician** are part of the visit conversation:
   - Every text is a message posted in the visit first, then delivered by SMS as one of that conversation's delivery channels.
   - Every call leg and SMS route names the conversation and an AppInstanceUser who is a member of it.
   - Transcripts are posted into the visit, attributed per leg.
   - No phone reaches the other except through the conversation, and neither number is shown.
6. **Escalation to support:** a customer can always bring support into their own conversation, where the history already is.
7. **Contact-center routing:** Amazon Connect routes an escalation, or a customer's call, to a support agent, who works the AgentEchelon conversation from Connect's agent workspace.

The customer never shares a conversation with the troubleshooting assistant or the help center. Internal diagnosis stays in a `field` workspace.

## 2. Decisions (owner, 2026-11-22)

| Decision | Detail |
|---|---|
| Deployment | The same dev deployment. Deploys are held until the owner says. All phases are in scope. |
| Two new classifications | `shared`, a new core audience kind beside `members` and `outside`, and `field`, a member classification the demo declares. There are no customer-only conversations: support must always be able to see a customer's conversation with an assistant and step in. The demo does not use the shipped `customer` classification, whose rules stay intact for deployments that use it. |
| Customers sign in through their own customer pool | A Cognito user pool the owner creates outside the deployment, declared as a `cognito-pool` issuer with `outsidePeople: true` and the clearance `{ "fixed": ["shared"], "classifications": ["shared"] }`. The deployment's own pool stays for employees, and lists `shared`, `field` and `support` among its classifications. |
| Technicians and specialists sign in with Okta | One `oidc` issuer entry: `directory: "claims"`, `provisioning: "provisioned-only"`, groups `FS-Technicians` and `FS-HelpCenter` translated into the `field` group, never `admin`. |
| A visit event names its people by participant role | A type's participant role takes its holder from a named person field on the opening event (`{ event: 'person', field }`). Each is resolved the way `forPerson` is (`personNamed`) and admitted against the conversation's classification. The assignee leads and moderates; the customer is a member only. Core carries no field-service names. |
| Twilio follows the existing design | `docs/specs/communication/DESIGN-TELEPHONY.md` and `SPEC-TELEPHONY.md`, with the visit conversation as the delivery conversation and the technician as the driver. See "Telephony rules" below the table. |
| Only the technician's device reads location | The customer's geofence comes from the job address. Tracking runs only from travel start to departure. If location is denied, the technician taps *Arrived* and *Leaving*. |
| Simulated route first | `npm run demo:visit` emits the visit events. Real devices come last and emit the same events. |
| Fictional equipment | Stratum Technologies services a fictional Stratum Edge Gateway. The demo writes its manuals, error-code table and nameplates. |
| Amazon Connect routes; AgentEchelon carries the channels | Phase 7. Chat and video stay in AgentEchelon conversations and meetings, and calls stay on Twilio (Phase 5). Connect telephony, Connect chat and a Lex assistant inside Connect are never used. |

**Telephony rules (Twilio):**

- **The conversation is the record.** A route or leg is an index from a deployment number to (conversation, member). It is never a source of truth, and never valid for a non-member or after the conversation closes (the pool number is released).
- **Nothing bypasses the conversation.** There is no direct SMS forwarding and no number-pair bridging outside a leg record. No webhook acts until it resolves to a conversation through a route or leg; anything unresolved is dropped, and an unknown texter is answered once per window (FR5, FR16).
- **Not used:** Twilio Proxy. `poc/phone-bridge/` is a latency probe for a phone leg into an Amazon Chime SDK meeting, not a basis for this phase.

## 3. Who reaches what

Classifications are a set, not a ladder. A person's clearance is the one declared classification whose grants are exactly the union of what they hold (`resolveHolderToken`), and every classification grants itself.

| Who | From | Reaches |
|---|---|---|
| Customer | customer pool issuer | shared |
| Technician or specialist | Okta groups | shared, field |
| Support | employees' pool `support` group | internal set + shared + field |
| Other employees | existing groups | internal set |

- **`shared`** (`audience: 'shared'`, value `shared`) holds a customer's own chats with an assistant and every service visit. It grants only itself. A customer's holder classification is `shared` itself, which is its own exact union.
- **`field`** (members, declared in the demo config) holds technicians' and specialists' own conversations, including the visit workspace. It grants `shared` and `field`. No customer reaches it.
- **`support`** (members, declared in the demo config) grants `basic`, `standard`, `premium`, `shared`, `field` and `support`. An employee in `premium` and `support` resolves to `support`.
- **An employee in `premium` and `field` is vended nothing.** No classification can declare that union, because every classification grants itself and the union holds no value beyond the five it names. An employee who needs field conversations is put in `support`.

**The shared audience is built** (SPEC-CONVERSATION-SECURITY, "The shared audience"):

- A shared classification grants only itself. It is never the admin plane, never `battleCapable`, never holds the briefing and is never the fail-closed stamp.
- Member classifications may list it in `grants`. An outside classification grants itself plus, at most, shared classifications.
- An issuer reaching an outside classification may also reach shared ones, never member ones.
- An issuer whose people reach only shared classifications is an issuer for outside people, and is refused `admin: true`.
- A guest's visitor classification grants only itself.
- The share, Battle Mode, invitation roles and conversation management's adds are denied on an `audience=shared` channel (`NeverASharedConversation`).
- The composer and the header say "External people can see this conversation".

**Tests** (built, `backend/test/a-shared-classification-is-reached-from-both-sides.test.ts`):

- A customer cannot reach `field`.
- An employee with neither the support group nor the field group cannot reach `field`.
- A support employee reaches both a `shared` and a `field` conversation.
- Synth refuses:
  - a member classification granting `customer`;
  - an issuer reaching `customer` plus a member classification;
  - a `shared` classification granting anything but itself;
  - the fail-closed stamp landing on a shared classification.
- The every-classification roles are denied on an `audience=shared` channel.

**Why `customer` and `guest` are refused as member grants.** Two synth rules:

- `validateProfilesConfig` (`backend/lib/config/profiles.ts`, "AN OUTSIDE CLASSIFICATION IS REACHED BY ITS OWN PEOPLE ALONE") refuses an outside classification that another classification grants or that a `groupClearance` names.
- `issuerErrors` (`backend/lib/config/issuers.ts`) refuses an issuer that reaches an outside classification beside a member one.

So the deployment's own people and its customers meet only at a shared classification, which both sides' grants name. A member never joins an outside conversation.

## 4. Repo facts this plan relies on

**Demo conventions** (`demo/README.md`):

- Each demo is a folder with `README.md` and `WALKTHROUGH.md`, uses Stratum Technologies, and seeds with `npm run validate -- --only=seed`.
- `backend/test/demo-config-boundary.test.ts` refuses a core import from `demo/`, and requires every demo folder to hold a `README.md`.

**Assistant roles and import:**

- Importing an assistant's definition is what portable profiles are for: `POST /admin/profiles/import` (`manage-profiles.ts`, `{ manifest, targetProfileName, replaceConfigId? }`) validates a manifest and lands it as the target's draft, and the console's Profiles tab uses it.
- The assistant CLI calls it: `npm run assistant -- import <profile> --manifest <file.json | compiled .js> [--export <fn>] [--replace <draft id>]` imports, validates and activates (built, `backend/test/the-assistant-cli-signs-its-calls.test.ts`). The dispatch assistant (`dispatchAssistantManifest`) and Phase 2's field assistant are imported this way. `scripts/lib/ops-assistant-import.mjs` keeps its own flow, because it also imports the ops process manifest and compares the export.
- An import lands a version on an assistant that exists, so the profile and its role are declared first. `npm run add-assistant-role` adds only roles the shipped catalog offers, and refuses a custom `profiles` set. The demo declares a custom set (section 3) with its roles on its own entries: `dispatch` on `shared` (`dispatch-shared`), and the primaries `visit-desk`, `field-assist` and `support-desk`. The deploy builds each role and the provisioner seeds each assistant, so **no core catalog entry remains** for this demo.

**Conversation types** (the core types in `backend/lib/config/conversation-types.ts`; the demo's own in `FIELD_SERVICE_CONVERSATION_TYPES`, `demo/field-service/deployment-config.ts`, declared in `conversationTypes`):

- A type's name may use only `{{label}}`, `{{summary}}`, `{{alarm}}`, `{{service}}` and `{{date}}` (`CONVERSATION_NAME_FIELDS`).
- The ops room's on-call role is sourced from the `ops-on-call` group. Phase 4's specialist role follows that pattern.

**Event delivery after the opener** (DESIGN-EVENT-TARGETS sections 3 to 7; SPEC-WORKFLOWS-AND-TASKS WT123 to WT126):

- The opener opens the visit with `watches: { kind: 'service-visit', path: '$.detail.visitId' }` (WT125).
- `visit.travel_started`, `visit.eta`, `visit.arrived`, `visit.completed` and `visit.departed` reach the visit as `event-received` workflows. A watch trigger targets the conversation that watches the key (WT123, WT124, WT126). These are built and unit-proven. Their dev run is owed (`an-event-reaches-the-conversation-that-watches-its-key.spec.ts`).
- Each event's watch trigger is attached one of two ways:
  - **Console:** Assistants, then the type's event triggers. Target "watched", kind `service-visit`, key path `$.detail.visitId`.
  - **Script:** `npm run demo:visit -- setup`, through the same signed route the e2e uses (`/admin/event-triggers/service-visit/shared`), after the event policy (`/admin/event-policy`) allows each detail type.
- A watch workflow is given `source`, `detailType`, `resource`, `key` and `label`, and the detail values its trigger declares, each of its declared type (DESIGN-EVENT-TARGETS section 4). The visit's `visit.travel_started` and `visit.eta` triggers declare `etaMinutes` as a number, so the "on the way" and "arrival time changed" notices name the minutes, and leave the line out when an event carries none (built, `backend/test/lib/a-watch-trigger-carries-only-its-declared-values.test.ts`).
- WT82 (connector facts moving tasks) is **NOT BUILT**, and this demo does not need it.

**Other facts:**

- **ADR-067:** only stage 1 and decision 8 are Accepted; the other stages are Proposed. Status lives in SPEC-WORKFLOWS-AND-TASKS.md, line 3.
- **Meetings:** DESIGN-ASSISTANT-MEETINGS C.7 is PARTLY BUILT. C.7.3 (calling some people into a meeting) is **NOT BUILT**, and Phase 4 does not need it: the specialist is added to the workspace for the call alone (C.7.9, built). Amazon Chime SDK PSTN Audio is in maintenance mode.
- **Vision input is built:** an image attachment becomes a Converse image block (`lambda/src/lib/async-processor-core.ts`), gated by the profile's `attachmentsReadable`.
- **The golden set holds an image (built, not run):** its `image` column names a file staged at `golden-images/<classification>/<assistant>/<file>` in the profile bucket, and a run sends it with the request as the attachment (`lambda/src/lib/golden-upload.ts`, `entryImage` in `golden-run.ts`, migration 107). Proven by `backend/test/lib/a-photo-reading-is-measured-by-the-golden-set.test.ts`.
- **Push is OPEN:** whether a Lex-materialized message can carry `PushNotification` (SPEC-NOTIFICATION-BRIDGE Appendix B).
- **Telephony is built, not deployed (section 5, Phase 5):** `IngressApi`, SMS routes and call legs as keys the visit watches, the SMS and call selectors on the fan-out, consent per route (texts and calls apart), and voicemail. A call into support from a known number is routed to a Connect agent, built, not run (Phase 7).
- **Okta is UNPROVEN:** the guide's e2e `a-providers-groups-give-the-access-the-guide-describes.spec.ts` has not run against any deployment (IDENTITY-PROVIDER-GUIDE, "Verified by").
- **External facts, UNVERIFIED:** the Okta Integrator Free plan's terms, PingOne's 30-day trial, and Twilio Proxy being closed to new customers.

## 5. Phases

Every phase ends with one more scene that runs end to end on the deployment, proven by an e2e spec whose name is a sentence.

| Phase | Scene | Core work | Blocked on |
|---|---|---|---|
| 0. Scaffold | A technician signs in with Okta, a customer through the customer pool | The shared audience (built); the cast; the README's owner steps | Owner manual steps |
| 1. Visit and status | Assigned, on the way, arriving, from a replayed route | Participant roles from named event fields (built); `service-visit` (built) | Deploy; trigger attach |
| 2. Photo reading | Nameplate photo, then a cited next step | Golden-set image column; the `visit-workspace` type at `field` | - |
| 3. Departure, feedback, escalation | Summary, rating, callback task; a customer brings in support | Escalation's add on request | - |
| 4. Help-center call | Meeting with the on-duty specialist; stills read | A call's add and revocation (C.7.9, built) | Deploy |
| 5. Calls and texts | Technician and customer over Twilio, in the visit | DESIGN-TELEPHONY section 6 | IngressApi, the Twilio connector, the SMS routes, the call legs and voicemail built, not deployed |
| 6. Real devices | The same demo from a phone | Location tracker, push, native sign-in | Push **OPEN** |
| 7. Contact-center routing | An escalation, then a call, routed by Amazon Connect to a support agent | The `amazon-connect` connector | Owner's Connect instance; Phase 5 for calls |

### Phase 0: scaffold, company, cast (built)

1. `demo/field-service/README.md` and `WALKTHROUGH.md`, and a row in `demo/README.md`.
2. Stratum's field-service line in `demo/stratum-company/`: personas (Director or VP at most), intent packs and boundaries.
3. The demo's deployment configuration, as an example in `demo/field-service/deployment-config.ts`: the `profiles` set, the conversation types (`conversationTypes`), the customer pool issuer and the Okta issuer. `backend/deploy.config.json` is not edited.
4. The `field-service-demo` cast (`npm run provision-test-users -- --cast field-service-demo`): the dispatcher and a support employee, in the deployment's own pool. The owner creates customers in the customer pool, who sign in directly, and technicians in Okta, each provisioned with `POST /users/provision` before their first sign-in (README steps).

**Done when:** a technician signs in with "Sign in with Okta", a customer signs in through the customer pool, and both land in the chat app.

**E2E:** `tests/e2e/a-technician-and-a-customer-each-sign-in-through-their-own-issuer.spec.ts`. Run on dev 2026-12-07 (`node scripts/validate.mjs --only=field-service --trace=off`): 4 passed (the customer at the API and through the pool's button, the DENY of the customer through the deployment's own pool, the dispatcher through the deployment's own pool); the technician's Okta sign-in is **UNPROVEN**, skipped for want of an Okta user in `FS-Technicians` (`FIELD_SERVICE_TECH_USERNAME` and `FIELD_SERVICE_TECH_PASSWORD`). It signs the customer in at the API through the customer pool's app client, and through the pool's own button on the chat app's sign-in page (a `cognito-pool` issuer other than the deployment's own is listed as a redirect issuer, `sign-in-issuers.cjs`). Bonus: the guide's Okta e2e against the demo org.

### Phase 1: the visit and its status on a simulated route (built, not run)

1. **The core extension (built):** a participant role takes its holder from a named person field the opener declares in `people`.
   - Synth refuses a role sourced from an undeclared field.
   - Each person is resolved, admitted against the classification, and added. A refused person is not added and holds nothing. A refused lead refuses the open.
   - At a shared classification, the lead is one of the deployment's own people, and only they are made a moderator by a role.
   - Holdings are recorded on the context row.
   - Code: `backend/lambda/src/lib/event-named-people.ts`. Tests: `backend/test/lib/an-event-names-its-people-by-field.test.ts`.
2. **The `service-visit` type (built):** at `shared`, `standalone`, opened by `ae.service` / `visit.assigned` on the deployment's own service bus (`<stack prefix>-service`, put only by the principals `eventBusPublishers.service` declares; an `ae.service` event on the default bus opens nothing), watching `service-visit` keys, with `assignee` and `customer` roles, named `{{label}}`.
3. **The event contract** (in the README): `visit.assigned`, `visit.travel_started`, `visit.eta`, `visit.arrived`, `visit.completed` and `visit.departed`, each carrying `detail.instance` and `detail.visitId`. Use-case fields (the ETA, the job address) ride the event and the template, never platform fields.
4. **The dispatch assistant** (`dispatch-assistant-manifest.ts`) and its workflows (`visit-workflows.ts`), modeled on the ops ones.
5. **Templates:** `templates/visit-assigned.md`, `visit-on-the-way.md` and `visit-arriving.md`.
6. **The driver:** `npm run demo:visit -- setup | assign | drive | arrive | reset | config`. `drive` replays a route from `demo/field-service/routes/`, and emits `visit.eta` only when the ETA moves by at least 5 minutes.

**Done when:** `assign`, `drive` and `arrive` produce the three customer notices in order, and the customer sees nothing else.

**E2E:** `tests/e2e/a-visit-tells-the-customer-each-stage.spec.ts`, **NOT RUN**: on dev 2026-12-07 it skipped with the phase's other technician-dependent specs (17 of 21), which need `FIELD_SERVICE_ASSIGNEE_ARN` and the technician's Okta sign-in.

### Phase 2: troubleshooting from a photo

1. **The internal `visit-workspace` type at `field` (built, not run),** opened by a second opener on `visit.assigned` on the service bus, beside the visit. It reads only the assignee (`people: { technician }`), admitted against `field`, so a customer named in any field is refused and the open with it. It watches the visit's key at `field`, so one visit opens one workspace. Its members are the technician and the troubleshooting assistant (`field-tech-assistant-manifest.ts`). Proven by `a-visit-workspace-admits-only-the-technician` and `the-troubleshooting-assistant-reads-a-photo-in-the-workspace` (unit).
2. **Photo reading starts with the built vision input.** The field assistant's profile declares `attachmentsReadable: true`. An OCR tool (Amazon Rekognition `DetectText`, Amazon Textract) is added only if measured accuracy requires it. Its grant is then declared as a session-policy edge; mind the STS limit of ten managed policies per session.
3. **Measuring accuracy:**
   - **Built, not run: an image column in the golden set.** `golden-upload.ts` has the column, and the runner passes the image as an attachment; the demo's entries are `demo/stratum-company/golden-set/field-assist-photos.jsonl`, and the owner stages the photos under `golden-images/field/field-assist/`. Accuracy is then measured with the measure-and-promote machinery the other demos use.
   - Alternative: a fixture test over `demo/field-service/photos/`. It measures once and cannot be repeated from the console.
4. **`field-tech-assistant-manifest.ts` (built, not run):** one cited step per turn, a retake below a confidence threshold, a safety confirmation for listed hazardous steps, and escalation when no manual matches.
5. **Content (written):** the fictional Edge Gateway manual and its error-code table in `demo/stratum-company/context/field/`, listed in the context digest at `field` alone. The photos to stage, one with glare, are listed in `demo/field-service/photos/README.md`; the photos themselves are the owner's.

**Done when:** the nameplate photo gives the right model, error code and cited step; the glare photo gives a retake request; the customer's view is unchanged.

**E2E:** `tests/e2e/a-nameplate-photo-gets-a-cited-next-step.spec.ts`, written and **NOT RUN** (needs the owner's staged photos).

### Phase 3: departure, feedback, callback and escalation

1. **Departure events (built, not run):** `demo:visit -- complete` and `leave` emit `visit.completed` and `visit.departed`, each attached to its workflow by `setup` (`VISIT_TRIGGERS`).
2. **The summary (built, not run; owner answer A, section 5a question 4; DESIGN-PROCESSES section 13):** the troubleshooting assistant drafts it in the workspace, the technician approves it there, the field task service records the exact approved text, as the assistant delivered it, as a release item, the field router puts the `summary` hand-off carrying only its reference, and the dispatch assistant posts the referenced text verbatim as a deterministic send. `visit.completed` reaches the workspace through a watch trigger at `field` (`visit-summary`, `field-tech-assistant-manifest.ts`); the visit receives `service-visit.summary` at `shared` (`visit-summary`, `visit-workflows.ts`); `demo:visit -- setup` attaches both. **Security review asked** (DESIGN-PROCESSES section 13); its findings are being fixed: the release item is written by the field task service from the text it recorded at delivery, no router reads the attachments bucket for a release, and a person's upload is never released. Known gap: the summary's run carries the workspace's own process id, not the visit's, because the workspace records none; the Processes view shows the release as its own process.
3. **The rating (built, not run; owner answer C):** the departure notice goes out on `visit.departed`. The rating waits until the visit is both completed and departed: `visit-completed` and `visit-departed` each end in the same `wait: { stages }` step, and the run whose arrival completes the pair goes on, in whichever order the events came. After a one-minute WT20 wait, the customer alone presses a 1 to 5 card (the platform `rating` machine, `decidedBy: ['customer']`). Edges branch on `task:state`. A rating nobody gives ends at its deadline with nothing open. Then an optional comment (`form`) and thanks.
4. **The callback (built, not run):** `rated_1` and `rated_2` put `service-visit.callback` with the visit's id and the rating, each a typed value the edge chose. The help center attaches it to its standing `help-center` conversation (a generic core type at `support`, its people the `help-center` group, its one on-duty holder the `help-center` role), where the support assistant's `callback-asked` workflow (`support-desk-assistant-manifest.ts`) opens a platform `callback` task held by that role. A hand-off that could not be put tells the technician privately and ends failed.
5. **Escalation (built, not run):** a customer sends `/person` (WT28), a declared chat command read as the whole message, never a phrase. The router reads it beside `/stop`, before any version, and acts on the `service-visit` type's `escalation: { role: 'support' }`: its creator adds the `support-on-duty` group's people admitted at `shared` to the same conversation (the `add` step's seam, WT127) and records each holding, and tells the room from a template when nobody could be added. Escalation is always available because it is declared on the conversation type and acted on before any version is read: no version field names it, so no version can remove it. Where a contact center is declared for `shared`, a Connect task is started too (Phase 7). The assistant's confirmed proposal path (ADR-061) is built, not run: see the third bullet.
   - Support is a participant role whose holders come from a membership group requiring `shared`, added on request rather than at creation.
   - The customer starts it with the "get me a person" platform command and button (WT28), which no version can remove. The chat app's "Get a person" button in a shared conversation sends `/person` as the whole message (built, `MessageInput.person-button.test.tsx`).
   - Or the assistant proposes it and the customer confirms (ADR-061 proposal, built, not run). The `propose_person` tool, offered on a person's turn where the type declares `escalation`, records a `request_person` proposal addressed to the person who asked and posts them a card privately (`lib/person-request-offer.ts`). The card's confirm sends `/person` as that person, the same message the button sends, and the apply endpoint records the answer and invokes nothing, so the proposal adds no path that brings anyone in. Tests: `a-proposal-is-applied-once-by-its-addressee.test.ts` ("a request for a person") and `ProposalCard.test.tsx`.
   - The platform routes and assigns nothing (WT69). Phase 7 routes it through Connect.
6. **Templates (written):** `visit-completed`, `visit-departed`, `visit-feedback-ask`, `visit-comment-ask`, `visit-thanks`, `visit-callback-asked`, `visit-rating-not-asked` and `visit-callback-not-sent` for the visit; `callback-asked`, `callback-called`, `callback-not-reached`, `callback-not-made` and `callback-not-opened` for the help center.

**Done when:** a low rating opens a callback task, a high rating closes the visit with nothing open, and a customer's request brings support into their conversation.

**E2E:** `tests/e2e/a-low-rating-opens-a-callback.spec.ts` and `tests/e2e/a-customer-brings-support-into-their-conversation.spec.ts`, written and **NOT RUN**. Every rating then asks for an optional comment, which stays open until answered or its deadline, so the high-rating case asserts that no callback is handed over.

**Tests:**

- Escalation adds the support role's holder to the same conversation.
- DENY: a customer cannot add anyone else.
- The platform exit works with no workflow on the version.

### Agent assist for support (NOT BUILT, after the personas and the location store)

Owner direction (2026-12-04): once support is in a customer's visit, an assistant reads every message and gives the support person alone options for their reply, to send, edit or start from a template, persistent or not, and archived either way. A hidden member can neither post nor be addressed, so the design (option A, accepted by the owner 2026-12-04) has the assistant read the visit as a hidden member and speak in a companion conversation with support alone, shown in the visit view and in a separate Assist tab. It offers one recommendation, the most relevant, and ranked alternatives only when it records the request as ambiguous. Designed in [SPEC-AGENT-ASSIST](../../docs/specs/interaction/assistants/SPEC-AGENT-ASSIST.md) and [DESIGN-AGENT-ASSIST](../../docs/specs/interaction/assistants/DESIGN-AGENT-ASSIST.md); the choice of a second assistant over the room's own is [ADR-071](../../docs/design/decisions/071-agent-assist-is-a-second-assistant-that-speaks-only-to-the-person-it-assists.md), Proposed.

The demo adds an `assist` role at `shared` (`assist-shared`), `assist: { role: 'support', by: 'assist', companion: 'assist-companion' }` on `service-visit` and the companion type. Its persona drafts in Stratum's voice from the customer guide and the visit's notices, and its templates include a reschedule and a callback offer.

**Done when:** a customer's message in an escalated visit gives the support person options, the customer receives none and lists no assist member, and the reply the support person sends records the option it came from.

### Phase 4: help-center call

**Owner decision (2026-11-22):** the specialist is in the call, so they are in the conversation: they are added to the technician's workspace for the call alone, then removed. DESIGN-ASSISTANT-MEETINGS C.7.9.

1. **Starting the call (built, not run):** `call_help_center` on the troubleshooting assistant's version (`field-tech-assistant-manifest.ts`). The person who asked starts it, on the request's own task (the platform's meeting offer states under the intent's key, held by the requester as every request's own task is, ADR-067); the workspace's meeting starts (`start_meeting`; `meetingHost: ['technician']`).
2. **The specialist (built, not run):** the workspace's `specialist` role, from the `fs-help-center-on-duty` group, which requires `field`, so no customer is ever called or added. The `add` step with `during: 'meeting'` adds them to the workspace for the call alone; they join the meeting from it as any member does (C.7.2), so C.7.3 is not needed.
3. **Revocation (built, not run):** the holding is time-bound on the workspace's row (the meeting, its conversation, `until`). The meeting's end revokes it, a backstop schedule at `until` revokes it if the end is missed, and the router schedules the backstop before it asks for the add. Revoking removes the specialist from the meeting's conversation and the workspace, with any moderation the holding conferred. A later call is a fresh holding, never an extension. `lib/call-holdings.ts`.
4. **Capture (built, not run):** `request_still` asks the technician privately (`still-requested`); the technician posts the still as their own attachment (`attachments/<classification>/<conversation>/<technician id>/`, D1, D15, `senderOwnsAttachmentKey`). The specialist's device never acts for the technician. The request's send declares `asks: 'photo'`, carried on the message targeted to the technician, and the technician's chat app offers its rear camera beside it until they post (`backend/test/lib/a-photo-is-asked-of-one-person.test.ts`, `MessageInput.photo-asked.test.tsx`).
5. **Reading stills (built, not run):** a still posted in the workspace runs `read_device_photo`, the Phase 2 reading, by the troubleshooting assistant as its classification's member. Assistant-as-participant stays **BLOCKED**.

**Done when:** a still posted during a live call gets its reading and a cited section in the workspace, and the specialist is no longer a member once the call ends.

**E2E:** `tests/e2e/a-still-posted-in-a-meeting-is-read-during-the-call.spec.ts`, written and **NOT RUN**.

**Tests:** `backend/test/demo/a-help-center-specialist-holds-the-workspace-for-the-call-alone.test.ts`: a customer cannot be called or added; the specialist's device never posts as the technician; after the end, and after the backstop, the specialist is no member and is refused a read; a re-add does not extend an earlier holding.

**A meeting's transcript as a sub-conversation (owner decision, 2026-11-22):** designed in DESIGN-ASSISTANT-MEETINGS C.9.1. Built, not deployed:

1. The `meeting-transcript` type and the creator's `aeMeeting: 'transcript'` op (`openTranscript`): `transcriptConversation` claimed on the meeting conversation's row, `transcriptOf` on the child, its id derived from the meeting conversation's, its people the meeting conversation's.
2. Membership kept equal on the creator's `admit`, `carry` and `add`, and on `revokeCallHoldings`.
3. The transcriber: one AppInstanceUser per classification (`ae-transcriber-<classification>`, a deploy-time custom resource) and one function per classification holding `chime:SendChannelMessage` alone on its classification's `meeting-transcript` conversations as itself. `POST /meetings/transcript` keeps its checks and asks it to post, a speaker's consecutive lines as one message. The meetings function invokes each transcriber by name; it invokes no router.
4. The guard covers the line writers.
5. The readers (built, not deployed): the summary turn reads its meeting's lines from the transcript conversation as the room's owning assistant; the ended card links the transcript conversation (`?conversation=<id>`); the console reads the archive of the transcript conversation; the room reads the newest meeting's lines as its assistant. Each line through `readTranscriptLine` (`lib/transcript-conversation.ts`). Every member of the meeting reads the transcript (owner decision, 2026-11-22).
6. The chat app (built, not deployed): a transcriber line under its speaker's avatar and name with a "transcribed" mark, only from the transcriber of the conversation's own classification with the marker; the ended card's Transcript link opens the transcript conversation.
7. The S3 transcript removed (built, not deployed): no `writeTranscript`, no run entry `transcript` op, no S3 grant on the `transcripts/` family for the run, the person routes, the acting role or the console; the guard covers the family.
8. A person who leaves or is removed from the meeting conversation through conversation management is removed from its transcript conversation (built, not deployed).

### Phase 5: calls and texts

**Core, per DESIGN-TELEPHONY section 6:**

**Built, not deployed (2026-11-22):** `IngressApi` (`twilio-ingress.ts`, `backend/test/lib/a-twilio-webhook-is-read-only-once-signed.test.ts`), the `twilio` connector entry and its secret (`backend/test/lib/a-twilio-connector-holds-its-one-secret.test.ts`) and the seam's three extensions (`backend/test/lib/a-route-or-leg-is-a-key-its-conversation-watches.test.ts`). Every delivery kind is refused after verification until its receiver lands.

**Built, not deployed (step 4, SMS routes):** allocation per (conversation, recipient) (`lib/telephony/sms-routes.ts`), the SMS selector on the fan-out for a person's own message (`textChannelNotification`, `lib/telephony/sms-fan-out.ts`, `lib/telephony/twilio-rest.ts`), consent per number (`recordSmsConsent`), the `sms` receiver posting as the classification's transcriber with the member attributed in metadata (`lib/telephony/twilio-receivers.ts`), and the release on leave, removal and archive (`conversation-management.ts`). Proven by `backend/test/lib/a-text-reaches-its-conversation-only-through-its-route.test.ts`. **Built, not deployed (2026-11-22, relay):** the classification's transcriber is the relay for everything a person says elsewhere: a type declares `relays` (`service-visit`: `email`, `sms`, `call`; the person types: `email`) and is created with the relay as a member (`lib/relayed-message.ts`, `backend/test/lib/a-conversation-that-relays-holds-its-relay.test.ts`). An email reply is posted by the relay with `relayed: { speaker, via: 'email' }`, the person from the verified reply token, while they are a member; the reply poster assumes no role and no role trusts it (tenet D1, `backend/test/lib/email-reply-tokens.test.ts`). The chat app shows a relayed message under its member with a "via text", "via email" or "via call" mark, only from the relay of the conversation's own classification (`TranscriberLine.test.tsx`). A leaver's route frees at once: conversation management takes the key off the room's list with an `UpdateItem` limited to `watchedRefs` and `updatedAt` (`backend/test/the-route-list-is-written-on-leave-by-its-attributes-alone.test.ts`). Step 4 wiring, built, not deployed: `TWILIO_ROUTES` and the ingress role's reads (a route's item by key, a conversation's tags), its relay send and membership read on its own classification, and the opt-out's `smsConsent` write (`a-twilio-connector-holds-its-one-secret.test.ts`); `TWILIO_SMS` and the fan-out's secrets, route claim and list write and relay grants on the notification bridge; the SMS selector reads each mentioned member's membership bearing the relay. **Built, not deployed (owner decision, 2026-11-22): an unknown text is dropped.** It opens nothing and is posted nowhere; its sender gets the `sms-not-recognized` template once per number hash in a one-day window (`takeOnce` on the replay rows), and a repeat gets nothing (SPEC-TELEPHONY FR5, FR16; DESIGN-TELEPHONY section 5). **Built, not deployed (step 4 rest):** the notification bridge's SMS wiring is proven at synth with a twilio connector (`wireSmsFanOut`), and a person gives and withdraws their consent to texts in the chat app's Account settings: `POST /email/preferences/mine` with `{ sms }` records it under the salted hash of the number their issuer holds now (`contactFor(sms)`, the connector's salt alone), with its time, surface and wording key (`smsPreferences.consent`), and withdraws it; the route's write is limited to `*#notices` items and adds `smsConsent` (`backend/test/lib/a-person-consents-to-texts-in-the-chat-app.test.ts`, `EmailPreferences.test.tsx`). **Built, not deployed (step 5, call legs):** `lib/telephony/call-legs.ts`: `placeCall` (`createCall`, each leg a watched `call-leg` key naming its member through `addWatchedRef` and `claimRefWatch`, the call ended whole with `endCall` when a leg cannot be watched), and the `voice` (consent `<Gather>` from `call-consent`, refusing any call id that is not a watched, live leg), `transcription` (a consented leg's final segments posted by the relay via `call`, record-only) and `status` (`call-ended`, the leg released) receivers, wired into `twilioReceivers` from `TWILIO_ROUTES` (`call-leg-deps.ts`). DENY tests: a non-member's leg, a leg after **Built, not deployed (2026-11-23, the call's request, step 1):** a person's own message with a `notify.call` directive that mentions exactly one other member places the call, run by the notification bridge beside the SMS selector (`callChannelNotification`), where the type in the context store relays `call` and both parties are members cleared for the classification; each number is dialed only with its person's consent to calls, recorded apart from consent to texts (`callConsent`, Account settings "Calls"); an assistant only proposes a call (`propose_call`, a `request_call` proposal whose confirm is the person's own message); the chat app shows a call button beside each other person where the type relays `call`; the Connectors stack publishes the IngressApi URL to SSM, read at each call; the bridge and the ingress get `CHANNEL_CONTEXT_TABLE` (`backend/test/lib/a-call-is-asked-for-only-by-a-persons-own-message.test.ts`, `ChannelMembersPanel.call.test.tsx`, `ProposalCard.test.tsx`). **Built, not deployed (voicemail, FR6, step 2):** an unanswered callee sends the consented caller to record; the recording is the caller's file of the conversation (attachment path, `putPersonFile`), posted with its transcription by the relay, then deleted from the account (`backend/test/lib/a-voicemail-is-a-file-of-its-conversation.test.ts`). **Built, not deployed (2026-11-23, owner decision 1: a call takes the meeting's record shape):** `call-started`, `call-ended` and the voicemail are posted in the visit; every transcript line goes into the call's own transcript conversation (a `meeting-transcript` conversation at an id derived from the visit and the call), posted by the classification's transcriber with the transcript marker and read through `readTranscriptLine`; its people are the call's legs' members. The ingress asks the shared router through its `call-record` alias alone (`call-record-callers.ts`); the router asks its creator (`aeCallTranscript`, served through the role-add alias), and at the end posts the `call-ended-card` and runs the meeting's summary turn on the call's lines (`backend/test/lib/a-call-takes-the-meetings-record-shape.test.ts`). The relay path that posted lines into the visit is removed. **Built, not deployed (2026-11-23, owner decision 2: teardown):** an archive hangs up every live leg of the visit, a member's leave or removal hangs up their legs, and a call's end hangs up its other legs, each leg once (`releaseTelephonyKeys` with the connector's `endCall`, `endCallWhole`; SPEC-TELEPHONY FR19; `backend/test/lib/a-removed-members-call-leg-is-hung-up.test.ts`). **Built, not deployed (2026-11-23, owner decision 3: voicemail summary):** the voicemail's transcription is a line of the call's transcript conversation and the call's end is asked once it lands, so the summary turn runs on it and the visit's owning assistant posts the card and its summary as itself (`backend/test/lib/a-voicemail-is-a-file-of-its-conversation.test.ts`). **Built, not deployed (2026-11-23, owner decision 4: spend limits):** the twilio connector declares `telephony.limits` (the demo: 120 call minutes an hour, two calls at once; defaults otherwise); a call over the hour's minutes, the cap (the account's live calls whose `call-leg` keys a conversation watches, `watchedLiveLegs`) or an open `call-breaker` parameter is not dialed, the person is told through the router's notice and the operators by the `telephony-call-limit` admin notice (SPEC-TELEPHONY FR20, `backend/test/lib/a-call-over-a-spend-limit-is-refused.test.ts`). **Built, not deployed (2026-11-23, owner decision 5: host mute):** a host of the visit (a moderator who is one of the deployment's own people, never a customer) lists the call's phone participants and mutes or unmutes one from the chat app's call view, through the Twilio conference participant update, each toggle opening on the mute Twilio holds for the leg when the call view lists it (`conferenceMutes`); a call's ended card offers no recording, download or join (`meetingFilesOf`, `useConversationMeeting.call-card.test.ts`) (SPEC-TELEPHONY FR21, `backend/test/lib/only-a-host-mutes-a-phone-participant.test.ts`, `CallHostControls.test.tsx`); live behavior **UNVERIFIED**. **Written, not run (step 6):** `TWILIO_CONNECTOR` in the demo config, README step 9, and `a-text-from-the-visit-reaches-the-customer-and-the-reply-comes-back.spec.ts` and `a-call-from-the-visit-rings-both-members-and-is-transcribed-into-it.spec.ts`. **NOT BUILT:** Phase 7's call part, with the ingress URL published by the Connectors stack in SSM and read at call time), voicemail (FR6), the demo config, owner steps and e2e spec (step 6), and Phase 7's call part. **Built, not deployed (owner decision, 2026-11-22): a relayed text or email reply is a full turn of its person** (`relayedTurnOf`; the flow routes it with the person as the sender after the strict read and a live membership and clearance check; the fan-out treats it as theirs, bearing the relay; `backend/test/lib/a-relayed-text-is-a-turn-of-its-person.test.ts`). A call or meeting line stays record-only. **Built, not deployed: `via` is an analytics dimension.** The router reads `AE.relayed.via` on the flow entry alone, as one of `RELAY_VIAS`, declares it beside the entry (`via=` on the turn declaration) and passes `relayedVia` on the async event; the processor stamps it beside the entry; archival writes `messages.relayed_via` (migration 108) and folds it onto the turn (`backend/test/lib/a-relayed-turn-records-how-its-message-arrived.test.ts`). Athena mode reads it from the archived record's metadata; it has no column schema to change.


- IngressApi with `X-Twilio-Signature` verification and ADR-056 limits.
- The Twilio connector: its credential in Secrets Manager, a membership check, REST calls.
- SMS routes and call legs. **Decided (owner, 2026-11-22; DESIGN-TELEPHONY section 7):**
  - **Every text and every call-log entry** (leg joined or left, consent, start and end, each transcript segment attributed to its leg's AppInstanceUser) **is posted into the Amazon Chime SDK channel** through the one send (`backend/lambda/src/lib/chime/send.ts`). Nothing else.
  - **The S3 and Athena archive has them only by following the channel's own stream,** as it has every message. No telephony code writes to the archive, S3 or any table as the place a text or a log lives.
  - **An outbound SMS is the notification bridge's fan-out of a channel message** (FR15). An inbound SMS becomes a channel message as the resolved member before anything else happens.
  - **No transcript file in S3 is the primary copy.** A recording or transcript file, where one exists, is an attachment of the conversation (classification-keyed), referenced by a channel message.
  - **The route and leg watch keys are an index only:** number to (channel, member), `sms-route` and `call-leg` keys the visit watches. They hold no content, hold a hash of a number and never the number, and are never consulted for history. A route is released when its member leaves or the visit archives; an unresolved text is dropped and its sender answered once per window (owner decision, 2026-11-22). The seam needs three small extensions (DESIGN-TELEPHONY section 7).
  - Guarded by `backend/test/a-text-or-call-log-lives-only-in-its-conversation.test.ts`.
- The SMS selector on the fan-out.
- Consent per route.
- An assistant may only propose a call or a text; a person confirms (FR9).

**Scene:**

1. The technician posts "Which door?" in the visit and chooses SMS delivery to the customer.
2. The customer's reply is posted into the visit as the customer.
3. A call is placed from the visit as two leg records, written before dialing, with a consent prompt per party.
4. Each transcript segment is posted into the call's transcript conversation under its leg's AppInstanceUser, and the call ends with its ended card in the visit, rewritten with its summary.

**Done when:**

- SPEC-TELEPHONY's deny tests pass: an unsigned or wrongly signed webhook is refused, and a text from the customer's number with no route opens nothing and is posted nowhere; its sender gets one templated reply per window.
- Neither phone shows the other's number.
- DENY: a route for a removed member, or for a closed visit, posts nothing.
- An assistant's proposed text is sent only after a person confirms (FR9).

**E2E:** `a-text-from-the-visit-reaches-the-customer-and-the-reply-comes-back.spec.ts`.

### Phase 6: real devices

- The technician's app streams to an Amazon Location Service tracker. Geofence and ETA events map onto the Phase 1 contract: a 300 m radius to start, position filtering on, and hysteresis on enter and exit.
- Push goes through the channel flow's `PushNotification`, once SPEC-NOTIFICATION-BRIDGE Appendix B's question is probed.
- A native app adds a custom-scheme redirect on the Okta app.
- `demo:visit` stays as the fallback when there is no phone.

**Superseded by [SPEC-LOCATION-DATA](../../docs/specs/interaction/governance/SPEC-LOCATION-DATA.md) and [DESIGN-LOCATION-DATA](../../docs/specs/interaction/governance/DESIGN-LOCATION-DATA.md) (2026-12-04): location data lives in its own store under stricter rules.** Positions go to a location store of their own (own key, a resource policy naming only its roles, a declared retention window, a reason-required dispatcher read), never onto an event bus. What follows is the first bridge as built and deployed to dev only, holding no positions; DESIGN-LOCATION-DATA section 7 lists what replaces each part.

**Built, deployed to dev only (2026-12-04): the first device bridge and the technician app.** No device has run it against a deployment.

- **The declaration.** `locationTracking` in `backend/deploy.config.json` (`LOCATION_TRACKING` in `deployment-config.ts`, printed by `npm run demo:visit -- config`) names the classification whose people publish (`field`), the own bus and source, the assignment's fields, the ends and the four stage detail types. It is refused at synth where it names an undeclared classification, a bus or source the deployment does not have, or a stage twice (`backend/lib/config/location-tracking.ts`). Undeclared, no tracker exists and no credential reaches one.
- **The stack.** `LocationTracking` (`backend/lib/stacks/location-tracking-stack.ts`) holds the tracker (`<prefix>-positions`, accuracy-based filtering, EventBridge on), the route calculator the ETA comes from, the bindings table, and the bridge (`backend/lambda/src/location-bridge.ts`) with one rule on this tracker's position events and one on the service bus's `visit.assigned` and `visit.completed`. The mapping moved to `backend/lambda/src/lib/location-stages.ts`; `visit-location.ts` adapts it to the visit's names.
- **Binding.** `visit.assigned` carries the site as `siteLat` and `siteLon` (`npm run demo:visit -- assign --site=<lat>,<lon>`); the bridge binds the assignee, by their person id, to the visit and the site, and a newer assignment or `visit.completed` unbinds them. An assignee named by address is not bound. Only the bridge reads the site.
- **The publisher.** The bridge's role is created in the Messaging stack beside the service bus and named as one of its publishers there, so the bus admits its `ae.service` puts with no owner step. Each stage is `{ instance, visitId }`, and `visit.eta` adds `etaMinutes`; no coordinate rides an event.
- **A phone reports only its holder, by two layers.** The `field` vend role may call `geo:BatchUpdateDevicePosition` on the tracker only for the device id equal to its session's `person` tag (`exchangeVendStatements`, inside its permissions boundary). The credential exchange grants a `position` session to that classification alone, and its session policy names the person's own id (`credential-exchange.ts`). Any other classification is refused (`NO_POSITION_TRACKING`) before anything is minted.
- **Erasure.** Offboarding deletes the tracker's history for the person's device id (`BatchDeleteDevicePositionHistory`) and the bridge's binding of them (`positionHistory`, `offboarding.ts`), granted to the offboarding role only where tracking is declared. The export names the store and marks reading it **NOT BUILT**.
- **The app.** `android/` is a native technician app: OIDC sign-in with PKCE, an explicit consent before tracking, a `position` session from the exchange, and a foreground service that publishes the phone's own fixes in small batches, signed with that session, from travel start until the technician stops. Its device id is the person id the exchange's `userArn` names. It holds positions in memory only and never asks for background location ([`android/README.md`](android/README.md)).

Proven by `backend/test/lib/a-phone-reports-only-its-own-position-and-moves-its-visit.test.ts` (the declaration and its refusals, the vend grant, the bridge from binding to departure, DENY: an unbound device, another tracker, another instance, an address, a lost race; the stacks; erasure), `backend/test/credential-exchange.test.ts` (the position session and its refusals), and the app's own JVM tests (`android/app/src/test`). Live behavior **UNVERIFIED**.

**Design (2026-11-23; the mapping is built and unit-tested, no device has run it):**

- **The mapping.** A tracker's position updates become the Phase 1 events on the service bus, through one pure function (`positionStep`, `demo/field-service/visit-location.ts`). `visit.travel_started` is sent once, when tracking starts. `visit.eta` is sent only when the ETA (the route's duration the caller computes for the sample) moved by at least the threshold since the last one sent (5 minutes by default, the same rule `demo:visit drive --threshold` applies). `visit.arrived` is read after two accepted samples in a row inside a 300 m geofence, and `visit.departed` after two in a row outside the exit radius (400 m, the geofence plus a hysteresis band), so a position at the edge sends neither.
- **Position filtering.** A sample less accurate than 100 m, older than the last one accepted, or implying a change in distance faster than 60 m/s is dropped.
- **Tracking runs only from travel start to departure.** A sample before tracking starts or after `visit.departed` is ignored, and the device stops reporting at departure.
- **Only the ETA rides the events.** Each event carries the instance and the visit's id, and `visit.eta` its minutes; no position does (`visitStageDetail`). The state the mapping keeps between samples is the phase, the ETA last sent, a streak count and the last sample's time and distance to the site: never a coordinate.
- **Retention and erasure.** The platform stores no raw track. The tracker's own position history lives in the deployment's Amazon Location Service tracker, under the retention Amazon Location applies to it (30 days), and its device id is the technician's device, not their name; erasing a technician deletes their device's position history from the tracker (`BatchDeleteDevicePositionHistory`) as part of offboarding. **Built (2026-12-04):** the tracker and its offboarding deletion landed in one change, as planned: where `locationTracking` is declared, offboarding deletes the tracker's history for the person's device id and the bridge's binding of them. The mapping's state holds no coordinate, and the bridge's row holds only the site the assignment named. The events themselves carry the visit's id and minutes, and the conversation's notices are the record.
- **The publisher.** The function that runs the mapping puts on the service bus only as a declared publisher: its role's ARN is in `eventBusPublishers.service`, the bus admits a put from it of `ae.service` alone, and denies every other principal and every other source (`createOwnEventBus`), so a tracker's own `aws.geo` event, or any undeclared principal's put, opens and moves nothing. Only `visit.assigned` opens a visit; a stage event reaches only the conversation that watches its visit id. The function and its tracker subscription are built (above); its role is named on the bus by the platform.
- **Consent.** The technician's location consent is recorded before tracking starts (`startTracking` sends nothing without it). Where it is denied, the manual **Arrived** and **Leaving** buttons send the same `visit.arrived` and `visit.departed` events. **Built, not run (2026-11-23):** each button sends its command (`/arrived`, `/leaving`) as the whole message, shown to the people channel Metadata names (`manualStages` and `manualStagesFor`, display hints the creator writes beside `relays`). The stages are the visit type's declaration, `manualStages: { role: 'assignee', kind: 'service-visit', eventBus: 'ae:service', source: 'ae.service', stages: { arrived: { detailType: 'visit.arrived', label: 'Arrived' }, leaving: { detailType: 'visit.departed', label: 'Leaving' } } }`, whose labels are the buttons' words (`manualStageLabels` in the display hint). The router reads the command beside `/person` and puts the stage only where the conversation is open in its classification, its type declares the stage (`manualStagesOf`), the sender holds the declared role on the conversation's own row, and the row lists one `service-visit#<id>` key whose watch item names the conversation (`sendManualStage`, `backend/lambda/src/lib/manual-stage.ts`); a customer, anyone else, another classification's conversation and a closed one put nothing. The event is the one a tracker sends (`visitStageDetail`), on the service bus as `ae.service`; the replies are the platform's generic templates `manual-stage-sent` and `manual-stage-refused`, which the demo words for the visit as the `shared` classification's own templates of those names (`templates/manual-stage-sent.md`, `templates/manual-stage-refused.md`, `MANUAL_STAGE_TEMPLATES`). The router's role holds `events:PutEvents` on the service bus for `ae.service` alone, only where its classification serves a type that takes manual stages (`putManualStageStatements`). Proven by `backend/test/lib/a-technicians-arrived-and-leaving-put-the-stage-a-tracker-would.test.ts` and `frontend/packages/chat/src/components/MessageInput.manual-stage-buttons.test.tsx`.
- **Owner step (deploy):** add the `shared` router's role, `<stack prefix>-router-shared`, to `eventBusPublishers.service` in `backend/deploy.config.json` (`npm run demo:visit -- config` prints it, `EVENT_BUS_PUBLISHERS`). Without it the bus refuses the router's put and the technician is told it could not be sent (`manual-stage-refused`, its `failed` line).
- **OPEN (owner, live):** the native app's redirect, `dev.agentechelon.fieldtech://oauth2/callback`, on the Okta app; a device run against the deployment; the push probe (SPEC-NOTIFICATION-BRIDGE Appendix B).

Proven by `backend/test/demo/a-technicians-position-moves-the-visit-through-its-stages.test.ts` (the mapping, the ETA threshold, the hysteresis, the filtering, and DENY: an undeclared publisher's event opens nothing). Live behavior **UNVERIFIED**.

**E2E:** `a-phone-on-the-route-moves-the-visit-through-its-stages.spec.ts`.

### Phase 7: contact-center routing (Amazon Connect)

**Partly built.** The design is `docs/specs/communication/DESIGN-AMAZON-CONNECT.md`. Built and unit-proven (`backend/test/lib/a-contact-center-routes-and-the-conversation-stays.test.ts`): the `amazon-connect` registry entry, its rule on the default bus pinned to its instance, its adapter, the task's input (a reference, no content), the task grant scoped to one instance and one flow, the agent's admission, and the agent-leg rule. Also built: the chat app's framing by the declared agent workspace alone (`contactCenter.workspaceOrigin`, `backend/test/lib/only-the-declared-agent-workspace-frames-the-chat-app.test.ts`). Built, not run: the escalation starts the task (`/person`, or the assistant's proposal the customer confirms with their own `/person`); the trigger service accepts the platform-recorded `contact-center-contact` kind from the amazon-connect connector's facts alone, at the key path it fixes (`PLATFORM_WATCH_KINDS`); the router makes a fact's agent the run's `person` only where the receiver's own record admitted that person alone; and the visit's `contact-center` workflow (dispatch) adds them to the `agent` role on `CONNECTED_TO_AGENT` and tells the room on `DISCONNECTED`, branching on `event:detailType`. `npm run demo:visit -- setup --contact-center=yes` attaches both (`CONTACT_TRIGGERS`). Proven by `backend/test/lib/a-contact-centers-agent-is-added-to-the-conversation-it-watches.test.ts`. **Built, not run:** the call part (see Calls below), except the callback task a timed-out hold hands the help center. `COMPLETED` is not attached. The deep link is the task's URL reference to the conversation (`taskInput`), built with the connector. **UNVERIFIED** until a spike on the owner's instance: the live detail-type, StartTaskContact's authorized resource types, what the embedded app receives, the Okta `RoleSessionName` mapping, and task pricing.

**Order:**

1. The chat, video and escalation parts, built after Phases 0 and 1 are committed.
2. The call part, built after Phase 5, because it needs Phase 5's IngressApi, Twilio connector and leg records.

**Shape:**

- **Connect routes; AgentEchelon carries the channels.**
  - Chat and video stay in AgentEchelon conversations and meetings.
  - Calls are Twilio PSTN (Phase 5).
  - Never used: Connect telephony, Connect chat, and a Lex assistant inside Connect.
- **An escalation starts a Connect task in a declared queue.** The escalation is a person's request, or an assistant's proposal the person confirms. The task carries a reference (a deep link to the conversation, and its id) and no message content. "Join the help-center meeting" is the same, pointing at the meeting conversation.
- **Connect's contact events come back on EventBridge** as watch triggers:
  - When a contact connects to an agent, a workflow adds that agent to the conversation through a participant role.
  - The agent resolves to an AppInstanceUser through the same IdP, never by a name match.
  - An agent who resolves to nobody, or who is not cleared for the classification, is not added, and the refusal is logged.
  - On disconnect or completion, a workflow records the outcome.
- **The agent works in Connect's agent workspace.** The conversation is embedded as a third-party app, opened on the deep link under the agent's own sign-in.
- **The connector is one adapter plus one registry entry:** vendor `amazon-connect`, and an IAM grant scoped to the declared instance, queue and contact flow.
- **Use-case fields stay in Connect:** queues, skills, routing profiles, schedules and workforce management. The platform does no routing (WT69).

**Calls (after Phase 5):**

**Built, not deployed or run (2026-11-23, owner decision 6: inbound calls from known numbers only):** steps 1 and 2 and the hold message of step 3. The ingress answers a call Twilio delivers as `inbound` only through the caller's `sms-route` key, while the conversation is open, its member a member, their consent to calls recorded for that number, its type relays `call`, a contact center routes its classification and the spend limits allow one more leg; the leg is claimed naming the member and the consent prompt plays (`receiveInbound`, `lib/telephony/call-legs.ts`). On the member's `1` the router is asked `inbound` through its `call-record` alias before anything is posted or transcribed: it re-reads the leg, checks the caller's clearance now, starts the task (the link, the conversation id and the pending leg as a STRING reference, no content) and watches the contact with the caller and the pending leg on its watch item (`startCallTask`). The caller then hears `call-hold` and waits in the conversation's conference. An unknown caller hears `call-not-recognized` once per number hash per day and nothing is opened or posted. Proven by `backend/test/lib/a-customer-calls-support-from-a-known-number.test.ts`. **Built, not deployed or run (2026-11-23, the rest of steps 3 and 4):** the hold timeout: the connector declares `telephony.limits.holdMinutes` (default 5, at most 60; the demo 5); the router creates a `call-hold` deadline before it starts the task, and a hold it cannot time routes nothing; when it comes due with no agent's leg naming the held leg, the caller hears `call-hold.callback` and is hung up, and the call's end card is posted (`endHeldCall`, `lib/telephony/held-calls.ts`; `backend/test/lib/a-held-caller-no-agent-answers-is-ended-in-declared-time.test.ts`). The agent's own leg: after the add step's hand-back, the router reads the contact's watch item and gates the leg with `agentLegRefusal`; the leg is dialed with the agent's consent to calls and claimed as a `call-leg` naming the agent, its peer the caller's leg; an agent without consent gets no leg and the room is told from `call-agent-no-leg` (`connectAgentLeg`, `placeAgentLeg`; `backend/test/lib/a-connected-agent-joins-the-held-call-on-their-own-leg.test.ts`). The router of the classification a contact center routes holds the connector's token and salt, the IngressApi URL's parameter and the release of its own call legs, nothing more (`contactCenterCallWiring`, granted from the Connectors stack onto that router role by its fixed name, integrated edition PLAN section 6.5). **Built, not deployed or run (2026-11-23, owner decision: the callback is a second Connect task):** the timed-out hold is claimed once on the held leg's watch item, and the delivery that claimed it starts a task of purpose `callback` carrying the link, the conversation id and the caller's person id, no content and no phone number, through the router's existing scoped grant; the conversation watches its contact with no held leg, and the room is told from `call-callback`. The agent Connect connects to it is added by the same `contact-center` path and calls the caller back with `placeCall`; nothing is dialed on its own (`startCallbackTask`; `backend/test/lib/a-held-caller-no-agent-answers-is-ended-in-declared-time.test.ts`). Live behavior **UNVERIFIED**.

1. A customer's call reaches a deployment Twilio number. Ingress verifies the signature and resolves the call to (conversation, member) through a route or a leg, exactly as Phase 5 specifies. An unresolved call is refused and opens nothing (FR5).
2. When the call needs support, it becomes a Connect task in the support queue. The task references the conversation and the pending leg, and carries no content.
3. While no agent is connected, the customer's call is held. The hold message comes from a template, never fixed English. A call with no agent within a declared time ends with a callback task; it is never simply dropped.
4. When Connect connects the task to an agent, the agent is added to the conversation and gets their own leg: a Twilio leg to the agent's browser (Twilio Client) or phone. The leg is recorded as a leg of the same conversation, attributed to the agent's AppInstanceUser, with the per-party consent prompt.
5. The transcript is posted into the conversation per leg. Workflows record the call's end and the task's completion.

**Deny tests:**

- The connector cannot start a task on another instance, queue or contact flow.
- A Connect event for a contact the platform never created adds nobody.
- An agent who resolves to nobody, or who is not cleared for the conversation's classification, is not added.
- An agent leg is created only for the agent Connect connected to that contact. The contact must resolve to that agent's AppInstanceUser, who must be a member cleared for the conversation's classification.
- A task carries no message content.

**E2E:** `an-escalation-routed-by-connect-adds-the-agent-to-the-conversation.spec.ts` (written, not run) and `a-customer-calls-support-and-the-agent-joins-the-visit.spec.ts` (written, not run).

## 5a. The process, its hand-offs and its steps

The demo follows the platform's workflow practice the way the incident demo does (ADR-061, ADR-067, SPEC-WORKFLOWS-AND-TASKS, DESIGN-PROCESSES, and the shipped `incident-triage`, `ops-room`, `incident-watch` and `customer-messaging`):

- Every visit stage is a labeled workflow step, so the Processes view names and times it, whoever started it.
- Who acts is declared, by participant role or assistant role, with `decidedBy` where a person decides. No step names a person.
- Every message a person reads comes from a template (persona plus language), never fixed English.
- A wait is a WT20 `wait` or a task deadline, never polling (D6).
- An edge branches on a typed value (`task:state`, `task:outcome`, `event:<field>`), never on parsed text (D11).
- A step that fails tells the conversation why from a template and ends the run with a failure, as `incident-triage`'s `tell-not-opened` does.
- Work that moves between assistants, teams or classifications moves by a process hand-off (DESIGN-PROCESSES sections 4 and 12): typed, a reference and never content, put on the process event bus by the sending classification's router alone, and attached by the trigger service. No step calls another classification directly.

### The process

`service-visit`, on the dispatch assistant's version (`dispatch-shared`, `serviceVisitProcess` in `visit-workflows.ts`), imported with that version through the portable-profiles route. It links the visit's workflows by one process id: `visit-assigned` starts the process and records it on the visit conversation, and each later stage's run joins it (`watchedConversationProcess`, a run a keyed watch starts joins the process its conversation recorded, where its version links the workflow into the same process). **Built** for Phase 1's workflows; the hand-off receivers below are not.

| Hand-off | From | To | Fields | Status |
|---|---|---|---|---|
| `service-visit.troubleshooting` | visit (`shared`) | the technician's workspace (`field`) | `visit` (id) | Built, not run: put on arrival (`visit-arriving`), attached at `field` to the workspace that watches the visit's key (`handoffKey: { field: 'visit' }`) |
| `service-visit.summary` | the workspace (`field`) | the visit (`shared`) | `visit` (id), `summary` (`ref`, the release store) | Built, not run: put by the field router after the technician's approval, the exact text recorded as a release item first by the field task service; attached at `shared` to the visit that watches the visit's key. The one hand-off that moves content (DESIGN-PROCESSES section 13) |
| escalation | visit (`shared`) | support, in the same conversation | | Built, not run: no hand-off. `/person`, or the customer's confirmed `request_person` proposal, adds the type's `support` role to the visit itself (owner decision: there are no customer-only conversations), and starts the Connect task where Phase 7 is declared (`startEscalationTask`, `lib/router/turn-exits.ts`) |
| `service-visit.callback` | visit (`shared`) | the help center (`support`) | `visit` (id), `rating` (number) | Built, not run: put on `rated_1` or `rated_2`, attached at `support` to the `help-center` team conversation (target "New conversation") |
| workspace to help-center call | workspace (`field`) | the workspace's own meeting | | Built, not run: same conversation, so no hand-off; the specialist is added for the call alone (C.7.9) |
| Connect task to the agent add | `aws.connect` contact event | the visit (`shared`) | the contact id the visit watches | Phase 7. A connector fact through a watch trigger, not a process hand-off: Connect is outside the platform |

Every hand-off's source is `ae.process.shared`. The process bus denies it to every principal but the shared router's role, by ARN (`processBusSenderPolicy`), and that role's own grant puts nothing else (`putOwnProcessSourceStatement`). Proven for this process by `backend/test/demo/a-service-visit-is-one-process.test.ts`.

### The kind of each step

| Phase | Workflow (version) | Step | Kind | Who | Status |
|---|---|---|---|---|---|
| 1 | `visit-assigned` (dispatch) | Assigned | deterministic: `send` `visit-assigned` | the room | Built, not run |
| 1 | `visit-on-the-way` (dispatch) | On the way | deterministic: `send` | the room | Built, not run |
| 1 | `visit-eta-changed` (dispatch) | Arrival time changed | deterministic: `send` | the room | Built, not run |
| 1 | `visit-arriving` (dispatch) | Arrived | deterministic: `send` | the room | Built, not run |
| 2 | `visit-arriving` (dispatch) | Troubleshooting handed over | deterministic: `handoff` `troubleshooting`; a failure tells the assignee privately and ends failed | shared router | Built, not run |
| 2 | `read_device_photo` (field-assist) | Photo read | judgment: a task on `PHOTO_READING_MACHINE`, the reading recorded as one of `retake`, `no_match`, `hazardous`, `step_given`; edges on `task:state` | `assistantRole: primary` | Built, not run |
| 2 | `read_device_photo` (field-assist) | Hazardous step confirmed | steps: `approval` task, `decidedBy: ['technician']` | participant role `technician` | Built, not run |
| 3 | `visit-summary` (field-assist) | Summary drafted | judgment: agent step, `deliver: file` | the troubleshooting assistant | Built, not run |
| 3 | `visit-summary` (field-assist) | Summary approved | steps: `approval` task, `decidedBy: ['technician']`, edges on `task:state` | participant role `technician` | Built, not run |
| 3 | `visit-summary` (field-assist) | Summary released | deterministic: `handoff` `summary` reading `release:approve`; refused unless approved by a press; a failure tells the workspace and ends failed | field task service writes the release, field router puts | Built, not run |
| 3 | `visit-summary` (dispatch) | Summary posted | deterministic: `send` with `release: 'event:summary'`, the text posted verbatim | shared router | Built, not run |
| 3 | `visit-completed`, `visit-departed` (dispatch) | Completed, Left | deterministic: `send` | the room | Built, not run |
| 3 | `visit-completed`, `visit-departed` (dispatch) | Completed and left | deterministic: `wait: { stages }`, the arrival completing the pair goes on | none | Built, not run |
| 3 | `visit-completed`, `visit-departed` (dispatch) | Before the rating | deterministic: WT20 `wait` (one minute) | none | Built, not run |
| 3 | `visit-completed`, `visit-departed` (dispatch) | Rating | steps: platform `rating` task, `decidedBy: ['customer']`, edges on `task:state`, `onDeadline` to done | participant role `customer` | Built, not run |
| 3 | `visit-completed`, `visit-departed` (dispatch) | Comment | steps: `form` task, one text field | participant role `customer` | Built, not run |
| 3 | `visit-completed`, `visit-departed` (dispatch) | Callback asked | deterministic: `handoff` `callback` with `value:1` or `value:2`; a failure tells the assignee privately and ends failed | shared router | Built, not run |
| 3 | `callback-asked` (support-desk) | Callback | steps: platform `callback` task, edges on `task:state` | participant role `help-center` | Built, not run |
| 3 | platform (router, type) | Support asked | deterministic: `/person` (WT28) adds the type's `support` role (`aeRoleAdd`, served only through the creator's `role-add` alias, which the own router alone may invoke); the room is told from a template | the customer, or any member | Built, not run |
| 4 | `call_help_center` (field-assist) | Help center call | steps: the request's own task, the meeting offer's states, edges on `task:state` | the requester | Built, not run |
| 4 | `call_help_center` (field-assist) | Call started | deterministic: `start_meeting`; a failure tells the workspace and ends failed | the field router | Built, not run |
| 4 | `call_help_center` (field-assist) | Specialist added | deterministic: `add` of `specialist` with `during: 'meeting'`, its backstop scheduled first; nobody added tells the workspace and ends failed | the field router, the field creator | Built, not run |
| 4 | `request_still` (field-assist) | Still asked | deterministic: `send` to participant role `technician` | the technician | Built, not run |
| 7 | platform (shared router) | Connect task | deterministic: `StartTaskContact` with the conversation's link and id, no content; the visit watches the contact id | shared router alone | Built, not run; IAM resource types **UNVERIFIED** |
| 7 | `contact-center` (dispatch) | Agent added | deterministic: WT127 add of the `agent` role's one holder, the run's confirmed fact `person`; a failure tells the room and ends failed | `CONNECTED_TO_AGENT` fact | Built, not run |
| 7 | `contact-center` (dispatch) | Support finished | deterministic: `send` of `visit-contact-ended`, its own condition `event:detailType` | the room | Built, not run |
| 7 | platform (shared router) | Call held | deterministic: `call-hold` deadline at `holdMinutes`, created before the task; the caller hears `call-hold` | the held caller | Built, not run |
| 7 | platform (shared router) | Hold timed out | deterministic: `call-hold.callback`, the leg hung up, the end card posted, and one `callback` Connect task started (claimed) | the held caller | Built, not run |
| 7 | platform (shared router) | Agent's leg | deterministic: after the add step's hand-back, `agentLegRefusal`, then the agent's leg with their consent; no leg tells the room `call-agent-no-leg` | the connected agent | Built, not run |

### Open questions (owner)

1. **Settled (owner, 2026-11-22): option (b).** The workspace is opened by a second opener on `visit.assigned` on the service bus, at `field`, admitting the named technician as Phase 1 admits the visit's people, and watching the same visit key. No person rides a hand-off. Built: the `visit-workspace` type, and `backend/test/lib/a-visit-workspace-admits-only-the-technician.test.ts`.
2. **Settled (owner, 2026-11-22): build both.** A generic `add` step adds a participant role's holders to the run's own conversation at its own classification, admitted against it (`role-additions.ts`), and `/person` is the declared command. Built: `backend/test/lib/a-person-is-brought-into-the-same-conversation.test.ts`.
3. **Settled (owner, 2026-11-22):** only the `shared` router role holds `connect:StartTaskContact`, on the declared instance and flow (`contactCentersAt`); every other classification's router holds no Connect grant.
4. **Settled (owner, 2026-11-22): a hand-off that has the dispatch assistant post the approved text, as a narrow, explicit, approved release (A); generic `rating` and `callback` machines and a `help-center` type (B); "left" gates the rating request, not the notice (C).** The question as it stood: The troubleshooting assistant drafts it at `field` and the technician approves it there, but a hand-off carries references only and the dispatch assistant's role at `shared` cannot read a `field` conversation, so the approved text has no path to the visit. Options: (a) the dispatch assistant drafts the summary at `shared` from what the visit holds and the technician approves it privately in the visit (the 5a table's first shape); (b) the technician's approval posts the approved text into the visit as the technician's own message, since only the technician holds both clearances; (c) a declared, person-approved downgrade carrier from `field` to `shared` (new core mechanism). Also open: what "left requires both" gates, the departure notice or the rating.

## 6. Gaps

- **No role bears any person (tenet D1), built, not deployed (2026-11-22):** every service read about a person (membership, moderation, a person's conversations) bears the service admin by its exact ARN (`SERVICE_ADMIN_ARN`, `serviceAdminArn`), an assistant or a declared relay; a queued message is read bearing its responder and shown to the caller by the targeted-message rule (`callerSees`). `KNOWN_PERSON_READS` is deleted, and the synth test `no role bears any person` covers the app `bin/backend.ts` builds with every capability (`backend/test/every-role-a-credential-is-minted-on-carries-a-boundary.test.ts`). **Unverified live:** that `ListChannelMembershipsForAppInstanceUser` and `SearchChannels` authorize the service admin bearer alone; the deny-tests run after the next deploy.

- **Customer provisioning:**
  - the customer pool (an owner step) and its app client;
  - the customer's clearance (`shared`, fixed on the issuer);
  - the phone number for their SMS route (Phase 5), with SMS consent captured at sign-up (FR17).
- **Technician provisioning:** technicians are created in Okta and admitted at their first sign-in (`on-first-sign-in`), or provisioned with `POST /users/provision`. The cast's `--issuer <id>` creates the cast's people of another Cognito pool issuer in that pool (the demo's customer, `--issuer customers`), and says where an OIDC issuer's people come from instead (built, `backend/test/provision-test-users-secret.test.ts`).
- **Location privacy:** store the ETA only, never the raw track. Set a retention period, and erase on offboarding.
- **Consent:** location (Phase 6), SMS (FR17) and call transcription (FR7).
- **Expiration:** the visit expires 30 days after its last message, following the ops precedent. The workspace takes the same.
- **Event detail values for watch workflows** (section 4), for the ETA's minutes.
- **Owner manual steps:**
  - the customer pool and its app client;
  - the Okta org, its SPA app and its groups claim;
  - the Twilio account, verified numbers and purchased pool numbers;
  - the Connect instance, queue, contact flow, workspace app and the agents' SAML;
  - each credential, in Secrets Manager.
- **Costs (estimates, UNVERIFIED):**
  - three more assistant stacks (`shared`, `field` and `support`) at the deployment's idle cost;
  - Twilio trial credit for the demo;
  - Connect tasks at Connect's per-task price;
  - Amazon Location Service tracker positions at its per-position price.

## 7. Process

- **Tests:**
  - targeted `npm run test:slice` while building;
  - one sharded pass at the end (`node scripts/run-test-shards.mjs --shards=12`, one shard at a time).
- **Deploys:** `npm run deploy:stack`, only when the owner says.
- **Drivers:** `demo:outage` has `setup`, `outage`, `recover`, `status` and `reset`, and `demo:visit` follows its shape. The ops event is put by `backend/scripts/send-ops-event.mjs`.
- **Commits:** `git commit --only <paths>`.

## 8. Open questions (owner)

- Which phase is the first public demo? Phases 0 to 3 tell a complete story without telephony or meetings.
- Is the technician app a web app (today's `oidc` redirect works) or native (it needs a custom-scheme redirect)?
- Pool size per open visit conversation (DESIGN-TELEPHONY section 7).
- SMS consent capture at customer sign-up (FR17).

Closed: a hold that timed out is called back through a second Connect task, purpose `callback`, which the agent answers with the outbound call path (owner, 2026-11-23; DESIGN-AMAZON-CONNECT section 8, step 6).
