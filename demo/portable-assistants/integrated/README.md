# Incident demo, integrated edition

**Status:** Run live on a development deployment against PagerDuty, Slack and Zoom. Phases 0 to 5 are built and proven by unit and synth tests, except the items under "What is not built" below. The state of each piece, with the code and the test behind it, is in [PLAN.md](PLAN.md). The client edition in [`../README.md`](../README.md) keeps working from the same deployment, on the same service team's conversations.

The client edition runs a process, and governs its AI use, in AgentEchelon's own apps: the chat app and the console. This edition runs the same process across the apps the team already uses. It is the same incident, owned by the same service team (here the team that owns the PagerDuty service), and the responders work in Slack, Zoom and PagerDuty. They never open AgentEchelon. AgentEchelon runs behind those apps:

- **Teams act from the tools they already use.** Acknowledging and resolving happen in PagerDuty, the work and the decisions happen in Slack, and the call happens in Zoom. Each Slack post is made as its person, on a session vended for that one message, and each assistant posts as its own app.
- **A workflow spans teams.** The incident's workflows run in the service team's conversation, in the incident's own conversation, and beside them in the account team's customer messaging, linked as one process. The same model can reach partners and other companies, whose people are admitted to a classification of their own through their own identity provider. This demo stops at one company's teams; a partner across companies is **NOT SHOWN**.
- **Access is scoped to the task, for people as for assistants.** Each person gets only the access a task needs, for that task, and nobody needs broad access to do one part of the incident:
  - **Who is in the conversation.** A person is brought into the incident by the role they hold in it, read from their Okta groups and from PagerDuty: the paged responder, the team's on-call, or the account team lead. No standing grant puts them there.
  - **A simple task is a button.** An approval or a resolve is a press, carried out on a session vended for that press. That session may only move a task in that conversation that the person is assigned or decides by their role. A message from Slack is posted on a session vended for that one message. Working from Slack, a person holds no standing AgentEchelon session.
  - **A task that needs judgment is worked with an assistant.** The assistant in the task's conversation calls the model on its own session. The model is the one the step needs (a workflow step can name a larger model of its own), from the models the conversation's classification allows, and IAM refuses any other. The person drives a powerful model for that task, in that conversation, without holding broader access to get it, and the larger model is paid for only where a task needs it.
- **One shared set of context and analytics, stored securely.** Every Slack message, card press, PagerDuty stage and Zoom join, leave and transcript lands in one incident conversation, and each assistant answers from that one record. The incident is measured as one process: each stage's time and cost, and each turn's model, tokens and latency, whichever app the step was taken in. The record and its measures stay in the deployment's own AWS account, where every read is an IAM decision, and the archive keeps them after the incident ends.

How to present it is in [WALKTHROUGH.md](WALKTHROUGH.md).

## What is here

| File | What it is |
|---|---|
| `PLAN.md` | The edition's plan, its phases, its security gate and its decisions |
| `WALKTHROUGH.md` | Presenting it: the incident run from Slack, PagerDuty and Zoom, explained from the console, and the switch back |
| `deployment-config.ts` | The edition's own `deploy.config.json` entries: `connectors`, the Okta issuer entry with this edition's groups, its connectors, and this edition's service team that owns the incident (`INTEGRATED_SERVICE_TEAM`, `../service-team.ts`): its two conversation types, its customer messaging and the membership groups they take their people from, each its own and apart from the client edition's. It depends on no other demo |
| `connectors.example.json` | The `pagerduty`, `slack` and `zoom` connector entries, with each vendor's own ids as placeholders. Copy it to `connectors.json` (never committed) and fill them in |
| `integrated-workflows.ts`, `pagerduty-stages.ts` | The integrated Ops version, a delta on the client edition's: the paged lead, the PagerDuty stages and sends, and the Zoom call |
| `templates/` | The edition's message templates, put on the Ops version with it |
| `pagerduty-integration.example.json` | The key of the PagerDuty service's Amazon CloudWatch integration, which the outage alarm pages through. Copy it to `pagerduty-integration.json` (never committed) and fill it in |

## Setup checklist

Each step names the vendor setting, the Secrets Manager secret (under your instance's resource prefix, `<instance>`) and the connector entry field it fills. Store every secret below before the deploy. No stack creates or deletes them; the stack generates only its own `webhook-salt` per webhook connector. Each vendor's scopes below are the least the code calls, and each is **UNVERIFIED** against a live account until the first run.

### Plans for linking from Okta

Step 5 links each person's vendor accounts from their Okta assignments, which needs SCIM provisioning into each vendor and Okta's log streaming. Without them, each person links once through Sign in with Slack and the App Home's **Connect PagerDuty** and **Connect Zoom**, which every plan below supports.

| Vendor | Plan for linking from Okta | Why |
|---|---|---|
| Okta | Workforce Identity with Lifecycle Management and Log Streaming | SCIM provisioning to apps, and the System Log stream to Amazon EventBridge. Whether a trial org includes log streaming is **UNVERIFIED** |
| Slack | Business+ | Slack's SCIM API is on Business+ and Enterprise Grid alone |
| Zoom | Business, one licensed host, every other cast member a Basic user in the same account | Native SCIM, an associated domain and SSO. The licensed host runs every incident call, since cloud recording and its transcript need a paid host; "Only authenticated users can join meetings" keeps every attendee a signed-in, linked person. The plan and its license minimum are **UNVERIFIED** |
| PagerDuty | The plan that includes SCIM | Sources conflict between every plan and Business: **UNVERIFIED** |

Copy the connector entries first, and fill them in as you go:

```bash
cp demo/portable-assistants/integrated/connectors.example.json demo/portable-assistants/integrated/connectors.json
```

### 1. Okta (Phase 0)

1. **The app.** Create an OpenID Connect single-page application in your Okta org, with the chat app's origin as its sign-in redirect. Add a `groups` claim to its ID token that carries the groups below (the issuer entry reads groups from the token, `directory: 'claims'`).
2. **The groups.** Create the four groups in the section "Phase 0" below, and put each cast member in one of them.
3. **The issuer entry.** In the composed `deploy.config.json`, set the `okta` issuer's `issuer`, `discoveryUrl` and `audience` (the app's client id). The edition carries `example.okta.com` placeholders (`INTEGRATED_OKTA_ISSUER`, `deployment-config.ts`). [IDENTITY-PROVIDER-GUIDE](../../../docs/guides/user/IDENTITY-PROVIDER-GUIDE.md#groups-from-your-provider), "Groups from your provider", covers the claim.
4. **The cast.** Assign each cast member to the app in Okta. They are admitted at their first Okta sign-in, as Okta's own people; nobody is attached to a person of the deployment's pool.

### 2. PagerDuty (Phases 1 and 2)

1. **The event source.** On the Checkout service, add the **Amazon EventBridge** integration. Its partner event source (`aws.partner/pagerduty.com/<subdomain>-<name>`) is the connector's `eventSource`. Associate the source with an event bus in the AWS console before the deploy.
2. **The alarm.** Add the **Amazon CloudWatch** integration to the Checkout service, copy `pagerduty-integration.example.json` to `pagerduty-integration.json` (never committed) with that integration's key, and after the deploy run `npm run demo:outage -- setup --integrated` from `backend/`. The outage alarm then pages PagerDuty instead of starting the triage itself; `npm run demo:outage -- reset --integrated` removes it. Declare the link in the connector's `services`: the Checkout service's PagerDuty id (the `P...` id in the service's URL in PagerDuty) with the alarm's full ARN, `arn:aws:cloudwatch:<region>:<account>:alarm:Customer-API-availability`. PagerDuty's CloudWatch integration does not name the alarm in the incident, so this declaration is what links the incident to the alarm: the receiver confirms the alarm is in ALARM with CloudWatch, reading that alarm alone, and records the link. Synth refuses an alarm of another account or region.
3. **The on-call.** Put Jordan Reyes on the Checkout service's escalation policy, so the page names Jordan.
4. **Turn off PagerDuty's own Slack and Zoom integrations** on the service, or AgentEchelon is no longer the hub (PLAN section 2, rule 4).
5. **The REST API key** the integration acts with (resolve, acknowledge and milestone notes, as the integration): store it as a plain string at `<instance>/connector/pagerduty/service-secret`. Set `sends.from` to the PagerDuty user's address PagerDuty requires on every write.
6. **The OAuth app** each person links their PagerDuty account with: scope `read`, PKCE, redirect URI `https://<chat app host>/connectors/link`. Store its client as `<instance>/connector/pagerduty/oauth-client`, `{ "clientId": "...", "clientSecret": "..." }`, and set `link.redirectUri` to the same URI. Add a second redirect URI, `<PersonPagesUrl>/connectors/pagerduty/link/return` (the `PersonApi` stack's `PersonPagesUrl` output, which ends in `/pages`: the link pages, behind AWS WAF's per-address limit), where a link started from Slack's App Home (**Connect PagerDuty**) returns, and set `link.surfaceRedirectUri` to it. Synth refuses one that is not https and exactly that page. That PagerDuty accepts two redirect URIs on one app is **UNVERIFIED**.
7. **Pause every send at once** with `{"paused": true}` on `<SSM root>/connectors/pagerduty/sender-kill-switch`.

| Connector field | Fill in |
|---|---|
| `eventSource` | The partner event source of step 1 |
| `services` | The Checkout service's PagerDuty id and the outage alarm's ARN, step 2 |
| `link.redirectUri` | Step 6's redirect URI |
| `link.surfaceRedirectUri` | Step 6's second redirect URI, `<PersonPagesUrl>/connectors/pagerduty/link/return` |
| `sends.from` | Step 5's address |

### 3. Slack (Phases 3, 4a and 4b)

1. **One Slack app per assistant, and one for the platform** (Ops's, Advisor's and the platform's), each serving `premium` alone. Each app's id goes in the connector's `slack.appIds`; the map of assistant id to app id goes in `slack.assistants`, and the platform's app in `slack.platformAppId`. Your workspace id goes in `slack.teamIds`.
2. **Bot scopes on each app**, the least the code calls:
   - `chat:write`, which posts, updates and deletes its own messages and sends a private notice;
   - `groups:write` and `groups:read`, which create a private channel, invite to it and remove from it (`conversations.kick`), and read its members and whether it is private;
   - `channels:manage`, which removes a member from a bound public channel (`conversations.kick`): a bound channel holds only the linked accounts of its conversation's members, and a removal Slack refuses is told to the operators as a security notice;
   - `im:history`, for a person's direct messages with the app, and to read back a message the app posted in a private thread before it says a targeted response's later part after it;
   - `im:read`, for whose direct channel a message is in: the sender reads it with `conversations.info` before it mirrors to a direct channel;
   - `groups:history`, for messages in the bound private channels;
   - `users:read`, for a member's own profile and display name (`users.info`): a link offer names the account, and a mention typed in Slack of anyone the platform cannot name by id is said in the conversation as their display name, with no `@`. A mention of an assistant's app is said as `@<the assistant's name|its id>`, from the app's own bot user (`auth.test`, which needs no scope), and a mention of a linked member as `@<their name|their id>`, so each addresses that member by id;
   - `pins:write`, which pins the incident's one status message in its channel: the sender pins only the message the conversation's own record names as its status message, and nothing in a direct channel;
   - `bookmarks:write`, which keeps the channel bookmarks beside that status message (`bookmarks.add`, `bookmarks.edit`, `bookmarks.remove`): **Dashboard**, the PagerDuty incident and the Zoom call, each a link the deployment declares for its kind, and nothing in a direct channel. Added to an app already installed, the app must be reinstalled to the workspace before its token carries the scope; until then Slack answers `missing_scope`, that app's bookmarks are left out (another app of the connector is not held by it), and the mirror logs `surface_scope_missing`.

   A card with a form or a document opens a modal (`views.open`, then `views.update`), which needs no scope beyond the bot token (Slack's reference for `views.open`: "No scopes required"); its presses and its submission arrive through Interactivity (step 6).
3. **App Home on each app:** turn on its Home tab, and its Messages tab with "Allow users to send messages", so a person can DM an assistant. A linked person's Home shows **Connect PagerDuty** and **Connect Zoom** for each connector that declares `link.surfaceRedirectUri`; they need no further scope, and one Sign in with Slack redirect URL each (step 4): the sign-in offer and the confirmation card are `chat:write` messages in the platform app's direct messages with the person, and their presses arrive through Interactivity (step 6).
4. **Sign in with Slack on the platform's app:** enable OpenID Connect with the user scope `openid` and the redirect URI `https://<chat app host>/connectors/link`. Set `slack.signIn.redirectUri` to the same URI. The link checks the `id_token`'s audience against this one app's client. Add one more redirect URL per connector that declares `link.surfaceRedirectUri`: `<PersonPagesUrl>/connectors/pagerduty/link/signed-in` and `<PersonPagesUrl>/connectors/zoom/link/signed-in`. **Connect PagerDuty** and **Connect Zoom** first sign the person in with Slack there, in the browser that opened the offer, and start the vendor's sign-in only when Slack says the person who pressed the button signed in.
5. **Secrets,** stored before the Request URLs below are set, since the URL verification is answered only by the deployed vend with the signing secrets:
   - `<instance>/connector/<id>/signing-secret`: a map of each app id to that app's own signing secret, `{ "<Ops app id>": "...", "<Advisor app id>": "...", "<platform app id>": "..." }`, read by the person vend alone. Every delivery is checked against each app's secret, exactly one must verify, and the app the body names must be that one. Two apps sharing one secret are refused (`ambiguous-app`). A plain string is accepted only where the connector declares one app.
   - `<instance>/connector/<id>/bot-token`: a map of `<team id>:<app id>` to that app's bot token, one entry per app in `slack.appIds`, read by the connector's surface sender alone. With `slack.platformAppId` declared, every call names an app, and a call that names none is made as the platform's app. A plain token, or a `<team id>` key, is read only for a connector that declares neither `assistants` nor `platformAppId`.
   - `<instance>/connector/<id>/oauth-client`: the platform app's client, `{ "clientId": "...", "clientSecret": "..." }`, for Sign in with Slack.
6. **Event subscriptions on each app.** Request URL `<IngressApiUrl>/slack/<connector id>/events`, bot events `message.groups`, `message.im`, `member_joined_channel` and `app_home_opened`. **Interactivity on each app:** `<IngressApiUrl>/slack/<connector id>/interactions`. Slash commands are **NOT BUILT**: the ingress queues them and the vend refuses each one.
7. **Channels.** Declare the conversations bound to Slack in `slack.channels`: the team's standing conversation to an existing private channel (`channelId`), and each incident conversation and each incident's customer messaging to a new private channel (`create: { prefix }`, named `<prefix>-<words>-<id>`: what the platform named the conversation for when it created it (the alarm the incident was raised from, else the PagerDuty incident's title) in lowercase Latin words, fixed at creation so a later rename never changes it, then the conversation id's own last twelve hex characters, so every conversation's name is its own and names its conversation, such as `inc-customer-api-availability-alarm-0a1b2c3d4e5f` for `conv-checkout-incident-1800000000000-0a1b2c3d4e5f`; `inc-` and `cust-` in the example). The account team works its customer messaging in its own channel: each CSM, Maria Santos among them, links their Slack account once from the App Home as everyone does, and the channel holds exactly the conversation's linked members. Invite the platform's app to the team's private channel. The platform's app then invites each assistant's app into every bound channel it reconciles, created incident channels included, and never removes one.
8. **The capability and the origin.** Add `notifications` to `capabilities`: the mirror rides the notification fan-out, and synth refuses a slack connector without it (`npm run demo:integrated -- config --connectors=...` adds it). Deploy with the `appUrl` context set to the chat app's origin: the App Home and a refusal notice link only there.
9. **Turn on SAML single sign-on through Okta** if the workspace's plan allows it (PLAN section 8, **OPEN**); otherwise people sign in to Slack separately.
10. **Pause everything the connector does** (its routes, the vend and its sends; deletes still land) with `{"paused": true}` on `<SSM root>/connectors/<id>/ingress-kill-switch`.

| Connector field | Fill in |
|---|---|
| `slack.classification` | `premium` |
| `slack.teamIds` | Your workspace id (`T...`) |
| `slack.appIds` | The three apps' ids (`A...`) |
| `slack.assistants` | Each assistant id to its app's id |
| `slack.platformAppId` | The platform app's id |
| `slack.channels` | The team channel's id (`integrated-checkout-team`), and `create: { prefix }` for `integrated-checkout-incident` and `integrated-customer-messaging` |
| `slack.signIn.redirectUri` | Step 4's first redirect URI (the `signed-in` ones are derived from each connector's `link.surfaceRedirectUri`) |

### 4. Zoom (Phase 5)

1. **A Server-to-Server OAuth app** for creating each incident's meeting and ending it when the lead resolves the incident. Scopes (**UNVERIFIED**, verify against Zoom): `meeting:write:meeting` (the create, `POST /v2/users/<host user id>/meetings` for the host user, not `me`) and `meeting:update:status` (the end, `PUT /v2/meetings/<id>/status`). If Zoom offers only the account-level variants for an app that acts for another user, use `meeting:write:meeting:admin` and `meeting:update:status:admin`. Store `{ "accountId": "...", "clientId": "...", "clientSecret": "..." }` as `<instance>/connector/zoom/service-secret`, read by the connector's sender alone.
2. **The meeting host:** the Zoom user id (not `me`) of a licensed service user that hosts every incident call, as `zoom.hostUserId`. It never joins.
3. **Event subscriptions** on the same app: endpoint `<IngressApiUrl>/zoom/<connector id>/events`, events `meeting.started`, `meeting.ended`, `meeting.participant_joined`, `meeting.participant_left` and `recording.transcript_completed`; add whatever read scopes Zoom requires for those events (**UNVERIFIED**). Store its secret token as a plain string at `<instance>/connector/zoom/webhook-secret`, read by the Zoom route alone. Your account id goes in `zoom.accountIds`.
4. **Account settings:**
   - "Use Personal Meeting ID (PMI) when starting an instant meeting" off: each incident call is a new meeting with its own passcode, and a create answered with another passcode is refused;
   - "Allow participants to join before host" allowed and not locked off, and the waiting room not locked on: the host never joins. **UNVERIFIED:** that an instant meeting honors join before host with an absent host;
   - cloud recording and its audio transcript on, for a licensed host (PLAN section 8: the plan may need to be paid, **OPEN**);
   - an authentication profile that requires signing in to Zoom, since every incident meeting admits signed-in people only, and a create answered without that sign-in is refused.
5. **A user OAuth app** each person links their Zoom account with: scope `user:read:user`, PKCE, redirect URI `https://<chat app host>/connectors/link`. Store its client as `<instance>/connector/zoom/oauth-client`, `{ "clientId": "...", "clientSecret": "..." }`. Zoom takes it as HTTP Basic, which the connector does. Add `<PersonPagesUrl>/connectors/zoom/link/return` to the app's OAuth allow list too, where a link started from Slack's App Home (**Connect Zoom**) returns, and set `link.surfaceRedirectUri` to it. That Zoom answers the account's `display_name` under `user:read:user`, which the confirmation card shows, is **UNVERIFIED**.
6. **Pause** the route with `<SSM root>/connectors/zoom/ingress-kill-switch` and the meeting creation and ending with `<SSM root>/connectors/zoom/sender-kill-switch`.

Zoom's send records live beside the PagerDuty receiver's, so a zoom connector that sends is deployed with the PagerDuty connector.

| Connector field | Fill in |
|---|---|
| `zoom.classification` | `premium` |
| `zoom.accountIds` | Your Zoom account id |
| `zoom.hostUserId` | Step 2's Zoom user id |
| `zoom.joinAuth` | Optional, and recommended: `{ "optionId": "<authentication option id>", "domains": ["<your company's domain>"] }`, so only people signed in to Zoom with an address of those domains may join. Find the option id under Account Settings, Meeting, "Meeting authentication options", or from `GET /v2/accounts/me/settings?option=meeting_authentication` (each option's `id`). Without it, anyone signed in to Zoom who holds the link and its passcode may join |
| `sends.events` | `create_meeting` and `end_meeting` |
| `link.redirectUri` | Step 5's redirect URI |
| `link.surfaceRedirectUri` | Step 5's second redirect URI, `<PersonPagesUrl>/connectors/zoom/link/return` |

### 5. Okta links each person's accounts

Okta is the source of truth for whose Slack, PagerDuty and Zoom accounts they are: where Okta provisions an app, its assignment links the account to the person, its unassignment or the user's deactivation unlinks it, and nobody takes a step (SPEC-CONNECTORS, ["Linking from the identity provider's assignment"](../../../docs/specs/communication/SPEC-CONNECTORS.md#linking-from-the-identity-providers-assignment)). Each step below is **UNVERIFIED** against a live Okta org.

1. **SCIM provisioning to each vendor.** Add Slack, PagerDuty and Zoom from the Okta Integration Network with provisioning on (create, update, deactivate), and assign each to the cast. Each vendor's plan must support it: Slack's SCIM is on its Business+ and Enterprise plans; PagerDuty's and Zoom's plan requirements are **UNVERIFIED**. Note each app instance's id (`0oa...`, in the app's URL in the Okta admin console). Okta's `externalId` on each app user must hold the vendor's own user id once provisioned (Slack `U...`, PagerDuty `P...`, the Zoom user id): **UNVERIFIED** per vendor.
2. **The API service app.** Create an API service app in Okta (Applications, Create App Integration, API Services) with the client credentials grant and public key / private key client authentication. Generate its key pair, keep the private key, and grant it the scopes `okta.users.read` and `okta.apps.read` alone. Assign it a read-only administrator role if Okta requires one for those reads, over every user the provisioned apps are assigned to (the whole org, never a narrower resource set: the linker reads a user it cannot see as deleted, and unlinks it), and turn off "Require Demonstrating Proof of Possession (DPoP)": DPoP is **NOT BUILT** (both **UNVERIFIED**). Store `{ "clientId": "<its client id>", "keyId": "<the key's kid>", "privateKey": "<PKCS#8 PEM>" }` as `<instance>/idp/okta/api-client`. The linker's role is the secret's one holder.
3. **Log streaming to Amazon EventBridge.** In the Okta admin console, Reports, Log Streaming, add an Amazon EventBridge stream naming the AWS account, the region and an event source name. Okta creates `aws.partner/okta.com/<Okta subdomain>/<name>`, pending; associate it with an event bus in the EventBridge console before the deploy. Which Okta plan includes log streaming is **UNVERIFIED**.
4. **Declare it.** On the `okta` issuer in the composed `deploy.config.json`, add `"accountProvisioning": { "adapter": "okta", "eventSource": "<step 3's source>", "apiOrigin": "https://<Okta subdomain>.okta.com" }` (`npm run demo:integrated -- config --connectors=...` adds an example where a connector declares `provisionedBy`; replace its values). On each connector entry in `connectors.json`, add `"provisionedBy": { "issuer": "okta", "app": "<step 1's app id>" }`, and on the `slack` entry also `"teamId": "<your workspace id, T...>"`.
5. **Catch up once after the deploy.** Okta's events start at the stream's creation, so link the assignments that already exist:

```bash
cd backend && AWS_PROFILE=<profile> AE_INSTANCE_NAME=<instance> npm run idp-links -- reconcile --issuer okta
```

A person is linked only once they have signed in to AgentEchelon with Okta at least once (their `okta` row is active); run the catch-up again after the cast's first sign-in. A conflict (an account already linked to someone else, or a person who linked another account themselves) changes nothing and is told to the admins as `idp-link-conflict`; the notice names the command that lets Okta's assignment win, `--prefer-idp <connector>:<account>`.

**The fallback, for a tool Okta does not provision.** A cast member links their own vendor account once, from a session already signed in as them, never by email:

- **PagerDuty and Zoom:** **Connect PagerDuty** and **Connect Zoom** on a Slack app's **App Home**, once the Slack account is linked: the button sends a one-time sign-in link to the person alone, the vendor's own sign-in says whose account it is, and nothing is linked until the person presses **Link it** on the card in Slack that names that account (**This isn't me** discards it). Or Account settings, **Linked accounts**, in the chat app.
- **Slack:** from an assistant's app's **App Home**, which offers a one-time link opened in the chat app; the person confirms the Slack account it names and completes it with Sign in with Slack, whose verified `id_token` must name the same account.

A person who is paged, joins a call or writes in Slack without a linked account is never matched by name or email: PagerDuty's page falls back to the on-call, a Zoom participant is shown as unattributed, and a Slack message is not posted.

## Deploying it

The edition deploys on its own, on top of the client edition, with or without the field-service demo. Print its entries, composed onto your own `deploy.config.json`, with your filled-in connector entries. Its service team's types and groups are the client edition's, so composed onto the client edition's file they add nothing:

```bash
cd backend
npm run demo:integrated -- config --connectors=../demo/portable-assistants/integrated/connectors.json --onto=deploy.config.json
```

Without `--connectors`, the PagerDuty example entry alone is composed. Where the field-service demo is deployed too, compose both, so the one Okta entry carries both demos' groups:

```bash
npm run demo:integrated -- config --with=field-service --connectors=../demo/portable-assistants/integrated/connectors.json --onto=deploy.config.json
```

Composition only adds: two declarations of one thing that differ are refused, naming it. The printer writes nothing: print to a new file, read it, then put it in place, since redirecting onto `deploy.config.json` itself empties it before it is read. `--silent` keeps npm's own header out of the file:

```bash
npm run --silent demo:integrated -- config --connectors=../demo/portable-assistants/integrated/connectors.json --onto=deploy.config.json > deploy.config.next.json
```

```bash
mv deploy.config.next.json deploy.config.json
```

### Check, deploy, check again

`npm run ready` synthesizes with `deploy.config.json` and reads from the templates what must already exist: every secret a stack reads by name (checked for existence only, no value is read), every partner event source a stack puts a rule on (associated with its bus), every value still carrying an example's placeholder, and each `link.surfaceRedirectUri` against the deployed person pages. It writes and deploys nothing, and names the setup step for each miss:

```bash
npm run ready
```

```bash
npm run deploy
```

**The person pages' URL exists only after the first deploy that declares them**, and the App Home's **Connect PagerDuty** and **Connect Zoom** need it in three places: each connector's `link.surfaceRedirectUri`, each vendor app's second redirect URI, and the Slack platform app's `signed-in` redirect URLs (setup steps 2.6, 3.4 and 4.5). On a deployment without them yet, the first deploy carries each `link.surfaceRedirectUri` with any https host and the right path, `npm run ready` reports each as waiting, and the deploy prints `PersonPagesUrl`. Set the three from it, run `npm run ready` until it reports nothing missing, and deploy once more. Everything else in the edition works after the first deploy.

The steps after a deploy (re-attaching connector triggers, the alarm, the edition switch and the deployed deny checks) are in [PLAN.md](PLAN.md), "Deploy notes".

## Switching editions

Switch the Ops version to this edition, and back:

```bash
npm run ops-assistant -- import --edition integrated
```

```bash
npm run ops-assistant -- import --edition client
```

Each prints its plan and asks before it writes: the PagerDuty trigger is attached on the team's conversation and its watches on the team's incident type, and taken off again before the client edition's version is imported. Switching is a version change, never a deploy.

## The service team owns the incident

The incident belongs to the team that owns the PagerDuty service, not to a central operations team. The demo's service is Checkout, owned by the Checkout team. Each edition declares that team's conversations at `premium` as its own (`../service-team.ts`), because each edition signs its cast in one way, as a company does: the client edition through the deployment's own pool, this edition through Okta. This edition's are:

| Declared | What it is |
|---|---|
| `integrated-checkout-team` | The team's standing conversation, where the PagerDuty trigger is attached and an incident is triaged. Its people are the `okta-checkout` group, led by its on-call |
| `integrated-checkout-incident` | An incident's own conversation, opened by the triage for the person PagerDuty paged, or the team's on-call, with the ops assistant beside Advisor. It watches the PagerDuty incident id, so the incident's later facts reach it, and the Zoom meeting created for it |
| `integrated-customer-messaging` | The account team's customer messaging beside an incident: the platform's `customer-messaging` with this edition's account groups |
| `okta-checkout`, `okta-checkout-on-call`, `okta-account-management`, `okta-account-team-lead` | The membership groups those conversations take their people, their on-call and their lead from, each requiring `premium`. They grant nothing |

Every one of them admits Okta alone (`admitsIssuers`), and no name is shared with the client edition's (`checkout-team`, `checkout-incident`, `customer-messaging`, and the groups `checkout`, `checkout-on-call`, `account-management` and `account-team-lead`). A group is read from every issuer that holds groups, so two editions on one group would put both casts in it: the on-call role, which has one holder, would have two, and no incident would open.

**What is core and what is a layer.** Generic platform code ships in every deployment, whichever demo first needed it: the workflow `add` step, watched keys, the sign-in link spend, relayed-turn handling, the forged-fact check, the client-surface layer and the outbound sender. A capability's resources exist only where it is declared ([tenet D10](../../../docs/overview/TENETS.md)): a vendor connector's resources, the vendor-account link routes (only where a declared connector links a person's account), a deployment's declared configuration and the content in `demo/`.

## Phase 0: one Okta sign-in for the cast

The edition signs its cast in through the same Okta org as the field-service demo. Its own issuer entry (`INTEGRATED_OKTA_ISSUER`, `deployment-config.ts`) translates four Okta groups into this edition's own groups:

| Okta group | AgentEchelon group | Who |
|---|---|---|
| `Stratum-Checkout` | `premium`, `okta-checkout` | Priya Raman, Marcus Lee |
| `Stratum-Checkout-OnCall` | `premium`, `okta-checkout`, `okta-checkout-on-call` | Jordan Reyes |
| `Stratum-AccountTeam` | `premium`, `okta-account-management` | The account team's CSMs |
| `Stratum-AccountTeam-Lead` | `premium`, `okta-account-management`, `okta-account-team-lead` | Maria Santos |

None maps to `admin`. Okta's group names are its own; only what each translates to is this edition's.

**Keep the two casts apart where both demos are deployed.** A session takes the clearance of the issuer that signed it alone. With both demos composed, a person in an `FS-` group and a `Stratum-` group at once reaches `premium` and `field` together, which no classification declares, so that person is vended nothing and cannot sign in with Okta. The vend's rule is the platform's, and it is not widened for the demo: put each person in one demo's groups only. With this edition alone, the field-service groups map to nothing.

**Every membership comes from Okta.** The service team's conversations, its incident's and its customer messaging take their people from Okta's groups, kept offline by the SCIM directory, so the reconcile finds a cast member before their first sign-in. The cast is Okta's own people: the client edition's people of the same names are the deployment pool's, in that edition's own groups, and neither is a candidate in the other edition's conversations.

## Security

Each control is named with the test that proves it; [PLAN.md](PLAN.md) section 6 has the threat model and every control.

| Control | Proven by |
|---|---|
| Signature first: Slack's v0 signature is checked by the person vend over the raw bytes before anything is parsed, Zoom's at the ingress before the body is read, each with a timestamp window and a replay claim | `a-slack-delivery-is-posted-only-once-its-signature-verifies`, `a-slack-delivery-is-verified-by-the-one-app-that-signed-it`, `a-zoom-event-is-read-only-once-signed` |
| A Slack message posts as its person through a session vended for that one message, pinned to that person and that conversation, never through a role that holds every user | `the-person-vend-bears-only-the-person-its-evidence-names`, `a-surface-message-from-an-unlinked-account-posts-nothing` |
| A card pressed in Slack moves only its task, as the person, through a role that may call one route for its tagged person and conversation | `a-card-pressed-on-a-surface-moves-its-task-as-the-person` |
| A Slack channel holds the conversation's linked members and the connector's own apps alone; anything said in a person's direct conversation or private thread, edits included, reaches them only while they are linked and a member | `a-surface-member-who-is-not-a-conversation-member-receives-nothing`, `a-surface-binding-holds-only-while-its-account-and-member-do` |
| One holder per secret: the signing secrets the vend, the bot tokens the surface sender, a service secret its connector's sender, the Zoom webhook token its route | `an-ingress-route-exists-only-for-a-declared-vendor`, `a-connector-sender-is-invoked-by-its-own-router-alone` |
| An outbound event is a declared, typed event with no free text, to the vendor's fixed host, for the record the conversation watches, and a state change only after a person's press | `a-free-text-field-is-refused-at-declaration`, `an-incident-id-not-from-the-watched-key-is-refused`, `an-unconfirmed-outbound-action-is-refused` |
| A vendor's text reaches a model only as screened, bounded, untrusted vendor content | `a-review-reads-a-zoom-transcript-only-as-untrusted-vendor-text`, `a-pagerduty-incidents-own-words-never-reach-a-model` |

After the deploy, run `deny-test-connector-events.mjs` (checks 8 and 9), `deny-test-connector-boundary.mjs`, `deny-test-connector-ingress.mjs`, `deny-test-person-vend.mjs`, `deny-test-vendor-account-link.mjs`, `deny-test-idp-account-linker.mjs` and `deny-test-permission-boundaries.mjs` (each in `backend/scripts/`), and record each in SPEC-CONNECTORS "Live proof". Each is **UNPROVEN, awaiting deploy**.

## What AgentEchelon keeps, and what the vendors keep

PagerDuty, Slack and Zoom keep their own copies of the incident under their own retention: PagerDuty's incident and notes, Slack's channel history, and Zoom's recording and transcript. AgentEchelon governs only its own record: the incident conversation, its archive, the transcript file the relay kept in the conversation, and the `Identities` rows that link each person's vendor accounts. Set a retention policy on the incident channels in Slack, and on cloud recordings in Zoom, to match yours. Offboarding a person revokes their vendor grants, erases their linked vendor accounts and takes their Slack account id out of the surface index (PLAN C16).

**Trade-off:** the console's per-attendee call-quality timeline exists only for Amazon Chime SDK meetings, so this edition, whose call is on Zoom, does not show it.

## What is not built

- **The deployed deny checks** (PLAN section 6.3) have not run: each is **UNPROVEN**.
- **The edition's e2e:** the PagerDuty specs (`a-pagerduty-page-opens-the-incident-with-the-paged-responder.spec.ts`, `a-resolve-in-either-place-leaves-both-resolved.spec.ts`), the Okta spec (`a-cast-member-signs-in-with-okta-into-their-ops-conversations.spec.ts`), the Slack spec (`a-slack-message-reaches-the-assistant-and-its-reply-comes-back-to-slack.spec.ts`), the Zoom spec (`an-incidents-zoom-meeting-is-created-and-its-transcript-kept-with-it.spec.ts`) and the whole outage (`an-outage-paged-in-pagerduty-is-run-to-its-review-across-slack-and-zoom.spec.ts`) are built. The PagerDuty page spec passed on a development deployment on 2026-12-08 (SPEC-CONNECTORS "Live proof"); the others have not run (**UNPROVEN**). Each skips, naming what it lacks, where its vendor account is not configured. The Zoom transcript in each is a recorded meeting's, delivered through the deployed Zoom route as Zoom's own event. The incident run from Slack alone (`an-incident-is-run-from-slack-alone.spec.ts`) is **NOT BUILT**.
- **Group DM conversations, and a 1:1 DM to an assistant's app other than the primary's** (PLAN Phase 4b, step 6): **NOT BUILT**, deferred until after the deploy and its tests pass; each is refused until then. The **Ask Ops privately** shortcut is left out.
- **Slash commands** (PLAN Phase 4b, step 2): **NOT BUILT**; each delivery is refused.
- **The second-issuer link screen** in the chat app, and linking a `provisioned-only` subject (PLAN section 3): **NOT BUILT**.
- **A whole-tree security review of every phase's commits** that finds nothing open at high or medium (owed; PLAN section 6.4).

Each item's code, test and state is in [PLAN.md](PLAN.md).
