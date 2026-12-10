# Field service: a visit the customer follows, and support can always join

Stratum Technologies services the Stratum Edge Gateway on customers' sites. A service visit is one AgentEchelon conversation the customer and the technician share: the dispatch assistant posts each stage of the visit from the events the scheduling system sends, and the technician never types a status update. Technicians sign in with Okta, customers through their own customer pool, and Stratum's support team can read any customer's conversation and step in.

**Status: Incomplete, not tested.** Phase 0 (the scaffold) and Phase 1 (the visit and its status notices) are built; later phases are partly built. Nothing here has run end to end against a deployment, and its e2e specs have not passed on one. The phases that follow are in [PLAN.md](PLAN.md).

## What is here

| File | What it is |
|---|---|
| `PLAN.md` | The build plan: what each phase adds, what is built, and what is blocked |
| `WALKTHROUGH.md` | Presenting the demo, then each scene |
| `deployment-config.ts` | The example `profiles` set, the conversation types (`service-visit`, `visit-workspace`, `help-center`) and the two issuer entries for `backend/deploy.config.json` (`npm run demo:visit -- config` prints them) |
| `visit-location.ts` | The tracker mapping: a technician's position as the visit's stage events (`positionStep`), adapted from the platform's `location-stages.ts` |
| `android/` | The technician app: sign-in, consent, and the phone's own position to the deployment's tracker (Phase 6) |
| `visit-desk-assistant-manifest.ts` | The customer assistant's first version: persona, intents (visit status, the gateway from the customer guide, a person on request) and boundary |
| `dispatch-assistant-manifest.ts` | The dispatch assistant's first version: persona, intents, boundary and workflows |
| `field-tech-assistant-manifest.ts`, `support-desk-assistant-manifest.ts` | The troubleshooting and support assistants' first versions: persona, intents, boundary and workflows |
| `visit-workflows.ts` | The visit's notices, one workflow per stage, and the watch triggers that run them |
| `templates/` | The notice templates the dispatch assistant publishes |
| `routes/` | Recorded drives `npm run demo:visit -- drive` replays |

The assistants' personas, intents and boundaries are in [`../stratum-company/`](../stratum-company/README.md) beside the other Stratum assistants. The customer guide the customer assistant answers from is `../stratum-company/context/shared/edge-gateway-customer-guide.json`, which the demo seed uploads with the rest of the company context.

## Who reaches what

| Who | From | Reaches |
|---|---|---|
| Customer | customer pool issuer | shared |
| Technician or specialist | Okta groups | shared, field |
| Support | employees' pool `support` group | internal set + shared + field |
| Other employees | existing groups | internal set |

`shared` is a classification whose audience is `shared`: its conversations hold the deployment's own people and its customers at once, so a customer's own chats and every service visit are held there. `field` is the technicians' and specialists' own classification, which no customer reaches. The rules are in [SPEC-CONVERSATION-SECURITY](../../docs/specs/interaction/governance/SPEC-CONVERSATION-SECURITY.md), "The shared audience".

A person's clearance is the one declared classification whose grants are exactly what they hold. An employee who needs field conversations goes in `support`, not in `field`: `premium` and `field` together is a union no classification can declare, and the exchange vends it nothing.

## The visit's events

The scheduling system (here, `npm run demo:visit`) puts each event on the deployment's own service bus, `<stack prefix>-service`, source `ae.service`. Every event carries `detail.instance` (the deployment's instance name) and `detail.visitId`.

The service bus is created by the `Messaging` stack. Its resource policy lets only the principals in `eventBusPublishers.service` put, and only `ae.service`: every other principal and every other source is denied. An `ae.service` event on the default bus opens nothing, because the visit's opener rule listens on the service bus alone. Only the trigger service writes the visit's watch rules there. Declare the scheduling system's role, your own principal for `npm run demo:visit`, and the `shared` classification's router role, which puts a technician's manual Arrived and Leaving, in `backend/deploy.config.json` (`npm run demo:visit -- config` prints the entry):

```json
"eventBusPublishers": { "service": ["arn:aws:iam::<account>:role/<your scheduling system or operator role>", "arn:aws:iam::<account>:role/<stack prefix>-router-shared"] }
```

| Detail type | Extra detail | What it does |
|---|---|---|
| `visit.assigned` | `assignee`, `customer`, `label`, `summary` | Opens the visit conversation at `shared`, with the assignee as its lead and moderator and the customer as a member, and posts the first notice. Opens the technician's private workspace at `field` beside it, admitting the assignee alone |
| `visit.travel_started` | `etaMinutes` | "Your technician is on the way" |
| `visit.eta` | `etaMinutes` | "Your technician's arrival time has changed", put only when the ETA moves by five minutes or more |
| `visit.arrived` | | "Your technician has arrived", then troubleshooting is handed to the technician's workspace |
| `visit.completed` | | Phase 3 |
| `visit.departed` | | Phase 3 |

`assignee` and `customer` are entries the directory resolves: `okta|tech@example.com` for a technician, `customers|customer@example.com` for a customer, or an AppInstanceUser ARN. Each is admitted against `shared`; a person who resolves to nobody or is not cleared is not added. The visit watches its `visitId`, and each later event reaches it through a watch trigger.

Use-case facts (the ETA, the job address) ride the event for the deployment's own systems and are never platform fields. A watch workflow is told the event's detail type and the visit id, not its detail, so no notice names the ETA's minutes yet (**NOT BUILT**, PLAN section 4).

## The service-visit process

A visit is one process, `service-visit`, on the dispatch assistant's version (`serviceVisitProcess` in `visit-workflows.ts`), as the ops team's incident response is one. `visit-assigned` starts it and records it on the visit conversation, and each later stage's run joins it, so the console's Processes view shows the visit's stages under one process id, each a labeled, timed step.

Every step is declared by its kind: a deterministic step is a `send` of a template, a `wait` or a `handoff`; a judgment is an agent step; a decision a person makes is a task whose `decidedBy` names a participant role. Edges branch on typed values only, and a failed step tells the conversation why and ends the run with a failure.

Work that moves between classifications moves by a process hand-off, put by the shared router alone on the process event bus and attached by the trigger service. The process declares three, each carrying the visit by its id and never its content:

| Hand-off | From | To | Fields |
|---|---|---|---|
| `service-visit.troubleshooting` | the visit (`shared`) | the technician's workspace (`field`) | `visit` |
| `service-visit.escalation` | the visit (`shared`) | support (`support`), routed by Amazon Connect where declared | `visit`, `asked` |
| `service-visit.callback` | the visit (`shared`) | the help center (`support`) | `visit`, `rating` |

A customer can always bring support in: sending `/person` in the visit adds the people of the `support-on-duty` membership group who are cleared for `shared` to the same conversation, and, where the Connect connector is declared, starts a Connect task pointing at it. The command is the conversation type's, read before any assistant's version, so no version can remove it. Add your support people to `support-on-duty` in the deployment's pool.

The `troubleshooting` hand-off is built; the `escalation` and `callback` hand-offs' sending steps and receivers are **NOT BUILT**. The step-kind table for every phase, and the owner questions the receivers wait on, are in [PLAN.md](PLAN.md) section 5a.

## Setup

Deploys are held: these steps are what the owner runs once they lift. Before each deploy, `npm run ready` (from `backend/`) synthesizes with `deploy.config.json` and names every secret, partner event source and example placeholder still missing, without deploying anything.

### 1. The customer pool (owner)

1. In the AWS console, create a Cognito user pool for customers, with self sign-up and email sign-in, a managed-login domain (the chat app's "Customer sign-in" button signs in there), and a public app client with the authorization code grant, the `openid`, `email` and `profile` scopes, and `<chat app origin>/callback` and `http://localhost:5173/callback` as callback URLs.
2. Add its entry to `issuers` in `backend/deploy.config.json`, from `npm run demo:visit -- config`:

```json
{
  "id": "customers",
  "kind": "cognito-pool",
  "pool": "us-east-1_XXXXXXXXX",
  "audience": ["<the customer pool app client id>"],
  "displayName": { "en": "Customer sign-in" },
  "clearance": { "fixed": ["shared"], "classifications": ["shared"] },
  "outsidePeople": true
}
```

Its people reach the shared classification and nothing else. `outsidePeople: true` says they are from outside the deployment: the entry lists only outside and shared classifications and never declares `admin`.

### 2. The Okta org (owner)

1. Create an Okta Integrator Free Plan org (its terms are **UNVERIFIED**).
2. Add an OIDC single-page app with PKCE. Sign-in redirect URIs: `<chat app origin>/callback` and `http://localhost:5173/callback`. Add the chat app's origin to Trusted Origins.
3. Create the groups `FS-Technicians` and `FS-HelpCenter`, and add a `groups` claim to the ID token, filtered to groups starting with `FS-`.
4. Add the entry to `issuers` (from `npm run demo:visit -- config`, with your org's issuer and client id):

```json
{
  "id": "okta",
  "kind": "oidc",
  "issuer": "https://<your-org>.okta.com/oauth2/default",
  "discoveryUrl": "https://<your-org>.okta.com/oauth2/default/.well-known/openid-configuration",
  "audience": "<the Okta SPA client id>",
  "directory": "claims",
  "provisioning": "on-first-sign-in",
  "displayName": { "en": "Sign in with Okta" },
  "clearance": {
    "groups": { "map": { "FS-Technicians": "field", "FS-HelpCenter": ["field", "fs-help-center-on-duty"] } },
    "classifications": ["shared", "field"]
  }
}
```

The guide is [IDENTITY-PROVIDER-GUIDE](../../docs/guides/user/IDENTITY-PROVIDER-GUIDE.md), "Groups from your provider". Its e2e has not run against any Okta tenant (**UNPROVEN**).

### 3. The deployment's own pool

An issuer reaches the shared classification only by listing it, so the deployment's own pool lists its classifications, `shared`, `field` and `support` among them, for support employees to keep their clearance:

```json
{
  "id": "deployment",
  "kind": "cognito-pool",
  "pool": "self",
  "admin": true,
  "clearance": { "groups": true, "classifications": ["basic", "standard", "premium", "shared", "field", "support", "admin"] }
}
```

### 4. The profiles set and the conversation types

Replace `profiles` in `backend/deploy.config.json` with the set `npm run demo:visit -- config` prints: the shipped `basic`, `standard` and `premium`, plus `shared` (with its `dispatch` role), `field` and `support`. Each adds an assistant stack.

Set `conversationTypes` to the three types it prints: the visit (`service-visit`, at `shared`), the technician's workspace (`visit-workspace`, at `field`) and the help center's standing conversation (`help-center`, at `support`). They are the deployment's own types, beside the core ones, and none exists without this entry: no visit, no workspace, no Help Center and no service bus. Their openers on `ae:service` declare the service bus, and the visit's `manualStages` are the technician's Arrived and Leaving (DESIGN-CONVERSATION-TYPES section 8). Then deploy, when the owner says:

```bash
cd backend && npm run deploy
```

### 5. The people

```bash
cd backend && npm run provision-test-users -- --cast field-service-demo
```

That creates the dispatcher and a support employee in the deployment's own pool. The demo's customer is created in the customer pool, signed in once through the credential exchange, and recorded in the same secret:

```bash
cd backend && npm run provision-test-users -- --cast field-service-demo --issuer customers
```

Other customers sign up in the customer pool themselves. Technicians are created in Okta and admitted at their first sign-in, because the Okta entry is `on-first-sign-in`: the app's assignment and a mapped group are the gate. A deployment that declares `provisioned-only` instead provisions each technician before their first sign-in: `POST /users/provision` on the admin API (signed as an administrator, [API-GUIDE](../../docs/guides/developer/API-GUIDE.md)) with this body, where the subject is the technician's Okta `sub`:

```json
{ "issuer": "okta", "subject": "<the technician's Okta sub>" }
```

### 6. The assistants' versions and templates

Each assistant's templates are the list its module exports, so a loop publishes exactly what its workflows say. The `dispatch-shared` assistant's notices (`VISIT_TEMPLATES`):

```bash
cd backend && for t in $(node -p "require('../demo/field-service/visit-workflows.js').VISIT_TEMPLATES.join(' ')"); do npm run template -- put shared ../demo/field-service/templates/$t.md --assistant dispatch-shared --activate; done
```

What a technician is told of a manual Arrived or Leaving, in the visit's words, as the `shared` classification's own templates of the platform's generic `manual-stage-sent` and `manual-stage-refused` (`MANUAL_STAGE_TEMPLATES`), so every assistant in a `shared` conversation says them:

```bash
cd backend && for t in manual-stage-sent manual-stage-refused; do npm run template -- put shared ../demo/field-service/templates/$t.md --activate; done
```

The customer assistant (`visit-desk`), which answers a customer about their visit and their gateway and offers to bring support in:

```bash
cd backend && npm run assistant -- import visit-desk --manifest ../demo/field-service/visit-desk-assistant-manifest.js --export visitDeskAssistantManifest
```

The dispatch assistant's first version (`dispatch-assistant-manifest.ts`, built by `npm run demo:visit -- config` or any `tsc`), imported through the portable-profiles route, which lands it as a draft, validates it and activates it:

```bash
cd backend && npm run assistant -- import dispatch-shared --manifest ../demo/field-service/dispatch-assistant-manifest.js --export dispatchAssistantManifest
```

The troubleshooting assistant (`field-assist`), which reads the technician's photos in the visit's private workspace, drafts the visit summary and calls the help center (`FIELD_TECH_TEMPLATES`):

```bash
cd backend && for t in $(node -p "require('../demo/field-service/field-tech-assistant-manifest.js').FIELD_TECH_TEMPLATES.join(' ')"); do npm run template -- put field ../demo/field-service/templates/$t.md --assistant field-assist --activate; done
cd backend && npm run assistant -- import field-assist --manifest ../demo/field-service/field-tech-assistant-manifest.js --export fieldTechAssistantManifest
```

The support assistant (`support-desk`), which hands the help center a callback after a low rating (`SUPPORT_DESK_TEMPLATES`):

```bash
cd backend && for t in $(node -p "require('../demo/field-service/support-desk-assistant-manifest.js').SUPPORT_DESK_TEMPLATES.join(' ')"); do npm run template -- put support ../demo/field-service/templates/$t.md --assistant support-desk --activate; done
cd backend && npm run assistant -- import support-desk --manifest ../demo/field-service/support-desk-assistant-manifest.js --export supportDeskAssistantManifest
```

### 7. The watch triggers

```bash
cd backend && npm run demo:visit -- setup
```

That also allows the visit's `troubleshooting` hand-off and attaches it at `field` to the workspace that watches the visit's id, so the technician's workspace is told when they arrive. It allows the visit events in the event policy and attaches one watch trigger per later event, each running its workflow in the visit that watches the event's `visitId`. The trigger service writes each watch rule on the service bus, where alone the visit events arrive. The same can be done in the console: Assistants, the event triggers, an AgentEchelon event with source `ae.service`, target "watched", type `service-visit`, kind `service-visit`, key path `$.detail.visitId`.

### 8. Amazon Connect (Phase 7, owner)

Phase 7 routes an escalation to a support agent through Amazon Connect, while the conversation stays AgentEchelon's ([DESIGN-AMAZON-CONNECT](../../docs/specs/communication/DESIGN-AMAZON-CONNECT.md)). Its connector, rule, admission rules, escalation task, agent add and outcome workflow are built, not run; the chat app's framing by the declared agent workspace is built too. The call part is **NOT BUILT**. The owner's steps:

1. Create a Connect instance with SAML 2.0 identity management, linked to the Okta org (an AWS SAML app whose `RoleSessionName` is the agent's user name, and whose relay state is `https://<region>.console.aws.amazon.com/connect/federate/<instance id>`).
2. Create the `support` queue, and a contact flow that puts a task in it. Note the flow's id.
3. Add the support agents as Connect users, each named as the SAML `RoleSessionName` names them, and provision each under the deployment's pool by their Connect user id: `POST /users/provision` with `{ "issuer": "deployment", "subject": "<Connect user id>", "personArn": "<their AppInstanceUser>" }`.
4. Add the chat app as a third-party application in Connect (Integrations): access URL and approved origin the chat app's origin, contact scope per contact. Note the instance's agent workspace origin (`https://<instance alias>.my.connect.aws`): the connector declares it as `contactCenter.workspaceOrigin`, the one origin the chat app lets frame it.
5. Add the connector to `connectors` in `backend/deploy.config.json` (`AMAZON_CONNECT_CONNECTOR` in `deployment-config.ts`, with your instance, flow and origin), and `connectors` to `capabilities`.
6. Attach the contact's facts to the visit: `cd backend && npm run demo:visit -- setup --contact-center=yes`. The agent Connect connects is added to the visit's `agent` role, and the room is told when the contact ends.

### 9. Twilio texts and calls (Phase 5, owner)

The technician and the customer text and call each other from the visit conversation, and every text, call line and voicemail is a message of that conversation ([DESIGN-TELEPHONY](../../docs/specs/communication/DESIGN-TELEPHONY.md)). Built, not deployed. The owner's steps:

1. Create a Twilio account. A trial account works for the demo: it texts and calls only numbers verified on it, and its messages start with a trial notice.
2. Verify the technician's and the customer's phone numbers on the account (Phone Numbers, Verified Caller IDs). Each person's number is the one their own issuer holds for them (the pool's verified `phone_number`); the platform never stores it.
3. Buy one number with SMS and voice. It is the number every text and call of the visit comes from.
4. Store the account's auth token as the connector's one secret, named `<prefix>/connector/twilio-visit/twilio-auth-token`, where `<prefix>` is the deployment's resource prefix:

   ```bash
   aws secretsmanager create-secret --name "<prefix>/connector/twilio-visit/twilio-auth-token" --secret-string "<auth token>"
   ```

   The salt every number is hashed with, `<prefix>/connector/twilio-visit/ingress-salt`, is created by the deploy. Never set or rotate it by hand: a new salt frees every route and forgets every consent, which are keyed by the hashes it made.
5. Add the connector to `connectors` in `backend/deploy.config.json` (`TWILIO_CONNECTOR` in `deployment-config.ts`, with your account SID and your number), and `connectors` to `capabilities`. Deploy the Connectors and Notifications stacks.
6. Point the number's messaging webhook at `<IngressApiUrl>/twilio/twilio-visit/sms` (HTTP POST). `IngressApiUrl` is the Connectors stack's output. A call's own webhooks are set on each call the platform places, so the number needs no voice webhook; a call to the number is refused, because no leg is watched for it.
7. Each person gives their own consent in the chat app, Account settings: "Texts" for texts and "Calls" for calls, each at the number their account holds. Nothing is texted or dialed without it.

8. Pass the chat app's origin as `appUrl` in the Connectors stack's context, so a step-up text carries its sign-in link. Without it the text carries the code alone.

A decision sent by text, such as the technician's `/arrived` or `/person`, is never applied on the text alone ([DESIGN-CONNECTOR-PERSON-MESSAGES](../../docs/specs/interaction/governance/DESIGN-CONNECTOR-PERSON-MESSAGES.md) section 7). The text is posted as the person's words, the assistant says nothing was changed yet, and one text goes to the number the person's account holds: a six-digit code, valid 10 minutes, and a sign-in link. Texting the code back applies the decision and accepts the person's decisions on that route for 10 minutes. Opening the link and signing in puts the decision in the visit's message box for the person to send. A decision in an email reply gets the sign-in link by email. A call into support asks for the code on the keypad, texted to the number on record, before a contact-center task starts.

A text is a person's message that mentions a member and asks for SMS (`notify.sms`); the composer's **Also text** control asks for it, for the one message, and is shown only where the visit's type relays texts. A call is the call button beside a member in the visit's member list, or the assistant's proposal the person confirms; both phones ring from the bought number, and each person is asked before anything they say is transcribed. A callee who does not answer gets a voicemail, posted in the visit under the caller with its transcription.

### 10. The technician's phone (Phase 6)

1. Add `locationTracking` to `backend/deploy.config.json` (`LOCATION_TRACKING`, printed by `npm run demo:visit -- config`) and deploy. That stands up the tracker, the route calculator and the bridge; the bridge is named as a service bus publisher with no further step.
2. Register `dev.agentechelon.fieldtech://oauth2/callback` as a sign-in redirect on the Okta app the technicians use.
3. Build the app in `android/` with the deployment's issuer, person API and tracker in its `local.properties` ([`android/README.md`](android/README.md)), and sign in as a `field` technician.
4. Assign a visit with its site: `cd backend && npm run demo:visit -- assign --assignee=<their AppInstanceUser ARN> --customer=<entry> --site=<lat>,<lon>`. The technician agrees to share their position, presses Start, and drives: the visit is told they are on the way, their ETA, that they arrived and that they left. Without a phone, `npm run demo:visit -- drive` replays a recorded route.

## Reset

```bash
cd backend && npm run demo:visit -- reset
```

That forgets the current visit, so the next `assign` opens a new one. Archive the last visit conversation in the console to close it. A visit conversation expires 30 days after its last message.

## Verified by

- `backend/test/a-shared-classification-is-reached-from-both-sides.test.ts`: who reaches what, and the synth refusals.
- `backend/test/lib/an-event-names-its-people-by-field.test.ts`: the visit's people, admitted by field.
- `backend/test/demo/the-field-service-config-is-valid.test.ts`: this demo's configuration passes the synth rules.
- `backend/test/demo/the-visit-driver-emits-what-the-visit-watches.test.ts`: the driver, the triggers and the templates.
- `backend/test/lib/a-text-steps-up-with-a-code-sent-to-the-number-on-record.test.ts` and `backend/test/lib/a-sign-in-link-is-spent-once-by-its-own-person.test.ts`: a decision by text or email reply is stepped up.
- `backend/test/demo/a-service-visit-is-one-process.test.ts`: the process, its labeled template steps, its typed hand-offs, and that only the shared router may put them.
- `backend/test/lib/a-watched-conversations-events-join-its-process.test.ts`: each later stage joins the visit's process.
- `backend/test/lib/a-service-event-reaches-only-from-its-own-bus.test.ts`: the service bus's policy, the opener rule on it, and the trigger service's watch rules there.
- `backend/test/lib/a-phone-reports-only-its-own-position-and-moves-its-visit.test.ts`: the technician's phone moves the visit, reports only its holder, and is erased with them.
- `tests/e2e/a-visit-tells-the-customer-each-stage.spec.ts`: written and **NOT RUN**.
